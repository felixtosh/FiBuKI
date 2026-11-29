/**
 * The extension's debug log is gone (#837). It carried page HTML, bank portals
 * included, and the server stored none of it since #635. Nothing in the
 * extension posts it, and the app has no route that takes it.
 */

const fs = require("fs");
const path = require("path");

const EXTENSION_DIR = path.join(__dirname, "..");
const REPO_ROOT = path.join(EXTENSION_DIR, "..", "..");

const runtimeScripts = fs
  .readdirSync(EXTENSION_DIR)
  .filter((name) => name.endsWith(".js") && name !== "jest.config.js");

describe("the debug log (#837)", () => {
  it("finds the extension's runtime scripts", () => {
    expect(runtimeScripts).toEqual(expect.arrayContaining(["background.js", "content.js", "sandbox.js"]));
  });

  it.each(runtimeScripts)("%s neither posts nor offers it", (name) => {
    const offending = fs
      .readFileSync(path.join(EXTENSION_DIR, name), "utf-8")
      .split("\n")
      .map((line, i) => `${name}:${i + 1}: ${line.trim()}`)
      .filter((line) => /\/api\/browser\/log|sendDebugLog|refreshSnapshot|DEBUG_LOG_URL/.test(line));
    expect(offending).toEqual([]);
  });

  it("the app has no route for it", () => {
    expect(fs.existsSync(path.join(REPO_ROOT, "app", "api", "browser", "log"))).toBe(false);
  });
});
