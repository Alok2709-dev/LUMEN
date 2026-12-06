// main.js notch integration with a stubbed Electron (run: node --test test-main-notch.js)
// Covers getDisplayInfo (measured / heuristic), pill centring on the notch, the async
// display:info IPC, the start-up measurement and the debounced display-change re-measure.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("module");
const path = require("path");
const os = require("os");
const fs = require("fs");

const REPO = process.env.LUMEN_REPO || "/home/user/lumen/.claude/worktrees/wf_e0063c64-655-1";
const MAIN = path.join(REPO, "main.js");
const NOTCH = path.join(REPO, "mac-notch.js");
const realPlatform = process.platform;

function noopProxy(base) {
  return new Proxy(base, { get: (t, k) => (k in t ? t[k] : typeof k === "symbol" ? undefined : () => undefined) });
}

function makeElectron(state) {
  let readyResolve;
  const ready = new Promise((r) => { readyResolve = r; });
  state.handlers = {};
  state.screenListeners = {};
  state.windows = [];
  class BrowserWindow {
    constructor(opts) {
      this.opts = opts;
      this.bounds = { x: 0, y: 0, width: opts.width, height: opts.height };
      this.boundsLog = [];
      this.sent = [];
      this.once_ = {};
      this.webContents = noopProxy({ send: (ch, ...a) => this.sent.push([ch, ...a]), isDestroyed: () => false });
      state.windows.push(this);
      return noopProxy(this);
    }
    loadFile() { return Promise.resolve(); }
    once(ev, cb) { this.once_[ev] = cb; }
    on() {}
    setBounds(b) { this.bounds = { ...this.bounds, ...b }; this.boundsLog.push({ ...b }); }
    getBounds() { return { ...this.bounds }; }
    isDestroyed() { return false; }
    isVisible() { return true; }
    isFullScreen() { return false; }
  }
  const app = noopProxy({
    getPath: () => state.tmp,
    whenReady: () => ready,
    on: () => {},
    once: () => {},
    isPackaged: false,
    getVersion: () => "4.1.0",
    requestSingleInstanceLock: () => true,
    getLoginItemSettings: () => ({ openAtLogin: false }),
    getLocaleCountryCode: () => "US",
    dock: noopProxy({})
  });
  const screen = {
    getAllDisplays: () => state.displays,
    getPrimaryDisplay: () => state.displays[0],
    on: (ev, cb) => { (state.screenListeners[ev] = state.screenListeners[ev] || []).push(cb); }
  };
  const menu = noopProxy({ getMenuItemById: () => null });
  const electron = {
    app,
    BrowserWindow,
    ipcMain: { handle: (n, fn) => { state.handlers[n] = fn; }, on: (n, fn) => { state.handlers[n] = fn; }, removeHandler() {} },
    Tray: class { constructor() { return noopProxy(this); } },
    Menu: { buildFromTemplate: () => menu, setApplicationMenu() {} },
    nativeImage: noopProxy({ createFromBuffer: () => noopProxy({ isEmpty: () => false }), createFromPath: () => noopProxy({ isEmpty: () => false }) }),
    safeStorage: { isEncryptionAvailable: () => false, encryptString: (s) => Buffer.from(s), decryptString: (b) => String(b) },
    shell: noopProxy({}),
    globalShortcut: { register: () => true, unregisterAll() {}, isRegistered: () => false },
    screen,
    session: { defaultSession: noopProxy({ webRequest: noopProxy({}) }) },
    desktopCapturer: { getSources: async () => [] },
    net: noopProxy({})
  };
  // "sysPrefs" in state: undefined = Electron stub without systemPreferences (old shape)
  if (state.sysPrefs !== undefined) electron.systemPreferences = state.sysPrefs;
  return { electron, fireReady: () => readyResolve() };
}

const display = (id, x, y, w, h, menuBar, internal) => ({
  id, internal, scaleFactor: 2,
  bounds: { x, y, width: w, height: h },
  workArea: { x, y: y + menuBar, width: w, height: h - menuBar },
  workAreaSize: { width: w, height: h - menuBar }
});

// NSScreen JSON as printed by the JXA script (bottom-left origin)
const nsScreen = (id, x, y, w, h, notchW, notchH) => {
  const side = notchW ? (w - notchW) / 2 : 0;
  return {
    index: 0, id, scale: 2, name: notchW ? "Built-in Liquid Retina XDR Display" : "External",
    frame: { x, y, width: w, height: h },
    left: notchW ? { x, y: y + h - notchH, width: side, height: notchH } : null,
    right: notchW ? { x: x + side + notchW, y: y + h - notchH, width: side, height: notchH } : null,
    safeTop: notchW ? notchH : 0
  };
};

async function boot({ platform = "darwin", displays, screens, mode = "pill", notchStyle = false, delayMs = 5, sysPrefs }) {
  const state = { tmp: fs.mkdtempSync(path.join(os.tmpdir(), "lumen-main-")), displays, osaCalls: 0, sysPrefs };
  fs.writeFileSync(path.join(state.tmp, "lumen-settings.json"), JSON.stringify({ mode, notchStyle, isPro: true }));
  const { electron, fireReady } = makeElectron(state);
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  delete require.cache[MAIN];
  delete require.cache[NOTCH];
  const notch = require(NOTCH);
  state.screens = screens;
  notch.configure({
    platform: () => platform,
    execFile: (file, args, opts, cb) => {
      state.osaCalls++;
      const payload = JSON.stringify({ screens: state.screens.map((s, i) => ({ ...s, index: i })) });
      setTimeout(() => cb(null, payload, ""), delayMs);
      return { kill() {} };
    }
  });
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "electron") return electron;
    if (request === "electron-updater") return { autoUpdater: noopProxy({ on() {} }) };
    return origLoad.apply(this, arguments);
  };
  const origWarn = console.warn; const origLog = console.log;
  console.warn = () => {}; console.log = () => {};
  try {
    require(MAIN);
  } finally {
    Module._load = origLoad;
  }
  fireReady();
  await new Promise((r) => setTimeout(r, 0));
  state.win = state.windows[0];
  state.restore = () => { console.warn = origWarn; console.log = origLog; Object.defineProperty(process, "platform", { value: realPlatform, configurable: true }); };
  state.readyToShow = () => state.win.once_["ready-to-show"] && state.win.once_["ready-to-show"]();
  state.enterPill = () => state.handlers["window:set-mode"]({}, "pill");
  state.displayInfo = () => state.handlers["display:info"]({});
  state.lastBounds = () => state.win.boundsLog[state.win.boundsLog.length - 1];
  state.modeSends = () => state.win.sent.filter((s) => s[0] === "mode:changed").length;
  return state;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("notched MacBook: measured notch, pill window centred on the notch", async () => {
  // 1512 x 982 MacBook Pro 14": notch 185 wide (asymmetric aux areas to prove notchX is used)
  const screens = [{ ...nsScreen(1, 0, 0, 1512, 982, 185, 32), left: { x: 0, y: 950, width: 662, height: 32 }, right: { x: 847, y: 950, width: 665, height: 32 } }];
  const s = await boot({ displays: [display(1, 0, 0, 1512, 982, 32, true)], screens });
  try {
    const info = await s.displayInfo();
    assert.deepEqual(
      { hasNotch: info.hasNotch, notchWidth: info.notchWidth, notchHeight: info.notchHeight, notchX: info.notchX, measured: info.measured, platform: info.platform },
      { hasNotch: true, notchWidth: 185, notchHeight: 32, notchX: 662, measured: true, platform: "darwin" }
    );
    assert.equal(info.menuBarHeight, 32);
    s.readyToShow(); s.enterPill();
    const b = s.lastBounds();
    // notch centre = 662 + 92.5 = 754.5 -> window x = round(754.5 - 240) = 515 (display centre would be 516)
    assert.deepEqual(b, { x: 515, y: 0, width: 480, height: 240 });
    assert.equal(s.osaCalls, 1, "measured once at start-up");
  } finally { s.restore(); }
});

test("display:info waits for the start-up measurement (slow osascript)", async () => {
  const s = await boot({ displays: [display(1, 0, 0, 1728, 1117, 37, true)], screens: [nsScreen(1, 0, 0, 1728, 1117, 228, 37)], delayMs: 150 });
  try {
    const t0 = Date.now();
    const info = await s.displayInfo();
    assert.ok(Date.now() - t0 >= 100, "waited for the measurement");
    assert.equal(info.measured, true);
    assert.equal(info.notchWidth, 228);
    assert.equal(info.notchHeight, 37);
  } finally { s.restore(); }
});

test("pill docked before the measurement finished moves once the numbers are in", async () => {
  // Asymmetric fake notch so the measured centre differs from the display centre
  const screens = [{ ...nsScreen(1, 0, 0, 1512, 982, 200, 32), left: { x: 0, y: 950, width: 600, height: 32 }, right: { x: 800, y: 950, width: 712, height: 32 } }];
  const s = await boot({ displays: [display(1, 0, 0, 1512, 982, 32, true)], screens, delayMs: 120 });
  try {
    s.readyToShow(); s.enterPill(); // before the measurement: heuristic, display centre
    assert.equal(s.lastBounds().x, 516);
    const sends = s.modeSends();
    await sleep(250);
    assert.equal(s.lastBounds().x, 460, "re-docked on the notch centre (600 + 100 - 240)");
    assert.equal(s.modeSends(), sends + 1, "renderer told to re-read the notch");
    await sleep(100);
    assert.equal(s.modeSends(), sends + 1, "no further re-docks");
  } finally { s.restore(); }
});

test("non-notch Mac / external display: no notch, display centre (measured)", async () => {
  const s = await boot({ displays: [display(7, 0, 0, 2560, 1440, 25, false)], screens: [nsScreen(7, 0, 0, 2560, 1440, 0, 0)] });
  try {
    const info = await s.displayInfo();
    assert.equal(info.hasNotch, false);
    assert.equal(info.measured, true);
    assert.equal(info.menuBarHeight, 25);
    s.readyToShow(); s.enterPill();
    assert.deepEqual(s.lastBounds(), { x: 1040, y: 0, width: 480, height: 240 });
  } finally { s.restore(); }
});

test("measured 'no notch' wins over a tall menu bar; Notch Compatibility still forces the layout", async () => {
  let s = await boot({ displays: [display(7, 0, 0, 1920, 1080, 38, false)], screens: [nsScreen(7, 0, 0, 1920, 1080, 0, 0)] });
  try {
    assert.equal((await s.displayInfo()).hasNotch, false);
  } finally { s.restore(); }
  s = await boot({ displays: [display(7, 0, 0, 1920, 1080, 25, false)], screens: [nsScreen(7, 0, 0, 1920, 1080, 0, 0)], notchStyle: true });
  try {
    const info = await s.displayInfo();
    assert.equal(info.hasNotch, true);
    assert.equal(info.measured, false);
    assert.equal(info.notchWidth, 200);
    assert.ok(info.notchHeight >= 32);
  } finally { s.restore(); }
});

test("osascript failure: heuristic fallback exactly as v4.0", async () => {
  const s = await boot({ displays: [display(1, 0, 0, 1512, 982, 37, true)], screens: [] });
  try {
    const info = await s.displayInfo();
    assert.equal(info.measured, false);
    assert.equal(info.hasNotch, true);
    assert.equal(info.menuBarHeight, 37);
    assert.equal(info.notchHeight, 37);
    assert.equal(info.notchWidth, 200);
    s.readyToShow(); s.enterPill();
    assert.equal(s.lastBounds().x, 516);
  } finally { s.restore(); }
});

test("Windows: no osascript, top of the work area, display centre", async () => {
  const s = await boot({ platform: "win32", displays: [display(1, 0, 0, 1920, 1080, 0, true)], screens: [] });
  try {
    // taskbar at the top: work area starts at y = 48
    s.displays[0].workArea = { x: 0, y: 48, width: 1920, height: 1032 };
    const info = await s.displayInfo();
    assert.equal(info.hasNotch, false);
    assert.equal(info.platform, "win32");
    assert.equal(s.osaCalls, 0);
    s.readyToShow(); s.enterPill();
    assert.deepEqual(s.lastBounds(), { x: 720, y: 48, width: 480, height: 240 });
  } finally { s.restore(); }
});

test("display change: re-measured (debounced) and the pill moves to the new notch", async () => {
  const screens = [nsScreen(1, 0, 0, 1512, 982, 185, 32)];
  const s = await boot({ displays: [display(1, 0, 0, 1512, 982, 32, true)], screens });
  try {
    await s.displayInfo();
    s.readyToShow(); s.enterPill();
    const before = s.osaCalls;
    // "More Space" scaling: same display, new size; aux areas change too
    s.displays = [display(1, 0, 0, 1800, 1169, 37, true)];
    s.screens = [{ ...nsScreen(1, 0, 0, 1800, 1169, 0, 0), left: { x: 0, y: 1132, width: 780, height: 37 }, right: { x: 1000, y: 1132, width: 800, height: 37 } }];
    const metrics = s.screenListeners["display-metrics-changed"][0];
    metrics({}, s.displays[0], ["workArea"]); // menu bar hiding: ignored on macOS
    await sleep(350);
    assert.equal(s.osaCalls, before, "work-area-only change does not re-measure");
    metrics({}, s.displays[0], ["bounds", "scaleFactor"]);
    metrics({}, s.displays[0], ["bounds"]);
    await sleep(450);
    assert.equal(s.osaCalls, before + 1, "one debounced re-measurement");
    const info = await s.displayInfo();
    assert.deepEqual([info.notchX, info.notchWidth, info.notchHeight], [780, 220, 37]);
    assert.equal(s.lastBounds().x, 780 + 110 - 240);
  } finally { s.restore(); }
});

test("external display plugged in as primary: pill follows the target display", async () => {
  const s = await boot({ displays: [display(1, 0, 0, 1512, 982, 32, true)], screens: [nsScreen(1, 0, 0, 1512, 982, 185, 32)] });
  try {
    await s.displayInfo();
    s.readyToShow(); s.enterPill();
    // New arrangement: external primary at 0,0; built-in to its left, bottom-aligned
    s.displays = [display(4, 0, 0, 2560, 1440, 25, false), display(1, -1512, 458, 1512, 982, 32, true)];
    s.screens = [nsScreen(4, 0, 0, 2560, 1440, 0, 0), nsScreen(1, -1512, 0, 1512, 982, 185, 32)];
    s.screenListeners["display-added"][0]();
    await sleep(450);
    const info = await s.displayInfo(); // target = primary (external)
    assert.equal(info.hasNotch, false);
    assert.equal(info.measured, true);
    assert.equal(s.lastBounds().x, 1040);
    // Choose the built-in display: centred on its notch in global coordinates
    await s.handlers["displays:set"]({}, "1");
    const b = s.lastBounds();
    assert.equal(b.x, Math.round(-1512 + 663.5 + 92.5 - 240));
    assert.equal(b.y, 458);
    const info2 = await s.displayInfo();
    assert.equal(info2.hasNotch, true);
    assert.equal(info2.notchWidth, 185);
  } finally { s.restore(); }
});


// ---------- F2: macOS "Natural scrolling" reaches the pill through display:info ----------
function prefs(value, calls) {
  return {
    getUserDefault: (key, type) => {
      calls.push([key, type]);
      if (value instanceof Error) throw value;
      return value;
    }
  };
}

for (const [label, value, expected] of [
  ["natural scrolling on (\"1\")", "1", true],
  ["natural scrolling off (\"0\")", "0", false],
  ["key missing (\"\" from stringForKey: nil) = macOS default, on", "", true],
  ["unexpected value keeps the default", "garbage", true],
  ["getUserDefault throws: default on", new Error("boom"), true]
]) {
  test(`naturalScroll: ${label}`, async () => {
    const calls = [];
    const s = await boot({ displays: [display(1, 0, 0, 1512, 982, 32, true)], screens: [nsScreen(1, 0, 0, 1512, 982, 185, 32)], sysPrefs: prefs(value, calls) });
    try {
      const info = await s.displayInfo();
      assert.equal(info.naturalScroll, expected);
      assert.ok(calls.some((c) => c[0] === "com.apple.swipescrolldirection" && c[1] === "string"), "read as a string, not a boolean");
      assert.equal(info.hasNotch, true, "notch info unchanged");
    } finally { s.restore(); }
  });
}

test("naturalScroll: Electron stub without systemPreferences -> true, no crash", async () => {
  const s = await boot({ displays: [display(1, 0, 0, 1512, 982, 32, true)], screens: [nsScreen(1, 0, 0, 1512, 982, 185, 32)] });
  try {
    const info = await s.displayInfo();
    assert.equal(info.naturalScroll, true);
  } finally { s.restore(); }
});

test("naturalScroll: Windows never reads macOS defaults, always true", async () => {
  const calls = [];
  const s = await boot({ platform: "win32", displays: [display(1, 0, 0, 1920, 1080, 0, true)], screens: [], sysPrefs: prefs("0", calls) });
  try {
    const info = await s.displayInfo();
    assert.equal(info.naturalScroll, true);
    assert.equal(calls.length, 0);
    assert.equal(info.hasNotch, false);
  } finally { s.restore(); }
});

test("naturalScroll: the setting is re-read on every display:info (changed while running)", async () => {
  const calls = [];
  let value = "1";
  const sysPrefs = { getUserDefault: (k, t) => { calls.push([k, t]); return value; } };
  const s = await boot({ displays: [display(1, 0, 0, 1512, 982, 32, true)], screens: [nsScreen(1, 0, 0, 1512, 982, 185, 32)], sysPrefs });
  try {
    assert.equal((await s.displayInfo()).naturalScroll, true);
    value = "0";
    assert.equal((await s.displayInfo()).naturalScroll, false);
  } finally { s.restore(); }
});
