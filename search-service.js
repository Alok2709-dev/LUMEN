/* ==========================================================================
   LUMEN 4.2 by Alok Shukla — Search & Play service (main process, PRO)

   The main-process half of the Ctrl/⌘+K palette (src/search-palette.js):
     • Spotify Web API search, play now and add to queue (tokens stay in main)
     • Apple Music library search and play on macOS (AppleScript via osascript;
       the query is an argv argument, never part of the script text)
     • Hand-offs to the listener's own player: the URL is built here from an
       allowlisted target and a cleaned query (the renderer never sends a URL)

   No Electron APIs in this file: main.js injects fetch, the Spotify token, the
   Spotify error classifier, execFile and shell.openExternal, so every part of it
   runs in plain Node for scripts/test/search.test.js.
   ========================================================================== */

"use strict";

// ----------------------------------------------------
// HAND-OFF URLS (allowlisted targets, cleaned query)
// ----------------------------------------------------

const HANDOFF_TARGETS = ["spotify", "apple-music", "youtube-music"];
const QUERY_MAX_CHARS = 200;
const SPOTIFY_ID_PATTERN = /^[A-Za-z0-9]{22}$/;
// What encodeURIComponent can produce: anything else in a hand-off URL means it was not built here
const ENCODED_PATTERN = /^[A-Za-z0-9%\-_.!~*'()]+$/;

// C0 / C1 control characters, plus the invisible bidi overrides that can disguise text
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g;

// Trim, strip control characters, collapse whitespace, cap at 200 characters (whole code
// points, so an emoji or a Devanagari conjunct is never cut in half). "" when unusable.
function sanitizeQuery(value) {
  if (typeof value !== "string") return "";
  // A long paste is cut before any work is done on it (4 UTF-16 units per character at most)
  const cleaned = value.slice(0, QUERY_MAX_CHARS * 4).normalize("NFC").replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  const chars = Array.from(cleaned);
  return chars.length > QUERY_MAX_CHARS ? chars.slice(0, QUERY_MAX_CHARS).join("").trim() : cleaned;
}

/**
 * The URLs a hand-off may open.
 * @param {"spotify"|"apple-music"|"youtube-music"} target
 * @param {string} query  free text (cleaned here)
 * @param {{ trackId?: string }} [opts]  a Spotify track id opens that exact song
 * @returns {{ app: string, web: string } | { web: string } | null}
 *          app = the desktop app's own URI (Spotify), web = the https fallback
 */
function buildHandoffUrls(target, query, opts = {}) {
  if (!HANDOFF_TARGETS.includes(target)) return null;
  const trackId = opts && typeof opts.trackId === "string" && SPOTIFY_ID_PATTERN.test(opts.trackId) ? opts.trackId : "";
  if (target === "spotify" && trackId) {
    return { app: `spotify:track:${trackId}`, web: `https://open.spotify.com/track/${trackId}` };
  }
  const clean = sanitizeQuery(query);
  if (!clean) return null;
  const q = encodeURIComponent(clean);
  if (target === "spotify") return { app: `spotify:search:${q}`, web: `https://open.spotify.com/search/${q}` };
  if (target === "apple-music") return { web: `https://music.apple.com/search?term=${q}` };
  return { web: `https://music.youtube.com/search?q=${q}` };
}

// The final gate before shell.openExternal: only these exact schemes, hosts and shapes
function isAllowedHandoffUrl(url) {
  if (typeof url !== "string" || url.length > 1200) return false;
  let m = /^spotify:search:(.+)$/.exec(url);
  if (m) return ENCODED_PATTERN.test(m[1]);
  m = /^spotify:track:([A-Za-z0-9]{22})$/.exec(url);
  if (m) return true;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port || parsed.hash) return false;
  const tail = (prefix) => url.startsWith(prefix) && ENCODED_PATTERN.test(url.slice(prefix.length));
  if (parsed.hostname === "open.spotify.com") {
    return tail("https://open.spotify.com/search/") || /^https:\/\/open\.spotify\.com\/track\/[A-Za-z0-9]{22}$/.test(url);
  }
  if (parsed.hostname === "music.apple.com") return tail("https://music.apple.com/search?term=");
  if (parsed.hostname === "music.youtube.com") return tail("https://music.youtube.com/search?q=");
  return false;
}

// ----------------------------------------------------
// SPOTIFY WEB API (search, play now, add to queue)
// ----------------------------------------------------
// February 2026 Development Mode rules: /v1/search returns at most 10 results per
// page, and a personal Client ID only works for Premium accounts. A refused call
// is mapped to a code the palette understands; "fallback: true" means "hand the
// song off to the Spotify app instead" (tier 3 of the palette).

const SPOTIFY_API = "https://api.spotify.com/v1";
const SPOTIFY_PAGE_SIZE = 10;
const SPOTIFY_MAX_OFFSET = 990; // Spotify serves search results up to offset 1000
const REQUEST_TIMEOUT_MS = 8000;
const RETRY_AFTER_DEFAULT_MS = 5000;
const RETRY_AFTER_MAX_MS = 60 * 60 * 1000;
const TEXT_MAX = 300;

function cleanText(value, max = TEXT_MAX) {
  if (typeof value !== "string") return "";
  const text = value.replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max) : text;
}

// Retry-After: seconds or an HTTP date. Returns milliseconds (default 5 s, at most 1 h).
function parseRetryAfter(value, now = Date.now()) {
  if (value === null || value === undefined || value === "") return RETRY_AFTER_DEFAULT_MS;
  const text = String(value).trim();
  let ms = NaN;
  if (/^\d+(\.\d+)?$/.test(text)) ms = Number(text) * 1000;
  else {
    const at = Date.parse(text);
    if (Number.isFinite(at)) ms = at - now;
  }
  if (!Number.isFinite(ms)) return RETRY_AFTER_DEFAULT_MS;
  return Math.max(1000, Math.min(RETRY_AFTER_MAX_MS, Math.round(ms)));
}

// Album art for a result row: the smallest picture at least 64 px wide, Spotify's CDN only
function pickSpotifyImage(images) {
  if (!Array.isArray(images)) return "";
  const usable = images.filter((img) => img && typeof img.url === "string" && /^https:\/\/i\.scdn\.co\/image\/[A-Za-z0-9]+$/.test(img.url));
  if (!usable.length) return "";
  const sized = usable.filter((img) => Number(img.width) >= 64).sort((a, b) => Number(a.width) - Number(b.width));
  return (sized[0] || usable[usable.length - 1]).url;
}

function mapSpotifyTrack(track) {
  if (!track || typeof track !== "object" || !SPOTIFY_ID_PATTERN.test(String(track.id || ""))) return null;
  const title = cleanText(track.name);
  if (!title) return null;
  const artists = Array.isArray(track.artists)
    ? track.artists.map((a) => cleanText(a && a.name, 120)).filter(Boolean).slice(0, 6)
    : [];
  const durationMs = Number(track.duration_ms);
  return {
    source: "spotify",
    id: track.id,
    uri: `spotify:track:${track.id}`, // rebuilt from the checked id, never copied
    title,
    artist: artists.join(", "),
    album: cleanText(track.album && track.album.name),
    durationMs: Number.isFinite(durationMs) && durationMs > 0 ? Math.round(durationMs) : 0,
    explicit: track.explicit === true,
    playable: track.is_playable !== false,
    image: pickSpotifyImage(track.album && track.album.images)
  };
}

// GET /v1/search?type=track body -> { results, total, nextOffset }
function mapSpotifySearch(body, offset = 0) {
  const tracks = body && typeof body === "object" ? body.tracks : null;
  const items = tracks && Array.isArray(tracks.items) ? tracks.items : [];
  const results = [];
  const seen = new Set();
  for (const item of items.slice(0, SPOTIFY_PAGE_SIZE)) {
    const mapped = mapSpotifyTrack(item);
    if (!mapped || seen.has(mapped.id)) continue;
    seen.add(mapped.id);
    results.push(mapped);
  }
  const total = Number(tracks && tracks.total);
  const next = offset + SPOTIFY_PAGE_SIZE;
  const hasMore = !!(tracks && tracks.next) && next <= SPOTIFY_MAX_OFFSET && (!Number.isFinite(total) || next < total);
  return { results, total: Number.isFinite(total) ? total : results.length, nextOffset: hasMore ? next : null };
}

/**
 * A refused Spotify call -> what the palette shows / does.
 * @param {number} status
 * @param {object|string} body  parsed JSON or raw text
 * @param {string|null} retryAfter  the Retry-After header
 * @param {"read"|"player"} context  search (read) or play / queue (player)
 * @param {{ classifySpotifyError?: Function, spotifyErrorMessage?: Function, spotifyErrorText?: Function, now?: number }} deps
 */
function mapSpotifyError(status, body, retryAfter, context, deps = {}) {
  const code = Number(status) || 0;
  const text = typeof deps.spotifyErrorText === "function" ? deps.spotifyErrorText(body) : "";
  if (code === 401) {
    return { ok: false, code: "auth-expired", status: 401, error: "Spotify sign-in expired. Reconnect Spotify in Settings.", fallback: true };
  }
  if (code === 403) {
    const errorCode = typeof deps.classifySpotifyError === "function" ? deps.classifySpotifyError(403, body, context) : null;
    if (errorCode) {
      const message = typeof deps.spotifyErrorMessage === "function" ? deps.spotifyErrorMessage(errorCode, context) : "";
      return { ok: false, code: errorCode, errorCode, status: 403, error: message || "Spotify refused this account.", fallback: true };
    }
    return { ok: false, code: "forbidden", status: 403, error: cleanText(text) || "Spotify refused this request.", fallback: true };
  }
  if (code === 404 && context === "player") {
    return { ok: false, code: "no-device", status: 404, error: "No active Spotify device.", fallback: true };
  }
  if (code === 429) {
    const retryAfterMs = parseRetryAfter(retryAfter, deps.now);
    return { ok: false, code: "rate-limited", status: 429, retryAfterMs, error: "Spotify asked LUMEN to slow down." };
  }
  if (code >= 500) {
    return { ok: false, code: "server", status: code, error: `Spotify is having trouble (HTTP ${code}).` };
  }
  return { ok: false, code: "failed", status: code, error: cleanText(text) || `Spotify returned HTTP ${code}.` };
}

// No active device: the Spotify app on this computer first, then any other computer,
// then whatever else is open (phone, speaker). Restricted devices can't take commands.
function pickSpotifyDevice(devices, hostname = "") {
  if (!Array.isArray(devices)) return null;
  const usable = devices.filter((d) => d && typeof d.id === "string" && d.id && !d.is_restricted);
  if (!usable.length) return null;
  const host = String(hostname || "").toLowerCase().replace(/\.local$/, "");
  const name = (d) => String(d.name || "").toLowerCase();
  const isComputer = (d) => String(d.type || "").toLowerCase() === "computer";
  return usable.find((d) => d.is_active)
    || (host && usable.find((d) => isComputer(d) && (name(d) === host || name(d).startsWith(host) || host.startsWith(name(d)))))
    || usable.find(isComputer)
    || usable[0];
}

function spotifyUriToId(uri) {
  const m = /^spotify:track:([A-Za-z0-9]{22})$/.exec(typeof uri === "string" ? uri : "");
  return m ? m[1] : "";
}

// ----------------------------------------------------
// APPLE MUSIC LIBRARY (macOS AppleScript)
// ----------------------------------------------------
// The scripts are constants. The query (or the track's persistent ID) reaches them
// as argv item 1, prefixed with "Q" so osascript can never read it as one of its
// own options (a query such as "-e …" stays plain text).

const APPLE_SEARCH_LIMIT = 25;
const APPLE_TIMEOUT_MS = 4000;
const OSASCRIPT = "/usr/bin/osascript";
const APPLE_ID_PATTERN = /^[0-9A-F]{16}$/i;
const ARG_PREFIX = "Q";

const APPLE_SEARCH_SCRIPT = `on run argv
	set q to text 2 thru -1 of (item 1 of argv)
	if application "Music" is not running then return "NOT_RUNNING"
	set fs to character id 31
	set rs to character id 30
	tell application "Music"
		set found to (search library playlist 1 for q only songs)
		if found is missing value then return "OK"
		set out to "OK"
		set n to 0
		repeat with t in found
			if n > 24 then exit repeat
			try
				set d to 0
				try
					set d to ((duration of t) * 1000) as integer
				end try
				set out to out & rs & (persistent ID of t) & fs & (name of t) & fs & (artist of t) & fs & (album of t) & fs & d
				set n to n + 1
			end try
		end repeat
		return out
	end tell
end run`;

const APPLE_PLAY_SCRIPT = `on run argv
	set pid to text 2 thru -1 of (item 1 of argv)
	tell application "Music"
		set matches to (every track of library playlist 1 whose persistent ID is pid)
		if (count of matches) is 0 then return "NOT_FOUND"
		play item 1 of matches
		return "OK"
	end tell
end run`;

// osascript arguments: the script text never changes, the value travels as argv
function appleScriptArgs(script, value) {
  return ["-e", script, ARG_PREFIX + String(value)];
}

function parseAppleSearchOutput(stdout) {
  const raw = String(stdout || "").replace(/\r?\n$/, "");
  if (raw.trim() === "NOT_RUNNING") return { ok: false, code: "not-running", error: "Open the Music app to search your library." };
  if (!raw.startsWith("OK")) return { ok: false, code: "failed", error: "Music didn't answer the search." };
  const results = [];
  const seen = new Set();
  for (const record of raw.slice(2).split("\u001e")) {
    if (!record) continue;
    const parts = record.split("\u001f");
    if (parts.length !== 5) continue;
    const [id, name, artist, album, duration] = parts;
    const title = cleanText(name);
    if (!APPLE_ID_PATTERN.test(id) || !title || seen.has(id.toUpperCase())) continue;
    seen.add(id.toUpperCase());
    const ms = Number(duration);
    results.push({
      source: "apple-music",
      id: id.toUpperCase(),
      title,
      artist: cleanText(artist),
      album: cleanText(album),
      durationMs: Number.isFinite(ms) && ms > 0 ? Math.round(ms) : 0,
      inLibrary: true
    });
    if (results.length >= APPLE_SEARCH_LIMIT) break;
  }
  return { ok: true, results };
}

// ----------------------------------------------------
// THE SERVICE (one request in flight per source)
// ----------------------------------------------------

/**
 * @param {object} deps
 * @param {Function} deps.fetch                 fetch(url, init) (Electron's main-process fetch)
 * @param {Function} deps.getToken              async () => Spotify access token or null
 * @param {Function} [deps.getAuthError]        () => { errorCode, error } | null (refused sign-in)
 * @param {Function} [deps.classifySpotifyError] main.js classifySpotifyError
 * @param {Function} [deps.spotifyErrorMessage]  main.js spotifyErrorMessage
 * @param {Function} [deps.spotifyErrorText]     main.js spotifyErrorText
 * @param {Function} [deps.execFile]            child_process.execFile
 * @param {Function} [deps.openExternal]        shell.openExternal
 * @param {string}   [deps.platform]            process.platform
 * @param {string}   [deps.hostname]            os.hostname()
 * @param {Function} [deps.now]                 () => ms
 */
function createSearchService(deps) {
  const now = () => (typeof deps.now === "function" ? deps.now() : Date.now());
  const errDeps = () => ({
    classifySpotifyError: deps.classifySpotifyError,
    spotifyErrorMessage: deps.spotifyErrorMessage,
    spotifyErrorText: deps.spotifyErrorText,
    now: now()
  });
  let spotifySearchCtl = null; // the in-flight Spotify search (a newer one aborts it)
  let spotifyRetryUntil = 0; // 429 Retry-After gate, shared by search / play / queue
  let applePending = null; // { child, settle } of the in-flight library search
  let playBusy = false;

  const rateLimited = () => {
    const wait = spotifyRetryUntil - now();
    return wait > 0 ? { ok: false, code: "rate-limited", retryAfterMs: wait, error: "Spotify asked LUMEN to slow down." } : null;
  };

  async function readBody(res) {
    let raw = "";
    try {
      raw = await res.text();
    } catch {
      return "";
    }
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }

  async function failFromResponse(res, context) {
    const body = await readBody(res);
    const retryAfter = res.headers && typeof res.headers.get === "function" ? res.headers.get("retry-after") : null;
    const mapped = mapSpotifyError(res.status, body, retryAfter, context, errDeps());
    if (mapped.code === "rate-limited") spotifyRetryUntil = now() + mapped.retryAfterMs;
    return mapped;
  }

  async function tokenOrError() {
    let token = null;
    try {
      token = await deps.getToken();
    } catch {
      token = null;
    }
    if (token) return { token };
    const auth = typeof deps.getAuthError === "function" ? deps.getAuthError() : null;
    if (auth && auth.errorCode) return { error: { ok: false, code: auth.errorCode, errorCode: auth.errorCode, error: auth.error || "", fallback: true } };
    return { error: { ok: false, code: "not-connected", error: "Spotify isn't connected.", fallback: true } };
  }

  // fetch with a timeout and an optional outer abort; { res } or { error }
  async function request(url, init, outer) {
    const ctl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctl.abort();
    }, REQUEST_TIMEOUT_MS);
    const onOuterAbort = () => ctl.abort();
    if (outer) {
      if (outer.aborted) ctl.abort();
      else outer.addEventListener("abort", onOuterAbort, { once: true });
    }
    try {
      return { res: await deps.fetch(url, { ...init, signal: ctl.signal }) };
    } catch (err) {
      if (outer && outer.aborted) return { error: { ok: false, code: "aborted" } };
      if (timedOut) return { error: { ok: false, code: "timeout", error: "Spotify didn't answer in time." } };
      return { error: { ok: false, code: "offline", error: `Couldn't reach Spotify (${cleanText(err && err.message, 120) || "network error"}).` } };
    } finally {
      clearTimeout(timer);
      if (outer) outer.removeEventListener("abort", onOuterAbort);
    }
  }

  /** search:spotify { query, offset } -> { ok, results, nextOffset, total } */
  async function spotifySearch(req) {
    const query = sanitizeQuery(req && req.query);
    const offsetIn = Number(req && req.offset);
    const offset = Number.isInteger(offsetIn) && offsetIn >= 0 && offsetIn <= SPOTIFY_MAX_OFFSET ? offsetIn : 0;
    if (!query) return { ok: false, code: "invalid", error: "Type a song or artist." };
    const limited = rateLimited();
    if (limited) return limited;

    if (spotifySearchCtl) spotifySearchCtl.abort();
    const ctl = new AbortController();
    spotifySearchCtl = ctl;
    try {
      const auth = await tokenOrError();
      if (auth.error) return auth.error;
      if (ctl.signal.aborted) return { ok: false, code: "aborted" };
      const url = `${SPOTIFY_API}/search?` + new URLSearchParams({
        q: query, type: "track", limit: String(SPOTIFY_PAGE_SIZE), offset: String(offset), market: "from_token"
      }).toString();
      const { res, error } = await request(url, { headers: { Authorization: `Bearer ${auth.token}` } }, ctl.signal);
      if (error) return error;
      if (ctl.signal.aborted) return { ok: false, code: "aborted" };
      if (!res.ok) return await failFromResponse(res, "read");
      const body = await readBody(res);
      return { ok: true, query, offset, ...mapSpotifySearch(body, offset) };
    } finally {
      if (spotifySearchCtl === ctl) spotifySearchCtl = null;
    }
  }

  /** search:spotify-play { uri, action: "play" | "queue" } -> { ok, action, device? } */
  async function spotifyPlay(req) {
    const uri = req && typeof req.uri === "string" && spotifyUriToId(req.uri) ? req.uri : "";
    const action = req && req.action === "queue" ? "queue" : "play";
    if (!uri) return { ok: false, code: "invalid", error: "Unknown Spotify track." };
    const limited = rateLimited();
    if (limited) return limited;
    if (playBusy) return { ok: false, code: "busy" };
    playBusy = true;
    try {
      const auth = await tokenOrError();
      if (auth.error) return auth.error;
      const headers = { Authorization: `Bearer ${auth.token}`, "Content-Type": "application/json" };
      const send = (deviceId) => {
        const device = deviceId ? `device_id=${encodeURIComponent(deviceId)}` : "";
        if (action === "queue") {
          const qs = `uri=${encodeURIComponent(uri)}${device ? `&${device}` : ""}`;
          return request(`${SPOTIFY_API}/me/player/queue?${qs}`, { method: "POST", headers });
        }
        return request(`${SPOTIFY_API}/me/player/play${device ? `?${device}` : ""}`, {
          method: "PUT", headers, body: JSON.stringify({ uris: [uri] })
        });
      };

      let { res, error } = await send("");
      if (error) return error;
      if (res.ok) return { ok: true, action };
      if (res.status !== 404) return await failFromResponse(res, "player");

      // No active device: wake the Spotify app on this computer (or another open device)
      const listed = await request(`${SPOTIFY_API}/me/player/devices`, { headers: { Authorization: `Bearer ${auth.token}` } });
      if (listed.error) return listed.error;
      if (!listed.res.ok) return await failFromResponse(listed.res, "player");
      const body = await readBody(listed.res);
      const device = pickSpotifyDevice(body && body.devices, deps.hostname);
      if (!device) return { ok: false, code: "no-device", status: 404, error: "No Spotify app is open.", fallback: true };
      ({ res, error } = await send(device.id));
      if (error) return error;
      if (res.ok) return { ok: true, action, device: cleanText(device.name, 80) };
      return await failFromResponse(res, "player");
    } finally {
      playBusy = false;
    }
  }

  function runOsascript(args, onChild) {
    return new Promise((resolve) => {
      let child = null;
      try {
        child = deps.execFile(OSASCRIPT, args, { timeout: APPLE_TIMEOUT_MS, maxBuffer: 512 * 1024 }, (err, stdout) => {
          if (err) {
            resolve({ err, killed: !!err.killed, signal: err.signal || null, stdout: "" });
            return;
          }
          resolve({ err: null, stdout: String(stdout || "") });
        });
      } catch (err) {
        resolve({ err, stdout: "" });
        return;
      }
      if (onChild) onChild(child);
    });
  }

  /** search:apple-music { query } -> { ok, results } (macOS only) */
  async function appleMusicSearch(req) {
    if (deps.platform !== "darwin") return { ok: false, code: "unsupported", error: "Apple Music library search needs macOS." };
    const query = sanitizeQuery(req && req.query);
    if (!query) return { ok: false, code: "invalid", error: "Type a song or artist." };
    if (applePending) {
      applePending.superseded = true;
      try {
        if (applePending.child) applePending.child.kill();
      } catch {}
    }
    const pending = { child: null, superseded: false };
    applePending = pending;
    const startedAt = now();
    const out = await runOsascript(appleScriptArgs(APPLE_SEARCH_SCRIPT, query), (child) => { pending.child = child; });
    if (applePending === pending) applePending = null;
    if (pending.superseded) return { ok: false, code: "aborted" };
    if (out.err) {
      const timedOut = out.killed || now() - startedAt >= APPLE_TIMEOUT_MS - 50;
      return timedOut
        ? { ok: false, code: "timeout", error: "Music took too long to search your library." }
        : { ok: false, code: "failed", error: "Couldn't search the Music library (allow LUMEN to control Music in System Settings › Privacy & Security › Automation)." };
    }
    return { ...parseAppleSearchOutput(out.stdout), query };
  }

  /** search:apple-music-play { id } -> { ok } */
  async function appleMusicPlay(req) {
    if (deps.platform !== "darwin") return { ok: false, code: "unsupported", error: "Apple Music control needs macOS." };
    const id = req && typeof req.id === "string" && APPLE_ID_PATTERN.test(req.id) ? req.id.toUpperCase() : "";
    if (!id) return { ok: false, code: "invalid", error: "Unknown Music track." };
    const out = await runOsascript(appleScriptArgs(APPLE_PLAY_SCRIPT, id));
    if (out.err) return { ok: false, code: "failed", error: "Music couldn't play that song." };
    const raw = out.stdout.trim();
    if (raw === "NOT_FOUND") return { ok: false, code: "not-found", error: "That song is no longer in your Music library." };
    return raw === "OK" ? { ok: true } : { ok: false, code: "failed", error: "Music couldn't play that song." };
  }

  /** search:handoff { target, query, trackId? } -> { ok, target, opened: "app" | "web" } */
  async function handoff(req) {
    const target = req && typeof req.target === "string" ? req.target : "";
    if (!HANDOFF_TARGETS.includes(target)) return { ok: false, code: "invalid", error: "Unknown player." };
    const urls = buildHandoffUrls(target, req.query, { trackId: req.trackId });
    if (!urls) return { ok: false, code: "invalid", error: "Type a song or artist." };
    const open = async (url) => {
      if (!isAllowedHandoffUrl(url)) throw new Error("blocked hand-off URL");
      await deps.openExternal(url);
    };
    if (urls.app) {
      try {
        await open(urls.app);
        return { ok: true, target, opened: "app" };
      } catch {
        // No Spotify app registered for spotify: links: the web player instead
      }
    }
    try {
      await open(urls.web);
      return { ok: true, target, opened: "web" };
    } catch (err) {
      return { ok: false, code: "failed", error: `Couldn't open your player (${cleanText(err && err.message, 120)}).` };
    }
  }

  return { spotifySearch, spotifyPlay, appleMusicSearch, appleMusicPlay, handoff };
}

module.exports = {
  createSearchService,
  HANDOFF_TARGETS,
  _internals: {
    sanitizeQuery,
    buildHandoffUrls,
    isAllowedHandoffUrl,
    parseRetryAfter,
    mapSpotifyTrack,
    mapSpotifySearch,
    mapSpotifyError,
    pickSpotifyDevice,
    spotifyUriToId,
    appleScriptArgs,
    parseAppleSearchOutput,
    APPLE_SEARCH_SCRIPT,
    APPLE_PLAY_SCRIPT,
    APPLE_TIMEOUT_MS,
    QUERY_MAX_CHARS
  }
};
