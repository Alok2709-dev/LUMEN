/* ==========================================================================
   LUMEN 4.1 — Lyric Theme host
   LUMEN by Alok Shukla
   --------------------------------------------------------------------------
   Registry and scene host for the lyric themes in src/themes/. A theme is a
   lyric style (settings.lyricStyle = its id) with its own typography (CSS
   scoped to .cinematic-lyrics-engine.style-<id>) and, optionally, an animated
   background scene drawn on the shared #themeSceneCanvas.

   Theme definition, passed to LumenLyricThemes.register():
     {
       id: "sakura",               // [a-z][a-z0-9-]{1,23}; also the style-<id> class
       name: "Sakura Bloom",        // style picker title
       tagline: "Petals drift ...", // style picker subtitle (one sentence)
       wordClass: "sakura-word",    // class on every word span of the current line
       anchors: true,               // scene wants the sung word's box (setAnchors)
       createScene(env) { ... }     // optional; returns a scene object (below)
     }

   Scene object (every method optional except frame):
     frame(dtMs, audio, playing)    // audio = { bass, mid, treble, beat } in 0..1
     resize(env)                    // env.width / env.height / env.dpr changed
     setColors(primaryHex, secondaryHex)
     setQuality("high" | "battery") // battery: fewer particles, no extras
     setAnchors([{ x, y, w, h, strength }]) // CSS px, relative to the canvas
     onLine({ text, index, wordCount }) // a new current line was shown
     onWord(index)                  // the sung word moved to this index
     setEnabled(on)                 // scene shown / hidden
     setMode(mode)                  // "desktop" | "everywhere" | "ambient-lock"
     destroy()

   env passed to createScene / resize (the host owns the canvas size):
     { canvas, ctx, width, height, dpr, reducedMotion, mode }
   ctx is already scaled by dpr: draw in CSS pixels. Clear to transparent:
   in Everywhere mode the window is see-through, over the user's other apps,
   so keep the scene light there. width / height may be 0 at createScene()
   time; build size-dependent state in resize(), which follows as soon as the
   canvas has a size.

   While a theme scene runs, <body> has the class theme-scene-on and the
   attribute data-lyric-theme="<id>".

   Plain browser script (no bundler). Exposes window.LumenLyricThemes.
   ========================================================================== */

(function (root) {
  "use strict";

  const BUILT_IN_STYLES = ["reel-3d", "cinematic", "minimal", "constellation"];
  const ID_RE = /^[a-z][a-z0-9-]{1,23}$/;
  const MAX_DPR = 2;
  const MAX_DT_MS = 100;

  const registry = new Map();

  function register(def) {
    if (!def || typeof def !== "object") throw new TypeError("Lyric theme: definition object required");
    const id = String(def.id || "");
    if (!ID_RE.test(id)) throw new TypeError(`Lyric theme: bad id "${id}"`);
    if (BUILT_IN_STYLES.includes(id)) throw new TypeError(`Lyric theme: "${id}" is a built-in style`);
    if (registry.has(id)) throw new TypeError(`Lyric theme: "${id}" is already registered`);
    const wordClass = String(def.wordClass || `${id}-word`);
    if (!/^[a-z][a-z0-9-]*$/.test(wordClass)) throw new TypeError(`Lyric theme: bad wordClass "${wordClass}"`);
    const theme = Object.freeze({
      id,
      name: String(def.name || id),
      tagline: String(def.tagline || ""),
      wordClass,
      anchors: !!def.anchors,
      createScene: typeof def.createScene === "function" ? def.createScene : null
    });
    registry.set(id, theme);
    return theme;
  }

  function get(id) {
    return registry.get(id) || null;
  }

  function has(id) {
    return registry.has(id);
  }

  function list() {
    return Array.from(registry.values());
  }

  // The current line's word spans. escape() must be the renderer's HTML escaper.
  function wordsHtml(id, words, escape) {
    const theme = registry.get(id);
    if (!theme) return "";
    return words
      .map((w, i) => `<span class="lw ${theme.wordClass}" style="--i:${i}">${escape(w)}</span>`)
      .join(" ");
  }

  function prefersReducedMotion() {
    try {
      return !!(root && root.matchMedia && root.matchMedia("(prefers-reduced-motion: reduce)").matches);
    } catch {
      return false;
    }
  }

  // Calls a scene method, keeping one broken theme from stopping the lyric engine
  function safeCall(host, name, ...args) {
    const scene = host._scene;
    if (!scene || typeof scene[name] !== "function") return undefined;
    try {
      return scene[name](...args);
    } catch (err) {
      host._errors++;
      if (host._errors <= 3) console.warn(`Lyric theme "${host._themeId}" ${name}() failed:`, err);
      if (host._errors >= 20) host._dropScene(); // keeps throwing: stop drawing it
      return undefined;
    }
  }

  class Host {
    constructor(canvas) {
      this.canvas = canvas || null;
      this.ctx = null;
      this._themeId = "";
      this._scene = null;
      this._wanted = false;
      this._enabled = false;
      this._errors = 0;
      this._colors = ["#ff8a20", "#ff3b00"];
      this._quality = "high";
      this._env = { canvas: this.canvas, ctx: null, width: 0, height: 0, dpr: 1, reducedMotion: prefersReducedMotion(), mode: "desktop" };
      this._ro = null;
      this._mq = null;

      if (this.canvas && typeof this.canvas.getContext === "function") {
        this.ctx = this.canvas.getContext("2d");
        this._env.ctx = this.ctx;
      }
      if (this.canvas && typeof ResizeObserver !== "undefined") {
        this._ro = new ResizeObserver(() => this._resize());
        this._ro.observe(this.canvas);
      }
      try {
        if (root && root.matchMedia) {
          this._mq = root.matchMedia("(prefers-reduced-motion: reduce)");
          const onChange = () => {
            this._env.reducedMotion = !!this._mq.matches;
            if (this._scene) safeCall(this, "resize", this._env);
          };
          if (this._mq.addEventListener) this._mq.addEventListener("change", onChange);
        }
      } catch {
        this._mq = null;
      }
    }

    // Shows the scene of theme `id` (or nothing for built-in styles / unknown ids).
    // active=false keeps the theme selected but stops drawing (e.g. Dynamic Pill mode).
    setStyle(id, active) {
      const theme = registry.get(id) || null;
      const nextId = theme ? theme.id : "";
      if (nextId !== this._themeId) {
        this._dropScene();
        this._themeId = nextId;
        this._errors = 0;
      }
      this._wanted = !!theme && !!active;
      if (this._wanted && !this._scene && theme && theme.createScene && this.ctx) {
        this._resize(true);
        try {
          this._scene = theme.createScene(this._env) || null;
        } catch (err) {
          console.warn(`Lyric theme "${theme.id}" could not start:`, err);
          this._scene = null;
        }
        if (this._scene) {
          safeCall(this, "setColors", this._colors[0], this._colors[1]);
          safeCall(this, "setQuality", this._quality);
          if (this._env.width > 0 && this._env.height > 0) safeCall(this, "resize", this._env);
        }
      }
      this._setEnabled(this._wanted && !!this._scene);
      return this.active;
    }

    get active() {
      return this._enabled;
    }

    get themeId() {
      return this._themeId;
    }

    get wantsAnchors() {
      const theme = registry.get(this._themeId);
      return this._enabled && !!theme && theme.anchors;
    }

    frame(dtMs, audio, playing) {
      if (!this._enabled || !this._scene || this._env.width <= 0) return;
      const dt = Math.max(0, Math.min(MAX_DT_MS, Number(dtMs) || 0));
      safeCall(this, "frame", dt, audio || { bass: 0, mid: 0, treble: 0, beat: 0 }, !!playing);
    }

    setColors(primary, secondary) {
      this._colors = [String(primary || this._colors[0]), String(secondary || this._colors[1])];
      safeCall(this, "setColors", this._colors[0], this._colors[1]);
    }

    setMode(mode) {
      const next = ["desktop", "everywhere", "ambient-lock", "pill"].includes(mode) ? mode : "desktop";
      if (next === this._env.mode) return;
      this._env.mode = next;
      safeCall(this, "setMode", next);
    }

    setQuality(quality) {
      this._quality = quality === "battery" ? "battery" : "high";
      safeCall(this, "setQuality", this._quality);
    }

    setAnchors(anchors) {
      if (this.wantsAnchors) safeCall(this, "setAnchors", Array.isArray(anchors) ? anchors : []);
    }

    line(info) {
      if (this._enabled) safeCall(this, "onLine", info || { text: "", index: -1, words: [] });
    }

    word(index) {
      if (this._enabled) safeCall(this, "onWord", Number(index) || 0);
    }

    destroy() {
      this._dropScene();
      if (this._ro) this._ro.disconnect();
      this._ro = null;
    }

    _setEnabled(on) {
      if (on === this._enabled) return;
      this._enabled = on;
      safeCall(this, "setEnabled", on);
      if (!on) this._clear();
      if (typeof document !== "undefined" && document.body) {
        document.body.classList.toggle("theme-scene-on", on);
        // Lets a theme's CSS adjust shared elements without touching other styles:
        // body[data-lyric-theme="<id>"] ...
        if (on) document.body.dataset.lyricTheme = this._themeId;
        else delete document.body.dataset.lyricTheme;
      }
    }

    _dropScene() {
      const scene = this._scene;
      this._setEnabled(false);
      this._scene = null;
      if (scene && typeof scene.destroy === "function") {
        try {
          scene.destroy();
        } catch (err) {
          console.warn("Lyric theme destroy failed:", err);
        }
      }
      this._clear();
    }

    _clear() {
      if (!this.ctx || !this.canvas) return;
      this.ctx.setTransform(1, 0, 0, 1, 0, 0);
      this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
      this.ctx.setTransform(this._env.dpr, 0, 0, this._env.dpr, 0, 0);
    }

    // Size the backing store to the canvas's CSS box (DPR capped at 2)
    _resize(silent) {
      if (!this.canvas) return;
      const w = Math.round(this.canvas.clientWidth || 0);
      const h = Math.round(this.canvas.clientHeight || 0);
      const rawDpr = root && root.devicePixelRatio > 0 ? root.devicePixelRatio : 1;
      const dpr = Math.min(MAX_DPR, rawDpr);
      const env = this._env;
      if (w === env.width && h === env.height && dpr === env.dpr && this.canvas.width === Math.round(w * dpr)) return;
      env.width = w;
      env.height = h;
      env.dpr = dpr;
      if (w > 0 && h > 0) {
        this.canvas.width = Math.round(w * dpr);
        this.canvas.height = Math.round(h * dpr);
        if (this.ctx) this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      }
      if (!silent && this._scene && w > 0 && h > 0) safeCall(this, "resize", env);
    }
  }

  const LumenLyricThemes = { register, get, has, list, wordsHtml, Host, BUILT_IN_STYLES };
  if (root) root.LumenLyricThemes = LumenLyricThemes;
  if (typeof module !== "undefined" && module.exports) module.exports = LumenLyricThemes;
})(typeof window !== "undefined" ? window : null);
