/* ==========================================================================
   LUMEN 4.1 — Aurora Veil Lyrics Theme
   LUMEN by Alok Shukla
   --------------------------------------------------------------------------
   An arctic night sky behind the lyrics, drawn on the shared theme canvas
   (src/lyric-themes.js) while the "Aurora Veil" lyric style is active.

   - Three or four aurora curtains. Each is a ribbon along a slowly
     undulating curve made of many thin vertical light strips: one
     pre-rendered vertical gradient sprite (with a few fine rays baked in)
     drawn stretched per strip, with its own height and alpha, in "lighter"
     compositing. The ribbons fold and ripple slowly; where a fold bunches the
     strips together the light adds up into soft bright pleats.
   - Colour flows along the ribbons between the signature aurora green /
     teal / violet and the user's primary / secondary colours (Chameleon
     follows the album art); the curtain tops take the violet / warmer tone.
   - Bass makes the curtains breathe brighter and a little taller; treble
     sends a fine shimmer travelling along them; every new lyric line sends one
     soft wave of light across the sky, and the part of the sky above the sung
     word glows a little brighter (eased, never snapped).
   - A faint dusting of stars, and in Desktop / Ambient Lock a dark distant
     mountain ridge with a few pines in front of the sky (pre-rendered per
     resize; the night-sky wash and horizon glow behind it are static CSS in
     aurora.css, so they cost nothing per frame). Everywhere mode keeps only
     light, low-alpha curtains high in the sky and a few stars, so the user's
     apps and the lyrics stay calm and readable.
   - Over the centre column (album art, NOW PLAYING, title) the veil parts:
     the curtains dim and their bright seam arches up behind the art, so the
     small track info always sits on calm night sky.
   - Paused: the sky slows down and dims. Reduced motion: the curtains stand
     still and only fade very slowly; no shimmer, waves or twinkle.

   Performance contract (LUMEN's 120 FPS engine):
   - Frame-rate independent: every motion is scaled by dt (clamped to 50 ms).
   - No shadowBlur / ctx.filter. Curtain strips, stars and the ridge are
     sprites painted only when the colours (or the size) really change;
     while Chameleon tweens between songs, colour rebuilds are throttled and
     spread over a few frames (a handful of sprites per frame).
   - Everything is drawn straight onto the scene canvas (no intermediate
     canvas, so nothing forces a synchronous raster flush mid-frame), and the
     strips overlap only as much as the veil needs, to keep the fill cost low.
   - No per-frame allocations: state lives in typed arrays allocated once,
     draw coordinates are whole device pixels and alpha values come from a
     pre-boxed table, so the hot path creates no garbage.
   - Strip and star counts scale with the canvas size and quality ("battery"
     draws about half), with hard caps. The canvas is always cleared to
     transparent (Everywhere mode floats over the user's other apps).

   Plain browser script (no bundler / modules). Registers itself with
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
  const MAX_DT = 0.05;              // physics dt clamp (seconds)
  const HUES = 16;                  // colour sprites along the palette loop
  const VARIANTS = 3;               // baked ray patterns
  const SPR_W = 40;                 // curtain sprite (px, drawn stretched)
  const SPR_H = 160;
  const EDGE = 0.86;                // where the bright lower edge sits in the sprite
  const MAX_CURTAINS = 4;
  const MAX_STRIPS = 520;           // across all curtains (typed-array capacity)
  const STRIPS_PER_CURTAIN = 104;   // for a full-width curtain at "high"
  const BATTERY_STRIP_RATIO = 0.56;
  const STRIP_OVERLAP = 2.1;        // strip width / strip spacing
  const FOLD = 0.42;                // fold strength (strip density varies ~2.4x)
  const MAX_STARS = 150;
  const AREA_PER_STAR = 12500;      // CSS px^2 per star at "high"
  const ALPHA_STEPS = 128;
  const COLOR_REBUILD_GAP = 0.15;   // seconds between colour rebuilds while tweening
  const SPRITES_PER_FRAME = 12;     // curtain sprites repainted per frame during a rebuild
  const SEED = 0x5eeda0a0;          // fixed: the same sky every time
  const STILL_TIME = 23;            // the composition shown under reduced motion

  // Signature palette
  const GREEN = [124, 245, 196];
  const TEAL = [53, 208, 186];
  const VIOLET = [155, 123, 255];
  const WHITE = [255, 255, 255];
  const DEFAULT_PRIMARY = "#ff8a20";
  const DEFAULT_SECONDARY = "#ff3b00";

  // Pre-boxed alpha values: a generic-elements array keeps every entry as a heap
  // number, so `ctx.globalAlpha = ALPHA[k]` never allocates in the hot path.
  const ALPHA = ["boxed"];
  for (let i = 0; i <= ALPHA_STEPS; i++) ALPHA[i] = i / ALPHA_STEPS;

  // Curtain layouts per mode (fractions of the canvas):
  // [x0, x1, base (lower edge y), tilt, height, alpha, hue offset]
  // The first curtains are the ones kept on "battery".
  const LAYOUTS = {
    desktop: [
      [-0.08, 1.06, 0.34, -0.06, 0.25, 0.8, 0.0],
      [0.14, 1.14, 0.255, 0.07, 0.19, 0.55, 0.36],
      [-0.14, 0.56, 0.305, 0.11, 0.22, 0.5, 0.64]
    ],
    "ambient-lock": [
      [-0.08, 1.06, 0.355, -0.06, 0.27, 0.86, 0.0],
      [0.14, 1.14, 0.26, 0.07, 0.2, 0.6, 0.36],
      [-0.14, 0.56, 0.31, 0.11, 0.23, 0.56, 0.64],
      [0.58, 1.16, 0.42, -0.05, 0.12, 0.3, 0.18]
    ],
    everywhere: [
      [-0.06, 1.06, 0.215, -0.05, 0.17, 0.5, 0.0],
      [0.2, 1.12, 0.15, 0.06, 0.12, 0.32, 0.4]
    ]
  };

  // The veil parts over the centre column (album art, NOW PLAYING, title):
  // there the curtains dim and their bright lower seam arches up behind the
  // art, so the small track info sits on calm night sky.
  // [depth (0..1 alpha taken away at the centre), half-width (fraction of the
  //  width, with a px floor), arch lift (fraction of the height)]
  const CALM = {
    desktop: [0.6, 0.2, 200, 0.055],
    "ambient-lock": [0.78, 0.21, 250, 0.075],
    everywhere: [0.35, 0.2, 200, 0.02]
  };

  // ----------------------------------------------------
  // PURE HELPERS
  // ----------------------------------------------------
  function clamp01(v) {
    return v > 0 ? (v < 1 ? v : 1) : 0;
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

  // "#rgb" / "#rrggbb" / "rgb(r, g, b)" -> out[0..2]; false if unreadable
  function parseColorInto(str, out) {
    const s = String(str || "").trim();
    let m = /^#([0-9a-f]{3})$/i.exec(s);
    if (m) {
      for (let i = 0; i < 3; i++) out[i] = parseInt(m[1][i], 16) * 17;
      return true;
    }
    m = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(s);
    if (m) {
      const n = parseInt(m[1], 16);
      out[0] = (n >> 16) & 255;
      out[1] = (n >> 8) & 255;
      out[2] = n & 255;
      return true;
    }
    m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(s);
    if (m) {
      for (let i = 0; i < 3; i++) out[i] = Math.max(0, Math.min(255, Math.round(Number(m[i + 1]))));
      return true;
    }
    return false;
  }

  function rgbToHsl(c) {
    const r = c[0] / 255;
    const g = c[1] / 255;
    const b = c[2] / 255;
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
      h /= 6;
    }
    return [h, s, l];
  }

  function hueToChannel(p, q, t) {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  }

  function hslToRgb(h, s, l) {
    if (s <= 0) {
      const v = Math.round(l * 255);
      return [v, v, v];
    }
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    return [
      Math.round(hueToChannel(p, q, h + 1 / 3) * 255),
      Math.round(hueToChannel(p, q, h) * 255),
      Math.round(hueToChannel(p, q, h - 1 / 3) * 255)
    ];
  }

  // Mixes two colours along the shorter hue arc (keeps them vivid; a grey takes
  // the other colour's hue), with a lightness floor so the light stays luminous
  // in additive blending.
  function mixHsl(a, b, t, minL) {
    const A = rgbToHsl(a);
    const B = rgbToHsl(b);
    let ha = A[0];
    let hb = B[0];
    if (A[1] < 0.08) ha = hb;
    if (B[1] < 0.08) hb = ha;
    let dh = hb - ha;
    if (dh > 0.5) dh -= 1;
    if (dh < -0.5) dh += 1;
    let h = ha + dh * t;
    h -= Math.floor(h);
    const s = A[1] + (B[1] - A[1]) * t;
    let l = A[2] + (B[2] - A[2]) * t;
    if (minL && l < minL) l = minL;
    if (l > 0.8) l = 0.8;
    return hslToRgb(h, s, l);
  }

  function mixRgb(a, b, t) {
    return [Math.round(a[0] + (b[0] - a[0]) * t), Math.round(a[1] + (b[1] - a[1]) * t), Math.round(a[2] + (b[2] - a[2]) * t)];
  }

  function rgba(c, a) {
    return "rgba(" + c[0] + "," + c[1] + "," + c[2] + "," + a + ")";
  }

  function smooth(t) {
    return t * t * (3 - 2 * t);
  }

  function createSurface(w, h) {
    if (typeof document === "undefined" || !document.createElement) return null;
    const c = document.createElement("canvas");
    c.width = Math.max(1, w | 0);
    c.height = Math.max(1, h | 0);
    const ctx = c.getContext("2d");
    return ctx ? { canvas: c, ctx } : null;
  }

  function resizeSurface(surface, w, h) {
    if (!surface) return;
    w = Math.max(1, w | 0);
    h = Math.max(1, h | 0);
    if (surface.canvas.width !== w) surface.canvas.width = w;
    if (surface.canvas.height !== h) surface.canvas.height = h;
    surface.ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  function releaseSurface(surface) {
    if (surface && surface.canvas) {
      surface.canvas.width = 1;
      surface.canvas.height = 1;
    }
  }

  // ----------------------------------------------------
  // SPRITE PAINTERS (run on colour change / resize only)
  // ----------------------------------------------------

  // Alpha-only curtain texture: a soft column with a few fine rays of different
  // heights, a dim top, a bright lower edge and a short glow below it.
  function paintRayMask(surface, rng) {
    const ctx = surface.ctx;
    ctx.globalCompositeOperation = "source-over";
    ctx.clearRect(0, 0, SPR_W, SPR_H);

    const base = ctx.createLinearGradient(0, 0, SPR_W, 0);
    base.addColorStop(0, "rgba(255,255,255,0)");
    base.addColorStop(0.5, "rgba(255,255,255,0.4)");
    base.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = base;
    ctx.fillRect(0, 0, SPR_W, SPR_H);

    ctx.globalCompositeOperation = "lighter";
    for (let r = 0; r < 5; r++) {
      const cx = 5 + rng() * (SPR_W - 10);
      const w = 1.2 + rng() * 3.2;
      const inten = 0.25 + rng() * 0.5;
      const top = rng() * 0.38 * SPR_H;
      const g = ctx.createLinearGradient(0, top, 0, SPR_H);
      g.addColorStop(0, "rgba(255,255,255,0)");
      g.addColorStop(0.35, "rgba(255,255,255," + (inten * 0.7).toFixed(3) + ")");
      g.addColorStop(1, "rgba(255,255,255," + inten.toFixed(3) + ")");
      ctx.fillStyle = g;
      ctx.fillRect(cx - w / 2, top, w, SPR_H - top);
      ctx.globalAlpha = 0.35;
      ctx.fillRect(cx - w * 1.3, top, w * 2.6, SPR_H - top);
      ctx.globalAlpha = 1;
    }

    // Vertical profile: faint top, brightening towards the lower edge, then a quick fade
    ctx.globalCompositeOperation = "destination-in";
    const v = ctx.createLinearGradient(0, 0, 0, SPR_H);
    v.addColorStop(0, "rgba(0,0,0,0)");
    v.addColorStop(0.12, "rgba(0,0,0,0.12)");
    v.addColorStop(0.45, "rgba(0,0,0,0.42)");
    v.addColorStop(0.72, "rgba(0,0,0,0.72)");
    v.addColorStop(EDGE - 0.02, "rgba(0,0,0,1)");
    v.addColorStop(EDGE + 0.03, "rgba(0,0,0,0.5)");
    v.addColorStop(0.95, "rgba(0,0,0,0.1)");
    v.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = v;
    ctx.fillRect(0, 0, SPR_W, SPR_H);

    // Horizontal envelope so overlapping strips melt into one veil
    const h = ctx.createLinearGradient(0, 0, SPR_W, 0);
    h.addColorStop(0, "rgba(0,0,0,0)");
    h.addColorStop(0.22, "rgba(0,0,0,0.7)");
    h.addColorStop(0.5, "rgba(0,0,0,1)");
    h.addColorStop(0.78, "rgba(0,0,0,0.7)");
    h.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = h;
    ctx.fillRect(0, 0, SPR_W, SPR_H);
    ctx.globalCompositeOperation = "source-over";
  }

  // One coloured curtain sprite: upper tone at the top, lower tone along the
  // body, a pale seam at the bright edge; shaped by a ray mask.
  function paintCurtainSprite(surface, mask, low, up) {
    const ctx = surface.ctx;
    ctx.globalCompositeOperation = "source-over";
    ctx.clearRect(0, 0, SPR_W, SPR_H);
    const g = ctx.createLinearGradient(0, 0, 0, SPR_H);
    g.addColorStop(0, rgba(up, 1));
    g.addColorStop(0.38, rgba(up, 1));
    g.addColorStop(0.66, rgba(mixRgb(up, low, 0.7), 1));
    g.addColorStop(0.8, rgba(low, 1));
    g.addColorStop(EDGE, rgba(mixRgb(low, WHITE, 0.42), 1));
    g.addColorStop(0.93, rgba(low, 1));
    g.addColorStop(1, rgba(low, 1));
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, SPR_W, SPR_H);
    ctx.globalCompositeOperation = "destination-in";
    ctx.drawImage(mask.canvas, 0, 0);
    ctx.globalCompositeOperation = "source-over";
  }

  // Tiny star: white core, faint icy halo
  function paintStarSprite(surface) {
    const ctx = surface.ctx;
    const n = surface.canvas.width;
    const c = n / 2;
    ctx.clearRect(0, 0, n, n);
    const g = ctx.createRadialGradient(c, c, 0, c, c, c);
    g.addColorStop(0, "rgba(255,255,255,1)");
    g.addColorStop(0.18, "rgba(245,252,255,0.9)");
    g.addColorStop(0.36, "rgba(200,235,255,0.26)");
    g.addColorStop(0.65, "rgba(180,225,255,0.06)");
    g.addColorStop(1, "rgba(180,225,255,0)");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, n, n);
  }

  // Distant mountain ridge (snow light on the peaks, a faint rim of aurora light)
  // and a nearer line of hills with a few pines. The hills thin out towards the
  // bottom so LUMEN's edge glow still shows through there.
  // w / h in CSS px, s = device scale of the surface.
  function paintRidge(surface, w, h, s, rng) {
    const ctx = surface.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = "source-over";
    ctx.clearRect(0, 0, surface.canvas.width, surface.canvas.height);
    ctx.setTransform(s, 0, 0, s, 0, 0);

    // Far mountains: a few overlapping peaks
    const peaks = 7;
    const px = [];
    const ph = [];
    const pw = [];
    for (let i = 0; i < peaks; i++) {
      px.push(((i + 0.15 + rng() * 0.7) / peaks) * w * 1.1 - w * 0.05);
      ph.push(h * (0.4 + rng() * 0.38));
      pw.push(w * (0.1 + rng() * 0.09));
    }
    const step = 4;
    const far = [];
    let topY = h;
    for (let x = 0; x <= w + step; x += step) {
      let y = h * 0.32;
      for (let i = 0; i < peaks; i++) {
        const d = Math.abs(x - px[i]) / pw[i];
        if (d < 1) {
          const v = ph[i] * Math.pow(1 - d, 1.35);
          if (v > y) y = v;
        }
      }
      y += Math.sin(x * 0.043) * 2.2 + Math.sin(x * 0.11 + 1.3) * 1.2;
      const yy = h - y;
      far.push(yy);
      if (yy < topY) topY = yy;
    }
    const tracePath = (pts) => {
      ctx.beginPath();
      ctx.moveTo(0, h);
      for (let i = 0; i < pts.length; i++) ctx.lineTo(i * step, pts[i]);
      ctx.lineTo(w + step, h);
      ctx.closePath();
    };
    const fg = ctx.createLinearGradient(0, topY, 0, h);
    fg.addColorStop(0, "rgba(13,24,40,0.97)");
    fg.addColorStop(0.55, "rgba(8,15,27,0.94)");
    fg.addColorStop(1, "rgba(6,11,20,0.7)");
    tracePath(far);
    ctx.fillStyle = fg;
    ctx.fill();
    // Snow light on the peaks (clipped to the mountains)
    ctx.save();
    tracePath(far);
    ctx.clip();
    const sg = ctx.createLinearGradient(0, topY, 0, topY + h * 0.38);
    sg.addColorStop(0, "rgba(175,205,230,0.16)");
    sg.addColorStop(1, "rgba(175,205,230,0)");
    ctx.fillStyle = sg;
    ctx.fillRect(0, topY, w, h * 0.38);
    ctx.restore();
    // Rim of aurora light along the crest
    ctx.beginPath();
    ctx.moveTo(0, far[0]);
    for (let i = 1; i < far.length; i++) ctx.lineTo(i * step, far[i]);
    ctx.strokeStyle = "rgba(140,235,205,0.2)";
    ctx.lineWidth = 1;
    ctx.stroke();

    // Near hills with pines
    const near = [];
    for (let x = 0; x <= w + step; x += step) {
      const y = h * (0.2 + 0.06 * Math.sin(x * 0.0041 + 0.7) + 0.035 * Math.sin(x * 0.013 + 2.1) + 0.012 * Math.sin(x * 0.05));
      near.push(h - y);
    }
    const ng = ctx.createLinearGradient(0, h * 0.7, 0, h);
    ng.addColorStop(0, "rgba(3,7,13,0.98)");
    ng.addColorStop(0.55, "rgba(3,7,13,0.9)");
    ng.addColorStop(1, "rgba(3,7,13,0.55)");
    tracePath(near);
    ctx.fillStyle = ng;
    ctx.fill();
    ctx.fillStyle = "rgba(3,7,13,0.98)";
    let x = rng() * 40;
    while (x < w) {
      const idx = Math.min(near.length - 1, Math.max(0, Math.round(x / step)));
      const baseY = near[idx] + 3;
      const th = h * (0.07 + rng() * 0.1);
      const tw = th * (0.34 + rng() * 0.08);
      ctx.beginPath();
      for (let tier = 0; tier < 3; tier++) {
        const ty = baseY - th * tier * 0.28;
        const half = (tw * (1 - tier * 0.24)) / 2;
        ctx.moveTo(x - half, ty);
        ctx.lineTo(x, ty - th * (0.5 - tier * 0.05));
        ctx.lineTo(x + half, ty);
        ctx.closePath();
      }
      ctx.fill();
      x += rng() < 0.6 ? 6 + rng() * 10 : 50 + rng() * 150;
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  // ----------------------------------------------------
  // SCENE
  // ----------------------------------------------------
  class AuroraScene {
    constructor(env) {
      this.ctx = env.ctx;
      this.w = 0;
      this.h = 0;
      this.dpr = 1;
      this.mode = env.mode || "desktop";
      this.reduced = !!env.reducedMotion;
      this.quality = "high";

      // Colours (user + palette); sprites are (re)painted lazily in frame()
      this.pri = [255, 138, 32];
      this.sec = [255, 59, 0];
      parseColorInto(DEFAULT_PRIMARY, this.pri);
      parseColorInto(DEFAULT_SECONDARY, this.sec);
      this._tmpA = [0, 0, 0];
      this._tmpB = [0, 0, 0];
      this.colorsDirty = true;
      this.lastBuild = -1;
      this.palLow = new Array(HUES);
      this.palUp = new Array(HUES);
      this.rebuildAt = HUES * VARIANTS; // sprite index of an ongoing rebuild (done)

      // Sprites
      const rng = mulberry32(SEED);
      this.masks = [];
      for (let v = 0; v < VARIANTS; v++) {
        const m = createSurface(SPR_W, SPR_H);
        if (m) paintRayMask(m, rng);
        this.masks.push(m);
      }
      this.sprites = [];
      for (let i = 0; i < HUES * VARIANTS; i++) this.sprites.push(createSurface(SPR_W, SPR_H));
      this.spriteCanvases = this.sprites.map((s) => (s ? s.canvas : null));
      this.star = createSurface(32, 32);
      if (this.star) paintStarSprite(this.star);
      this.ridge = createSurface(1, 1);

      // Curtains (struct of arrays)
      const C = MAX_CURTAINS;
      this.nCurt = 0;
      this.cX0 = new Float32Array(C);
      this.cSpan = new Float32Array(C);
      this.cBase = new Float32Array(C);
      this.cTilt = new Float32Array(C);
      this.cHt = new Float32Array(C);
      this.cAmp = new Float32Array(C);
      this.cHue = new Float32Array(C);
      this.cN = new Int32Array(C);
      this.cOff = new Int32Array(C);
      this.cK1 = new Float32Array(C);
      this.cW1 = new Float32Array(C);
      this.cP1 = new Float32Array(C);
      this.cK2 = new Float32Array(C);
      this.cW2 = new Float32Array(C);
      this.cP2 = new Float32Array(C);
      this.cKf = new Float32Array(C);
      this.cWf = new Float32Array(C);
      this.cPf = new Float32Array(C);
      this.cKr = new Float32Array(C);
      this.cWr = new Float32Array(C);
      this.cPr = new Float32Array(C);
      this.cKr2 = new Float32Array(C);
      this.cWr2 = new Float32Array(C);
      this.cPr2 = new Float32Array(C);
      this.cKh = new Float32Array(C);
      this.cWh = new Float32Array(C);
      this.cPh = new Float32Array(C);
      for (let c = 0; c < C; c++) {
        this.cK1[c] = TAU * (0.9 + rng() * 0.6);
        this.cW1[c] = 0.07 + rng() * 0.06;
        this.cP1[c] = rng() * TAU;
        this.cK2[c] = TAU * (2.2 + rng() * 1.4);
        this.cW2[c] = 0.12 + rng() * 0.08;
        this.cP2[c] = rng() * TAU;
        this.cKf[c] = TAU * (1.3 + rng() * 0.7);
        this.cWf[c] = 0.05 + rng() * 0.04;
        this.cPf[c] = rng() * TAU;
        this.cKr[c] = TAU * (5 + rng() * 3);
        this.cWr[c] = 0.16 + rng() * 0.1;
        this.cPr[c] = rng() * TAU;
        this.cKr2[c] = TAU * (2.4 + rng() * 1.5);
        this.cWr2[c] = 0.1 + rng() * 0.08;
        this.cPr2[c] = rng() * TAU;
        this.cKh[c] = TAU * (3 + rng() * 2);
        this.cWh[c] = 0.09 + rng() * 0.07;
        this.cPh[c] = rng() * TAU;
      }
      // Per-strip character (ray brightness, height, texture variant)
      this.sRnd = new Float32Array(MAX_STRIPS);
      this.sHj = new Float32Array(MAX_STRIPS);
      this.sVar = new Uint8Array(MAX_STRIPS);
      for (let i = 0; i < MAX_STRIPS; i++) {
        const r = rng();
        this.sRnd[i] = 0.5 + 0.42 * r * r + 0.12 * rng();
        this.sHj[i] = 0.82 + rng() * 0.32;
        this.sVar[i] = (rng() * VARIANTS) | 0;
      }
      this.stripW = 40;   // CSS px
      this.stripWD = 40;  // device px

      // Stars (layout kept in 0..1 so it is stable across resizes)
      this.nStars = 0;
      this.stX = new Int32Array(MAX_STARS);
      this.stY = new Int32Array(MAX_STARS);
      this.stS = new Int32Array(MAX_STARS);
      this.stA = new Float32Array(MAX_STARS);
      this.stPh = new Float32Array(MAX_STARS);
      this.stSp = new Float32Array(MAX_STARS);
      this.stU = new Float32Array(MAX_STARS);
      this.stV = new Float32Array(MAX_STARS);
      this.stR = new Float32Array(MAX_STARS);
      for (let i = 0; i < MAX_STARS; i++) {
        this.stU[i] = rng();
        this.stV[i] = rng();
        this.stR[i] = rng();
        this.stPh[i] = rng() * TAU;
        this.stSp[i] = 0.4 + rng() * 1.1;
      }

      // Ridge placement (device px, whole numbers)
      this.showRidge = false;
      this.ridgeY = 0;
      this.ridgeH = 0;

      // Animation state
      this.t = STILL_TIME;      // scene time (slows down while paused)
      this.rt = 0;              // real time
      this.flow = 0;            // colour flow along the ribbons
      this.flowKick = 0;        // extra flow eased in after a new line
      this.activity = 1;
      this.bassS = 0;
      this.trebS = 0;
      this.beatS = 0;
      this.lineGlow = 0;
      this.ripplePos = 2;
      this.rippleAmp = 0;
      this.ancX = 0;
      this.ancW = 120;
      this.ancS = 0;
      this.tgtX = 0;
      this.tgtW = 120;
      this.tgtS = 0;
      this.hasAnchor = false;
      this.wordPulse = 0;
      this.modeGain = 1;
      this.calmDepth = 0;
      this.calmHalf = 200;
      this.calmLift = 0;

      this._layout();
    }

    // ---------------- host API ----------------

    resize(env) {
      this.ctx = env.ctx;
      this.w = env.width;
      this.h = env.height;
      this.dpr = env.dpr || 1;
      const reduced = !!env.reducedMotion;
      if (reduced && !this.reduced) this.t = STILL_TIME;
      this.reduced = reduced;
      if (env.mode) this.mode = env.mode;
      this._layout();
    }

    setColors(primary, secondary) {
      const a = this._tmpA;
      const b = this._tmpB;
      if (!parseColorInto(primary, a)) parseColorInto(DEFAULT_PRIMARY, a);
      if (!parseColorInto(secondary, b)) parseColorInto(DEFAULT_SECONDARY, b);
      let diff = 0;
      for (let i = 0; i < 3; i++) diff = Math.max(diff, Math.abs(a[i] - this.pri[i]), Math.abs(b[i] - this.sec[i]));
      if (diff < 2) return; // same colours: keep the sprites
      for (let i = 0; i < 3; i++) {
        this.pri[i] = a[i];
        this.sec[i] = b[i];
      }
      this.colorsDirty = true;
    }

    setQuality(q) {
      const next = q === "battery" ? "battery" : "high";
      if (next === this.quality) return;
      this.quality = next;
      this._layout();
    }

    setMode(mode) {
      if (mode === this.mode) return;
      this.mode = mode;
      this._layout();
    }

    setAnchors(list) {
      let best = null;
      if (list && list.length) {
        for (let i = 0; i < list.length; i++) {
          const a = list[i];
          if (a && a.w > 0 && (!best || a.strength > best.strength)) best = a;
        }
      }
      if (!best) {
        this.tgtS = 0;
        return;
      }
      this.tgtX = best.x;
      this.tgtW = Math.max(60, best.w);
      this.tgtS = clamp01(best.strength);
      if (!this.hasAnchor) {
        // First anchor: start where the word is (from then on it eases)
        this.ancX = best.x;
        this.ancW = this.tgtW;
        this.hasAnchor = true;
      }
    }

    onLine() {
      if (this.reduced) return;
      this.lineGlow = 1;
      this.ripplePos = -0.25;
      this.rippleAmp = 1;
      this.flowKick += 0.06;
    }

    onWord() {
      if (!this.reduced) this.wordPulse = 1;
    }

    destroy() {
      for (const s of this.sprites) releaseSurface(s);
      for (const m of this.masks) releaseSurface(m);
      releaseSurface(this.ridge);
      releaseSurface(this.star);
      this.sprites = [];
      this.spriteCanvases = [];
      this.masks = [];
      this.ridge = this.star = null;
      this.nCurt = 0;
      this.nStars = 0;
    }

    // ---------------- layout ----------------

    _layout() {
      const w = this.w;
      const h = this.h;
      const mode = this.mode === "everywhere" || this.mode === "ambient-lock" ? this.mode : "desktop";
      const battery = this.quality === "battery";
      const layout = LAYOUTS[mode];
      let n = layout.length;
      if (battery) n = mode === "everywhere" ? 1 : mode === "ambient-lock" ? 3 : 2;
      this.nCurt = n;
      this.showRidge = mode !== "everywhere";
      this.modeGain = mode === "everywhere" ? 0.62 : mode === "ambient-lock" ? 1.06 : 1;
      const calm = CALM[mode];
      this.calmDepth = calm[0];
      this.calmHalf = Math.max(calm[2], calm[1] * w);
      this.calmLift = calm[3];

      let off = 0;
      const ratio = battery ? BATTERY_STRIP_RATIO : 1;
      for (let c = 0; c < n; c++) {
        const L = layout[c];
        this.cX0[c] = L[0];
        this.cSpan[c] = L[1] - L[0];
        this.cBase[c] = L[2];
        this.cTilt[c] = L[3];
        this.cHt[c] = L[4];
        this.cAmp[c] = L[5];
        this.cHue[c] = L[6];
        let count = Math.round(STRIPS_PER_CURTAIN * ratio * (this.cSpan[c] / 1.14));
        count = Math.max(12, Math.min(count, MAX_STRIPS - off));
        this.cN[c] = count;
        this.cOff[c] = off;
        off += count;
      }
      // Strip width follows the spacing so the veil stays continuous
      const spacing = w > 0 ? (1.14 * w) / (STRIPS_PER_CURTAIN * ratio) : 12;
      this.stripW = Math.max(16, spacing * STRIP_OVERLAP);

      if (!(w > 0) || !(h > 0)) return;
      const dpr = this.dpr;
      this.stripWD = Math.max(2, Math.round(this.stripW * dpr));

      // Stars: a faint dusting, mostly high in the sky
      const everywhere = mode === "everywhere";
      let stars = Math.round((w * h) / AREA_PER_STAR);
      stars = Math.max(24, Math.min(MAX_STARS, stars));
      if (battery) stars = Math.round(stars * 0.6);
      if (everywhere) stars = Math.round(stars * 0.35);
      this.nStars = stars;
      const skyBottom = everywhere ? 0.34 : 0.8;
      for (let i = 0; i < stars; i++) {
        const y = Math.pow(this.stV[i], 1.3) * skyBottom * h;
        const r = this.stR[i];
        const size = (r > 0.93 ? 8 : r > 0.7 ? 6 : 4.5) * (dpr > 1 ? 1.5 : 1);
        this.stS[i] = Math.round(size);
        this.stX[i] = Math.round(this.stU[i] * w * dpr - this.stS[i] / 2);
        this.stY[i] = Math.round(y * dpr - this.stS[i] / 2);
        const fade = 1 - 0.6 * (y / (skyBottom * h));
        this.stA[i] = (0.24 + 0.62 * r * r) * fade * (everywhere ? 0.5 : 1);
      }

      // Ridge (Desktop / Ambient Lock)
      if (this.showRidge) {
        const rh = Math.round(h * (mode === "ambient-lock" ? 0.17 : 0.15));
        const rs = Math.min(dpr, 1.5);
        resizeSurface(this.ridge, Math.ceil(w * rs), Math.ceil(rh * rs));
        if (this.ridge) paintRidge(this.ridge, w, rh, rs, mulberry32(SEED ^ 0x9e3779b9));
        this.ridgeY = Math.round((h - rh) * dpr);
        this.ridgeH = Math.round(h * dpr) - this.ridgeY;
      } else {
        resizeSurface(this.ridge, 1, 1);
        this.ridgeH = 0;
      }
    }

    // ---------------- colours ----------------

    // Starts repainting the curtain sprites for the current colours. The sprites
    // are then repainted a few per frame (_stepRebuild), so a Chameleon tween
    // between songs never puts the whole rebuild into one frame.
    _startRebuild() {
      this.colorsDirty = false;
      this.lastBuild = this.rt;
      const P = this.pri;
      const S = this.sec;
      // Lower-edge tones loop: green -> teal -> teal + primary -> green
      const lows = [GREEN, TEAL, mixHsl(TEAL, P, 0.5, 0.56)];
      // Curtain-top tones: violet + secondary -> violet -> violet + primary
      const ups = [mixHsl(VIOLET, S, 0.45, 0.55), VIOLET, mixHsl(VIOLET, P, 0.4, 0.55)];
      for (let b = 0; b < HUES; b++) {
        const f = (b / HUES) * 3;
        const k = Math.floor(f) % 3;
        const t = smooth(f - Math.floor(f));
        this.palLow[b] = mixRgb(lows[k], lows[(k + 1) % 3], t);
        this.palUp[b] = mixRgb(ups[k], ups[(k + 1) % 3], t);
      }
      this.rebuildAt = 0;
    }

    _stepRebuild(count) {
      const total = HUES * VARIANTS;
      const end = Math.min(total, this.rebuildAt + count);
      for (let i = this.rebuildAt; i < end; i++) {
        const v = (i / HUES) | 0;
        const b = i - v * HUES;
        const s = this.sprites[i];
        if (s && this.masks[v]) paintCurtainSprite(s, this.masks[v], this.palLow[b], this.palUp[b]);
      }
      this.rebuildAt = end;
    }

    // ---------------- frame ----------------

    frame(dtMs, audio, playing) {
      const w = this.w;
      const h = this.h;
      const ctx = this.ctx;
      if (!ctx || !(w > 0) || !(h > 0)) return;
      let dt = dtMs / 1000;
      if (!(dt > 0)) dt = 0;
      if (dt > MAX_DT) dt = MAX_DT;
      this.rt += dt;

      if (this.colorsDirty && (this.lastBuild < 0 || this.rt - this.lastBuild >= COLOR_REBUILD_GAP)) {
        const first = this.lastBuild < 0;
        this._startRebuild();
        if (first) this._stepRebuild(HUES * VARIANTS); // nothing painted yet: all at once
      }
      if (this.rebuildAt < HUES * VARIANTS) this._stepRebuild(SPRITES_PER_FRAME);

      const reduced = this.reduced;
      // Music: smoothed bass (breath), treble (shimmer), beat
      const bass = reduced ? 0 : clamp01(audio ? audio.bass : 0);
      const treb = reduced ? 0 : clamp01(audio ? audio.treble : 0);
      const beat = reduced ? 0 : clamp01(audio ? audio.beat : 0);
      this.bassS += (bass - this.bassS) * (1 - Math.exp(-dt / (bass > this.bassS ? 0.12 : 0.45)));
      this.trebS += (treb - this.trebS) * (1 - Math.exp(-dt / (treb > this.trebS ? 0.08 : 0.3)));
      this.beatS = Math.max(beat > 0.55 ? beat : 0, this.beatS * Math.exp(-dt / 0.35));
      this.activity += ((playing ? 1 : 0) - this.activity) * (1 - Math.exp(-dt / 1.4));

      const speed = reduced ? 0 : 0.3 + 0.7 * this.activity;
      this.t += dt * speed;
      const kick = this.flowKick * (1 - Math.exp(-dt / 1.2));
      this.flowKick -= kick;
      if (!reduced) this.flow += dt * speed * 0.011 + kick;
      if (this.flow > 1000) this.flow -= 1000;

      this.lineGlow *= Math.exp(-dt / 1.8);
      this.wordPulse *= Math.exp(-dt / 0.6);
      if (this.rippleAmp > 0.002) {
        this.ripplePos += dt * 0.42;
        this.rippleAmp *= Math.exp(-dt / 2.6);
        if (this.ripplePos > 1.4) this.rippleAmp = 0;
      }
      const ea = 1 - Math.exp(-dt * 2.4);
      this.ancX += (this.tgtX - this.ancX) * ea;
      this.ancW += (this.tgtW - this.ancW) * ea;
      this.ancS += (this.tgtS - this.ancS) * (1 - Math.exp(-dt * 1.6));

      // Overall brightness: mode, playback, bass breath, new-line swell
      let gain = this.modeGain * (0.62 + 0.38 * this.activity);
      if (reduced) gain *= 0.93 + 0.07 * Math.sin(this.rt * (TAU / 18));
      else gain *= 0.8 + 0.3 * this.bassS + 0.08 * this.beatS + 0.16 * this.lineGlow;

      const cw = ctx.canvas.width;
      const ch = ctx.canvas.height;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalCompositeOperation = "source-over";
      ctx.globalAlpha = 1;
      ctx.clearRect(0, 0, cw, ch);

      // 1. Stars
      ctx.globalCompositeOperation = "lighter";
      if (this.star) {
        const star = this.star.canvas;
        const tw = this.rt;
        for (let i = 0; i < this.nStars; i++) {
          let a = this.stA[i];
          if (!reduced) a *= 0.72 + 0.28 * Math.sin(this.stPh[i] + tw * this.stSp[i]);
          let k = (a * ALPHA_STEPS + 0.5) | 0;
          if (k <= 0) continue;
          if (k > ALPHA_STEPS) k = ALPHA_STEPS;
          ctx.globalAlpha = ALPHA[k];
          ctx.drawImage(star, this.stX[i], this.stY[i], this.stS[i], this.stS[i]);
        }
      }

      // 2. Aurora curtains
      if (this.nCurt > 0 && this.spriteCanvases.length) this._drawCurtains(ctx, gain);

      // 3. Mountain ridge in front of the sky
      ctx.globalCompositeOperation = "source-over";
      if (this.showRidge && this.ridge && this.ridgeH > 0) {
        ctx.globalAlpha = 1;
        ctx.drawImage(this.ridge.canvas, 0, this.ridgeY, cw, this.ridgeH);
      }

      ctx.globalAlpha = 1;
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    }

    // Draws the curtains onto ctx (identity transform, "lighter" compositing)
    _drawCurtains(ctx, gain) {
      const w = this.w;
      const h = this.h;
      const dpr = this.dpr;
      const t = this.t;
      const sprites = this.spriteCanvases;
      const swD = this.stripWD;
      const halfW = this.stripW * 0.5;
      const bass = this.bassS;
      const treb = this.trebS;
      const shimmerOn = treb > 0.02;
      const shimmerPhase = this.rt * 6.5;

      // The sky above the sung word glows a little brighter
      const bumpS = this.ancS * (0.55 + 0.45 * this.wordPulse) * (this.mode === "everywhere" ? 0.6 : 1);
      const bumpOn = bumpS > 0.01 && !this.reduced;
      const ax = this.ancX;
      const invSig = 1 / Math.max(110, this.ancW * 1.3);

      const rip = this.rippleAmp;
      const ripOn = rip > 0.01;

      // Calm centre column (see CALM)
      const calmX = w * 0.5;
      const calmInv = 1 / this.calmHalf;
      const calmDepth = this.calmDepth;
      const calmLift = this.calmLift * h;

      for (let c = 0; c < this.nCurt; c++) {
        const n = this.cN[c];
        const off = this.cOff[c];
        const x0 = this.cX0[c] * w;
        const span = this.cSpan[c] * w;
        const base = this.cBase[c] * h;
        const tilt = this.cTilt[c] * h;
        const hgt = this.cHt[c] * h * (1 + 0.1 * bass);
        const a1 = 0.04 * h;
        const a2 = 0.013 * h;
        const kf = this.cKf[c];
        const af = (FOLD * span) / kf; // folds bunch the strips but never fold them over
        const k1 = this.cK1[c];
        const k2 = this.cK2[c];
        const kr = this.cKr[c];
        const kr2 = this.cKr2[c];
        const kh = this.cKh[c];
        const p1 = this.cP1[c] + t * this.cW1[c];
        const p2 = this.cP2[c] - t * this.cW2[c];
        const pf = this.cPf[c] + t * this.cWf[c];
        const pr = this.cPr[c] + t * this.cWr[c];
        const pr2 = this.cPr2[c] - t * this.cWr2[c];
        const ph = this.cPh[c] + t * this.cWh[c];
        const amp = this.cAmp[c] * gain;
        const hue0 = this.cHue[c] + this.flow;
        const invN = 1 / (n - 1);
        const ripC = this.ripplePos - c * 0.08;

        for (let i = 0; i < n; i++) {
          const u = i * invN;
          const s = off + i;
          // Soft ends
          let e = u < 0.2 ? u / 0.2 : u > 0.8 ? (1 - u) / 0.2 : 1;
          e = e * e * (3 - 2 * e);
          const x = x0 + span * u + af * Math.sin(kf * u + pf);
          let yb = base + tilt * (u - 0.5) + a1 * Math.sin(k1 * u + p1) + a2 * Math.sin(k2 * u + p2);
          const ray = 0.5 + 0.5 * Math.sin(kr * u + pr) * Math.sin(kr2 * u + pr2);
          let hh = hgt * (0.62 + 0.38 * (0.5 + 0.5 * Math.sin(kh * u + ph))) * this.sHj[s];
          let a = amp * e * (0.22 + 0.78 * ray) * this.sRnd[s];

          if (shimmerOn) {
            // Fine bright ripples running along the ribbon
            let sh = 0.5 + 0.5 * Math.sin(u * 46 - shimmerPhase + c * 1.7);
            sh *= sh;
            sh *= sh;
            a *= 1 + treb * 1.1 * sh;
          }
          if (bumpOn) {
            const d = (x - ax) * invSig;
            if (d > -1 && d < 1) {
              const q = 1 - d * d;
              const bump = bumpS * q * q;
              a *= 1 + 0.6 * bump;
              hh *= 1 + 0.16 * bump;
            }
          }
          if (ripOn) {
            const d = (u - ripC) * 9;
            if (d > -1 && d < 1) {
              const q = 1 - d * d;
              const r = rip * q * q;
              a *= 1 + 0.5 * r;
              yb -= r * 0.012 * h;
            }
          }
          {
            const d = (x - calmX) * calmInv;
            if (d > -1 && d < 1) {
              const q = 1 - d * d;
              const c = q * q;
              a *= 1 - calmDepth * c;
              yb -= calmLift * c;
              hh *= 1 - 0.18 * c;
            }
          }
          if (a < 0.004) continue;
          if (a > 1) a = 1;

          let hue = hue0 + u * 0.55;
          hue -= Math.floor(hue);
          let hb = (hue * HUES) | 0;
          if (hb >= HUES) hb = HUES - 1;
          const spr = sprites[this.sVar[s] * HUES + hb];
          if (!spr) continue;

          ctx.globalAlpha = ALPHA[(a * ALPHA_STEPS + 0.5) | 0];
          const top = yb - hh * EDGE;
          ctx.drawImage(spr, ((x - halfW) * dpr + 0.5) | 0, (top * dpr + 0.5) | 0, swD, (hh * dpr + 0.5) | 0);
        }
      }
    }
  }

  Themes.register({
    id: "aurora",
    name: "Aurora Veil",
    tagline: "Northern lights fold and ripple over a quiet arctic night while airy type breathes in their glow.",
    wordClass: "aurora-word",
    anchors: true,
    createScene(env) {
      return new AuroraScene(env);
    }
  });
})();
