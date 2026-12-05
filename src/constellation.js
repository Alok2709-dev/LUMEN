/* ==========================================================================
   LUMEN 4.0 — Constellation Lyrics Theme (Cosmic Starfield Engine)
   LUMEN by Alok Shukla
   --------------------------------------------------------------------------
   A lightweight, GPU-friendly 2D <canvas> starfield rendered *behind* the
   lyrics engine when the "Constellation" lyric style is active.

   - Glowing star nodes drift gently across depth layers (0.3..1 parallax)
     and wrap softly at the edges.
   - Geometric constellation lines form dynamically between nearby stars
     (mutual nearest-neighbour graph, max ~3 links per star) and fade in/out
     smoothly instead of popping.
   - Each anchor (active lyric word) is wired into the sky with bright
     primary -> secondary beams to its nearest stars plus a soft glowing node.
   - Twinkle, line brightness and subtle parallax bursts follow live
     bass / beat energy; rare shooting stars streak by while music plays.

   Performance contract (120+ FPS ProMotion):
   - Frame-rate independent: every motion is scaled by dt (clamped to 50ms).
   - No shadowBlur / ctx.filter. Glows are pre-rendered radial-gradient
     sprites blitted with "lighter" compositing.
   - No per-frame JS object/array allocations in the hot path: typed arrays
     are allocated once; sprites are rebuilt only when a colour really
     changes (and at most once per animation frame). (Chromium's binding for
     drawImage() still boxes fractional coordinates — a few KB/frame of
     short-lived garbage — which we accept to keep sub-pixel smooth drift.)
   - Background is always cleared to transparent (overlay / Everywhere mode).

   Plain browser script (no bundler / modules). Exposes window.ConstellationField.
   ========================================================================== */

const ConstellationField = (() => {
  "use strict";

  // ----------------------------------------------------
  // TUNABLES
  // ----------------------------------------------------
  const MAX_STARS = 140;            // hard cap (also typed-array capacity)
  const MIN_STARS = 40;
  const AREA_PER_STAR = 14000;      // CSS px^2 per star at "high" quality
  const BATTERY_STAR_RATIO = 0.6;   // "battery" quality keeps ~60% of stars
  const LINK_CAP_HIGH = 3;          // max constellation links per star
  const LINK_CAP_BATTERY = 2;
  const LINK_SPACING_HIGH = 1.5;    // link distance = linkable spacing * k
  const LINK_SPACING_BATTERY = 1.35;
  const MAX_ANCHORS = 12;
  const ANCHOR_LINKS = 3;           // stars wired to each anchor
  const MAX_DT = 0.05;              // physics dt clamp (seconds)
  const LINE_BUCKETS = 8;           // alpha buckets for batched strokes
  const LINE_GROUPS = 2;            // primary-tinted / secondary-tinted lines
  const MAX_LINES_PER_BUCKET = 512;
  const MAX_LINE_ALPHA = 0.85;
  const SPRITE = 64;                // glow sprite size (device px)
  const BEAM_W = 128;
  const BEAM_H = 16;
  const TRAIL_W = 128;
  const TRAIL_H = 8;
  const EDGE_MARGIN = 28;           // wrap / edge-fade margin (CSS px)
  const BEAT_THRESHOLD = 0.55;
  const BEAT_COOLDOWN = 0.2;        // seconds between parallax bursts
  const BURST_OMEGA = 8;            // critically damped burst spring (~600ms tail)
  const BURST_IMPULSE = 0.55;       // peak zoom ~= impulse / (omega * e) ~= 2.5%
  const BURST_LIMIT = 0.07;

  const DEFAULT_PRIMARY = "#ff8a20";
  const DEFAULT_SECONDARY = "#ff3b00";

  // ----------------------------------------------------
  // PURE HELPERS (unit-testable in Node)
  // ----------------------------------------------------

  // NaN-safe clamp to 0..1
  function clamp01(v) {
    return v > 0 ? (v < 1 ? v : 1) : 0;
  }

  // Small, fast seeded PRNG (mulberry32) so layouts can be reproduced in tests.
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
    if (code >= 48 && code <= 57) return code - 48;        // 0-9
    if (code >= 97 && code <= 102) return code - 87;       // a-f
    if (code >= 65 && code <= 70) return code - 55;        // A-F
    return -1;
  }

  // Parses "#rgb", "#rgba", "#rrggbb", "#rrggbbaa", "rgb(r, g, b)" or
  // "rgba(r, g, b, a)" into out[0..2] without allocating. Returns true on success.
  function parseColorInto(str, out) {
    if (typeof str !== "string") return false;
    let start = 0;
    let end = str.length;
    while (start < end && str.charCodeAt(start) <= 32) start++;
    while (end > start && str.charCodeAt(end - 1) <= 32) end--;
    if (start >= end) return false;

    if (str.charCodeAt(start) === 35) {
      // Hex notation
      const len = end - start - 1;
      const p = start + 1;
      if (len === 3 || len === 4) {
        const r = hexNibble(str.charCodeAt(p));
        const g = hexNibble(str.charCodeAt(p + 1));
        const b = hexNibble(str.charCodeAt(p + 2));
        if (r < 0 || g < 0 || b < 0) return false;
        out[0] = r * 17;
        out[1] = g * 17;
        out[2] = b * 17;
        return true;
      }
      if (len === 6 || len === 8) {
        for (let c = 0; c < 3; c++) {
          const hi = hexNibble(str.charCodeAt(p + c * 2));
          const lo = hexNibble(str.charCodeAt(p + c * 2 + 1));
          if (hi < 0 || lo < 0) return false;
          out[c] = hi * 16 + lo;
        }
        return true;
      }
      return false;
    }

    // Functional rgb()/rgba() notation: read the first three numbers.
    const c0 = str.charCodeAt(start) | 32;
    if (c0 !== 114) return false; // must start with "r"
    let idx = 0;
    let num = 0;
    let frac = 0;
    let inNum = false;
    let seenDot = false;
    for (let i = start; i < end && idx < 3; i++) {
      const ch = str.charCodeAt(i);
      if (ch >= 48 && ch <= 57) {
        if (seenDot) {
          frac *= 10;
          num += (ch - 48) / frac;
        } else {
          num = num * 10 + (ch - 48);
        }
        inNum = true;
      } else if (ch === 46 && !seenDot) {
        seenDot = true;
        frac = 1;
        inNum = true;
      } else if (inNum) {
        const v = Math.round(num);
        out[idx++] = v > 255 ? 255 : v;
        num = 0;
        frac = 0;
        inNum = false;
        seenDot = false;
      }
    }
    if (inNum && idx < 3) {
      const v = Math.round(num);
      out[idx++] = v > 255 ? 255 : v;
    }
    return idx === 3;
  }

  // Convenience (allocating) wrapper for tests / callers: returns [r, g, b] or null.
  function parseColor(str) {
    const out = [0, 0, 0];
    return parseColorInto(str, out) ? out : null;
  }

  // Star budget for a canvas of w x h CSS px.
  function starCountFor(w, h, quality) {
    if (!(w > 0) || !(h > 0)) return 0;
    const base = Math.min(MAX_STARS, Math.max(MIN_STARS, Math.round((w * h) / AREA_PER_STAR)));
    return quality === "battery" ? Math.max(24, Math.round(base * BATTERY_STAR_RATIO)) : base;
  }

  function mixChannel(a, b, t) {
    return Math.round(a + (b - a) * t);
  }

  function rgbaString(r, g, b, a) {
    return "rgba(" + r + "," + g + "," + b + "," + a + ")";
  }

  // Offscreen surface for sprites (DOM canvas preferred for drawImage speed).
  function createSurface(w, h) {
    let c = null;
    if (typeof document !== "undefined" && document && typeof document.createElement === "function") {
      c = document.createElement("canvas");
    } else if (typeof OffscreenCanvas !== "undefined") {
      c = new OffscreenCanvas(w, h);
    }
    if (!c) return null;
    c.width = w;
    c.height = h;
    const ctx = c.getContext("2d");
    return ctx ? { canvas: c, ctx } : null;
  }

  // ----------------------------------------------------
  // SPRITE PAINTERS (run only when colours change)
  // ----------------------------------------------------

  // Star glow: hot white core fading into a tinted halo.
  function paintStarSprite(surface, r, g, b) {
    if (!surface) return;
    const ctx = surface.ctx;
    const c = SPRITE / 2;
    ctx.clearRect(0, 0, SPRITE, SPRITE);
    const mr = mixChannel(r, 255, 0.55);
    const mg = mixChannel(g, 255, 0.55);
    const mb = mixChannel(b, 255, 0.55);
    const grad = ctx.createRadialGradient(c, c, 0, c, c, c);
    grad.addColorStop(0, "rgba(255,255,255,1)");
    grad.addColorStop(0.07, "rgba(255,255,255,0.95)");
    grad.addColorStop(0.13, rgbaString(mr, mg, mb, 0.7));
    grad.addColorStop(0.24, rgbaString(r, g, b, 0.36));
    grad.addColorStop(0.45, rgbaString(r, g, b, 0.11));
    grad.addColorStop(0.72, rgbaString(r, g, b, 0.025));
    grad.addColorStop(1, rgbaString(r, g, b, 0));
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, SPRITE, SPRITE);
  }

  // Anchor node / celestial halo: soft primary core blooming into secondary.
  function paintNodeSprite(surface, p, s) {
    if (!surface) return;
    const ctx = surface.ctx;
    const c = SPRITE / 2;
    ctx.clearRect(0, 0, SPRITE, SPRITE);
    const grad = ctx.createRadialGradient(c, c, 0, c, c, c);
    grad.addColorStop(0, rgbaString(mixChannel(p[0], 255, 0.5), mixChannel(p[1], 255, 0.5), mixChannel(p[2], 255, 0.5), 0.75));
    grad.addColorStop(0.18, rgbaString(p[0], p[1], p[2], 0.45));
    grad.addColorStop(0.42, rgbaString(s[0], s[1], s[2], 0.17));
    grad.addColorStop(0.7, rgbaString(s[0], s[1], s[2], 0.05));
    grad.addColorStop(1, rgbaString(s[0], s[1], s[2], 0));
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, SPRITE, SPRITE);
  }

  // Horizontal beam: primary (u=0, anchor) -> secondary (u=1, star), with a
  // gaussian-like vertical falloff and a thin bright core.
  function paintBeamSprite(surface, p, s) {
    if (!surface) return;
    const ctx = surface.ctx;
    ctx.globalCompositeOperation = "source-over";
    ctx.clearRect(0, 0, BEAM_W, BEAM_H);

    const h = ctx.createLinearGradient(0, 0, BEAM_W, 0);
    h.addColorStop(0, rgbaString(p[0], p[1], p[2], 0.25));
    h.addColorStop(0.08, rgbaString(p[0], p[1], p[2], 1));
    h.addColorStop(0.55, rgbaString(mixChannel(p[0], s[0], 0.5), mixChannel(p[1], s[1], 0.5), mixChannel(p[2], s[2], 0.5), 0.9));
    h.addColorStop(0.92, rgbaString(s[0], s[1], s[2], 0.85));
    h.addColorStop(1, rgbaString(s[0], s[1], s[2], 0.35));
    ctx.fillStyle = h;
    ctx.fillRect(0, 0, BEAM_W, BEAM_H);

    // Vertical mask (soft glow with sharp centre)
    ctx.globalCompositeOperation = "destination-in";
    const v = ctx.createLinearGradient(0, 0, 0, BEAM_H);
    v.addColorStop(0, "rgba(0,0,0,0)");
    v.addColorStop(0.3, "rgba(0,0,0,0.1)");
    v.addColorStop(0.43, "rgba(0,0,0,0.45)");
    v.addColorStop(0.5, "rgba(0,0,0,1)");
    v.addColorStop(0.57, "rgba(0,0,0,0.45)");
    v.addColorStop(0.7, "rgba(0,0,0,0.1)");
    v.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = v;
    ctx.fillRect(0, 0, BEAM_W, BEAM_H);

    // Hot white filament through the middle
    ctx.globalCompositeOperation = "lighter";
    const core = ctx.createLinearGradient(0, 0, BEAM_W, 0);
    core.addColorStop(0, "rgba(255,255,255,0)");
    core.addColorStop(0.15, "rgba(255,255,255,0.4)");
    core.addColorStop(0.85, "rgba(255,255,255,0.3)");
    core.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = core;
    ctx.fillRect(0, BEAM_H / 2 - 0.75, BEAM_W, 1.5);
    ctx.globalCompositeOperation = "source-over";
  }

  // Shooting star trail: transparent tail (u=0) -> tinted body -> white head (u=1).
  function paintTrailSprite(surface, p) {
    if (!surface) return;
    const ctx = surface.ctx;
    ctx.globalCompositeOperation = "source-over";
    ctx.clearRect(0, 0, TRAIL_W, TRAIL_H);
    const h = ctx.createLinearGradient(0, 0, TRAIL_W, 0);
    h.addColorStop(0, rgbaString(p[0], p[1], p[2], 0));
    h.addColorStop(0.6, rgbaString(p[0], p[1], p[2], 0.35));
    h.addColorStop(0.92, rgbaString(mixChannel(p[0], 255, 0.6), mixChannel(p[1], 255, 0.6), mixChannel(p[2], 255, 0.6), 0.9));
    h.addColorStop(1, "rgba(255,255,255,1)");
    ctx.fillStyle = h;
    ctx.fillRect(0, 0, TRAIL_W, TRAIL_H);
    ctx.globalCompositeOperation = "destination-in";
    const v = ctx.createLinearGradient(0, 0, 0, TRAIL_H);
    v.addColorStop(0, "rgba(0,0,0,0)");
    v.addColorStop(0.5, "rgba(0,0,0,1)");
    v.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = v;
    ctx.fillRect(0, 0, TRAIL_W, TRAIL_H);
    ctx.globalCompositeOperation = "source-over";
  }

  // Four-point diffraction sparkle for the brightest stars (colour independent).
  function paintSpikeSprite(surface) {
    if (!surface) return;
    const ctx = surface.ctx;
    const c = SPRITE / 2;
    ctx.clearRect(0, 0, SPRITE, SPRITE);
    const hz = ctx.createLinearGradient(0, 0, SPRITE, 0);
    hz.addColorStop(0, "rgba(255,255,255,0)");
    hz.addColorStop(0.5, "rgba(255,255,255,0.9)");
    hz.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = hz;
    ctx.fillRect(0, c - 0.6, SPRITE, 1.2);
    const vt = ctx.createLinearGradient(0, 0, 0, SPRITE);
    vt.addColorStop(0, "rgba(255,255,255,0)");
    vt.addColorStop(0.5, "rgba(255,255,255,0.9)");
    vt.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = vt;
    ctx.fillRect(c - 0.6, 0, 1.2, SPRITE);
  }

  // ----------------------------------------------------
  // CONSTELLATION FIELD
  // ----------------------------------------------------

  class ConstellationField {
    /**
     * @param {HTMLCanvasElement} canvasEl  Canvas sized by CSS (e.g. absolute, inset 0).
     * @param {{seed?: number}} [options]   Optional: deterministic layout seed (tests).
     */
    constructor(canvasEl, options) {
      if (!canvasEl || typeof canvasEl.getContext !== "function") {
        throw new TypeError("ConstellationField: a <canvas> element is required");
      }
      const opts = options || {};
      this.canvas = canvasEl;
      this.ctx = canvasEl.getContext("2d", { alpha: true });

      // The backing store is derived from the CSS box; make sure the CSS box
      // never depends on the backing store (avoids a ResizeObserver feedback loop).
      if (canvasEl.style) {
        if (!canvasEl.style.width) canvasEl.style.width = "100%";
        if (!canvasEl.style.height) canvasEl.style.height = "100%";
        if (!canvasEl.style.pointerEvents) canvasEl.style.pointerEvents = "none";
      }

      const seed = Number.isFinite(opts.seed) ? opts.seed : Math.floor(Math.random() * 4294967296);
      this._rng = mulberry32(seed);

      this._enabled = true;
      this._destroyed = false;
      this._quality = "high";
      this._reducedMotion = false;
      this._reducedOverride = null;

      // Geometry (_w/_h = current CSS size, 0 while hidden; _lastW/_lastH =
      // last non-zero CSS size, so a hidden -> re-shown canvas rescales the sky
      // from the size it was last laid out at instead of leaving it lopsided)
      this._w = 0;
      this._h = 0;
      this._lastW = 0;
      this._lastH = 0;
      this._dpr = 1;
      this._lastDprRaw = 0;
      this._count = 0;
      this._linkCap = LINK_CAP_HIGH;
      this._linkDist = 120;

      // Star state (struct-of-arrays, allocated once)
      this._x = new Float32Array(MAX_STARS);
      this._y = new Float32Array(MAX_STARS);
      this._vx = new Float32Array(MAX_STARS);
      this._vy = new Float32Array(MAX_STARS);
      this._px = new Float32Array(MAX_STARS);   // drawn (parallax-offset) position
      this._py = new Float32Array(MAX_STARS);
      this._depth = new Float32Array(MAX_STARS);
      this._rad = new Float32Array(MAX_STARS);
      this._base = new Float32Array(MAX_STARS);
      this._phase = new Float32Array(MAX_STARS);
      this._twSpd = new Float32Array(MAX_STARS);
      this._born = new Float32Array(MAX_STARS);
      this._vis = new Float32Array(MAX_STARS);
      this._bright = new Float32Array(MAX_STARS);
      this._boost = new Float32Array(MAX_STARS);
      this._boostT = new Float32Array(MAX_STARS);
      this._tint = new Uint8Array(MAX_STARS);     // 0 white, 1 primary, 2 secondary
      this._spark = new Uint8Array(MAX_STARS);
      this._linkable = new Uint8Array(MAX_STARS);
      this._lidx = new Int16Array(MAX_STARS);     // indices of linkable active stars
      this._order = new Int16Array(MAX_STARS);    // scratch: shuffled placement order
      this._nl = 0;

      // Constellation graph
      this._knnIdx = new Int16Array(MAX_STARS * LINK_CAP_HIGH);
      this._knnD = new Float32Array(MAX_STARS * LINK_CAP_HIGH);
      this._linkA = new Float32Array(MAX_STARS * MAX_STARS);   // eased link alpha [i*N+j], i<j
      this._stamp = new Uint32Array(MAX_STARS * MAX_STARS);    // selected-this-frame stamp
      this._frameId = 0;
      this._lineBuf = new Uint16Array(LINE_GROUPS * LINE_BUCKETS * MAX_LINES_PER_BUCKET * 2);
      this._lineCnt = new Uint16Array(LINE_GROUPS * LINE_BUCKETS);
      this._lineTotal = 0;

      // Anchors (active lyric words)
      this._aX = new Float32Array(MAX_ANCHORS);
      this._aY = new Float32Array(MAX_ANCHORS);
      this._aTX = new Float32Array(MAX_ANCHORS);
      this._aTY = new Float32Array(MAX_ANCHORS);
      this._aAlpha = new Float32Array(MAX_ANCHORS);
      this._aTarget = new Float32Array(MAX_ANCHORS);
      this._aStr = new Float32Array(MAX_ANCHORS);
      this._aTStr = new Float32Array(MAX_ANCHORS);
      this._aMatched = new Uint8Array(MAX_ANCHORS);
      this._aLink = new Int16Array(MAX_ANCHORS * ANCHOR_LINKS).fill(-1);
      this._aLinkA = new Float32Array(MAX_ANCHORS * ANCHOR_LINKS);

      // Audio / dynamics
      this._bass = 0;
      this._mid = 0;
      this._treble = 0;
      this._beat = 0;
      this._prevBeatRaw = 0;
      this._act = 0;             // 0 = paused/calm, 1 = playing
      this._twClock = 0;
      this._swayT = 0;
      this._sinceBurst = 1;
      this._bs = 0;              // burst zoom scalar
      this._bv = 0;              // burst zoom velocity

      // Shooting star
      this._shootActive = false;
      this._shootTimer = 5 + this._rng() * 7;
      this._shX = 0;
      this._shY = 0;
      this._shVX = 0;
      this._shVY = 0;
      this._shLife = 0;
      this._shMax = 1;
      this._shLen = 160;

      // Colours
      this._prim = new Uint8Array(3);
      this._sec = new Uint8Array(3);
      this._tmpRGB = new Uint8Array(3);
      parseColorInto(DEFAULT_PRIMARY, this._prim);
      parseColorInto(DEFAULT_SECONDARY, this._sec);
      this._primRaw = DEFAULT_PRIMARY;
      this._secRaw = DEFAULT_SECONDARY;
      this._colorDirty = 3;      // bit 1: primary, bit 2: secondary
      this._lineColor = ["rgb(255,255,255)", "rgb(255,255,255)"];
      this._spriteRebuilds = 0;

      // Sprites
      this._sprWhite = createSurface(SPRITE, SPRITE);
      this._sprPrim = createSurface(SPRITE, SPRITE);
      this._sprSec = createSurface(SPRITE, SPRITE);
      this._sprNode = createSurface(SPRITE, SPRITE);
      this._sprSpike = createSurface(SPRITE, SPRITE);
      this._sprBeam = createSurface(BEAM_W, BEAM_H);
      this._sprTrail = createSurface(TRAIL_W, TRAIL_H);
      paintSpikeSprite(this._sprSpike);
      this._rebuildSprites();

      // prefers-reduced-motion
      this._mq = null;
      this._onMQ = (e) => {
        this._reducedMotion = !!(e && e.matches);
      };
      if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
        try {
          this._mq = window.matchMedia("(prefers-reduced-motion: reduce)");
          this._reducedMotion = !!this._mq.matches;
          if (typeof this._mq.addEventListener === "function") this._mq.addEventListener("change", this._onMQ);
          else if (typeof this._mq.addListener === "function") this._mq.addListener(this._onMQ);
        } catch (_) {
          this._mq = null;
        }
      }

      // Auto-resize. ResizeObserver callbacks run *after* requestAnimationFrame
      // callbacks in the same rendering step, so a size change there would wipe
      // the bitmap frame() just drew and paint a blank canvas (flicker during a
      // window drag-resize / mode switch). The observer path therefore redraws
      // the current state immediately when the backing store changes.
      this._ro = null;
      this._onResize = () => this._resize(true);
      if (typeof ResizeObserver !== "undefined") {
        this._ro = new ResizeObserver(this._onResize);
        this._ro.observe(canvasEl);
      }

      this._resize(false);
    }

    // ------------------------------------------------
    // PUBLIC API
    // ------------------------------------------------

    /** Enable / disable. Disabled = canvas cleared once, frame() is a no-op. */
    setEnabled(on) {
      const next = !!on;
      if (next === this._enabled || this._destroyed) return;
      this._enabled = next;
      if (!next) {
        this._clearCanvas();
        // Drop transient effects so re-enabling starts calm.
        this._bs = 0;
        this._bv = 0;
        this._beat = 0;
        this._shootActive = false;
      } else {
        this._resize(false); // next frame() draws
      }
    }

    /** Song glow colours (hex or rgb()). Cheap when unchanged; sprites rebuild lazily in frame(). */
    setColors(primaryHex, secondaryHex) {
      if (primaryHex !== this._primRaw) {
        this._primRaw = primaryHex;
        const t = this._tmpRGB;
        if (parseColorInto(primaryHex, t)) {
          const p = this._prim;
          if (t[0] !== p[0] || t[1] !== p[1] || t[2] !== p[2]) {
            p[0] = t[0];
            p[1] = t[1];
            p[2] = t[2];
            this._colorDirty |= 1;
          }
        }
      }
      if (secondaryHex !== this._secRaw) {
        this._secRaw = secondaryHex;
        const t = this._tmpRGB;
        if (parseColorInto(secondaryHex, t)) {
          const s = this._sec;
          if (t[0] !== s[0] || t[1] !== s[1] || t[2] !== s[2]) {
            s[0] = t[0];
            s[1] = t[1];
            s[2] = t[2];
            this._colorDirty |= 2;
          }
        }
      }
    }

    /** "high" (default) or "battery" (~60% stars, max 2 links per star). */
    setQuality(q) {
      const next = q === "battery" ? "battery" : "high";
      if (next === this._quality) return;
      this._quality = next;
      this._linkCap = next === "battery" ? LINK_CAP_BATTERY : LINK_CAP_HIGH;
      this._applyCounts();
    }

    /** Optional override of prefers-reduced-motion (true/false), or null to follow the OS. */
    setReducedMotion(on) {
      this._reducedOverride = on === null || on === undefined ? null : !!on;
    }

    /**
     * Active lyric word anchors in CSS px relative to the canvas top-left.
     * @param {Array<{x:number, y:number, strength?:number}>} list  Empty array = none.
     */
    setAnchors(list) {
      const matched = this._aMatched;
      matched.fill(0);
      const n = list && list.length ? Math.min(list.length, MAX_ANCHORS) : 0;
      const glideMax2 = this._glideMax2();

      for (let k = 0; k < n; k++) {
        const a = list[k];
        if (!a) continue;
        const x = +a.x;
        const y = +a.y;
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        const str = a.strength === undefined || a.strength === null ? 1 : clamp01(+a.strength);

        // 1) Glide an already-visible anchor (keeps its star wiring alive)
        let best = -1;
        let bestD = glideMax2;
        for (let s = 0; s < MAX_ANCHORS; s++) {
          if (matched[s] || this._aTarget[s] === 0) continue;
          const dx = this._aTX[s] - x;
          const dy = this._aTY[s] - y;
          const d2 = dx * dx + dy * dy;
          if (d2 < bestD) {
            bestD = d2;
            best = s;
          }
        }

        if (best < 0) {
          // 2) Otherwise claim the most faded slot and fade in fresh
          let lowest = 2;
          for (let s = 0; s < MAX_ANCHORS; s++) {
            if (matched[s]) continue;
            const score = this._aAlpha[s] + this._aTarget[s];
            if (score < lowest) {
              lowest = score;
              best = s;
            }
          }
          if (best < 0) continue;
          this._aX[best] = x;
          this._aY[best] = y;
          this._aAlpha[best] = 0;
          this._aStr[best] = str;
          const base = best * ANCHOR_LINKS;
          for (let l = 0; l < ANCHOR_LINKS; l++) {
            this._aLink[base + l] = -1;
            this._aLinkA[base + l] = 0;
          }
        }

        this._aTX[best] = x;
        this._aTY[best] = y;
        this._aTStr[best] = str;
        this._aTarget[best] = 1;
        matched[best] = 1;
      }

      for (let s = 0; s < MAX_ANCHORS; s++) {
        if (!matched[s]) this._aTarget[s] = 0;
      }
    }

    /**
     * Advance the simulation by dtMs and draw. Call once per requestAnimationFrame.
     * @param {number} dtMs
     * @param {{bass:number, mid:number, treble:number, beat:number}} audio  each 0..1
     * @param {boolean} isPlaying
     */
    frame(dtMs, audio, isPlaying) {
      if (!this._enabled || this._destroyed) return;

      // Window moved to a display with a different scale factor
      if (typeof window !== "undefined" && window.devicePixelRatio && window.devicePixelRatio !== this._lastDprRaw) {
        this._resize(false); // we draw below anyway
      }
      if (this._w <= 0 || this._h <= 0 || this._count === 0) return;

      if (this._colorDirty) this._rebuildSprites();

      let dt = +dtMs / 1000;
      if (!(dt > 0)) dt = 0;
      else if (dt > MAX_DT) dt = MAX_DT;

      const playing = !!isPlaying;
      this._updateDynamics(dt, audio, playing);
      this._updateStars(dt);
      this._updateLinks(dt);
      this._updateAnchors(dt);
      this._updateShootingStar(dt, playing);
      this._draw();
    }

    /**
     * Re-measure the canvas (also called automatically by a ResizeObserver).
     * If the backing store changes (which wipes the bitmap) or a hidden canvas
     * becomes visible again, the current state is redrawn immediately so the
     * next paint is never blank, whatever the call site.
     */
    resize() {
      this._resize(true);
    }

    /** Stop observing, clear and release resources. The instance is unusable afterwards. */
    destroy() {
      if (this._destroyed) return;
      this._clearCanvas();
      this._destroyed = true;
      this._enabled = false;
      if (this._ro) {
        this._ro.disconnect();
        this._ro = null;
      }
      if (this._mq) {
        if (typeof this._mq.removeEventListener === "function") this._mq.removeEventListener("change", this._onMQ);
        else if (typeof this._mq.removeListener === "function") this._mq.removeListener(this._onMQ);
        this._mq = null;
      }
      const sprites = [this._sprWhite, this._sprPrim, this._sprSec, this._sprNode, this._sprSpike, this._sprBeam, this._sprTrail];
      for (const s of sprites) {
        if (s && s.canvas) {
          s.canvas.width = 0;
          s.canvas.height = 0;
        }
      }
      this._sprWhite = this._sprPrim = this._sprSec = this._sprNode = this._sprSpike = this._sprBeam = this._sprTrail = null;
    }

    /** Debug / test snapshot (allocates; not for the hot path). */
    getStats() {
      let anchors = 0;
      for (let s = 0; s < MAX_ANCHORS; s++) if (this._aAlpha[s] > 0 || this._aTarget[s] > 0) anchors++;
      return {
        enabled: this._enabled,
        quality: this._quality,
        width: this._w,
        height: this._h,
        dpr: this._dpr,
        stars: this._count,
        linkableStars: this._nl,
        linkDistance: this._linkDist,
        lines: this._lineTotal,
        anchors,
        reducedMotion: this._isReduced(),
        spriteRebuilds: this._spriteRebuilds,
        burst: this._bs,
        shootingStar: this._shootActive
      };
    }

    // ------------------------------------------------
    // INTERNALS
    // ------------------------------------------------

    /**
     * Measure the CSS box, size the backing store and rescale the sky.
     * @param {boolean} redraw  Repaint the current state right away when the
     *   bitmap was wiped or the canvas was re-shown (ResizeObserver / public
     *   path). Internal callers that draw next anyway pass false.
     */
    _resize(redraw) {
      if (this._destroyed) return;
      const canvas = this.canvas;
      const cw = Math.round(canvas.clientWidth || 0);
      const ch = Math.round(canvas.clientHeight || 0);
      const rawDpr = typeof window !== "undefined" && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
      this._lastDprRaw = rawDpr;
      const dpr = Math.min(2, rawDpr);

      if (cw <= 0 || ch <= 0) {
        // Hidden (display:none, e.g. Dynamic Pill mode) or collapsed: pause,
        // but keep _lastW/_lastH so the sky can be rescaled when re-shown.
        this._w = 0;
        this._h = 0;
        return;
      }

      const wasHidden = this._w <= 0 || this._h <= 0;
      const prevBW = canvas.width;
      const prevBH = canvas.height;
      const bw = Math.max(1, Math.round(cw * dpr));
      const bh = Math.max(1, Math.round(ch * dpr));
      if (canvas.width !== bw) canvas.width = bw;
      if (canvas.height !== bh) canvas.height = bh;

      // Rescale from the last *laid-out* size (not the 0x0 hidden size).
      const ow = this._lastW;
      const oh = this._lastH;
      if (ow > 0 && oh > 0 && (ow !== cw || oh !== ch)) {
        // Keep the existing sky; just stretch it to the new box.
        const sx = cw / ow;
        const sy = ch / oh;
        for (let i = 0; i < this._count; i++) {
          this._x[i] *= sx;
          this._y[i] *= sy;
        }
      }
      this._w = cw;
      this._h = ch;
      this._lastW = cw;
      this._lastH = ch;
      this._dpr = dpr;
      this._applyCounts();

      const wiped = canvas.width !== prevBW || canvas.height !== prevBH;
      if (redraw && (wiped || wasHidden)) this._redrawNow();
    }

    /**
     * Repaint the current simulation state without advancing time (dt = 0):
     * re-projects parallax / edge fade for the new box, refreshes the link and
     * anchor wiring, then draws. Only used off the per-frame hot path.
     */
    _redrawNow() {
      if (!this._enabled || this._destroyed || !this.ctx) return;
      if (this._w <= 0 || this._h <= 0 || this._count === 0) return;
      if (this._colorDirty) this._rebuildSprites();
      this._updateStars(0);
      this._updateLinks(0);
      this._updateAnchors(0);
      this._draw();
    }

    _isReduced() {
      return this._reducedOverride === null ? this._reducedMotion : this._reducedOverride;
    }

    _glideMax2() {
      const g = Math.max(160, Math.min(this._w, this._h) * 0.45);
      return g * g;
    }

    _clearCanvas() {
      const ctx = this.ctx;
      if (!ctx) return;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }

    _rebuildSprites() {
      const p = this._prim;
      const s = this._sec;
      const dirty = this._colorDirty;
      if (dirty & 1) {
        // "White" stars carry a faint hint of the primary colour.
        paintStarSprite(this._sprWhite, mixChannel(p[0], 225, 0.82), mixChannel(p[1], 232, 0.82), mixChannel(p[2], 255, 0.82));
        paintStarSprite(this._sprPrim, p[0], p[1], p[2]);
        paintTrailSprite(this._sprTrail, p);
        this._lineColor[0] = "rgb(" + mixChannel(p[0], 255, 0.4) + "," + mixChannel(p[1], 255, 0.4) + "," + mixChannel(p[2], 255, 0.4) + ")";
      }
      if (dirty & 2) {
        paintStarSprite(this._sprSec, s[0], s[1], s[2]);
        this._lineColor[1] = "rgb(" + mixChannel(s[0], 255, 0.4) + "," + mixChannel(s[1], 255, 0.4) + "," + mixChannel(s[2], 255, 0.4) + ")";
      }
      paintNodeSprite(this._sprNode, p, s);
      paintBeamSprite(this._sprBeam, p, s);
      this._colorDirty = 0;
      this._spriteRebuilds++;
    }

    // Recompute star budget / link distance after resize or quality change.
    _applyCounts() {
      const w = this._w;
      const h = this._h;
      if (w <= 0 || h <= 0) return;
      const target = starCountFor(w, h, this._quality);
      const prev = this._count;
      if (target > prev) {
        if (prev === 0) {
          // Fresh sky: stratified (jittered grid) placement avoids ugly clumps.
          // Cells are visited in a shuffled order so that any prefix of the star
          // list (battery quality / shrinking resize truncates it) still spans
          // the whole canvas instead of only its top rows.
          const cols = Math.max(1, Math.round(Math.sqrt((target * w) / h)));
          const rows = Math.max(1, Math.ceil(target / cols));
          const cells = cols * rows;
          const order = this._order;
          for (let k = 0; k < target; k++) order[k] = k;
          for (let k = target - 1; k > 0; k--) {
            const r = Math.floor(this._rng() * (k + 1));
            const tmp = order[k];
            order[k] = order[r];
            order[r] = tmp;
          }
          for (let k = 0; k < target; k++) {
            const cell = Math.floor((order[k] * cells) / target);
            const cx = ((cell % cols) + 0.1 + this._rng() * 0.8) * (w / cols);
            const cy = (Math.floor(cell / cols) + 0.1 + this._rng() * 0.8) * (h / rows);
            this._initStar(k, cx, cy);
          }
        } else {
          for (let i = prev; i < target; i++) {
            this._initStar(i, this._rng() * w, this._rng() * h);
          }
        }
      }
      this._count = target;

      // Linkable stars = the nearer, brighter layers; far dust stays unlinked.
      let nl = 0;
      for (let i = 0; i < target; i++) {
        if (this._linkable[i]) this._lidx[nl++] = i;
      }
      this._nl = nl;

      const k = this._quality === "battery" ? LINK_SPACING_BATTERY : LINK_SPACING_HIGH;
      const spacing = Math.sqrt((w * h) / Math.max(1, nl));
      this._linkDist = Math.max(60, Math.min(280, spacing * k));
    }

    _initStar(i, x, y) {
      const rng = this._rng;
      const depth = 0.3 + 0.7 * Math.pow(rng(), 1.6);
      const ang = rng() * Math.PI * 2;
      const speed = (3 + rng() * 9) * (0.35 + 0.65 * depth);
      this._x[i] = x;
      this._y[i] = y;
      this._px[i] = x;
      this._py[i] = y;
      this._vx[i] = Math.cos(ang) * speed;
      this._vy[i] = Math.sin(ang) * speed * 0.7;
      this._depth[i] = depth;
      this._phase[i] = rng() * Math.PI * 2;
      this._twSpd[i] = 0.7 + rng() * 2.3;
      this._base[i] = (0.3 + 0.62 * depth) * (0.85 + rng() * 0.3);
      let rad = (4 + 8 * depth) * (0.8 + rng() * 0.45);
      const rare = rng() < 0.06;
      if (rare) rad *= 1.45;
      this._rad[i] = rad;
      this._spark[i] = (rare || (depth > 0.85 && rng() < 0.4)) ? 1 : 0;
      const t = rng();
      this._tint[i] = t < 0.56 ? 0 : t < 0.8 ? 1 : 2;
      this._linkable[i] = depth >= 0.48 ? 1 : 0;
      this._born[i] = 0;
      this._vis[i] = 0;
      this._bright[i] = 0;
      this._boost[i] = 0;
      this._boostT[i] = 0;

      // Reset any stale link alpha involving this slot.
      const N = MAX_STARS;
      for (let j = 0; j < N; j++) {
        if (j < i) this._linkA[j * N + i] = 0;
        else if (j > i) this._linkA[i * N + j] = 0;
      }
    }

    _updateDynamics(dt, audio, playing) {
      const bassRaw = audio ? clamp01(+audio.bass) : 0;
      const midRaw = audio ? clamp01(+audio.mid) : 0;
      const trebRaw = audio ? clamp01(+audio.treble) : 0;
      const beatRaw = audio ? clamp01(+audio.beat) : 0;

      const kAtk = 1 - Math.exp(-dt / 0.05);
      const kRel = 1 - Math.exp(-dt / 0.25);
      this._bass += (bassRaw - this._bass) * (bassRaw > this._bass ? kAtk : kRel);
      this._mid += (midRaw - this._mid) * (midRaw > this._mid ? kAtk : kRel);
      this._treble += (trebRaw - this._treble) * (trebRaw > this._treble ? kAtk : kRel);
      const beatDecay = this._beat * Math.exp(-dt / 0.18);
      this._beat = beatRaw > beatDecay ? beatRaw : beatDecay;

      this._act += ((playing ? 1 : 0) - this._act) * (1 - Math.exp(-dt / 0.8));

      // Parallax burst on fresh strong beats (rising edge + cooldown)
      this._sinceBurst += dt;
      const rising = beatRaw > this._prevBeatRaw || this._prevBeatRaw <= BEAT_THRESHOLD;
      if (playing && !this._isReduced() && beatRaw > BEAT_THRESHOLD && rising && this._sinceBurst >= BEAT_COOLDOWN) {
        this._bv += BURST_IMPULSE * beatRaw;
        this._sinceBurst = 0;
      }
      this._prevBeatRaw = beatRaw;

      // Exact critically damped spring step (frame-rate independent)
      if (dt > 0) {
        const w = BURST_OMEGA;
        const e = Math.exp(-w * dt);
        const s0 = this._bs;
        const v0 = this._bv;
        const c = v0 + w * s0;
        this._bs = (s0 + c * dt) * e;
        this._bv = (v0 - w * c * dt) * e;
        if (this._bs > BURST_LIMIT) this._bs = BURST_LIMIT;
        else if (this._bs < -BURST_LIMIT) this._bs = -BURST_LIMIT;
      }
      if (this._isReduced()) {
        this._bs = 0;
        this._bv = 0;
      }
    }

    _updateStars(dt) {
      const w = this._w;
      const h = this._h;
      const n = this._count;
      const reduced = this._isReduced();
      const act = this._act;
      const bass = this._bass * (0.35 + 0.65 * act);
      const beat = this._beat * act;

      const speedMul = (0.3 + 0.7 * act) * (1 + 0.45 * this._mid * act + 0.35 * bass) * (reduced ? 0.35 : 1);
      this._twClock += dt * (0.5 + 0.5 * act) * (1 + 0.5 * this._treble * act) * (reduced ? 0.5 : 1);
      this._swayT += dt * (reduced ? 0.3 : 1);
      const twAmp = (0.1 + 0.14 * act + 0.55 * bass) * (reduced ? 0.6 : 1);
      const beatGain = 1 + 0.4 * beat;

      const cx = w * 0.5;
      const cy = h * 0.5;
      const bs = this._bs;
      const swayAmp = reduced ? 3 : 12;
      const camX = Math.sin(this._swayT * 0.071) * swayAmp;
      const camY = Math.sin(this._swayT * 0.053 + 1.3) * swayAmp * 0.6;
      const M = EDGE_MARGIN;
      const spanX = w + 2 * M;
      const spanY = h + 2 * M;
      const inv2M = 1 / (2 * M);
      const kBorn = 1 - Math.exp(-dt / 0.6);
      const kBoost = 1 - Math.exp(-dt / 0.2);

      for (let i = 0; i < n; i++) {
        const d = this._depth[i];
        let x = this._x[i] + this._vx[i] * speedMul * dt;
        let y = this._y[i] + this._vy[i] * speedMul * dt;
        if (x < -M) x += spanX;
        else if (x > w + M) x -= spanX;
        if (y < -M) y += spanY;
        else if (y > h + M) y -= spanY;
        this._x[i] = x;
        this._y[i] = y;

        // Parallax: beat "dolly" burst + slow camera sway, both scaled by depth.
        const px = x + ((x - cx) * bs + camX) * d;
        const py = y + ((y - cy) * bs + camY) * d;
        this._px[i] = px;
        this._py[i] = py;

        // Soft edge fade so wrapping is invisible.
        let fx = (px < w - px ? px : w - px) + M;
        let fy = (py < h - py ? py : h - py) + M;
        fx *= inv2M;
        fy *= inv2M;
        const edge = clamp01(fx < fy ? fx : fy);

        this._born[i] += (1 - this._born[i]) * kBorn;
        this._vis[i] = this._born[i] * edge;

        const tw = Math.sin(this._phase[i] + this._twClock * this._twSpd[i]);
        this._bright[i] = this._base[i] * (1 + twAmp * tw) * beatGain;

        this._boost[i] += (this._boostT[i] - this._boost[i]) * kBoost;
        this._boostT[i] = 0; // re-accumulated by _updateAnchors this frame
      }
    }

    _updateLinks(dt) {
      const N = MAX_STARS;
      const nl = this._nl;
      const K = this._linkCap;
      const KS = LINK_CAP_HIGH; // knn stride
      const ld = this._linkDist;
      const ld2 = ld * ld;
      const px = this._px;
      const py = this._py;
      const knnIdx = this._knnIdx;
      const knnD = this._knnD;
      const lidx = this._lidx;

      // 1) K nearest linkable neighbours within the link distance
      for (let a = 0; a < nl; a++) {
        const base = lidx[a] * KS;
        for (let k = 0; k < KS; k++) {
          knnIdx[base + k] = -1;
          knnD[base + k] = ld2;
        }
      }
      for (let a = 0; a < nl; a++) {
        const i = lidx[a];
        const xi = px[i];
        const yi = py[i];
        for (let b = a + 1; b < nl; b++) {
          const j = lidx[b];
          const dx = px[j] - xi;
          const dy = py[j] - yi;
          const d2 = dx * dx + dy * dy;
          if (d2 >= ld2) continue;
          this._knnInsert(i * KS, K, j, d2);
          this._knnInsert(j * KS, K, i, d2);
        }
      }

      // 2) Mutual nearest neighbours become constellation links
      let fid = (this._frameId + 1) >>> 0;
      if (fid === 0) {
        this._stamp.fill(0);
        fid = 1;
      }
      this._frameId = fid;
      const stamp = this._stamp;
      for (let a = 0; a < nl; a++) {
        const i = lidx[a];
        const bi = i * KS;
        for (let k = 0; k < K; k++) {
          const j = knnIdx[bi + k];
          if (j < 0) break;
          if (j < i) continue; // handle each pair once (i < j)
          const bj = j * KS;
          for (let m = 0; m < K; m++) {
            if (knnIdx[bj + m] === i) {
              stamp[i * N + j] = fid;
              break;
            }
          }
        }
      }

      // 3) Ease link alpha and bucket visible lines for batched stroking
      const cnt = this._lineCnt;
      cnt.fill(0);
      const buf = this._lineBuf;
      const linkA = this._linkA;
      const vis = this._vis;
      const depth = this._depth;
      const kLink = 1 - Math.exp(-dt / 0.35);
      const act = this._act;
      const gain = Math.min(1.25, 0.36 + 0.18 * act + 0.45 * this._bass * act + 0.5 * this._beat * act);
      const bucketScale = LINE_BUCKETS / MAX_LINE_ALPHA;
      let total = 0;

      for (let a = 0; a < nl; a++) {
        const i = lidx[a];
        const row = i * N;
        for (let b = a + 1; b < nl; b++) {
          const j = lidx[b];
          const key = row + j;
          const target = stamp[key] === fid ? 1 : 0;
          let la = linkA[key];
          if (target === 0 && la === 0) continue;
          la += (target - la) * kLink;
          if (target === 0 && la < 0.004) la = 0;
          linkA[key] = la;
          if (la === 0) continue;

          const dx = px[j] - px[i];
          const dy = py[j] - py[i];
          const d2 = dx * dx + dy * dy;
          if (d2 >= ld2) continue;
          const q = 1 - d2 / ld2;
          const vi = vis[i] < vis[j] ? vis[i] : vis[j];
          const alpha = la * q * vi * (0.5 + 0.25 * (depth[i] + depth[j])) * gain;
          if (alpha < 0.012) continue;

          let bucket = (alpha * bucketScale) | 0;
          if (bucket >= LINE_BUCKETS) bucket = LINE_BUCKETS - 1;
          const group = (i + j) % 3 === 0 ? 1 : 0;
          const slot = group * LINE_BUCKETS + bucket;
          const c = cnt[slot];
          if (c >= MAX_LINES_PER_BUCKET) continue;
          const o = (slot * MAX_LINES_PER_BUCKET + c) * 2;
          buf[o] = i;
          buf[o + 1] = j;
          cnt[slot] = c + 1;
          total++;
        }
      }
      this._lineTotal = total;
    }

    // Insert (j, d2) into a sorted K-list starting at base (ascending distance).
    _knnInsert(base, K, j, d2) {
      const knnD = this._knnD;
      const knnIdx = this._knnIdx;
      if (d2 >= knnD[base + K - 1]) return;
      let pos = K - 1;
      while (pos > 0 && knnD[base + pos - 1] > d2) {
        knnD[base + pos] = knnD[base + pos - 1];
        knnIdx[base + pos] = knnIdx[base + pos - 1];
        pos--;
      }
      knnD[base + pos] = d2;
      knnIdx[base + pos] = j;
    }

    _updateAnchors(dt) {
      const kGlide = 1 - Math.exp(-dt / 0.09);
      const kFade = 1 - Math.exp(-dt / 0.25);
      const kLink = 1 - Math.exp(-dt / 0.3);
      const px = this._px;
      const py = this._py;
      const vis = this._vis;
      const lidx = this._lidx;
      const nl = this._nl;
      const count = this._count;
      const boostT = this._boostT;

      for (let s = 0; s < MAX_ANCHORS; s++) {
        const tgt = this._aTarget[s];
        if (tgt === 0 && this._aAlpha[s] === 0) continue;

        this._aX[s] += (this._aTX[s] - this._aX[s]) * kGlide;
        this._aY[s] += (this._aTY[s] - this._aY[s]) * kGlide;
        this._aStr[s] += (this._aTStr[s] - this._aStr[s]) * kGlide;
        let alpha = this._aAlpha[s] + (tgt - this._aAlpha[s]) * kFade;
        const base = s * ANCHOR_LINKS;
        if (tgt === 0 && alpha < 0.004) {
          this._aAlpha[s] = 0;
          for (let l = 0; l < ANCHOR_LINKS; l++) {
            this._aLink[base + l] = -1;
            this._aLinkA[base + l] = 0;
          }
          continue;
        }
        this._aAlpha[s] = alpha;

        // Three nearest visible linkable stars (scalar insertion, no allocation)
        const ax = this._aX[s];
        const ay = this._aY[s];
        let n0 = -1;
        let n1 = -1;
        let n2 = -1;
        let d0 = Infinity;
        let d1 = Infinity;
        let d2n = Infinity;
        for (let a = 0; a < nl; a++) {
          const i = lidx[a];
          if (vis[i] < 0.35) continue;
          const dx = px[i] - ax;
          const dy = py[i] - ay;
          const dd = dx * dx + dy * dy;
          if (dd < d2n) {
            if (dd < d1) {
              n2 = n1;
              d2n = d1;
              if (dd < d0) {
                n1 = n0;
                d1 = d0;
                n0 = i;
                d0 = dd;
              } else {
                n1 = i;
                d1 = dd;
              }
            } else {
              n2 = i;
              d2n = dd;
            }
          }
        }
        // Hysteresis: keep an existing wire while it stays within 1.3x of the 3rd nearest.
        const keepLim = n2 >= 0 ? d2n * 1.69 : Infinity;

        for (let l = 0; l < ANCHOR_LINKS; l++) {
          const st = this._aLink[base + l];
          if (st < 0) continue;
          let keep = st < count && vis[st] > 0.2;
          if (keep) {
            const dx = px[st] - ax;
            const dy = py[st] - ay;
            keep = dx * dx + dy * dy <= keepLim;
          }
          let la = this._aLinkA[base + l];
          la += ((keep ? 1 : 0) - la) * kLink;
          if (!keep && la < 0.02) {
            this._aLink[base + l] = -1;
            la = 0;
          }
          this._aLinkA[base + l] = la;
        }

        // Fill empty wires with nearest stars not already wired to this anchor.
        for (let l = 0; l < ANCHOR_LINKS; l++) {
          if (this._aLink[base + l] >= 0) continue;
          let pick = -1;
          for (let c = 0; c < 3 && pick < 0; c++) {
            const cand = c === 0 ? n0 : c === 1 ? n1 : n2;
            if (cand < 0) continue;
            let used = false;
            for (let m = 0; m < ANCHOR_LINKS; m++) {
              if (this._aLink[base + m] === cand) {
                used = true;
                break;
              }
            }
            if (!used) pick = cand;
          }
          if (pick < 0) break;
          this._aLink[base + l] = pick;
          this._aLinkA[base + l] = 0;
        }

        // Wired stars light up.
        for (let l = 0; l < ANCHOR_LINKS; l++) {
          const st = this._aLink[base + l];
          if (st < 0) continue;
          const b = alpha * this._aLinkA[base + l] * (0.5 + 0.5 * this._aStr[s]);
          if (b > boostT[st]) boostT[st] = b;
        }
      }
    }

    _updateShootingStar(dt, playing) {
      if (this._shootActive) {
        this._shLife += dt;
        this._shX += this._shVX * dt;
        this._shY += this._shVY * dt;
        if (this._shLife >= this._shMax) {
          this._shootActive = false;
          this._shootTimer = 8 + this._rng() * 12;
        }
        return;
      }
      if (!playing || this._isReduced()) return;
      this._shootTimer -= dt;
      if (this._shootTimer > 0) return;

      const rng = this._rng;
      const w = this._w;
      const h = this._h;
      const diag = Math.sqrt(w * w + h * h);
      const dir = rng() < 0.5 ? -1 : 1;
      const ang = 0.22 + rng() * 0.38;
      const speed = (0.55 + rng() * 0.35) * diag;
      this._shX = w * (dir > 0 ? 0.08 + rng() * 0.5 : 0.42 + rng() * 0.5);
      this._shY = h * (0.04 + rng() * 0.4);
      this._shVX = Math.cos(ang) * speed * dir;
      this._shVY = Math.sin(ang) * speed;
      this._shLife = 0;
      this._shMax = 0.7 + rng() * 0.45;
      this._shLen = diag * (0.1 + rng() * 0.07);
      this._shootActive = true;
    }

    // Draw a horizontal sprite stretched from (x0,y0) to (x1,y1) with thickness t (CSS px).
    _drawStretched(sprite, sw, sh, x0, y0, x1, y1, t) {
      const dx = x1 - x0;
      const dy = y1 - y0;
      const len = Math.sqrt(dx * dx + dy * dy);
      if (len < 0.5) return;
      const dpr = this._dpr;
      const cos = dx / len;
      const sin = dy / len;
      const su = (len / sw) * dpr;
      const sv = (t / sh) * dpr;
      this.ctx.setTransform(cos * su, sin * su, -sin * sv, cos * sv, x0 * dpr, y0 * dpr);
      this.ctx.drawImage(sprite, 0, -sh / 2);
    }

    _draw() {
      const ctx = this.ctx;
      const dpr = this._dpr;
      const n = this._count;
      const px = this._px;
      const py = this._py;
      const act = this._act;
      const bass = this._bass * (0.35 + 0.65 * act);
      const beat = this._beat * act;

      // Transparent background, always.
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.globalCompositeOperation = "lighter";

      // 1) Constellation lines, batched per (colour group, alpha bucket)
      if (this._lineTotal > 0) {
        ctx.lineWidth = 0.9 + 0.35 * beat;
        const buf = this._lineBuf;
        const cnt = this._lineCnt;
        for (let g = 0; g < LINE_GROUPS; g++) {
          ctx.strokeStyle = this._lineColor[g];
          for (let b = 0; b < LINE_BUCKETS; b++) {
            const slot = g * LINE_BUCKETS + b;
            const c = cnt[slot];
            if (c === 0) continue;
            ctx.globalAlpha = ((b + 0.5) / LINE_BUCKETS) * MAX_LINE_ALPHA;
            ctx.beginPath();
            let o = slot * MAX_LINES_PER_BUCKET * 2;
            for (let k = 0; k < c; k++, o += 2) {
              const i = buf[o];
              const j = buf[o + 1];
              ctx.moveTo(px[i], py[i]);
              ctx.lineTo(px[j], py[j]);
            }
            ctx.stroke();
          }
        }
      }

      // 2) Anchor wiring beams (active lyric word -> nearest stars)
      const beam = this._sprBeam;
      const node = this._sprNode;
      const maxD = this._linkDist * 3;
      let drewBeam = false;
      if (beam) {
        const beamGain = 0.7 + 0.35 * bass + 0.45 * beat;
        const thick = 8 + 5 * beat;
        for (let s = 0; s < MAX_ANCHORS; s++) {
          const aa = this._aAlpha[s];
          if (aa <= 0) continue;
          const ax = this._aX[s];
          const ay = this._aY[s];
          const strength = this._aStr[s];
          const base = s * ANCHOR_LINKS;
          for (let l = 0; l < ANCHOR_LINKS; l++) {
            const st = this._aLink[base + l];
            if (st < 0) continue;
            const dx = px[st] - ax;
            const dy = py[st] - ay;
            const d = Math.sqrt(dx * dx + dy * dy);
            const distFade = clamp01((maxD - d) / (maxD * 0.5));
            const a = aa * this._aLinkA[base + l] * (0.45 + 0.4 * strength) * beamGain * distFade;
            if (a < 0.01) continue;
            ctx.globalAlpha = a > 1 ? 1 : a;
            this._drawStretched(beam.canvas, BEAM_W, BEAM_H, ax, ay, px[st], py[st], thick);
            drewBeam = true;
          }
        }
      }
      if (drewBeam) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      // 3) Stars (one sprite blit each; boosted stars get an extra halo)
      const sprW = this._sprWhite ? this._sprWhite.canvas : null;
      const sprP = this._sprPrim ? this._sprPrim.canvas : null;
      const sprS = this._sprSec ? this._sprSec.canvas : null;
      const spike = this._sprSpike ? this._sprSpike.canvas : null;
      const nodeC = node ? node.canvas : null;
      if (sprW && sprP && sprS) {
        const pulse = 0.22 * bass;
        for (let i = 0; i < n; i++) {
          const v = this._vis[i];
          if (v < 0.01) continue;
          const boost = this._boost[i];
          let a = this._bright[i] * v + boost * 0.35;
          if (a < 0.01) continue;
          if (a > 1) a = 1;
          const d = this._depth[i];
          const r = this._rad[i] * (1 + pulse * d + 0.55 * boost);
          const x = px[i];
          const y = py[i];
          const t = this._tint[i];
          ctx.globalAlpha = a;
          ctx.drawImage(t === 0 ? sprW : t === 1 ? sprP : sprS, x - r, y - r, r * 2, r * 2);

          if (this._spark[i] && spike) {
            const sr = r * 1.7;
            ctx.globalAlpha = a * 0.55;
            ctx.drawImage(spike, x - sr, y - sr, sr * 2, sr * 2);
          }
          if (boost > 0.02 && nodeC) {
            const br = r * 2.4;
            ctx.globalAlpha = boost * 0.7;
            ctx.drawImage(nodeC, x - br, y - br, br * 2, br * 2);
          }
        }
      }

      // 4) Anchor nodes: soft celestial halo + hot core behind each active word
      if (nodeC && sprW) {
        for (let s = 0; s < MAX_ANCHORS; s++) {
          const aa = this._aAlpha[s];
          if (aa <= 0) continue;
          const strength = this._aStr[s];
          const R = 26 + 16 * strength + 12 * beat;
          ctx.globalAlpha = clamp01(aa * (0.5 + 0.4 * strength) * (0.85 + 0.4 * beat));
          ctx.drawImage(nodeC, this._aX[s] - R, this._aY[s] - R, R * 2, R * 2);
          const cr = 6 + 3 * strength;
          ctx.globalAlpha = clamp01(aa * (0.55 + 0.35 * strength));
          ctx.drawImage(sprW, this._aX[s] - cr, this._aY[s] - cr, cr * 2, cr * 2);
        }
      }

      // 5) Shooting star
      if (this._shootActive && this._sprTrail && sprW) {
        const f = this._shLife / this._shMax;
        const env = Math.sin(Math.PI * (f < 1 ? f : 1));
        if (env > 0.01) {
          const sp = Math.sqrt(this._shVX * this._shVX + this._shVY * this._shVY) || 1;
          const len = this._shLen * (0.6 + 0.4 * env);
          const tx = this._shX - (this._shVX / sp) * len;
          const ty = this._shY - (this._shVY / sp) * len;
          ctx.globalAlpha = env * 0.9;
          this._drawStretched(this._sprTrail.canvas, TRAIL_W, TRAIL_H, tx, ty, this._shX, this._shY, 3.2);
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          const hr = 7;
          ctx.globalAlpha = env;
          ctx.drawImage(sprW, this._shX - hr, this._shY - hr, hr * 2, hr * 2);
        }
      }

      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
    }
  }

  // Static helpers (pure, Node-testable)
  ConstellationField.version = "4.0.0";
  ConstellationField.MAX_STARS = MAX_STARS;
  ConstellationField.parseColor = parseColor;
  ConstellationField.starCountFor = starCountFor;

  return ConstellationField;
})();

if (typeof window !== "undefined") window.ConstellationField = ConstellationField;
if (typeof module !== "undefined" && module.exports) module.exports = ConstellationField;
