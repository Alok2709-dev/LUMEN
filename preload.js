const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("lumen", {
  // Settings & Configuration
  getSettings: () => ipcRenderer.invoke("settings:get"),
  saveSettings: (patch) => ipcRenderer.invoke("settings:save", patch),
  onSettingsUpdated: (callback) => ipcRenderer.on("settings:updated", (_e, data) => callback(data)),

  // Window & Display Controls
  setMode: (mode) => ipcRenderer.invoke("window:set-mode", mode),
  onModeChanged: (callback) => ipcRenderer.on("mode:changed", (_e, mode) => callback(mode)),
  setClickThrough: (enabled) => ipcRenderer.invoke("window:set-click-through", enabled),
  setIgnoreMouse: (ignore) => ipcRenderer.invoke("window:set-ignore-mouse", ignore),
  minimize: () => ipcRenderer.send("window:minimize"),
  close: () => ipcRenderer.send("window:close"),
  openExternal: (url) => ipcRenderer.invoke("window:open-external", url),
  getDisplays: () => ipcRenderer.invoke("displays:get"),
  setDisplay: (displayId) => ipcRenderer.invoke("displays:set", displayId),

  // Audio Analysis
  getAudioSourceId: () => ipcRenderer.invoke("audio:get-source-id"),

  // Spotify Auth & Playback Controls
  connectSpotify: () => ipcRenderer.invoke("spotify:connect"),
  disconnectSpotify: () => ipcRenderer.invoke("spotify:disconnect"),
  currentSpotify: () => ipcRenderer.invoke("spotify:current"),
  playSpotify: () => ipcRenderer.invoke("spotify:play"),
  pauseSpotify: () => ipcRenderer.invoke("spotify:pause"),
  nextSpotify: () => ipcRenderer.invoke("spotify:next"),
  prevSpotify: () => ipcRenderer.invoke("spotify:previous"),
  seekSpotify: (ms) => ipcRenderer.invoke("spotify:seek", ms),
  shuffleSpotify: (state) => ipcRenderer.invoke("spotify:shuffle", state),
  repeatSpotify: (state) => ipcRenderer.invoke("spotify:repeat", state),

  // Apple Music Integration (Native macOS & Universal)
  currentAppleMusic: () => ipcRenderer.invoke("applemusic:current"),
  controlAppleMusic: (action, arg) => ipcRenderer.invoke("applemusic:control", action, arg),
  getPlatform: () => process.platform,

  // LUMEN 4.0: Universal System Media (Windows SMTC / macOS fallback) — no Client ID needed
  currentMedia: () => ipcRenderer.invoke("media:current"),
  controlMedia: (action, arg) => ipcRenderer.invoke("media:control", action, arg),

  // LUMEN 4.0: Chameleon artwork proxy, Dynamic Pill display info, app info
  fetchArtwork: (url) => ipcRenderer.invoke("art:fetch", url),
  getDisplayInfo: () => ipcRenderer.invoke("display:info"),
  getAppInfo: () => ipcRenderer.invoke("app:info"),

  // LUMEN 4.1: battery-aware refresh rate ({ onBattery })
  onPowerChanged: (callback) => ipcRenderer.on("power:changed", (_e, data) => callback(data)),

  // Events & Shortcuts
  onSpotifyStatus: (callback) => ipcRenderer.on("spotify:status", (_e, data) => callback(data)),
  onToast: (callback) => ipcRenderer.on("toast", (_e, msg) => callback(msg)),
  onSpotifyTogglePlay: (callback) => ipcRenderer.on("spotify:toggle-play", () => callback()),
  onSpotifyRemoteNext: (callback) => ipcRenderer.on("spotify:remote-next", () => callback()),
  onSpotifyRemotePrev: (callback) => ipcRenderer.on("spotify:remote-prev", () => callback()),
  // Play / pause state for the Windows taskbar thumbnail buttons
  setPlaybackState: (state) => ipcRenderer.send("playback:state", state),

  // Auto-Updater API
  checkForUpdates: () => ipcRenderer.invoke("updater:check"),
  installUpdate: () => ipcRenderer.invoke("updater:install"),
  onUpdateStatus: (callback) => ipcRenderer.on("updater:status", (_e, data) => callback(data)),

  // Licensing & 5-Minute Pro Trial API
  getLicenseStatus: () => ipcRenderer.invoke("license:status"),
  activateLicense: (key) => ipcRenderer.invoke("license:activate", key),
  onLicenseUpdated: (callback) => ipcRenderer.on("license:updated", (_e, data) => callback(data)),

  // LUMEN 4.2 — Search & Play (PRO): Ctrl/⌘+K palette (main.js builds every URL and request)
  searchSpotify: (req) => ipcRenderer.invoke("search:spotify", req),
  searchSpotifyPlay: (req) => ipcRenderer.invoke("search:spotify-play", req),
  searchAppleMusic: (req) => ipcRenderer.invoke("search:apple-music", req),
  searchAppleMusicPlay: (req) => ipcRenderer.invoke("search:apple-music-play", req),
  searchHandoff: (req) => ipcRenderer.invoke("search:handoff", req),
  onSearchOpen: (callback) => ipcRenderer.on("search:open", () => callback()),
  // LUMEN 4.2 — Lyric card: the PNG (a data:image/png URL) is validated in main
  copyLyricCard: (dataUrl) => ipcRenderer.invoke("card:copy", dataUrl),
  saveLyricCard: (dataUrl, title) => ipcRenderer.invoke("card:save", dataUrl, title),
  // LUMEN 4.2 — Sleep timer: the tray sets it ("off" | "15".."60" | "end-of-song" | "tick"),
  // the renderer reports its state back so the tray stays in sync
  onSleepTimerCommand: (callback) => ipcRenderer.on("sleep:command", (_e, command) => callback(command)),
  reportSleepTimer: (state) => ipcRenderer.send("sleep:state", state),
  // LUMEN 4.3: the timer paused the music (or nothing played): main stops karaoke too
  reportSleepTimerFired: () => ipcRenderer.send("sleep:fired"),

  // LUMEN 4.3 — Karaoke (Lite, macOS 14.2+): main maps the music service to the app and
  // owns the native helper; state = { supported, running, starting, waiting, vocal, latencyMs, app, error }
  karaokeStatus: () => ipcRenderer.invoke("karaoke:status"),
  karaokeStart: (req) => ipcRenderer.invoke("karaoke:start", req),
  karaokeStop: () => ipcRenderer.invoke("karaoke:stop"),
  karaokeSetVocal: (value) => ipcRenderer.invoke("karaoke:set-vocal", value),
  karaokeOpenPrivacySettings: () => ipcRenderer.invoke("karaoke:open-privacy-settings"),
  onKaraokeState: (callback) => ipcRenderer.on("karaoke:state", (_e, state) => callback(state))
});
