// Runs main.js's smoke mode with Electron mocked: report written, second instance recorded, app quits.
"use strict";
const path = require("path"), fs = require("fs"), os = require("os"), Module = require("module"), EventEmitter = require("events");
const REPO = process.argv[2] || "/home/user/lumen";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumen-smoke-"));
const report = path.join(dir, "r.json");
process.env.LUMEN_SMOKE_REPORT = report;
process.env.HOME = dir; // own trial vault (~/.lumen_hw_vault), not the shared one
process.env.LUMEN_SMOKE_HOLD_MS = "5000";
const any = () => new Proxy(function () {}, { get: (_t, k) => (k === "then" ? undefined : any()), apply: () => any() });
let quitCalled = 0, readyResolve;
const ready = new Promise((r) => (readyResolve = r));
const app = Object.assign(new EventEmitter(), {
  requestSingleInstanceLock: () => true, quit: () => { quitCalled++; }, getPath: () => dir, getAppPath: () => REPO,
  getVersion: () => "4.1.0", isPackaged: false, whenReady: () => ready, setUserTasks: () => true,
  setLoginItemSettings() {}, getLoginItemSettings: () => ({}), dock: any()
});
const wins = [];
class BrowserWindow extends EventEmitter {
  constructor(o) { super(); this.o = o; this.visible = false; this.destroyed = false; wins.push(this); this.title = "idle";
    this.webContents = Object.assign(new EventEmitter(), { send() {}, getTitle: () => this.title }); }
  loadFile() {} async loadURL(u) { this.url = u; this.title = "playing"; } show() { this.visible = true; this.emit("show"); } showInactive() { this.show(); }
  hide() {} focus() {} restore() {} isMinimized() { return false; } isVisible() { return this.visible; } isDestroyed() { return this.destroyed; } destroy() { this.destroyed = true; }
  isFullScreen() { return false; } getBounds() { return { x: 0, y: 0, width: 1, height: 1 }; } setThumbarButtons() { return true; }
}
for (const m of ["setBounds","setPosition","setSize","setAlwaysOnTop","setIgnoreMouseEvents","setVisibleOnAllWorkspaces","setResizable","setMovable","setFullScreen","setSkipTaskbar","setHasShadow","setFocusable","setOpacity","setBackgroundColor","setMinimumSize","setKiosk","setSimpleFullScreen","center","setContentProtection","setWindowButtonVisibility","moveTop","blur","setMenuBarVisibility","setAutoHideMenuBar"]) BrowserWindow.prototype[m] = function () {};
BrowserWindow.prototype.getPosition = () => [0, 0];
const display = { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, workAreaSize: { width: 1920, height: 1040 }, scaleFactor: 1 };
const electron = { app, BrowserWindow, ipcMain: { on() {}, handle() {}, removeHandler() {} }, Tray: class { setToolTip() {} setContextMenu() {} on() {} },
  Menu: { buildFromTemplate: () => ({ getMenuItemById: () => null }) }, nativeImage: { createEmpty: () => ({ isEmpty: () => true }), createFromPath: () => ({ isEmpty: () => false, resize() { return this; }, setTemplateImage() {} }), createFromBitmap: () => ({ isEmpty: () => false, resize() { return this; }, setTemplateImage() {} }), createFromBuffer: () => ({ isEmpty: () => false, resize() { return this; }, setTemplateImage() {} }) },
  safeStorage: { isEncryptionAvailable: () => false }, shell: any(), globalShortcut: { register: () => true, unregisterAll() {} },
  screen: Object.assign(new EventEmitter(), { getAllDisplays: () => [display], getPrimaryDisplay: () => display, getDisplayMatching: () => display, getDisplayNearestPoint: () => display, getCursorScreenPoint: () => ({ x: 0, y: 0 }) }),
  session: { defaultSession: any() }, desktopCapturer: any(), net: any(), powerMonitor: Object.assign(new EventEmitter(), { isOnBatteryPower: () => false }), systemPreferences: any() };
const fakeBridge = { calls: 0, async getCurrent() { this.calls++; return this.calls < 2 ? { connected: true, playing: false, service: "universal" } : { connected: true, playing: true, track: "LUMEN Smoke", artist: "CI", device: "LUMEN" }; }, stop() {} };
const orig = Module._load;
Module._load = function (req) {
  if (req === "electron") return electron;
  if (req === "electron-updater") return { autoUpdater: Object.assign(new EventEmitter(), { checkForUpdates: async () => {} }) };
  if (req === "./media-bridge") return fakeBridge;
  return orig.apply(this, arguments);
};
Object.defineProperty(process, "platform", { value: "win32" });
require(path.join(REPO, "main.js"));
// keep the hook: main.js loads ./media-bridge lazily
(async () => {
  readyResolve(); await ready; await new Promise((r) => setTimeout(r, 30));
  wins[0].emit("ready-to-show");
  const t0 = Date.now();
  while (!(fs.existsSync(report) && JSON.parse(fs.readFileSync(report, "utf8")).ready) && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 100));
  app.emit("second-instance", {}, ["C:\\LUMEN.exe", "--lumen-mode=pill"], "C:\\");
  while (!quitCalled && Date.now() - t0 < 15000) await new Promise((r) => setTimeout(r, 200));
  const r = JSON.parse(fs.readFileSync(report, "utf8"));
  const ok = (n, c, d) => console.log(`${c ? "PASS" : "FAIL"}  ${n}${c ? "" : "  — " + JSON.stringify(d)}`) || c;
  const res = [
    ok("report: ready + version + taskbar results", r.ready && r.version === "4.1.0" && r.thumbar === true && r.jumpList === true, r),
    ok("second instance recorded with its mode", r.secondInstances.length === 1 && r.secondInstances[0].mode === "pill", r.secondInstances),
    ok("mode switched to pill", r.modeAfter === "pill", r.modeAfter),
    ok("tone window loaded a data: page with Media Session metadata", wins[1] && /^data:text\/html/.test(wins[1].url) && decodeURIComponent(wins[1].url).includes('title: "LUMEN Smoke"') && r.tonePlaying === "playing", { url: wins[1] && wins[1].url.slice(0, 40), tone: r.tonePlaying }),
    ok("media bridge polled; own session seen", r.media.length >= 2 && r.media.some((m) => m.track === "LUMEN Smoke"), r.media),
    ok("done + app.quit()", r.done === true && quitCalled === 1 && wins[1].destroyed, { done: r.done, quitCalled }),
  ];
  console.log(`${res.filter(Boolean).length}/${res.length} smoke-mode checks passed (${Date.now() - t0} ms)`);
  process.exit(res.every(Boolean) ? 0 : 1);
})();
