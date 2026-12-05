/* ==========================================================================
   LUMEN by Alok Shukla — Chameleon Mode
   Adaptive Album-Art Edge Glow: extracts the two most vibrant dominant
   colors from the active track's artwork and smoothly morphs theme colors.

   Public API (window.LumenChameleon):
     extractPalette(src, opts?)              -> Promise<{primary, secondary} | null>
     paletteFromPixels(rgba, width, height)  -> {primary, secondary} | null
     ColorTween                              -> frame-rate independent color morph
     hexToRgb(hex)                           -> {r, g, b} | null
     rgbToHex(r, g, b)                       -> "#rrggbb"
     clearCache()                            -> void

   Plain browser script (no bundler / no ES modules). Everything lives inside
   an IIFE so helper names never collide with renderer.js globals.
   ========================================================================== */

(function initLumenChameleon(root) {
  "use strict";

  // ----------------------------------------------------
  // TUNING CONSTANTS
  // ----------------------------------------------------

  const HUE_BUCKETS = 24;                 // 15 degrees per bucket
  const BUCKET_SPAN = 360 / HUE_BUCKETS;
  const MIN_ALPHA = 128;                  // ignore mostly-transparent pixels
  const MIN_VALUE = 0.18;                 // HSV value below this = near-black
  const MIN_SATURATION = 0.2;             // HSV saturation below this = greyish
  const MIN_VIBRANT_RATIO = 0.03;         // < 3% vibrant pixels -> greyscale art
  const MIN_SECONDARY_HUE_DISTANCE = 35;  // degrees between primary & secondary
  const MIN_SECONDARY_SCORE_RATIO = 0.04; // secondary must be >= 4% of primary score
  const DERIVED_HUE_ROTATION = -35;       // hue shift when deriving a secondary

  // Neon-glow normalization targets (HSL) for a dark UI
  const PRIMARY_MIN_SAT = 0.55;
  const PRIMARY_LIGHTNESS = [0.5, 0.66];
  const SECONDARY_MIN_SAT = 0.55;
  const SECONDARY_LIGHTNESS = [0.42, 0.56];
  const SECONDARY_DARKER_BY = 0.04;       // secondary at least this much darker
  const DERIVED_DARKEN = 0.1;

  // extractPalette defaults
  const DEFAULT_SAMPLE_SIZE = 64;
  const DEFAULT_TIMEOUT_MS = 4000;
  const MAX_TIMEOUT_MS = 60000;           // setTimeout overflows above 2^31-1 ms
  const CACHE_LIMIT = 30;
  const MAX_SRC_KEY_LENGTH = 2048;

  // ColorTween defaults (LUMEN signature orange)
  const DEFAULT_PRIMARY = "#ff8a20";
  const DEFAULT_SECONDARY = "#ff3b00";
  const DEFAULT_TWEEN_MS = 1200;

  // ----------------------------------------------------
  // SMALL MATH HELPERS
  // ----------------------------------------------------

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const wrapHue = (h) => ((h % 360) + 360) % 360;
  const hueDistance = (a, b) => {
    const d = Math.abs(wrapHue(a) - wrapHue(b));
    return d > 180 ? 360 - d : d;
  };

  // ----------------------------------------------------
  // HEX <-> RGB
  // ----------------------------------------------------

  /**
   * Parse "#abc", "#aabbcc" (leading "#" optional, case-insensitive).
   * Returns {r, g, b} (0-255 integers) or null for anything invalid.
   */
  function hexToRgb(hex) {
    if (typeof hex !== "string") return null;
    let h = hex.trim();
    if (h.charAt(0) === "#") h = h.slice(1);
    if (!/^[0-9a-fA-F]+$/.test(h)) return null;
    if (h.length === 3) {
      h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    } else if (h.length !== 6) {
      return null;
    }
    const n = parseInt(h, 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
  }

  /**
   * Format channels (0-255, rounded & clamped) as lowercase "#rrggbb".
   * Also accepts a single {r, g, b} object. Non-finite channels become 0.
   */
  function rgbToHex(r, g, b) {
    if (r && typeof r === "object") {
      b = r.b;
      g = r.g;
      r = r.r;
    }
    const part = (v) => {
      const n = Number.isFinite(Number(v)) ? clamp(Math.round(Number(v)), 0, 255) : 0;
      return (n < 16 ? "0" : "") + n.toString(16);
    };
    return "#" + part(r) + part(g) + part(b);
  }

  // ----------------------------------------------------
  // COLOR SPACE CONVERSIONS
  // ----------------------------------------------------

  /** RGB (0-255) -> HSV with h in degrees [0, 360), s/v in [0, 1]. */
  function rgbToHsv(r, g, b) {
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const d = max - min;
    let h = 0;
    if (d !== 0) {
      if (max === r) h = ((g - b) / d) % 6;
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h = wrapHue(h * 60);
    }
    return { h, s: max === 0 ? 0 : d / max, v: max / 255 };
  }

  /** RGB (0-255) -> HSL with h in degrees, s/l in [0, 1]. */
  function rgbToHsl(r, g, b) {
    const rn = r / 255;
    const gn = g / 255;
    const bn = b / 255;
    const max = Math.max(rn, gn, bn);
    const min = Math.min(rn, gn, bn);
    const l = (max + min) / 2;
    const d = max - min;
    let h = 0;
    let s = 0;
    if (d !== 0) {
      s = d / (1 - Math.abs(2 * l - 1));
      if (max === rn) h = ((gn - bn) / d) % 6;
      else if (max === gn) h = (bn - rn) / d + 2;
      else h = (rn - gn) / d + 4;
      h = wrapHue(h * 60);
    }
    return { h, s: clamp(s, 0, 1), l };
  }

  /** HSL (h degrees, s/l 0-1) -> RGB (0-255 floats). */
  function hslToRgb(h, s, l) {
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const hp = wrapHue(h) / 60;
    const x = c * (1 - Math.abs((hp % 2) - 1));
    let r1 = 0;
    let g1 = 0;
    let b1 = 0;
    if (hp < 1) { r1 = c; g1 = x; }
    else if (hp < 2) { r1 = x; g1 = c; }
    else if (hp < 3) { g1 = c; b1 = x; }
    else if (hp < 4) { g1 = x; b1 = c; }
    else if (hp < 5) { r1 = x; b1 = c; }
    else { r1 = c; b1 = x; }
    const m = l - c / 2;
    return { r: (r1 + m) * 255, g: (g1 + m) * 255, b: (b1 + m) * 255 };
  }

  // sRGB <-> linear-light (IEC 61966-2-1 transfer curve)
  const SRGB_TO_LINEAR = new Float64Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    SRGB_TO_LINEAR[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }
  const linearToSrgbByte = (lin) => {
    const c = clamp(lin, 0, 1);
    const s = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
    return clamp(Math.round(s * 255), 0, 255);
  };

  // ----------------------------------------------------
  // PALETTE EXTRACTION (pure, Node-testable)
  // ----------------------------------------------------

  /** Push an averaged bucket color into neon-glow friendly HSL ranges. */
  function normalizeGlow(rgb, minSat, lightRange, maxLightness) {
    const hsl = rgbToHsl(rgb.r, rgb.g, rgb.b);
    const s = Math.max(hsl.s, minSat);
    let l = clamp(hsl.l, lightRange[0], lightRange[1]);
    if (typeof maxLightness === "number") l = Math.max(lightRange[0], Math.min(l, maxLightness));
    const out = hslToRgb(hsl.h, s, l);
    return { hex: rgbToHex(out.r, out.g, out.b), h: hsl.h, s, l };
  }

  /**
   * Find the two most vibrant dominant colors in an RGBA pixel buffer.
   * @param {Uint8Array|Uint8ClampedArray|number[]} data RGBA bytes (length >= w*h*4)
   * @param {number} width
   * @param {number} height
   * @returns {{primary: string, secondary: string} | null} lowercase "#rrggbb",
   *   or null when the art is (near) greyscale / empty / invalid.
   */
  function paletteFromPixels(data, width, height) {
    if (!data || typeof data.length !== "number") return null;
    const w = Math.floor(Number(width));
    const h = Math.floor(Number(height));
    if (!(w > 0) || !(h > 0)) return null;
    const pixelCount = Math.min(w * h, Math.floor(data.length / 4));
    if (pixelCount <= 0) return null;

    const weight = new Float64Array(HUE_BUCKETS);
    const sumR = new Float64Array(HUE_BUCKETS);
    const sumG = new Float64Array(HUE_BUCKETS);
    const sumB = new Float64Array(HUE_BUCKETS);
    let opaque = 0;
    let vibrant = 0;

    for (let i = 0; i < pixelCount; i++) {
      const o = i * 4;
      if (data[o + 3] < MIN_ALPHA) continue;
      opaque++;
      const r = data[o];
      const g = data[o + 1];
      const b = data[o + 2];
      const hsv = rgbToHsv(r, g, b);
      if (hsv.v < MIN_VALUE || hsv.s < MIN_SATURATION) continue;
      vibrant++;
      // Weight = count * saturation * value (summed per pixel)
      const wt = hsv.s * hsv.v;
      const bucket = Math.floor(hsv.h / BUCKET_SPAN) % HUE_BUCKETS;
      weight[bucket] += wt;
      sumR[bucket] += r * wt;
      sumG[bucket] += g * wt;
      sumB[bucket] += b * wt;
    }

    if (opaque === 0 || vibrant / opaque < MIN_VIBRANT_RATIO) return null;

    // Smoothed score so hue clusters straddling a bucket edge are not split.
    const smoothedScore = (wts, i) =>
      wts[i] + 0.5 * (wts[(i + HUE_BUCKETS - 1) % HUE_BUCKETS] + wts[(i + 1) % HUE_BUCKETS]);

    const bucketColor = (i) => ({ r: sumR[i] / weight[i], g: sumG[i] / weight[i], b: sumB[i] / weight[i] });

    // Primary: best scoring bucket that actually holds pixels
    let primaryIdx = -1;
    let primaryScore = -1;
    for (let i = 0; i < HUE_BUCKETS; i++) {
      if (weight[i] <= 0) continue;
      const sc = smoothedScore(weight, i);
      if (sc > primaryScore) {
        primaryScore = sc;
        primaryIdx = i;
      }
    }
    if (primaryIdx < 0) return null;

    const primaryRgb = bucketColor(primaryIdx);
    const primaryHue = rgbToHsv(primaryRgb.r, primaryRgb.g, primaryRgb.b).h;

    // Secondary: remove the primary hue cluster, then pick the best remaining
    // bucket whose averaged hue is far enough from the primary.
    const remaining = new Float64Array(HUE_BUCKETS);
    const bucketHues = new Float64Array(HUE_BUCKETS);
    for (let i = 0; i < HUE_BUCKETS; i++) {
      if (weight[i] <= 0) continue;
      const c = bucketColor(i);
      bucketHues[i] = rgbToHsv(c.r, c.g, c.b).h;
      if (hueDistance(bucketHues[i], primaryHue) >= MIN_SECONDARY_HUE_DISTANCE) remaining[i] = weight[i];
    }
    let secondaryIdx = -1;
    let secondaryScore = -1;
    for (let i = 0; i < HUE_BUCKETS; i++) {
      if (remaining[i] <= 0) continue;
      const sc = smoothedScore(remaining, i);
      if (sc > secondaryScore) {
        secondaryScore = sc;
        secondaryIdx = i;
      }
    }
    if (secondaryIdx >= 0 && secondaryScore < primaryScore * MIN_SECONDARY_SCORE_RATIO) secondaryIdx = -1;

    const primary = normalizeGlow(primaryRgb, PRIMARY_MIN_SAT, PRIMARY_LIGHTNESS);
    let secondaryHex;
    if (secondaryIdx >= 0) {
      const secondary = normalizeGlow(
        bucketColor(secondaryIdx),
        SECONDARY_MIN_SAT,
        SECONDARY_LIGHTNESS,
        primary.l - SECONDARY_DARKER_BY
      );
      secondaryHex = secondary.hex;
    } else {
      // Single-hue art: rotate the primary hue and darken a bit
      const l = clamp(primary.l - DERIVED_DARKEN, SECONDARY_LIGHTNESS[0], SECONDARY_LIGHTNESS[1]);
      const rgb = hslToRgb(primary.h + DERIVED_HUE_ROTATION, Math.max(primary.s, SECONDARY_MIN_SAT), l);
      secondaryHex = rgbToHex(rgb.r, rgb.g, rgb.b);
    }

    return { primary: primary.hex, secondary: secondaryHex };
  }

  // ----------------------------------------------------
  // ARTWORK SAMPLING (browser only)
  // ----------------------------------------------------

  // Tiny LRU: Map keeps insertion order; re-insert on hit to mark "recent".
  const paletteCache = new Map();
  const inflight = new Map();

  function cacheGet(key) {
    if (!paletteCache.has(key)) return undefined;
    const val = paletteCache.get(key);
    paletteCache.delete(key);
    paletteCache.set(key, val);
    return val;
  }

  function cacheSet(key, val) {
    if (paletteCache.has(key)) paletteCache.delete(key);
    paletteCache.set(key, val);
    while (paletteCache.size > CACHE_LIMIT) {
      paletteCache.delete(paletteCache.keys().next().value);
    }
  }

  const copyPalette = (p) => (p ? { primary: p.primary, secondary: p.secondary } : null);

  function clearCache() {
    paletteCache.clear();
  }

  // One reusable offscreen sampling canvas
  let sampleCanvas = null;
  let sampleCtx = null;

  function getSampleContext(size) {
    if (!sampleCanvas) {
      if (typeof document !== "undefined" && document.createElement) {
        sampleCanvas = document.createElement("canvas");
      } else if (typeof OffscreenCanvas !== "undefined") {
        sampleCanvas = new OffscreenCanvas(size, size);
      } else {
        return null;
      }
      sampleCtx = sampleCanvas.getContext("2d", { willReadFrequently: true });
    }
    if (sampleCanvas.width !== size) sampleCanvas.width = size;
    if (sampleCanvas.height !== size) sampleCanvas.height = size;
    return sampleCtx;
  }

  /** Draw a loaded image to the sampling canvas and extract the palette. */
  function sampleImage(img, size) {
    try {
      if (!img.naturalWidth || !img.naturalHeight) return { ok: false, palette: null };
      const ctx = getSampleContext(size);
      if (!ctx) return { ok: false, palette: null };
      ctx.clearRect(0, 0, size, size);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "medium";
      ctx.drawImage(img, 0, 0, size, size);
      const imageData = ctx.getImageData(0, 0, size, size); // throws if tainted
      return { ok: true, palette: paletteFromPixels(imageData.data, size, size) };
    } catch (err) {
      // A cross-origin draw taints a canvas permanently (resizing does not
      // clear it), so drop the shared canvas and start fresh next time.
      sampleCanvas = null;
      sampleCtx = null;
      return { ok: false, palette: null };
    }
  }

  /** Load src into an Image; resolve the palette or null. Never rejects. */
  function loadAndSample(src, size, timeoutMs, crossOrigin) {
    return new Promise((resolve) => {
      if (typeof Image === "undefined") {
        resolve({ ok: false, palette: null });
        return;
      }
      const img = new Image();
      let settled = false;
      let timer = null;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        img.onload = null;
        img.onerror = null;
        resolve(result);
      };
      timer = setTimeout(() => {
        finish({ ok: false, palette: null });
        try { img.src = ""; } catch (err) { /* ignore */ }
      }, timeoutMs);
      img.onload = () => finish(sampleImage(img, size));
      img.onerror = () => finish({ ok: false, palette: null });
      try {
        if (crossOrigin) img.crossOrigin = crossOrigin;
        img.decoding = "async";
        img.src = src;
      } catch (err) {
        finish({ ok: false, palette: null });
      }
    });
  }

  /**
   * Extract {primary, secondary} glow colors from album artwork.
   * @param {string} src data: URL or same-origin relative path
   * @param {{cacheKey?: string, size?: number, timeoutMs?: number, crossOrigin?: string}} [opts]
   * @returns {Promise<{primary: string, secondary: string} | null>} never rejects
   */
  function extractPalette(src, opts) {
    try {
      const o = opts && typeof opts === "object" ? opts : {};
      if (typeof src !== "string" || !src) return Promise.resolve(null);

      const size = clamp(Math.round(Number(o.size) || DEFAULT_SAMPLE_SIZE), 8, 256);
      // Clamp so huge values (or Infinity) cannot overflow setTimeout to ~0 ms
      const timeoutMs = Number(o.timeoutMs) > 0 ? Math.min(Number(o.timeoutMs), MAX_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
      let key = null;
      if (o.cacheKey !== undefined && o.cacheKey !== null && o.cacheKey !== "") key = "k:" + String(o.cacheKey);
      else if (src.length < MAX_SRC_KEY_LENGTH) key = "s:" + src;

      if (key !== null) {
        const cached = cacheGet(key);
        if (cached !== undefined) return Promise.resolve(copyPalette(cached));
        if (inflight.has(key)) return inflight.get(key).then(copyPalette);
      }

      const job = loadAndSample(src, size, timeoutMs, o.crossOrigin).then((result) => {
        // Cache decoded results (incl. "greyscale -> null"); never cache load
        // failures/timeouts so a transient error can be retried later.
        if (key !== null && result.ok) cacheSet(key, result.palette);
        return result.palette;
      }, () => null);

      if (key === null) return job.then(copyPalette);
      inflight.set(key, job);
      const cleanup = () => inflight.delete(key);
      job.then(cleanup, cleanup);
      return job.then(copyPalette);
    } catch (err) {
      return Promise.resolve(null);
    }
  }

  // ----------------------------------------------------
  // COLOR TWEEN (frame-rate independent theme morph)
  // ----------------------------------------------------

  const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

  /** "#rrggbb" -> [linR, linG, linB] or null. */
  function hexToLinear(hex) {
    const rgb = hexToRgb(hex);
    if (!rgb) return null;
    return [SRGB_TO_LINEAR[rgb.r], SRGB_TO_LINEAR[rgb.g], SRGB_TO_LINEAR[rgb.b]];
  }

  /** [linR, linG, linB] -> {r, g, b} sRGB bytes. */
  function linearToRgb(lin) {
    return { r: linearToSrgbByte(lin[0]), g: linearToSrgbByte(lin[1]), b: linearToSrgbByte(lin[2]) };
  }

  /**
   * Smoothly morphs a primary/secondary color pair. Interpolates in
   * linear-light RGB with easeInOutCubic so midpoints stay luminous.
   * Driven by elapsed milliseconds -> identical results at 60/120/240 Hz.
   *
   *   const tween = new ColorTween("#ff8a20", "#ff3b00");
   *   tween.setTarget("#8a2be2", "#00c2b8", 1200);
   *   // each frame:
   *   if (tween.step(dtMs)) applyColors(tween.primary, tween.secondary);
   */
  class ColorTween {
    constructor(primaryHex, secondaryHex) {
      const p = hexToLinear(primaryHex) || hexToLinear(DEFAULT_PRIMARY);
      const s = hexToLinear(secondaryHex) || hexToLinear(DEFAULT_SECONDARY);
      this._cur = [p.slice(), s.slice()];
      this._from = [p.slice(), s.slice()];
      this._to = [p.slice(), s.slice()];
      this._elapsed = 0;
      this._duration = 0;
      this._animating = false;
      this._refreshOutputs();
      this._reportedPrimary = this.primary;
      this._reportedSecondary = this.secondary;
    }

    /**
     * Start morphing toward new colors, beginning from the current
     * interpolated colors (no jumps). Invalid hex keeps that slot's target.
     * durationMs: omitted / null / non-numeric / non-finite -> 1200 ms default;
     *   <= 0 snaps immediately (next step() reports the change).
     * Re-targeting to the identical pair with a positive duration is a no-op
     * (an in-flight morph keeps its timing); with durationMs <= 0 it snaps
     * straight to that target.
     */
    setTarget(primaryHex, secondaryHex, durationMs) {
      const p = hexToLinear(primaryHex) || this._to[0].slice();
      const s = hexToLinear(secondaryHex) || this._to[1].slice();
      const d = durationMs === undefined || durationMs === null ? NaN : Number(durationMs);
      const duration = !Number.isFinite(d) ? DEFAULT_TWEEN_MS : d > 0 ? d : 0;

      const sameTarget = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
      const unchanged = sameTarget(p, this._to[0]) && sameTarget(s, this._to[1]);
      if (unchanged && duration > 0) return this;

      if (!unchanged) {
        this._from = [this._cur[0].slice(), this._cur[1].slice()];
        this._to = [p, s];
      }
      this._elapsed = 0;
      this._duration = duration;
      if (duration === 0) {
        this._from = [p.slice(), s.slice()];
        this._cur = [p.slice(), s.slice()];
        this._animating = false;
        this._refreshOutputs();
      } else {
        this._animating = true;
      }
      return this;
    }

    /**
     * Advance by dtMs (frame delta). Returns true when the visible
     * "#rrggbb" primary or secondary changed since the previous step().
     */
    step(dtMs) {
      if (this._animating) {
        const dt = Number(dtMs);
        if (Number.isFinite(dt) && dt > 0) this._elapsed += dt;
        const t = clamp(this._elapsed / this._duration, 0, 1);
        if (t >= 1) {
          this._cur = [this._to[0].slice(), this._to[1].slice()];
          this._animating = false;
        } else {
          const e = easeInOutCubic(t);
          for (let slot = 0; slot < 2; slot++) {
            const a = this._from[slot];
            const b = this._to[slot];
            this._cur[slot] = [a[0] + (b[0] - a[0]) * e, a[1] + (b[1] - a[1]) * e, a[2] + (b[2] - a[2]) * e];
          }
        }
        this._refreshOutputs();
      }
      const changed = this.primary !== this._reportedPrimary || this.secondary !== this._reportedSecondary;
      this._reportedPrimary = this.primary;
      this._reportedSecondary = this.secondary;
      return changed;
    }

    /** True while a morph is in progress. */
    isAnimating() {
      return this._animating;
    }

    /** Linear (un-eased) progress of the current morph, 0..1 (1 when idle). */
    get progress() {
      if (!this._animating) return 1;
      return clamp(this._elapsed / this._duration, 0, 1);
    }

    /** Current target pair as "#rrggbb" strings. */
    get target() {
      return { primary: rgbToHex(linearToRgb(this._to[0])), secondary: rgbToHex(linearToRgb(this._to[1])) };
    }

    _refreshOutputs() {
      const p = linearToRgb(this._cur[0]);
      const s = linearToRgb(this._cur[1]);
      this.primary = rgbToHex(p.r, p.g, p.b);
      this.secondary = rgbToHex(s.r, s.g, s.b);
      this.primaryRgb = p.r + ", " + p.g + ", " + p.b;
      this.secondaryRgb = s.r + ", " + s.g + ", " + s.b;
    }
  }

  // ----------------------------------------------------
  // EXPORT
  // ----------------------------------------------------

  const LumenChameleon = {
    extractPalette,
    paletteFromPixels,
    ColorTween,
    hexToRgb,
    rgbToHex,
    clearCache
  };

  if (root) root.LumenChameleon = LumenChameleon;
  if (typeof module !== "undefined" && module.exports) module.exports = LumenChameleon;
})(typeof window !== "undefined" ? window : null);
