import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { productName } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url)));
const bundle = `../dist/${productName}-darwin-arm64/${productName}.app`;

export const executablePath = process.env.PORTSIDE_TEST_BINARY
  || fileURLToPath(new URL(`${bundle}/Contents/MacOS/${productName}`, import.meta.url));
