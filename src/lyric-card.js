/* ==========================================================================
   LUMEN 4.2 — Lyric card
   LUMEN by Alok Shukla
   --------------------------------------------------------------------------
   Share the lyric line you love. Right-click the current lyric line (or press
   C when no text field has focus) for a small menu: "Copy lyric card" and
   "Save lyric card...". The card is a 1080 x 1350 PNG drawn on an offscreen
   canvas:
     - background: the album artwork, scaled to cover, heavily blurred and
       darkened for contrast (darker for light covers); without artwork a
       deep gradient from the theme colours (manual or Chameleon);
     - the line, large, in balanced lines (at most 5, auto-fit size), in the
       current lyric style's font (Devanagari falls back per glyph to the
       system's Hindi fonts), as the screen shows it (Hinglish when that
       setting is on and window.LumenRomanize is loaded);
     - the song title and artist, then a small LUMEN mark at the bottom.
   The line, song and artwork are frozen when the menu opens, so the card is
   the line you clicked even if the song moves on. Rendering starts at once
   and the menu shows a preview when it is ready.

   No network: artwork arrives as a data: URL (System Media thumbnails) or
   through window.lumen.fetchArtwork (main downloads it), so the canvas is
   never tainted. The bundled LUMEN icon is drawn only if the page may read
   it back; otherwise a vector LUMEN mark is drawn instead.
   main.js (lyric-card-main.js) validates the PNG, then copies or saves it.

   Pure helpers (also loaded by node --test, scripts/test/lyric-card.test.js):
     tokenize, wrapGreedy, balanceLines, fitLyric, ellipsize, displayLine,
     splitFontFamilies, buildFontStack, placeMenuBox, parseHex
   Browser: LumenLyricCard.init(host) - see the renderer's "LUMEN 4.2 — Lyric
   card" block for the host object.
   ========================================================================== */

(function (root) {
  "use strict";

  // ----------------------------------------------------
  // CARD GEOMETRY
  // ----------------------------------------------------
  const CARD_WIDTH = 1080;
  const CARD_HEIGHT = 1350;
  const PAD_X = 96;
  const TEXT_WIDTH = CARD_WIDTH - PAD_X * 2;
  const LYRIC_MAX_LINES = 5;
  const LYRIC_MAX_SIZE = 112;
  const LYRIC_MIN_SIZE = 46;
  const REF_SIZE = 100; // text is measured once at this size and scaled
  const MAX_DATA_URL_CHARS = 12 * 1024 * 1024; // main.js refuses anything larger

  const DEVANAGARI_RE = /[\u0900-\u097F\uA8E0-\uA8FF]/;
  // Ideographs and kana may start a line anywhere (no spaces between words)
  const CJK_CHAR_RE = /[\u2E80-\u2FDF\u3005-\u3007\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF66-\uFF9F]/;
  // ...but closing punctuation never starts one (it sticks to the character before)
  const NO_LINE_START_RE = /^[、。，．・：；？！ー」』）〕］｝〉》】〙〗〟’”…‥ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮヵヶ,.!?:;)\]}]$/;

  const GENERIC_FAMILIES = new Set([
    "serif", "sans-serif", "monospace", "cursive", "fantasy", "system-ui", "ui-serif",
    "ui-sans-serif", "ui-monospace", "ui-rounded", "math", "emoji", "fangsong"
  ]);
  // Hindi glyphs: Windows, macOS, then the Noto / Linux fonts
  const DEVANAGARI_FONTS = ["Nirmala UI", "Kohinoor Devanagari", "Devanagari Sangam MN", "Noto Sans Devanagari", "Mangal", "Lohit Devanagari"];
  // "A good serif" when the lyric style's own font isn't available
  const SERIF_FALLBACK = ["Playfair Display", "Georgia", "Times New Roman", "Noto Serif"];
  const UI_FONTS = "Manrope, \"DM Sans\", \"Segoe UI\", -apple-system, BlinkMacSystemFont, \"Helvetica Neue\", Arial, " +
    "\"Nirmala UI\", \"Kohinoor Devanagari\", \"Noto Sans Devanagari\", sans-serif";
  const MARK_FONTS = "Syne, Manrope, \"Segoe UI\", -apple-system, BlinkMacSystemFont, sans-serif";

  // ----------------------------------------------------
  // PURE TEXT LAYOUT
  // ----------------------------------------------------

  let graphemeSegmenter = null;
  function graphemes(text) {
    const s = String(text);
    if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
      if (!graphemeSegmenter) graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
      return Array.from(graphemeSegmenter.segment(s), (x) => x.segment);
    }
    return Array.from(s);
  }

  // Words of a line as tokens { text, glue }: glue " " = a space before it, "" = none
  // (the first token's glue is ignored). Chinese / Japanese text has no spaces, so each
  // ideograph or kana is its own token and may start a line.
  function tokenize(text) {
    const clean = String(text == null ? "" : text).replace(/\s+/g, " ").trim();
    if (!clean) return [];
    const tokens = [];
    for (const word of clean.split(" ")) {
      if (!CJK_CHAR_RE.test(word)) {
        tokens.push({ text: word, glue: " " });
        continue;
      }
      const pieces = [];
      for (const g of graphemes(word)) {
        const last = pieces[pieces.length - 1];
        const isCjk = CJK_CHAR_RE.test(g);
        if (last !== undefined && (NO_LINE_START_RE.test(g) || (!isCjk && !CJK_CHAR_RE.test(last.slice(-1))))) {
          pieces[pieces.length - 1] = last + g;
        } else {
          pieces.push(g);
        }
      }
      pieces.forEach((piece, i) => tokens.push({ text: piece, glue: i === 0 ? " " : "" }));
    }
    if (tokens.length) tokens[0].glue = "";
    return tokens;
  }

  function joinTokens(tokens, start, end) {
    let s = "";
    for (let i = start; i < end; i++) s += (i === start ? "" : tokens[i].glue) + tokens[i].text;
    return s;
  }

  // Lines as [start, end) token ranges, filling each line as far as it goes.
  // widths[i] = token width, glues[i] = width of the space before token i.
  function wrapGreedy(widths, glues, limit) {
    const lines = [];
    if (!widths.length) return lines;
    let start = 0;
    let width = widths[0];
    for (let i = 1; i < widths.length; i++) {
      const next = width + glues[i] + widths[i];
      if (next > limit + 0.01) {
        lines.push([start, i]);
        start = i;
        width = widths[i];
      } else {
        width = next;
      }
    }
    lines.push([start, widths.length]);
    return lines;
  }

  // Balanced lines (like CSS text-wrap: balance): as few lines as greedy filling needs,
  // then the narrowest width that still gives that many, then (among the splits that fit
  // that width) the one whose lines are most even - no long line over a lonely word.
  function balanceLines(widths, glues, limit) {
    const greedy = wrapGreedy(widths, glues, limit);
    const n = greedy.length;
    if (n <= 1) return greedy;
    let lo = Math.max(...widths);
    let hi = limit;
    if (lo >= hi) return greedy;
    for (let i = 0; i < 30 && hi - lo > 0.25; i++) {
      const mid = (lo + hi) / 2;
      if (wrapGreedy(widths, glues, mid).length <= n) hi = mid;
      else lo = mid;
    }
    const W = hi + 0.01;
    const T = widths.length;
    const pre = [0];
    for (let i = 0; i < T; i++) pre.push(pre[i] + (i > 0 ? glues[i] : 0) + widths[i]);
    const lineWidth = (a, b) => pre[b] - pre[a] - (a > 0 ? glues[a] : 0);
    // cost[k][j]: best sum of squared slack for tokens [0, j) in k lines
    let prev = new Array(T + 1).fill(Infinity);
    prev[0] = 0;
    const from = [];
    for (let k = 1; k <= n; k++) {
      const cur = new Array(T + 1).fill(Infinity);
      const back = new Array(T + 1).fill(-1);
      for (let j = k; j <= T; j++) {
        for (let i = j - 1; i >= k - 1; i--) {
          const w = lineWidth(i, j);
          if (w > W) break;
          if (prev[i] === Infinity) continue;
          const c = prev[i] + (W - w) * (W - w);
          if (c < cur[j]) {
            cur[j] = c;
            back[j] = i;
          }
        }
      }
      from.push(back);
      prev = cur;
    }
    if (prev[T] === Infinity) return wrapGreedy(widths, glues, hi);
    const lines = [];
    let end = T;
    for (let k = n; k >= 1; k--) {
      const start = from[k - 1][end];
      lines.unshift([start, end]);
      end = start;
    }
    return lines;
  }

  // A token wider than the line (a very long word) is split between characters
  function hardBreak(tokens, measure, limit) {
    const out = [];
    for (const token of tokens) {
      if (measure(token.text) <= limit) {
        out.push(token);
        continue;
      }
      let chunk = "";
      let first = true;
      for (const g of graphemes(token.text)) {
        if (chunk && measure(chunk + g) > limit) {
          out.push({ text: chunk, glue: first ? token.glue : "" });
          first = false;
          chunk = g;
        } else {
          chunk += g;
        }
      }
      if (chunk) out.push({ text: chunk, glue: first ? token.glue : "" });
    }
    return out;
  }

  // Largest font size (maxSize down to minSize) whose balanced lines fit maxLines and
  // maxHeight without splitting a word. measure(text) = width at REF_SIZE (100px) in the card's font; widths
  // scale with the size. Too long even at minSize: cut after the last line that fits,
  // ending in "…". -> { fontSize, lines: [string], truncated }
  function fitLyric(text, measure, opts) {
    const o = Object.assign({
      maxWidth: TEXT_WIDTH, maxHeight: 640, maxLines: LYRIC_MAX_LINES,
      maxSize: LYRIC_MAX_SIZE, minSize: LYRIC_MIN_SIZE, lineHeight: 1.12
    }, opts || {});
    const tokens = tokenize(text);
    if (!tokens.length) return { fontSize: o.maxSize, lines: [], truncated: false };
    const cache = new Map();
    const mw = (s) => {
      let w = cache.get(s);
      if (w === undefined) {
        w = Number(measure(s)) || 0;
        cache.set(s, w);
      }
      return w;
    };
    const space = mw(" ");
    // Words stay whole when some size allows it; a word too long even at minSize is split
    // at the largest size that fits (big pieces read better than a tiny line)
    const keepWords = tokens.every((t) => mw(t.text) <= o.maxWidth * REF_SIZE / o.minSize);
    let size = Math.max(o.minSize, o.maxSize);
    for (;;) {
      const limit = o.maxWidth * REF_SIZE / size;
      const wordsFit = !keepWords || tokens.every((t) => mw(t.text) <= limit);
      const toks = hardBreak(tokens, mw, limit);
      const widths = toks.map((t) => mw(t.text));
      const glues = toks.map((t, i) => (i > 0 && t.glue ? space : 0));
      const lines = balanceLines(widths, glues, limit);
      if (wordsFit && lines.length <= o.maxLines && lines.length * size * o.lineHeight <= o.maxHeight) {
        return { fontSize: size, lines: lines.map(([a, b]) => joinTokens(toks, a, b)), truncated: false };
      }
      if (size <= o.minSize) {
        const room = Math.max(1, Math.min(o.maxLines, Math.floor(o.maxHeight / (size * o.lineHeight))));
        const ranges = wrapGreedy(widths, glues, limit).slice(0, room);
        const kept = ranges.map(([a, b]) => joinTokens(toks, a, b));
        // Cut the last line between words where one fits, else between characters
        const [a, b] = ranges[ranges.length - 1];
        let end = b;
        const trimmed = (e) => joinTokens(toks, a, e).replace(/[\s,;:.\-–—]+$/u, "") + "…";
        while (end - a > 1 && mw(trimmed(end)) > limit) end--;
        kept[kept.length - 1] = mw(trimmed(end)) <= limit ? trimmed(end) : ellipsize(trimmed(end), mw, limit, true);
        return { fontSize: size, lines: kept, truncated: true };
      }
      size = Math.max(o.minSize, Math.floor(size * 0.94));
    }
  }

  // One line that fits maxWidth, cut between whole characters and ending in "…".
  // forceEllipsis: the text was already cut (ends in "…" that must stay).
  function ellipsize(text, measure, maxWidth, forceEllipsis) {
    const s = String(text == null ? "" : text);
    if (!forceEllipsis && measure(s) <= maxWidth) return s;
    const base = forceEllipsis && s.endsWith("…") ? s.slice(0, -1) : s;
    const parts = graphemes(base.trimEnd());
    let lo = 0;
    let hi = parts.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (measure(parts.slice(0, mid).join("").trimEnd() + "…") <= maxWidth) lo = mid;
      else hi = mid - 1;
    }
    return parts.slice(0, lo).join("").replace(/[\s,;:.\-–—]+$/u, "") + "…";
  }

  // The text the lyrics view shows for a line: Hinglish when the romanizer is loaded
  // and the Hinglish setting is "latin" / true or "both" ("both" also returns the original)
  function displayLine(text, romanizeMode, romanizer) {
    const raw = String(text == null ? "" : text).replace(/\s+/g, " ").trim();
    const plain = { text: raw, original: "" };
    if (romanizeMode !== "latin" && romanizeMode !== "both" && romanizeMode !== true) return plain;
    // window.LumenRomanize: toLatin() (LUMEN 4.2 Hinglish), romanizeLine() / romanize(), or a function
    const method = romanizer && ["toLatin", "romanizeLine", "romanize"].find((m) => typeof romanizer[m] === "function");
    const fn = method ? (t) => romanizer[method](t) : typeof romanizer === "function" ? romanizer : null;
    if (!fn) return plain;
    try {
      const has = romanizer && typeof romanizer.hasDevanagari === "function" ? romanizer.hasDevanagari(raw) : DEVANAGARI_RE.test(raw);
      if (!has) return plain;
      const result = fn(raw);
      const shown = String(typeof result === "string" ? result : "").replace(/\s+/g, " ").trim();
      if (!shown) return plain;
      return { text: shown, original: romanizeMode === "both" && shown !== raw ? raw : "" };
    } catch {
      return plain;
    }
  }

  function hasDevanagari(text) {
    return DEVANAGARI_RE.test(String(text || ""));
  }

  // "Syne, sans-serif" / "\"DM Sans\", -apple-system" -> ["Syne", "sans-serif"] ...
  function splitFontFamilies(value) {
    return String(value || "")
      .split(",")
      .map((s) => s.trim().replace(/^["']|["']$/g, "").trim())
      .filter(Boolean);
  }

  function quoteFamily(name) {
    if (GENERIC_FAMILIES.has(name.toLowerCase()) || /^[\w-]+$/.test(name)) return name;
    return `"${name.replace(/["\\]/g, "")}"`;
  }

  // Canvas font-family list for the lyric: the style's own families that are really
  // installed / loaded (isAvailable), else a good serif; then the Hindi fonts; then a
  // generic family (the style's own, or serif)
  function buildFontStack(computedFamily, isAvailable) {
    const names = splitFontFamilies(computedFamily);
    const generic = names.find((n) => GENERIC_FAMILIES.has(n.toLowerCase()));
    const own = names.filter((n) => !GENERIC_FAMILIES.has(n.toLowerCase()) && n.length <= 64);
    const usable = own.filter((n) => {
      try {
        return !!isAvailable(n);
      } catch {
        return false;
      }
    });
    const base = usable.length ? usable : SERIF_FALLBACK;
    const tail = usable.length && generic ? generic : "serif";
    const seen = new Set();
    return [...base, ...DEVANAGARI_FONTS, tail]
      .filter((n) => {
        const key = n.toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .map(quoteFamily)
      .join(", ");
  }

  // Where the menu goes: at the pointer (flipped to stay on screen) or centred under
  // the lyric line (above it when there's no room). Always inside an 8px margin.
  function placeMenuBox(anchor, size, viewport) {
    const m = 8;
    const w = Math.min(size.width, Math.max(0, viewport.width - m * 2));
    const h = Math.min(size.height, Math.max(0, viewport.height - m * 2));
    let x;
    let y;
    if (anchor.point) {
      x = anchor.x + w > viewport.width - m ? anchor.x - w : anchor.x;
      y = anchor.y + h > viewport.height - m ? anchor.y - h : anchor.y;
    } else {
      const r = anchor.rect;
      x = r.left + r.width / 2 - w / 2;
      y = r.bottom + 14;
      if (y + h > viewport.height - m) y = r.top - h - 14;
    }
    x = Math.min(Math.max(m, x), viewport.width - w - m);
    y = Math.min(Math.max(m, y), viewport.height - h - m);
    return { x: Math.round(Math.max(m, x)), y: Math.round(Math.max(m, y)) };
  }

  // ----------------------------------------------------
  // COLOUR HELPERS
  // ----------------------------------------------------

  function parseHex(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || "").trim());
    if (!m) return null;
    const n = parseInt(m[1], 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
  }

  function rgba(c, a) {
    return `rgba(${Math.round(c.r)}, ${Math.round(c.g)}, ${Math.round(c.b)}, ${a})`;
  }

  function toHsl(c) {
    const r = c.r / 255;
    const g = c.g / 255;
    const b = c.b / 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const l = (max + min) / 2;
    if (max === min) return { h: 0, s: 0, l };
    const d = max - min;
    const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    let h;
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    return { h: h / 6, s, l };
  }

  function fromHsl(h, s, l) {
    const f = (n) => {
      const k = (n + h * 12) % 12;
      const a = s * Math.min(l, 1 - l);
      return 255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
    };
    return { r: f(0), g: f(8), b: f(4) };
  }

  // The same hue at a chosen lightness (saturation kept, at least `minSat`)
  function shade(c, l, minSat) {
    const hsl = toHsl(c);
    return fromHsl(hsl.h, Math.max(hsl.s, minSat || 0), l);
  }

  // ----------------------------------------------------
  // BROWSER: DRAWING THE CARD
  // ----------------------------------------------------

  const ART_DATA_URL_RE = /^data:image\/(png|jpe?g|webp|gif|bmp);base64,/i;

  function loadImage(src, timeoutMs) {
    return new Promise((resolve) => {
      if (!src || typeof Image === "undefined") {
        resolve(null);
        return;
      }
      const img = new Image();
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => finish(null), timeoutMs || 4000);
      img.onload = () => finish(img.naturalWidth && img.naturalHeight ? img : null);
      img.onerror = () => finish(null);
      img.decoding = "async";
      img.src = src;
    });
  }

  // A file:// image taints the canvas in a browser; Electron's file pages may read it.
  // Probe once on a 1x1 canvas so the real card can always be exported.
  function canReadPixels(img) {
    try {
      const c = document.createElement("canvas");
      c.width = 1;
      c.height = 1;
      const ctx = c.getContext("2d");
      ctx.drawImage(img, 0, 0, 1, 1);
      ctx.getImageData(0, 0, 1, 1);
      return true;
    } catch {
      return false;
    }
  }

  let iconPromise = null;
  function loadIcon() {
    if (!iconPromise) {
      iconPromise = loadImage("assets/icon-256.png", 3000).then((img) => (img && canReadPixels(img) ? img : null));
    }
    return iconPromise;
  }

  async function resolveArt(src, fetchArtwork) {
    if (typeof src !== "string" || !src) return null;
    if (ART_DATA_URL_RE.test(src)) return src;
    if (/^https:\/\//i.test(src) && typeof fetchArtwork === "function") {
      try {
        const data = await fetchArtwork(src);
        return typeof data === "string" && ART_DATA_URL_RE.test(data) ? data : null;
      } catch {
        return null;
      }
    }
    return null; // the bundled art.svg and anything else: the theme gradient
  }

  function withTimeout(promise, ms) {
    return Promise.race([promise, new Promise((resolve) => setTimeout(resolve, ms))]);
  }

  // Ask for the faces the card uses (already loaded when the lyrics view shows them)
  function loadFonts(fonts, sample) {
    if (typeof document === "undefined" || !document.fonts || typeof document.fonts.load !== "function") {
      return Promise.resolve();
    }
    const jobs = fonts.map((f) => document.fonts.load(f, sample || "LUMEN").catch(() => null));
    return withTimeout(Promise.all(jobs), 1500);
  }

  let probeCtx = null;
  // Probed in the weight / style the card uses: another weight may not be loaded yet
  function familyAvailable(name, weight, style) {
    if (!probeCtx) probeCtx = document.createElement("canvas").getContext("2d");
    const sample = "mmmmwwwiiilll LUMEN 0123";
    const face = `${style === "italic" ? "italic " : ""}${weight || 400} 100px`;
    for (const baseFamily of ["monospace", "serif"]) {
      probeCtx.font = `${face} ${baseFamily}`;
      const a = probeCtx.measureText(sample).width;
      probeCtx.font = `${face} ${quoteFamily(name)}, ${baseFamily}`;
      const b = probeCtx.measureText(sample).width;
      if (Math.abs(a - b) > 0.5) return true;
    }
    return false;
  }

  // The lyric style's font as the screen draws it: Reel 3D mixes several faces per
  // line, so its display font (the line's own); every other style sets it on the words
  function captureLyricFont(style) {
    const fallback = { family: SERIF_FALLBACK.map(quoteFamily).join(", ") + ", serif", weight: "700", style: "normal" };
    if (typeof document === "undefined") return fallback;
    const line = document.getElementById("lyricCurrent");
    if (!line) return fallback;
    const el = style !== "reel-3d" && line.firstElementChild ? line.firstElementChild : line;
    const cs = getComputedStyle(el);
    const weight = Math.max(500, Math.min(900, Number(cs.fontWeight) || 700));
    return {
      family: cs.fontFamily || fallback.family,
      weight: String(weight),
      style: cs.fontStyle === "italic" || cs.fontStyle === "oblique" ? "italic" : "normal"
    };
  }

  function fontString(f, size) {
    return `${f.style === "italic" ? "italic " : ""}${f.weight} ${Math.round(size * 10) / 10}px ${f.stack}`;
  }

  function roundRectPath(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }

  // Source crop that covers a w x h box (centred)
  function coverCrop(img, w, h) {
    const iw = img.naturalWidth || img.width;
    const ih = img.naturalHeight || img.height;
    const scale = Math.max(w / iw, h / ih);
    const sw = w / scale;
    const sh = h / scale;
    return { sx: (iw - sw) / 2, sy: (ih - sh) / 2, sw, sh };
  }

  function drawCover(ctx, img, x, y, w, h) {
    const c = coverCrop(img, w, h);
    ctx.drawImage(img, c.sx, c.sy, c.sw, c.sh, x, y, w, h);
  }

  // Mean relative luminance (0..1) and mean colour of the canvas, from a small copy
  function meanTone(canvas) {
    try {
      const s = document.createElement("canvas");
      s.width = 27;
      s.height = 34;
      const sctx = s.getContext("2d", { willReadFrequently: true });
      sctx.drawImage(canvas, 0, 0, s.width, s.height);
      const d = sctx.getImageData(0, 0, s.width, s.height).data;
      let sum = 0;
      let r = 0;
      let g = 0;
      let b = 0;
      for (let i = 0; i < d.length; i += 4) {
        sum += (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) / 255;
        r += d[i];
        g += d[i + 1];
        b += d[i + 2];
      }
      const n = d.length / 4;
      return { lum: sum / n, color: { r: r / n, g: g / n, b: b / n } };
    } catch {
      return { lum: 0.5, color: { r: 6, g: 4, b: 8 } };
    }
  }

  // The veil over the artwork: a deep shade of the cover's own hue (a pale cover turns
  // rich and dark instead of grey), near-black for grey covers
  function veilTint(color) {
    const hsl = toHsl(color);
    if (hsl.s < 0.12) return { r: 6, g: 4, b: 8 };
    return fromHsl(hsl.h, Math.min(0.7, Math.max(0.4, hsl.s)), 0.06);
  }

  function drawArtBackground(ctx, art) {
    const W = CARD_WIDTH;
    const H = CARD_HEIGHT;
    ctx.fillStyle = "#08060a";
    ctx.fillRect(0, 0, W, H);
    const blurOk = "filter" in ctx;
    if (blurOk) {
      // Overscan so the blur never pulls transparent edges in
      ctx.save();
      ctx.filter = "blur(64px) saturate(1.35)";
      drawCover(ctx, art, -200, -200, W + 400, H + 400);
      ctx.restore();
    } else {
      // Older engines: a tiny copy scaled up is a soft blur too
      const t = document.createElement("canvas");
      t.width = 18;
      t.height = 23;
      drawCover(t.getContext("2d"), art, 0, 0, t.width, t.height);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(t, 0, 0, W, H);
    }
    // Light covers get a deeper veil so white text always reads
    const tone = meanTone(ctx.canvas);
    const lum = tone.lum;
    const tint = veilTint(tone.color);
    const veil = Math.max(0.34, Math.min(0.78, 0.3 + (lum - 0.18) * 1.0));
    const g = ctx.createLinearGradient(0, 0, 0, H);
    g.addColorStop(0, rgba(tint, (veil * 0.82).toFixed(3)));
    g.addColorStop(0.45, rgba(tint, veil.toFixed(3)));
    g.addColorStop(1, rgba(tint, Math.min(0.9, veil * 1.22).toFixed(3)));
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);
    return lum;
  }

  function drawGradientBackground(ctx, colors) {
    const W = CARD_WIDTH;
    const H = CARD_HEIGHT;
    const p = colors.primary;
    const s = colors.secondary;
    ctx.fillStyle = rgba(shade(s, 0.06, 0.3), 1);
    ctx.fillRect(0, 0, W, H);
    const glow = (x, y, r, c, a) => {
      const g = ctx.createRadialGradient(x, y, 0, x, y, r);
      g.addColorStop(0, rgba(c, a));
      g.addColorStop(0.5, rgba(c, a * 0.42));
      g.addColorStop(1, rgba(c, 0));
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, W, H);
    };
    glow(W * 0.12, H * 0.08, W * 1.15, shade(p, 0.46, 0.55), 0.85);
    glow(W * 1.02, H * 0.86, W * 1.0, shade(s, 0.4, 0.6), 0.8);
    glow(W * 0.3, H * 1.02, W * 0.75, shade(p, 0.3, 0.5), 0.55);
    const veil = ctx.createLinearGradient(0, 0, 0, H);
    veil.addColorStop(0, "rgba(6, 4, 8, 0.22)");
    veil.addColorStop(0.5, "rgba(6, 4, 8, 0.36)");
    veil.addColorStop(1, "rgba(6, 4, 8, 0.62)");
    ctx.fillStyle = veil;
    ctx.fillRect(0, 0, W, H);
  }

  function drawVignette(ctx) {
    const W = CARD_WIDTH;
    const H = CARD_HEIGHT;
    const v = ctx.createRadialGradient(W / 2, H * 0.46, W * 0.35, W / 2, H * 0.5, W * 0.95);
    v.addColorStop(0, "rgba(0, 0, 0, 0)");
    v.addColorStop(1, "rgba(0, 0, 0, 0.42)");
    ctx.fillStyle = v;
    ctx.fillRect(0, 0, W, H);
  }

  // LUMEN's edge lighting: a soft glow along the card's edges in the theme colours
  function drawEdgeGlow(ctx, colors) {
    const W = CARD_WIDTH;
    const H = CARD_HEIGHT;
    const a = shade(colors.primary, 0.6, 0.7);
    const b = shade(colors.secondary, 0.55, 0.7);
    const g = ctx.createLinearGradient(0, 0, W, H);
    g.addColorStop(0, rgba(a, 0.95));
    g.addColorStop(1, rgba(b, 0.95));
    ctx.save();
    ctx.strokeStyle = g;
    ctx.lineWidth = 8;
    ctx.shadowColor = rgba(a, 0.75);
    ctx.shadowBlur = 60;
    ctx.strokeRect(-2, -2, W + 4, H + 4);
    ctx.shadowBlur = 18;
    ctx.globalAlpha = 0.6;
    ctx.strokeRect(-2, -2, W + 4, H + 4);
    ctx.restore();
  }

  // Fine grain: hides gradient banding in the blur and gives the card some texture
  let noiseTile = null;
  function drawGrain(ctx) {
    try {
      if (!noiseTile) {
        noiseTile = document.createElement("canvas");
        noiseTile.width = 192;
        noiseTile.height = 192;
        const nctx = noiseTile.getContext("2d");
        const img = nctx.createImageData(192, 192);
        for (let i = 0; i < img.data.length; i += 4) {
          const v = 128 + (Math.random() - 0.5) * 90;
          img.data[i] = v;
          img.data[i + 1] = v;
          img.data[i + 2] = v;
          img.data[i + 3] = 255;
        }
        nctx.putImageData(img, 0, 0);
      }
      ctx.save();
      ctx.globalCompositeOperation = "overlay";
      ctx.globalAlpha = 0.07;
      ctx.fillStyle = ctx.createPattern(noiseTile, "repeat");
      ctx.fillRect(0, 0, CARD_WIDTH, CARD_HEIGHT);
      ctx.restore();
    } catch {
      // grain is optional
    }
  }

  // The LUMEN icon (a sun on the horizon above five bars), drawn in vectors when the
  // bundled PNG can't be read back
  function drawVectorMark(ctx, x, y, size) {
    const s = size / 100;
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(s, s);
    roundRectPath(ctx, 0, 0, 100, 100, 23);
    const sky = ctx.createLinearGradient(0, 0, 0, 100);
    sky.addColorStop(0, "#231931");
    sky.addColorStop(0.52, "#3b1a12");
    sky.addColorStop(0.521, "#160b0a");
    sky.addColorStop(1, "#07050a");
    ctx.fillStyle = sky;
    ctx.fill();
    ctx.clip();
    const sun = ctx.createLinearGradient(0, 22, 0, 52);
    sun.addColorStop(0, "#fff0b8");
    sun.addColorStop(0.4, "#ffc659");
    sun.addColorStop(1, "#ff5c12");
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, 100, 52);
    ctx.clip();
    ctx.shadowColor = "rgba(255, 138, 32, 0.8)";
    ctx.shadowBlur = 14;
    ctx.fillStyle = sun;
    ctx.beginPath();
    ctx.arc(50, 52, 30, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    ctx.fillStyle = "#ffd88a";
    ctx.fillRect(8, 51.5, 84, 1.6);
    const bars = [[23, 66, 76], [36, 60, 86], [50, 57, 90], [64, 63, 83], [77, 68, 78]];
    const barFill = ctx.createLinearGradient(0, 57, 0, 90);
    barFill.addColorStop(0, "#ffd88a");
    barFill.addColorStop(1, "#d0420f");
    ctx.fillStyle = barFill;
    for (const [cx, top, bottom] of bars) {
      roundRectPath(ctx, cx - 3.6, top, 7.2, bottom - top, 3.6);
      ctx.fill();
    }
    ctx.restore();
  }

  // Draws the card and resolves its PNG as a data: URL
  async function renderCard(spec, opts) {
    const o = opts || {};
    const W = CARD_WIDTH;
    const H = CARD_HEIGHT;
    const colors = {
      primary: parseHex(spec.primary) || { r: 255, g: 138, b: 32 },
      secondary: parseHex(spec.secondary) || { r: 255, g: 59, b: 0 }
    };
    const fontWeight = (spec.font && spec.font.weight) || "700";
    const fontStyle = (spec.font && spec.font.style) === "italic" ? "italic" : "normal";
    // Web fonts load on first use: ask for the style's faces before testing which exist
    await loadFonts(splitFontFamilies(spec.font && spec.font.family)
      .filter((n) => !GENERIC_FAMILIES.has(n.toLowerCase()) && n.length <= 64)
      .slice(0, 6)
      .map((n) => `${fontStyle === "italic" ? "italic " : ""}${fontWeight} 100px ${quoteFamily(n)}`), spec.text);
    const lyricFont = {
      stack: buildFontStack(spec.font && spec.font.family, (n) => familyAvailable(n, fontWeight, fontStyle)),
      weight: fontWeight,
      style: fontStyle
    };
    const uiFont = (weight) => ({ stack: UI_FONTS, weight: String(weight), style: "normal" });
    const markFont = { stack: MARK_FONTS, weight: "800", style: "normal" };

    const [artSrc, icon] = await Promise.all([
      o.skipArt ? null : resolveArt(spec.art, o.fetchArtwork),
      o.skipIcon ? null : loadIcon()
    ]);
    const art = artSrc ? await loadImage(artSrc, 4000) : null;
    await loadFonts([
      fontString(lyricFont, 100), fontString(uiFont(800), 40), fontString(uiFont(600), 30), fontString(markFont, 28),
      "italic 700 100px \"Playfair Display\""
    ], spec.text + spec.title + spec.artist);

    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d");
    ctx.textBaseline = "alphabetic";
    ctx.textAlign = "left";

    if (art) drawArtBackground(ctx, art);
    else drawGradientBackground(ctx, colors);
    drawVignette(ctx);
    drawEdgeGlow(ctx, colors);

    const accent = shade(colors.primary, 0.66, 0.75);

    // ---- lyric layout ----
    const devanagari = hasDevanagari(spec.text);
    const lineHeight = devanagari ? 1.4 : 1.14;
    ctx.font = fontString(lyricFont, REF_SIZE);
    const measure = (s) => ctx.measureText(s).width;
    const hasOriginal = !!spec.original;
    const quoteH = 96;
    const metaH = art ? 128 : 96;
    const gapLyricMeta = 72;
    const contentTop = 132;
    const contentBottom = H - 214;
    const originalBudget = hasOriginal ? 150 : 0;
    const fit = fitLyric(spec.text, measure, {
      maxWidth: TEXT_WIDTH,
      maxHeight: contentBottom - contentTop - quoteH - gapLyricMeta - metaH - originalBudget,
      lineHeight
    });
    let size = fit.fontSize;
    ctx.font = fontString(lyricFont, size);
    const widest = Math.max(1, ...fit.lines.map((l) => ctx.measureText(l).width));
    if (widest > TEXT_WIDTH) {
      size = size * TEXT_WIDTH / widest; // measuring at 100px is a hair off at other sizes
      ctx.font = fontString(lyricFont, size);
    }
    const lyricLineH = size * lineHeight;
    const lyricH = fit.lines.length * lyricLineH;

    let original = null;
    if (hasOriginal) {
      const oFont = uiFont(600);
      const oSize = Math.max(30, Math.min(44, Math.round(size * 0.42)));
      ctx.font = fontString(oFont, REF_SIZE);
      const ofit = fitLyric(spec.original, (s) => ctx.measureText(s).width, {
        maxWidth: TEXT_WIDTH, maxHeight: originalBudget - 24, maxLines: 2, maxSize: oSize, minSize: 28, lineHeight: 1.4
      });
      original = { font: oFont, size: ofit.fontSize, lines: ofit.lines, lineH: ofit.fontSize * 1.4 };
    }
    const originalH = original ? 28 + original.lines.length * original.lineH : 0;

    const blockH = quoteH + lyricH + originalH + gapLyricMeta + metaH;
    const top = Math.round(contentTop + Math.max(0, (contentBottom - contentTop - blockH) / 2) - 18);

    // ---- opening quote mark ----
    ctx.save();
    ctx.font = "italic 700 150px \"Playfair Display\", Georgia, \"Times New Roman\", serif";
    ctx.fillStyle = rgba(accent, 0.95);
    ctx.shadowColor = rgba(accent, 0.55);
    ctx.shadowBlur = 36;
    ctx.fillText("\u201C", PAD_X - 6, top + 118);
    ctx.restore();

    // ---- the line ----
    let y = top + quoteH;
    const firstBaseline = y + size * (devanagari ? 1.02 : 0.9);
    const textFill = ctx.createLinearGradient(0, y, 0, y + lyricH);
    textFill.addColorStop(0, "#ffffff");
    textFill.addColorStop(1, rgba({ r: 255 - (255 - accent.r) * 0.28, g: 255 - (255 - accent.g) * 0.28, b: 255 - (255 - accent.b) * 0.28 }, 1));
    ctx.font = fontString(lyricFont, size);
    for (const pass of [0, 1]) {
      ctx.save();
      ctx.fillStyle = textFill;
      if (pass === 0) {
        ctx.shadowColor = "rgba(0, 0, 0, 0.45)";
        ctx.shadowBlur = 28;
        ctx.shadowOffsetY = 6;
      } else {
        ctx.shadowColor = rgba(accent, 0.5);
        ctx.shadowBlur = 44;
      }
      fit.lines.forEach((line, i) => ctx.fillText(line, PAD_X, firstBaseline + i * lyricLineH));
      ctx.restore();
    }
    y += lyricH;

    if (original) {
      ctx.save();
      ctx.font = fontString(original.font, original.size);
      ctx.fillStyle = "rgba(255, 244, 230, 0.66)";
      const base = y + 28 + original.size * 1.05;
      original.lines.forEach((line, i) => ctx.fillText(line, PAD_X, base + i * original.lineH));
      ctx.restore();
      y += originalH;
    }

    // ---- song ----
    y += gapLyricMeta;
    let textX = PAD_X;
    if (art) {
      const thumb = 128;
      ctx.save();
      ctx.shadowColor = "rgba(0, 0, 0, 0.5)";
      ctx.shadowBlur = 30;
      ctx.shadowOffsetY = 10;
      roundRectPath(ctx, PAD_X, y, thumb, thumb, 22);
      ctx.fillStyle = "#000";
      ctx.fill();
      ctx.restore();
      ctx.save();
      roundRectPath(ctx, PAD_X, y, thumb, thumb, 22);
      ctx.clip();
      drawCover(ctx, art, PAD_X, y, thumb, thumb);
      ctx.restore();
      ctx.save();
      roundRectPath(ctx, PAD_X + 0.5, y + 0.5, thumb - 1, thumb - 1, 22);
      ctx.strokeStyle = "rgba(255, 255, 255, 0.16)";
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.restore();
      textX = PAD_X + thumb + 32;
    } else {
      ctx.save();
      const bar = ctx.createLinearGradient(0, y, 0, y + metaH);
      bar.addColorStop(0, rgba(accent, 1));
      bar.addColorStop(1, rgba(shade(colors.secondary, 0.55, 0.7), 1));
      ctx.fillStyle = bar;
      ctx.shadowColor = rgba(accent, 0.6);
      ctx.shadowBlur = 16;
      roundRectPath(ctx, PAD_X, y + 6, 6, metaH - 12, 3);
      ctx.fill();
      ctx.restore();
      textX = PAD_X + 34;
    }
    const metaWidth = CARD_WIDTH - PAD_X - textX;
    const titleSize = 42;
    const artistSize = 31;
    const metaMid = y + metaH / 2;
    ctx.save();
    ctx.shadowColor = "rgba(0, 0, 0, 0.4)";
    ctx.shadowBlur = 16;
    ctx.font = fontString(uiFont(800), titleSize);
    ctx.fillStyle = "#ffffff";
    const title = ellipsize(spec.title || "", (s) => ctx.measureText(s).width, metaWidth);
    const artist = spec.artist ? spec.artist : "";
    const titleBase = artist ? metaMid - 6 : metaMid + titleSize * 0.36;
    ctx.fillText(title, textX, titleBase);
    if (artist) {
      ctx.font = fontString(uiFont(600), artistSize);
      ctx.fillStyle = "rgba(255, 240, 226, 0.7)";
      ctx.fillText(ellipsize(artist, (s) => ctx.measureText(s).width, metaWidth), textX, metaMid + artistSize + 8);
    }
    ctx.restore();

    // ---- LUMEN mark ----
    const markSize = 58;
    const markY = H - 96 - markSize;
    ctx.save();
    ctx.shadowColor = "rgba(0, 0, 0, 0.45)";
    ctx.shadowBlur = 18;
    ctx.shadowOffsetY = 4;
    if (icon) ctx.drawImage(icon, PAD_X - 4, markY - 4, markSize + 8, markSize + 8);
    else drawVectorMark(ctx, PAD_X, markY, markSize);
    ctx.restore();
    ctx.save();
    ctx.font = fontString(markFont, 28);
    if ("letterSpacing" in ctx) ctx.letterSpacing = "9px";
    ctx.fillStyle = "rgba(255, 246, 236, 0.92)";
    ctx.fillText("LUMEN", PAD_X + markSize + 24, markY + markSize / 2 + 10);
    ctx.restore();

    drawGrain(ctx);
    return exportPng(canvas);
  }

  function exportPng(canvas) {
    return new Promise((resolve, reject) => {
      try {
        canvas.toBlob((blob) => {
          if (!blob) {
            reject(new Error("The card could not be encoded"));
            return;
          }
          const reader = new FileReader();
          reader.onload = () => {
            const url = String(reader.result || "");
            if (!url.startsWith("data:image/png;base64,") || url.length > MAX_DATA_URL_CHARS) {
              reject(new Error("The card could not be encoded"));
              return;
            }
            resolve({ dataUrl: url, width: canvas.width, height: canvas.height });
          };
          reader.onerror = () => reject(new Error("The card could not be encoded"));
          reader.readAsDataURL(blob);
        }, "image/png");
      } catch (err) {
        reject(err); // SecurityError: a tainted canvas
      }
    });
  }

  // A card that can't be exported (an image tainted the canvas after all) is drawn
  // again without images
  async function renderCardSafe(spec, opts) {
    try {
      return await renderCard(spec, opts);
    } catch (err) {
      if (err && err.name === "SecurityError") {
        return renderCard(spec, Object.assign({}, opts, { skipArt: true, skipIcon: true }));
      }
      throw err;
    }
  }

  // ----------------------------------------------------
  // BROWSER: THE MENU
  // ----------------------------------------------------

  const ICON_COPY = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8.5" y="8.5" width="11" height="11" rx="2.5"/><path d="M15.5 8.5V6.5A2 2 0 0 0 13.5 4.5H6.5A2 2 0 0 0 4.5 6.5V13.5A2 2 0 0 0 6.5 15.5H8.5"/></svg>';
  const ICON_SAVE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4.5V14.5M7.5 10L12 14.5L16.5 10"/><path d="M4.5 15.5V17.5A2 2 0 0 0 6.5 19.5H17.5A2 2 0 0 0 19.5 17.5V15.5"/></svg>';

  let host = null;
  let menu = null;
  let items = [];
  let open = null; // { spec, job, restoreFocus } while the menu is shown
  let busy = false;
  let renderSerial = 0;
  let lastJob = null; // { key, job }: the last card asked for

  function buildMenu() {
    const el = document.createElement("div");
    el.className = "lyric-card-menu";
    el.id = "lyricCardMenu";
    el.setAttribute("role", "menu");
    el.setAttribute("aria-label", "Lyric card");
    el.tabIndex = -1; // a right-click focuses the menu itself (no item pre-selected)
    el.hidden = true;
    // Static markup only; every song / lyric string is set with textContent below
    el.innerHTML =
      '<div class="lcm-head">' +
        '<div class="lcm-thumb is-loading" aria-hidden="true"><img alt="" draggable="false"></div>' +
        '<div class="lcm-head-text">' +
          '<span class="lcm-eyebrow">LYRIC CARD</span>' +
          '<span class="lcm-line"></span>' +
          '<span class="lcm-song"></span>' +
        "</div>" +
      "</div>" +
      `<button type="button" class="lcm-item" role="menuitem" tabindex="-1" data-action="copy">${ICON_COPY}<span class="lcm-label">Copy lyric card</span><kbd>C</kbd></button>` +
      `<button type="button" class="lcm-item" role="menuitem" tabindex="-1" data-action="save">${ICON_SAVE}<span class="lcm-label">Save lyric card…</span><kbd>S</kbd></button>`;
    document.body.appendChild(el);
    items = Array.from(el.querySelectorAll(".lcm-item"));
    items.forEach((item) => {
      item.addEventListener("click", () => runAction(item.dataset.action));
      item.addEventListener("pointermove", () => {
        if (document.activeElement !== item) item.focus({ preventScroll: true });
      });
    });
    // The Everywhere overlay may be click-through: the menu takes the mouse while open
    el.addEventListener("pointerenter", () => host && host.holdPointer && host.holdPointer());
    el.addEventListener("contextmenu", (e) => e.preventDefault());
    return el;
  }

  function isTextField(target) {
    if (!target || target.nodeType !== 1) return false;
    if (target.isContentEditable) return true;
    const tag = target.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  }

  function openMenu(anchor) {
    if (!host) return false;
    if (host.canOpen && !host.canOpen()) return false;
    const snap = host.snapshot();
    if (!snap) {
      if (anchor.keyboard && host.toast) host.toast("No lyric line to share right now");
      return false;
    }
    if (!menu) menu = buildMenu();
    const shown = displayLine(snap.text, snap.romanize, root && root.LumenRomanize);
    if (!shown.text) return false;
    const spec = {
      text: shown.text,
      original: shown.original,
      title: String(snap.title || "").trim(),
      artist: String(snap.artist || "").trim(),
      art: snap.art,
      primary: snap.primary,
      secondary: snap.secondary,
      font: captureLyricFont(snap.style)
    };
    // Take the mouse (and let another overlay close, returning focus) before noting where
    // focus goes back to
    if (host.holdPointer) host.holdPointer();
    const wasOpen = !!open;
    const restoreFocus = wasOpen ? open.restoreFocus : document.activeElement;
    const serial = ++renderSerial;
    // Reopening the menu on the same line reuses the card already drawn (or drawing)
    const key = JSON.stringify(spec);
    if (!lastJob || lastJob.key !== key) {
      const fresh = renderCardSafe(spec, { fetchArtwork: host.fetchArtwork });
      lastJob = { key, job: fresh };
      fresh.catch(() => {
        if (lastJob && lastJob.job === fresh) lastJob = null; // a failed card is drawn again next time
      });
    }
    const job = lastJob.job;
    open = { spec, job, restoreFocus, serial };

    menu.querySelector(".lcm-line").textContent = `\u201C${spec.text}\u201D`;
    menu.querySelector(".lcm-song").textContent = [spec.title, spec.artist].filter(Boolean).join(" · ");
    const thumb = menu.querySelector(".lcm-thumb");
    const img = thumb.querySelector("img");
    thumb.classList.remove("is-ready", "is-error");
    thumb.classList.add("is-loading");
    img.removeAttribute("src");
    job.then((card) => {
      if (!open || open.serial !== serial) return;
      img.src = card.dataUrl;
      thumb.classList.remove("is-loading");
      thumb.classList.add("is-ready");
    }, () => {
      if (!open || open.serial !== serial) return;
      thumb.classList.remove("is-loading");
      thumb.classList.add("is-error");
    });

    menu.hidden = false;
    menu.classList.remove("open");
    const box = menu.getBoundingClientRect();
    let place = anchor;
    if (!anchor.point) {
      const line = document.getElementById("lyricCurrent");
      const rect = line ? line.getBoundingClientRect() : null;
      place = rect && rect.width
        ? { rect }
        : { rect: { left: window.innerWidth / 2, width: 0, top: window.innerHeight / 2, bottom: window.innerHeight / 2 } };
    }
    const pos = placeMenuBox(place, { width: box.width, height: box.height }, { width: window.innerWidth, height: window.innerHeight });
    menu.style.left = `${pos.x}px`;
    menu.style.top = `${pos.y}px`;
    void menu.offsetWidth; // start the entrance from the placed position
    menu.classList.add("open");
    (anchor.point ? menu : items[0]).focus({ preventScroll: true });
    return true;
  }

  function closeMenu(opts) {
    if (!open || !menu) return;
    const restoreFocus = open.restoreFocus;
    open = null;
    menu.classList.remove("open");
    menu.hidden = true;
    if (host && host.releasePointer) host.releasePointer();
    if (!(opts && opts.keepFocus) && restoreFocus && typeof restoreFocus.focus === "function" &&
        restoreFocus !== document.body && document.contains(restoreFocus)) {
      try {
        restoreFocus.focus({ preventScroll: true });
      } catch {
        // focus is best effort
      }
    }
    if (menu.contains(document.activeElement)) document.activeElement.blur();
  }

  async function runAction(action) {
    if (!open || (action !== "copy" && action !== "save")) return;
    const { spec, job } = open;
    closeMenu();
    if (busy) return;
    busy = true;
    try {
      const card = await job;
      if (action === "copy") {
        const res = await host.copy(card.dataUrl);
        host.toast(res && res.ok ? "Lyric card copied" : "Couldn't copy the lyric card");
      } else {
        const res = await host.save(card.dataUrl, spec.title);
        if (res && res.ok) host.toast("Lyric card saved");
        else if (!res || !res.canceled) host.toast("Couldn't save the lyric card");
      }
    } catch (err) {
      console.warn("Lyric card notice:", err && err.message);
      host.toast("Couldn't make the lyric card");
    } finally {
      busy = false;
    }
  }

  // A letter shortcut by its key, or by the physical key on non-Latin layouts (Hindi...)
  function keyIs(e, letter) {
    const key = String(e.key || "");
    if (key.toLowerCase() === letter) return true;
    return e.code === `Key${letter.toUpperCase()}` && !/^[a-z]$/i.test(key);
  }

  function moveFocus(step) {
    const i = items.indexOf(document.activeElement);
    const next = i < 0 ? (step > 0 ? 0 : items.length - 1) : (i + step + items.length) % items.length;
    items[next].focus({ preventScroll: true });
  }

  // Capture phase on window: the renderer's own Esc handler (leave Everywhere / Ambient
  // Lock) must not see an Esc that only closes this menu
  function onKeyDown(e) {
    if (open) {
      const key = e.key;
      if (key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeMenu();
      } else if (key === "ArrowDown" || key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        moveFocus(key === "ArrowDown" ? 1 : -1);
      } else if (key === "Home" || key === "End") {
        e.preventDefault();
        e.stopPropagation();
        items[key === "Home" ? 0 : items.length - 1].focus({ preventScroll: true });
      } else if (key === "Tab") {
        e.preventDefault();
        e.stopPropagation();
        closeMenu();
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey && (keyIs(e, "c") || keyIs(e, "s"))) {
        e.preventDefault();
        e.stopPropagation();
        runAction(keyIs(e, "c") ? "copy" : "save");
      }
      return;
    }
    if (keyIs(e, "c") && !e.ctrlKey && !e.metaKey && !e.altKey && !e.repeat && !e.isComposing &&
        !isTextField(e.target) && !isTextField(document.activeElement)) {
      if (openMenu({ keyboard: true })) {
        e.preventDefault();
        e.stopPropagation();
      }
    }
  }

  function onContextMenu(e) {
    const line = document.getElementById("lyricCurrent");
    if (line && e.target && line.contains(e.target)) {
      e.preventDefault();
      if (!openMenu({ point: true, x: e.clientX, y: e.clientY })) closeMenu();
      return;
    }
    if (open && menu && !menu.contains(e.target)) closeMenu();
  }

  // A click outside closes the menu and is used up by that, like a native menu: it
  // doesn't also seek (a lyric line) or press whatever was under the pointer
  let swallowClickUntil = 0;
  function onPointerDown(e) {
    swallowClickUntil = 0;
    if (open && menu && !menu.contains(e.target)) {
      closeMenu({ keepFocus: true });
      if (e.button === 0) swallowClickUntil = Date.now() + 1000;
    }
  }

  function onClickCapture(e) {
    if (!swallowClickUntil) return;
    const swallow = Date.now() <= swallowClickUntil;
    swallowClickUntil = 0;
    if (swallow) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  function init(hostApi) {
    if (host || typeof document === "undefined") return;
    host = hostApi;
    window.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("contextmenu", onContextMenu);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("click", onClickCapture, true);
    window.addEventListener("blur", () => closeMenu({ keepFocus: true }));
    window.addEventListener("resize", () => closeMenu({ keepFocus: true }));
    // Mode changes (the Dynamic Pill has no lyric card) close the menu
    if (typeof MutationObserver === "function") {
      let lastClass = document.body.className;
      new MutationObserver(() => {
        if (document.body.className === lastClass) return;
        lastClass = document.body.className;
        if (open && document.body.classList.contains("mode-pill")) closeMenu({ keepFocus: true });
      }).observe(document.body, { attributes: true, attributeFilter: ["class"] });
    }
  }

  const LumenLyricCard = {
    init,
    openMenu,
    closeMenu,
    isOpen: () => !!open,
    renderCard: renderCardSafe,
    // pure helpers
    tokenize,
    wrapGreedy,
    balanceLines,
    fitLyric,
    ellipsize,
    displayLine,
    hasDevanagari,
    splitFontFamilies,
    buildFontStack,
    placeMenuBox,
    parseHex,
    CARD_WIDTH,
    CARD_HEIGHT,
    TEXT_WIDTH
  };

  if (root) root.LumenLyricCard = LumenLyricCard;
  if (typeof module !== "undefined" && module.exports) module.exports = LumenLyricCard;
})(typeof window !== "undefined" ? window : null);
