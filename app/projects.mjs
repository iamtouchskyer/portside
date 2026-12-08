import { t } from "./locale.mjs";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, posix } from "node:path";
import { parse } from "smol-toml";
import { executable, quote, run } from "./process.mjs";
import { legacyWorkspacesDirectory, validateWorkspaceDirectory, workspacesDirectory } from "./workspace-copy.mjs";

const home = homedir();
const profileFile = join(home, ".config/portside/config.toml");
const legacyProfileFile = join(home, ".config/lan-project/config.toml");

async function existingWorkspaceDirectory() {
  for (const candidate of [workspacesDirectory, legacyWorkspacesDirectory]) {
    try {
      await stat(candidate);
      return candidate;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return "";
}

function verifyServer(server) {
  if (!/^[\w.][\w.@-]*$/.test(server.ssh ?? "") ||
      !posix.isAbsolute(server.registry ?? "") || /[\0\r\n]/.test(server.registry)) {
    throw new Error(t("invalidServer"));
  }
  return { ssh: server.ssh, registry: server.registry };
}

async function optionalRead(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
}

export function remote(server, command, options) {
  return run("/usr/bin/ssh", [
    "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=5",
    server.ssh, command,
  ], options);
}

export async function localProfile() {
  const body = await optionalRead(profileFile);
  if (body) return parse(body);
  const legacy = await optionalRead(legacyProfileFile);
  if (!legacy) return {};
  await mkdir(dirname(profileFile), { recursive: true, mode: 0o700 });
  await writeFile(profileFile, legacy, { mode: 0o600, flag: "wx" }).catch(error => {
    if (error.code !== "EEXIST") throw error;
  });
  return parse(legacy);
}

async function inboxSettings(server, file, primary) {
  const standard = join(workspacesDirectory, ".inbox");
  if (!server || !primary.server || (server.ssh === primary.server.ssh && server.registry === primary.server.registry)) {
    return { profile: primary, inboxConfig: profileFile, inboxRoot: standard };
  }
  const key = createHash("sha256").update(JSON.stringify(server)).digest("hex").slice(0, 12);
  const inboxConfig = join(dirname(file), "inbox-configs", key + ".toml");
  const body = await optionalRead(inboxConfig);
  return { profile: body ? parse(body) : {}, inboxConfig, inboxRoot: join(standard, key) };
}

export async function findHarness(preferred = "") {
  return executable([
    preferred,
    join(home, "bin/dsh"),
    join(home, ".local/bin/dsh"),
    join(home, ".local/share/dsh/node_modules/.bin/dsh"),
    "/opt/homebrew/bin/dsh", "/usr/local/bin/dsh",
  ]);
}

export async function pythonForImporter() {
  const candidates = [
    "/opt/homebrew/bin/python3", "/usr/local/bin/python3",
    "/Library/Frameworks/Python.framework/Versions/3.12/bin/python3", "/usr/bin/python3",
  ];
  for (const candidate of candidates) {
    if (!await executable([candidate])) continue;
    try {
      await run(candidate, ["-B", "-c", "import tomllib"], { timeout: 3000 });
      return candidate;
    } catch {}
  }
  throw new Error(t("pythonRequired"));
}

function webURL(value = "") {
  if (typeof value !== "string") throw new Error(t("linksMustBeText"));
  if (!value.trim()) return "";
  let url;
  try { url = new URL(value.trim()); } catch {}
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error(t("invalidLink"));
  }
  return url.href;
}

export function projectLinkFields(fields = {}) {
  return {
    dev_url: webURL(fields.dev_url),
    deploy_url: webURL(fields.deploy_url),
    deploy_label: typeof fields.deploy_label === "string" ? fields.deploy_label.trim() : "",
    dev_entry: typeof fields.dev_entry === "string" ? fields.dev_entry.trim() : "",
  };
}

function projectRecord([id, item]) {
  const required = ["workspace", "media_root", "import_receipts"];
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) || !required.every(key => posix.isAbsolute(item[key] ?? ""))) {
    throw new Error(t("invalidRegistry"));
  }
  return {
    id,
    name: (typeof item.title === "string" && item.title) || id,
    workspace: item.workspace,
    media: item.media_root,
    receipts: item.import_receipts,
    origin: item.git_origin || "",
    defaultBranch: item.default_branch || "main",
    links: projectLinkFields(item),
  };
}

export function projectContext(server, project) {
  const command = `cd ${quote(project.workspace)} && GIT_OPTIONAL_LOCKS=0 git status --short --branch`;
  const { dev_url, deploy_url, deploy_label, dev_entry } = project.links;
  return [
    `SSH target: ${server.ssh}`,
    `Project ID: ${project.id}`,
    `Development checkout: ${project.workspace}`,
    `Shared media: ${project.media}`,
    `Import receipts: ${project.receipts}`,
    project.origin && `Private Git origin: ${project.origin}`,
    dev_entry && `Development entry: ${dev_entry}`,
    dev_url && `Preview URL: ${dev_url}`,
    deploy_url && `Deployment URL${deploy_label ? ` (${deploy_label})` : ""}: ${deploy_url}`,
    `Read-only Git status: ssh -o BatchMode=yes -o StrictHostKeyChecking=yes ${quote(server.ssh)} ${quote(command)}`,
  ].filter(Boolean);
}

function otherWorktrees(records, currentPath) {
  const worktrees = [];
  let current;
  for (const field of records) {
    if (field.startsWith("worktree ")) {
      current = { path: field.slice(9) };
      worktrees.push(current);
    } else if (current && field.startsWith("HEAD ")) {
      current.commit = field.slice(5, 12);
    } else if (current && field.startsWith("branch refs/heads/")) {
      current.branch = field.slice(18);
    } else if (current && /^prunable(?: |$)/.test(field)) {
      current.prunable = true;
    }
  }
  return worktrees.filter(tree => tree.path !== currentPath && tree.commit);
}

export class Projects {
  constructor(location, scripts) {
    this.file = location;
    this.scripts = scripts;
    this.projects = new Map();
  }

  async config() {
    const saved = await optionalRead(this.file);
    const preferences = saved ? JSON.parse(saved) : {};
    const primary = await localProfile();
    const target = preferences.server ?? primary.server;
    const server = target ? verifyServer(target) : null;
    return {
      server,
      dsh: preferences.dsh || "",
      workspaceDirectory: preferences.workspaceDirectory
        || await existingWorkspaceDirectory()
        || workspacesDirectory,
      ...await inboxSettings(server, this.file, primary),
    };
  }

  async load(settings) {
    const { server, dsh, profile } = settings ?? await this.config();
    const registry = server ? parse(await remote(server, "/bin/cat " + quote(server.registry))) : {};
    const projects = Object.entries(registry.projects ?? {}).map(projectRecord);
    this.projects = new Map(projects.map(project => [project.id, project]));
    const harness = await findHarness(dsh);
    return {
      server, dsh, projects, harness: Boolean(harness),
      inboxes: Object.keys(profile.inboxes ?? {}),
    };
  }

  async connect(next) {
    const server = verifyServer(next);
    const dsh = typeof next.dsh === "string" ? next.dsh.trim() : "";
    if (dsh && !isAbsolute(dsh)) throw new Error(t("dshAbsolute"));
    if (dsh && !await executable([dsh])) throw new Error(t("dshNotFound"));
    const inbox = await inboxSettings(server, this.file, await localProfile());
    const workspaceDirectory = await validateWorkspaceDirectory(next.workspaceDirectory, inbox.profile.inboxes);
    const result = await this.load({ server, dsh, ...inbox });
    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(this.file, JSON.stringify({ server, dsh, workspaceDirectory }, null, 2), { mode: 0o600 });
    return result;
  }

  get(id) {
    const project = this.projects.get(id);
    if (!project) throw new Error(t("selectProject"));
    return project;
  }

  async context(id) {
    const project = this.get(id);
    const { server } = await this.config();
    return [project.name, ...projectContext(server, project)].join("\n");
  }

  async status(id) {
    const { server, profile, inboxConfig } = await this.config();
    const project = this.get(id);
    const status = [
      "set -e",
      `cd ${quote(project.workspace)}`,
      "git branch --show-current",
      "git show -s --format=%h%n%cs%n%s HEAD",
      "GIT_OPTIONAL_LOCKS=0 git status --porcelain=v1 | wc -l",
      `find ${quote(project.media)} -type f | wc -l`,
      'printf "\\0%s\\0" "$(git rev-parse --show-toplevel)"',
      "git worktree list --porcelain -z",
    ].join("\n");
    const [summary, root, ...records] = (await remote(server, status)).split("\0");
    const [branch, commit, commitDate, commitSubject, dirty, media] = summary.split("\n");
    const inbox = this.inbox(id, server, profile);
    const count = inbox ? await this.runImporter("pending", id, inboxConfig)
      .then(output => Number(output.trim().split(/\s/)[0]))
      .then(value => Number.isSafeInteger(value) && value >= 0 ? value : null)
      .catch(() => null) : 0;
    return {
      branch: branch || "Detached HEAD", commit, commitDate, commitSubject, changes: Number(dirty),
      media: Number(media), inbox: inbox?.path || "", pending: count, reclaim: !!inbox?.reclaim,
      worktrees: otherWorktrees(records, root),
    };
  }

  inbox(id, server, profile) {
    if (server.ssh !== profile.server?.ssh || server.registry !== profile.server?.registry) return null;
    return profile.inboxes?.[id] ?? null;
  }

  async importNow(id) {
    this.get(id);
    const { server, profile, inboxConfig } = await this.config();
    if (!this.inbox(id, server, profile)) throw new Error(t("enableInboxFirst"));
    return this.runImporter("run", id, inboxConfig);
  }

  async runImporter(action, id, config) {
    const python = await pythonForImporter();
    const args = ["-B", join(this.scripts, "portside_import.py"), action, id, "--config", config];
    try {
      return (await run(python, args, { timeout: action === "pending" ? 8000 : 4 * 60 * 60 * 1000 })).trim();
    } catch (error) {
      const detail = error.stderr?.trim() || error.message;
      throw new Error(detail.replace("本机原件保留，请改名后重试。", t("inboxConflictHint")));
    }
  }

  async enroll(id, reclaim) {
    this.get(id);
    const { server, inboxConfig, inboxRoot } = await this.config();
    const python = await pythonForImporter();
    const args = ["-B", join(this.scripts, "setup_client.py"), "--ssh", server.ssh,
      "--registry", server.registry, "--project", id, "--inbox", join(inboxRoot, id),
      "--config", inboxConfig, "--launch-agent"];
    if (reclaim) args.push("--reclaim");
    return run(python, args, { timeout: 30_000 });
  }

  async openInbox(id) {
    const { profile, server } = await this.config();
    const directory = this.inbox(this.get(id).id, server, profile)?.path;
    if (!directory) throw new Error(t("enableInboxFirst"));
    return directory;
  }
}
