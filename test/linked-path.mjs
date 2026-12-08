import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Projects } from "../app/projects.mjs";
import { git, Sync } from "../app/sync.mjs";

const scratch = await mkdtemp(join(tmpdir(), "portside-linked-path-"));
const server = { ssh: "touchskyer@studio.local", registry: "/srv/registry.toml" };
const originURL = "ssh://touchskyer@studio.local/srv/repos/adopted.git";
const project = {
  id: "adopted",
  name: "Adopted",
  origin: originURL,
  defaultBranch: "main",
};

class StubProjects {
  constructor(workspaceDirectory) {
    this.workspaceDirectory = workspaceDirectory;
  }

  config() {
    return Promise.resolve({ server, workspaceDirectory: this.workspaceDirectory, profile: { inboxes: {} } });
  }

  get(id) {
    assert.equal(id, project.id);
    return project;
  }

  load() {
    return Promise.resolve({ projects: [project] });
  }
}

async function makeCheckout(path, remote) {
  await mkdir(path, { recursive: true });
  await git(path, ["init", "--initial-branch=main"]);
  await writeFile(join(path, "README.md"), "linked checkout\n");
  await git(path, ["add", "README.md"]);
  await git(path, ["-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-m", "Initial"]);
  await git(path, ["remote", "add", "origin", remote]);
}

const workspace = join(scratch, "Portside");
const checkout = join(workspace, project.id);
const links = join(scratch, "links.json");
await makeCheckout(checkout, originURL);
await writeFile(links, "{}\n");

const projects = new StubProjects(workspace);
const sync = new Sync(projects, links);
const found = await sync.local(server, project, workspace);
assert.equal(await realpath(found), await realpath(checkout), "same-origin checkout in the workspace folder should be adopted");
assert.equal(JSON.parse(await readFile(links, "utf8"))[sync.key(server, project.id)], found);

const other = join(scratch, "other", project.id);
await makeCheckout(other, "ssh://touchskyer@studio.local/srv/repos/other.git");
const noMatch = new Sync(new StubProjects(join(scratch, "other")), join(scratch, "other-links.json"));
assert.equal(await noMatch.local(server, project, join(scratch, "other")), undefined, "different origins must not be adopted");

const missing = new Sync(new StubProjects(join(scratch, "missing")), join(scratch, "missing-links.json"));
assert.equal(await missing.local(server, project, join(scratch, "missing")), undefined, "absent checkouts must not be adopted");

console.log("Sync: existing same-origin checkout in the workspace folder is adopted automatically.");
