// Tests for win-taskbar.js and its wiring in main.js (Electron mocked).
// usage: node test.js <repo>
"use strict";
const path = require("path");
const fs = require("fs");
const os = require("os");
const Module = require("module");
const EventEmitter = require("events");
const REPO = path.resolve(process.argv[2] || "/home/user/lumen");
let pass = 0, fail = 0;
const ok = (name, cond, detail) => { cond ? pass++ : fail++; console.log(`${cond ? "PASS" : "FAIL"}  ${name}${!cond && detail ? "  — " + detail : ""}`); };

// ---------------------------------------------------------------- unit: win-taskbar.js
const wt = require(path.join(REPO, "win-taskbar.js"));
const MODES = ["desktop", "everywhere", "ambient-lock", "pill"];
ok("parseModeArg finds the mode", wt.parseModeArg(["C:\\LUMEN.exe", "--lumen-mode=pill"], MODES) === "pill");
ok("parseModeArg is case/space tolerant", wt.parseModeArg(["x", "--lumen-mode= Ambient-Lock "], MODES) === "ambient-lock");
ok("parseModeArg rejects unknown modes", wt.parseModeArg(["--lumen-mode=hack"], MODES) === null);
ok("parseModeArg ignores missing arg / bad input", wt.parseModeArg(["x"], MODES) === null && wt.parseModeArg(null, MODES) === null && wt.parseModeArg([1, {}], MODES) === null);
ok("parseModeArg ignores look-alike args", wt.parseModeArg(["--lumen-modes=pill", "--lumen-mode"], MODES) === null);

const packaged = wt.buildJumpTasks({ execPath: "C:\\P\\LUMEN.exe", appPath: "C:\\P\\resources\\app.asar", isPackaged: true });
ok("jump list has 3 PRO modes", packaged.map(t => t.arguments).join() === "--lumen-mode=everywhere,--lumen-mode=pill,--lumen-mode=ambient-lock");
ok("jump list entries use the exe icon and have titles", packaged.every(t => t.program === "C:\\P\\LUMEN.exe" && t.iconPath === t.program && t.iconIndex === 0 && t.title && t.description));
const dev = wt.buildJumpTasks({ execPath: "C:\\e\\electron.exe", appPath: "C:\\src\\lumen", isPackaged: false });
ok("dev jump list passes the app folder first", dev[0].arguments === '"C:\\src\\lumen" --lumen-mode=everywhere');
ok("every jump list mode is a real LUMEN mode", wt.JUMP_TASKS.every(t => MODES.includes(t.mode) && t.mode !== "desktop"));

function fakeWindow() {
  return { calls: [], destroyed: false, isDestroyed() { return this.destroyed; }, setThumbarButtons(b) { this.calls.push(b); return true; } };
}
const sent = [];
const nativeImage = { createFromPath: (p) => ({ path: p }) };
const appStub = { setUserTasks: (t) => { appStub.tasks = t; return true; }, getAppPath: () => "C:\\src\\lumen", isPackaged: true };
const tb = wt.createWinTaskbar({ app: appStub, nativeImage, assetsDir: path.join(REPO, "src", "assets"), send: (c) => sent.push(c), platform: "win32" });
const w = fakeWindow();
ok("attach sets three buttons", tb.attach(w) === true && w.calls.length === 1 && w.calls[0].length === 3);
ok("paused state shows Play", w.calls[0][1].tooltip === "Play" && /thumb-play\.png$/.test(w.calls[0][1].icon.path));
w.calls[0][0].click(); w.calls[0][1].click(); w.calls[0][2].click();
ok("buttons send prev / toggle / next", sent.join() === "spotify:remote-prev,spotify:toggle-play,spotify:remote-next", sent.join());
tb.setPlaying(true);
ok("playing state swaps to Pause", w.calls.length === 2 && w.calls[1][1].tooltip === "Pause" && /thumb-pause\.png$/.test(w.calls[1][1].icon.path));
tb.setPlaying(true); tb.setPlaying("yes");
ok("unchanged state does not redraw", w.calls.length === 2);
tb.setPlaying(false);
ok("pause again redraws once", w.calls.length === 3 && w.calls[2][1].tooltip === "Play");
w.destroyed = true;
ok("destroyed window is left alone", tb.setPlaying(true) === false && w.calls.length === 3);
ok("installJumpList calls setUserTasks", tb.installJumpList() === true && appStub.tasks.length === 3);
const throwing = { isDestroyed: () => false, setThumbarButtons() { throw new Error("boom"); } };
const tb2 = wt.createWinTaskbar({ app: appStub, nativeImage, assetsDir: "x", send() {}, platform: "win32" });
const origWarn = console.warn; console.warn = () => {};
ok("setThumbarButtons errors are caught", tb2.attach(throwing) === false);
console.warn = origWarn;
const mac = fakeWindow(); appStub.tasks = null;
const tbMac = wt.createWinTaskbar({ app: appStub, nativeImage, assetsDir: "x", send() {}, platform: "darwin" });
ok("macOS / Linux: no-op", tbMac.attach(mac) === false && tbMac.setPlaying(true) === false && tbMac.installJumpList() === false && mac.calls.length === 0 && appStub.tasks === null);
for (const n of ["prev", "play", "pause", "next"]) {
  for (const s of ["", "@2x"]) {
    const f = path.join(REPO, "src", "assets", `thumb-${n}${s}.png`);
    const buf = fs.existsSync(f) ? fs.readFileSync(f) : null;
    const dim = buf ? [buf.readUInt32BE(16), buf.readUInt32BE(20)] : null;
    ok(`asset thumb-${n}${s}.png is a ${s ? 32 : 16}px PNG`, !!buf && buf.slice(1, 4).toString() === "PNG" && dim[0] === (s ? 32 : 16) && dim[1] === dim[0], JSON.stringify(dim));
  }
}

// ---------------------------------------------------------------- integration: main.js with Electron mocked
function loadMain({ lock = true, argv = ["C:\\LUMEN.exe"], settingsMode = "desktop", pro = true, platform = "win32" }) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "lumen-wt-"));
  fs.writeFileSync(path.join(userData, "lumen-settings.json"), JSON.stringify({ mode: settingsMode, isPro: pro }));
  const log = [];
  const any = () => new Proxy(function () {}, { get: (_t, k) => (k === "then" ? undefined : any()), apply: () => any() });
  let readyResolve;
  const ready = new Promise((r) => (readyResolve = r));
  const app = Object.assign(new EventEmitter(), {
    requestSingleInstanceLock: () => lock,
    quit: () => log.push("quit"),
    getPath: (n) => (n === "userData" ? userData : os.tmpdir()),
    getAppPath: () => REPO, getVersion: () => "4.1.0", isPackaged: false,
    whenReady: () => ready,
    setUserTasks: (t) => { log.push(["setUserTasks", t.length]); return true; },
    setLoginItemSettings() {}, getLoginItemSettings: () => ({}),
    dock: any()
  });
  const windows = [];
  class BrowserWindow extends EventEmitter {
    constructor(o) { super(); this.opts = o; this.visible = false; this.minimized = false; this.destroyed = false; windows.push(this);
      this.webContents = Object.assign(new EventEmitter(), { send: (...a) => log.push(["send", ...a]), setFrameRate() {}, on: EventEmitter.prototype.on, once: EventEmitter.prototype.once });
      app.emit("browser-window-created", {}, this); }
    loadFile() {} show() { this.visible = true; log.push("show"); } showInactive() { this.visible = true; log.push("showInactive"); }
    hide() { this.visible = false; } focus() { log.push("focus"); } restore() { this.minimized = false; log.push("restore"); }
    isMinimized() { return this.minimized; } isVisible() { return this.visible; } isDestroyed() { return this.destroyed; }
    isFullScreen() { return false; } getBounds() { return { x: 0, y: 0, width: 100, height: 100 }; }
    setThumbarButtons(b) { log.push(["thumbar", b.map((x) => x.tooltip).join("/")]); return true; }
    setBounds() {} setPosition() {} setSize() {} setAlwaysOnTop() {} setIgnoreMouseEvents() {} setVisibleOnAllWorkspaces() {}
    setResizable() {} setMovable() {} setFullScreen() {} setSkipTaskbar() {} setHasShadow() {} setFocusable() {} setOpacity() {}
    setBackgroundColor() {} setMinimumSize() {} setKiosk() {} setSimpleFullScreen() {} center() {} getPosition() { return [0, 0]; } setContentProtection() {}
    setWindowButtonVisibility() {} moveTop() {} blur() {} setMenuBarVisibility() {} setAutoHideMenuBar() {}
  }
  const display = { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, workAreaSize: { width: 1920, height: 1040 }, scaleFactor: 1 };
  const ipcHandlers = {};
  const electron = {
    app, BrowserWindow,
    ipcMain: { on: (c, f) => (ipcHandlers[c] = f), handle: (c, f) => (ipcHandlers[c] = f), removeHandler() {} },
    Tray: class { setToolTip() {} setContextMenu() {} on() {} setImage() {} },
    Menu: { buildFromTemplate: () => ({ getMenuItemById: () => null }), setApplicationMenu() {} },
    nativeImage: { createFromPath: (p) => ({ path: p, isEmpty: () => false, setTemplateImage() {}, resize() { return this; } }), createFromBuffer: () => ({ isEmpty: () => false, resize() { return this; }, setTemplateImage() {} }), createEmpty: () => ({}) },
    safeStorage: { isEncryptionAvailable: () => false },
    shell: any(), globalShortcut: { register: () => true, unregisterAll() {} },
    screen: Object.assign(new EventEmitter(), { getAllDisplays: () => [display], getPrimaryDisplay: () => display, getDisplayMatching: () => display, getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => display }),
    session: { defaultSession: any() }, desktopCapturer: any(), net: any(), powerMonitor: Object.assign(new EventEmitter(), { isOnBatteryPower: () => false, onBatteryPower: false }),
    systemPreferences: any()
  };
  const origLoad = Module._load;
  const origPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  const origArgv = process.argv;
  Module._load = function (req, parent, isMain) {
    if (req === "electron") return electron;
    if (req === "electron-updater") return { autoUpdater: Object.assign(new EventEmitter(), { checkForUpdates: async () => {}, setFeedURL() {} }) };
    return origLoad.apply(this, arguments);
  };
  Object.defineProperty(process, "platform", { value: platform });
  process.argv = argv;
  const mainPath = path.join(REPO, "main.js");
  delete require.cache[mainPath];
  for (const k of Object.keys(require.cache)) if (k.startsWith(REPO) && !k.includes("node_modules")) delete require.cache[k];
  try { require(mainPath); } finally { Module._load = origLoad; }
  const restore = () => { Object.defineProperty(process, "platform", origPlatform); process.argv = origArgv; };
  return { app, log, windows, ipcHandlers, userData, ready: async () => { readyResolve(); await ready; await new Promise((r) => setTimeout(r, 20)); }, restore };
}

(async () => {
  const origWarn2 = console.warn, origLog = console.log, origErr = console.error;
  const quiet = () => { console.warn = () => {}; console.error = () => {}; };
  const loud = () => { console.warn = origWarn2; console.error = origErr; };

  // A: second copy without the lock quits and builds nothing
  quiet();
  let h = loadMain({ lock: false });
  await h.ready(); h.restore(); loud();
  ok("second copy: quits, no window, no jump list", h.log.includes("quit") && h.windows.length === 0 && !h.log.some((e) => Array.isArray(e) && e[0] === "setUserTasks"), JSON.stringify(h.log));

  // B: normal start: jump list installed, thumbar after ready-to-show
  quiet();
  h = loadMain({});
  await h.ready(); loud();
  ok("start: jump list installed", h.log.some((e) => Array.isArray(e) && e[0] === "setUserTasks" && e[1] === 3), JSON.stringify(h.log));
  const w0 = h.windows[0];
  w0.emit("ready-to-show");
  ok("start: thumbar set after show with Play", h.log.some((e) => Array.isArray(e) && e[0] === "thumbar" && e[1] === "Previous/Play/Next"), JSON.stringify(h.log.filter(Array.isArray)));
  h.ipcHandlers["playback:state"]({}, { playing: true });
  ok("renderer play state flips the thumbar to Pause", h.log.some((e) => Array.isArray(e) && e[0] === "thumbar" && e[1] === "Previous/Pause/Next"));
  h.ipcHandlers["playback:state"]({}, null);
  ok("bad play state payload is treated as paused", h.log.filter((e) => Array.isArray(e) && e[0] === "thumbar").pop()[1] === "Previous/Play/Next");

  // second-instance: plain relaunch restores and focuses
  w0.minimized = true; w0.visible = false; h.log.length = 0;
  h.app.emit("second-instance", {}, ["C:\\LUMEN.exe"], "C:\\");
  ok("relaunch restores + focuses a minimized window", h.log.includes("restore") && h.log.includes("show") && h.log.includes("focus"), JSON.stringify(h.log));
  // second-instance with a jump-list mode
  w0.visible = false; h.log.length = 0;
  h.app.emit("second-instance", {}, ["C:\\LUMEN.exe", "--lumen-mode=pill"], "C:\\");
  const saved = JSON.parse(fs.readFileSync(path.join(h.userData, "lumen-settings.json"), "utf8"));
  ok("jump list 'Dynamic Pill' switches the running copy to pill", saved.mode === "pill" && h.log.some((e) => Array.isArray(e) && e[1] === "mode:changed" && e[2] === "pill") && h.log.includes("showInactive"), JSON.stringify(h.log));
  h.log.length = 0;
  h.app.emit("second-instance", {}, ["C:\\LUMEN.exe"], "C:\\");
  ok("relaunch while in pill mode does not steal focus", h.log.includes("showInactive") && !h.log.includes("focus"), JSON.stringify(h.log));
  h.app.emit("second-instance", {}, ["C:\\LUMEN.exe", "--lumen-mode=../../etc"], "C:\\");
  ok("bogus mode arg is ignored safely", JSON.parse(fs.readFileSync(path.join(h.userData, "lumen-settings.json"), "utf8")).mode === "pill");
  h.restore();

  // C: cold start from the jump list, PRO user -> opens in that mode
  quiet();
  h = loadMain({ argv: ["C:\\LUMEN.exe", "--lumen-mode=everywhere"] });
  await h.ready(); h.restore(); loud();
  h.windows[0].emit("ready-to-show");
  const s2 = JSON.parse(fs.readFileSync(path.join(h.userData, "lumen-settings.json"), "utf8"));
  ok("cold start from jump list opens in Everywhere", s2.mode === "everywhere" && h.log.some((e) => Array.isArray(e) && e[1] === "mode:changed" && e[2] === "everywhere"), JSON.stringify(h.log));

  // D: macOS: no jump list, no thumbar, lock still works
  quiet();
  h = loadMain({ platform: "darwin" });
  await h.ready(); loud();
  h.windows[0].emit("ready-to-show");
  h.restore();
  ok("macOS: no jump list / thumbar calls", !h.log.some((e) => Array.isArray(e) && (e[0] === "setUserTasks" || e[0] === "thumbar")), JSON.stringify(h.log));

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
