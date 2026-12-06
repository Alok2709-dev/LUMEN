// Mock of the preload `window.lumen` bridge + a virtual requestAnimationFrame clock.
// Injected with page.addInitScript before LUMEN's scripts run.
(() => {
  const state = {
    settings: {
      spotifyClientId: "", musicService: "universal", mode: "desktop", displayId: "",
      primaryColor: "#ff8a20", secondaryColor: "#ff3b00", gradientStyle: "2colors", glow: 75,
      borderThickness: 3, ambientBlur: 55, cornerRadius: 18, notchStyle: false, audioReactive: true,
      bassSensitivity: 1.2, beatSensitivity: 1.1, smoothing: 0.8, lyricSize: 44, lyricStyle: "reel-3d",
      lyricFont: "syne", wordHighlight: true, estimatedWords: true, lyricOffset: 0, chameleon: false,
      vinylSpin: false, frameRateMode: "auto", clickThrough: false, launchAtLogin: false,
      minimizeToTray: true, screensaverTimeout: 0, isPro: false, connected: false
    },
    media: null, // set by tests: { track, artist, album, progressMs, durationMs, playing, image, device }
    calls: [],
    listeners: {}
  };
  window.__lumenMock = state;
  state.emit = (name, data) => (state.listeners[name] || []).forEach((cb) => cb(data));

  const on = (name) => (cb) => { (state.listeners[name] = state.listeners[name] || []).push(cb); };
  const emit = (name, data) => (state.listeners[name] || []).forEach((cb) => cb(data));
  const log = (name, ...args) => { state.calls.push([name, ...args]); };

  const validators = {
    lyricStyle: (v) => (["reel-3d", "cinematic", "minimal", "constellation"].includes(v) ? v : undefined),
    musicService: (v) => (["spotify", "apple-music", "universal"].includes(v) ? v : undefined),
    frameRateMode: (v) => (v === "battery" ? "battery" : "auto"),
    chameleon: (v) => !!v, vinylSpin: (v) => !!v,
    lyricOffset: (v) => { const n = Number(v); return Number.isFinite(n) ? Math.max(-10, Math.min(10, Math.round(n * 10) / 10)) : undefined; }
  };

  window.lumen = {
    getSettings: async () => ({ ...state.settings }),
    saveSettings: async (patch) => {
      log("saveSettings", patch);
      if (typeof window.__mainSanitizeSettings === "function") {
        // LUMEN 4.1 harness: run the patch through main.js's real settings validator
        const clean = await window.__mainSanitizeSettings(patch);
        state.lastSanitized = clean;
        Object.assign(state.settings, clean);
      } else {
        for (const [k, v] of Object.entries(patch || {})) {
          if (k in validators) { const val = validators[k](v); if (val !== undefined) state.settings[k] = val; }
          else state.settings[k] = v;
        }
      }
      const safe = { ...state.settings };
      setTimeout(() => emit("settings:updated", safe), 0);
      return safe;
    },
    onSettingsUpdated: on("settings:updated"),
    setMode: async (mode) => { log("setMode", mode); state.settings.mode = mode; setTimeout(() => emit("mode:changed", mode), 0); return mode; },
    onModeChanged: on("mode:changed"),
    setClickThrough: async (v) => { log("setClickThrough", v); return v; },
    setIgnoreMouse: async (v) => { log("setIgnoreMouse", v); },
    minimize: () => log("minimize"), close: () => log("close"),
    openExternal: async (u) => log("openExternal", u),
    getDisplays: async () => [{ id: "1", label: "Display 1 (1512x982) [Primary]" }],
    setDisplay: async () => true,
    getAudioSourceId: async () => null,
    connectSpotify: async () => true, disconnectSpotify: async () => true,
    currentSpotify: async () => { log("currentSpotify"); return state.spotify ? { ...state.spotify } : { connected: false, error: "Not Connected" }; },
    playSpotify: async () => { log("playSpotify"); return state.spotifyResult ?? true; },
    pauseSpotify: async () => { log("pauseSpotify"); return state.spotifyResult ?? true; },
    nextSpotify: async () => { log("nextSpotify"); return state.spotifyResult ?? true; },
    prevSpotify: async () => { log("prevSpotify"); return state.spotifyResult ?? true; },
    seekSpotify: async (ms) => { log("seekSpotify", ms); return state.spotifyResult ?? true; },
    shuffleSpotify: async () => state.spotifyResult ?? true, repeatSpotify: async () => state.spotifyResult ?? true,
    currentAppleMusic: async () => (state.appleMusic ? { ...state.appleMusic } : { connected: false, error: "not mac" }),
    controlAppleMusic: async (a, b) => { log("controlAppleMusic", a, b); return true; },
    getPlatform: () => state.platform || "win32",
    currentMedia: async () => {
      log("currentMedia");
      if (!state.media) return { connected: true, service: "universal", playing: false };
      return { connected: true, service: "universal", ...state.media };
    },
    controlMedia: async (a, b) => { log("controlMedia", a, b); return true; },
    fetchArtwork: async (u) => { log("fetchArtwork", u); return state.artworkMap ? state.artworkMap[u] || null : null; },
    getDisplayInfo: async () => state.displayInfo || ({ platform: "darwin", hasNotch: true, menuBarHeight: 37, notchWidth: 200 }),
    getAppInfo: async () => ({ version: "4.0.0", platform: "win32", onBattery: !!state.onBattery }),
    onPowerChanged: on("power:changed"),
    onSpotifyStatus: on("spotify:status"), onToast: on("toast"),
    onSpotifyTogglePlay: on("toggle"), onSpotifyRemoteNext: on("next"), onSpotifyRemotePrev: on("prev"),
    checkForUpdates: async () => ({ available: false, version: "4.0.0" }), installUpdate: async () => { log("installUpdate"); return true; },
    onUpdateStatus: on("updater:status"),
    getLicenseStatus: async () => ({ isPro: !!state.isPro, remainingMs: state.trialMs ?? 300000, hardwareId: "TEST-HWID" }),
    activateLicense: async () => ({ success: false, error: "nope" }),
    onLicenseUpdated: on("license:updated")
  };

  // ---- Virtual rAF clock (manual mode) ----
  if (window.__manualRaf !== false) {
    const queue = [];
    let virtualNow = 1000;
    let manual = false;
    const realRaf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (cb) => {
      if (manual) { queue.push(cb); return queue.length; }
      return realRaf(cb);
    };
    window.__setManualRaf = (v) => {
      manual = v;
      if (v) virtualNow = performance.now() + 50;
      else { const cbs = queue.splice(0, queue.length); cbs.forEach((cb) => realRaf(cb)); }
    };
    window.__rafQueueLen = () => queue.length;
    // Frame intervals in ms, e.g. [8.3, 8.3, 400, 8.3] (one long GC-like frame)
    window.__driveSteps = (steps) => {
      for (const step of steps) {
        virtualNow += step;
        const cbs = queue.splice(0, queue.length);
        for (const cb of cbs) cb(virtualNow);
      }
      return virtualNow;
    };
    window.__drive = (frames, hz) => {
      const step = 1000 / hz;
      for (let i = 0; i < frames; i++) {
        virtualNow += step;
        const cbs = queue.splice(0, queue.length);
        for (const cb of cbs) cb(virtualNow);
      }
      return virtualNow;
    };
  }
})();
