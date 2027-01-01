// LUMEN 4.3 — Karaoke: unit tests for mac-karaoke.js (node --test scripts/test/*.test.js)
// LUMEN by Alok Shukla
//
// JSON-line parsing, supported detection, bundle mapping, the vocal validator, the
// helper state machine and restart policy (fake spawn / child / timers) and the IPC
// input validation (fake ipcMain / window). No audio, no macOS needed.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const path = require("node:path");

const K = require("../../mac-karaoke.js");

// ---------- fakes ----------

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.written = [];
  child.ended = false;
  child.signals = [];
  child.exitCode = null;
  child.signalCode = null;
  child.stdin = Object.assign(new EventEmitter(), {
    writable: true,
    destroyed: false,
    write(s) { child.written.push(s); return true; },
    end() { child.ended = true; this.writable = false; }
  });
  child.kill = (sig) => { child.signals.push(sig); return true; };
  child.say = (obj) => child.stdout.emit("data", (typeof obj === "string" ? obj : JSON.stringify(obj)) + "\n");
  child.exit = (code, signal) => { child.exitCode = code; child.signalCode = signal || null; child.emit("close", code, signal || null); };
  child.commands = () => child.written.map((l) => JSON.parse(l));
  return child;
}

function fakeClock() {
  let t = 1_000_000;
  let id = 0;
  const timers = new Map();
  return {
    now: () => t,
    setTimeout: (fn, ms) => { const h = { id: ++id, unref() {} }; timers.set(h.id, { fn, at: t + ms }); return h; },
    clearTimeout: (h) => { if (h) timers.delete(h.id); },
    advance(ms) {
      const end = t + ms;
      for (;;) {
        let next = null;
        for (const [k, v] of timers) if (v.at <= end && (!next || v.at < next[1].at)) next = [k, v];
        if (!next) break;
        timers.delete(next[0]);
        t = next[1].at;
        next[1].fn();
      }
      t = end;
    },
    pending: () => timers.size
  };
}

function setup(opts = {}) {
  const clock = fakeClock();
  const children = [];
  const spawned = [];
  const states = [];
  let vocal = opts.vocal ?? 0;
  const k = K.createMacKaraoke({
    spawn: (file, args, o) => {
      if (opts.spawnThrows) throw new Error("EACCES");
      spawned.push({ file, args, o });
      const c = fakeChild();
      children.push(c);
      return c;
    },
    platform: opts.platform || "darwin",
    osRelease: opts.osRelease || "23.2.0",
    helperPath: "/Applications/LUMEN.app/Contents/Resources/lumen-karaoke",
    fileExists: () => opts.exists !== false,
    getVocal: () => vocal,
    onState: (s) => states.push(s),
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout
  });
  return { k, clock, children, spawned, states, setVocalSetting: (v) => { vocal = v; }, last: () => states[states.length - 1] };
}

const SPOTIFY = { bundleId: "com.spotify.client", app: "Spotify", service: "spotify" };

function startRunning(env, target = SPOTIFY) {
  env.k.start(target);
  const c = env.children[env.children.length - 1];
  c.say({ event: "ready", version: "1.0.0", protocol: 1, supported: true });
  c.say({ event: "started", latencyMs: 23 });
  return c;
}

// ---------- pure helpers ----------

test("supported detection: macOS 14.2+ only (Darwin 23.2+)", () => {
  assert.equal(K.isSupportedPlatform("darwin", "23.2.0"), true);
  assert.equal(K.isSupportedPlatform("darwin", "23.6.0"), true);
  assert.equal(K.isSupportedPlatform("darwin", "24.0.0"), true);
  assert.equal(K.isSupportedPlatform("darwin", "25.1.0"), true);
  assert.equal(K.isSupportedPlatform("darwin", "23.1.0"), false); // macOS 14.1
  assert.equal(K.isSupportedPlatform("darwin", "22.6.0"), false); // macOS 13
  assert.equal(K.isSupportedPlatform("darwin", ""), false);
  assert.equal(K.isSupportedPlatform("darwin", "garbage"), false);
  assert.equal(K.isSupportedPlatform("win32", "10.0.22631"), false);
  assert.equal(K.isSupportedPlatform("linux", "24.0.0"), false);
});

test("vocal validator: numbers 0..1 (rounded to 0.01), everything else rejected", () => {
  assert.equal(K.sanitizeVocal(0), 0);
  assert.equal(K.sanitizeVocal(1), 1);
  assert.equal(K.sanitizeVocal(0.356), 0.36);
  for (const bad of [-0.01, 1.01, NaN, Infinity, "0.5", null, undefined, true, {}, [0.5]]) {
    assert.equal(K.sanitizeVocal(bad), undefined, String(bad));
  }
});

test("bundle IDs: only [A-Za-z0-9.-]", () => {
  assert.ok(K.isValidBundleId("com.spotify.client"));
  assert.ok(K.isValidBundleId("com.apple.Music"));
  for (const bad of ["", "com spotify", "com;rm", "a/b", "caf\u00e9", "a\nb", "x".repeat(256), 5, null]) {
    assert.equal(K.isValidBundleId(bad), false, String(bad));
  }
});

test("bundle mapping: services and System Media's playing app", () => {
  assert.deepEqual(K.resolveTarget("spotify", ""), { bundleId: "com.spotify.client", app: "Spotify", service: "spotify" });
  assert.deepEqual(K.resolveTarget("apple-music", "Spotify"), { bundleId: "com.apple.Music", app: "Apple Music", service: "apple-music" });
  assert.deepEqual(K.resolveTarget("universal", "Spotify"), { bundleId: "com.spotify.client", app: "Spotify", service: "universal" });
  assert.deepEqual(K.resolveTarget("universal", "Apple Music"), { bundleId: "com.apple.Music", app: "Apple Music", service: "universal" });
  for (const dev of ["", "YouTube Music", "__proto__", "constructor", "toString", undefined]) {
    assert.equal(K.resolveTarget("universal", dev).error.code, "app-unknown", String(dev));
  }
  assert.equal(K.resolveTarget("evil", "Spotify").error.code, "invalid");
  assert.equal(K.resolveTarget(undefined).error.code, "invalid");
  assert.equal(K.bundleForDevice("Spotify"), "com.spotify.client");
  assert.equal(K.bundleForDevice("__proto__"), "");
});

test("helper path: Contents/Resources when packaged, build/native in a checkout", () => {
  assert.equal(K.helperPath({ isPackaged: true, resourcesPath: "/A/LUMEN.app/Contents/Resources", appPath: "/x" }), path.join("/A/LUMEN.app/Contents/Resources", "lumen-karaoke"));
  assert.equal(K.helperPath({ isPackaged: false, resourcesPath: "/r", appPath: "/src/lumen" }), path.join("/src/lumen", "build", "native", "lumen-karaoke"));
});

test("JSON lines: helper events are parsed, clamped and validated", () => {
  assert.deepEqual(K.parseHelperLine('{"event":"ready","version":"1.0.0","supported":true}'), { event: "ready", version: "1.0.0", supported: true });
  assert.deepEqual(K.parseHelperLine('{"event":"ready","supported":false}'), { event: "ready", version: "", supported: false });
  assert.deepEqual(K.parseHelperLine('{"event":"started","latencyMs":23.6}'), { event: "started", latencyMs: 24 });
  assert.deepEqual(K.parseHelperLine('{"event":"started","latencyMs":1e9}'), { event: "started", latencyMs: 10000 });
  assert.deepEqual(K.parseHelperLine('{"event":"started","latencyMs":"x"}'), { event: "started", latencyMs: 0 });
  assert.deepEqual(K.parseHelperLine('{"event":"level","rmsDb":-18.5}'), { event: "level", rmsDb: -18.5 });
  assert.deepEqual(K.parseHelperLine('{"event":"level","rmsDb":12}'), { event: "level", rmsDb: 0 });
  assert.deepEqual(K.parseHelperLine('{"event":"stopped"}'), { event: "stopped" });
  assert.deepEqual(K.parseHelperLine('{"event":"waiting"}'), { event: "waiting" });
  assert.deepEqual(K.parseHelperLine('{"event":"error","code":"permission","message":"no"}'), { event: "error", code: "permission", message: "no" });
  assert.equal(K.parseHelperLine('{"event":"error","code":"<script>","message":5}').code, "failed");
  assert.equal(K.parseHelperLine(`{"event":"error","code":"failed","message":"${"m".repeat(500)}"}`).message.length, 300);
  for (const bad of ["", "nope", "[1]", "null", "5", '"ready"', '{"event":"explode"}', '{"event":"__proto__"}', '{"cmd":"start"}', `{"event":"stopped","p":"${"x".repeat(9000)}"}`, null, 7]) {
    assert.equal(K.parseHelperLine(bad), null, String(bad).slice(0, 30));
  }
});

test("JSON lines: the reader splits chunks, keeps partial lines, drops over-long lines", () => {
  const got = [];
  const push = K.createLineReader((l) => got.push(l));
  push('{"event":"rea');
  push('dy"}\n{"event":"stopped"}\r\n\n');
  push("x".repeat(9000));
  push('still the long line\n{"event":"waiting"}\n');
  assert.deepEqual(got, ['{"event":"ready"}', '{"event":"stopped"}', '{"event":"waiting"}']);
});

// ---------- state machine ----------

test("unsupported: start refuses without spawning", () => {
  const env = setup({ platform: "win32", osRelease: "10.0" });
  assert.equal(env.k.getState().supported, false);
  const st = env.k.start(SPOTIFY);
  assert.equal(env.spawned.length, 0);
  assert.equal(st.error.code, "unsupported-os");
  assert.equal(st.running, false);
  const old = setup({ osRelease: "23.1.0" });
  assert.equal(old.k.start(SPOTIFY).error.code, "unsupported-os");
  assert.equal(old.spawned.length, 0);
});

test("happy path: spawn → ready → start command → started → vocal → stop", () => {
  const env = setup({ vocal: 0.2 });
  const st0 = env.k.getState();
  assert.deepEqual([st0.supported, st0.running, st0.starting, st0.vocal], [true, false, false, 0.2]);
  const st1 = env.k.start(SPOTIFY);
  assert.equal(env.spawned.length, 1);
  assert.equal(env.spawned[0].file, "/Applications/LUMEN.app/Contents/Resources/lumen-karaoke");
  assert.deepEqual(env.spawned[0].args, ["--serve"]);
  assert.deepEqual([st1.starting, st1.running, st1.app, st1.error], [true, false, "Spotify", null]);
  const c = env.children[0];
  assert.equal(c.written.length, 0, "nothing sent before ready");
  c.say({ event: "ready", version: "1.0.0", supported: true });
  assert.deepEqual(c.commands(), [{ cmd: "start", bundleId: "com.spotify.client", vocal: 0.2 }]);
  c.say({ event: "level", rmsDb: -20 });
  c.say({ event: "started", latencyMs: 23 });
  const st2 = env.last();
  assert.deepEqual([st2.running, st2.starting, st2.latencyMs, st2.error], [true, false, 23, null]);
  assert.ok(env.k.isActive());
  assert.equal(env.k.activeBundleId(), "com.spotify.client");

  const before = env.states.length;
  env.k.setVocal(0.5);
  assert.equal(env.states.length, before, "vocal changes don't echo a state event");
  assert.deepEqual(c.commands().pop(), { cmd: "vocal", value: 0.5 });
  assert.equal(env.k.setVocal(2), null);
  assert.equal(env.k.setVocal("0.3"), null);
  assert.equal(c.commands().length, 2, "bad vocal values are not sent");

  const st3 = env.k.stop();
  assert.deepEqual(c.commands().pop(), { cmd: "stop" });
  assert.equal(c.ended, true, "stdin closed: the helper cleans up on EOF");
  assert.deepEqual([st3.running, st3.starting, st3.error], [false, false, null]);
  assert.equal(env.k.isActive(), false);
  // It lingers: SIGTERM after the grace period, SIGKILL after another
  env.clock.advance(K.STOP_GRACE_MS);
  assert.deepEqual(c.signals, ["SIGTERM"]);
  env.clock.advance(K.STOP_GRACE_MS);
  assert.deepEqual(c.signals, ["SIGTERM", "SIGKILL"]);
  c.exit(null, "SIGKILL");
  assert.equal(env.last().error, null, "an exit we asked for is not a crash");
  assert.equal(env.k._internals().retiring, 0);
});

test("a prompt exit after stop clears the kill timers (no late signals)", () => {
  const env = setup();
  const c = startRunning(env);
  env.k.stop();
  c.exit(0);
  env.clock.advance(10 * K.STOP_GRACE_MS);
  assert.deepEqual(c.signals, []);
  assert.equal(env.clock.pending(), 0);
});

test("helper errors: permission / app-not-found reported, audio released, session ends", () => {
  const env = setup();
  env.k.start(SPOTIFY);
  const c = env.children[0];
  c.say({ event: "ready", supported: true });
  c.say({ event: "error", code: "permission", message: "denied" });
  assert.equal(env.last().error.code, "permission");
  assert.match(env.last().error.message, /Screen & System Audio Recording/);
  c.say({ event: "stopped" });
  const st = env.last();
  assert.deepEqual([st.running, st.starting, st.error.code], [false, false, "permission"]);
  assert.equal(c.ended, true);
  assert.equal(env.k.isActive(), false);

  const env2 = setup();
  env2.k.start({ bundleId: "com.apple.Music", app: "Apple Music", service: "apple-music" });
  env2.children[0].say({ event: "ready", supported: true });
  env2.children[0].say({ event: "error", code: "app-not-found", message: "x" });
  env2.children[0].say({ event: "stopped" });
  assert.equal(env2.last().error.code, "app-not-found");
  assert.match(env2.last().error.message, /Apple Music isn't playing/);
});

test("'invalid' (a refused command) and unreadable lines don't change the state", () => {
  const env = setup();
  const c = startRunning(env);
  const n = env.states.length;
  c.say({ event: "error", code: "invalid", message: "bad" });
  c.say("garbage {");
  c.say({ event: "explode" });
  assert.equal(env.states.length, n);
  assert.equal(env.last().running, true);
});

test("waiting: the app went away; started again after it came back", () => {
  const env = setup();
  const c = startRunning(env);
  c.say({ event: "waiting" });
  assert.equal(env.last().waiting, true);
  assert.equal(env.last().running, true);
  c.say({ event: "started", latencyMs: 30 });
  assert.deepEqual([env.last().waiting, env.last().latencyMs], [false, 30]);
});

test("ready with supported:false → unsupported-os, helper retired", () => {
  const env = setup();
  env.k.start(SPOTIFY);
  env.children[0].say({ event: "ready", supported: false });
  assert.equal(env.last().error.code, "unsupported-os");
  assert.equal(env.last().starting, false);
  assert.equal(env.children[0].ended, true);
  assert.equal(env.children[0].written.filter((l) => l.includes('"start"')).length, 0);
});

test("restart policy: an unexpected exit is reported and never restarted automatically", () => {
  const env = setup();
  const c = startRunning(env);
  c.exit(null, "SIGSEGV");
  const st = env.last();
  assert.deepEqual([st.running, st.starting, st.error.code], [false, false, "crashed"]);
  env.clock.advance(10 * 60 * 1000);
  assert.equal(env.spawned.length, 1, "no automatic restart");
  // The listener may start it again by hand
  startRunning(env);
  assert.equal(env.spawned.length, 2);
  assert.equal(env.last().running, true);
});

test("restart policy: 3 crashes in 2 minutes refuse start until the window passes", () => {
  const env = setup();
  for (let i = 0; i < K.CRASH_LIMIT; i++) {
    const c = startRunning(env);
    c.exit(1);
    env.clock.advance(10 * 1000);
  }
  assert.equal(env.spawned.length, 3);
  const st = env.k.start(SPOTIFY);
  assert.equal(st.error.code, "crash-limit");
  assert.equal(env.spawned.length, 3);
  env.clock.advance(K.CRASH_WINDOW_MS);
  env.k.start(SPOTIFY);
  assert.equal(env.spawned.length, 4);
});

test("a helper error before a crash is the error shown", () => {
  const env = setup();
  const c = startRunning(env);
  c.say({ event: "error", code: "failed", message: "x" });
  c.exit(1);
  assert.equal(env.last().error.code, "failed");
});

test("start timeout: no 'started' in time → timeout error, helper retired", () => {
  const env = setup();
  env.k.start(SPOTIFY);
  env.children[0].say({ event: "ready", supported: true });
  env.clock.advance(K.START_TIMEOUT_MS);
  assert.equal(env.last().error.code, "timeout");
  assert.equal(env.last().starting, false);
  assert.equal(env.children[0].ended, true);
});

test("missing helper / spawn failure / child 'error' are reported", () => {
  const missing = setup({ exists: false });
  assert.equal(missing.k.start(SPOTIFY).error.code, "missing");
  assert.equal(missing.spawned.length, 0);
  const throws = setup({ spawnThrows: true });
  assert.equal(throws.k.start(SPOTIFY).error.code, "failed");
  const enoent = setup();
  enoent.k.start(SPOTIFY);
  enoent.children[0].emit("error", new Error("ENOENT"));
  assert.equal(enoent.last().error.code, "failed");
  assert.equal(enoent.last().starting, false);
});

test("start while running: same app is a no-op; another app retires the old helper first", () => {
  const env = setup();
  const c1 = startRunning(env);
  env.k.start(SPOTIFY);
  assert.equal(env.spawned.length, 1);
  env.k.start({ bundleId: "com.apple.Music", app: "Apple Music", service: "universal" });
  assert.equal(env.spawned.length, 2);
  assert.equal(c1.ended, true);
  assert.deepEqual(c1.commands().pop(), { cmd: "stop" });
  // Late events from the retired helper are ignored
  c1.say({ event: "error", code: "permission", message: "late" });
  c1.say({ event: "stopped" });
  assert.equal(env.last().starting, true);
  assert.equal(env.last().error, null);
  c1.exit(0);
  assert.equal(env.last().error, null);
  assert.equal(env.k.activeBundleId(), "com.apple.Music");
});

test("start reads the saved vocal level; bad targets are refused", () => {
  const env = setup({ vocal: 0.7 });
  env.setVocalSetting(0.4);
  env.k.start(SPOTIFY);
  env.children[0].say({ event: "ready", supported: true });
  assert.equal(env.children[0].commands()[0].vocal, 0.4);
  const bad = setup();
  for (const t of [null, {}, { bundleId: "com.x; rm -rf /" }, { bundleId: "" }, "com.spotify.client"]) {
    assert.equal(bad.k.start(t).error.code, "failed");
  }
  assert.equal(bad.spawned.length, 0);
});

test("refreshVocal: while off, the state follows the saved level (main loads settings later)", () => {
  const env = setup({ vocal: undefined });
  assert.equal(env.k.getState().vocal, 0, "created before the settings are loaded");
  env.setVocalSetting(0.6);
  assert.equal(env.k.refreshVocal().vocal, 0.6);
  assert.equal(env.k.getState().vocal, 0.6);
  env.setVocalSetting("junk");
  assert.equal(env.k.refreshVocal().vocal, 0.6, "a bad setting keeps the last good level");
  // A running helper keeps the level it was started with / last sent
  startRunning(env);
  env.setVocalSetting(0.2);
  assert.equal(env.k.refreshVocal().vocal, 0.6);
  assert.equal(env.children[0].commands().filter((c) => c.cmd === "vocal").length, 0, "nothing sent to the helper");
});

test("stop with a reason shows it (e.g. the playing app changed)", () => {
  const env = setup();
  startRunning(env);
  const st = env.k.stop({ error: { code: "app-changed", message: "moved" } });
  assert.deepEqual([st.running, st.error.code, st.error.message], [false, "app-changed", "moved"]);
});

test("shutdown (app quit): stop + stdin EOF + SIGTERM right away, retiring helpers too", () => {
  const env = setup();
  const c1 = startRunning(env);
  env.k.start({ bundleId: "com.apple.Music", app: "Apple Music", service: "apple-music" }); // c1 retiring
  const c2 = env.children[1];
  env.k.shutdown();
  assert.ok(c2.ended);
  assert.deepEqual(c2.commands().pop(), { cmd: "stop" });
  assert.ok(c2.signals.includes("SIGTERM"));
  assert.ok(c1.signals.includes("SIGTERM"));
  assert.equal(env.k.isActive(), false);
  // A helper that already exited isn't signalled
  const env2 = setup();
  const c3 = startRunning(env2);
  env2.k.stop();
  c3.exit(0);
  env2.k.shutdown();
  assert.deepEqual(c3.signals, []);
});

test("a stdin write that throws (EPIPE) doesn't crash main", () => {
  const env = setup();
  env.k.start(SPOTIFY);
  const c = env.children[0];
  c.stdin.write = () => { throw new Error("EPIPE"); };
  assert.doesNotThrow(() => c.say({ event: "ready", supported: true }));
  assert.doesNotThrow(() => env.k.setVocal(0.3));
  assert.doesNotThrow(() => env.k.stop());
});

// ---------- IPC input validation ----------

function ipcSetup({ platform = "darwin", device = "", service = "universal" } = {}) {
  const handlers = new Map();
  const ipcMain = { handle: (n, fn) => handlers.set(n, fn) };
  const webContents = { id: 1 };
  const win = { webContents, isDestroyed: () => false };
  const calls = { start: [], stop: 0, vocal: [], errors: [], opened: [], saved: [] };
  const karaoke = {
    getState: () => ({ supported: true, running: false }),
    start: (t) => { calls.start.push(t); return { supported: true, starting: true }; },
    stop: () => { calls.stop++; return { supported: true, running: false }; },
    setVocal: (v) => { calls.vocal.push(v); return { supported: true, vocal: v }; },
    reportError: (e) => { calls.errors.push(e); return { supported: true, error: e }; }
  };
  let nowDevice = device;
  K.registerKaraokeIpc({
    ipcMain, karaoke, platform,
    getWindow: () => win,
    getService: () => service,
    getNowPlayingDevice: () => nowDevice,
    openExternal: (u) => calls.opened.push(u),
    onVocalChanged: (v) => calls.saved.push(v)
  });
  const call = (name, event, ...args) => handlers.get(name)(event, ...args);
  return { handlers, call, own: { sender: webContents }, win, calls, setDevice: (d) => { nowDevice = d; } };
}

test("IPC: only LUMEN's own window may call (other senders, destroyed window, no window)", () => {
  const env = ipcSetup();
  const names = ["karaoke:status", "karaoke:start", "karaoke:stop", "karaoke:set-vocal"];
  assert.deepEqual([...env.handlers.keys()].sort(), [...names, "karaoke:open-privacy-settings"].sort());
  for (const ev of [{}, { sender: { id: 1 } }, { sender: null }, null, undefined]) {
    for (const n of names) assert.deepEqual(env.call(n, ev, 0.5), { ok: false, code: "forbidden" }, n);
    assert.equal(env.call("karaoke:open-privacy-settings", ev), false);
  }
  env.win.isDestroyed = () => true;
  assert.deepEqual(env.call("karaoke:status", env.own), { ok: false, code: "forbidden" });
  assert.equal(env.calls.start.length + env.calls.stop + env.calls.vocal.length + env.calls.opened.length, 0);
});

test("IPC start: the renderer names a service; main picks the bundle (a sent bundleId is ignored)", () => {
  const env = ipcSetup({ device: "Spotify" });
  assert.equal(env.call("karaoke:start", env.own, { service: "apple-music", bundleId: "com.evil.app" }).ok, true);
  assert.deepEqual(env.calls.start.pop(), { bundleId: "com.apple.Music", app: "Apple Music", service: "apple-music" });
  env.call("karaoke:start", env.own, { service: "universal" });
  assert.equal(env.calls.start.pop().bundleId, "com.spotify.client");
  env.call("karaoke:start", env.own); // no request: main's own service setting
  assert.equal(env.calls.start.pop().service, "universal");
  for (const bad of ["spotify", 5, [1], { service: "evil" }, { service: { toString: () => "spotify" } }, { service: null }, { service: "__proto__" }]) {
    const r = env.call("karaoke:start", env.own, bad);
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.equal(r.code, "invalid");
  }
  assert.equal(env.calls.start.length, 0);
  env.setDevice("YouTube Music");
  const r = env.call("karaoke:start", env.own, { service: "universal" });
  assert.deepEqual([r.ok, r.code, env.calls.errors.pop().code], [false, "app-unknown", "app-unknown"]);
});

test("IPC set-vocal: numbers 0..1 only; stored through onVocalChanged", () => {
  const env = ipcSetup();
  for (const bad of ["0.5", NaN, Infinity, -0.1, 1.1, null, undefined, {}, [0.5], true]) {
    const r = env.call("karaoke:set-vocal", env.own, bad);
    assert.deepEqual([r.ok, r.code], [false, "invalid"], String(bad));
  }
  assert.equal(env.calls.vocal.length + env.calls.saved.length, 0);
  assert.equal(env.call("karaoke:set-vocal", env.own, 0.333).ok, true);
  assert.deepEqual([env.calls.vocal, env.calls.saved], [[0.33], [0.33]]);
});

test("IPC privacy settings: a fixed x-apple.systempreferences URL, macOS only, no arguments used", () => {
  const env = ipcSetup();
  assert.equal(env.call("karaoke:open-privacy-settings", env.own, "https://evil.example"), true);
  assert.deepEqual(env.calls.opened, [K.PRIVACY_SETTINGS_URL]);
  assert.match(K.PRIVACY_SETTINGS_URL, /^x-apple\.systempreferences:com\.apple\.preference\.security\?Privacy_ScreenCapture$/);
  const win = ipcSetup({ platform: "win32" });
  assert.equal(win.call("karaoke:open-privacy-settings", win.own), false);
  assert.equal(win.calls.opened.length, 0);
});

test("IPC stop / status answer with the state", () => {
  const env = ipcSetup();
  assert.deepEqual(env.call("karaoke:status", env.own), { supported: true, running: false, ok: true });
  assert.deepEqual(env.call("karaoke:stop", env.own), { supported: true, running: false, ok: true });
  assert.equal(env.calls.stop, 1);
});

// ---------- the real helper (macOS CI builds it before the unit tests) ----------

const HELPER = path.join(__dirname, "..", "..", "build", "native", "lumen-karaoke");
const haveHelper = process.platform === "darwin" && require("node:fs").existsSync(HELPER);

test("real helper: ready, bad commands refused, stop acknowledged, exits on stdin EOF", { skip: !haveHelper && "needs macOS and build/native/lumen-karaoke" }, async () => {
  const { spawn } = require("node:child_process");
  const child = spawn(HELPER, ["--serve"], { stdio: ["pipe", "pipe", "pipe"] });
  const events = [];
  child.stdout.on("data", K.createLineReader((l) => events.push(K.parseHelperLine(l))));
  child.stdin.write('{"cmd":"start","bundleId":"bad id"}\n{"cmd":"vocal","value":7}\nnot json\n{"cmd":"vocal","value":0.5}\n{"cmd":"stop"}\n');
  child.stdin.end();
  const code = await new Promise((resolve, reject) => {
    const t = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("helper did not exit on stdin EOF")); }, 15000);
    child.on("close", (c) => { clearTimeout(t); resolve(c); });
  });
  assert.equal(code, 0);
  assert.equal(events[0].event, "ready");
  assert.equal(events[0].supported, true);
  assert.equal(events.filter((e) => e && e.event === "error" && e.code === "invalid").length, 3);
  assert.ok(events.some((e) => e && e.event === "stopped"));
});
