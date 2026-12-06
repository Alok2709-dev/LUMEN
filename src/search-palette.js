/* ==========================================================================
   LUMEN 4.2 by Alok Shukla — Search & Play palette (PRO)

   Ctrl/⌘+K (or the titlebar / Everywhere HUD search button, or the global
   Ctrl/⌘+Alt+F shortcut) opens a command palette that finds a song and plays it
   in the best way this listener's setup allows:
     1. Spotify connected with Premium: Spotify search; Enter plays now,
        Ctrl/⌘+Enter adds to the queue (main.js / search-service.js do the calls)
     2. Apple Music on a Mac: searches the Music library; Enter plays the song
     3. Everyone else: LRCLIB search (free, shows which songs have synced lyrics);
        Enter opens the song in the listener's own player ("Open in Spotify",
        never a fake "Play"); LUMEN's normal detection then syncs the lyrics.

   The pure helpers (tier choice, LRCLIB normalisation, LRU cache, LRC parsing)
   load in Node too, for scripts/test/search.test.js. The palette UI is created
   by renderer.js with LumenSearchPalette.create(deps).
   ========================================================================== */

(function (root) {
  "use strict";

  // ----------------------------------------------------
  // PURE HELPERS (no DOM)
  // ----------------------------------------------------

  const TIERS = { SPOTIFY: "spotify", APPLE: "apple-music", LRCLIB: "lrclib" };
  const HANDOFF_TARGETS = ["spotify", "apple-music", "youtube-music"];
  const HANDOFF_SETTING_VALUES = ["auto"].concat(HANDOFF_TARGETS);
  const HANDOFF_NAMES = { spotify: "Spotify", "apple-music": "Apple Music", "youtube-music": "YouTube Music" };
  const QUERY_MAX_CHARS = 200;
  const DEBOUNCE_MS = 180;
  const CACHE_SIZE = 50;
  const DUPLICATE_WINDOW_MS = 2000;
  const LRCLIB_RETRY_DEFAULT_MS = 2000;
  const LRCLIB_RETRY_MAX_MS = 10000;

  // eslint-disable-next-line no-control-regex
  const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g;

  // What the palette searches for: trimmed, no control characters, at most 200 characters
  function cleanQuery(value) {
    if (typeof value !== "string") return "";
    const cleaned = value.slice(0, QUERY_MAX_CHARS * 4).normalize("NFC").replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();
    const chars = Array.from(cleaned);
    return chars.length > QUERY_MAX_CHARS ? chars.slice(0, QUERY_MAX_CHARS).join("").trim() : cleaned;
  }

  function cleanText(value, max) {
    if (typeof value !== "string") return "";
    const text = value.replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();
    return text.length > (max || 300) ? text.slice(0, max || 300) : text;
  }

  // Same song spelled differently ("Don't Stop" / "dont stop!") -> same comparison key
  function normaliseText(value) {
    return String(value || "")
      .normalize("NFKC")
      .toLowerCase()
      .replace(/['’‘`´]/g, "")
      .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
      .trim();
  }

  function cacheKey(tier, query, offset) {
    return `${tier}|${Number(offset) || 0}|${cleanQuery(query).toLowerCase()}`;
  }

  // Least-recently-used cache of search pages (the last 50 queries), with an age limit
  class LruCache {
    constructor(max = CACHE_SIZE, ttlMs = 10 * 60 * 1000, now = () => Date.now()) {
      this.max = max;
      this.ttlMs = ttlMs;
      this.now = now;
      this.map = new Map();
    }
    get(key) {
      const hit = this.map.get(key);
      if (!hit) return undefined;
      this.map.delete(key);
      if (this.now() - hit.at > this.ttlMs) return undefined;
      this.map.set(key, hit);
      return hit.value;
    }
    set(key, value) {
      this.map.delete(key);
      this.map.set(key, { value, at: this.now() });
      while (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
    }
    has(key) {
      return this.map.has(key);
    }
    get size() {
      return this.map.size;
    }
    clear() {
      this.map.clear();
    }
  }

  /**
   * Which search this listener gets.
   * @param {{ service: string, platform: string, spotifyConnected: boolean, spotifyBlocked?: string }} ctx
   *   service: LUMEN's music source ("spotify" | "apple-music" | "universal")
   *   spotifyBlocked: why Spotify's Web API refuses this account this session ("" = it works)
   */
  function selectTier(ctx) {
    const c = ctx || {};
    if (c.service === "apple-music" && c.platform === "darwin") return TIERS.APPLE;
    if (c.spotifyConnected && !c.spotifyBlocked && c.service !== "apple-music") return TIERS.SPOTIFY;
    return TIERS.LRCLIB;
  }

  /**
   * Where a hand-off opens: the "Search opens in" setting, or (auto) the player LUMEN
   * follows right now: the music service, else the app System Media reports.
   */
  function resolveHandoffTarget(setting, ctx) {
    if (HANDOFF_TARGETS.includes(setting)) return setting;
    const c = ctx || {};
    if (c.service === "spotify") return "spotify";
    if (c.service === "apple-music") return "apple-music";
    const device = String(c.device || "").toLowerCase();
    if (/spotify/.test(device)) return "spotify";
    if (/youtube/.test(device)) return "youtube-music";
    if (/apple music|itunes|^music$/.test(device)) return "apple-music";
    return "spotify";
  }

  /**
   * Does LUMEN's music source see the player a hand-off opens (so "press play there and
   * LUMEN syncs the lyrics" is true)? System Media follows any app on Windows and the
   * Spotify / Music apps on macOS; a Spotify connection follows Spotify only while its Web
   * API answers (Premium since February 2026); Apple Music follows the Music app.
   * @param {{ service: string, target: string, platform: string, spotifyReadable: boolean, spotifyConnected: boolean }} ctx
   * @returns {null | { why: string, canSwitch: boolean }}  null = LUMEN follows it;
   *          canSwitch = System Media would follow it
   */
  function handoffFollowGap(ctx) {
    const c = ctx || {};
    const mac = c.platform === "darwin";
    const systemMedia = !mac || c.target === "spotify" || c.target === "apple-music";
    let why;
    if (c.service === "universal") {
      if (systemMedia) return null;
      why = "On macOS, System Media follows the Spotify and Music apps";
    } else if (c.service === "spotify") {
      if (c.target === "spotify" && c.spotifyReadable) return null;
      why = c.target !== "spotify"
        ? "LUMEN follows your Spotify account"
        : c.spotifyConnected ? "LUMEN can't follow Spotify without a Premium connection" : "Spotify isn't connected to LUMEN";
    } else if (c.service === "apple-music") {
      if (c.target === "apple-music" && mac) return null;
      why = "LUMEN follows the Music app";
    } else {
      return null;
    }
    return { why, canSwitch: c.service !== "universal" && systemMedia };
  }

  // One LRCLIB /api/search item -> a result row (untrusted JSON: every field checked)
  function normaliseLrclibItem(item) {
    if (!item || typeof item !== "object") return null;
    const title = cleanText(item.trackName || item.name);
    if (!title) return null;
    const seconds = Number(item.duration);
    const synced = typeof item.syncedLyrics === "string" && item.syncedLyrics.trim() ? item.syncedLyrics : "";
    const plain = typeof item.plainLyrics === "string" && item.plainLyrics.trim() ? item.plainLyrics : "";
    const id = Number(item.id);
    return {
      source: "lrclib",
      id: Number.isFinite(id) ? id : 0,
      title,
      artist: cleanText(item.artistName),
      album: cleanText(item.albumName),
      durationMs: Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : 0,
      instrumental: item.instrumental === true,
      synced: !!synced,
      plain: !!(plain || synced),
      syncedLyrics: synced.length > 200000 ? synced.slice(0, 200000) : synced,
      plainLyrics: plain.length > 200000 ? plain.slice(0, 200000) : plain
    };
  }

  function lyricsRank(r) {
    if (r.synced) return 3;
    if (r.plain) return 2;
    if (r.instrumental) return 1;
    return 0;
  }

  // The same song more than once (same title + artist, a duration within 2 s of one already
  // seen for it) -> one row, keeping the entry with synced lyrics. Order follows LRCLIB's
  // relevance (a better twin takes the first one's place).
  function dedupeResults(results) {
    const groups = []; // { key, durations: [ms], best }
    for (const r of results) {
      if (!r) continue;
      const key = `${normaliseText(r.title)}|${normaliseText(r.artist)}`;
      const group = groups.find((g) => g.key === key && g.durations.some((d) =>
        !d || !r.durationMs || Math.abs(d - r.durationMs) <= DUPLICATE_WINDOW_MS
      ));
      if (!group) {
        groups.push({ key, durations: [r.durationMs], best: r });
        continue;
      }
      group.durations.push(r.durationMs);
      if (lyricsRank(r) > lyricsRank(group.best)) group.best = r;
    }
    return groups.map((g) => g.best);
  }

  function normaliseLrclibResults(list) {
    if (!Array.isArray(list)) return [];
    return dedupeResults(list.slice(0, 50).map(normaliseLrclibItem).filter(Boolean)).slice(0, 20);
  }

  // "[01:02.50][02:10.00] text" -> [{ timeMs, text }], sorted (metadata tags skipped)
  function parseLrc(text, max = 300) {
    const lines = [];
    if (typeof text !== "string") return lines;
    for (const raw of text.split(/\r?\n/)) {
      const stamps = [];
      let rest = raw;
      let m;
      while ((m = /^\s*\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/.exec(rest))) {
        stamps.push(Number(m[1]) * 60000 + Math.round(Number(m[2].replace(":", ".")) * 1000));
        rest = rest.slice(m[0].length);
      }
      if (!stamps.length) continue;
      const lyric = cleanText(rest, 400);
      for (const timeMs of stamps) lines.push({ timeMs, text: lyric });
    }
    lines.sort((a, b) => a.timeMs - b.timeMs);
    return lines.slice(0, max);
  }

  function plainLines(text, max = 300) {
    if (typeof text !== "string") return [];
    return text.split(/\r?\n/).map((l) => cleanText(l, 400)).filter(Boolean).slice(0, max).map((t) => ({ timeMs: -1, text: t }));
  }

  function formatDuration(ms) {
    const total = Math.max(0, Math.round((Number(ms) || 0) / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = String(total % 60).padStart(2, "0");
    return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
  }

  // LRCLIB answers 503 + Retry-After when it is saturated (seconds; 1 s is typical)
  function parseRetryAfter(value) {
    const n = Number(value);
    if (value === null || value === undefined || value === "" || !Number.isFinite(n) || n < 0) return LRCLIB_RETRY_DEFAULT_MS;
    return Math.max(500, Math.min(LRCLIB_RETRY_MAX_MS, Math.round(n * 1000)));
  }

  // What a hand-off searches for in the listener's player: "Title Artist"
  function handoffQueryFor(result) {
    if (!result) return "";
    return cleanQuery(`${result.title || ""} ${result.artist || ""}`);
  }

  const core = {
    TIERS,
    HANDOFF_TARGETS,
    HANDOFF_SETTING_VALUES,
    HANDOFF_NAMES,
    QUERY_MAX_CHARS,
    DEBOUNCE_MS,
    cleanQuery,
    normaliseText,
    cacheKey,
    LruCache,
    selectTier,
    resolveHandoffTarget,
    handoffFollowGap,
    normaliseLrclibItem,
    normaliseLrclibResults,
    dedupeResults,
    parseLrc,
    plainLines,
    formatDuration,
    parseRetryAfter,
    handoffQueryFor
  };

  // ----------------------------------------------------
  // THE PALETTE (browser only)
  // ----------------------------------------------------

  const SVG_NS = "http://www.w3.org/2000/svg";
  const ICONS = {
    search: "M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zM20 20l-4.9-4.9",
    note: "M9 17.5V6.2l10-2.2v11.2M9 17.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0zm10-2.3a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0z",
    lyrics: "M5 7h14M5 11h10M5 15h12M5 19h7",
    more: "M12 5v14M5 12h14",
    open: "M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5",
    offline: "M2 8.8a15 15 0 0 1 20 0M5.5 12.4a10 10 0 0 1 13 0M9 16a5 5 0 0 1 6 0M12 19.5h.01M3 3l18 18",
    wait: "M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z",
    alert: "M12 8v5M12 16.5h.01M10.3 3.9 2.4 17.6A2 2 0 0 0 4.1 20.6h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"
  };

  function icon(name, cls) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    if (cls) svg.setAttribute("class", cls);
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", ICONS[name] || "");
    svg.appendChild(path);
    return svg;
  }

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  /**
   * @param {object} deps  supplied by renderer.js (LUMEN 4.2 block)
   *   lumen, getSettings(), getMode(), getService(), getPlatform(), getNowPlayingDevice(),
   *   getSpotifyPolicy() -> { code, source }, canUsePro(), showProModal(), toast(msg),
   *   switchMode(mode), saveSettings(patch), lrclibHeaders(), onSpotifyPolicy(code, source) -> bool,
   *   isPointerHeld() -> bool (the Everywhere HUD / toast holds the mouse)
   */
  function create(deps) {
    const lumen = deps.lumen;
    const platform = (deps.getPlatform && deps.getPlatform()) || "win32";
    const isMac = platform === "darwin";
    const MOD = isMac ? "⌘" : "Ctrl";
    const ENTER = "↵";
    const settings = () => deps.getSettings() || {};
    const mode = () => deps.getMode() || "desktop";

    // ---------- state ----------
    let isOpen = false;
    let opening = false;
    let tier = TIERS.LRCLIB; // the tier the shown results came from
    let items = []; // { kind: "result" | "more" | "handoff", r?, target?, query? }
    let selected = -1;
    let navMode = false; // arrows used since the last edit: Space previews instead of typing
    let previewIndex = -1;
    let shownQuery = "";
    let shownOffsetNext = null;
    let seq = 0;
    let debounceTimer = null;
    let retryTimer = null;
    let lrclibCtl = null;
    let pendingActivate = null; // Enter pressed before the results arrived: { queue }
    let actionBusy = false;
    let spotifyBlocked = ""; // a refused Spotify search this session: use LRCLIB
    let spotifyPlayBlocked = ""; // search works, playback refused (no Premium): Enter hands off
    let spotifyRetryUntil = 0;
    let lastFocus = null;
    let lastPointerAssert = 0;
    const cache = new LruCache(CACHE_SIZE);

    // ---------- DOM ----------
    const rootEl = el("div", "lsp-root");
    rootEl.id = "searchPalette";
    rootEl.hidden = true;
    const backdrop = el("div", "lsp-backdrop");
    const card = el("div", "lsp-card");
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "true");
    card.setAttribute("aria-labelledby", "lspTitle");
    const title = el("h2", "lsp-sr", "Search & Play");
    title.id = "lspTitle";

    const head = el("div", "lsp-head");
    const glass = icon("search", "lsp-glass");
    const input = el("input", "lsp-input");
    input.id = "lspInput";
    input.type = "text";
    input.placeholder = "Search songs or artists";
    input.spellcheck = false;
    input.autocomplete = "off";
    input.maxLength = QUERY_MAX_CHARS * 2;
    input.setAttribute("role", "combobox");
    input.setAttribute("aria-autocomplete", "list");
    input.setAttribute("aria-expanded", "false");
    input.setAttribute("aria-controls", "lspList");
    input.setAttribute("aria-describedby", "lspFootHint");
    input.setAttribute("aria-label", "Search songs or artists");
    const chip = el("span", "lsp-chip");
    chip.id = "lspChip";
    const chipDot = el("span", "lsp-chip-dot");
    const chipText = el("span", "lsp-chip-text");
    chip.append(chipDot, chipText);
    const escBtn = el("button", "lsp-esc", "Esc");
    escBtn.type = "button";
    escBtn.setAttribute("aria-label", "Close search");
    head.append(glass, input, chip, escBtn);
    const progress = el("div", "lsp-progress");
    progress.setAttribute("aria-hidden", "true");

    const banner = el("div", "lsp-banner");
    banner.hidden = true;
    banner.setAttribute("role", "note");

    const body = el("div", "lsp-body");
    const list = el("ul", "lsp-list");
    list.id = "lspList";
    list.setAttribute("role", "listbox");
    list.setAttribute("aria-label", "Search results");
    const stateBox = el("div", "lsp-state");
    stateBox.hidden = true;
    body.append(list, stateBox);

    const foot = el("div", "lsp-foot");
    const footLeft = el("div", "lsp-foot-left");
    const footTarget = el("span", "lsp-foot-target");
    footTarget.id = "lspFootHint";
    const changeBtn = el("button", "lsp-link", "Change");
    changeBtn.type = "button";
    changeBtn.setAttribute("aria-label", "Change where search opens songs (Settings)");
    footLeft.append(footTarget, changeBtn);
    const footKeys = el("div", "lsp-keys");
    footKeys.setAttribute("aria-hidden", "true");
    foot.append(footLeft, footKeys);

    const live = el("div", "lsp-sr");
    live.setAttribute("aria-live", "polite");
    live.setAttribute("role", "status");

    card.append(title, head, progress, banner, body, foot, live);
    rootEl.append(backdrop, card);
    (document.getElementById("appContainer") || document.body).appendChild(rootEl);

    // ---------- tier / labels ----------
    function spotifyReadBlock() {
      const p = deps.getSpotifyPolicy ? deps.getSpotifyPolicy() : null;
      return p && p.code && p.source === "read" ? p.code : "";
    }

    function baseTier() {
      return selectTier({
        service: deps.getService(),
        platform,
        spotifyConnected: !!settings().connected,
        spotifyBlocked: spotifyBlocked || spotifyReadBlock()
      });
    }

    function handoffTarget() {
      return resolveHandoffTarget(settings().searchHandoff, {
        service: deps.getService(),
        device: deps.getNowPlayingDevice ? deps.getNowPlayingDevice() : ""
      });
    }

    function playsDirectly(t) {
      return (t === TIERS.SPOTIFY && !spotifyPlayBlocked) || t === TIERS.APPLE;
    }

    function actionLabel(t, item) {
      if (!item) return "";
      if (item.kind === "more") return "Load";
      if (item.kind === "handoff") return `Open in ${HANDOFF_NAMES[item.target]}`;
      if (item.r.source === "spotify") return spotifyPlayBlocked ? "Open in Spotify" : "Play";
      if (item.r.source === "apple-music") return "Play";
      return `Open in ${HANDOFF_NAMES[handoffTarget()]}`;
    }

    function renderChip(t) {
      const name = HANDOFF_NAMES[handoffTarget()];
      const copy = {
        [TIERS.SPOTIFY]: spotifyPlayBlocked
          ? ["SPOTIFY · OPEN", "Searching Spotify. Playing from LUMEN needs Spotify Premium, so Enter opens the song in Spotify."]
          : ["SPOTIFY · PLAY", `Searching Spotify. Enter plays on your Spotify device, ${MOD}+Enter adds to the queue.`],
        [TIERS.APPLE]: ["MUSIC · PLAY", "Searching your Music library. Enter plays the song in Music."],
        [TIERS.LRCLIB]: ["LRCLIB · OPEN", `Searching LRCLIB, the free synced-lyrics library. Enter opens the song in ${name}.`]
      }[t];
      chip.dataset.tier = t;
      chip.classList.toggle("lsp-chip-handoff", !playsDirectly(t));
      chipText.textContent = copy[0];
      chip.title = copy[1];
      return copy[1];
    }

    function keyHint(keys, label) {
      const wrap = el("span", "lsp-key");
      for (const k of keys) wrap.appendChild(el("kbd", null, k));
      wrap.appendChild(el("span", "lsp-key-label", label));
      return wrap;
    }

    function renderFoot(t) {
      const name = HANDOFF_NAMES[handoffTarget()];
      let target;
      if (t === TIERS.SPOTIFY && !spotifyPlayBlocked) target = "Plays on your Spotify device";
      else if (t === TIERS.APPLE) target = "Plays from your Music library";
      else if (t === TIERS.SPOTIFY) target = "Opens in Spotify · playing needs Premium";
      else target = `Opens in ${name}`;
      footTarget.textContent = target;
      changeBtn.hidden = t !== TIERS.LRCLIB;
      const keys = [keyHint(["↑", "↓"], "Select")];
      if (playsDirectly(t)) {
        keys.push(keyHint([ENTER], "Play"));
        if (t === TIERS.SPOTIFY) keys.push(keyHint([MOD, ENTER], "Queue"));
      } else {
        keys.push(keyHint([ENTER], "Open"));
      }
      if (t === TIERS.LRCLIB) keys.push(keyHint(["Space"], "Lyrics"));
      keys.push(keyHint(["Esc"], "Close"));
      footKeys.replaceChildren(...keys);
    }

    function setTierUI(t) {
      tier = t;
      rootEl.dataset.tier = t;
      const description = renderChip(t);
      renderFoot(t);
      return description;
    }

    function announce(text) {
      live.textContent = "";
      // A fresh text node each time so repeated messages are read again
      setTimeout(() => { live.textContent = text; }, 30);
    }

    function setBanner(kind, text, action) {
      if (!text) {
        banner.hidden = true;
        banner.textContent = "";
        return;
      }
      banner.hidden = false;
      banner.dataset.kind = kind || "info";
      banner.replaceChildren(icon(kind === "warn" ? "alert" : "note", "lsp-banner-icon"), el("span", "lsp-banner-text", text));
      if (action) {
        const b = el("button", "lsp-link lsp-banner-btn", action.label);
        b.type = "button";
        b.addEventListener("click", action.onClick);
        banner.appendChild(b);
      }
    }

    // ---------- does LUMEN follow the player a hand-off opens? (handoffFollowGap) ----------
    // If not, the palette says so instead of promising synced lyrics, and offers System
    // Media (free, no setup) when that would follow the player.
    const SPOTIFY_UNREADABLE = ["premium-required", "app-not-allowed", "auth-expired", "not-connected"];

    function followNote(target) {
      const connected = !!settings().connected;
      const gap = handoffFollowGap({
        service: deps.getService(),
        target,
        platform,
        spotifyConnected: connected,
        spotifyReadable: connected && !spotifyReadBlock() && !SPOTIFY_UNREADABLE.includes(spotifyBlocked)
      });
      if (!gap) return null;
      const name = HANDOFF_NAMES[target] || "that app";
      const canSwitch = gap.canSwitch && typeof deps.useSystemMedia === "function";
      return {
        text: `${gap.why}, so it won't sync songs you open in ${name}.${canSwitch ? " System Media can (free, no setup)." : ""}`,
        short: canSwitch ? "Switch LUMEN to System Media to sync its lyrics." : `LUMEN can't sync its lyrics from ${name}.`,
        canSwitch
      };
    }

    function useSystemMedia() {
      try {
        deps.useSystemMedia();
      } catch {}
      setBanner("info", "LUMEN now follows System Media: songs you open sync their lyrics.");
      announce("LUMEN now follows System Media.");
      input.focus({ preventScroll: true });
    }

    // The banner for LRCLIB hand-offs: a fallback warning and / or the follow note
    function setHandoffBanner(warning) {
      const note = followNote(handoffTarget());
      // After a fallback warning, the short form (the warning already says why)
      const tail = !note ? "" : !warning ? note.text
        : note.canSwitch ? "To sync their lyrics, LUMEN needs System Media (free, no setup)." : note.short;
      const text = [warning, tail].filter(Boolean).join(" ");
      const action = note && note.canSwitch ? { label: "Use System Media", onClick: useSystemMedia } : null;
      setBanner(warning ? "warn" : "info", text, action);
    }

    function setLoading(on) {
      rootEl.classList.toggle("lsp-loading", !!on);
    }

    // ---------- states (intro / skeleton / empty / error) ----------
    function clearList() {
      items = [];
      selected = -1;
      previewIndex = -1;
      list.replaceChildren();
      input.setAttribute("aria-expanded", "false");
      input.removeAttribute("aria-activedescendant");
    }

    function showState(kind, heading, text, actions) {
      clearList();
      stateBox.hidden = false;
      stateBox.dataset.kind = kind;
      const iconName = { intro: "search", empty: "search", offline: "offline", busy: "wait", error: "alert" }[kind] || "search";
      const parts = [el("div", "lsp-state-icon"), el("div", "lsp-state-title", heading)];
      parts[0].appendChild(icon(iconName));
      if (text) parts.push(el("p", "lsp-state-text", text));
      if (actions && actions.length) {
        const row = el("div", "lsp-state-actions");
        for (const a of actions) {
          const b = el("button", a.primary ? "lsp-btn lsp-btn-primary" : "lsp-btn", a.label);
          b.type = "button";
          b.addEventListener("click", a.onClick);
          row.appendChild(b);
        }
        parts.push(row);
      }
      stateBox.replaceChildren(...parts);
    }

    function hideState() {
      stateBox.hidden = true;
      stateBox.replaceChildren();
    }

    function showIntro() {
      shownQuery = "";
      setBanner();
      const t = baseTier();
      const description = setTierUI(t);
      const name = HANDOFF_NAMES[handoffTarget()];
      if (t === TIERS.SPOTIFY && !spotifyPlayBlocked) {
        showState("intro", "Search Spotify", `Enter plays the song on your Spotify device. ${MOD}+Enter adds it to the queue.`);
      } else if (t === TIERS.SPOTIFY) {
        showState("intro", "Search Spotify", "Enter opens the song in Spotify. Playing straight from LUMEN needs Spotify Premium.");
      } else if (t === TIERS.APPLE) {
        showState("intro", "Search your Music library", "Enter plays the song in Music. Songs that aren't in your library open in Apple Music.");
      } else {
        const note = followNote(handoffTarget());
        showState("intro", "Find any song", note
          ? `LUMEN searches LRCLIB's synced lyrics. Enter opens the song in ${name}.`
          : `LUMEN searches LRCLIB's synced lyrics. Enter opens the song in ${name}; press play there and LUMEN syncs the lyrics.`);
        setHandoffBanner("");
      }
      announce(description);
    }

    function showSkeleton() {
      hideState();
      items = [];
      selected = -1;
      previewIndex = -1;
      input.removeAttribute("aria-activedescendant");
      const rows = [];
      for (let i = 0; i < 4; i++) {
        const li = el("li", "lsp-row lsp-skeleton");
        li.setAttribute("aria-hidden", "true");
        li.append(el("span", "lsp-thumb"), el("span", "lsp-sk-lines"));
        li.lastChild.append(el("span", "lsp-sk-line"), el("span", "lsp-sk-line lsp-sk-short"));
        rows.push(li);
      }
      list.replaceChildren(...rows);
    }

    // ---------- results ----------
    function rowLabel(item) {
      if (item.kind === "more") return "Show more results";
      if (item.kind === "handoff") return `Open “${item.query}” in ${HANDOFF_NAMES[item.target]}`;
      const r = item.r;
      const bits = [r.title];
      if (r.artist) bits.push(`by ${r.artist}`);
      if (r.album) bits.push(`from ${r.album}`);
      if (r.durationMs) bits.push(formatDuration(r.durationMs));
      if (r.synced) bits.push("synced lyrics");
      else if (r.instrumental) bits.push("instrumental");
      else if (r.plain) bits.push("lyrics");
      if (r.explicit) bits.push("explicit");
      return bits.join(", ");
    }

    function badge(cls, text, label) {
      const b = el("span", `lsp-badge ${cls}`, text);
      if (label) b.title = label;
      return b;
    }

    function buildRow(item, index) {
      const li = el("li", "lsp-row");
      li.id = `lsp-opt-${index}`;
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", "false");
      li.setAttribute("aria-label", rowLabel(item));
      li.dataset.index = String(index);
      const thumb = el("span", "lsp-thumb");
      const main = el("span", "lsp-main");
      const side = el("span", "lsp-side");

      if (item.kind === "more" || item.kind === "handoff") {
        li.classList.add(item.kind === "more" ? "lsp-row-more" : "lsp-row-handoff");
        thumb.appendChild(icon(item.kind === "more" ? "more" : "open"));
        main.appendChild(el("span", "lsp-title", item.kind === "more" ? "Show more results" : `Open “${item.query}” in ${HANDOFF_NAMES[item.target]}`));
        main.appendChild(el("span", "lsp-meta", item.kind === "more" ? "Next 10 from Spotify" : "Search there instead"));
      } else {
        const r = item.r;
        li.dataset.source = r.source;
        if (r.image) {
          const img = el("img");
          img.alt = "";
          img.loading = "lazy";
          img.decoding = "async";
          img.referrerPolicy = "no-referrer";
          img.addEventListener("error", () => { img.remove(); thumb.appendChild(icon("note")); }, { once: true });
          img.src = r.image;
          thumb.appendChild(img);
        } else {
          thumb.appendChild(icon(r.source === "lrclib" && (r.synced || r.plain) ? "lyrics" : "note"));
          if (r.synced) thumb.classList.add("lsp-thumb-synced");
        }
        main.appendChild(el("span", "lsp-title", r.title));
        const meta = [r.artist, r.album].filter(Boolean).join(" · ");
        main.appendChild(el("span", "lsp-meta", meta || (r.source === "lrclib" ? "LRCLIB" : "")));
        const badges = el("span", "lsp-badges");
        if (r.explicit) badges.appendChild(badge("lsp-badge-e", "E", "Explicit"));
        if (r.source === "lrclib") {
          if (r.synced) badges.appendChild(badge("lsp-badge-synced", "Synced lyrics"));
          else if (r.instrumental) badges.appendChild(badge("lsp-badge-inst", "Instrumental"));
          else if (r.plain) badges.appendChild(badge("lsp-badge-plain", "Lyrics"));
        } else if (r.source === "apple-music") {
          badges.appendChild(badge("lsp-badge-plain", "In library"));
        }
        if (r.playable === false) badges.appendChild(badge("lsp-badge-plain", "Unavailable", "Spotify can't play this song in your country"));
        if (badges.childNodes.length) side.appendChild(badges);
        if (r.durationMs) side.appendChild(el("span", "lsp-dur", formatDuration(r.durationMs)));
        if (r.source === "lrclib" && (r.synced || r.plain)) {
          const peek = el("span", "lsp-peek");
          peek.title = "Preview lyrics (Space)";
          peek.setAttribute("aria-hidden", "true");
          peek.appendChild(icon("lyrics"));
          peek.addEventListener("click", (e) => {
            e.stopPropagation();
            select(index, false);
            togglePreview(index);
          });
          side.appendChild(peek);
        }
      }
      const act = el("span", "lsp-act");
      act.setAttribute("aria-hidden", "true");
      act.append(el("kbd", null, ENTER), el("span", "lsp-act-label", actionLabel(tier, item)));
      side.appendChild(act);
      li.append(thumb, main, side);
      return li;
    }

    function renderItems(newItems, opts = {}) {
      hideState();
      const keepFrom = opts.appendFrom;
      closePreview();
      items = newItems;
      if (keepFrom === undefined) {
        selected = -1;
        list.scrollTop = 0;
        list.replaceChildren(...items.map(buildRow));
      } else {
        // "Show more": swap the old "more" row for the new page
        const old = list.querySelector(".lsp-row-more");
        if (old) old.remove();
        selected = -1; // the selected "more" row is gone: select its replacement afresh
        for (let i = keepFrom; i < items.length; i++) list.appendChild(buildRow(items[i], i));
      }
      input.setAttribute("aria-expanded", items.length ? "true" : "false");
      select(items.length ? (keepFrom !== undefined ? Math.min(keepFrom, items.length - 1) : 0) : -1, keepFrom !== undefined);
    }

    function rowAt(index) {
      return list.querySelector(`#lsp-opt-${index}`);
    }

    function select(index, scroll = true) {
      if (index === selected && index >= 0) return;
      const prev = rowAt(selected);
      if (prev) {
        prev.classList.remove("lsp-selected");
        prev.setAttribute("aria-selected", "false");
      }
      if (previewIndex !== -1 && previewIndex !== index) closePreview();
      selected = index;
      const row = rowAt(index);
      if (!row) {
        input.removeAttribute("aria-activedescendant");
        return;
      }
      row.classList.add("lsp-selected");
      row.setAttribute("aria-selected", "true");
      input.setAttribute("aria-activedescendant", row.id);
      if (scroll) ensureVisible(row);
    }

    // Scrolls the result list only (scrollIntoView could also move LUMEN's window content)
    function ensureVisible(row) {
      const top = row.offsetTop;
      const bottom = top + row.offsetHeight;
      if (top < list.scrollTop) list.scrollTop = Math.max(0, top - 6);
      else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight + 6;
    }

    function move(delta) {
      if (!items.length) return;
      const n = items.length;
      const next = selected < 0 ? (delta > 0 ? 0 : n - 1) : (selected + delta + n * 10) % n;
      select(next);
    }

    // ---------- lyrics preview (Space) ----------
    function closePreview() {
      const row = rowAt(previewIndex);
      if (row) {
        row.classList.remove("lsp-previewing");
        const pv = row.querySelector(".lsp-preview");
        if (pv) pv.remove();
      }
      previewIndex = -1;
    }

    function togglePreview(index) {
      const item = items[index];
      if (!item || item.kind !== "result" || item.r.source !== "lrclib") return false;
      if (previewIndex === index) {
        closePreview();
        announce("Lyrics preview closed");
        return true;
      }
      closePreview();
      const r = item.r;
      const row = rowAt(index);
      if (!row) return false;
      const lines = r.synced ? parseLrc(r.syncedLyrics) : plainLines(r.plainLyrics);
      const pv = el("div", "lsp-preview");
      pv.setAttribute("aria-hidden", "true");
      pv.addEventListener("click", (e) => e.stopPropagation());
      const headText = r.synced ? "Synced lyrics" : r.plain ? "Lyrics" : "Instrumental";
      pv.appendChild(el("div", "lsp-preview-head", `${headText} · ${r.title}`));
      const scroller = el("div", "lsp-preview-lines");
      if (!lines.length) {
        scroller.appendChild(el("div", "lsp-pv-line lsp-pv-empty", r.instrumental ? "Instrumental track · no lyrics" : "No lyrics text"));
      }
      for (const line of lines) {
        const row2 = el("div", "lsp-pv-line");
        if (line.timeMs >= 0) row2.appendChild(el("span", "lsp-pv-time", formatDuration(line.timeMs)));
        row2.appendChild(el("span", "lsp-pv-text", line.text || "♪"));
        scroller.appendChild(row2);
      }
      pv.appendChild(scroller);
      row.appendChild(pv);
      row.classList.add("lsp-previewing");
      previewIndex = index;
      ensureVisible(row);
      announce(`Lyrics preview: ${r.title}. ${lines.slice(0, 2).map((l) => l.text).join(". ")}`);
      return true;
    }

    // ---------- searching ----------
    function abortSearches() {
      clearTimeout(debounceTimer);
      clearTimeout(retryTimer);
      debounceTimer = null;
      retryTimer = null;
      seq++;
      if (lrclibCtl) lrclibCtl.abort();
      lrclibCtl = null;
      setLoading(false);
    }

    function effectiveTier() {
      const t = baseTier();
      if (t === TIERS.SPOTIFY && spotifyRetryUntil > Date.now()) return TIERS.LRCLIB;
      return t;
    }

    function onInput() {
      navMode = false;
      pendingActivate = null;
      const q = cleanQuery(input.value);
      clearTimeout(debounceTimer);
      clearTimeout(retryTimer);
      debounceTimer = null;
      retryTimer = null;
      if (!q) {
        abortSearches();
        showIntro();
        return;
      }
      const t = effectiveTier();
      const hit = cache.get(cacheKey(t, q, 0));
      if (hit) {
        seq++; // anything in flight is now stale
        if (lrclibCtl) lrclibCtl.abort();
        setLoading(false);
        showResults(t, q, hit, {});
        return;
      }
      if (!items.length || stateBox.hidden === false) showSkeleton();
      setLoading(true);
      debounceTimer = setTimeout(() => runSearch(q, 0), DEBOUNCE_MS);
    }

    function flushPendingSearch() {
      if (!debounceTimer) return;
      clearTimeout(debounceTimer);
      debounceTimer = null;
      runSearch(cleanQuery(input.value), 0);
    }

    async function runSearch(q, offset, opts = {}) {
      debounceTimer = null;
      if (!q || !isOpen) return;
      if (!deps.canUsePro()) {
        refuseNotPro();
        return;
      }
      const mySeq = ++seq;
      const t = effectiveTier();
      const bannerNote = baseTier() === TIERS.SPOTIFY && t === TIERS.LRCLIB
        ? `Spotify asked LUMEN to wait ${Math.ceil((spotifyRetryUntil - Date.now()) / 1000)} s. Showing LRCLIB results meanwhile; Enter opens them in Spotify.`
        : "";
      setLoading(true);
      let res;
      if (t === TIERS.SPOTIFY) res = await searchSpotify(q, offset);
      else if (t === TIERS.APPLE) res = await searchApple(q);
      else res = await searchLrclib(q);
      if (mySeq !== seq || !isOpen) return; // a newer search (or close) replaced this one

      // Spotify refused this account (no Premium, Client ID not allowed, signed out):
      // explain once, then search LRCLIB for the same text and hand songs off instead
      if (t === TIERS.SPOTIFY && res && !res.ok && res.fallback) {
        spotifyBlocked = res.code || "blocked";
        if (res.errorCode && deps.onSpotifyPolicy) deps.onSpotifyPolicy(res.errorCode, "read");
        const why = res.code === "premium-required"
          ? "Spotify search needs Spotify Premium"
          : res.code === "app-not-allowed"
            ? "Spotify blocked this Client ID for your account"
            : res.code === "auth-expired"
              ? "Spotify sign-in expired"
              : "Spotify isn't available";
        cache.clear();
        runSearchFallback(q, `${why}. Showing LRCLIB results; Enter opens them in ${HANDOFF_NAMES[handoffTarget()]}.`);
        return;
      }
      if (t === TIERS.SPOTIFY && res && res.code === "rate-limited") {
        spotifyRetryUntil = Date.now() + (Number(res.retryAfterMs) || 5000);
        runSearchFallback(q, `Spotify asked LUMEN to wait ${Math.ceil((Number(res.retryAfterMs) || 5000) / 1000)} s. Showing LRCLIB results meanwhile; Enter opens them in Spotify.`);
        return;
      }
      if (t === TIERS.APPLE && res && res.code === "unsupported") {
        runSearchFallback(q, "");
        return;
      }
      setLoading(false);
      handleResult(t, q, offset, res, { banner: bannerNote, append: opts.append });
    }

    async function runSearchFallback(q, note) {
      const mySeq = ++seq;
      setLoading(true);
      const res = await searchLrclib(q);
      if (mySeq !== seq || !isOpen) return;
      setLoading(false);
      handleResult(TIERS.LRCLIB, q, 0, res, { banner: note });
    }

    function handleResult(t, q, offset, res, opts) {
      if (!res || res.code === "aborted") return;
      if (res.code === "pro-required") {
        refuseNotPro();
        return;
      }
      if (!res.ok) {
        setTierUI(t);
        showError(t, q, res);
        return;
      }
      const page = { results: res.results || [], nextOffset: res.nextOffset ?? null };
      cache.set(cacheKey(t, q, offset), page);
      if (opts.append && offset > 0 && shownQuery === q) {
        const base = items.filter((it) => it.kind === "result");
        const seen = new Set(base.map((it) => it.r.id));
        const fresh = page.results.filter((r) => !seen.has(r.id)).map((r) => ({ kind: "result", r }));
        const next = base.concat(fresh);
        shownOffsetNext = page.nextOffset;
        if (page.nextOffset !== null) next.push({ kind: "more" });
        renderItems(next, { appendFrom: base.length });
        announce(`${fresh.length} more results`);
        return;
      }
      showResults(t, q, page, opts);
    }

    function showResults(t, q, page, opts) {
      setTierUI(t);
      if (t === TIERS.LRCLIB) setHandoffBanner(opts.banner || "");
      else setBanner(opts.banner ? "warn" : "", opts.banner || "");
      shownQuery = q;
      shownOffsetNext = page.nextOffset;
      const next = page.results.map((r) => ({ kind: "result", r }));
      if (t === TIERS.SPOTIFY && page.nextOffset !== null) next.push({ kind: "more" });
      if (t === TIERS.APPLE) next.push({ kind: "handoff", target: "apple-music", query: q });
      if (t === TIERS.LRCLIB && next.length) next.push({ kind: "handoff", target: handoffTarget(), query: q });
      if (!page.results.length) {
        const target = t === TIERS.APPLE ? "apple-music" : handoffTarget();
        const where = HANDOFF_NAMES[target];
        showState("empty", `No matches for “${q}”`,
          t === TIERS.APPLE ? "It isn't in your Music library." : `Try fewer words, or search ${where} directly.`,
          [{ label: `Open in ${where}`, primary: true, onClick: () => handoff(target, q, {}) }]);
        items = [{ kind: "handoff", target, query: q }];
        announce(`No matches. Enter opens “${q}” in ${where}.`);
        if (pendingActivate) {
          pendingActivate = null;
        }
        return;
      }
      renderItems(next);
      const n = page.results.length;
      announce(`${n} result${n === 1 ? "" : "s"}. ${actionLabel(t, next[0])} with Enter.`);
      if (pendingActivate) {
        const p = pendingActivate;
        pendingActivate = null;
        activate(0, p);
      }
    }

    function showError(t, q, res) {
      pendingActivate = null;
      shownQuery = q; // Enter now answers this state (its action / Try again)
      const retry = { label: "Try again", primary: true, onClick: () => { showSkeleton(); runSearch(q, 0); } };
      if (res.code === "offline" || (typeof navigator !== "undefined" && navigator.onLine === false)) {
        showState("offline", "You're offline", "Connect to the internet, then search again.", [retry]);
        announce("You're offline");
        return;
      }
      if (res.code === "rate-limited") {
        const secs = Math.max(1, Math.ceil((Number(res.retryAfterMs) || LRCLIB_RETRY_DEFAULT_MS) / 1000));
        if (t === TIERS.LRCLIB && !res.retried) {
          showState("busy", "LRCLIB is busy", `Trying again in ${secs} s…`);
          announce(`LRCLIB is busy. Trying again in ${secs} seconds.`);
          const mySeq = seq;
          retryTimer = setTimeout(async () => {
            if (mySeq !== seq || !isOpen) return;
            const again = await searchLrclib(q);
            if (mySeq !== seq || !isOpen) return;
            if (again && again.code === "rate-limited") again.retried = true;
            handleResult(TIERS.LRCLIB, q, 0, again, {});
          }, Number(res.retryAfterMs) || LRCLIB_RETRY_DEFAULT_MS);
          return;
        }
        showState("busy", t === TIERS.LRCLIB ? "LRCLIB is busy right now" : "Too many searches", "Give it a moment, then try again.", [retry]);
        announce("Search is busy. Try again in a moment.");
        return;
      }
      if (res.code === "not-running") {
        showState("empty", "Music isn't open", res.error || "Open the Music app to search your library.",
          [{ label: "Open in Apple Music", primary: true, onClick: () => handoff("apple-music", q, {}) }]);
        items = [{ kind: "handoff", target: "apple-music", query: q }];
        announce("Music isn't open.");
        return;
      }
      const actions = [retry];
      if (t === TIERS.APPLE) actions.push({ label: "Open in Apple Music", onClick: () => handoff("apple-music", q, {}) });
      showState("error", res.code === "timeout" ? "Search took too long" : "Search failed", res.error || "Something went wrong.", actions);
      announce(res.error || "Search failed");
    }

    async function searchLrclib(q) {
      if (lrclibCtl) lrclibCtl.abort(); // one LRCLIB request at a time
      const ctl = new AbortController();
      lrclibCtl = ctl;
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, 9000);
      try {
        if (typeof navigator !== "undefined" && navigator.onLine === false) return { ok: false, code: "offline" };
        const url = new URL("https://lrclib.net/api/search");
        url.searchParams.set("q", q);
        const res = await fetch(url.toString(), { headers: deps.lrclibHeaders(), signal: ctl.signal });
        if (res.status === 503 || res.status === 429) {
          return { ok: false, code: "rate-limited", retryAfterMs: parseRetryAfter(res.headers.get("retry-after")) };
        }
        if (!res.ok) return { ok: false, code: "server", error: `LRCLIB answered HTTP ${res.status}. Try again in a moment.` };
        const json = await res.json();
        return { ok: true, results: normaliseLrclibResults(json) };
      } catch (err) {
        if (ctl.signal.aborted && !timedOut) return { ok: false, code: "aborted" };
        if (timedOut) return { ok: false, code: "timeout", error: "LRCLIB didn't answer in time." };
        return { ok: false, code: (typeof navigator !== "undefined" && navigator.onLine === false) ? "offline" : "network", error: "Couldn't reach LRCLIB. Check your connection and try again." };
      } finally {
        clearTimeout(timer);
        if (lrclibCtl === ctl) lrclibCtl = null;
      }
    }

    async function searchSpotify(q, offset) {
      try {
        return await lumen.searchSpotify({ query: q, offset });
      } catch (err) {
        return { ok: false, code: "failed", error: String((err && err.message) || err) };
      }
    }

    async function searchApple(q) {
      try {
        return await lumen.searchAppleMusic({ query: q });
      } catch (err) {
        return { ok: false, code: "failed", error: String((err && err.message) || err) };
      }
    }

    function loadMore() {
      if (shownOffsetNext === null || !shownQuery) return;
      const row = list.querySelector(".lsp-row-more .lsp-title");
      if (row) row.textContent = "Loading…";
      runSearch(shownQuery, shownOffsetNext, { append: true });
    }

    // ---------- actions ----------
    function refuseNotPro() {
      close();
      if (mode() === "pill") deps.toast("Search & Play is a LUMEN Pro feature");
      else deps.showProModal();
    }

    function inlineStatus(text) {
      setBanner("info", text);
      announce(text);
    }

    async function activate(index, opts = {}) {
      const item = items[index];
      if (!item || actionBusy) return;
      const queue = !!opts.queue;
      if (item.kind === "more") {
        loadMore();
        return;
      }
      if (item.kind === "handoff") {
        await handoff(item.target, item.query, {});
        return;
      }
      const r = item.r;
      if (r.source === "spotify") {
        if (spotifyPlayBlocked) {
          if (queue) {
            inlineStatus("Adding to the queue needs Spotify Premium. Enter opens the song in Spotify.");
            return;
          }
          await handoff("spotify", handoffQueryFor(r), { trackId: r.id, title: r.title });
          return;
        }
        await playSpotify(r, queue);
        return;
      }
      if (r.source === "apple-music") {
        if (queue) {
          inlineStatus("Music doesn't let other apps add to Up Next. Enter plays the song now.");
          return;
        }
        await playApple(r);
        return;
      }
      if (queue) {
        inlineStatus(`Queueing from LUMEN needs a Spotify Premium connection. Enter opens the song in ${HANDOFF_NAMES[handoffTarget()]}.`);
        return;
      }
      await handoff(handoffTarget(), handoffQueryFor(r), { title: r.title });
    }

    async function playSpotify(r, queue) {
      actionBusy = true;
      rootEl.classList.add("lsp-busy");
      let res;
      // A song chosen to play now (not queued): tell LUMEN first (the sleep timer's
      // "End of this song" moves to it instead of pausing it on the track change)
      if (!queue && deps.onPlayChosen) {
        try { deps.onPlayChosen(); } catch {}
      }
      try {
        res = await lumen.searchSpotifyPlay({ uri: r.uri, action: queue ? "queue" : "play" });
      } catch (err) {
        res = { ok: false, code: "failed", error: String((err && err.message) || err) };
      } finally {
        actionBusy = false;
        rootEl.classList.remove("lsp-busy");
      }
      if (!isOpen) return;
      if (res && res.ok) {
        if (queue) {
          inlineStatus(`Added to queue: ${r.title}`);
          const row = rowAt(selected);
          if (row) {
            row.classList.remove("lsp-flash");
            void row.offsetWidth;
            row.classList.add("lsp-flash");
          }
          return;
        }
        close();
        deps.toast(`Playing “${r.title}”${res.device ? ` on ${res.device}` : ""}`);
        return;
      }
      if (res && res.code === "pro-required") {
        refuseNotPro();
        return;
      }
      if (res && res.code === "rate-limited") {
        spotifyRetryUntil = Date.now() + (Number(res.retryAfterMs) || 5000);
        inlineStatus(`Spotify asked LUMEN to wait ${Math.ceil((Number(res.retryAfterMs) || 5000) / 1000)} s. Try again then.`);
        return;
      }
      if (res && res.fallback) {
        // Spotify won't take the command: open the exact song in the Spotify app instead
        const policy = res.code === "premium-required" || res.code === "app-not-allowed";
        if (policy || res.code === "auth-expired" || res.code === "forbidden") spotifyPlayBlocked = res.code;
        const shown = policy && res.errorCode && deps.onSpotifyPolicy ? deps.onSpotifyPolicy(res.errorCode, "player") : false;
        const why = {
          "premium-required": "Playing from LUMEN needs Spotify Premium.",
          "app-not-allowed": "This Client ID can't control playback for your account.",
          "no-device": "No Spotify device was active.",
          "auth-expired": "Reconnect Spotify in Settings to play from LUMEN.",
          "not-connected": "Spotify isn't connected."
        }[res.code] || "Spotify didn't take the command.";
        await handoff("spotify", handoffQueryFor(r), {
          trackId: r.id,
          title: r.title,
          quiet: shown,
          message: queue
            ? `Couldn't add to the queue. ${why} Opened “${r.title}” in Spotify.`
            : `${why} Opened “${r.title}” in Spotify: press play there.`
        });
        return;
      }
      inlineStatus((res && res.error) || "Spotify didn't take the command.");
    }

    async function playApple(r) {
      actionBusy = true;
      rootEl.classList.add("lsp-busy");
      let res;
      if (deps.onPlayChosen) {
        try { deps.onPlayChosen(); } catch {}
      }
      try {
        res = await lumen.searchAppleMusicPlay({ id: r.id });
      } catch (err) {
        res = { ok: false, code: "failed", error: String((err && err.message) || err) };
      } finally {
        actionBusy = false;
        rootEl.classList.remove("lsp-busy");
      }
      if (!isOpen) return;
      if (res && res.ok) {
        close();
        deps.toast(`Playing “${r.title}” in Music`);
        return;
      }
      if (res && res.code === "pro-required") {
        refuseNotPro();
        return;
      }
      inlineStatus((res && res.error) || "Music couldn't play that song.");
    }

    async function handoff(target, q, opts) {
      if (actionBusy) return;
      const name = HANDOFF_NAMES[target] || "your player";
      actionBusy = true;
      rootEl.classList.add("lsp-busy");
      let res;
      try {
        res = await lumen.searchHandoff({ target, query: q, trackId: opts.trackId });
      } catch (err) {
        res = { ok: false, code: "failed", error: String((err && err.message) || err) };
      } finally {
        actionBusy = false;
        rootEl.classList.remove("lsp-busy");
      }
      if (res && res.ok) {
        close();
        const note = followNote(target);
        if (note) {
          deps.toast(`Opened “${opts.title || q}” in ${name}. ${note.short}`, note.canSwitch
            ? { action: { label: "Use System Media", onClick: () => deps.useSystemMedia() } }
            : undefined);
        } else if (!opts.quiet) {
          deps.toast(opts.message || `Opened “${opts.title || q}” in ${name}: press play there and LUMEN syncs the lyrics`);
        }
        return;
      }
      if (res && res.code === "pro-required") {
        refuseNotPro();
        return;
      }
      if (isOpen) inlineStatus((res && res.error) || `Couldn't open ${name}.`);
    }

    // ---------- open / close ----------
    function holdPointer(force) {
      if (mode() !== "everywhere") return;
      if (!force && !settings().clickThrough) return;
      const now = Date.now();
      if (!force && now - lastPointerAssert < 400) return;
      lastPointerAssert = now;
      try {
        lumen.setIgnoreMouse(false);
      } catch {}
    }

    function releasePointer() {
      if (mode() !== "everywhere") return;
      if (!settings().clickThrough) return;
      if (deps.isPointerHeld && deps.isPointerHeld()) return;
      try {
        lumen.setIgnoreMouse(true);
      } catch {}
    }

    function show() {
      // One overlay at a time: e.g. the lyric card menu closes first
      if (deps.onOpen) {
        try { deps.onOpen(); } catch {}
      }
      lastFocus = document.activeElement;
      isOpen = true;
      rootEl.hidden = false;
      rootEl.classList.remove("lsp-enter");
      void rootEl.offsetWidth;
      rootEl.classList.add("lsp-enter");
      document.body.classList.add("search-palette-open");
      holdPointer(true);
      syncSettingsUI();
      input.focus({ preventScroll: true });
      input.select();
      if (cleanQuery(input.value)) onInput();
      else showIntro();
    }

    async function open() {
      if (isOpen) {
        input.focus({ preventScroll: true });
        input.select();
        return true;
      }
      if (opening) return false;
      if (!deps.canUsePro()) {
        refuseNotPro();
        return false;
      }
      if (mode() === "pill") {
        // The pill window is too small: back to the Desktop window first
        opening = true;
        try {
          await deps.switchMode("desktop");
          await new Promise((resolve) => {
            const done = () => {
              window.removeEventListener("resize", done);
              clearTimeout(timer);
              setTimeout(resolve, 60);
            };
            const timer = setTimeout(done, 500);
            window.addEventListener("resize", done);
          });
        } finally {
          opening = false;
        }
        if (mode() === "pill") return false;
      }
      show();
      return true;
    }

    function close() {
      if (!isOpen) return;
      isOpen = false;
      abortSearches();
      pendingActivate = null;
      actionBusy = false;
      navMode = false;
      closePreview();
      rootEl.hidden = true;
      rootEl.classList.remove("lsp-enter", "lsp-busy");
      document.body.classList.remove("search-palette-open");
      releasePointer();
      const back = lastFocus;
      lastFocus = null;
      if (back && back !== document.body && document.contains(back) && typeof back.focus === "function") {
        try {
          back.focus({ preventScroll: true });
        } catch {}
      } else if (document.activeElement && card.contains(document.activeElement)) {
        document.activeElement.blur();
      }
    }

    function toggle() {
      if (isOpen) close();
      else open();
    }

    // ---------- keyboard ----------
    function isModKey(e) {
      return isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
    }

    function focusables() {
      return Array.from(card.querySelectorAll("input, button")).filter((n) => !n.disabled && !n.hidden && n.offsetParent !== null);
    }

    function onCardKeydown(e) {
      if (e.isComposing) return; // IME (Hindi, Japanese…) composition owns the keys
      const k = e.key;
      if (k === "Tab") {
        const nodes = focusables();
        if (!nodes.length) return;
        const i = nodes.indexOf(document.activeElement);
        const next = e.shiftKey ? (i <= 0 ? nodes.length - 1 : i - 1) : (i === -1 || i === nodes.length - 1 ? 0 : i + 1);
        nodes[next].focus();
        e.preventDefault();
        return;
      }
      const inInput = e.target === input;
      if (k === "ArrowDown" || k === "ArrowUp") {
        if (!items.length) return;
        e.preventDefault();
        navMode = true;
        if (!inInput) input.focus({ preventScroll: true });
        move(k === "ArrowDown" ? 1 : -1);
        return;
      }
      if ((k === "PageDown" || k === "PageUp") && items.length) {
        e.preventDefault();
        navMode = true;
        select(Math.max(0, Math.min(items.length - 1, selected + (k === "PageDown" ? 5 : -5))));
        return;
      }
      if (k === "Enter" && inInput) {
        e.preventDefault();
        const queue = isModKey(e);
        const current = cleanQuery(input.value);
        if (!current) return;
        if (current !== shownQuery || debounceTimer || rootEl.classList.contains("lsp-loading")) {
          // Results for what was typed aren't in yet: play the top hit when they are
          pendingActivate = { queue };
          flushPendingSearch();
          return;
        }
        if (selected >= 0) activate(selected, { queue });
        else if (items.length === 1 && items[0].kind === "handoff") activate(0, { queue: false });
        else if (!stateBox.hidden) {
          // An error state: Enter is its main button (Try again)
          const primary = stateBox.querySelector(".lsp-btn-primary");
          if (primary) primary.click();
        }
        return;
      }
      if (k === " " && inInput && navMode && !e.ctrlKey && !e.metaKey && !e.altKey && selected >= 0) {
        const item = items[selected];
        if (item && item.kind === "result" && item.r.source === "lrclib") {
          e.preventDefault();
          togglePreview(selected);
        }
        return;
      }
      if (inInput && k.length === 1 && !e.ctrlKey && !e.metaKey) navMode = false;
    }

    // Capture phase on window: Ctrl/⌘+K anywhere in LUMEN, and Esc closes the palette
    // before renderer.js's Esc (which would leave Everywhere / Ambient Lock)
    function onWindowKeydown(e) {
      if (e.isComposing || e.keyCode === 229) {
        // The IME owns this key (Esc cancels the composition): keep it from renderer.js,
        // whose Esc would leave Everywhere / Ambient Lock
        if (isOpen) e.stopPropagation();
        return;
      }
      const isK = /^k$/i.test(e.key) || (e.code === "KeyK" && !/^[a-z]$/i.test(e.key));
      if (isK && isModKey(e) && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        toggle();
        return;
      }
      if (!isOpen) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (previewIndex !== -1) {
          closePreview();
          announce("Lyrics preview closed");
        } else {
          close();
        }
        return;
      }
      // Every key belongs to the palette while it is open (LUMEN's [ ] nudges stay quiet)
      if (!card.contains(e.target) && e.key !== "Tab") input.focus({ preventScroll: true });
      onCardKeydown(e);
      e.stopPropagation();
    }

    // ---------- pointer ----------
    function rowFromEvent(e) {
      const row = e.target && e.target.closest ? e.target.closest(".lsp-row[role='option']") : null;
      return row && list.contains(row) ? Number(row.dataset.index) : -1;
    }

    list.addEventListener("pointermove", (e) => {
      const i = rowFromEvent(e);
      if (i >= 0 && i !== selected) select(i, false);
    });
    list.addEventListener("click", (e) => {
      const i = rowFromEvent(e);
      if (i < 0) return;
      select(i, false);
      activate(i, { queue: isModKey(e) });
      input.focus({ preventScroll: true });
    });
    list.addEventListener("mousedown", (e) => e.preventDefault()); // keep focus in the input
    backdrop.addEventListener("click", () => close());
    escBtn.addEventListener("click", () => close());
    changeBtn.addEventListener("click", () => {
      close();
      const drawer = document.getElementById("settingsDrawer");
      const tab = document.querySelector('.tab-btn[data-tab="tab-spotify"]');
      if (tab) tab.click();
      if (drawer) drawer.classList.add("open");
      const select2 = document.getElementById("searchHandoffSelect");
      if (select2) {
        setTimeout(() => {
          select2.scrollIntoView({ block: "center" });
          select2.focus({ preventScroll: true });
        }, 340);
      }
    });
    input.addEventListener("input", onInput);
    // Clicks on the card's own surface keep the caret in the search field
    card.addEventListener("mousedown", (e) => {
      if (!e.target.closest("input, button, select, .lsp-preview-lines")) e.preventDefault();
    });
    window.addEventListener("keydown", onWindowKeydown, true);
    // Everywhere overlay: keep the window clickable while the palette is up, even if a
    // hover handler (HUD, toast) handed the mouse back to the apps underneath
    rootEl.addEventListener("pointerenter", () => holdPointer(true));
    rootEl.addEventListener("pointermove", () => holdPointer(false));
    window.addEventListener("online", () => {
      if (isOpen && stateBox.dataset.kind === "offline" && !stateBox.hidden) onInput();
    });

    // Leaving for the pill closes the palette; switching overlay modes keeps the mouse
    let lastMode = mode();
    new MutationObserver(() => {
      const m = mode();
      if (m === lastMode) return;
      lastMode = m;
      if (!isOpen) return;
      if (m === "pill") close();
      else if (m === "everywhere") holdPointer(true);
    }).observe(document.body, { attributes: true, attributeFilter: ["class"] });

    // ---------- buttons (titlebar, Everywhere HUD) ----------
    function addButtons() {
      const label = `Search & Play (${MOD}+K)`;
      const settingsBtn = document.getElementById("openSettingsBtn");
      if (settingsBtn && !document.getElementById("openSearchBtn")) {
        const b = el("button", "win-btn lsp-open-btn");
        b.id = "openSearchBtn";
        b.type = "button";
        b.title = label;
        b.setAttribute("aria-label", "Search & Play");
        b.setAttribute("aria-keyshortcuts", isMac ? "Meta+K" : "Control+K");
        b.appendChild(icon("search", "icon"));
        b.addEventListener("click", () => open());
        settingsBtn.parentNode.insertBefore(b, settingsBtn);
      }
      const hudSettings = document.getElementById("hudSettings");
      if (hudSettings && !document.getElementById("hudSearch")) {
        const b = el("button", "hud-btn lsp-hud-btn");
        b.id = "hudSearch";
        b.type = "button";
        b.title = label;
        b.setAttribute("aria-label", "Search & Play");
        b.appendChild(icon("search", "lsp-hud-icon"));
        b.addEventListener("click", () => open());
        hudSettings.parentNode.insertBefore(b, hudSettings);
      }
    }

    // ---------- Settings: "Search opens in", global shortcut, shortcut list ----------
    let handoffSelect = null;
    let shortcutToggle = null;

    function addSettings() {
      const pane = document.getElementById("tab-spotify");
      if (pane && !document.getElementById("searchSettingsGroup")) {
        const group = el("div", "setting-group lsp-settings");
        group.id = "searchSettingsGroup";
        const label = el("label", "setting-title", "SEARCH & PLAY ");
        label.htmlFor = "searchHandoffSelect";
        label.appendChild(el("span", "new-tag", "PRO"));
        const sub = el("div", "lsp-settings-sub", "Search opens in");
        handoffSelect = el("select", "lumen-select");
        handoffSelect.id = "searchHandoffSelect";
        const options = [
          ["auto", "Auto: the app you're listening with"],
          ["spotify", "Spotify"],
          ["apple-music", "Apple Music"],
          ["youtube-music", "YouTube Music"]
        ];
        for (const [value, text] of options) {
          const o = el("option", null, text);
          o.value = value;
          handoffSelect.appendChild(o);
        }
        handoffSelect.addEventListener("change", () => {
          const value = HANDOFF_SETTING_VALUES.includes(handoffSelect.value) ? handoffSelect.value : "auto";
          Promise.resolve(deps.saveSettings({ searchHandoff: value })).catch(() => {});
        });
        const hint = el("p", "setting-hint");
        hint.append(
          "Press ",
          el("b", null, `${MOD} + K`),
          " to find a song. With Spotify Premium connected it plays right away; otherwise LUMEN finds it on LRCLIB, opens it in the app chosen here and syncs the lyrics once it plays."
        );
        group.append(label, sub, handoffSelect, hint);

        const row = el("div", "setting-group toggle-row lsp-settings-toggle");
        const textWrap = el("div");
        textWrap.append(
          el("div", "toggle-title", "Search from anywhere"),
          el("div", "toggle-desc", `${isMac ? "⌘ + ⌥" : "Ctrl + Alt"} + F brings LUMEN forward with the search open, from any app. Off by default, because it takes that shortcut away from other apps.`)
        );
        const sw = el("label", "switch");
        shortcutToggle = el("input");
        shortcutToggle.type = "checkbox";
        shortcutToggle.id = "searchShortcutToggle";
        shortcutToggle.setAttribute("aria-label", "Search from anywhere shortcut");
        shortcutToggle.addEventListener("change", () => {
          Promise.resolve(deps.saveSettings({ searchGlobalShortcut: !!shortcutToggle.checked })).catch(() => {});
        });
        sw.append(shortcutToggle, el("span", "slider-switch"));
        row.append(textWrap, sw);
        pane.append(group, row);
      }

      const listEl = document.querySelector("#tab-system .shortcut-list");
      if (listEl && !listEl.querySelector(".lsp-shortcut-row")) {
        const rowFor = (keys, desc) => {
          const r = el("div", "shortcut-row lsp-shortcut-row");
          const combo = el("span", "key-combo");
          keys.forEach((k, i) => {
            if (i) combo.append(" + ");
            combo.appendChild(el("kbd", null, k));
          });
          r.append(combo, el("span", "key-desc", desc));
          return r;
        };
        // "Ctrl" / "Alt" keycaps become ⌘ / ⌥ with LUMEN's macOS labels
        listEl.append(rowFor(["Ctrl", "Alt", "F"], "Search & Play from anywhere (if turned on)"), rowFor(["Ctrl", "K"], "Search & Play (inside LUMEN)"));
      }
    }

    let lastConnected = null;

    function syncSettingsUI(data) {
      const s = data || settings();
      const connected = !!s.connected;
      if (lastConnected !== null && connected !== lastConnected) {
        // Spotify (re)connected or disconnected: try the best tier again
        spotifyBlocked = "";
        spotifyPlayBlocked = "";
        cache.clear();
      }
      lastConnected = connected;
      if (handoffSelect) {
        const v = HANDOFF_SETTING_VALUES.includes(s.searchHandoff) ? s.searchHandoff : "auto";
        if (handoffSelect.value !== v) handoffSelect.value = v;
      }
      if (shortcutToggle) shortcutToggle.checked = s.searchGlobalShortcut === true;
      if (isOpen) renderFoot(tier);
    }

    addButtons();
    addSettings();
    syncSettingsUI();
    if (lumen && typeof lumen.getSettings === "function") {
      Promise.resolve().then(() => lumen.getSettings()).then((data) => { if (data) syncSettingsUI(data); }).catch(() => {});
    }
    if (lumen && typeof lumen.onSettingsUpdated === "function") lumen.onSettingsUpdated((data) => syncSettingsUI(data));
    if (lumen && typeof lumen.onSearchOpen === "function") lumen.onSearchOpen(() => open());

    return {
      open,
      close,
      toggle,
      isOpen: () => isOpen,
      tier: () => tier,
      refreshSettings: syncSettingsUI,
      // For LUMEN's e2e tests
      _state: () => ({ tier, items: items.length, selected, previewIndex, navMode, shownQuery, spotifyBlocked, spotifyPlayBlocked, cacheSize: cache.size })
    };
  }

  const api = Object.assign({ create }, core);
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (typeof window !== "undefined") root.LumenSearchPalette = api;
})(typeof window !== "undefined" ? window : globalThis);
