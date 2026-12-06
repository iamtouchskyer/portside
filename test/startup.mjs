import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron } from "playwright";
import { themes } from "../app/themes.mjs";
import { executablePath } from "./app-binary.mjs";

const testEnvironment = { ...process.env };
delete testEnvironment.ELECTRON_RUN_AS_NODE;

async function verifyIntro(page) {
  const startup = page.locator("#startup");
  await startup.waitFor({ state: "visible" });
  assert.equal(await page.title(), "Portside");
  assert.equal(await page.locator("html").getAttribute("data-theme"), "midnight-galaxy");
  assert.equal(await page.locator(".shell").evaluate(shell => shell.inert), true);
  if (process.env.PORTSIDE_TEST_STARTUP_SCREENSHOT) {
    await startup.evaluate(node => {
      for (const animation of node.getAnimations({ subtree: true })) {
        animation.pause();
        animation.currentTime = 900;
      }
    });
    await page.screenshot({ path: process.env.PORTSIDE_TEST_STARTUP_SCREENSHOT });
    await startup.evaluate(node => {
      for (const animation of node.getAnimations({ subtree: true })) animation.play();
    });
  }
  await startup.waitFor({ state: "hidden" });
  assert.equal(await page.locator(".shell").evaluate(shell => shell.inert), false);
  await page.getByRole("button", { name: "Appearance & language" }).click();
  await page.getByRole("dialog", { name: "Appearance & language" }).waitFor();
}

async function verifySkip(page) {
  await page.reload();
  await page.waitForFunction(() => !document.documentElement.classList.contains("launch-pending"));
  assert.equal(await page.locator("#startup").isHidden(), true);
  assert.equal(await page.locator(".shell").evaluate(shell => shell.inert), false);
  assert.equal(await page.evaluate(() => window.startupShown), false);
}

const scratch = await mkdtemp(join(tmpdir(), "portside-startup-"));
let application;
try {
  const profile = join(scratch, "profile");
  await mkdir(profile);
  await writeFile(join(profile, "appearance.json"), JSON.stringify({ theme: "midnight-galaxy", language: "en" }));
  application = await _electron.launch({
    executablePath,
    args: ["--verify-window", `--user-data-dir=${profile}`],
    env: { ...testEnvironment, HOME: scratch },
  });
  const page = await application.firstWindow();
  assert.equal(await application.evaluate(({ app }) => app.getName()), "Portside");
  const background = await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBackgroundColor());
  assert.equal(background, themes["midnight-galaxy"].canvas);
  await verifyIntro(page);
  await page.addInitScript(() => {
    window.startupShown = false;
    new MutationObserver(records => {
      if (records.some(record => record.target.id === "startup")) window.startupShown = true;
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ["hidden"] });
  });
  await verifySkip(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  assert.equal(await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches), true);
  await page.evaluate(() => sessionStorage.clear());
  await verifySkip(page);
  console.log("Portside name, themed startup animation, workspace handoff, reload and Reduce Motion verified.");
} finally {
  if (application) await application.close();
  await rm(scratch, { recursive: true, force: true });
}
