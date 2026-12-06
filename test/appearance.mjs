import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron } from "playwright";
import { themes } from "../app/themes.mjs";
import { executablePath } from "./app-binary.mjs";

const testEnvironment = { ...process.env };
delete testEnvironment.ELECTRON_RUN_AS_NODE;

const scratch = await mkdtemp(join(tmpdir(), "portside-appearance-"));
const home = join(scratch, "home");
let application;

async function launch() {
  application = await _electron.launch({
    executablePath,
    args: ["--verify-window", "--user-data-dir=" + join(scratch, "profile")],
    env: { ...testEnvironment, HOME: home },
  });
  return application.firstWindow();
}

async function persisted(page, theme, language) {
  await page.waitForFunction(async ({ theme, language }) => {
    const saved = await window.portside.appearance();
    return saved.theme === theme && saved.language === language;
  }, { theme, language });
}

async function checkContrast(page) {
  const cases = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d", { willReadFrequently: true });
    function luminance(color) {
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      const channels = [...context.getImageData(0, 0, 1, 1).data].slice(0, 3).map(value => value / 255);
      const linear = channels.map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
      return linear[0] * .2126 + linear[1] * .7152 + linear[2] * .0722;
    }
    const pairs = [
      ["#appearance-title", "#appearance"],
      [".theme-option:has(input:checked) > span:last-child", ".theme-option:has(input:checked)"],
      [".brand small", ".sidebar"],
      ["#empty-message", "body"],
      ["#connect", "#connect"],
    ];
    return pairs.map(([text, surface]) => {
      const foreground = luminance(getComputedStyle(document.querySelector(text)).color);
      const background = luminance(getComputedStyle(document.querySelector(surface)).backgroundColor);
      return [text, (Math.max(foreground, background) + .05) / (Math.min(foreground, background) + .05)];
    });
  });
  for (const [label, ratio] of cases) assert(ratio >= 4.5, `${label}: contrast ${ratio.toFixed(2)}`);
}

async function verifyThemes(page) {
  await page.getByRole("button", { name: "外观与语言", exact: true }).click();
  await page.locator("#app-language").selectOption("en");
  await persisted(page, "light", "en");
  await page.getByRole("dialog", { name: "Appearance & language" }).waitFor();
  assert.equal(await page.getByRole("radio").count(), 6);
  const canvases = new Set();
  for (const [key, theme] of Object.entries(themes)) {
    await page.locator(`#theme-grid input[value="${key}"]`).check();
    await persisted(page, key, "en");
    assert.equal(await page.locator("html").getAttribute("data-theme"), key);
    assert.equal(await application.evaluate(({ nativeTheme }) => nativeTheme.themeSource), theme.scheme);
    canvases.add(await page.locator("body").evaluate(node => getComputedStyle(node).backgroundColor));
    await checkContrast(page);
  }
  assert.equal(canvases.size, 6);
  if (process.env.PORTSIDE_TEST_APPEARANCE_SCREENSHOT) {
    await page.screenshot({ path: process.env.PORTSIDE_TEST_APPEARANCE_SCREENSHOT });
  }
  await page.locator("#appearance-close").click();
  await page.getByText("Not configured", { exact: true }).waitFor();
}

async function verifyNativePicker(page) {
  await application.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async (window, options) => {
      globalThis.appearancePicker = options;
      return { canceled: false, filePaths: [folder] };
    };
  }, home);
  await page.getByRole("button", { name: "Connection settings", exact: true }).click();
  await page.getByRole("button", { name: "Choose folder", exact: true }).click();
  await page.waitForFunction(folder => document.querySelector("#workspace-directory").value === folder, home);
  const picker = await application.evaluate(() => globalThis.appearancePicker);
  assert.equal(picker.title, "Choose the default workspace folder");
  assert.equal(picker.buttonLabel, "Choose folder");
}

try {
  await mkdir(home);
  let page = await launch();
  await page.getByText("尚未配置", { exact: true }).waitFor();
  await verifyThemes(page);
  await verifyNativePicker(page);
  await application.close();
  page = await launch();
  await page.getByText("Not configured", { exact: true }).waitFor();
  assert.equal(await page.locator("html").getAttribute("data-theme"), "midnight-galaxy");
  assert.equal(await page.locator("html").getAttribute("lang"), "en");
  console.log("Six themes, contrast, native colors, offline language, dialog labels, and restart verified.");
} finally {
  if (application) await application.close();
  await rm(scratch, { recursive: true, force: true });
}
