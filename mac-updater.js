/* ==========================================================================
   LUMEN by Alok Shukla — macOS in-app updater

   LUMEN for Mac is ad-hoc signed (no Apple Developer ID), and Squirrel.Mac
   (electron-updater's MacUpdater) refuses to install updates for apps that
   are not Developer-ID signed. So on macOS LUMEN updates itself:

     1. Reads latest-mac.yml from the newest GitHub release (published by the
        existing "Build and Release LUMEN" workflow).
     2. Downloads the matching LUMEN-x.y.z-mac.zip in the background and
        verifies its sha512 against latest-mac.yml.
     3. Unpacks it with ditto and checks the bundle id + version.
     4. "Restart & Install" (or simply quitting LUMEN) runs a tiny detached
        script that waits for LUMEN to exit, swaps LUMEN.app in place (with a
        rollback copy), clears quarantine and relaunches.

   No DMG, no drag-to-Applications, no reinstall. If LUMEN is running from a
   place it cannot replace itself (the DMG, App Translocation, a read-only
   folder) the user gets the DMG link as before.
   ========================================================================== */

"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn, execFile } = require("child_process");

const RELEASES = "https://github.com/Alok2709-dev/LUMEN/releases";
const FEED_URL = `${RELEASES}/latest/download/latest-mac.yml`;
const STAGE_DIR_NAME = "pending-update";
const FEED_TIMEOUT_MS = 15000;
const DOWNLOAD_IDLE_TIMEOUT_MS = 60000;

const SWAP_SCRIPT = `#!/bin/bash
# LUMEN by Alok Shukla - installs a downloaded update after LUMEN quits
PID="$1"; TARGET="$2"; NEWAPP="$3"; RELAUNCH="$4"; STAGE="$5"
case "$TARGET" in *.app) ;; *) exit 1 ;; esac
case "$NEWAPP" in *.app) ;; *) exit 1 ;; esac
[ -d "$NEWAPP" ] || exit 1
alive() {
  kill -0 "$1" 2>/dev/null || return 1
  case "$(ps -o stat= -p "$1" 2>/dev/null)" in *Z*) return 1 ;; esac
  return 0
}
for i in $(seq 1 240); do
  alive "$PID" || break
  sleep 0.25
done
if alive "$PID"; then exit 1; fi
BACKUP="\${TARGET%.app}.lumen-backup.app"
rm -rf "$BACKUP"
if mv "$TARGET" "$BACKUP"; then
  if /usr/bin/ditto "$NEWAPP" "$TARGET"; then
    rm -rf "$BACKUP"
  else
    rm -rf "$TARGET"
    mv "$BACKUP" "$TARGET"
  fi
fi
/usr/bin/xattr -dr com.apple.quarantine "$TARGET" 2>/dev/null
if [ -n "$STAGE" ] && [ -d "$STAGE" ]; then rm -rf "$STAGE"; fi
if [ "$RELAUNCH" = "1" ]; then /usr/bin/open "$TARGET"; fi
exit 0
`;

function unquote(value) {
  return String(value || "").trim().replace(/^['"]|['"]$/g, "");
}

/** Minimal parser for electron-builder's latest-mac.yml. */
function parseLatestMacYml(text) {
  const out = { version: "", files: [] };
  let inFiles = false;
  let current = null;
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.replace(/\s+$/, "");
    if (!line.trim() || line.trim().startsWith("#")) continue;
    let m;
    if (/^\S/.test(line)) {
      inFiles = false;
      current = null;
      if ((m = /^version:\s*(.+)$/.exec(line))) out.version = unquote(m[1]);
      else if (/^files:\s*$/.test(line)) inFiles = true;
      continue;
    }
    if (!inFiles) continue;
    if ((m = /^\s*-\s+url:\s*(.+)$/.exec(line))) {
      current = { url: unquote(m[1]), sha512: "", size: 0 };
      out.files.push(current);
    } else if (current && (m = /^\s+(sha512|size):\s*(.+)$/.exec(line))) {
      if (m[1] === "size") current.size = Number(unquote(m[2])) || 0;
      else current.sha512 = unquote(m[2]);
    }
  }
  return out;
}

function isNewerVersion(remote, local) {
  const parse = (v) => String(v || "").replace(/^v/, "").split("-")[0].split(".").map((n) => parseInt(n, 10) || 0);
  const r = parse(remote);
  const l = parse(local);
  for (let i = 0; i < Math.max(r.length, l.length); i++) {
    if ((r[i] || 0) > (l[i] || 0)) return true;
    if ((r[i] || 0) < (l[i] || 0)) return false;
  }
  return false;
}

/** Picks the .zip for this Mac's CPU (arm64 / x64 / universal / single-arch build). */
function pickZip(files, arch) {
  const zips = (files || []).filter((f) => /\.zip$/i.test(f.url) && f.sha512 && !/[\\/]|\.\./.test(f.url));
  if (zips.length === 0) return null;
  const byArch = (re) => zips.find((f) => re.test(f.url));
  if (arch === "arm64") return byArch(/arm64/i) || byArch(/universal/i) || zips.find((f) => !/x64/i.test(f.url)) || null;
  return byArch(/universal/i) || zips.find((f) => !/arm64/i.test(f.url)) || null;
}

// System calls (swappable in tests)
const sys = { execFile, spawn };

function run(file, args, timeout = 120000) {
  return new Promise((resolve, reject) => {
    sys.execFile(file, args, { timeout, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message || "").toString().trim() || `${file} failed`));
      else resolve(String(stdout || "").trim());
    });
  });
}

function createMacUpdater({ app, net, onStatus }) {
  const state = {
    inflight: null, // Promise of the check that is running
    currentNotice: null, // "available" notice of the running check, for checks that join it
    foreground: false, // someone is waiting for the running check's notices
    staged: null, // { version, newAppPath, stageDir }
    installing: false,
    lastAvailable: null
  };

  const emit = (payload) => {
    try {
      onStatus && onStatus(payload);
    } catch {
      // renderer may be gone
    }
  };

  const doFetch = (url, opts) => (net && typeof net.fetch === "function" ? net.fetch(url, opts) : globalThis.fetch(url, opts));
  const currentVersion = () => app.getVersion();
  const stageRoot = () => path.join(app.getPath("userData"), STAGE_DIR_NAME);
  const manualUrl = (version) => `${RELEASES}/download/v${version}/LUMEN-${version}-mac.dmg`;

  function bundlePath() {
    return path.resolve(app.getPath("exe"), "..", "..", "..");
  }

  /** Can LUMEN replace its own .app bundle where it is running from? */
  function selfUpdateBlocker() {
    if (!app.isPackaged) return "Development build";
    const bundle = bundlePath();
    if (!bundle.endsWith(".app")) return "Unexpected app location";
    if (bundle.includes("/AppTranslocation/") || bundle.startsWith("/Volumes/")) {
      return "Move LUMEN to your Applications folder to enable one-click updates";
    }
    try {
      fs.accessSync(path.dirname(bundle), fs.constants.W_OK);
      fs.accessSync(bundle, fs.constants.W_OK);
    } catch {
      return "LUMEN cannot write to its folder (move it to Applications)";
    }
    return "";
  }

  async function fetchFeed() {
    const res = await doFetch(`${FEED_URL}?t=${Date.now()}`, { signal: AbortSignal.timeout(FEED_TIMEOUT_MS), cache: "no-store" });
    if (!res.ok) throw new Error(res.status === 404 ? "No Mac release published yet" : `Update server returned HTTP ${res.status}`);
    const feed = parseLatestMacYml(await res.text());
    if (!feed.version) throw new Error("Update feed is missing a version");
    return feed;
  }

  async function download(url, file, expectedSha512, expectedSize, version) {
    const res = await doFetch(url, { cache: "no-store" });
    if (!res.ok || !res.body) throw new Error(`Download failed (HTTP ${res.status})`);
    const total = Number(res.headers.get("content-length")) || expectedSize || 0;
    const hash = crypto.createHash("sha512");
    const out = fs.createWriteStream(file);
    const reader = res.body.getReader();
    let received = 0;
    let lastPercent = -1;
    let idleTimer = null;

    const armIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => reader.cancel(new Error("Download stalled")).catch(() => {}), DOWNLOAD_IDLE_TIMEOUT_MS);
    };

    try {
      armIdle();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        armIdle();
        const chunk = Buffer.from(value);
        hash.update(chunk);
        received += chunk.length;
        if (!out.write(chunk)) await new Promise((r) => out.once("drain", r));
        const percent = total ? Math.min(100, Math.floor((received / total) * 100)) : 0;
        if (percent !== lastPercent) {
          lastPercent = percent;
          emit({ status: "downloading", percent, version, message: `Downloading update... ${percent}%` });
        }
      }
    } finally {
      clearTimeout(idleTimer);
      await new Promise((r) => out.end(r));
    }

    if (expectedSize && received !== expectedSize) throw new Error("Downloaded update is incomplete");
    if (hash.digest("base64") !== expectedSha512) throw new Error("Downloaded update failed its integrity check");
  }

  async function readPlistKey(appPath, key) {
    return run("/usr/bin/defaults", ["read", path.join(appPath, "Contents", "Info"), key], 10000);
  }

  async function prepare(feed, zip) {
    const root = stageRoot();
    fs.rmSync(root, { recursive: true, force: true });
    const stageDir = path.join(root, feed.version);
    fs.mkdirSync(stageDir, { recursive: true });

    const zipFile = path.join(stageDir, "update.zip");
    const zipUrl = `${RELEASES}/download/v${feed.version}/${encodeURIComponent(zip.url)}`;
    await download(zipUrl, zipFile, zip.sha512, zip.size, feed.version);

    const extractDir = path.join(stageDir, "app");
    fs.mkdirSync(extractDir, { recursive: true });
    await run("/usr/bin/ditto", ["-x", "-k", zipFile, extractDir], 300000);
    fs.rmSync(zipFile, { force: true });

    const appName = fs.readdirSync(extractDir).find((n) => n.endsWith(".app"));
    if (!appName) throw new Error("Update package does not contain LUMEN.app");
    const newAppPath = path.join(extractDir, appName);

    const [newId, curId, newVersion] = await Promise.all([
      readPlistKey(newAppPath, "CFBundleIdentifier"),
      readPlistKey(bundlePath(), "CFBundleIdentifier"),
      readPlistKey(newAppPath, "CFBundleShortVersionString")
    ]);
    if (newId !== curId) throw new Error("Update package is not LUMEN");
    if (newVersion.replace(/^v/, "") !== feed.version.replace(/^v/, "")) {
      throw new Error("Update package version does not match the release");
    }

    // Never install a build this Mac's CPU cannot run (e.g. an arm64-only build on an Intel Mac)
    const binary = path.join(newAppPath, "Contents", "MacOS", path.basename(app.getPath("exe")));
    const archs = await run("/usr/bin/lipo", ["-archs", binary], 10000).catch(() => "");
    const wanted = process.arch === "arm64" ? "arm64" : "x86_64";
    if (archs && !archs.split(/\s+/).includes(wanted)) {
      throw new Error(`Update package does not support this Mac (${archs})`);
    }

    // Files downloaded by LUMEN itself are not quarantined, but be safe
    await run("/usr/bin/xattr", ["-dr", "com.apple.quarantine", newAppPath], 60000).catch(() => {});
    return { version: feed.version, newAppPath, stageDir };
  }

  /**
   * Checks GitHub for a newer Mac build and, when possible, downloads it in the background.
   * opts.background: automatic check (no "checking / up to date / error" notices).
   * Resolves { ok, available, version, manual?, error? }.
   */
  async function check(opts) {
    const background = !!(opts && opts.background);
    if (state.staged) {
      emit({ status: "downloaded", version: state.staged.version, message: `Update v${state.staged.version} ready! Click Restart to apply.` });
      return { ok: true, available: true, version: state.staged.version };
    }
    if (state.inflight) {
      // A check is already running (usually the background one). Join it instead of
      // reporting a guess, and show its notices if the user asked for this check.
      if (!background && !state.foreground) {
        state.foreground = true;
        if (state.currentNotice) {
          // The running check already found the update (and may be downloading it)
          emit(state.currentNotice);
          return { ok: true, available: true, version: state.currentNotice.version, manual: !!state.currentNotice.manual };
        }
        emit({ status: "checking", message: "Checking for updates..." });
      }
      return state.inflight;
    }
    state.foreground = !background;
    if (!background) emit({ status: "checking", message: "Checking for updates..." });
    state.inflight = runCheck().finally(() => {
      state.inflight = null;
      state.foreground = false;
    });
    return state.inflight;
  }

  async function runCheck() {
    const quiet = () => !state.foreground;
    state.currentNotice = null;
    try {
      const feed = await fetchFeed();
      const local = currentVersion();
      if (!isNewerVersion(feed.version, local)) {
        if (!quiet()) emit({ status: "not-available", version: local, message: `LUMEN is up to date (v${local}).` });
        return { ok: true, available: false, version: local };
      }

      state.lastAvailable = feed.version;
      const blocker = selfUpdateBlocker();
      const zip = pickZip(feed.files, process.arch);
      if (blocker || !zip) {
        const reason = blocker || "This release has no Mac update package";
        state.currentNotice = {
          status: "available",
          version: feed.version,
          isMac: true,
          manual: true,
          macDownloadUrl: manualUrl(feed.version),
          message: `LUMEN v${feed.version} is available. ${reason}.`
        };
        emit(state.currentNotice);
        return { ok: true, available: true, version: feed.version, manual: true };
      }

      state.currentNotice = { status: "available", version: feed.version, isMac: true, manual: false, message: `Update v${feed.version} available! Downloading in background...` };
      emit(state.currentNotice);
      state.staged = await prepare(feed, zip);
      emit({ status: "downloaded", version: feed.version, message: `Update v${feed.version} ready! Click Restart to apply.` });
      return { ok: true, available: true, version: feed.version };
    } catch (err) {
      const message = err && err.message ? err.message : "Update check failed.";
      // Once an update was announced, a failed download must not leave "Downloading..." up
      if (!quiet() || state.currentNotice) emit({ status: "error", message: `Update: ${message}` });
      return { ok: false, error: message };
    }
  }

  function spawnSwap(relaunch) {
    if (!state.staged || state.installing) return false;
    const target = bundlePath();
    if (!fs.existsSync(state.staged.newAppPath)) {
      state.staged = null;
      return false;
    }
    const script = path.join(state.staged.stageDir, "install-update.sh");
    fs.writeFileSync(script, SWAP_SCRIPT, { mode: 0o755 });
    const child = sys.spawn("/bin/bash", [script, String(process.pid), target, state.staged.newAppPath, relaunch ? "1" : "0", state.staged.stageDir], {
      detached: true,
      stdio: "ignore"
    });
    child.unref();
    state.installing = true;
    return true;
  }

  /** "Restart & Install": swap in the staged update and relaunch. */
  function install() {
    if (!spawnSwap(true)) return false;
    setTimeout(() => app.quit(), 50);
    return true;
  }

  /** Called from will-quit: a staged update installs quietly whenever LUMEN quits. */
  function installOnQuit() {
    try {
      spawnSwap(false);
    } catch (err) {
      console.warn("Mac update on quit failed:", err.message);
    }
  }

  /** Removes leftovers of an older staged update on startup. */
  function cleanup() {
    try {
      const root = stageRoot();
      if (!fs.existsSync(root)) return;
      for (const name of fs.readdirSync(root)) {
        if (!isNewerVersion(name, currentVersion())) fs.rmSync(path.join(root, name), { recursive: true, force: true });
      }
    } catch {
      // best effort
    }
  }

  return { check, install, installOnQuit, cleanup, hasStagedUpdate: () => !!state.staged };
}

module.exports = {
  createMacUpdater,
  _internals: {
    parseLatestMacYml,
    isNewerVersion,
    pickZip,
    SWAP_SCRIPT,
    FEED_URL,
    setSystem: (overrides) => Object.assign(sys, overrides || {})
  }
};
