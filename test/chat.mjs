import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron } from "playwright";
import { quote } from "../app/process.mjs";
import { Projects } from "../app/projects.mjs";
import { executablePath } from "./app-binary.mjs";

const testEnvironment = { ...process.env };
delete testEnvironment.ELECTRON_RUN_AS_NODE;

const scratch = await mkdtemp(join(tmpdir(), "portside-chat-check-"));
const profile = join(scratch, "profile");
const gate = name => writeFile(join(scratch, name), "");
const connection = await new Projects("/dev/null", "").load();
assert(connection.projects.length, "Configure the LAN registry before verifying the chat UI.");
let app;

async function start() {
  const executable = join(scratch, "dsh-test");
  const fixture = fileURLToPath(new URL("./fixtures/chat-acp.mjs", import.meta.url));
  await writeFile(executable, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} "$@"\n`, { mode: 0o700 });
  await mkdir(profile);
  await writeFile(join(profile, "connection.json"), JSON.stringify({ server: connection.server, dsh: executable }));
  app = await _electron.launch({
    executablePath,
    args: ["--verify-window", "--user-data-dir=" + profile],
    env: { ...testEnvironment, PORTSIDE_TEST_CHAT_CONTROL: scratch },
  });
  const page = await app.firstWindow();
  await page.getByText("局域网已连接", { exact: true }).waitFor();
  await page.locator("#chat-toggle").click();
  return page;
}

async function send(page, text) {
  await page.locator("#prompt").fill(text);
  await page.getByRole("button", { name: "发送", exact: true }).click();
}

async function checkTools(page) {
  const turn = page.locator(".message.assistant").last();
  await turn.getByText("等待 DeepSeek 回复…", { exact: true }).waitFor();
  await gate("tools");
  await turn.getByText("DeepSeek 正在调用工具…", { exact: true }).waitFor();
  const summary = turn.locator("summary").filter({ hasText: "16 次工具调用" });
  await summary.waitFor();
  assert.equal(await page.locator(".message").count(), 2);
  assert.equal(await turn.locator("details").getAttribute("open"), null);
  assert.equal(await turn.locator(".turn-tool-list").isVisible(), false);
  if (process.env.PORTSIDE_TEST_CHAT_STREAM_SCREENSHOT) {
    await mkdir(dirname(process.env.PORTSIDE_TEST_CHAT_STREAM_SCREENSHOT), { recursive: true });
    await page.screenshot({ path: process.env.PORTSIDE_TEST_CHAT_STREAM_SCREENSHOT });
  }
  await summary.press("Enter");
  await turn.locator(".turn-tool-list").waitFor();
  assert.equal(await turn.locator(".turn-tool-list li").count(), 16);
  await gate("finish-tools");
  await turn.getByText("工具调用已结束，等待 DeepSeek 回复…", { exact: true }).waitFor();
  await summary.filter({ hasText: "1 次失败" }).waitFor();
  assert.equal(await turn.locator(".turn-tool-list").isVisible(), true);
  await summary.click();
}

async function checkScrollAndStream(page) {
  const turn = page.locator(".message.assistant").last();
  await gate("first-text");
  await turn.getByText("正在接收回答…", { exact: true }).waitFor();
  await turn.locator(".turn-answer").filter({ hasText: "Paragraph 28" }).waitFor();
  const log = page.locator("#chat-scroll");
  await page.waitForFunction(() => {
    const log = document.getElementById("chat-scroll");
    return log.scrollHeight - log.clientHeight - log.scrollTop <= 24 && log.scrollTop > 0;
  });
  await log.evaluate(node => { node.scrollTop = 0; });
  const latest = page.getByRole("button", { name: "回到最新", exact: true });
  await latest.waitFor();
  await gate("rest");
  await turn.locator(".turn-answer").filter({ hasText: "The latest paragraph arrived." }).waitFor();
  assert((await log.evaluate(node => node.scrollTop)) < 4);
  await latest.click();
  await latest.waitFor({ state: "hidden" });
  assert.equal(await page.locator(":focus").getAttribute("id"), "chat-scroll");
  await gate("finish");
  await turn.getByRole("heading", { name: "Project outline" }).waitFor();
  assert.equal(await turn.locator(".turn-answer a[href]").count(), 1);
  assert.equal(await turn.locator(".turn-answer li").count(), 2);
  assert.equal(await turn.locator("details").getAttribute("open"), null);
  assert.equal(await turn.locator(".turn-progress").isVisible(), false);
}

async function checkLink(page) {
  await app.evaluate(({ shell }) => {
    globalThis.testChatLink = new Promise(resolve => {
      shell.openExternal = async url => resolve(url);
    });
  });
  await page.getByRole("link", { name: "Project docs", exact: true }).click();
  assert.equal(await app.evaluate(() => globalThis.testChatLink), "https://example.test/project");
}

async function checkOutcomes(page) {
  await send(page, "Stop with a partial reply");
  const partial = page.locator(".message.assistant").last();
  await partial.locator(".turn-answer").filter({ hasText: "Keep the partial reply." }).waitFor();
  await page.getByRole("button", { name: "停止", exact: true }).click();
  await partial.getByText("任务已停止", { exact: true }).waitFor();
  assert.equal(await partial.locator("strong").textContent(), "Keep the partial reply.");
  await send(page, "Return an empty reply");
  await page.getByText("DeepSeek 本轮未返回正文。", { exact: true }).waitFor();
}

try {
  const page = await start();
  await page.setViewportSize({ width: 900, height: 680 });
  await send(page, "Inspect a project");
  await checkTools(page);
  await checkScrollAndStream(page);
  await checkLink(page);
  await checkOutcomes(page);
  console.log("ACP tool grouping, progress, first text, scroll follow, Markdown, stop and empty outcomes verified.");
} finally {
  if (app) await app.close();
  await rm(scratch, { recursive: true, force: true });
}
