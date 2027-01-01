// LUMEN 4.3 — Karaoke (Lite, macOS 14.2+): owns the native lumen-karaoke helper
// LUMEN by Alok Shukla
//
// main.js creates one controller (createMacKaraoke) and registers the karaoke:* IPC
// (registerKaraokeIpc). The helper (native/mac-karaoke/main.swift) captures the music
// app with a Core Audio process tap, mutes the app's own output while tapped and plays
// a centre-cancelled mix. It speaks JSON lines on stdin / stdout.
//
// Rules:
//   - Karaoke always starts off (nothing here is persisted except the vocal level, which
//     main.js keeps in settings.karaokeVocal).
//   - The renderer never sends a bundle ID or a path: it names a music service, main
//     maps it to a bundle ID, and the helper refuses anything outside [A-Za-z0-9.-].
//   - The helper is never restarted automatically. After 3 crashes in 2 minutes, start
//     is refused for the rest of that window.
//   - stop / shutdown close the helper's stdin (it cleans up on EOF) and SIGTERM it if it
//     lingers, so the music app is never left muted.
//
// Everything is dependency-injected (spawn, timers, platform) for the unit tests.
"use strict";

const path = require("path");

const HELPER_NAME = "lumen-karaoke";
const MUSIC_SERVICES = ["spotify", "apple-music", "universal"];
const SERVICE_BUNDLES = { spotify: "com.spotify.client", "apple-music": "com.apple.Music" };
// System Media on macOS: media-bridge.js reports the playing app as `device`
const DEVICE_BUNDLES = { Spotify: "com.spotify.client", "Apple Music": "com.apple.Music" };
const APP_NAMES = { "com.spotify.client": "Spotify", "com.apple.Music": "Apple Music" };
// System Settings → Privacy & Security → Screen & System Audio Recording (fixed, built here)
const PRIVACY_SETTINGS_URL = "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";

const HELPER_EVENTS = ["ready", "started", "waiting", "level", "stopped", "error"];
const HELPER_ERROR_CODES = ["permission", "unsupported-os", "app-not-found", "no-audio", "failed", "invalid"];
const MAX_LINE_CHARS = 8192;
const START_TIMEOUT_MS = 90 * 1000; // macOS may be showing its permission dialog
const STOP_GRACE_MS = 2000;
const CRASH_WINDOW_MS = 2 * 60 * 1000;
const CRASH_LIMIT = 3;

// ---------- pure helpers ----------

// Darwin 23.2 = macOS 14.2 (Core Audio process taps)
function isSupportedPlatform(platform, release) {
  if (platform !== "darwin") return false;
  const m = /^(\d+)\.(\d+)/.exec(String(release || ""));
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major > 23 || (major === 23 && minor >= 2);
}

// settings.karaokeVocal and karaoke:set-vocal: a number 0..1 (anything else is rejected)
function sanitizeVocal(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) return undefined;
  return Math.round(value * 100) / 100;
}

function isValidBundleId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 255 && /^[A-Za-z0-9.-]+$/.test(value);
}

// The app to tap for LUMEN's music service. System Media follows the app playing now.
function resolveTarget(service, nowPlayingDevice) {
  if (service === "spotify" || service === "apple-music") {
    const bundleId = SERVICE_BUNDLES[service];
    return { bundleId, app: APP_NAMES[bundleId], service };
  }
  if (service === "universal") {
    const bundleId = Object.prototype.hasOwnProperty.call(DEVICE_BUNDLES, nowPlayingDevice) ? DEVICE_BUNDLES[nowPlayingDevice] : "";
    if (bundleId) return { bundleId, app: APP_NAMES[bundleId], service };
    return {
      error: {
        code: "app-unknown",
        message: "Karaoke works with Spotify or Apple Music. Play a song in one of them, then turn karaoke on."
      }
    };
  }
  return { error: { code: "invalid", message: "Unknown music service." } };
}

function bundleForDevice(device) {
  return Object.prototype.hasOwnProperty.call(DEVICE_BUNDLES, device) ? DEVICE_BUNDLES[device] : "";
}

function friendlyError(code, app) {
  const name = app || "your music app";
  switch (code) {
    case "permission":
      return "LUMEN needs permission to record system audio. Turn LUMEN on in System Settings → Privacy & Security → Screen & System Audio Recording, then quit and reopen LUMEN.";
    case "app-not-found":
      return `${name} isn't playing. Open ${name}, play a song, then turn karaoke on.`;
    case "no-audio":
      return `No sound reached LUMEN from ${name}, so karaoke stopped. Check LUMEN's permission in System Settings → Privacy & Security → Screen & System Audio Recording.`;
    case "unsupported-os":
      return "Karaoke needs macOS 14.2 or newer.";
    case "crashed":
      return "Karaoke stopped unexpectedly. Your music plays normally again.";
    case "crash-limit":
      return "Karaoke keeps stopping. Try again in a couple of minutes.";
    case "missing":
      return "The karaoke helper is missing from this copy of LUMEN. Reinstall LUMEN.";
    case "timeout":
      return "Karaoke didn't start in time. Try again.";
    default:
      return "Karaoke couldn't start. Try again.";
  }
}

// One helper stdout line -> a clean event object, or null
function parseHelperLine(line) {
  if (typeof line !== "string" || !line || line.length > MAX_LINE_CHARS) return null;
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const event = obj.event;
  if (!HELPER_EVENTS.includes(event)) return null;
  const num = (v, lo, hi, dflt) => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : dflt);
  switch (event) {
    case "ready":
      return {
        event,
        version: typeof obj.version === "string" ? obj.version.slice(0, 32) : "",
        supported: obj.supported !== false
      };
    case "started":
      return { event, latencyMs: Math.round(num(obj.latencyMs, 0, 10000, 0)) };
    case "level":
      return { event, rmsDb: num(obj.rmsDb, -160, 0, -160) };
    case "error":
      return {
        event,
        code: HELPER_ERROR_CODES.includes(obj.code) ? obj.code : "failed",
        message: typeof obj.message === "string" ? obj.message.slice(0, 300) : ""
      };
    default:
      return { event };
  }
}

// Splits a byte stream into lines; an over-long line is dropped whole
function createLineReader(onLine) {
  let buf = "";
  let discarding = false;
  return function push(chunk) {
    buf += String(chunk);
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).replace(/\r$/, "");
      buf = buf.slice(nl + 1);
      if (discarding) discarding = false;
      else if (line) onLine(line);
    }
    if (buf.length > MAX_LINE_CHARS) {
      buf = "";
      discarding = true;
    }
  };
}

// Where the helper lives: Contents/Resources in the app, build/native in a dev checkout
function helperPath({ isPackaged, resourcesPath, appPath }) {
  if (isPackaged) return path.join(String(resourcesPath || ""), HELPER_NAME);
  return path.join(String(appPath || ""), "build", "native", HELPER_NAME);
}

// ---------- the controller ----------

function createMacKaraoke(deps) {
  const spawn = deps.spawn;
  const supported = isSupportedPlatform(deps.platform, deps.osRelease);
  const exe = deps.helperPath || "";
  const fileExists = deps.fileExists || (() => true);
  const onState = deps.onState || (() => {});
  const getVocal = deps.getVocal || (() => 0);
  const now = deps.now || Date.now;
  const setT = deps.setTimeout || setTimeout;
  const clearT = deps.clearTimeout || clearTimeout;
  const log = deps.log || (() => {});

  let state = {
    supported,
    running: false,
    starting: false,
    waiting: false,
    vocal: sanitizeVocal(getVocal()) ?? 0,
    latencyMs: 0,
    app: "",
    service: "",
    error: null
  };
  let session = null; // the helper that owns karaoke right now
  const retiring = new Set(); // helpers told to stop, not exited yet
  const crashes = [];
  let lastLevel = -160;

  function snapshot() {
    return { ...state, error: state.error ? { ...state.error } : null };
  }

  function publish(patch) {
    state = { ...state, ...patch };
    try {
      onState(snapshot());
    } catch (err) {
      log("state listener:", err && err.message);
    }
    return snapshot();
  }

  function errorObj(code, message) {
    return { code, message: message || friendlyError(code, state.app) };
  }

  function unref(t) {
    if (t && typeof t.unref === "function") t.unref();
    return t;
  }

  function write(s, obj) {
    const stdin = s && s.child && s.child.stdin;
    if (!stdin || stdin.destroyed || stdin.writable === false) return false;
    try {
      stdin.write(JSON.stringify(obj) + "\n");
      return true;
    } catch (err) {
      log("write:", err && err.message);
      return false;
    }
  }

  function kill(s, signal) {
    try {
      if (s.child && s.child.exitCode === null && s.child.signalCode == null) s.child.kill(signal);
    } catch {}
  }

  // Tell a helper to stop and let it go: stdin EOF makes it clean up and exit
  function retire(s, { immediate = false } = {}) {
    if (!s || s.retired) return;
    s.retired = true;
    if (s.startTimer) clearT(s.startTimer);
    s.startTimer = null;
    if (session === s) session = null;
    if (s.exited) return;
    retiring.add(s);
    write(s, { cmd: "stop" });
    try {
      if (s.child.stdin) s.child.stdin.end();
    } catch {}
    if (immediate) {
      kill(s, "SIGTERM");
      return;
    }
    s.killTimer = unref(setT(() => {
      kill(s, "SIGTERM");
      s.killTimer = unref(setT(() => kill(s, "SIGKILL"), STOP_GRACE_MS));
    }, STOP_GRACE_MS));
  }

  function onExit(s, code, signal) {
    if (s.exited) return;
    s.exited = true;
    retiring.delete(s);
    if (s.killTimer) clearT(s.killTimer);
    if (s.startTimer) clearT(s.startTimer);
    if (s.retired) return; // we asked it to go
    // Unexpected: report it, never restart on our own
    if (session === s) session = null;
    s.retired = true;
    crashes.push(now());
    log(`helper exited unexpectedly (code ${code}, signal ${signal})`);
    publish({ running: false, starting: false, waiting: false, latencyMs: 0, error: s.error || errorObj("crashed") });
  }

  function onEvent(s, ev) {
    if (s !== session) return; // a retiring helper: only its exit matters
    switch (ev.event) {
      case "ready":
        if (!ev.supported) {
          s.error = errorObj("unsupported-os");
          publish({ error: s.error });
          retire(s);
          publish({ running: false, starting: false, waiting: false });
          return;
        }
        s.ready = true;
        write(s, { cmd: "start", bundleId: s.bundleId, vocal: state.vocal });
        return;
      case "started":
        if (s.startTimer) clearT(s.startTimer);
        s.startTimer = null;
        publish({ running: true, starting: false, waiting: false, latencyMs: ev.latencyMs, error: null });
        return;
      case "waiting":
        publish({ waiting: true });
        return;
      case "level":
        lastLevel = ev.rmsDb;
        return;
      case "error":
        if (ev.code === "invalid") {
          log("helper refused a command:", ev.message);
          return;
        }
        s.error = errorObj(ev.code);
        publish({ error: s.error });
        return;
      case "stopped":
        // The helper stopped on its own (after an error): audio is released
        retire(s);
        publish({ running: false, starting: false, waiting: false, latencyMs: 0 });
        return;
      default:
    }
  }

  function start(target) {
    const t = target && typeof target === "object" ? target : {};
    if (!supported) return publish({ running: false, starting: false, error: errorObj("unsupported-os") });
    if (!isValidBundleId(t.bundleId)) return publish({ error: errorObj("failed", "Unknown music app.") });
    const app = typeof t.app === "string" ? t.app : APP_NAMES[t.bundleId] || "";
    const service = MUSIC_SERVICES.includes(t.service) ? t.service : "";
    if (session && session.bundleId === t.bundleId && (state.running || state.starting)) return snapshot();
    if (session) retire(session);

    const cutoff = now() - CRASH_WINDOW_MS;
    while (crashes.length && crashes[0] < cutoff) crashes.shift();
    if (crashes.length >= CRASH_LIMIT) {
      return publish({ running: false, starting: false, waiting: false, app, service, error: errorObj("crash-limit") });
    }
    if (!exe || !fileExists(exe)) {
      return publish({ running: false, starting: false, waiting: false, app, service, error: errorObj("missing") });
    }

    state.vocal = sanitizeVocal(getVocal()) ?? state.vocal;
    let child;
    try {
      child = spawn(exe, ["--serve"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    } catch (err) {
      log("spawn:", err && err.message);
      return publish({ running: false, starting: false, waiting: false, app, service, error: errorObj("failed") });
    }
    const s = { child, bundleId: t.bundleId, app, ready: false, retired: false, exited: false, error: null, startTimer: null, killTimer: null };
    session = s;
    const reader = createLineReader((line) => {
      const ev = parseHelperLine(line);
      if (ev) onEvent(s, ev);
      else log("unreadable helper line");
    });
    if (child.stdout) child.stdout.on("data", reader);
    if (child.stderr) child.stderr.on("data", (d) => log("helper:", String(d).slice(0, 300)));
    if (child.stdin) child.stdin.on("error", (err) => log("stdin:", err && err.message)); // EPIPE if it died
    child.on("error", (err) => {
      log("helper error:", err && err.message);
      if (!s.error) s.error = errorObj("failed");
      onExit(s, null, null);
    });
    child.on("close", (code, signal) => onExit(s, code, signal)); // after stdout is drained
    s.startTimer = unref(setT(() => {
      if (session !== s || state.running) return;
      s.error = errorObj("timeout");
      retire(s);
      publish({ running: false, starting: false, waiting: false, error: s.error });
    }, START_TIMEOUT_MS));
    return publish({ running: false, starting: true, waiting: false, latencyMs: 0, app, service, error: null });
  }

  // error: optional { code, message } to show (e.g. the playing app changed)
  function stop(opts) {
    const error = opts && opts.error ? { code: String(opts.error.code), message: String(opts.error.message || "") } : null;
    if (session) retire(session);
    return publish({ running: false, starting: false, waiting: false, latencyMs: 0, error });
  }

  function setVocal(value) {
    const v = sanitizeVocal(value);
    if (v === undefined) return null;
    state.vocal = v; // no state event: the renderer's slider already shows it
    if (session && session.ready) write(session, { cmd: "vocal", value: v });
    return snapshot();
  }

  // Main loads the settings after creating the controller: while karaoke is off, the
  // popover's Vocals level follows the saved setting (a running helper keeps its own)
  function refreshVocal() {
    if (!session) {
      const v = sanitizeVocal(getVocal());
      if (v !== undefined) state.vocal = v;
    }
    return snapshot();
  }

  // A reason karaoke can't start that main worked out itself (e.g. System Media unknown)
  function reportError(error) {
    return publish({ running: false, starting: false, waiting: false, error: { code: String(error.code), message: String(error.message || "") } });
  }

  // App quit: never leave the music app muted (the helper cleans up on SIGTERM or EOF)
  function shutdown() {
    if (session) retire(session, { immediate: true });
    for (const s of Array.from(retiring)) kill(s, "SIGTERM");
  }

  return {
    start,
    stop,
    setVocal,
    refreshVocal,
    reportError,
    shutdown,
    getState: snapshot,
    isActive: () => !!session,
    activeBundleId: () => (session ? session.bundleId : ""),
    // for tests / diagnostics
    _internals: () => ({ session, retiring: retiring.size, crashes: crashes.length, lastLevel })
  };
}

// ---------- IPC (validated; only LUMEN's own window) ----------

function registerKaraokeIpc({ ipcMain, karaoke, getWindow, getService, getNowPlayingDevice, openExternal, onVocalChanged, platform }) {
  const isLumenSender = (event) => {
    const win = getWindow && getWindow();
    return !!(win && !(typeof win.isDestroyed === "function" && win.isDestroyed()) &&
      event && event.sender && event.sender === win.webContents);
  };
  const refused = () => ({ ok: false, code: "forbidden" });
  const reply = (st, ok = true, extra) => ({ ...st, ok, ...(extra || {}) });

  ipcMain.handle("karaoke:status", (event) => (isLumenSender(event) ? reply(karaoke.getState()) : refused()));

  ipcMain.handle("karaoke:start", (event, req) => {
    if (!isLumenSender(event)) return refused();
    if (req !== undefined && req !== null && (typeof req !== "object" || Array.isArray(req))) {
      return reply(karaoke.getState(), false, { code: "invalid" });
    }
    let service = req && Object.prototype.hasOwnProperty.call(req, "service") ? req.service : undefined;
    if (service === undefined) service = getService ? getService() : "";
    if (!MUSIC_SERVICES.includes(service)) return reply(karaoke.getState(), false, { code: "invalid" });
    const target = resolveTarget(service, getNowPlayingDevice ? getNowPlayingDevice() : "");
    if (target.error) return reply(karaoke.reportError(target.error), false, { code: target.error.code });
    return reply(karaoke.start(target));
  });

  ipcMain.handle("karaoke:stop", (event) => (isLumenSender(event) ? reply(karaoke.stop()) : refused()));

  ipcMain.handle("karaoke:set-vocal", (event, value) => {
    if (!isLumenSender(event)) return refused();
    const v = sanitizeVocal(value);
    if (v === undefined) return reply(karaoke.getState(), false, { code: "invalid" });
    const st = karaoke.setVocal(v);
    if (onVocalChanged) onVocalChanged(v);
    return reply(st || karaoke.getState());
  });

  ipcMain.handle("karaoke:open-privacy-settings", (event) => {
    if (!isLumenSender(event) || platform !== "darwin") return false;
    try {
      openExternal(PRIVACY_SETTINGS_URL);
      return true;
    } catch {
      return false;
    }
  });

  return { isLumenSender };
}

module.exports = {
  createMacKaraoke,
  registerKaraokeIpc,
  isSupportedPlatform,
  sanitizeVocal,
  isValidBundleId,
  resolveTarget,
  bundleForDevice,
  friendlyError,
  parseHelperLine,
  createLineReader,
  helperPath,
  PRIVACY_SETTINGS_URL,
  MUSIC_SERVICES,
  HELPER_NAME,
  START_TIMEOUT_MS,
  STOP_GRACE_MS,
  CRASH_LIMIT,
  CRASH_WINDOW_MS
};
