/* ==========================================================================
   LUMEN by Alok Shukla - Windows taskbar integration

   1. Thumbnail toolbar: ⏮ ⏯ ⏭ buttons under the taskbar preview that appears
      when the pointer rests on LUMEN's taskbar button.
   2. Jump list: right-clicking LUMEN on the taskbar (or in Start) offers
      Everywhere, Dynamic Pill and Ambient Lock. Each entry starts LUMEN.exe
      with --lumen-mode=<mode>. The running copy receives that through
      app's "second-instance" event (main.js holds the single-instance lock).

   Everything here is a no-op on macOS and Linux.
   ========================================================================== */

"use strict";

const path = require("path");

const MODE_ARG = "--lumen-mode=";

const JUMP_TASKS = [
  { mode: "everywhere", title: "Everywhere", description: "Show lyrics over every app" },
  { mode: "pill", title: "Dynamic Pill", description: "Show the Dynamic Pill at the top of the screen" },
  { mode: "ambient-lock", title: "Ambient Lock", description: "Full-screen ambient lyrics" }
];

// Finds --lumen-mode=<mode> in a command line. Returns the mode, or null when the
// argument is missing or names a mode LUMEN does not have.
function parseModeArg(argv, validModes) {
  if (!Array.isArray(argv)) return null;
  for (const arg of argv) {
    if (typeof arg !== "string" || !arg.startsWith(MODE_ARG)) continue;
    const mode = arg.slice(MODE_ARG.length).trim().toLowerCase();
    return Array.isArray(validModes) && validModes.includes(mode) ? mode : null;
  }
  return null;
}

// Jump list entries. Unpackaged (npm start) runs need the app folder before the
// argument, because process.execPath is electron.exe there.
function buildJumpTasks({ execPath, appPath, isPackaged }) {
  const prefix = isPackaged || !appPath ? "" : `"${appPath}" `;
  return JUMP_TASKS.map(({ mode, title, description }) => ({
    program: execPath,
    arguments: `${prefix}${MODE_ARG}${mode}`,
    iconPath: execPath,
    iconIndex: 0,
    title,
    description
  }));
}

function createWinTaskbar({ app, nativeImage, assetsDir, send, platform = process.platform }) {
  const enabled = platform === "win32";
  const icons = {};
  let playing = false;
  let window = null;

  function icon(name) {
    if (!icons[name]) {
      // createFromPath also picks up thumb-<name>@2x.png on high-DPI screens
      icons[name] = nativeImage.createFromPath(path.join(assetsDir, `thumb-${name}.png`));
    }
    return icons[name];
  }

  function buttons() {
    return [
      { tooltip: "Previous", icon: icon("prev"), click: () => send("spotify:remote-prev") },
      playing
        ? { tooltip: "Pause", icon: icon("pause"), click: () => send("spotify:toggle-play") }
        : { tooltip: "Play", icon: icon("play"), click: () => send("spotify:toggle-play") },
      { tooltip: "Next", icon: icon("next"), click: () => send("spotify:remote-next") }
    ];
  }

  function refresh() {
    if (!enabled || !window || window.isDestroyed()) return false;
    try {
      return window.setThumbarButtons(buttons());
    } catch (err) {
      console.warn("Taskbar buttons notice:", err.message);
      return false;
    }
  }

  return {
    // Call once the window exists. Electron re-adds the buttons by itself when
    // Windows recreates the taskbar button (Explorer restart, skipTaskbar toggles).
    attach(browserWindow) {
      window = browserWindow;
      return refresh();
    },

    setPlaying(value) {
      const next = !!value;
      if (next === playing) return false;
      playing = next;
      return refresh();
    },

    installJumpList() {
      if (!enabled) return false;
      try {
        return app.setUserTasks(buildJumpTasks({
          execPath: process.execPath,
          appPath: app.getAppPath(),
          isPackaged: app.isPackaged
        }));
      } catch (err) {
        console.warn("Jump list notice:", err.message);
        return false;
      }
    },

    get playing() {
      return playing;
    }
  };
}

module.exports = { createWinTaskbar, parseModeArg, buildJumpTasks, MODE_ARG, JUMP_TASKS };
