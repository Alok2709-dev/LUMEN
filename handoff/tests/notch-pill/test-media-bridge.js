// Unit tests for /home/user/lumen/media-bridge.js (run: node --test test-media-bridge.js)
"use strict";

const test = require("node:test");
const { mock } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const { PassThrough } = require("stream");

const mb = require(process.env.MB_PATH || "/home/user/lumen/media-bridge.js");
const I = mb._internals;
const C = I.constants;

const T0 = 1_700_000_000_000;
const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const HINDI_TITLE = "तुम ही हो";
const flush = () => new Promise((resolve) => setImmediate(resolve));

// ---------------------------------------------------------------- fakes

function makeFakeChild() {
  const child = new EventEmitter();
  child.pid = 4242;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.written = [];
  child.stdinEnded = false;
  child.killed = false;
  child.stdin.on("data", (d) => child.written.push(String(d)));
  child.stdin.on("end", () => {
    child.stdinEnded = true;
  });
  // Real ChildProcess order: 'exit' first, then 'close' once stdout/stderr have drained.
  child.die = (code, signal) => {
    child.emit("exit", code, signal);
    child.emit("close", code, signal);
  };
  child.kill = () => {
    child.killed = true;
    process.nextTick(() => child.die(null, "SIGTERM"));
    return true;
  };
  child.line = (obj) => child.stdout.write(`${typeof obj === "string" ? obj : JSON.stringify(obj)}\r\n`);
  return child;
}

function installWindowsStub(opts = {}) {
  const calls = [];
  const stub = {
    spawn(exe, args, options) {
      if (opts.throwOnSpawn) throw new Error("spawn EINVAL");
      const child = makeFakeChild();
      calls.push({ exe, args, options, child });
      return child;
    },
    execFile() {
      throw new Error("execFile must not be used on Windows");
    }
  };
  I.setChildProcess(stub);
  I.setPlatform("win32");
  return calls;
}

let scriptDir;
let logs;

test.beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: T0 });
  I.reset();
  scriptDir = fs.mkdtempSync(path.join(__dirname, "tmp", "lumen-mb-"));
  I.setScriptDir(scriptDir);
  logs = [];
  I.setLogger((m) => logs.push(m));
});

test.afterEach(() => {
  I.reset();
  mock.timers.reset();
  I.setChildProcess(null);
  I.setPlatform(null);
  I.setScriptDir(null);
});

function stateLine(overrides = {}) {
  return {
    type: "state",
    hasSession: true,
    title: HINDI_TITLE,
    artist: "Arijit Singh",
    album: "Aashiqui 2",
    appId: "Spotify.exe",
    status: 4,
    positionMs: 30000,
    lastUpdatedMs: Date.now() - 5000,
    durationMs: 262000,
    ...overrides
  };
}

// Simulates the renderer polling once per second.
async function pollFor(ms, onEachSecond) {
  for (let elapsed = 0; elapsed < ms; elapsed += 1000) {
    mock.timers.tick(1000);
    if (onEachSecond) onEachSecond();
    await mb.getCurrent();
    await flush();
  }
}

// ---------------------------------------------------------------- pure helpers

test("friendlyAppName maps SMTC ids", () => {
  const cases = {
    "Spotify.exe": "Spotify",
    "SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify": "Spotify",
    "AppleInc.AppleMusicWin_nzyj5cx40ttyp!App": "Apple Music",
    "Chrome": "Chrome",
    "MSEdge": "Edge",
    "308046B0AF4A39CB": "Firefox",
    "firefox.exe": "Firefox",
    "Chrome._crx_cinhimbnkkaeohfgghhklpknlkffjgod": "YouTube Music",
    "com.github.th-ch.youtube-music": "YouTube Music",
    "Microsoft.ZuneMusic_8wekyb3d8bbwe!Microsoft.ZuneMusic": "Windows Media Player",
    "Brave": "Brave",
    "SomeVendor.CustomPlayer": "SomeVendor.CustomPlayer",
    "": "System Media"
  };
  for (const [id, name] of Object.entries(cases)) assert.equal(I.friendlyAppName(id), name, id);
});

test("computeProgressMs extrapolates only while playing and clamps", () => {
  const now = T0;
  assert.equal(I.computeProgressMs({ positionMs: 30000, lastUpdatedMs: now - 5000, durationMs: 262000, playing: true, now }), 35000);
  assert.equal(I.computeProgressMs({ positionMs: 30000, lastUpdatedMs: now - 5000, durationMs: 262000, playing: false, now }), 30000);
  assert.equal(I.computeProgressMs({ positionMs: 30000, lastUpdatedMs: 0, durationMs: 262000, playing: true, now }), 30000);
  assert.equal(I.computeProgressMs({ positionMs: 260000, lastUpdatedMs: now - 60000, durationMs: 262000, playing: true, now }), 262000);
  assert.equal(I.computeProgressMs({ positionMs: 1000, lastUpdatedMs: now - 600000, durationMs: 0, playing: true, now }), 601000);
  assert.equal(I.computeProgressMs({ positionMs: -50, lastUpdatedMs: 0, durationMs: 0, playing: false, now }), 0);
  assert.equal(I.computeProgressMs({ positionMs: 5000, lastUpdatedMs: now + 3000, durationMs: 0, playing: true, now }), 5000);
});

test("splitLines handles split chunks, CRLF and BOM", () => {
  let r = I.splitLines("", "\uFEFF{\"type\":\"st");
  assert.deepEqual(r.lines, []);
  r = I.splitLines(r.rest, "ate\"}\r\n{\"a\":1}\n\n{\"partial");
  assert.deepEqual(r.lines, ['{"type":"state"}', '{"a":1}']);
  assert.equal(r.rest, '{"partial');
  assert.equal(I.parseHelperLine("\uFEFF{\"type\":\"ack\",\"seq\":1}").type, "ack");
  assert.equal(I.parseHelperLine("WARNING: something"), null);
  assert.equal(I.parseHelperLine("{not json"), null);
  assert.equal(I.parseHelperLine("[1,2]"), null);
});

test("sanitizeSeekMs coerces to finite non-negative integers", () => {
  assert.equal(I.sanitizeSeekMs(61234.6), 61235);
  assert.equal(I.sanitizeSeekMs("1500"), 1500);
  assert.equal(I.sanitizeSeekMs(-5), 0);
  assert.equal(I.sanitizeSeekMs(NaN), null);
  assert.equal(I.sanitizeSeekMs(Infinity), null);
  assert.equal(I.sanitizeSeekMs("abc"), null);
  assert.equal(I.sanitizeSeekMs(""), null);
  assert.equal(I.sanitizeSeekMs(null), null);
  assert.equal(I.sanitizeSeekMs(undefined), null);
  assert.equal(I.sanitizeSeekMs({}), null);
  assert.equal(I.sanitizeSeekMs("1; rm -rf /"), null);
});

test("buildThumbDataUrl validates base64 and sniffs the format", () => {
  assert.equal(I.buildThumbDataUrl(PNG_1PX, ""), `data:image/png;base64,${PNG_1PX}`);
  assert.equal(I.buildThumbDataUrl(PNG_1PX, "image/jpeg"), `data:image/png;base64,${PNG_1PX}`); // magic wins
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0]).toString("base64");
  assert.ok(I.buildThumbDataUrl(jpeg, "").startsWith("data:image/jpeg;base64,"));
  assert.equal(I.buildThumbDataUrl("not base64!!<script>", "image/png"), "");
  assert.equal(I.buildThumbDataUrl(Buffer.from("plain text, not an image").toString("base64"), "text/html"), "");
});

test("parseLocaleNumber handles AppleScript locale output", () => {
  assert.equal(I.parseLocaleNumber("245.5"), 245.5);
  assert.equal(I.parseLocaleNumber("245,5"), 245.5);
  assert.equal(I.parseLocaleNumber("245000"), 245000);
  assert.equal(I.parseLocaleNumber("1.08005E+4"), 10800.5);
  assert.equal(I.parseLocaleNumber("1,08005E+4"), 10800.5);
  assert.equal(I.parseLocaleNumber("1.234,5"), 1234.5);
  assert.equal(I.parseLocaleNumber("1,234.5"), 1234.5);
  assert.ok(Number.isNaN(I.parseLocaleNumber("missing value")));
  assert.ok(Number.isNaN(I.parseLocaleNumber("")));
});

test("PowerShell script meets the helper requirements", () => {
  const s = I.POWERSHELL_SCRIPT;
  assert.ok(/^[\x00-\x7F]*$/.test(s), "pure ASCII");
  assert.ok(s.includes("LUMEN by Alok Shukla"));
  assert.ok(s.includes("New-Object System.Text.UTF8Encoding $false"));
  assert.ok(s.includes("[Console]::OutputEncoding"));
  assert.ok(s.includes("Add-Type -AssemblyName System.Runtime.WindowsRuntime"));
  assert.ok(s.includes("ContentType = WindowsRuntime"));
  assert.ok(s.includes("[System.WindowsRuntimeSystemExtensions].GetMethods()"));
  assert.ok(s.includes("RequestAsync()"));
  assert.ok(s.includes("New-Object System.IO.StreamReader([Console]::OpenStandardInput())"));
  assert.ok(s.includes("$stdinReader.ReadLineAsync()"));
  assert.ok(!s.includes("[Console]::In.ReadLineAsync"));
  assert.ok(s.includes("if ($null -eq $line) { exit 0 }"));
  assert.ok(s.includes("ConvertTo-Json -InputObject $state -Compress -Depth 4"));
  assert.ok(s.includes("ToUnixTimeMilliseconds()"));
  assert.ok(s.includes("TryChangePlaybackPositionAsync([long]($targetMs * 10000))"));
  for (const m of ["TryTogglePlayPauseAsync", "TryPlayAsync", "TryPauseAsync", "TrySkipNextAsync", "TrySkipPreviousAsync"]) {
    assert.ok(s.includes(m), m);
  }
  assert.ok(s.includes("OpenReadAsync()") && s.includes("LoadAsync(") && s.includes("ReadBytes("));
  assert.ok(!/[^\r]\n/.test(s), "CRLF line endings");
});

test("CLM guard is the first statement, CLM-legal, and its line maps to the policy message", () => {
  const s = I.POWERSHELL_SCRIPT;
  const statements = s.split("\r\n").filter((l) => l.trim() && !l.trim().startsWith("#"));
  assert.equal(statements[0], "if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') {");
  assert.equal(
    statements[1].trim(),
    "'{\"type\":\"fatal\",\"message\":\"PowerShell language mode is ' + $ExecutionContext.SessionState.LanguageMode + '\"}'"
  );
  assert.equal(statements[2].trim(), "exit 3");
  // nothing CLM would reject (type creation / .NET static or instance calls) runs before the guard
  const code = statements.join("\n"); // comments stripped
  const guardAt = code.indexOf("$ExecutionContext.SessionState.LanguageMode");
  assert.equal(guardAt, 4);
  for (const token of ["New-Object", "::", "Add-Type", "$ErrorActionPreference", "[Console]"]) {
    assert.ok(code.indexOf(token) > code.indexOf("exit 3"), `${token} comes after the guard`);
  }
  const emitted = '{"type":"fatal","message":"PowerShell language mode is ConstrainedLanguage"}';
  assert.ok(emitted.length < 80, "short enough that no console width can wrap it");
  const parsed = I.parseHelperLine(`${emitted}\r`);
  assert.equal(parsed.type, "fatal");
  assert.equal(I.describeFatal(parsed.message), I.CLM_BLOCKED_MESSAGE);
});

test("describeExit / describeFatal / isPolicyBlock classify policy failures", () => {
  const clmStderr =
    "New-Object : Cannot create type. Only core types are supported in this language mode.\r\nAt C:\\Users\\a\\AppData\\Roaming\\LUMEN\\lumen-smtc-bridge.ps1:12 char:21";
  assert.equal(I.describeExit(1, null, clmStderr), I.CLM_BLOCKED_MESSAGE);
  assert.equal(
    I.describeExit(1, null, "Cannot invoke method. Method invocation is supported only on core types in this language mode."),
    I.CLM_BLOCKED_MESSAGE
  );
  assert.equal(
    I.describeExit(1, null, "lumen-smtc-bridge.ps1 cannot be loaded because running scripts is disabled on this system."),
    I.EXECUTION_POLICY_BLOCKED_MESSAGE
  );
  assert.match(I.describeExit(1, null, "something else"), /stopped unexpectedly \(exit code 1\); retrying/);
  assert.match(I.describeExit(null, "SIGKILL", ""), /signal SIGKILL/);
  assert.match(I.describeExit(1, null, undefined), /exit code 1/);
  assert.equal(I.describeFatal("PowerShell language mode is RestrictedLanguage"), I.CLM_BLOCKED_MESSAGE);
  assert.match(I.describeFatal("SMTC init failed: Unable to find type"), /unavailable on this PC: SMTC init failed/);
  assert.equal(I.isPolicyBlock(I.CLM_BLOCKED_MESSAGE), true);
  assert.equal(I.isPolicyBlock(I.EXECUTION_POLICY_BLOCKED_MESSAGE), true);
  assert.equal(I.isPolicyBlock("The Windows media helper stopped unexpectedly (exit code 1); retrying."), false);
  assert.equal(I.isPolicyBlock(""), false);
});

test("writeHelperScript only rewrites when content differs", () => {
  const first = I.writeHelperScript(scriptDir);
  assert.equal(first.written, true);
  assert.equal(path.basename(first.path), "lumen-smtc-bridge.ps1");
  assert.equal(I.writeHelperScript(scriptDir).written, false);
  fs.writeFileSync(first.path, "tampered");
  assert.equal(I.writeHelperScript(scriptDir).written, true);
  assert.equal(fs.readFileSync(first.path, "utf8"), I.POWERSHELL_SCRIPT);
});

// ---------------------------------------------------------------- Windows bridge

test("windows: first call is pending, spawns one hidden PowerShell with the script", async () => {
  const calls = installWindowsStub();
  const first = await mb.getCurrent();
  assert.deepEqual(first, { connected: true, service: "universal", playing: false, pending: true });
  assert.equal(calls.length, 1);
  const { exe, args, options } = calls[0];
  assert.match(exe, /powershell\.exe$/i);
  assert.deepEqual(args.slice(0, 5), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"]);
  assert.equal(args[5], path.join(scriptDir, "lumen-smtc-bridge.ps1"));
  assert.equal(options.windowsHide, true);
  assert.deepEqual(options.stdio, ["pipe", "pipe", "pipe"]);
  assert.equal(fs.readFileSync(args[5], "utf8"), I.POWERSHELL_SCRIPT);
  await mb.getCurrent();
  assert.equal(calls.length, 1, "no process per poll");
});

test("windows: parses split UTF-8 chunks, BOM, error and garbage lines, thumbnails", async () => {
  const calls = installWindowsStub();
  await mb.getCurrent();
  const child = calls[0].child;

  const line = Buffer.from(`\uFEFF${JSON.stringify({ ...stateLine(), thumb: PNG_1PX, thumbType: "image/png" })}\r\n`, "utf8");
  const hindiAt = line.indexOf(Buffer.from("तुम", "utf8"));
  const cut = hindiAt + 1; // split inside a 3-byte Devanagari character
  child.stdout.write(line.subarray(0, cut));
  child.stdout.write(line.subarray(cut, cut + 7));
  child.stdout.write(line.subarray(cut + 7));
  child.line({ type: "error", message: "transient COMException" });
  child.line("garbage that is not JSON");
  await flush();

  const res = await mb.getCurrent();
  assert.equal(res.connected, true);
  assert.equal(res.service, "universal");
  assert.equal(res.playing, true);
  assert.equal(res.track, HINDI_TITLE);
  assert.equal(res.artist, "Arijit Singh");
  assert.equal(res.album, "Aashiqui 2");
  assert.equal(res.device, "Spotify");
  assert.equal(res.durationMs, 262000);
  assert.equal(res.progressMs, 35000);
  assert.equal(res.image, `data:image/png;base64,${PNG_1PX}`);
  assert.equal(res.error, undefined);

  // progress advances with wall-clock time while playing
  mock.timers.tick(2000);
  assert.equal((await mb.getCurrent()).progressMs, 37000);

  // same track, no thumb field: artwork is kept
  child.line(stateLine({ lastUpdatedMs: Date.now() }));
  await flush();
  assert.equal((await mb.getCurrent()).image, `data:image/png;base64,${PNG_1PX}`);

  // paused: no extrapolation
  child.line(stateLine({ status: 5, positionMs: 40000, lastUpdatedMs: Date.now() - 9000 }));
  await flush();
  let paused = await mb.getCurrent();
  assert.equal(paused.playing, false);
  assert.equal(paused.progressMs, 40000);

  // new track without thumb: artwork cleared
  child.line(stateLine({ title: "Kesariya", artist: "Arijit Singh", album: "Brahmastra", appId: "MSEdge", positionMs: 0, lastUpdatedMs: Date.now() }));
  await flush();
  const next = await mb.getCurrent();
  assert.equal(next.track, "Kesariya");
  assert.equal(next.image, "");
  assert.equal(next.device, "Edge");

  // "Changing" between tracks keeps playing=true if we were playing
  child.line(stateLine({ title: "Kesariya", album: "Brahmastra", appId: "MSEdge", status: 2 }));
  await flush();
  assert.equal((await mb.getCurrent()).playing, true);

  // nothing playing
  child.line({ type: "state", hasSession: false });
  await flush();
  assert.deepEqual(await mb.getCurrent(), { connected: true, service: "universal", playing: false });

  // session without a title is "nothing playing" too
  child.line(stateLine({ title: "", status: 5 }));
  await flush();
  assert.deepEqual(await mb.getCurrent(), { connected: true, service: "universal", playing: false });

  assert.ok(logs.some((l) => l.startsWith("[LUMEN media-bridge]") && l.includes("transient COMException")));
});

test("windows: control writes whitelisted command lines and resolves from acks", async () => {
  const calls = installWindowsStub();
  await mb.getCurrent();
  const child = calls[0].child;

  const seek = mb.control("seek", 61234.6);
  const toggle = mb.control("playpause");
  await flush();
  assert.equal(child.written.join(""), "seek 61235\nplaypause\n");
  child.line({ type: "ack", seq: 2, command: "playpause", ok: false, message: "" });
  child.line({ type: "ack", seq: 1, command: "seek", ok: true, message: "" });
  await flush();
  assert.equal(await seek, true);
  assert.equal(await toggle, false);

  assert.equal(await mb.control("bogus"), false);
  assert.equal(await mb.control("seek", "abc"), false);
  assert.equal(await mb.control("seek", Infinity), false);
  assert.equal(await mb.control("seek"), false);
  assert.equal(await mb.control("next; Stop-Process"), false);
  await flush();
  assert.equal(child.written.join(""), "seek 61235\nplaypause\n", "rejected actions write nothing");

  const negative = mb.control("seek", -5);
  await flush();
  assert.ok(child.written.join("").endsWith("seek 0\n"));
  child.line({ type: "ack", seq: 3, ok: true });
  await flush();
  assert.equal(await negative, true);

  // no ack -> false after the timeout
  const next = mb.control("next");
  await flush();
  mock.timers.tick(C.ACK_TIMEOUT_MS);
  assert.equal(await next, false);
  assert.equal(I.getWindowsState().pendingAcks, 0);

  // pending acks fail when the helper dies
  const prev = mb.control("previous");
  await flush();
  child.die(1, null);
  assert.equal(await prev, false);
});

test("windows: respawn backoff doubles to 60s and resets after a healthy minute", async () => {
  const calls = installWindowsStub();
  await mb.getCurrent();
  assert.equal(calls.length, 1);

  const expected = [2000, 4000, 8000, 16000, 32000, 60000, 60000];
  for (let i = 0; i < expected.length; i += 1) {
    const child = calls[calls.length - 1].child;
    child.die(1, null);
    const res = await mb.getCurrent();
    assert.equal(res.connected, false);
    assert.match(res.error, /stopped unexpectedly \(exit code 1\)/);
    const spawnsBefore = calls.length;
    // still backing off one second before the deadline
    await pollFor(expected[i] - 1000);
    assert.equal(calls.length, spawnsBefore, `no respawn before ${expected[i]}ms`);
    await pollFor(1000);
    assert.equal(calls.length, spawnsBefore + 1, `respawned after ${expected[i]}ms`);
  }

  // healthy minute (lines keep flowing) resets the backoff
  const healthy = calls[calls.length - 1].child;
  await pollFor(61000, () => healthy.line(stateLine({ lastUpdatedMs: Date.now() })));
  assert.equal(calls.length, expected.length + 1, "healthy helper is not restarted");
  assert.equal(I.getWindowsState().backoffMs, 2000);
  healthy.die(0, null);
  const spawnsBefore = calls.length;
  await pollFor(2000);
  assert.equal(calls.length, spawnsBefore + 1);
});

test("windows: crash-looping helper keeps its error; a crash after healthy output shows pending", async () => {
  const calls = installWindowsStub();
  await mb.getCurrent();
  calls[0].child.die(1, null); // died before any state line
  await pollFor(2000);
  assert.equal(calls.length, 2, "respawned");
  let res = await mb.getCurrent();
  assert.equal(res.connected, false, "still shows the error while the respawned helper boots");
  assert.match(res.error, /exit code 1/);

  calls[1].child.line(stateLine({ lastUpdatedMs: Date.now() }));
  await flush();
  res = await mb.getCurrent();
  assert.equal(res.connected, true);
  assert.equal(res.track, HINDI_TITLE);

  calls[1].child.die(1, null); // died after being healthy
  await pollFor(4000);
  assert.equal(calls.length, 3);
  res = await mb.getCurrent();
  assert.equal(res.pending, true, "a one-off crash goes back to pending while rebooting");
});

test("windows: idle shutdown after 20s without getCurrent, then lazy respawn", async () => {
  const calls = installWindowsStub();
  await mb.getCurrent();
  const child = calls[0].child;
  child.line(stateLine());
  await flush();

  mock.timers.tick(C.IDLE_SHUTDOWN_MS - 1000);
  await flush();
  assert.equal(child.killed, false);
  mock.timers.tick(1000);
  await flush();
  assert.equal(child.stdinEnded, true, "stdin ended");
  assert.equal(child.killed, true, "process killed");
  assert.equal(I.getWindowsState().running, false);

  mock.timers.tick(120000);
  await flush();
  assert.equal(calls.length, 1, "idle shutdown is not a crash: no respawn");
  assert.equal(I.getWindowsState().housekeeping, false, "no timers left running");

  const res = await mb.getCurrent();
  assert.equal(res.pending, true);
  assert.equal(calls.length, 2);
});

test("windows: hung helper (no stdout) is killed and restarted", async () => {
  const calls = installWindowsStub();
  await mb.getCurrent();
  const child = calls[0].child;
  await pollFor(C.STALL_TIMEOUT_MS);
  assert.equal(child.killed, true);
  const res = await mb.getCurrent();
  assert.equal(res.connected, false);
  assert.match(res.error, /stopped responding/);
  await pollFor(2000);
  assert.equal(calls.length, 2);
});

test("windows: stderr is prefixed and rate-limited", async () => {
  const calls = installWindowsStub();
  await mb.getCurrent();
  const child = calls[0].child;
  for (let i = 0; i < 20; i += 1) child.stderr.write(`noise line ${i}\r\n`);
  child.stderr.write("#< CLIXML\r\n");
  await flush();
  assert.equal(logs.length, C.STDERR_MAX_PER_WINDOW);
  assert.ok(logs.every((l) => l.startsWith("[LUMEN media-bridge] ")));
  await pollFor(C.STDERR_WINDOW_MS, () => child.line(stateLine({ lastUpdatedMs: Date.now() })));
  child.stderr.write("after window\n");
  await flush();
  assert.ok(logs.some((l) => /15 more helper messages suppressed/.test(l)));
  assert.ok(logs.some((l) => l.endsWith("after window")));
});

test("windows: execution-policy failure gives a friendly error", async () => {
  const calls = installWindowsStub();
  await mb.getCurrent();
  const child = calls[0].child;
  child.stderr.write("File C:\\Users\\a\\AppData\\Roaming\\LUMEN\\lumen-smtc-bridge.ps1 cannot be loaded because running scripts is disabled on this system.\r\n");
  await flush();
  child.die(1, null);
  const res = await mb.getCurrent();
  assert.equal(res.connected, false);
  assert.match(res.error, /execution policy/);
  assert.equal(I.getWindowsState().nextSpawnAt, Date.now() + C.BACKOFF_MAX_MS, "policy block retries at the ceiling");
});

test("windows: Constrained Language Mode guard line -> policy message, retried at the 60s ceiling", async () => {
  const calls = installWindowsStub();
  await mb.getCurrent();
  const child = calls[0].child;
  // exactly what the script's first statement prints under CLM (PS 5.1 pipeline output, CRLF)
  child.stdout.write('{"type":"fatal","message":"PowerShell language mode is ConstrainedLanguage"}\r\n');
  await flush();
  child.die(3, null);
  let res = await mb.getCurrent();
  assert.deepEqual(res, { connected: false, service: "universal", error: I.CLM_BLOCKED_MESSAGE });
  assert.equal(I.getWindowsState().nextSpawnAt, Date.now() + C.BACKOFF_MAX_MS, "skips the 2s..32s ladder");
  await pollFor(C.BACKOFF_MAX_MS - 1000);
  assert.equal(calls.length, 1, "no respawn before 60s");
  res = await mb.getCurrent();
  assert.equal(res.error, I.CLM_BLOCKED_MESSAGE, "message stays visible while waiting");
  await pollFor(1000);
  assert.equal(calls.length, 2, "retried once a minute in case the policy was lifted");
  res = await mb.getCurrent();
  assert.equal(res.error, I.CLM_BLOCKED_MESSAGE, "respawned helper keeps showing the block while it boots");
  calls[1].child.line({ type: "fatal", message: "PowerShell language mode is ConstrainedLanguage" });
  await flush();
  calls[1].child.die(3, null);
  assert.equal(I.getWindowsState().nextSpawnAt, Date.now() + C.BACKOFF_MAX_MS);

  // policy lifted: a healthy helper clears the error
  await pollFor(C.BACKOFF_MAX_MS);
  assert.equal(calls.length, 3);
  calls[2].child.line(stateLine({ lastUpdatedMs: Date.now() }));
  await flush();
  res = await mb.getCurrent();
  assert.equal(res.connected, true);
  assert.equal(res.track, HINDI_TITLE);
});

test("windows: CLM error only on stderr (no JSON line) still maps to the policy message", async () => {
  const calls = installWindowsStub();
  await mb.getCurrent();
  const child = calls[0].child;
  child.stderr.write("New-Object : Cannot create type. Only core types are supported in this language mode.\r\n");
  child.stderr.write("At C:\\Users\\a\\AppData\\Roaming\\LUMEN\\lumen-smtc-bridge.ps1:21 char:21\r\n");
  await flush();
  child.die(1, null);
  const res = await mb.getCurrent();
  assert.equal(res.error, I.CLM_BLOCKED_MESSAGE);
  assert.equal(I.getWindowsState().nextSpawnAt, Date.now() + C.BACKOFF_MAX_MS);
});

test("windows: output that arrives after 'exit' but before 'close' is still used", async () => {
  const calls = installWindowsStub();
  await mb.getCurrent();
  const child = calls[0].child;
  child.emit("exit", 3, null); // Node can report the exit before the pipes drain
  assert.equal(await mb.control("play"), false, "control fails fast once the helper has exited");
  await flush();
  assert.equal(child.written.join(""), "", "nothing written to a dead helper");
  child.line({ type: "fatal", message: "PowerShell language mode is ConstrainedLanguage" });
  await flush();
  assert.equal(calls.length, 1);
  child.emit("close", 3, null);
  const res = await mb.getCurrent();
  assert.equal(res.error, I.CLM_BLOCKED_MESSAGE);
  assert.equal(calls.length, 1);
});

test("windows: 'exit' without 'close' is handled after the drain fallback", async () => {
  const calls = installWindowsStub();
  await mb.getCurrent();
  const child = calls[0].child;
  child.emit("exit", 1, null);
  mock.timers.tick(C.EXIT_DRAIN_MS - 1);
  await flush();
  assert.equal(I.getWindowsState().running, true, "still waiting for the pipes");
  mock.timers.tick(1);
  await flush();
  assert.equal(I.getWindowsState().running, false);
  const res = await mb.getCurrent();
  assert.match(res.error, /stopped unexpectedly \(exit code 1\)/);
  child.emit("close", 1, null); // a late close is ignored
  await pollFor(2000);
  assert.equal(calls.length, 2, "normal 2s backoff for a plain crash");
});

test("windows: fatal init line is surfaced", async () => {
  const calls = installWindowsStub();
  await mb.getCurrent();
  const child = calls[0].child;
  child.line({ type: "fatal", message: "SMTC init failed: Unable to find type [Windows.Media.Control...]" });
  await flush();
  child.die(3, null);
  const res = await mb.getCurrent();
  assert.equal(res.connected, false);
  assert.match(res.error, /Windows media sessions are unavailable on this PC/);
  assert.equal(I.getWindowsState().nextSpawnAt, Date.now() + C.BACKOFF_MIN_MS, "other init failures keep the normal ladder");
});

test("windows: persistent error lines without state surface after the boot grace", async () => {
  const calls = installWindowsStub();
  await mb.getCurrent();
  const child = calls[0].child;
  child.line({ type: "error", message: "Access is denied" });
  await flush();
  assert.equal((await mb.getCurrent()).pending, true, "still booting");
  await pollFor(C.BOOT_GRACE_MS + 1000, () => child.line({ type: "error", message: "Access is denied" }));
  const res = await mb.getCurrent();
  assert.equal(res.connected, false);
  assert.match(res.error, /Access is denied/);
});

test("windows: missing powershell.exe and throwing spawn never reject", async () => {
  const calls = installWindowsStub();
  await mb.getCurrent();
  const err = Object.assign(new Error("spawn powershell.exe ENOENT"), { code: "ENOENT" });
  calls[0].child.emit("error", err);
  const res = await mb.getCurrent();
  assert.equal(res.connected, false);
  assert.match(res.error, /powershell\.exe\) was not found/);

  I.reset();
  installWindowsStub({ throwOnSpawn: true });
  const res2 = await mb.getCurrent();
  assert.equal(res2.connected, false);
  assert.match(res2.error, /Could not start the Windows media helper/);
  assert.equal(await mb.control("play"), false);
});

test("windows: stop() kills the helper and is idempotent", async () => {
  const calls = installWindowsStub();
  await mb.getCurrent();
  const child = calls[0].child;
  const pendingCmd = mb.control("pause");
  await flush();
  mb.stop();
  mb.stop();
  assert.equal(await pendingCmd, false);
  await flush();
  assert.equal(child.killed, true);
  assert.equal(child.stdinEnded, true);
  const st = I.getWindowsState();
  assert.equal(st.running, false);
  assert.equal(st.restartScheduled, false);
  assert.equal(st.housekeeping, false);
  mock.timers.tick(120000);
  await flush();
  assert.equal(calls.length, 1, "stop() never respawns by itself");
});

// ---------------------------------------------------------------- macOS bridge

const US = "\u001f";
const RS = "\u001e";
const rec = (...fields) => fields.join(US) + RS;

function installMacStub(responder) {
  const calls = [];
  I.setChildProcess({
    spawn() {
      throw new Error("spawn must not be used on macOS");
    },
    execFile(file, args, options, cb) {
      const call = { file, args, options };
      calls.push(call);
      const out = responder(file, args, call) || {};
      const fake = { kill() {} };
      setImmediate(() => cb(out.err || null, out.stdout || "", out.stderr || ""));
      return fake;
    }
  });
  I.setPlatform("darwin");
  return calls;
}

function macResponder({ ps = "Finder\nSpotify\nMusic\n", osa = "" } = {}) {
  return (file) => (file === "/bin/ps" ? { stdout: ps } : typeof osa === "function" ? osa() : { stdout: osa });
}

test("mac: Spotify playing wins, ms duration, comma decimals, https artwork", async () => {
  const calls = installMacStub(
    macResponder({
      osa: `${rec("SPOTIFY", "OK", "playing", "Tum Hi Ho", "Arijit Singh", "Aashiqui 2", "262000", "83,456", "https://i.scdn.co/image/abc")}${rec("MUSIC", "OK", "paused", "Other", "X", "Y", "200,5", "10,25", "")}\n`
    })
  );
  const res = await mb.getCurrent();
  assert.deepEqual(res, {
    connected: true,
    service: "universal",
    playing: true,
    track: "Tum Hi Ho",
    artist: "Arijit Singh",
    album: "Aashiqui 2",
    progressMs: 83456,
    durationMs: 262000,
    image: "https://i.scdn.co/image/abc",
    device: "Spotify"
  });
  const osa = calls.find((c) => c.file === "/usr/bin/osascript");
  assert.equal(osa.args[0], "-e");
  assert.equal(osa.options.timeout, 2500);
  assert.ok(osa.args[1].indexOf('application "Spotify" is running') < osa.args[1].indexOf('application "Music" is running'), "Spotify queried first");
  assert.equal(I.getMacState().lastApp, "spotify");
});

test("mac: Music playing beats paused Spotify; seconds -> ms", async () => {
  installMacStub(
    macResponder({
      osa: `${rec("SPOTIFY", "OK", "paused", "A", "B", "C", "1000", "1", "missing value")}${rec("MUSIC", "OK", "playing", "Kesariya", "Arijit Singh", "Brahmastra", "268,213", "1,08005E+2", "")}\n`
    })
  );
  const res = await mb.getCurrent();
  assert.equal(res.device, "Apple Music");
  assert.equal(res.playing, true);
  assert.equal(res.durationMs, 268213);
  assert.equal(res.progressMs, 108005);
  assert.equal(res.image, "");
  assert.equal(I.getMacState().lastApp, "music");
});

test("mac: both paused prefers Spotify; stopped/ERR records ignored", async () => {
  installMacStub(
    macResponder({
      osa: `${rec("SPOTIFY", "OK", "paused", "S", "SA", "", "1000", "0.5", "http://i.scdn.co/image/x")}${rec("MUSIC", "OK", "paused", "M", "MA", "", "100", "1", "")}\n`
    })
  );
  const res = await mb.getCurrent();
  assert.equal(res.device, "Spotify");
  assert.equal(res.playing, false);
  assert.equal(res.image, "https://i.scdn.co/image/x", "http scdn upgraded to https");

  I.reset();
  installMacStub(macResponder({ osa: `${rec("SPOTIFY", "STOPPED")}${rec("MUSIC", "ERR", "-1728", "Can't get current track.")}\n` }));
  assert.deepEqual(await mb.getCurrent(), { connected: true, service: "universal", playing: false });
});

test("mac: neither player running -> nothing playing, no osascript launched", async () => {
  const calls = installMacStub(macResponder({ ps: "COMM\nFinder\nSafari\nSpotify Helper\nMusicBox\n" }));
  assert.deepEqual(await mb.getCurrent(), { connected: true, service: "universal", playing: false });
  assert.equal(calls.filter((c) => c.file === "/usr/bin/osascript").length, 0);
  assert.equal(await mb.control("next"), false);
});

test("mac: only running apps are compiled into the query", async () => {
  const calls = installMacStub(macResponder({ ps: "/Applications/Spotify.app/Contents/MacOS/Spotify\n", osa: "\n" }));
  await mb.getCurrent();
  const script = calls.find((c) => c.file === "/usr/bin/osascript").args[1];
  assert.ok(script.includes('tell application "Spotify"'));
  assert.ok(!script.includes('"Music"'));
  assert.ok(script.includes("character id 31"));
});

test("mac: automation denial and timeouts produce readable errors", async () => {
  installMacStub(macResponder({ osa: `${rec("SPOTIFY", "ERR", "-1743", "Not authorized to send Apple events to Spotify.")}\n` }));
  let res = await mb.getCurrent();
  assert.equal(res.connected, false);
  assert.match(res.error, /Privacy & Security > Automation/);

  I.reset();
  installMacStub(macResponder({ osa: () => ({ err: Object.assign(new Error("Command failed"), { killed: true, signal: "SIGTERM" }) }) }));
  res = await mb.getCurrent();
  assert.equal(res.connected, false);
  assert.match(res.error, /timed out/);
});

test("mac: separator inside a title does not shift fields", () => {
  const out = rec("SPOTIFY", "OK", "playing", "Weird", "Title", "Artist", "Album", "1000", "1", "https://i.scdn.co/a");
  const [r] = I.parseMacQueryOutput(out);
  assert.equal(r.track, "Weird Title");
  assert.equal(r.artist, "Artist");
  assert.equal(r.album, "Album");
  assert.equal(r.durationMs, 1000);
});

test("mac: control targets the app that answered, seek uses integer math", async () => {
  const calls = installMacStub((file, args) => {
    if (file === "/bin/ps") return { stdout: "Spotify\nMusic\n" };
    if (args[1].includes("lumenOut")) return { stdout: `${rec("MUSIC", "OK", "playing", "K", "A", "B", "100", "1", "")}\n` };
    return { stdout: "OK\n" };
  });
  await mb.getCurrent();
  assert.equal(await mb.control("next"), true);
  assert.equal(await mb.control("seek", 61234.6), true);
  assert.equal(await mb.control("bogus"), false);
  assert.equal(await mb.control("seek", "x"), false);
  const scripts = calls.filter((c) => c.file === "/usr/bin/osascript").map((c) => c.args[1]);
  assert.ok(scripts.some((s) => s.includes('if application "Music" is running then') && s.includes('tell application "Music" to next track')));
  assert.ok(scripts.some((s) => s.includes('tell application "Music" to set player position to (61235 / 1000)')));
  assert.equal(scripts.length, 3, "query + next + seek only");
});

test("mac: overlapping polls share one osascript call", async () => {
  const calls = installMacStub(macResponder({ osa: `${rec("SPOTIFY", "OK", "playing", "T", "A", "B", "1000", "0", "")}\n` }));
  const [a, b] = await Promise.all([mb.getCurrent(), mb.getCurrent()]);
  assert.deepEqual(a, b);
  assert.equal(calls.filter((c) => c.file === "/usr/bin/osascript").length, 1);
});

// ---------------------------------------------------------------- other platforms

test("linux: unsupported", async () => {
  I.setPlatform("linux");
  assert.equal(mb.isSupported(), false);
  assert.deepEqual(await mb.getCurrent(), {
    connected: false,
    service: "universal",
    error: "Universal media detection supports Windows and macOS"
  });
  assert.equal(await mb.control("play"), false);
  I.setPlatform("win32");
  assert.equal(mb.isSupported(), true);
  I.setPlatform("darwin");
  assert.equal(mb.isSupported(), true);
});
