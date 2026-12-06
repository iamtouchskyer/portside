import { access } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

const input = createInterface({ input: process.stdin });
const folder = process.env.PORTSIDE_TEST_CHAT_CONTROL;
const sessionId = "chat-ui-test";
let cancelled = false;

function write(payload) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...payload }) + "\n");
}

function update(fields) {
  write({ method: "session/update", params: { sessionId, update: fields } });
}

function reply(text) {
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
}

async function waitFor(condition) {
  const end = Date.now() + 30000;
  while (!(await condition())) {
    if (Date.now() > end) throw new Error("Chat fixture timed out");
    await sleep(20);
  }
}

function gate(name) {
  return waitFor(() => access(join(folder, name)).then(() => true, () => false));
}

async function prompt(request) {
  cancelled = false;
  const text = request.params.prompt[0]?.text;
  if (text === "Stop with a partial reply") {
    reply("**Keep the partial reply.**");
    await waitFor(() => cancelled);
    return { stopReason: "cancelled" };
  }
  if (text === "Return an empty reply") return { stopReason: "end_turn" };

  await gate("tools");
  for (let index = 0; index < 16; index++) {
    update({ sessionUpdate: "tool_call", toolCallId: "call-" + index, title: "bash", status: "in_progress" });
  }
  await gate("finish-tools");
  for (let index = 0; index < 16; index++) {
    update({ sessionUpdate: "tool_call_update", toolCallId: "call-" + index, status: index === 15 ? "failed" : "completed" });
  }
  await gate("first-text");
  reply("# Project outline\n\n" + Array.from({ length: 28 }, (_, index) =>
    `Paragraph ${index + 1} describes an example project file and how the team can use it.\n\n`).join(""));
  await gate("rest");
  reply("The latest paragraph arrived.\n\n- One source\n- A second source\n\n[Project docs](https://example.test/project)\n\n[Unsupported link](file:///tmp/example)");
  await gate("finish");
  return { stopReason: "end_turn" };
}

async function dispatch(request) {
  switch (request.method) {
    case "initialize": return { protocolVersion: request.params.protocolVersion };
    case "session/new": return { sessionId };
    case "session/prompt": return prompt(request);
    case "session/cancel":
      cancelled = true;
      return {};
    default: throw new Error("Unsupported fixture method");
  }
}

input.on("line", async line => {
  const request = JSON.parse(line);
  try {
    const result = await dispatch(request);
    if (request.id !== undefined) write({ id: request.id, result });
  } catch (error) {
    if (request.id !== undefined) write({ id: request.id, error: { code: -32603, message: error.message } });
  }
});
