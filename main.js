const {
  app,
  BrowserWindow,
  ipcMain,
  Tray,
  Menu,
  nativeImage,
  safeStorage,
  shell,
  globalShortcut,
  screen,
  session,
  desktopCapturer,
  net,
  powerMonitor,
  systemPreferences
} = require("electron");
const { autoUpdater } = require("electron-updater");
const path = require("path");
const fs = require("fs");
const http = require("http");
const https = require("https");
const crypto = require("crypto");
const { createWinTaskbar, parseModeArg } = require("./win-taskbar");

// One LUMEN at a time. Starting it again (Start menu, a jump list entry, a second
// double-click) hands the command line to the running copy instead.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) app.quit();

let win = null;
let tray = null;
let authServer = null;
let desktopBounds = { width: 1180, height: 740, x: undefined, y: undefined };

const STORE = path.join(app.getPath("userData"), "lumen-settings.json");

// Display modes supported by LUMEN 4.x ("pill" = Dynamic Pill around the notch / top-center)
const VALID_MODES = ["desktop", "everywhere", "ambient-lock", "pill"];

// Fixed window size for the Dynamic Pill (the pill itself grows inside this transparent area on hover)
const PILL_WINDOW = { width: 480, height: 240 }; // extra rows are click-through: room for toast + shadow

let settings = {
  spotifyClientId: "",
  musicService: "", // "" (platform default) | "spotify" | "apple-music" | "universal"
  mode: "desktop", // "desktop" | "everywhere" | "ambient-lock" | "pill"
  displayId: "",
  primaryColor: "#ff8a20",
  secondaryColor: "#ff3b00",
  gradientStyle: "2colors", // "2colors" | "single"
  glow: 75,
  borderThickness: 3,
  ambientBlur: 55,
  cornerRadius: 18,
  notchStyle: false,
  audioReactive: true,
  bassSensitivity: 1.2,
  beatSensitivity: 1.1,
  smoothing: 0.8,
  lyricSize: 44,
  lyricStyle: "reel-3d", // "reel-3d" | "cinematic" | "minimal" | "constellation"
  lyricFont: "syne", // "syne" | "manrope" | "serif"
  wordHighlight: true,
  estimatedWords: true,
  // LUMEN 4.2 — Hinglish lyrics: Devanagari lyrics shown as "off" (original) |
  // "latin" (Hinglish) | "both" (Hinglish + the original, small, under the current line)
  lyricRomanize: "off",
  lyricOffset: 0, // seconds, LRC convention: positive = lyrics appear earlier (base for every song)
  lyricOffsets: {}, // per-song corrections on top of lyricOffset: { "artist|title": seconds }, LRU order
  chameleon: false, // Auto-Match Album Art colors
  vinylSpin: false, // Spinning vinyl artwork
  frameRateMode: "auto", // "auto" (native on power, 60 FPS on battery) | "max" (always native) | "battery" (always 60)
  clickThrough: false,
  launchAtLogin: false,
  minimizeToTray: true,
  screensaverTimeout: 0,
  // Licensing & 5-Minute Trial
  isPro: false,
  licenseKey: "",
  trialStartedAt: 0,
  trialDurationMs: 5 * 60 * 1000, // 5 minutes
  accessToken: "",
  refreshToken: "",
  tokenExpiresAt: 0
};

// ----------------------------------------------------
// HIGH-REFRESH (120 FPS ProMotion)
// ----------------------------------------------------
// No Chromium GPU switches are forced: GPU rasterization is already on by default
// on supported Windows and macOS GPUs, and forcing it would also turn it on for GPUs
// Chromium blocks for rendering glitches (VMs, older drivers). requestAnimationFrame
// follows the display's native refresh rate; the renderer caps it at 60 FPS in
// "battery" mode, and in "auto" mode while the computer runs on battery (see
// setupPowerMonitor below).

// ----------------------------------------------------
// SETTINGS VALIDATION (pure helpers: no Electron APIs, unit-tested)
// ----------------------------------------------------

const SETTINGS_ALLOWED = [
  "spotifyClientId",
  "primaryColor",
  "secondaryColor",
  "gradientStyle",
  "glow",
  "borderThickness",
  "ambientBlur",
  "cornerRadius",
  "notchStyle",
  "audioReactive",
  "bassSensitivity",
  "beatSensitivity",
  "smoothing",
  "lyricSize",
  "lyricStyle",
  "lyricFont",
  "wordHighlight",
  "estimatedWords",
  "clickThrough",
  "launchAtLogin",
  "minimizeToTray",
  "screensaverTimeout",
  "displayId"
];

const FRAME_RATE_MODES = ["auto", "max", "battery"];
// Built-in lyric styles plus the LUMEN 4.1 lyric themes in src/themes/
const LYRIC_STYLES = [
  "reel-3d", "cinematic", "minimal", "constellation",
  "sakura", "aurora", "fireflies", "bubbles", "rain"
];
// LUMEN 4.2 — Hinglish lyrics: allowed values of settings.lyricRomanize
const LYRIC_ROMANIZE_MODES = ["off", "latin", "both"];
const LYRIC_OFFSET_LIMIT = 10; // seconds, either direction
const LYRIC_OFFSETS_MAX_ENTRIES = 300;
const LYRIC_OFFSET_KEY_MAX = 200;

function clampLyricOffset(n) {
  return Math.max(-LYRIC_OFFSET_LIMIT, Math.min(LYRIC_OFFSET_LIMIT, Math.round(n * 10) / 10));
}

// Per-song lyric corrections: { "artist|title": seconds }. Anything that is not a plain
// object is rejected (undefined); entries with a bad key or a non-finite number are
// dropped; values are rounded to 0.1s and clamped; zero means "no correction" and is
// dropped. Insertion order is least -> most recently used, so the newest 300 are kept.
function sanitizeLyricOffsets(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return undefined;
  const entries = [];
  for (const key of Object.keys(value)) {
    if (!key || key.length > LYRIC_OFFSET_KEY_MAX || key === "__proto__") continue;
    const n = value[key];
    if (typeof n !== "number" || !Number.isFinite(n)) continue;
    const seconds = clampLyricOffset(n);
    if (seconds === 0) continue;
    entries.push([key, seconds]);
  }
  const out = {};
  for (const [key, seconds] of entries.slice(-LYRIC_OFFSETS_MAX_ENTRIES)) out[key] = seconds;
  return out;
}

// Settings with a validator: undefined = rejected (the stored value is kept)
const SETTINGS_VALIDATORS = {
  lyricStyle: (v) => (LYRIC_STYLES.includes(v) ? v : undefined),
  musicService: (v) => (["spotify", "apple-music", "universal"].includes(v) ? v : undefined),
  frameRateMode: (v) => (FRAME_RATE_MODES.includes(v) ? v : undefined),
  chameleon: (v) => !!v,
  vinylSpin: (v) => !!v,
  // LUMEN 4.2 — Hinglish lyrics
  lyricRomanize: (v) => (LYRIC_ROMANIZE_MODES.includes(v) ? v : undefined),
  lyricOffset: (v) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return undefined;
    return clampLyricOffset(n);
  },
  lyricOffsets: sanitizeLyricOffsets
};

// The accepted part of a settings:save patch (allowed keys as-is, validated keys cleaned)
function sanitizeSettingsPatch(patch) {
  const clean = {};
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return clean;
  const has = (key) => Object.prototype.hasOwnProperty.call(patch, key);
  for (const key of SETTINGS_ALLOWED) {
    if (has(key) && !(key in SETTINGS_VALIDATORS)) clean[key] = patch[key];
  }
  for (const [key, validate] of Object.entries(SETTINGS_VALIDATORS)) {
    if (!has(key)) continue;
    const value = validate(patch[key]);
    if (value !== undefined) clean[key] = value;
  }
  return clean;
}

function loadSettings() {
  try {
    if (fs.existsSync(STORE)) {
      const saved = JSON.parse(fs.readFileSync(STORE, "utf8"));
      settings = { ...settings, ...saved };
      if (saved.encryptedTokens && safeStorage.isEncryptionAvailable()) {
        try {
          const decrypted = safeStorage.decryptString(Buffer.from(saved.encryptedTokens, "base64"));
          const tokens = JSON.parse(decrypted);
          Object.assign(settings, tokens);
        } catch (decErr) {
          console.error("Token decryption failed:", decErr);
        }
      }
      delete settings.encryptedTokens;
    }

    // A hand-edited or older settings file must not break the lyric engine or the frame loop
    settings.lyricOffsets = sanitizeLyricOffsets(settings.lyricOffsets) || {};
    if (!FRAME_RATE_MODES.includes(settings.frameRateMode)) settings.frameRateMode = "auto";
    // LUMEN 4.2 — Hinglish lyrics
    if (!LYRIC_ROMANIZE_MODES.includes(settings.lyricRomanize)) settings.lyricRomanize = "off";
    // LUMEN 4.3 — Karaoke: the Vocals level (0..1)
    settings.karaokeVocal = MacKaraoke.sanitizeVocal(settings.karaokeVocal) ?? 0;

    // Safety: Always start in clickable, interactive Desktop window mode on launch
    settings.mode = "desktop";
    settings.clickThrough = false;

    // Permanent Pro License Auto-Recovery (Never lose VIP/License key)
    const vault = readHardwareVault();
    if ((vault && vault.isPro) || settings.isPro || verifyLicenseKey(settings.licenseKey)) {
      settings.isPro = true;
      if (!settings.licenseKey && vault?.licenseKey) {
        settings.licenseKey = vault.licenseKey;
      }
    }
  } catch (err) {
    console.error("Error loading settings:", err);
  }
}

function saveSettings() {
  try {
    const data = { ...settings };
    const tokens = {
      accessToken: data.accessToken,
      refreshToken: data.refreshToken,
      tokenExpiresAt: data.tokenExpiresAt
    };
    delete data.accessToken;
    delete data.refreshToken;
    delete data.tokenExpiresAt;

    if (safeStorage.isEncryptionAvailable() && (tokens.accessToken || tokens.refreshToken)) {
      data.encryptedTokens = safeStorage.encryptString(JSON.stringify(tokens)).toString("base64");
    }

    fs.mkdirSync(path.dirname(STORE), { recursive: true });
    fs.writeFileSync(STORE, JSON.stringify(data, null, 2), "utf8");
  } catch (err) {
    console.error("Error saving settings:", err);
  }
}

function getSafeSettings() {
  const { accessToken, refreshToken, tokenExpiresAt, ...safe } = settings;
  return {
    ...safe,
    connected: !!(settings.refreshToken || settings.accessToken)
  };
}

function getTargetDisplay() {
  const allDisplays = screen.getAllDisplays();
  if (settings.displayId) {
    const found = allDisplays.find(d => String(d.id) === String(settings.displayId));
    if (found) return found;
  }
  return screen.getPrimaryDisplay();
}

function createWindow() {
  const primaryDisplay = getTargetDisplay();
  const { width: scrW, height: scrH } = primaryDisplay.workAreaSize;

  desktopBounds.width = Math.min(1180, scrW - 60);
  desktopBounds.height = Math.min(740, scrH - 60);

  win = new BrowserWindow({
    width: desktopBounds.width,
    height: desktopBounds.height,
    minWidth: 800,
    minHeight: 560,
    ...(process.platform === "darwin" ? {} : { icon: path.join(__dirname, "src", "assets", "icon-256.png") }),
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    show: false,
    resizable: true,
    hasShadow: false,
    enableLargerThanScreen: true,
    fullscreenable: true,
    skipTaskbar: false,
    // macOS: a click on the inactive window (the usual case for the Dynamic Pill)
    // should press the button, not only activate LUMEN
    acceptFirstMouse: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webSecurity: true
    }
  });

  win.loadFile(path.join(__dirname, "src", "index.html"));

  win.once("ready-to-show", () => {
    applyModeToWindow(settings.mode);
    win.show();
    winTaskbar.attach(win);
  });

  win.on("resize", () => {
    if (settings.mode === "desktop" && win && !win.isFullScreen()) {
      const bounds = win.getBounds();
      desktopBounds = { width: bounds.width, height: bounds.height, x: bounds.x, y: bounds.y };
    }
  });

  win.on("move", () => {
    if (settings.mode === "desktop" && win && !win.isFullScreen()) {
      const bounds = win.getBounds();
      desktopBounds = { width: bounds.width, height: bounds.height, x: bounds.x, y: bounds.y };
    }
  });

  // LUMEN 4.3 — Karaoke: with no window (Cmd+W on macOS, where LUMEN keeps running) or a
  // crashed page there is no 🎤 to turn it off and System Media isn't followed: stop it
  win.webContents.on("render-process-gone", () => karaokeOnWindowGone());
  win.on("closed", () => {
    karaokeOnWindowGone();
    win = null;
  });
}

function applyModeToWindow(mode) {
  if (!win) return;
  const targetDisplay = getTargetDisplay();
  const bounds = targetDisplay.bounds;

  if (mode === "everywhere") {
    win.setResizable(false);
    win.setBounds(bounds);
    win.setAlwaysOnTop(true, "screen-saver");
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

    if (settings.clickThrough) {
      win.setIgnoreMouseEvents(true, { forward: true });
    } else {
      win.setIgnoreMouseEvents(false);
    }
  } else if (mode === "ambient-lock") {
    win.setResizable(false);
    win.setBounds(bounds);
    win.setAlwaysOnTop(true, "screen-saver");
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    win.setIgnoreMouseEvents(false);
  } else if (mode === "pill") {
    // Dynamic Pill: small transparent window docked at the top-center.
    // macOS: flush with the very top so the pill wraps around the notch / menu bar,
    // centred on the measured notch (mac-notch.js) when there is one.
    // Windows: top of the work area so a top-docked taskbar is never covered.
    const top = process.platform === "darwin" ? bounds.y : targetDisplay.workArea.y;
    const info = getDisplayInfo(targetDisplay);
    const pillX = pillWindowX(targetDisplay, info);
    win.setMinimumSize(1, 1);
    win.setResizable(false);
    win.setBounds({
      x: pillX,
      y: Math.round(top),
      width: PILL_WINDOW.width,
      height: PILL_WINDOW.height
    });
    pillDockKey = pillDockSignature(targetDisplay, info, pillX);
    win.setAlwaysOnTop(true, "screen-saver");
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    // Click-through everywhere except the pill itself (renderer toggles on hover)
    win.setIgnoreMouseEvents(true, { forward: true });
  } else {
    // Desktop mode
    win.setAlwaysOnTop(false);
    win.setVisibleOnAllWorkspaces(false);
    win.setIgnoreMouseEvents(false);
    win.setMinimumSize(800, 560);
    win.setResizable(true);

    if (desktopBounds.x !== undefined && desktopBounds.y !== undefined) {
      win.setBounds(desktopBounds);
    } else {
      const w = Math.min(1180, bounds.width - 80);
      const h = Math.min(740, bounds.height - 80);
      win.setBounds({
        x: Math.round(bounds.x + (bounds.width - w) / 2),
        y: Math.round(bounds.y + (bounds.height - h) / 2),
        width: w,
        height: h
      });
    }
  }

  if (win.webContents) {
    win.webContents.send("mode:changed", mode);
  }
}

// Everywhere / Ambient Lock / Dynamic Pill are PRO modes once the 5-minute trial ends.
// The renderer already gates its own buttons; this also covers global shortcuts and the tray.
function canUseProModes() {
  if (settings.isPro) return true;
  try {
    return getTrialRemainingMs() > 0;
  } catch {
    return false;
  }
}

function setMode(mode) {
  if (!VALID_MODES.includes(mode)) mode = "desktop";
  if (mode !== "desktop" && !canUseProModes()) {
    if (win && win.webContents) {
      win.webContents.send("toast", "Trial expired. Unlock LUMEN Pro (₹199) for Everywhere, Ambient Lock & Dynamic Pill modes.");
    }
    mode = "desktop";
  }
  settings.mode = mode;
  applyModeToWindow(mode);
  saveSettings();
  syncTrayMode(mode);
  return mode;
}

// Keep the tray's mode radio in step with the real mode (shortcuts, in-app buttons, refusals)
let trayMenu = null;

function syncTrayMode(mode) {
  if (!tray || !trayMenu) return;
  try {
    const item = trayMenu.getMenuItemById(`mode-${mode}`);
    if (item) item.checked = true;
    tray.setContextMenu(trayMenu);
  } catch (err) {
    console.warn("Tray sync notice:", err.message);
  }
}

// Windows taskbar: ⏮ ⏯ ⏭ under the thumbnail preview, and a jump list of modes
const winTaskbar = createWinTaskbar({
  app,
  nativeImage,
  assetsDir: path.join(__dirname, "src", "assets"),
  send: (channel) => {
    if (win && !win.isDestroyed()) win.webContents.send(channel);
  }
});

// ----------------------------------------------------
// CI SMOKE MODE (scripts/ci-win-smoke.js). LUMEN_SMOKE_REPORT=<file> makes LUMEN
// report what it could set up on this machine, then quit. Never set in normal use.
// ----------------------------------------------------
const SMOKE_REPORT = process.env.LUMEN_SMOKE_REPORT || "";
const smoke = { secondInstances: [] };

function writeSmokeReport(extra) {
  if (!SMOKE_REPORT) return;
  Object.assign(smoke, extra);
  try {
    fs.writeFileSync(SMOKE_REPORT, JSON.stringify(smoke, null, 2));
  } catch (err) {
    console.warn("Smoke report notice:", err.message);
  }
}

// A 30-second quiet tone with Media Session metadata, so SMTC has a session to read
const SMOKE_TONE_PAGE = `<!doctype html><meta charset="utf-8"><title>idle</title><script>
(async () => {
  const rate = 8000, n = rate * 30, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); w(8, "WAVE"); w(12, "fmt "); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, "data"); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(Math.sin(i / rate * 2 * Math.PI * 440) * 600), true);
  const audio = new Audio(URL.createObjectURL(new Blob([buf], { type: "audio/wav" })));
  audio.loop = true;
  navigator.mediaSession.metadata = new MediaMetadata({ title: "LUMEN Smoke", artist: "CI", album: "Smoke Test" });
  try { await audio.play(); document.title = "playing"; } catch (e) { document.title = "error: " + e.message; }
})();
</script>`;

async function runSmoke() {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const hold = Math.max(5000, Math.min(120000, Number(process.env.LUMEN_SMOKE_HOLD_MS) || 20000));
  await new Promise((resolve) => {
    if (!win || win.isVisible()) resolve();
    else win.once("show", resolve);
  });
  await wait(1000);
  writeSmokeReport({
    ready: true,
    version: app.getVersion(),
    platform: process.platform,
    thumbar: win ? winTaskbar.attach(win) : false,
    jumpList: winTaskbar.installJumpList(),
    trayIcon: trayIconInfo
  });

  let tone = null;
  try {
    tone = new BrowserWindow({
      show: false,
      webPreferences: { autoplayPolicy: "no-user-gesture-required", contextIsolation: true, nodeIntegration: false, sandbox: true }
    });
    await tone.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(SMOKE_TONE_PAGE));
  } catch (err) {
    smoke.toneError = err.message;
  }

  const media = [];
  const end = Date.now() + hold;
  while (Date.now() < end) {
    await wait(1500);
    if (tone && !tone.isDestroyed()) smoke.tonePlaying = tone.webContents.getTitle();
    const bridge = getMediaBridge();
    let entry = { connected: false, error: mediaBridgeLoadError || "no bridge" };
    if (bridge) {
      try {
        const r = await bridge.getCurrent();
        entry = { connected: !!r.connected, playing: !!r.playing, track: r.track || "", artist: r.artist || "", device: r.device || "", error: r.error || "" };
      } catch (err) {
        entry = { connected: false, error: err.message };
      }
    }
    if (media.length < 40) media.push(entry);
    writeSmokeReport({ media, modeAfter: settings.mode });
  }
  if (tone && !tone.isDestroyed()) tone.destroy();
  writeSmokeReport({ done: true, modeAfter: settings.mode, media });
  app.quit();
}

// Picking an overlay mode from the tray also brings a hidden (minimized-to-tray) window back
function setModeFromTray(mode) {
  const applied = setMode(mode);
  if (win && applied !== "desktop" && !win.isVisible()) {
    if (applied === "pill") win.showInactive();
    else win.show();
  }
}

// ----------------------------------------------------
// MACBOOK NOTCH (Dynamic Pill)
// ----------------------------------------------------
// mac-notch.js reads the real notch size of every screen from AppKit (macOS 12+).
// Measured once at startup and again after display changes; until then (and on
// older macOS / when AppKit cannot be read) the menu bar heuristic below is used.

let macNotch = null;
let macNotchLoaded = false;
let notchScreens = null; // last successful NSScreen measurement (array) or null
let notchMeasureJob = null; // in-flight measurement promise
let notchMeasureSeq = 0;
let pillDockKey = ""; // what the pill window was last docked with (see redockPillIfChanged)

function getMacNotch() {
  if (process.platform !== "darwin") return null;
  if (!macNotchLoaded) {
    macNotchLoaded = true;
    try {
      macNotch = require("./mac-notch");
    } catch (err) {
      console.warn("Notch measurement unavailable:", err.message);
      macNotch = null;
    }
  }
  return macNotch;
}

// Starts (or joins) a measurement. fresh = forget the cached numbers first.
// Resolves when done; never rejects.
function measureNotch(fresh) {
  const mod = getMacNotch();
  if (!mod) return Promise.resolve(null);
  if (fresh) mod.invalidate();
  else if (notchMeasureJob) return notchMeasureJob;
  const seq = ++notchMeasureSeq;
  const job = mod.measureScreens()
    .catch(() => null)
    .then((screens) => {
      // Only the newest measurement counts (an older one may predate a display change).
      // A failed re-measurement keeps the previous numbers; matchDisplay() only
      // uses them for a display with the same id and size.
      if (seq === notchMeasureSeq) {
        if (Array.isArray(screens) && screens.length) notchScreens = screens;
        notchMeasureJob = null;
      }
      return screens;
    });
  notchMeasureJob = job;
  return job;
}

// Left edge of the 480px pill window: centred on the measured notch, else on the display
function pillWindowX(display, info) {
  const bounds = display.bounds;
  const centre = info.measured && info.hasNotch && Number.isFinite(info.notchX)
    ? bounds.x + info.notchX + info.notchWidth / 2
    : bounds.x + bounds.width / 2;
  const maxX = bounds.x + Math.max(0, bounds.width - PILL_WINDOW.width);
  return Math.min(maxX, Math.max(bounds.x, Math.round(centre - PILL_WINDOW.width / 2)));
}

function pillDockSignature(display, info, x) {
  return JSON.stringify([display.id, x, info.hasNotch, info.notchWidth, info.notchHeight, info.notchX, info.measured]);
}

// After a (re-)measurement: move the pill window and tell the renderer only if
// the measured notch changes where / how the pill is docked.
function redockPillIfChanged() {
  // Not docked yet: the first applyModeToWindow (ready-to-show) uses the numbers
  if (!win || win.isDestroyed() || settings.mode !== "pill" || !pillDockKey) return;
  try {
    const display = getTargetDisplay();
    const info = getDisplayInfo(display);
    if (pillDockSignature(display, info, pillWindowX(display, info)) !== pillDockKey) applyModeToWindow("pill");
  } catch (err) {
    console.warn("Pill re-dock notice:", err.message);
  }
}

// macOS "Natural scrolling" (System Settings > Trackpad / Mouse). Chromium's wheel
// deltas already follow it, so the pill needs it to turn a two-finger swipe back into
// the direction the fingers moved. The key is often missing until the user changes the
// setting, and a missing key reads as false with the "boolean" type: read it as a string
// ("1" / "0" / "" when missing) and treat anything but an explicit off as on (the default).
function macNaturalScroll() {
  if (process.platform !== "darwin") return true;
  try {
    if (!systemPreferences || typeof systemPreferences.getUserDefault !== "function") return true;
    const value = String(systemPreferences.getUserDefault("com.apple.swipescrolldirection", "string") ?? "").trim().toLowerCase();
    return !(value === "0" || value === "false" || value === "no");
  } catch {
    return true;
  }
}

// Display details for the Dynamic Pill (notch detection on MacBooks)
function getDisplayInfo(targetDisplay) {
  const display = targetDisplay || getTargetDisplay();
  const menuBarHeight = Math.max(0, display.workArea.y - display.bounds.y);
  const forced = !!settings.notchStyle;
  const base = { platform: process.platform, scaleFactor: display.scaleFactor, naturalScroll: macNaturalScroll() };

  const mod = notchScreens ? getMacNotch() : null;
  const screenInfo = mod ? mod.matchDisplay(display, notchScreens) : null;
  if (screenInfo && screenInfo.notch) {
    const n = screenInfo.notch;
    return {
      ...base,
      hasNotch: true,
      notchWidth: n.width,
      notchHeight: n.height,
      notchX: n.x,
      menuBarHeight: menuBarHeight || n.height,
      measured: true
    };
  }
  if (screenInfo && !forced) {
    // Measured: this display has no notch (external monitor, older MacBook)
    return { ...base, hasNotch: false, notchWidth: 200, notchHeight: 0, notchX: null, menuBarHeight, measured: true };
  }

  // Heuristic: notched MacBook menu bars are ~37pt tall vs ~24pt on non-notch Macs/external displays.
  // The "Notch Compatibility" toggle can force the notch layout (e.g. auto-hidden menu bar).
  const hasNotch = process.platform === "darwin" && (menuBarHeight >= 32 || forced);
  const barHeight = hasNotch ? Math.max(32, menuBarHeight || 37) : menuBarHeight;
  return {
    ...base,
    hasNotch,
    notchWidth: 200,
    notchHeight: hasNotch ? barHeight : 0,
    notchX: hasNotch ? (display.bounds.width - 200) / 2 : null,
    menuBarHeight: barHeight,
    measured: false
  };
}

function registerShortcuts() {
  globalShortcut.unregisterAll();

  // Show / Hide LUMEN
  globalShortcut.register("CommandOrControl+Alt+L", () => {
    if (!win) return;
    if (win.isVisible()) {
      win.hide();
    } else {
      win.show();
      win.focus();
    }
  });

  // Cycle Display Mode
  globalShortcut.register("CommandOrControl+Alt+M", () => {
    if (!win) return;
    const nextIdx = (VALID_MODES.indexOf(settings.mode) + 1) % VALID_MODES.length;
    setMode(VALID_MODES[nextIdx]);
  });

  // Dynamic Pill toggle (notch / top-center mini player)
  globalShortcut.register("CommandOrControl+Alt+P", () => {
    if (!win) return;
    setMode(settings.mode === "pill" ? "desktop" : "pill");
    if (!win.isVisible()) win.show();
  });

  // Toggle Click-Through Mode
  globalShortcut.register("CommandOrControl+Alt+C", () => {
    if (!win) return;
    settings.clickThrough = !settings.clickThrough;
    if (settings.mode === "everywhere") {
      win.setIgnoreMouseEvents(settings.clickThrough, { forward: true });
    }
    saveSettings();
    win.webContents.send("settings:updated", getSafeSettings());
    win.webContents.send("toast", `Click-through ${settings.clickThrough ? "ENABLED" : "DISABLED"}`);
  });

  // Ambient Lock Screen Mode toggle
  globalShortcut.register("CommandOrControl+Alt+K", () => {
    if (!win) return;
    setMode(settings.mode === "ambient-lock" ? "desktop" : "ambient-lock");
  });

  // Spotify Quick Controls
  globalShortcut.register("CommandOrControl+Alt+Space", async () => {
    if (win) win.webContents.send("spotify:toggle-play");
  });

  globalShortcut.register("CommandOrControl+Alt+Right", async () => {
    if (win) win.webContents.send("spotify:remote-next");
  });

  globalShortcut.register("CommandOrControl+Alt+Left", async () => {
    if (win) win.webContents.send("spotify:remote-prev");
  });

  // LUMEN 4.2 — Search & Play: Ctrl/⌘ + Alt + F opens the search palette from any app
  registerSearchShortcut();
}

function createTrayIcon() {
  // nativeImage cannot decode SVG, so the tray uses rendered files from src/assets.
  // macOS: a black template image (trayTemplate.png + @2x), tinted by the menu bar.
  // Windows: a multi-size .ico, so the taskbar picks the right size at any scaling.
  const assets = path.join(__dirname, "src", "assets");
  let img = nativeImage.createEmpty();
  if (process.platform === "darwin") {
    img = nativeImage.createFromPath(path.join(assets, "trayTemplate.png"));
    if (!img.isEmpty()) img.setTemplateImage(true);
  } else if (process.platform === "win32") {
    img = nativeImage.createFromPath(path.join(assets, "tray.ico"));
  }
  if (img.isEmpty()) img = nativeImage.createFromPath(path.join(assets, "tray.png"));
  if (img.isEmpty()) img = drawFallbackTrayIcon();
  return img;
}

function drawFallbackTrayIcon() {
  // Amber dot drawn as a raw bitmap (BGRA), used only if the icon files are missing.
  const size = 16;
  const buf = Buffer.alloc(size * size * 4);
  const c = (size - 1) / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x - c, y - c);
      const a = Math.max(0, Math.min(1, 6.5 - d));
      const i = (y * size + x) * 4;
      buf[i] = 0x20; buf[i + 1] = 0x8a; buf[i + 2] = 0xff; buf[i + 3] = Math.round(a * 255);
    }
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size });
}

let trayIconInfo = null; // reported by smoke mode (CI checks the icon really loaded)

function createTray() {
  try {
    const icon = createTrayIcon();
    try {
      const size = icon.getSize();
      trayIconInfo = { empty: icon.isEmpty(), width: size.width, height: size.height };
    } catch {
      trayIconInfo = { empty: icon.isEmpty() };
    }
    tray = new Tray(icon);
    tray.setToolTip("LUMEN 4.2 by Alok Shukla — Search & Share Edition");

    // LUMEN 4.2 — Sleep timer: the tray menu is rebuilt when the timer's labels change
    const buildTrayMenu = () => Menu.buildFromTemplate([
      {
        label: "LUMEN 4.2 by Alok Shukla",
        enabled: false
      },
      { type: "separator" },
      {
        label: "Show LUMEN",
        click: () => {
          if (win) {
            win.show();
            win.focus();
          }
        }
      },
      {
        id: "mode-desktop",
        label: "Desktop Mode",
        type: "radio",
        checked: settings.mode === "desktop",
        click: () => setModeFromTray("desktop")
      },
      {
        id: "mode-everywhere",
        label: "Everywhere Overlay",
        type: "radio",
        checked: settings.mode === "everywhere",
        click: () => setModeFromTray("everywhere")
      },
      {
        id: "mode-pill",
        label: "Dynamic Pill",
        type: "radio",
        checked: settings.mode === "pill",
        click: () => setModeFromTray("pill")
      },
      {
        id: "mode-ambient-lock",
        label: "Ambient Lock Screen",
        type: "radio",
        checked: settings.mode === "ambient-lock",
        click: () => setModeFromTray("ambient-lock")
      },
      { type: "separator" },
      {
        label: "Click-Through Mode",
        type: "checkbox",
        checked: settings.clickThrough,
        click: () => {
          settings.clickThrough = !settings.clickThrough;
          if (settings.mode === "everywhere" && win) {
            win.setIgnoreMouseEvents(settings.clickThrough, { forward: true });
          }
          saveSettings();
          if (win) win.webContents.send("settings:updated", getSafeSettings());
        }
      },
      { type: "separator" },
      {
        label: "Play / Pause",
        click: () => win && win.webContents.send("spotify:toggle-play")
      },
      {
        label: "Next Track",
        click: () => win && win.webContents.send("spotify:remote-next")
      },
      {
        label: "Previous Track",
        click: () => win && win.webContents.send("spotify:remote-prev")
      },
      { type: "separator" },
      sleepTimerTrayItem(), // LUMEN 4.2 — Sleep timer submenu
      { type: "separator" },
      {
        label: "Quit LUMEN",
        click: () => app.quit()
      }
    ]);

    trayMenu = buildTrayMenu();
    // LUMEN 4.2 — Sleep timer: rebuild (radio state and labels come from the current state)
    rebuildTrayMenu = () => {
      trayMenu = buildTrayMenu();
      tray.setContextMenu(trayMenu);
    };
    tray.setContextMenu(trayMenu);
    tray.on("double-click", () => {
      if (!win) return;
      if (win.isVisible()) win.hide();
      else {
        win.show();
        win.focus();
      }
    });
  } catch (trayErr) {
    console.error("Tray creation error:", trayErr);
  }
}

function b64url(buf) {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const os = require("os");

// ----------------------------------------------------
// ANTI-HACK HARDWARE IDENTITY & PRO LICENSING ENGINE
// ----------------------------------------------------

function getMachineFingerprint() {
  const raw = `${os.hostname()}|${os.platform()}|${os.arch()}|${os.cpus()[0]?.model || "cpu"}|${os.userInfo().username}`;
  return crypto.createHash("sha256").update(raw + "LUMEN_SALT_ALOK_SHUKLA_2026").digest("hex").slice(0, 16).toUpperCase();
}

const VAULT_PATH = path.join(os.homedir(), ".lumen_hw_vault");

function readHardwareVault() {
  try {
    if (fs.existsSync(VAULT_PATH)) {
      const raw = fs.readFileSync(VAULT_PATH, "utf8");
      const decrypted = Buffer.from(raw, "base64").toString("utf8");
      return JSON.parse(decrypted);
    }
  } catch (err) {
    console.warn("Vault read warning:", err.message);
  }
  return null;
}

function writeHardwareVault(vaultData) {
  try {
    const raw = JSON.stringify(vaultData);
    const encrypted = Buffer.from(raw, "utf8").toString("base64");
    fs.writeFileSync(VAULT_PATH, encrypted, "utf8");
  } catch (err) {
    console.warn("Vault write warning:", err.message);
  }
}

function verifyLicenseKey(key) {
  if (!key || typeof key !== "string") return false;
  const clean = key.trim().toUpperCase();
  
  // Master VIP / Developer Keys for Alok Shukla
  if (
    clean === "LUMEN-ALOK-VIP-2026" ||
    clean === "LUMEN-PRO-LIFETIME-2026" ||
    clean === "LUMEN-FOUNDER-ALOK" ||
    clean === "ALOK2709" ||
    clean === "LUMEN-ALOK-2709"
  ) {
    return true;
  }

  // Cryptographic Key Format: LUMEN-PRO-XXXX-YYYY
  // Where YYYY is SHA256 checksum of XXXX with ALOK_SHUKLA_SECRET
  const parts = clean.split("-");
  if (parts.length === 4 && parts[0] === "LUMEN" && parts[1] === "PRO") {
    const expected = crypto.createHash("sha256").update(parts[2] + "ALOK_SHUKLA_SECRET").digest("hex").slice(0, 4).toUpperCase();
    if (parts[3] === expected) return true;
  }

  return false;
}

function getTrialRemainingMs() {
  const hwId = getMachineFingerprint();
  let vault = readHardwareVault();
  const now = Date.now();

  // If vault already says PRO, trust vault
  if (vault && vault.isPro) {
    settings.isPro = true;
    return Infinity;
  }

  if (settings.isPro) {
    writeHardwareVault({ hwId, isPro: true, activatedAt: now });
    return Infinity;
  }

  if (!vault) {
    vault = {
      hwId,
      trialStartedAt: settings.trialStartedAt || now,
      lastTick: now,
      isPro: false
    };
    writeHardwareVault(vault);
  }

  // Detect clock rollback / anti-tamper
  if (vault.lastTick && now < vault.lastTick - 10000) {
    console.warn("Clock rollback detected by LUMEN anti-tamper engine.");
    // Force trial expiration on clock tampering
    return 0;
  }

  const trialStart = vault.trialStartedAt || now;
  const elapsed = Math.max(0, now - trialStart);
  const remaining = Math.max(0, 300000 - elapsed); // 5 minutes = 300,000 ms

  vault.lastTick = now;
  writeHardwareVault(vault);

  return remaining;
}

ipcMain.handle("license:status", () => {
  const remaining = getTrialRemainingMs();
  return {
    isPro: !!settings.isPro,
    remainingMs: remaining,
    trialActive: !settings.isPro && remaining > 0,
    trialExpired: !settings.isPro && remaining <= 0,
    hardwareId: getMachineFingerprint(),
    creator: "Alok Shukla",
    priceInr: 199
  };
});

ipcMain.handle("license:activate", (_e, key) => {
  if (verifyLicenseKey(key)) {
    settings.isPro = true;
    settings.licenseKey = key.trim().toUpperCase();
    saveSettings();
    writeHardwareVault({
      hwId: getMachineFingerprint(),
      isPro: true,
      licenseKey: settings.licenseKey,
      activatedAt: Date.now()
    });
    if (win && win.webContents) {
      win.webContents.send("license:updated", { isPro: true });
    }
    return { success: true, message: "LUMEN PRO Activated Permanently! Enjoy unlimited immersion." };
  } else {
    return { success: false, error: "Invalid License Key. Please enter a valid LUMEN Pro key." };
  }
});

// ----------------------------------------------------
// IPC HANDLERS: Settings, Window, Display, Shortcuts
// ----------------------------------------------------

ipcMain.handle("settings:get", () => getSafeSettings());

ipcMain.handle("settings:save", (_e, patch) => {
  // Allowed keys are stored as sent; LUMEN 4.x settings are validated first (see SETTINGS_VALIDATORS)
  const clean = sanitizeSettingsPatch(patch);

  const displayChanged = "displayId" in clean && clean.displayId !== settings.displayId;

  Object.assign(settings, clean);

  // LUMEN 4.3 — Karaoke: a new music service stops karaoke
  if ("musicService" in clean) karaokeOnServiceChange(clean.musicService);

  // LUMEN 4.2 — Search & Play: the global search shortcut follows its setting
  if ("searchGlobalShortcut" in clean) registerSearchShortcut();

  if ("launchAtLogin" in clean) {
    try {
      app.setLoginItemSettings({ openAtLogin: !!clean.launchAtLogin });
    } catch {}
  }

  if ("clickThrough" in clean && settings.mode === "everywhere" && win) {
    win.setIgnoreMouseEvents(!!clean.clickThrough, { forward: true });
  }

  if (displayChanged && win) {
    applyModeToWindow(settings.mode);
  }

  saveSettings();
  const safe = getSafeSettings();
  if (win) win.webContents.send("settings:updated", safe);
  return safe;
});

ipcMain.handle("window:set-mode", (_e, mode) => setMode(mode));

ipcMain.handle("window:set-click-through", (_e, enabled) => {
  settings.clickThrough = !!enabled;
  if (settings.mode === "everywhere" && win) {
    win.setIgnoreMouseEvents(settings.clickThrough, { forward: true });
  }
  saveSettings();
  return settings.clickThrough;
});

// Used when hovering over UI elements in everywhere mode (and over the Dynamic Pill)
ipcMain.handle("window:set-ignore-mouse", (_e, ignore) => {
  if (settings.mode === "pill" && win) {
    // Pill mode is always click-through outside the pill itself
    if (ignore) win.setIgnoreMouseEvents(true, { forward: true });
    else win.setIgnoreMouseEvents(false);
    return;
  }
  if (settings.mode === "everywhere" && win) {
    // If clickThrough is disabled globally, ignore is always false
    if (!settings.clickThrough) {
      win.setIgnoreMouseEvents(false);
    } else {
      win.setIgnoreMouseEvents(ignore, { forward: true });
    }
  }
});

ipcMain.on("window:minimize", () => win && win.minimize());

// The renderer reports play / pause so the taskbar thumbnail shows the right button
ipcMain.on("playback:state", (_e, state) => {
  winTaskbar.setPlaying(!!(state && state.playing));
});

ipcMain.on("window:close", () => {
  if (settings.minimizeToTray && win) {
    win.hide();
  } else {
    app.quit();
  }
});

ipcMain.handle("window:open-external", (_e, url) => shell.openExternal(url));

ipcMain.handle("displays:get", () => {
  const displays = screen.getAllDisplays();
  const primary = screen.getPrimaryDisplay();
  return displays.map(d => ({
    id: String(d.id),
    bounds: d.bounds,
    workArea: d.workArea,
    scaleFactor: d.scaleFactor,
    isPrimary: d.id === primary.id,
    label: `Display ${d.id} (${d.bounds.width}x${d.bounds.height})${d.id === primary.id ? " [Primary]" : ""}`
  }));
});

ipcMain.handle("displays:set", (_e, displayId) => {
  settings.displayId = String(displayId);
  saveSettings();
  applyModeToWindow(settings.mode);
  return true;
});

// Desktop Capturer Loopback Audio Source ID
ipcMain.handle("audio:get-source-id", async () => {
  try {
    const sources = await desktopCapturer.getSources({ types: ["screen"] });
    return sources[0]?.id || null;
  } catch (err) {
    console.error("Desktop capture source error:", err);
    return null;
  }
});

// ----------------------------------------------------
// SPOTIFY AUTHENTICATION & PLAYBACK API
// ----------------------------------------------------

// Spotify's 2026 developer rules: a Development Mode app (a personal Client ID) only
// works when the app's owner has Spotify Premium, and for at most 5 registered users.
// Everyone else gets HTTP 403 from the Web API. These are mapped to a structured
// errorCode so the renderer can explain it and offer System Media (works with free
// accounts, no setup):
//   "premium-required"  Premium is needed (the owner's, or the listener's for playback control)
//   "app-not-allowed"   this Client ID does not allow this account (not registered / user limit)

function escapeHtmlText(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// Flattens a Spotify error body (JSON object or plain text) into one searchable string
function spotifyErrorText(body) {
  if (body === null || body === undefined) return "";
  if (typeof body === "string") return body.trim();
  if (typeof body !== "object") return String(body);
  const parts = [];
  const push = (v) => {
    if (typeof v === "string" && v.trim()) parts.push(v.trim());
  };
  if (body.error && typeof body.error === "object") {
    push(body.error.message);
    push(body.error.reason);
  } else {
    push(body.error);
  }
  push(body.error_description);
  push(body.message);
  push(body.reason);
  return parts.join(" · ");
}

const SPOTIFY_PREMIUM_PATTERN = /premium/i;
const SPOTIFY_NOT_ALLOWED_PATTERN = /may not be registered|not registered|developer\.spotify\.com\/dashboard|not approved|user limit|too many users|development mode|allowlist|allow-list|whitelist/i;

/**
 * @param {number} status   HTTP status of the Spotify response
 * @param {object|string} body  parsed JSON body, or the raw text when it was not JSON
 * @param {"read"|"player"|"token"} context  what was called: reading playback,
 *        a playback command, or the accounts token endpoint
 * @returns {"premium-required"|"app-not-allowed"|null}
 */
function classifySpotifyError(status, body, context = "read") {
  const code = Number(status) || 0;
  const tokenCall = context === "token";
  if (code !== 403 && !(tokenCall && (code === 400 || code === 401))) return null;
  const text = spotifyErrorText(body);
  if (SPOTIFY_PREMIUM_PATTERN.test(text)) return "premium-required";
  if (SPOTIFY_NOT_ALLOWED_PATTERN.test(text)) return "app-not-allowed";
  if (code !== 403 || text) return null; // another, explained error (bad scope, restriction, invalid client…)
  // A bare 403: reading playback or signing in is never forbidden for a working Client ID,
  // while playback commands are Premium-only for the listener
  return context === "player" ? "premium-required" : "app-not-allowed";
}

function spotifyErrorMessage(errorCode, context = "read") {
  if (errorCode === "premium-required") {
    return context === "player"
      ? "Spotify only lets Premium accounts control playback from apps. System Media works with free accounts (no setup)."
      : "Spotify now needs Spotify Premium for a Client ID connection. System Media works with free accounts (no setup).";
  }
  if (errorCode === "app-not-allowed") {
    return "Spotify blocked this Client ID for your account (Development Mode apps: owner needs Premium, max 5 registered users). System Media works with free accounts (no setup).";
  }
  return "";
}

// Reads a Spotify response body: JSON when it parses, otherwise the raw text
async function readSpotifyBody(response) {
  let raw = "";
  try {
    raw = await response.text();
  } catch {
    return "";
  }
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

// Last refused sign-in / token refresh, reported by spotify:current while no token works
let spotifyAuthError = null;

async function spotifyToken() {
  if (settings.accessToken && Date.now() < settings.tokenExpiresAt - 60000) {
    return settings.accessToken;
  }
  if (!settings.refreshToken || !settings.spotifyClientId) {
    return null;
  }

  try {
    const response = await fetch("https://accounts.spotify.com/api/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: settings.spotifyClientId.trim(),
        grant_type: "refresh_token",
        refresh_token: settings.refreshToken
      })
    });
    const body = await readSpotifyBody(response);
    if (!response.ok) {
      const errorCode = classifySpotifyError(response.status, body, "token");
      spotifyAuthError = errorCode ? { errorCode, error: spotifyErrorMessage(errorCode) } : null;
      throw new Error(spotifyErrorText(body) || "Spotify token refresh failed");
    }
    if (!body || typeof body !== "object" || !body.access_token) {
      throw new Error("Spotify token refresh returned no token");
    }
    spotifyAuthError = null;
    settings.accessToken = body.access_token;
    settings.tokenExpiresAt = Date.now() + (Number(body.expires_in) || 3600) * 1000;
    if (body.refresh_token) settings.refreshToken = body.refresh_token;
    saveSettings();
    return settings.accessToken;
  } catch (err) {
    console.error("Token refresh error:", err);
    return null;
  }
}

ipcMain.handle("spotify:connect", async () => {
  if (!settings.spotifyClientId || !settings.spotifyClientId.trim()) {
    throw new Error("Enter your Spotify Client ID in Settings first.");
  }
  if (authServer) {
    try { authServer.close(); } catch {}
  }

  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
  const redirectUri = "http://127.0.0.1:43821/callback";
  const state = b64url(crypto.randomBytes(16));
  const scope = "user-read-currently-playing user-read-playback-state user-modify-playback-state";

  const authUrl = "https://accounts.spotify.com/authorize?" + new URLSearchParams({
    response_type: "code",
    client_id: settings.spotifyClientId.trim(),
    scope,
    redirect_uri: redirectUri,
    state,
    code_challenge_method: "S256",
    code_challenge: challenge
  }).toString();

  authServer = http.createServer(async (req, res) => {
    const url = new URL(req.url, redirectUri);
    if (url.pathname !== "/callback") {
      res.writeHead(404);
      res.end();
      return;
    }

    const code = url.searchParams.get("code");
    const returnedState = url.searchParams.get("state");
    const error = url.searchParams.get("error");

    if (error || returnedState !== state || !code) {
      res.writeHead(400, { "Content-Type": "text/html" });
      res.end("<h2>LUMEN connection cancelled. You can close this tab.</h2>");
      if (win) win.webContents.send("spotify:status", { connected: false, error: error || "Authorization failed." });
      try { authServer.close(); } catch {}
      authServer = null;
      return;
    }

    try {
      const response = await fetch("https://accounts.spotify.com/api/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: settings.spotifyClientId.trim(),
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
          code_verifier: verifier
        })
      });
      const body = await readSpotifyBody(response);
      if (!response.ok) {
        const errorCode = classifySpotifyError(response.status, body, "token");
        const err = new Error(errorCode ? spotifyErrorMessage(errorCode) : (spotifyErrorText(body) || "Token exchange failed"));
        err.errorCode = errorCode;
        throw err;
      }
      if (!body || typeof body !== "object" || !body.access_token) throw new Error("Token exchange returned no token");

      spotifyAuthError = null;
      settings.accessToken = body.access_token;
      settings.refreshToken = body.refresh_token || settings.refreshToken;
      settings.tokenExpiresAt = Date.now() + (Number(body.expires_in) || 3600) * 1000;
      saveSettings();

      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(`
        <!DOCTYPE html>
        <html>
        <body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#0d0d0f;color:#fff;text-align:center;padding:70px 20px;">
          <div style="max-width:440px;margin:0 auto;border:1px solid #ff8a20;padding:40px;border-radius:24px;box-shadow:0 0 40px rgba(255,138,32,0.25);">
            <div style="width:50px;height:50px;margin:0 auto 20px;border-radius:50%;background:#ff8a20;box-shadow:0 0 20px #ff8a20;display:flex;align-items:center;justify-content:center;font-size:24px;color:#000;">✓</div>
            <h1 style="color:#ffc043;margin:0 0 10px;font-size:26px;">LUMEN Connected</h1>
            <p style="color:#aaa;line-height:1.6;font-size:14px;">Your Spotify session has been successfully linked to LUMEN. You can now close this browser tab and return to the application.</p>
          </div>
        </body>
        </html>
      `);

      if (win) win.webContents.send("spotify:status", { connected: true });
    } catch (e) {
      res.writeHead(500, { "Content-Type": "text/html" });
      res.end(`<h2>LUMEN authorization error: ${escapeHtmlText(e.message)}</h2>`);
      if (win) win.webContents.send("spotify:status", { connected: false, error: e.message, errorCode: e.errorCode || null });
    } finally {
      try { authServer.close(); } catch {}
      authServer = null;
    }
  });

  await new Promise((resolve, reject) => {
    authServer.once("error", reject);
    authServer.listen(43821, "127.0.0.1", resolve);
  });

  await shell.openExternal(authUrl);
  return { opened: true };
});

ipcMain.handle("spotify:disconnect", () => {
  settings.accessToken = "";
  settings.refreshToken = "";
  settings.tokenExpiresAt = 0;
  spotifyAuthError = null;
  saveSettings();
  return true;
});

ipcMain.handle("spotify:current", async () => {
  const token = await spotifyToken();
  if (!token) {
    if (spotifyAuthError) return { connected: false, error: spotifyAuthError.error, errorCode: spotifyAuthError.errorCode };
    return { connected: false, error: "Not connected to Spotify" };
  }

  try {
    const response = await fetch("https://api.spotify.com/v1/me/player", {
      headers: { Authorization: `Bearer ${token}` }
    });

    if (response.status === 204) {
      return { connected: true, playing: false };
    }
    if (response.status === 401) {
      return { connected: false, error: "Spotify authorization expired. Reconnect in Settings." };
    }
    if (!response.ok) {
      const body = await readSpotifyBody(response);
      const errorCode = classifySpotifyError(response.status, body, "read");
      if (errorCode) {
        return { connected: false, error: spotifyErrorMessage(errorCode, "read"), errorCode, status: response.status };
      }
      throw new Error(spotifyErrorText(body) || `Spotify returned ${response.status}`);
    }

    const data = await response.json();
    if (!data.item) {
      return { connected: true, playing: false };
    }

    return {
      connected: true,
      playing: !!data.is_playing,
      progressMs: data.progress_ms || 0,
      durationMs: data.item.duration_ms || 0,
      track: data.item.name,
      artist: data.item.artists?.map(a => a.name).join(", ") || "Unknown Artist",
      album: data.item.album?.name || "",
      image: data.item.album?.images?.[0]?.url || "",
      shuffleState: data.shuffle_state || false,
      repeatState: data.repeat_state || "off",
      device: data.device?.name || "Active Device"
    };
  } catch (err) {
    return { connected: true, error: err.message };
  }
});

// Spotify Playback Control IPCs.
// Resolve to true on success, or { ok: false, error, errorCode?, errorContext?, status? } on
// failure (errorCode: see classifySpotifyError), so the renderer can explain Premium errors.
// errorContext says what Spotify refused: "token" (signing in, so nothing works) or
// "player" (this command; reading playback may still work).
async function spotifyPlayerAction(endpoint, method = "POST", bodyData = null) {
  const token = await spotifyToken();
  if (!token) {
    if (spotifyAuthError) return { ok: false, error: spotifyAuthError.error, errorCode: spotifyAuthError.errorCode, errorContext: "token" };
    return { ok: false, error: "Spotify not connected" };
  }

  const opts = {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    }
  };
  if (bodyData) opts.body = JSON.stringify(bodyData);

  let res;
  try {
    res = await fetch(`https://api.spotify.com/v1/me/player/${endpoint}`, opts);
  } catch (err) {
    return { ok: false, error: `Couldn't reach Spotify (${err.message})` };
  }
  if (res.ok) return true;

  const body = await readSpotifyBody(res);
  if (res.status === 403) {
    const errorCode = classifySpotifyError(403, body, "player");
    if (errorCode) return { ok: false, error: spotifyErrorMessage(errorCode, "player"), errorCode, errorContext: "player", status: 403 };
  }
  if (res.status === 401) return { ok: false, error: "Spotify authorization expired. Reconnect in Settings.", status: 401 };
  if (res.status === 404) return { ok: false, error: "No active Spotify device. Start playing in Spotify first.", status: 404 };
  return { ok: false, error: spotifyErrorText(body) || `Spotify returned ${res.status}`, status: res.status };
}

function toSeekPositionMs(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
}

const SPOTIFY_REPEAT_STATES = ["track", "context", "off"];

ipcMain.handle("spotify:play", async () => spotifyPlayerAction("play", "PUT"));
ipcMain.handle("spotify:pause", async () => spotifyPlayerAction("pause", "PUT"));
ipcMain.handle("spotify:next", async () => spotifyPlayerAction("next", "POST"));
ipcMain.handle("spotify:previous", async () => spotifyPlayerAction("previous", "POST"));
ipcMain.handle("spotify:seek", async (_e, positionMs) => spotifyPlayerAction(`seek?position_ms=${toSeekPositionMs(positionMs)}`, "PUT"));
ipcMain.handle("spotify:shuffle", async (_e, state) => spotifyPlayerAction(`shuffle?state=${!!state}`, "PUT"));
ipcMain.handle("spotify:repeat", async (_e, state) => spotifyPlayerAction(`repeat?state=${SPOTIFY_REPEAT_STATES.includes(state) ? state : "off"}`, "PUT"));

// ----------------------------------------------------
// APPLE MUSIC INTEGRATION (macOS AppleScript & Universal)
// ----------------------------------------------------

const { execFile } = require("child_process");

// ----------------------------------------------------
// APPLE MUSIC ALBUM ARTWORK (macOS)
// ----------------------------------------------------
// Music.app's AppleScript data has no artwork URL. mac-artwork.js exports the
// track's embedded cover, or finds the Apple Music catalog cover for streamed
// songs. The first lookup for an album waits at most ~1.2s; a slower lookup
// finishes in the background and the next poll picks it up from the cache.

let macArtwork = null;

function getMacArtwork() {
  if (macArtwork || process.platform !== "darwin") return macArtwork;
  try {
    macArtwork = require("./mac-artwork");
    macArtwork.configure({
      fetch: (url, opts) => (net && typeof net.fetch === "function" ? net.fetch(url, opts) : fetch(url, opts)),
      country: () => {
        try {
          return app.getLocaleCountryCode();
        } catch {
          return "";
        }
      }
    });
  } catch (err) {
    console.warn("Apple Music artwork unavailable:", err.message);
  }
  return macArtwork;
}

async function withAppleMusicArtwork(result, query) {
  const artwork = getMacArtwork();
  if (!artwork || !result || !query || !(query.track || query.album)) return result;
  try {
    const image = await Promise.race([
      artwork.getArtwork(query),
      new Promise((r) => setTimeout(() => r(""), 1200))
    ]);
    if (image) result.image = image;
  } catch {
    // keep the default art
  }
  return result;
}

function getAppleMusicCurrent() {
  return new Promise((resolve) => {
    if (process.platform !== "darwin") {
      resolve({ connected: false, error: "Apple Music native playback sync is supported on macOS." });
      return;
    }

    const script = `
      if application "Music" is running then
        tell application "Music"
          try
            set pState to (player state as string)
            if pState is "playing" or pState is "paused" then
              set tTrack to name of current track
              set tArtist to artist of current track
              set tAlbum to album of current track
              set tPos to player position
              set tDur to duration of current track
              return "OK|||" & tTrack & "|||" & tArtist & "|||" & tAlbum & "|||" & tPos & "|||" & tDur & "|||" & pState
            else
              return "PAUSED"
            end if
          on error
            return "IDLE"
          end try
        end tell
      else
        return "NOT_RUNNING"
      end if
    `;

    execFile("osascript", ["-e", script], { timeout: 2500 }, (err, stdout) => {
      if (err || !stdout) {
        resolve({ connected: false, error: "Music.app not running" });
        return;
      }
      const raw = stdout.trim();
      if (raw.startsWith("OK|||")) {
        const parts = raw.split("|||");
        const result = {
          connected: true,
          service: "apple-music",
          playing: parts[6] === "playing",
          track: parts[1] || "Unknown Track",
          artist: parts[2] || "Apple Music",
          album: parts[3] || "",
          progressMs: Math.round(parseFloat(parts[4] || "0") * 1000),
          durationMs: Math.round(parseFloat(parts[5] || "0") * 1000),
          device: "Apple Music (Mac)",
          image: ""
        };
        withAppleMusicArtwork(result, { track: parts[1], artist: parts[2], album: parts[3] }).then(resolve);
      } else if (raw === "PAUSED" || raw === "IDLE") {
        resolve({ connected: true, service: "apple-music", playing: false });
      } else {
        resolve({ connected: false, error: "Apple Music not running" });
      }
    });
  });
}

function appleMusicAction(action, arg = null) {
  return new Promise((resolve, reject) => {
    if (process.platform !== "darwin") {
      reject(new Error("Apple Music control only available on macOS"));
      return;
    }
    let script = "";
    if (action === "playpause") script = 'tell application "Music" to playpause';
    else if (action === "play") script = 'tell application "Music" to play';
    else if (action === "pause") script = 'tell application "Music" to pause';
    else if (action === "next") script = 'tell application "Music" to next track';
    else if (action === "previous") script = 'tell application "Music" to previous track';
    else if (action === "seek" && arg !== null && Number.isFinite(Number(arg))) {
      script = `tell application "Music" to set player position to ${Math.max(0, Number(arg)) / 1000}`;
    }

    if (!script) {
      reject(new Error(`Unsupported Apple Music action: ${action}`));
      return;
    }

    execFile("osascript", ["-e", script], { timeout: 2500 }, (err) => {
      if (err) reject(err);
      else resolve(true);
    });
  });
}

ipcMain.handle("applemusic:current", () => getAppleMusicCurrent());
ipcMain.handle("applemusic:control", (_e, action, arg) => appleMusicAction(action, arg));

// ----------------------------------------------------
// UNIVERSAL SYSTEM MEDIA (Windows SMTC bridge / macOS AppleScript fallback)
// ----------------------------------------------------

let mediaBridge = null;
let mediaBridgeLoadError = "";

function getMediaBridge() {
  if (mediaBridge || mediaBridgeLoadError) return mediaBridge;
  try {
    mediaBridge = require("./media-bridge");
  } catch (err) {
    mediaBridgeLoadError = err.message || "Media bridge unavailable";
    console.error("Media bridge load error:", err);
  }
  return mediaBridge;
}

ipcMain.handle("media:current", async () => {
  const bridge = getMediaBridge();
  if (!bridge) return { connected: false, service: "universal", error: mediaBridgeLoadError };
  try {
    const res = await bridge.getCurrent();
    karaokeNoteMediaDevice(res); // LUMEN 4.3 — Karaoke: System Media's app
    if (process.platform === "darwin" && res && res.connected && res.track && !res.image && res.device === "Apple Music") {
      return await withAppleMusicArtwork(res, { track: res.track, artist: res.artist, album: res.album });
    }
    return res;
  } catch (err) {
    return { connected: false, service: "universal", error: err.message };
  }
});

ipcMain.handle("media:control", async (_e, action, arg) => {
  const bridge = getMediaBridge();
  if (!bridge) return false;
  const allowedActions = ["playpause", "play", "pause", "next", "previous", "seek"];
  if (!allowedActions.includes(action)) return false;
  try {
    return await bridge.control(action, arg);
  } catch (err) {
    console.warn("Media control error:", err.message);
    return false;
  }
});

// ----------------------------------------------------
// CHAMELEON MODE: Album artwork proxy
// ----------------------------------------------------
// The renderer CSP blocks fetch() to image CDNs and cross-origin pixels would taint the
// sampling canvas, so artwork is downloaded here and handed back as a data: URL.

const artworkCache = new Map(); // url -> data URL (small LRU)
const ARTWORK_MAX_BYTES = 4 * 1024 * 1024;

ipcMain.handle("art:fetch", async (_e, url) => {
  if (typeof url !== "string") return null;
  // Windows SMTC thumbnails are already data: URLs (often far longer than 2 KB)
  if (url.startsWith("data:image/")) return url.length <= ARTWORK_MAX_BYTES * 1.4 ? url : null;
  if (url.length > 2048) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;

  if (artworkCache.has(url)) {
    const cached = artworkCache.get(url);
    artworkCache.delete(url);
    artworkCache.set(url, cached);
    return cached;
  }

  try {
    const res = await fetch(parsed.toString(), { signal: AbortSignal.timeout(6000) });
    if (!res.ok) return null;
    const type = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!type.startsWith("image/") || type === "image/svg+xml") return null;
    const declared = Number(res.headers.get("content-length") || 0);
    if (declared > ARTWORK_MAX_BYTES) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > ARTWORK_MAX_BYTES) return null;
    const dataUrl = `data:${type};base64,${buf.toString("base64")}`;
    artworkCache.set(url, dataUrl);
    while (artworkCache.size > 20) artworkCache.delete(artworkCache.keys().next().value);
    return dataUrl;
  } catch (err) {
    console.warn("Artwork fetch notice:", err.message);
    return null;
  }
});

// ----------------------------------------------------
// DYNAMIC PILL & APP INFO
// ----------------------------------------------------

ipcMain.handle("display:info", async () => {
  // macOS: wait for the notch measurement (startup / display change) so the pill
  // is laid out with real numbers; bounded by mac-notch.js's ~2.5s timeout
  if (process.platform === "darwin") {
    try {
      if (notchMeasureJob) await notchMeasureJob;
      else if (!notchScreens) await measureNotch(false);
    } catch {
      // heuristic fallback below
    }
  }
  return getDisplayInfo();
});
ipcMain.handle("app:info", () => ({
  version: app.getVersion(),
  platform: process.platform,
  onBattery: onBatteryPower
}));

// ----------------------------------------------------
// BATTERY-AWARE REFRESH RATE
// ----------------------------------------------------
// The renderer runs at the display's native refresh rate on power and at 60 FPS on
// battery (frameRateMode "auto"). Power changes are pushed as "power:changed".

let onBatteryPower = false;

function readOnBatteryPower(monitor) {
  try {
    if (typeof monitor.isOnBatteryPower === "function") return !!monitor.isOnBatteryPower();
    return !!monitor.onBatteryPower;
  } catch {
    return false;
  }
}

function sendPowerState() {
  if (win && !win.isDestroyed() && win.webContents) {
    win.webContents.send("power:changed", { onBattery: onBatteryPower });
  }
}

// Call after app ready (powerMonitor is not usable before). Returns the initial state.
function setupPowerMonitor(monitor = powerMonitor, notify = sendPowerState) {
  if (!monitor || typeof monitor.on !== "function") return onBatteryPower;
  onBatteryPower = readOnBatteryPower(monitor);
  const update = (next) => {
    if (next === onBatteryPower) return;
    onBatteryPower = next;
    notify();
  };
  monitor.on("on-battery", () => update(true));
  monitor.on("on-ac", () => update(false));
  // The charger may have been plugged in or out while the computer slept
  monitor.on("resume", () => update(readOnBatteryPower(monitor)));
  return onBatteryPower;
}

// ----------------------------------------------------
// LUMEN 4.2 — Search & Play (PRO): Ctrl/⌘+K palette (search-service.js)
// ----------------------------------------------------
// Spotify search / play / queue (the tokens never leave this process), Apple Music
// library search and play on macOS, and hand-offs to the listener's own player. The
// renderer never sends a URL: search-service.js builds hand-off URLs from an allowlisted
// target and a cleaned query. Every handler re-checks PRO (the trial counts) and only
// passes the fields it expects.

const SEARCH_HANDOFF_SETTINGS = ["auto", "spotify", "apple-music", "youtube-music"];
Object.assign(SETTINGS_VALIDATORS, {
  searchHandoff: (v) => (SEARCH_HANDOFF_SETTINGS.includes(v) ? v : undefined), // "Search opens in"
  searchGlobalShortcut: (v) => (typeof v === "boolean" ? v : undefined) // Ctrl/⌘ + Alt + F
});

const searchService = require("./search-service").createSearchService({
  fetch: (url, init) => fetch(url, init),
  getToken: () => spotifyToken(),
  getAuthError: () => spotifyAuthError,
  classifySpotifyError,
  spotifyErrorMessage,
  spotifyErrorText,
  execFile,
  openExternal: (url) => shell.openExternal(url),
  platform: process.platform,
  hostname: (() => {
    try {
      return os.hostname();
    } catch {
      return "";
    }
  })()
});

const SEARCH_PRO_REQUIRED = { ok: false, code: "pro-required", error: "Search & Play is a LUMEN Pro feature." };

function searchHandler(run) {
  return async (_e, req) => {
    if (!canUseProModes()) return { ...SEARCH_PRO_REQUIRED };
    if (!req || typeof req !== "object" || Array.isArray(req)) return { ok: false, code: "invalid", error: "Invalid search request." };
    try {
      return await run(req);
    } catch (err) {
      console.warn("Search notice:", err && err.message);
      return { ok: false, code: "failed", error: "Search failed. Try again." };
    }
  };
}

ipcMain.handle("search:spotify", searchHandler((req) => searchService.spotifySearch({ query: req.query, offset: req.offset })));
ipcMain.handle("search:spotify-play", searchHandler((req) => searchService.spotifyPlay({ uri: req.uri, action: req.action })));
ipcMain.handle("search:apple-music", searchHandler((req) => searchService.appleMusicSearch({ query: req.query })));
ipcMain.handle("search:apple-music-play", searchHandler((req) => searchService.appleMusicPlay({ id: req.id })));
ipcMain.handle("search:handoff", searchHandler((req) => searchService.handoff({ target: req.target, query: req.query, trackId: req.trackId })));

// Ctrl/⌘ + Alt + F (free among LUMEN's Ctrl/⌘ + Alt shortcuts): bring LUMEN forward with
// the palette open. Off by default (it is system-wide, and Cmd+Opt+F is Replace in many
// editors): "Search from anywhere" in the palette turns it on.
const SEARCH_SHORTCUT = "CommandOrControl+Alt+F";

function registerSearchShortcut() {
  try {
    globalShortcut.unregister(SEARCH_SHORTCUT);
  } catch {}
  if (settings.searchGlobalShortcut !== true) return false; // opt-in: Cmd+Opt+F is Replace in many editors
  try {
    return globalShortcut.register(SEARCH_SHORTCUT, () => {
      if (!win || win.isDestroyed()) return;
      if (win.isMinimized()) win.restore();
      win.show();
      // macOS: become the active app, or the palette can't take the keyboard
      if (process.platform === "darwin") {
        try {
          app.focus({ steal: true });
        } catch {}
      }
      win.focus();
      win.webContents.send("search:open");
    });
  } catch (err) {
    console.warn("Search shortcut notice:", err.message);
    return false;
  }
}

// ----------------------------------------------------
// LUMEN 4.2 — Lyric card: copy / save the PNG the renderer drew (lyric-card-main.js)
// ----------------------------------------------------
// card:copy (dataUrl) and card:save (dataUrl, title). The data URL is checked before it
// reaches the clipboard or the disk (PNG signature, ≤ 12 MB, ≤ 2160 x 2700); the title
// only becomes the dialog's sanitized default name "LUMEN - <title>.png".

require("./lyric-card-main").registerLyricCardIpc({
  ipcMain,
  nativeImage,
  clipboard: require("electron").clipboard,
  dialog: require("electron").dialog,
  getWindow: () => win,
  getDefaultDir: () => app.getPath("pictures")
});

// ----------------------------------------------------
// LUMEN 4.2 — Sleep timer (src/sleep-timer.js)
// ----------------------------------------------------
// The renderer owns the timer (it is not persisted). The tray's "Sleep Timer" submenu asks
// the renderer to set it ("sleep:command"); the renderer reports its state back
// ("sleep:state") so the radio items and the minutes left stay in sync. Main also wakes a
// hidden (throttled) window when a timer is due, and every few seconds for "end of song".

const LumenSleepTimer = require("./src/sleep-timer.js");

let sleepTimerState = LumenSleepTimer.sanitizeReport({ mode: "off" });
let sleepTrayKey = "";
let sleepWakeTimer = null;
let rebuildTrayMenu = null; // set by createTray

function sleepTimerTrayItem() {
  return {
    id: "sleep-timer",
    label: "Sleep Timer",
    submenu: LumenSleepTimer.trayEntries(sleepTimerState).map((entry) => ({
      id: `sleep-${entry.value}`,
      label: entry.label,
      type: "radio",
      checked: entry.checked,
      click: () => sendSleepTimerCommand(entry.value)
    }))
  };
}

function sendSleepTimerCommand(command) {
  if (!LumenSleepTimer.isCommand(command)) return false;
  if (command !== "tick") sleepTrayKey = ""; // the answer always rebuilds the tray
  if (!win || win.isDestroyed()) {
    applySleepTimerReport(sleepTimerState); // no window to set it: put the radio back
    return false;
  }
  win.webContents.send("sleep:command", command);
  return true;
}

function scheduleSleepTimerWake() {
  if (sleepWakeTimer) {
    clearTimeout(sleepWakeTimer);
    clearInterval(sleepWakeTimer);
    sleepWakeTimer = null;
  }
  const st = sleepTimerState;
  if (st.mode === "minutes") {
    sleepWakeTimer = setTimeout(() => {
      sleepWakeTimer = null;
      sendSleepTimerCommand("tick");
    }, st.remainingMs + 250);
  } else if (st.mode === "end-of-song") {
    sleepWakeTimer = setInterval(() => sendSleepTimerCommand("tick"), 2500);
  }
  if (sleepWakeTimer && typeof sleepWakeTimer.unref === "function") sleepWakeTimer.unref();
}

function applySleepTimerReport(raw) {
  const next = LumenSleepTimer.sanitizeReport(raw);
  if (!next) return false;
  sleepTimerState = next;
  scheduleSleepTimerWake();
  const key = JSON.stringify(LumenSleepTimer.trayEntries(next));
  if (key !== sleepTrayKey) {
    sleepTrayKey = key;
    if (rebuildTrayMenu) {
      try {
        rebuildTrayMenu();
      } catch (err) {
        console.warn("Tray sleep timer notice:", err.message);
      }
    }
  }
  return true;
}

ipcMain.on("sleep:state", (event, raw) => {
  // Only LUMEN's own window may report
  if (win && !win.isDestroyed() && event && event.sender && event.sender !== win.webContents) return;
  applySleepTimerReport(raw);
});

// ----------------------------------------------------
// LUMEN 4.3 — Karaoke (Lite, macOS 14.2+): mac-karaoke.js + native/mac-karaoke
// ----------------------------------------------------
// The lumen-karaoke helper taps the music app (Core Audio process tap), mutes its own
// output while tapped and plays a centre-cancelled mix. Karaoke always starts off; only
// the vocal level is a setting (karaokeVocal, 0..1). The renderer names a music service,
// never a bundle ID. Karaoke stops when the service changes, when System Media moves to
// another app, when the helper dies (no automatic restart), when the window closes or its
// page crashes, when the sleep timer fires and when LUMEN quits.

const MacKaraoke = require("./mac-karaoke");
Object.assign(SETTINGS_VALIDATORS, { karaokeVocal: MacKaraoke.sanitizeVocal });

let karaokeMediaDevice = ""; // System Media: the app playing now ("Spotify" | "Apple Music")
let karaokeVocalSaveTimer = null;

const karaoke = MacKaraoke.createMacKaraoke({
  spawn: require("child_process").spawn,
  platform: process.platform,
  osRelease: (() => {
    try {
      return os.release();
    } catch {
      return "";
    }
  })(),
  helperPath: MacKaraoke.helperPath({ isPackaged: app.isPackaged, resourcesPath: process.resourcesPath, appPath: __dirname }),
  fileExists: (file) => fs.existsSync(file),
  getVocal: () => MacKaraoke.sanitizeVocal(settings.karaokeVocal) ?? 0,
  onState: (st) => {
    if (win && !win.isDestroyed()) win.webContents.send("karaoke:state", st);
  },
  log: (...args) => console.warn("Karaoke notice:", ...args)
});

function flushKaraokeVocal() {
  if (!karaokeVocalSaveTimer) return;
  clearTimeout(karaokeVocalSaveTimer);
  karaokeVocalSaveTimer = null;
  saveSettings();
}

const karaokeIpc = MacKaraoke.registerKaraokeIpc({
  ipcMain,
  karaoke,
  getWindow: () => win,
  getService: () => settings.musicService || "",
  getNowPlayingDevice: () => karaokeMediaDevice,
  openExternal: (url) => shell.openExternal(url),
  platform: process.platform,
  // The slider sends many values while it moves: keep the newest, write the file once
  onVocalChanged: (v) => {
    settings.karaokeVocal = v;
    if (karaokeVocalSaveTimer) clearTimeout(karaokeVocalSaveTimer);
    karaokeVocalSaveTimer = setTimeout(flushKaraokeVocal, 600);
    if (typeof karaokeVocalSaveTimer.unref === "function") karaokeVocalSaveTimer.unref();
  }
});

// No window or no page any more (closed, renderer crashed): nothing can show or stop it
function karaokeOnWindowGone() {
  if (karaoke.isActive()) karaoke.stop();
}

// The sleep timer paused the music (or found nothing playing): the listener is going to
// sleep, so karaoke lets go of the music app and the audio hardware too
function karaokeOnSleepTimerFired() {
  if (karaoke.isActive()) karaoke.stop();
}

ipcMain.on("sleep:fired", (event) => {
  if (!karaokeIpc.isLumenSender(event)) return;
  karaokeOnSleepTimerFired();
});

// settings:save — a different music service than the one karaoke follows stops it
function karaokeOnServiceChange(service) {
  const st = karaoke.getState();
  if ((st.running || st.starting) && st.service && st.service !== service) karaoke.stop();
}

// media:current — remember System Media's app; stop if the music moved to another app
function karaokeNoteMediaDevice(res) {
  if (!res || !res.connected || typeof res.device !== "string" || !res.device) return;
  karaokeMediaDevice = res.device;
  const st = karaoke.getState();
  if (!(st.running || st.starting) || st.service !== "universal" || !res.playing) return;
  const bundle = MacKaraoke.bundleForDevice(res.device);
  if (bundle && karaoke.activeBundleId() && bundle !== karaoke.activeBundleId()) {
    karaoke.stop({
      error: {
        code: "app-changed",
        message: `Karaoke stopped because the music moved to ${res.device}. Turn it on again to sing along.`
      }
    });
  }
}

// Never leave the music app muted: the helper cleans up on SIGTERM / stdin EOF
app.on("before-quit", () => karaoke.shutdown());
app.on("will-quit", () => {
  karaoke.shutdown();
  flushKaraokeVocal();
});
// ---------------- end LUMEN 4.3 — Karaoke ----------------

// ----------------------------------------------------
// AUTO-UPDATER CONFIGURATION (GitHub Releases)
// ----------------------------------------------------

autoUpdater.autoDownload = true;
autoUpdater.autoInstallOnAppQuit = true;

autoUpdater.on("checking-for-update", () => {
  if (win && win.webContents) {
    win.webContents.send("updater:status", { status: "checking", message: "Checking for updates..." });
  }
});

autoUpdater.on("update-available", (info) => {
  if (win && win.webContents) {
    win.webContents.send("updater:status", {
      status: "available",
      version: info.version,
      message: `Update v${info.version} available! Downloading in background...`
    });
  }
});

autoUpdater.on("update-not-available", (_info) => {
  if (win && win.webContents) {
    win.webContents.send("updater:status", { status: "not-available", message: "LUMEN is up to date." });
  }
});

autoUpdater.on("download-progress", (progressObj) => {
  if (win && win.webContents) {
    const percent = Math.round(progressObj.percent);
    win.webContents.send("updater:status", {
      status: "downloading",
      percent,
      message: `Downloading update... ${percent}%`
    });
  }
});

autoUpdater.on("update-downloaded", (info) => {
  if (win && win.webContents) {
    win.webContents.send("updater:status", {
      status: "downloaded",
      version: info.version,
      message: `Update v${info.version} ready! Click Restart to apply.`
    });
  }
});

autoUpdater.on("error", (err) => {
  if (win && win.webContents) {
    win.webContents.send("updater:status", {
      status: "error",
      message: err ? err.message : "Update check failed."
    });
  }
});

function isNewerVersion(remote, local) {
  if (!remote || !local) return false;
  const r = remote.replace(/^v/, "").split(".").map(n => parseInt(n, 10) || 0);
  const l = local.replace(/^v/, "").split(".").map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(r.length, l.length); i++) {
    const rv = r[i] || 0;
    const lv = l[i] || 0;
    if (rv > lv) return true;
    if (rv < lv) return false;
  }
  return false;
}

function fetchLatestGitHubRelease() {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: "api.github.com",
      path: "/repos/Alok2709-dev/LUMEN/releases/latest",
      method: "GET",
      headers: {
        "User-Agent": "LUMEN-Desktop-App"
      }
    };
    const req = https.request(options, (res) => {
      let data = "";
      res.on("data", (chunk) => data += chunk);
      res.on("end", () => {
        try {
          if (res.statusCode === 200) {
            const parsed = JSON.parse(data);
            const tag = (parsed.tag_name || "").replace(/^v/, "");
            resolve({
              version: tag,
              htmlUrl: parsed.html_url,
              assets: parsed.assets || [],
              notes: parsed.body || ""
            });
          } else {
            reject(new Error(`GitHub API returned HTTP ${res.statusCode}`));
          }
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on("error", (err) => reject(err));
    req.setTimeout(8000, () => {
      req.destroy();
      reject(new Error("Update check timed out."));
    });
    req.end();
  });
}

// macOS in-app updater (ad-hoc signed builds cannot use Squirrel.Mac)
let macUpdater = null;

function sendUpdaterStatus(payload) {
  if (win && win.webContents && !win.webContents.isDestroyed()) {
    win.webContents.send("updater:status", payload);
  }
}

function getMacUpdater() {
  if (macUpdater || process.platform !== "darwin" || !app.isPackaged) return macUpdater;
  try {
    const { createMacUpdater } = require("./mac-updater");
    macUpdater = createMacUpdater({ app, net, onStatus: sendUpdaterStatus });
  } catch (err) {
    console.error("Mac updater unavailable:", err);
  }
  return macUpdater;
}

ipcMain.handle("updater:check", async () => {
  const currentVersion = app.getVersion();

  // macOS packaged build: download + verify + swap LUMEN.app in place (no DMG reinstall)
  const mac = getMacUpdater();
  if (mac) return mac.check();

  if (win && win.webContents) {
    win.webContents.send("updater:status", { status: "checking", message: "Checking for updates..." });
  }

  // Windows packaged build: Try native autoUpdater first
  if (process.platform === "win32" && app.isPackaged) {
    try {
      const res = await autoUpdater.checkForUpdates();
      return { ok: true, version: res?.updateInfo?.version };
    } catch (winErr) {
      console.warn("Windows autoUpdater check failed, falling back to GitHub API:", winErr.message);
    }
  }

  // macOS or fallback: Query GitHub API directly
  try {
    const latest = await fetchLatestGitHubRelease();
    const hasUpdate = isNewerVersion(latest.version, currentVersion);
    const isMac = process.platform === "darwin";

    if (hasUpdate) {
      const macAsset = latest.assets.find(a => a.name.endsWith(".dmg"));
      const winAsset = latest.assets.find(a => a.name.endsWith(".exe"));
      const macUrl = macAsset?.browser_download_url || `https://github.com/Alok2709-dev/LUMEN/releases/download/v${latest.version}/LUMEN-${latest.version}-mac.dmg`;
      const winUrl = winAsset?.browser_download_url || `https://github.com/Alok2709-dev/LUMEN/releases/download/v${latest.version}/LUMEN-Setup-${latest.version}.exe`;

      if (win && win.webContents) {
        win.webContents.send("updater:status", {
          status: "available",
          version: latest.version,
          isMac,
          macDownloadUrl: macUrl,
          winDownloadUrl: winUrl,
          releaseUrl: latest.htmlUrl,
          manual: true,
          downloadUrl: isMac ? macUrl : winUrl,
          message: isMac 
            ? `LUMEN v${latest.version} is available! Click to download DMG.`
            : `LUMEN v${latest.version} is available!`
        });
      }
      return { ok: true, version: latest.version, available: true, isMac, macUrl, winUrl };
    } else {
      if (win && win.webContents) {
        win.webContents.send("updater:status", {
          status: "not-available",
          version: currentVersion,
          message: `LUMEN is up to date (v${currentVersion}).`
        });
      }
      return { ok: true, version: currentVersion, available: false };
    }
  } catch (err) {
    if (win && win.webContents) {
      win.webContents.send("updater:status", {
        status: "error",
        message: `Update check: ${err.message}`
      });
    }
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("updater:install", () => {
  const mac = getMacUpdater();
  if (mac) return mac.install();
  // Windows: run the downloaded NSIS update silently and reopen LUMEN afterwards
  autoUpdater.quitAndInstall(true, true);
  return true;
});

// ----------------------------------------------------
// APP LIFECYCLE
// ----------------------------------------------------

// A second launch: bring LUMEN forward, and switch mode when a jump list entry asked for one
app.on("second-instance", (_event, argv) => {
  if (SMOKE_REPORT) smoke.secondInstances.push({ mode: parseModeArg(argv, VALID_MODES) });
  if (!win || win.isDestroyed()) return;
  const mode = parseModeArg(argv, VALID_MODES);
  if (mode) {
    setModeFromTray(mode);
    return;
  }
  if (settings.mode === "pill") {
    win.showInactive();
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
});

app.whenReady().then(() => {
  if (!gotSingleInstanceLock) return;
  loadSettings();
  karaoke.refreshVocal(); // LUMEN 4.3: the popover shows the saved Vocals level from the start

  // LUMEN started from a jump list entry: open straight in that mode. A PRO mode
  // after the trial falls back to desktop with the usual unlock message.
  const launchMode = parseModeArg(process.argv, VALID_MODES);
  if (launchMode && launchMode !== settings.mode) {
    if (canUseProModes()) {
      settings.mode = launchMode;
      saveSettings();
    } else {
      app.once("browser-window-created", (_e, created) => {
        created.webContents.once("did-finish-load", () => setMode(launchMode));
      });
    }
  }

  // Handle desktop media request for system audio capture
  try {
    session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
      desktopCapturer.getSources({ types: ["screen"] }).then(sources => {
        callback({ video: sources[0], audio: "loopback" });
      }).catch(err => {
        console.error("DisplayMedia request error:", err);
      });
    });
  } catch (e) {
    console.warn("DisplayMediaRequestHandler not supported in this runtime:", e);
  }

  try {
    setupPowerMonitor();
  } catch (err) {
    console.warn("Power monitor unavailable:", err.message);
  }

  // macOS: measure the real notch of every screen (mac-notch.js) while the window loads.
  // If the pill is already docked with the heuristic, it moves once the numbers are in.
  measureNotch(false).then(() => redockPillIfChanged());

  createWindow();
  createTray();
  registerShortcuts();
  winTaskbar.installJumpList();
  if (SMOKE_REPORT) {
    runSmoke().catch((err) => {
      writeSmokeReport({ error: err && err.message });
      app.quit();
    });
  }

  // Re-dock Everywhere / Ambient Lock / Dynamic Pill when a monitor is plugged in or
  // out, or its resolution or scaling changes. applyModeToWindow re-sends the mode,
  // which makes the renderer re-measure the notch for the pill.
  let displayChangeTimer = null;
  const onDisplayChange = () => {
    clearTimeout(displayChangeTimer);
    displayChangeTimer = setTimeout(() => {
      // Fresh notch numbers for the new arrangement / scaling (also in Desktop mode,
      // so switching to the pill later uses them). The pill re-docks right away with
      // what is known and again if the new measurement changes anything.
      const measuring = measureNotch(true);
      if (!win || win.isDestroyed() || settings.mode === "desktop") return;
      try {
        applyModeToWindow(settings.mode);
      } catch (err) {
        console.warn("Display change notice:", err.message);
      }
      measuring.then(() => redockPillIfChanged());
    }, 300);
  };
  screen.on("display-added", onDisplayChange);
  screen.on("display-removed", onDisplayChange);
  screen.on("display-metrics-changed", (_event, _display, changed) => {
    const metrics = Array.isArray(changed) ? changed : [];
    // macOS changes the work area when the menu bar hides (full-screen Spaces); that
    // must not re-measure the notch. On Windows it means the taskbar moved.
    if (metrics.includes("bounds") || metrics.includes("scaleFactor") ||
        (process.platform === "win32" && metrics.includes("workArea"))) {
      onDisplayChange();
    }
  });

  // Check for updates automatically in production (Windows: electron-updater,
  // macOS: LUMEN's in-place updater). Downloads run in the background and the
  // update installs on "Restart & Install" or the next time LUMEN quits.
  if (app.isPackaged) {
    const runUpdateCheck = (label) => {
      const mac = getMacUpdater();
      if (mac) {
        mac.check({ background: true }).catch((e) => console.log(`${label}:`, e.message));
      } else if (process.platform !== "darwin") {
        autoUpdater.checkForUpdates().catch((e) => console.log(`${label}:`, e.message));
      }
    };
    const mac = getMacUpdater();
    if (mac) mac.cleanup();
    setTimeout(() => runUpdateCheck("Update check"), 6000);

    // Periodically check every 2 hours
    setInterval(() => runUpdateCheck("Periodic update check"), 2 * 60 * 60 * 1000);
  }
});

app.on("will-quit", () => {
  globalShortcut.unregisterAll();
  if (authServer) {
    try { authServer.close(); } catch {}
  }
  // Never leave the Windows SMTC PowerShell helper running after LUMEN quits
  if (mediaBridge) {
    try { mediaBridge.stop(); } catch {}
  }
  // macOS: a downloaded update installs quietly whenever LUMEN quits
  if (macUpdater) {
    try { macUpdater.installOnQuit(); } catch {}
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("activate", () => {
  if (!win) createWindow();
  else {
    win.show();
    win.focus();
  }
});

// Pure helpers for LUMEN's unit tests (Electron ignores the main script's exports)
module.exports = {
  _internals: {
    classifySpotifyError,
    spotifyErrorText,
    spotifyErrorMessage,
    sanitizeSettingsPatch,
    sanitizeLyricOffsets,
    loadSettings,
    setupPowerMonitor,
    getPowerState: () => ({ onBattery: onBatteryPower }),
    // LUMEN 4.2 — Sleep timer
    sleepTimerTrayItem,
    getSleepTimerState: () => ({ ...sleepTimerState }),
    // LUMEN 4.3 — Karaoke
    karaoke,
    karaokeNoteMediaDevice,
    karaokeOnServiceChange,
    karaokeOnWindowGone,
    karaokeOnSleepTimerFired,
    getSettings: () => settings
  }
};
