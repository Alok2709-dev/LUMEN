#!/usr/bin/env node
/* ==========================================================================
   LUMEN by Alok Shukla - Windows smoke tests for CI (GitHub Windows runner)

   Starts the packaged app (release/win-unpacked/LUMEN.exe) in smoke mode
   (LUMEN_SMOKE_REPORT=<file>): LUMEN sets itself up as usual, reports what
   worked, and quits on its own. Checks:
     1. The app starts and its window shows.
     2. Taskbar: the jump list and the thumbnail buttons are accepted by Windows.
     3. Single instance: a second launch with --lumen-mode=pill exits at once
        and the running copy switches to the Dynamic Pill.
     4. System media (SMTC): the PowerShell / WinRT helper runs. LUMEN plays a
        short tone with Media Session metadata in a hidden window; seeing that
        session come back through SMTC is reported, but only warned about when
        missing, because CI machines may have no audio device.

   Not shipped in the app (not listed in package.json build.files).
   Usage: node scripts/ci-win-smoke.js
   ========================================================================== */

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const EXE = path.join(ROOT, "release", "win-unpacked", "LUMEN.exe");
const results = [];

function record(name, ok, detail, { soft = false } = {}) {
  results.push({ name, ok, soft });
  const label = ok ? "PASS" : soft ? "WARN" : "FAIL";
  console.log(`${label}  ${name}${detail ? `  — ${detail}` : ""}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

async function waitFor(fn, timeoutMs, stepMs = 250) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = fn();
    if (value) return value;
    await sleep(stepMs);
  }
  return null;
}

function launch(args, env) {
  const child = spawn(EXE, args, { env: { ...process.env, ...env }, stdio: "ignore", windowsHide: false });
  const exit = new Promise((resolve) => {
    child.on("exit", (code) => resolve({ code }));
    child.on("error", (err) => resolve({ code: null, error: err.message }));
  });
  return { child, exit };
}

(async () => {
  if (process.platform !== "win32") {
    console.log("Windows only; skipping");
    return;
  }
  if (!fs.existsSync(EXE)) {
    record("packaged app exists", false, EXE);
    process.exit(1);
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumen-win-smoke-"));
  const report = path.join(dir, "report.json");

  // 1. First copy, in smoke mode
  const first = launch([], { LUMEN_SMOKE_REPORT: report, LUMEN_SMOKE_HOLD_MS: "30000" });
  const ready = await waitFor(() => {
    const r = readJson(report);
    return r && r.ready ? r : null;
  }, 90000);
  record("app starts and shows its window", !!ready, ready ? `version ${ready.version}` : "no ready report within 90 s");
  if (!ready) {
    first.child.kill();
    process.exit(1);
  }

  // 2. Second copy: must hand over and exit quickly
  const started = Date.now();
  const second = launch(["--lumen-mode=pill"], {});
  const secondExit = await Promise.race([second.exit, sleep(20000).then(() => null)]);
  const secondMs = Date.now() - started;
  if (!secondExit) second.child.kill();
  record("second launch exits (single instance)", !!secondExit && secondExit.code === 0,
    secondExit ? `exit ${secondExit.code} after ${secondMs} ms` : "still running after 20 s");

  // 3. Wait for the first copy to finish its report and quit
  const firstExit = await Promise.race([first.exit, sleep(90000).then(() => null)]);
  if (!firstExit) first.child.kill();
  const final = readJson(report) || {};
  record("app quits cleanly after the smoke run", !!firstExit && firstExit.code === 0, firstExit ? `exit ${firstExit.code}` : "did not quit");

  const handed = Array.isArray(final.secondInstances) ? final.secondInstances : [];
  record("running copy received the jump list mode", handed.some((s) => s.mode === "pill") && final.modeAfter === "pill",
    JSON.stringify({ secondInstances: handed, modeAfter: final.modeAfter }));
  record("jump list accepted by Windows", final.jumpList === true, String(final.jumpList));
  record("thumbnail buttons accepted by Windows", final.thumbar === true, String(final.thumbar));
  const trayIcon = final.trayIcon || null;
  record("tray icon loads (not blank)", !!trayIcon && trayIcon.empty === false && trayIcon.width >= 16,
    JSON.stringify(trayIcon));

  const media = Array.isArray(final.media) ? final.media : [];
  const helperRan = media.some((m) => m && m.connected === true);
  record("SMTC helper runs (PowerShell / WinRT)", helperRan, JSON.stringify(media.slice(-1)[0] || null));
  const sawOwnSession = media.some((m) => m && m.track === "LUMEN Smoke");
  record("SMTC reads a live media session", sawOwnSession,
    sawOwnSession ? JSON.stringify(media.find((m) => m.track === "LUMEN Smoke")) : `tone played: ${final.tonePlaying}`, { soft: true });

  const failed = results.filter((r) => !r.ok && !r.soft);
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${passed}/${results.length} Windows smoke checks passed${failed.length ? `, ${failed.length} failed` : ""}`);
  process.exit(failed.length ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
