import { t } from "./locale.mjs";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { parse, stringify } from "smol-toml";
import { environment, quote, run } from "./process.mjs";
import { projectLinkFields, remote } from "./projects.mjs";
import { copyWorkspace } from "./workspace-copy.mjs";

const gitEnvironment = {
  ...environment,
  GIT_TERMINAL_PROMPT: "0",
  GIT_SSH_COMMAND: "ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=5",
};
const projectID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function git(directory, args, network = false, timeout = network ? 240_000 : 10000) {
  return run("/usr/bin/git", directory ? ["-C", directory, ...args] : args, {
    env: network ? { ...gitEnvironment, GIT_ALLOW_PROTOCOL: "ssh" } : gitEnvironment,
    timeout,
  }).then(value => value.trim());
}

function origin(project, server) {
  const url = new URL(project.origin);
  const path = decodeURIComponent(url.pathname);
  if (url.protocol !== "ssh:" || !posix.isAbsolute(path) || url.password) {
    throw new Error(t("noGitOrigin"));
  }
  return sshURL(server, path);
}

function sshURL(server, path) {
  if (!posix.isAbsolute(path) || /[\0\r\n]/.test(path)) throw new Error(t("invalidUpload"));
  const url = new URL(`ssh://${server.ssh}`);
  url.pathname = path;
  return url.href;
}

export async function inspectFolder(folder) {
  const root = await realpath(folder);
  if (!(await lstat(root)).isDirectory()) throw new Error(t("selectFolder"));
  const gitEntry = await lstat(join(root, ".git")).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!gitEntry) {
    const bare = await git(root, ["rev-parse", "--is-bare-repository"]).catch(() => "");
    if (bare === "true") throw new Error(t("selectGitDirectory"));
    return { path: root, branch: "main", commit: null };
  }
  const base = await git(root, ["rev-parse", "--show-toplevel"]);
  if (base !== root) throw new Error(t("selectGitRoot"));
  const [branch, commit, dirty] = await Promise.all([
    git(root, ["branch", "--show-current"]),
    git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]).catch(error => {
      if (error.code !== 1) throw error;
      return null;
    }),
    git(root, ["status", "--porcelain"]),
  ]);
  if (!branch) throw new Error(t("switchShareBranch"));
  return { path: root, branch, commit, dirty: Boolean(dirty) };
}

async function register(server, action, ticket, request) {
  const script = posix.join(posix.dirname(server.registry), "scripts/project_share.py");
  const invocation = ["/usr/bin/python3", "-B", script, action, ticket, JSON.stringify({ ...request, name: posix.basename(server.registry) })];
  return JSON.parse(await remote(server, invocation.map(quote).join(" "), { timeout: 240_000 }));
}

async function registryState(server) {
  const raw = await remote(server, "/bin/cat " + quote(server.registry));
  return { document: parse(raw), revision: createHash("sha256").update(raw).digest("hex") };
}

async function registrySnapshot(server, id) {
  const { document, revision } = await registryState(server);
  if (Object.hasOwn(document.projects ?? {}, id)) throw new Error(t("duplicateProject"));
  return revision;
}

async function publishBranch(server, id, title, source, links) {
  const ticket = randomUUID().replaceAll("-", "");
  const payload = { id, title, ssh: server.ssh, branch: source.branch, links };
  try {
    const { upload, supports_links } = await register(server, "prepare", ticket, payload);
    if (!supports_links && Object.values(links).some(Boolean)) {
      throw new Error(t("updateShareScript"));
    }
    await git(source.path, ["push", sshURL(server, upload), `${source.commit}:refs/heads/${source.branch}`], true);
    for (let attempt = 0; attempt < 4; attempt++) {
      const revision = await registrySnapshot(server, id);
      const result = await register(server, "finish", ticket, { revision });
      if (result.status === "registered") {
        if (result.commit !== source.commit) throw new Error(t("commitMismatch"));
        return result.commit;
      }
    }
    throw new Error(t("registryBusy"));
  } finally {
    await register(server, "abort", ticket, {}).catch(() => {});
  }
}

async function publishFolder(server, id, title, source, links) {
  const snapshot = await mkdtemp(join(tmpdir(), "lan-folder-import-"));
  try {
    await git(snapshot, ["init", "--template=", `--initial-branch=${source.branch}`]);
    const gitDir = join(snapshot, ".git");
    await mkdir(join(gitDir, "info"), { recursive: true });
    await writeFile(join(gitDir, "info/exclude"), [
      ".DS_Store", "node_modules/", ".venv/", "__pycache__/", ".env", ".env.*",
      "!.env.example", "!.env.sample", "!.env.template",
    ].join("\n") + "\n");
    await git(source.path, [`--git-dir=${gitDir}`, `--work-tree=${source.path}`, "add", "--all"], false, 240_000);
    const modes = await git(snapshot, ["ls-files", "--format=%(objectmode)"]);
    if (modes.split("\n").includes("160000")) throw new Error(t("separateRepos"));
    await git(snapshot, [
      "-c", "user.name=Portside", "-c", "user.email=portside@localhost",
      "-c", "core.hooksPath=/dev/null", "commit", "--no-gpg-sign", "--allow-empty", "-m", "Import local folder",
    ], false, 240_000);
    const commit = await git(snapshot, ["rev-parse", "HEAD"]);
    return await publishBranch(server, id, title, { path: snapshot, branch: source.branch, commit }, links);
  } finally {
    await rm(snapshot, { recursive: true, force: true });
  }
}

export class Sync {
  constructor(projects, file) {
    this.projects = projects;
    this.file = file;
    this.busy = new Set();
    this.queue = Promise.resolve();
  }

  async links() {
    try {
      return JSON.parse(await readFile(this.file, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return {};
      throw error;
    }
  }

  key(server, id) {
    return JSON.stringify([server.ssh, server.registry, id]);
  }

  async linkedPath(server, project, workspaceDirectory = "") {
    const links = await this.links();
    const current = this.key(server, project.id);
    if (links[current]) return { path: links[current], changed: false };
    const url = origin(project, server);
    const expectedPath = new URL(url).pathname;
    let candidate = "";
    for (const [key, path] of Object.entries(links)) {
      try {
        const [, , id] = JSON.parse(key);
        if (id !== project.id) continue;
        await lstat(join(path, ".git"));
        const existing = await git(path, ["remote", "get-url", "origin"]).catch(() => "");
        if (existing === url || existing.replace(/^ssh:\/\/[^/]+/, "") === expectedPath) candidate = path;
      } catch {}
    }
    if (!candidate && workspaceDirectory) {
      const autoPath = join(workspaceDirectory, project.id);
      try {
        await lstat(join(autoPath, ".git"));
        const existing = await git(autoPath, ["remote", "get-url", "origin"]).catch(() => "");
        if (existing === url || existing.replace(/^ssh:\/\/[^/]+/, "") === expectedPath) candidate = autoPath;
      } catch {}
    }
    return { path: candidate, changed: Boolean(candidate) };
  }

  async local(server, project, workspaceDirectory = "") {
    const association = await this.linkedPath(server, project, workspaceDirectory);
    let path = association.path;
    if (!path) return;
    try {
      await lstat(join(path, ".git"));
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      return;
    }
    if (association.changed) await this.remember(server, project, path);
    return path;
  }

  remember(server, project, folder) {
    this.queue = this.queue.catch(() => {}).then(async () => {
      const current = await this.links();
      current[this.key(server, project.id)] = folder;
      await mkdir(dirname(this.file), { recursive: true });
      const temporary = this.file + "." + randomUUID();
      await writeFile(temporary, JSON.stringify(current, null, 2), { mode: 0o600 });
      await rename(temporary, this.file);
    });
    return this.queue;
  }

  async describe(id) {
    const { server, workspaceDirectory } = await this.projects.config();
    const project = this.projects.get(id);
    const path = await this.local(server, project, workspaceDirectory);
    if (!path) return { copy: false, available: Boolean(project.origin) };
    const [branch, local, dirty, upstream] = await Promise.all([
      git(path, ["branch", "--show-current"]),
      git(path, ["rev-parse", "HEAD"]),
      git(path, ["status", "--porcelain"]),
      git(null, ["ls-remote", "--refs", origin(project, server), `refs/heads/${project.defaultBranch}`], true),
    ]);
    const remoteCommit = upstream.split(/\s/)[0];
    return { copy: true, path, branch, local: local.slice(0, 7), remote: remoteCommit.slice(0, 7),
      dirty: Boolean(dirty), same: remoteCommit === local };
  }

  async operation(id, handler) {
    if (this.busy.has(id)) throw new Error(t("syncBusy"));
    this.busy.add(id);
    try {
      return await handler();
    } finally {
      this.busy.delete(id);
    }
  }

  copy(id, folder) {
    return this.operation(id, async () => {
      const { server, profile, workspaceDirectory } = await this.projects.config();
      const project = this.projects.get(id);
      if (await this.local(server, project, workspaceDirectory)) throw new Error(t("checkoutExists"));
      const path = await copyWorkspace(folder ?? workspaceDirectory, project, profile.inboxes, origin(project, server), git);
      await this.remember(server, project, path);
      return path;
    });
  }

  change(id, action) {
    return this.operation(id, async () => {
      const { server, workspaceDirectory } = await this.projects.config();
      const project = this.projects.get(id);
      const path = await this.local(server, project, workspaceDirectory);
      if (!path) throw new Error(t("checkoutRequired"));
      const branch = await git(path, ["branch", "--show-current"]);
      if (branch !== project.defaultBranch) throw new Error(t("switchBranch", { branch: project.defaultBranch }));
      const url = origin(project, server);
      if (action === "pull") {
        if (await git(path, ["status", "--porcelain"])) throw new Error(t("stashBeforePull"));
        await git(path, ["pull", "--ff-only", url, branch], true);
      } else {
        await git(path, ["push", url, `HEAD:refs/heads/${branch}`], true);
      }
    });
  }

  updateStudio(id) {
    return this.operation(id, async () => {
      const { server } = await this.projects.config();
      const project = this.projects.get(id);
      const repo = decodeURIComponent(new URL(origin(project, server)).pathname);
      const branch = quote(project.defaultBranch);
      const publishScript = posix.join(posix.dirname(server.registry), "scripts/publish_site.py");
      const registryName = posix.basename(server.registry);
      const command = [
        "set -e",
        `cd ${quote(project.workspace)}`,
        `test "$(git branch --show-current)" = ${branch} || { echo ${quote(t("studioBranchMismatch"))} >&2; exit 1; }`,
        `test -z "$(git status --porcelain)" || { echo ${quote(t("studioDirty"))} >&2; exit 1; }`,
        `git pull --ff-only -- ${quote(repo)} ${branch}`,
        `if [ -f ${quote(publishScript)} ]; then /usr/bin/python3 -B ${quote(publishScript)} ${quote(project.id)} --registry ${quote(registryName)} --no-pull >/dev/null 2>&1 || true; fi`,
      ].join("\n");
      return remote(server, command, { timeout: 240_000 });
    });
  }

  saveProjectLinks(id, fields, expected) {
    return this.operation(id, async () => {
      this.projects.get(id);
      const { server } = await this.projects.config();
      const links = projectLinkFields(fields);
      const original = JSON.stringify(projectLinkFields(expected));
      const ticket = randomUUID().replaceAll("-", "");
      for (let attempt = 0; attempt < 4; attempt++) {
        const { document, revision } = await registryState(server);
        const item = document.projects?.[id];
        if (!item || JSON.stringify(projectLinkFields(item)) !== original) {
          throw new Error(t("staleLinks"));
        }
        Object.assign(item, links);
        const result = await register(server, "write-registry", ticket, {
          revision, contents: stringify(document),
        });
        if (result.status === "saved") return links;
      }
      throw new Error(t("registryBusy"));
    });
  }

  share(folder, id, label, expected, fields, allowDirty = false) {
    return this.operation(id, async () => {
      if (!projectID.test(id) || id.length > 60 || typeof label !== "string" || !label.trim() || label.length > 80) {
        throw new Error(t("invalidProjectId"));
      }
      const { server } = await this.projects.config();
      const links = projectLinkFields(fields);
      const source = await inspectFolder(folder);
      if (source.dirty && !allowDirty) throw new Error(t("dirtyImportRequired"));
      if (source.commit !== expected) throw new Error(t("sourceChanged"));
      await registrySnapshot(server, id);
      const title = label.trim();
      const commit = source.commit
        ? await publishBranch(server, id, title, source, links)
        : await publishFolder(server, id, title, source, links);
      if (source.commit) {
        await this.remember(server, { id }, source.path);
        return { id, commit, localCheckout: source.path };
      }
      try {
        const { workspaceDirectory, profile } = await this.projects.config();
        await this.projects.load();
        const project = this.projects.get(id);
        const localCheckout = await copyWorkspace(
          workspaceDirectory, project, profile.inboxes, origin(project, server), git,
        );
        await this.remember(server, project, localCheckout);
        return { id, commit, localCheckout };
      } catch (error) {
        return { id, commit, localCheckout: "", localCheckoutError: error.message };
      }
    });
  }
}

export async function machineStatus(server) {
  const command = [
    "/bin/hostname -s",
    "/usr/bin/uname -sm",
    "/usr/bin/uptime",
    `/bin/df -Pk ${quote(posix.dirname(server.registry))} | /usr/bin/awk 'END {print $4}'`,
  ].join("\n");
  const [name, system, uptime, kilobytes] = (await remote(server, command)).trim().split("\n");
  const load = uptime.match(/load averages?:\s*([0-9.]+)/)?.[1];
  return { name, system, load, freeGiB: Math.round(Number(kilobytes) / 1024 ** 2) };
}
