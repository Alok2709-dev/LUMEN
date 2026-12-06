/* ==========================================================================
   LUMEN 4.2 by Alok Shukla — Search & Play unit tests
   Hand-off URLs (allowlist, encoding, control characters, length), LRCLIB result
   normalisation and de-duplication, tier selection, AppleScript argument passing
   (no interpolation), Spotify response / error mapping (403 / 404 / 429).
   Run: node --test "scripts/test/*.test.js"   (Node 22 no longer accepts a bare directory)
   ========================================================================== */

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const service = require(path.join(__dirname, "..", "..", "search-service.js"));
const palette = require(path.join(__dirname, "..", "..", "src", "search-palette.js"));

const {
  sanitizeQuery,
  buildHandoffUrls,
  isAllowedHandoffUrl,
  parseRetryAfter,
  mapSpotifyTrack,
  mapSpotifySearch,
  mapSpotifyError,
  pickSpotifyDevice,
  appleScriptArgs,
  parseAppleSearchOutput,
  APPLE_SEARCH_SCRIPT,
  APPLE_PLAY_SCRIPT
} = service._internals;

const TRACK_ID = "4uLU6hMCjMI75M1A2tKUQC";
const FS = "\u001f";
const RS = "\u001e";

// A stand-in for main.js classifySpotifyError (the real one is checked in LUMEN's harness)
function classify(status, body, context) {
  if (status !== 403) return null;
  const text = JSON.stringify(body || "");
  if (/premium/i.test(text)) return "premium-required";
  if (/not registered|user limit/i.test(text)) return "app-not-allowed";
  return context === "player" ? "premium-required" : "app-not-allowed";
}
const messages = (code, context) => `${code}:${context}`;
const errorText = (body) => (body && body.error && body.error.message) || (typeof body === "string" ? body : "");

function response(status, body, headers = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body ?? "");
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name) => (name.toLowerCase() in lower ? lower[name.toLowerCase()] : null) },
    text: async () => text
  };
}

function makeService(over = {}) {
  const calls = { fetch: [], open: [], exec: [] };
  const deps = {
    fetch: async (url, init) => {
      calls.fetch.push({ url, init });
      return over.fetch ? over.fetch(url, init, calls) : response(200, { tracks: { items: [], total: 0 } });
    },
    getToken: async () => ("token" in over ? over.token : "TOKEN"),
    getAuthError: () => over.authError || null,
    classifySpotifyError: classify,
    spotifyErrorMessage: messages,
    spotifyErrorText: errorText,
    execFile: (file, args, opts, cb) => {
      calls.exec.push({ file, args, opts });
      return over.execFile ? over.execFile(file, args, opts, cb, calls) : (setImmediate(() => cb(null, "OK")), { kill() {} });
    },
    openExternal: async (url) => {
      calls.open.push(url);
      if (over.openExternal) return over.openExternal(url);
    },
    platform: over.platform || "darwin",
    hostname: over.hostname || "alok-macbook.local",
    now: over.now
  };
  return { svc: service.createSearchService(deps), calls };
}

// ----------------------------------------------------
// Hand-off URLs
// ----------------------------------------------------

test("hand-off: only the three allowlisted players, with their exact URLs", () => {
  assert.deepEqual(buildHandoffUrls("spotify", "Daft Punk"), {
    app: "spotify:search:Daft%20Punk",
    web: "https://open.spotify.com/search/Daft%20Punk"
  });
  assert.deepEqual(buildHandoffUrls("apple-music", "Daft Punk"), { web: "https://music.apple.com/search?term=Daft%20Punk" });
  assert.deepEqual(buildHandoffUrls("youtube-music", "Daft Punk"), { web: "https://music.youtube.com/search?q=Daft%20Punk" });
  for (const bad of ["", "auto", "SPOTIFY", "javascript", "file", "https://evil.example", null, undefined, 1, {}, ["spotify"]]) {
    assert.equal(buildHandoffUrls(bad, "Daft Punk"), null, String(bad));
  }
});

test("hand-off: the query is encodeURIComponent-ed (no way to add a path, query or fragment)", () => {
  const urls = buildHandoffUrls("youtube-music", "AC/DC & Queen?x=1#top");
  assert.equal(urls.web, "https://music.youtube.com/search?q=AC%2FDC%20%26%20Queen%3Fx%3D1%23top");
  const apple = buildHandoffUrls("apple-music", "तुम ही हो");
  assert.equal(apple.web, `https://music.apple.com/search?term=${encodeURIComponent("तुम ही हो")}`);
  const spotify = buildHandoffUrls("spotify", "../../me/player?x=1");
  assert.equal(spotify.app, `spotify:search:${encodeURIComponent("../../me/player?x=1")}`);
});

test("hand-off: control characters and bidi overrides are stripped, whitespace collapsed", () => {
  assert.equal(sanitizeQuery("  a\u0000b\nc\r\td\u007f\u0085e‮f⁦g  "), "a b c d e f g");
  assert.equal(buildHandoffUrls("spotify", "\u0007\u0008 Daft\u000bPunk \u001b").app, "spotify:search:Daft%20Punk");
});

test("hand-off: the query is capped at 200 characters without splitting a character", () => {
  assert.equal(sanitizeQuery("x".repeat(500)).length, 200);
  const emoji = sanitizeQuery("😀".repeat(250));
  assert.equal(Array.from(emoji).length, 200);
  assert.ok(!/[\ud800-\udbff]$/.test(emoji), "no lone high surrogate at the end");
  const hindi = sanitizeQuery("ह".repeat(300));
  assert.equal(Array.from(hindi).length, 200);
  // A huge paste is cut before it is processed
  assert.equal(sanitizeQuery("a ".repeat(1e6)).length <= 200, true);
});

test("hand-off: empty, blank or non-string queries build nothing", () => {
  for (const q of ["", "   ", "\u0000\n", null, undefined, 42, {}, ["Daft Punk"]]) {
    assert.equal(buildHandoffUrls("spotify", q), null);
  }
});

test("hand-off: a checked Spotify track id opens that exact song (Spotify only)", () => {
  assert.deepEqual(buildHandoffUrls("spotify", "anything", { trackId: TRACK_ID }), {
    app: `spotify:track:${TRACK_ID}`,
    web: `https://open.spotify.com/track/${TRACK_ID}`
  });
  assert.equal(buildHandoffUrls("spotify", "Daft Punk", { trackId: "bad id/../x" }).app, "spotify:search:Daft%20Punk");
  assert.equal(buildHandoffUrls("youtube-music", "Daft Punk", { trackId: TRACK_ID }).web, "https://music.youtube.com/search?q=Daft%20Punk");
});

test("hand-off: the final URL gate accepts only the exact schemes, hosts and shapes", () => {
  const good = [
    "spotify:search:Daft%20Punk",
    `spotify:track:${TRACK_ID}`,
    "https://open.spotify.com/search/Daft%20Punk",
    `https://open.spotify.com/track/${TRACK_ID}`,
    "https://music.apple.com/search?term=Daft%20Punk",
    "https://music.youtube.com/search?q=Daft%20Punk"
  ];
  for (const url of good) assert.equal(isAllowedHandoffUrl(url), true, url);
  const bad = [
    "spotify:search:Daft Punk",
    "spotify:search:",
    "spotify:user:alok",
    "spotify:track:short",
    "https://evil.example/search?q=x",
    "https://music.apple.com.evil.example/search?term=x",
    "https://open.spotify.com.evil.example/search/x",
    "http://music.youtube.com/search?q=x",
    "https://music.youtube.com/search?q=x#frag",
    "https://music.youtube.com/search?q=x&list=y",
    "https://music.youtube.com/watch?v=x",
    "https://user:pw@open.spotify.com/search/x",
    "https://open.spotify.com:8443/search/x",
    "https://open.spotify.com/search/x/../../me",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "",
    null,
    42
  ];
  for (const url of bad) assert.equal(isAllowedHandoffUrl(url), false, String(url));
});

test("hand-off: every URL the builder makes passes the gate (random input)", () => {
  const alphabet = ["a", "Z", "9", " ", "/", "?", "#", "&", "=", "%", ":", "\\", "'", "\"", "<", ">", "\u0000", "\n", "ह", "्", "😀", "‮", "é", "+", "@", ".", "~"];
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let i = 0; i < 400; i++) {
    let q = "";
    const n = 1 + Math.floor(rnd() * 260);
    for (let j = 0; j < n; j++) q += alphabet[Math.floor(rnd() * alphabet.length)];
    for (const target of service.HANDOFF_TARGETS) {
      const urls = buildHandoffUrls(target, q);
      if (!urls) {
        assert.equal(sanitizeQuery(q), "");
        continue;
      }
      if (urls.app) assert.ok(isAllowedHandoffUrl(urls.app), urls.app);
      assert.ok(isAllowedHandoffUrl(urls.web), urls.web);
    }
  }
});

test("hand-off service: Spotify app first, the web player if that fails, nothing for unknown targets", async () => {
  {
    const { svc, calls } = makeService();
    const res = await svc.handoff({ target: "spotify", query: " Daft  Punk " });
    assert.deepEqual(res, { ok: true, target: "spotify", opened: "app" });
    assert.deepEqual(calls.open, ["spotify:search:Daft%20Punk"]);
  }
  {
    const { svc, calls } = makeService({ openExternal: async (url) => { if (url.startsWith("spotify:")) throw new Error("no handler"); } });
    const res = await svc.handoff({ target: "spotify", query: "Daft Punk" });
    assert.deepEqual(res, { ok: true, target: "spotify", opened: "web" });
    assert.deepEqual(calls.open, ["spotify:search:Daft%20Punk", "https://open.spotify.com/search/Daft%20Punk"]);
  }
  {
    const { svc, calls } = makeService();
    assert.equal((await svc.handoff({ target: "https://evil.example", query: "x" })).ok, false);
    assert.equal((await svc.handoff({ target: "apple-music", query: "   " })).ok, false);
    assert.equal((await svc.handoff({ target: "spotify", query: "x", url: "https://evil.example" })).ok, true);
    assert.deepEqual(calls.open, ["spotify:search:x"], "a url field from the renderer is ignored");
  }
  {
    const { svc, calls } = makeService();
    await svc.handoff({ target: "apple-music", query: "Arijit Singh" });
    await svc.handoff({ target: "youtube-music", query: "Arijit Singh" });
    await svc.handoff({ target: "spotify", query: "x", trackId: TRACK_ID });
    assert.deepEqual(calls.open, [
      "https://music.apple.com/search?term=Arijit%20Singh",
      "https://music.youtube.com/search?q=Arijit%20Singh",
      `spotify:track:${TRACK_ID}`
    ]);
  }
});

// ----------------------------------------------------
// LRCLIB normalisation and de-duplication
// ----------------------------------------------------

const lrc = (title, artist, duration, extra = {}) => ({
  id: Math.floor(Math.random() * 1e6), trackName: title, artistName: artist, albumName: "Album", duration,
  instrumental: false, plainLyrics: null, syncedLyrics: null, ...extra
});

test("LRCLIB: items are normalised and checked field by field", () => {
  const out = palette.normaliseLrclibResults([
    { id: 7, trackName: "  Silver   Streets ", artistName: "Test\u0000Artist", albumName: "Night Atlas", duration: 200.4, instrumental: false, plainLyrics: "a", syncedLyrics: "[00:01.00] a" },
    { trackName: "", artistName: "x" },
    { trackName: 42 },
    null,
    "junk",
    { trackName: "Instrumental", artistName: "B", duration: "NaN", instrumental: true, plainLyrics: "", syncedLyrics: "" }
  ]);
  assert.equal(out.length, 2);
  assert.deepEqual(
    { ...out[0], syncedLyrics: undefined, plainLyrics: undefined },
    { source: "lrclib", id: 7, title: "Silver Streets", artist: "Test Artist", album: "Night Atlas", durationMs: 200400, instrumental: false, synced: true, plain: true, syncedLyrics: undefined, plainLyrics: undefined }
  );
  assert.equal(out[1].durationMs, 0);
  assert.equal(out[1].instrumental, true);
  assert.equal(out[1].synced, false);
  assert.deepEqual(palette.normaliseLrclibResults({ syncedLyrics: "x" }), [], "an object instead of a list");
  assert.deepEqual(palette.normaliseLrclibResults(null), []);
});

test("LRCLIB: same title + artist within 2 s is one row, keeping the synced lyrics", () => {
  const out = palette.normaliseLrclibResults([
    lrc("Tum Hi Ho", "Arijit Singh", 262, { plainLyrics: "plain" }),
    lrc("Tum Hi Ho", "Arijit Singh", 263.5, { syncedLyrics: "[00:01.00] synced" }),
    lrc("TUM HI HO!", "arijit singh", 261, { plainLyrics: "again" }),
    lrc("Tum Hi Ho", "Arijit Singh", 300, { plainLyrics: "unplugged" }),
    lrc("Tum Hi Ho", "Someone Else", 262, {}),
    lrc("Don't Stop", "Band", 180, {}),
    lrc("dont stop", "band", 181, { syncedLyrics: "[00:01.00] x" })
  ]);
  assert.deepEqual(out.map((r) => [r.title, r.artist, r.durationMs, r.synced]), [
    ["Tum Hi Ho", "Arijit Singh", 263500, true], // the synced twin replaced the first, in its place
    ["Tum Hi Ho", "Arijit Singh", 300000, false], // 38 s longer: another version
    ["Tum Hi Ho", "Someone Else", 262000, false],
    ["dont stop", "band", 181000, true]
  ]);
});

test("LRCLIB: at most 20 rows", () => {
  const many = Array.from({ length: 40 }, (_, i) => lrc(`Song ${i}`, "A", 100 + i * 5));
  assert.equal(palette.normaliseLrclibResults(many).length, 20);
});

test("LRC preview parsing: timestamps, several per line, metadata skipped, sorted", () => {
  const lines = palette.parseLrc("[ar:Someone]\n[00:05.50]second\n[00:01.00][01:02.25] first and later\nno stamp\n[00:03.5]  third  ");
  assert.deepEqual(lines, [
    { timeMs: 1000, text: "first and later" },
    { timeMs: 3500, text: "third" },
    { timeMs: 5500, text: "second" },
    { timeMs: 62250, text: "first and later" }
  ]);
  assert.deepEqual(palette.parseLrc(null), []);
  assert.equal(palette.formatDuration(262000), "4:22");
  assert.equal(palette.formatDuration(3725000), "1:02:05");
  assert.equal(palette.formatDuration(-5), "0:00");
});

// ----------------------------------------------------
// Tier selection and the "Search opens in" target
// ----------------------------------------------------

test("tiers: Spotify Premium plays, Music on a Mac plays, everyone else hands off", () => {
  const T = palette.TIERS;
  const cases = [
    [{ service: "spotify", platform: "win32", spotifyConnected: true }, T.SPOTIFY],
    [{ service: "spotify", platform: "darwin", spotifyConnected: true }, T.SPOTIFY],
    [{ service: "universal", platform: "win32", spotifyConnected: true }, T.SPOTIFY],
    [{ service: "spotify", platform: "win32", spotifyConnected: true, spotifyBlocked: "premium-required" }, T.LRCLIB],
    [{ service: "spotify", platform: "win32", spotifyConnected: true, spotifyBlocked: "app-not-allowed" }, T.LRCLIB],
    [{ service: "spotify", platform: "win32", spotifyConnected: false }, T.LRCLIB],
    [{ service: "apple-music", platform: "darwin", spotifyConnected: true }, T.APPLE],
    [{ service: "apple-music", platform: "darwin", spotifyConnected: false }, T.APPLE],
    [{ service: "apple-music", platform: "win32", spotifyConnected: false }, T.LRCLIB],
    [{ service: "apple-music", platform: "win32", spotifyConnected: true }, T.LRCLIB],
    [{ service: "universal", platform: "darwin", spotifyConnected: false }, T.LRCLIB],
    [{}, T.LRCLIB],
    [undefined, T.LRCLIB]
  ];
  for (const [ctx, want] of cases) assert.equal(palette.selectTier(ctx), want, JSON.stringify(ctx));
});

test("hand-off target: the setting wins, auto follows the player LUMEN is following", () => {
  const r = palette.resolveHandoffTarget;
  assert.equal(r("youtube-music", { service: "spotify" }), "youtube-music");
  assert.equal(r("apple-music", { service: "universal", device: "Spotify" }), "apple-music");
  assert.equal(r("auto", { service: "spotify" }), "spotify");
  assert.equal(r("auto", { service: "apple-music" }), "apple-music");
  assert.equal(r("auto", { service: "universal", device: "YouTube Music" }), "youtube-music");
  assert.equal(r("auto", { service: "universal", device: "Apple Music" }), "apple-music");
  assert.equal(r("auto", { service: "universal", device: "iTunes" }), "apple-music");
  assert.equal(r("auto", { service: "universal", device: "Spotify" }), "spotify");
  assert.equal(r("auto", { service: "universal", device: "Chrome" }), "spotify");
  assert.equal(r(undefined, {}), "spotify");
  assert.equal(r("https://evil.example", { service: "apple-music" }), "apple-music", "unknown settings mean auto");
});

// ----------------------------------------------------
// LRU cache and the renderer's query cleaning
// ----------------------------------------------------

test("cache: keeps the 50 most recently used queries, refreshes on use, expires old pages", () => {
  let now = 0;
  const cache = new palette.LruCache(50, 1000, () => now);
  for (let i = 0; i < 50; i++) cache.set(palette.cacheKey("lrclib", `q${i}`, 0), i);
  assert.equal(cache.get(palette.cacheKey("lrclib", "Q0", 0)), 0, "keys ignore case");
  cache.set(palette.cacheKey("lrclib", "q50", 0), 50);
  assert.equal(cache.size, 50);
  assert.equal(cache.get(palette.cacheKey("lrclib", "q1", 0)), undefined, "q1 was the least recently used");
  assert.equal(cache.get(palette.cacheKey("lrclib", "q0", 0)), 0);
  assert.notEqual(palette.cacheKey("spotify", "q", 0), palette.cacheKey("lrclib", "q", 0));
  assert.notEqual(palette.cacheKey("spotify", "q", 0), palette.cacheKey("spotify", "q", 10));
  now = 5000;
  assert.equal(cache.get(palette.cacheKey("lrclib", "q0", 0)), undefined, "expired");
});

test("renderer query cleaning matches main's", () => {
  for (const q of ["  Daft  Punk ", "a\u0000b", "x".repeat(300), "😀".repeat(210), "तुम‮ही हो", "", "\n\t"]) {
    assert.equal(palette.cleanQuery(q), sanitizeQuery(q), JSON.stringify(q).slice(0, 40));
  }
  assert.equal(palette.handoffQueryFor({ title: "Tum Hi Ho", artist: "Arijit Singh" }), "Tum Hi Ho Arijit Singh");
  assert.equal(palette.parseRetryAfter("1"), 1000);
  assert.equal(palette.parseRetryAfter(null), 2000);
  assert.equal(palette.parseRetryAfter("999"), 10000);
});

// ----------------------------------------------------
// Apple Music: AppleScript argument passing (never interpolated)
// ----------------------------------------------------

test("AppleScript: the script text is constant; the query only travels as argv", () => {
  const evil = '"; do shell script "touch /tmp/pwned" --';
  const args = appleScriptArgs(APPLE_SEARCH_SCRIPT, evil);
  assert.deepEqual(args, ["-e", APPLE_SEARCH_SCRIPT, "Q" + evil]);
  assert.ok(!APPLE_SEARCH_SCRIPT.includes("pwned"));
  assert.ok(APPLE_SEARCH_SCRIPT.startsWith("on run argv"));
  assert.ok(/text 2 thru -1 of \(item 1 of argv\)/.test(APPLE_SEARCH_SCRIPT));
  assert.ok(/search library playlist 1 for q only songs/.test(APPLE_SEARCH_SCRIPT));
  assert.ok(!/\$\{/.test(APPLE_SEARCH_SCRIPT) && !/\$\{/.test(APPLE_PLAY_SCRIPT));
  // A query that looks like an osascript option can't become one
  assert.equal(appleScriptArgs(APPLE_SEARCH_SCRIPT, "-e beep")[2], "Q-e beep");
});

test("AppleScript: library search runs /usr/bin/osascript with the same script for every query, 4 s timeout", async () => {
  const out = `OK${RS}A1B2C3D4E5F60718${FS}Silver Streets${FS}Test Artist${FS}Night Atlas${FS}200123${RS}0f1e2d3c4b5a6978${FS}तुम ही हो${FS}Arijit Singh${FS}Aashiqui 2${FS}262000`;
  const { svc, calls } = makeService({ execFile: (file, args, opts, cb) => { setImmediate(() => cb(null, out)); return { kill() {} }; } });
  const a = await svc.appleMusicSearch({ query: "silver" });
  const b = await svc.appleMusicSearch({ query: '"; quit app "Finder' });
  assert.equal(calls.exec.length, 2);
  for (const c of calls.exec) {
    assert.equal(c.file, "/usr/bin/osascript");
    assert.equal(c.args[0], "-e");
    assert.equal(c.args[1], APPLE_SEARCH_SCRIPT);
    assert.equal(c.opts.timeout, 4000);
  }
  assert.equal(calls.exec[0].args[2], "Qsilver");
  assert.equal(calls.exec[1].args[2], 'Q"; quit app "Finder');
  assert.equal(a.ok, true);
  assert.deepEqual(a.results.map((r) => [r.id, r.title, r.durationMs]), [["A1B2C3D4E5F60718", "Silver Streets", 200123], ["0F1E2D3C4B5A6978", "तुम ही हो", 262000]]);
  assert.equal(b.ok, true);
});

test("AppleScript: not macOS, Music closed, malformed rows, 25 results at most", async () => {
  const { svc, calls } = makeService({ platform: "win32" });
  assert.equal((await svc.appleMusicSearch({ query: "x" })).code, "unsupported");
  assert.equal((await svc.appleMusicPlay({ id: "A1B2C3D4E5F60718" })).code, "unsupported");
  assert.equal(calls.exec.length, 0);
  assert.equal(parseAppleSearchOutput("NOT_RUNNING\n").code, "not-running");
  assert.equal(parseAppleSearchOutput("garbage").ok, false);
  const rows = [`ZZZZ${FS}bad id${FS}a${FS}b${FS}1`, `A1B2C3D4E5F60718${FS}too${FS}few`, `A1B2C3D4E5F60718${FS}${FS}no title${FS}x${FS}1`];
  for (let i = 0; i < 40; i++) rows.push(`ABCDEF0123456${i.toString(16).padStart(3, "0")}${FS}Song ${i}${FS}A${FS}B${FS}${i * 1000}`);
  const parsed = parseAppleSearchOutput("OK" + RS + rows.join(RS));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.results.length, 25);
  assert.equal(parsed.results[0].title, "Song 0");
});

test("AppleScript: a newer search kills the one in flight; a slow one times out", async () => {
  const children = [];
  const { svc } = makeService({
    execFile: (file, args, opts, cb) => {
      const child = { killed: false, kill() { this.killed = true; const e = new Error("killed"); e.killed = true; e.signal = "SIGTERM"; setImmediate(() => cb(e, "")); } };
      children.push(child);
      if (args[2] === "Qsecond") setImmediate(() => cb(null, "OK"));
      return child;
    }
  });
  const first = svc.appleMusicSearch({ query: "first" });
  const second = svc.appleMusicSearch({ query: "second" });
  assert.deepEqual(await first, { ok: false, code: "aborted" });
  assert.equal((await second).ok, true);
  assert.equal(children[0].killed, true);

  const slow = makeService({ execFile: (file, args, opts, cb) => { const e = new Error("timeout"); e.killed = true; e.signal = "SIGTERM"; setImmediate(() => cb(e, "")); return { kill() {} }; } });
  assert.equal((await slow.svc.appleMusicSearch({ query: "x" })).code, "timeout");
});

test("AppleScript: play takes only a 16-digit persistent ID, passed as argv", async () => {
  const { svc, calls } = makeService();
  for (const id of ["", "xyz", "A1B2C3D4E5F6071", "A1B2C3D4E5F607189", 'A1B2C3D4E5F60718" & quit', null, 5]) {
    assert.equal((await svc.appleMusicPlay({ id })).code, "invalid", String(id));
  }
  assert.equal(calls.exec.length, 0);
  assert.deepEqual(await svc.appleMusicPlay({ id: "a1b2c3d4e5f60718" }), { ok: true });
  assert.deepEqual(calls.exec[0].args, ["-e", APPLE_PLAY_SCRIPT, "QA1B2C3D4E5F60718"]);
});

// ----------------------------------------------------
// Spotify: response mapping, error mapping, search, play / queue
// ----------------------------------------------------

const spotifyTrack = (id, extra = {}) => ({
  id, name: `Song ${id.slice(0, 3)}`, duration_ms: 201000, explicit: false, is_playable: true,
  artists: [{ name: "Artist One" }, { name: "Artist Two" }],
  album: { name: "Album", images: [
    { url: "https://i.scdn.co/image/large640", width: 640 },
    { url: "https://i.scdn.co/image/small64", width: 64 },
    { url: "https://i.scdn.co/image/mid300", width: 300 }
  ] },
  uri: "spotify:track:IGNORED",
  ...extra
});

test("Spotify mapping: checked ids, rebuilt URIs, joined artists, small CDN art", () => {
  const t = mapSpotifyTrack(spotifyTrack(TRACK_ID));
  assert.deepEqual(t, {
    source: "spotify", id: TRACK_ID, uri: `spotify:track:${TRACK_ID}`, title: "Song 4uL", artist: "Artist One, Artist Two",
    album: "Album", durationMs: 201000, explicit: false, playable: true, image: "https://i.scdn.co/image/small64"
  });
  assert.equal(mapSpotifyTrack(spotifyTrack("bad/id")), null);
  assert.equal(mapSpotifyTrack({ id: TRACK_ID, name: "" }), null);
  assert.equal(mapSpotifyTrack(spotifyTrack(TRACK_ID, { album: { images: [{ url: "https://evil.example/x.png", width: 64 }] } })).image, "");
  assert.equal(mapSpotifyTrack(spotifyTrack(TRACK_ID, { is_playable: false })).playable, false);

  const ids = Array.from({ length: 12 }, (_, i) => `${String(i).padStart(2, "0")}${"x".repeat(20)}`);
  const page = mapSpotifySearch({ tracks: { items: ids.map((id) => spotifyTrack(id)).concat([null, { id: "dup" }]), total: 57, next: "https://api.spotify.com/v1/search?offset=10" } }, 0);
  assert.equal(page.results.length, 10, "a page is 10 results (Feb 2026 limit)");
  assert.equal(page.nextOffset, 10);
  assert.equal(mapSpotifySearch({ tracks: { items: [], total: 57, next: null } }, 50).nextOffset, null);
  assert.equal(mapSpotifySearch({ tracks: { items: [], total: 15, next: "x" } }, 10).nextOffset, null, "no page past the total");
  assert.equal(mapSpotifySearch({ tracks: { items: [], total: 5000, next: "x" } }, 990).nextOffset, null, "Spotify stops at offset 1000");
  assert.deepEqual(mapSpotifySearch(null, 0), { results: [], total: 0, nextOffset: null });
});

test("Spotify errors: 403 Premium / not allowed, 404 no device, 429 Retry-After, 401, 5xx", () => {
  const deps = { classifySpotifyError: classify, spotifyErrorMessage: messages, spotifyErrorText: errorText, now: 1000 };
  const premium = mapSpotifyError(403, { error: { status: 403, message: "Player command failed: Premium required", reason: "PREMIUM_REQUIRED" } }, null, "player", deps);
  assert.deepEqual(premium, { ok: false, code: "premium-required", errorCode: "premium-required", status: 403, error: "premium-required:player", fallback: true });
  const notAllowed = mapSpotifyError(403, { error: { message: "User not registered in the Developer Dashboard" } }, null, "read", deps);
  assert.equal(notAllowed.code, "app-not-allowed");
  assert.equal(notAllowed.fallback, true);
  const noDevice = mapSpotifyError(404, { error: { message: "Player command failed: No active device found", reason: "NO_ACTIVE_DEVICE" } }, null, "player", deps);
  assert.equal(noDevice.code, "no-device");
  assert.equal(noDevice.fallback, true);
  assert.equal(mapSpotifyError(404, "", null, "read", deps).code, "failed");
  const limited = mapSpotifyError(429, "", "7", "read", deps);
  assert.deepEqual(limited, { ok: false, code: "rate-limited", status: 429, retryAfterMs: 7000, error: "Spotify asked LUMEN to slow down." });
  assert.equal(mapSpotifyError(401, "", null, "read", deps).code, "auth-expired");
  assert.equal(mapSpotifyError(502, "", null, "read", deps).code, "server");

  assert.equal(parseRetryAfter("3", 0), 3000);
  assert.equal(parseRetryAfter("0", 0), 1000, "at least 1 s");
  assert.equal(parseRetryAfter("86400", 0), 3600000, "at most 1 h");
  assert.equal(parseRetryAfter(new Date(61000).toUTCString(), 1000), 60000, "an HTTP date");
  assert.equal(parseRetryAfter("soon", 0), 5000);
  assert.equal(parseRetryAfter(null, 0), 5000);
});

test("Spotify search: type=track, limit 10, offset, market; 429 closes the gate until Retry-After passes", async () => {
  let now = 10000;
  let status = 200;
  const { svc, calls } = makeService({
    now: () => now,
    fetch: (url) => (status === 429
      ? response(429, "", { "Retry-After": "5" })
      : response(200, { tracks: { items: [spotifyTrack(TRACK_ID)], total: 1, next: null } }))
  });
  const ok = await svc.spotifySearch({ query: " daft  punk & co ", offset: 20 });
  assert.equal(ok.ok, true);
  assert.equal(ok.results[0].uri, `spotify:track:${TRACK_ID}`);
  const url = new URL(calls.fetch[0].url);
  assert.equal(url.origin + url.pathname, "https://api.spotify.com/v1/search");
  assert.deepEqual(Object.fromEntries(url.searchParams), { q: "daft punk & co", type: "track", limit: "10", offset: "20", market: "from_token" });
  assert.equal(calls.fetch[0].init.headers.Authorization, "Bearer TOKEN");

  for (const offset of [-10, 2000, 1.5, "10; drop"]) {
    await svc.spotifySearch({ query: "x", offset });
    assert.equal(new URL(calls.fetch[calls.fetch.length - 1].url).searchParams.get("offset"), "0");
  }

  status = 429;
  const limited = await svc.spotifySearch({ query: "x" });
  assert.equal(limited.code, "rate-limited");
  assert.equal(limited.retryAfterMs, 5000);
  const before = calls.fetch.length;
  status = 200;
  now += 2000;
  const gated = await svc.spotifySearch({ query: "x" });
  assert.equal(gated.code, "rate-limited");
  assert.equal(gated.retryAfterMs, 3000);
  assert.equal(calls.fetch.length, before, "no request while Spotify asked to wait");
  now += 3001;
  assert.equal((await svc.spotifySearch({ query: "x" })).ok, true);
});

test("Spotify search: a newer search aborts the one in flight; refusals fall back", async () => {
  const { svc } = makeService({
    fetch: (url, init) => new Promise((resolve, reject) => {
      if (url.includes("q=slow")) {
        init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      } else {
        resolve(response(200, { tracks: { items: [], total: 0 } }));
      }
    })
  });
  const slow = svc.spotifySearch({ query: "slow" });
  const fast = svc.spotifySearch({ query: "fast" });
  assert.deepEqual(await slow, { ok: false, code: "aborted" });
  assert.equal((await fast).ok, true);

  const free = makeService({ fetch: () => response(403, { error: { status: 403, message: "Premium required" } }) });
  const refused = await free.svc.spotifySearch({ query: "x" });
  assert.equal(refused.code, "premium-required");
  assert.equal(refused.fallback, true);

  const signedOut = makeService({ token: null, authError: { errorCode: "app-not-allowed", error: "blocked" } });
  assert.deepEqual(await signedOut.svc.spotifySearch({ query: "x" }), { ok: false, code: "app-not-allowed", errorCode: "app-not-allowed", error: "blocked", fallback: true });
  assert.equal(signedOut.calls.fetch.length, 0);
  assert.equal((await makeService({ token: null }).svc.spotifySearch({ query: "x" })).code, "not-connected");
  assert.equal((await free.svc.spotifySearch({ query: "  " })).code, "invalid");
});

test("Spotify play: play now, add to queue, wake this computer when no device is active", async () => {
  {
    const { svc, calls } = makeService({ fetch: () => response(204, "") });
    assert.deepEqual(await svc.spotifyPlay({ uri: `spotify:track:${TRACK_ID}` }), { ok: true, action: "play" });
    assert.equal(calls.fetch[0].url, "https://api.spotify.com/v1/me/player/play");
    assert.equal(calls.fetch[0].init.method, "PUT");
    assert.deepEqual(JSON.parse(calls.fetch[0].init.body), { uris: [`spotify:track:${TRACK_ID}`] });
    assert.deepEqual(await svc.spotifyPlay({ uri: `spotify:track:${TRACK_ID}`, action: "queue" }), { ok: true, action: "queue" });
    assert.equal(calls.fetch[1].url, `https://api.spotify.com/v1/me/player/queue?uri=spotify%3Atrack%3A${TRACK_ID}`);
    assert.equal(calls.fetch[1].init.method, "POST");
  }
  {
    const devices = { devices: [
      { id: "phone1", name: "Pixel", type: "Smartphone", is_active: false, is_restricted: false },
      { id: "tv1", name: "Living Room", type: "TV", is_active: false, is_restricted: true },
      { id: "mac1", name: "alok-macbook", type: "Computer", is_active: false, is_restricted: false }
    ] };
    const { svc, calls } = makeService({
      fetch: (url) => {
        if (url.endsWith("/me/player/devices")) return response(200, devices);
        if (url.includes("device_id=")) return response(204, "");
        return response(404, { error: { status: 404, message: "Player command failed: No active device found", reason: "NO_ACTIVE_DEVICE" } });
      }
    });
    const res = await svc.spotifyPlay({ uri: `spotify:track:${TRACK_ID}` });
    assert.deepEqual(res, { ok: true, action: "play", device: "alok-macbook" });
    assert.equal(calls.fetch[2].url, "https://api.spotify.com/v1/me/player/play?device_id=mac1");
  }
  {
    const { svc } = makeService({ fetch: (url) => (url.endsWith("/devices") ? response(200, { devices: [] }) : response(404, "")) });
    const res = await svc.spotifyPlay({ uri: `spotify:track:${TRACK_ID}` });
    assert.equal(res.code, "no-device");
    assert.equal(res.fallback, true);
  }
  {
    const { svc } = makeService({ fetch: () => response(403, { error: { status: 403, message: "Player command failed: Premium required", reason: "PREMIUM_REQUIRED" } }) });
    const res = await svc.spotifyPlay({ uri: `spotify:track:${TRACK_ID}` });
    assert.equal(res.code, "premium-required");
    assert.equal(res.fallback, true);
  }
  {
    const { svc, calls } = makeService();
    for (const uri of ["spotify:track:short", "spotify:album:4uLU6hMCjMI75M1A2tKUQC", "https://evil.example", "", null]) {
      assert.equal((await svc.spotifyPlay({ uri })).code, "invalid");
    }
    assert.equal(calls.fetch.length, 0);
  }
});

test("Spotify devices: active first, then this computer, then any computer, never restricted ones", () => {
  const d = (id, name, type, extra = {}) => ({ id, name, type, is_active: false, is_restricted: false, ...extra });
  assert.equal(pickSpotifyDevice([d("a", "Phone", "Smartphone"), d("b", "Speaker", "Speaker", { is_active: true })], "mac").id, "b");
  assert.equal(pickSpotifyDevice([d("a", "Office PC", "Computer"), d("b", "ALOK-PC", "Computer")], "alok-pc").id, "b");
  assert.equal(pickSpotifyDevice([d("a", "Phone", "Smartphone"), d("b", "Work laptop", "Computer")], "home").id, "b");
  assert.equal(pickSpotifyDevice([d("a", "Phone", "Smartphone")], "home").id, "a");
  assert.equal(pickSpotifyDevice([d("a", "TV", "TV", { is_restricted: true })], "home"), null);
  assert.equal(pickSpotifyDevice(null, "home"), null);
});

test("hand-off follow gap: promise synced lyrics only when LUMEN's source sees that player", () => {
  const gap = palette.handoffFollowGap;
  const ctx = (o) => ({ service: "universal", target: "spotify", platform: "win32", spotifyConnected: false, spotifyReadable: false, ...o });
  // System Media: every app on Windows, the Spotify / Music apps on macOS
  assert.equal(gap(ctx({ target: "youtube-music" })), null);
  assert.equal(gap(ctx({ platform: "darwin", target: "spotify" })), null);
  assert.equal(gap(ctx({ platform: "darwin", target: "apple-music" })), null);
  assert.deepEqual(gap(ctx({ platform: "darwin", target: "youtube-music" })).canSwitch, false);
  // A free Spotify account (not connected, or Premium refused) is not followed: offer System Media
  assert.equal(gap(ctx({ service: "spotify" })).canSwitch, true);
  assert.match(gap(ctx({ service: "spotify" })).why, /isn't connected/);
  assert.match(gap(ctx({ service: "spotify", spotifyConnected: true })).why, /Premium/);
  assert.equal(gap(ctx({ service: "spotify", spotifyConnected: true, spotifyReadable: true })), null);
  assert.match(gap(ctx({ service: "spotify", spotifyConnected: true, spotifyReadable: true, target: "youtube-music" })).why, /Spotify account/);
  // Apple Music follows the Music app (macOS) only
  assert.equal(gap(ctx({ service: "apple-music", platform: "darwin", target: "apple-music" })), null);
  assert.equal(gap(ctx({ service: "apple-music", platform: "darwin", target: "spotify" })).canSwitch, true);
  assert.equal(gap(ctx({ service: "something-else" })), null);
  assert.equal(gap(null), null);
});
