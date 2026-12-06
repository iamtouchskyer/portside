import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Projects } from "../app/projects.mjs";
import { git, inspectFolder, machineStatus, Sync } from "../app/sync.mjs";

const { PORTSIDE_TEST_SYNC_REGISTRY: registry, PORTSIDE_TEST_SYNC_SSH: ssh } = process.env;
assert(registry && ssh, "Provide the isolated Studio test registry and SSH target.");
const scratch = await mkdtemp(join(tmpdir(), "portside-clients-"));
const server = { registry, ssh };
const initialLinks = { dev_url: "http://studio.local:8765/dev", deploy_url: "", deploy_label: "", dev_entry: "pages/index.html" };

async function client(name, connection = server) {
  const config = join(scratch, name + ".json");
  const workspaceDirectory = join(scratch, "Portside-Workspaces");
  await writeFile(config, JSON.stringify({ server: connection, workspaceDirectory }));
  const projects = new Projects(config, "");
  await projects.load();
  return { projects, sync: new Sync(projects, join(scratch, name + "-sync.json")) };
}

async function commit(directory, text, message) {
  await writeFile(join(directory, "README.md"), text);
  await git(directory, ["add", "README.md"]);
  await git(directory, ["-c", "user.name=Portside Test", "-c", "user.email=portside-test@localhost", "commit", "-m", message]);
  return git(directory, ["rev-parse", "HEAD"]);
}

async function verifyFolderImport(firstClient, secondClient) {
  const folder = join(scratch, "普通项目 folder");
  await mkdir(join(folder, "pages"), { recursive: true });
  await mkdir(join(folder, "node_modules"));
  await writeFile(join(folder, "pages", "课程.txt"), "preserve notes\n");
  await writeFile(join(folder, ".gitignore"), "private.txt\n");
  await writeFile(join(folder, ".env"), "EXAMPLE_TEST=local\n");
  await writeFile(join(folder, ".env.example"), "EXAMPLE_TEST=\n");
  await writeFile(join(folder, "private.txt"), "local-only\n");
  await writeFile(join(folder, "node_modules", "dependency.js"), "generated\n");
  const selection = await inspectFolder(folder);
  assert.equal(selection.commit, null);
  const original = await readdir(folder);
  const created = await firstClient.sync.share(folder, "folder-project", "Folder Project", selection.commit, initialLinks);
  assert.deepEqual(await readdir(folder), original);
  assert.equal(created.localCheckout, await realpath(join(scratch, "Portside-Workspaces/folder-project")));
  assert.deepEqual(await readdir(created.localCheckout).then(files => files.sort()), [".env.example", ".git", ".gitignore", "pages"]);
  const projects = (await secondClient.projects.load()).projects;
  assert.equal(projects.find(project => project.id === created.id).name, "Folder Project");
  assert.equal((await secondClient.projects.status(created.id)).commit, created.commit.slice(0, 7));
  assert.equal((await secondClient.sync.describe(created.id)).copy, false);
  const clone = await secondClient.sync.copy(created.id, join(scratch, "folder-clones"));
  assert.deepEqual((await readdir(clone)).sort(), [".env.example", ".git", ".gitignore", "pages"]);
  assert.equal(await readFile(join(clone, "pages", "课程.txt"), "utf8"), "preserve notes\n");
  assert.equal(await git(clone, ["rev-list", "--count", "HEAD"]), "1");
  await firstClient.projects.load();
  assert.equal((await firstClient.sync.describe(created.id)).copy, true);
  await assert.rejects(firstClient.sync.share(folder, created.id, "Duplicate", null), /已有这个项目 ID/);
  const nested = join(folder, "independent");
  await mkdir(nested);
  await git(nested, ["init", "--initial-branch=main"]);
  await commit(nested, "nested source\n", "Independent project");
  await assert.rejects(firstClient.sync.share(folder, "nested-project", "Nested", null), /独立 Git 仓库/);
  assert.equal((await secondClient.projects.load()).projects.some(project => project.id === "nested-project"), false);
  await verifyProjectLinks(firstClient, secondClient, created.id);
}

async function verifyProjectLinks(firstClient, secondClient, id) {
  const prior = secondClient.projects.get(id);
  assert.deepEqual(prior.links, initialLinks);
  const saved = { ...initialLinks, deploy_url: "https://example.test/served", deploy_label: "Shared site" };
  await secondClient.sync.saveProjectLinks(id, saved, initialLinks);
  await firstClient.projects.load();
  assert.deepEqual(firstClient.projects.get(id), { ...prior, links: saved });
  await assert.rejects(firstClient.sync.saveProjectLinks(id, initialLinks, initialLinks), /已被更新/);
  await assert.rejects(secondClient.sync.saveProjectLinks(id, { ...saved, deploy_url: "file:///tmp/site" }, saved), /HTTP 或 HTTPS/);
}

async function verifyCopyDestination(client, id) {
  const parent = join(scratch, "second");
  const destination = join(parent, id);
  await mkdir(destination, { recursive: true });
  const file = join(destination, "existing.txt");
  await writeFile(file, "original files\n");
  await assert.rejects(client.sync.copy(id, parent), /工作副本位置已被占用/);
  assert.equal(await readFile(file, "utf8"), "original files\n");
  assert.deepEqual(await readdir(destination), ["existing.txt"]);
  return client.sync.copy(id, join(scratch, "workspaces"));
}

async function verifyExistingClone(id, checkout, connection, previousLinks) {
  const config = join(scratch, "relink.json");
  const links = join(scratch, "relink-sync.json");
  await writeFile(config, JSON.stringify({ server: connection, workspaceDirectory: join(scratch, "Portside-Workspaces") }));
  await writeFile(links, JSON.stringify(previousLinks));
  const projects = new Projects(config, "");
  await projects.load();
  const sync = new Sync(projects, links);
  const file = join(checkout, "README.md");
  await writeFile(file, "uncommitted source\n");
  assert.equal((await sync.describe(id)).path, await realpath(checkout));
  await assert.rejects(sync.copy(id, join(checkout, "..")), /已有本机工作副本/);
  assert.equal((await sync.describe(id)).dirty, true);
  assert.equal(await readFile(file, "utf8"), "uncommitted source\n");
  await projects.load();
  assert.equal((await sync.describe(id)).path, await realpath(checkout));
  const linked = await sync.links();
  const current = Object.entries(linked).filter(([key]) => JSON.parse(key)[0] === connection.ssh);
  assert.equal(current.length, 1);
  assert.equal(current[0][1], await realpath(checkout));
}

const a = await client("a");
const alternative = { ...server, ssh: ssh.split("@").at(-1) };
const b = await client("b", alternative);
const source = join(scratch, "original");
await mkdir(source);
await git(source, ["init", "--initial-branch=main"]);
const initial = await commit(source, "from first client\n", "Initial commit");
await writeFile(join(source, "README.md"), "uncommitted source\n");
await assert.rejects(a.sync.share(source, "dirty-project", "Dirty Project", initial), /请先提交|Commit them first/);
assert.equal((await a.projects.load()).projects.some(project => project.id === "dirty-project"), false);
await writeFile(join(source, "README.md"), "from first client\n");
const first = await a.sync.share(source, "verification-project", "Verification Project", initial);
assert.equal(first.commit, initial);
assert.equal((await b.projects.load()).projects[0].name, "Verification Project");
assert.equal((await b.sync.describe(first.id)).copy, false);
const checkout = await verifyCopyDestination(b, first.id);
assert.equal(await readFile(join(checkout, "README.md"), "utf8"), "from first client\n");
assert.equal((await b.sync.describe(first.id)).same, true);

const second = await commit(checkout, "from second client\n", "Update on second client");
await b.sync.change(first.id, "push");
await a.projects.load();
assert.equal((await a.sync.describe(first.id)).same, false);
await a.sync.change(first.id, "pull");
assert.equal(await readFile(join(source, "README.md"), "utf8"), "from second client\n");
assert.equal(await git(source, ["rev-parse", "HEAD"]), second);
assert.equal((await a.projects.status(first.id)).commit, initial.slice(0, 7));
await a.sync.updateStudio(first.id);
assert.equal((await a.projects.status(first.id)).commit, second.slice(0, 7));

await commit(source, "third from first\n", "Advance first");
await a.sync.change(first.id, "push");
await commit(checkout, "diverged second\n", "Diverge second");
await assert.rejects(b.sync.change(first.id, "push"), /(fetch first|non-fast-forward|rejected)/);
await assert.rejects(b.sync.change(first.id, "pull"), /(fast-forward|fast forward)/);
assert.equal(await readFile(join(checkout, "README.md"), "utf8"), "diverged second\n");
await verifyExistingClone(first.id, checkout, { ...server, ssh: ssh.split("@").at(-1) }, await b.sync.links());
await assert.rejects(b.sync.change(first.id, "pull"), /本机修改/);
assert.equal(await readFile(join(checkout, "README.md"), "utf8"), "uncommitted source\n");

const host = await machineStatus(server);
assert(host.name && Number.isFinite(host.freeGiB) && host.freeGiB > 0);
await verifyFolderImport(a, b);
console.log("Studio: project links, Git sync, occupied directory protection, and same-origin relinking verified.");
