import { createChat } from "./chat.mjs";
import { SyncPanel } from "./sync-panel.mjs";
import { projectLinksPanel } from "./project-links.mjs";
import { appearanceControls } from "./appearance-controls.mjs";
import { startLaunch } from "./startup.mjs";
import { ipcMessage, t } from "./locale.mjs";
import { setMessage, setText as set } from "./view-text.mjs";

const api = window.portside;
const $ = id => document.getElementById(id);
const state = { projects: [], selected: null, connected: false, harness: false, serial: 0, stale: false };
let toastTimer;
const chat = createChat(api, notice);
const syncPanel = new SyncPanel(api, id => refresh(false, id), () => state.selected?.id, notice);
const linksPanel = projectLinksPanel(api, () => state.selected, id => refresh(false, id), notice);
let loading = false;
let pendingFocus;

function notice(message) {
  clearTimeout(toastTimer);
  set("toast", message);
  $("toast").hidden = false;
  toastTimer = setTimeout(() => { $("toast").hidden = true; }, 5000);
}

function connection(status, address) {
  $("connection-dot").dataset.state = status;
  setMessage("connection-label", { online: "connected", offline: "disconnected", stale: "staleProjects", loading: "connecting", unconfigured: "unconfigured" }[status]);
  if (address) set("server-address", address);
}

function projectNav() {
  const nodes = state.projects.map(project => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "project-button";
    button.dataset.id = project.id;
    if (project.id === state.selected?.id) button.setAttribute("aria-current", "true");
    const icon = document.createElement("span");
    icon.className = "project-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = project.name.slice(0, 1).toUpperCase();
    const name = document.createElement("span");
    name.textContent = project.name;
    button.append(icon, name);
    return button;
  });
  $("projects").replaceChildren(...nodes);
}

function paintWorktrees(worktrees = []) {
  state.worktrees = worktrees;
  const rows = worktrees.map(tree => {
    const row = document.createElement("li");
    const branch = document.createElement("strong");
    const path = document.createElement("span");
    branch.textContent = [tree.branch || t("detachedHead"), tree.commit, tree.prunable && t("missingWorktree")]
      .filter(Boolean).join(" · ");
    path.className = "mono";
    path.textContent = tree.path;
    row.append(branch, path);
    return row;
  });
  $("worktrees").replaceChildren(...rows);
  $("worktrees-panel").hidden = !rows.length;
}

function paintStatus(info) {
  setMessage("git-state", info ? (info.changes ? "gitChanges" : "gitClean") : "loading", { count: info?.changes });
  $("git-state").dataset.dirty = String(!!info?.changes);
  set("branch", info?.branch ?? "—");
  set("commit", info?.commit ?? "—");
  set("commit-date", info?.commitDate || "—");
  set("commit-subject", info?.commitSubject || "");
  $("commit-details").hidden = !info?.commitSubject;
  if (info) setMessage("media-count", "files", { count: info.media });
  else set("media-count", "—");
  if (Number.isInteger(info?.pending)) setMessage("inbox-count", "pendingFiles", { count: info.pending });
  else set("inbox-count", "—");
  set("inbox-path", info?.inbox || "");
  if (info) setMessage("inbox-policy", info.inbox ? (info.reclaim ? "removeAfterUpload" : "keepAfterUpload") : "registerInbox");
  else set("inbox-policy", "");
  $("inbox-active").hidden = !info?.inbox;
  $("inbox-location").hidden = !info?.inbox;
  $("inbox-inactive").hidden = !info || !!info.inbox;
  paintWorktrees(info?.worktrees);
}

async function refreshDetails(id) {
  const version = ++state.serial;
  try {
    const info = await api.status(id);
    if (state.selected?.id === id && version === state.serial) paintStatus(info);
    return info;
  } catch (error) {
    if (state.selected?.id === id && version === state.serial) {
      setMessage("git-state", "readFailed");
      notice(ipcMessage(error));
    }
  }
}

function paintProject(project) {
  set("project-title", project.name);
  set("project-host", project.id);
  $("preview").hidden = !project.links.dev_url && !project.links.deploy_url;
  setMessage("preview-label", project.links.dev_url ? "openDev" : "openDeploy");
  linksPanel.paint(project.links);
  set("workspace-path", project.workspace);
  set("git-origin", project.origin || "—");
  set("media-path", project.media);
  $("sync-studio").hidden = !project.origin;
}

function select(project) {
  state.selected = project;
  $("project").hidden = !project;
  $("no-project").hidden = !!project;
  projectNav();
  if (!project) {
    setMessage("empty-message", "registryEmpty");
    return;
  }
  paintProject(project);
  $("inbox-message").hidden = true;
  paintStatus(null);
  chat.switchTo(project.id, state.harness);
  refreshDetails(project.id);
  syncPanel.load(project.id, true);
}

function connected(result, quiet = false, focus = null) {
  state.connected = Boolean(result.server);
  state.stale = false;
  state.harness = result.harness;
  connection(state.connected ? "online" : "unconfigured", result.server?.ssh || "—");
  $("share-open").disabled = !state.connected;
  const previous = state.projects.map(item => [item.id, item.name]);
  state.projects = result.projects;
  const matches = id => result.projects.find(item => item.id === id);
  const target = matches(focus) ?? matches(state.selected?.id) ?? result.projects[0];
  if (quiet && target && target.id === state.selected?.id) {
    state.selected = target;
    paintProject(target);
    chat.switchTo(target.id, state.harness);
    if (JSON.stringify(previous) !== JSON.stringify(result.projects.map(item => [item.id, item.name]))) projectNav();
    refreshDetails(target.id);
    syncPanel.load(target.id);
  } else {
    select(target);
  }
  if (state.connected) syncPanel.machine();
  else {
    $("machine-status").hidden = true;
    setMessage("empty-message", "configureConnection");
  }
}

async function refresh(quiet = false, focus = null) {
  if (loading) {
    if (focus) pendingFocus = focus;
    return;
  }
  loading = true;
  if (!quiet) {
    $("refresh").disabled = true;
    connection("loading");
  }
  try {
    connected(await api.list(), quiet, focus);
  } catch (error) {
    const wasStale = state.stale;
    state.connected = false;
    state.stale = state.projects.length > 0;
    $("share-open").disabled = true;
    $("machine-status").hidden = true;
    connection(state.stale ? "stale" : "offline");
    if (state.selected && state.projects.length) {
      setMessage("empty-message", "showStaleProjects");
      if (!wasStale) notice(ipcMessage(error));
      return;
    }
    state.selected = null;
    state.projects = [];
    projectNav();
    $("project").hidden = true;
    $("no-project").hidden = false;
    set("empty-message", ipcMessage(error));
  } finally {
    loading = false;
    $("refresh").disabled = false;
    if (pendingFocus) {
      const next = pendingFocus;
      pendingFocus = null;
      await refresh(false, next);
    }
  }
}

function settingsError(error) {
  set("settings-message", ipcMessage(error));
  $("settings-message").hidden = false;
}

async function openSettings() {
  $("settings-message").hidden = true;
  try {
    const { server, dsh, workspaceDirectory } = await api.settings();
    $("ssh").value = server?.ssh || "";
    $("registry").value = server?.registry || "";
    $("dsh").value = dsh;
    $("workspace-directory").value = workspaceDirectory;
  } catch (error) {
    settingsError(error);
  }
  $("settings").showModal();
}

async function inboxAction(button, action) {
  const id = state.selected?.id;
  if (!id) return;
  button.disabled = true;
  $("inbox-message").hidden = true;
  try {
    const result = await action(id);
    const info = await refreshDetails(id);
    if (state.selected?.id !== id) return;
    if (result) set("inbox-message", result);
    else setMessage("inbox-message", info?.pending ? "inboxPending" : "inboxChecked");
    $("inbox-message").hidden = false;
  } catch (error) {
    if (state.selected?.id === id) {
      set("inbox-message", ipcMessage(error));
      $("inbox-message").hidden = false;
      await refreshDetails(id);
    } else notice(ipcMessage(error));
  } finally {
    button.disabled = false;
  }
}

$("projects").addEventListener("click", event => {
  const id = event.target.closest("button[data-id]")?.dataset.id;
  const project = state.projects.find(candidate => candidate.id === id);
  if (state.connected && project && project.id !== state.selected?.id) select(project);
});
$("refresh").addEventListener("click", () => refresh());
$("settings-open").addEventListener("click", openSettings);
$("empty-settings").addEventListener("click", openSettings);
$("settings-close").addEventListener("click", () => $("settings").close());
$("workspace-choose").addEventListener("click", async () => {
  $("settings-message").hidden = true;
  try {
    const folder = await api.chooseWorkspace();
    if (folder) $("workspace-directory").value = folder;
  } catch (error) {
    settingsError(error);
  }
});
$("preview").addEventListener("click", () => {
  const project = state.selected;
  api.preview(project.id, project.links.dev_url ? "dev" : "deploy").catch(error => notice(ipcMessage(error)));
});
$("copy-context").addEventListener("click", async () => {
  try {
    await api.copyContext(state.selected.id);
    notice(t("contextCopied"));
  } catch (error) {
    notice(ipcMessage(error));
  }
});
$("inbox-open").addEventListener("click", () => api.inbox(state.selected.id).catch(error => notice(ipcMessage(error))));
$("inbox-import").addEventListener("click", event => inboxAction(event.currentTarget, id => api.importNow(id)));
$("inbox-enroll").addEventListener("click", event => inboxAction(event.currentTarget, async id => {
  await api.enroll(id, $("reclaim").checked);
  return t("inboxEnabled");
}));
$("settings-form").addEventListener("submit", async event => {
  event.preventDefault();
  $("connect").disabled = true;
  $("settings-message").hidden = true;
  try {
    const result = await api.connect({
      ssh: $("ssh").value.trim(), registry: $("registry").value.trim(), dsh: $("dsh").value.trim(),
      workspaceDirectory: $("workspace-directory").value,
    });
    chat.clear();
    connected(result);
    $("settings").close();
  } catch (error) {
    settingsError(error);
  } finally {
    $("connect").disabled = false;
  }
});
await appearanceControls(api, () => {
  if (state.selected) linksPanel.paint(state.selected.links);
  paintWorktrees(state.worktrees);
  chat.paint();
});
startLaunch();
refresh();
setInterval(() => refresh(true), 20_000);
