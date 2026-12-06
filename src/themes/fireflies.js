/* ==========================================================================
   LUMEN 4.1 — Firefly Meadow Lyrics Theme
   LUMEN by Alok Shukla
   --------------------------------------------------------------------------
   A warm summer night in a meadow, drawn on the shared lyric theme canvas
   *behind* the lyrics while the "Firefly Meadow" lyric style is active.

   - 40..90 fireflies (by canvas area) wander on smooth, curving paths:
     each one steers with its own two-sine "noise", so there are no straight
     lines and nothing connects them. Depth layers: far ones small and dim,
     near ones larger, plus a few big soft out-of-focus fireflies up front.
   - Every firefly blinks on its own slow rhythm (fade in, hold, fade out,
     rest), warm yellow-green tinted toward the song colour (Chameleon too).
   - When a word is sung, a nearby firefly or two drift over and circle it
     lazily like little lanterns, then wander off again. The sung word gets a
     soft lantern glow that glides from word to word.
   - A strong beat sends a soft blink wave outward from the lyrics: fireflies
     flash in sync as it passes (like real synchronous fireflies).
   - Silhouetted grass and flower heads sway in the breeze at the bottom
     (three depth layers, pre-rendered tiles swayed with a cheap shear), over
     a deep green-blue meadow haze. Fireflies weave between the layers.
   - Everywhere mode (over the user's apps): fewer, dimmer fireflies, no
     meadow, and the area behind the lyrics is kept calm. Ambient Lock (pure
     black) gets the fullest scene. Reduced motion: a still meadow where the
     fireflies only breathe very slowly (never fully dark, nothing moves).

   Performance contract (LUMEN 120+ FPS engine):
   - Frame-rate independent: every motion is scaled by dt (clamped to 50 ms).
   - No shadowBlur / ctx.filter. Glows are pre-rendered radial-gradient
     sprites blitted with "lighter" compositing; grass is pre-rendered per
     size into a few tile variants and only re-transformed per frame.
   - No per-frame allocations in the hot path: all state lives in typed
     arrays allocated once; sprites are rebuilt only when a colour really
     changes, grass tiles only when the canvas size changes (throttled).
   - Particle counts scale with canvas area and quality, with hard caps;
     "battery" quality keeps about half the fireflies and two grass layers.
   - Background is always cleared to transparent (Everywhere mode).

   Plain browser script (no bundler / modules). Registers itself with
   window.LumenLyricThemes (src/lyric-themes.js).
   ========================================================================== */

(function (root) {
  "use strict";

  const themes = root && root.LumenLyricThemes;
  if (!themes || typeof themes.register !== "function") return;

  // ----------------------------------------------------
  // TUNABLES
  // ----------------------------------------------------
  const MAX_FLIES = 90;              // hard cap (also typed-array capacity)
  const MIN_FLIES = 40;
  const AREA_PER_FLY = 19000;        // CSS px^2 per firefly at "high"
  const BATTERY_RATIO = 0.5;
  const EVERYWHERE_RATIO = 0.6;
  const AMBIENT_RATIO = 1.15;
  const MAX_BOKEH = 6;               // big out-of-focus fireflies up front
  const MAX_ANCHORS = 3;
  const GHOST = MAX_ANCHORS;          // extra lantern slot that fades out where a glow jumped away
  const ANCHOR_SLOTS = MAX_ANCHORS + 1;
  const MAX_DT = 0.05;               // seconds
  const SPRITE = 80;                 // firefly glow sprite (device px)
  const BOKEH_SPRITE = 96;
  const LANTERN_SPRITE = 128;
  const HAZE_W = 4;
  const HAZE_H = 128;
  const GRASS_LAYERS = 3;
  const GRASS_VARIANTS = 5;          // distinct tiles per layer (also drawn mirrored)
  const GRASS_TILE_W = 210;          // CSS px of ground per tile
  const GRASS_MAX_TILES = 40;
  const GRASS_MAX_SCALE = 1.5;       // tile backing-store scale cap
  const GRASS_REBUILD_GAP = 0.15;    // seconds between rebuilds while resizing
  const TURN = 1.25;                 // rad/s of wander steering
  const EDGE_TURN = 1.7;             // rad/s when turning back from an edge
  const BEAT_THRESHOLD = 0.62;
  const WAVE_COOLDOWN = 2.4;         // seconds between blink waves

  // Signature palette
  const FIREFLY = [232, 255, 138];   // #e8ff8a
  const LANTERN = [255, 196, 107];   // #ffc46b
  const MEADOW = [15, 56, 60];       // deep night-meadow green-blue
  const GRASS_COLORS = ["#0c2024", "#081619", "#03090b"];       // far -> near
  const FLOWER_COLORS = ["#0c2024", "#16312f", "#2a1d33"];      // mid: sage, near: dusk mauve

  const DEFAULT_PRIMARY = "#ff8a20";
  const DEFAULT_SECONDARY = "#ff3b00";

  // Per-mode look: fly count, alpha, extras
  function modeProfile(mode) {
    if (mode === "everywhere") return MODE_EVERYWHERE;
    if (mode === "ambient-lock") return MODE_AMBIENT;
    return MODE_DESKTOP;
  }
  const MODE_DESKTOP = { ratio: 1, alpha: 0.92, bokeh: 3, escorts: 5, grass: true, grassH: 0.115, haze: 0.9, lantern: 0.3, calm: 0.5, size: 1 };
  const MODE_AMBIENT = { ratio: AMBIENT_RATIO, alpha: 1, bokeh: 5, escorts: 6, grass: true, grassH: 0.15, haze: 1.15, lantern: 0.3, calm: 0.55, size: 1.08 };
  const MODE_EVERYWHERE = { ratio: EVERYWHERE_RATIO, alpha: 0.72, bokeh: 0, escorts: 2, grass: false, grassH: 0, haze: 0, lantern: 0.14, calm: 0.16, size: 0.92 };

  // ----------------------------------------------------
  // PURE HELPERS
  // ----------------------------------------------------

  function clamp01(v) {
    return v > 0 ? (v < 1 ? v : 1) : 0;
  }

  function smooth01(e) {
    return e * e * (3 - 2 * e);
  }

  // Small seeded PRNG (mulberry32)
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function next() {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function hexNibble(code) {
    if (code >= 48 && code <= 57) return code - 48;
    if (code >= 97 && code <= 102) return code - 87;
    if (code >= 65 && code <= 70) return code - 55;
    return -1;
  }

  // "#rgb", "#rrggbb" (with or without "#"), or "rgb(r, g, b)" into out[0..2]
  function parseColorInto(str, out) {
    if (typeof str !== "string") return false;
    const s = str.trim();
    if (/^rgba?\(/i.test(s)) {
      const m = s.match(/-?[\d.]+/g);
      if (!m || m.length < 3) return false;
      for (let c = 0; c < 3; c++) {
        const v = Math.round(Number(m[c]));
        if (!Number.isFinite(v)) return false;
        out[c] = v < 0 ? 0 : v > 255 ? 255 : v;
      }
      return true;
    }
    const p = s.charCodeAt(0) === 35 ? 1 : 0;
    const len = s.length - p;
    if (len === 3) {
      for (let c = 0; c < 3; c++) {
        const n = hexNibble(s.charCodeAt(p + c));
        if (n < 0) return false;
        out[c] = n * 17;
      }
      return true;
    }
    if (len === 6) {
      for (let c = 0; c < 3; c++) {
        const hi = hexNibble(s.charCodeAt(p + c * 2));
        const lo = hexNibble(s.charCodeAt(p + c * 2 + 1));
        if (hi < 0 || lo < 0) return false;
        out[c] = hi * 16 + lo;
      }
      return true;
    }
    return false;
  }

  function rgbToHsl(r, g, b, out) {
    r /= 255;
    g /= 255;
    b /= 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const l = (max + min) / 2;
    let h = 0;
    let s = 0;
    if (max !== min) {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h *= 60;
    }
    out[0] = h;
    out[1] = s;
    out[2] = l;
  }

  function hueToRgb(p, q, t) {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  }

  function hslToRgb(h, s, l, out) {
    h = (((h % 360) + 360) % 360) / 360;
    if (s === 0) {
      out[0] = out[1] = out[2] = Math.round(l * 255);
      return;
    }
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    out[0] = Math.round(hueToRgb(p, q, h + 1 / 3) * 255);
    out[1] = Math.round(hueToRgb(p, q, h) * 255);
    out[2] = Math.round(hueToRgb(p, q, h - 1 / 3) * 255);
  }

  // Signature colour nudged toward the song colour: the hue moves along the
  // shortest arc (weighted by how saturated the song colour is) while the
  // signature saturation / lightness stay, so mixes never turn muddy grey.
  const _hslA = new Float32Array(3);
  const _hslB = new Float32Array(3);
  function tintToward(base, tint, t, out) {
    rgbToHsl(base[0], base[1], base[2], _hslA);
    rgbToHsl(tint[0], tint[1], tint[2], _hslB);
    const w = t * clamp01((_hslB[1] - 0.08) / 0.4);
    let dh = _hslB[0] - _hslA[0];
    if (dh > 180) dh -= 360;
    else if (dh < -180) dh += 360;
    const s = _hslA[1] + (Math.max(_hslA[1], _hslB[1]) - _hslA[1]) * w;
    hslToRgb(_hslA[0] + dh * w, s, _hslA[2], out);
  }

  function mix(a, b, t) {
    return Math.round(a + (b - a) * t);
  }

  function rgba(c, a) {
    return "rgba(" + c[0] + "," + c[1] + "," + c[2] + "," + a + ")";
  }

  function createSurface(w, h) {
    if (typeof document === "undefined" || !document.createElement) return null;
    const c = document.createElement("canvas");
    c.width = Math.max(1, w);
    c.height = Math.max(1, h);
    const ctx = c.getContext("2d");
    return ctx ? { canvas: c, ctx } : null;
  }

  function releaseSurface(s) {
    if (s && s.canvas) {
      s.canvas.width = 0;
      s.canvas.height = 0;
    }
  }

  // ----------------------------------------------------
  // SPRITE PAINTERS (run only when colours change)
  // ----------------------------------------------------

  // Firefly: tiny hot core, tinted inner glow, wide soft halo
  function paintFirefly(surface, c) {
    if (!surface) return;
    const ctx = surface.ctx;
    const r = SPRITE / 2;
    ctx.clearRect(0, 0, SPRITE, SPRITE);
    const hot = [mix(c[0], 255, 0.7), mix(c[1], 255, 0.7), mix(c[2], 240, 0.6)];
    const g = ctx.createRadialGradient(r, r, 0, r, r, r);
    g.addColorStop(0, "rgba(255,255,246,1)");
    g.addColorStop(0.07, rgba(hot, 1));
    g.addColorStop(0.13, rgba(c, 0.86));
    g.addColorStop(0.24, rgba(c, 0.46));
    g.addColorStop(0.4, rgba(c, 0.18));
    g.addColorStop(0.64, rgba(c, 0.05));
    g.addColorStop(1, rgba(c, 0));
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, SPRITE, SPRITE);
  }

  // Out-of-focus firefly close to the "camera": a soft glowing orb
  function paintBokeh(surface, c) {
    if (!surface) return;
    const ctx = surface.ctx;
    const r = BOKEH_SPRITE / 2;
    ctx.clearRect(0, 0, BOKEH_SPRITE, BOKEH_SPRITE);
    const warm = [mix(c[0], 255, 0.45), mix(c[1], 255, 0.45), mix(c[2], 225, 0.35)];
    const g = ctx.createRadialGradient(r, r, 0, r, r, r);
    g.addColorStop(0, rgba(warm, 0.75));
    g.addColorStop(0.3, rgba(c, 0.5));
    g.addColorStop(0.55, rgba(c, 0.24));
    g.addColorStop(0.78, rgba(c, 0.07));
    g.addColorStop(1, rgba(c, 0));
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, BOKEH_SPRITE, BOKEH_SPRITE);
  }

  // Lantern light: warm wide glow (drawn stretched behind the sung word)
  function paintLantern(surface, c) {
    if (!surface) return;
    const ctx = surface.ctx;
    const r = LANTERN_SPRITE / 2;
    ctx.clearRect(0, 0, LANTERN_SPRITE, LANTERN_SPRITE);
    const warm = [mix(c[0], 255, 0.5), mix(c[1], 238, 0.5), mix(c[2], 196, 0.45)];
    const g = ctx.createRadialGradient(r, r, 0, r, r, r);
    g.addColorStop(0, rgba(warm, 0.6));
    g.addColorStop(0.22, rgba(warm, 0.36));
    g.addColorStop(0.45, rgba(c, 0.13));
    g.addColorStop(0.72, rgba(c, 0.035));
    g.addColorStop(1, rgba(c, 0));
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, LANTERN_SPRITE, LANTERN_SPRITE);
  }

  // Meadow haze: transparent at the top, deep green-blue toward the ground,
  // with a faint warm band where the fireflies hover over the grass tops
  function paintHaze(surface, c, warm) {
    if (!surface) return;
    const ctx = surface.ctx;
    ctx.clearRect(0, 0, HAZE_W, HAZE_H);
    const g = ctx.createLinearGradient(0, 0, 0, HAZE_H);
    g.addColorStop(0, rgba(c, 0));
    g.addColorStop(0.35, rgba(c, 0.1));
    g.addColorStop(0.62, rgba(c, 0.26));
    g.addColorStop(0.8, rgba([mix(c[0], warm[0], 0.12), mix(c[1], warm[1], 0.12), mix(c[2], warm[2], 0.08)], 0.42));
    g.addColorStop(1, rgba(c, 0.55));
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, HAZE_W, HAZE_H);
  }

  // ----------------------------------------------------
  // GRASS TILE PAINTER (runs on resize only)
  // ----------------------------------------------------

  // One tile: blades whose base lies in [0, tileW), leaning into the pads.
  // Local coordinates: u in [-pad, tileW + pad], v in [-H, 0] (0 = ground).
  function paintGrassTile(surface, layer, variant, tileW, pad, H, scale, seed) {
    if (!surface) return;
    const ctx = surface.ctx;
    const rng = mulberry32(seed);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, surface.canvas.width, surface.canvas.height);
    ctx.setTransform(scale, 0, 0, scale, pad * scale, H * scale);

    const spacing = layer === 0 ? 2.6 : layer === 1 ? 3.4 : 4.6;
    const wMin = layer === 0 ? 1.3 : layer === 1 ? 1.8 : 2.4;
    const wMax = layer === 0 ? 2.6 : layer === 1 ? 3.4 : 4.8;
    const maxLean = (pad - 3) / H;
    const tuftF = 0.02 + rng() * 0.02;
    const tuftP = rng() * 6.28;

    // Blades, one path for the whole tile
    ctx.fillStyle = GRASS_COLORS[layer];
    ctx.beginPath();
    for (let u = rng() * spacing; u < tileW; u += spacing * (0.55 + rng() * 0.9)) {
      const tuft = 0.55 + 0.45 * Math.sin(u * tuftF + tuftP);
      const bh = H * (0.28 + 0.72 * Math.pow(rng(), 0.75) * (0.55 + 0.45 * tuft));
      const bw = wMin + (wMax - wMin) * rng();
      let lean = (rng() - 0.45) * 0.62;
      if (lean > maxLean) lean = maxLean;
      else if (lean < -maxLean) lean = -maxLean;
      const tipX = u + lean * bh;
      const cx = u + lean * bh * 0.3 + (rng() - 0.5) * bw * 2;
      const cy = -bh * (0.45 + rng() * 0.2);
      ctx.moveTo(u - bw * 0.5, 0.5);
      ctx.quadraticCurveTo(cx - bw * 0.28, cy, tipX, -bh);
      ctx.quadraticCurveTo(cx + bw * 0.28, cy, u + bw * 0.5, 0.5);
      ctx.closePath();
    }
    ctx.fill();
    // Ground line under this tile's own span (tiles meet here without shear)
    ctx.fillRect(-1, -2.5, tileW + 2, 3.5);

    // A few flower heads on the middle and near layers
    if (layer > 0) {
      const flowers = variant % 2 === 0 ? (layer === 2 ? 2 : 1) : (layer === 2 ? 1 : variant === 1 ? 0 : 1);
      for (let f = 0; f < flowers; f++) {
        const u = tileW * (0.12 + 0.76 * rng());
        const fh = H * (0.78 + 0.28 * rng());
        let lean = (rng() - 0.5) * 0.24;
        if (Math.abs(lean) * fh > pad - 8) lean = 0;
        const hx = u + lean * fh;
        const hy = -fh;
        ctx.strokeStyle = GRASS_COLORS[layer];
        ctx.lineWidth = layer === 2 ? 1.8 : 1.3;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(u, 0);
        ctx.quadraticCurveTo(u + lean * fh * 0.15 + (rng() - 0.5) * 6, hy * 0.5, hx, hy + 2);
        ctx.stroke();
        ctx.fillStyle = FLOWER_COLORS[layer];
        const kind = (variant + f + layer) % 3;
        const r = (layer === 2 ? 5.6 : 4) * (0.8 + 0.4 * rng());
        ctx.beginPath();
        if (kind === 0) {
          // Clover / dandelion puff
          ctx.arc(hx, hy, r, 0, Math.PI * 2);
          for (let k = 0; k < 7; k++) {
            const a = (k / 7) * Math.PI * 2 + rng() * 0.3;
            ctx.moveTo(hx + Math.cos(a) * r * 1.05 + r * 0.42, hy + Math.sin(a) * r * 1.05);
            ctx.arc(hx + Math.cos(a) * r * 1.05, hy + Math.sin(a) * r * 1.05, r * 0.42, 0, Math.PI * 2);
          }
        } else if (kind === 1) {
          // Little daisy
          for (let k = 0; k < 8; k++) {
            const a = (k / 8) * Math.PI * 2;
            const px = hx + Math.cos(a) * r * 0.95;
            const py = hy + Math.sin(a) * r * 0.95;
            ctx.moveTo(px + Math.cos(a) * r * 0.62, py + Math.sin(a) * r * 0.62);
            ctx.ellipse(px, py, r * 0.62, r * 0.3, a, 0, Math.PI * 2);
          }
          ctx.moveTo(hx + r * 0.5, hy);
          ctx.arc(hx, hy, r * 0.5, 0, Math.PI * 2);
        } else {
          // Nodding bud
          ctx.ellipse(hx, hy + r * 0.2, r * 0.75, r * 1.15, lean * 2 + 0.25, 0, Math.PI * 2);
        }
        ctx.fill();
      }
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  // ----------------------------------------------------
  // FIREFLY MEADOW SCENE
  // ----------------------------------------------------

  class FireflyMeadow {
    constructor(env) {
      this.env = env;
      this.ctx = env.ctx;
      this.canvas = env.canvas;
      this.w = 0;
      this.h = 0;
      this.dpr = 1;
      this.mode = env.mode === "everywhere" || env.mode === "ambient-lock" ? env.mode : "desktop";
      this.profile = modeProfile(this.mode);
      this.quality = "high";
      this.enabled = true;
      this.time = 0;
      this.rng = mulberry32((Math.random() * 4294967296) >>> 0);
      this.sizeK = 1;
      this.wasReduced = !!env.reducedMotion;

      // Fireflies (struct of arrays)
      const N = MAX_FLIES;
      this.count = 0;           // wanted
      this.used = 0;            // highest slot ever used + 1
      this.x = new Float32Array(N);
      this.y = new Float32Array(N);
      this.vx = new Float32Array(N);
      this.vy = new Float32Array(N);
      this.head = new Float32Array(N);
      this.spd = new Float32Array(N);
      this.depth = new Float32Array(N);
      this.rad = new Float32Array(N);
      this.homeY = new Float32Array(N);
      this.band = new Float32Array(N);
      this.f1 = new Float32Array(N);
      this.f2 = new Float32Array(N);
      this.p1 = new Float32Array(N);
      this.p2 = new Float32Array(N);
      this.bobF = new Float32Array(N);
      this.bobA = new Float32Array(N);
      this.layer = new Uint8Array(N);   // 0 far, 1 mid, 2 near
      this.tint = new Uint8Array(N);    // 0 firefly green, 1 lantern amber
      this.dead = new Uint8Array(N).fill(1);
      this.born = new Float32Array(N);
      // Blink cycle: stage 0 rise, 1 hold, 2 fall, 3 rest
      this.stage = new Uint8Array(N);
      this.st = new Float32Array(N);
      this.dRise = new Float32Array(N);
      this.dHold = new Float32Array(N);
      this.dFall = new Float32Array(N);
      this.dRest = new Float32Array(N);
      this.flash = new Float32Array(N);
      // Escort (a firefly circling a sung word)
      this.role = new Uint8Array(N);
      this.rT = new Uint8Array(N);
      this.rw = new Float32Array(N);
      this.rCx = new Float32Array(N);
      this.rCy = new Float32Array(N);
      this.rRx = new Float32Array(N);
      this.rRy = new Float32Array(N);
      this.rAng = new Float32Array(N);
      this.rOm = new Float32Array(N);
      this.rAge = new Float32Array(N);
      this.rLife = new Float32Array(N);
      // Drawn alpha / radius (computed in update, read in draw)
      this.da = new Float32Array(N);
      this.dr = new Float32Array(N);

      // Bokeh fireflies
      const B = MAX_BOKEH;
      this.bCount = 0;
      this.bUsed = 0;
      this.bx = new Float32Array(B);
      this.by = new Float32Array(B);
      this.bHead = new Float32Array(B);
      this.bSpd = new Float32Array(B);
      this.bRad = new Float32Array(B);
      this.bPh = new Float32Array(B);
      this.bF = new Float32Array(B);
      this.bBorn = new Float32Array(B);
      this.bDead = new Uint8Array(B).fill(1);
      this.bTint = new Uint8Array(B);

      // Lyric anchors: slot k follows anchor k (sung word, then the two before it)
      this.aX = new Float32Array(ANCHOR_SLOTS);
      this.aY = new Float32Array(ANCHOR_SLOTS);
      this.aW = new Float32Array(ANCHOR_SLOTS);
      this.aH = new Float32Array(ANCHOR_SLOTS);
      this.aTX = new Float32Array(ANCHOR_SLOTS);
      this.aTY = new Float32Array(ANCHOR_SLOTS);
      this.aTW = new Float32Array(ANCHOR_SLOTS);
      this.aTH = new Float32Array(ANCHOR_SLOTS);
      this.aS = new Float32Array(ANCHOR_SLOTS);
      this.aTS = new Float32Array(ANCHOR_SLOTS);
      this.aA = new Float32Array(ANCHOR_SLOTS);
      this.aT = new Float32Array(ANCHOR_SLOTS);
      this.lineY = 0;
      this.lastWordX = -1e9;
      this.lastWordY = -1e9;
      this.wordIndex = 0;

      // Blink wave
      this.waveOn = false;
      this.waveR = 0;
      this.waveX = 0;
      this.waveY = 0;
      this.waveSpeed = 600;
      this.waveMax = 1;
      this.sinceWave = WAVE_COOLDOWN;

      // Audio
      this.bass = 0;
      this.mid = 0;
      this.treble = 0;
      this.beat = 0;
      this.prevBeatRaw = 0;
      this.act = 0;

      // Colours
      this.prim = new Uint8Array(3);
      this.sec = new Uint8Array(3);
      this.tmp = new Uint8Array(3);
      parseColorInto(DEFAULT_PRIMARY, this.prim);
      parseColorInto(DEFAULT_SECONDARY, this.sec);
      this.primRaw = DEFAULT_PRIMARY;
      this.secRaw = DEFAULT_SECONDARY;
      this.colorDirty = true;
      this.cFly = [0, 0, 0];
      this.cAmber = [0, 0, 0];
      this.cLantern = [0, 0, 0];
      this.cHaze = [0, 0, 0];

      // Sprites
      this.sprFly = [createSurface(SPRITE, SPRITE), createSurface(SPRITE, SPRITE)];
      this.sprBokeh = [createSurface(BOKEH_SPRITE, BOKEH_SPRITE), createSurface(BOKEH_SPRITE, BOKEH_SPRITE)];
      this.sprLantern = createSurface(LANTERN_SPRITE, LANTERN_SPRITE);
      this.sprHaze = createSurface(HAZE_W, HAZE_H);
      this._rebuildSprites();

      // Grass: [layer][variant] tiles + a fixed tile order (variant + mirror)
      this.grass = [[], [], []];
      this.gH = new Float32Array(GRASS_LAYERS);
      this.gPad = new Float32Array(GRASS_LAYERS);
      this.gOff = new Float32Array(GRASS_LAYERS);
      this.gAmp = new Float32Array(GRASS_LAYERS);
      this.tileW = GRASS_TILE_W;
      this.gScale = 1;
      this.grassKey = "";
      this.grassDirty = false;
      this.sinceGrass = GRASS_REBUILD_GAP;
      this.grassSeed = (this.rng() * 1e9) >>> 0;
      this.tileOrder = new Uint8Array(GRASS_LAYERS * GRASS_MAX_TILES);
      for (let L = 0; L < GRASS_LAYERS; L++) {
        let prev = -1;
        for (let j = 0; j < GRASS_MAX_TILES; j++) {
          let v = Math.floor(this.rng() * GRASS_VARIANTS);
          if (v === prev) v = (v + 1 + Math.floor(this.rng() * (GRASS_VARIANTS - 1))) % GRASS_VARIANTS;
          prev = v;
          this.tileOrder[L * GRASS_MAX_TILES + j] = v + (this.rng() < 0.5 ? GRASS_VARIANTS : 0);
        }
        this.gOff[L] = GRASS_TILE_W * (0.21 + 0.31 * L);
      }

      if (env.width > 0 && env.height > 0) this.resize(env);
    }

    // ------------------------------------------------
    // HOST API
    // ------------------------------------------------

    resize(env) {
      const e = env || this.env;
      const w = e.width;
      const h = e.height;
      this.dpr = e.dpr || 1;
      if (!(w > 0) || !(h > 0)) return;
      const ow = this.w;
      const oh = this.h;
      if (ow > 0 && oh > 0 && (ow !== w || oh !== h)) {
        const sx = w / ow;
        const sy = h / oh;
        for (let i = 0; i < this.used; i++) {
          this.x[i] *= sx;
          this.y[i] *= sy;
          this.homeY[i] *= sy;
          this.band[i] *= sy;
          this.rCx[i] *= sx;
          this.rCy[i] *= sy;
        }
        for (let b = 0; b < this.bUsed; b++) {
          this.bx[b] *= sx;
          this.by[b] *= sy;
        }
        this.lineY *= sy;
      }
      this.w = w;
      this.h = h;
      if (!(this.lineY > 0)) this.lineY = h * 0.47;
      this.sizeK = Math.max(0.78, Math.min(1.3, Math.min(w, h) / 860));
      this.waveSpeed = Math.sqrt(w * w + h * h) * 0.42;
      this._applyCounts();
      this._markGrass();
    }

    setColors(primaryHex, secondaryHex) {
      if (primaryHex !== this.primRaw) {
        this.primRaw = primaryHex;
        if (parseColorInto(primaryHex, this.tmp) && !this._same(this.tmp, this.prim)) {
          this.prim.set(this.tmp);
          this.colorDirty = true;
        }
      }
      if (secondaryHex !== this.secRaw) {
        this.secRaw = secondaryHex;
        if (parseColorInto(secondaryHex, this.tmp) && !this._same(this.tmp, this.sec)) {
          this.sec.set(this.tmp);
          this.colorDirty = true;
        }
      }
    }

    setQuality(q) {
      const next = q === "battery" ? "battery" : "high";
      if (next === this.quality) return;
      this.quality = next;
      this._applyCounts();
      this._markGrass();
    }

    setMode(mode) {
      const next = mode === "everywhere" || mode === "ambient-lock" ? mode : "desktop";
      if (next === this.mode) return;
      this.mode = next;
      this.profile = modeProfile(next);
      this._applyCounts();
      this._markGrass();
      // Fewer escorts allowed now: let the extra ones wander off
      this._trimEscorts(this._escortCap());
    }

    setEnabled(on) {
      this.enabled = !!on;
      if (!this.enabled) {
        this.waveOn = false;
        this.beat = 0;
      }
    }

    setAnchors(list) {
      const n = list && list.length ? Math.min(list.length, MAX_ANCHORS) : 0;
      for (let k = 0; k < MAX_ANCHORS; k++) {
        const a = k < n ? list[k] : null;
        const x = a ? +a.x : NaN;
        const y = a ? +a.y : NaN;
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
          this.aT[k] = 0;
          continue;
        }
        const w = Number.isFinite(+a.w) && +a.w > 0 ? +a.w : 60;
        const h = Number.isFinite(+a.h) && +a.h > 0 ? +a.h : 40;
        const s = a.strength === undefined || a.strength === null ? 1 : clamp01(+a.strength);
        if (this.aA[k] >= 0.02) {
          // A long jump (new line, wrapped row): leave a fading ghost behind and
          // start fresh at the new word instead of sweeping across the text
          const jx = x - this.aX[k];
          const jy = y - this.aY[k];
          const lim = Math.max(140, 2.2 * Math.max(w, this.aW[k]));
          if (jx * jx + jy * jy > lim * lim) {
            if (this.aA[k] * this.aS[k] >= this.aA[GHOST] * this.aS[GHOST]) {
              this.aX[GHOST] = this.aTX[GHOST] = this.aX[k];
              this.aY[GHOST] = this.aTY[GHOST] = this.aY[k];
              this.aW[GHOST] = this.aTW[GHOST] = this.aW[k];
              this.aH[GHOST] = this.aTH[GHOST] = this.aH[k];
              this.aS[GHOST] = this.aTS[GHOST] = this.aS[k];
              this.aA[GHOST] = this.aA[k];
              this.aT[GHOST] = 0;
            }
            this.aA[k] = 0;
          }
        }
        if (this.aA[k] < 0.02) {
          // Was invisible: start right there instead of gliding from a stale spot
          this.aX[k] = x;
          this.aY[k] = y;
          this.aW[k] = w;
          this.aH[k] = h;
          this.aS[k] = s;
        }
        this.aTX[k] = x;
        this.aTY[k] = y;
        this.aTW[k] = w;
        this.aTH[k] = h;
        this.aTS[k] = s;
        this.aT[k] = 1;
        if (k === 0 && s >= 0.9) {
          const dx = x - this.lastWordX;
          const dy = y - this.lastWordY;
          if (dx * dx + dy * dy > 9) {
            this.lastWordX = x;
            this.lastWordY = y;
            this._recruitFor(x, y, w, h);
          }
        }
      }
    }

    onLine() {
      // The previous line's escorts finish their visit soon and wander off
      for (let i = 0; i < this.used; i++) {
        if (this.rT[i] !== 1) continue;
        const left = 0.5 + 0.7 * this.rng();
        if (this.rLife[i] - this.rAge[i] > left) this.rLife[i] = this.rAge[i] + left;
      }
      this.wordIndex = 0;
    }

    onWord(index) {
      this.wordIndex = index | 0;
    }

    frame(dtMs, audio, playing) {
      if (!this.enabled || this.w <= 0 || this.h <= 0 || !this.ctx) return;
      let dt = +dtMs / 1000;
      if (!(dt > 0)) dt = 0;
      else if (dt > MAX_DT) dt = MAX_DT;

      const reduced = !!this.env.reducedMotion;
      if (reduced !== this.wasReduced) {
        this.wasReduced = reduced;
        if (reduced) this._trimEscorts(0);
      }
      if (this.colorDirty) this._rebuildSprites();
      this.sinceGrass += dt;
      if (this.grassDirty && this.sinceGrass >= GRASS_REBUILD_GAP) this._buildGrass();

      this.time += dt;
      this._updateAudio(dt, audio, !!playing, reduced);
      this._updateAnchors(dt, reduced);
      this._updateFlies(dt, reduced);
      this._updateBokeh(dt, reduced);
      this._draw(reduced);
    }

    destroy() {
      this.enabled = false;
      releaseSurface(this.sprFly[0]);
      releaseSurface(this.sprFly[1]);
      releaseSurface(this.sprBokeh[0]);
      releaseSurface(this.sprBokeh[1]);
      releaseSurface(this.sprLantern);
      releaseSurface(this.sprHaze);
      this._releaseGrass();
      this.sprFly = [null, null];
      this.sprBokeh = [null, null];
      this.sprLantern = null;
      this.sprHaze = null;
    }

    // ------------------------------------------------
    // INTERNALS
    // ------------------------------------------------

    _same(a, b) {
      return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
    }

    _rebuildSprites() {
      const p = this.prim;
      tintToward(FIREFLY, p, 0.24, this.cFly);
      tintToward(LANTERN, p, 0.22, this.cAmber);
      tintToward(LANTERN, p, 0.32, this.cLantern);
      const s = this.sec;
      this.cHaze[0] = mix(MEADOW[0], s[0], 0.1);
      this.cHaze[1] = mix(MEADOW[1], s[1], 0.1);
      this.cHaze[2] = mix(MEADOW[2], s[2], 0.1);
      paintFirefly(this.sprFly[0], this.cFly);
      paintFirefly(this.sprFly[1], this.cAmber);
      paintBokeh(this.sprBokeh[0], this.cFly);
      paintBokeh(this.sprBokeh[1], this.cAmber);
      paintLantern(this.sprLantern, this.cLantern);
      paintHaze(this.sprHaze, this.cHaze, this.cLantern);
      this.colorDirty = false;
    }

    _flyTarget() {
      const area = this.w * this.h;
      let n = Math.round(area / AREA_PER_FLY);
      n = Math.max(MIN_FLIES, Math.min(MAX_FLIES, Math.round(n * this.profile.ratio)));
      if (this.quality === "battery") n = Math.round(n * BATTERY_RATIO);
      return Math.max(12, Math.min(MAX_FLIES, n));
    }

    _escortCap() {
      if (this.env.reducedMotion) return 0;
      const cap = this.profile.escorts;
      return this.quality === "battery" ? Math.min(cap, 3) : cap;
    }

    _applyCounts() {
      if (!(this.w > 0) || !(this.h > 0)) return;
      const target = this._flyTarget();
      this.count = target;
      for (let i = 0; i < target; i++) {
        if (this.dead[i]) this._initFly(i);
      }
      if (target > this.used) this.used = target;

      let bt = this.profile.bokeh;
      if (this.quality === "battery") bt = Math.min(bt, 1);
      this.bCount = bt;
      for (let b = 0; b < bt; b++) {
        if (this.bDead[b]) this._initBokeh(b);
      }
      if (bt > this.bUsed) this.bUsed = bt;
    }

    _initFly(i) {
      const rng = this.rng;
      const w = this.w;
      const h = this.h;
      const d = Math.pow(rng(), 1.5);
      const layer = d < 0.42 ? 0 : d < 0.82 ? 1 : 2;
      this.depth[i] = d;
      this.layer[i] = layer;
      // Most fireflies hover over the meadow; some roam higher, some at lyric height
      const zone = rng();
      if (zone < 0.22) {
        this.homeY[i] = h * (0.12 + 0.28 * rng());
        this.band[i] = h * (0.08 + 0.05 * rng());
      } else if (zone < 0.4) {
        this.homeY[i] = h * (0.42 + 0.18 * rng());
        this.band[i] = h * (0.07 + 0.05 * rng());
      } else {
        this.homeY[i] = h * (0.6 + 0.3 * rng());
        this.band[i] = h * (0.05 + 0.06 * rng());
      }
      this.x[i] = rng() * w;
      this.y[i] = this.homeY[i] + (rng() * 2 - 1) * this.band[i];
      this.head[i] = rng() * Math.PI * 2;
      const sp = (4 + 20 * d) * (0.75 + 0.5 * rng());
      this.spd[i] = sp;
      this.vx[i] = Math.cos(this.head[i]) * sp;
      this.vy[i] = Math.sin(this.head[i]) * sp * 0.7;
      const base = layer === 0 ? 6 + 3 * rng() : layer === 1 ? 10 + 5 * rng() : 15 + 8 * rng();
      this.rad[i] = base;
      this.f1[i] = 0.25 + 0.5 * rng();
      this.f2[i] = 0.8 + 0.9 * rng();
      this.p1[i] = rng() * 6.283;
      this.p2[i] = rng() * 6.283;
      this.bobF[i] = 0.8 + 0.9 * rng();
      this.bobA[i] = (3 + 6 * rng()) * (0.5 + d);
      this.tint[i] = rng() < 0.3 ? 1 : 0;
      this.born[i] = 0;
      this.dead[i] = 0;
      this.flash[i] = 0;
      this.role[i] = 0;
      this.rT[i] = 0;
      this.rw[i] = 0;
      this._newCycle(i, false);
      // Start somewhere random in the cycle so they don't blink in unison
      this.stage[i] = Math.floor(rng() * 4);
      this.st[i] = rng() * this._stageDur(i, this.stage[i]);
    }

    _initBokeh(b) {
      const rng = this.rng;
      this.bx[b] = rng() * this.w;
      this.by[b] = this.h * (0.2 + 0.7 * rng());
      this.bHead[b] = rng() * Math.PI * 2;
      this.bSpd[b] = 7 + 9 * rng();
      this.bRad[b] = 16 + 14 * rng();
      this.bPh[b] = rng() * 6.283;
      this.bF[b] = 0.35 + 0.35 * rng();
      this.bTint[b] = rng() < 0.3 ? 1 : 0;
      this.bBorn[b] = 0;
      this.bDead[b] = 0;
    }

    // Fresh durations for one blink cycle (seconds)
    _newCycle(i, quick) {
      const rng = this.rng;
      const slow = this.env.reducedMotion ? 4 : 1;
      if (quick) {
        this.dRise[i] = 0.16 + 0.06 * rng();
        this.dHold[i] = 0.12 + 0.14 * rng();
        this.dFall[i] = 0.7 + 0.4 * rng();
      } else {
        this.dRise[i] = (0.35 + 0.4 * rng()) * slow;
        this.dHold[i] = (0.3 + 0.9 * rng()) * slow;
        this.dFall[i] = (0.8 + 0.8 * rng()) * slow;
      }
      this.dRest[i] = (0.6 + 2.8 * rng()) * slow;
    }

    _stageDur(i, stage) {
      return stage === 0 ? this.dRise[i] : stage === 1 ? this.dHold[i] : stage === 2 ? this.dFall[i] : this.dRest[i];
    }

    // A sung word: call over the nearest free firefly (or two) to circle it
    _recruitFor(cx, cy, ww, wh) {
      const cap = this._escortCap();
      if (cap <= 0 || this.count === 0) return;
      let want = this.wordIndex === 0 || ww > 170 ? 2 : 1;
      if (want > cap) want = cap;
      for (let k = 0; k < want; k++) {
        // Free a slot: the escort that has stayed longest leaves first
        let active = 0;
        let oldest = -1;
        let oldestLeft = Infinity;
        for (let i = 0; i < this.used; i++) {
          if (this.rT[i] !== 1) continue;
          active++;
          const left = this.rLife[i] - this.rAge[i];
          if (left < oldestLeft) {
            oldestLeft = left;
            oldest = i;
          }
        }
        if (active >= cap && oldest >= 0) this._release(oldest);

        // Only fireflies already in the neighbourhood answer the call
        const reach = Math.min(460, 0.28 * Math.sqrt(this.w * this.w + this.h * this.h));
        let pick = -1;
        let best = reach * reach;
        for (let i = 0; i < this.count; i++) {
          if (this.role[i] || this.layer[i] === 0 || this.born[i] < 0.5) continue;
          const dx = this.x[i] - cx;
          const dy = this.y[i] - cy;
          const d2 = dx * dx + dy * dy;
          if (d2 < best) {
            best = d2;
            pick = i;
          }
        }
        if (pick < 0) return;
        const r = this.rng();
        this.role[pick] = 1;
        this.rT[pick] = 1;
        this.rCx[pick] = cx;
        this.rCy[pick] = cy;
        this.rRx[pick] = ww * 0.5 + 12 + 18 * r;
        this.rRy[pick] = wh * 0.5 + 6 + 12 * this.rng();
        this.rAng[pick] = Math.atan2((this.y[pick] - cy) / this.rRy[pick], (this.x[pick] - cx) / this.rRx[pick]);
        this.rOm[pick] = (r < 0.5 ? -1 : 1) * (0.55 + 0.5 * this.rng());
        this.rAge[pick] = 0;
        this.rLife[pick] = 2.6 + 2 * this.rng();
      }
    }

    // Escort leaves: heads away from the word and resumes its own rhythm
    _release(i) {
      this.rT[i] = 0;
      this.head[i] = Math.atan2(this.y[i] - this.rCy[i], this.x[i] - this.rCx[i]) + (this.rng() - 0.5) * 1.2;
    }

    _trimEscorts(cap) {
      let active = 0;
      for (let i = 0; i < this.used; i++) {
        if (this.rT[i] !== 1) continue;
        active++;
        if (active > cap) this._release(i);
      }
    }

    _markGrass() {
      this.grassDirty = true;
    }

    _releaseGrass() {
      for (let L = 0; L < GRASS_LAYERS; L++) {
        const tiles = this.grass[L];
        for (let v = 0; v < tiles.length; v++) releaseSurface(tiles[v]);
        this.grass[L] = [];
      }
      this.grassKey = "";
    }

    // Grass tiles depend on the canvas height, dpr and which layers show
    _buildGrass() {
      this.grassDirty = false;
      this.sinceGrass = 0;
      const show = this.profile.grass;
      if (!show || !(this.w > 0) || !(this.h > 0)) {
        if (!show) this._releaseGrass();
        return;
      }
      const h = this.h;
      const nearH = Math.round(Math.max(56, Math.min(190, h * this.profile.grassH)));
      const scale = Math.min(GRASS_MAX_SCALE, this.dpr);
      const tileW = Math.max(GRASS_TILE_W, Math.ceil(this.w / (GRASS_MAX_TILES - 2)));
      const firstLayer = this.quality === "battery" ? 1 : 0;
      const key = nearH + "|" + scale + "|" + tileW + "|" + firstLayer;
      if (key === this.grassKey) return;
      this._releaseGrass();
      this.grassKey = key;
      this.tileW = tileW;
      const heights = [0.6, 0.8, 1];
      const amps = [0.05, 0.065, 0.08];
      for (let L = firstLayer; L < GRASS_LAYERS; L++) {
        const H = Math.round(nearH * heights[L]);
        const pad = Math.ceil(H * 0.34) + 6;
        this.gH[L] = H;
        this.gPad[L] = pad;
        this.gAmp[L] = amps[L];
        const tiles = [];
        const cw = Math.ceil((tileW + pad * 2) * scale);
        const ch = Math.ceil(H * scale);
        for (let v = 0; v < GRASS_VARIANTS; v++) {
          const s = createSurface(cw, ch);
          paintGrassTile(s, L, v, tileW, pad, H, scale, this.grassSeed + L * 7919 + v * 104729);
          tiles.push(s);
        }
        this.grass[L] = tiles;
      }
    }

    _updateAudio(dt, audio, playing, reduced) {
      const bassRaw = audio ? clamp01(+audio.bass) : 0;
      const midRaw = audio ? clamp01(+audio.mid) : 0;
      const trebRaw = audio ? clamp01(+audio.treble) : 0;
      const beatRaw = audio ? clamp01(+audio.beat) : 0;
      const kAtk = 1 - Math.exp(-dt / 0.06);
      const kRel = 1 - Math.exp(-dt / 0.3);
      this.bass += (bassRaw - this.bass) * (bassRaw > this.bass ? kAtk : kRel);
      this.mid += (midRaw - this.mid) * (midRaw > this.mid ? kAtk : kRel);
      this.treble += (trebRaw - this.treble) * (trebRaw > this.treble ? kAtk : kRel);
      const decay = this.beat * Math.exp(-dt / 0.2);
      this.beat = beatRaw > decay ? beatRaw : decay;
      this.act += ((playing ? 1 : 0) - this.act) * (1 - Math.exp(-dt / 1.1));

      // Soft synchronized blink wave on a fresh strong beat
      this.sinceWave += dt;
      const rising = beatRaw > this.prevBeatRaw || this.prevBeatRaw <= BEAT_THRESHOLD;
      if (playing && !reduced && beatRaw > BEAT_THRESHOLD && rising && this.sinceWave >= WAVE_COOLDOWN && this.act > 0.5) {
        this.sinceWave = 0;
        this.waveOn = true;
        this.waveR = 0;
        if (this.aA[0] > 0.1) {
          this.waveX = this.aX[0];
          this.waveY = this.aY[0];
        } else {
          this.waveX = this.w * 0.5;
          this.waveY = this.lineY;
        }
        const fx = this.waveX > this.w * 0.5 ? this.waveX : this.w - this.waveX;
        const fy = this.waveY > this.h * 0.5 ? this.waveY : this.h - this.waveY;
        this.waveMax = Math.sqrt(fx * fx + fy * fy) + 40;
      }
      this.prevBeatRaw = beatRaw;
    }

    _updateAnchors(dt, reduced) {
      const kGlide = 1 - Math.exp(-dt / (reduced ? 0.9 : 0.16));
      const kFade = 1 - Math.exp(-dt / (reduced ? 0.9 : 0.35));
      for (let k = 0; k < ANCHOR_SLOTS; k++) {
        const t = this.aT[k];
        let a = this.aA[k];
        if (t === 0 && a === 0) continue;
        this.aX[k] += (this.aTX[k] - this.aX[k]) * kGlide;
        this.aY[k] += (this.aTY[k] - this.aY[k]) * kGlide;
        this.aW[k] += (this.aTW[k] - this.aW[k]) * kGlide;
        this.aH[k] += (this.aTH[k] - this.aH[k]) * kGlide;
        this.aS[k] += (this.aTS[k] - this.aS[k]) * kGlide;
        a += (t - a) * kFade;
        if (t === 0 && a < 0.004) a = 0;
        this.aA[k] = a;
      }
      // The line's height on screen (centre of the calm zone)
      const ty = this.aA[0] > 0.05 ? this.aTY[0] : this.h * 0.47;
      this.lineY += (ty - this.lineY) * (1 - Math.exp(-dt / (reduced ? 1.2 : 0.5)));
    }

    _updateFlies(dt, reduced) {
      const n = this.used;
      const count = this.count;
      const w = this.w;
      const h = this.h;
      const t = this.time;
      const act = this.act;
      const prof = this.profile;
      const x = this.x;
      const y = this.y;
      const vx = this.vx;
      const vy = this.vy;
      const born = this.born;
      const stage = this.stage;
      const st = this.st;
      const role = this.role;
      const rw = this.rw;

      const speedMul = (0.45 + 0.55 * act) * (1 + 0.22 * this.mid * act) * this.sizeK;
      const blinkRate = reduced ? 1 : (0.62 + 0.38 * act) * (1 + 0.15 * this.treble * act);
      const kVel = 1 - Math.exp(-dt / 0.45);
      const kBorn = 1 - Math.exp(-dt / 0.9);
      const kRwUp = 1 - Math.exp(-dt / 0.7);
      const kRwDown = 1 - Math.exp(-dt / 1.2);
      const kFlash = Math.exp(-dt / 0.5);
      const margin = 24;
      const seekMax = 190 * this.sizeK;
      const orbitMul = 0.6 + 0.4 * act;
      const alphaMode = prof.alpha * (0.82 + 0.18 * act);
      const sizeMode = prof.size * this.sizeK * (1 + 0.06 * this.bass * act);

      // Calm zone behind the lyrics (ellipse around the current line)
      const zx = w * 0.5;
      const zy = this.lineY;
      const zrx = Math.min(w * 0.4, 560);
      const zry = Math.max(50, Math.min(h * 0.15, 150));
      const calmMin = prof.calm;

      // Blink wave front (this frame's ring)
      let waveOn = this.waveOn;
      let wr0 = 0;
      let wr1 = 0;
      if (waveOn) {
        const r0 = this.waveR;
        const r1 = r0 + this.waveSpeed * dt;
        this.waveR = r1;
        wr0 = r0 * r0;
        wr1 = r1 * r1;
        if (r1 > this.waveMax) this.waveOn = false;
      }
      const wx = this.waveX;
      const wy = this.waveY;

      for (let i = 0; i < n; i++) {
        const want = i < count ? 1 : 0;
        let b = born[i];
        if (want === 0 && b === 0) continue;
        b += (want - b) * kBorn;
        if (want === 0 && b < 0.004) {
          born[i] = 0;
          this.dead[i] = 1;
          role[i] = 0;
          this.rT[i] = 0;
          rw[i] = 0;
          this.da[i] = 0;
          continue;
        }
        born[i] = b;

        let px = x[i];
        let py = y[i];

        // --- Escort bookkeeping ---
        let r = rw[i];
        if (role[i]) {
          if (this.rT[i] === 1) {
            // The visit clock runs at full speed only once it is near its word
            const ex = (px - this.rCx[i]) / this.rRx[i];
            const ey = (py - this.rCy[i]) / this.rRy[i];
            this.rAge[i] += ex * ex + ey * ey < 2.6 ? dt : dt * 0.3;
            if (this.rAge[i] >= this.rLife[i] || want === 0) this._release(i);
          }
          const target = this.rT[i];
          r += (target - r) * (target > r ? kRwUp : kRwDown);
          if (target === 0 && r < 0.01) {
            r = 0;
            role[i] = 0;
          }
          rw[i] = r;
          this.rAng[i] += this.rOm[i] * orbitMul * dt;
        }

        // --- Movement: smooth wander steering (no straight lines) ---
        if (!reduced) {
          let hd = this.head[i];
          const nz = Math.sin(t * this.f1[i] + this.p1[i]) * 0.65 + Math.sin(t * this.f2[i] + this.p2[i]) * 0.35;
          hd += nz * TURN * dt;
          // Turn back toward the comfort region (screen edges, home altitude)
          let ix = 0;
          let iy = 0;
          if (px < margin) ix = 1;
          else if (px > w - margin) ix = -1;
          const hy = this.homeY[i];
          const bd = this.band[i];
          if (py < hy - bd || py < margin) iy = 1;
          else if (py > hy + bd || py > h - margin) iy = -1;
          if (ix !== 0 || iy !== 0) {
            const cross = Math.cos(hd) * iy - Math.sin(hd) * ix;
            hd += (cross >= 0 ? 1 : -1) * EDGE_TURN * dt;
          }
          if (hd > 31.4 || hd < -31.4) hd %= 6.2832;
          this.head[i] = hd;

          const sp = this.spd[i] * speedMul;
          let dvx = Math.cos(hd) * sp;
          let dvy = Math.sin(hd) * sp * 0.72 + Math.cos(t * this.bobF[i] + this.p2[i]) * this.bobA[i];
          if (r > 0) {
            // Lazy orbit around the sung word
            const ox = this.rCx[i] + this.rRx[i] * Math.cos(this.rAng[i]);
            const oy = this.rCy[i] + this.rRy[i] * Math.sin(this.rAng[i]);
            let sx = (ox - px) * 1.8;
            let sy = (oy - py) * 1.8;
            const sm = sx * sx + sy * sy;
            if (sm > seekMax * seekMax) {
              const k = seekMax / Math.sqrt(sm);
              sx *= k;
              sy *= k;
            }
            const keep = 1 - 0.85 * r;
            dvx = dvx * keep + sx * r;
            dvy = dvy * keep + sy * r;
          }
          vx[i] += (dvx - vx[i]) * kVel;
          vy[i] += (dvy - vy[i]) * kVel;
          px += vx[i] * dt;
          py += vy[i] * dt;
          x[i] = px;
          y[i] = py;
        }

        // --- Blink cycle ---
        let s = stage[i];
        let tt = st[i] + dt * blinkRate;
        let dur = s === 0 ? this.dRise[i] : s === 1 ? this.dHold[i] : s === 2 ? this.dFall[i] : this.dRest[i];
        if (tt >= dur) {
          tt -= dur;
          s = (s + 1) & 3;
          if (s === 0) this._newCycle(i, false);
          dur = s === 0 ? this.dRise[i] : s === 1 ? this.dHold[i] : s === 2 ? this.dFall[i] : this.dRest[i];
          if (tt > dur) tt = dur;
        }
        let bright;
        if (s === 0) bright = smooth01(tt / dur);
        else if (s === 1) bright = 1;
        else if (s === 2) bright = smooth01(1 - tt / dur);
        else bright = 0;
        // Reduced motion: a still meadow of softly breathing lights (never fully dark)
        if (reduced) bright = 0.3 + 0.7 * bright;

        // Blink wave: flash in sync as the ring passes
        let fl = this.flash[i] * kFlash;
        if (waveOn) {
          const dx = px - wx;
          const dy = py - wy;
          const d2 = dx * dx + dy * dy;
          if (d2 >= wr0 && d2 < wr1) {
            this._newCycle(i, true);
            s = 0;
            tt = this.dRise[i] * bright;
            fl = 1;
          }
        }
        stage[i] = s;
        st[i] = tt;
        this.flash[i] = fl;

        // Escorts glow steadily, like little lanterns
        if (r > 0) {
          const lamp = 0.74 + 0.16 * Math.sin(t * 1.9 + this.p1[i]);
          bright += (lamp - bright) * r;
        }
        bright *= 1 + 0.5 * fl;
        if (bright > 1) bright = 1;

        // Calm zone behind the lyrics (escorts are exempt)
        let calm = 1;
        if (r < 0.99) {
          const ex = (px - zx) / zrx;
          const ey = (py - zy) / zry;
          const q = ex * ex + ey * ey;
          if (q < 1.6) {
            const c = calmMin + (1 - calmMin) * smooth01(q < 0.4 ? 0 : (q - 0.4) / 1.2);
            calm = c + (1 - c) * r;
          }
        }

        const dA = 0.36 + 0.64 * this.depth[i];
        this.da[i] = bright * (dA + (1 - dA) * 0.6 * fl) * alphaMode * b * calm;
        this.dr[i] = this.rad[i] * sizeMode * (0.8 + 0.2 * bright) * (1 + 0.3 * fl);
      }
    }

    _updateBokeh(dt, reduced) {
      const n = this.bUsed;
      if (n === 0) return;
      const w = this.w;
      const h = this.h;
      const t = this.time;
      const kBorn = 1 - Math.exp(-dt / 1.4);
      const speedMul = (0.5 + 0.5 * this.act) * this.sizeK;
      for (let b = 0; b < n; b++) {
        const want = b < this.bCount ? 1 : 0;
        let bb = this.bBorn[b];
        if (want === 0 && bb === 0) continue;
        bb += (want - bb) * kBorn;
        if (want === 0 && bb < 0.004) {
          bb = 0;
          this.bDead[b] = 1;
        }
        this.bBorn[b] = bb;
        if (reduced) continue;
        let hd = this.bHead[b] + Math.sin(t * 0.21 + this.bPh[b]) * 0.5 * dt;
        const px = this.bx[b];
        const py = this.by[b];
        let ix = 0;
        let iy = 0;
        if (px < -20) ix = 1;
        else if (px > w + 20) ix = -1;
        if (py < h * 0.12) iy = 1;
        else if (py > h * 0.92) iy = -1;
        if (ix !== 0 || iy !== 0) {
          const cross = Math.cos(hd) * iy - Math.sin(hd) * ix;
          hd += (cross >= 0 ? 1 : -1) * 0.9 * dt;
        }
        if (hd > 31.4 || hd < -31.4) hd %= 6.2832;
        this.bHead[b] = hd;
        const sp = this.bSpd[b] * speedMul;
        this.bx[b] = px + Math.cos(hd) * sp * dt;
        this.by[b] = py + Math.sin(hd) * sp * 0.6 * dt;
      }
    }

    _drawGrassLayer(L, T, reduced) {
      const tiles = this.grass[L];
      if (!tiles || tiles.length === 0) return;
      const ctx = this.ctx;
      const dpr = this.dpr;
      const w = this.w;
      const h = this.h;
      const H = this.gH[L];
      const pad = this.gPad[L];
      const tw = this.tileW;
      const off = this.gOff[L];
      const amp = this.gAmp[L] * (reduced ? 0 : 1 + 0.25 * this.mid * this.act);
      const lean = this.gAmp[L] * 0.35;
      let count = Math.ceil((w + off + pad) / tw) + 1;
      if (count > GRASS_MAX_TILES) count = GRASS_MAX_TILES;
      const base = L * GRASS_MAX_TILES;
      const dw = tw + pad * 2;
      for (let j = 0; j < count; j++) {
        const x0 = j * tw - off;
        if (x0 + tw + pad < 0 || x0 - pad > w) continue;
        const xc = x0 + tw * 0.5;
        const s = lean + amp * (0.62 * Math.sin(T * 0.55 - xc * 0.0016 + L * 0.9) + 0.38 * Math.sin(T * 1.21 - xc * 0.0034 + 1.7 + L * 2.1));
        const code = this.tileOrder[base + j];
        const img = tiles[code % GRASS_VARIANTS];
        if (!img) continue;
        if (code >= GRASS_VARIANTS) ctx.setTransform(-dpr, 0, s * dpr, dpr, (x0 + tw) * dpr, h * dpr);
        else ctx.setTransform(dpr, 0, s * dpr, dpr, x0 * dpr, h * dpr);
        ctx.drawImage(img.canvas, -pad, -H, dw, H);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    _drawFlies(L) {
      const ctx = this.ctx;
      const spr0 = this.sprFly[0];
      const spr1 = this.sprFly[1];
      if (!spr0 || !spr1) return;
      const c0 = spr0.canvas;
      const c1 = spr1.canvas;
      const lantern = this.sprLantern ? this.sprLantern.canvas : null;
      const n = this.used;
      const layer = this.layer;
      const da = this.da;
      const dr = this.dr;
      const x = this.x;
      const y = this.y;
      for (let i = 0; i < n; i++) {
        if (layer[i] !== L) continue;
        const a = da[i];
        if (a < 0.008) continue;
        const r = dr[i];
        ctx.globalAlpha = a > 1 ? 1 : a;
        ctx.drawImage(this.tint[i] ? c1 : c0, x[i] - r, y[i] - r, r * 2, r * 2);
        // Escorts carry a soft lantern halo
        const e = this.rw[i];
        if (e > 0.02 && lantern) {
          const R = r * 2.6;
          ctx.globalAlpha = e * a * 0.32;
          ctx.drawImage(lantern, x[i] - R, y[i] - R, R * 2, R * 2);
        }
      }
    }

    _draw(reduced) {
      const ctx = this.ctx;
      const canvas = this.canvas;
      const dpr = this.dpr;
      const w = this.w;
      const h = this.h;
      const prof = this.profile;

      // Transparent background, always
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const grassOn = prof.grass && this.grass[2].length > 0;
      const T = reduced ? 0 : this.time;

      // 1) Meadow haze over the ground
      if (grassOn && this.sprHaze) {
        const hh = this.gH[2] * 2.7;
        ctx.globalAlpha = clamp01(prof.haze * (0.85 + 0.15 * this.act));
        ctx.drawImage(this.sprHaze.canvas, 0, h - hh, w, hh);
      }

      ctx.globalCompositeOperation = "lighter";

      // 2) Lantern light behind the sung word (and, fainter, the two before it)
      if (this.sprLantern) {
        const lan = this.sprLantern.canvas;
        const gain = prof.lantern * (0.8 + 0.2 * this.act + 0.18 * this.beat * this.act);
        const slots = reduced || this.quality === "battery" ? 1 : MAX_ANCHORS;
        // k === slots is the fading ghost (not used for the still, reduced-motion glow)
        for (let k = reduced ? slots - 1 : slots; k >= 0; k--) {
          const slot = k === slots ? GHOST : k;
          const a = this.aA[slot] * this.aS[slot] * gain;
          if (a < 0.005) continue;
          let rx;
          let ry;
          let cx;
          if (reduced) {
            // Still: one wide, quiet glow along the line
            cx = w * 0.5;
            rx = Math.min(w * 0.42, 520);
            ry = this.aH[slot] * 1.4 + 40;
          } else {
            cx = this.aX[slot];
            rx = this.aW[slot] * 0.62 + 30;
            ry = this.aH[slot] * 0.78 + 22;
          }
          ctx.globalAlpha = a > 1 ? 1 : a;
          ctx.drawImage(lan, cx - rx, (reduced ? this.lineY : this.aY[slot]) - ry, rx * 2, ry * 2);
        }
      }

      // 3) Fireflies woven between the grass layers (far -> near)
      if (grassOn) {
        this._drawFlies(0);
        ctx.globalCompositeOperation = "source-over";
        ctx.globalAlpha = 1;
        this._drawGrassLayer(0, T, reduced);
        ctx.globalCompositeOperation = "lighter";
        this._drawFlies(1);
        ctx.globalCompositeOperation = "source-over";
        ctx.globalAlpha = 1;
        this._drawGrassLayer(1, T, reduced);
        ctx.globalCompositeOperation = "lighter";
        this._drawFlies(2);
        ctx.globalCompositeOperation = "source-over";
        ctx.globalAlpha = 1;
        this._drawGrassLayer(2, T, reduced);
        ctx.globalCompositeOperation = "lighter";
      } else {
        this._drawFlies(0);
        this._drawFlies(1);
        this._drawFlies(2);
      }

      // 4) Big soft out-of-focus fireflies drifting close to the "camera"
      const nb = this.bUsed;
      if (nb > 0 && this.sprBokeh[0] && this.sprBokeh[1]) {
        const t = this.time;
        const zx = w * 0.5;
        const zy = this.lineY;
        const zrx = Math.min(w * 0.4, 560);
        const zry = Math.max(50, Math.min(h * 0.15, 150));
        for (let b = 0; b < nb; b++) {
          const bb = this.bBorn[b];
          if (bb <= 0) continue;
          // Slow blink: mostly dark, now and then a soft glowing orb (it does not
          // linger at a dim, muddy level: it is either off or clearly glowing)
          const s = 0.5 + 0.5 * Math.sin((reduced ? 0 : t * this.bF[b]) + this.bPh[b]);
          const pulse = s > 0.45 ? smooth01((s - 0.45) / 0.55) : 0;
          const ex = (this.bx[b] - zx) / zrx;
          const ey = (this.by[b] - zy) / zry;
          const q = ex * ex + ey * ey;
          // Out-of-focus orbs keep clear of the lyrics (behind text they read as smudges)
          const calm = q < 2.2 ? smooth01(q < 0.6 ? 0 : (q - 0.6) / 1.6) : 1;
          const a = bb * 0.5 * pulse * prof.alpha * calm;
          if (a < 0.006) continue;
          const r = this.bRad[b] * this.sizeK * (0.85 + 0.15 * s);
          ctx.globalAlpha = a;
          ctx.drawImage(this.sprBokeh[this.bTint[b]].canvas, this.bx[b] - r, this.by[b] - r, r * 2, r * 2);
        }
      }

      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
    }
  }

  themes.register({
    id: "fireflies",
    name: "Firefly Meadow",
    tagline: "A warm summer night: fireflies wander the meadow and gather, glowing like lanterns, around every word.",
    wordClass: "fireflies-word",
    anchors: true,
    createScene(env) {
      return new FireflyMeadow(env);
    }
  });
})(typeof window !== "undefined" ? window : null);
