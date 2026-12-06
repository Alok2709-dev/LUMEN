// Loads LUMEN's real main.js in plain Node with a stubbed `electron` and
// `electron-updater`, so its IPC handlers and pure helpers can be unit-tested.
"use strict";
const Module = require("module");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { EventEmitter } = require("events");

function loadMain(repo, opts = {}) {
  const userData = opts.userData || fs.mkdtempSync(path.join(os.tmpdir(), "lumen-main-"));
  const handlers = new Map();
  const noop = () => {};
  const powerMonitor = Object.assign(new EventEmitter(), {
    _battery: !!opts.onBattery,
    isOnBatteryPower() { return this._battery; }
  });
  const app = {
    getPath: () => userData,
    getVersion: () => "4.1.0",
    whenReady: () => new Promise(() => {}), // never "ready": no windows, tray or shortcuts
    on: noop,
    isPackaged: false,
    setLoginItemSettings: noop,
    quit: noop,
    getLocaleCountryCode: () => "US",
    requestSingleInstanceLock: () => true,
    setUserTasks: () => true,
    getAppPath: () => repo
  };
  const electron = {
    app,
    BrowserWindow: function BrowserWindow() {},
    ipcMain: { handle: (name, fn) => handlers.set(name, fn), on: (name, fn) => handlers.set(name, fn) },
    Tray: function Tray() {},
    Menu: { buildFromTemplate: () => ({}) },
    nativeImage: { createFromBuffer: () => ({}) },
    safeStorage: { isEncryptionAvailable: () => false },
    shell: { openExternal: async () => {} },
    globalShortcut: { register: noop, unregisterAll: noop },
    screen: { getAllDisplays: () => [], getPrimaryDisplay: () => ({}), on: noop },
    session: {},
    desktopCapturer: {},
    net: {},
    powerMonitor
  };
  const updater = { autoUpdater: { on: noop, checkForUpdates: async () => ({}), quitAndInstall: noop } };
  const file = path.join(repo, "main.js");
  const origLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === "electron") return electron;
    if (request === "electron-updater") return updater;
    return origLoad.call(this, request, parent, isMain);
  };
  let mod;
  try {
    delete require.cache[require.resolve(file)];
    mod = require(file);
  } finally {
    Module._load = origLoad;
  }
  const invoke = (name, ...args) => {
    const fn = handlers.get(name);
    if (!fn) throw new Error(`no IPC handler ${name}`);
    return fn({}, ...args);
  };
  return { mod, internals: mod && mod._internals, handlers, invoke, powerMonitor, userData };
}

module.exports = { loadMain };
