# LUMEN 3.0 — Premium Windows Ambient Music Experience

> A cinematic desktop music companion for Windows 10/11 featuring **Reel 3D Kinetic Lyrics**, **Music-Reactive Screen Perimeter Glow**, **Transparent Fullscreen Overlay (Everywhere Mode)**, and seamless **Spotify Playback Integration**.

Inspired by aesthetic Instagram Reels, LUMEN transforms your entire Windows display into an immersive ambient music sanctuary.

---

## ✨ Features at a Glance

- 🌟 **Reel 3D Kinetic Lyrics Engine**:
  - Golden dynamic typography with stacked 3D dimensional extrusion shadows.
  - Hierarchical word styling (italic golden accents, bold hero words, pill badge words).
  - Genuine LRCLIB synchronized LRC timestamp matching with sub-second active word interpolation.
  - Three distinct visual styles: *Instagram Reel 3D*, *Cinematic Flow*, and *Minimalist Gold*.
- 💡 **Music-Reactive Screen Perimeter Glow**:
  - Real-time system audio analysis via Web Audio API loopback FFT.
  - Bass and kick drum transient detection for dynamic border pulsing.
  - Dual-color gradient neon rim with customizable thickness, glow intensity, blur radius, and corner curve.
  - Smooth procedural harmonic fallback when audio capture is silent or inactive.
- 🪟 **Three Seamless Display Modes**:
  - **DESKTOP MODE**: Standalone music companion with draggable glassmorphic interface, album artwork hero, seek slider, and quick ambient controls.
  - **EVERYWHERE MODE**: Full-screen transparent overlay with floating kinetic lyrics and glowing edge borders. Comes with **Click-Through Mode** (`Ctrl + Alt + C`) so mouse clicks pass directly through to Chrome, VS Code, or games!
  - **AMBIENT LOCK SCREEN**: Pitch-black fullscreen music screensaver with real-time clock (`Sun Oct 25 12:39`), amber edge neon, and floating golden lyrics.
- 🎵 **Spotify OAuth & Full Playback Integration**:
  - Secure PKCE Authorization Code flow on `http://127.0.0.1:43821/callback`.
  - Token encryption via Windows `safeStorage`.
  - Full remote controls: Play, Pause, Previous, Next, Seek slider, Shuffle, and Repeat.
  - Smooth 60 FPS local clock interpolation between Spotify API polls.
- 🖥️ **Multi-Monitor Display Routing**:
  - Route the ambient overlay to any connected monitor directly from Settings.
- ⌨️ **Global Keyboard Shortcuts**:
  - `Ctrl + Alt + L`: Show / Hide LUMEN
  - `Ctrl + Alt + M`: Cycle Display Modes (Desktop ➔ Everywhere ➔ Ambient Lock)
  - `Ctrl + Alt + C`: Toggle Click-Through Mode (on/off)
  - `Ctrl + Alt + K`: Enter Ambient Lock Screen
  - `Ctrl + Alt + Space`: Play / Pause Spotify
  - `Ctrl + Alt + →`: Next Track
  - `Ctrl + Alt + ←`: Previous Track

---

## 🚀 Beginner Quick-Start Guide (VS Code)

### Step 1: Open the Project in VS Code
1. Launch **Visual Studio Code**.
2. Click **File** ➔ **Open Folder...** (or press `Ctrl + K, Ctrl + O`).
3. Select the `LUMEN` folder.

### Step 2: Open the Integrated Terminal
- Press ``Ctrl + ` `` (backtick) or go to **Terminal** ➔ **New Terminal**.

### Step 3: Run the Application
In the terminal, run:
```powershell
npm start
```
LUMEN will start immediately with the signature demo track and full visual experience!

---

## 🟢 Spotify Developer Setup (One-Time)

To connect your own Spotify account:

1. Open your browser and visit: **[Spotify Developer Dashboard](https://developer.spotify.com/dashboard)**
2. Sign in with your Spotify account and click **Create App**.
3. Fill in the basic app details:
   - **App Name**: `LUMEN`
   - **App Description**: `Windows Desktop Ambient Music Companion`
   - **Redirect URIs**: (Click **Add** and enter this exact URL):
     ```
     http://127.0.0.1:43821/callback
     ```
   - Which API/SDKs are you planning to use? Select **Web API**.
4. Check the Terms of Service box and click **Save**.
5. In your Spotify app page, click **Settings** and copy your **Client ID** (a 32-character string).
6. In LUMEN:
   - Open Settings (gear icon `⚙` or press `Ctrl + Alt + M` to Desktop mode).
   - Click the **Spotify** tab.
   - Paste your **Client ID** into the box.
   - Click **Connect Spotify**.
7. Your default browser will open asking you to approve the connection. Once approved, the tab will show **LUMEN Connected ✓** and your live Spotify playback and lyrics will sync in real time!

---

## 📦 How to Build the Windows Installer (`.exe`)

To generate an official standalone Windows NSIS installer that can be shared or installed on any Windows 10/11 computer:

In the VS Code terminal, run:
```powershell
npm run dist
```
Once the build completes, your installer will be in the `release/` folder:
```
release/LUMEN-3.0-Setup-3.0.0.exe
```

---

## 🔒 Windows Lock Screen Technical Note

Windows strictly isolates the secure Windows login screen (**Winlogon / LogonUI**) in Session 0 / Secure Desktop for Windows credential protection. Standard desktop applications (including Electron, Win32, and UWP) cannot paint over the system password screen for OS security reasons.

To deliver the exact dark ambient aesthetic from the Instagram Reel, LUMEN provides its own dedicated **Ambient Music Lock Screen** (`Ctrl + Alt + K`):
- Pure pitch-black canvas (`#050507`).
- Live system clock & date in sleek gold/cream typography (`Sun Oct 25 12:39`).
- Signature 3D kinetic golden lyrics floating in the center.
- Glowing amber perimeter neon reacting to the music.
- Pressing `Esc` or clicking anywhere returns seamlessly to your desktop!

---

## 🛠️ Project Structure

```
LUMEN/
├── main.js             # Electron main process (Window management, IPC, Spotify OAuth & API, Shortcuts, Tray)
├── preload.js          # Secure Context Bridge exposing typed lumen API to renderer
├── package.json        # Dependencies & electron-builder installer configuration
├── README.md           # Documentation & beginner guide
└── src/
    ├── index.html      # HTML structure (Perimeter glow, titlebar, lyrics engine, HUD, settings drawer)
    ├── renderer.js     # Renderer engine (Web Audio loopback FFT, 3D kinetic typography, Spotify controller)
    ├── style.css       # Cinema-grade dark theme, 3D golden typography, glowing neon borders
    └── art.svg         # High-resolution vector artwork fallback
```

---

## 📄 License
MIT License. Built for music enthusiasts. Not affiliated with Spotify AB or LRCLIB.
