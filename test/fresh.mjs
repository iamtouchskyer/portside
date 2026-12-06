import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { _electron } from "playwright";
import { executablePath as sourceBinary } from "./app-binary.mjs";

const testEnvironment = { ...process.env };
delete testEnvironment.ELECTRON_RUN_AS_NODE;

const scratch = await mkdtemp(join(tmpdir(), "portside-fresh-"));
let application;
try {
  const home = join(scratch, "home");
  await mkdir(home);
  const sourceBundle = dirname(dirname(dirname(sourceBinary)));
  const installed = join(scratch, basename(sourceBundle));
  execFileSync("/usr/bin/ditto", [sourceBundle, installed]);
  application = await _electron.launch({
    args: ["--verify-window", "--user-data-dir=" + join(scratch, "profile")],
    executablePath: join(installed, relative(sourceBundle, sourceBinary)),
    env: { ...testEnvironment, HOME: home },
  });
  const page = await application.firstWindow();
  await page.getByText("尚未配置", { exact: true }).waitFor();
  await page.getByText("请在连接设置中填写 SSH 地址和远端项目登记表。", { exact: true }).waitFor();
  assert.equal(await page.locator("#share-open").isDisabled(), true);
  await page.getByRole("button", { name: "连接设置", exact: true }).click();
  assert.equal(await page.locator("#ssh").inputValue(), "");
  assert.equal(await page.locator("#registry").inputValue(), "");
  assert.equal(await page.locator("#workspace-directory").inputValue(), join(home, "Portside-Workspaces"));
  console.log("Relocated app opened with a clean profile and offered connection setup.");
} finally {
  if (application) await application.close();
  await new Promise(resolve => setTimeout(resolve, 1000));
  execFileSync("/bin/rm", ["-rf", scratch]);
}
