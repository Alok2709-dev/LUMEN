#!/usr/bin/env node
/* ==========================================================================
   LUMEN by Alok Shukla - macOS smoke tests for CI (GitHub macOS runner)

   Runs the parts of LUMEN that only real macOS can exercise:
     1. The in-app updater end to end with the real ditto / defaults / lipo /
        xattr tools: a fake installed LUMEN.app 4.0.0 is updated in place to a
        universal 4.0.1 build served from a local HTTP server.
     2. The AppleScript that exports Apple Music artwork compiles.
     3. The update swap script passes `bash -n`.
     4. The notch measurement (mac-notch.js, if present) runs and returns
        sane data (CI runners have no notch, so "no notch" is expected).

   Not shipped in the app (not listed in package.json build.files).
   Usage: node scripts/ci-mac-smoke.js
   ========================================================================== */

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const { execFileSync, spawn } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const results = [];

function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
}

function plist(id, version) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${id}</string>
<key>CFBundleShortVersionString</key><string>${version}</string>
<key>CFBundleExecutable</key><string>LUMEN</string>
</dict></plist>
`;
}

function makeApp(dir, version, marker, binarySource) {
  const app = path.join(dir, "LUMEN.app");
  fs.mkdirSync(path.join(app, "Contents", "MacOS"), { recursive: true });
  fs.writeFileSync(path.join(app, "Contents", "Info.plist"), plist("dev.alok.lumen", version));
  fs.copyFileSync(binarySource, path.join(app, "Contents", "MacOS", "LUMEN"));
  fs.chmodSync(path.join(app, "Contents", "MacOS", "LUMEN"), 0o755);
  fs.writeFileSync(path.join(app, "Contents", "marker.txt"), marker);
  return app;
}

function buildUniversalBinary(dir) {
  const src = path.join(dir, "main.c");
  const out = path.join(dir, "LUMEN-bin");
  fs.writeFileSync(src, "int main(void){return 0;}\n");
  try {
    execFileSync("clang", ["-arch", "arm64", "-arch", "x86_64", "-o", out, src], { stdio: "pipe" });
    return out;
  } catch (err) {
    console.log("clang universal build unavailable, using a plain file:", err.message.split("\n")[0]);
    fs.writeFileSync(out, "#!/bin/sh\nexit 0\n");
    return out;
  }
}

// ---------------------------------------------------------------- child: runs the updater, then exits
async function child(configPath) {
  const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
  const { createMacUpdater } = require(path.join(ROOT, "mac-updater.js"));
  const app = {
    isPackaged: true,
    getVersion: () => "4.0.0",
    getPath: (name) => (name === "userData" ? cfg.userData : name === "exe" ? cfg.exe : os.tmpdir()),
    quit: () => {}
  };
  const net = {
    fetch: (url, opts) => globalThis.fetch(String(url).replace("https://github.com/Alok2709-dev/LUMEN/releases", cfg.base), opts)
  };
  const events = [];
  const updater = createMacUpdater({ app, net, onStatus: (e) => events.push(e.status) });
  const res = await updater.check();
  fs.writeFileSync(cfg.report, JSON.stringify({ res, events, staged: updater.hasStagedUpdate() }));
  if (updater.hasStagedUpdate()) updater.installOnQuit();
  process.exit(0);
}

// ---------------------------------------------------------------- 1. updater end to end
async function testUpdater() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumen-ci-"));
  const bin = buildUniversalBinary(root);
  const installed = makeApp(path.join(root, "Applications"), "4.0.0", "OLD", bin);
  const buildDir = path.join(root, "build");
  makeApp(buildDir, "4.0.1", "NEW", bin);
  const zipFile = path.join(root, "LUMEN-4.0.1-mac.zip");
  execFileSync("/usr/bin/ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", path.join(buildDir, "LUMEN.app"), zipFile]);
  const zipBytes = fs.readFileSync(zipFile);
  const sha = crypto.createHash("sha512").update(zipBytes).digest("base64");
  const yml = `version: 4.0.1\nfiles:\n  - url: LUMEN-4.0.1-mac.zip\n    sha512: ${sha}\n    size: ${zipBytes.length}\npath: LUMEN-4.0.1-mac.zip\nsha512: ${sha}\n`;

  const server = http.createServer((req, res) => {
    if (req.url.startsWith("/latest/download/latest-mac.yml")) return res.end(yml);
    if (req.url === "/download/v4.0.1/LUMEN-4.0.1-mac.zip") {
      res.setHeader("content-length", zipBytes.length);
      return res.end(zipBytes);
    }
    res.statusCode = 404;
    res.end("not found");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const cfg = {
    base: `http://127.0.0.1:${server.address().port}`,
    userData: path.join(root, "userData"),
    exe: path.join(installed, "Contents", "MacOS", "LUMEN"),
    report: path.join(root, "report.json")
  };
  fs.mkdirSync(cfg.userData);
  const cfgPath = path.join(root, "cfg.json");
  fs.writeFileSync(cfgPath, JSON.stringify(cfg));

  const proc = spawn(process.execPath, [__filename, "--child", cfgPath], { stdio: "inherit" });
  await new Promise((r) => proc.on("exit", r));
  server.close();

  let report = null;
  try {
    report = JSON.parse(fs.readFileSync(cfg.report, "utf8"));
  } catch {
    record("updater: check + stage", false, "child produced no report");
    return;
  }
  record("updater: check + stage", report.res && report.res.available && report.staged, JSON.stringify(report));

  // The swap script waits for the child to exit, then replaces the app
  const marker = path.join(installed, "Contents", "marker.txt");
  let swapped = false;
  for (let i = 0; i < 120 && !swapped; i++) {
    await new Promise((r) => setTimeout(r, 250));
    try {
      swapped = fs.readFileSync(marker, "utf8") === "NEW";
    } catch {
      // mid-swap
    }
  }
  const version = execFileSync("/usr/bin/defaults", ["read", path.join(installed, "Contents", "Info"), "CFBundleShortVersionString"]).toString().trim();
  const backupLeft = fs.existsSync(path.join(root, "Applications", "LUMEN.lumen-backup.app"));
  const stageLeft = fs.existsSync(path.join(cfg.userData, "pending-update", "4.0.1"));
  record("updater: app swapped in place", swapped && version === "4.0.1" && !backupLeft && !stageLeft,
    `marker NEW=${swapped} version=${version} backupLeft=${backupLeft} stageLeft=${stageLeft}`);
  const archs = execFileSync("/usr/bin/lipo", ["-archs", path.join(installed, "Contents", "MacOS", "LUMEN")]).toString().trim();
  record("updater: universal binary intact after swap", /arm64/.test(archs) && /x86_64/.test(archs), archs);
}

// ---------------------------------------------------------------- 2. AppleScript compiles
function testAppleScript() {
  const { _internals } = require(path.join(ROOT, "mac-artwork.js"));
  const args = [];
  for (const line of _internals.EXPORT_SCRIPT) args.push("-e", line);
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "lumen-as-")), "export.scpt");
  try {
    execFileSync("/usr/bin/osacompile", ["-o", out, ...args], { stdio: "pipe" });
    record("artwork: Music export AppleScript compiles", true);
  } catch (err) {
    record("artwork: Music export AppleScript compiles", false, String(err.stderr || err.message));
  }
}

// ---------------------------------------------------------------- 3. swap script syntax
function testSwapSyntax() {
  const { _internals } = require(path.join(ROOT, "mac-updater.js"));
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "lumen-sh-")), "swap.sh");
  fs.writeFileSync(file, _internals.SWAP_SCRIPT);
  try {
    execFileSync("/bin/bash", ["-n", file], { stdio: "pipe" });
    record("updater: swap script syntax", true);
  } catch (err) {
    record("updater: swap script syntax", false, String(err.stderr || err.message));
  }
}

// ---------------------------------------------------------------- 4. notch measurement
async function testNotch() {
  const file = path.join(ROOT, "mac-notch.js");
  if (!fs.existsSync(file)) {
    console.log("SKIP  notch: mac-notch.js not present");
    return;
  }
  const notch = require(file);
  const fn = notch.measureScreens || notch.measure;
  if (typeof fn !== "function") {
    record("notch: module exposes measureScreens()", false, Object.keys(notch).join(","));
    return;
  }
  const started = Date.now();
  let screens;
  try {
    screens = await fn();
  } catch (err) {
    record("notch: measureScreens() never rejects", false, err.message);
    return;
  }
  const ms = Date.now() - started;
  const list = Array.isArray(screens) ? screens : screens && Array.isArray(screens.screens) ? screens.screens : null;
  record("notch: measureScreens() returns screen data", !!(list && list.length > 0), `${ms} ms ${JSON.stringify(screens)}`);
}

(async () => {
  if (process.argv[2] === "--child") return child(process.argv[3]);
  if (process.platform !== "darwin") {
    console.log("macOS only; skipping");
    return;
  }
  testSwapSyntax();
  testAppleScript();
  await testNotch();
  await testUpdater();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} macOS smoke checks passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
