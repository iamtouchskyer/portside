import { readProjectLinks } from "./project-links.mjs";
import { ipcMessage, t } from "./locale.mjs";
import { setMessage, setText as set } from "./view-text.mjs";

const $ = id => document.getElementById(id);

function actionFeedback(message, localized = false) {
  $("sync-feedback").hidden = !message;
  if (localized) setMessage("sync-feedback", message);
  else set("sync-feedback", message ?? "");
}

export class SyncPanel {
  constructor(api, refresh, selected, notify) {
    Object.assign(this, { api, refresh, selected, notify });
    this.serial = 0;
    this.busy = new Set();
    this.wire();
  }

  show(data, loading = false) {
    $("copy-actions").hidden = !data?.available || !!data.copy;
    $("sync-actions").hidden = !data?.copy;
    $("sync-path").hidden = !data?.path;
    set("sync-path", data?.path ?? "");
    setMessage("sync-state", loading ? "loading" : !data ? "unavailable" : !data.copy ? "studioOnly" :
      data.same ? "synced" : "differentCommits");
    if (data?.copy) setMessage("sync-info", data.dirty ? "syncInfoDirty" : "syncInfo", { local: data.local, remote: data.remote || "—" });
    else setMessage("sync-info", "syncHelp");
  }

  async load(id, reset = false) {
    const version = ++this.serial;
    if (reset) {
      this.show(null, true);
      actionFeedback("");
    }
    try {
      const result = await this.api.syncStatus(id);
      if (this.selected() === id && version === this.serial) this.show(result);
    } catch (error) {
      if (this.selected() === id && version === this.serial) {
        this.show(null);
        actionFeedback(ipcMessage(error));
      }
    }
  }

  async run(button, operation, complete) {
    const id = this.selected();
    if (!id || this.busy.has(id)) return;
    this.busy.add(id);
    button.disabled = true;
    actionFeedback("");
    try {
      const result = await operation(id);
      if (result !== "" && this.selected() === id) {
        actionFeedback(complete, true);
        await this.load(id);
      }
      return result !== "";
    } catch (error) {
      const message = ipcMessage(error);
      if (this.selected() === id) actionFeedback(message);
      else this.notify(message);
      return false;
    } finally {
      button.disabled = false;
      this.busy.delete(id);
    }
  }

  async machine() {
    try {
      const info = await this.api.machine();
      set("machine-name", info.name);
      set("machine-free", Number.isFinite(info.freeGiB) ? `${info.freeGiB} GiB` : "—");
      set("machine-load", info.load || "—");
      $("machine-status").title = info.system;
      $("machine-status").hidden = false;
    } catch {
      $("machine-status").hidden = true;
    }
  }

  async choose() {
    $("share-message").hidden = true;
    $("share-submit").disabled = true;
    $("share-source").hidden = true;
    $("share-dirty").checked = false;
    $("share-dirty-option").hidden = true;
    setMessage("share-mode", "importHelp");
    try {
      const chosen = await this.api.shareChoose();
      this.source = chosen;
      if (!chosen) return;
      const branch = chosen.branch;
      const commit = chosen.commit?.slice(0, 7);
      if (!commit) setMessage("share-version", "firstCommit", { branch });
      else if (chosen.dirty) setMessage("share-version", "uncommitted", { branch, commit });
      else set("share-version", `${branch} · ${commit}`);
      set("share-path", chosen.path);
      $("share-source").hidden = false;
      $("share-dirty-option").hidden = !chosen.dirty;
      setMessage("share-mode", chosen.dirty ? "importDirty" : commit ? "importHistory" : "importSnapshot");
      const name = chosen.path.split("/").at(-1).slice(0, 80);
      $("share-title").value = name;
      const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 60).replace(/^-|-$/g, "");
      $("share-id").value = slug || "project-" + crypto.randomUUID().slice(0, 8);
      $("share-submit").disabled = Boolean(chosen.dirty);
    } catch (error) {
      this.shareError(ipcMessage(error));
    }
  }

  shareError(message) {
    set("share-message", message);
    $("share-message").hidden = false;
  }

  async publish(event) {
    event.preventDefault();
    if (!this.source) return;
    if (this.source.dirty && !$("share-dirty").checked) {
      this.shareError(t("dirtyImportRequired"));
      return;
    }
    for (const id of ["share-submit", "share-choose", "share-close"]) $(id).disabled = true;
    this.sharing = true;
    this.shareError(t(this.source.commit ? "importingHistory" : "importingSnapshot"));
    try {
      const result = await this.api.sharePublish(
        $("share-id").value.trim(), $("share-title").value.trim(), readProjectLinks("share"),
        this.source.dirty && $("share-dirty").checked,
      );
      this.notify(t(result.localCheckoutError ? "projectImportedNoCheckout" : "projectImported", {
        commit: result.commit.slice(0, 7), localCheckout: result.localCheckout,
      }));
      $("share").close();
      await this.refresh(result.id);
    } catch (error) {
      this.shareError(ipcMessage(error));
    } finally {
      this.sharing = false;
      for (const id of ["share-submit", "share-choose", "share-close"]) $(id).disabled = false;
    }
  }

  wire() {
    for (const [button, call, complete] of [
      ["sync-copy", this.api.syncCopy, "checkoutLinked"],
      ["sync-pull", this.api.syncPull, "pullDone"],
      ["sync-push", this.api.syncPush, "pushDone"],
      ["sync-open", this.api.syncOpen, "checkoutOpened"],
    ]) $(button).addEventListener("click", event => this.run(event.currentTarget, call, complete));
    $("share-open").addEventListener("click", () => {
      this.source = null;
      $("share-form").reset();
      $("share-links").open = false;
      $("share-source").hidden = true;
      $("share-dirty").checked = false;
      $("share-dirty-option").hidden = true;
      setMessage("share-mode", "importHelp");
      $("share-submit").disabled = true;
      $("share-message").hidden = true;
      $("share").showModal();
    });
    $("sync-studio").addEventListener("click", async event => {
      const button = event.currentTarget;
      const id = this.selected();
      if (!id || this.busy.has(id)) return;
      if (await this.run(button, this.api.syncStudio, "studioUpdated")) {
        this.notify(t("studioUpdated"));
        await this.refresh(id);
      }
    });
    $("share-close").addEventListener("click", () => $("share").close());
    $("share").addEventListener("cancel", event => { if (this.sharing) event.preventDefault(); });
    $("share-choose").addEventListener("click", () => this.choose());
    $("share-dirty").addEventListener("change", event => {
      if (this.source?.dirty) $("share-submit").disabled = !event.currentTarget.checked;
    });
    $("share-form").addEventListener("submit", event => this.publish(event));
  }
}
