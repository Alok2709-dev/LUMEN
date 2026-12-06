/* ==========================================================================
   LUMEN 4.1 — Sakura Bloom Lyrics Theme
   LUMEN by Alok Shukla
   --------------------------------------------------------------------------
   A spring night under cherry trees, drawn on the shared lyric theme canvas
   (#themeSceneCanvas) behind the lyrics while "Sakura Bloom" is the lyric
   style.

   - Sakura petals: one notched petal shape, pre-rendered as sprites in four
     tints (petal white, pale blush, blush, and a blush blended with the
     song's primary colour, so Chameleon re-tints the night). They drift
     diagonally on a soft breeze and tumble in 3D: every petal has a flip
     phase that squashes one axis while it spins, so it turns nearly edge-on, shows
     its paler back and catches the light again.
   - Three depth layers: small dim far petals (they turn slowly and never go
     fully edge-on, so they stay petals, not specks), mid petals, and larger,
     softer and faster near petals (their sprite gets a feathered edge once,
     at build time: a little depth of field without any blur filter). Every
     sprite is a bit larger than its petals, so drawing only scales down and
     the notch stays crisp.
   - Bass swells the breeze into a gentle gust. A new lyric line sends a light
     flurry from the top. The sung word now and then lets go of 1-3 petals
     from behind it (word anchors) that float up and away on the breeze, and
     a soft blush bloom glows behind the word being sung. A one-word line
     opens like a blossom: five petals unfold around it and drift off. These
     featured petals are spared the calm zone for their first moments.
   - A few petals come to rest along the bottom edge and fade.
   - A faint moonlit branch with blossoms leans in from the top-left corner,
     swaying a little in the gusts, and some petals fall from its blossoms.
     It is pre-rendered once per size: a resize or mode change fades it out,
     repaints it only if its size really changed, and fades it back in. Never
     in Everywhere mode; in Ambient Lock it stops short of the centred clock.
     Ambient Lock adds a hazy spring moon (oborozuki).
   - Everywhere (over the user's apps): fewer, fainter petals, no branch, no
     resting petals, and a calm area behind the lyrics. Reduced motion: the
     petals stay where they are and only breathe slowly.

   Performance contract (LUMEN 120 FPS engine):
   - Frame-rate independent: every motion is scaled by dt (clamped to 50 ms).
   - No shadowBlur / ctx.filter anywhere. Petals, glows, the moon and the
     branch are pre-rendered to offscreen canvases and blitted with
     drawImage; light (bloom, moon) uses "lighter" compositing.
   - No per-frame allocations in the hot path: petal state lives in typed
     arrays allocated once and the PRNG is a number field, so a normal frame
     creates no closures, arrays or objects. Only the throttled rebuilds
     allocate: tinted sprites when a colour really changes (at most every
     150 ms during colour morphs) and the branch once a resize or mode change
     has settled (blossoms are stamped from pre-rendered flower sprites).
   - Drifting petals scale with canvas area, quality and mode (hard cap 150,
     pool 200); "battery" keeps about half.
   - The canvas is cleared to transparent every frame (Everywhere mode is
     see-through).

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
  const MAX_PETALS = 200;            // pool capacity (typed arrays)
  const MAX_AMBIENT = 150;           // drifting petals, hard cap
  const MIN_AMBIENT = 14;
  const AREA_PER_PETAL = 15500;      // CSS px^2 per drifting petal ("high", desktop)
  const BATTERY_RATIO = 0.5;
  const EVERYWHERE_RATIO = 0.42;
  const AMBIENT_LOCK_RATIO = 1.2;
  const MAX_TRANSIENT = 40;          // flurry + released + bloom petals alive at once
  const REST_CAP_HIGH = 12;
  const REST_CAP_BATTERY = 6;
  const FLURRY_HIGH = 7;
  const FLURRY_BATTERY = 4;
  const MAX_DT = 0.05;               // seconds
  const BASE_WIND = 24;              // breeze, px/s at layer speed 1
  const BASE_FALL = 30;              // fall, px/s at layer speed 1
  const EDGE_M = 34;                 // spawn / exit margin (CSS px), > biggest petal
  const COLOR_REBUILD_S = 0.15;      // colour morphs: rebuild tinted sprites at most this often
  const BRANCH_SETTLE_S = 0.3;       // rebuild the branch once a resize has settled
  const RELEASE_COOLDOWN_S = 0.9;
  const MAX_CLUSTERS = 24;           // blossom clusters on the branch (petal sources)
  const GLOW_PX = 96;                // bloom sprite (device px)
  const MOON_PX = 160;

  const STATE_FREE = 0;
  const STATE_DRIFT = 1;             // ambient: respawns upwind when it leaves
  const STATE_TRANSIENT = 2;         // flurry / released / bloom petals: freed when they leave
  const STATE_REST = 3;              // lying along the bottom edge, fading
  const STATE_RETIRE = 4;            // surplus after a quality / mode change: fades out, not replaced

  // Depth layers: 0 far, 1 mid, 2 near
  const LAYER_SHARE = [0.42, 0.38, 0.2];
  const LAYER_SIZE_MIN = [6.5, 10.5, 19];
  const LAYER_SIZE_MAX = [9.5, 16, 28];
  const LAYER_SPEED = [0.5, 0.8, 1.22];
  const LAYER_ALPHA = [0.5, 0.8, 0.86];
  const LAYER_CALM = [0.25, 0.42, 0.62]; // how much a layer fades behind the lyrics
  // Narrowest the flip may squash a petal (|cos| of its flip phase). Far petals are only a
  // few px wide, so they never turn fully edge-on (that read as dashes of dust, not petals).
  const LAYER_FLIP_MIN = [0.55, 0.34, 0.28];
  const LAYER_FLIP_RATE = [0.4, 1, 1];
  // Sprite resolution per layer (CSS px; x dpr). Each sprite is a little larger than the
  // petals drawn from it, so drawing only ever scales down (crisp notch, no stair-steps).
  const LAYER_SPRITE = [10, 20, 30];
  const NEAR_SOFT = 1.25;            // near petals: build-time soft edge (sprite px at 1x)

  // Signature palette
  const BLUSH = [255, 196, 214];     // #ffc4d6
  const PETAL_WHITE = [255, 246, 249];
  const DEFAULT_PRIMARY = "#ff8a20";
  const DEFAULT_SECONDARY = "#ff3b00";

  // ----------------------------------------------------
  // HELPERS (build time only; never called per frame)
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

  // "#rgb", "#rrggbb" (alpha ignored) or "rgb(r, g, b)" -> out[0..2]. Returns success.
  function parseColorInto(str, out) {
    if (typeof str !== "string") return false;
    const s = str.trim();
    if (s.charCodeAt(0) === 35) {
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
    const m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(s);
    if (!m) return false;
    for (let c = 0; c < 3; c++) out[c] = Math.max(0, Math.min(255, Math.round(+m[c + 1])));
    return true;
  }

  function mix(a, b, t) {
    return Math.round(a + (b - a) * t);
  }

  function rgba(r, g, b, a) {
    return "rgba(" + r + "," + g + "," + b + "," + a + ")";
  }

  function createSurface(w, h) {
    if (typeof document === "undefined" || !document.createElement) return null;
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(w));
    c.height = Math.max(1, Math.round(h));
    const ctx = c.getContext("2d");
    return ctx ? { canvas: c, ctx } : null;
  }

  function releaseSurface(s) {
    if (s && s.canvas) {
      s.canvas.width = 0;
      s.canvas.height = 0;
    }
  }

  // One sakura petal, pointing up: a narrow rounded claw at the bottom
  // (cy + k), the petal widening to soft round shoulders in its upper third and
  // the characteristic cleft at the tip (down to cy - 0.68k), deep enough to
  // read even on small petals. About 0.7 times as wide as it is long.
  function petalPath(ctx, cx, cy, k) {
    ctx.beginPath();
    ctx.moveTo(cx - 0.08 * k, cy + 0.98 * k);
    ctx.bezierCurveTo(cx - 0.27 * k, cy + 0.72 * k, cx - 0.72 * k, cy + 0.2 * k, cx - 0.7 * k, cy - 0.3 * k);
    ctx.bezierCurveTo(cx - 0.68 * k, cy - 0.76 * k, cx - 0.4 * k, cy - 1.01 * k, cx - 0.19 * k, cy - 0.98 * k);
    ctx.quadraticCurveTo(cx - 0.05 * k, cy - 0.95 * k, cx, cy - 0.68 * k);
    ctx.quadraticCurveTo(cx + 0.05 * k, cy - 0.95 * k, cx + 0.19 * k, cy - 0.98 * k);
    ctx.bezierCurveTo(cx + 0.4 * k, cy - 1.01 * k, cx + 0.68 * k, cy - 0.76 * k, cx + 0.7 * k, cy - 0.3 * k);
    ctx.bezierCurveTo(cx + 0.72 * k, cy + 0.2 * k, cx + 0.27 * k, cy + 0.72 * k, cx + 0.08 * k, cy + 0.98 * k);
    ctx.quadraticCurveTo(cx, cy + 1.04 * k, cx - 0.08 * k, cy + 0.98 * k);
    ctx.closePath();
  }

  // Petal sprite: deeper blush at the claw fading to a pale tip, a soft sheen
  // on one shoulder (curvature) and a faint crease from the notch.
  // soft > 0 (near layer): the petal is painted crisp into `scratch`, then
  // averaged into the sprite from a few offsets (a build-time blur of radius
  // `soft` sprite px): a touch of depth of field that keeps the notch.
  function paintPetal(surface, tip, base, soft, scratch) {
    if (!surface) return;
    const out = surface;
    if (soft > 0 && scratch && scratch.canvas.width === surface.canvas.width) surface = scratch;
    else soft = 0;
    const ctx = surface.ctx;
    const S = surface.canvas.width;
    const c = S / 2;
    const k = S * (soft > 0 ? 0.43 : 0.46);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, S, S);

    const g = ctx.createLinearGradient(c, c + k, c, c - k);
    g.addColorStop(0, rgba(base[0], base[1], base[2], 0.96));
    g.addColorStop(0.4, rgba(mix(base[0], tip[0], 0.6), mix(base[1], tip[1], 0.6), mix(base[2], tip[2], 0.6), 0.94));
    g.addColorStop(1, rgba(tip[0], tip[1], tip[2], 0.9));
    petalPath(ctx, c, c, k);
    ctx.fillStyle = g;
    ctx.fill();

    if (S >= 16) {
      ctx.globalCompositeOperation = "source-atop";
      const sheen = ctx.createRadialGradient(c - 0.28 * k, c - 0.3 * k, 0, c - 0.28 * k, c - 0.3 * k, 0.75 * k);
      sheen.addColorStop(0, "rgba(255,255,255,0.42)");
      sheen.addColorStop(1, "rgba(255,255,255,0)");
      ctx.fillStyle = sheen;
      ctx.fillRect(0, 0, S, S);
      // soft deeper rim on the far shoulder
      const rim = ctx.createRadialGradient(c + 0.5 * k, c + 0.1 * k, 0, c + 0.5 * k, c + 0.1 * k, 0.7 * k);
      rim.addColorStop(0, rgba(base[0], mix(base[1], 120, 0.25), mix(base[2], 160, 0.2), 0.22));
      rim.addColorStop(1, rgba(base[0], base[1], base[2], 0));
      ctx.fillStyle = rim;
      ctx.fillRect(0, 0, S, S);
      // crease
      ctx.strokeStyle = rgba(mix(base[0], 200, 0.3), mix(base[1], 90, 0.35), mix(base[2], 130, 0.3), 0.18);
      ctx.lineWidth = Math.max(0.6, S * 0.018);
      ctx.beginPath();
      ctx.moveTo(c, c - 0.62 * k);
      ctx.quadraticCurveTo(c - 0.04 * k, c + 0.05 * k, c, c + 0.7 * k);
      ctx.stroke();
      ctx.globalCompositeOperation = "source-over";
    }

    if (soft > 0) {
      // average 1 + 6 + 8 offset copies ("lighter" sums premultiplied colour)
      const o = out.ctx;
      o.setTransform(1, 0, 0, 1, 0, 0);
      o.globalAlpha = 1;
      o.globalCompositeOperation = "source-over";
      o.clearRect(0, 0, S, S);
      o.globalCompositeOperation = "lighter";
      o.globalAlpha = 1 / 15;
      o.drawImage(surface.canvas, 0, 0);
      for (let j = 0; j < 6; j++) {
        const a = (j * Math.PI) / 3 + 0.3;
        o.drawImage(surface.canvas, Math.cos(a) * soft * 0.5, Math.sin(a) * soft * 0.5);
      }
      for (let j = 0; j < 8; j++) {
        const a = (j * Math.PI) / 4;
        o.drawImage(surface.canvas, Math.cos(a) * soft, Math.sin(a) * soft);
      }
      o.globalAlpha = 1;
      o.globalCompositeOperation = "source-over";
    }
  }

  // Bloom behind the sung word: petal-white core, blush, then the user's hue.
  function paintGlow(surface, p) {
    if (!surface) return;
    const ctx = surface.ctx;
    const S = surface.canvas.width;
    const c = S / 2;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, S, S);
    const g = ctx.createRadialGradient(c, c, 0, c, c, c);
    g.addColorStop(0, "rgba(255,206,224,0.5)");
    g.addColorStop(0.3, rgba(BLUSH[0], mix(BLUSH[1], 150, 0.3), mix(BLUSH[2], 190, 0.3), 0.3));
    g.addColorStop(0.6, rgba(mix(BLUSH[0], p[0], 0.45), mix(BLUSH[1], p[1], 0.45), mix(BLUSH[2], p[2], 0.45), 0.1));
    g.addColorStop(1, rgba(p[0], p[1], p[2], 0));
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, S, S);
  }

  // Hazy spring moon (oborozuki): a pale disc inside a wide soft halo.
  function paintMoon(surface) {
    if (!surface) return;
    const ctx = surface.ctx;
    const S = surface.canvas.width;
    const c = S / 2;
    ctx.clearRect(0, 0, S, S);
    const g = ctx.createRadialGradient(c, c, 0, c, c, c);
    g.addColorStop(0, "rgba(255,250,252,1)");
    g.addColorStop(0.07, "rgba(255,244,248,0.96)");
    g.addColorStop(0.095, "rgba(255,226,238,0.42)");
    g.addColorStop(0.16, "rgba(250,206,228,0.17)");
    g.addColorStop(0.36, "rgba(226,184,226,0.07)");
    g.addColorStop(0.66, "rgba(190,160,220,0.022)");
    g.addColorStop(1, "rgba(190,160,220,0)");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, S, S);
  }

  // Small seeded PRNG for the branch (same tree for the same size).
  function makeRng(seed) {
    let a = seed >>> 0;
    return function next() {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // ----------------------------------------------------
  // BRANCH (pre-rendered once per size)
  // ----------------------------------------------------

  // The branch fades into the night away from its corner: 1 near the top-left
  // corner, falling to 0 at the far edges of the bw x bh layer (an elliptical
  // falloff applied per element, so no full-layer mask pass is needed).
  function branchFade(x, y, bw, bh) {
    const dx = x / bw;
    const dy = y / bh;
    const d = Math.sqrt(dx * dx + dy * dy);
    return d <= 0.62 ? 1 : d >= 1 ? 0 : 1 - (d - 0.62) / 0.38;
  }

  // Draws a gnarled, tapering limb and its twigs inside the bw x bh layer and
  // records blossom clusters (x, y, size) along it.
  function growLimb(ctx, rng, x, y, heading, len, w0, depth, bw, bh, clusters) {
    const segs = Math.max(4, Math.round(len / 14));
    const step = len / segs;
    let px = x;
    let py = y;
    let a = heading;
    let head = heading;
    for (let s = 0; s < segs; s++) {
      const t = s / segs;
      const wd = w0 * (1 - 0.8 * t) + 0.45;
      head += 0.006 * (depth + 1);                          // a little droop
      a += (rng() - 0.5) * 0.32 + (head - a) * 0.22;        // gnarl, pulled back to the heading
      const nx = px + Math.cos(a) * step;
      const ny = py + Math.sin(a) * step;
      if (nx > bw - 10 || ny > bh - 10 || ny < 18) break;   // stay inside the layer
      ctx.globalAlpha = branchFade((px + nx) * 0.5, (py + ny) * 0.5, bw, bh);
      // bark
      ctx.strokeStyle = "rgba(48,27,44,0.96)";
      ctx.lineWidth = wd;
      ctx.beginPath();
      ctx.moveTo(px, py);
      ctx.lineTo(nx, ny);
      ctx.stroke();
      // moonlit upper edge
      if (wd > 1.8) {
        ctx.strokeStyle = "rgba(170,124,158,0.2)";
        ctx.lineWidth = wd * 0.28;
        ctx.beginPath();
        ctx.moveTo(px, py - wd * 0.34);
        ctx.lineTo(nx, ny - wd * 0.34);
        ctx.stroke();
      }
      // side twigs
      if (depth < 2 && s > 1 && s < segs - 2 && rng() < (depth === 0 ? 0.2 : 0.16)) {
        const down = rng() < 0.65;
        const ta = a + (down ? 0.5 + rng() * 0.5 : -(0.35 + rng() * 0.45));
        growLimb(ctx, rng, nx, ny, ta, len * (depth === 0 ? 0.24 + rng() * 0.22 : 0.3 + rng() * 0.25), wd * 0.6, depth + 1, bw, bh, clusters);
      }
      // blossoms along the outer part of every limb
      if (t > 0.3 && rng() < (depth === 0 ? 0.1 : depth === 1 ? 0.2 : 0.28)) clusters.push(nx, ny, 0.55 + rng() * 0.45);
      px = nx;
      py = ny;
    }
    clusters.push(px, py, 0.85 + rng() * 0.45); // every tip blooms
  }

  // One five-petal blossom (radius FLOWER_R CSS px, centred) for stamping onto the branch.
  const FLOWER_R = 12;
  const FLOWER_FILLS = ["rgba(255,240,245,0.9)", "rgba(255,214,228,0.88)", "rgba(255,188,210,0.86)"];

  function paintFlowerSprite(surface, dpr, fill) {
    if (!surface) return;
    const ctx = surface.ctx;
    const S = surface.canvas.width;
    const c = S / 2;
    const r = FLOWER_R * dpr;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, S, S);
    ctx.fillStyle = fill;
    for (let j = 0; j < 5; j++) {
      const a = (j * Math.PI * 2) / 5;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      const d = r * 0.52;
      // petal j points outward along a
      ctx.setTransform(-sa, ca, -ca, -sa, c + ca * d, c + sa * d);
      petalPath(ctx, 0, 0, r * 0.5);
      ctx.fill();
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    // heart + stamens
    ctx.fillStyle = "rgba(214,96,138,0.85)";
    ctx.beginPath();
    ctx.arc(c, c, r * 0.16, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "rgba(255,226,186,0.85)";
    for (let j = 0; j < 6; j++) {
      const a = j * 1.047 + 0.3;
      ctx.beginPath();
      ctx.arc(c + Math.cos(a) * r * 0.3, c + Math.sin(a) * r * 0.3, r * 0.06, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  function stampFlower(ctx, sprites, rng, dpr, x, y, r, open, fade) {
    const rot = rng() * Math.PI * 2;
    const tone = rng();
    const spr = sprites[tone < 0.4 ? 0 : tone < 0.8 ? 1 : 2];
    if (!spr || fade < 0.01) return;
    const sc = (r / FLOWER_R) * (0.9 + 0.1 * open) * dpr;
    const cs = Math.cos(rot) * sc;
    const sn = Math.sin(rot) * sc;
    const half = FLOWER_R * 1.2;
    ctx.globalAlpha = fade;
    ctx.setTransform(cs, sn, -sn, cs, x * dpr, y * dpr);
    ctx.drawImage(spr.canvas, -half, -half, half * 2, half * 2);
  }

  // Paints the branch into a corner layer. Returns the layer box and blossom
  // cluster centres (petal sources) in CSS px.
  function paintBranch(surface, bw, bh, dpr, seed, clusterOut) {
    const ctx = surface.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, surface.canvas.width, surface.canvas.height);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    const rng = makeRng(seed);
    const clusters = [];
    const scale = Math.max(0.65, Math.min(bw / 620, bh / 340));
    // main bough enters from beyond the corner, heading right and slightly down
    growLimb(ctx, rng, -24, bh * 0.14, 0.17 + rng() * 0.06, bw * 1.02, 10 * scale, 0, bw, bh, clusters);
    // a second, thinner limb lower down
    growLimb(ctx, rng, -16, bh * 0.36, 0.36 + rng() * 0.08, bw * 0.5, 5.5 * scale, 1, bw, bh, clusters);

    // blossom clusters: soft glow first, then the flowers (stamped from three
    // pre-rendered blossoms: one drawImage each instead of five petal paths)
    const n = clusters.length / 3;
    ctx.globalCompositeOperation = "lighter";
    for (let i = 0; i < n; i++) {
      const x = clusters[i * 3];
      const y = clusters[i * 3 + 1];
      const r = 26 * clusters[i * 3 + 2] * scale;
      const fade = branchFade(x, y, bw, bh);
      if (fade < 0.01) continue;
      const g = ctx.createRadialGradient(x, y, 0, x, y, r);
      g.addColorStop(0, "rgba(255,190,214,0.16)");
      g.addColorStop(1, "rgba(255,190,214,0)");
      ctx.globalAlpha = fade;
      ctx.fillStyle = g;
      ctx.fillRect(x - r, y - r, r * 2, r * 2);
    }
    ctx.globalCompositeOperation = "source-over";
    const fs = Math.ceil(FLOWER_R * 2.4 * dpr);
    const flowerSprites = [];
    for (let t = 0; t < FLOWER_FILLS.length; t++) {
      const f = createSurface(fs, fs);
      paintFlowerSprite(f, dpr, FLOWER_FILLS[t]);
      flowerSprites.push(f);
    }
    const fr = 6.5 * scale;
    let kept = 0;
    for (let i = 0; i < n; i++) {
      const x = clusters[i * 3];
      const y = clusters[i * 3 + 1];
      const big = clusters[i * 3 + 2];
      const flowers = 2 + Math.floor(rng() * 3 * big);
      for (let f = 0; f < flowers; f++) {
        const ox = (rng() - 0.5) * fr * 3.2 * big;
        let oy = (rng() - 0.5) * fr * 2.4 * big;
        const r = fr * (0.7 + rng() * 0.55);
        if (y + oy - r * 1.1 < 1) oy = 1 + r * 1.1 - y;   // never cut off by the layer's top edge
        const fx = x + ox;
        const fy = y + oy;
        stampFlower(ctx, flowerSprites, rng, dpr, fx, fy, r, 0.85 + rng() * 0.3, branchFade(fx, fy, bw, bh));
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      // a bud or two
      const buds = Math.floor(rng() * 2.4);
      ctx.fillStyle = "rgba(240,140,176,0.8)";
      for (let b = 0; b < buds; b++) {
        const bx = x + (rng() - 0.5) * fr * 4;
        const by = y + (rng() - 0.2) * fr * 3;
        const rot = rng() * 3;
        ctx.globalAlpha = branchFade(bx, by, bw, bh);
        ctx.beginPath();
        ctx.ellipse(bx, by, fr * 0.28, fr * 0.4, rot, 0, Math.PI * 2);
        ctx.fill();
      }
      if (kept < MAX_CLUSTERS && x > 0 && y > 0 && branchFade(x, y, bw, bh) > 0.35) {
        clusterOut[kept * 2] = x;
        clusterOut[kept * 2 + 1] = y;
        kept++;
      }
    }
    for (let t = 0; t < flowerSprites.length; t++) releaseSurface(flowerSprites[t]);
    ctx.globalAlpha = 1;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    return kept;
  }

  // ----------------------------------------------------
  // SCENE
  // ----------------------------------------------------

  class SakuraScene {
    constructor(env) {
      this.env = env;
      this.ctx = env.ctx;
      this.w = 0;
      this.h = 0;
      this.dpr = 1;
      this.mode = env.mode || "desktop";
      this.quality = "high";
      this.enabled = true;
      this.seed = (Math.random() * 4294967296) >>> 0;
      this.branchSeed = 0x5a4b17;

      // Petal pool (struct of arrays, allocated once)
      const N = MAX_PETALS;
      this.state = new Uint8Array(N);
      this.layer = new Uint8Array(N);
      this.tint = new Uint8Array(N);
      this.willRest = new Uint8Array(N);
      this.x = new Float32Array(N);
      this.y = new Float32Array(N);
      this.vx = new Float32Array(N);
      this.vy = new Float32Array(N);
      this.size = new Float32Array(N);
      this.alpha = new Float32Array(N);
      this.spd = new Float32Array(N);
      this.rot = new Float32Array(N);
      this.spin = new Float32Array(N);
      this.flip = new Float32Array(N);
      this.flipF = new Float32Array(N);
      this.wob = new Float32Array(N);
      this.sw = new Float32Array(N);
      this.swF = new Float32Array(N);
      this.swA = new Float32Array(N);
      this.life = new Float32Array(N);     // fade-in 0..1
      this.lifeRate = new Float32Array(N); // 1 / fade-in seconds
      this.grow = new Float32Array(N);     // scale-in 0..1 (released petals bloom out)
      this.fade = new Float32Array(N);     // fade-out multiplier (resting)
      this.restY = new Float32Array(N);
      this.restT = new Float32Array(N);
      this.lazy = new Float32Array(N);     // velocity response time constant (s)
      this.feat = new Float32Array(N);     // > 0: a featured petal (bloom / released), seconds of calm-zone exemption left
      this.hi = 0;                         // highest used slot + 1
      this.ambientCount = 0;
      this.transientCount = 0;
      this.restCount = 0;
      this.ambientTarget = 0;
      this.filled = false;

      // Anchors: 0 = sung word, 1-2 = the two before it
      this.aX = new Float32Array(3);
      this.aY = new Float32Array(3);
      this.aW = new Float32Array(3);
      this.aH = new Float32Array(3);
      this.aS = new Float32Array(3);
      this.aA = new Float32Array(3);
      this.tX = new Float32Array(3);
      this.tY = new Float32Array(3);
      this.tW = new Float32Array(3);
      this.tH = new Float32Array(3);
      this.tS = new Float32Array(3);
      this.tOn = new Uint8Array(3);
      this.lyricY = 0;
      this.lyricH = 50;

      // Audio / dynamics
      this.time = 0;
      this.bass = 0;
      this.beat = 0;
      this.act = 0;
      this.gust = 0;
      this.pendingRelease = 0;
      this.releaseAt = 0;
      this.pendingBloom = 0;
      this.bloomAt = 0;
      this.lastRelease = -10;
      this.lastFlurry = -10;
      this.lastWord = -1;

      // Colours
      this.prim = new Uint8Array(3);
      this.sec = new Uint8Array(3);
      this.tmp = new Uint8Array(3);
      parseColorInto(DEFAULT_PRIMARY, this.prim);
      parseColorInto(DEFAULT_SECONDARY, this.sec);
      this.primRaw = DEFAULT_PRIMARY;
      this.secRaw = DEFAULT_SECONDARY;
      this.colorDirty = true;
      this.lastColorBuild = -10;

      // Sprites: [layer][tint]; each a little larger than its layer's petals (near = soft edge)
      this.spr = [[], [], []];
      this.sprScratch = null;
      this.sprDpr = 0;
      this.glow = createSurface(GLOW_PX, GLOW_PX);
      this.moon = createSurface(MOON_PX, MOON_PX);
      paintMoon(this.moon);

      // Branch layer: painted once per size; a size / mode change fades the old one out,
      // repaints only if the layer size really changed, then fades back in.
      this.branch = null;
      this.branchW = 0;                    // size the bitmap was painted at
      this.branchH = 0;
      this.branchDpr = 0;
      this.branchY = 0;
      this.branchA = 0;                    // visibility 0..1
      this.tbOn = false;                   // wanted layer for the current size + mode
      this.tbW = 0;
      this.tbH = 0;
      this.tbY = 0;
      this.reqW = -1;                      // last wanted size and when it was first wanted (settle)
      this.reqH = -1;
      this.reqAt = 0;
      this.clusters = new Float32Array(MAX_CLUSTERS * 2);
      this.clusterCount = 0;

      if (env.width > 0 && env.height > 0) this.resize(env);
    }

    // ------------------------------------------------
    // HOST API
    // ------------------------------------------------

    resize(env) {
      const w = env.width | 0;
      const h = env.height | 0;
      const dpr = env.dpr > 0 ? env.dpr : 1;
      if (w <= 0 || h <= 0) return;
      const ow = this.w;
      const oh = this.h;
      if (ow > 0 && oh > 0 && (ow !== w || oh !== h)) {
        const sx = w / ow;
        const sy = h / oh;
        for (let i = 0; i < this.hi; i++) {
          if (this.state[i] === STATE_FREE) continue;
          this.x[i] *= sx;
          this.y[i] *= sy;
          this.restY[i] *= sy;
        }
        this.lyricY *= sy;
      }
      this.w = w;
      this.h = h;
      if (dpr !== this.dpr || this.sprDpr === 0) {
        this.dpr = dpr;
        this.buildSprites();
      }
      if (!(this.lyricY > 0)) this.lyricY = h * (this.mode === "desktop" ? 0.6 : 0.5);
      this.applyCounts();
    }

    setColors(primary, secondary) {
      if (primary !== this.primRaw) {
        this.primRaw = primary;
        if (parseColorInto(primary, this.tmp)) {
          const p = this.prim;
          const t = this.tmp;
          if (t[0] !== p[0] || t[1] !== p[1] || t[2] !== p[2]) {
            p[0] = t[0];
            p[1] = t[1];
            p[2] = t[2];
            this.colorDirty = true;
          }
        }
      }
      if (secondary !== this.secRaw) {
        this.secRaw = secondary;
        if (parseColorInto(secondary, this.tmp)) {
          this.sec[0] = this.tmp[0];
          this.sec[1] = this.tmp[1];
          this.sec[2] = this.tmp[2];
        }
      }
    }

    setQuality(q) {
      const next = q === "battery" ? "battery" : "high";
      if (next === this.quality) return;
      this.quality = next;
      this.applyCounts();
    }

    setMode(mode) {
      const next = mode === "everywhere" || mode === "ambient-lock" || mode === "pill" ? mode : "desktop";
      if (next === this.mode) return;
      this.mode = next;
      if (next === "everywhere") {
        // Over the user's apps: resting petals drift on instead of lying on their taskbar
        for (let i = 0; i < this.hi; i++) {
          if (this.state[i] === STATE_REST) this.restT[i] = 0;
          this.willRest[i] = 0;
        }
      }
      this.applyCounts();
    }

    setEnabled(on) {
      this.enabled = !!on;
      if (on) this.gust = 0;
    }

    setAnchors(list) {
      const n = list && list.length ? Math.min(3, list.length) : 0;
      for (let k = 0; k < 3; k++) {
        const a = k < n ? list[k] : null;
        const x = a ? +a.x : NaN;
        const y = a ? +a.y : NaN;
        if (!a || !Number.isFinite(x) || !Number.isFinite(y)) {
          this.tOn[k] = 0;
          continue;
        }
        this.tX[k] = x;
        this.tY[k] = y;
        this.tW[k] = Number.isFinite(+a.w) && +a.w > 0 ? +a.w : 60;
        this.tH[k] = Number.isFinite(+a.h) && +a.h > 0 ? +a.h : 40;
        this.tS[k] = a.strength === undefined || a.strength === null ? 1 : clamp01(+a.strength);
        this.tOn[k] = 1;
      }
    }

    onLine(info) {
      this.lastWord = -1;
      if (this.w <= 0 || this.env.reducedMotion || this.act < 0.3) return;
      let count = this.quality === "battery" ? FLURRY_BATTERY : FLURRY_HIGH;
      if (this.mode === "everywhere") count *= 0.4;
      else if (this.mode === "ambient-lock") count *= 1.25;
      if (info && info.index === 0) count *= 1.3;
      if (info && info.wordCount === 1) {
        // a one-word line opens like a blossom (anchors for it arrive next frame)
        this.pendingBloom = 1;
        this.bloomAt = this.time + 0.25;
      }
      if (this.time - this.lastFlurry < 1.4) count *= 0.4; // fast lines: a sprinkle, not a storm
      this.lastFlurry = this.time;
      count = Math.round(count);
      for (let c = 0; c < count; c++) {
        if (this.transientCount >= MAX_TRANSIENT) break;
        const i = this.alloc();
        if (i < 0) break;
        const r = this.rand();
        const L = r < 0.25 ? 0 : r < 0.68 ? 1 : 2;
        // across the width, a little denser over the lyrics
        const u = this.rand();
        const xc = 0.5 + (u - 0.5) * (0.55 + 0.5 * this.rand());
        this.initPetal(i, L, xc * this.w - this.h * 0.12, -EDGE_M * 0.5 - this.rand() * this.h * 0.2, STATE_TRANSIENT);
        this.spd[i] *= 1.5;                // a gust: passes through quicker than the drift
        this.vy[i] = BASE_FALL * LAYER_SPEED[L] * 2.2;
        this.lazy[i] = 1.1;
        this.life[i] = 1;
      }
    }

    onWord(index) {
      if (index === this.lastWord) return;
      this.lastWord = index;
      if (this.env.reducedMotion || this.act < 0.5 || index < 0) return;
      if (this.time - this.lastRelease < RELEASE_COOLDOWN_S) return;
      const chance = (this.mode === "everywhere" ? 0.18 : 0.32) + 0.25 * this.bass;
      if (this.rand() > chance) return;
      let n = 1;
      if (this.mode !== "everywhere") {
        if (this.rand() < 0.4) n++;
        if (this.quality === "high" && this.rand() < 0.18) n++;
      }
      this.lastRelease = this.time;
      this.pendingRelease = n;
      this.releaseAt = this.time + 0.14; // anchors for the new word arrive next frame
    }

    frame(dtMs, audio, playing) {
      if (!this.enabled || this.w <= 0 || this.h <= 0) return;
      let dt = +dtMs / 1000;
      if (!(dt > 0)) dt = 0;
      else if (dt > MAX_DT) dt = MAX_DT;
      this.time += dt;
      const reduced = !!this.env.reducedMotion;

      if (this.colorDirty && this.time - this.lastColorBuild >= COLOR_REBUILD_S) this.buildTints();
      this.updateBranch(dt);

      this.updateDynamics(dt, audio, !!playing, reduced);
      this.maintain(reduced);
      if (this.pendingRelease > 0 && this.time >= this.releaseAt) this.release();
      if (this.pendingBloom && this.time >= this.bloomAt) this.bloom();
      if (reduced) this.updateStill(dt);
      else this.updatePetals(dt);
      this.updateAnchors(dt, reduced);
      this.draw(reduced);
    }

    destroy() {
      for (let L = 0; L < 3; L++) {
        for (let t = 0; t < this.spr[L].length; t++) releaseSurface(this.spr[L][t]);
        this.spr[L].length = 0;
      }
      releaseSurface(this.sprScratch);
      releaseSurface(this.glow);
      releaseSurface(this.moon);
      releaseSurface(this.branch);
      this.sprScratch = this.glow = this.moon = this.branch = null;
      this.enabled = false;
      this.w = this.h = 0;
    }

    // ------------------------------------------------
    // INTERNALS
    // ------------------------------------------------

    rand() {
      // mulberry32 on a number field (no closure / allocation)
      let a = (this.seed = (this.seed + 0x6d2b79f5) >>> 0);
      a = Math.imul(a ^ (a >>> 15), a | 1);
      a ^= a + Math.imul(a ^ (a >>> 7), a | 61);
      return ((a ^ (a >>> 14)) >>> 0) / 4294967296;
    }

    buildSprites() {
      const dpr = this.dpr;
      for (let L = 0; L < 3; L++) {
        const S = Math.ceil(LAYER_SPRITE[L] * dpr);
        for (let t = 0; t < this.spr[L].length; t++) releaseSurface(this.spr[L][t]);
        this.spr[L].length = 0;
        for (let t = 0; t < 4; t++) this.spr[L].push(createSurface(S, S));
      }
      releaseSurface(this.sprScratch);
      this.sprScratch = createSurface(Math.ceil(LAYER_SPRITE[2] * dpr), Math.ceil(LAYER_SPRITE[2] * dpr));
      this.sprDpr = dpr;
      this.buildTints(true);
    }

    // Tints 0-1 are the fixed white / pale blush; 2-3 lean toward the user's primary.
    buildTints(all) {
      const p = this.prim;
      const b2 = [mix(BLUSH[0], p[0], 0.12), mix(BLUSH[1], p[1], 0.12), mix(BLUSH[2], p[2], 0.12)];
      const b3 = [mix(BLUSH[0], p[0], 0.36), mix(BLUSH[1], p[1], 0.36), mix(BLUSH[2], p[2], 0.36)];
      const tips = [
        PETAL_WHITE,
        [255, 238, 244],
        [mix(b2[0], 255, 0.55), mix(b2[1], 255, 0.55), mix(b2[2], 255, 0.55)],
        [mix(b3[0], 255, 0.5), mix(b3[1], 255, 0.5), mix(b3[2], 255, 0.5)]
      ];
      const bases = [
        [255, 214, 228],
        [255, 186, 208],
        [mix(b2[0], 236, 0.35), mix(b2[1], 128, 0.35), mix(b2[2], 168, 0.35)],
        [mix(b3[0], 230, 0.25), mix(b3[1], 120, 0.25), mix(b3[2], 160, 0.25)]
      ];
      const soft = NEAR_SOFT * this.dpr;
      for (let L = 0; L < 3; L++) {
        for (let t = all ? 0 : 2; t < 4; t++) paintPetal(this.spr[L][t], tips[t], bases[t], L === 2 ? soft : 0, this.sprScratch);
      }
      paintGlow(this.glow, p);
      this.colorDirty = false;
      this.lastColorBuild = this.time;
    }

    // The branch layer wanted for the current size and mode (numbers only, no allocation).
    branchTarget() {
      const w = this.w;
      const h = this.h;
      const mode = this.mode;
      let bw = 0;
      let bh = 0;
      let by = 0;
      if (mode === "ambient-lock") {
        // the faded tip stops well short of the centred clock and its "touch anywhere" hint
        bw = Math.round(Math.min(w * 0.5, 820, w * 0.5 - 190));
        bh = Math.round(Math.min(h * 0.46, 460));
      } else if (mode === "desktop") {
        bw = Math.round(Math.min(w * 0.44, 640));
        bh = Math.round(Math.min(h * 0.4, 340));
        by = Math.round(Math.min(56, h * 0.08)); // clear of the title bar
      }
      // never over the user's apps (Everywhere) and only where there is room for it
      this.tbOn = bw >= 220 && bh >= 110 && h >= 260;
      this.tbW = bw;
      this.tbH = bh;
      this.tbY = by;
    }

    // Fade the branch out when the wanted layer changes, repaint it once the size has
    // settled (only if the size really changed), then fade it back in.
    updateBranch(dt) {
      this.branchTarget();
      let ready = false;
      if (this.tbOn) {
        if (this.tbW !== this.reqW || this.tbH !== this.reqH) {
          this.reqW = this.tbW;
          this.reqH = this.tbH;
          this.reqAt = this.time;
        }
        ready = this.branch !== null && this.tbW === this.branchW && this.tbH === this.branchH &&
          this.dpr === this.branchDpr && this.tbY === this.branchY;
        if (!ready && this.branchA < 0.03 && this.time - this.reqAt >= BRANCH_SETTLE_S) {
          this.buildBranch();
          ready = this.branch !== null;
        }
      }
      const target = ready ? 1 : 0;
      const tau = target > this.branchA ? 0.8 : 0.16;
      const a = this.branchA + (target - this.branchA) * (1 - Math.exp(-dt / tau));
      this.branchA = target === 0 && a < 0.004 ? 0 : a;
    }

    buildBranch() {
      const bw = this.tbW;
      const bh = this.tbH;
      const dpr = this.dpr;
      this.branchY = this.tbY;
      if (this.branch && bw === this.branchW && bh === this.branchH && dpr === this.branchDpr) return; // same bitmap
      if (!this.branch) this.branch = createSurface(bw * dpr, bh * dpr);
      if (!this.branch) return;
      this.branch.canvas.width = Math.round(bw * dpr);
      this.branch.canvas.height = Math.round(bh * dpr);
      this.branchW = bw;
      this.branchH = bh;
      this.branchDpr = dpr;
      this.clusterCount = paintBranch(this.branch, bw, bh, dpr, this.branchSeed, this.clusters);
    }

    applyCounts() {
      if (this.w <= 0 || this.h <= 0) return;
      let n = (this.w * this.h) / AREA_PER_PETAL;
      if (this.quality === "battery") n *= BATTERY_RATIO;
      if (this.mode === "everywhere") n *= EVERYWHERE_RATIO;
      else if (this.mode === "ambient-lock") n *= AMBIENT_LOCK_RATIO;
      this.ambientTarget = Math.max(MIN_AMBIENT, Math.min(MAX_AMBIENT, Math.round(n)));
    }

    alloc() {
      for (let i = 0; i < MAX_PETALS; i++) {
        if (this.state[i] === STATE_FREE) {
          if (i >= this.hi) this.hi = i + 1;
          return i;
        }
      }
      return -1;
    }

    free(i) {
      const s = this.state[i];
      if (s === STATE_DRIFT || s === STATE_REST) this.ambientCount--;
      else if (s === STATE_TRANSIENT) this.transientCount--;
      // STATE_RETIRE petals are counted nowhere
      if (s === STATE_REST) this.restCount--;
      this.state[i] = STATE_FREE;
      while (this.hi > 0 && this.state[this.hi - 1] === STATE_FREE) this.hi--;
    }

    initPetal(i, L, x, y, st) {
      const prev = this.state[i];
      if (prev === STATE_RETIRE) this.state[i] = STATE_FREE;
      if (this.state[i] === STATE_FREE) {
        if (st === STATE_TRANSIENT) this.transientCount++;
        else this.ambientCount++;
      }
      this.state[i] = st;
      this.layer[i] = L;
      this.size[i] = LAYER_SIZE_MIN[L] + (LAYER_SIZE_MAX[L] - LAYER_SIZE_MIN[L]) * this.rand();
      const r = this.rand();
      // far petals stay pale; nearer ones carry more blush and the song's hue
      this.tint[i] = L === 0 ? (r < 0.55 ? 0 : 1) : L === 1 ? (r < 0.26 ? 0 : r < 0.58 ? 1 : r < 0.84 ? 2 : 3) : (r < 0.1 ? 0 : r < 0.42 ? 1 : r < 0.74 ? 2 : 3);
      this.alpha[i] = 0.78 + 0.22 * this.rand();
      this.spd[i] = 0.85 + 0.3 * this.rand();
      this.rot[i] = this.rand() * 6.2832;
      this.spin[i] = (this.rand() - 0.5) * 1.5;
      this.flip[i] = this.rand() * 6.2832;
      this.flipF[i] = (0.8 + 1.7 * this.rand()) * (this.rand() < 0.5 ? -1 : 1) * LAYER_FLIP_RATE[L];
      this.wob[i] = this.rand() * 6.2832;
      this.sw[i] = this.rand() * 6.2832;
      this.swF[i] = 0.55 + 0.9 * this.rand();
      this.swA[i] = 8 + 16 * this.rand();
      const sp = LAYER_SPEED[L] * this.spd[i];
      this.vx[i] = BASE_WIND * sp * 0.7;
      this.vy[i] = BASE_FALL * sp * 0.7;
      this.x[i] = x;
      this.y[i] = y;
      this.life[i] = 0;
      this.lifeRate[i] = 1 / 1.4;
      this.grow[i] = 1;
      this.fade[i] = 1;
      this.lazy[i] = 0.6;
      this.feat[i] = 0;
      this.restT[i] = 0;
      const canRest = st === STATE_DRIFT && L >= 1 && this.mode !== "everywhere";
      this.willRest[i] = canRest && this.rand() < 0.14 ? 1 : 0;
      this.restY[i] = this.h - 3 - this.rand() * Math.max(6, this.h * 0.03);
    }

    // A fresh drifting petal upwind: from a blossom on the branch, the left edge or the top edge.
    spawnUpwind(i) {
      const L = this.pickLayer();
      const r = this.rand();
      if (this.branch && this.branchA > 0.6 && this.clusterCount > 0 && L >= 1 && r < 0.22) {
        const c = Math.floor(this.rand() * this.clusterCount);
        this.initPetal(i, L, this.clusters[c * 2] + (this.rand() - 0.5) * 16, this.branchY + this.clusters[c * 2 + 1] + (this.rand() - 0.5) * 10, STATE_DRIFT);
        this.vx[i] = 0;
        this.vy[i] = 0;
        this.lifeRate[i] = 1 / 2.2;
      } else if (r < 0.52) {
        this.initPetal(i, L, -EDGE_M + this.rand() * 4, this.rand() * this.h * 0.85, STATE_DRIFT);
        this.life[i] = 1;
      } else {
        this.initPetal(i, L, (this.rand() * 1.12 - 0.12) * this.w, -EDGE_M - this.rand() * 40, STATE_DRIFT);
        this.life[i] = 1;
      }
    }

    pickLayer() {
      const r = this.rand();
      return r < LAYER_SHARE[0] ? 0 : r < LAYER_SHARE[0] + LAYER_SHARE[1] ? 1 : 2;
    }

    // Keep the drifting population at its target (fill the sky on start, retire extras gently).
    maintain(reduced) {
      const target = this.ambientTarget;
      if (this.ambientCount < target) {
        // First fill, a big jump (window grew, Ambient Lock) or reduced motion (nothing
        // drifts in from the edges): fade in where they are. Otherwise a few per frame upwind.
        const inPlace = !this.filled || reduced || target - this.ambientCount > 12;
        let budget = inPlace ? target : 3;
        while (this.ambientCount < target && budget-- > 0) {
          const i = this.alloc();
          if (i < 0) break;
          if (inPlace) {
            this.initPetal(i, this.pickLayer(), this.rand() * this.w, this.rand() * this.h, STATE_DRIFT);
            this.lifeRate[i] = 1 / (1 + this.rand() * 1.5);
          } else {
            this.spawnUpwind(i);
          }
        }
        this.filled = true;
      } else if (this.ambientCount > target) {
        for (let i = this.hi - 1; i >= 0 && this.ambientCount > target; i--) {
          if (this.state[i] !== STATE_DRIFT) continue;
          this.state[i] = STATE_RETIRE; // fades out and is not replaced
          this.ambientCount--;
        }
      }
    }

    // 1-3 petals let go from behind the sung word and float up and away.
    release() {
      const n = this.pendingRelease;
      this.pendingRelease = 0;
      if (!this.tOn[0]) return;
      const ax = this.tX[0];
      const ay = this.tY[0];
      const aw = this.tW[0];
      const ah = this.tH[0];
      for (let k = 0; k < n; k++) {
        if (this.transientCount >= MAX_TRANSIENT) return;
        const i = this.alloc();
        if (i < 0) return;
        this.initPetal(i, 1, ax + (this.rand() - 0.5) * aw * 0.8, ay + (this.rand() - 0.3) * ah * 0.4, STATE_TRANSIENT);
        this.tint[i] = this.rand() < 0.5 ? 2 : 3;
        this.size[i] = 11 + this.rand() * 4;
        this.vx[i] = (this.rand() - 0.5) * 36;
        this.vy[i] = -(22 + this.rand() * 26);
        this.lazy[i] = 1.6;
        this.life[i] = 0;
        this.lifeRate[i] = 1 / 0.5;
        this.grow[i] = 0.3;
        this.alpha[i] = 1;
        this.feat[i] = 1.5;
      }
    }

    // Five petals open around a one-word line like a blossom, then the breeze takes them.
    bloom() {
      this.pendingBloom = 0;
      const on = this.tOn[0] === 1;
      const cx = on ? this.tX[0] : this.w * 0.5;
      const cy = on ? this.tY[0] : this.lyricY;
      const r0 = Math.max(26, (on ? Math.max(this.tW[0], this.tH[0]) : 60) * 0.5);
      const base = this.rand() * 6.2832;
      for (let j = 0; j < 5; j++) {
        if (this.transientCount >= MAX_TRANSIENT) return;
        const i = this.alloc();
        if (i < 0) return;
        const ang = base + j * 1.2566;
        const ca = Math.cos(ang);
        const sa = Math.sin(ang);
        this.initPetal(i, 1, cx + ca * r0 * 0.6, cy + sa * r0 * 0.5, STATE_TRANSIENT);
        this.tint[i] = j % 2 === 0 ? 2 : 3;
        this.size[i] = 17 + this.rand() * 2.5;
        this.rot[i] = ang + 1.5708;     // tip points outward
        this.spin[i] = (this.rand() - 0.5) * 0.5;
        this.flip[i] = (this.rand() - 0.5) * 0.4; // face-on first
        this.flipF[i] *= 0.5;
        this.vx[i] = ca * 46;
        this.vy[i] = sa * 38 - 8;
        this.lazy[i] = 1.8;
        this.life[i] = 0;
        this.lifeRate[i] = 1 / 0.35;
        this.grow[i] = 0.3;
        this.alpha[i] = 1.2;            // the featured moment: full strength (clamped to 1 in draw)
        this.feat[i] = 2.2;
      }
    }

    updateDynamics(dt, audio, playing, reduced) {
      const bassRaw = audio ? clamp01(+audio.bass) : 0;
      const beatRaw = audio ? clamp01(+audio.beat) : 0;
      const kA = 1 - Math.exp(-dt / 0.08);
      const kR = 1 - Math.exp(-dt / 0.5);
      this.bass += (bassRaw - this.bass) * (bassRaw > this.bass ? kA : kR);
      const bd = this.beat * Math.exp(-dt / 0.25);
      this.beat = beatRaw > bd ? beatRaw : bd;
      this.act += ((playing ? 1 : 0) - this.act) * (1 - Math.exp(-dt / 1.2));

      // Bass swells the breeze into a gust (slow attack, slower release: no jitter)
      const b = clamp01((this.bass - 0.25) / 0.75);
      let gt = (b * Math.sqrt(b) * 1.5 + 0.15 * this.beat) * this.act;
      if (reduced) gt = 0;
      this.gust += (gt - this.gust) * (1 - Math.exp(-dt / (gt > this.gust ? 0.35 : 1.4)));
    }

    updatePetals(dt) {
      const w = this.w;
      const h = this.h;
      const t = this.time;
      const act = this.act;
      const gust = this.gust;
      const breeze = 0.22 * Math.sin(t * 0.11) + 0.14 * Math.sin(t * 0.27 + 1.3);
      const windMul = (0.4 + 0.6 * act) * (1 + breeze + gust);
      const fallMul = (0.5 + 0.5 * act) * (1 + 0.3 * gust);
      const flutter = (0.45 + 0.55 * act) * (1 + 0.9 * gust);
      const kStop = 1 - Math.exp(-dt / 0.3);
      const xMax = w + EDGE_M;
      const yMax = h + EDGE_M;

      for (let i = 0; i < this.hi; i++) {
        const st = this.state[i];
        if (st === STATE_FREE) continue;

        if (this.life[i] < 1) {
          const lv = this.life[i] + dt * this.lifeRate[i];
          this.life[i] = lv > 1 ? 1 : lv;
        }
        if (this.grow[i] < 1) {
          const gv = this.grow[i] + dt * 1.4;
          this.grow[i] = gv > 1 ? 1 : gv;
        }
        if (this.feat[i] > 0) this.feat[i] -= dt;

        if (st === STATE_REST) {
          // lying still; slide to a stop, settle flat-ish, then fade
          this.vx[i] -= this.vx[i] * kStop;
          this.x[i] += this.vx[i] * dt;
          this.y[i] += (this.restY[i] - this.y[i]) * kStop;
          this.rot[i] += this.spin[i] * dt * 0.05;
          this.flip[i] += (this.swA[i] - this.flip[i]) * kStop; // swA holds the resting tilt
          this.restT[i] -= dt;
          if (this.restT[i] < 0) {
            this.fade[i] -= dt / 2.5;
            if (this.fade[i] <= 0) {
              this.free(i);
              if (this.ambientCount < this.ambientTarget) {
                const j = this.alloc();
                if (j >= 0) this.spawnUpwind(j);
              }
            }
          }
          continue;
        }

        if (st === STATE_RETIRE) {
          // surplus after a quality / mode change: fade out softly while drifting on
          this.fade[i] -= dt / 2.5;
          if (this.fade[i] <= 0) {
            this.free(i);
            continue;
          }
        }

        const sp = LAYER_SPEED[this.layer[i]] * this.spd[i];
        const s = this.sw[i] + this.swF[i] * dt * flutter;
        this.sw[i] = s;
        const swing = Math.sin(s);
        const cs = Math.cos(s);
        const tvx = (BASE_WIND * windMul + swing * this.swA[i]) * sp;
        const tvy = BASE_FALL * fallMul * sp * (0.72 + 0.4 * (cs < 0 ? -cs : cs));
        const k = 1 - Math.exp(-dt / this.lazy[i]);
        this.vx[i] += (tvx - this.vx[i]) * k;
        this.vy[i] += (tvy - this.vy[i]) * k;
        const x = this.x[i] + this.vx[i] * dt;
        const y = this.y[i] + this.vy[i] * dt;
        this.x[i] = x;
        this.y[i] = y;
        this.rot[i] += (this.spin[i] + swing * 0.7) * dt * flutter;
        this.flip[i] += this.flipF[i] * dt * flutter;

        if (st === STATE_DRIFT && this.willRest[i] && y >= this.restY[i] && this.restCount < (this.quality === "battery" ? REST_CAP_BATTERY : REST_CAP_HIGH)) {
          this.state[i] = STATE_REST;
          this.restCount++;
          this.restT[i] = 5 + this.rand() * 5;
          this.fade[i] = 1;
          // settle (eased, no pop) to a tilt that still shows most of the face
          const f = this.flip[i];
          const face = Math.round(f / Math.PI) * Math.PI;
          const off = f - face;
          this.swA[i] = face + (off > 0.9 ? 0.9 : off < -0.9 ? -0.9 : off);
          continue;
        }

        if (x > xMax || y > yMax || x < -EDGE_M * 8) {
          if (st === STATE_DRIFT && this.ambientCount <= this.ambientTarget) {
            this.spawnUpwind(i);
          } else {
            this.free(i);
          }
        }
      }
    }

    // Reduced motion: petals stay put; anything transient fades away.
    updateStill(dt) {
      for (let i = 0; i < this.hi; i++) {
        const st = this.state[i];
        if (st === STATE_FREE) continue;
        if (this.life[i] < 1) {
          const lv = this.life[i] + dt * this.lifeRate[i];
          this.life[i] = lv > 1 ? 1 : lv;
        }
        if (st === STATE_TRANSIENT || st === STATE_RETIRE) {
          this.fade[i] -= dt / 1.5;
          if (this.fade[i] <= 0) this.free(i);
        }
      }
    }

    updateAnchors(dt, reduced) {
      const kGlide = 1 - Math.exp(-dt / 0.16);
      const kFade = 1 - Math.exp(-dt / (reduced ? 0.6 : 0.3));
      for (let k = 0; k < 3; k++) {
        let target = this.tOn[k] ? 1 : 0;
        if (target) {
          if (this.aA[k] < 0.02) {
            // invisible: jump straight to the word, then fade in
            this.aX[k] = this.tX[k];
            this.aY[k] = this.tY[k];
            this.aW[k] = this.tW[k];
            this.aH[k] = this.tH[k];
          } else if (reduced) {
            // no gliding under reduced motion: fade out, move, fade back in
            const dx = this.tX[k] - this.aX[k];
            const dy = this.tY[k] - this.aY[k];
            if (dx * dx + dy * dy > 16) target = 0;
          } else {
            this.aX[k] += (this.tX[k] - this.aX[k]) * kGlide;
            this.aY[k] += (this.tY[k] - this.aY[k]) * kGlide;
            this.aW[k] += (this.tW[k] - this.aW[k]) * kGlide;
            this.aH[k] += (this.tH[k] - this.aH[k]) * kGlide;
          }
          this.aS[k] += (this.tS[k] - this.aS[k]) * kGlide;
        }
        let a = this.aA[k] + (target - this.aA[k]) * kFade;
        if (target === 0 && a < 0.004) a = 0;
        this.aA[k] = a;
      }
      if (this.aA[0] > 0.05) {
        // the lyric line's height on screen (keeps the area behind it calm)
        const kY = 1 - Math.exp(-dt / 0.5);
        this.lyricY += (this.aY[0] - this.lyricY) * kY;
        this.lyricH += (this.aH[0] - this.lyricH) * kY;
      }
    }

    draw(reduced) {
      const ctx = this.ctx;
      const dpr = this.dpr;
      const w = this.w;
      const h = this.h;
      const t = this.time;
      const mode = this.mode;
      const everywhere = mode === "everywhere";
      const ambient = mode === "ambient-lock";
      const act = this.act;

      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalCompositeOperation = "source-over";
      ctx.globalAlpha = 1;
      ctx.clearRect(0, 0, this.env.canvas.width, this.env.canvas.height);

      // 1) Hazy moon (Ambient Lock)
      if (ambient && this.moon) {
        const R = Math.min(w, h) * 0.42;
        ctx.globalCompositeOperation = "lighter";
        ctx.globalAlpha = 0.8;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.drawImage(this.moon.canvas, w * 0.84 - R, h * 0.17 - R, R * 2, R * 2);
        ctx.globalCompositeOperation = "source-over";
      }

      // 2) Branch, swaying a little from its corner
      if (this.branch && this.branchA > 0.004 && !everywhere) {
        let th = 0;
        if (!reduced && this.quality === "high") th = (0.0035 * Math.sin(t * 0.45) + 0.0022 * Math.sin(t * 0.83 + 1)) * (0.5 + 0.5 * act) + 0.007 * this.gust;
        const c = Math.cos(th) * dpr;
        const s = Math.sin(th) * dpr;
        ctx.globalAlpha = (ambient ? 0.85 : 0.6) * this.branchA;
        ctx.setTransform(c, s, -s, c, 0, this.branchY * dpr);
        ctx.drawImage(this.branch.canvas, 0, 0, this.branchW, this.branchH);
      }

      // 3) Blush bloom behind the sung word (and, fainter, the two before it)
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (this.glow) {
        const gain = (everywhere ? 0.16 : ambient ? 0.5 : 0.42) * (0.75 + 0.25 * act);
        const pulse = 1 + 0.1 * this.bass * act;
        ctx.globalCompositeOperation = "lighter";
        for (let k = 0; k < 3; k++) {
          const a = this.aA[k] * this.aS[k] * gain;
          if (a < 0.008) continue;
          const rx = (Math.max(34, this.aW[k] * 0.75) + 16) * pulse;
          const ry = (Math.max(28, this.aH[k] * 0.95) + 12) * pulse;
          ctx.globalAlpha = a > 1 ? 1 : a;
          ctx.drawImage(this.glow.canvas, this.aX[k] - rx, this.aY[k] - ry, rx * 2, ry * 2);
        }
        ctx.globalCompositeOperation = "source-over";
      }

      // 4) Petals, far to near
      const modeAlpha = everywhere ? 0.7 : 1;
      const calmBase = everywhere ? 1.35 : ambient ? 0.85 : 1;
      const cx = w * 0.5;
      const cy = this.lyricY;
      const ihw = 1 / Math.min(w * 0.42, 560);
      const ihh = 1 / Math.max(70, Math.min(220, this.lyricH * 2.4));
      const breathe = reduced ? 1 : 0;
      for (let L = 0; L < 3; L++) {
        const sprites = this.spr[L];
        let calm = LAYER_CALM[L] * calmBase;
        if (calm > 0.9) calm = 0.9;
        const la = LAYER_ALPHA[L] * modeAlpha;
        const fmin = LAYER_FLIP_MIN[L];
        const fspan = 1 - fmin;
        for (let i = 0; i < this.hi; i++) {
          if (this.state[i] === STATE_FREE || this.layer[i] !== L) continue;
          const x = this.x[i];
          const y = this.y[i];
          let a = la * this.alpha[i] * this.life[i] * this.fade[i];
          // calm area behind the lyrics (petals a sung word just let go of are exempt at first:
          // they are the moment, and they sit behind the text anyway)
          const dx = (x - cx) * ihw;
          const dy = (y - cy) * ihh;
          const d2 = dx * dx + dy * dy;
          if (d2 < 1) {
            let c = calm * (1 - d2);
            const fe = this.feat[i];
            if (fe > 0) c *= fe >= 1 ? 0 : 1 - fe;
            a *= 1 - c;
          }
          if (breathe) a *= 0.9 + 0.1 * Math.sin(t * 0.3 + this.wob[i]);
          const f = this.flip[i];
          let fx = Math.cos(f);
          // edge-on petals catch less light; the back face is a touch paler
          a *= fx >= 0 ? 0.6 + 0.4 * fx : 0.56 - 0.26 * fx;
          if (a < 0.01) continue;
          // never thinner than the layer allows (no hairline slivers or dust dashes)
          fx = fx < 0 ? fx * fspan - fmin : fx * fspan + fmin;
          const fy = 0.86 + 0.14 * Math.sin(f * 0.5 + this.wob[i]);
          const r = this.rot[i];
          const cr = Math.cos(r) * dpr;
          const sr = Math.sin(r) * dpr;
          const sz = this.size[i] * this.grow[i];
          ctx.globalAlpha = a > 1 ? 1 : a;
          ctx.setTransform(cr * fx, sr * fx, -sr * fy, cr * fy, x * dpr, y * dpr);
          ctx.drawImage(sprites[this.tint[i]].canvas, -sz * 0.5, -sz * 0.5, sz, sz);
        }
      }

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.globalAlpha = 1;
    }
  }

  // A theme that cannot register (e.g. the id is already taken) must never break the page
  try {
    themes.register({
      id: "sakura",
      name: "Sakura Bloom",
      tagline: "Cherry blossoms drift through a spring night while every sung word blooms in soft blush light.",
      wordClass: "sakura-word",
      anchors: true,
      createScene(env) {
        return new SakuraScene(env);
      }
    });
  } catch (err) {
    if (typeof console !== "undefined") console.warn("Sakura Bloom lyric theme not registered:", err);
  }
})(typeof window !== "undefined" ? window : null);
