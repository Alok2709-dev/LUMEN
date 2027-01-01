/* ==========================================================================
   LUMEN 4.2 by Alok Shukla — Sleep Timer
   For people who fall asleep to music: after 15 / 30 / 45 / 60 minutes or at
   the end of the song, LUMEN pauses the player (only if something is playing)
   and gently dims its lyrics and glow until you come back.

   Public API (window.LumenSleepTimer, or module.exports in Node / main.js):
     CHOICES                          -> [{ value, label, short, minutes? }]
     parseChoice(value)               -> { mode, minutes } | null (allowlist)
     createSleepTimer({ now, onFire, onChange, maxGapMs, endSlackMs })
       .set(choice) .cancel() .state() .tick() .update(playback)
       .isRunning() .userPlayPause() .trackChosen()  -> the state machine (fires once)
     createController(deps)           -> timer + pause / fade / tray report logic
     mount(deps)                      -> controller wired to LUMEN's DOM
     sanitizeReport(raw)              -> the renderer's state, checked in main
     isCommand(value)                 -> a tray command main may send
     trayEntries(state)               -> radio items for the tray submenu
     formatClock(ms) / badgeText(state) / statusText(state) / hintText(state)

   The timer runs on an injectable clock (Date.now by default). A wall clock
   that jumps back keeps the time left; a gap longer than maxGapMs between two
   looks at the clock means the computer slept: a deadline passed during that
   gap ends the timer as "missed" (nothing is paused after waking up).
   Plain browser script (no bundler); nothing touches the DOM until mount().
   ========================================================================== */

(function initLumenSleepTimer(root) {
  "use strict";

  const MINUTE_OPTIONS = [15, 30, 45, 60];
  const CHOICES = [
    { value: "off", label: "Off", short: "Off" },
    { value: "15", minutes: 15, label: "15 minutes", short: "15 min" },
    { value: "30", minutes: 30, label: "30 minutes", short: "30 min" },
    { value: "45", minutes: 45, label: "45 minutes", short: "45 min" },
    { value: "60", minutes: 60, label: "60 minutes", short: "60 min" },
    { value: "end-of-song", label: "End of this song", short: "End of song" }
  ];
  const MINUTE_MS = 60 * 1000;
  const END_SLACK_MS = 1000;            // "end of song" fires within ~1 s of the end
  const MAX_GAP_MS = 5 * MINUTE_MS;     // longer between two clock reads: the computer slept
  const MAX_KEY_LENGTH = 1000;
  const MAX_MEDIA_MS = 24 * 60 * MINUTE_MS;
  const RESTART_GRACE_MS = 5000;        // a poll already in flight may still say "playing"

  // ----------------------------------------------------
  // VALIDATION
  // ----------------------------------------------------

  // "off" | "end-of-song" | 15 | 30 | 45 | 60 ("15" etc. too). Anything else: null.
  function parseChoice(value) {
    if (value === "off") return { mode: "off", minutes: 0 };
    if (value === "end-of-song") return { mode: "end-of-song", minutes: 0 };
    let n = null;
    if (typeof value === "number" && Number.isInteger(value)) n = value;
    else if (typeof value === "string" && /^(15|30|45|60)$/.test(value)) n = Number(value);
    if (n !== null && MINUTE_OPTIONS.includes(n)) return { mode: "minutes", minutes: n };
    return null;
  }

  function isCommand(value) {
    return value === "tick" || (typeof value === "string" && parseChoice(value) !== null);
  }

  function finiteMs(value) {
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.min(value, MAX_MEDIA_MS) : 0;
  }

  function normalizePlayback(raw) {
    const p = raw && typeof raw === "object" ? raw : {};
    const key = typeof p.trackKey === "string" && p.trackKey.length > 0 && p.trackKey.length <= MAX_KEY_LENGTH
      ? p.trackKey : null;
    return {
      trackKey: key,
      playing: key !== null && p.playing === true,
      progressMs: finiteMs(p.progressMs),
      durationMs: finiteMs(p.durationMs)
    };
  }

  // The state the renderer reports to main (IPC): only these shapes are accepted
  function sanitizeReport(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    if (raw.mode === "off") return { mode: "off", minutes: 0, remainingMs: 0, waiting: false };
    if (raw.mode === "end-of-song") {
      return { mode: "end-of-song", minutes: 0, remainingMs: 0, waiting: raw.waiting === true };
    }
    if (raw.mode === "minutes") {
      if (!MINUTE_OPTIONS.includes(raw.minutes)) return null;
      const r = raw.remainingMs;
      if (typeof r !== "number" || !Number.isFinite(r) || r < 0) return null;
      return { mode: "minutes", minutes: raw.minutes, remainingMs: Math.min(Math.round(r), raw.minutes * MINUTE_MS), waiting: false };
    }
    return null;
  }

  // ----------------------------------------------------
  // STATE MACHINE
  // ----------------------------------------------------

  function createSleepTimer(opts = {}) {
    const now = typeof opts.now === "function" ? opts.now : () => Date.now();
    const onFire = typeof opts.onFire === "function" ? opts.onFire : null;
    const onChange = typeof opts.onChange === "function" ? opts.onChange : null;
    const maxGapMs = Number.isFinite(opts.maxGapMs) && opts.maxGapMs > 0 ? opts.maxGapMs : MAX_GAP_MS;
    const endSlackMs = Number.isFinite(opts.endSlackMs) && opts.endSlackMs >= 0 ? opts.endSlackMs : END_SLACK_MS;

    let mode = "off";
    let minutes = 0;
    let deadline = 0;
    let armedKey = null;     // end-of-song: the song it waits for (null: waits for one to play)
    let rearmUntil = 0;      // end-of-song: a song the user just chose takes over until then
    let sleptThrough = false;
    let lastNow = readClock(0);
    let playback = normalizePlayback(null);

    function readClock(fallback) {
      const t = Number(now());
      return Number.isFinite(t) ? t : fallback;
    }

    // Read the clock once, correcting for jumps (see the header)
    function advance() {
      const t = readClock(lastNow);
      const gap = t - lastNow;
      if (gap < 0) {
        if (mode === "minutes") deadline += gap; // clock moved back: keep the time left
      } else if (gap > maxGapMs && mode === "minutes" && t >= deadline) {
        sleptThrough = true;
      }
      lastNow = t;
      return t;
    }

    function reset() {
      mode = "off";
      minutes = 0;
      deadline = 0;
      armedKey = null;
      rearmUntil = 0;
      sleptThrough = false;
    }

    function changed() {
      if (onChange) onChange(state());
    }

    function set(choice) {
      const parsed = parseChoice(choice);
      if (!parsed) return false;
      if (parsed.mode === "off") {
        cancel();
        return true;
      }
      const t = advance();
      reset();
      mode = parsed.mode;
      if (mode === "minutes") {
        minutes = parsed.minutes;
        deadline = t + minutes * MINUTE_MS;
      } else {
        armedKey = playback.playing ? playback.trackKey : null;
      }
      changed();
      return true;
    }

    function cancel() {
      if (mode === "off") return false;
      reset();
      changed();
      return true;
    }

    // Fires once: the timer is off before anyone hears about it
    function fire(reason) {
      const info = { mode, minutes, reason, playing: playback.playing };
      reset();
      changed();
      if (onFire) onFire(info);
      return info;
    }

    function tick() {
      const t = advance();
      if (mode === "minutes" && t >= deadline) return fire(sleptThrough ? "missed" : "timer");
      return null;
    }

    // Playback snapshot: { trackKey, playing, progressMs, durationMs }
    function update(raw) {
      playback = normalizePlayback(raw);
      if (mode !== "end-of-song") return null;
      const { trackKey, playing, progressMs, durationMs } = playback;
      if (!armedKey) {
        if (!playing) return null;
        armedKey = trackKey; // a song started: the timer runs until it ends
        changed();
      } else if (trackKey && trackKey !== armedKey) {
        if (rearmUntil && readClock(0) <= rearmUntil) {
          // The user chose this song (Search & Play): the timer now runs until it ends
          armedKey = trackKey;
          rearmUntil = 0;
          changed();
        } else {
          return fire("track-change");
        }
      }
      if (trackKey === armedKey && playing && durationMs > 0 && progressMs >= durationMs - endSlackMs) {
        return fire("song-end");
      }
      return null;
    }

    function isRunning() {
      return mode === "minutes" || (mode === "end-of-song" && armedKey !== null);
    }

    // A manual play / pause cancels a running timer. An end-of-song timer still waiting
    // for a song is not running yet: pressing Play starts the song it waits for.
    function userPlayPause() {
      return isRunning() ? cancel() : false;
    }

    // The user chose a song to play (Search & Play). "End of this song" moves to that
    // song instead of firing on the track change; a minutes timer keeps running.
    function trackChosen(windowMs = 20000) {
      if (mode !== "end-of-song" || armedKey === null) return false;
      rearmUntil = readClock(0) + Math.max(0, Number(windowMs) || 0);
      return true;
    }

    function state() {
      const t = advance();
      if (mode === "minutes") {
        return { mode, minutes, endsAt: deadline, remainingMs: Math.max(0, deadline - t), waiting: false };
      }
      if (mode === "end-of-song") {
        const known = armedKey !== null && playback.trackKey === armedKey && playback.durationMs > 0;
        return {
          mode,
          minutes: 0,
          endsAt: null,
          remainingMs: known ? Math.max(0, playback.durationMs - playback.progressMs) : null,
          waiting: armedKey === null
        };
      }
      return { mode: "off", minutes: 0, endsAt: null, remainingMs: null, waiting: false };
    }

    return { set, cancel, state, tick, update, isRunning, userPlayPause, trackChosen };
  }

  // ----------------------------------------------------
  // TEXT
  // ----------------------------------------------------

  function formatClock(ms) {
    const total = Math.max(0, Math.ceil((Number(ms) || 0) / 1000));
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${m}:${String(s).padStart(2, "0")}`;
  }

  function minutesLeft(ms) {
    return Math.max(1, Math.ceil((Number(ms) || 0) / MINUTE_MS));
  }

  // The moon badge: short and calm (whole minutes until the last one)
  function badgeText(st) {
    if (!st || st.mode === "off") return "";
    if (st.mode === "end-of-song") return st.waiting ? "Next song end" : "End of song";
    return st.remainingMs >= MINUTE_MS ? `${minutesLeft(st.remainingMs)} min` : formatClock(st.remainingMs);
  }

  // Settings: the live countdown next to the title
  function statusText(st) {
    if (!st || st.mode === "off") return "OFF";
    if (st.mode === "end-of-song") {
      if (st.waiting) return "WAITING";
      return st.remainingMs === null ? "SONG END" : formatClock(st.remainingMs);
    }
    return formatClock(st.remainingMs);
  }

  function hintText(st, clockText) {
    if (!st || st.mode === "off") {
      return "Pauses your music after a while, then dims LUMEN. Also in the tray menu.";
    }
    if (st.mode === "end-of-song") {
      return st.waiting
        ? "Waiting for a song to play: the music pauses when it ends."
        : "The music pauses when this song ends, then LUMEN dims.";
    }
    const at = clockText ? ` at ${clockText}` : "";
    return `The music pauses${at}, then LUMEN dims. Play / Pause cancels it.`;
  }

  function trayEntries(raw) {
    const st = sanitizeReport(raw) || { mode: "off", minutes: 0, remainingMs: 0, waiting: false };
    return CHOICES.map((c) => {
      let checked = false;
      let label = c.label;
      if (st.mode === "off") checked = c.value === "off";
      else if (st.mode === "minutes") {
        checked = c.minutes === st.minutes;
        if (checked) label = `${c.label} (${minutesLeft(st.remainingMs)} min left)`;
      } else {
        checked = c.value === "end-of-song";
        if (checked && st.waiting) label = `${c.label} (waiting for music)`;
      }
      return { value: c.value, label, checked };
    });
  }

  // What main needs to rebuild the tray: changes about once a minute while running
  function reportKey(st) {
    if (!st || st.mode === "off") return "off";
    if (st.mode === "end-of-song") return `end-of-song|${st.waiting ? 1 : 0}`;
    return `minutes|${st.minutes}|${minutesLeft(st.remainingMs)}`;
  }

  function reportOf(st) {
    if (!st || st.mode === "off") return { mode: "off" };
    if (st.mode === "end-of-song") return { mode: "end-of-song", waiting: !!st.waiting };
    return { mode: "minutes", minutes: st.minutes, remainingMs: Math.round(st.remainingMs) };
  }

  // ----------------------------------------------------
  // CONTROLLER (no DOM): firing, pausing, dimming, tray reports
  // ----------------------------------------------------
  // deps: now(), getPlayback() -> snapshot, refreshPlayback() -> Promise<snapshot>,
  //       pause() -> Promise<boolean> (the service's explicit pause), toast(text),
  //       setDimmed(bool), report(state), render(state),
  //       onFire(info, done) (optional; done resolves to "paused" | "idle" | "failed" | ...)

  function createController(deps = {}) {
    const now = typeof deps.now === "function" ? deps.now : () => Date.now();
    const call = (name, ...args) => (typeof deps[name] === "function" ? deps[name](...args) : undefined);
    let dimmed = false;
    let dimmedAt = 0;
    let sawStopped = false;
    let wakeGen = 0;       // bumped by any interaction: a pending fade is dropped
    let lastReport = "";
    let firing = null;

    const timer = createSleepTimer({
      now,
      maxGapMs: deps.maxGapMs,
      onChange: (st) => publish(st),
      onFire: (info) => {
        firing = handleFire(info);
        try { call("onFire", info, firing); } catch { /* a listener must not stop the timer */ }
      }
    });

    function publish(st) {
      call("render", st);
      const key = reportKey(st);
      if (key !== lastReport) {
        lastReport = key;
        call("report", reportOf(st));
      }
    }

    function setDimmed(on) {
      if (dimmed === on) return;
      dimmed = on;
      if (on) {
        dimmedAt = Number(now()) || 0;
        sawStopped = false;
      }
      call("setDimmed", on);
    }

    function wake() {
      wakeGen++;
      setDimmed(false);
    }

    async function handleFire(info) {
      if (info.reason === "missed") {
        call("toast", "Sleep timer ended while the computer was asleep");
        return "missed";
      }
      const gen = wakeGen;
      let result = "idle";
      try {
        // Pause only if something really plays now (fresh read), never toggle
        const fresh = normalizePlayback(deps.refreshPlayback ? await deps.refreshPlayback() : call("getPlayback"));
        if (gen !== wakeGen) return "cancelled"; // the user re-armed / pressed play meanwhile
        if (fresh.playing) result = (await deps.pause()) ? "paused" : "failed";
      } catch {
        result = "failed";
      }
      if (gen === wakeGen) setDimmed(true); // nobody touched LUMEN meanwhile: dim
      call("toast", result === "paused" ? "Sleep timer: paused"
        : result === "failed" ? "Sleep timer: the player didn't pause" : "Sleep timer ended");
      return result;
    }

    // Runs about twice a second (and when main wakes a hidden window)
    function step() {
      const pb = normalizePlayback(call("getPlayback"));
      timer.update(pb);
      timer.tick();
      if (dimmed) {
        // Lights come back when playback starts again (after the timer's own pause)
        if (!pb.playing) sawStopped = true;
        else if (sawStopped && (Number(now()) || 0) - dimmedAt >= RESTART_GRACE_MS) wake();
      }
      publish(timer.state());
    }

    function set(choice, opts = {}) {
      if (!timer.set(choice)) return false;
      wake();
      if (opts.announce) {
        const c = parseChoice(choice);
        call("toast", c.mode === "off" ? "Sleep timer off"
          : c.mode === "minutes" ? `Sleep timer: ${c.minutes} minutes` : "Sleep timer: end of this song");
      }
      return true;
    }

    function userPlayPause() {
      wake();
      if (!timer.userPlayPause()) return false;
      call("toast", "Sleep timer cancelled");
      return true;
    }

    // From main (tray): a choice, or "tick" to wake a hidden, throttled window
    async function command(value) {
      if (!isCommand(value)) return false;
      if (value === "tick") {
        if (timer.state().mode === "end-of-song" && deps.refreshPlayback && deps.isHidden && deps.isHidden()) {
          try { await deps.refreshPlayback(); } catch { /* the next poll retries */ }
        }
        step();
        return true;
      }
      lastReport = ""; // the tray always hears back, even if nothing changed
      const ok = set(value, { announce: true });
      publish(timer.state());
      return ok;
    }

    publish(timer.state());

    return {
      timer,
      set,
      cancel: () => set("off"),
      state: () => timer.state(),
      step,
      command,
      userPlayPause,
      trackChosen: () => timer.trackChosen(),
      interact: () => { if (dimmed) wake(); },
      isDimmed: () => dimmed,
      lastFire: () => firing
    };
  }

  // ----------------------------------------------------
  // DOM (renderer only)
  // ----------------------------------------------------

  function mount(deps = {}) {
    const doc = deps.document || root.document;
    const win = deps.window || root;
    const byId = (id) => doc.getElementById(id);
    const timeFmt = (ms) => {
      try {
        return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
      } catch {
        return "";
      }
    };
    let lastRender = "";

    function render(st) {
      const badge = badgeText(st);
      const key = `${st.mode}|${st.minutes}|${badge}|${statusText(st)}|${st.waiting}`;
      if (key === lastRender) return;
      lastRender = key;
      const status = statusText(st);
      const describe = st.mode === "off" ? "Sleep timer off"
        : st.mode === "end-of-song" ? (st.waiting ? "Sleep timer: waiting for a song, pauses when it ends" : "Sleep timer: pauses at the end of this song")
        : `Sleep timer: ${minutesLeft(st.remainingMs)} min left`;
      doc.querySelectorAll(".sleep-badge").forEach((el) => {
        el.hidden = st.mode === "off";
        const text = el.querySelector(".sleep-badge-text");
        if (text && text.textContent !== badge) text.textContent = badge;
        el.title = `${describe} (click to change)`;
        el.setAttribute("aria-label", `${describe}. Open sleep timer settings`);
      });
      const statusEl = byId("sleepTimerStatus");
      if (statusEl && statusEl.textContent !== status) statusEl.textContent = status;
      const hint = byId("sleepTimerHint");
      if (hint) {
        const text = hintText(st, st.mode === "minutes" ? timeFmt(st.endsAt) : "");
        if (hint.textContent !== text) hint.textContent = text;
      }
      const active = st.mode === "off" ? "off" : st.mode === "minutes" ? String(st.minutes) : "end-of-song";
      doc.querySelectorAll("[data-sleep-choice]").forEach((btn) => {
        const on = btn.getAttribute("data-sleep-choice") === active;
        btn.classList.toggle("active", on);
        btn.setAttribute("aria-pressed", on ? "true" : "false");
      });
      if (doc.body) doc.body.classList.toggle("sleep-timer-on", st.mode !== "off");
    }

    const controller = createController({
      now: deps.now,
      getPlayback: deps.getPlayback,
      refreshPlayback: deps.refreshPlayback,
      pause: deps.pause,
      toast: deps.toast,
      report: deps.report,
      onFire: deps.onFire,
      isHidden: () => !!doc.hidden,
      render,
      setDimmed: (on) => { if (doc.body) doc.body.classList.toggle("sleep-dim", on); }
    });

    doc.querySelectorAll("[data-sleep-choice]").forEach((btn) => {
      btn.addEventListener("click", () => controller.set(btn.getAttribute("data-sleep-choice")));
    });
    doc.querySelectorAll(".sleep-badge").forEach((el) => {
      el.addEventListener("click", () => { if (typeof deps.openSettings === "function") deps.openSettings(); });
    });
    // Any touch, click, key or scroll brings the lights back (it never cancels a timer)
    const interact = () => controller.interact();
    ["pointerdown", "keydown", "wheel", "touchstart"].forEach((type) => {
      win.addEventListener(type, interact, { capture: true, passive: true });
    });

    controller.step();
    const interval = win.setInterval(() => controller.step(), deps.intervalMs || 500);
    controller.unmount = () => win.clearInterval(interval);
    return controller;
  }

  // ----------------------------------------------------
  // EXPORT
  // ----------------------------------------------------

  const LumenSleepTimer = {
    CHOICES,
    MINUTE_OPTIONS,
    parseChoice,
    isCommand,
    normalizePlayback,
    sanitizeReport,
    createSleepTimer,
    createController,
    mount,
    trayEntries,
    reportKey,
    reportOf,
    formatClock,
    badgeText,
    statusText,
    hintText
  };

  if (root) root.LumenSleepTimer = LumenSleepTimer;
  if (typeof module !== "undefined" && module.exports) module.exports = LumenSleepTimer;
})(typeof window !== "undefined" ? window : null);
