import { t } from "./locale.mjs";
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { ClientSideConnection, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { environment } from "./process.mjs";
import { findHarness, projectContext } from "./projects.mjs";

function instructions(server, project) {
  return [
    `# ${project.name} · Portside`,
    "The source of truth is the selected project's remote checkout. This local directory holds session context.",
    ...projectContext(server, project),
    "Read, edit, and test the selected project over SSH. Follow the remote repo's instructions and use separate worktrees for concurrent edits.",
    "Use the app's local inbox for media ingestion. Use private Git and preserve source files. Publish or reclaim files only when requested.",
    "Summarize what you verified and report the active commit and project URL when useful.",
  ].join("\n") + "\n";
}

async function initialize(connection, ended) {
  let timer;
  try {
    await Promise.race([
      connection.initialize({
        protocolVersion: PROTOCOL_VERSION, clientCapabilities: {},
        clientInfo: { name: "portside", version: "0.1.0" },
      }),
      ended,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(t("harnessTimeout"))), 20_000);
      }),
    ]);
    return connection;
  } finally {
    clearTimeout(timer);
  }
}

export class Harness {
  constructor({ projects, root, patch, emit, approve }) {
    Object.assign(this, { projects, root, patch, emit, approve });
    this.sessions = new Map();
    this.owners = new Map();
    this.running = new Set();
    this.cancelled = new Set();
    this.tools = new Map();
  }

  async launch() {
    const config = await this.projects.config();
    const dsh = await findHarness(config.dsh);
    if (!dsh) throw new Error(t("installHarness"));
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const child = spawn(dsh, ["acp", "--patch", this.patch], {
      cwd: this.root,
      env: {
        ...environment,
        DSH_PERMISSION_MODE: "workspace-write",
        DSH_TELEMETRY_MODE: "DISABLED",
        DSH_TELEMETRY_DISABLED: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    let diagnostics = "";
    child.stderr.setEncoding("utf8").on("data", chunk => {
      diagnostics = (diagnostics + chunk).slice(-2000);
    });
    child.stdin.on("error", () => {});
    const ended = new Promise((_, reject) => {
      child.once("error", reject);
      child.once("exit", code => {
        if (this.child === child) this.reset();
        reject(new Error(diagnostics.trim() || t("harnessExited", { code: code ?? "signal" })));
      });
    });
    const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));
    const connection = new ClientSideConnection(() => ({
      requestPermission: request => this.permission(request),
      sessionUpdate: async notification => this.update(notification),
    }), stream);
    try {
      return await initialize(connection, ended);
    } catch (error) {
      child.kill();
      throw error;
    }
  }

  connect() {
    this.boot ??= this.launch().catch(error => {
      this.boot = null;
      throw error;
    });
    return this.boot;
  }

  reset() {
    this.boot = null;
    this.child = null;
    this.sessions.clear();
    this.owners.clear();
    this.tools.clear();
  }

  close() {
    if (this.child) {
      this.child.stdin.end();
      this.child.kill("SIGTERM");
    }
    this.reset();
  }

  async session(id) {
    if (this.sessions.has(id)) return this.sessions.get(id);
    const project = this.projects.get(id);
    const { server } = await this.projects.config();
    const cwd = join(this.root, id);
    await mkdir(cwd, { recursive: true, mode: 0o700 });
    await writeFile(join(cwd, "AGENTS.md"), instructions(server, project), { mode: 0o600 });
    const client = await this.connect();
    const { sessionId } = await client.newSession({ cwd, mcpServers: [] });
    this.sessions.set(id, sessionId);
    this.owners.set(sessionId, id);
    return sessionId;
  }

  update({ sessionId, update }) {
    const id = this.owners.get(sessionId);
    if (!id) return;
    if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
      this.emit({ id, type: "text", text: update.content.text });
    } else if (["tool_call", "tool_call_update"].includes(update.sessionUpdate)) {
      const key = sessionId + ":" + update.toolCallId;
      const previous = this.tools.get(key) ?? {};
      const tool = { ...previous, ...update };
      this.tools.set(key, tool);
      this.emit({ id, type: "tool", key, title: tool.title, status: tool.status });
    }
  }

  async permission(request) {
    const id = this.owners.get(request.sessionId);
    if (!id) return { outcome: { outcome: "cancelled" } };
    const call = request.toolCall;
    const tool = this.tools.get(request.sessionId + ":" + call.toolCallId) ?? call;
    const once = request.options.find(option => option.kind === "allow_once");
    const reject = request.options.find(option => option.kind === "reject_once");
    if (!once) return { outcome: { outcome: "cancelled" } };
    const allowed = await this.approve({
      project: this.projects.get(id).name,
      title: tool.title || t("toolCall"),
      input: tool.rawInput === undefined ? "" : JSON.stringify(tool.rawInput, null, 2).slice(0, 1000),
    });
    const choice = allowed ? once : reject;
    return { outcome: choice ? { outcome: "selected", optionId: choice.optionId } : { outcome: "cancelled" } };
  }

  async prompt(id, text) {
    if (typeof text !== "string" || !text.trim() || text.length > 36_000) {
      throw new Error(t("enterTask"));
    }
    if (this.running.has(id)) throw new Error(t("existingTask"));
    this.running.add(id);
    try {
      const sessionId = await this.session(id);
      const client = await this.connect();
      if (this.cancelled.has(id)) return { stopReason: "cancelled" };
      return await client.prompt({ sessionId, prompt: [{ type: "text", text: text.trim() }] });
    } finally {
      this.running.delete(id);
      this.cancelled.delete(id);
    }
  }

  async cancel(id) {
    if (!this.running.has(id)) return;
    this.cancelled.add(id);
    const sessionId = this.sessions.get(id);
    if (sessionId && this.boot) await (await this.boot).cancel({ sessionId });
  }

  async newChat(id) {
    if (this.running.has(id)) throw new Error(t("stopTaskFirst"));
    const sessionId = this.sessions.get(id);
    if (sessionId) {
      this.sessions.delete(id);
      this.owners.delete(sessionId);
      for (const key of this.tools.keys()) {
        if (key.startsWith(sessionId + ":")) this.tools.delete(key);
      }
    }
  }
}
