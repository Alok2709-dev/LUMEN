/* ==========================================================================
   LUMEN 4.0 by Alok Shukla — Renderer Process Engine
   "Cosmic Constellation & 120 FPS ProMotion" Edition
   Audio Reactive Visualizer, Reel 3D Kinetic Lyrics, Constellation Starfield,
   Chameleon Album-Art Glow, Dynamic Pill & Spotify / Apple Music / System Media
   ========================================================================== */

const $ = (id) => document.getElementById(id);

// State
let settings = {};
let currentTrack = null;
let currentTrackKey = "";
let lyricLines = [];
let isPlaying = false;
let localProgressMs = 0;
let totalDurationMs = 24000;
let lastSyncTime = Date.now();
let demoMode = true;
let demoStartTime = Date.now();
let activeDemoIndex = 0;
let pollInterval = null;
let animationFrameId = null;
let activeMusicService = "spotify"; // "spotify" | "apple-music" | "universal"

// Web Audio API State
let audioCtx = null;
let analyserNode = null;
let audioStream = null;
let audioDataArray = null;
let audioActive = false;

// Shared per-frame audio energy (0..1) consumed by the glow, Constellation and Dynamic Pill
const audioState = { bass: 0, mid: 0, treble: 0, beat: 0 };
let bassAverage = 0; // time-based rolling bass average for beat detection
let lastAudioSampleAt = 0;
const cssVarCache = Object.create(null);

// 120 FPS ProMotion engine state (frame-rate independent delta-time loop)
const MODES = ["desktop", "everywhere", "ambient-lock", "pill"];
let lastFrameAt = 0;
let lastRenderAt = 0;
let fpsFrames = 0;
let fpsWindowStart = 0;
let measuredFps = 0;
let seekTrackWidth = 0;
let lastElapsedSecond = -1;
let lastDurationSecond = -1;

// Lyrics DOM diffing (only touch innerHTML when the line / style changes)
let lyricRenderKey = "";
let renderedLineRef = null;
let renderedWordEls = [];
let renderedActiveWord = -2;
let lyricsVersion = 0;
let lastLyricLinesRef = null;
let lyricsRequestToken = 0;
let anchorRefreshAt = 0;

// LUMEN 4.0 modules (each optional: the app keeps working if a script fails to load)
let constellation = null;
let themeHost = null; // LUMEN 4.1 lyric themes (src/lyric-themes.js + src/themes/*)
let colorTween = null;
let dynamicPill = null;
let pillDisplayInfo = null; // last display:info (notch size) for the Dynamic Pill
let pillSawRealTrack = false; // the first real song never triggers the pill's song announcement
let pillTrackKey = null;      // title + artist the pill last received
let pillStaleLines = null;    // the previous song's lyricLines while the new song's lyrics load
let pillStaleKey = "";        // currentTrackKey when that song ended
let artPalette = null; // { primary, secondary } extracted from the current artwork
let paletteToken = 0;
let currentArtSrc = "";
let lastThemeTargetKey = "";
let prevChameleonState = null;
let uiMode = null; // mode currently rendered by setModeUI

// ----------------------------------------------------
// LYRICS SYNC OFFSET (LRC convention: + = lyrics earlier), clamped to ±10s
// ----------------------------------------------------
// settings.lyricOffset is the base for every song (e.g. Bluetooth delay, set in Settings).
// settings.lyricOffsets remembers a correction per song ({ "artist|title": seconds }, least
// recently used first). Effective offset = base + this song's correction.
const LYRIC_OFFSET_LIMIT = 10;
const LYRIC_OFFSETS_MAX = 300;
const SONG_KEY_MAX = 200;
let currentSongKey = "";
let currentSongTitle = "";
let songIdentityRaw = "";
let songLyricOffset = 0;
let effectiveLyricOffset = 0;

function clampOffset(value) {
  const n = Number(value) || 0;
  return Math.max(-LYRIC_OFFSET_LIMIT, Math.min(LYRIC_OFFSET_LIMIT, Math.round(n * 10) / 10));
}

function getLyricOffsetMap() {
  const map = settings.lyricOffsets;
  return map && typeof map === "object" && !Array.isArray(map) ? map : {};
}

// Same song from Spotify, System Media or Music.app -> same key: case, punctuation,
// "(Official Video)" style suffixes and "A, B" vs "A & B" are ignored
function normaliseSongPart(text) {
  return String(text || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/['’‘`´]/g, "")
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();
}

function makeSongKey(artist, title) {
  const t = normaliseSongPart(cleanTitleForLyrics(title));
  if (!t) return "";
  const a = normaliseSongPart(cleanArtistForLyrics(artist));
  return `${a}|${t}`.slice(0, SONG_KEY_MAX);
}

// Recompute the offset the lyric engine uses and every label that shows it
function refreshLyricOffset() {
  const base = clampOffset(settings.lyricOffset);
  const map = getLyricOffsetMap();
  const song = currentSongKey && typeof map[currentSongKey] === "number" ? clampOffset(map[currentSongKey]) : 0;
  songLyricOffset = song;
  effectiveLyricOffset = clampOffset(base + song);

  const effLabel = formatOffset(effectiveLyricOffset);
  setTextIfChanged("lyricOffsetVal", effLabel);
  setTextIfChanged("quickOffsetVal", `SYNC ${effLabel}`);
  setTextIfChanged("lyricBaseOffsetVal", formatOffset(base));
  setTextIfChanged("lyricSongOffsetVal", formatOffset(song));
  setTextIfChanged("lyricSongOffsetName", currentSongTitle || "—");
  const quick = $("quickOffsetVal");
  if (quick) quick.classList.toggle("has-song-offset", song !== 0);
  if (dynamicPill) dynamicPill.setOffset(effectiveLyricOffset);
}

// A new song was identified: apply its remembered correction (and mark it recently used)
function setSongIdentity(title, artist) {
  const raw = `${title}\u0000${artist}`;
  if (raw === songIdentityRaw) return;
  songIdentityRaw = raw;
  currentSongKey = makeSongKey(artist, title);
  currentSongTitle = String(title || "");
  refreshLyricOffset();
  const map = getLyricOffsetMap();
  const keys = Object.keys(map);
  if (currentSongKey && currentSongKey in map && keys[keys.length - 1] !== currentSongKey) {
    const next = { ...map };
    const value = next[currentSongKey];
    delete next[currentSongKey];
    next[currentSongKey] = value;
    settings.lyricOffsets = next;
    saveSettingsPatch({ lyricOffsets: next }).catch(() => {});
  }
}

// Store (or clear, with 0) the current song's correction; keeps the newest 300 songs
function setSongLyricOffset(seconds) {
  if (!currentSongKey) return;
  const value = clampOffset(seconds);
  const next = { ...getLyricOffsetMap() };
  delete next[currentSongKey];
  if (value !== 0) next[currentSongKey] = value;
  const keys = Object.keys(next);
  for (let i = 0; i < keys.length - LYRIC_OFFSETS_MAX; i++) delete next[keys[i]];
  settings.lyricOffsets = next; // instant feedback; persisted below
  lyricRenderKey = "";
  refreshLyricOffset();
  saveSettingsPatch({ lyricOffsets: next }).catch(() => {});
}

function describeOffset(value) {
  return `${formatOffset(value)}${value > 0 ? " (earlier)" : value < 0 ? " (later)" : ""}`;
}

// On-screen nudges (player, Dynamic Pill, [ and ] keys): remembered for this song
function adjustLyricOffset(delta) {
  if (!currentSongKey) {
    adjustBaseLyricOffset(delta);
    return;
  }
  const base = clampOffset(settings.lyricOffset);
  const target = clampOffset(effectiveLyricOffset + delta);
  setSongLyricOffset(target - base);
  toast(`Lyrics sync ${describeOffset(effectiveLyricOffset)} · remembered for this song`);
}

function resetSongLyricOffset() {
  if (!currentSongKey) return;
  setSongLyricOffset(0);
  toast(`This song's sync correction cleared (${formatOffset(effectiveLyricOffset)})`);
}

// Settings: the base offset for every song
function adjustBaseLyricOffset(delta) {
  const next = clampOffset(clampOffset(settings.lyricOffset) + delta);
  settings.lyricOffset = next;
  lyricRenderKey = "";
  refreshLyricOffset();
  saveSettingsPatch({ lyricOffset: next }).catch(() => {});
  toast(`All songs: lyrics sync ${describeOffset(next)}`);
}
let controls = { togglePlay: null, nextTrack: null, prevTrack: null };

// Signature Demo Tracks (matching Instagram Reel references)
const demoTracks = [
  {
    track: "'87 Stingray",
    artist: "Tory Lanez",
    album: "Alone At Prom",
    durationMs: 142000,
    image: "art.svg",
    lyrics: [
      { time: 0, text: "Sun is going down" },
      { time: 4.2, text: "Cruising in that '87 stingray" },
      { time: 8.5, text: "Baby, baby girl don't wanna lose" },
      { time: 13.0, text: "don't wanna lose this feeling" },
      { time: 17.5, text: "City lights reflect across the dash" },
      { time: 22.0, text: "Take me back to where we started" },
      { time: 27.0, text: "Forever in this midnight glow" }
    ]
  },
  {
    track: "Midnight City",
    artist: "M83",
    album: "Hurry Up, We're Dreaming",
    durationMs: 243000,
    image: "art.svg",
    lyrics: [
      { time: 0, text: "Waiting in a car" },
      { time: 4.5, text: "Waiting for a ride in the dark" },
      { time: 9.0, text: "The night city grows" },
      { time: 13.5, text: "Look and see her eyes, they glow" },
      { time: 18.0, text: "Waiting for the night to come" },
      { time: 22.5, text: "Music sounds better with you" },
      { time: 27.0, text: "And everything feels alive" }
    ]
  }
];

// ----------------------------------------------------
// UI HELPERS & TOAST
// ----------------------------------------------------

// toast(message) or toast(message, { action: { label, onClick }, duration })
function toast(message, opts) {
  const el = $("toastPill");
  if (!el) return;
  const action = opts && opts.action;
  el.textContent = message; // also removes a previous action button
  el.classList.toggle("has-action", !!action);
  if (action) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "toast-action";
    btn.textContent = action.label;
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      clearTimeout(el._toastTimeout);
      el.classList.remove("show", "has-action");
      releaseToastPointer();
      action.onClick();
    });
    el.append(" ", btn);
    placeActionToast();
  }
  el.classList.add("show");
  clearTimeout(el._toastTimeout);
  el._toastTimeout = setTimeout(() => {
    el.classList.remove("show", "has-action");
    releaseToastPointer();
  }, (opts && opts.duration) || (action ? 9000 : 2800));
}

// An action toast is clickable (its button) for 9 s: keep it clear of the controls docked
// at the bottom of the window. Pill mode places it under the pill instead (pill.css).
const ACTION_TOAST_CLEAR_OF = {
  desktop: ["playerController", "lyricSyncQuick"],
  "ambient-lock": ["playerController"],
  everywhere: ["everywhereHud"]
};

function placeActionToast() {
  const el = $("toastPill");
  if (!el || !el.classList.contains("has-action")) return;
  const ids = ACTION_TOAST_CLEAR_OF[settings.mode || "desktop"];
  const box = el.offsetParent;
  if (!ids || !box) return;
  let top = Infinity;
  for (const id of ids) {
    const node = $(id);
    if (!node) continue;
    const r = node.getBoundingClientRect();
    if (r.width && r.height) top = Math.min(top, r.top);
  }
  if (!Number.isFinite(top)) return;
  const bottom = Math.max(30, Math.round(box.getBoundingClientRect().bottom - top + 12));
  el.style.setProperty("--action-toast-bottom", `${bottom}px`);
}

// An action toast must be clickable in the click-through Everywhere overlay and in the
// Dynamic Pill window: take the mouse while the pointer is on its button, give it back after
let toastHoldsPointer = false;
let pillPointerInside = false; // the Dynamic Pill's own hover (it owns the mouse while true)
let everywherePointerIn = null; // Everywhere HUD / settings / clock bar under the pointer

function releaseToastPointer() {
  if (!toastHoldsPointer) return;
  toastHoldsPointer = false;
  const mode = settings.mode || "desktop";
  // Moving straight from the toast onto the pill (or the Everywhere HUD): it took the mouse
  if (mode === "pill" && pillPointerInside) return;
  if (mode === "everywhere" && everywherePointerIn) return;
  if (mode === "pill" || (mode === "everywhere" && settings.clickThrough)) window.lumen.setIgnoreMouse(true);
}

// Pointer events (not mouse events) like the pill: Chromium fires every pointer boundary
// event before the mouse ones, so mixing the two families would reorder enter/leave
function bindToastPointer() {
  const el = $("toastPill");
  if (!el) return;
  window.addEventListener("resize", placeActionToast); // mode switches resize the window
  el.addEventListener("pointerenter", () => {
    const mode = settings.mode || "desktop";
    if (!el.classList.contains("has-action") || (mode !== "pill" && mode !== "everywhere")) return;
    toastHoldsPointer = true;
    window.lumen.setIgnoreMouse(false);
  });
  el.addEventListener("pointerleave", releaseToastPointer);
}

function formatTime(ms) {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));
}

// ----------------------------------------------------
// REAL-TIME AUDIO REACTIVITY ENGINE (Web Audio API loopback)
// ----------------------------------------------------

async function initAudioEngine() {
  if (audioCtx) return;

  try {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return;
    audioCtx = new AudioContextClass();

    // Request screen/desktop loopback audio stream
    const sourceId = await window.lumen.getAudioSourceId();
    if (sourceId) {
      audioStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          mandatory: {
            chromeMediaSource: "desktop"
          }
        },
        video: {
          mandatory: {
            chromeMediaSource: "desktop",
            maxWidth: 16,
            maxHeight: 16
          }
        }
      });

      const audioTracks = audioStream.getAudioTracks();
      if (audioTracks.length > 0) {
        const mediaSource = audioCtx.createMediaStreamSource(audioStream);
        analyserNode = audioCtx.createAnalyser();
        analyserNode.fftSize = 256;
        analyserNode.smoothingTimeConstant = settings.smoothing ?? 0.8;
        mediaSource.connect(analyserNode);

        audioDataArray = new Uint8Array(analyserNode.frequencyBinCount);
        audioActive = true;
        console.log("Audio loopback capture initialized successfully.");
      }
    }
  } catch (err) {
    console.warn("Desktop audio capture unavailable, using smooth ambient audio reactor:", err.message);
    audioActive = false;
  }
}

// Write a CSS custom property only when it actually changes (avoids 120Hz style churn)
function setCssVar(name, value) {
  if (cssVarCache[name] === value) return;
  cssVarCache[name] = value;
  document.documentElement.style.setProperty(name, value);
}

// The analyser is sampled at most ~60 times per second so beat detection and
// Web Audio smoothing behave identically on 60, 120, 144 and 240Hz displays.
const AUDIO_SAMPLE_INTERVAL_MS = 16;
const BASS_AVERAGE_TAU_MS = 300; // ≈ the old 25-frame window at 60 FPS

// Update Real-time Frequency Spectrum & Dynamic Glow Variables (frame-rate independent)
function processAudioReactivity(now) {
  if (now - lastAudioSampleAt < AUDIO_SAMPLE_INTERVAL_MS && lastAudioSampleAt !== 0) return;
  const sampleDt = lastAudioSampleAt ? Math.min(250, now - lastAudioSampleAt) : AUDIO_SAMPLE_INTERVAL_MS;
  lastAudioSampleAt = now;

  let bassEnergy = 0;
  let midEnergy = 0;
  let trebleEnergy = 0;
  let beatFlash = 0;

  if (audioActive && analyserNode && audioDataArray && settings.audioReactive !== false) {
    analyserNode.getByteFrequencyData(audioDataArray);

    // Bass: Bins 1 to 5 (~40 to 180 Hz)
    let bSum = 0;
    for (let i = 1; i <= 5; i++) bSum += audioDataArray[i];
    bassEnergy = (bSum / 5) / 255;

    // Mids: Bins 6 to 30 (~200 to 2000 Hz)
    let mSum = 0;
    for (let i = 6; i <= 30; i++) mSum += audioDataArray[i];
    midEnergy = (mSum / 25) / 255;

    // Treble: Bins 31 to 90 (~2000 to 8000 Hz)
    let tSum = 0;
    for (let i = 31; i <= 90; i++) tSum += audioDataArray[i];
    trebleEnergy = (tSum / 60) / 255;

    // Beat Detection: compare instantaneous bass with a time-based rolling average
    if (bassAverage === 0) bassAverage = bassEnergy;
    const beatThreshold = (settings.beatSensitivity ?? 1.1) * 1.25;
    if (bassEnergy > bassAverage * beatThreshold && bassEnergy > 0.35) {
      beatFlash = Math.min(1, (bassEnergy - bassAverage) * 2.2);
    }
    bassAverage += (bassEnergy - bassAverage) * (1 - Math.exp(-sampleDt / BASS_AVERAGE_TAU_MS));

    if (isSpectrumVisible()) drawSpectrumCanvas(audioDataArray);
  } else {
    // Procedural Fallback Ambient Pulse (musical breathing, time-based)
    if (isPlaying) {
      const t = Date.now() / 1000;
      const speed = settings.pulseSpeed ?? 1.0;
      const sine = Math.sin(t * 2.5 * speed);
      bassEnergy = 0.35 + 0.3 * Math.max(0, sine);
      midEnergy = 0.3 + 0.2 * Math.cos(t * 1.8 * speed);
      trebleEnergy = 0.2 + 0.15 * Math.sin(t * 4.0 * speed);
      if (sine > 0.92) beatFlash = 0.5;
    } else {
      bassEnergy = 0.15;
      midEnergy = 0.15;
      trebleEnergy = 0.1;
      beatFlash = 0;
    }
  }

  audioState.bass = bassEnergy;
  audioState.mid = midEnergy;
  audioState.treble = trebleEnergy;
  audioState.beat = beatFlash;

  // Apply multipliers from user settings
  const bassMulti = settings.bassSensitivity ?? 1.2;
  const computedBass = Math.min(2.5, 0.7 + bassEnergy * 0.9 * bassMulti);
  const computedMid = Math.min(2.0, 0.8 + midEnergy * 0.8);

  setCssVar("--audio-bass-boost", computedBass.toFixed(3));
  setCssVar("--audio-beat-flash", beatFlash.toFixed(3));
  setCssVar("--audio-mid-boost", computedMid.toFixed(3));
}

// The spectrum monitor only exists in Settings > Audio Sync; skip drawing it otherwise
function isSpectrumVisible() {
  const drawer = $("settingsDrawer");
  const pane = $("tab-audio");
  return !!(drawer && pane && drawer.classList.contains("open") && pane.classList.contains("active"));
}

function drawSpectrumCanvas(data) {
  const canvas = $("spectrumCanvas");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  const w = canvas.width;
  const h = canvas.height;

  ctx.clearRect(0, 0, w, h);

  const numBars = 32;
  const barWidth = (w / numBars) - 2;
  const colors = getEffectiveColors();
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, colors.primary);
  grad.addColorStop(1, colors.secondary);
  ctx.fillStyle = grad;

  for (let i = 0; i < numBars; i++) {
    const val = data[i * 2] / 255;
    const barHeight = Math.max(3, val * (h - 8));
    const x = i * (barWidth + 2);
    const y = h - barHeight;
    ctx.fillRect(x, y, barWidth, barHeight);
  }
}

// ----------------------------------------------------
// CHAMELEON THEME COLORS (manual theme or album-art palette, smoothly tweened)
// ----------------------------------------------------

function hexToRgbString(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || "").trim());
  if (!m) return "255, 138, 32";
  const n = parseInt(m[1], 16);
  return `${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}`;
}

function getManualColors() {
  return {
    primary: settings.primaryColor || "#ff8a20",
    secondary: settings.secondaryColor || "#ff3b00"
  };
}

function getTargetColors() {
  if (settings.chameleon && artPalette) return { primary: artPalette.primary, secondary: artPalette.secondary };
  return getManualColors();
}

function getEffectiveColors() {
  if (colorTween) return { primary: colorTween.primary, secondary: colorTween.secondary };
  return getTargetColors();
}

// Push the current (possibly mid-tween) colors to CSS + Constellation + Dynamic Pill
function applyThemeColors() {
  const { primary, secondary } = getEffectiveColors();
  setCssVar("--primary-color", primary);
  setCssVar("--secondary-color", secondary);
  setCssVar("--primary-rgb", colorTween && colorTween.primaryRgb ? colorTween.primaryRgb : hexToRgbString(primary));
  setCssVar("--secondary-rgb", colorTween && colorTween.secondaryRgb ? colorTween.secondaryRgb : hexToRgbString(secondary));
  if (constellation) constellation.setColors(primary, secondary);
  if (themeHost) themeHost.setColors(primary, secondary);
}

// Retarget the theme. durationMs: ~180ms for color-picker drags, ~1200ms for song changes.
// Re-targeting to the same colors is a no-op so a running morph is never restarted.
function refreshThemeTarget(durationMs = 1200) {
  const target = getTargetColors();
  const key = `${target.primary}|${target.secondary}`;
  if (key === lastThemeTargetKey) return;
  lastThemeTargetKey = key;
  const Tween = window.LumenChameleon && window.LumenChameleon.ColorTween;
  if (!Tween) {
    colorTween = null;
    applyThemeColors();
    return;
  }
  if (!colorTween || durationMs <= 0) {
    colorTween = new Tween(target.primary, target.secondary);
  } else {
    colorTween.setTarget(target.primary, target.secondary, durationMs);
  }
  applyThemeColors();
}

// Album artwork changed (or Chameleon toggled): extract its two most vibrant colors
// Cache key for album art. Windows SMTC thumbnails arrive as large data: URLs whose
// first kilobyte (JPEG/PNG headers) is often identical across songs, so a prefix would
// collide; use length + a sampled FNV-1a hash + the tail instead.
function artworkCacheKey(src) {
  if (src.length <= 1024) return src;
  let hash = 0x811c9dc5;
  const step = Math.max(1, Math.floor(src.length / 4096));
  for (let i = 0; i < src.length; i += step) {
    hash ^= src.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${src.length}:${(hash >>> 0).toString(36)}:${src.slice(-64)}`;
}

async function updateArtPalette() {
  const token = ++paletteToken;
  if (!settings.chameleon || !window.LumenChameleon) {
    artPalette = null;
    refreshThemeTarget(900);
    return;
  }
  const original = currentArtSrc || "art.svg";
  let src = original;
  try {
    if (/^https:/i.test(src)) {
      src = await window.lumen.fetchArtwork(src);
    }
    const palette = src ? await window.LumenChameleon.extractPalette(src, { cacheKey: artworkCacheKey(original) }) : null;
    if (token !== paletteToken) return; // a newer song already took over
    artPalette = palette || null;
  } catch (err) {
    console.warn("Chameleon palette notice:", err.message);
    if (token !== paletteToken) return;
    artPalette = null;
  }
  refreshThemeTarget(1200);
}

// Single entry point for every artwork change (Spotify, Apple Music, System Media, demo)
function setArtwork(src) {
  const finalSrc = src || "art.svg";
  if (finalSrc === currentArtSrc) return;
  currentArtSrc = finalSrc;
  const big = $("albumArtImg");
  const hud = $("hudArt");
  if (big) big.src = finalSrc;
  if (hud) hud.src = finalSrc;
  if (settings.chameleon) updateArtPalette();
}

// Write now-playing text only when it changes (pollers run every 1.5–3.5s, the loop at 120Hz)
function setTextIfChanged(id, text) {
  const el = $(id);
  if (el && el.textContent !== text) el.textContent = text;
}

function updateNowPlayingUI(title, artist, album, image) {
  setTextIfChanged("trackTitle", title);
  setTextIfChanged("trackArtist", album ? `${artist} · ${album}` : artist);
  setTextIfChanged("hudTitle", title);
  setTextIfChanged("hudArtist", artist);
  setArtwork(image);
  if (dynamicPill) {
    // Only a real song change pops the notch island open: not the first song LUMEN
    // finds after start-up and not the demo preview's tracks
    const quiet = demoMode || !pillSawRealTrack;
    if (!demoMode) pillSawRealTrack = true;
    dynamicPill.setTrack({ title, artist, art: currentArtSrc, quiet });
    pillNoteTrack(title, artist);
  }
}

// ----------------------------------------------------
// CINEMATIC LYRICS ENGINE (Reel 3D Kinetic Stylizer)
// ----------------------------------------------------

function parseLrc(text) {
  const result = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\[(\d{2}):(\d{2})(?:[.:](\d{2,3}))?\](.*)$/);
    if (!m || !m[4].trim()) continue;
    const fraction = m[3] ? Number(m[3]) / (m[3].length === 2 ? 100 : 1000) : 0;
    result.push({
      time: Number(m[1]) * 60 + Number(m[2]) + fraction,
      text: m[4].trim()
    });
  }
  return result.sort((a, b) => a.time - b.time);
}

// Stylize words matching the Instagram Reel Reference
function classifyWordStyle(word, index, totalWords) {
  const clean = word.toLowerCase().replace(/[^a-z0-9]/g, "");

  // Hero words that get massive bold 3D extruded typography
  const heroKeywords = [
    "wanna", "baby", "girl", "lose", "night", "city", "better", "stars",
    "glow", "stingray", "love", "forever", "feeling", "lights", "started", "dash"
  ];

  // Italic golden accents (pronouns, connectors, intro words)
  const italicKeywords = [
    "don't", "baby,", "look", "and", "in", "the", "a", "with", "take", "me", "is"
  ];

  if (heroKeywords.includes(clean)) return "hero-3d";
  if (italicKeywords.includes(word.toLowerCase())) return "italic-accent";
  if (clean === "lose" || clean === "girl" || clean === "stingray") return "badge-word";

  // Length-based heuristics
  if (clean.length > 5 && (index === 0 || index === totalWords - 1)) return "hero-3d";
  if (clean.length <= 3) return "italic-accent";

  return "standard";
}

// Binary search: last line whose timestamp has been reached (lines are sorted by time)
function findActiveLineIndex(t) {
  let lo = 0;
  let hi = lyricLines.length - 1;
  let found = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lyricLines[mid].time <= t) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

// Build the current line's DOM once per line change (never per frame)
function buildLyricLine(text, styleMode) {
  const currentEl = $("lyricCurrent");
  if (!currentEl) return;
  const words = String(text).trim().split(/\s+/).filter(Boolean);
  let html;

  if (styleMode === "reel-3d") {
    html = words.map((w, idx) =>
      `<span class="lyric-word ${classifyWordStyle(w, idx, words.length)}">${escapeHtml(w)}</span>`
    ).join(" ");
  } else if (styleMode === "cinematic") {
    html = words.map((w) => `<span class="cin-word">${escapeHtml(w)}</span>`).join(" ");
  } else if (styleMode === "constellation") {
    // Luminous floating cosmic typography; --i staggers the rise-in and float phase per word
    html = words.map((w, idx) =>
      `<span class="cosmic-word" style="--i:${idx}">${escapeHtml(w)}</span>`
    ).join(" ");
  } else if (isThemeStyle(styleMode)) {
    // LUMEN 4.1 lyric themes: <span class="lw <theme>-word" style="--i:n">
    html = window.LumenLyricThemes.wordsHtml(styleMode, words, escapeHtml);
  } else {
    // Minimalist Gold
    html = `<span class="minimal-line">${escapeHtml(text)}</span>`;
  }

  currentEl.innerHTML = html;
  renderedWordEls = styleMode === "minimal" ? [] : Array.from(currentEl.children);

  // Gentle line entrance (restart the CSS animation)
  currentEl.classList.remove("line-enter");
  void currentEl.offsetWidth;
  currentEl.classList.add("line-enter");
}

// Toggle active/lit classes on the existing word spans (cheap, no innerHTML)
function applyActiveWord(activeWord, styleMode) {
  const litClass = styleMode === "cinematic" ? "lit" : "active";
  const marksCurrent = styleMode === "constellation" || isThemeStyle(styleMode);
  for (let i = 0; i < renderedWordEls.length; i++) {
    const el = renderedWordEls[i];
    el.classList.toggle(litClass, i <= activeWord);
    if (marksCurrent) el.classList.toggle("current", i === activeWord);
  }
  if (themeHost && themeHost.active) themeHost.word(activeWord);
}

// A LUMEN 4.1 lyric theme (registered by src/themes/<id>.js), not a built-in style
function isThemeStyle(styleMode) {
  return !!(window.LumenLyricThemes && window.LumenLyricThemes.has(styleMode));
}

function renderCinematicLyrics(progressSec) {
  if (!lyricLines || lyricLines.length === 0) return;

  if (lyricLines !== lastLyricLinesRef) {
    lastLyricLinesRef = lyricLines;
    lyricsVersion++;
  }

  // Lyrics Sync Offset (LRC convention: positive = lyrics appear earlier): base + this song
  const t = progressSec + effectiveLyricOffset;
  const activeIndex = findActiveLineIndex(t);
  const current = lyricLines[activeIndex];
  if (!current) return;
  const prev = lyricLines[activeIndex - 1];
  const next = lyricLines[activeIndex + 1];
  const styleMode = settings.lyricStyle || "reel-3d";

  // Rebuild DOM only when the line or the style actually changes
  const lineKey = `${lyricsVersion}|${activeIndex}|${styleMode}`;
  if (lineKey !== lyricRenderKey || renderedLineRef !== current) {
    lyricRenderKey = lineKey;
    renderedLineRef = current;
    // LUMEN 4.2 — Hinglish lyrics: the text shown (timing keeps using current.text)
    const shownText = lyricDisplayText(current.text);
    setTextIfChanged("lyricPrev", prev ? lyricDisplayText(prev.text) : "");
    setTextIfChanged("lyricNext", next ? lyricDisplayText(next.text) : "");
    // Tap-to-seek targets (a neighbour sharing the current line's timestamp can't be reached)
    renderedPrevLine = prev && prev.time !== current.time ? prev : null;
    renderedNextLine = next && next.time !== current.time ? next : null;
    refreshSeekableLines();
    buildLyricLine(shownText, styleMode);
    setLyricOriginal(current.text, shownText); // LUMEN 4.2 — Hinglish lyrics ("both")
    renderedActiveWord = -2;
    if (themeHost && themeHost.active) {
      themeHost.line({ text: shownText, index: activeIndex, wordCount: renderedWordEls.length });
    }
    if (dynamicPill) dynamicPill.setLyric(shownText, pillLyricMeta(current));
  }

  // Active word interpolation (class toggles only when the index changes)
  const wordCount = Math.max(1, renderedWordEls.length);
  const nextTime = next ? next.time : current.time + 4.5;
  const lineDuration = Math.max(1.8, nextTime - current.time);
  const lineProgressFraction = Math.min(0.99, Math.max(0, t - current.time) / lineDuration);
  const activeWord = settings.wordHighlight === false
    ? wordCount - 1
    : Math.min(wordCount - 1, Math.floor(lineProgressFraction * wordCount));

  if (activeWord !== renderedActiveWord) {
    renderedActiveWord = activeWord;
    applyActiveWord(activeWord, styleMode);
    anchorRefreshAt = 0; // re-wire constellation lines to the new word on the next frame
  }
}

// Constellation / lyric theme scenes: the sung word (and the two before it), in
// CSS px relative to the scene canvas
function wordAnchorsFor(canvas) {
  const base = canvas.getBoundingClientRect();
  const anchors = [];
  const strengths = [1, 0.45, 0.22];
  for (let k = 0; k < strengths.length; k++) {
    const el = renderedWordEls[renderedActiveWord - k];
    if (!el) break;
    const r = el.getBoundingClientRect();
    if (!r.width) continue;
    anchors.push({
      x: r.left + r.width / 2 - base.left,
      y: r.top + r.height / 2 - base.top,
      w: r.width,
      h: r.height,
      strength: strengths[k]
    });
  }
  return anchors;
}

function refreshConstellationAnchors() {
  if (constellationActive && constellation) {
    const canvas = $("constellationCanvas");
    if (canvas) constellation.setAnchors(wordAnchorsFor(canvas));
  }
  if (themeHost && themeHost.wantsAnchors && themeHost.canvas) {
    themeHost.setAnchors(wordAnchorsFor(themeHost.canvas));
  }
}

// ----------------------------------------------------
// LUMEN 4.2 — Hinglish lyrics (romanized Hindi, src/romanize.js)
// ----------------------------------------------------
// settings.lyricRomanize: "off" shows lyrics as written, "latin" shows Devanagari lines
// in Latin letters (Hinglish), "both" adds the original line in small type under the
// current one. Display only: lyricLines, timing and tap-to-seek keep the original text,
// and a romanized line has exactly as many words as the original (the sung word is timed
// by its index). A line is romanized once, when it is first shown (capped cache), never
// per animation frame.
const LYRIC_ROMANIZE_MODES = ["off", "latin", "both"];
const LYRIC_ROMANIZE_LABELS = { off: "original script", latin: "Hinglish", both: "Hinglish + original" };
const lyricRomanizer = window.LumenRomanize || null;
const romanizedLines = lyricRomanizer ? lyricRomanizer.createLineCache(600) : null;
let lyricRomanizeMode = "off";
let shownOriginalText = null;
let romanizeScannedLines = null; // lyricLines last checked for Devanagari
let romanizeSongHasDevanagari = false;

function getLyricRomanizeMode() {
  return LYRIC_ROMANIZE_MODES.includes(settings.lyricRomanize) ? settings.lyricRomanize : "off";
}

// The text LUMEN shows for a lyric line
function lyricDisplayText(text) {
  const raw = typeof text === "string" ? text : "";
  if (lyricRomanizeMode === "off" || !romanizedLines || !lyricRomanizer.hasDevanagari(raw)) return raw;
  try {
    return romanizedLines.get(raw);
  } catch (err) {
    console.warn("Hinglish lyrics: line left as written:", err);
    return raw;
  }
}

// "both": the original line under the current one, only when that line was romanized.
// A song with Devanagari lines keeps that row while an English line plays (.reserve),
// so the lyrics don't jump between lines.
function setLyricOriginal(rawText, shownText) {
  fitRomanizedLine(rawText, shownText);
  const el = $("lyricOriginal");
  if (!el) return;
  if (lyricLines !== romanizeScannedLines) {
    romanizeScannedLines = lyricLines;
    romanizeSongHasDevanagari = !!lyricRomanizer &&
      lyricLines.some((line) => line && lyricRomanizer.hasDevanagari(line.text));
  }
  el.classList.toggle("reserve", lyricRomanizeMode === "both" && romanizeSongHasDevanagari);
  const original = lyricRomanizeMode === "both" && rawText !== shownText ? String(rawText).trim() : "";
  if (original === shownOriginalText) return;
  shownOriginalText = original;
  el.textContent = original;
  el.classList.remove("line-enter");
  if (original) {
    void el.offsetWidth; // restart the fade-in (once per line change)
    el.classList.add("line-enter");
  }
}

// Desktop windows up to the default height (740 px, down to the 800x560 minimum):
// Latin spelling is wider than Devanagari, so a long romanized line can wrap to a third
// row and push into the title and the controls. Such a line is set 15% smaller (all
// rows of the lyrics view: romanize.css swaps --lyric-size for --romanize-fit-size, only
// while the window is that short and in Desktop mode). Measured with transitions off
// (.romanize-measuring) so a font-size or style change in flight can't fool it; once
// per line change or settings change, never per frame.
const ROMANIZE_FIT_MAX_HEIGHT = 760; // matches the max-height query in romanize.css
let fitLineText = { raw: "", shown: "" };
function fitRomanizedLine(rawText, shownText) {
  fitLineText = { raw: rawText, shown: shownText };
  const engine = $("lyricsEngine");
  const cur = $("lyricCurrent");
  if (!engine || !cur) return;
  const wanted = lyricRomanizeMode !== "off" && rawText !== shownText &&
    window.innerHeight <= ROMANIZE_FIT_MAX_HEIGHT && document.body.classList.contains("mode-desktop");
  if (!wanted) {
    if (engine.classList.contains("romanize-fit")) engine.classList.remove("romanize-fit");
    return;
  }
  const size = Number(settings.lyricSize) || 44;
  cur.classList.add("romanize-measuring");
  engine.classList.remove("romanize-fit");
  if (cur.offsetHeight > size * 3.6) { // more than two rows (reel-3d hero words included)
    engine.style.setProperty("--romanize-fit-size", `${Math.round(size * 0.85)}px`);
    engine.classList.add("romanize-fit");
  }
  void cur.offsetHeight; // settle the size before transitions come back
  cur.classList.remove("romanize-measuring");
}

// Again for the line on screen when its size can change without a line change:
// applySettings (fonts, style, a fresh engine className) and web fonts loading
function refitRomanizedLine() {
  fitRomanizedLine(fitLineText.raw, fitLineText.shown);
}

// Settings > Lyrics > Hindi lyrics: a radio group (arrow keys move the choice)
function syncLyricRomanizeControls(mode) {
  document.querySelectorAll(".romanize-choice-btn").forEach((btn) => {
    const on = btn.dataset.romanize === mode;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-checked", on ? "true" : "false");
    btn.tabIndex = on ? 0 : -1;
  });
}

// From applySettings: a changed choice re-renders the lyrics on screen at once
function applyLyricRomanizeSetting() {
  const mode = getLyricRomanizeMode();
  syncLyricRomanizeControls(mode);
  document.body.classList.toggle("lyrics-romanize-both", mode === "both");
  if (mode === lyricRomanizeMode) {
    refitRomanizedLine();
    return;
  }
  lyricRomanizeMode = mode;
  lyricRenderKey = ""; // rebuild current / previous / next line, Dynamic Pill and theme scene
  if (mode !== "both") setLyricOriginal("", "");
  if (lyricLines && lyricLines.length) renderCinematicLyrics(localProgressMs / 1000);
}

function bindLyricRomanizeControls() {
  if (document.fonts) document.fonts.addEventListener("loadingdone", refitRomanizedLine);
  let refitTimer = 0; // and once a window resize settles
  window.addEventListener("resize", () => {
    clearTimeout(refitTimer);
    refitTimer = setTimeout(refitRomanizedLine, 150);
  });
  const buttons = Array.from(document.querySelectorAll(".romanize-choice-btn"));
  const choose = (btn) => {
    const mode = btn.dataset.romanize;
    if (!LYRIC_ROMANIZE_MODES.includes(mode) || mode === getLyricRomanizeMode()) return;
    settings.lyricRomanize = mode; // instant; main validates and stores it below
    applyLyricRomanizeSetting();
    toast(`Hindi lyrics: ${LYRIC_ROMANIZE_LABELS[mode]}`);
    saveSettingsPatch({ lyricRomanize: mode }).catch(() => {});
  };
  buttons.forEach((btn, i) => {
    btn.addEventListener("click", () => choose(btn));
    btn.addEventListener("keydown", (e) => {
      const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1
        : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
      if (!step) return;
      e.preventDefault();
      const target = buttons[(i + step + buttons.length) % buttons.length];
      target.focus();
      choose(target);
    });
  });
}
// ---------------- end LUMEN 4.2 — Hinglish lyrics ----------------

// ----------------------------------------------------
// TAP A LYRIC LINE TO JUMP THERE (LUMEN 4.1)
// ----------------------------------------------------
// Every lyric style (Reel 3D, Cinematic, Minimal, Constellation) shows the previous and
// next line in #lyricPrev / #lyricNext. Clicking one seeks the song to that line's start:
// lyric time = playback + offset, so the seek target is line.time - offset.

let renderedPrevLine = null;
let renderedNextLine = null;
let lyricsSynced = false; // estimated (unsynced) timings must never move the real player
let seekSettleUntil = 0; // polls that started before this don't override a fresh seek
let progressSyncCount = 0; // bumped whenever a poll writes the playback position
let seekRequestId = 0;
const LYRIC_SEEK_LEAD_MS = 2; // land just inside the line, never a hair before it
const SEEK_SETTLE_MS = { spotify: 1500, "apple-music": 700, universal: 1600 };

function setLyricsSynced(value) {
  if (lyricsSynced === value) return;
  lyricsSynced = value;
  refreshSeekableLines();
}

// Class toggles happen on line changes only (never per frame)
function refreshSeekableLines() {
  const prevEl = $("lyricPrev");
  const nextEl = $("lyricNext");
  if (prevEl) prevEl.classList.toggle("seekable", lyricsSynced && !!renderedPrevLine);
  if (nextEl) nextEl.classList.toggle("seekable", lyricsSynced && !!renderedNextLine);
}

// Clicks reach the lyrics in Desktop and Ambient Lock, and in Everywhere without
// click-through. Never in the Dynamic Pill (it only shows the current line).
function lyricClicksReachPage() {
  const mode = settings.mode || "desktop";
  if (mode === "pill") return false;
  if (mode === "everywhere" && settings.clickThrough) return false;
  return true;
}

function syncLyricSeekAffordance() {
  document.body.classList.toggle("lyrics-seekable", lyricClicksReachPage());
}

function seekToLyricLine(line) {
  if (!line || !lyricsSynced || !lyricClicksReachPage()) return Promise.resolve(false);
  const targetMs = Math.round((line.time - effectiveLyricOffset) * 1000) + LYRIC_SEEK_LEAD_MS;
  return seekPlayback(Math.max(0, targetMs));
}

// Seek whichever player is active. The local clock moves at once (optimistic) so the
// lyrics jump immediately and the next poll corrects it; a refused seek puts it back.
async function seekPlayback(targetMs) {
  let target = Math.max(0, Math.round(Number(targetMs) || 0));
  if (totalDurationMs > 0) target = Math.min(target, totalDurationMs);

  if (demoMode) {
    // The demo clock is wall-clock based: move its start so it reads `target` now
    demoStartTime = Date.now() - target;
    localProgressMs = target;
    return true;
  }

  const service = activeMusicService;
  const requestId = ++seekRequestId;
  const before = localProgressMs;
  const startedAt = performance.now();
  const syncsAtStart = progressSyncCount;
  localProgressMs = target;
  seekSettleUntil = Infinity; // ignore positions from polls that overlap the request

  let result;
  if (service === "spotify") {
    result = await runSpotifyAction(() => window.lumen.seekSpotify(target));
  } else if (service === "apple-music") {
    try {
      await window.lumen.controlAppleMusic("seek", target);
      result = { ok: true };
    } catch (err) {
      result = { ok: false, error: "Music.app didn't accept the seek" };
    }
  } else {
    const ok = await window.lumen.controlMedia("seek", target).catch(() => false);
    result = ok ? { ok: true } : { ok: false, error: "This app doesn't allow seeking from LUMEN" };
  }

  if (requestId !== seekRequestId) return result.ok; // a newer seek took over
  if (result.ok) {
    seekSettleUntil = performance.now() + (SEEK_SETTLE_MS[service] || 1000);
    return true;
  }

  seekSettleUntil = 0;
  // Refused: unless a poll already re-synced (or the song changed), put the clock back
  if (progressSyncCount === syncsAtStart && activeMusicService === service && !demoMode) {
    const elapsed = isPlaying ? performance.now() - startedAt : 0;
    const restored = before + elapsed;
    localProgressMs = totalDurationMs > 0 ? Math.min(totalDurationMs, restored) : restored;
  }
  if (!result.policyHandled) toast(result.error || "Couldn't seek");
  return false;
}

// LRCLIB asks clients to identify themselves; the version follows the running app
const lrclibHeaders = () => ({ "Lrclib-Client": `LUMEN/${appVersion} (Ambient Music Companion by Alok Shukla)` });

// Browser / YouTube titles often carry "(Official Video)" etc. which break lyric matching
function cleanTitleForLyrics(title) {
  const cleaned = String(title || "")
    .replace(/\s*[([][^)\]]*(official|video|lyric|audio|visuali[sz]er|remaster|\bhd\b|\b4k\b|\bmv\b)[^)\]]*[)\]]/gi, "")
    .replace(/\s+-\s+(official|lyric)s?\b.*$/i, "")
    .trim();
  return cleaned || String(title || "");
}

function cleanArtistForLyrics(artist) {
  return String(artist || "").replace(/\s*-\s*Topic$/i, "").replace(/VEVO$/i, "").trim();
}

async function lrclibGet(track, artist, album, durationMs) {
  const url = new URL("https://lrclib.net/api/get");
  url.searchParams.set("track_name", track);
  url.searchParams.set("artist_name", artist);
  if (album) url.searchParams.set("album_name", album);
  if (durationMs) url.searchParams.set("duration", String(Math.round(durationMs / 1000)));
  const res = await fetch(url.toString(), { headers: lrclibHeaders(), signal: AbortSignal.timeout(8000) });
  if (!res.ok) return null;
  return res.json();
}

// Fallback for sources without album/duration (browsers, YouTube Music): pick the closest match
async function lrclibSearch(track, artist, durationMs) {
  if (!track) return null;
  const url = new URL("https://lrclib.net/api/search");
  url.searchParams.set("track_name", track);
  if (artist) url.searchParams.set("artist_name", artist);
  const res = await fetch(url.toString(), { headers: lrclibHeaders(), signal: AbortSignal.timeout(8000) });
  if (!res.ok) return null;
  const list = await res.json();
  if (!Array.isArray(list) || list.length === 0) return null;
  const targetSec = durationMs ? durationMs / 1000 : 0;
  let best = null;
  let bestScore = Infinity;
  for (const item of list.slice(0, 20)) {
    if (!item || (!item.syncedLyrics && !item.plainLyrics)) continue;
    const diff = targetSec && item.duration ? Math.abs(item.duration - targetSec) : 0;
    if (targetSec && item.duration && diff > 10 && item.syncedLyrics) continue; // wrong version
    const score = (item.syncedLyrics ? 0 : 50) + diff;
    if (score < bestScore) {
      bestScore = score;
      best = item;
    }
  }
  return best;
}

async function fetchLyrics(track, artist, album, durationMs) {
  const token = ++lyricsRequestToken;
  const sourceLabel = $("lyricsSourceLabel");
  const cleanTrack = cleanTitleForLyrics(track);
  const cleanArtist = cleanArtistForLyrics(artist);
  let data = null;
  setLyricsSynced(false); // the previous song's lines stay on screen until these arrive

  try {
    data = await lrclibGet(cleanTrack, cleanArtist, album, durationMs);
    if (!data || (!data.syncedLyrics && !data.plainLyrics)) {
      data = await lrclibSearch(cleanTrack, cleanArtist, durationMs);
    }
    // "Artist - Title" style titles (common for browser tabs)
    if (!data && cleanTrack.includes(" - ")) {
      const parts = cleanTrack.split(" - ");
      data = await lrclibSearch(parts.slice(1).join(" - ").trim(), parts[0].trim(), durationMs);
    }
  } catch (err) {
    console.warn("Lyrics fetch notice:", err.message);
    data = null;
  }

  if (token !== lyricsRequestToken) return; // the song changed while we were fetching

  if (data && data.syncedLyrics) {
    lyricLines = parseLrc(data.syncedLyrics);
    setLyricsSynced(lyricLines.length > 0);
    if (sourceLabel) sourceLabel.textContent = "SYNCED LYRICS · LRCLIB";
  } else if (data && data.plainLyrics) {
    lyricLines = data.plainLyrics.split(/\r?\n/).filter(Boolean).map((text, i) => ({
      time: i * 4.2,
      text
    }));
    if (sourceLabel) sourceLabel.textContent = "UNSYNCED LYRICS · ESTIMATED TIMING";
  } else {
    // Use fallback lyric line
    lyricLines = [{ time: 0, text: track }];
    if (sourceLabel) sourceLabel.textContent = "INSTRUMENTAL / METADATA ONLY";
  }

  if (!lyricLines.length) lyricLines = [{ time: 0, text: track }];
}

// ----------------------------------------------------
// CLOCK ENGINE (For Ambient Lock & Everywhere modes)
// ----------------------------------------------------

function updateClock() {
  const now = new Date();
  const dayEl = $("clockDay");
  const timeEl = $("clockTime");

  if (dayEl) {
    const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    dayEl.textContent = `${days[now.getDay()]} ${months[now.getMonth()]} ${now.getDate()}`;
  }

  if (timeEl) {
    let hours = now.getHours();
    const minutes = String(now.getMinutes()).padStart(2, "0");
    timeEl.textContent = `${hours}:${minutes}`;
  }
}

// ----------------------------------------------------
// SPOTIFY PLAYBACK SYNCHRONIZATION
// ----------------------------------------------------

// A poll's position is applied unless a seek was sent while (or just before) it ran
function shouldApplyPolledProgress(pollStartedAt, trackChanged) {
  return trackChanged || pollStartedAt >= seekSettleUntil;
}

async function pollSpotify(force = false) {
  try {
    const pollStartedAt = performance.now();
    const res = await window.lumen.currentSpotify();
    if (activeMusicService !== "spotify") return; // user switched service while this poll ran

    if (!res || !res.connected) {
      // A refused command's notice says the connection works: no longer true
      if (res && res.errorCode) handleSpotifyPolicyError(res.errorCode, "read");
      else clearSpotifyPolicyNotice("player");
      updateSpotifyStatusCard(false, res?.error || "Not Connected", res?.errorCode);
      demoMode = true;
      return;
    }

    // Reads work again. An explanation for a refused play/skip/seek stays: reading
    // playback says nothing about whether this account may control it
    clearSpotifyPolicyNotice("read");
    updateSpotifyStatusCard(true, "Connected to Spotify");

    if (!res.track) {
      // Connected but no track active
      if (demoMode) runDemoProgress();
      return;
    }

    demoMode = false;
    currentTrack = res;
    isPlaying = !!res.playing;
    totalDurationMs = res.durationMs || 1000;

    // Align drift
    const trackKey = `${res.track}|${res.artist}`;
    const trackChanged = trackKey !== currentTrackKey;
    if (shouldApplyPolledProgress(pollStartedAt, trackChanged)) {
      lastSyncTime = Date.now();
      localProgressMs = res.progressMs || 0;
      progressSyncCount++;
    }

    // Update UI elements (text/art only when changed)
    updateNowPlayingUI(res.track, res.artist, res.album, res.image);
    setSongIdentity(res.track, res.artist);

    setTextIfChanged("sourceStatusText", isPlaying ? "NOW PLAYING · SPOTIFY" : "PAUSED · SPOTIFY");
    updatePlayPauseIcons(isPlaying);

    if (trackChanged || force) {
      currentTrackKey = trackKey;
      fetchLyrics(res.track, res.artist, res.album, res.durationMs).catch(() => {});
    }
  } catch (err) {
    console.error("Spotify poll error:", err);
  }
}

async function pollAppleMusic(force = false) {
  try {
    const pollStartedAt = performance.now();
    const res = await window.lumen.currentAppleMusic();
    if (activeMusicService !== "apple-music") return;

    const titleEl = $("appleMusicStatusTitle");
    const subEl = $("appleMusicStatusSubtitle");

    if (!res || !res.connected) {
      if (titleEl) titleEl.textContent = "Apple Music (Not Active)";
      if (subEl) subEl.textContent = res?.error || "Start Music.app on your Mac";
      if (demoMode) runDemoProgress();
      return;
    }

    if (titleEl) titleEl.textContent = "Apple Music Connected ";
    if (subEl) subEl.textContent = `Syncing live: ${res.track || "Ready"}`;

    if (!res.track) {
      if (demoMode) runDemoProgress();
      return;
    }

    demoMode = false;
    currentTrack = res;
    isPlaying = !!res.playing;
    totalDurationMs = res.durationMs || 1000;

    const trackKey = `${res.track}|${res.artist}`;
    const trackChanged = trackKey !== currentTrackKey;
    if (shouldApplyPolledProgress(pollStartedAt, trackChanged)) {
      lastSyncTime = Date.now();
      localProgressMs = res.progressMs || 0;
      progressSyncCount++;
    }

    updateNowPlayingUI(res.track, res.artist, res.album || "Apple Music", res.image || "art.svg");
    setSongIdentity(res.track, res.artist);

    $("sourceStatusText").textContent = isPlaying ? "NOW PLAYING · APPLE MUSIC " : "PAUSED · APPLE MUSIC ";
    updatePlayPauseIcons(isPlaying);

    if (trackChanged || force) {
      currentTrackKey = trackKey;
      fetchLyrics(res.track, res.artist, res.album, res.durationMs).catch(() => {});
    }
  } catch (err) {
    console.warn("Apple Music poll warning:", err);
  }
}

// ----------------------------------------------------
// UNIVERSAL SYSTEM MEDIA (Zero-Setup: Windows SMTC / macOS Spotify + Music)
// ----------------------------------------------------

function updateUniversalStatusCard(connected, title, subtitle) {
  const card = $("universalStatusCard");
  if (card) card.classList.toggle("disconnected", !connected);
  setTextIfChanged("universalStatusTitle", title);
  setTextIfChanged("universalStatusSubtitle", subtitle);
}

// The playing app was closed (or detection failed): after two empty polls in a row (~3s,
// so the short gap while Windows switches tracks never flashes the demo) go back to demo
let universalEmptyPolls = 0;

function universalNothingPlaying() {
  universalEmptyPolls++;
  if (!demoMode && universalEmptyPolls >= 2) {
    demoMode = true;
    currentTrack = null;
    lyricsRequestToken++;
  }
}

async function pollUniversal(force = false) {
  try {
    const pollStartedAt = performance.now();
    const res = await window.lumen.currentMedia();
    if (activeMusicService !== "universal") return; // user switched service while this poll ran

    if (!res || !res.connected) {
      updateUniversalStatusCard(false, "System Media · Unavailable", res?.error || "Media detection is not available on this system");
      universalNothingPlaying();
      return;
    }

    if (!res.track) {
      updateUniversalStatusCard(true,
        res.pending ? "System Media · Starting…" : "System Media · Listening",
        res.pending ? "Connecting to your system media controls" : "Play a song in any app — LUMEN will pick it up");
      if (!res.pending) universalNothingPlaying();
      return;
    }
    universalEmptyPolls = 0;

    const sourceName = res.device || "System Media";
    updateUniversalStatusCard(true, `System Media · ${sourceName} ✓`, `Syncing live: ${res.track}`);

    demoMode = false;
    currentTrack = res;
    isPlaying = !!res.playing;
    totalDurationMs = res.durationMs || 0;

    lastSyncTime = Date.now();
    const trackKey = `${res.track}|${res.artist}`;
    const trackChanged = trackKey !== currentTrackKey;
    // Sources without a timeline (some browsers) always report 0 / 0: their position is not
    // authoritative, so LUMEN keeps its own clock running from the start of the song
    const hasTimeline = (res.durationMs || 0) > 0 || (res.progressMs || 0) > 0;
    if (hasTimeline && typeof res.progressMs === "number" && Number.isFinite(res.progressMs)) {
      if (shouldApplyPolledProgress(pollStartedAt, trackChanged)) {
        localProgressMs = Math.max(0, res.progressMs);
        progressSyncCount++;
      }
    } else if (trackChanged) {
      localProgressMs = 0;
      progressSyncCount++;
    }
    if (!totalDurationMs) totalDurationMs = Math.max(localProgressMs + 60000, 240000);

    updateNowPlayingUI(res.track, res.artist || sourceName, res.album || "", res.image || "art.svg");
    setSongIdentity(res.track, res.artist || "");
    const label = sourceName.toUpperCase();
    setTextIfChanged("sourceStatusText", isPlaying ? `NOW PLAYING · ${label}` : `PAUSED · ${label}`);
    updatePlayPauseIcons(isPlaying);

    if (trackChanged || force) {
      currentTrackKey = trackKey;
      fetchLyrics(res.track, res.artist || "", res.album || "", res.durationMs || 0).catch(() => {});
    }
  } catch (err) {
    console.warn("System media poll warning:", err);
  }
}

async function pollActiveMusic(force = false) {
  if (activeMusicService === "apple-music") {
    await pollAppleMusic(force);
  } else if (activeMusicService === "universal") {
    await pollUniversal(force);
  } else {
    await pollSpotify(force);
  }
}

// Self-scheduling poll loop: System Media answers from a local cache so it can poll faster
function schedulePolling() {
  if (pollInterval) clearTimeout(pollInterval);
  const delay = activeMusicService === "universal" ? 1500 : 3500;
  pollInterval = setTimeout(async () => {
    try {
      await pollActiveMusic();
    } finally {
      schedulePolling();
    }
  }, delay);
}

// Highlight the active service and show its configuration section
function setServiceUI(service) {
  if (!["spotify", "apple-music", "universal"].includes(service)) service = "spotify";
  activeMusicService = service;
  const map = [
    ["btnServiceSpotify", "spotifyConfigSection", "spotify"],
    ["btnServiceAppleMusic", "appleMusicConfigSection", "apple-music"],
    ["btnServiceUniversal", "universalConfigSection", "universal"]
  ];
  for (const [btnId, sectionId, value] of map) {
    const btn = $(btnId);
    const section = $(sectionId);
    if (btn) btn.classList.toggle("active", service === value);
    if (section) section.style.display = service === value ? "block" : "none";
  }
}

// Switch the music source (service buttons, the Spotify "Use System Media" action)
function selectMusicService(service, message) {
  setServiceUI(service);
  // Fresh source: drop the previous service's song so the new one is picked up cleanly
  currentTrackKey = "";
  demoMode = true;
  saveSettingsPatch({ musicService: service }).catch(() => {});
  if (message) toast(message);
  pollActiveMusic(true);
  schedulePolling();
}

// Route a playback action to whichever service is active
async function serviceControl(action, arg) {
  if (activeMusicService === "apple-music") return window.lumen.controlAppleMusic(action, arg);
  if (activeMusicService === "universal") return window.lumen.controlMedia(action, arg);
  return null;
}

function updateSpotifyStatusCard(connected, message, errorCode) {
  const card = $("spotifyStatusCard");
  const title = $("spotifyStatusTitle");
  const sub = $("spotifyStatusSubtitle");

  if (!card || !title) return;
  const policy = errorCode && SPOTIFY_POLICY_COPY[errorCode];
  let titleText;
  let subText;
  const playerCopy = connected && spotifyPolicySource === "player"
    ? SPOTIFY_POLICY_COPY[spotifyPolicyKey(spotifyPolicyCode, "player")]
    : null;
  if (playerCopy && playerCopy.connectedTitle) {
    // Connected and following playback, but Spotify refuses this account's commands
    titleText = playerCopy.connectedTitle;
    subText = playerCopy.connectedSub;
  } else if (connected) {
    titleText = "Spotify Connected ✓";
    subText = "Live playback synchronized";
  } else if (policy) {
    titleText = policy.cardTitle;
    subText = "See below · System Media works with free accounts";
  } else {
    titleText = "Spotify Disconnected";
    subText = message || "Paste Client ID and click Connect";
  }
  card.classList.toggle("disconnected", !connected);
  if (title.textContent !== titleText) title.textContent = titleText;
  if (sub && sub.textContent !== subText) sub.textContent = subText;
}

// ----------------------------------------------------
// SPOTIFY 2026 DEVELOPER RULES
// ----------------------------------------------------
// Since early 2026 a personal Client ID (Development Mode app) only works when the app's
// owner has Spotify Premium, for at most 5 registered users, and playback commands (play,
// pause, skip, seek) are Premium-only for the listener. main.js maps the Web API's 403s to
// an errorCode; LUMEN explains it once and offers System Media (no setup).
// Copy is keyed by errorCode, or "errorCode:player" for a refused playback command while
// reading playback still works.

const SPOTIFY_POLICY_COPY = {
  "premium-required": {
    cardTitle: "Spotify Premium required",
    title: "Spotify now needs Premium for this connection",
    text: "Since early 2026, Spotify only lets a Client ID connection work when the app's owner has Spotify Premium (and controlling playback from other apps is Premium-only). System Media follows the Spotify app on this computer instead: it works with free accounts and needs no setup.",
    toast: "Spotify now requires Premium for Client ID connections"
  },
  "premium-required:player": {
    connectedTitle: "Spotify Connected · Lyrics sync only",
    connectedSub: "Controlling playback needs Spotify Premium · see below",
    cardTitle: "Spotify Premium required",
    title: "Controlling playback needs Spotify Premium",
    text: "Your Spotify connection works: LUMEN follows what's playing and syncs the lyrics. But Spotify only lets Premium accounts play, pause, skip or seek from other apps. Use the Spotify app for that, or switch to System Media: it uses the Spotify app's own media controls on this computer, works with free accounts and needs no setup.",
    toast: "Controlling playback from LUMEN needs Spotify Premium"
  },
  "app-not-allowed": {
    cardTitle: "Spotify blocked this Client ID",
    title: "This Client ID isn't allowed for your account",
    text: "Spotify limits Development Mode apps to their owner (who needs Spotify Premium) plus at most 5 registered users. Add your account under User Management for this app on developer.spotify.com, or use System Media: it works with free accounts and needs no setup.",
    toast: "Spotify blocked this Client ID for your account"
  }
};
const spotifyPolicyToasted = new Set(); // one toast per explanation per session
let spotifyPolicyCode = "";
let spotifyPolicySource = ""; // "read" (polling / sign-in failed) or "player" (a command was refused)

function spotifyPolicyKey(code, source) {
  const key = `${code}:${source}`;
  return SPOTIFY_POLICY_COPY[key] ? key : code;
}

function showSpotifyPolicyNotice(code, source = "read") {
  const key = spotifyPolicyKey(code, source);
  const copy = SPOTIFY_POLICY_COPY[key];
  const box = $("spotifyPolicyNotice");
  if (!copy || !box) return;
  spotifyPolicyCode = code;
  spotifyPolicySource = source;
  setTextIfChanged("spotifyPolicyTitle", copy.title);
  setTextIfChanged("spotifyPolicyText", copy.text);
  box.dataset.code = key;
  if (box.style.display !== "flex") box.style.display = "flex";
  // The specific notice replaces the general Premium explainer (one call to action, not two)
  const general = $("spotifyPremiumBox");
  if (general) general.style.display = "none";
}

// clearSpotifyPolicyNotice() clears any notice; with a source, only a notice from there
function clearSpotifyPolicyNotice(source) {
  if (!spotifyPolicyCode) return;
  if (source && spotifyPolicySource !== source) return;
  spotifyPolicyCode = "";
  spotifyPolicySource = "";
  const box = $("spotifyPolicyNotice");
  if (box) box.style.display = "none";
  const general = $("spotifyPremiumBox");
  if (general) general.style.display = "";
}

// source: "read" when reading playback or signing in failed, "player" when Spotify refused
// a play/pause/skip/seek command. Returns true when it showed the one-time toast (so
// callers skip their own message).
function handleSpotifyPolicyError(code, source = "read") {
  const key = spotifyPolicyKey(code, source);
  const copy = SPOTIFY_POLICY_COPY[key];
  if (!copy) return false;
  // A refused command never replaces the explanation for a connection that doesn't work
  if (source === "player" && spotifyPolicyCode && spotifyPolicySource !== "player") return false;
  showSpotifyPolicyNotice(code, source);
  if (source === "player") refreshConnectedSpotifyCard();
  if (spotifyPolicyToasted.has(key)) return false;
  spotifyPolicyToasted.add(key);
  toast(copy.toast, {
    action: { label: "Use System Media (no setup)", onClick: useSystemMediaInstead }
  });
  return true;
}

// The card's connected title depends on a player notice: redraw it when that changes
function refreshConnectedSpotifyCard() {
  const card = $("spotifyStatusCard");
  if (card && !card.classList.contains("disconnected")) updateSpotifyStatusCard(true);
}

function useSystemMediaInstead() {
  selectMusicService("universal", "Switched to System Media: no Client ID or Premium needed");
}

function cleanIpcError(err) {
  const text = String((err && err.message) || err || "");
  return text.replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
}

// Spotify player IPCs resolve to true, or { ok: false, error, errorCode } (see main.js).
// Normalised to { ok, error, errorCode, policyHandled }.
async function runSpotifyAction(call) {
  let res;
  try {
    res = await call();
  } catch (err) {
    return { ok: false, error: cleanIpcError(err) || "Spotify didn't accept the command" };
  }
  if (res && typeof res === "object" && res.ok === false) {
    // main.js marks a refused sign-in (token) apart from a refused command (player)
    const source = res.errorContext === "token" ? "read" : "player";
    const policyHandled = res.errorCode ? handleSpotifyPolicyError(res.errorCode, source) : false;
    return { ok: false, error: res.error || "Spotify didn't accept the command", errorCode: res.errorCode || null, policyHandled };
  }
  // Spotify accepted a command (e.g. the account got Premium): drop the player notice
  if (spotifyPolicySource === "player") {
    clearSpotifyPolicyNotice("player");
    refreshConnectedSpotifyCard();
  }
  return { ok: true };
}

function updatePlayPauseIcons(playing) {
  const playIcon = $("playIcon");
  const pauseIcon = $("pauseIcon");
  const hudPlay = $("hudPlay");

  if (playIcon && pauseIcon) {
    playIcon.style.display = playing ? "none" : "block";
    pauseIcon.style.display = playing ? "block" : "none";
  }
  if (hudPlay) {
    hudPlay.textContent = playing ? "⏸" : "▶";
  }
  // Vinyl record only spins while music plays
  const vinyl = $("artworkFrame");
  if (vinyl) vinyl.classList.toggle("paused", !playing);
  if (dynamicPill) dynamicPill.setPlaying(!!playing);
  // Windows taskbar thumbnail: show Pause while playing, Play while paused
  if (window.lumen && typeof window.lumen.setPlaybackState === "function") {
    window.lumen.setPlaybackState({ playing: !!playing });
  }
}

// ----------------------------------------------------
// DEMO MODE ENGINE (Showcases visual experience immediately)
// ----------------------------------------------------

function runDemoProgress() {
  const currentDemo = demoTracks[activeDemoIndex];
  const wasPlaying = isPlaying;
  isPlaying = true;

  // Demo progress is wall-clock based, so it is frame-rate independent by design
  const cycleTime = ((Date.now() - demoStartTime) / 1000) % (currentDemo.durationMs / 1000);
  localProgressMs = cycleTime * 1000;
  totalDurationMs = currentDemo.durationMs;

  // Touch the DOM only when the demo track changes (not 120 times per second)
  const demoKey = `demo|${activeDemoIndex}`;
  if (currentTrackKey !== demoKey) {
    currentTrackKey = demoKey;
    lyricsRequestToken++; // drop any lyric fetch still running for a previous real song
    updateNowPlayingUI(currentDemo.track, currentDemo.artist, currentDemo.album, currentDemo.image);
    const readyLabel = activeMusicService === "universal" ? "PLAY ANY SONG TO SYNC" : "SPOTIFY READY";
    setTextIfChanged("sourceStatusText", `LUMEN DEMO PREVIEW · ${readyLabel}`);
    lyricLines = currentDemo.lyrics;
    setLyricsSynced(true);
    setSongIdentity(currentDemo.track, currentDemo.artist);
    setTextIfChanged("lyricsSourceLabel", "SIGNATURE DEMO · 3D KINETIC ENGINE");
    updatePlayPauseIcons(true);
  } else if (!wasPlaying) {
    updatePlayPauseIcons(true);
  }
}

// ----------------------------------------------------
// TRUE 120 FPS PROMOTION ENGINE (frame-rate independent delta-time loop)
// ----------------------------------------------------
// requestAnimationFrame runs at the display's native refresh rate (60/120/144/240Hz).
// Every animation is driven by the real elapsed time (performance.now), so lyric
// progression is identical at any refresh rate. The DOM is only rewritten when the
// lyric line / active word / clock text actually changes; per-frame work is limited
// to compositor-friendly transforms, CSS variables and canvas drawing.

const BATTERY_FRAME_MS = 1000 / 60;
const MAX_VISUAL_DT_MS = 100;
let constellationActive = false;
let appVersion = "4.3.0";

// ----------------------------------------------------
// BATTERY-AWARE REFRESH RATE & ADAPTIVE QUALITY (LUMEN 4.1)
// ----------------------------------------------------
// frameRateMode "auto": native refresh rate on power, 60 FPS on battery (default)
//               "max": always native;  "battery": always 60 FPS.
// In "auto" and "max" the loop also watches its frame intervals: when frames stay slow
// (median > 22ms over 4s) the starfield and the audio-reactive glow drop to a cheaper
// mode, and come back after ~10s of smooth frames. A relapse soon after a restore keeps
// the cheaper mode for the session, so quality never flips back and forth.

const FRAME_RATE_MODES = ["auto", "max", "battery"];
let onBatteryPower = false;
let frameCap60 = false; // pace frames to 60 FPS (Battery Saver, or Auto on battery)
let adaptiveEnabled = true; // frame-time watching (Auto / Maximum)

const ADAPTIVE_WINDOW_MS = 4000; // judge the median over this much continuous time
const ADAPTIVE_EVAL_MS = 1000; // ...once per second
const ADAPTIVE_SLOW_MS = 22; // median interval meaning "struggling" (under ~45 FPS)
const ADAPTIVE_GOOD_MS = 18; // median interval that counts as smooth again (~55+ FPS)
const ADAPTIVE_RESTORE_MS = 10000; // smooth for this long before effects come back
const ADAPTIVE_RELAPSE_MS = 60000; // slow again this soon after a restore: keep reduced
const ADAPTIVE_GAP_MS = 250; // a longer gap is a pause (hidden, suspended), not slowness
const ADAPTIVE_CAPACITY = 2048; // > 4s of samples at 360Hz

const adaptive = {
  policyKey: "",
  degraded: false,
  locked: false,
  intervals: new Float32Array(ADAPTIVE_CAPACITY),
  stamps: new Float64Array(ADAPTIVE_CAPACITY),
  scratch: new Float32Array(ADAPTIVE_CAPACITY),
  head: 0,
  count: 0,
  windowStart: 0,
  lastEvalAt: 0,
  lastRafAt: 0,
  goodSince: 0,
  restoredAt: 0,
  lastMedian: 0
};

function getFrameRateMode() {
  return FRAME_RATE_MODES.includes(settings.frameRateMode) ? settings.frameRateMode : "auto";
}

function resetAdaptiveWindow() {
  adaptive.head = 0;
  adaptive.count = 0;
  adaptive.windowStart = 0;
  adaptive.lastEvalAt = 0;
  adaptive.lastRafAt = 0;
  adaptive.goodSince = 0;
}

// Settings or power changed: recompute the 60 FPS cap, adaptive watching and quality
function refreshFrameRatePolicy() {
  const mode = getFrameRateMode();
  const cap = mode === "battery" || (mode === "auto" && onBatteryPower);
  if (cap !== frameCap60) {
    frameCap60 = cap;
    lastRenderAt = 0;
  }
  adaptiveEnabled = mode !== "battery";
  const key = `${mode}|${onBatteryPower}`;
  if (key !== adaptive.policyKey) {
    // A new mode or power source is a fresh start (also lifts a session lock)
    adaptive.policyKey = key;
    adaptive.degraded = false;
    adaptive.locked = false;
    adaptive.restoredAt = 0;
    resetAdaptiveWindow();
  }
  applyRenderQuality();
  updateFrameRateHint();
}

function applyRenderQuality() {
  const reduced = adaptiveEnabled && adaptive.degraded;
  document.body.classList.toggle("reduced-effects", reduced);
  if (constellation) constellation.setQuality(frameCap60 || reduced ? "battery" : "high");
  if (themeHost) themeHost.setQuality(frameCap60 || reduced ? "battery" : "high");
}

function updateFrameRateHint() {
  const mode = getFrameRateMode();
  let text;
  if (mode === "battery") {
    text = "Battery Saver: always 60 FPS.";
  } else if (mode === "max") {
    text = onBatteryPower
      ? "On battery: still your display's native refresh rate (Maximum)."
      : "Plugged in: your display's native refresh rate (60 / 120 / 144 / 240Hz).";
  } else {
    text = onBatteryPower
      ? "On battery: 60 FPS. Native refresh rate again when plugged in."
      : "Plugged in: your display's native refresh rate (60 / 120 / 144 / 240Hz). 60 FPS on battery.";
  }
  if (adaptiveEnabled && adaptive.degraded) {
    text += adaptive.locked
      ? " Effects reduced for this session: frames were slow."
      : " Effects reduced while frames are slow.";
  }
  setTextIfChanged("frameRateHint", `${text} Lyric timing is frame-rate independent.`);
}

// Median of the intervals recorded since `cutoff` (no per-frame allocation)
function adaptiveWindowMedian(cutoff) {
  const a = adaptive;
  let n = 0;
  let idx = a.head;
  for (let k = 0; k < a.count; k++) {
    idx = (idx - 1 + ADAPTIVE_CAPACITY) % ADAPTIVE_CAPACITY;
    if (a.stamps[idx] < cutoff) break;
    a.scratch[n++] = a.intervals[idx];
  }
  if (!n) return 0;
  const sorted = a.scratch.subarray(0, n).sort();
  return n % 2 ? sorted[(n - 1) >> 1] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
}

function setAdaptiveDegraded(on, now) {
  const a = adaptive;
  if (on) {
    if (a.restoredAt && now - a.restoredAt < ADAPTIVE_RELAPSE_MS) a.locked = true;
    a.degraded = true;
  } else {
    a.degraded = false;
    a.restoredAt = now;
  }
  resetAdaptiveWindow(); // judge the new quality on its own frames
  a.lastRafAt = now;
  applyRenderQuality();
  updateFrameRateHint();
}

function evaluateAdaptiveQuality(now) {
  const a = adaptive;
  if (now - a.windowStart < ADAPTIVE_WINDOW_MS) return; // not enough continuous frames yet
  const median = adaptiveWindowMedian(now - ADAPTIVE_WINDOW_MS);
  a.lastMedian = median;
  if (!a.degraded) {
    if (median > ADAPTIVE_SLOW_MS) setAdaptiveDegraded(true, now);
  } else if (!a.locked) {
    if (median < ADAPTIVE_GOOD_MS) {
      if (!a.goodSince) a.goodSince = now - ADAPTIVE_WINDOW_MS;
      if (now - a.goodSince >= ADAPTIVE_RESTORE_MS) setAdaptiveDegraded(false, now);
    } else {
      a.goodSince = 0;
    }
  }
}

// Called once per rAF callback with the raw (unpaced) frame time
function trackFrameInterval(now) {
  const a = adaptive;
  const prev = a.lastRafAt;
  a.lastRafAt = now;
  if (!prev || document.hidden) return;
  const interval = now - prev;
  if (interval <= 0 || interval > ADAPTIVE_GAP_MS) {
    // Hidden, suspended or a one-off stall: start a fresh window, never count it as slow
    resetAdaptiveWindow();
    a.lastRafAt = now;
    return;
  }
  if (!a.windowStart) a.windowStart = prev;
  a.intervals[a.head] = interval;
  a.stamps[a.head] = now;
  a.head = (a.head + 1) % ADAPTIVE_CAPACITY;
  if (a.count < ADAPTIVE_CAPACITY) a.count++;
  if (now - a.lastEvalAt >= ADAPTIVE_EVAL_MS) {
    a.lastEvalAt = now;
    evaluateAdaptiveQuality(now);
  }
}

function updateSeekBar(fraction) {
  const seekFill = $("seekFill");
  const seekHandle = $("seekHandle");
  if (seekFill) seekFill.style.transform = `scaleX(${fraction.toFixed(5)})`;
  if (seekHandle) {
    seekHandle.style.transform = `translate3d(${(fraction * seekTrackWidth).toFixed(2)}px, -50%, 0) translateX(-50%)`;
  }
}

function updateFpsMeter(now) {
  fpsFrames++;
  if (!fpsWindowStart) fpsWindowStart = now;
  const elapsed = now - fpsWindowStart;
  if (elapsed >= 1000) {
    measuredFps = Math.round((fpsFrames * 1000) / elapsed);
    fpsFrames = 0;
    fpsWindowStart = now;
    const drawer = $("settingsDrawer");
    if (drawer && drawer.classList.contains("open")) setTextIfChanged("fpsMeterVal", `${measuredFps} FPS`);
  }
}

function animationTick(now) {
  animationFrameId = requestAnimationFrame(animationTick);
  if (typeof now !== "number") now = performance.now();
  if (adaptiveEnabled) trackFrameInterval(now);

  // 60 FPS cap (Battery Saver, or Auto on battery): pace frames to ~16.7ms even on
  // 120/144/240Hz panels
  if (frameCap60 && lastRenderAt) {
    if (now - lastRenderAt < BATTERY_FRAME_MS - 1.5) return;
    lastRenderAt = Math.max(lastRenderAt + BATTERY_FRAME_MS, now - BATTERY_FRAME_MS);
  } else {
    lastRenderAt = now;
  }

  // Real elapsed time since the last rendered frame (rAF pauses while hidden, so a long
  // gap is real playback time; pollers re-sync the exact position within seconds anyway)
  const dt = lastFrameAt ? Math.min(10000, Math.max(0, now - lastFrameAt)) : 1000 / 60;
  lastFrameAt = now;
  const visualDt = Math.min(MAX_VISUAL_DT_MS, dt);
  updateFpsMeter(now);

  // Layout reads first (before any style writes this frame) to avoid forced reflows
  if ((constellationActive || (themeHost && themeHost.wantsAnchors)) && now >= anchorRefreshAt) {
    refreshConstellationAnchors();
    anchorRefreshAt = now + 250;
  }

  if (demoMode) {
    runDemoProgress();
  } else if (isPlaying) {
    localProgressMs = totalDurationMs > 0
      ? Math.min(totalDurationMs, localProgressMs + dt)
      : localProgressMs + dt;
  }

  // Seek bar: GPU transforms only; timestamps only when the visible second changes
  const mode = settings.mode || "desktop";
  if (mode === "desktop" || mode === "ambient-lock") {
    const fraction = totalDurationMs > 0 ? Math.min(1, localProgressMs / totalDurationMs) : 0;
    updateSeekBar(fraction);
    const elapsedSec = Math.floor(localProgressMs / 1000);
    const durationSec = Math.floor(totalDurationMs / 1000);
    if (elapsedSec !== lastElapsedSecond) {
      lastElapsedSecond = elapsedSec;
      setTextIfChanged("timeElapsed", formatTime(localProgressMs));
    }
    if (durationSec !== lastDurationSecond) {
      lastDurationSecond = durationSec;
      setTextIfChanged("timeDuration", formatTime(totalDurationMs));
    }
  }

  // Render Cinematic Lyrics (DOM diffed internally)
  renderCinematicLyrics(localProgressMs / 1000);

  // Audio Reactivity (analyser sampled at ~60Hz, CSS vars written only on change)
  processAudioReactivity(now);

  // Chameleon color morph
  if (colorTween && colorTween.step(dt)) applyThemeColors();

  // Constellation starfield & Dynamic Pill run at full native refresh rate
  if (constellationActive && constellation) constellation.frame(visualDt, audioState, isPlaying);
  if (themeHost && themeHost.active) themeHost.frame(visualDt, audioState, isPlaying);
  if (dynamicPill && mode === "pill") dynamicPill.frame(visualDt, audioState, isPlaying);
}

// Enable the starfield only for the Constellation style (never in the Dynamic Pill)
function syncConstellationState() {
  const shouldRun = settings.lyricStyle === "constellation" && (settings.mode || "desktop") !== "pill";
  if (shouldRun !== constellationActive) {
    constellationActive = shouldRun;
    anchorRefreshAt = 0;
    if (constellation) constellation.setEnabled(shouldRun);
  }
  document.body.classList.toggle("constellation-on", shouldRun);

  // LUMEN 4.1 lyric theme scenes follow the same rule (never in the Dynamic Pill)
  if (themeHost) {
    const mode = settings.mode || "desktop";
    const wasActive = themeHost.active;
    themeHost.setMode(mode);
    themeHost.setStyle(settings.lyricStyle, mode !== "pill");
    if (themeHost.active !== wasActive) anchorRefreshAt = 0;
  }
}

// ----------------------------------------------------
// SETTINGS MANAGEMENT & LIVE APPLICATION
// ----------------------------------------------------

function applySettings(s) {
  settings = { ...settings, ...s };
  const doc = document.documentElement.style;

  // Colors & Glow (manual theme or Chameleon album-art palette, smoothly tweened)
  const pColor = settings.primaryColor || "#ff8a20";
  const sColor = settings.secondaryColor || "#ff3b00";
  const chameleonOn = !!settings.chameleon;
  const chameleonChanged = prevChameleonState !== null && prevChameleonState !== chameleonOn;
  if (prevChameleonState !== chameleonOn) {
    prevChameleonState = chameleonOn;
    if (chameleonOn) {
      updateArtPalette();
    } else {
      paletteToken++;
      artPalette = null;
    }
  }
  refreshThemeTarget(chameleonChanged ? 900 : 180);
  document.body.classList.toggle("chameleon-on", chameleonOn);
  doc.setProperty("--glow-intensity", `${(settings.glow ?? 75) / 100}`);
  doc.setProperty("--border-thickness", `${settings.borderThickness ?? 3}px`);
  doc.setProperty("--ambient-blur", `${settings.ambientBlur ?? 55}px`);
  doc.setProperty("--corner-radius", `${settings.cornerRadius ?? 18}px`);
  doc.setProperty("--lyric-size", `${settings.lyricSize ?? 44}px`);

  // Font family
  if (settings.lyricFont === "manrope") {
    doc.setProperty("--font-display", "'Manrope', sans-serif");
  } else if (settings.lyricFont === "serif") {
    doc.setProperty("--font-display", "'Playfair Display', serif");
  } else {
    doc.setProperty("--font-display", "'Syne', sans-serif");
  }

  // Notch Style
  document.body.classList.toggle("notch-active", !!settings.notchStyle);

  // Lyrics Container Class
  const lyricsEngine = $("lyricsEngine");
  if (lyricsEngine) {
    lyricsEngine.className = `cinematic-lyrics-engine style-${settings.lyricStyle || "reel-3d"}`;
  }

  // Populate Input Controls in Drawer
  $("primaryColorInput").value = pColor;
  $("primaryColorHex").textContent = pColor.toUpperCase();
  $("secondaryColorInput").value = sColor;
  $("secondaryColorHex").textContent = sColor.toUpperCase();

  $("thicknessRange").value = settings.borderThickness ?? 3;
  $("thicknessVal").textContent = `${settings.borderThickness ?? 3}px`;

  $("glowRange").value = settings.glow ?? 75;
  $("glowVal").textContent = `${settings.glow ?? 75}%`;

  $("blurRange").value = settings.ambientBlur ?? 55;
  $("blurVal").textContent = `${settings.ambientBlur ?? 55}px`;

  $("cornerRange").value = settings.cornerRadius ?? 18;
  $("cornerVal").textContent = `${settings.cornerRadius ?? 18}px`;

  $("notchToggle").checked = !!settings.notchStyle;
  $("clickThroughToggle").checked = !!settings.clickThrough;
  $("audioReactiveToggle").checked = settings.audioReactive !== false;

  $("bassRange").value = settings.bassSensitivity ?? 1.2;
  $("bassVal").textContent = `${settings.bassSensitivity ?? 1.2}x`;

  $("beatRange").value = settings.beatSensitivity ?? 1.1;
  $("beatVal").textContent = `${settings.beatSensitivity ?? 1.1}x`;

  $("pulseSpeedRange").value = settings.pulseSpeed ?? 1.0;
  $("pulseSpeedVal").textContent = `${settings.pulseSpeed ?? 1.0}x`;

  $("lyricSizeRange").value = settings.lyricSize ?? 44;
  $("lyricSizeVal").textContent = `${settings.lyricSize ?? 44}px`;

  $("wordHighlightToggle").checked = settings.wordHighlight !== false;
  $("estimatedWordsToggle").checked = settings.estimatedWords !== false;
  applyLyricRomanizeSetting(); // LUMEN 4.2 — Hinglish lyrics

  $("spotifyClientIdInput").value = settings.spotifyClientId || "";
  $("launchAtLoginToggle").checked = !!settings.launchAtLogin;
  $("minimizeToTrayToggle").checked = settings.minimizeToTray !== false;

  $("hudClickThroughToggle").textContent = `CLICK-THROUGH: ${settings.clickThrough ? "ON" : "OFF"}`;
  $("toggleClickThrough").classList.toggle("active", !!settings.clickThrough);

  // Set active style buttons
  document.querySelectorAll(".style-choice-btn").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.style === (settings.lyricStyle || "reel-3d"));
  });

  // LUMEN 4.0 controls
  const chameleonToggle = $("chameleonToggle");
  if (chameleonToggle) chameleonToggle.checked = !!settings.chameleon;
  const presetHint = $("chameleonPresetHint");
  if (presetHint) presetHint.style.display = settings.chameleon ? "block" : "none";

  const vinylOn = !!settings.vinylSpin;
  const vinylToggle = $("vinylSpinToggle");
  if (vinylToggle) vinylToggle.checked = vinylOn;
  const vinylBtn = $("toggleVinylBtn");
  if (vinylBtn) vinylBtn.classList.toggle("active", vinylOn);
  const artFrame = $("artworkFrame");
  if (artFrame) {
    artFrame.classList.toggle("lumen-vinyl", vinylOn);
    artFrame.classList.toggle("paused", !isPlaying);
  }
  document.body.classList.toggle("vinyl-on", vinylOn);
  if (dynamicPill) dynamicPill.setVinyl(vinylOn);

  // Lyrics sync: base (all songs) + this song's remembered correction
  refreshLyricOffset();

  const frameRateSelect = $("frameRateSelect");
  if (frameRateSelect) frameRateSelect.value = getFrameRateMode();
  refreshFrameRatePolicy();

  syncConstellationState();

  // Set active display mode cards
  document.querySelectorAll(".mode-card").forEach(card => {
    card.classList.toggle("active", card.dataset.mode === (settings.mode || "desktop"));
  });

  document.querySelectorAll(".mode-switch-btn").forEach(pill => {
    pill.classList.toggle("active", pill.dataset.mode === (settings.mode || "desktop"));
  });

  // Apply Mode to Body
  setModeUI(settings.mode || "desktop");
}

async function saveSettingsPatch(patch) {
  const updated = await window.lumen.saveSettings(patch);
  applySettings(updated);
}

// macOS wording: shortcuts are CommandOrControl+Alt (⌘ + ⌥ on a Mac), LUMEN starts
// as a login item and keeps running from its menu bar icon.
function applyMacLabels() {
  const toMac = (text) => text.replace(/Ctrl(\s*\+\s*)Alt/g, "⌘$1⌥");
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (/Ctrl\s*\+\s*Alt/.test(node.nodeValue)) node.nodeValue = toMac(node.nodeValue);
  }
  document.querySelectorAll("[title]").forEach((el) => {
    if (/Ctrl\s*\+\s*Alt/.test(el.title)) el.title = toMac(el.title);
  });
  document.querySelectorAll("kbd").forEach((kbd) => {
    if (kbd.textContent === "Ctrl") kbd.textContent = "⌘ Cmd";
    else if (kbd.textContent === "Alt") kbd.textContent = "⌥ Option";
  });

  const setRow = (inputId, title, desc) => {
    const row = $(inputId) && $(inputId).closest(".toggle-row");
    if (!row) return;
    const t = row.querySelector(".toggle-title");
    const d = row.querySelector(".toggle-desc");
    if (t) t.textContent = title;
    if (d) d.textContent = desc;
  };
  setRow("launchAtLoginToggle", "Open at Login", "Automatically starts LUMEN when you log in to your Mac.");
  setRow("minimizeToTrayToggle", "Keep Running in the Menu Bar", "Closing the window keeps LUMEN running from its menu bar icon.");

  document.querySelectorAll(".info-box .info-title").forEach((title) => {
    if (!/Windows Lock Screen/.test(title.textContent)) return;
    title.textContent = "macOS Lock Screen Note";
    const p = title.parentElement && title.parentElement.querySelector("p");
    if (!p) return;
    const b = document.createElement("b");
    b.textContent = "Ambient Lock Screen Mode";
    p.replaceChildren(
      "macOS does not let apps draw on the real lock screen. LUMEN's ",
      b,
      " (⌘ + ⌥ + K) gives you the same pitch-black ambient experience on your unlocked Mac, with a real-time clock, golden lyrics and edge lighting."
    );
  });
}

// ----------------------------------------------------
// DISPLAY MODES & MULTI-MONITOR
// ----------------------------------------------------

function formatOffset(value) {
  const n = Math.round((Number(value) || 0) * 10) / 10;
  if (n === 0) return "±0.0s";
  return `${n > 0 ? "+" : "−"}${Math.abs(n).toFixed(1)}s`;
}

function setModeUI(mode) {
  if (!MODES.includes(mode)) mode = "desktop";
  const prevMode = uiMode;
  uiMode = mode;
  settings.mode = mode;

  // Swap only the mode-* class so feature classes (constellation-on, vinyl-on, …) survive
  MODES.forEach((m) => document.body.classList.toggle(`mode-${m}`, m === mode));
  document.body.classList.toggle("notch-active", !!settings.notchStyle);
  syncLyricSeekAffordance();
  placeActionToast();

  document.querySelectorAll(".mode-switch-btn").forEach(p => p.classList.toggle("active", p.dataset.mode === mode));
  document.querySelectorAll(".mode-card").forEach(c => c.classList.toggle("active", c.dataset.mode === mode));

  syncConstellationState();

  if (dynamicPill) {
    const enteringPill = mode === "pill" && prevMode !== "pill";
    // Last known notch layout first, so the pill appears in its final shape
    if (enteringPill && pillDisplayInfo) dynamicPill.setNotch(pillDisplayInfo);
    dynamicPill.setVisible(mode === "pill");
    if (enteringPill) {
      // Dock around the MacBook notch (or top-center on Windows)
      refreshPillDisplayInfo();
      dynamicPill.setTrack({
        title: $("trackTitle")?.textContent || "LUMEN",
        artist: $("hudArtist")?.textContent || "",
        art: currentArtSrc || "art.svg",
        quiet: true
      });
      dynamicPill.setPlaying(isPlaying);
      // LUMEN 4.2 — Hinglish lyrics: the pill shows the line as the lyrics view does
      if (renderedLineRef) dynamicPill.setLyric(lyricDisplayText(renderedLineRef.text), pillLyricMeta(renderedLineRef));
    }
  }

  if (mode === "pill" && prevMode !== "pill") {
    // Full-window overlays cannot be used inside the small click-through pill window
    hideProModal();
    const drawer = $("settingsDrawer");
    if (drawer) drawer.classList.remove("open");
  }
  // (Mouse click-through for each mode is set by the main process in applyModeToWindow.)
}

let isPro = false;
let trialRemainingMs = 300000;
let trialTimerInterval = null;
let hardwareId = "";

async function switchMode(mode) {
  if (!isPro && trialRemainingMs <= 0 && mode !== "desktop") {
    toast("Trial expired. Unlock LUMEN Pro (₹199) for Everywhere, Lock Screen & Dynamic Pill modes.");
    showProModal();
    return;
  }
  // The main process may refuse a PRO mode (trial over) and return the mode it applied
  const applied = (await window.lumen.setMode(mode)) || mode;
  setModeUI(applied);
  if (applied !== mode && mode !== "desktop") {
    // Main refused a PRO mode: the trial is over even if our countdown disagrees (e.g. after sleep)
    await refreshLicenseStatus();
    if (!isPro) showProModal();
    return;
  }
  const names = { desktop: "DESKTOP", everywhere: "EVERYWHERE", "ambient-lock": "AMBIENT LOCK", pill: "DYNAMIC PILL" };
  if (applied === mode) toast(`Switched to ${names[applied] || applied.toUpperCase()} Mode`);
}

async function loadMonitorList() {
  try {
    const list = await window.lumen.getDisplays();
    const select = $("monitorSelect");
    if (!select || !list) return;

    select.innerHTML = list.map(d =>
      `<option value="${d.id}" ${d.id === String(settings.displayId) ? "selected" : ""}>${d.label}</option>`
    ).join("");
  } catch (err) {
    console.error("Monitor query error:", err);
  }
}

// ----------------------------------------------------
// EVENT LISTENERS & BINDINGS
// ----------------------------------------------------

function setupEventListeners() {
  // Mode Switchers
  document.querySelectorAll(".mode-switch-btn").forEach(btn => {
    btn.addEventListener("click", () => switchMode(btn.dataset.mode));
  });

  document.querySelectorAll(".mode-card").forEach(card => {
    card.addEventListener("click", () => switchMode(card.dataset.mode));
  });

  // Window Controls
  $("minimizeBtn").onclick = () => window.lumen.minimize();
  $("closeBtn").onclick = () => window.lumen.close();

  // Settings Drawer Toggle
  $("openSettingsBtn").onclick = () => $("settingsDrawer").classList.add("open");
  $("quickSettingsBtn").onclick = () => $("settingsDrawer").classList.add("open");
  $("hudSettings").onclick = () => $("settingsDrawer").classList.add("open");
  $("settingsCloseBtn").onclick = () => $("settingsDrawer").classList.remove("open");

  // Settings Tabs
  document.querySelectorAll(".tab-btn").forEach(tab => {
    tab.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach(t => t.classList.remove("active"));
      document.querySelectorAll(".tab-pane").forEach(p => p.classList.remove("active"));
      tab.classList.add("active");
      const targetPane = $(tab.dataset.tab);
      if (targetPane) targetPane.classList.add("active");
    });
  });

  // Click-Through Toggles
  const toggleClickThrough = async () => {
    const nextState = !settings.clickThrough;
    await window.lumen.setClickThrough(nextState);
    settings.clickThrough = nextState;
    $("clickThroughToggle").checked = nextState;
    $("hudClickThroughToggle").textContent = `CLICK-THROUGH: ${nextState ? "ON" : "OFF"}`;
    $("toggleClickThrough").classList.toggle("active", nextState);
    syncLyricSeekAffordance();
    toast(`Click-Through ${nextState ? "ENABLED (Clicks pass through)" : "DISABLED"}`);
  };

  $("toggleClickThrough").onclick = toggleClickThrough;
  $("hudClickThroughToggle").onclick = toggleClickThrough;
  $("clickThroughToggle").onchange = (e) => saveSettingsPatch({ clickThrough: e.target.checked });

  // Hover detection for Everywhere Mode (so controls can be clicked without disabling clickthrough globally)
  const interactiveElements = [
    $("everywhereHud"),
    $("settingsDrawer"),
    $("ambientClockBar")
  ];

  // Pointer events, like the action toast: one event family keeps "leave the old element"
  // before "enter the new one", so a fast move between them can't end click-through
  interactiveElements.forEach(el => {
    if (!el) return;
    el.addEventListener("pointerenter", () => {
      everywherePointerIn = el;
      if (settings.mode === "everywhere") {
        window.lumen.setIgnoreMouse(false);
      }
    });
    el.addEventListener("pointerleave", () => {
      if (everywherePointerIn === el) everywherePointerIn = null;
      // LUMEN 4.3: the karaoke popover keeps the mouse while it is open
      if (settings.mode === "everywhere" && settings.clickThrough && !toastHoldsPointer && !(karaoke && karaoke.isOpen())) {
        window.lumen.setIgnoreMouse(true);
      }
    });
  });

  // Ambient Lock Screen Touch / Esc to Exit
  $("ambientClockBar").onclick = () => {
    if (settings.mode === "ambient-lock") switchMode("desktop");
  };

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (settings.mode === "pill") {
        switchMode("desktop");
      } else if ($("settingsDrawer").classList.contains("open")) {
        $("settingsDrawer").classList.remove("open");
      } else if (settings.mode === "ambient-lock" || settings.mode === "everywhere" || settings.mode === "pill") {
        switchMode("desktop");
      }
      return;
    }
    // Quick lyric sync nudges: [ = lyrics later, ] = lyrics earlier (ignored while typing)
    const tag = (e.target && e.target.tagName) || "";
    if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
    if (e.key === "[") adjustLyricOffset(-0.5);
    else if (e.key === "]") adjustLyricOffset(0.5);
  });

  // LUMEN 4.0: Lyrics Sync Offset (player quick controls + Lyrics settings)
  const bindClick = (id, fn) => {
    const el = $(id);
    if (el) el.onclick = fn;
  };
  // Player nudges are remembered per song; Settings has the base (all songs) and this song
  bindClick("quickOffsetMinus", () => adjustLyricOffset(-0.5));
  bindClick("quickOffsetPlus", () => adjustLyricOffset(0.5));
  bindClick("quickOffsetVal", () => resetSongLyricOffset());
  bindClick("lyricOffsetMinus", () => adjustBaseLyricOffset(-0.5));
  bindClick("lyricOffsetPlus", () => adjustBaseLyricOffset(0.5));
  bindClick("lyricOffsetReset", () => {
    settings.lyricOffset = 0;
    refreshLyricOffset();
    saveSettingsPatch({ lyricOffset: 0 }).catch(() => {});
    toast("All-songs lyrics sync reset");
  });
  bindClick("lyricSongOffsetMinus", () => adjustLyricOffset(-0.5));
  bindClick("lyricSongOffsetPlus", () => adjustLyricOffset(0.5));
  bindClick("lyricSongOffsetReset", () => resetSongLyricOffset());

  // LUMEN 4.1: tap the previous / next lyric line to jump there
  bindClick("lyricPrev", () => seekToLyricLine(renderedPrevLine));
  bindClick("lyricNext", () => seekToLyricLine(renderedNextLine));

  // LUMEN 4.0: Vinyl Spin (player button + Lyrics settings toggle)
  bindClick("toggleVinylBtn", () => {
    const next = !settings.vinylSpin;
    saveSettingsPatch({ vinylSpin: next });
    toast(`Vinyl Spin ${next ? "On" : "Off"}`);
  });
  const vinylToggle = $("vinylSpinToggle");
  if (vinylToggle) vinylToggle.onchange = (e) => saveSettingsPatch({ vinylSpin: e.target.checked });

  // LUMEN 4.0: Chameleon Mode (Auto-Match Album Art)
  const chameleonToggle = $("chameleonToggle");
  if (chameleonToggle) {
    chameleonToggle.onchange = (e) => {
      saveSettingsPatch({ chameleon: e.target.checked });
      toast(e.target.checked ? "Chameleon: glow now follows each album cover" : "Chameleon off: using your theme colors");
    };
  }

  // LUMEN 4.0: Refresh Rate / Performance
  const frameRateSelect = $("frameRateSelect");
  if (frameRateSelect) {
    frameRateSelect.onchange = (e) => {
      const value = FRAME_RATE_MODES.includes(e.target.value) ? e.target.value : "auto";
      settings.frameRateMode = value; // instant; persisted below
      refreshFrameRatePolicy();
      saveSettingsPatch({ frameRateMode: value }).catch(() => {});
      const messages = {
        auto: onBatteryPower ? "Auto: 60 FPS while on battery" : "Auto: native refresh rate now, 60 FPS on battery",
        max: "Maximum: native refresh rate, even on battery",
        battery: "60 FPS Battery Saver on"
      };
      toast(messages[value]);
    };
  }

  // Charger plugged in / unplugged (Auto mode switches between native and 60 FPS)
  if (window.lumen.onPowerChanged) {
    window.lumen.onPowerChanged((data) => {
      onBatteryPower = !!(data && data.onBattery);
      refreshFrameRatePolicy();
    });
  }

  // Never judge frame times across a hidden period
  document.addEventListener("visibilitychange", resetAdaptiveWindow);

  bindToastPointer();

  // Theme Presets
  document.querySelectorAll(".preset-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".preset-btn").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      saveSettingsPatch({
        primaryColor: btn.dataset.primary,
        secondaryColor: btn.dataset.secondary
      });
    });
  });

  // Custom Colors
  $("primaryColorInput").addEventListener("input", (e) => {
    saveSettingsPatch({ primaryColor: e.target.value });
  });
  $("secondaryColorInput").addEventListener("input", (e) => {
    saveSettingsPatch({ secondaryColor: e.target.value });
  });

  // Range Sliders
  $("thicknessRange").oninput = (e) => saveSettingsPatch({ borderThickness: Number(e.target.value) });
  $("glowRange").oninput = (e) => saveSettingsPatch({ glow: Number(e.target.value) });
  $("blurRange").oninput = (e) => saveSettingsPatch({ ambientBlur: Number(e.target.value) });
  $("cornerRange").oninput = (e) => saveSettingsPatch({ cornerRadius: Number(e.target.value) });
  $("notchToggle").onchange = (e) => saveSettingsPatch({ notchStyle: e.target.checked });

  // Audio Reactivity Sliders
  $("audioReactiveToggle").onchange = (e) => saveSettingsPatch({ audioReactive: e.target.checked });
  $("bassRange").oninput = (e) => saveSettingsPatch({ bassSensitivity: Number(e.target.value) });
  $("beatRange").oninput = (e) => saveSettingsPatch({ beatSensitivity: Number(e.target.value) });
  $("pulseSpeedRange").oninput = (e) => saveSettingsPatch({ pulseSpeed: Number(e.target.value) });

  // Lyrics Settings
  document.querySelectorAll(".style-choice-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      saveSettingsPatch({ lyricStyle: btn.dataset.style });
    });
  });

  $("lyricFontSelect").onchange = (e) => saveSettingsPatch({ lyricFont: e.target.value });
  $("lyricSizeRange").oninput = (e) => saveSettingsPatch({ lyricSize: Number(e.target.value) });
  $("wordHighlightToggle").onchange = (e) => saveSettingsPatch({ wordHighlight: e.target.checked });
  $("estimatedWordsToggle").onchange = (e) => saveSettingsPatch({ estimatedWords: e.target.checked });
  bindLyricRomanizeControls(); // LUMEN 4.2 — Hinglish lyrics

  // Monitor Select
  $("monitorSelect").onchange = (e) => {
    window.lumen.setDisplay(e.target.value);
    saveSettingsPatch({ displayId: e.target.value });
  };

  // Windows Settings
  $("launchAtLoginToggle").onchange = (e) => saveSettingsPatch({ launchAtLogin: e.target.checked });
  $("minimizeToTrayToggle").onchange = (e) => saveSettingsPatch({ minimizeToTray: e.target.checked });

  // Toggle Album Artwork Card
  $("toggleArtworkBtn").onclick = () => {
    const hero = $("albumHero");
    hero.classList.toggle("hidden");
    $("toggleArtworkBtn").classList.toggle("active", !hero.classList.contains("hidden"));
  };

  // Toggle Audio Reactivity Live
  $("toggleAudioSyncBtn").onclick = () => {
    const nextState = !(settings.audioReactive !== false);
    saveSettingsPatch({ audioReactive: nextState });
    $("toggleAudioSyncBtn").classList.toggle("active", nextState);
    toast(`Music Sync ${nextState ? "Enabled" : "Disabled"}`);
  };

  // Seek Bar Interaction
  const seekTrack = $("seekTrack");
  if (seekTrack) {
    seekTrack.addEventListener("click", (e) => {
      const rect = seekTrack.getBoundingClientRect();
      const fraction = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      seekPlayback(fraction * totalDurationMs);
    });
  }

  // Playback Controls
  const togglePlay = async () => {
    if (sleepTimer) sleepTimer.userPlayPause(); // LUMEN 4.2 — Sleep timer: a manual play / pause cancels it
    isPlaying = !isPlaying;
    updatePlayPauseIcons(isPlaying);

    if (activeMusicService === "apple-music") {
      try {
        await window.lumen.controlAppleMusic(isPlaying ? "play" : "pause");
        setTimeout(() => pollActiveMusic(true), 400);
      } catch (err) {
        toast(err.message);
      }
    } else if (activeMusicService === "universal" && !demoMode) {
      const ok = await serviceControl(isPlaying ? "play" : "pause").catch(() => false);
      if (!ok) toast("The playing app didn't accept the command");
      setTimeout(() => pollActiveMusic(), 600);
    } else if (!demoMode && settings.connected) {
      const wantPlaying = isPlaying;
      const r = await runSpotifyAction(() => (wantPlaying ? window.lumen.playSpotify() : window.lumen.pauseSpotify()));
      if (!r.ok) {
        // Not applied: show the real state again (the next poll confirms it)
        if (isPlaying === wantPlaying) {
          isPlaying = !wantPlaying;
          updatePlayPauseIcons(isPlaying);
        }
        if (!r.policyHandled) toast(r.error);
      }
    } else {
      toast(isPlaying ? "Playing demo track" : "Paused");
    }
  };

  const nextTrack = async () => {
    if (activeMusicService === "apple-music") {
      try {
        await window.lumen.controlAppleMusic("next");
        setTimeout(() => pollActiveMusic(true), 500);
      } catch (err) {
        toast(err.message);
      }
    } else if (activeMusicService === "universal" && !demoMode) {
      const ok = await serviceControl("next").catch(() => false);
      if (!ok) toast("The playing app didn't accept the command");
      setTimeout(() => pollActiveMusic(), 900);
    } else if (!demoMode && settings.connected) {
      const r = await runSpotifyAction(() => window.lumen.nextSpotify());
      if (r.ok) setTimeout(() => pollActiveMusic(true), 400);
      else if (!r.policyHandled) toast(r.error);
    } else {
      activeDemoIndex = (activeDemoIndex + 1) % demoTracks.length;
      demoStartTime = Date.now();
      toast(`Switched demo track: ${demoTracks[activeDemoIndex].track}`);
    }
  };

  const prevTrack = async () => {
    if (activeMusicService === "apple-music") {
      try {
        await window.lumen.controlAppleMusic("previous");
        setTimeout(() => pollActiveMusic(true), 500);
      } catch (err) {
        toast(err.message);
      }
    } else if (activeMusicService === "universal" && !demoMode) {
      const ok = await serviceControl("previous").catch(() => false);
      if (!ok) toast("The playing app didn't accept the command");
      setTimeout(() => pollActiveMusic(), 900);
    } else if (!demoMode && settings.connected) {
      const r = await runSpotifyAction(() => window.lumen.prevSpotify());
      if (r.ok) setTimeout(() => pollActiveMusic(true), 400);
      else if (!r.policyHandled) toast(r.error);
    } else {
      activeDemoIndex = (activeDemoIndex - 1 + demoTracks.length) % demoTracks.length;
      demoStartTime = Date.now();
      toast(`Switched demo track: ${demoTracks[activeDemoIndex].track}`);
    }
  };

  // Shared with the Dynamic Pill
  controls = { togglePlay, nextTrack, prevTrack };

  $("ctlPlayPause").onclick = togglePlay;
  $("hudPlay").onclick = togglePlay;
  $("ctlNext").onclick = nextTrack;
  $("hudNext").onclick = nextTrack;
  $("ctlPrev").onclick = prevTrack;
  $("hudPrev").onclick = prevTrack;

  $("ctlShuffle").onclick = async () => {
    if (activeMusicService !== "spotify" && !demoMode) {
      toast("Shuffle isn't available for this source — use the player app");
    } else if (!demoMode && settings.connected) {
      const nextShuffle = !currentTrack?.shuffleState;
      const r = await runSpotifyAction(() => window.lumen.shuffleSpotify(nextShuffle));
      if (r.ok) {
        $("ctlShuffle").classList.toggle("active", nextShuffle);
        toast(`Shuffle ${nextShuffle ? "On" : "Off"}`);
      } else if (!r.policyHandled) {
        toast(r.errorCode ? r.error : "Spotify couldn't change shuffle (is a device active?)");
      }
    } else {
      $("ctlShuffle").classList.toggle("active");
      toast("Shuffle toggled");
    }
  };

  $("ctlRepeat").onclick = async () => {
    if (activeMusicService !== "spotify" && !demoMode) {
      toast("Repeat isn't available for this source — use the player app");
    } else if (!demoMode && settings.connected) {
      const nextRepeat = currentTrack?.repeatState === "off" ? "context" : "off";
      const r = await runSpotifyAction(() => window.lumen.repeatSpotify(nextRepeat));
      if (r.ok) {
        $("ctlRepeat").classList.toggle("active", nextRepeat !== "off");
        toast(`Repeat ${nextRepeat !== "off" ? "On" : "Off"}`);
      } else if (!r.policyHandled) {
        toast(r.errorCode ? r.error : "Spotify couldn't change repeat (is a device active?)");
      }
    } else {
      $("ctlRepeat").classList.toggle("active");
      toast("Repeat toggled");
    }
  };

  $("hudExit").onclick = () => switchMode("desktop");

  // Music Service Switcher (Spotify vs Apple Music vs Universal System Media)
  const serviceButtons = [
    ["btnServiceSpotify", "spotify", "Music Service: Spotify Active"],
    ["btnServiceAppleMusic", "apple-music", "Music Service: Apple Music Active"],
    ["btnServiceUniversal", "universal", "Music Service: System Media (zero setup) Active"]
  ];

  serviceButtons.forEach(([id, service, message]) => {
    const btn = $(id);
    if (!btn) return;
    btn.onclick = () => selectMusicService(service, message);
  });

  // Spotify Auth UI
  $("btnConnectSpotify").onclick = async () => {
    const clientId = $("spotifyClientIdInput").value.trim();
    if (!clientId) {
      toast("Enter your Spotify Client ID first");
      return;
    }
    await saveSettingsPatch({ spotifyClientId: clientId });
    try {
      await window.lumen.connectSpotify();
      toast("Complete sign-in in your browser window…");
    } catch (err) {
      toast(err.message);
    }
  };

  $("btnDisconnectSpotify").onclick = async () => {
    await window.lumen.disconnectSpotify();
    settings.connected = false;
    clearSpotifyPolicyNotice();
    updateSpotifyStatusCard(false, "Disconnected");
    demoMode = true;
    toast("Spotify disconnected");
  };

  $("copyRedirectBtn").onclick = () => {
    navigator.clipboard.writeText("http://127.0.0.1:43821/callback");
    toast("Redirect URI copied to clipboard ✓");
  };

  $("linkSpotifyDashboard").onclick = (e) => {
    e.preventDefault();
    window.lumen.openExternal("https://developer.spotify.com/dashboard");
  };

  // Spotify 2026 rules: one click to the zero-setup source
  bindClick("spotifyPolicyUseSystem", useSystemMediaInstead);
  bindClick("spotifyUseSystemMedia", useSystemMediaInstead);

  // Auto-Updater UI & Events
  const updateStatusText = $("updateStatusText");
  const updateProgressBar = $("updateProgressBar");
  const updateProgressFill = $("updateProgressFill");
  const btnCheckUpdate = $("btnCheckUpdate");
  const btnInstallUpdate = $("btnInstallUpdate");

  if (btnCheckUpdate) {
    btnCheckUpdate.onclick = async () => {
      btnCheckUpdate.textContent = "Checking...";
      btnCheckUpdate.disabled = true;
      if (updateStatusText) updateStatusText.textContent = "Connecting to update server...";
      try {
        const res = await window.lumen.checkForUpdates();
        if (res && res.available) {
          toast(`Update v${res.version} is available!`);
        } else if (res && !res.available && res.version) {
          toast(`LUMEN is up to date (v${res.version})`);
        }
      } catch (err) {
        if (updateStatusText) updateStatusText.textContent = err.message;
      } finally {
        setTimeout(() => {
          btnCheckUpdate.textContent = "Check for Updates";
          btnCheckUpdate.disabled = false;
        }, 3000);
      }
    };
  }

  if (btnInstallUpdate) {
    btnInstallUpdate.onclick = () => {
      if (btnInstallUpdate.dataset.action === "download-dmg" && btnInstallUpdate.dataset.url) {
        window.lumen.openExternal(btnInstallUpdate.dataset.url);
      } else {
        window.lumen.installUpdate();
      }
    };
  }

  window.lumen.onUpdateStatus((data) => {
    if (!updateStatusText) return;

    if (data.status === "checking") {
      updateStatusText.textContent = "Checking for new updates...";
    } else if (data.status === "available") {
      // manual = this copy of LUMEN cannot update itself (dev build, running from the DMG,
      // read-only folder, no update package): offer the download link instead
      if (data.manual) {
        const isMac = data.isMac || (window.lumen.getPlatform && window.lumen.getPlatform() === "darwin");
        updateStatusText.textContent = data.message || `Update v${data.version} available! Click below to download:`;
        if (btnInstallUpdate) {
          btnInstallUpdate.textContent = isMac ? `Download Mac DMG (v${data.version}) ↗` : `Download v${data.version} ↗`;
          btnInstallUpdate.dataset.action = "download-dmg";
          btnInstallUpdate.dataset.url = data.downloadUrl || (isMac ? data.macDownloadUrl : data.winDownloadUrl) || "https://github.com/Alok2709-dev/LUMEN/releases/latest";
          btnInstallUpdate.style.display = "block";
        }
        if (updateProgressBar) updateProgressBar.style.display = "none";
        toast(`LUMEN v${data.version} is available!`);
      } else {
        updateStatusText.textContent = `Update v${data.version} available! Downloading...`;
        if (updateProgressBar) updateProgressBar.style.display = "block";
        toast(`Update v${data.version} available! Downloading...`);
      }
    } else if (data.status === "downloading") {
      updateStatusText.textContent = `Downloading update: ${data.percent}%`;
      if (updateProgressBar) updateProgressBar.style.display = "block";
      if (updateProgressFill) updateProgressFill.style.width = `${data.percent}%`;
    } else if (data.status === "downloaded") {
      updateStatusText.textContent = `Update v${data.version} ready to install!`;
      if (updateProgressBar) updateProgressBar.style.display = "none";
      if (btnInstallUpdate) {
        btnInstallUpdate.textContent = "Restart & Install Update";
        btnInstallUpdate.dataset.action = "install";
        btnInstallUpdate.style.display = "block";
      }
      toast(`Update ready! Click 'Restart & Install' in Settings.`);
    } else if (data.status === "not-available") {
      updateStatusText.textContent = `LUMEN is currently up to date ✓ (v${data.version || appVersion})`;
      toast("LUMEN is up to date");
      if (btnInstallUpdate) btnInstallUpdate.style.display = "none";
      if (updateProgressBar) updateProgressBar.style.display = "none";
    } else if (data.status === "error") {
      updateStatusText.textContent = data.message;
    }
  });

  // IPC Event Subscriptions
  window.lumen.onSpotifyStatus((data) => {
    if (data.connected) {
      settings.connected = true;
      clearSpotifyPolicyNotice();
      updateSpotifyStatusCard(true, "Spotify connected ✓");
      toast("Spotify connected successfully!");
      pollSpotify(true);
    } else {
      updateSpotifyStatusCard(false, data.error || "Connection failed", data.errorCode);
      const handled = data.errorCode ? handleSpotifyPolicyError(data.errorCode, "read") : false;
      if (!handled) toast(data.error || "Spotify connection failed");
    }
  });

  window.lumen.onSettingsUpdated((data) => applySettings(data));
  window.lumen.onModeChanged((mode) => {
    setModeUI(mode);
    // Main re-sends the mode after a display change: re-measure the notch for the pill
    if (mode === "pill" && dynamicPill) refreshPillDisplayInfo();
  });
  window.lumen.onToast((msg) => toast(msg));
  window.lumen.onSpotifyTogglePlay(togglePlay);
  window.lumen.onSpotifyRemoteNext(nextTrack);
  window.lumen.onSpotifyRemotePrev(prevTrack);
  initSleepTimer(); // LUMEN 4.2 — Sleep timer
}

// ----------------------------------------------------
// LUMEN 4.2 — Sleep timer (src/sleep-timer.js)
// ----------------------------------------------------
// The timer pauses the active service with the play / pause button's own path (an
// explicit "pause", never a toggle), then dims LUMEN. Not persisted: a restart clears it.

let sleepTimer = null;

// What is playing now (the demo preview is not real playback)
function sleepTimerPlayback() {
  if (demoMode || !currentTrack || !currentTrackKey) return { trackKey: null, playing: false };
  return {
    trackKey: currentTrackKey,
    playing: !!isPlaying,
    progressMs: localProgressMs,
    durationMs: Number(currentTrack.durationMs) || 0 // 0: no timeline, end = track change
  };
}

async function sleepTimerPause() {
  let ok = false;
  try {
    if (activeMusicService === "apple-music") {
      await window.lumen.controlAppleMusic("pause"); // throws if Music refused
      ok = true;
    } else if (activeMusicService === "universal") {
      ok = !!(await serviceControl("pause"));
    } else if (settings.connected) {
      ok = (await runSpotifyAction(() => window.lumen.pauseSpotify())).ok;
    }
  } catch {
    ok = false;
  }
  if (ok) {
    isPlaying = false;
    updatePlayPauseIcons(false);
  }
  setTimeout(() => pollActiveMusic(), 600);
  return ok;
}

function openSleepTimerSettings() {
  const tab = document.querySelector('.tab-btn[data-tab="tab-spotify"]');
  if (tab && !tab.classList.contains("active")) tab.click();
  $("settingsDrawer").classList.add("open");
  const btn = document.querySelector("#sleepTimerChoices .active") || document.querySelector("[data-sleep-choice]");
  if (btn) {
    btn.focus({ preventScroll: true });
    btn.scrollIntoView({ block: "nearest" });
  }
}

function initSleepTimer() {
  if (!window.LumenSleepTimer || sleepTimer) return;
  sleepTimer = window.LumenSleepTimer.mount({
    getPlayback: sleepTimerPlayback,
    refreshPlayback: async () => {
      await pollActiveMusic();
      return sleepTimerPlayback();
    },
    pause: sleepTimerPause,
    toast,
    report: (state) => {
      if (typeof window.lumen.reportSleepTimer === "function") window.lumen.reportSleepTimer(state);
    },
    // LUMEN 4.3 — Karaoke: once the music is paused (or nothing was playing), main stops
    // karaoke too, so the music app and the audio hardware can rest overnight. Not after a
    // failed pause: the song would go on with its vocals back.
    onFire: (_info, done) => {
      Promise.resolve(done).then((result) => {
        if ((result === "paused" || result === "idle") && typeof window.lumen.reportSleepTimerFired === "function") {
          window.lumen.reportSleepTimerFired();
        }
      }).catch(() => {});
    },
    openSettings: openSleepTimerSettings
  });
  if (typeof window.lumen.onSleepTimerCommand === "function") {
    window.lumen.onSleepTimerCommand((command) => sleepTimer.command(command));
  }
}

// ----------------------------------------------------
// PRO LICENSING & 5-MINUTE TRIAL LOGIC
// ----------------------------------------------------

async function initLicensingEngine() {
  try {
    const status = await window.lumen.getLicenseStatus();
    isPro = !!status.isPro;
    setTrialRemaining(typeof status.remainingMs === "number" ? status.remainingMs : 300000);
    hardwareId = status.hardwareId || "UNKNOWN";

    const modalHwId = $("modalHardwareId");
    if (modalHwId) modalHwId.textContent = hardwareId;

    if (isPro) {
      applyProState();
    } else {
      startTrialCountdown();
    }
  } catch (err) {
    console.warn("Licensing init error:", err);
  }

  // Subscribe to license updates
  window.lumen.onLicenseUpdated((data) => {
    if (data.isPro) {
      isPro = true;
      applyProState();
      hideProModal();
      toast("LUMEN PRO Activated Permanently! Enjoy unlimited immersion.");
    }
  });

  // Modal Buttons
  const btnClose = $("btnCloseProModal");
  if (btnClose) {
    btnClose.onclick = () => {
      hideProModal();
    };
  }

  const trialPill = $("trialPill");
  if (trialPill) {
    trialPill.onclick = () => {
      showProModal();
    };
  }

  const btnBuy = $("btnBuyPro");
  if (btnBuy) {
    btnBuy.onclick = () => {
      window.lumen.openExternal("https://alok2709-dev.github.io/LUMEN/#pricing");
    };
  }

  const btnActivate = $("btnActivateKey");
  const licenseInput = $("licenseKeyInput");
  const licenseMsg = $("licenseMsg");

  if (btnActivate && licenseInput) {
    btnActivate.onclick = async () => {
      const key = licenseInput.value.trim();
      if (!key) {
        if (licenseMsg) {
          licenseMsg.textContent = "Please enter your license key.";
          licenseMsg.className = "pro-msg error";
        }
        return;
      }
      btnActivate.textContent = "Verifying...";
      btnActivate.disabled = true;

      try {
        const res = await window.lumen.activateLicense(key);
        if (res.success) {
          if (licenseMsg) {
            licenseMsg.textContent = res.message;
            licenseMsg.className = "pro-msg success";
          }
          isPro = true;
          applyProState();
          setTimeout(() => {
            hideProModal();
          }, 1500);
        } else {
          if (licenseMsg) {
            licenseMsg.textContent = res.error || "Invalid License Key.";
            licenseMsg.className = "pro-msg error";
          }
        }
      } catch (err) {
        if (licenseMsg) {
          licenseMsg.textContent = err.message;
          licenseMsg.className = "pro-msg error";
        }
      } finally {
        btnActivate.textContent = "Activate License";
        btnActivate.disabled = false;
      }
    };
  }
}

function showProModal() {
  // LUMEN 4.3: the karaoke popover must not stay open (and keep Tab) under the modal
  if (karaoke && karaoke.isOpen()) karaoke.close({ keepFocus: true });
  const modal = $("proModal");
  if (modal) modal.style.display = "flex";
}

function hideProModal() {
  const modal = $("proModal");
  if (modal) modal.style.display = "none";
}

function applyProState() {
  const trialPill = $("trialPill");
  const trialTimerText = $("trialTimerText");
  if (trialPill) {
    trialPill.classList.add("pro-active");
    trialPill.title = "LUMEN PRO Lifetime Active";
  }
  if (trialTimerText) {
    trialTimerText.textContent = "PRO ACTIVE ✓";
  }
  if (trialTimerInterval) {
    clearInterval(trialTimerInterval);
    trialTimerInterval = null;
  }
}

// The trial is counted against an absolute deadline (like the main process does), so sleep,
// throttled timers or a busy renderer can never stretch it
let trialEndsAt = 0;

function setTrialRemaining(ms) {
  trialRemainingMs = Math.max(0, Number(ms) || 0);
  trialEndsAt = Date.now() + trialRemainingMs;
}

async function refreshLicenseStatus() {
  try {
    const status = await window.lumen.getLicenseStatus();
    isPro = !!status.isPro;
    if (isPro) {
      applyProState();
      return;
    }
    setTrialRemaining(typeof status.remainingMs === "number" ? status.remainingMs : 0);
    updateTrialDisplay();
    if (trialRemainingMs <= 0 && trialTimerInterval) {
      clearInterval(trialTimerInterval);
      trialTimerInterval = null;
    }
  } catch (err) {
    console.warn("License status refresh failed:", err);
  }
}

function startTrialCountdown() {
  updateTrialDisplay();
  if (trialTimerInterval) clearInterval(trialTimerInterval);
  trialTimerInterval = setInterval(() => {
    if (isPro) {
      clearInterval(trialTimerInterval);
      return;
    }
    // Never goes up (a clock rolled back can't extend it) and never lags behind sleep
    trialRemainingMs = Math.max(0, Math.min(trialRemainingMs - 1000, trialEndsAt - Date.now()));
    updateTrialDisplay();
    if (trialRemainingMs <= 0) {
      clearInterval(trialTimerInterval);
      onTrialExpired();
    }
  }, 1000);
}

function updateTrialDisplay() {
  const trialTimerText = $("trialTimerText");
  if (!trialTimerText) return;
  if (trialRemainingMs <= 0) {
    trialTimerText.textContent = "TRIAL EXPIRED";
  } else {
    const totalSec = Math.floor(trialRemainingMs / 1000);
    const m = String(Math.floor(totalSec / 60)).padStart(2, "0");
    const s = String(totalSec % 60).padStart(2, "0");
    trialTimerText.textContent = `TRIAL: ${m}:${s}`;
  }
}

function onTrialExpired() {
  toast("Your 5-Minute Immersion Trial has Concluded.");
  if (settings.mode !== "desktop") {
    switchMode("desktop");
  }
  showProModal();
}

// ----------------------------------------------------
// DYNAMIC PILL WIRING
// ----------------------------------------------------

// Notch size / platform from main (measured MacBook notch, else a menu bar guess).
// Cached so entering the pill can lay it out before the first paint.
function refreshPillDisplayInfo() {
  if (!window.lumen || typeof window.lumen.getDisplayInfo !== "function") return Promise.resolve(null);
  return Promise.resolve()
    .then(() => window.lumen.getDisplayInfo())
    .then((info) => {
      if (!info || typeof info !== "object") return null;
      pillDisplayInfo = info;
      if (dynamicPill) dynamicPill.setNotch(info);
      return info;
    })
    .catch(() => null);
}

// Songs without lyrics get their title as the only "lyric" line. The pill treats
// that as no lyric: the notch island then stays as slim as the notch.
// stale: lyricLines still hold the previous song (see pillNoteTrack).
function pillLyricMeta(line) {
  const title = $("trackTitle")?.textContent || "";
  return {
    fallback: !!line && lyricLines.length === 1 && lyricLines[0] === line && line.time === 0 && line.text === title,
    stale: pillLyricsStale()
  };
}

// A new song keeps the previous song's lyricLines until fetchLyrics replaces them, and
// as its progress restarts the lyric engine picks one of those old lines again. The
// pill must not show it under the new title, so it shows the song itself until the
// new lyrics arrive (the notch island stays slim meanwhile).
function pillNoteTrack(title, artist) {
  const key = `${title}\n${artist}`;
  if (key === pillTrackKey) return;
  const first = pillTrackKey === null;
  pillTrackKey = key;
  if (first) return;
  pillStaleLines = lyricLines;
  pillStaleKey = currentTrackKey;
  // The pollers set currentTrackKey and start the lyric fetch right after this call, in
  // the same task. Decide once that has happened: a new song whose lyrics are loading
  // clears the old line at once (the engine may not pick a new line for a while). The
  // demo swaps lyricLines itself and a mere artist label change fetches nothing: both
  // keep their line.
  queueMicrotask(() => {
    if (pillLyricsStale()) {
      if (dynamicPill) dynamicPill.setLyric("", { stale: true });
    } else {
      pillStaleLines = null;
    }
  });
}

function pillLyricsStale() {
  if (!pillStaleLines) return false;
  if (lyricLines !== pillStaleLines) {
    pillStaleLines = null; // the new song's lyrics (or its title fallback) are in
    return false;
  }
  return currentTrackKey !== pillStaleKey;
}

// ----------------------------------------------------
// LUMEN 4.2 — Search & Play (PRO): Ctrl/⌘+K palette (src/search-palette.js)
// ----------------------------------------------------
// The palette owns its UI, keys and searches; this block only hands it LUMEN's state
// (music service, PRO / trial, Spotify policy notices, the Everywhere mouse handling).
let searchPalette = null;
try {
  if (window.LumenSearchPalette && window.lumen) {
    searchPalette = window.LumenSearchPalette.create({
      lumen: window.lumen,
      getSettings: () => settings,
      getMode: () => settings.mode || "desktop",
      getService: () => activeMusicService,
      getPlatform: () => (window.lumen.getPlatform ? window.lumen.getPlatform() : "win32"),
      // System Media: the app playing right now picks where "auto" hand-offs open
      getNowPlayingDevice: () => (activeMusicService === "universal" && currentTrack && currentTrack.device) || "",
      getSpotifyPolicy: () => ({ code: spotifyPolicyCode, source: spotifyPolicySource }),
      canUsePro: () => isPro || trialRemainingMs > 0,
      showProModal,
      toast,
      switchMode,
      saveSettings: (patch) => saveSettingsPatch(patch),
      lrclibHeaders,
      onSpotifyPolicy: (code, source) => handleSpotifyPolicyError(code, source),
      useSystemMedia: () => useSystemMediaInstead(), // free accounts: LUMEN follows the Spotify app itself
      isPointerHeld: () => !!everywherePointerIn || toastHoldsPointer || !!(window.LumenLyricCard && window.LumenLyricCard.isOpen()) ||
        !!(karaoke && karaoke.isOpen()), // LUMEN 4.3 — Karaoke popover
      // 4.2 integration: one overlay at a time, and a chosen song re-arms "End of this song"
      onOpen: () => {
        if (window.LumenLyricCard && window.LumenLyricCard.isOpen()) window.LumenLyricCard.closeMenu({ keepFocus: true });
        if (karaoke && karaoke.isOpen()) karaoke.close({ keepFocus: true }); // LUMEN 4.3 — Karaoke
      },
      onPlayChosen: () => { if (sleepTimer && sleepTimer.trackChosen) sleepTimer.trackChosen(); }
    });
  }
} catch (err) {
  console.warn("Search & Play unavailable:", err);
  searchPalette = null;
}

// ----------------------------------------------------
// LUMEN 4.2 — Lyric card (src/lyric-card.js): share the current line as a PNG
// ----------------------------------------------------
// Right-click the current lyric line (or press C) for Copy / Save. The card module reads
// what it needs once, when its menu opens. No card (null) in the Dynamic Pill, before a
// line is shown, for a song without lyrics (its title stands in for the line) or while a
// new song's lyrics load (the previous song's line is still on screen).
function lyricCardSnapshot() {
  if ((settings.mode || "desktop") === "pill") return null;
  const line = renderedLineRef;
  if (!line || !lyricLines.includes(line)) return null;
  const meta = pillLyricMeta(line);
  if (meta.fallback || meta.stale) return null;
  const colors = getTargetColors(); // the theme or the Chameleon palette, never mid-morph
  return {
    text: String(line.text || ""),
    title: $("trackTitle")?.textContent || "",
    artist: $("hudArtist")?.textContent || "",
    art: currentArtSrc,
    primary: colors.primary,
    secondary: colors.secondary,
    style: settings.lyricStyle || "reel-3d",
    romanize: settings.lyricRomanize // Hinglish lyrics, when that setting exists
  };
}

function setupLyricCard() {
  if (!window.LumenLyricCard) return;
  try {
    window.LumenLyricCard.init({
      snapshot: lyricCardSnapshot,
      toast,
      copy: (dataUrl) => window.lumen.copyLyricCard(dataUrl),
      save: (dataUrl, title) => window.lumen.saveLyricCard(dataUrl, title),
      fetchArtwork: (url) => window.lumen.fetchArtwork(url),
      canOpen: () => (settings.mode || "desktop") !== "pill" && $("proModal")?.style.display !== "flex" && !(searchPalette && searchPalette.isOpen()),
      // The click-through Everywhere overlay takes the mouse while the menu is open...
      holdPointer: () => {
        if (karaoke && karaoke.isOpen()) karaoke.close({ keepFocus: true }); // LUMEN 4.3: one overlay at a time
        if (settings.mode === "everywhere") window.lumen.setIgnoreMouse(false);
      },
      // ...and gives it back after, unless the pointer is on the HUD or an action toast
      releasePointer: () => {
        if (searchPalette && searchPalette.isOpen()) return; // the palette still needs the mouse
        if (karaoke && karaoke.isOpen()) return; // LUMEN 4.3 — Karaoke popover
        if (settings.mode === "everywhere" && settings.clickThrough && !everywherePointerIn && !toastHoldsPointer) {
          window.lumen.setIgnoreMouse(true);
        }
      }
    });
  } catch (err) {
    console.warn("Lyric card unavailable:", err);
  }
}

setupLyricCard();
// ---------------- end LUMEN 4.2 — Lyric card ----------------

// ----------------------------------------------------
// LUMEN 4.3 — Karaoke (Lite, macOS 14.2+) (src/karaoke.js)
// ----------------------------------------------------
// The 🎤 button (player controls + Everywhere HUD, shown only where main says karaoke is
// supported) and its popover. Main owns the helper; this hands the popover LUMEN's
// state: the music service, one overlay at a time, and the Everywhere mouse handling.
let karaoke = null;

function setupKaraoke() {
  if (!window.LumenKaraoke || !window.lumen) return;
  try {
    karaoke = window.LumenKaraoke.create({
      lumen: window.lumen,
      getMode: () => settings.mode || "desktop",
      getService: () => activeMusicService,
      toast,
      canOpen: () => (settings.mode || "desktop") !== "pill" && $("proModal")?.style.display !== "flex",
      // Every key belongs to the open search palette: V doesn't open the popover over it
      isKeyBlocked: () => !!(searchPalette && searchPalette.isOpen()),
      // One overlay at a time: the search palette and the lyric card menu close first, and
      // give focus back to where it was, so Esc on the popover returns there too
      closeOthers: () => {
        if (searchPalette && searchPalette.isOpen()) searchPalette.close();
        if (window.LumenLyricCard && window.LumenLyricCard.isOpen()) window.LumenLyricCard.closeMenu();
      },
      // The click-through Everywhere overlay takes the mouse while the popover is open...
      holdPointer: () => {
        if (settings.mode === "everywhere") window.lumen.setIgnoreMouse(false);
      },
      // ...and gives it back after, unless something else still needs it
      releasePointer: () => {
        if (searchPalette && searchPalette.isOpen()) return;
        if (window.LumenLyricCard && window.LumenLyricCard.isOpen()) return;
        if (settings.mode === "everywhere" && settings.clickThrough && !everywherePointerIn && !toastHoldsPointer) {
          window.lumen.setIgnoreMouse(true);
        }
      }
    });
  } catch (err) {
    console.warn("Karaoke unavailable:", err);
    karaoke = null;
  }
}

setupKaraoke();
// ---------------- end LUMEN 4.3 — Karaoke ----------------

// ----------------------------------------------------
// INITIALIZATION
// ----------------------------------------------------

// Style picker cards for the LUMEN 4.1 lyric themes (before setupEventListeners binds clicks)
function renderThemeStyleChoices() {
  const grid = document.querySelector(".style-choice-grid");
  if (!grid || !window.LumenLyricThemes) return;
  for (const theme of window.LumenLyricThemes.list()) {
    if (grid.querySelector(`[data-style="${theme.id}"]`)) continue;
    const btn = document.createElement("button");
    btn.className = `style-choice-btn style-choice-theme theme-choice-${theme.id}`;
    btn.dataset.style = theme.id;
    btn.innerHTML =
      `<span class="style-preview preview-${theme.id}" aria-hidden="true"></span>` +
      `<span class="btn-name">${escapeHtml(theme.name)} <span class="new-tag">NEW</span></span>` +
      `<span class="btn-sub">${escapeHtml(theme.tagline)}</span>`;
    grid.appendChild(btn);
  }
}

// Create the optional LUMEN 4.0 modules (each one fails soft)
function initLumenModules() {
  try {
    const canvas = $("constellationCanvas");
    if (window.ConstellationField && canvas) {
      constellation = new window.ConstellationField(canvas);
      constellation.setEnabled(false);
    }
  } catch (err) {
    console.warn("Constellation starfield unavailable:", err);
    constellation = null;
  }

  // LUMEN 4.1 lyric themes: scene host + one style picker card per registered theme
  try {
    if (window.LumenLyricThemes) {
      themeHost = new window.LumenLyricThemes.Host($("themeSceneCanvas"));
      renderThemeStyleChoices();
    }
  } catch (err) {
    console.warn("Lyric themes unavailable:", err);
    themeHost = null;
  }

  try {
    const container = $("appContainer");
    if (window.DynamicPill && container) {
      dynamicPill = new window.DynamicPill(container, {
        onPlayPause: () => controls.togglePlay && controls.togglePlay(),
        onNext: () => controls.nextTrack && controls.nextTrack(),
        onPrev: () => controls.prevTrack && controls.prevTrack(),
        onOffset: (delta) => adjustLyricOffset(delta),
        onExit: () => switchMode("desktop"),
        onHoverChange: (hovering) => {
          pillPointerInside = !!hovering;
          // The pill window is click-through except while the pointer is on the pill
          if (settings.mode === "pill") window.lumen.setIgnoreMouse(!hovering);
        }
      });
      dynamicPill.setVisible(false);
      // Learn the notch size early so the first switch to the pill needs no re-layout
      refreshPillDisplayInfo();
    }
  } catch (err) {
    console.warn("Dynamic Pill unavailable:", err);
    dynamicPill = null;
  }

  // Broken or blocked artwork (expired CDN link, corrupt thumbnail) falls back to the
  // bundled art instead of showing the browser's broken-image alt text
  ["albumArtImg", "hudArt"].forEach((id) => {
    const img = $(id);
    if (!img) return;
    img.addEventListener("error", () => {
      if (!/art\.svg$/.test(img.getAttribute("src") || "")) img.src = "art.svg";
    });
  });

  // Cache the seek track width so the handle can move with GPU transforms only
  const seekTrack = $("seekTrack");
  if (seekTrack) {
    const measure = () => { seekTrackWidth = seekTrack.clientWidth; };
    measure();
    if (window.ResizeObserver) new ResizeObserver(measure).observe(seekTrack);
  }
}

(async function init() {
  initLumenModules();
  setupEventListeners();

  try {
    const info = await window.lumen.getAppInfo();
    if (info) {
      if (info.version) {
        appVersion = info.version;
        setTextIfChanged("appVersionLabel", `v${info.version}`);
      }
      // Battery-aware refresh rate: applied with the settings just below
      if (typeof info.onBattery === "boolean") onBatteryPower = info.onBattery;
    }
  } catch (err) {
    console.warn("App info unavailable:", err);
  }

  const saved = await window.lumen.getSettings();
  applySettings(saved);
  await loadMonitorList();

  // Platform Specific Defaults (MacBook Notch & Apple Music)
  const platform = window.lumen.getPlatform ? window.lumen.getPlatform() : "win32";
  if (platform === "darwin") {
    applyMacLabels();
    // Auto-enable notch styling for MacBook screens
    if (saved.notchStyle === undefined) {
      document.body.classList.add("notch-active");
      const toggle = $("notchToggle");
      if (toggle) toggle.checked = true;
      saveSettingsPatch({ notchStyle: true });
    }
  }

  // Music service: the saved choice wins. Otherwise Spotify users keep Spotify and everyone
  // else gets Zero-Setup System Media (Windows SMTC / macOS Spotify + Music.app).
  let service = saved.musicService;
  if (!service) {
    service = saved.connected
      ? "spotify"
      : (platform === "win32" || platform === "darwin") ? "universal" : "spotify";
  }
  setServiceUI(service);

  // Initialize Anti-Tamper Licensing & 5-Minute Trial
  await initLicensingEngine();

  // Clock tick every second
  updateClock();
  setInterval(updateClock, 1000);

  // Initialize Web Audio API Loopback Analyzer
  await initAudioEngine();

  // Start the 120 FPS ProMotion delta-time loop (native refresh rate)
  if (!animationFrameId) animationFrameId = requestAnimationFrame(animationTick);

  // Poll the active music service (System Media 1.5s, Spotify / Apple Music 3.5s)
  pollActiveMusic();
  schedulePolling();
})();
