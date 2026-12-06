/* ==========================================================================
   LUMEN by Alok Shukla — Dynamic Pill (v4.1)
   Dynamic-Island-style compact mode docked around the MacBook notch (or
   floating top-center on Windows): mini spinning art, live equalizer bars and
   a single scrolling lyric line that expands on hover into playback + lyric
   sync controls.

   Notched MacBooks (hasNotch): a pure-black island that grows out of the
   hardware notch (measured by mac-notch.js in the main process): art on the
   left wing, EQ on the right wing, nothing inside the camera area, concave
   "ears" where it meets the screen edge, an optional lyric row underneath.
   A new song pops the island open for a moment ("live activity"), and a
   two-finger horizontal swipe skips tracks.

   Public API (window.DynamicPill):
     new DynamicPill(containerEl, callbacks)
       callbacks: { onPlayPause(), onNext(), onPrev(), onOffset(deltaSec),
                    onExit(), onHoverChange(isHovering) }
     setTrack({ title, artist, art, quiet? })      -> void (no-op if unchanged; on the notch a
                                                      new song pops the island open unless quiet
                                                      or it is the first track)
     setPlaying(bool)                              -> void
     setLyric(text, { fallback, stale }?)          -> void (crossfade + marquee;
                                                      fallback = metadata only, no real lyric;
                                                      stale = previous song's line, not shown)
     setOffset(seconds)                            -> void
     setNotch({ hasNotch, notchWidth, notchHeight?, notchX?, menuBarHeight, platform?,
                naturalScroll? }) -> geometry   (naturalScroll: macOS setting, default true)
     announce(ms?)                                 -> bool (briefly show the song; visual only)
     setVinyl(bool)                                -> void
     setVisible(bool)                              -> void
     frame(dtMs, audio, isPlaying)                 -> void (EQ bars, transform only)
     destroy()                                     -> void

   Pure helpers (also on the class, unit-testable in Node):
     DynamicPill.formatOffset(seconds)             -> "+0.5s" | "−0.5s" | "±0.0s"
     DynamicPill.normalizeNotch(info)              -> { hasNotch, notchWidth, notchHeight, menuBarHeight, platform }
     DynamicPill.computeGeometry(info)             -> layout numbers (CSS px)
     DynamicPill.computeEqTargets(audio, tSec, playing, simulate, out?) -> number[5]
     DynamicPill.smoothToward(cur, target, dtMs, attackMs, releaseMs)   -> number
     DynamicPill.marqueeParams(textWidth, slotWidth, gutter)            -> { distance, durationSec } | null

   Plain browser script (no bundler / no ES modules). Everything lives inside
   an IIFE so helper names never collide with renderer.js globals. Styles
   live in pill.css (which also hides the rest of the app in body.mode-pill).
   ========================================================================== */

(function initLumenDynamicPill(root) {
  "use strict";

  // ----------------------------------------------------
  // TUNING CONSTANTS
  // ----------------------------------------------------

  const FALLBACK_ART = "art.svg";

  // Geometry (CSS px). The expanded pill is the widest state; every element is
  // laid out on a fixed 440px "stage" centered in the pill, so the pill shape
  // can grow / shrink around content without the content re-flowing.
  const EXPANDED_WIDTH = 440;
  const ART_SIZE = 72;                 // expanded artwork; collapsed art is a scaled copy (GPU morph)
  const EQ_BARS = 5;
  const EQ_WIDTH = 23;                 // 5 bars x 3px + 4 gaps x 2px
  const EQ_HEIGHT = 16;
  const LYRIC_GUTTER = 10;             // soft fade gutter on each side of a lyric slot
  const FLOAT_WIDTH = 328;             // collapsed capsule without a notch
  const FLOAT_HEIGHT = 36;
  const FLOAT_TOP = 8;
  const FLOAT_ART = 26;
  const NOTCH_WING_MIN = 36;           // black "wings" either side of the physical notch
  const NOTCH_WING_MAX = 46;
  const NOTCH_LYRIC_ROW = 26;          // lyric line hanging under the notch (part of the island)
  const NOTCH_EXPANDED_RADIUS = 28;
  const DEFAULT_NOTCH_WIDTH = 200;
  const DEFAULT_MENU_BAR_HEIGHT = 37;
  const CONTROLS_HEIGHT = 40;

  // Interaction timing
  const HOVER_INTENT_MS = 90;          // ignore pointers that merely skim past the pill
  const COLLAPSE_DELAY_MS = 260;       // forgive brief exits while aiming at a button
  const LINE_OUT_MS = 340;             // must cover the dp-line-out animation in pill.css
  const ANNOUNCE_MS = 2600;            // song change "live activity"
  const ANNOUNCE_MIN_MS = 400;
  const ANNOUNCE_MAX_MS = 10000;

  // Two-finger horizontal swipe (trackpad wheel events) -> next / previous track
  const SWIPE_THRESHOLD_PX = 80;
  const SWIPE_WINDOW_MS = 300;         // the distance must add up within this time
  const SWIPE_COOLDOWN_MS = 600;
  const SWIPE_GESTURE_GAP_MS = 90;     // momentum of the same gesture never skips twice

  // Marquee (ping-pong scroll for lyrics wider than their slot)
  const MARQUEE_SPEED = 46;            // px per second while scrolling
  const MARQUEE_MIN_SCROLL_S = 1.4;
  const MARQUEE_HOLD_FRACTION = 0.18;  // must match the 18% / 82% stops of @keyframes dp-marquee

  // Equalizer smoothing (frame-rate independent exponential smoothing)
  const EQ_ATTACK_MS = 45;
  const EQ_RELEASE_MS = 140;
  const EQ_IDLE = 0.18;                // paused: short flat "dots"
  const EQ_MIN = 0.16;
  const EQ_WRITE_EPSILON = 0.004;      // skip style writes smaller than this
  const SILENCE_MS = 450;              // playing but analyser silent this long -> simulated EQ
  const MAX_FRAME_DT = 100;            // clamp long frames (tab hidden, debugger, ...)

  const EQ_RATES = [5.1, 7.3, 6.2, 8.9, 10.7];
  const EQ_PHASES = [0, 1.7, 3.1, 4.4, 5.6];
  const EQ_GAINS = [1, 1, 1.05, 1.15, 1.3]; // treble energy runs lower than bass in real music
  const ZERO_AUDIO = Object.freeze({ bass: 0, mid: 0, treble: 0, beat: 0 });

  // ----------------------------------------------------
  // PURE HELPERS (no DOM access)
  // ----------------------------------------------------

  function clamp(value, min, max) {
    return value < min ? min : value > max ? max : value;
  }

  function clamp01(value) {
    const n = Number(value);
    return n > 0 ? (n < 1 ? n : 1) : 0;
  }

  function round2(value) {
    return Math.round(value * 100) / 100;
  }

  // Same format as renderer.js formatOffset(): "+0.5s", "−1.0s" (U+2212), "±0.0s"
  function formatOffset(seconds) {
    const n = Math.round((Number(seconds) || 0) * 10) / 10;
    if (n === 0) return "±0.0s";
    return `${n > 0 ? "+" : "−"}${Math.abs(n).toFixed(1)}s`;
  }

  // Accepts the v4.0 shape { hasNotch, notchWidth, menuBarHeight, platform } and the
  // v4.1 one (+ notchHeight, notchX, measured). notchHeight defaults to the menu bar.
  function normalizeNotch(info) {
    const src = info || {};
    const nw = Number(src.notchWidth);
    const mb = Number(src.menuBarHeight);
    const nh = Number(src.notchHeight);
    const hasNotch = !!src.hasNotch;
    const menuBar = Number.isFinite(mb) && mb > 0 ? mb : 0;
    const menuBarHeight = hasNotch ? clamp(menuBar || DEFAULT_MENU_BAR_HEIGHT, 24, 60) : clamp(menuBar, 0, 60);
    return {
      hasNotch,
      notchWidth: clamp(Number.isFinite(nw) && nw > 0 ? nw : DEFAULT_NOTCH_WIDTH, 120, 300),
      notchHeight: hasNotch ? clamp(Number.isFinite(nh) && nh > 0 ? nh : menuBarHeight, 24, 60) : 0,
      menuBarHeight,
      platform: typeof src.platform === "string" ? src.platform : ""
    };
  }

  // All layout numbers for both states, in stage coordinates (x from the left
  // edge of the 440px stage, y from the top of the pill).
  function computeGeometry(info) {
    const n = normalizeNotch(info);
    const ew = EXPANDED_WIDTH;
    const g = {
      hasNotch: n.hasNotch,
      notchWidth: n.notchWidth,
      notchHeight: n.notchHeight,
      menuBarHeight: n.menuBarHeight,
      ew,
      artSize: ART_SIZE
    };

    if (!n.hasNotch) {
      // Floating capsule. Windows: the window already sits at the work-area top.
      // Non-notch macOS: the window is flush with the screen top, so float below the menu bar.
      const cw = FLOAT_WIDTH;
      const ch = FLOAT_HEIGHT;
      const x0 = (ew - cw) / 2;
      const artPad = (ch - FLOAT_ART) / 2;
      g.top = n.platform === "darwin" && n.menuBarHeight > 0 ? Math.round(n.menuBarHeight + 6) : FLOAT_TOP;
      g.cw = cw;
      g.ch = ch;
      g.ct = 18;
      g.radiusCollapsed = ch / 2;
      g.artC = { x: x0 + artPad, y: artPad, s: FLOAT_ART / ART_SIZE };
      g.eqC = { x: x0 + cw - 15 - EQ_WIDTH, y: (ch - EQ_HEIGHT) / 2, s: 1 };
      const textLeft = g.artC.x + FLOAT_ART + 11;
      const textRight = g.eqC.x - 15; // fade gutter ends ~5px before the EQ bars
      g.lyricC = { x: textLeft - LYRIC_GUTTER, y: 0, w: textRight - textLeft + 2 * LYRIC_GUTTER, h: ch, center: false };
      g.eqE = { x: ew - 20 - EQ_WIDTH, y: g.ct + 3, s: 1 };
      g.infoPadRight = EQ_WIDTH + 12; // keep kicker / title clear of the EQ in the corner
      g.eh = g.ct + ART_SIZE + 14 + CONTROLS_HEIGHT + 18;
      g.radiusExpanded = 30;
      // Unused by the capsule (no slim state / ears); kept equal so nothing changes
      g.chSlim = ch;
      g.radiusSlim = g.radiusCollapsed;
      g.ear = 0;
      g.wing = 0;
      g.enterScaleX = 1;
    } else {
      // Notch: a pure-black island exactly as tall as the hardware notch, spanning
      // the notch plus two wings (art left, EQ right, nothing over the camera).
      // With a lyric, the island reaches one lyric row further down.
      const nh = n.notchHeight;
      const wing = clamp(Math.round(nh * 1.1 + 2), NOTCH_WING_MIN, NOTCH_WING_MAX);
      const art = clamp(Math.round(nh * 0.66), 20, 28);
      const cw = n.notchWidth + 2 * wing;
      const x0 = (ew - cw) / 2;
      g.top = 0;
      g.wing = wing;
      g.cw = cw;
      g.chSlim = nh;
      g.ch = nh + NOTCH_LYRIC_ROW;
      g.ct = nh + 8;
      g.radiusSlim = clamp(Math.round(nh * 0.34), 10, 14);   // like the notch's own corners
      g.radiusCollapsed = g.radiusSlim + 4;                     // taller island with a lyric row
      g.radiusExpanded = NOTCH_EXPANDED_RADIUS;
      g.ear = clamp(Math.round(nh / 4), 8, 10);                 // concave fillets at the screen edge
      g.enterScaleX = round2(n.notchWidth / cw);                 // grows out of the notch
      g.artC = { x: x0 + (wing - art) / 2, y: (nh - art) / 2, s: art / ART_SIZE };
      g.eqC = { x: x0 + cw - wing + (wing - EQ_WIDTH) / 2, y: (nh - EQ_HEIGHT) / 2, s: 1 };
      g.lyricC = { x: x0 + 14 - LYRIC_GUTTER, y: nh - 1, w: cw - 28 + 2 * LYRIC_GUTTER, h: NOTCH_LYRIC_ROW - 3, center: true };
      // Expanded: the EQ stays in the top row, right of the notch, above the exit button
      g.eqE = { x: ew - 33 - EQ_WIDTH / 2, y: (nh - EQ_HEIGHT) / 2, s: 1.1 };
      g.infoPadRight = 0;
      g.eh = g.ct + ART_SIZE + 14 + CONTROLS_HEIGHT + 14;
    }

    g.artE = { x: 18, y: g.ct, s: 1 };
    g.info = { x: 18 + ART_SIZE + 16, y: g.ct, w: ew - (18 + ART_SIZE + 16) - 18 };
    g.controlsY = g.ct + ART_SIZE + 14;
    g.ah = g.ct + ART_SIZE + 16; // song announcement: art + title, no controls row
    g.toastCollapsed = g.top + g.ch + 10;
    g.toastSlim = g.top + g.chSlim + 10;
    g.toastAnnounce = g.top + g.ah + 8;
    g.toastExpanded = g.top + g.eh + 8;
    return g;
  }

  // Five EQ bar targets (0..1) from {bass, mid, treble, beat}. `simulate`
  // synthesizes a gentle groove when audio capture is silent/unavailable.
  function computeEqTargets(audio, tSec, playing, simulate, out) {
    const target = out || new Array(EQ_BARS);
    if (!playing) {
      for (let i = 0; i < EQ_BARS; i++) target[i] = EQ_IDLE;
      return target;
    }

    let bass, mid, treble, beat;
    if (simulate) {
      const kick = Math.pow(1 - ((tSec * 2) % 1), 3); // ~120 BPM decaying kick
      bass = 0.3 + 0.5 * kick;
      mid = 0.42 + 0.2 * Math.sin(tSec * 2.3);
      treble = 0.32 + 0.2 * Math.sin(tSec * 5.7 + 1);
      beat = kick * 0.6;
    } else {
      const a = audio || ZERO_AUDIO;
      bass = clamp01(a.bass);
      mid = clamp01(a.mid);
      treble = clamp01(a.treble);
      beat = clamp01(a.beat);
    }

    const bands = [bass, bass * 0.55 + mid * 0.45, mid, mid * 0.45 + treble * 0.55, treble];
    for (let i = 0; i < EQ_BARS; i++) {
      const band = Math.min(1, bands[i] * EQ_GAINS[i]);
      const wobble = 0.5 * Math.sin(tSec * EQ_RATES[i] + EQ_PHASES[i]) +
        0.5 * Math.sin(tSec * EQ_RATES[i] * 1.9 + EQ_PHASES[i] * 2.3);
      const v = 0.14 + 0.66 * Math.pow(band, 1.1) + 0.12 * beat + wobble * (0.1 + 0.2 * band);
      target[i] = clamp(v, EQ_MIN, 1);
    }
    return target;
  }

  // Exponential smoothing that converges identically at 60, 120, 144 or 240Hz
  function smoothToward(current, target, dtMs, attackMs, releaseMs) {
    const tau = target > current ? attackMs : releaseMs;
    const k = 1 - Math.exp(-Math.max(0, dtMs) / Math.max(1, tau));
    return current + (target - current) * k;
  }

  // Ping-pong marquee for a line wider than its slot (slot includes both gutters)
  function marqueeParams(textWidth, slotWidth, gutter) {
    const g = Number.isFinite(gutter) ? gutter : LYRIC_GUTTER;
    const visible = slotWidth - 2 * g;
    const overflow = textWidth - visible;
    if (!(visible > 0) || !(overflow > 1)) return null;
    const scrollSec = Math.max(MARQUEE_MIN_SCROLL_S, overflow / MARQUEE_SPEED);
    return {
      distance: -Math.ceil(overflow),
      durationSec: round2(scrollSec / (1 - 2 * MARQUEE_HOLD_FRACTION))
    };
  }

  // ----------------------------------------------------
  // MARKUP (static; all dynamic text goes through textContent)
  // ----------------------------------------------------

  const ICONS = {
    prev: '<svg viewBox="0 0 24 24" class="dp-ico dp-ico-fill" aria-hidden="true"><path d="M18.2 5.4v13.2a.8.8 0 0 1-1.25.66L8.4 13.1a1.3 1.3 0 0 1 0-2.2l8.55-5.98a.8.8 0 0 1 1.25.48z"/><rect x="5" y="5" width="2.4" height="14" rx="1.2"/></svg>',
    next: '<svg viewBox="0 0 24 24" class="dp-ico dp-ico-fill" aria-hidden="true"><path d="M5.8 5.4v13.2a.8.8 0 0 0 1.25.66l8.55-6.16a1.3 1.3 0 0 0 0-2.2L7.05 4.92a.8.8 0 0 0-1.25.48z"/><rect x="16.6" y="5" width="2.4" height="14" rx="1.2"/></svg>',
    play: '<svg viewBox="0 0 24 24" class="dp-ico dp-ico-fill dp-ico-play" aria-hidden="true"><path d="M8 5.3v13.4a1 1 0 0 0 1.52.85l10.6-6.7a1 1 0 0 0 0-1.7L9.52 4.45A1 1 0 0 0 8 5.3z"/></svg>',
    pause: '<svg viewBox="0 0 24 24" class="dp-ico dp-ico-fill dp-ico-pause" aria-hidden="true"><rect x="6.2" y="5" width="4.2" height="14" rx="1.3"/><rect x="13.6" y="5" width="4.2" height="14" rx="1.3"/></svg>',
    exit: '<svg viewBox="0 0 24 24" class="dp-ico dp-ico-stroke" aria-hidden="true"><rect x="3" y="4" width="18" height="13" rx="2.5"/><path d="M8.5 21h7M12 17v4"/></svg>'
  };

  const TEMPLATE = `
    <div class="dp-glow" aria-hidden="true"></div>
    <div class="dp-shell">
      <div class="dp-stage">
        <div class="dp-tint" aria-hidden="true"></div>
        <div class="dp-art" aria-hidden="true">
          <div class="dp-disc"><img class="dp-art-img" alt="" draggable="false"></div>
        </div>
        <div class="dp-eq" aria-hidden="true">
          <i class="dp-bar"></i><i class="dp-bar"></i><i class="dp-bar"></i><i class="dp-bar"></i><i class="dp-bar"></i>
        </div>
        <div class="dp-lyric dp-lyric-compact" aria-hidden="true"></div>
        <div class="dp-info dp-xonly">
          <div class="dp-kicker"><span class="dp-live"></span><span class="dp-kicker-text">LUMEN · PAUSED</span></div>
          <div class="dp-title"></div>
          <div class="dp-artist"></div>
          <div class="dp-lyric dp-lyric-full"></div>
        </div>
        <div class="dp-controls dp-xonly">
          <div class="dp-sync" role="group" aria-label="Lyrics sync offset">
            <button type="button" class="dp-btn dp-sync-btn" data-action="offset-minus" title="Lyrics later (−0.5s)" aria-label="Lyrics later by half a second">−0.5s</button>
            <span class="dp-sync-val" title="Lyrics sync offset (+ = lyrics earlier)">±0.0s</span>
            <button type="button" class="dp-btn dp-sync-btn" data-action="offset-plus" title="Lyrics earlier (+0.5s)" aria-label="Lyrics earlier by half a second">+0.5s</button>
          </div>
          <div class="dp-transport">
            <button type="button" class="dp-btn dp-round" data-action="prev" title="Previous Track" aria-label="Previous track">${ICONS.prev}</button>
            <button type="button" class="dp-btn dp-round dp-play" data-action="play" title="Play" aria-label="Play">${ICONS.play}${ICONS.pause}</button>
            <button type="button" class="dp-btn dp-round" data-action="next" title="Next Track" aria-label="Next track">${ICONS.next}</button>
          </div>
          <button type="button" class="dp-btn dp-round dp-exit" data-action="exit" title="Exit Dynamic Pill (back to Desktop)" aria-label="Exit Dynamic Pill">${ICONS.exit}</button>
        </div>
      </div>
    </div>`;

  // ----------------------------------------------------
  // DYNAMIC PILL
  // ----------------------------------------------------

  class DynamicPill {
    constructor(containerEl, callbacks) {
      if (!containerEl || typeof document === "undefined") {
        throw new Error("DynamicPill: a container element is required");
      }
      this.container = containerEl;
      this.callbacks = callbacks || {};

      this._visible = true;
      this._destroyed = false;
      this._hovering = false;
      this._kbFocus = false;
      this._expanded = false;
      this._expandTimer = 0;
      this._playing = null;
      this._vinyl = false;
      this._title = null;
      this._artist = null;
      this._artSrc = null;
      this._usingFallbackArt = false;
      this._lyric = "";
      this._lyricFallback = false;   // the "lyric" is only the song title (no lyrics found)
      this._lyricShown = null;
      this._offsetLabel = null;
      this._geometry = null;
      this._geometryKey = "";

      // Song change "live activity"
      this._trackArmed = false;      // the first track from the app never pops the island
      this._announcing = false;
      this._announceTimer = 0;

      // Two-finger swipe
      this._swipeAcc = 0;
      this._swipeStart = 0;
      this._swipeLastAt = -Infinity;
      this._swipeLockUntil = 0;
      this._swipeSpent = false;
      this._naturalScroll = true;    // macOS "Natural scrolling" (display info), on by default

      // EQ state
      this._time = 0;
      this._silentMs = 0;
      this._targets = new Array(EQ_BARS).fill(EQ_IDLE);
      this._levels = new Array(EQ_BARS).fill(EQ_IDLE);
      this._written = new Array(EQ_BARS).fill(-1);

      this._build();
      this._bindEvents();

      this.setNotch(null);
      this.setOffset(0);
      this.setPlaying(false);
      this.setTrack({ title: "LUMEN", artist: "by Alok Shukla", art: FALLBACK_ART });
      this._trackArmed = false; // the placeholder above is not "a track"
      this.setLyric("");
    }

    // ---------- construction ----------

    _build() {
      const rootEl = document.createElement("div");
      rootEl.id = "dynamicPill";
      rootEl.className = "dynamic-pill";
      rootEl.setAttribute("role", "region");
      rootEl.setAttribute("aria-label", "LUMEN Dynamic Pill (now playing)");
      rootEl.setAttribute("aria-expanded", "false");
      rootEl.tabIndex = 0;
      rootEl.innerHTML = TEMPLATE;

      const q = (sel) => rootEl.querySelector(sel);
      this.root = rootEl;
      this.el = {
        stage: q(".dp-stage"),
        disc: q(".dp-disc"),
        artImg: q(".dp-art-img"),
        title: q(".dp-title"),
        artist: q(".dp-artist"),
        kicker: q(".dp-kicker-text"),
        syncVal: q(".dp-sync-val"),
        play: q(".dp-play")
      };
      this._bars = Array.prototype.slice.call(rootEl.querySelectorAll(".dp-bar"));
      this._slots = [
        { el: q(".dp-lyric-compact"), current: null, leaving: null, timer: 0, center: false },
        { el: q(".dp-lyric-full"), current: null, leaving: null, timer: 0, center: false }
      ];

      this.container.appendChild(rootEl);
    }

    _bindEvents() {
      const img = this.el.artImg;

      this._onArtError = () => {
        // Broken / expired artwork URL: fall back to the bundled LUMEN art once
        if (this._usingFallbackArt) return;
        this._usingFallbackArt = true;
        img.src = FALLBACK_ART;
      };
      this._onArtLoad = () => this._popArt();

      this._onPointerEnter = () => {
        // While a song announcement grows the island, Chromium can report a pointer
        // that is merely resting there as "entering". Only real movement counts then
        // (pointermove below), so the announcement never makes the window clickable.
        if (this._announcing) return;
        this._setHover(true);
      };
      this._onPointerLeave = () => this._setHover(false);
      // After a window blur the pointer may still be on the pill: the next move re-arms hover
      this._onPointerMove = () => { if (!this._hovering) this._setHover(true); };
      this._onWindowBlur = () => this._setHover(false);
      this._onWheel = (e) => this._handleWheel(e);

      this._onFocusIn = (e) => {
        if (isFocusVisible(e.target)) {
          this._kbFocus = true;
          this._scheduleExpand();
        }
      };
      this._onFocusOut = (e) => {
        if (!e.relatedTarget || !this.root.contains(e.relatedTarget)) {
          this._kbFocus = false;
          this._scheduleExpand();
        }
      };

      this._onClick = (e) => {
        const btn = e.target && e.target.closest ? e.target.closest("button[data-action]") : null;
        if (!btn || !this.root.contains(btn)) return;
        e.preventDefault();
        switch (btn.dataset.action) {
          case "play": this._fire("onPlayPause"); break;
          case "prev": this._fire("onPrev"); break;
          case "next": this._fire("onNext"); break;
          case "offset-minus": this._fire("onOffset", -0.5); break;
          case "offset-plus": this._fire("onOffset", 0.5); break;
          case "exit": this._fire("onExit"); break;
          default: break;
        }
      };

      this._onFontsLoaded = () => this._refitAll();

      img.addEventListener("error", this._onArtError);
      img.addEventListener("load", this._onArtLoad);
      this.root.addEventListener("pointerenter", this._onPointerEnter);
      this.root.addEventListener("pointerleave", this._onPointerLeave);
      this.root.addEventListener("pointermove", this._onPointerMove);
      this.root.addEventListener("focusin", this._onFocusIn);
      this.root.addEventListener("focusout", this._onFocusOut);
      this.root.addEventListener("click", this._onClick);
      this.root.addEventListener("wheel", this._onWheel, { passive: true });
      window.addEventListener("blur", this._onWindowBlur);
      if (document.fonts && document.fonts.addEventListener) {
        document.fonts.addEventListener("loadingdone", this._onFontsLoaded);
      }
    }

    _fire(name, arg) {
      const fn = this.callbacks && this.callbacks[name];
      if (typeof fn !== "function") return;
      try {
        fn(arg);
      } catch (err) {
        console.warn(`DynamicPill: ${name} callback failed:`, err);
      }
    }

    // ---------- hover / focus / expansion ----------

    _setHover(on) {
      if (this._destroyed) return;
      const next = !!on && this._visible;
      if (next === this._hovering) return;
      this._hovering = next;
      this.root.classList.toggle("is-hovering", next);
      this._fire("onHoverChange", next);
      this._scheduleExpand();
    }

    _scheduleExpand() {
      clearTimeout(this._expandTimer);
      this._expandTimer = 0;
      const want = this._visible && (this._hovering || this._kbFocus);
      if (want === this._expanded) return;
      if (want && this._kbFocus) {
        // Keyboard: expand synchronously so the very next Tab can reach the controls
        this._applyExpanded(true);
        return;
      }
      const delay = want ? HOVER_INTENT_MS : COLLAPSE_DELAY_MS;
      this._expandTimer = setTimeout(() => {
        this._expandTimer = 0;
        this._applyExpanded(want);
      }, delay);
    }

    _applyExpanded(on) {
      if (this._destroyed || on === this._expanded) return;
      this._expanded = on;
      this.root.classList.toggle("is-expanded", on);
      this.root.setAttribute("aria-expanded", on ? "true" : "false");
      // Collapsing after a hover also ends a song announcement (the user has seen it)
      if (!on && this._announcing) this._endAnnounce();
      this._updateToastAnchor();
    }

    _updateToastAnchor() {
      const g = this._geometry;
      if (!g || !this.container.style) return;
      // The app's .toast-pill is restyled by pill.css to sit just under the pill
      let top = g.toastCollapsed;
      if (this._expanded) top = g.toastExpanded;
      else if (this._announcing) top = g.toastAnnounce;
      else if (g.hasNotch && !this._hasRealLyric()) top = g.toastSlim;
      this.container.style.setProperty("--dp-toast-top", `${top}px`);
    }

    // ---------- notch island: lyric row, song announcement, swipe ----------

    _hasRealLyric() {
      return !!this._lyric && !this._lyricFallback;
    }

    // Notch layout: the island reaches one lyric row below the notch only when
    // there is a real lyric; otherwise it stays as slim as the notch itself.
    _syncLyricRow() {
      if (this._destroyed) return;
      this.root.classList.toggle("has-lyric", this._hasRealLyric());
      this._updateToastAnchor();
    }

    announce(ms) {
      if (this._destroyed || !this._visible) return false;
      const n = Number(ms);
      const duration = clamp(Number.isFinite(n) && n > 0 ? n : ANNOUNCE_MS, ANNOUNCE_MIN_MS, ANNOUNCE_MAX_MS);
      clearTimeout(this._announceTimer);
      this._announceTimer = setTimeout(() => this._endAnnounce(), duration);
      if (!this._announcing) {
        // Visual only: never touches hover state or onHoverChange, so the window
        // stays click-through unless the user really moves onto the island
        this._announcing = true;
        this.root.classList.add("is-announcing");
        this._updateToastAnchor();
      }
      return true;
    }

    _endAnnounce() {
      clearTimeout(this._announceTimer);
      this._announceTimer = 0;
      if (!this._announcing) return;
      // The user moved onto the island meanwhile: hand over to the hover expansion
      // directly instead of collapsing and re-growing a moment later
      if ((this._hovering || this._kbFocus) && this._visible && !this._expanded) {
        clearTimeout(this._expandTimer);
        this._expandTimer = 0;
        this._expanded = true;
        this.root.classList.add("is-expanded");
        this.root.setAttribute("aria-expanded", "true");
      }
      this._announcing = false;
      this.root.classList.remove("is-announcing");
      this._updateToastAnchor();
    }

    _handleWheel(e) {
      const g = this._geometry;
      if (this._destroyed || !this._visible || !g || !g.hasNotch || !e) return;
      const now = typeof e.timeStamp === "number" && e.timeStamp > 0 ? e.timeStamp : performance.now();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
      const dx = (Number(e.deltaX) || 0) * unit;
      const dy = (Number(e.deltaY) || 0) * unit;
      const gap = now - this._swipeLastAt;
      this._swipeLastAt = now;
      if (Math.abs(dx) <= Math.abs(dy)) return; // vertical scrolling does nothing
      if (now < this._swipeLockUntil) return;    // cooldown after a skip
      if (this._swipeSpent) {
        // macOS keeps sending momentum events after the fingers lift: the rest of
        // the same gesture never skips a second track
        if (gap < SWIPE_GESTURE_GAP_MS) return;
        this._swipeSpent = false;
      }
      if (now - this._swipeStart > SWIPE_WINDOW_MS || (this._swipeAcc !== 0 && Math.sign(dx) !== Math.sign(this._swipeAcc))) {
        this._swipeStart = now;
        this._swipeAcc = 0;
      }
      this._swipeAcc += dx;
      if (Math.abs(this._swipeAcc) < SWIPE_THRESHOLD_PX) return;

      // Chromium's wheel deltas follow the scroll direction, which macOS has already
      // flipped for "Natural scrolling". With it on (the default), deltaX > 0 means the
      // two fingers moved left; with it off, they moved right. Swipe left -> next track,
      // like flicking through a carousel, whatever the setting.
      const next = (this._swipeAcc > 0) === this._naturalScroll;
      this._swipeAcc = 0;
      this._swipeStart = 0;
      this._swipeLockUntil = now + SWIPE_COOLDOWN_MS;
      this._swipeSpent = true;
      this._nudge(next ? -1 : 1);
      this._fire(next ? "onNext" : "onPrev");
    }

    // Small sideways nudge of the content as swipe feedback (transform only)
    _nudge(direction) {
      const stage = this.el.stage;
      if (!stage || typeof stage.animate !== "function" || prefersReducedMotion()) return;
      try {
        stage.animate(
          [
            { transform: "translate3d(0, 0, 0)" },
            { transform: `translate3d(${direction * 12}px, 0, 0)`, offset: 0.35 },
            { transform: "translate3d(0, 0, 0)" }
          ],
          { duration: 360, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" }
        );
      } catch (err) {
        // Cosmetic only
      }
    }

    // ---------- public API ----------

    setTrack(track) {
      if (this._destroyed || !track) return;
      let infoChanged = false;
      let realTitle = false;

      if (track.title !== undefined) {
        realTitle = !!String(track.title || "").trim();
        const title = String(track.title || "").trim() || "LUMEN";
        if (title !== this._title) {
          this._title = title;
          this.el.title.textContent = title;
          this.el.title.title = title;
          infoChanged = true;
        }
      }
      if (track.artist !== undefined) {
        const artist = String(track.artist || "").trim();
        if (artist !== this._artist) {
          this._artist = artist;
          this.el.artist.textContent = artist;
          this.el.artist.title = artist;
          infoChanged = true;
        }
      }
      if (track.art !== undefined) this._setArt(track.art);

      const armed = this._trackArmed;
      this._trackArmed = true;
      const notch = !!(this._geometry && this._geometry.hasNotch);
      // "Live activity": pop the notch island open to show the new song (visual only).
      // The previous song's lyric line is cleared by the app (setLyric with meta.stale),
      // which knows whether the new song's lyrics are still loading.
      if (infoChanged && armed && notch && this._visible && realTitle && !track.quiet && !this._expanded) {
        this.announce(ANNOUNCE_MS);
      }

      // Instrumental / no-lyrics placeholder shows the track name, keep it current
      if (infoChanged && !this._lyric) this._renderLyric(false);
    }

    _setArt(src) {
      const finalSrc = typeof src === "string" && src.trim() ? src.trim() : FALLBACK_ART;
      if (finalSrc === this._artSrc) return;
      this._artSrc = finalSrc;
      this._usingFallbackArt = finalSrc === FALLBACK_ART;
      this.el.artImg.src = finalSrc;
    }

    _popArt() {
      const disc = this.el.disc;
      if (!disc || typeof disc.animate !== "function" || !this._visible) return;
      try {
        disc.animate(
          [{ opacity: 0.25, filter: "saturate(0.5) blur(1.5px)" }, { opacity: 1, filter: "none" }],
          { duration: 480, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" }
        );
      } catch (err) {
        // Cosmetic only
      }
    }

    setPlaying(playing) {
      if (this._destroyed) return;
      const on = !!playing;
      if (on === this._playing) return;
      this._playing = on;
      this.root.classList.toggle("is-playing", on);
      this.root.classList.toggle("is-paused", !on);
      this.el.disc.classList.toggle("paused", !on);
      this.el.play.title = on ? "Pause" : "Play";
      this.el.play.setAttribute("aria-label", on ? "Pause" : "Play");
      this.el.kicker.textContent = on ? "LUMEN · NOW PLAYING" : "LUMEN · PAUSED";
    }

    setVinyl(enabled) {
      if (this._destroyed) return;
      const on = !!enabled;
      if (on === this._vinyl) return;
      this._vinyl = on;
      this.el.disc.classList.toggle("lumen-vinyl", on);
      this.root.classList.toggle("is-vinyl", on);
    }

    setOffset(seconds) {
      if (this._destroyed) return;
      const label = formatOffset(seconds);
      if (label === this._offsetLabel) return;
      const first = this._offsetLabel === null;
      this._offsetLabel = label;
      const el = this.el.syncVal;
      el.textContent = label;
      el.classList.toggle("is-shifted", label !== "±0.0s");
      if (!first && typeof el.animate === "function" && this._visible) {
        try {
          el.animate(
            [{ transform: "scale(1.18)" }, { transform: "scale(1)" }],
            { duration: 260, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" }
          );
        } catch (err) {
          // Cosmetic only
        }
      }
    }

    setNotch(info) {
      if (this._destroyed) return this._geometry;
      // Main just re-docked the window and forced click-through; forget the hover so
      // the next pointer move over the pill makes it clickable again
      this._setHover(false);
      // Swipe direction: only an explicit false turns "Natural scrolling" off (older
      // callers send no flag and keep the default)
      this._naturalScroll = !(info && info.naturalScroll === false);
      const g = computeGeometry(info);
      const key = JSON.stringify(g);
      if (key === this._geometryKey) return this._geometry; // same dock: nothing to restyle
      if (this._geometry && this._geometry.hasNotch !== g.hasNotch) this._endAnnounce();
      this._geometryKey = key;
      this._geometry = g;
      const px = (v) => `${round2(v)}px`;
      const vars = {
        "--dp-top": px(g.top),
        "--dp-cw": px(g.cw),
        "--dp-ch": px(g.ch),
        "--dp-chs": px(g.chSlim),
        "--dp-ew": px(g.ew),
        "--dp-eh": px(g.eh),
        "--dp-ah": px(g.ah),
        "--dp-ct": px(g.ct),
        "--dp-rc": px(g.radiusCollapsed),
        "--dp-rcs": px(g.radiusSlim),
        "--dp-re": px(g.radiusExpanded),
        "--dp-ear": px(g.ear),
        "--dp-enter-sx": String(g.enterScaleX),
        "--dp-art-cx": px(g.artC.x),
        "--dp-art-cy": px(g.artC.y),
        "--dp-art-cs": String(round2(g.artC.s * 100) / 100),
        "--dp-art-ex": px(g.artE.x),
        "--dp-art-ey": px(g.artE.y),
        "--dp-eq-cx": px(g.eqC.x),
        "--dp-eq-cy": px(g.eqC.y),
        "--dp-eq-cs": String(g.eqC.s),
        "--dp-eq-ex": px(g.eqE.x),
        "--dp-eq-ey": px(g.eqE.y),
        "--dp-eq-es": String(g.eqE.s),
        "--dp-lc-x": px(g.lyricC.x),
        "--dp-lc-y": px(g.lyricC.y),
        "--dp-lc-w": px(g.lyricC.w),
        "--dp-lc-h": px(g.lyricC.h),
        "--dp-info-x": px(g.info.x),
        "--dp-info-y": px(g.info.y),
        "--dp-info-w": px(g.info.w),
        "--dp-info-pr": px(g.infoPadRight),
        "--dp-ctl-y": px(g.controlsY)
      };
      const style = this.root.style;
      Object.keys(vars).forEach((name) => style.setProperty(name, vars[name]));
      this.root.classList.toggle("has-notch", g.hasNotch);
      this._slots[0].center = !!g.lyricC.center;
      this._syncLyricRow();
      this._refitAll();
      return g;
    }

    // meta.fallback: the text is only the song title because the song has no
    // lyrics. The capsule shows it as before; the notch island stays slim.
    // meta.stale: the line belongs to the previous song (the new song's lyrics are
    // still loading). It is not shown: the pill shows the new song's placeholder.
    setLyric(text, meta) {
      if (this._destroyed) return;
      const stale = !!(meta && meta.stale);
      const clean = stale || text == null ? "" : String(text).replace(/\s+/g, " ").trim();
      const fallback = !!(meta && meta.fallback) && !!clean;
      if (clean === this._lyric && fallback === this._lyricFallback && this._lyricShown !== null) return;
      const textChanged = clean !== this._lyric || this._lyricShown === null;
      this._lyric = clean;
      this._lyricFallback = fallback;
      this._syncLyricRow();
      if (textChanged) this._renderLyric(true);
    }

    setVisible(visible) {
      if (this._destroyed) return;
      const on = !!visible;
      if (on === this._visible) return;
      this._visible = on;
      this.root.classList.toggle("is-hidden", !on);
      this.root.setAttribute("aria-hidden", on ? "false" : "true");
      if (!on) {
        this._setHover(false);
        this._kbFocus = false;
        clearTimeout(this._expandTimer);
        this._expandTimer = 0;
        this._applyExpanded(false);
        this._endAnnounce();
      } else {
        // Lines rendered while hidden could not be measured for the marquee
        this._refitAll();
        this._updateToastAnchor();
      }
    }

    // Drive the equalizer. Called by the renderer's delta-time loop at native
    // refresh rate. Writes ONLY `transform: scaleY()` on the bars: no layout
    // reads, no layout-affecting writes.
    frame(dtMs, audio, isPlaying) {
      if (this._destroyed || !this._visible) return;
      let dt = Number(dtMs);
      if (!(dt > 0)) return;
      if (dt > MAX_FRAME_DT) dt = MAX_FRAME_DT;

      const playing = isPlaying === undefined ? !!this._playing : !!isPlaying;
      const a = audio || ZERO_AUDIO;
      this._time += dt / 1000;

      const energy = (Number(a.bass) || 0) + (Number(a.mid) || 0) + (Number(a.treble) || 0);
      this._silentMs = playing && energy < 0.02 ? this._silentMs + dt : 0;
      const simulate = playing && this._silentMs > SILENCE_MS;

      computeEqTargets(a, this._time, playing, simulate, this._targets);
      for (let i = 0; i < EQ_BARS; i++) {
        const v = smoothToward(this._levels[i], this._targets[i], dt, EQ_ATTACK_MS, EQ_RELEASE_MS);
        this._levels[i] = v;
        if (Math.abs(v - this._written[i]) > EQ_WRITE_EPSILON) {
          this._written[i] = v;
          this._bars[i].style.transform = `scaleY(${v.toFixed(3)})`;
        }
      }
    }

    destroy() {
      if (this._destroyed) return;
      if (this._hovering) this._fire("onHoverChange", false);
      this._destroyed = true;
      clearTimeout(this._expandTimer);
      clearTimeout(this._announceTimer);
      this._announcing = false;
      this._slots.forEach((slot) => clearTimeout(slot.timer));

      const img = this.el.artImg;
      img.removeEventListener("error", this._onArtError);
      img.removeEventListener("load", this._onArtLoad);
      this.root.removeEventListener("pointerenter", this._onPointerEnter);
      this.root.removeEventListener("pointerleave", this._onPointerLeave);
      this.root.removeEventListener("pointermove", this._onPointerMove);
      this.root.removeEventListener("focusin", this._onFocusIn);
      this.root.removeEventListener("focusout", this._onFocusOut);
      this.root.removeEventListener("click", this._onClick);
      this.root.removeEventListener("wheel", this._onWheel, { passive: true });
      window.removeEventListener("blur", this._onWindowBlur);
      if (document.fonts && document.fonts.removeEventListener) {
        document.fonts.removeEventListener("loadingdone", this._onFontsLoaded);
      }
      if (this.container.style) this.container.style.removeProperty("--dp-toast-top");
      if (this.root.parentNode) this.root.parentNode.removeChild(this.root);
      this._bars = [];
      this._slots = [];
    }

    // ---------- lyric rendering ----------

    _placeholderText() {
      const title = this._title || "LUMEN";
      return this._artist ? `${title} — ${this._artist}` : title;
    }

    _renderLyric(animate) {
      const placeholder = !this._lyric;
      const text = placeholder ? this._placeholderText() : this._lyric;
      const key = `${placeholder ? "p" : "l"}|${text}`;
      if (key === this._lyricShown) return;
      this._lyricShown = key;
      const canAnimate = animate && this._visible;
      this._slots.forEach((slot) => this._swapLine(slot, text, placeholder, canAnimate));
    }

    _swapLine(slot, text, placeholder, animate) {
      // Never stack more than one outgoing line (rapid seeks / fast songs)
      if (slot.leaving) {
        clearTimeout(slot.timer);
        slot.leaving.remove();
        slot.leaving = null;
      }

      const line = document.createElement("div");
      line.className = animate ? "dp-line" : "dp-line no-anim";
      line.dir = "auto"; // Hebrew / Arabic / Urdu lines start at the right edge
      if (placeholder) line.classList.add("is-placeholder");
      const track = document.createElement("div");
      track.className = "dp-track";
      if (placeholder) {
        const note = document.createElement("span");
        note.className = "dp-note";
        note.textContent = "♪";
        track.appendChild(note);
      }
      const span = document.createElement("span");
      span.className = "dp-txt";
      span.textContent = text;
      track.appendChild(span);
      line.appendChild(track);

      const prev = slot.current;
      slot.el.appendChild(line);
      slot.current = line;
      this._fitLine(slot);

      if (!prev) return;
      const entering = typeof prev.getAnimations === "function" &&
        prev.getAnimations().some((a) => a.playState === "running" && a.animationName === "dp-line-in");
      if (animate && !entering) {
        prev.classList.remove("no-anim");
        prev.classList.add("is-out");
        slot.leaving = prev;
        slot.timer = setTimeout(() => {
          prev.remove();
          if (slot.leaving === prev) slot.leaving = null;
        }, LINE_OUT_MS);
      } else {
        prev.remove();
      }
    }

    // Measure once per line change (never per frame) and enable the marquee
    // only when the text is wider than its slot.
    _fitLine(slot) {
      const line = slot.current;
      if (!line || !this._visible) return;
      const track = line.firstChild;
      const slotWidth = slot.el.clientWidth;
      const textWidth = track.offsetWidth;
      const mq = slotWidth && textWidth ? marqueeParams(textWidth, slotWidth, LYRIC_GUTTER) : null;
      line.classList.toggle("is-center", !!slot.center && !mq);
      if (!mq) {
        line.classList.remove("is-marquee");
        track.style.removeProperty("--dp-mq-dist");
        track.style.removeProperty("--dp-mq-dur");
        return;
      }
      // Right-to-left lines scroll the other way so they also start at their beginning
      const rtl = getComputedStyle(line).direction === "rtl";
      track.style.setProperty("--dp-mq-dist", `${rtl ? -mq.distance : mq.distance}px`);
      track.style.setProperty("--dp-mq-dur", `${mq.durationSec}s`);
      line.classList.add("is-marquee");
    }

    _refitAll() {
      if (this._destroyed) return;
      this._slots.forEach((slot) => this._fitLine(slot));
    }
  }

  function prefersReducedMotion() {
    try {
      return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    } catch (err) {
      return false;
    }
  }

  function isFocusVisible(el) {
    if (!el || typeof el.matches !== "function") return false;
    try {
      return el.matches(":focus-visible");
    } catch (err) {
      return false;
    }
  }

  // ----------------------------------------------------
  // EXPORT
  // ----------------------------------------------------

  DynamicPill.FALLBACK_ART = FALLBACK_ART;
  DynamicPill.formatOffset = formatOffset;
  DynamicPill.normalizeNotch = normalizeNotch;
  DynamicPill.computeGeometry = computeGeometry;
  DynamicPill.computeEqTargets = computeEqTargets;
  DynamicPill.smoothToward = smoothToward;
  DynamicPill.marqueeParams = marqueeParams;

  if (root) root.DynamicPill = DynamicPill;
  if (typeof module !== "undefined" && module.exports) module.exports = DynamicPill;
})(typeof window !== "undefined" ? window : null);
