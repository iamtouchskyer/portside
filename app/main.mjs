import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeTheme, shell } from "electron";
import { constants } from "node:fs";
import { copyFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Projects, projectLinkFields } from "./projects.mjs";
import { Harness } from "./harness.mjs";
import { Sync, inspectFolder, machineStatus } from "./sync.mjs";
import { validateWorkspaceDirectory } from "./workspace-copy.mjs";
import { appearanceStore } from "./appearance-store.mjs";
import { setLanguage, t } from "./locale.mjs";
import { themes } from "./themes.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const vendor = join(here, "../vendor");
const appData = app.getPath("appData");
const useDefaultData = !app.commandLine.hasSwitch("user-data-dir");
const legacyData = join(appData, "LAN Projects");
if (useDefaultData) app.setPath("userData", join(appData, "Portside"));
let window;
let harness;
let appearance;
let registryWork = Promise.resolve();

function updateRegistry(operation) {
  registryWork = registryWork.catch(() => {}).then(operation);
  return registryWork;
}

async function migrateLegacyData(data) {
  if (!useDefaultData || data === legacyData) return;
  await mkdir(data, { recursive: true, mode: 0o700 });
  for (const name of ["appearance.json", "connection.json", "workspace-links.json"]) {
    try {
      await copyFile(join(legacyData, name), join(data, name), constants.COPYFILE_EXCL);
    } catch (error) {
      if (!["ENOENT", "EEXIST"].includes(error.code)) throw error;
    }
  }
}

async function openFolder(path) {
  const error = await shell.openPath(path);
  if (error) throw new Error(error);
}

function openChatLink(value) {
  const { dev_url } = projectLinkFields({ dev_url: value });
  if (!dev_url) throw new Error(t("invalidLink"));
  return shell.openExternal(dev_url);
}

async function chooseWorkspace(title, defaultPath, message) {
  const result = await dialog.showOpenDialog(window, {
    title, defaultPath, message, buttonLabel: t("chooseFolder"), properties: ["openDirectory", "createDirectory"],
  });
  return result.canceled ? "" : result.filePaths[0];
}

function makeHarness(projects, data) {
  return new Harness({
    projects,
    root: join(data, "harness"),
    patch: join(vendor, "harness.patch.yml"),
    emit: event => {
      if (window && !window.isDestroyed()) window.webContents.send("portside:harness", event);
    },
    approve: async ({ project, title, input }) => {
      if (!window || window.isDestroyed()) return false;
      const answer = await dialog.showMessageBox(window, {
        type: "question", buttons: [t("deny"), t("allowOnce")],
        defaultId: 0, cancelId: 0, noLink: true,
        title: t("toolPermission"),
        message: `${project} · ${title}`,
        detail: input || t("toolRequest"),
      });
      return answer.response === 1;
    },
  });
}

function registerActions(projects, sync) {
  const actions = {
    appearance: () => appearance.get(),
    "appearance:save": value => appearance.save(value),
    settings: async () => {
      const { server, dsh, workspaceDirectory } = await projects.config();
      return { server, dsh, workspaceDirectory };
    },
    "settings:choose-workspace": async () => {
      const { workspaceDirectory } = await projects.config();
      return chooseWorkspace(t("chooseDefaultDir"), workspaceDirectory);
    },
    list: () => updateRegistry(() => projects.load()),
    connect: settings => updateRegistry(async () => {
      if (harness.running.size || sync.busy.size) throw new Error(t("waitForOperation"));
      const result = await projects.connect(settings);
      harness.close();
      return result;
    }),
    status: id => projects.status(id),
    "copy-context": async id => clipboard.writeText(await projects.context(id)),
    preview: (id, kind, copy) => {
      const links = projects.get(id).links;
      const url = kind === "deploy" ? links.deploy_url : links.dev_url;
      if (!url) throw new Error(t("missingProjectUrl"));
      if (copy === true) clipboard.writeText(url);
      else return shell.openExternal(url);
    },
    "project-links:save": (id, fields, expected) => sync.saveProjectLinks(id, fields, expected),
    inbox: async id => openFolder(await projects.openInbox(id)),
    enroll: (id, reclaim) => projects.enroll(id, reclaim === true),
    import: id => projects.importNow(id),
    prompt: (id, text) => harness.prompt(id, text),
    stop: id => harness.cancel(id),
    "chat:new": id => harness.newChat(id),
    "chat:open-link": openChatLink,
  };
  registerIPC({ ...actions, ...syncActions(projects, sync) });
}

function registerIPC(actions) {
  for (const [action, call] of Object.entries(actions)) {
    ipcMain.handle("portside:" + action, async (event, ...args) => {
      if (event.sender !== window?.webContents || event.senderFrame !== window.webContents.mainFrame) {
        throw new Error("Unrecognized desktop client.");
      }
      return call(...args);
    });
  }
}

function syncActions(projects, sync) {
  let selectedShare;
  return {
    machine: async () => machineStatus((await projects.config()).server),
    "sync:status": id => sync.describe(id),
    "sync:copy": async id => {
      const { workspaceDirectory, profile } = await projects.config();
      const defaultPath = await validateWorkspaceDirectory(workspaceDirectory, profile.inboxes, true);
      const parent = await chooseWorkspace(t("chooseCheckoutDir"), defaultPath, t("checkoutDirHelp"));
      return parent ? sync.copy(id, parent) : "";
    },
    "sync:pull": id => sync.change(id, "pull"),
    "sync:push": id => sync.change(id, "push"),
    "sync:studio": id => sync.updateStudio(id),
    "sync:open": async id => {
      const { server, workspaceDirectory } = await projects.config();
      const path = await sync.local(server, projects.get(id), workspaceDirectory);
      if (!path) throw new Error(t("checkoutMoved"));
      return openFolder(path);
    },
    "share:select": async () => {
      selectedShare = null;
      const selection = await dialog.showOpenDialog(window, {
        title: t("chooseImportDir"),
        buttonLabel: t("chooseFolder"),
        properties: ["openDirectory"],
      });
      if (selection.canceled) return null;
      selectedShare = await inspectFolder(selection.filePaths[0]);
      return selectedShare;
    },
    "share:publish": (id, title, links, allowDirty) => {
      if (!selectedShare) throw new Error(t("selectFolderFirst"));
      return sync.share(selectedShare.path, id, title, selectedShare.commit, links, allowDirty === true);
    },
  };
}

function createWindow() {
  window = new BrowserWindow({
    title: app.getName(),
    width: 1220, height: 820, minWidth: 760, minHeight: 600,
    backgroundColor: themes[appearance.get().theme].canvas,
    titleBarStyle: "hiddenInset",
    show: false,
    webPreferences: {
      preload: join(here, "preload.cjs"),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", event => event.preventDefault());
  window.once("ready-to-show", () => {
    if (!app.commandLine.hasSwitch("verify-window")) window.show();
  });
  window.on("closed", () => { window = null; });
  window.loadFile(join(here, "index.html"));
}

app.whenReady().then(async () => {
  const data = app.getPath("userData");
  await migrateLegacyData(data);
  appearance = await appearanceStore(join(data, "appearance.json"), value => {
    setLanguage(value.language);
    const theme = themes[value.theme];
    nativeTheme.themeSource = theme.scheme;
    window?.setBackgroundColor(theme.canvas);
  });
  const projects = new Projects(join(data, "connection.json"), join(vendor, "portside/scripts"));
  harness = makeHarness(projects, data);
  registerActions(projects, new Sync(projects, join(data, "workspace-links.json")));
  createWindow();
  app.on("activate", () => { if (!window) createWindow(); });
});
app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
app.on("before-quit", () => harness?.close());
