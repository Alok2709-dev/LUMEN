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
let colorTween = null;
let dynamicPill = null;
let artPalette = null; // { primary, secondary } extracted from the current artwork
let paletteToken = 0;
let currentArtSrc = "";
let lastThemeTargetKey = "";
let prevChameleonState = null;
let uiMode = null; // mode currently rendered by setModeUI

// Lyrics Sync Offset nudges (LRC convention: + = lyrics earlier). Clamped to ±10s.
function adjustLyricOffset(delta) {
  const current = Number(settings.lyricOffset) || 0;
  const next = Math.max(-10, Math.min(10, Math.round((current + delta) * 10) / 10));
  settings.lyricOffset = next; // instant feedback; persisted below
  lyricRenderKey = "";
  saveSettingsPatch({ lyricOffset: next });
  toast(`Lyrics sync ${formatOffset(next)}${next > 0 ? " (earlier)" : next < 0 ? " (later)" : ""}`);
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

function toast(message) {
  const el = $("toastPill");
  if (!el) return;
  el.textContent = message;
  el.classList.add("show");
  clearTimeout(el._toastTimeout);
  el._toastTimeout = setTimeout(() => el.classList.remove("show"), 2800);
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
  if (dynamicPill) dynamicPill.setTrack({ title, artist, art: currentArtSrc });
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
  for (let i = 0; i < renderedWordEls.length; i++) {
    const el = renderedWordEls[i];
    el.classList.toggle(litClass, i <= activeWord);
    if (styleMode === "constellation") el.classList.toggle("current", i === activeWord);
  }
}

function renderCinematicLyrics(progressSec) {
  if (!lyricLines || lyricLines.length === 0) return;

  if (lyricLines !== lastLyricLinesRef) {
    lastLyricLinesRef = lyricLines;
    lyricsVersion++;
  }

  // Lyrics Sync Offset (LRC convention: positive = lyrics appear earlier)
  const t = progressSec + (Number(settings.lyricOffset) || 0);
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
    setTextIfChanged("lyricPrev", prev ? prev.text : "");
    setTextIfChanged("lyricNext", next ? next.text : "");
    buildLyricLine(current.text, styleMode);
    renderedActiveWord = -2;
    if (dynamicPill) dynamicPill.setLyric(current.text);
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

// Constellation: wire the sung word (and the two before it) into the starfield
function refreshConstellationAnchors() {
  const canvas = $("constellationCanvas");
  if (!constellation || !canvas) return;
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
      strength: strengths[k]
    });
  }
  constellation.setAnchors(anchors);
}

const LRCLIB_HEADERS = { "Lrclib-Client": "LUMEN/4.0.1 (Ambient Music Companion by Alok Shukla)" };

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
  const res = await fetch(url.toString(), { headers: LRCLIB_HEADERS, signal: AbortSignal.timeout(8000) });
  if (!res.ok) return null;
  return res.json();
}

// Fallback for sources without album/duration (browsers, YouTube Music): pick the closest match
async function lrclibSearch(track, artist, durationMs) {
  if (!track) return null;
  const url = new URL("https://lrclib.net/api/search");
  url.searchParams.set("track_name", track);
  if (artist) url.searchParams.set("artist_name", artist);
  const res = await fetch(url.toString(), { headers: LRCLIB_HEADERS, signal: AbortSignal.timeout(8000) });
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

async function pollSpotify(force = false) {
  try {
    const res = await window.lumen.currentSpotify();
    if (activeMusicService !== "spotify") return; // user switched service while this poll ran

    if (!res || !res.connected) {
      updateSpotifyStatusCard(false, res?.error || "Not Connected");
      demoMode = true;
      return;
    }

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
    const now = Date.now();
    lastSyncTime = now;
    localProgressMs = res.progressMs || 0;

    // Update UI elements (text/art only when changed)
    updateNowPlayingUI(res.track, res.artist, res.album, res.image);

    setTextIfChanged("sourceStatusText", isPlaying ? "NOW PLAYING · SPOTIFY" : "PAUSED · SPOTIFY");
    updatePlayPauseIcons(isPlaying);

    const trackKey = `${res.track}|${res.artist}`;
    if (trackKey !== currentTrackKey || force) {
      currentTrackKey = trackKey;
      fetchLyrics(res.track, res.artist, res.album, res.durationMs).catch(() => {});
    }
  } catch (err) {
    console.error("Spotify poll error:", err);
  }
}

async function pollAppleMusic(force = false) {
  try {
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

    const now = Date.now();
    lastSyncTime = now;
    localProgressMs = res.progressMs || 0;

    updateNowPlayingUI(res.track, res.artist, res.album || "Apple Music", res.image || "art.svg");

    $("sourceStatusText").textContent = isPlaying ? "NOW PLAYING · APPLE MUSIC " : "PAUSED · APPLE MUSIC ";
    updatePlayPauseIcons(isPlaying);

    const trackKey = `${res.track}|${res.artist}`;
    if (trackKey !== currentTrackKey || force) {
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
      localProgressMs = Math.max(0, res.progressMs);
    } else if (trackChanged) {
      localProgressMs = 0;
    }
    if (!totalDurationMs) totalDurationMs = Math.max(localProgressMs + 60000, 240000);

    updateNowPlayingUI(res.track, res.artist || sourceName, res.album || "", res.image || "art.svg");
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

// Route a playback action to whichever service is active
async function serviceControl(action, arg) {
  if (activeMusicService === "apple-music") return window.lumen.controlAppleMusic(action, arg);
  if (activeMusicService === "universal") return window.lumen.controlMedia(action, arg);
  return null;
}

function updateSpotifyStatusCard(connected, message) {
  const card = $("spotifyStatusCard");
  const title = $("spotifyStatusTitle");
  const sub = $("spotifyStatusSubtitle");

  if (!card || !title) return;
  if (connected) {
    card.classList.remove("disconnected");
    title.textContent = "Spotify Connected ✓";
    sub.textContent = "Live playback synchronized";
  } else {
    card.classList.add("disconnected");
    title.textContent = "Spotify Disconnected";
    sub.textContent = message || "Paste Client ID and click Connect";
  }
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
let appVersion = "4.0.1";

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

  // 60 FPS Battery Saver: pace frames to ~16.7ms even on 120/144/240Hz panels
  if (settings.frameRateMode === "battery" && lastRenderAt) {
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
  if (constellationActive && now >= anchorRefreshAt) {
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

  const offsetLabel = formatOffset(settings.lyricOffset);
  setTextIfChanged("lyricOffsetVal", offsetLabel);
  setTextIfChanged("quickOffsetVal", `SYNC ${offsetLabel}`);
  if (dynamicPill) dynamicPill.setOffset(Number(settings.lyricOffset) || 0);

  const frameRateSelect = $("frameRateSelect");
  if (frameRateSelect) frameRateSelect.value = settings.frameRateMode === "battery" ? "battery" : "auto";
  if (constellation) constellation.setQuality(settings.frameRateMode === "battery" ? "battery" : "high");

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

  document.querySelectorAll(".mode-switch-btn").forEach(p => p.classList.toggle("active", p.dataset.mode === mode));
  document.querySelectorAll(".mode-card").forEach(c => c.classList.toggle("active", c.dataset.mode === mode));

  syncConstellationState();

  if (dynamicPill) {
    dynamicPill.setVisible(mode === "pill");
    if (mode === "pill" && prevMode !== "pill") {
      // Dock around the MacBook notch (or top-center on Windows)
      window.lumen.getDisplayInfo().then((info) => {
        if (dynamicPill && info) dynamicPill.setNotch(info);
      }).catch(() => {});
      dynamicPill.setTrack({
        title: $("trackTitle")?.textContent || "LUMEN",
        artist: $("hudArtist")?.textContent || "",
        art: currentArtSrc || "art.svg"
      });
      dynamicPill.setPlaying(isPlaying);
      if (renderedLineRef) dynamicPill.setLyric(renderedLineRef.text);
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

  interactiveElements.forEach(el => {
    if (!el) return;
    el.addEventListener("mouseenter", () => {
      if (settings.mode === "everywhere") {
        window.lumen.setIgnoreMouse(false);
      }
    });
    el.addEventListener("mouseleave", () => {
      if (settings.mode === "everywhere" && settings.clickThrough) {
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
  bindClick("quickOffsetMinus", () => adjustLyricOffset(-0.5));
  bindClick("quickOffsetPlus", () => adjustLyricOffset(0.5));
  bindClick("lyricOffsetMinus", () => adjustLyricOffset(-0.5));
  bindClick("lyricOffsetPlus", () => adjustLyricOffset(0.5));
  bindClick("lyricOffsetReset", () => {
    saveSettingsPatch({ lyricOffset: 0 });
    toast("Lyrics sync offset reset");
  });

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
      const value = e.target.value === "battery" ? "battery" : "auto";
      lastRenderAt = 0;
      saveSettingsPatch({ frameRateMode: value });
      toast(value === "battery"
        ? "60 FPS Battery Saver on"
        : "ProMotion on: running at your display's native refresh rate");
    };
  }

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
    seekTrack.addEventListener("click", async (e) => {
      const rect = seekTrack.getBoundingClientRect();
      const fraction = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const targetMs = fraction * totalDurationMs;
      localProgressMs = targetMs;

      if (activeMusicService === "apple-music") {
        try {
          await window.lumen.controlAppleMusic("seek", targetMs);
        } catch (seekErr) {
          console.warn("Apple Music seek failed:", seekErr);
        }
      } else if (activeMusicService === "universal") {
        if (!demoMode) {
          const ok = await serviceControl("seek", targetMs).catch(() => false);
          if (!ok) toast("This app doesn't allow seeking from LUMEN");
        }
      } else if (!demoMode && settings.connected) {
        try {
          await window.lumen.seekSpotify(targetMs);
        } catch (seekErr) {
          console.warn("Spotify seek failed:", seekErr);
        }
      }
    });
  }

  // Playback Controls
  const togglePlay = async () => {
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
      try {
        if (isPlaying) await window.lumen.playSpotify();
        else await window.lumen.pauseSpotify();
      } catch (err) {
        toast(err.message);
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
      try {
        await window.lumen.nextSpotify();
        setTimeout(() => pollActiveMusic(true), 400);
      } catch (err) {
        toast(err.message);
      }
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
      try {
        await window.lumen.prevSpotify();
        setTimeout(() => pollActiveMusic(true), 400);
      } catch (err) {
        toast(err.message);
      }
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
      try {
        await window.lumen.shuffleSpotify(nextShuffle);
        $("ctlShuffle").classList.toggle("active", nextShuffle);
        toast(`Shuffle ${nextShuffle ? "On" : "Off"}`);
      } catch (err) {
        toast("Spotify couldn't change shuffle (is a device active?)");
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
      try {
        await window.lumen.repeatSpotify(nextRepeat);
        $("ctlRepeat").classList.toggle("active", nextRepeat !== "off");
        toast(`Repeat ${nextRepeat !== "off" ? "On" : "Off"}`);
      } catch (err) {
        toast("Spotify couldn't change repeat (is a device active?)");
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
    btn.onclick = () => {
      setServiceUI(service);
      // Fresh source: drop the previous service's song so the new one is picked up cleanly
      currentTrackKey = "";
      demoMode = true;
      saveSettingsPatch({ musicService: service });
      toast(message);
      pollActiveMusic(true);
      schedulePolling();
    };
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
      updateSpotifyStatusCard(true, "Spotify connected ✓");
      toast("Spotify connected successfully!");
      pollSpotify(true);
    } else {
      updateSpotifyStatusCard(false, data.error || "Connection failed");
      toast(data.error || "Spotify connection failed");
    }
  });

  window.lumen.onSettingsUpdated((data) => applySettings(data));
  window.lumen.onModeChanged((mode) => {
    setModeUI(mode);
    // Main re-sends the mode after a display change: re-measure the notch for the pill
    if (mode === "pill" && dynamicPill) {
      window.lumen.getDisplayInfo().then((info) => {
        if (dynamicPill && info) dynamicPill.setNotch(info);
      }).catch(() => {});
    }
  });
  window.lumen.onToast((msg) => toast(msg));
  window.lumen.onSpotifyTogglePlay(togglePlay);
  window.lumen.onSpotifyRemoteNext(nextTrack);
  window.lumen.onSpotifyRemotePrev(prevTrack);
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
// INITIALIZATION
// ----------------------------------------------------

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
          // The pill window is click-through except while the pointer is on the pill
          if (settings.mode === "pill") window.lumen.setIgnoreMouse(!hovering);
        }
      });
      dynamicPill.setVisible(false);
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
