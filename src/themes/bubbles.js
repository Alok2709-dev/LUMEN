/* ==========================================================================
   LUMEN 4.1 — Bubble Pop Lyrics Theme (Pastel Soap-Bubble Dreamland)
   LUMEN by Alok Shukla
   --------------------------------------------------------------------------
   A kawaii-but-premium pastel scene drawn on the shared theme canvas, behind
   the lyrics, while the "Bubble Pop" lyric style is active.

   - Translucent soap bubbles rise slowly through several depth layers with
     a horizontal sway, a soft breathing wobble and a jelly jiggle on the
     beat. Each bubble is two pre-rendered sprites: a thin iridescent rim
     (bubblegum / lilac / mint / sky, nudged toward the user's colours) that
     slowly turns so its hues swirl, and a fixed white glint (highlight spot
     + crescent reflection). Far bubbles are smaller, slower and dimmer.
   - A tiny "companion" bubble inflates beside the word being sung (anchors,
     eased, never snapped). When the sung word moves on it pops: a thin ring
     that expands and fades plus 6-8 sparkle droplets (preallocated pools),
     and a new one inflates beside the next word.
   - Each new line blows two or three small bubbles up beside the lyrics;
     now and then a bubble pops on its own in mid-air, or its highlight
     catches the light in a tiny four-point twinkle (most in ambient-lock).
   - A soft pastel bloom glows behind the lyrics in desktop and ambient-lock
     (never in Everywhere, where the scene is fewer, fainter bubbles and the
     area behind the lyrics stays calm). Ambient-lock gets the fullest sky.
   - Reduced motion: a still composition; bubbles only fade, nothing drifts
     or pops.

   Performance contract (LUMEN 120 FPS engine):
   - Every motion is scaled by dt (clamped to 50 ms); works at 60..240 Hz.
   - No shadowBlur / ctx.filter. All shapes and glows are sprites painted
     once (colour sprites again only when the palette really changes: at
     most ~2.5 times a second during a Chameleon colour morph, each repaint
     spread over 4 frames so no single frame pays for it) and blitted with
     drawImage + "lighter" compositing.
   - No per-frame allocations in the hot path: struct-of-arrays typed arrays
     for bubbles, rings and droplets, all sized once to hard caps; counts
     scale with canvas area, quality ("battery" = half) and mode.
   - The canvas is cleared to transparent every frame (Everywhere overlay).

   Plain browser script (no modules / bundler); registers itself with
   window.LumenLyricThemes.
   ========================================================================== */

(function () {
  "use strict";

  const Themes = typeof window !== "undefined" ? window.LumenLyricThemes : null;
  if (!Themes || typeof Themes.register !== "function") return;

  // ----------------------------------------------------
  // TUNABLES
  // ----------------------------------------------------
  const TAU = Math.PI * 2;
  const MAX_BUBBLES = 60;            // hard cap (typed-array capacity)
  const MIN_BUBBLES = 10;
  const AREA_PER_BUBBLE = 46000;     // CSS px^2 per bubble at "high" quality
  const BATTERY_RATIO = 0.5;         // "battery" keeps half the bubbles
  const MAX_RINGS = 8;               // pop rings alive at once
  const MAX_DROPS = 72;              // sparkle droplets alive at once
  const MAX_COMP = 3;                // companion bubbles (one live + fading ones)
  const MAX_DT = 0.05;               // physics dt clamp (seconds)
  const CRISP_SMALL = 128;           // sprite sizes (device px)
  const CRISP_LARGE = 256;
  const RING_SIZE = 128;
  const DROP_SIZE = 24;
  const BLOOM_SIZE = 256;
  const VARIANTS = 3;                // rim colourways
  const BEAT_THRESHOLD = 0.55;
  const BEAT_COOLDOWN = 0.18;        // seconds between beat jiggles
  const JIGGLE_ZETA = 0.2;           // jelly spring damping ratio
  const JIGGLE_LIMIT = 0.12;
  const REBUILD_MIN_S = 0.4;         // min seconds between colour sprite rebuilds (the final colours always land)
  const REBUILD_STEPS = 4;           // a rebuild is spread over 4 frames (3 rims, then the small sprites)
  const RING_LIFE = 0.42;
  const TWINKLE_LIFE = 0.8;          // "light catches a bubble" sparkle
  const TWINKLE_SIZE = 64;
  const PENDING_FALLBACK_S = 0.3;    // companion spawns at the last anchor if none arrive

  // Signature palette: bubblegum, lilac, mint, sky
  const SIG = [
    [255, 179, 217],
    [199, 179, 255],
    [168, 240, 220],
    [159, 216, 255]
  ];
  // How far each signature colour leans toward the user's primary / secondary
  const NUDGE_P = [0.26, 0, 0.1, 0];
  const NUDGE_S = [0, 0.26, 0, 0.1];
  const PASTEL_MIN_LUMA = 0.72;

  // Rim colourways: palette indices around the conic gradient (last = first)
  const RIM_WAYS = [
    [0, 1, 0, 3, 0],   // rose
    [2, 3, 1, 2, 2],   // lagoon
    [0, 1, 3, 2, 0]    // prism
  ];

  const MODE_COUNT = { desktop: 1, everywhere: 0.5, "ambient-lock": 1.25 };
  const MODE_ALPHA = { desktop: 0.9, everywhere: 0.5, "ambient-lock": 1 };
  const MODE_BLOOM = { desktop: 0.3, everywhere: 0, "ambient-lock": 0.36 };
  const MODE_CALM = { desktop: 0.7, everywhere: 0.9, "ambient-lock": 0.72 };

  // ----------------------------------------------------
  // PURE HELPERS
  // ----------------------------------------------------

  function clamp01(v) {
    return v > 0 ? (v < 1 ? v : 1) : 0;
  }

  function smooth01(v) {
    const t = clamp01(v);
    return t * t * (3 - 2 * t);
  }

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

  // "#rgb", "#rrggbb" (alpha ignored) or "rgb(r, g, b)" -> out[0..2]; false if unreadable
  function parseColorInto(str, out) {
    if (typeof str !== "string") return false;
    const s = str.trim();
    if (s.charCodeAt(0) === 35) {
      const len = s.length - 1;
      if (len === 3 || len === 4) {
        for (let c = 0; c < 3; c++) {
          const n = hexNibble(s.charCodeAt(1 + c));
          if (n < 0) return false;
          out[c] = n * 17;
        }
        return true;
      }
      if (len === 6 || len === 8) {
        for (let c = 0; c < 3; c++) {
          const hi = hexNibble(s.charCodeAt(1 + c * 2));
          const lo = hexNibble(s.charCodeAt(2 + c * 2));
          if (hi < 0 || lo < 0) return false;
          out[c] = hi * 16 + lo;
        }
        return true;
      }
      return false;
    }
    const m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(s);
    if (!m) return false;
    for (let c = 0; c < 3; c++) out[c] = Math.max(0, Math.min(255, Math.round(+m[c + 1])));
    return true;
  }

  function chan(v) {
    return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
  }

  function rgba(r, g, b, a) {
    return "rgba(" + chan(r) + "," + chan(g) + "," + chan(b) + "," + a + ")";
  }

  // Palette entry k (0..3) as an rgba() string; lift > 0 moves it toward
  // white, lift < 0 deepens it away from white (stronger colour for "lighter")
  function palRgba(pal, k, a, lift) {
    const o = k * 3;
    const t = lift || 0;
    return rgba(pal[o] + (255 - pal[o]) * t, pal[o + 1] + (255 - pal[o + 1]) * t, pal[o + 2] + (255 - pal[o + 2]) * t, a);
  }

  // Signature palette blended with the user's colours, kept pastel. Writes 12 bytes.
  function computePalette(prim, sec, out) {
    for (let k = 0; k < 4; k++) {
      const sp = NUDGE_P[k];
      const ss = NUDGE_S[k];
      let r = SIG[k][0];
      let g = SIG[k][1];
      let b = SIG[k][2];
      r += (prim[0] - r) * sp + (sec[0] - r) * ss;
      g += (prim[1] - g) * sp + (sec[1] - g) * ss;
      b += (prim[2] - b) * sp + (sec[2] - b) * ss;
      const luma = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
      if (luma < PASTEL_MIN_LUMA) {
        const t = (PASTEL_MIN_LUMA - luma) / (1 - luma);
        r += (255 - r) * t;
        g += (255 - g) * t;
        b += (255 - b) * t;
      }
      // Quantised so a Chameleon morph only rebuilds sprites on visible steps
      out[k * 3] = Math.min(255, Math.round(r / 3) * 3);
      out[k * 3 + 1] = Math.min(255, Math.round(g / 3) * 3);
      out[k * 3 + 2] = Math.min(255, Math.round(b / 3) * 3);
    }
  }

  function createSurface(size) {
    if (typeof document === "undefined") return null;
    const c = document.createElement("canvas");
    c.width = size;
    c.height = size;
    const ctx = c.getContext("2d");
    return ctx ? { canvas: c, ctx, size } : null;
  }

  // ----------------------------------------------------
  // SPRITE PAINTERS (colour sprites run only when the palette changes)
  // ----------------------------------------------------

  // Iridescent rim: a conic thin-film of deepened pastels masked to a thin
  // bright edge with an almost clear centre, a faint inner swirl and a white
  // sheen on the very edge.
  function paintRim(surface, pal, way) {
    if (!surface) return;
    const ctx = surface.ctx;
    const S = surface.size;
    const c = S / 2;
    const R = c - 1;
    const conic = typeof ctx.createConicGradient === "function";
    const stops = RIM_WAYS[way];
    ctx.globalCompositeOperation = "source-over";
    ctx.clearRect(0, 0, S, S);

    const film = conic ? ctx.createConicGradient(-Math.PI / 2 + way * 1.3, c, c) : ctx.createLinearGradient(0, 0, S, S);
    for (let i = 0; i < stops.length; i++) film.addColorStop(i / (stops.length - 1), palRgba(pal, stops[i], 1, -0.55));
    ctx.fillStyle = film;
    ctx.beginPath();
    ctx.arc(c, c, R, 0, TAU);
    ctx.fill();

    // Alpha profile: clear centre, Fresnel-bright thin rim
    ctx.globalCompositeOperation = "destination-in";
    const m = ctx.createRadialGradient(c, c, 0, c, c, R);
    m.addColorStop(0, "rgba(0,0,0,0.03)");
    m.addColorStop(0.55, "rgba(0,0,0,0.05)");
    m.addColorStop(0.78, "rgba(0,0,0,0.18)");
    m.addColorStop(0.89, "rgba(0,0,0,0.6)");
    m.addColorStop(0.95, "rgba(0,0,0,0.95)");
    m.addColorStop(0.985, "rgba(0,0,0,0.55)");
    m.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = m;
    ctx.fillRect(0, 0, S, S);

    {
      ctx.globalCompositeOperation = "lighter";
      // Faint thin-film swirl across the face (second hue band, turned)
      if (conic) {
        const sw = ctx.createConicGradient(Math.PI / 3 + way, c + R * 0.08, c - R * 0.06);
        sw.addColorStop(0, palRgba(pal, (way + 1) & 3, 0.07, -0.3));
        sw.addColorStop(0.25, palRgba(pal, (way + 2) & 3, 0, 0));
        sw.addColorStop(0.5, palRgba(pal, (way + 3) & 3, 0.06, -0.3));
        sw.addColorStop(0.75, palRgba(pal, way & 3, 0, 0));
        sw.addColorStop(1, palRgba(pal, (way + 1) & 3, 0.07, -0.3));
        ctx.fillStyle = sw;
        ctx.beginPath();
        ctx.arc(c, c, R * 0.86, 0, TAU);
        ctx.fill();
      }
      // White sheen right on the edge
      const e = ctx.createRadialGradient(c, c, R * 0.9, c, c, R);
      e.addColorStop(0, "rgba(255,255,255,0)");
      e.addColorStop(0.62, "rgba(255,255,255,0.3)");
      e.addColorStop(0.8, "rgba(255,255,255,0.16)");
      e.addColorStop(1, "rgba(255,255,255,0)");
      ctx.fillStyle = e;
      ctx.beginPath();
      ctx.arc(c, c, R, 0, TAU);
      ctx.fill();
    }
    ctx.globalCompositeOperation = "source-over";
  }

  // Fixed white glint (does not rotate with the rim): highlight spot,
  // crescent window reflection, a small dot and a faint lower-right bounce.
  function paintGlint(surface) {
    if (!surface) return;
    const ctx = surface.ctx;
    const S = surface.size;
    const c = S / 2;
    const R = c - 1;
    ctx.globalCompositeOperation = "source-over";
    ctx.clearRect(0, 0, S, S);

    const sx = c - R * 0.4;
    const sy = c - R * 0.44;
    const spot = ctx.createRadialGradient(sx, sy, 0, sx, sy, R * 0.34);
    spot.addColorStop(0, "rgba(255,255,255,0.55)");
    spot.addColorStop(0.35, "rgba(255,255,255,0.2)");
    spot.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = spot;
    ctx.fillRect(0, 0, S, S);

    ctx.lineCap = "round";
    ctx.strokeStyle = "rgba(255,255,255,0.85)";
    ctx.lineWidth = Math.max(1.5, R * 0.075);
    ctx.beginPath();
    ctx.arc(c, c, R * 0.74, Math.PI * 1.07, Math.PI * 1.36);
    ctx.stroke();

    const da = Math.PI * 1.46;
    const dx = c + Math.cos(da) * R * 0.74;
    const dy = c + Math.sin(da) * R * 0.74;
    ctx.fillStyle = "rgba(255,255,255,0.9)";
    ctx.beginPath();
    ctx.arc(dx, dy, Math.max(1, R * 0.045), 0, TAU);
    ctx.fill();

    ctx.strokeStyle = "rgba(255,255,255,0.3)";
    ctx.lineWidth = Math.max(1, R * 0.045);
    ctx.beginPath();
    ctx.arc(c, c, R * 0.8, Math.PI * 0.12, Math.PI * 0.36);
    ctx.stroke();
  }

  // Four-point twinkle for the moment a bubble's highlight catches the light
  function paintTwinkle(surface, pal) {
    if (!surface) return;
    const ctx = surface.ctx;
    const S = surface.size;
    const c = S / 2;
    ctx.clearRect(0, 0, S, S);
    const glow = ctx.createRadialGradient(c, c, 0, c, c, S * 0.32);
    glow.addColorStop(0, "rgba(255,255,255,0.55)");
    glow.addColorStop(0.35, palRgba(pal, 0, 0.22, 0.3));
    glow.addColorStop(1, palRgba(pal, 1, 0, 0));
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, S, S);
    const star = ctx.createRadialGradient(c, c, 0, c, c, c);
    star.addColorStop(0, "rgba(255,255,255,1)");
    star.addColorStop(0.45, "rgba(255,255,255,0.7)");
    star.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = star;
    ctx.beginPath();
    ctx.moveTo(c, c - S * 0.48);
    ctx.quadraticCurveTo(c + S * 0.03, c - S * 0.03, c + S * 0.4, c);
    ctx.quadraticCurveTo(c + S * 0.03, c + S * 0.03, c, c + S * 0.48);
    ctx.quadraticCurveTo(c - S * 0.03, c + S * 0.03, c - S * 0.4, c);
    ctx.quadraticCurveTo(c - S * 0.03, c - S * 0.03, c, c - S * 0.48);
    ctx.fill();
  }

  // Pop ring: thin pastel-white ring
  function paintRing(surface, pal) {
    if (!surface) return;
    const ctx = surface.ctx;
    const S = surface.size;
    const c = S / 2;
    const R = c - 1;
    ctx.clearRect(0, 0, S, S);
    const g = ctx.createRadialGradient(c, c, 0, c, c, R);
    g.addColorStop(0, "rgba(255,255,255,0)");
    g.addColorStop(0.78, "rgba(255,255,255,0)");
    g.addColorStop(0.86, palRgba(pal, 0, 0.45, 0.2));
    g.addColorStop(0.92, "rgba(255,255,255,0.95)");
    g.addColorStop(0.96, palRgba(pal, 1, 0.5, 0.2));
    g.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, S, S);
  }

  // Sparkle droplet: white core, pastel halo
  function paintDrop(surface, pal, k) {
    if (!surface) return;
    const ctx = surface.ctx;
    const S = surface.size;
    const c = S / 2;
    ctx.clearRect(0, 0, S, S);
    const g = ctx.createRadialGradient(c, c, 0, c, c, c);
    g.addColorStop(0, "rgba(255,255,255,1)");
    g.addColorStop(0.2, "rgba(255,255,255,0.9)");
    g.addColorStop(0.36, palRgba(pal, k, 0.6, 0.15));
    g.addColorStop(0.62, palRgba(pal, k, 0.16, 0));
    g.addColorStop(1, palRgba(pal, k, 0, 0));
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, S, S);
  }

  // Bloom: two soft pastel blobs (bubblegum/lilac left, mint/sky right) in one
  // sprite, stretched into a wide ellipse behind the lyrics
  function paintBloom(surface, pal) {
    if (!surface) return;
    const ctx = surface.ctx;
    const S = surface.size;
    ctx.globalCompositeOperation = "source-over";
    ctx.clearRect(0, 0, S, S);
    ctx.globalCompositeOperation = "lighter";
    paintBlob(ctx, S, S * 0.38, S * 0.5, S * 0.38, pal, 0, 1, 1);
    paintBlob(ctx, S, S * 0.64, S * 0.54, S * 0.34, pal, 2, 3, 0.8);
    ctx.globalCompositeOperation = "source-over";
  }

  function paintBlob(ctx, S, cx, cy, r, pal, kA, kB, a) {
    const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
    g.addColorStop(0, palRgba(pal, kA, 0.8 * a, 0.08));
    g.addColorStop(0.32, palRgba(pal, kA, 0.45 * a, 0));
    g.addColorStop(0.62, palRgba(pal, kB, 0.15 * a, 0));
    g.addColorStop(0.85, palRgba(pal, kB, 0.035 * a, 0));
    g.addColorStop(1, palRgba(pal, kB, 0, 0));
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, S, S);
  }

  // ----------------------------------------------------
  // SCENE
  // ----------------------------------------------------

  class BubbleScene {
    constructor(env) {
      this.env = env;
      this.canvas = env.canvas;
      this.ctx = env.ctx;
      this._rand = mulberry32((Math.random() * 4294967296) >>> 0);

      this._w = 0;
      this._h = 0;
      this._dpr = 1;
      this._scale = 1;
      this._quality = "high";
      this._mode = env.mode || "desktop";
      this._enabled = true;
      this._n = 0;
      this._wanted = 0;

      // Bubbles (struct of arrays, allocated once)
      const N = MAX_BUBBLES;
      this._bx = new Float32Array(N);     // sway centre x
      this._by = new Float32Array(N);     // y (rises)
      this._r = new Float32Array(N);      // radius (CSS px)
      this._depth = new Float32Array(N);  // 0.22 (far) .. 1 (near)
      this._vy = new Float32Array(N);     // rise speed (px/s)
      this._swA = new Float32Array(N);
      this._swF = new Float32Array(N);
      this._swP = new Float32Array(N);
      this._wbF = new Float32Array(N);    // breathing wobble
      this._wbP = new Float32Array(N);
      this._rot = new Float32Array(N);    // rim hue swirl
      this._rotV = new Float32Array(N);
      this._jig = new Float32Array(N);    // jelly squish (spring)
      this._jigV = new Float32Array(N);
      this._om = new Float32Array(N);
      this._vis = new Float32Array(N);    // fade-in 0..1
      this._grow = new Float32Array(N);   // inflate 0..1 (spring, overshoots)
      this._growV = new Float32Array(N);
      this._alpha = new Float32Array(N);
      this._way = new Uint8Array(N);
      this._order = new Int16Array(N);    // draw order, far -> near

      // Companion bubbles beside the sung word
      this._cState = new Uint8Array(MAX_COMP);   // 0 none, 1 live, 2 fading out
      this._cX = new Float32Array(MAX_COMP);
      this._cY = new Float32Array(MAX_COMP);
      this._cTX = new Float32Array(MAX_COMP);
      this._cTY = new Float32Array(MAX_COMP);
      this._cR = new Float32Array(MAX_COMP);
      this._cGrow = new Float32Array(MAX_COMP);
      this._cGrowV = new Float32Array(MAX_COMP);
      this._cA = new Float32Array(MAX_COMP);
      this._cRot = new Float32Array(MAX_COMP);
      this._cPh = new Float32Array(MAX_COMP);
      this._cWay = new Uint8Array(MAX_COMP);
      this._cLive = -1;
      this._pending = false;
      this._pendingT = 0;

      // Pop rings
      this._rX = new Float32Array(MAX_RINGS);
      this._rY = new Float32Array(MAX_RINGS);
      this._rR = new Float32Array(MAX_RINGS);
      this._rT = new Float32Array(MAX_RINGS);   // age (s); < 0 = free
      this._rA = new Float32Array(MAX_RINGS);
      this._rT.fill(-1);

      // Sparkle droplets
      this._dX = new Float32Array(MAX_DROPS);
      this._dY = new Float32Array(MAX_DROPS);
      this._dVX = new Float32Array(MAX_DROPS);
      this._dVY = new Float32Array(MAX_DROPS);
      this._dT = new Float32Array(MAX_DROPS);   // age (s); < 0 = free
      this._dL = new Float32Array(MAX_DROPS);   // life (s)
      this._dS = new Float32Array(MAX_DROPS);   // size (CSS px)
      this._dA = new Float32Array(MAX_DROPS);
      this._dK = new Uint8Array(MAX_DROPS);     // tint
      this._dT.fill(-1);

      // Lyrics anchor (eased) and bloom position
      this._hasAnchor = false;
      this._aX = 0;
      this._aY = 0;
      this._aW = 0;
      this._aH = 0;
      this._lineX = 0;
      this._lineY = 0;
      this._lineTX = 0;
      this._lineTY = 0;
      this._bloomA = 0;

      // Audio / dynamics
      this._act = 0;
      this._bass = 0;
      this._treble = 0;
      this._beatHi = false;
      this._sinceBeat = 1;
      this._clock = 0;
      this._popTimer = 4 + this._rand() * 4;
      this._twI = -1;            // bubble whose highlight twinkles (-1 = none)
      this._twT = 0;
      this._twTimer = 1.5;
      this._twSeen = false;
      this._twX = 0;
      this._twY = 0;
      this._twR = 0;
      this._twA = 0;

      // Colours
      this._prim = new Uint8Array([255, 138, 32]);
      this._sec = new Uint8Array([255, 59, 0]);
      this._tmp = new Uint8Array(3);
      this._pal = new Uint8Array(12);
      this._palNext = new Uint8Array(12);
      this._primRaw = "";
      this._secRaw = "";
      this._colorDirty = true;
      this._sinceRebuild = 1;
      this._rebuildStep = -1;    // >= 0 while an amortised sprite rebuild is in progress
      this.spriteRebuilds = 0;

      // Sprites
      this._rimSmall = [];
      this._rimLarge = [];
      for (let v = 0; v < VARIANTS; v++) {
        this._rimSmall.push(createSurface(CRISP_SMALL));
        this._rimLarge.push(createSurface(CRISP_LARGE));
      }
      this._glintSmall = createSurface(CRISP_SMALL);
      this._glintLarge = createSurface(CRISP_LARGE);
      paintGlint(this._glintSmall);
      paintGlint(this._glintLarge);
      this._ring = createSurface(RING_SIZE);
      this._twinkle = createSurface(TWINKLE_SIZE);
      this._drops = [];
      for (let k = 0; k < 4; k++) this._drops.push(createSurface(DROP_SIZE));
      this._bloomA = 0;
      this._bloom = createSurface(BLOOM_SIZE);
      computePalette(this._prim, this._sec, this._pal);
      this._palNext.set(this._pal);
      this._rebuildSprites();

      if (env.width > 0 && env.height > 0) this.resize(env);
    }

    // ------------------------------------------------
    // HOST API
    // ------------------------------------------------

    resize(env) {
      const w = env.width;
      const h = env.height;
      if (!(w > 0) || !(h > 0)) return;
      const oldW = this._w;
      const oldH = this._h;
      this._w = w;
      this._h = h;
      this._dpr = env.dpr || 1;
      this._scale = Math.max(0.72, Math.min(1.45, Math.min(w, h) / 800));
      if (oldW > 0 && oldH > 0 && (oldW !== w || oldH !== h)) {
        // Keep the sky where it was, proportionally
        const kx = w / oldW;
        const ky = h / oldH;
        for (let i = 0; i < this._n; i++) {
          this._bx[i] *= kx;
          this._by[i] *= ky;
        }
        this._lineX *= kx;
        this._lineY *= ky;
        this._lineTX *= kx;
        this._lineTY *= ky;
      }
      if (!this._hasAnchor) {
        this._lineX = this._lineTX = w * 0.5;
        this._lineY = this._lineTY = h * 0.56;
      }
      this._applyCount();
      // Sizes depend on the scale: refresh radii and speeds of existing bubbles
      for (let i = 0; i < this._n; i++) this._shape(i);
    }

    setColors(primaryHex, secondaryHex) {
      let changed = false;
      if (primaryHex !== this._primRaw) {
        this._primRaw = primaryHex;
        if (parseColorInto(primaryHex, this._tmp)) {
          this._prim[0] = this._tmp[0];
          this._prim[1] = this._tmp[1];
          this._prim[2] = this._tmp[2];
          changed = true;
        }
      }
      if (secondaryHex !== this._secRaw) {
        this._secRaw = secondaryHex;
        if (parseColorInto(secondaryHex, this._tmp)) {
          this._sec[0] = this._tmp[0];
          this._sec[1] = this._tmp[1];
          this._sec[2] = this._tmp[2];
          changed = true;
        }
      }
      if (!changed) return;
      computePalette(this._prim, this._sec, this._palNext);
      for (let i = 0; i < 12; i++) {
        if (this._palNext[i] !== this._pal[i]) {
          this._colorDirty = true;
          break;
        }
      }
      // The first colours arrive before any frame: paint them right away
      if (this._colorDirty && this._clock === 0) this._commitPalette();
    }

    setQuality(q) {
      const next = q === "battery" ? "battery" : "high";
      if (next === this._quality) return;
      this._quality = next;
      this._applyCount();
    }

    setMode(mode) {
      const next = MODE_COUNT[mode] ? mode : "desktop";
      if (next === this._mode) return;
      this._mode = next;
      this._applyCount();
    }

    setEnabled(on) {
      this._enabled = !!on;
      if (!on) {
        // Re-enabling starts calm: no leftover pops
        this._rT.fill(-1);
        this._dT.fill(-1);
        this._cState.fill(0);
        this._cLive = -1;
        this._pending = false;
        this._twI = -1;
        this._sinceBeat = 1;
        this._jig.fill(0);
        this._jigV.fill(0);
      }
    }

    setAnchors(list) {
      const n = list && list.length ? list.length : 0;
      let a = null;
      for (let k = 0; k < n; k++) {
        const it = list[k];
        if (it && Number.isFinite(+it.x) && Number.isFinite(+it.y) && (a === null || +it.strength > +a.strength)) a = it;
      }
      if (!a) return;
      const x = +a.x;
      const y = +a.y;
      const w = Math.max(8, +a.w || 0);
      const h = Math.max(12, +a.h || 0);
      this._aX = x;
      this._aY = y;
      this._aW = w;
      this._aH = h;
      // Bloom / calm band follow the line (mostly its centre, a little toward the word)
      this._lineTX = this.env.reducedMotion ? this._w * 0.5 : this._w * 0.5 + (x - this._w * 0.5) * 0.25;
      this._lineTY = y;
      if (!this._hasAnchor) {
        this._hasAnchor = true;
        this._lineX = this._lineTX;
        this._lineY = this._lineTY;
      }
      if (this._pending) this._spawnCompanion();
      else if (this._cLive >= 0) this._companionTarget(this._cLive);
    }

    onLine(info) {
      if (!info || this.env.reducedMotion || this._mode === "everywhere") return;
      this._puff();
    }

    // Called only when the sung word really moves (including word 0 of a new line)
    onWord() {
      const live = this._cLive;
      if (live >= 0) {
        if (this.env.reducedMotion || this._cGrow[live] < 0.55) {
          this._cState[live] = 2; // fade out quietly
        } else {
          const r = this._cR[live] * this._cGrow[live];
          this._pop(this._cX[live], this._cY[live] + Math.sin(this._cPh[live]) * 2.5, r, 1);
          this._cState[live] = 0;
        }
        this._cLive = -1;
      }
      // Reduced motion keeps the scene still: no companion bubbles
      this._pending = !this.env.reducedMotion;
      this._pendingT = 0;
    }

    destroy() {
      const drop = (s) => {
        if (s && s.canvas) {
          s.canvas.width = 0;
          s.canvas.height = 0;
        }
      };
      for (let v = 0; v < VARIANTS; v++) {
        drop(this._rimSmall[v]);
        drop(this._rimLarge[v]);
      }
      for (let k = 0; k < 4; k++) drop(this._drops[k]);
      drop(this._glintSmall);
      drop(this._glintLarge);
      drop(this._ring);
      drop(this._twinkle);
      drop(this._bloom);
      this._n = 0;
    }

    // ------------------------------------------------
    // FRAME (hot path: no allocations)
    // ------------------------------------------------

    frame(dtMs, audio, playing) {
      const ctx = this.ctx;
      const w = this._w;
      const h = this._h;
      if (!ctx || !(w > 0) || !(h > 0)) return;
      let dt = dtMs / 1000;
      if (!(dt > 0)) dt = 0;
      if (dt > MAX_DT) dt = MAX_DT;
      const reduced = !!this.env.reducedMotion;
      const dpr = this._dpr;
      this._clock += dt;

      // Colour morph: repaint the colour sprites one slice per frame (never a
      // whole-palette repaint in a single frame)
      this._sinceRebuild += dt;
      if (this._rebuildStep >= 0) this._rebuildSlice();
      else if (this._colorDirty && this._sinceRebuild >= REBUILD_MIN_S) {
        for (let i = 0; i < 12; i++) this._pal[i] = this._palNext[i];
        this._colorDirty = false;
        this._sinceRebuild = 0;
        this._rebuildStep = 0;
        this._rebuildSlice();
      }

      // Activity (paused = calm) and audio smoothing
      const act = (this._act += ((playing ? 1 : 0) - this._act) * (1 - Math.exp(-dt * 1.6)));
      const bassIn = audio ? clamp01(audio.bass) : 0;
      const trebleIn = audio ? clamp01(audio.treble) : 0;
      const beatIn = audio ? clamp01(audio.beat) : 0;
      // Reduced motion: a still composition, so the music does not move it either
      const live = reduced ? 0 : act;
      this._bass += (bassIn * live - this._bass) * (1 - Math.exp(-dt * 9));
      this._treble += (trebleIn * live - this._treble) * (1 - Math.exp(-dt * 7));
      this._sinceBeat += dt;
      let beatKick = 0;
      if (beatIn >= BEAT_THRESHOLD && !this._beatHi && this._sinceBeat >= BEAT_COOLDOWN && playing && !reduced) {
        beatKick = 0.35 + 0.45 * beatIn;
        this._sinceBeat = 0;
      }
      this._beatHi = beatIn >= BEAT_THRESHOLD;

      // Ease the lyric line position (bloom + calm band)
      const ease = 1 - Math.exp(-dt * (reduced ? 1.5 : 3.5));
      this._lineX += (this._lineTX - this._lineX) * ease;
      this._lineY += (this._lineTY - this._lineY) * ease;

      // Companion fallback: the word changed but no anchors arrived
      if (this._pending) {
        this._pendingT += dt;
        if (this._pendingT >= PENDING_FALLBACK_S) {
          if (this._hasAnchor) this._spawnCompanion();
          else this._pending = false;
        }
      }

      // Spontaneous mid-air pops
      if (!reduced && playing) {
        this._popTimer -= dt;
        if (this._popTimer <= 0) {
          this._randomPop();
          this._popTimer = this._mode === "ambient-lock" ? 3 + this._rand() * 4 : 6 + this._rand() * 6;
        }
        // Now and then the light catches a bubble (most often in ambient-lock)
        if (this._mode !== "everywhere" && this._twI < 0) {
          this._twTimer -= dt;
          if (this._twTimer <= 0) {
            this._pickTwinkle();
            this._twTimer = this._mode === "ambient-lock" ? 0.7 + this._rand() * 1.1 : 1.8 + this._rand() * 2.4;
          }
        }
      }

      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
      ctx.globalCompositeOperation = "lighter";

      this._drawBloom(ctx, dt, dpr, act, reduced);
      this._twSeen = false;
      this._stepBubbles(ctx, dt, dpr, act, reduced, beatKick);
      this._stepTwinkle(ctx, dt, dpr);
      this._stepCompanions(ctx, dt, dpr, reduced);
      this._stepRings(ctx, dt, dpr);
      this._stepDrops(ctx, dt, dpr);

      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    // ------------------------------------------------
    // INTERNALS
    // ------------------------------------------------

    _commitPalette() {
      for (let i = 0; i < 12; i++) this._pal[i] = this._palNext[i];
      this._rebuildSprites();
    }

    // One slice of an amortised rebuild: rim colourway 0, 1, 2, then the rest
    _rebuildSlice() {
      const k = this._rebuildStep;
      const pal = this._pal;
      if (k < VARIANTS) {
        paintRim(this._rimSmall[k], pal, k);
        paintRim(this._rimLarge[k], pal, k);
      } else {
        paintRing(this._ring, pal);
        paintTwinkle(this._twinkle, pal);
        for (let d = 0; d < 4; d++) paintDrop(this._drops[d], pal, d);
        paintBloom(this._bloom, pal);
        this.spriteRebuilds++;
      }
      this._rebuildStep = k + 1 < REBUILD_STEPS ? k + 1 : -1;
    }

    _rebuildSprites() {
      const pal = this._pal;
      for (let v = 0; v < VARIANTS; v++) {
        paintRim(this._rimSmall[v], pal, v);
        paintRim(this._rimLarge[v], pal, v);
      }
      paintRing(this._ring, pal);
      paintTwinkle(this._twinkle, pal);
      for (let k = 0; k < 4; k++) paintDrop(this._drops[k], pal, k);
      paintBloom(this._bloom, pal);
      this._colorDirty = false;
      this._sinceRebuild = 0;
      this._rebuildStep = -1;
      this.spriteRebuilds++;
    }

    _targetCount() {
      const w = this._w;
      const h = this._h;
      if (!(w > 0) || !(h > 0)) return 0;
      let n = Math.round((w * h) / AREA_PER_BUBBLE);
      n = Math.max(MIN_BUBBLES, n);
      n *= MODE_COUNT[this._mode] || 1;
      if (this._quality === "battery") n *= BATTERY_RATIO;
      return Math.max(6, Math.min(MAX_BUBBLES, Math.round(n)));
    }

    _applyCount() {
      const next = this._targetCount();
      if (next > this._n) {
        for (let i = this._n; i < next; i++) this._spawn(i, true);
      }
      this._n = next;
      // Draw order: far -> near (insertion sort, n <= MAX_BUBBLES, no allocation)
      const order = this._order;
      const depth = this._depth;
      for (let i = 0; i < next; i++) {
        let j = i;
        while (j > 0 && depth[order[j - 1]] > depth[i]) {
          order[j] = order[j - 1];
          j--;
        }
        order[j] = i;
      }
    }

    // Size, speed and sway from depth and the canvas scale
    _shape(i) {
      const d = this._depth[i];
      const s = this._scale;
      const big = (i * 7) % 11 === 3 ? 1.35 : 1; // a few gently larger near bubbles
      this._r[i] = s * (4.5 + 30 * Math.pow(d, 1.9)) * (d > 0.75 ? big : 1) * (0.85 + 0.3 * ((i * 0.37) % 1));
      this._vy[i] = s * (7 + 24 * d);
      this._swA[i] = s * (3 + 15 * d) * (0.6 + 0.8 * ((i * 0.53) % 1));
      this._om[i] = 8 + 11 * (1 - d);
    }

    // (Re)place bubble i. fresh: a new slot, anywhere on screen with a soft
    // fade-in; otherwise it re-enters from just below the bottom edge.
    _spawn(i, fresh) {
      const rnd = this._rand;
      if (i === this._twI) this._twI = -1;
      if (fresh) {
        this._depth[i] = 0.22 + 0.78 * ((0.5 + i * 0.6180339887) % 1);
        this._way[i] = i % VARIANTS;
        this._swF[i] = 0.07 + rnd() * 0.12;
        this._wbF[i] = 0.3 + rnd() * 0.35;
        this._rotV[i] = (0.08 + rnd() * 0.2) * (rnd() < 0.5 ? -1 : 1);
        this._rot[i] = rnd() * TAU;
        this._alpha[i] = 0.35 + 0.6 * this._depth[i];
        this._shape(i);
      }
      const r = this._r[i];
      this._bx[i] = rnd() * this._w;
      this._swP[i] = rnd() * TAU;
      this._wbP[i] = rnd() * TAU;
      this._jig[i] = 0;
      this._jigV[i] = 0;
      this._grow[i] = 1;
      this._growV[i] = 0;
      if (fresh) {
        this._by[i] = rnd() * (this._h + r * 2) - r;
        // fade in where it stands; reduced motion starts as a finished still
        // composition (the host already fades the whole canvas in)
        this._vis[i] = this.env.reducedMotion && this._clock === 0 ? 1 : 0;
      } else {
        this._by[i] = this._h + r + 4 + rnd() * this._h * 0.12;
        this._vis[i] = 1;
      }
    }

    _stepBubbles(ctx, dt, dpr, act, reduced, beatKick) {
      const n = this._n;
      const h = this._h;
      const order = this._order;
      const mode = this._mode;
      const alphaMul = MODE_ALPHA[mode] || 1;
      const calm = MODE_CALM[mode] || 0.5;
      const speed = reduced ? 0 : 0.28 + 0.72 * act;
      const sway = reduced ? 0 : 0.45 + 0.55 * act;
      const bass = this._bass;
      const glintMul = 0.85 + 0.4 * this._treble;
      const battery = this._quality === "battery";
      const lx = this._lineX;
      const ly = this._lineY;
      // calm ellipse around the lyric block (wide enough for a wrapped line)
      const bandW = Math.max(180, Math.min(this._w * 0.45, 600));
      const bandH = Math.max(90, this._aH * 2.4);
      const fadeTop = h * 0.16;
      const growK = 170;
      const growC = 13;

      for (let k = 0; k < n; k++) {
        const i = order[k];
        const d = this._depth[i];

        // Motion
        if (!reduced) {
          this._by[i] -= this._vy[i] * speed * dt;
          this._swP[i] += this._swF[i] * TAU * dt * sway;
          this._wbP[i] += this._wbF[i] * TAU * dt;
          this._rot[i] += this._rotV[i] * dt * sway;
          const om = this._om[i];
          let jv = this._jigV[i];
          let j = this._jig[i];
          if (beatKick > 0) jv += beatKick * (0.45 + 0.55 * d) * (((i & 1) << 1) - 1);
          jv += (-om * om * j - 2 * JIGGLE_ZETA * om * jv) * dt;
          j += jv * dt;
          if (j > JIGGLE_LIMIT) j = JIGGLE_LIMIT;
          else if (j < -JIGGLE_LIMIT) j = -JIGGLE_LIMIT;
          this._jig[i] = j;
          this._jigV[i] = jv;
          if (this._grow[i] < 1 || this._growV[i] !== 0) {
            let gv = this._growV[i];
            gv += (growK * (1 - this._grow[i]) - growC * gv) * dt;
            this._grow[i] += gv * dt;
            if (Math.abs(1 - this._grow[i]) < 0.002 && Math.abs(gv) < 0.01) {
              this._grow[i] = 1;
              gv = 0;
            }
            this._growV[i] = gv;
          }
        } else {
          this._wbP[i] += this._wbF[i] * 0.35 * dt; // slow alpha breathing only
          this._grow[i] = 1;
        }

        const r = this._r[i];
        if (this._by[i] < -r - 6) {
          this._spawn(i, false);
          continue;
        }
        if (this._vis[i] < 1) this._vis[i] = Math.min(1, this._vis[i] + dt / (reduced ? 1.8 : 1.4));

        const x = this._bx[i] + Math.sin(this._swP[i]) * this._swA[i];
        const y = this._by[i];

        // Alpha: depth, mode, fade-in, top fade, calm band behind the lyrics
        let a = this._alpha[i] * alphaMul * this._vis[i] * smooth01((y + r) / (fadeTop + r));
        const nx = (x - lx) / bandW;
        const ny = (y - ly) / bandH;
        const dist2 = nx * nx + ny * ny;
        if (dist2 < 1) a *= 1 - calm * (1 - smooth01(dist2));
        if (reduced) a *= 0.82 + 0.18 * Math.sin(this._wbP[i]);
        if (a < 0.012) continue;

        // Shape: breathing wobble + jelly jiggle + bass swell
        const wob = reduced ? 0 : 0.026 * Math.sin(this._wbP[i]);
        const j = this._jig[i];
        const swell = 1 + 0.035 * bass * d;
        const R = r * this._grow[i] * swell;
        if (R < 0.6) continue;
        const sx = 1 + wob + j;
        const sy = 1 - wob - j * 0.85;

        // Rim (rotating iridescent film)
        const large = 2 * R * dpr > CRISP_SMALL * 1.15;
        const rim = large ? this._rimLarge[this._way[i]] : this._rimSmall[this._way[i]];
        if (!rim) continue;
        const rot = this._rot[i];
        const c = Math.cos(rot);
        const s = Math.sin(rot);
        ctx.globalAlpha = a > 1 ? 1 : a;
        ctx.setTransform(dpr * sx * c, dpr * sy * s, -dpr * sx * s, dpr * sy * c, dpr * x, dpr * y);
        ctx.drawImage(rim.canvas, -R, -R, 2 * R, 2 * R);

        if (i === this._twI) {
          this._twSeen = true;
          this._twX = x - R * 0.4 * sx;
          this._twY = y - R * 0.44 * sy;
          this._twR = R;
          this._twA = a;
        }

        // Glint (fixed light); on battery only the nearer bubbles get one
        if (!(battery && d < 0.6)) {
          const glint = large ? this._glintLarge : this._glintSmall;
          const ga = a * glintMul;
          ctx.globalAlpha = ga > 1 ? 1 : ga;
          ctx.setTransform(dpr * sx, 0, 0, dpr * sy, dpr * x, dpr * y);
          ctx.drawImage(glint.canvas, -R, -R, 2 * R, 2 * R);
        }
      }
    }

    _drawBloom(ctx, dt, dpr, act, reduced) {
      const target = this._hasAnchor ? MODE_BLOOM[this._mode] || 0 : 0;
      this._bloomA += (target * (reduced ? 0.9 : 0.7 + 0.3 * act) - this._bloomA) * (1 - Math.exp(-dt * (reduced ? 2.6 : 1.2)));
      const a = this._bloomA * (1 + 0.25 * this._bass);
      if (a < 0.004 || !this._bloom) return;
      const bw = Math.min(this._w * 0.86, 1060) * (1 + 0.04 * this._bass);
      const bh = Math.max(190, Math.min(this._h * 0.36, 380));
      const t = reduced ? 0 : this._clock;
      // slow lava-lamp drift around the line centre
      const x = this._lineX + Math.sin(t * 0.09) * bw * 0.04;
      const y = this._lineY + Math.sin(t * 0.07 + 1) * bh * 0.05;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.globalAlpha = a > 1 ? 1 : a;
      ctx.drawImage(this._bloom.canvas, x - bw * 0.5, y - bh * 0.5, bw, bh);
    }

    _companionTarget(c) {
      const R = this._cR[c];
      // just off the word's top-right corner, mostly clear of the letters
      this._cTX[c] = this._aX + this._aW * 0.5 + R * 0.75;
      this._cTY[c] = this._aY - this._aH * 0.5 - R * 0.3;
    }

    _spawnCompanion() {
      this._pending = false;
      if (!this._hasAnchor) return;
      let slot = -1;
      for (let c = 0; c < MAX_COMP; c++) {
        if (this._cState[c] === 0) {
          slot = c;
          break;
        }
      }
      if (slot < 0) {
        // all busy: reuse the faintest fading one
        let lowest = 2;
        for (let c = 0; c < MAX_COMP; c++) {
          if (this._cA[c] < lowest) {
            lowest = this._cA[c];
            slot = c;
          }
        }
      }
      const rnd = this._rand;
      const R = Math.max(7, Math.min(19, this._aH * 0.26)) * (0.88 + rnd() * 0.24);
      this._cR[slot] = R;
      this._companionTarget(slot);
      this._cX[slot] = this._cTX[slot] - R * 0.2;
      this._cY[slot] = this._cTY[slot] + R * 0.5;
      this._cGrow[slot] = this.env.reducedMotion ? 1 : 0.05;
      this._cGrowV[slot] = 0;
      this._cA[slot] = 0;
      this._cRot[slot] = rnd() * TAU;
      this._cPh[slot] = rnd() * TAU;
      this._cWay[slot] = (rnd() * VARIANTS) | 0;
      this._cState[slot] = 1;
      this._cLive = slot;
    }

    _stepCompanions(ctx, dt, dpr, reduced) {
      const mode = this._mode;
      const peak = mode === "everywhere" ? 0.6 : 0.95;
      const follow = 1 - Math.exp(-dt * 7);
      for (let c = 0; c < MAX_COMP; c++) {
        const st = this._cState[c];
        if (st === 0) continue;
        if (st === 1) {
          this._cA[c] = Math.min(peak, this._cA[c] + dt * (reduced ? 1.2 : 5));
        } else {
          this._cA[c] -= dt * 1.6;
          if (this._cA[c] <= 0) {
            this._cA[c] = 0;
            this._cState[c] = 0;
            continue;
          }
        }
        if (!reduced) {
          let gv = this._cGrowV[c];
          gv += (190 * (1 - this._cGrow[c]) - 12 * gv) * dt;
          this._cGrow[c] += gv * dt;
          this._cGrowV[c] = gv;
          this._cPh[c] += dt * 2.4;
          this._cRot[c] += dt * 0.5;
          this._cX[c] += (this._cTX[c] - this._cX[c]) * follow;
          this._cY[c] += (this._cTY[c] - this._cY[c]) * follow;
        } else {
          this._cX[c] = this._cTX[c];
          this._cY[c] = this._cTY[c];
        }
        const R = this._cR[c] * this._cGrow[c] * (1 + 0.04 * this._bass);
        if (R < 0.6) continue;
        const x = this._cX[c];
        const y = this._cY[c] + (reduced ? 0 : Math.sin(this._cPh[c]) * 2.5);
        const wob = reduced ? 0 : 0.035 * Math.sin(this._cPh[c] * 1.7);
        const sx = 1 + wob;
        const sy = 1 - wob;
        const a = this._cA[c];
        const rim = this._rimSmall[this._cWay[c]];
        if (!rim) continue;
        const rc = Math.cos(this._cRot[c]);
        const rs = Math.sin(this._cRot[c]);
        ctx.globalAlpha = a;
        ctx.setTransform(dpr * sx * rc, dpr * sy * rs, -dpr * sx * rs, dpr * sy * rc, dpr * x, dpr * y);
        ctx.drawImage(rim.canvas, -R, -R, 2 * R, 2 * R);
        ctx.setTransform(dpr * sx, 0, 0, dpr * sy, dpr * x, dpr * y);
        ctx.drawImage(this._glintSmall.canvas, -R, -R, 2 * R, 2 * R);
      }
    }

    // A pop at (x, y) for a bubble of radius r: ring + sparkle droplets
    _pop(x, y, r, strength) {
      if (this.env.reducedMotion) return;
      const everywhere = this._mode === "everywhere";
      const fade = everywhere ? 0.6 : 1;
      // ring: free slot or the oldest
      let slot = -1;
      let oldest = -1;
      for (let k = 0; k < MAX_RINGS; k++) {
        if (this._rT[k] < 0) {
          slot = k;
          break;
        }
        if (this._rT[k] > oldest) {
          oldest = this._rT[k];
          slot = k;
        }
      }
      this._rX[slot] = x;
      this._rY[slot] = y;
      this._rR[slot] = r;
      this._rT[slot] = 0;
      this._rA[slot] = 0.9 * strength * fade;

      const rnd = this._rand;
      const count = everywhere || this._quality === "battery" ? 5 : 6 + ((rnd() * 3) | 0);
      const base = rnd() * TAU;
      let made = 0;
      for (let k = 0; k < MAX_DROPS && made < count; k++) {
        if (this._dT[k] >= 0) continue;
        const ang = base + (made / count) * TAU + (rnd() - 0.5) * 0.5;
        const sp = (45 + rnd() * 65) * (0.65 + Math.min(1.4, r / 14) * 0.5);
        const ca = Math.cos(ang);
        const sa = Math.sin(ang);
        this._dX[k] = x + ca * r * 0.8;
        this._dY[k] = y + sa * r * 0.8;
        this._dVX[k] = ca * sp;
        this._dVY[k] = sa * sp - 12;
        this._dT[k] = 0;
        this._dL[k] = 0.42 + rnd() * 0.3;
        this._dS[k] = (1.6 + rnd() * 1.6) * (0.8 + Math.min(1.5, r / 14) * 0.3);
        this._dA[k] = (0.75 + rnd() * 0.25) * strength * fade;
        this._dK[k] = (rnd() * 4) | 0;
        made++;
      }
    }

    _stepRings(ctx, dt, dpr) {
      const ring = this._ring;
      if (!ring) return;
      let first = true;
      for (let k = 0; k < MAX_RINGS; k++) {
        let t = this._rT[k];
        if (t < 0) continue;
        t += dt;
        if (t >= RING_LIFE) {
          this._rT[k] = -1;
          continue;
        }
        this._rT[k] = t;
        const u = t / RING_LIFE;
        const e = 1 - (1 - u) * (1 - u) * (1 - u);
        const R = this._rR[k] * (1 + 0.95 * e);
        const fade = 1 - u;
        if (first) {
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          first = false;
        }
        ctx.globalAlpha = this._rA[k] * fade * fade;
        ctx.drawImage(ring.canvas, this._rX[k] - R, this._rY[k] - R, 2 * R, 2 * R);
      }
    }

    _stepDrops(ctx, dt, dpr) {
      const drag = Math.exp(-dt * 3.4);
      let first = true;
      for (let k = 0; k < MAX_DROPS; k++) {
        let t = this._dT[k];
        if (t < 0) continue;
        t += dt;
        const life = this._dL[k];
        if (t >= life) {
          this._dT[k] = -1;
          continue;
        }
        this._dT[k] = t;
        this._dVX[k] *= drag;
        this._dVY[k] = this._dVY[k] * drag + 70 * dt;
        this._dX[k] += this._dVX[k] * dt;
        this._dY[k] += this._dVY[k] * dt;
        const u = t / life;
        const s = this._dS[k] * (1 - 0.45 * u);
        const sprite = this._drops[this._dK[k]];
        if (!sprite) continue;
        if (first) {
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          first = false;
        }
        const tw = u < 0.15 ? u / 0.15 : 1 - (u - 0.15) / 0.85;
        ctx.globalAlpha = this._dA[k] * tw;
        ctx.drawImage(sprite.canvas, this._dX[k] - s * 2, this._dY[k] - s * 2, s * 4, s * 4);
      }
    }

    // New line: blow two or three small bubbles up beside the lyrics
    _puff() {
      if (!this._hasAnchor || this._n === 0) return;
      const rnd = this._rand;
      const want = this._quality === "battery" ? 2 : 3;
      let made = 0;
      const h = this._h;
      for (let k = this._n - 1; k >= 0 && made < want; k--) {
        const i = this._order[k];
        const r = this._r[i];
        // only small bubbles that are out of sight right now (just below the
        // bottom edge or fading out at the top)
        if (r > 16 * this._scale) continue;
        const y = this._by[i];
        if (!(y > h || y < h * 0.08)) continue;
        // beside the lyric block (not under the words, so nothing rises
        // through the text), inside the screen
        const side = rnd() < 0.5 ? -1 : 1;
        const x = this._lineX + side * (0.62 + 0.38 * rnd()) * Math.max(180, Math.min(this._w * 0.45, 600));
        this._bx[i] = x < r ? r : x > this._w - r ? this._w - r : x;
        this._by[i] = this._lineY + this._aH * 0.9 + 18 + rnd() * 40;
        this._swP[i] = rnd() * TAU;
        this._grow[i] = 0.05;
        this._growV[i] = 0;
        this._vis[i] = 1;
        made++;
      }
    }

    _pickTwinkle() {
      const n = this._n;
      if (n === 0) return;
      const start = (this._rand() * n) | 0;
      for (let k = 0; k < n; k++) {
        const i = (start + k) % n;
        if (this._depth[i] < 0.55 || this._vis[i] < 1 || this._grow[i] < 0.9) continue;
        const y = this._by[i];
        if (y < this._h * 0.12 || y > this._h * 0.92) continue;
        this._twI = i;
        this._twT = 0;
        return;
      }
    }

    _stepTwinkle(ctx, dt, dpr) {
      if (this._twI < 0) return;
      this._twT += dt;
      if (this._twT >= TWINKLE_LIFE || !this._twSeen || !this._twinkle) {
        this._twI = -1;
        return;
      }
      const u = this._twT / TWINKLE_LIFE;
      const bump = Math.sin(Math.PI * u);
      const env = bump * bump;
      const size = Math.max(7, this._twR * 0.85) * (0.45 + 0.55 * env);
      const a = Math.min(1, this._twA * 1.3) * env;
      if (a < 0.01) return;
      const rot = u * 0.7;
      const c = Math.cos(rot) * dpr;
      const s = Math.sin(rot) * dpr;
      ctx.globalAlpha = a;
      ctx.setTransform(c, s, -s, c, dpr * this._twX, dpr * this._twY);
      ctx.drawImage(this._twinkle.canvas, -size * 0.5, -size * 0.5, size, size);
    }

    // A random visible bubble away from the lyrics pops on its own
    _randomPop() {
      const n = this._n;
      if (n === 0) return;
      const rnd = this._rand;
      const start = (rnd() * n) | 0;
      for (let k = 0; k < n; k++) {
        const i = (start + k) % n;
        if (this._depth[i] < 0.5 || this._vis[i] < 1) continue;
        const y = this._by[i];
        if (y < this._h * 0.18 || y > this._h * 0.92) continue;
        if (Math.abs(y - this._lineY) < Math.max(90, this._aH * 2)) continue;
        const x = this._bx[i] + Math.sin(this._swP[i]) * this._swA[i];
        this._pop(x, y, this._r[i] * this._grow[i], 0.8);
        this._spawn(i, false);
        return;
      }
    }
  }

  Themes.register({
    id: "bubbles",
    name: "Bubble Pop",
    tagline: "Pastel soap bubbles drift up and softly pop on every sung word, with jelly-bouncy rounded lyrics.",
    wordClass: "bubbles-word",
    anchors: true,
    createScene(env) {
      return new BubbleScene(env);
    }
  });
})();
