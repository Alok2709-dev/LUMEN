/* ==========================================================================
   LUMEN 3.0 — Renderer Process Engine
   Audio Reactive Visualizer, Reel 3D Kinetic Lyrics & Spotify Integration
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
let activeMusicService = "spotify"; // "spotify" | "apple-music"

// Web Audio API State
let audioCtx = null;
let analyserNode = null;
let audioStream = null;
let audioDataArray = null;
let beatHistory = [];
let audioActive = false;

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

// Update Real-time Frequency Spectrum & Dynamic Glow Variables
function processAudioReactivity() {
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

    // Beat Detection: Compare instantaneous bass with rolling average
    beatHistory.push(bassEnergy);
    if (beatHistory.length > 25) beatHistory.shift();
    const avgBass = beatHistory.reduce((a, b) => a + b, 0) / beatHistory.length;

    const beatThreshold = (settings.beatSensitivity ?? 1.1) * 1.25;
    if (bassEnergy > avgBass * beatThreshold && bassEnergy > 0.35) {
      beatFlash = Math.min(1, (bassEnergy - avgBass) * 2.2);
    }

    drawSpectrumCanvas(audioDataArray);
  } else {
    // Procedural Fallback Ambient Pulse (musical breathing)
    if (isPlaying) {
      const now = Date.now() / 1000;
      const speed = settings.pulseSpeed ?? 1.0;
      const sine = Math.sin(now * 2.5 * speed);
      bassEnergy = 0.35 + 0.3 * Math.max(0, sine);
      midEnergy = 0.3 + 0.2 * Math.cos(now * 1.8 * speed);
      trebleEnergy = 0.2 + 0.15 * Math.sin(now * 4.0 * speed);
      if (sine > 0.92) beatFlash = 0.5;
    } else {
      bassEnergy = 0.15;
      midEnergy = 0.15;
      trebleEnergy = 0.1;
      beatFlash = 0;
    }
  }

  // Apply multipliers from user settings
  const bassMulti = settings.bassSensitivity ?? 1.2;
  const computedBass = Math.min(2.5, 0.7 + bassEnergy * 0.9 * bassMulti);
  const computedMid = Math.min(2.0, 0.8 + midEnergy * 0.8);

  const rootStyle = document.documentElement.style;
  rootStyle.setProperty("--audio-bass-boost", computedBass.toFixed(3));
  rootStyle.setProperty("--audio-beat-flash", beatFlash.toFixed(3));
  rootStyle.setProperty("--audio-mid-boost", computedMid.toFixed(3));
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

  for (let i = 0; i < numBars; i++) {
    const val = data[i * 2] / 255;
    const barHeight = Math.max(3, val * (h - 8));
    const x = i * (barWidth + 2);
    const y = h - barHeight;

    const grad = ctx.createLinearGradient(0, y, 0, h);
    grad.addColorStop(0, settings.primaryColor || "#ff8a20");
    grad.addColorStop(1, settings.secondaryColor || "#ff3b00");

    ctx.fillStyle = grad;
    ctx.fillRect(x, y, barWidth, barHeight);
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

function renderCinematicLyrics(progressSec) {
  if (!lyricLines || lyricLines.length === 0) return;

  let activeIndex = 0;
  for (let i = 0; i < lyricLines.length; i++) {
    if (lyricLines[i].time <= progressSec) {
      activeIndex = i;
    }
  }

  const current = lyricLines[activeIndex];
  const prev = lyricLines[activeIndex - 1];
  const next = lyricLines[activeIndex + 1];

  const prevEl = $("lyricPrev");
  const currentEl = $("lyricCurrent");
  const nextEl = $("lyricNext");

  if (prevEl) prevEl.textContent = prev ? prev.text : "";
  if (nextEl) nextEl.textContent = next ? next.text : "";

  if (!current) return;

  const words = current.text.trim().split(/\s+/);
  const nextTime = next ? next.time : current.time + 4.5;
  const lineDuration = Math.max(1.8, nextTime - current.time);
  const timeIntoLine = Math.max(0, progressSec - current.time);
  const lineProgressFraction = Math.min(0.99, timeIntoLine / lineDuration);

  // Active word interpolation
  let activeWordIndex = 0;
  if (settings.wordHighlight !== false) {
    activeWordIndex = Math.min(words.length - 1, Math.floor(lineProgressFraction * words.length));
  }

  const styleMode = settings.lyricStyle || "reel-3d";

  if (styleMode === "reel-3d") {
    currentEl.innerHTML = words.map((w, idx) => {
      const styleClass = classifyWordStyle(w, idx, words.length);
      const isActive = idx <= activeWordIndex ? "active" : "";
      return `<span class="lyric-word ${styleClass} ${isActive}">${escapeHtml(w)}</span>`;
    }).join(" ");
  } else if (styleMode === "cinematic") {
    currentEl.innerHTML = words.map((w, idx) => {
      const isLit = idx <= activeWordIndex ? "color:#fff;text-shadow:0 0 25px #ffb834;" : "color:rgba(255,225,195,0.4);";
      return `<span style="display:inline-block;margin:0 4px;${isLit}">${escapeHtml(w)}</span>`;
    }).join(" ");
  } else {
    // Minimalist Gold
    currentEl.innerHTML = `<span style="color:#ffe082;text-shadow:0 0 20px rgba(255,224,130,0.5);">${escapeHtml(current.text)}</span>`;
  }
}

async function fetchLyrics(track, artist, album, durationMs) {
  const sourceLabel = $("lyricsSourceLabel");
  try {
    const url = new URL("https://lrclib.net/api/get");
    url.searchParams.set("track_name", track);
    url.searchParams.set("artist_name", artist);
    if (album) url.searchParams.set("album_name", album);
    if (durationMs) url.searchParams.set("duration", String(Math.round(durationMs / 1000)));

    const res = await fetch(url.toString(), {
      headers: { "Lrclib-Client": "LUMEN/3.0.0 (Windows Ambient Music Companion)" }
    });

    if (!res.ok) throw new Error("Lyrics not found on LRCLIB");
    const data = await res.json();

    if (data.syncedLyrics) {
      lyricLines = parseLrc(data.syncedLyrics);
      if (sourceLabel) sourceLabel.textContent = "SYNCED LYRICS · LRCLIB";
    } else if (data.plainLyrics) {
      lyricLines = data.plainLyrics.split(/\r?\n/).filter(Boolean).map((text, i) => ({
        time: i * 4.2,
        text
      }));
      if (sourceLabel) sourceLabel.textContent = "UNSYNCED LYRICS · ESTIMATED TIMING";
    } else {
      throw new Error("No lyrics available");
    }
  } catch (err) {
    console.warn("Lyrics fetch notice:", err.message);
    // Use fallback lyric line
    lyricLines = [{ time: 0, text: track }];
    if (sourceLabel) sourceLabel.textContent = "INSTRUMENTAL / METADATA ONLY";
  }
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

    // Update UI elements
    $("trackTitle").textContent = res.track;
    $("trackArtist").textContent = `${res.artist} · ${res.album}`;
    $("albumArtImg").src = res.image || "art.svg";
    $("hudTitle").textContent = res.track;
    $("hudArtist").textContent = res.artist;
    $("hudArt").src = res.image || "art.svg";

    $("sourceStatusText").textContent = isPlaying ? "NOW PLAYING · SPOTIFY" : "PAUSED · SPOTIFY";
    updatePlayPauseIcons(isPlaying);

    const trackKey = `${res.track}|${res.artist}`;
    if (trackKey !== currentTrackKey || force) {
      currentTrackKey = trackKey;
      await fetchLyrics(res.track, res.artist, res.album, res.durationMs);
    }
  } catch (err) {
    console.error("Spotify poll error:", err);
  }
}

async function pollAppleMusic(force = false) {
  try {
    const res = await window.lumen.currentAppleMusic();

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

    $("trackTitle").textContent = res.track;
    $("trackArtist").textContent = `${res.artist} · ${res.album || "Apple Music"}`;
    $("albumArtImg").src = "art.svg";
    $("hudTitle").textContent = res.track;
    $("hudArtist").textContent = res.artist;
    $("hudArt").src = "art.svg";

    $("sourceStatusText").textContent = isPlaying ? "NOW PLAYING · APPLE MUSIC " : "PAUSED · APPLE MUSIC ";
    updatePlayPauseIcons(isPlaying);

    const trackKey = `${res.track}|${res.artist}`;
    if (trackKey !== currentTrackKey || force) {
      currentTrackKey = trackKey;
      await fetchLyrics(res.track, res.artist, res.album, res.durationMs);
    }
  } catch (err) {
    console.warn("Apple Music poll warning:", err);
  }
}

async function pollActiveMusic(force = false) {
  if (activeMusicService === "apple-music") {
    await pollAppleMusic(force);
  } else {
    await pollSpotify(force);
  }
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
}

// ----------------------------------------------------
// DEMO MODE ENGINE (Showcases visual experience immediately)
// ----------------------------------------------------

function runDemoProgress() {
  const currentDemo = demoTracks[activeDemoIndex];
  isPlaying = true;

  const cycleTime = ((Date.now() - demoStartTime) / 1000) % (currentDemo.durationMs / 1000);
  localProgressMs = cycleTime * 1000;
  totalDurationMs = currentDemo.durationMs;

  $("trackTitle").textContent = currentDemo.track;
  $("trackArtist").textContent = `${currentDemo.artist} · ${currentDemo.album}`;
  $("hudTitle").textContent = currentDemo.track;
  $("hudArtist").textContent = currentDemo.artist;
  $("sourceStatusText").textContent = "LUMEN DEMO PREVIEW · SPOTIFY READY";
  updatePlayPauseIcons(true);

  lyricLines = currentDemo.lyrics;
  $("lyricsSourceLabel").textContent = "SIGNATURE DEMO · 3D KINETIC ENGINE";
}

// ----------------------------------------------------
// HIGH-PRECISION 60 FPS ANIMATION LOOP
// ----------------------------------------------------

function animationTick() {
  const now = Date.now();

  if (demoMode) {
    runDemoProgress();
  } else if (isPlaying) {
    const elapsedSinceSync = now - lastSyncTime;
    localProgressMs = Math.min(totalDurationMs, localProgressMs + 16.67);
  }

  // Update Seek Progress Bar & Timestamps
  const fraction = totalDurationMs > 0 ? Math.min(1, localProgressMs / totalDurationMs) : 0;
  const seekFill = $("seekFill");
  const seekHandle = $("seekHandle");
  if (seekFill) seekFill.style.width = `${fraction * 100}%`;
  if (seekHandle) seekHandle.style.left = `${fraction * 100}%`;

  $("timeElapsed").textContent = formatTime(localProgressMs);
  $("timeDuration").textContent = formatTime(totalDurationMs);

  // Render Cinematic Lyrics
  renderCinematicLyrics(localProgressMs / 1000);

  // Audio Reactivity
  processAudioReactivity();

  animationFrameId = requestAnimationFrame(animationTick);
}

// ----------------------------------------------------
// SETTINGS MANAGEMENT & LIVE APPLICATION
// ----------------------------------------------------

function applySettings(s) {
  settings = { ...settings, ...s };
  const doc = document.documentElement.style;

  // Colors & Glow
  const pColor = settings.primaryColor || "#ff8a20";
  const sColor = settings.secondaryColor || "#ff3b00";
  doc.setProperty("--primary-color", pColor);
  doc.setProperty("--secondary-color", sColor);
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

  // Set active display mode cards
  document.querySelectorAll(".mode-card").forEach(card => {
    card.classList.toggle("active", card.dataset.mode === (settings.mode || "desktop"));
  });

  document.querySelectorAll(".mode-pill").forEach(pill => {
    pill.classList.toggle("active", pill.dataset.mode === (settings.mode || "desktop"));
  });

  // Apply Mode to Body
  setModeUI(settings.mode || "desktop");
}

async function saveSettingsPatch(patch) {
  const updated = await window.lumen.saveSettings(patch);
  applySettings(updated);
}

// ----------------------------------------------------
// DISPLAY MODES & MULTI-MONITOR
// ----------------------------------------------------

function setModeUI(mode) {
  document.body.className = `mode-${mode}`;
  if (settings.notchStyle) document.body.classList.add("notch-active");

  document.querySelectorAll(".mode-pill").forEach(p => p.classList.toggle("active", p.dataset.mode === mode));
  document.querySelectorAll(".mode-card").forEach(c => c.classList.toggle("active", c.dataset.mode === mode));
}

let isPro = false;
let trialRemainingMs = 300000;
let trialTimerInterval = null;
let hardwareId = "";

async function switchMode(mode) {
  if (!isPro && trialRemainingMs <= 0 && mode !== "desktop") {
    toast("Trial expired. Unlock LUMEN Pro (₹199) for Everywhere & Lock Screen modes.");
    showProModal();
    return;
  }
  await window.lumen.setMode(mode);
  settings.mode = mode;
  setModeUI(mode);
  toast(`Switched to ${mode.toUpperCase()} Mode`);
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
  document.querySelectorAll(".mode-pill").forEach(btn => {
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
      if ($("settingsDrawer").classList.contains("open")) {
        $("settingsDrawer").classList.remove("open");
      } else if (settings.mode === "ambient-lock" || settings.mode === "everywhere") {
        switchMode("desktop");
      }
    }
  });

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

  $("ctlPlayPause").onclick = togglePlay;
  $("hudPlay").onclick = togglePlay;
  $("ctlNext").onclick = nextTrack;
  $("hudNext").onclick = nextTrack;
  $("ctlPrev").onclick = prevTrack;
  $("hudPrev").onclick = prevTrack;

  $("ctlShuffle").onclick = async () => {
    if (!demoMode && settings.connected) {
      const nextShuffle = !currentTrack?.shuffleState;
      await window.lumen.shuffleSpotify(nextShuffle);
      $("ctlShuffle").classList.toggle("active", nextShuffle);
      toast(`Shuffle ${nextShuffle ? "On" : "Off"}`);
    } else {
      $("ctlShuffle").classList.toggle("active");
      toast("Shuffle toggled");
    }
  };

  $("ctlRepeat").onclick = async () => {
    if (!demoMode && settings.connected) {
      const nextRepeat = currentTrack?.repeatState === "off" ? "context" : "off";
      await window.lumen.repeatSpotify(nextRepeat);
      $("ctlRepeat").classList.toggle("active", nextRepeat !== "off");
      toast(`Repeat ${nextRepeat !== "off" ? "On" : "Off"}`);
    } else {
      $("ctlRepeat").classList.toggle("active");
      toast("Repeat toggled");
    }
  };

  $("hudExit").onclick = () => switchMode("desktop");

  // Music Service Switcher (Spotify vs Apple Music)
  const btnSpotify = $("btnServiceSpotify");
  const btnAppleMusic = $("btnServiceAppleMusic");
  const spotifySection = $("spotifyConfigSection");
  const appleMusicSection = $("appleMusicConfigSection");

  const setServiceUI = (service) => {
    activeMusicService = service;
    if (btnSpotify) btnSpotify.classList.toggle("active", service === "spotify");
    if (btnAppleMusic) btnAppleMusic.classList.toggle("active", service === "apple-music");
    if (spotifySection) spotifySection.style.display = service === "spotify" ? "block" : "none";
    if (appleMusicSection) appleMusicSection.style.display = service === "apple-music" ? "block" : "none";
  };

  if (btnSpotify) {
    btnSpotify.onclick = () => {
      setServiceUI("spotify");
      saveSettingsPatch({ musicService: "spotify" });
      toast("Music Service: Spotify Active");
      pollActiveMusic(true);
    };
  }

  if (btnAppleMusic) {
    btnAppleMusic.onclick = () => {
      setServiceUI("apple-music");
      saveSettingsPatch({ musicService: "apple-music" });
      toast("Music Service: Apple Music Active ");
      pollActiveMusic(true);
    };
  }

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
      const isMac = data.isMac || (window.lumen.getPlatform && window.lumen.getPlatform() === "darwin");
      if (isMac) {
        updateStatusText.textContent = `Update v${data.version} available! Click below to download DMG:`;
        if (btnInstallUpdate) {
          btnInstallUpdate.textContent = `Download Mac DMG (v${data.version}) ↗`;
          btnInstallUpdate.dataset.action = "download-dmg";
          btnInstallUpdate.dataset.url = data.macDownloadUrl || `https://github.com/Alok2709-dev/LUMEN/releases/latest`;
          btnInstallUpdate.style.display = "block";
        }
        if (updateProgressBar) updateProgressBar.style.display = "none";
        toast(`LUMEN v${data.version} available for Mac!`);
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
      updateStatusText.textContent = `LUMEN is currently up to date ✓ (v${data.version || '3.1.1'})`;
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
  window.lumen.onModeChanged((mode) => setModeUI(mode));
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
    trialRemainingMs = typeof status.remainingMs === "number" ? status.remainingMs : 300000;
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

function startTrialCountdown() {
  updateTrialDisplay();
  if (trialTimerInterval) clearInterval(trialTimerInterval);
  trialTimerInterval = setInterval(() => {
    if (isPro) {
      clearInterval(trialTimerInterval);
      return;
    }
    trialRemainingMs = Math.max(0, trialRemainingMs - 1000);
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

(async function init() {
  setupEventListeners();

  const saved = await window.lumen.getSettings();
  applySettings(saved);
  await loadMonitorList();

  // Platform Specific Defaults (MacBook Notch & Apple Music)
  const platform = window.lumen.getPlatform ? window.lumen.getPlatform() : "win32";
  if (platform === "darwin") {
    // Auto-enable notch styling for MacBook screens
    if (saved.notchStyle === undefined) {
      document.body.classList.add("notch-active");
      const toggle = $("notchToggle");
      if (toggle) toggle.checked = true;
      saveSettingsPatch({ notchStyle: true });
    }
    // Auto-select Apple Music if Spotify not connected
    if (!saved.connected && (!saved.musicService || saved.musicService === "apple-music")) {
      activeMusicService = "apple-music";
      const btnSpotify = $("btnServiceSpotify");
      const btnAppleMusic = $("btnServiceAppleMusic");
      const spotifySection = $("spotifyConfigSection");
      const appleMusicSection = $("appleMusicConfigSection");
      if (btnSpotify) btnSpotify.classList.remove("active");
      if (btnAppleMusic) btnAppleMusic.classList.add("active");
      if (spotifySection) spotifySection.style.display = "none";
      if (appleMusicSection) appleMusicSection.style.display = "block";
    }
  } else if (saved.musicService) {
    activeMusicService = saved.musicService;
  }

  // Initialize Anti-Tamper Licensing & 5-Minute Trial
  await initLicensingEngine();

  // Clock tick every second
  updateClock();
  setInterval(updateClock, 1000);

  // Initialize Web Audio API Loopback Analyzer
  await initAudioEngine();

  // Start 60 FPS Animation & Interpolation Loop
  animationTick();

  // Poll Active Music Service (Spotify or Apple Music) every 3.5 seconds
  pollActiveMusic();
  pollInterval = setInterval(pollActiveMusic, 3500);
})();
