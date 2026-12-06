// Unit tests for LUMEN 4.1 main.js: Spotify 2026 403 mapping, settings validator
// (per-song lyric offsets, frame-rate modes) and the battery power monitor.
// usage: node --test test-main.js   (LUMEN_REPO=<worktree>)
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { loadMain } = require("./load-main");

const REPO = process.env.LUMEN_REPO || "/home/user/lumen";
const M = loadMain(REPO);
const I = M.internals;

// ---------------------------------------------------------------- fetch stub
const realFetch = global.fetch;
let routes = [];
const fetchLog = [];
function respond(status, body) {
  const text = typeof body === "string" ? body : body === undefined ? "" : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => JSON.parse(text)
  };
}
global.fetch = async (url, opts = {}) => {
  fetchLog.push({ url: String(url), method: opts.method || "GET" });
  for (const r of routes) if (r.match.test(String(url))) return r.reply(String(url), opts);
  throw new Error(`unexpected fetch ${url}`);
};
test.after(() => { global.fetch = realFetch; });

// Puts a usable (unexpired) access token in main's settings through its own loader
function loginWithToken(extra = {}) {
  fs.writeFileSync(path.join(M.userData, "lumen-settings.json"), JSON.stringify({
    spotifyClientId: "0123456789abcdef0123456789abcdef",
    accessToken: "AT", refreshToken: "RT", tokenExpiresAt: Date.now() + 3600e3, ...extra
  }));
  I.loadSettings();
}

const PREMIUM_PLAYER = { error: { status: 403, message: "Player command failed: Premium required", reason: "PREMIUM_REQUIRED" } };
const OWNER_PREMIUM = { error: { status: 403, message: "Active premium subscription required for the owner of the app." } };
const NOT_REGISTERED = "Check settings on developer.spotify.com/dashboard, the user may not be registered.";

// ---------------------------------------------------------------- classifySpotifyError
test("classify: Premium / registration 403s map to structured codes", () => {
  const c = I.classifySpotifyError;
  assert.strictEqual(c(403, PREMIUM_PLAYER, "player"), "premium-required");
  assert.strictEqual(c(403, { error: { status: 403, message: "Premium required" } }, "read"), "premium-required");
  assert.strictEqual(c(403, "PREMIUM_REQUIRED", "read"), "premium-required");
  assert.strictEqual(c(403, OWNER_PREMIUM, "read"), "premium-required");
  assert.strictEqual(c(403, NOT_REGISTERED, "read"), "app-not-allowed");
  assert.strictEqual(c(403, { error: { status: 403, message: NOT_REGISTERED } }, "player"), "app-not-allowed");
  assert.strictEqual(c("403", NOT_REGISTERED), "app-not-allowed", "string status + default context");
});

test("classify: bare 403 depends on what was called", () => {
  const c = I.classifySpotifyError;
  assert.strictEqual(c(403, "", "read"), "app-not-allowed");
  assert.strictEqual(c(403, {}, "token"), "app-not-allowed");
  assert.strictEqual(c(403, "", "player"), "premium-required");
  assert.strictEqual(c(403, null, "player"), "premium-required");
});

test("classify: other errors stay generic (no false Premium alarms)", () => {
  const c = I.classifySpotifyError;
  assert.strictEqual(c(403, { error: { status: 403, message: "Insufficient client scope" } }, "read"), null);
  assert.strictEqual(c(403, { error: { status: 403, message: "Player command failed: Restriction violated", reason: "UNKNOWN" } }, "player"), null);
  assert.strictEqual(c(404, PREMIUM_PLAYER, "player"), null);
  assert.strictEqual(c(429, OWNER_PREMIUM, "read"), null);
  assert.strictEqual(c(401, OWNER_PREMIUM, "read"), null, "401 outside the token endpoint is an expired token");
  assert.strictEqual(c(500, "", "read"), null);
  assert.strictEqual(c(200, OWNER_PREMIUM, "read"), null);
  assert.strictEqual(c(400, { error: "invalid_client", error_description: "Invalid client" }, "token"), null);
  assert.strictEqual(c(400, { error: "invalid_grant", error_description: "Refresh token revoked" }, "token"), null);
});

test("classify: token endpoint 400/401/403 bodies", () => {
  const c = I.classifySpotifyError;
  assert.strictEqual(c(400, { error: "invalid_request", error_description: "User not registered in the Developer Dashboard" }, "token"), "app-not-allowed");
  assert.strictEqual(c(403, { error: "access_denied", error_description: "Active premium subscription required for the owner of the app" }, "token"), "premium-required");
  assert.strictEqual(c(401, { error: "invalid_client", error_description: "Premium required for this app" }, "token"), "premium-required");
});

test("spotifyErrorText flattens JSON and text bodies", () => {
  assert.strictEqual(I.spotifyErrorText(PREMIUM_PLAYER), "Player command failed: Premium required · PREMIUM_REQUIRED");
  assert.strictEqual(I.spotifyErrorText({ error: "invalid_grant", error_description: "Bad" }), "invalid_grant · Bad");
  assert.strictEqual(I.spotifyErrorText("  plain  "), "plain");
  assert.strictEqual(I.spotifyErrorText(undefined), "");
  assert.match(I.spotifyErrorMessage("premium-required"), /Premium/);
  assert.match(I.spotifyErrorMessage("app-not-allowed"), /5/);
  assert.strictEqual(I.spotifyErrorMessage("other"), "");
});

// ---------------------------------------------------------------- IPC: spotify:current / player actions
test("spotify:current maps 403 'user may not be registered' (plain text body)", async () => {
  loginWithToken();
  routes = [{ match: /api\.spotify\.com\/v1\/me\/player$/, reply: () => respond(403, NOT_REGISTERED) }];
  const res = await M.invoke("spotify:current");
  assert.strictEqual(res.connected, false);
  assert.strictEqual(res.errorCode, "app-not-allowed");
  assert.strictEqual(res.status, 403);
  assert.match(res.error, /Client ID/);
});

test("spotify:current maps 403 owner-needs-Premium", async () => {
  loginWithToken();
  routes = [{ match: /\/me\/player$/, reply: () => respond(403, OWNER_PREMIUM) }];
  const res = await M.invoke("spotify:current");
  assert.deepStrictEqual([res.connected, res.errorCode], [false, "premium-required"]);
});

test("spotify:current keeps other errors generic and success unchanged", async () => {
  loginWithToken();
  routes = [{ match: /\/me\/player$/, reply: () => respond(500, { error: { status: 500, message: "Server error" } }) }];
  const err = await M.invoke("spotify:current");
  assert.strictEqual(err.errorCode, undefined);
  assert.strictEqual(err.connected, true);
  assert.match(err.error, /Server error/);
  routes = [{ match: /\/me\/player$/, reply: () => respond(200, {
    is_playing: true, progress_ms: 1234,
    item: { name: "Song", duration_ms: 200000, artists: [{ name: "A" }], album: { name: "Al", images: [] } }
  }) }];
  const ok = await M.invoke("spotify:current");
  assert.deepStrictEqual([ok.connected, ok.playing, ok.track, ok.progressMs], [true, true, "Song", 1234]);
});

test("player actions return { ok:false, errorCode } on 403 PREMIUM_REQUIRED", async () => {
  loginWithToken();
  routes = [{ match: /\/me\/player\/seek/, reply: () => respond(403, PREMIUM_PLAYER) }];
  const res = await M.invoke("spotify:seek", 61234.6);
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.errorCode, "premium-required");
  assert.strictEqual(res.errorContext, "player"); // the command was refused, reads may work
  assert.match(fetchLog[fetchLog.length - 1].url, /seek\?position_ms=61235$/);
  assert.strictEqual(fetchLog[fetchLog.length - 1].method, "PUT");
});

test("player actions: success, bad seek input, 404, network error, repeat whitelist", async () => {
  loginWithToken();
  routes = [{ match: /\/me\/player\//, reply: () => respond(204, "") }];
  assert.strictEqual(await M.invoke("spotify:seek", 5000), true);
  assert.strictEqual(await M.invoke("spotify:seek", "nope"), true);
  assert.match(fetchLog[fetchLog.length - 1].url, /position_ms=0$/);
  assert.strictEqual(await M.invoke("spotify:seek", -50), true);
  assert.match(fetchLog[fetchLog.length - 1].url, /position_ms=0$/);
  await M.invoke("spotify:repeat", "context&x=1");
  assert.match(fetchLog[fetchLog.length - 1].url, /repeat\?state=off$/);
  routes = [{ match: /\/me\/player\//, reply: () => respond(404, { error: { status: 404, message: "Player command failed: No active device found" } }) }];
  const r404 = await M.invoke("spotify:play");
  assert.deepStrictEqual([r404.ok, r404.status, r404.errorCode], [false, 404, undefined]);
  routes = [{ match: /\/me\/player\//, reply: () => { throw new Error("ECONNRESET"); } }];
  const rNet = await M.invoke("spotify:next");
  assert.strictEqual(rNet.ok, false);
  assert.match(rNet.error, /ECONNRESET/);
  routes = [{ match: /\/me\/player\//, reply: () => respond(403, "") }];
  const bare = await M.invoke("spotify:pause");
  assert.strictEqual(bare.errorCode, "premium-required");
  assert.strictEqual(bare.errorContext, "player");
});

test("token refresh refused (403 Premium) is reported by spotify:current and actions", async () => {
  loginWithToken({ accessToken: "", tokenExpiresAt: 0 });
  routes = [{ match: /accounts\.spotify\.com\/api\/token/, reply: () => respond(403, { error: "access_denied", error_description: "Active premium subscription required for the owner of the app" }) }];
  const cur = await M.invoke("spotify:current");
  assert.deepStrictEqual([cur.connected, cur.errorCode], [false, "premium-required"]);
  const act = await M.invoke("spotify:play");
  assert.deepStrictEqual([act.ok, act.errorCode, act.errorContext], [false, "premium-required", "token"]);
  // A later successful refresh clears it
  routes = [
    { match: /api\/token/, reply: () => respond(200, { access_token: "NEW", expires_in: 3600 }) },
    { match: /\/me\/player$/, reply: () => respond(204, "") }
  ];
  const again = await M.invoke("spotify:current");
  assert.deepStrictEqual([again.connected, again.errorCode], [true, undefined]);
  await M.invoke("spotify:disconnect");
  const off = await M.invoke("spotify:current");
  assert.deepStrictEqual([off.connected, off.errorCode], [false, undefined]);
});

// ---------------------------------------------------------------- settings validator
test("settings:save sanitises lyricOffsets and rejects anything else", async () => {
  await M.invoke("settings:save", { lyricOffsets: { "a|one": 1.26, "b|two": -0.04, "c|three": 42, "d|four": "1", "e|five": NaN, "f|six": Infinity, [`k|${"x".repeat(199)}`]: 1, "g|seven": -12.34 } });
  let s = await M.invoke("settings:get");
  assert.deepStrictEqual(s.lyricOffsets, { "a|one": 1.3, "c|three": 10, "g|seven": -10 });
  for (const bad of [[1, 2], "x", 5, null, true, new Date(0)]) {
    await M.invoke("settings:save", { lyricOffsets: bad });
    s = await M.invoke("settings:get");
    assert.deepStrictEqual(s.lyricOffsets, { "a|one": 1.3, "c|three": 10, "g|seven": -10 }, `rejected ${JSON.stringify(bad)}`);
  }
  const ok200 = `a|${"y".repeat(198)}`;
  await M.invoke("settings:save", { lyricOffsets: JSON.parse(`{"__proto__": 3, "${ok200}": 0.5}`) });
  s = await M.invoke("settings:get");
  assert.deepStrictEqual(Object.keys(s.lyricOffsets), [ok200]);
  assert.strictEqual(Object.getPrototypeOf(s.lyricOffsets), Object.prototype);
});

test("settings:save keeps the newest 300 per-song offsets", async () => {
  const big = {};
  for (let i = 0; i < 305; i++) big[`artist|song ${i}`] = 0.5;
  await M.invoke("settings:save", { lyricOffsets: big });
  const s = await M.invoke("settings:get");
  const keys = Object.keys(s.lyricOffsets);
  assert.strictEqual(keys.length, 300);
  assert.strictEqual(keys[0], "artist|song 5");
  assert.strictEqual(keys[299], "artist|song 304");
  const stored = JSON.parse(fs.readFileSync(path.join(M.userData, "lumen-settings.json"), "utf8"));
  assert.strictEqual(Object.keys(stored.lyricOffsets).length, 300, "persisted");
});

test("settings:save frameRateMode accepts auto | max | battery only", async () => {
  for (const v of ["max", "battery", "auto"]) {
    await M.invoke("settings:save", { frameRateMode: v });
    assert.strictEqual((await M.invoke("settings:get")).frameRateMode, v);
  }
  await M.invoke("settings:save", { frameRateMode: "max" });
  for (const bad of ["turbo", "", null, 1, { v: "auto" }]) {
    await M.invoke("settings:save", { frameRateMode: bad });
    assert.strictEqual((await M.invoke("settings:get")).frameRateMode, "max", `rejected ${JSON.stringify(bad)}`);
  }
});

test("settings:save keeps older behaviour for other keys", async () => {
  await M.invoke("settings:save", { lyricOffset: 12, glow: 40, lyricStyle: "nope", musicService: "universal", mode: "pill", accessToken: "x" });
  const s = await M.invoke("settings:get");
  assert.strictEqual(s.lyricOffset, 10);
  assert.strictEqual(s.glow, 40);
  assert.notStrictEqual(s.lyricStyle, "nope");
  assert.strictEqual(s.musicService, "universal");
  assert.notStrictEqual(s.mode, "pill", "mode only changes through setMode");
  assert.strictEqual(s.accessToken, undefined);
  assert.deepStrictEqual(I.sanitizeSettingsPatch(null), {});
  assert.deepStrictEqual(I.sanitizeSettingsPatch([1]), {});
});

test("loadSettings repairs a corrupted settings file", () => {
  fs.writeFileSync(path.join(M.userData, "lumen-settings.json"), JSON.stringify({ lyricOffsets: [1, 2, 3], frameRateMode: "ultra" }));
  I.loadSettings();
  const s = M.invoke("settings:get");
  assert.deepStrictEqual(s.lyricOffsets, {});
  assert.strictEqual(s.frameRateMode, "auto");
  fs.writeFileSync(path.join(M.userData, "lumen-settings.json"), JSON.stringify({ lyricOffsets: { "a|b": 2.04, "c|d": "x" }, frameRateMode: "max" }));
  I.loadSettings();
  const s2 = M.invoke("settings:get");
  assert.deepStrictEqual(s2.lyricOffsets, { "a|b": 2 });
  assert.strictEqual(s2.frameRateMode, "max");
});

// ---------------------------------------------------------------- power monitor
test("power monitor: initial state, on-battery / on-ac events, resume re-check, app:info", async () => {
  const sent = [];
  M.powerMonitor._battery = true;
  const initial = I.setupPowerMonitor(M.powerMonitor, () => sent.push(I.getPowerState().onBattery));
  assert.strictEqual(initial, true);
  assert.strictEqual((await M.invoke("app:info")).onBattery, true);
  M.powerMonitor.emit("on-battery"); // unchanged: no message
  M.powerMonitor.emit("on-ac");
  M.powerMonitor.emit("on-ac");
  assert.deepStrictEqual(sent, [false]);
  M.powerMonitor._battery = true;
  M.powerMonitor.emit("resume");
  assert.deepStrictEqual(sent, [false, true]);
  assert.strictEqual((await M.invoke("app:info")).onBattery, true);
  M.powerMonitor.emit("on-ac");
  assert.strictEqual((await M.invoke("app:info")).onBattery, false);
  // A broken monitor never throws
  assert.strictEqual(I.setupPowerMonitor({ on() {}, isOnBatteryPower() { throw new Error("x"); } }, () => {}), false);
  assert.strictEqual(I.setupPowerMonitor(null), false);
});
