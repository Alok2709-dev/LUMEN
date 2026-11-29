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
  desktopCapturer
} = require("electron");
const { autoUpdater } = require("electron-updater");
const path = require("path");
const fs = require("fs");
const http = require("http");
const crypto = require("crypto");

let win = null;
let tray = null;
let authServer = null;
let desktopBounds = { width: 1180, height: 740, x: undefined, y: undefined };

const STORE = path.join(app.getPath("userData"), "lumen-settings.json");

let settings = {
  spotifyClientId: "",
  mode: "desktop", // "desktop" | "everywhere" | "ambient-lock"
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
  lyricStyle: "reel-3d", // "reel-3d" | "cinematic" | "minimal"
  lyricFont: "syne", // "syne" | "manrope" | "serif"
  wordHighlight: true,
  estimatedWords: true,
  clickThrough: false,
  launchAtLogin: false,
  minimizeToTray: true,
  screensaverTimeout: 0,
  accessToken: "",
  refreshToken: "",
  tokenExpiresAt: 0
};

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
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    show: false,
    resizable: true,
    hasShadow: false,
    skipTaskbar: false,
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

  win.on("closed", () => {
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
  } else {
    // Desktop mode
    win.setAlwaysOnTop(false);
    win.setVisibleOnAllWorkspaces(false);
    win.setIgnoreMouseEvents(false);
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

function setMode(mode) {
  settings.mode = mode;
  applyModeToWindow(mode);
  saveSettings();
  return mode;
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
    const modes = ["desktop", "everywhere", "ambient-lock"];
    const nextIdx = (modes.indexOf(settings.mode) + 1) % modes.length;
    setMode(modes[nextIdx]);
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
}

function createTrayIcon() {
  // Generate a clean 16x16 / 32x32 amber neon dot icon
  const size = 32;
  const canvas = `
    <svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" xmlns="http://www.w3.org/2000/svg">
      <circle cx="${size/2}" cy="${size/2}" r="12" fill="#ff8a20" filter="drop-shadow(0 0 4px #ff5100)"/>
      <circle cx="${size/2}" cy="${size/2}" r="6" fill="#fff8f0"/>
    </svg>
  `;
  return nativeImage.createFromBuffer(Buffer.from(canvas));
}

function createTray() {
  try {
    const icon = createTrayIcon();
    tray = new Tray(icon);
    tray.setToolTip("LUMEN 3.0 — Ambient Music Experience");

    const contextMenu = Menu.buildFromTemplate([
      {
        label: "LUMEN 3.0",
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
        label: "Desktop Mode",
        type: "radio",
        checked: settings.mode === "desktop",
        click: () => setMode("desktop")
      },
      {
        label: "Everywhere Overlay",
        type: "radio",
        checked: settings.mode === "everywhere",
        click: () => setMode("everywhere")
      },
      {
        label: "Ambient Lock Screen",
        type: "radio",
        checked: settings.mode === "ambient-lock",
        click: () => setMode("ambient-lock")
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
      {
        label: "Quit LUMEN",
        click: () => app.quit()
      }
    ]);

    tray.setContextMenu(contextMenu);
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

// ----------------------------------------------------
// IPC HANDLERS: Settings, Window, Display, Shortcuts
// ----------------------------------------------------

ipcMain.handle("settings:get", () => getSafeSettings());

ipcMain.handle("settings:save", (_e, patch) => {
  const allowed = [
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

  let displayChanged = false;
  if ("displayId" in patch && patch.displayId !== settings.displayId) {
    displayChanged = true;
  }

  for (const key of allowed) {
    if (key in patch) settings[key] = patch[key];
  }

  if ("launchAtLogin" in patch) {
    try {
      app.setLoginItemSettings({ openAtLogin: !!patch.launchAtLogin });
    } catch {}
  }

  if ("clickThrough" in patch && settings.mode === "everywhere" && win) {
    win.setIgnoreMouseEvents(!!patch.clickThrough, { forward: true });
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

// Used when hovering over UI elements in everywhere mode
ipcMain.handle("window:set-ignore-mouse", (_e, ignore) => {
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
    const body = await response.json();
    if (!response.ok) {
      throw new Error(body.error_description || "Spotify token refresh failed");
    }
    settings.accessToken = body.access_token;
    settings.tokenExpiresAt = Date.now() + body.expires_in * 1000;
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
      const body = await response.json();
      if (!response.ok) throw new Error(body.error_description || body.error || "Token exchange failed");

      settings.accessToken = body.access_token;
      settings.refreshToken = body.refresh_token || settings.refreshToken;
      settings.tokenExpiresAt = Date.now() + body.expires_in * 1000;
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
      res.end(`<h2>LUMEN authorization error: ${e.message}</h2>`);
      if (win) win.webContents.send("spotify:status", { connected: false, error: e.message });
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
  saveSettings();
  return true;
});

ipcMain.handle("spotify:current", async () => {
  const token = await spotifyToken();
  if (!token) return { connected: false, error: "Not connected to Spotify" };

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
      const body = await response.json().catch(() => ({}));
      throw new Error(body.error?.message || `Spotify returned ${response.status}`);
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

// Spotify Playback Control IPCs
async function spotifyPlayerAction(endpoint, method = "POST", bodyData = null) {
  const token = await spotifyToken();
  if (!token) throw new Error("Spotify not connected");

  const opts = {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    }
  };
  if (bodyData) opts.body = JSON.stringify(bodyData);

  const res = await fetch(`https://api.spotify.com/v1/me/player/${endpoint}`, opts);
  if (res.status === 204 || res.status === 200) return true;
  if (res.status === 403 || res.status === 404) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error?.message || "Playback command unavailable. Active Spotify Premium player required.");
  }
  return true;
}

ipcMain.handle("spotify:play", async () => spotifyPlayerAction("play", "PUT"));
ipcMain.handle("spotify:pause", async () => spotifyPlayerAction("pause", "PUT"));
ipcMain.handle("spotify:next", async () => spotifyPlayerAction("next", "POST"));
ipcMain.handle("spotify:previous", async () => spotifyPlayerAction("previous", "POST"));
ipcMain.handle("spotify:seek", async (_e, positionMs) => spotifyPlayerAction(`seek?position_ms=${Math.round(positionMs)}`, "PUT"));
ipcMain.handle("spotify:shuffle", async (_e, state) => spotifyPlayerAction(`shuffle?state=${!!state}`, "PUT"));
ipcMain.handle("spotify:repeat", async (_e, state) => spotifyPlayerAction(`repeat?state=${state}`, "PUT")); // "track" | "context" | "off"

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

ipcMain.handle("updater:check", async () => {
  if (app.isPackaged) {
    try {
      const res = await autoUpdater.checkForUpdates();
      return { ok: true, version: res?.updateInfo?.version };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  } else {
    return { ok: true, dev: true, message: "Auto-updater runs in packaged release builds." };
  }
});

ipcMain.handle("updater:install", () => {
  autoUpdater.quitAndInstall();
});

// ----------------------------------------------------
// APP LIFECYCLE
// ----------------------------------------------------

app.whenReady().then(() => {
  loadSettings();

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

  createWindow();
  createTray();
  registerShortcuts();

  // Check for updates automatically in production
  if (app.isPackaged) {
    setTimeout(() => {
      autoUpdater.checkForUpdates().catch(e => console.log("Update check:", e.message));
    }, 6000);

    // Periodically check every 2 hours
    setInterval(() => {
      autoUpdater.checkForUpdates().catch(e => console.log("Periodic update check:", e.message));
    }, 2 * 60 * 60 * 1000);
  }
});

app.on("will-quit", () => {
  globalShortcut.unregisterAll();
  if (authServer) {
    try { authServer.close(); } catch {}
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
