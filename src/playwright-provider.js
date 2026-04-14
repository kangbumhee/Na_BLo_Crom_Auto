const fs = require("fs");
const path = require("path");

function resolveBundledBrowsersPath() {
  const packagedCandidate = path.join(
    process.resourcesPath || "",
    "app.asar.unpacked",
    "node_modules",
    "playwright-core",
    ".local-browsers"
  );

  if (packagedCandidate && fs.existsSync(packagedCandidate)) {
    return packagedCandidate;
  }

  const localCandidate = path.resolve(__dirname, "..", "node_modules", "playwright-core", ".local-browsers");
  if (fs.existsSync(localCandidate)) {
    return localCandidate;
  }

  return "";
}

if (!process.env.PLAYWRIGHT_BROWSERS_PATH) {
  const bundledPath = resolveBundledBrowsersPath();
  process.env.PLAYWRIGHT_BROWSERS_PATH = bundledPath || "0";
}

const { chromium } = require("playwright");

module.exports = {
  chromium
};

