// LUMEN 4.3 — Karaoke (Lite, macOS 14.2+): the 🎤 button and its popover
// LUMEN by Alok Shukla
//
// The main process owns the native helper (mac-karaoke.js); this file only shows its
// state and sends on / off / vocal level through window.lumen. renderer.js creates it
// with LUMEN's state (mode, music service, toast, the Everywhere mouse handling, and the
// other overlays, so only one is open at a time).
//
// Keys: V opens / closes the popover (not while typing), Esc closes it, Tab stays inside.
(function (root) {
  "use strict";

  const SLIDER_SEND_MS = 40;

  // Error codes from main -> what the popover offers
  // (the title never repeats main's message, which is shown under it)
  const ERROR_VIEWS = {
    permission: { title: "Allow system audio recording", settings: true, retry: true },
    "no-audio": { title: "No sound reached LUMEN", settings: true, retry: true },
    "app-not-found": { title: "Nothing to sing along to", retry: true },
    "app-unknown": { title: "Play a song first", retry: true },
    "app-changed": { title: "Karaoke stopped", retry: true },
    crashed: { title: "Karaoke stopped", retry: true },
    timeout: { title: "Took too long to start", retry: true },
    failed: { title: "Something went wrong", retry: true },
    "unsupported-os": { title: "Not available on this Mac" },
    "crash-limit": { title: "Taking a short break" },
    missing: { title: "Karaoke is missing" }
  };
  const FALLBACK_VIEW = { title: "Something went wrong", retry: true };

  function cleanState(raw) {
    const s = raw && typeof raw === "object" ? raw : {};
    const vocal = typeof s.vocal === "number" && Number.isFinite(s.vocal) ? Math.min(1, Math.max(0, s.vocal)) : 0;
    const err = s.error && typeof s.error === "object"
      ? { code: String(s.error.code || "failed"), message: String(s.error.message || "") }
      : null;
    return {
      supported: s.supported === true,
      running: s.running === true,
      starting: s.starting === true,
      waiting: s.waiting === true,
      vocal,
      latencyMs: typeof s.latencyMs === "number" && Number.isFinite(s.latencyMs) ? Math.max(0, Math.round(s.latencyMs)) : 0,
      app: typeof s.app === "string" ? s.app.slice(0, 40) : "",
      error: err
    };
  }

  function statusText(st) {
    if (!st.supported) return "Needs macOS 14.2 or newer";
    const app = st.app || "your music app";
    if (st.starting) return "Starting…";
    if (st.running && st.waiting) return `Waiting for ${app}…`;
    if (st.running) return st.latencyMs ? `Listening to ${app} · +${st.latencyMs} ms delay` : `Listening to ${app}`;
    return "Off";
  }

  function isTextField(target) {
    if (!target || target.nodeType !== 1) return false;
    if (target.isContentEditable) return true;
    const tag = target.tagName;
    if (tag === "TEXTAREA" || tag === "SELECT") return true;
    if (tag !== "INPUT") return false;
    return !/^(range|checkbox|radio|button|submit|reset|color|file|image)$/i.test(target.type || "text");
  }

  // A letter by its key, or by the physical key on non-Latin layouts (Hindi...)
  function keyIs(e, letter) {
    const key = String(e.key || "");
    if (key.toLowerCase() === letter) return true;
    return e.code === `Key${letter.toUpperCase()}` && !/^[a-z]$/i.test(key);
  }

  const MIC_SVG = '<svg viewBox="0 0 24 24" class="kp-mic-icon" aria-hidden="true"><rect x="9" y="2.5" width="6" height="11.5" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0"/><line x1="12" y1="17.5" x2="12" y2="21"/><line x1="8.5" y1="21" x2="15.5" y2="21"/></svg>';

  function buildPopover() {
    const pop = document.createElement("div");
    pop.className = "karaoke-pop";
    pop.id = "karaokePopover";
    pop.hidden = true;
    pop.tabIndex = -1;
    pop.setAttribute("role", "dialog");
    pop.setAttribute("aria-labelledby", "karaokeTitle");
    pop.setAttribute("aria-describedby", "karaokeStatus");
    pop.innerHTML =
      '<div class="kp-head">' +
        `<span class="kp-badge" aria-hidden="true">${MIC_SVG}</span>` +
        '<div class="kp-titles">' +
          '<h2 class="kp-title" id="karaokeTitle">Karaoke <span class="kp-tag">LITE</span></h2>' +
          '<p class="kp-status" id="karaokeStatus" aria-live="polite">Off</p>' +
        '</div>' +
        '<button type="button" class="kp-switch" id="karaokeSwitch" role="switch" aria-checked="false" aria-label="Karaoke">' +
          '<span class="kp-knob" aria-hidden="true"></span>' +
        '</button>' +
      '</div>' +
      '<div class="kp-vocals">' +
        '<div class="kp-row"><label class="kp-label" for="karaokeVocal">Vocals</label>' +
        '<output class="kp-value" id="karaokeVocalOut" for="karaokeVocal">0%</output></div>' +
        '<input type="range" class="kp-slider" id="karaokeVocal" min="0" max="100" step="5" value="100">' +
        '<div class="kp-scale" aria-hidden="true"><span>100%</span><span>0%</span></div>' +
      '</div>' +
      '<div class="kp-error" id="karaokeError" hidden>' +
        '<div class="kp-error-msg" id="karaokeErrorMsg" role="alert" aria-atomic="true">' +
          '<p class="kp-error-title"></p>' +
          '<p class="kp-error-text"></p>' +
        '</div>' +
        '<div class="kp-actions">' +
          '<button type="button" class="kp-btn kp-btn-primary" id="karaokeSettingsBtn">Open System Settings</button>' +
          '<button type="button" class="kp-btn" id="karaokeRetryBtn">Try again</button>' +
        '</div>' +
      '</div>' +
      '<p class="kp-foot">Centre cancel: how well it works depends on the song. <kbd>V</kbd> opens · <kbd>Esc</kbd> closes</p>';
    return pop;
  }

  function create(host) {
    const lumen = host && host.lumen;
    if (!lumen || typeof lumen.karaokeStatus !== "function" || typeof document === "undefined") return null;

    const buttons = ["karaokeBtn", "hudKaraokeBtn"].map((id) => document.getElementById(id)).filter(Boolean);
    const pop = buildPopover();
    document.body.appendChild(pop);
    const sw = pop.querySelector("#karaokeSwitch");
    const slider = pop.querySelector("#karaokeVocal");
    const valueOut = pop.querySelector("#karaokeVocalOut");
    const statusEl = pop.querySelector("#karaokeStatus");
    const errBox = pop.querySelector("#karaokeError");
    const errTitle = errBox.querySelector(".kp-error-title");
    const errText = errBox.querySelector(".kp-error-text");
    const settingsBtn = pop.querySelector("#karaokeSettingsBtn");
    const retryBtn = pop.querySelector("#karaokeRetryBtn");

    let state = cleanState(null);
    let isOpen = false;
    let restoreFocus = null;
    let anchorEl = null;
    let busy = false;
    let dragging = false;
    let lastSend = 0;
    let sendTimer = null;
    let pendingVocal = null;
    let lastHold = 0;

    const mode = () => (host.getMode ? host.getMode() : "desktop");

    function holdPointer(force) {
      const t = Date.now();
      if (!force && t - lastHold < 400) return;
      lastHold = t;
      if (host.holdPointer) host.holdPointer();
    }

    // ---------- rendering ----------
    function renderVocal(vocal) {
      const pct = Math.round(vocal * 100);
      valueOut.textContent = `${pct}%`;
      slider.setAttribute("aria-valuetext", `Vocals ${pct}%`);
      slider.style.setProperty("--kp-fill", `${100 - pct}%`);
    }

    // The live status line; "+23 ms delay" never breaks across lines. Unchanged text is
    // left alone, so screen readers don't hear it again.
    function renderStatus(st) {
      const text = statusText(st);
      if (statusEl.textContent === text) return;
      const m = / · (\+\d+ ms delay)$/.exec(text);
      statusEl.textContent = m ? text.slice(0, m.index) + " · " : text;
      if (m) {
        const keep = document.createElement("span");
        keep.className = "kp-nowrap";
        keep.textContent = m[1];
        statusEl.appendChild(keep);
      }
    }

    function render() {
      const st = state;
      const on = st.running || st.starting;
      for (const b of buttons) {
        b.hidden = !st.supported;
        b.classList.toggle("active", st.running);
        b.classList.toggle("is-starting", st.starting);
        b.classList.toggle("has-error", !on && !!st.error);
        b.setAttribute("aria-label", st.running ? "Karaoke (on)" : st.error ? "Karaoke (needs attention)" : "Karaoke");
      }
      sw.setAttribute("aria-checked", on ? "true" : "false");
      sw.classList.toggle("is-starting", st.starting);
      sw.disabled = !st.supported;
      pop.classList.toggle("is-on", st.running);
      renderStatus(st);
      if (!dragging && pendingVocal === null) {
        slider.value = String(Math.round((1 - st.vocal) * 100));
        renderVocal(st.vocal);
      }
      const view = st.error && !on ? (Object.prototype.hasOwnProperty.call(ERROR_VIEWS, st.error.code) ? ERROR_VIEWS[st.error.code] : FALLBACK_VIEW) : null;
      // A focused button that is about to be hidden (Try again starts karaoke, which hides
      // the error) hands focus to the switch, so the keyboard stays in the dialog
      const focused = document.activeElement;
      if (isOpen && focused && errBox.contains(focused) &&
          (!view || (focused === settingsBtn && !view.settings) || (focused === retryBtn && !view.retry))) {
        sw.focus({ preventScroll: true });
      }
      errBox.hidden = !view;
      pop.classList.toggle("has-error", !!view);
      // The dialog's description includes the error while one is shown
      pop.setAttribute("aria-describedby", view ? "karaokeStatus karaokeErrorMsg" : "karaokeStatus");
      if (view) {
        errBox.dataset.code = st.error.code;
        // Set after un-hiding, and only when it changed: the alert is announced once
        if (errTitle.textContent !== view.title) errTitle.textContent = view.title;
        const message = st.error.message || "";
        if (errText.textContent !== message) errText.textContent = message;
        settingsBtn.hidden = !view.settings;
        retryBtn.hidden = !view.retry;
      }
      if (isOpen) place();
    }

    function apply(raw, opts) {
      if (!raw || typeof raw !== "object" || raw.code === "forbidden") return;
      const prev = state;
      state = cleanState(raw);
      render();
      // Stopped with an error while the popover is closed: say why, long enough to read
      // (an action toast stays 9 s; Details opens the popover with the full explanation)
      const wasOn = prev.running || prev.starting;
      if (!isOpen && wasOn && !state.running && !state.starting && state.error && !(opts && opts.quiet) && host.toast) {
        const message = state.error.message || "Karaoke stopped";
        if (canOpenNow()) host.toast(message, { action: { label: "Details", onClick: () => open() } });
        else host.toast(message, { duration: 9000 });
      }
    }

    // ---------- actions ----------
    async function setOn(on) {
      if (busy || !state.supported) return;
      busy = true;
      try {
        const res = on
          ? await lumen.karaokeStart({ service: host.getService ? host.getService() : undefined })
          : await lumen.karaokeStop();
        apply(res, { quiet: true });
      } catch (err) {
        console.warn("Karaoke notice:", err && err.message);
      } finally {
        busy = false;
      }
    }

    function sendVocal(v) {
      pendingVocal = null;
      lastSend = Date.now();
      state = { ...state, vocal: v };
      Promise.resolve()
        .then(() => lumen.karaokeSetVocal(v))
        .catch((err) => console.warn("Karaoke vocal notice:", err && err.message));
    }

    function onSlider(final) {
      const v = Math.round(100 - Number(slider.value)) / 100;
      renderVocal(v);
      if (sendTimer) clearTimeout(sendTimer);
      sendTimer = null;
      const wait = SLIDER_SEND_MS - (Date.now() - lastSend);
      if (final || wait <= 0) {
        sendVocal(v);
      } else {
        pendingVocal = v;
        sendTimer = setTimeout(() => {
          sendTimer = null;
          if (pendingVocal !== null) sendVocal(pendingVocal);
        }, wait);
      }
    }

    // ---------- open / close ----------
    function visibleAnchor() {
      for (const b of buttons) {
        const r = b.getBoundingClientRect();
        if (!b.hidden && b.offsetParent !== null && r.width > 0) return b;
      }
      return null;
    }

    function place() {
      const margin = 10;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const w = pop.offsetWidth;
      const h = pop.offsetHeight;
      const r = anchorEl && anchorEl.offsetParent !== null ? anchorEl.getBoundingClientRect() : null;
      let left;
      let top;
      let below = false;
      if (r && r.width > 0) {
        left = r.left + r.width / 2 - w / 2;
        top = r.top - h - 12;
        if (top < margin) {
          top = r.bottom + 12;
          below = true;
        }
        pop.style.setProperty("--kp-arrow-x", `${Math.round(r.left + r.width / 2 - Math.max(margin, Math.min(left, vw - w - margin)))}px`);
      } else {
        left = (vw - w) / 2;
        top = vh - h - 110;
      }
      left = Math.max(margin, Math.min(left, vw - w - margin));
      top = Math.max(margin, Math.min(top, vh - h - margin));
      pop.style.left = `${Math.round(left)}px`;
      pop.style.top = `${Math.round(top)}px`;
      pop.classList.toggle("kp-below", below);
      pop.classList.toggle("kp-no-arrow", !(r && r.width > 0));
    }

    function canOpenNow() {
      if (!state.supported || mode() === "pill") return false;
      return !(host.canOpen && !host.canOpen());
    }

    function open(anchor) {
      if (isOpen) return true;
      if (!canOpenNow()) return false;
      isOpen = true; // before closing the others, so they leave the mouse with us
      if (host.closeOthers) {
        try {
          host.closeOthers();
        } catch {}
      }
      restoreFocus = document.activeElement;
      anchorEl = anchor || visibleAnchor();
      pop.hidden = false;
      pop.classList.remove("open");
      render();
      void pop.offsetWidth;
      pop.classList.add("open");
      document.body.classList.add("karaoke-open");
      for (const b of buttons) b.setAttribute("aria-expanded", "true");
      holdPointer(true);
      sw.focus({ preventScroll: true });
      Promise.resolve().then(() => lumen.karaokeStatus()).then((st) => apply(st, { quiet: true })).catch(() => {});
      return true;
    }

    function close(opts) {
      if (!isOpen) return;
      isOpen = false;
      const focusInside = pop.contains(document.activeElement); // before it is hidden
      pop.classList.remove("open");
      pop.hidden = true;
      document.body.classList.remove("karaoke-open");
      for (const b of buttons) b.setAttribute("aria-expanded", "false");
      if (sendTimer) {
        clearTimeout(sendTimer);
        sendTimer = null;
        if (pendingVocal !== null) sendVocal(pendingVocal);
      }
      dragging = false;
      if (host.releasePointer) host.releasePointer();
      const back = restoreFocus;
      restoreFocus = null;
      // keepFocus: don't pull focus that is already somewhere else. Focus still inside the
      // popover always goes back (e.g. to ▶ when the search palette replaces the popover,
      // so the palette returns there too), or is dropped if that place is gone.
      if ((!(opts && opts.keepFocus) || focusInside) && back && back !== document.body && document.contains(back) && typeof back.focus === "function") {
        try {
          back.focus({ preventScroll: true });
        } catch {}
      }
      if (pop.contains(document.activeElement)) document.activeElement.blur();
    }

    function toggle(anchor) {
      if (isOpen) close();
      else open(anchor);
    }

    // ---------- events ----------
    for (const b of buttons) {
      b.setAttribute("aria-haspopup", "dialog");
      b.setAttribute("aria-controls", "karaokePopover");
      b.setAttribute("aria-expanded", "false");
      b.addEventListener("click", (e) => {
        e.preventDefault();
        toggle(b);
      });
    }
    sw.addEventListener("click", () => setOn(!(state.running || state.starting)));
    retryBtn.addEventListener("click", () => setOn(true));
    settingsBtn.addEventListener("click", () => {
      Promise.resolve().then(() => lumen.karaokeOpenPrivacySettings && lumen.karaokeOpenPrivacySettings()).catch(() => {});
    });
    slider.addEventListener("pointerdown", () => { dragging = true; });
    slider.addEventListener("input", () => onSlider(false));
    slider.addEventListener("change", () => {
      dragging = false;
      onSlider(true);
    });
    window.addEventListener("pointerup", () => { dragging = false; });

    // Everywhere overlay: keep the window clickable while the pointer is on the popover
    pop.addEventListener("pointerenter", () => holdPointer(true));
    pop.addEventListener("pointermove", () => holdPointer(false));

    // A press outside closes it (the 🎤 buttons toggle it themselves). On anything but a
    // control that click is used up: closing the popover doesn't also seek a lyric line or
    // leave Ambient Lock (its clock band). A button (⚙, ▶) still works on the first click.
    let swallowClickUntil = 0;
    const CONTROLS = "button, input, select, textarea, a[href], [role='button']";
    document.addEventListener("pointerdown", (e) => {
      swallowClickUntil = 0;
      if (!isOpen) return;
      if (pop.contains(e.target) || buttons.some((b) => b.contains(e.target))) return;
      close({ keepFocus: true });
      const onControl = !!(e.target && typeof e.target.closest === "function" && e.target.closest(CONTROLS));
      if (e.button === 0 && !onControl) swallowClickUntil = Date.now() + 1000;
    }, true);
    document.addEventListener("click", (e) => {
      if (!swallowClickUntil) return;
      const swallow = Date.now() <= swallowClickUntil;
      swallowClickUntil = 0;
      if (swallow) {
        e.preventDefault();
        e.stopPropagation();
      }
    }, true);

    // Capture phase: LUMEN's own Esc (leave Everywhere / Ambient Lock) must not see it
    window.addEventListener("keydown", (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      const plain = !e.ctrlKey && !e.metaKey && !e.altKey;
      if (isOpen && host.canOpen && !host.canOpen()) {
        close({ keepFocus: true }); // e.g. the Pro modal came up: its keys, not ours
        return;
      }
      if (isOpen) {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          close();
        } else if (e.key === "Tab") {
          const nodes = Array.from(pop.querySelectorAll("button, input")).filter((n) => !n.disabled && !n.hidden && n.offsetParent !== null);
          if (!nodes.length) return;
          e.preventDefault();
          e.stopPropagation();
          const i = nodes.indexOf(document.activeElement);
          const next = e.shiftKey ? (i <= 0 ? nodes.length - 1 : i - 1) : (i < 0 || i === nodes.length - 1 ? 0 : i + 1);
          nodes[next].focus({ preventScroll: true });
        } else if (plain && keyIs(e, "v") && !e.repeat && !isTextField(e.target)) {
          e.preventDefault();
          e.stopPropagation();
          close();
        }
        return;
      }
      if (plain && keyIs(e, "v") && !e.repeat && state.supported &&
          !isTextField(e.target) && !isTextField(document.activeElement) &&
          !(host.isKeyBlocked && host.isKeyBlocked())) {
        if (open(visibleAnchor())) {
          e.preventDefault();
          e.stopPropagation();
        }
      }
    }, true);

    window.addEventListener("resize", () => close({ keepFocus: true })); // most mode switches resize the window
    window.addEventListener("blur", () => close({ keepFocus: true }));
    // Any mode switch closes it (Everywhere <-> Ambient Lock keep the window size, and the
    // 🎤 it points at moves or disappears)
    const modeClass = () => Array.from(document.body.classList).filter((c) => c.startsWith("mode-")).sort().join(" ");
    let lastModeClass = modeClass();
    if (typeof MutationObserver === "function") {
      new MutationObserver(() => {
        const now = modeClass();
        if (now === lastModeClass) return;
        lastModeClass = now;
        if (isOpen) close({ keepFocus: true });
      }).observe(document.body, { attributes: true, attributeFilter: ["class"] });
    }

    if (typeof lumen.onKaraokeState === "function") lumen.onKaraokeState((st) => apply(st));
    Promise.resolve().then(() => lumen.karaokeStatus()).then((st) => apply(st, { quiet: true })).catch(() => {});
    render();

    return {
      open,
      close,
      toggle,
      isOpen: () => isOpen,
      getState: () => ({ ...state }),
      // For LUMEN's e2e tests
      _apply: apply
    };
  }

  const api = { create, cleanState, statusText, isTextField };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (typeof window !== "undefined") root.LumenKaraoke = api;
})(typeof window !== "undefined" ? window : globalThis);
