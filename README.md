# LUMEN 4.3 by Alok Shukla — "Sing-Along" Edition

> A cinematic desktop music companion for Windows 10/11 and macOS featuring **Reel 3D Kinetic Lyrics**, the new **Cosmic Constellation** lyrics theme, **Chameleon album-art glow**, a **Dynamic Pill** around the MacBook notch, **Music-Reactive Screen Perimeter Glow**, **Transparent Fullscreen Overlay (Everywhere Mode)**, and **Spotify, Apple Music & zero-setup System Media** playback sync.

Inspired by aesthetic Instagram Reels, LUMEN transforms your entire display into an immersive ambient music sanctuary.

---

## 🆕 What's New in 4.3

### 🎤 Karaoke (Lite, macOS 14.2+)

Sing over the song you are already playing. Click the 🎤 button in the player controls (or in the Everywhere HUD), or press `V`, then turn **Karaoke** on.

- LUMEN takes the audio of **Spotify**, **Apple Music**, or the app *System Media* is following, mutes that app's own output and plays a version with the centre of the stereo mix (where the lead vocal usually sits) removed. Bass is kept.
- The **Vocals** slider goes from 100% (the original song) to 0% (no centre vocals). LUMEN remembers where you leave it. Karaoke itself always starts off.
- The popover shows the app it is listening to and the extra audio delay (usually a few tens of ms; Bluetooth headphones add more).
- The first time, macOS asks to let LUMEN record system audio. If you said no, the popover has a button that opens **System Settings ➔ Privacy & Security ➔ Screen & System Audio Recording**. Turn LUMEN on there, then quit and reopen LUMEN.
- Stopping karaoke, changing the music service, closing LUMEN's window or quitting LUMEN gives the app its own sound back right away. When the sleep timer pauses the music, karaoke turns off too. The audio never leaves your Mac.

**Honest limits**
- **Mac only, macOS 14.2 or newer.** The button does not appear on Windows or older macOS.
- This is simple centre cancellation, not AI vocal separation. How well it works **varies a lot from song to song**: vocal reverb, backing vocals and doubled vocals often stay, and centred instruments (kick, snare, lead guitar) get quieter too.
- **Old mono recordings** (and mono mixes in general) can go almost **silent**, because everything in them is "centre". Slide Vocals back up for those songs.
- Protected streams may not be captured. LUMEN then stops karaoke and says so.

## 🆕 What's New in 4.2

- 🔎 **Search & Play** (LUMEN Pro, press `Ctrl/⌘ + K`): type a song, artist or a line you remember and play it.
  - **Spotify Premium (connected):** results play right away, or are added to the queue.
  - **Apple Music on macOS:** searches your library and plays from it.
  - **Everyone else, including free Spotify:** LUMEN finds the song on LRCLIB and opens it in the app you choose (Spotify, Apple Music or YouTube Music). It tells you honestly when LUMEN can't follow that app and offers *Use System Media*, so the lyrics still sync.
  - **Search from anywhere:** an optional system-wide `Ctrl/⌘ + Alt + F` shortcut, off by default.
- 🇮🇳 **Hinglish lyrics** (Settings ➔ Lyrics ➔ Hindi lyrics): show Hindi (Devanagari) lyrics as *Original*, *Hinglish* (romanized, e.g. "Tum hi ho") or *Both*. Word timing and tap-to-seek work the same in every style.
- 🖼️ **Lyric cards**: right-click the current lyric line, or press `C`, to copy or save a 1080 × 1350 image of it. The line is set in your lyric style's font over a blurred backdrop of the album art, with the song and artist. Hindi and Hinglish lines are supported.
- 🌙 **Sleep timer** (Settings ➔ Music Service, or the tray menu): 15, 30, 45 or 60 minutes, or *End of this song*. LUMEN gently pauses the music and dims the lights. It never changes your volume, and any manual play or pause cancels it.

## ✨ What's New in 4.1

- 🎨 **Five new lyric themes** (Settings ➔ Lyrics): each one draws its own animated scene behind the lyrics, follows your colors (and Chameleon album colors), stays light in Everywhere mode and goes calm and still with reduced motion.
  - 🌸 **Sakura Bloom**: cherry blossoms drift through a spring night while every sung word blooms in soft blush light.
  - 🌌 **Aurora Veil**: northern lights fold and ripple over a quiet arctic night while airy type breathes in their glow.
  - ✨ **Firefly Meadow**: fireflies wander a summer meadow and gather like lanterns around every word.
  - 🫧 **Bubble Pop**: pastel soap bubbles drift up and softly pop on every sung word, with bouncy rounded lyrics.
  - 🌧️ **Rainy Window**: a cozy night city through a rainy window, with soft bokeh, sliding drops and lyrics wiped clear on fogged glass.
- ☀️ **New app icon**: the *Sound Sun*, a warm sun whose rays are sound bars. It appears in the Dock, the taskbar, the installer and the menu bar / system tray (where the old tray icon could show up blank).
- 👆 **Tap a lyric line to jump there**: click the previous or next line to seek straight to it, with Spotify, Apple Music and System Media.
- 🎚️ **Per-song sync memory**: a sync correction made with the SYNC buttons, the pill or the `[` / `]` keys is remembered for that song and comes back the next time it plays. The "All songs" offset (for Bluetooth delay) is kept separately.
- 🟢 **Clear Spotify 2026 messages**: since February 2026 Spotify only lets Premium accounts use a personal Client ID. When Spotify refuses, LUMEN now says why and offers *Use System Media (no setup)* in one click.
- 🔋 **Battery-aware frame rate**: with Refresh Rate on *Auto*, LUMEN runs at 60 FPS on battery and returns to your display's full refresh rate when plugged in. If frames start dropping, effects scale down on their own.
- 💊 **Notch-native Dynamic Pill on MacBooks**: LUMEN measures the real notch and turns the pill into a true-black island around it, with artwork and EQ on either side of the camera, a short pop on every song change and a two-finger swipe for next / previous.
- 🪟 **Windows taskbar controls**: Previous / Play-Pause / Next buttons on LUMEN's taskbar thumbnail, and a jump list (right-click the taskbar icon) to open straight into Everywhere, Dynamic Pill or Ambient Lock.
- 🍎 **One Mac app for Intel and Apple Silicon** (universal build).

## 🆕 What's New in 4.0

- 🌌 **Constellation Lyrics Style** (Settings ➔ Lyrics): luminous floating cosmic typography over a GPU-accelerated starfield. Stars drift, twinkle with the bass, burst gently on the beat, and draw constellation lines to the word being sung.
- 🚀 **True 120 FPS ProMotion Engine**: the animation loop is now frame-rate independent (`performance.now()` delta time), so 60/120/144/240Hz displays all run at their native refresh rate without speeding up lyrics. The lyric DOM is only rebuilt when the line or active word changes; the seek bar, glow, starfield and pill EQ run on GPU transforms/canvas. Settings ➔ System ➔ **Refresh Rate / Performance** offers *Auto / ProMotion 120+ FPS* or *60 FPS Battery Saver* (applies instantly).
- 🦎 **Chameleon Mode** (Settings ➔ Lighting ➔ *Auto-Match Album Art*): samples the current artwork's two most vibrant colors and smoothly morphs the edge glow, radial aura, constellation stars and lyric accents on every song change.
- 🎧 **Zero-Setup Universal System Media** (Settings ➔ Music Service ➔ *System Media*): no Spotify Client ID needed. On Windows, LUMEN reads the system media controls (SMTC) through a small background PowerShell/WinRT helper, covering Spotify, Apple Music, YouTube Music, Chrome, Edge and more. On macOS it follows Spotify and Music.app automatically.
- 💊 **Dynamic Pill Mode** (`Ctrl + Alt + P`): a compact island that hugs the MacBook notch (top-center on Windows) with spinning mini art, live EQ bars and a scrolling lyric line. Hover to expand for playback controls and sync offset.
- 💿 **Vinyl Spin** artwork toggle and **Lyrics Sync Offset** (−0.5s / +0.5s) in the player, in Settings ➔ Lyrics, and with the `[` / `]` keys.
- 🎨 Three new theme presets: *Nebula Drift*, *Stardust Ice* and *Midnight Rose*.
- 🍎 **Apple Music album covers on macOS**: the cover of the song playing in Music.app now shows up (embedded artwork for library songs, Apple Music catalog artwork for streamed songs).
- ⬆️ **One-click in-app updates on Windows and macOS**: LUMEN downloads new versions in the background and installs them when you click *Restart & Install* (or the next time you quit). No re-downloading the installer or DMG. On macOS this needs LUMEN to live in your Applications folder.

---

## ✨ Features at a Glance

- 🌟 **Reel 3D Kinetic Lyrics Engine**:
  - Golden dynamic typography with stacked 3D dimensional extrusion shadows.
  - Hierarchical word styling (italic golden accents, bold hero words, pill badge words).
  - Genuine LRCLIB synchronized LRC timestamp matching with sub-second active word interpolation.
  - Four distinct visual styles: *Instagram Reel 3D*, *Cinematic Flow*, *Minimalist Gold* and *Constellation*.
- 💡 **Music-Reactive Screen Perimeter Glow**:
  - Real-time system audio analysis via Web Audio API loopback FFT.
  - Bass and kick drum transient detection for dynamic border pulsing.
  - Dual-color gradient neon rim with customizable thickness, glow intensity, blur radius, and corner curve.
  - Smooth procedural harmonic fallback when audio capture is silent or inactive.
- 🪟 **Four Seamless Display Modes**:
  - **DYNAMIC PILL** (new in 4.0): compact notch / top-center mini player (`Ctrl + Alt + P`).
  - **DESKTOP MODE**: Standalone music companion with draggable glassmorphic interface, album artwork hero, seek slider, and quick ambient controls.
  - **EVERYWHERE MODE**: Full-screen transparent overlay with floating kinetic lyrics and glowing edge borders. Comes with **Click-Through Mode** (`Ctrl + Alt + C`) so mouse clicks pass directly through to Chrome, VS Code, or games!
  - **AMBIENT LOCK SCREEN**: Pitch-black fullscreen music screensaver with real-time clock (`Sun Oct 25 12:39`), amber edge neon, and floating golden lyrics.
- 🎵 **Spotify OAuth & Full Playback Integration**:
  - Secure PKCE Authorization Code flow on `http://127.0.0.1:43821/callback`.
  - Token encryption via Windows `safeStorage`.
  - Full remote controls: Play, Pause, Previous, Next, Seek slider, Shuffle, and Repeat.
  - Smooth native-refresh-rate (60–240 FPS) local clock interpolation between Spotify API polls.
- 🖥️ **Multi-Monitor Display Routing**:
  - Route the ambient overlay to any connected monitor directly from Settings.
- ⌨️ **Global Keyboard Shortcuts**:
  - `Ctrl + Alt + L`: Show / Hide LUMEN
  - `Ctrl + Alt + M`: Cycle Display Modes (Desktop ➔ Everywhere ➔ Ambient Lock ➔ Dynamic Pill)
  - `Ctrl + Alt + C`: Toggle Click-Through Mode (on/off)
  - `Ctrl + Alt + K`: Enter Ambient Lock Screen
  - `Ctrl + Alt + P`: Toggle Dynamic Pill
  - `Ctrl + Alt + Space`: Play / Pause Music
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
release/LUMEN-Setup-4.0.1.exe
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
├── main.js             # Electron main process (Window modes incl. Dynamic Pill, IPC, Spotify OAuth & API, Shortcuts, Tray, Auto-update)
├── media-bridge.js     # Universal System Media: Windows SMTC PowerShell/WinRT helper + macOS AppleScript fallback
├── mac-artwork.js      # Apple Music album covers on macOS (embedded artwork + Apple Music catalog)
├── mac-updater.js      # macOS in-place updater (download, verify, swap LUMEN.app, relaunch)
├── mac-notch.js        # Measures the real MacBook notch so the Dynamic Pill wraps around it
├── win-taskbar.js      # Windows taskbar thumbnail buttons (Previous / Play-Pause / Next) and jump list
├── search-service.js   # 4.2 Search & Play: Spotify / Apple Music search + play, safe hand-off URLs
├── lyric-card-main.js  # 4.2 Lyric cards: validated copy to clipboard / save dialog
├── mac-karaoke.js      # 4.3 Karaoke: owns the native helper, karaoke:* IPC (macOS 14.2+)
├── native/mac-karaoke/ # 4.3 Karaoke helper (Swift, Core Audio process tap); build.sh ➔ build/native/lumen-karaoke
├── preload.js          # Secure Context Bridge exposing typed lumen API to renderer
├── package.json        # Dependencies & electron-builder installer configuration
├── README.md           # Documentation & beginner guide
├── build/              # App icons (icon.icns / icon.ico / icon.png)
├── scripts/            # CI smoke tests (Windows, macOS), unit tests (scripts/test, `node --test scripts/test/`) and the icon generator (scripts/icon)
├── docs/               # Official website (GitHub Pages)
└── src/
    ├── index.html      # HTML structure (Perimeter glow, titlebar, lyrics engine, HUD, settings drawer)
    ├── renderer.js     # Renderer engine (120 FPS delta-time loop, Web Audio FFT, kinetic typography, music services)
    ├── constellation.js# Cosmic Constellation starfield (canvas, audio-reactive)
    ├── lyric-themes.js # Lyric theme host: themes register themselves and draw their own scene
    ├── themes/         # LUMEN 4.1 lyric themes (one .js scene + one .css per theme)
    ├── search-palette.js / .css # 4.2 Search & Play command palette (Ctrl/⌘ + K)
    ├── romanize.js / .css       # 4.2 Hinglish: Devanagari ➔ readable Latin (romanized) lyrics
    ├── lyric-card.js / .css     # 4.2 Lyric card renderer (canvas) and its menu
    ├── sleep-timer.js           # 4.2 Sleep timer state machine
    ├── karaoke.js / .css        # 4.3 Karaoke: the 🎤 button and its popover (V)
    ├── chameleon.js    # Album-art palette extraction + smooth color morphing
    ├── pill.js         # Dynamic Pill mini player (notch island / top-center capsule)
    ├── pill.css        # Dynamic Pill + vinyl artwork styles
    ├── style.css       # Cinema-grade dark theme, 3D golden & cosmic typography, glowing neon borders
    ├── assets/         # Tray / menu bar icons and taskbar button glyphs
    └── art.svg         # High-resolution vector artwork fallback
```

---

## 📄 License
MIT License. Built for music enthusiasts. Not affiliated with Spotify AB or LRCLIB.
