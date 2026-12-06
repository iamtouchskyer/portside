import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { _electron } from "playwright";
import { Projects } from "../app/projects.mjs";
import { executablePath } from "./app-binary.mjs";

const testEnvironment = { ...process.env };
delete testEnvironment.ELECTRON_RUN_AS_NODE;

const baseline = await new Projects("/dev/null", "").load();
const initial = baseline.projects[0];
assert(initial, "Configure a LAN profile with at least one registered project before running the live test.");

const profile = await mkdtemp(join(tmpdir(), "portside-profile-"));
const args = [
  "--verify-window",
  "--user-data-dir=" + profile,
];

const application = await _electron.launch({
  args,
  executablePath,
  env: testEnvironment,
});

async function ready(page) {
  await page.getByRole("heading", { name: initial.name, exact: true }).waitFor({ timeout: 18000 });
  await page.getByText("局域网已连接", { exact: true }).waitFor();
  await page.locator("#commit").filter({ hasText: /^[0-9a-f]{7,}$/ }).waitFor();
  assert.notEqual(await page.locator("#branch").textContent(), "—");
  assert.match(await page.locator("#media-count").textContent(), /^\d+ 个文件$/);
  if (baseline.inboxes.includes(initial.id)) await page.getByRole("button", { name: "立即导入" }).waitFor();
  await page.locator("#machine-name").filter({ hasText: /\S/ }).waitFor();
  if (initial.origin) {
    await page.getByRole("button", { name: "同步到本机", exact: true }).waitFor();
    await page.getByRole("button", { name: "更新 Studio 工作区", exact: true }).waitFor();
  }
  await page.getByRole("button", { name: "复制项目上下文", exact: true }).waitFor();
  if (initial.links.dev_url) await page.getByRole("link", { name: "打开开发预览", exact: true }).waitFor();
  assert.match(await page.locator("#commit-date").textContent(), /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(await page.locator("#chat-panel").isVisible(), false);
  assert.equal(await page.locator("#chat-toggle").getAttribute("aria-expanded"), "false");
}

async function copyContext(page) {
  await application.evaluate(({ clipboard }) => {
    clipboard.writeText = text => { globalThis.testProjectClipboard = text; };
  });
  await page.locator("#copy-context").click();
  await page.getByText("已复制项目上下文，可以粘贴到其他 Agent。", { exact: true }).waitFor();
  const copied = await application.evaluate(() => globalThis.testProjectClipboard);
  assert(copied.includes(`SSH target: ${baseline.server.ssh}`));
  assert(copied.includes(await page.locator("#workspace-path").textContent()));
  if (initial.origin) assert(copied.includes(initial.origin));
  assert(copied.includes(await page.locator("#media-path").textContent()));
  assert.match(copied, /Read-only Git status: ssh .*git status --short --branch/);
}

async function assertChatLayout(page) {
  const [chat, workspace, composer] = await Promise.all(
    ["#chat-panel", ".workspace", "#compose"].map(selector => page.locator(selector).boundingBox()),
  );
  assert.equal(await page.locator(".details").isVisible(), false);
  assert.equal(await page.locator(".sidebar").isVisible(), true);
  assert(Math.abs(chat.x - workspace.x) < 1 && Math.abs(chat.width - workspace.width) < 1);
  assert(Math.abs(chat.height - workspace.height) < 1);
  assert(composer.width >= Math.min(640, chat.width * .86));
  assert(composer.y + composer.height < chat.y + chat.height);
  assert(chat.y + chat.height <= page.viewportSize().height);
  assert.equal(await page.evaluate(() => {
    const main = document.querySelector("main");
    const button = document.querySelector("#send");
    const rect = button.getBoundingClientRect();
    return main.scrollWidth <= main.clientWidth &&
      button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  }), true);
}

async function chatDisclosure(page) {
  const toggle = page.locator("#chat-toggle");
  const panel = page.locator("#chat-panel");
  await page.setViewportSize({ width: 1220, height: 820 });
  await toggle.press("Enter");
  await panel.waitFor();
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  assert.equal(await page.locator(":focus").getAttribute("id"), "chat-title");
  await assertChatLayout(page);
  if (process.env.PORTSIDE_TEST_AXE) await accessibility(page);
  await page.locator("#prompt").fill("Draft from external project");
  await page.keyboard.press("Escape");
  assert.equal(await panel.isVisible(), false);
  assert.equal(await page.locator(":focus").getAttribute("id"), "chat-toggle");
  await toggle.click();
  assert.equal(await page.locator("#prompt").inputValue(), "Draft from external project");

  await page.setViewportSize({ width: 760, height: 640 });
  await assertChatLayout(page);
  await page.setViewportSize({ width: 1220, height: 820 });
  await page.locator("#prompt").fill("");
  await page.locator("#chat-title").click();
  await screenshot(page, process.env.PORTSIDE_TEST_CHAT_SCREENSHOT);
  await page.getByRole("button", { name: "返回项目管理", exact: true }).click();
  assert.equal(await panel.isVisible(), false);
  assert.equal(await page.locator(".details").isVisible(), true);
}

async function accessibility(page) {
  const violations = await page.evaluate(async () => (await window.axe.run()).violations);
  assert.deepEqual(violations.filter(item => ["serious", "critical"].includes(item.impact)).map(item => item.id), []);
}

async function switchLanguage(page) {
  await page.locator("#appearance-open").click();
  await page.locator("#app-language").selectOption("en");
  await page.getByRole("dialog", { name: "Appearance & language" }).waitFor();
  await page.waitForFunction(async () => (await window.portside.appearance()).language === "en");
  await page.locator("#appearance-close").click();
  await page.getByRole("heading", { name: "Studio workspace", exact: true }).waitFor();
  await page.getByText("Studio only", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Connection settings", exact: true }).click();
  await page.getByLabel("Default workspace folder").fill("relative-folder");
  await page.getByRole("button", { name: "Connect and save", exact: true }).click();
  await page.getByText("Enter an absolute local path or click Choose folder.", { exact: true }).waitFor();
  await page.locator("#settings-close").click();
  await page.getByRole("button", { name: "DeepSeek chat", exact: true }).click();
  await page.getByText("Give this project a task", { exact: true }).waitFor();
  const prompt = page.getByLabel("Task for DeepSeek");
  const hasHarness = await prompt.isEnabled();
  if (hasHarness) await prompt.fill("Keep this draft");
  await page.locator("#appearance-open").click();
  await page.locator("#app-language").selectOption("zh-CN");
  await page.getByRole("dialog", { name: "外观与语言" }).waitFor();
  await page.locator("#appearance-close").click();
  if (hasHarness) assert.equal(await page.locator("#prompt").inputValue(), "Keep this draft");
  await page.getByRole("button", { name: "返回项目管理", exact: true }).click();
}

async function screenshot(page, target) {
  if (target) {
    await mkdir(dirname(target), { recursive: true });
    await page.screenshot({ path: target });
  }
}

async function setup(page) {
  await page.getByRole("button", { name: "连接设置", exact: true }).click();
  assert.equal(await page.locator("#ssh").inputValue(), baseline.server.ssh);
  assert.equal(await page.locator("#registry").inputValue(), baseline.server.registry);
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#settings").isVisible(), false);
  await page.getByRole("button", { name: "导入本机文件夹", exact: true }).click();
  await page.getByRole("dialog", { name: "导入本机文件夹", exact: true }).waitFor();
  assert.equal(await page.locator("#share-submit").isDisabled(), true);
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#share").isVisible(), false);
}

async function chat(page) {
  await page.locator("#chat-toggle").click();
  await page.locator("#prompt").fill("This is an app audit. Reply with STOP_TEST.");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await page.getByRole("button", { name: "停止", exact: true }).click();
  await page.getByText("任务已停止", { exact: true }).waitFor({ timeout: 30000 });
  await page.getByRole("button", { name: "新会话", exact: true }).click();
  await page.getByRole("button", { name: "检查 Git 工作区", exact: true }).click();
  assert.match(await page.locator("#prompt").inputValue(), /只读/);
  await page.locator("#prompt").fill("Reply with the exact string PORTSIDE_GUI_OK. Do not call tools.");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await page.locator(".message.assistant").filter({ hasText: "PORTSIDE_GUI_OK" }).waitFor({
    timeout: 85000,
  });
  await page.getByRole("button", { name: "新会话", exact: true }).click();
  await page.getByRole("heading", { name: "给这个项目一个任务" }).waitFor();
  await page.locator("#chat-toggle").click();
}

async function connectRegistry(page, path) {
  await page.getByRole("button", { name: "连接设置", exact: true }).click();
  await page.locator("#registry").fill(path);
  await page.getByRole("button", { name: "连接并保存", exact: true }).click();
  await page.locator("#settings").waitFor({ state: "hidden" });
}

async function onboardFolder(page, path) {
  await connectRegistry(page, path);
  const folder = join(profile, "本机测试目录");
  await mkdir(folder);
  await writeFile(join(folder, "README.md"), "# Imported folder\n");
  await application.evaluate(({ dialog }, chosen) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [chosen] });
  }, folder);
  await page.getByRole("button", { name: "导入本机文件夹", exact: true }).click();
  await page.getByRole("button", { name: "选择文件夹", exact: true }).click();
  await page.locator("#share-source").filter({ hasText: "新建首次提交" }).waitFor();
  assert.match(await page.locator("#share-id").inputValue(), /^project-[0-9a-f]{8}$/);
  await page.locator("#share-title").fill("GUI Imported Folder");
  await page.locator("#share-id").fill("gui-imported-folder");
  await page.locator("#share-links summary").click();
  await page.locator("#share-dev_url").fill("http://studio.local:8765/working/");
  await page.locator("#share-dev_entry").fill("npm run dev");
  await page.getByRole("button", { name: "导入到 Studio", exact: true }).click();
  await page.getByRole("heading", { name: "GUI Imported Folder", exact: true }).waitFor({ timeout: 30000 });
  await page.locator("#commit").filter({ hasText: /^[0-9a-f]{7,}$/ }).waitFor();
  await page.getByRole("button", { name: "同步到本机", exact: true }).waitFor();
  assert.deepEqual(await readdir(folder), ["README.md"]);
  const preview = page.getByRole("link", { name: "打开开发预览", exact: true });
  assert.equal(await preview.getAttribute("href"), "http://studio.local:8765/working/");
  assert.equal(await page.locator("#dev-entry").textContent(), "npm run dev");
  await editDeployment(page);
}

async function editDeployment(page) {
  const url = "https://example.test/shared/";
  await page.getByRole("button", { name: "编辑链接", exact: true }).click();
  await page.locator("#edit-deploy_url").fill(url);
  await page.locator("#edit-deploy_label").fill("已部署测试站");
  await page.getByRole("button", { name: "保存链接", exact: true }).click();
  const deploy = page.getByRole("link", { name: "打开已部署测试站", exact: true });
  await deploy.waitFor();
  assert.equal(await deploy.getAttribute("href"), url);
  await application.evaluate(({ shell }) => {
    shell.openExternal = async target => { globalThis.testOpenedUrl = target; };
  });
  await deploy.click();
  await page.getByRole("button", { name: "复制已部署测试站地址", exact: true }).click();
  await page.getByText("访问地址已复制。", { exact: true }).waitFor();
  assert.equal(await application.evaluate(() => globalThis.testOpenedUrl), url);
  assert.equal(await application.evaluate(() => globalThis.testProjectClipboard), url);
}

async function switchProjects(page, path) {
  await connectRegistry(page, path);
  await page.getByRole("button", { name: initial.name, exact: true }).click();
  await page.locator("#chat-toggle").click();
  await page.locator("#prompt").fill("First project draft");
  await page.getByRole("button", { name: "Verification Workspace", exact: true }).click();
  await page.getByRole("heading", { name: "Verification Workspace", exact: true }).waitFor();
  await page.locator("#chat-toggle").click();
  await page.locator("#commit").filter({ hasText: /^[0-9a-f]{7,}$/ }).waitFor();
  await page.locator("#worktrees li").filter({ hasText: "agent-test-branch" }).waitFor();
  assert.match(await page.locator("#worktrees li").textContent(), /agent worktree/);
  await page.locator("#chat-toggle").click();
  assert.equal(await page.locator("#prompt").inputValue(), "");
  await page.locator("#prompt").fill("Second project draft");
  await page.getByRole("button", { name: initial.name, exact: true }).click();
  assert.equal(await page.locator("#prompt").inputValue(), "First project draft");
  await page.getByRole("button", { name: "Verification Workspace", exact: true }).click();
  assert.equal(await page.locator("#prompt").inputValue(), "Second project draft");
}

try {
  const page = await application.firstWindow();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await ready(page);
  if (initial.origin) await switchLanguage(page);
  if (process.env.PORTSIDE_TEST_AXE) {
    await page.addInitScript({ path: process.env.PORTSIDE_TEST_AXE });
    await page.reload();
    await ready(page);
    await accessibility(page);
  }
  await screenshot(page, process.env.PORTSIDE_TEST_SCREENSHOT);
  await chatDisclosure(page);
  await setup(page);
  await copyContext(page);
  if (baseline.inboxes.includes(initial.id) && (await page.locator("#inbox-count").textContent()) === "0 待导入") {
    await page.getByRole("button", { name: "立即导入" }).click();
    await page.locator("#inbox-message").waitFor();
  }
  if (process.env.PORTSIDE_TEST_HARNESS === "1") await chat(page);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  if (process.env.PORTSIDE_TEST_ONBOARD_REGISTRY) await onboardFolder(page, process.env.PORTSIDE_TEST_ONBOARD_REGISTRY);
  if (process.env.PORTSIDE_TEST_SECOND_REGISTRY) await switchProjects(page, process.env.PORTSIDE_TEST_SECOND_REGISTRY);
  assert.deepEqual(errors, []);
  console.log("Electron project, live Studio SSH/Git, inbox action and settings verified"
    + (process.env.PORTSIDE_TEST_HARNESS === "1" ? ", with a real DeepSeek turn." : "."));
} finally {
  await application.close();
}
