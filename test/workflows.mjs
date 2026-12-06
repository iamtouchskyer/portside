import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { _electron } from "playwright";
import { quote, run } from "../app/process.mjs";
import { remote } from "../app/projects.mjs";
import { git } from "../app/sync.mjs";
import { executablePath } from "./app-binary.mjs";

const testEnvironment = { ...process.env };
delete testEnvironment.ELECTRON_RUN_AS_NODE;

const registry = process.env.PORTSIDE_TEST_WORKFLOW_REGISTRY;
const ssh = process.env.PORTSIDE_TEST_WORKFLOW_SSH;
assert(ssh && registry && dirname(registry).includes("/.workflow-verify-"));
const studio = { ssh, registry };
const remoteRoot = dirname(registry);
const local = await mkdtemp(join(tmpdir(), "portside-workflows-"));
const clients = [];
const projectId = "audit-project";
const root = join(remoteRoot, projectId);

function button(client, name) {
  return client.page.getByRole("button", { name, exact: true });
}

async function openClient(name) {
  const home = join(local, name, "home");
  const config = join(home, ".config/portside");
  await mkdir(config, { recursive: true });
  const missing = join(remoteRoot, "missing.toml");
  await writeFile(join(config, "config.toml"), `[server]\nssh = "${ssh}"\nregistry = "${missing}"\n`);
  const profile = join(local, name, "profile");
  const app = await _electron.launch({
    args: ["--verify-window", "--user-data-dir=" + profile],
    executablePath,
    env: { ...testEnvironment, HOME: home },
  });
  const client = { app, home, profile, page: await app.firstWindow(), errors: [] };
  clients.push(client);
  client.page.on("pageerror", error => client.errors.push(error.message));
  await client.page.getByText("连接中断", { exact: true }).waitFor();
  await button(client, "连接设置").click();
  await client.page.locator("#registry").fill(missing);
  await button(client, "连接并保存").click();
  await client.page.locator("#settings-message").waitFor();
  await client.page.locator("#registry").fill(registry);
  await button(client, "连接并保存").click();
  await client.page.locator("#settings").waitFor({ state: "hidden" });
  await client.page.getByText("登记表中还没有项目。", { exact: true }).waitFor();
  return client;
}

async function pick(client, folder) {
  await client.app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async (window, options) => {
      globalThis.pickerDefault = options.defaultPath;
      return { canceled: false, filePaths: [path] };
    };
  }, folder);
}

async function importProject(client, folder, id, label) {
  await pick(client, folder);
  await button(client, "导入本机文件夹").click();
  await button(client, "选择文件夹").click();
  await client.page.locator("#share-source").waitFor();
  await client.page.locator("#share-id").fill(id);
  await client.page.locator("#share-title").fill(label);
  await button(client, "导入到 Studio").click();
  await client.page.getByRole("heading", { name: label, exact: true }).waitFor({ timeout: 35000 });
  await client.page.locator("#commit").filter({ hasText: /^[0-9a-f]{7,}$/ }).waitFor();
}

async function clone(client, parent, defaultPath = join(client.home, "Portside-Workspaces")) {
  await mkdir(parent);
  await pick(client, parent);
  await button(client, "同步到本机").click();
  await client.page.locator("#sync-state").filter({ hasText: "已同步" }).waitFor();
  assert.equal(await client.app.evaluate(() => globalThis.pickerDefault), defaultPath);
  return join(parent, projectId);
}

async function configureWorkspace(client) {
  const directory = join(client.home, "我的 Code");
  await mkdir(directory);
  await button(client, "连接设置").click();
  const field = client.page.getByLabel("本机工作副本目录");
  assert.equal(await field.inputValue(), join(client.home, "Portside-Workspaces"));
  await field.fill(join(client.home, "Portside-Inbox"));
  await button(client, "连接并保存").click();
  await client.page.getByText("工作副本目录位于资料收件箱内。请选择其他本机文件夹。", { exact: true }).waitFor();
  await pick(client, directory);
  await client.page.getByRole("dialog", { name: "连接设置" }).getByRole("button", { name: "选择文件夹" }).click();
  await client.page.waitForFunction(value => document.querySelector("#workspace-directory").value === value, directory);
  await button(client, "连接并保存").click();
  await client.page.locator("#settings").waitFor({ state: "hidden" });
  await client.page.reload();
  await button(client, "连接设置").click();
  assert.equal(await field.inputValue(), directory);
  await client.page.keyboard.press("Escape");
  return directory;
}

async function inboxCopy(client, defaultPath) {
  const inbox = join(client.home, "Portside-Inbox");
  const destination = join(inbox, projectId);
  await mkdir(destination, { recursive: true });
  const file = join(destination, "lecture.txt");
  await writeFile(file, "local course material\n");
  await pick(client, inbox);
  await button(client, "同步到本机").click();
  const feedback = client.page.locator("#sync-feedback");
  await feedback.filter({ hasText: /^这个位置和资料收件箱重叠/ }).waitFor();
  assert.equal(await client.app.evaluate(() => globalThis.pickerDefault), defaultPath);
  assert.deepEqual(await readdir(destination), ["lecture.txt"]);
  assert.equal(await readFile(file, "utf8"), "local course material\n");
}

async function commit(path, contents) {
  await writeFile(join(path, "README.md"), contents);
  await git(path, ["add", "README.md"]);
  await git(path, ["-c", "user.name=Portside Audit", "-c", "user.email=portside-audit@localhost", "commit", "-m", "Audit update"]);
  return git(path, ["rev-parse", "--short", "HEAD"]);
}

async function gitWorkflow(a, b) {
  const defaultPath = await configureWorkspace(a);
  const plain = join(local, "普通本机文件夹");
  await mkdir(plain);
  await writeFile(join(plain, "README.md"), "plain folder contents\n");
  await importProject(a, plain, projectId, "Audit project");
  assert.deepEqual(await readdir(plain), ["README.md"]);
  await a.page.locator("#sync-state").filter({ hasText: "已同步" }).waitFor();
  await a.page.locator("#sync-path").filter({ hasText: join(defaultPath, projectId) }).waitFor();
  await rm(join(defaultPath, projectId), { recursive: true, force: true });
  await button(a, "刷新").click();
  await button(a, "同步到本机").waitFor();
  await button(b, "Audit project").waitFor({ timeout: 30000 });
  await button(b, "Audit project").click();
  await inboxCopy(a, defaultPath);
  const first = await clone(a, join(local, "clones-a"), defaultPath);
  assert.equal(JSON.parse(await readFile(join(a.profile, "connection.json"), "utf8")).workspaceDirectory, defaultPath);
  const second = await clone(b, join(local, "clones-b"));
  const revision = await commit(first, "first client update\n");
  await button(a, "推送提交").click();
  await a.page.locator("#sync-feedback").filter({ hasText: "已推送提交" }).waitFor();
  await writeFile(join(second, "README.md"), "unsaved second client\n");
  await button(b, "拉取").click();
  await b.page.locator("#sync-feedback").filter({ hasText: "请先提交或暂存本机修改" }).waitFor();
  assert.equal(await readFile(join(second, "README.md"), "utf8"), "unsaved second client\n");
  await git(second, ["restore", "README.md"]);
  await button(b, "拉取").click();
  await b.page.locator("#sync-feedback").filter({ hasText: "拉取完成" }).waitFor();
  assert.equal(await readFile(join(second, "README.md"), "utf8"), "first client update\n");
  await button(a, "更新 Studio 工作区").click();
  await a.page.locator("#commit").filter({ hasText: revision }).waitFor();
  assert.equal(await remote(studio, "/bin/cat " + quote(join(root, "worktrees/dev/README.md"))), "first client update\n");
  await rename(second, join(local, "moved-checkout"));
  await button(b, "刷新").click();
  assert.equal(await readFile(join(await clone(b, join(local, "recovered-b")), "README.md"), "utf8"), "first client update\n");
  console.log("App UI: saved sync folder across reload and one-time override, inbox protection, clone, push, pull, and Studio update.");
}

async function committedProject(client) {
  const path = join(local, "existing-repo");
  await mkdir(path);
  await git(path, ["init", "--initial-branch=main"]);
  await commit(path, "first committed state\n");
  const revision = await commit(path, "second committed state\n");
  await writeFile(join(path, "README.md"), "uncommitted local version\n");
  await pick(client, path);
  await button(client, "导入本机文件夹").click();
  await button(client, "选择文件夹").click();
  await client.page.locator("#share-source").waitFor();
  assert.equal(await button(client, "导入到 Studio").isDisabled(), true);
  await client.page.getByText("这个仓库有未提交修改。请先提交，或明确选择只导入已提交版本。", { exact: true }).waitFor();
  await client.page.locator("#share-dirty").check();
  await client.page.locator("#share-id").fill("audit-existing");
  await client.page.locator("#share-title").fill("Audit existing project");
  await button(client, "导入到 Studio").click();
  await client.page.getByRole("heading", { name: "Audit existing project", exact: true }).waitFor({ timeout: 35000 });
  await client.page.locator("#commit").filter({ hasText: revision }).waitFor();
  assert.equal(await git(path, ["rev-list", "--count", "HEAD"]), "2");
  assert.equal(await readFile(join(path, "README.md"), "utf8"), "uncommitted local version\n");
  assert.equal(await remote(studio, "/bin/cat " + quote(join(remoteRoot, "audit-existing/worktrees/dev/README.md"))), "second committed state\n");
  await button(client, "Audit project").click();
}

async function waitFor(check, timeout = 45000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 750));
  }
  throw new Error("Timed out waiting for the scheduled inbox import.");
}

async function stopScheduled(client) {
  const directory = join(client.home, "Library/LaunchAgents");
  const names = await readdir(directory).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const name of names) {
    assert.match(name, /^local\.portside-import\.[a-f0-9]{12}\.plist$/);
    await run("/bin/launchctl", ["bootout", `gui/${process.getuid()}/${name.slice(0, -6)}`]).catch(() => {});
  }
}

async function verifyReceipt(name, body) {
  const digest = createHash("sha256").update(body).digest("hex");
  const file = createHash("sha256").update(`inbox/${name}\0${digest}`).digest("hex") + ".json";
  const record = JSON.parse(await remote(studio, "/bin/cat " + quote(join(root, "imports", file))));
  assert.equal(record.sha256, digest);
  assert.equal(record.status, "verified");
  assert.equal(record.size, Buffer.byteLength(body));
}

async function automaticInbox(client, reclaim) {
  await client.page.locator("#reclaim").setChecked(reclaim);
  await button(client, "启用本机收件箱").click();
  await client.page.locator("#inbox-location").waitFor();
  const path = await client.page.locator("#inbox-path").textContent();
  assert(path.startsWith(client.home));
  const entry = reclaim ? "reclaim.txt" : "retain.txt";
  const body = "audit " + entry;
  const target = join(root, "media/inbox", entry);
  const localFile = join(path, entry);
  const [config] = await readdir(join(client.profile, "inbox-configs"));
  await appendFile(join(client.profile, "inbox-configs", config), "settle_seconds = 0\n");
  await writeFile(localFile, body);
  await waitFor(async () => await remote(studio, "test -f " + quote(target) + " && /bin/cat " + quote(target))
    .then(text => text === body).catch(() => false));
  await waitFor(async () => await verifyReceipt(entry, body).then(() => true).catch(() => false));
  if (reclaim) await waitFor(() => stat(localFile).then(() => false).catch(error => error.code === "ENOENT"));
  else assert.equal(await readFile(localFile, "utf8"), body);
  await button(client, "刷新").click();
  await client.page.locator("#inbox-count").filter({ hasText: "0 待导入" }).waitFor();
  await stopScheduled(client);
  return path;
}

async function setAppLanguage(client, language) {
  await client.page.locator("#appearance-open").click();
  await client.page.locator("#app-language").selectOption(language);
  await client.page.waitForFunction(async value => (await window.portside.appearance()).language === value, language);
  await client.page.locator("#appearance-close").click();
}

async function conflictInbox(client, path) {
  const file = join(path, "retain.txt");
  await writeFile(file, "different local file");
  await writeFile(join(path, "unfinished.part"), "skip partial download");
  await button(client, "刷新").click();
  await client.page.locator("#inbox-count").filter({ hasText: "1 待导入" }).waitFor();
  await setAppLanguage(client, "en");
  await button(client, "Import now").click();
  await client.page.locator("#inbox-message").filter({ hasText: "The local original was kept. Rename it and try again." }).waitFor();
  assert.equal(await readFile(file, "utf8"), "different local file");
  await setAppLanguage(client, "zh-CN");
  await rename(file, join(path, "renamed.txt"));
  await button(client, "立即导入").click();
  await client.page.locator("#inbox-message").filter({ hasText: "verified" }).waitFor();
  await verifyReceipt("renamed.txt", "different local file");
  await client.page.locator("#inbox-count").filter({ hasText: "0 待导入" }).waitFor();
}

async function connectionRecovery(client) {
  const holding = registry + ".held";
  await remote(studio, "/bin/mv " + quote(registry) + " " + quote(holding));
  try {
    await button(client, "刷新").click();
    await client.page.getByText("离线缓存", { exact: true }).waitFor();
    await button(client, "Audit project").waitFor();
    await client.page.getByRole("heading", { name: "Audit project", exact: true }).waitFor();
  } finally {
    await remote(studio, "/bin/mv " + quote(holding) + " " + quote(registry));
  }
  await button(client, "刷新").click();
  await button(client, "Audit project").waitFor();
  await client.page.getByText("局域网已连接", { exact: true }).waitFor();
  await client.page.reload();
  await button(client, "Audit project").waitFor();
  assert.deepEqual(client.errors, []);
}

try {
  const a = await openClient("A");
  const b = await openClient("B");
  await gitWorkflow(a, b);
  await committedProject(a);
  const retained = await automaticInbox(a, false);
  await automaticInbox(b, true);
  await conflictInbox(a, retained);
  await connectionRecovery(a);
  assert.deepEqual(b.errors, []);
  console.log("App UI: invalid settings recovery, committed Git history, actual scheduled import, checksum receipts, retain/reclaim, same-name conflict, renamed retry, reconnect and reload.");
} finally {
  await Promise.allSettled(clients.flatMap(client => [stopScheduled(client), client.app.close()]));
  await rm(local, { recursive: true, force: true });
}
