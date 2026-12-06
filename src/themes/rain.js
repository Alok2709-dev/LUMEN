/* ==========================================================================
   LUMEN 4.1 — Rainy Window Lyrics Theme
   LUMEN by Alok Shukla
   --------------------------------------------------------------------------
   Lo-fi and cozy: a night city seen through a rain-covered window, drawn on
   the shared theme scene canvas *behind* the lyrics while the "Rainy Window"
   lyric style is active. The lyrics themselves (src/themes/rain.css) look
   finger-written on fogged glass, and the word being sung is wiped clear.

   - Big soft bokeh city lights (pre-rendered discs in neon-sign warm, rain
     blue and the user's / Chameleon colours) breathe slowly; the bass makes
     them swell softly. A warm city glow rises from the bottom of the window
     (a static CSS background of the scene canvas, see rain.css).
   - Raindrops on the glass: many tiny static droplets (little lens
     highlights), plus a few heavier drops that slide down in short bursts,
     swallow the droplets in their way (merging and speeding up), shed tiny
     beads and leave thin wet trails that fade. New droplets keep landing,
     and sometimes land on one another and merge.
   - Faint diagonal rain streaks fall far behind the glass.
   - On a strong beat, after a long cooldown (9+ s), a very subtle distant
     lightning brightens the sky and makes every droplet glint
     (never in Everywhere mode, never with reduced motion).
   - The sung word (anchors) is followed by a soft light, as if the wiped
     glass let the city through; the area behind the lyrics is kept calm.
   - Everywhere mode (over the user's apps): only a light sprinkle of
     droplets and a couple of slow drops, no bokeh, no streaks, and nothing
     behind the lyrics. Ambient Lock: the richest sky. Reduced motion: a
     still window whose lights only breathe slowly. Paused: the rain calms.

   Performance contract (LUMEN 120 FPS engine):
   - Frame-rate independent: every motion is scaled by dt (clamped to 50 ms).
   - No shadowBlur / ctx.filter. Discs, glows and drops are sprites painted
     once (again only when the colours really change: during a Chameleon
     morph at most every 300 ms, sliced over 5 frames, and the droplet
     glass re-stamped once the colours settle) and blitted with drawImage;
     light uses "lighter".
   - The static droplets live on one offscreen "glass" layer, blitted with a
     single drawImage per frame and edited incrementally (a droplet lands,
     a droplet is swallowed), so hundreds of droplets cost one draw call.
   - The calm zone behind the lyrics is one soft destination-out stamp.
   - No per-frame allocations in the hot path: struct-of-arrays in typed
     arrays allocated once, constant colour strings, batched strokes.
   - Counts scale with the canvas area and quality, with hard caps;
     "battery" keeps about half of everything.
   - Always cleared to transparent (Everywhere mode is see-through).

   Plain browser script (no bundler / modules). Registers itself with
   window.LumenLyricThemes (src/lyric-themes.js).
   ========================================================================== */

(function () {
  "use strict";

  const Themes = typeof window !== "undefined" ? window.LumenLyricThemes : null;
  if (!Themes || typeof Themes.register !== "function") return;

  // ----------------------------------------------------
  // TUNABLES
  // ----------------------------------------------------
  const MAX_DROPS = 1800;             // static droplets on the glass (capacity)
  const AREA_PER_DROP = 1100;         // CSS px^2 per droplet ("high", desktop / ambient)
  const CELL = 20;                    // droplet grid cell (CSS px) >= largest query radius
  const AREA_PER_DROP_EVERYWHERE = 22000;
  const MAX_SLIDERS = 12;             // drops that slide down
  const AREA_PER_SLIDER = 200000;
  const MAX_BOKEH = 56;
  const AREA_PER_BOKEH = 40000;
  const AREA_PER_BOKEH_AMBIENT = 30000;
  const MAX_STREAKS = 120;            // distant rain streaks
  const AREA_PER_STREAK = 20000;
  const BATTERY_RATIO = 0.5;
  const SEG_CAP = 1024;               // wet-trail segments (ring buffer)
  const TRAIL_LIFE = 4.8;             // s until a trail has dried
  const TRAIL_STEP = 5;               // px between trail points
  const TRAIL_BUCKETS = 6;            // alpha steps for batched trail strokes
  const MAX_DT = 0.05;                // physics dt clamp (s)
  const WIND = 0.18;                  // streak slant (dx per dy)
  const WIND_COS = 1 / Math.sqrt(1 + WIND * WIND);
  const WIND_SIN = WIND * WIND_COS;
  const LIGHTNING_MIN_GAP = 9;        // s, hard cooldown between flashes
  const LIGHTNING_EXTRA_GAP = 14;     // s, random extra cooldown
  const LIGHTNING_CHANCE = 0.35;      // chance per eligible strong beat
  const LIGHTNING_LEN = 2.2;          // s
  const SPRITE_REBUILD_GAP = 0.3;     // s between sprite repaints during a colour morph
  const SPRITE_SLICES = 5;            // a repaint is spread over 5 frames (4 tints, then the slider)
  const GLASS_SETTLE = 0.3;           // s of stable colours before the glass layer is re-stamped

  const BOKEH_SPRITE = 160;
  const SOFT_SPRITE = 128;
  const DROP_SPRITE = 32;
  const DROP_PAD = 16 / 13;           // sprite half-size / visible droplet radius
  const SLIDER_SPRITE = 64;
  const SLIDER_PAD = 32 / 26;
  const MASK_SPRITE = 128;

  const STUCK = 0;
  const SLIDING = 1;

  // Signature palette: neon-sign warm, rain blue, mist white
  const WARM = [255, 179, 107];
  const BLUE = [127, 180, 255];
  const MIST = [228, 236, 248];

  // Tint slots (3 floats each)
  const T_WARM = 0;
  const T_BLUE = 1;
  const T_PRIM = 2;
  const T_SEC = 3;
  const T_MIST = 4;

  // Per-mode look: bokeh, glass, streaks, word glow, calm zone, sliders, lightning
  const MODE_LOOK = {
    desktop: { bokeh: 1, glass: 0.92, streak: 1, glow: 1, calm: 0.62, slider: 1, flash: 0.1 },
    "ambient-lock": { bokeh: 1.2, glass: 1, streak: 1.15, glow: 1.15, calm: 0.55, slider: 1, flash: 0.13 },
    everywhere: { bokeh: 0, glass: 0.78, streak: 0, glow: 0, calm: 0.94, slider: 0.85, flash: 0 }
  };

  // ----------------------------------------------------
  // HELPERS
  // ----------------------------------------------------
  function clamp01(v) {
    return v > 0 ? (v < 1 ? v : 1) : 0;
  }

  function hexNibble(code) {
    if (code >= 48 && code <= 57) return code - 48;
    if (code >= 97 && code <= 102) return code - 87;
    if (code >= 65 && code <= 70) return code - 55;
    return -1;
  }

  // "#rgb" / "#rrggbb" (optionally with alpha digits) into out[0..2]. Returns success.
  function parseHexInto(str, out) {
    if (typeof str !== "string") return false;
    const s = str.trim();
    if (s.charCodeAt(0) !== 35) return false;
    const len = s.length - 1;
    if (len === 3 || len === 4) {
      for (let c = 0; c < 3; c++) {
        const v = hexNibble(s.charCodeAt(1 + c));
        if (v < 0) return false;
        out[c] = v * 17;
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

  function rgba(r, g, b, a) {
    return "rgba(" + Math.round(r) + "," + Math.round(g) + "," + Math.round(b) + "," + a + ")";
  }

  // Offscreen surface for sprites / the glass layer
  function createSurface(w, h) {
    let c = null;
    if (typeof document !== "undefined" && document.createElement) c = document.createElement("canvas");
    else if (typeof OffscreenCanvas !== "undefined") c = new OffscreenCanvas(w, h);
    if (!c) return null;
    c.width = w;
    c.height = h;
    const ctx = c.getContext("2d");
    return ctx ? { canvas: c, ctx } : null;
  }

  // ----------------------------------------------------
  // SPRITE PAINTERS (run only when the colours change)
  // ----------------------------------------------------

  // Out-of-focus city light: luminous flat disc, a brighter rim, a faint halo
  function paintBokehDisc(sf, r, g, b) {
    const ctx = sf.ctx;
    const c = BOKEH_SPRITE / 2;
    ctx.clearRect(0, 0, BOKEH_SPRITE, BOKEH_SPRITE);
    const wr = r + (255 - r) * 0.35;
    const wg = g + (255 - g) * 0.35;
    const wb = b + (255 - b) * 0.35;
    const gr = ctx.createRadialGradient(c, c, 0, c, c, c);
    gr.addColorStop(0, rgba(wr, wg, wb, 0.78));
    gr.addColorStop(0.45, rgba(r, g, b, 0.7));
    gr.addColorStop(0.66, rgba(r, g, b, 0.78));
    gr.addColorStop(0.72, rgba(wr, wg, wb, 0.9));
    gr.addColorStop(0.77, rgba(r, g, b, 0.42));
    gr.addColorStop(0.8, rgba(r, g, b, 0.14));
    gr.addColorStop(0.9, rgba(r, g, b, 0.05));
    gr.addColorStop(1, rgba(r, g, b, 0));
    ctx.fillStyle = gr;
    ctx.fillRect(0, 0, BOKEH_SPRITE, BOKEH_SPRITE);
  }

  // Far, very soft light (also the city glow and the light behind the sung word)
  function paintBokehSoft(sf, r, g, b) {
    const ctx = sf.ctx;
    const c = SOFT_SPRITE / 2;
    ctx.clearRect(0, 0, SOFT_SPRITE, SOFT_SPRITE);
    const gr = ctx.createRadialGradient(c, c, 0, c, c, c);
    gr.addColorStop(0, rgba(r + (255 - r) * 0.35, g + (255 - g) * 0.35, b + (255 - b) * 0.35, 0.9));
    gr.addColorStop(0.2, rgba(r, g, b, 0.62));
    gr.addColorStop(0.45, rgba(r, g, b, 0.24));
    gr.addColorStop(0.72, rgba(r, g, b, 0.06));
    gr.addColorStop(1, rgba(r, g, b, 0));
    ctx.fillStyle = gr;
    ctx.fillRect(0, 0, SOFT_SPRITE, SOFT_SPRITE);
  }

  // A water bead on the glass, lit from behind. Mostly transparent: a thin
  // dark lens edge, the city light focused into a bright crescent at the
  // bottom, a faint rim and a small specular sparkle.
  function paintBead(ctx, S, R, r, g, b, strength) {
    const c = S / 2;
    ctx.clearRect(0, 0, S, S);
    const body = ctx.createRadialGradient(c, c, 0, c, c, R);
    body.addColorStop(0, "rgba(10,16,28," + (0.04 * strength).toFixed(3) + ")");
    body.addColorStop(0.74, "rgba(10,16,28," + (0.09 * strength).toFixed(3) + ")");
    body.addColorStop(0.9, "rgba(3,6,14," + (0.4 * strength).toFixed(3) + ")");
    body.addColorStop(1, "rgba(3,6,14,0)");
    ctx.fillStyle = body;
    ctx.beginPath();
    ctx.arc(c, c, R, 0, Math.PI * 2);
    ctx.fill();
    // light focused into a crescent hugging the bottom edge
    ctx.save();
    ctx.beginPath();
    ctx.arc(c, c, R * 0.88, 0, Math.PI * 2);
    ctx.clip();
    const ly = c + R * 0.66;
    const lens = ctx.createRadialGradient(c, ly, 0, c, ly, R * 0.62);
    lens.addColorStop(0, rgba(r + (255 - r) * 0.4, g + (255 - g) * 0.4, b + (255 - b) * 0.4, 0.95));
    lens.addColorStop(0.45, rgba(r, g, b, 0.55));
    lens.addColorStop(1, rgba(r, g, b, 0));
    ctx.fillStyle = lens;
    ctx.fillRect(0, 0, S, S);
    // a faint glow of the same light through the whole bead
    const fill = ctx.createRadialGradient(c, c + R * 0.2, 0, c, c + R * 0.2, R);
    fill.addColorStop(0, rgba(r, g, b, 0.16));
    fill.addColorStop(1, rgba(r, g, b, 0));
    ctx.fillStyle = fill;
    ctx.fillRect(0, 0, S, S);
    ctx.restore();
    // thin bright rim along the lower edge
    ctx.strokeStyle = rgba(r + (255 - r) * 0.55, g + (255 - g) * 0.55, b + (255 - b) * 0.55, 0.26);
    ctx.lineWidth = Math.max(0.8, R * 0.07);
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.arc(c, c, R * 0.86, Math.PI * 0.18, Math.PI * 0.82);
    ctx.stroke();
    // small sharp specular sparkle near the upper-left edge
    const hx = c - R * 0.36;
    const hy = c - R * 0.42;
    const spec = ctx.createRadialGradient(hx, hy, 0, hx, hy, R * 0.2);
    spec.addColorStop(0, "rgba(255,255,255,1)");
    spec.addColorStop(0.5, "rgba(255,255,255,0.7)");
    spec.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = spec;
    ctx.fillRect(0, 0, S, S);
  }

  function paintDrop(sf, r, g, b) {
    paintBead(sf.ctx, DROP_SPRITE, 13, r, g, b, 0.9);
  }

  // Heavier sliding drop: the same bead, deeper, lit by the warm city glow
  function paintSlider(sf, tint) {
    const w = T_WARM * 3;
    paintBead(sf.ctx, SLIDER_SPRITE, 26, tint[w], tint[w + 1], tint[w + 2], 1.15);
  }

  // Solid disc used with destination-out to take a droplet off the glass
  function paintEraser(sf) {
    const ctx = sf.ctx;
    ctx.clearRect(0, 0, DROP_SPRITE, DROP_SPRITE);
    ctx.fillStyle = "#fff";
    ctx.beginPath();
    ctx.arc(DROP_SPRITE / 2, DROP_SPRITE / 2, DROP_SPRITE / 2 - 0.5, 0, Math.PI * 2);
    ctx.fill();
  }

  // Soft ellipse that calms the scene behind the lyrics (destination-out)
  function paintMask(sf) {
    const ctx = sf.ctx;
    const c = MASK_SPRITE / 2;
    ctx.clearRect(0, 0, MASK_SPRITE, MASK_SPRITE);
    const gr = ctx.createRadialGradient(c, c, 0, c, c, c);
    gr.addColorStop(0, "rgba(255,255,255,1)");
    gr.addColorStop(0.5, "rgba(255,255,255,0.86)");
    gr.addColorStop(0.78, "rgba(255,255,255,0.38)");
    gr.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = gr;
    ctx.fillRect(0, 0, MASK_SPRITE, MASK_SPRITE);
  }

  // Distant lightning: a cool wash from the top of the sky
  function paintSky(sf) {
    const ctx = sf.ctx;
    const H = 128;
    ctx.clearRect(0, 0, 8, H);
    const gr = ctx.createLinearGradient(0, 0, 0, H);
    gr.addColorStop(0, "rgba(226,234,255,1)");
    gr.addColorStop(0.35, "rgba(200,214,255,0.6)");
    gr.addColorStop(0.75, "rgba(180,196,240,0.15)");
    gr.addColorStop(1, "rgba(180,196,240,0)");
    ctx.fillStyle = gr;
    ctx.fillRect(0, 0, 8, H);
  }

  // ----------------------------------------------------
  // RAINY WINDOW SCENE
  // ----------------------------------------------------
  class RainScene {
    constructor(env) {
      this.ctx = env.ctx;
      this.w = 0;
      this.h = 0;
      this.dpr = 1;
      this.u = 1;     // layout unit (sizes, speeds)
      this.u2 = 1;    // droplet size unit (narrower range)
      this.slideR = 3.4; // a drop this heavy can slide
      this.maxR = 8;
      this.mode = env.mode === "everywhere" || env.mode === "ambient-lock" ? env.mode : "desktop";
      this.look = MODE_LOOK[this.mode];
      this.quality = "high";
      this.reduced = !!env.reducedMotion;
      this.t = 0;
      this.frameNo = 0;

      // Music / mood
      this.bass = 0;
      this.energy = 1;          // 1 playing, ~0.35 paused (eased)
      this.beatHigh = false;
      this.flashT = -1;
      this.flash = 0;
      this.lastFlash = -3;      // the first flash can come after ~6 s at the earliest
      this.flashGap = LIGHTNING_MIN_GAP;
      this.wordPulse = 0;

      // Calm zone behind the lyrics + the light behind the sung word (eased)
      this.zx = 0;
      this.zy = 0;
      this.zyT = -1;
      this.zrx = 1;
      this.zry = 1;
      this.zryT = 1;
      this.ax = 0;
      this.ay = 0;
      this.aw = 0;
      this.ah = 0;
      this.axT = 0;
      this.ayT = 0;
      this.awT = 0;
      this.ahT = 0;
      this.aStr = 0;
      this.aStrT = 0;
      this.hasAnchor = false;

      // Colours
      this.prim = new Float32Array(3);
      this.sec = new Float32Array(3);
      this.tmp = new Float32Array(3);
      parseHexInto("#ff8a20", this.prim);
      parseHexInto("#ff3b00", this.sec);
      this.tint = new Float32Array(15);
      this.spriteDirty = true;
      this.glassDirty = false;
      this.lastSpriteBuild = -1e9;
      this.spriteStep = -1;           // >= 0 while a sliced sprite repaint is running
      this.colorChangedAt = -1e9;
      this.trailStyle = "rgba(214,226,244,1)";
      this.streakStyle = "rgba(190,210,240,1)";

      // Sprites (canvases allocated once; repainted on colour changes)
      this.bokehDisc = [];
      this.bokehSoft = [];
      for (let k = 0; k < 4; k++) {
        this.bokehDisc.push(createSurface(BOKEH_SPRITE, BOKEH_SPRITE));
        this.bokehSoft.push(createSurface(SOFT_SPRITE, SOFT_SPRITE));
      }
      this.dropSprites = [];
      for (let k = 0; k < 5; k++) this.dropSprites.push(createSurface(DROP_SPRITE, DROP_SPRITE));
      this.sliderSprite = createSurface(SLIDER_SPRITE, SLIDER_SPRITE);
      this.eraser = createSurface(DROP_SPRITE, DROP_SPRITE);
      this.mask = createSurface(MASK_SPRITE, MASK_SPRITE);
      this.sky = createSurface(8, 128);
      if (this.eraser) paintEraser(this.eraser);
      if (this.mask) paintMask(this.mask);
      if (this.sky) paintSky(this.sky);

      // Glass layer (static droplets), sized in resize()
      this.layer = createSurface(1, 1);

      // Static droplets
      this.dX = new Float32Array(MAX_DROPS);
      this.dY = new Float32Array(MAX_DROPS);
      this.dR = new Float32Array(MAX_DROPS);
      this.dA = new Float32Array(MAX_DROPS);
      this.dT = new Uint8Array(MAX_DROPS);
      this.dOn = new Uint8Array(MAX_DROPS);
      this.dNext = new Int32Array(MAX_DROPS);
      this.dCell = new Int32Array(MAX_DROPS);
      this.cellHead = new Int32Array(1);
      this.gridW = 0;
      this.gridH = 0;
      this.dropCount = 0;
      this.dropHigh = 0;
      this.dropScan = 0;
      this.dropTarget = 0;
      this.landAcc = 0;

      // Sliding drops
      this.sX = new Float32Array(MAX_SLIDERS);
      this.sY = new Float32Array(MAX_SLIDERS);
      this.sR = new Float32Array(MAX_SLIDERS);
      this.sVx = new Float32Array(MAX_SLIDERS);
      this.sVy = new Float32Array(MAX_SLIDERS);
      this.sState = new Uint8Array(MAX_SLIDERS);
      this.sTimer = new Float32Array(MAX_SLIDERS);
      this.sBurst = new Float32Array(MAX_SLIDERS);
      this.sFade = new Float32Array(MAX_SLIDERS);
      this.sSeg = new Float32Array(MAX_SLIDERS);
      this.sBead = new Float32Array(MAX_SLIDERS);
      this.sWig = new Float32Array(MAX_SLIDERS);
      this.sLx = new Float32Array(MAX_SLIDERS);
      this.sLy = new Float32Array(MAX_SLIDERS);
      this.nSl = 0;

      // Wet trails (ring of segments, oldest first)
      this.gX0 = new Float32Array(SEG_CAP);
      this.gY0 = new Float32Array(SEG_CAP);
      this.gX1 = new Float32Array(SEG_CAP);
      this.gY1 = new Float32Array(SEG_CAP);
      this.gT = new Float32Array(SEG_CAP);
      this.segHead = 0;
      this.segCount = 0;

      // Bokeh city lights
      this.bX = new Float32Array(MAX_BOKEH);
      this.bY = new Float32Array(MAX_BOKEH);
      this.bR = new Float32Array(MAX_BOKEH);
      this.bA = new Float32Array(MAX_BOKEH);
      this.bVx = new Float32Array(MAX_BOKEH);
      this.bPh = new Float32Array(MAX_BOKEH);
      this.bSp = new Float32Array(MAX_BOKEH);
      this.bK = new Float32Array(MAX_BOKEH);
      this.bTint = new Uint8Array(MAX_BOKEH);
      this.bSoft = new Uint8Array(MAX_BOKEH);
      this.nB = 0;

      // Distant rain streaks
      this.kX = new Float32Array(MAX_STREAKS);
      this.kY = new Float32Array(MAX_STREAKS);
      this.kL = new Float32Array(MAX_STREAKS);
      this.kV = new Float32Array(MAX_STREAKS);
      this.kNear = new Uint8Array(MAX_STREAKS);
      this.nK = 0;

      this._computeTints();
      this._paintSprites();
      this.spriteDirty = false;
      if (env.width > 0 && env.height > 0) this.resize(env);
    }

    // ---------------- host hooks ----------------

    resize(env) {
      const w = Math.max(0, Math.round(env.width || 0));
      const h = Math.max(0, Math.round(env.height || 0));
      const dpr = env.dpr > 0 ? env.dpr : 1;
      this.reduced = !!env.reducedMotion;
      this.w = w;
      this.h = h;
      this.dpr = dpr;
      if (w <= 0 || h <= 0) return;
      const m = Math.min(w, h);
      this.u = Math.max(0.7, Math.min(1.5, m / 900));
      this.u2 = Math.max(0.85, Math.min(1.25, m / 900));
      this.slideR = 4.2 * this.u2;
      this.maxR = 9 * this.u2;
      if (this.layer) {
        const lw = Math.max(1, Math.round(w * dpr));
        const lh = Math.max(1, Math.round(h * dpr));
        if (this.layer.canvas.width !== lw || this.layer.canvas.height !== lh) {
          this.layer.canvas.width = lw;
          this.layer.canvas.height = lh;
        }
      }
      this._layout();
    }

    setColors(primary, secondary) {
      const tmp = this.tmp;
      let changed = false;
      if (parseHexInto(primary, tmp) && (tmp[0] !== this.prim[0] || tmp[1] !== this.prim[1] || tmp[2] !== this.prim[2])) {
        this.prim[0] = tmp[0];
        this.prim[1] = tmp[1];
        this.prim[2] = tmp[2];
        changed = true;
      }
      if (parseHexInto(secondary, tmp) && (tmp[0] !== this.sec[0] || tmp[1] !== this.sec[1] || tmp[2] !== this.sec[2])) {
        this.sec[0] = tmp[0];
        this.sec[1] = tmp[1];
        this.sec[2] = tmp[2];
        changed = true;
      }
      if (changed) {
        this.spriteDirty = true;
        this.colorChangedAt = this.t;
      }
    }

    setQuality(q) {
      const next = q === "battery" ? "battery" : "high";
      if (next === this.quality) return;
      this.quality = next;
      if (this.w > 0 && this.h > 0) this._layout();
    }

    setMode(mode) {
      if (mode !== "desktop" && mode !== "everywhere" && mode !== "ambient-lock") return; // pill: scene is off
      if (mode === this.mode) return;
      this.mode = mode;
      this.look = MODE_LOOK[mode];
      if (this.w > 0 && this.h > 0) this._layout();
    }

    setAnchors(list) {
      if (!list || !list.length) {
        this.aStrT = 0;
        return;
      }
      const a = list[0];
      if (!(a.w > 0) || !(a.h > 0)) return;
      this.axT = a.x;
      this.ayT = a.y;
      this.awT = a.w;
      this.ahT = a.h;
      this.aStrT = a.strength > 0 ? Math.min(1, a.strength) : 1;
      this.zyT = a.y;
      this.zryT = Math.max(a.h * 2.1, 84 * this.u);
      if (!this.hasAnchor) {
        // first anchor: jump there (the scene is still fading in)
        this.hasAnchor = true;
        this.ax = a.x;
        this.ay = a.y;
        this.aw = a.w;
        this.ah = a.h;
        this.zy = a.y;
        this.zry = this.zryT;
      }
    }

    onLine() {
      // A new line: one heavy drop lets go and runs down the glass
      if (this.reduced || this.nSl === 0 || this.energy < 0.6) return;
      this._kickHeaviest(this.slideR * 0.8);
    }

    onWord() {
      this.wordPulse = 1;
    }

    setEnabled() {}

    destroy() {
      if (this.layer) {
        this.layer.canvas.width = 0;
        this.layer.canvas.height = 0;
      }
      this.layer = null;
      this.ctx = null;
    }

    // ---------------- frame ----------------

    frame(dtMs, audio, playing) {
      const ctx = this.ctx;
      const w = this.w;
      const h = this.h;
      if (!ctx || w <= 0 || h <= 0) return;
      let dt = dtMs > 0 ? dtMs / 1000 : 0;
      if (dt > MAX_DT) dt = MAX_DT;
      this.t += dt;
      this.frameNo++;

      // Colours (a Chameleon morph calls setColors every frame for ~1.2 s):
      // the light sprites are repainted at most every 300 ms, one tint per
      // frame; the glass layer (every droplet re-stamped) only once the
      // colours have settled, so no single frame pays for a whole repaint
      if (this.spriteStep >= 0) {
        this._paintSpriteSlice();
      } else if (this.spriteDirty && this.t - this.lastSpriteBuild >= SPRITE_REBUILD_GAP) {
        this.spriteDirty = false;
        this.lastSpriteBuild = this.t;
        this._computeTints();
        this.spriteStep = 0;
        this._paintSpriteSlice();
      }
      if (this.glassDirty && this.spriteStep < 0 && !this.spriteDirty && this.t - this.colorChangedAt >= GLASS_SETTLE) {
        this.glassDirty = false;
        this._paintDropSprites();
        this._rebuildGlass();
      }

      this._updateMood(dt, audio, playing);
      this._updateZone(dt);
      if (!this.reduced) {
        this._updateSliders(dt);
        this._updateStreaks(dt);
        this._updateBokeh(dt);
        this._landDrops(dt);
      }

      const look = this.look;
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      ctx.globalCompositeOperation = "source-over";
      ctx.globalAlpha = 1;
      ctx.clearRect(0, 0, w, h);

      // 1. Light behind the glass ("lighter"): lightning, bokeh, streaks.
      //    (The static night sky and street glow are a CSS background of this
      //    canvas, see rain.css: no full-canvas fill per frame for them.)
      ctx.globalCompositeOperation = "lighter";
      if (this.flash > 0.002 && look.flash > 0 && this.sky) {
        ctx.globalAlpha = Math.min(1, this.flash * look.flash);
        ctx.drawImage(this.sky.canvas, 0, 0, w, h * 0.9);
      }
      if (this.nB > 0) this._drawBokeh(ctx, w, h, look.bokeh);
      if (this.nK > 0 && !this.reduced) this._drawStreaks(ctx, look.streak);

      // 2. The glass: droplets, wet trails, sliding drops
      ctx.globalCompositeOperation = "source-over";
      if (this.layer && this.dropCount > 0) {
        ctx.globalAlpha = look.glass;
        ctx.drawImage(this.layer.canvas, 0, 0, w, h);
        if (this.flash > 0.02 && look.flash > 0) {
          // every droplet glints with the lightning
          ctx.globalCompositeOperation = "lighter";
          ctx.globalAlpha = Math.min(1, this.flash * 0.55);
          ctx.drawImage(this.layer.canvas, 0, 0, w, h);
          ctx.globalCompositeOperation = "source-over";
        }
      }
      if (this.segCount > 0) this._drawTrails(ctx, look.slider);
      if (this.nSl > 0) this._drawSliders(ctx, look.slider);

      // 3. Calm zone behind the lyrics
      if (this.mask && look.calm > 0) {
        ctx.globalCompositeOperation = "destination-out";
        ctx.globalAlpha = look.calm;
        const rx = this.zrx * 1.08;
        const ry = this.zry;
        ctx.drawImage(this.mask.canvas, this.zx - rx, this.zy - ry, rx * 2, ry * 2);
      }

      // 4. A soft light where the glass was wiped (behind the sung word)
      if (look.glow > 0 && this.aStr > 0.01) this._drawWordLight(ctx, look.glow);

      ctx.globalCompositeOperation = "source-over";
      ctx.globalAlpha = 1;
    }

    // ---------------- updates ----------------

    _updateMood(dt, audio, playing) {
      const bass = audio ? clamp01(audio.bass) : 0;
      const beat = audio ? clamp01(audio.beat) : 0;
      const kb = 1 - Math.exp(-dt * (bass > this.bass ? 9 : 3));
      this.bass += (bass - this.bass) * kb;
      const eT = playing ? 1 : 0.35;
      const ke = 1 - Math.exp(-dt * 0.9);
      this.energy += (eT - this.energy) * ke;
      this.wordPulse *= Math.exp(-dt * 2.2);
      this.aStr += (this.aStrT - this.aStr) * (1 - Math.exp(-dt * 2.5));

      // Beat onsets: a heavy drop may let go; rarely, distant lightning
      if (!this.beatHigh && beat > 0.6) {
        this.beatHigh = true;
        if (playing && !this.reduced) {
          if (this.nSl > 0 && Math.random() < 0.22) this._kickHeaviest(this.slideR * 0.85);
          if (this.look.flash > 0 && this.flashT < 0 && this.bass > 0.35 &&
              this.t - this.lastFlash > this.flashGap && Math.random() < LIGHTNING_CHANCE) {
            this.flashT = 0;
            this.lastFlash = this.t;
            this.flashGap = LIGHTNING_MIN_GAP + Math.random() * LIGHTNING_EXTRA_GAP;
          }
        }
      } else if (this.beatHigh && beat < 0.3) {
        this.beatHigh = false;
      }

      // Lightning envelope: a bright flicker, a second fainter one, a slow fade
      if (this.flashT >= 0) {
        this.flashT += dt;
        const ft = this.flashT;
        if (ft > LIGHTNING_LEN || this.reduced || this.look.flash <= 0) {
          this.flashT = -1;
          this.flash = 0;
        } else {
          const p1 = (ft - 0.06) / 0.05;
          const p2 = (ft - 0.27) / 0.07;
          const tail = ft < 0.3 ? ft / 0.3 : Math.exp(-(ft - 0.3) / 0.55);
          this.flash = Math.exp(-p1 * p1) + 0.6 * Math.exp(-p2 * p2) + 0.22 * tail;
        }
      }
    }

    _updateZone(dt) {
      const w = this.w;
      const h = this.h;
      const ev = this.mode === "everywhere";
      this.zx = w * 0.5;
      this.zrx = Math.min(w * 0.44, (ev ? 520 : 470) * this.u);
      if (this.zyT < 0) {
        this.zy = h * 0.55;
        this.zry = 100 * this.u;
        return;
      }
      const k = 1 - Math.exp(-dt * (this.reduced ? 1.2 : 3));
      this.zy += (this.zyT - this.zy) * k;
      this.zry += ((ev ? this.zryT * 1.5 : this.zryT) - this.zry) * k;
      if (this.reduced) {
        // still composition: the light stays on the line, it only fades
        this.ax = this.zx;
        this.ay = this.zy;
        this.aw += (Math.min(w * 0.5, 420 * this.u) - this.aw) * k;
        this.ah += (this.ahT - this.ah) * k;
        return;
      }
      const ka = 1 - Math.exp(-dt * 6);
      this.ax += (this.axT - this.ax) * ka;
      this.ay += (this.ayT - this.ay) * ka;
      this.aw += (this.awT - this.aw) * ka;
      this.ah += (this.ahT - this.ah) * ka;
    }

    _updateSliders(dt) {
      const n = this.nSl;
      const u = this.u;
      const u2 = this.u2;
      const e = this.energy;
      const slideR = this.slideR;
      const maxR = this.maxR;
      const h = this.h;
      const w = this.w;
      const sX = this.sX;
      const sY = this.sY;
      const sR = this.sR;
      const sVy = this.sVy;
      const sVx = this.sVx;
      for (let i = 0; i < n; i++) {
        if (this.sFade[i] < 1) this.sFade[i] = Math.min(1, this.sFade[i] + dt * 1.6);
        if (this.sState[i] === STUCK) {
          // rain keeps feeding the drop until it is heavy enough to let go
          if (sR[i] < maxR) sR[i] += 0.14 * u2 * e * dt;
          this.sTimer[i] -= dt * (0.4 + 0.6 * e);
          if (this.sTimer[i] <= 0 && sR[i] >= slideR) this._startBurst(i);
          // a growing drop swallows the droplets it touches (checked now and then)
          if (((this.frameNo + i) & 15) === 0) this._absorbDrops(i);
          continue;
        }
        const rr = sR[i] / u2;
        if (this.sBurst[i] > 0) {
          this.sBurst[i] -= dt;
          sVy[i] += 75 * rr * u * dt;
          const vmax = (30 + 30 * rr) * u;
          if (sVy[i] > vmax) sVy[i] = vmax;
        } else {
          sVy[i] *= Math.exp(-7 * dt);
          if (sVy[i] < 5 * u) {
            // pinned again by the glass
            sVy[i] = 0;
            this.sState[i] = STUCK;
            this.sTimer[i] = (0.6 + Math.random() * 2.8) * (3.2 / Math.max(2, rr));
          }
        }
        sVx[i] *= Math.exp(-2.5 * dt);
        const dy = sVy[i] * dt;
        sY[i] += dy;
        sX[i] += sVx[i] * dt;

        // wet trail behind the drop
        this.sSeg[i] += dy;
        if (this.sSeg[i] >= TRAIL_STEP) {
          const ty = sY[i] - sR[i] * 0.55;
          this._pushSeg(this.sLx[i], this.sLy[i], sX[i], ty);
          this.sLx[i] = sX[i];
          this.sLy[i] = ty;
          this.sSeg[i] = 0;
        }
        // drops meander a little around what they meet on the glass
        this.sWig[i] -= dy;
        if (this.sWig[i] <= 0) {
          this.sWig[i] = (10 + Math.random() * 26) * u;
          sVx[i] += (Math.random() - 0.5) * 34 * u;
        }
        // shed a tiny bead now and then
        this.sBead[i] -= dy;
        if (this.sBead[i] <= 0) {
          this.sBead[i] = (16 + Math.random() * 34) * u;
          if (sR[i] > 3.6 * u2) {
            const br = (0.9 + Math.random() * 0.9) * u2;
            const slot = this._spawnDrop(sX[i] + (Math.random() - 0.5) * 1.6, sY[i] - sR[i] * 1.35, br, false);
            if (slot >= 0) sR[i] = Math.sqrt(Math.max(1, sR[i] * sR[i] - br * br * 0.6));
          }
        }
        this._absorbDrops(i);
        this._mergeSliders(i);
        if (sY[i] - sR[i] > h + 4 || sX[i] < -12 || sX[i] > w + 12) this._respawnSlider(i);
      }
    }

    _startBurst(i) {
      this.sState[i] = SLIDING;
      const rr = this.sR[i] / this.u2;
      this.sBurst[i] = 0.22 + 0.08 * rr + Math.random() * 0.45;
      this.sVx[i] = (Math.random() - 0.5) * 18 * this.u;
      if (this.sVy[i] < 18 * this.u) this.sVy[i] = 18 * this.u;
      this.sLx[i] = this.sX[i];
      this.sLy[i] = this.sY[i] - this.sR[i] * 0.55;
      this.sSeg[i] = 0;
    }

    // The heaviest drop that is still stuck lets go (outside the calm zone)
    _kickHeaviest(minR) {
      let best = -1;
      let bestR = minR;
      for (let i = 0; i < this.nSl; i++) {
        if (this.sState[i] !== STUCK || this.sR[i] < bestR) continue;
        const dx = (this.sX[i] - this.zx) / this.zrx;
        const dy = (this.sY[i] - this.zy) / this.zry;
        if (dx * dx + dy * dy < 1) continue;
        best = i;
        bestR = this.sR[i];
      }
      if (best >= 0) this._startBurst(best);
    }

    _absorbDrops(i) {
      if (this.gridW < 3 || this.gridH < 3) return;
      const x = this.sX[i];
      const y = this.sY[i];
      const dX = this.dX;
      const dY = this.dY;
      const dR = this.dR;
      const next = this.dNext;
      const head = this.cellHead;
      const gw = this.gridW;
      const maxR = this.maxR;
      let r = this.sR[i];
      let cx = Math.floor(x / CELL);
      let cy = Math.floor(y / CELL);
      cx = cx < 1 ? 1 : cx > gw - 2 ? gw - 2 : cx;
      cy = cy < 1 ? 1 : cy > this.gridH - 2 ? this.gridH - 2 : cy;
      for (let gy = cy - 1; gy <= cy + 1; gy++) {
        for (let gx = cx - 1; gx <= cx + 1; gx++) {
          let j = head[gy * gw + gx];
          while (j >= 0) {
            const nj = next[j];
            const lim = r + dR[j] * 0.9;
            const dx = dX[j] - x;
            const dy = dY[j] - y;
            if (dx * dx + dy * dy < lim * lim) {
              const dr = dR[j];
              this._eraseDrop(j);
              r = Math.min(maxR, Math.sqrt(r * r + dr * dr * 0.8));
              if (this.sState[i] === SLIDING) this.sVy[i] += 10 * this.u;
              else if (r >= this.slideR && Math.random() < 0.4) this._startBurst(i);
            }
            j = nj;
          }
        }
      }
      this.sR[i] = r;
    }

    _mergeSliders(i) {
      const n = this.nSl;
      for (let j = 0; j < n; j++) {
        if (j === i) continue;
        const dx = this.sX[j] - this.sX[i];
        const dy = this.sY[j] - this.sY[i];
        const lim = (this.sR[i] + this.sR[j]) * 0.85;
        if (dx * dx + dy * dy >= lim * lim) continue;
        const big = this.sR[i] >= this.sR[j] ? i : j;
        const small = big === i ? j : i;
        const ri = this.sR[big];
        const rj = this.sR[small];
        this.sR[big] = Math.min(this.maxR, Math.sqrt(ri * ri + rj * rj));
        this.sVy[big] += 14 * this.u;
        if (this.sState[big] === STUCK) this._startBurst(big);
        this._respawnSlider(small);
        if (small === i) return;
      }
    }

    _respawnSlider(i) {
      const w = this.w;
      const h = this.h;
      const u2 = this.u2;
      let x = 0;
      let y = 0;
      let r = 0;
      let adopted = false;
      // usually a droplet already on the glass becomes the next heavy drop
      for (let tries = 0; tries < 24 && this.dropHigh > 0; tries++) {
        const j = (Math.random() * this.dropHigh) | 0;
        if (!this.dOn[j] || this.dR[j] < 2.6 * u2 || this.dY[j] > h * 0.7) continue;
        x = this.dX[j];
        y = this.dY[j];
        r = this.dR[j] * 1.1;
        this._eraseDrop(j);
        adopted = true;
        break;
      }
      if (!adopted) {
        x = Math.random() * w;
        y = h * (0.03 + Math.random() * 0.55);
        r = (2.8 + Math.random() * 1.4) * u2;
      }
      this.sX[i] = x;
      this.sY[i] = y;
      this.sR[i] = Math.max(2.8 * u2, r);
      this.sVx[i] = 0;
      this.sVy[i] = 0;
      this.sState[i] = STUCK;
      this.sTimer[i] = 0.8 + Math.random() * 4.5;
      this.sBurst[i] = 0;
      this.sFade[i] = adopted ? 0.75 : 0;
      this.sSeg[i] = 0;
      this.sBead[i] = (16 + Math.random() * 34) * this.u;
      this.sWig[i] = (10 + Math.random() * 26) * this.u;
      this.sLx[i] = x;
      this.sLy[i] = y;
    }

    // Streaks live in a frame rotated by the wind: x' across the rain, y' along it
    _streakSpan() {
      return this.w * WIND_SIN + this.h * WIND_COS;
    }

    _placeStreak(i, anywhere) {
      const span = this._streakSpan();
      this.kX[i] = -this.h * WIND_SIN + Math.random() * (this.w * WIND_COS + this.h * WIND_SIN);
      this.kY[i] = anywhere ? Math.random() * (span + this.kL[i]) : -Math.random() * span * 0.3;
    }

    _updateStreaks(dt) {
      const n = this.nK;
      if (n === 0) return;
      const span = this._streakSpan();
      const k = (0.55 + 0.45 * this.energy) * dt;
      for (let i = 0; i < n; i++) {
        this.kY[i] += this.kV[i] * k;
        if (this.kY[i] - this.kL[i] > span) this._placeStreak(i, false);
      }
    }

    // New droplets keep landing on the glass (and sometimes merge on landing)
    _landDrops(dt) {
      if (this.dropCount >= this.dropTarget) {
        this.landAcc = 0;
        return;
      }
      const rate = (this.mode === "everywhere" ? 2 : 9) * this.energy * Math.max(0.5, (this.w * this.h) / 2073600);
      this.landAcc += rate * dt;
      while (this.landAcc >= 1) {
        this.landAcc -= 1;
        this._spawnDrop(Math.random() * this.w, Math.random() * this.h, this._dropRadius(), true);
      }
    }

    // ---------------- drawing ----------------

    _drawBokeh(ctx, w, h, k) {
      const n = this.nB;
      const t = this.t;
      const reduced = this.reduced;
      const bass = reduced ? 0 : this.bass;
      const amp = reduced ? 0.12 : 0.22;
      const mood = k * (0.8 + 0.2 * this.energy) * (1 + 0.5 * this.flash);
      const disc = this.bokehDisc;
      const soft = this.bokehSoft;
      for (let i = 0; i < n; i++) {
        const breath = 1 - amp + amp * Math.sin(this.bPh[i] + t * this.bSp[i]);
        const kb = this.bK[i] * bass;
        let a = this.bA[i] * breath * (1 + 0.5 * kb) * mood;
        if (a < 0.004) continue;
        if (a > 1) a = 1;
        const r = this.bR[i] * (1 + 0.06 * kb);
        const sf = this.bSoft[i] ? soft[this.bTint[i]] : disc[this.bTint[i]];
        if (!sf) continue;
        ctx.globalAlpha = a;
        ctx.drawImage(sf.canvas, this.bX[i] - r, this.bY[i] - r, r * 2, r * 2);
      }
    }

    _updateBokeh(dt) {
      const n = this.nB;
      const w = this.w;
      for (let i = 0; i < n; i++) {
        const vx = this.bVx[i];
        if (vx === 0) continue;
        let x = this.bX[i] + vx * dt;
        const r = this.bR[i];
        if (x > w + r) x = -r;
        else if (x < -r) x = w + r;
        this.bX[i] = x;
      }
    }

    // Batched strokes (a handful of draw calls for all streaks): per depth, a
    // wide faint halo over the whole streak and a thin brighter core near the head
    _drawStreaks(ctx, k) {
      const n = this.nK;
      const a = k * (0.3 + 0.7 * this.energy);
      const dpr = this.dpr;
      ctx.setTransform(dpr * WIND_COS, -dpr * WIND_SIN, dpr * WIND_SIN, dpr * WIND_COS, 0, 0);
      ctx.strokeStyle = this.streakStyle;
      ctx.lineCap = "round";
      for (let near = 0; near < 2; near++) {
        for (let pass = 0; pass < 2; pass++) {
          ctx.beginPath();
          for (let i = 0; i < n; i++) {
            if (this.kNear[i] !== near) continue;
            const x = this.kX[i];
            const y = this.kY[i];
            const l = this.kL[i];
            ctx.moveTo(x, pass === 0 ? y - l : y - l * 0.55);
            ctx.lineTo(x, y);
          }
          const wd = near ? 3.4 * this.u2 : 2.3 * this.u2;
          ctx.lineWidth = pass === 0 ? wd : wd * 0.36;
          ctx.globalAlpha = (near ? 0.11 : 0.075) * a * (pass === 0 ? 0.45 : 1);
          ctx.stroke();
        }
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    _drawTrails(ctx, k) {
      // expire dried segments (oldest first)
      const t = this.t;
      let tail = (this.segHead - this.segCount + SEG_CAP) % SEG_CAP;
      while (this.segCount > 0 && t - this.gT[tail] > TRAIL_LIFE) {
        tail = tail + 1 === SEG_CAP ? 0 : tail + 1;
        this.segCount--;
      }
      const count = this.segCount;
      if (count === 0) return;
      ctx.strokeStyle = this.trailStyle;
      ctx.lineCap = "round";
      ctx.lineWidth = 1.35 * this.u2;
      const base = 0.2 * k;
      // ages grow monotonically towards the tail: one pass, one stroke per age bucket
      let bucket = -1;
      let idx = tail;
      for (let c = 0; c < count; c++) {
        const age = t - this.gT[idx];
        let b = Math.floor((age / TRAIL_LIFE) * TRAIL_BUCKETS);
        if (b >= TRAIL_BUCKETS) b = TRAIL_BUCKETS - 1;
        if (b !== bucket) {
          if (bucket >= 0) {
            ctx.globalAlpha = base * (1 - (bucket + 0.5) / TRAIL_BUCKETS);
            ctx.stroke();
          }
          bucket = b;
          ctx.beginPath();
        }
        ctx.moveTo(this.gX0[idx], this.gY0[idx]);
        ctx.lineTo(this.gX1[idx], this.gY1[idx]);
        idx = idx + 1 === SEG_CAP ? 0 : idx + 1;
      }
      if (bucket >= 0) {
        // the freshest bucket also joins each running drop to its trail
        for (let i = 0; i < this.nSl; i++) {
          if (this.sState[i] !== SLIDING) continue;
          ctx.moveTo(this.sLx[i], this.sLy[i]);
          ctx.lineTo(this.sX[i], this.sY[i] - this.sR[i] * 0.55);
        }
        ctx.globalAlpha = base * (1 - (bucket + 0.5) / TRAIL_BUCKETS);
        ctx.stroke();
      }
    }

    _drawSliders(ctx, k) {
      const sf = this.sliderSprite;
      if (!sf) return;
      const n = this.nSl;
      const vref = 150 * this.u;
      for (let i = 0; i < n; i++) {
        const r = this.sR[i];
        const sp = this.sState[i] === SLIDING ? clamp01(this.sVy[i] / vref) : 0;
        const dw = 2 * r * (1 - 0.12 * sp) * SLIDER_PAD;
        const dh = 2 * r * (1 + 0.55 * sp) * SLIDER_PAD;
        const cy = this.sY[i] - r * 0.3 * sp;
        ctx.globalAlpha = 0.95 * this.sFade[i] * k;
        ctx.drawImage(sf.canvas, this.sX[i] - dw * 0.5, cy - dh * 0.5, dw, dh);
      }
    }

    _drawWordLight(ctx, k) {
      const sf = this.bokehSoft[T_WARM];
      if (!sf) return;
      const u = this.u;
      const pulse = this.reduced ? 0 : this.wordPulse;
      const a = 0.11 * k * this.aStr * (0.75 + 0.25 * this.energy) * (1 + 0.45 * pulse);
      if (a < 0.003) return;
      const rw = this.aw * 0.95 + 70 * u;
      const rh = this.ah * 1.2 + 34 * u;
      ctx.globalCompositeOperation = "lighter";
      ctx.globalAlpha = Math.min(1, a);
      ctx.drawImage(sf.canvas, this.ax - rw, this.ay - rh, rw * 2, rh * 2);
    }

    // ---------------- glass (static droplets) ----------------

    _dropRadius() {
      const u2 = this.u2;
      const q = Math.random();
      if (q < 0.08) return (3.2 + Math.random() * 2.6) * u2;   // beads
      if (q < 0.3) return (1.6 + Math.random() * 1.4) * u2;    // small drops
      return (0.6 + Math.random() * 0.8) * u2;                 // fine mist
    }

    // A droplet is lit by the lights behind it: it takes the colour of the
    // strongest bokeh nearby (or the city glow) and glows brighter in front of it.
    _spawnDrop(x, y, r, merge) {
      let light = 0.12;
      let best = 0;
      let tint = Math.random() < 0.5 ? T_BLUE : T_MIST;
      if (this.nB > 0) {
        // the warm city glow low in the window
        const low = (y / this.h - 0.55) / 0.45;
        if (low > 0) {
          light += 0.22 * low;
          best = 0.12 * low;
          tint = T_WARM;
        }
        for (let k = 0; k < this.nB; k++) {
          const dx = x - this.bX[k];
          const dy = y - this.bY[k];
          const reach = this.bR[k] * 1.5 + 14 * this.u;
          const d2 = (dx * dx + dy * dy) / (reach * reach);
          if (d2 >= 1) continue;
          const f = (1 - d2) * (1 - d2) * Math.min(1, this.bA[k] * 2.2);
          light += f;
          if (f > best) {
            best = f;
            tint = this.bTint[k];
          }
        }
      } else {
        light = 0.5;
      }
      const alpha = Math.min(1, (0.2 + 0.95 * Math.min(1, light)) * (0.8 + 0.2 * Math.random()));
      return this._addDrop(x, y, r, tint, alpha, merge);
    }

    // Adds a droplet (merging with one it lands on if merge is true). Returns its slot or -1.
    _addDrop(x, y, r, tint, alpha, merge) {
      const w = this.w;
      const h = this.h;
      if (x < 0 || y < 0 || x >= w || y >= h || this.gridW < 3) return -1;
      const dX = this.dX;
      const dY = this.dY;
      const dR = this.dR;
      const dOn = this.dOn;
      const next = this.dNext;
      const head = this.cellHead;
      const gw = this.gridW;
      // overlap test against the 3x3 neighbouring cells
      let hit = -1;
      let cx = Math.floor(x / CELL);
      let cy = Math.floor(y / CELL);
      cx = cx < 1 ? 1 : cx > gw - 2 ? gw - 2 : cx;
      cy = cy < 1 ? 1 : cy > this.gridH - 2 ? this.gridH - 2 : cy;
      for (let gy = cy - 1; gy <= cy + 1 && hit < 0; gy++) {
        for (let gx = cx - 1; gx <= cx + 1 && hit < 0; gx++) {
          for (let j = head[gy * gw + gx]; j >= 0; j = next[j]) {
            const lim = dR[j] + r + 1.2;
            const dx = dX[j] - x;
            const dy = dY[j] - y;
            if (dx * dx + dy * dy < lim * lim) {
              hit = j;
              break;
            }
          }
        }
      }
      if (hit >= 0) {
        if (!merge) return -1;
        // landing on a droplet: they merge into one bigger droplet
        const rj = dR[hit];
        const m1 = rj * rj;
        const m2 = r * r;
        const nr = Math.sqrt(m1 + m2);
        if (nr > 6.2 * this.u2) return -1;
        x = (dX[hit] * m1 + x * m2) / (m1 + m2);
        y = (dY[hit] * m1 + y * m2) / (m1 + m2);
        r = nr;
        tint = this.dT[hit];
        alpha = Math.max(alpha, this.dA[hit]);
        this._eraseDrop(hit);
      }
      if (this.dropCount >= MAX_DROPS) return -1;
      let slot = -1;
      for (let c = 0; c < MAX_DROPS; c++) {
        const j = (this.dropScan + c) % MAX_DROPS;
        if (!dOn[j]) {
          slot = j;
          break;
        }
      }
      if (slot < 0) return -1;
      this.dropScan = (slot + 1) % MAX_DROPS;
      dX[slot] = x;
      dY[slot] = y;
      dR[slot] = r;
      this.dA[slot] = alpha;
      this.dT[slot] = tint;
      dOn[slot] = 1;
      // into the grid
      let gx = Math.floor(x / CELL);
      let gy = Math.floor(y / CELL);
      gx = gx < 0 ? 0 : gx >= gw ? gw - 1 : gx;
      gy = gy < 0 ? 0 : gy >= this.gridH ? this.gridH - 1 : gy;
      const cell = gy * gw + gx;
      this.dCell[slot] = cell;
      next[slot] = head[cell];
      head[cell] = slot;
      this.dropCount++;
      if (slot >= this.dropHigh) this.dropHigh = slot + 1;
      this._stampDrop(slot);
      return slot;
    }

    _stampDrop(j) {
      const L = this.layer;
      const sf = this.dropSprites[this.dT[j]];
      if (!L || !sf) return;
      const lc = L.ctx;
      const s = this.dR[j] * DROP_PAD;
      lc.globalAlpha = this.dA[j];
      lc.drawImage(sf.canvas, this.dX[j] - s, this.dY[j] - s, s * 2, s * 2);
    }

    _eraseDrop(j) {
      if (!this.dOn[j]) return;
      this.dOn[j] = 0;
      this.dropCount--;
      // out of the grid (dNext[j] stays valid for a walk that is passing through j)
      const cell = this.dCell[j];
      const head = this.cellHead;
      if (head[cell] === j) {
        head[cell] = this.dNext[j];
      } else {
        let k = head[cell];
        while (k >= 0 && this.dNext[k] !== j) k = this.dNext[k];
        if (k >= 0) this.dNext[k] = this.dNext[j];
      }
      const L = this.layer;
      if (!L || !this.eraser) return;
      const lc = L.ctx;
      const s = this.dR[j] * DROP_PAD + 0.8;
      lc.globalCompositeOperation = "destination-out";
      lc.globalAlpha = 1;
      lc.drawImage(this.eraser.canvas, this.dX[j] - s, this.dY[j] - s, s * 2, s * 2);
      lc.globalCompositeOperation = "source-over";
    }

    _rebuildGlass() {
      const L = this.layer;
      if (!L) return;
      const lc = L.ctx;
      lc.setTransform(1, 0, 0, 1, 0, 0);
      lc.globalCompositeOperation = "source-over";
      lc.globalAlpha = 1;
      lc.clearRect(0, 0, L.canvas.width, L.canvas.height);
      lc.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      for (let j = 0; j < this.dropHigh; j++) if (this.dOn[j]) this._stampDrop(j);
      lc.globalAlpha = 1;
    }

    _pushSeg(x0, y0, x1, y1) {
      const k = this.segHead;
      this.gX0[k] = x0;
      this.gY0[k] = y0;
      this.gX1[k] = x1;
      this.gY1[k] = y1;
      this.gT[k] = this.t;
      this.segHead = k + 1 === SEG_CAP ? 0 : k + 1;
      if (this.segCount < SEG_CAP) this.segCount++;
    }

    // ---------------- layout ----------------

    _layout() {
      const w = this.w;
      const h = this.h;
      if (w <= 0 || h <= 0) return;
      const area = w * h;
      const ev = this.mode === "everywhere";
      const amb = this.mode === "ambient-lock";
      const bat = this.quality === "battery";
      const q = bat ? BATTERY_RATIO : 1;
      const u = this.u;

      this.zx = w * 0.5;
      if (this.zyT < 0) this.zy = h * 0.55;

      // Bokeh: big soft lights everywhere (more towards the bottom) and small
      // bright city lights in the lower part of the window
      this.nB = ev ? 0 : Math.min(MAX_BOKEH, Math.max(8, Math.round((area / (amb ? AREA_PER_BOKEH_AMBIENT : AREA_PER_BOKEH)) * (bat ? 0.55 : 1))));
      let nBig = 0;
      for (let i = 0; i < this.nB; i++) if (i % 5 >= 2) nBig++;
      let bigIdx = 0;
      for (let i = 0; i < this.nB; i++) {
        const city = i % 5 < 2;
        let x;
        let y;
        let r;
        if (city) {
          x = Math.random() * w;
          y = h * (0.56 + 0.4 * Math.random());
          r = (7 + 15 * Math.random()) * u;
          this.bA[i] = 0.3 + 0.32 * Math.random();
          this.bSoft[i] = Math.random() < 0.25 ? 1 : 0;
        } else {
          const big = Math.pow(Math.random(), 1.8);
          x = ((bigIdx + 0.1 + Math.random() * 0.8) / Math.max(1, nBig)) * w;
          bigIdx++;
          y = h * (0.04 + 1.0 * Math.pow(Math.random(), 0.75));
          r = (28 + 112 * big) * u * (amb ? 1.1 : 1);
          this.bA[i] = (0.08 + 0.2 * (1 - big)) * (0.7 + 0.3 * Math.random());
          this.bSoft[i] = big > 0.55 || Math.random() < 0.25 ? 1 : 0;
        }
        this.bX[i] = x;
        this.bY[i] = y;
        this.bR[i] = r;
        const tq = Math.random();
        this.bTint[i] = tq < 0.3 ? T_WARM : tq < 0.7 ? T_BLUE : tq < 0.9 ? T_PRIM : T_SEC;
        this.bPh[i] = Math.random() * Math.PI * 2;
        this.bSp[i] = (0.25 + Math.random() * 0.45) * (this.reduced ? 0.45 : 1);
        this.bK[i] = 0.4 + Math.random() * 0.6;
        let vx = 0;
        if (!this.reduced) {
          vx = (Math.random() - 0.5) * 5 * u;
          if (city && Math.random() < 0.35) vx = (Math.random() < 0.5 ? -1 : 1) * (7 + Math.random() * 10) * u; // traffic
        }
        this.bVx[i] = vx;
      }

      // Distant rain streaks (soft, motion-blurred, far behind the glass)
      this.nK = ev || this.reduced ? 0 : Math.min(MAX_STREAKS, Math.max(16, Math.round((area / AREA_PER_STREAK) * q * (amb ? 1.2 : 1))));
      for (let i = 0; i < this.nK; i++) {
        const near = Math.random() < 0.3 ? 1 : 0;
        this.kNear[i] = near;
        this.kL[i] = (near ? 70 + Math.random() * 70 : 34 + Math.random() * 46) * u;
        this.kV[i] = (near ? 950 + Math.random() * 450 : 600 + Math.random() * 320) * u;
        this._placeStreak(i, true);
      }

      // Static droplets
      const perDrop = ev ? AREA_PER_DROP_EVERYWHERE : AREA_PER_DROP;
      this.dropTarget = Math.min(MAX_DROPS, Math.max(ev ? 12 : 60, Math.round((area / perDrop) * (bat ? 0.6 : 1))));
      this.dOn.fill(0);
      const gw = Math.ceil(w / CELL) + 1;
      const gh = Math.ceil(h / CELL) + 1;
      if (this.cellHead.length < gw * gh) this.cellHead = new Int32Array(gw * gh);
      this.cellHead.fill(-1);
      this.gridW = gw;
      this.gridH = gh;
      this.dropCount = 0;
      this.dropHigh = 0;
      this.dropScan = 0;
      this.landAcc = 0;
      this._clearGlass();
      for (let tries = 0; tries < this.dropTarget * 3 && this.dropCount < this.dropTarget; tries++) {
        this._spawnDrop(Math.random() * w, Math.random() * h, this._dropRadius(), false);
      }

      // Sliding drops
      const baseSl = ev ? (area > 2.5e6 ? 3 : 2) : Math.min(10, Math.max(4, Math.round(area / AREA_PER_SLIDER)));
      this.nSl = Math.min(MAX_SLIDERS, Math.max(1, Math.round(baseSl * (bat ? 0.5 : 1))));
      for (let i = 0; i < this.nSl; i++) {
        this._respawnSlider(i);
        // start anywhere on the window, some already heavy
        this.sY[i] = h * (0.05 + Math.random() * 0.85);
        this.sR[i] = (3 + Math.random() * 4) * this.u2;
        this.sFade[i] = 1;
        this.sLx[i] = this.sX[i];
        this.sLy[i] = this.sY[i];
      }
      this.segHead = 0;
      this.segCount = 0;
    }

    _clearGlass() {
      const L = this.layer;
      if (!L) return;
      const lc = L.ctx;
      lc.setTransform(1, 0, 0, 1, 0, 0);
      lc.globalCompositeOperation = "source-over";
      lc.globalAlpha = 1;
      lc.clearRect(0, 0, L.canvas.width, L.canvas.height);
      lc.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    }

    // ---------------- colours ----------------

    // Signature palette blended with the user's / Chameleon colours
    _computeTints() {
      const t = this.tint;
      const p = this.prim;
      const s = this.sec;
      const set = (slot, r, g, b, minMax) => {
        const m = Math.max(r, g, b, 1);
        const k = m < minMax ? minMax / m : 1;
        t[slot * 3] = Math.min(255, r * k);
        t[slot * 3 + 1] = Math.min(255, g * k);
        t[slot * 3 + 2] = Math.min(255, b * k);
      };
      set(T_WARM, WARM[0] + (p[0] - WARM[0]) * 0.3, WARM[1] + (p[1] - WARM[1]) * 0.3, WARM[2] + (p[2] - WARM[2]) * 0.3, 190);
      set(T_BLUE, BLUE[0] + (s[0] - BLUE[0]) * 0.08, BLUE[1] + (s[1] - BLUE[1]) * 0.08, BLUE[2] + (s[2] - BLUE[2]) * 0.08, 200);
      set(T_PRIM, p[0] + (255 - p[0]) * 0.1, p[1] + (255 - p[1]) * 0.1, p[2] + (255 - p[2]) * 0.1, 175);
      set(T_SEC, s[0] + (255 - s[0]) * 0.2, s[1] + (255 - s[1]) * 0.2, s[2] + (255 - s[2]) * 0.2, 175);
      set(T_MIST, MIST[0], MIST[1], MIST[2], 0);
      const b = T_BLUE * 3;
      this.trailStyle = rgba(MIST[0] * 0.7 + t[b] * 0.3, MIST[1] * 0.7 + t[b + 1] * 0.3, MIST[2] * 0.7 + t[b + 2] * 0.3, 1);
      this.streakStyle = rgba(MIST[0] * 0.5 + t[b] * 0.5, MIST[1] * 0.5 + t[b + 1] * 0.5, MIST[2] * 0.5 + t[b + 2] * 0.5, 1);
    }

    _paintSprites() {
      const t = this.tint;
      for (let k = 0; k < 4; k++) {
        if (this.bokehDisc[k]) paintBokehDisc(this.bokehDisc[k], t[k * 3], t[k * 3 + 1], t[k * 3 + 2]);
        if (this.bokehSoft[k]) paintBokehSoft(this.bokehSoft[k], t[k * 3], t[k * 3 + 1], t[k * 3 + 2]);
      }
      if (this.sliderSprite) paintSlider(this.sliderSprite, t);
      if (!this._dropsPainted) {
        this._paintDropSprites();
        this._dropsPainted = true;
      }
    }

    // One slice of a colour repaint: tint k's two light sprites, then the slider
    _paintSpriteSlice() {
      const k = this.spriteStep;
      const t = this.tint;
      if (k < 4) {
        if (this.bokehDisc[k]) paintBokehDisc(this.bokehDisc[k], t[k * 3], t[k * 3 + 1], t[k * 3 + 2]);
        if (this.bokehSoft[k]) paintBokehSoft(this.bokehSoft[k], t[k * 3], t[k * 3 + 1], t[k * 3 + 2]);
      } else if (this.sliderSprite) {
        paintSlider(this.sliderSprite, t);
      }
      if (k + 1 < SPRITE_SLICES) {
        this.spriteStep = k + 1;
      } else {
        this.spriteStep = -1;
        this.glassDirty = true;
      }
    }

    _paintDropSprites() {
      const t = this.tint;
      for (let k = 0; k < 5; k++) {
        if (this.dropSprites[k]) paintDrop(this.dropSprites[k], t[k * 3], t[k * 3 + 1], t[k * 3 + 2]);
      }
    }
  }

  Themes.register({
    id: "rain",
    name: "Rainy Window",
    tagline: "A cozy night city through a rainy window: soft bokeh, sliding drops, and lyrics wiped clear on fogged glass.",
    wordClass: "rain-word",
    anchors: true,
    createScene(env) {
      return new RainScene(env);
    }
  });
})();
