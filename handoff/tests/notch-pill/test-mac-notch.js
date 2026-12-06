// Unit tests for mac-notch.js (run: node --test test-mac-notch.js [repo])
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const vm = require("vm");

const REPO = process.env.LUMEN_REPO || "/home/user/lumen/.claude/worktrees/wf_e0063c64-655-1";
const notch = require(path.join(REPO, "mac-notch.js"));
const { _internals } = notch;

// ---------- fixtures (points, NSScreen bottom-left coordinates) ----------
// 14" MacBook Pro, default "looks like 1512 x 982"
const MBP14 = {
  index: 0, id: 1, name: "Built-in Liquid Retina XDR Display", scale: 2,
  frame: { x: 0, y: 0, width: 1512, height: 982 },
  left: { x: 0, y: 950, width: 662, height: 32 },
  right: { x: 847, y: 950, width: 665, height: 32 },
  safeTop: 32
};
// MacBook Air (2020, no notch) on macOS 14: aux areas are null
const AIR = {
  index: 0, id: 1, name: "Built-in Retina Display", scale: 2,
  frame: { x: 0, y: 0, width: 1440, height: 900 },
  left: null, right: null, safeTop: 0
};
// External 4K as the primary (menu bar) screen, MacBook Pro 16" to its left
const EXT = {
  index: 0, id: 4, name: "LG UltraFine", scale: 2,
  frame: { x: 0, y: 0, width: 2560, height: 1440 },
  left: null, right: null, safeTop: 0
};
const MBP16_LEFT = {
  index: 1, id: 1, name: "Built-in Liquid Retina XDR Display", scale: 2,
  frame: { x: -1728, y: 0, width: 1728, height: 1117 },
  left: { x: -1728, y: 1080, width: 750, height: 37 },
  right: { x: -750 - 0, y: 1080, width: 750, height: 37 }, // notch 228 wide
  safeTop: 37
};

function okExec(payload, calls) {
  return (file, args, opts, cb) => {
    if (calls) calls.push({ file, args, opts });
    const out = typeof payload === "string" ? payload : JSON.stringify(payload) + "\n";
    setImmediate(() => cb(null, out, ""));
    return { kill() {} };
  };
}

function fresh(overrides) {
  _internals.reset();
  notch.configure({ platform: () => "darwin", ...overrides });
}

test("notched MacBook: notch measured from the aux areas + safe area", async () => {
  const calls = [];
  fresh({ execFile: okExec({ screens: [MBP14] }, calls) });
  const screens = await notch.measureScreens();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, "/usr/bin/osascript");
  assert.deepEqual(calls[0].args.slice(0, 3), ["-l", "JavaScript", "-e"]);
  assert.ok(calls[0].opts.timeout >= 2000 && calls[0].opts.timeout <= 3000, "timeout ~2.5s");
  assert.equal(screens.length, 1);
  assert.deepEqual(screens[0].notch, { x: 662, width: 185, height: 32 });
  assert.equal(screens[0].scaleFactor, 2);
  const electron = { id: 1, internal: true, bounds: { x: 0, y: 0, width: 1512, height: 982 } };
  assert.deepEqual(notch.notchForDisplay(electron, screens), { x: 662, width: 185, height: 32 });
});

test("non-notch Mac: no notch", async () => {
  fresh({ execFile: okExec({ screens: [AIR] }) });
  const screens = await notch.measureScreens();
  assert.equal(screens.length, 1);
  assert.equal(screens[0].notch, null);
  const d = { id: 1, internal: true, bounds: { x: 0, y: 0, width: 1440, height: 900 } };
  assert.equal(notch.matchDisplay(d, screens), screens[0]);
  assert.equal(notch.notchForDisplay(d, screens), null);
});

test("external primary + built-in: each Electron display gets its own NSScreen", async () => {
  fresh({ execFile: okExec({ screens: [EXT, MBP16_LEFT] }) });
  const screens = await notch.measureScreens();
  assert.equal(screens.length, 2);
  // Electron top-left coordinates: built-in is left of the external, bottom-aligned
  const builtIn = { id: 1, internal: true, bounds: { x: -1728, y: 1440 - 1117, width: 1728, height: 1117 } };
  const external = { id: 4, internal: false, bounds: { x: 0, y: 0, width: 2560, height: 1440 } };
  assert.deepEqual(notch.notchForDisplay(builtIn, screens), { x: 750, width: 228, height: 37 });
  assert.equal(notch.notchForDisplay(external, screens), null);
  assert.equal(notch.matchDisplay(external, screens).name, "LG UltraFine");

  // Geometry only (ids that do not match): y converted with the primary screen's height
  const geoBuiltIn = { id: 999, bounds: builtIn.bounds };
  assert.equal(notch.matchDisplay(geoBuiltIn, screens).index, 1);
  const geoExternal = { id: 998, bounds: external.bounds };
  assert.equal(notch.matchDisplay(geoExternal, screens).index, 0);
  // Wrong y (not bottom-aligned) and unknown id: no geometry match ...
  const offBuiltIn = { id: 997, bounds: { ...builtIn.bounds, y: 50 } };
  assert.equal(notch.matchDisplay(offBuiltIn, screens), null);
  // ... but the built-in display falls back to the only notched screen of its size
  assert.equal(notch.matchDisplay({ ...offBuiltIn, internal: true }, screens).index, 1);
  // A stale id whose size changed (scaling changed) does not match by id
  const rescaled = { id: 1, internal: true, bounds: { x: -1496, y: 0, width: 1496, height: 967 } };
  assert.equal(notch.matchDisplay(rescaled, screens), null);
  // Garbage input
  assert.equal(notch.matchDisplay(null, screens), null);
  assert.equal(notch.matchDisplay(builtIn, null), null);
  assert.equal(notch.matchDisplay(builtIn, []), null);
});

test("malformed JSON resolves null (never rejects)", async () => {
  for (const out of ["", "not json", "{\"screens\": [", "{\"screens\": 5}", "[]", "null", "{\"screens\": []}", "{\"screens\":[{\"frame\":null}]}"]) {
    fresh({ execFile: okExec(out) });
    assert.equal(await notch.measureScreens(), null, JSON.stringify(out));
  }
});

test("JSON with noise around it, or printed as a quoted string, still parses", async () => {
  fresh({ execFile: okExec("warning: something\n" + JSON.stringify({ screens: [MBP14] }) + "\n") });
  assert.equal((await notch.measureScreens())[0].notch.width, 185);
  fresh({ execFile: okExec(JSON.stringify(JSON.stringify({ screens: [MBP14] }))) });
  assert.equal((await notch.measureScreens())[0].notch.width, 185);
});

test("osascript error resolves null", async () => {
  fresh({ execFile: (f, a, o, cb) => { setImmediate(() => cb(Object.assign(new Error("execution error: -2700"), { code: 1 }), "", "boom")); return {}; } });
  assert.equal(await notch.measureScreens(), null);
});

test("execFile throwing synchronously resolves null", async () => {
  fresh({ execFile: () => { throw new Error("ENOENT"); } });
  assert.equal(await notch.measureScreens(), null);
});

test("timeout: a hung osascript resolves null and is killed", async () => {
  let killed = 0;
  fresh({ timeoutMs: 120, execFile: () => ({ kill() { killed++; } }) });
  const t0 = Date.now();
  const res = await notch.measureScreens();
  const ms = Date.now() - t0;
  assert.equal(res, null);
  assert.equal(killed, 1);
  assert.ok(ms >= 100 && ms < 1500, `resolved after ${ms} ms`);
});

test("default timeout is about 2.5 s", () => {
  assert.equal(_internals.TIMEOUT_MS, 2500);
});

test("non-darwin resolves null immediately without running osascript", async () => {
  let ran = 0;
  for (const platform of ["win32", "linux"]) {
    _internals.reset();
    notch.configure({ platform: () => platform, execFile: () => { ran++; return {}; } });
    assert.equal(await notch.measureScreens(), null);
  }
  assert.equal(ran, 0);
});

test("cached, deduplicated in flight, invalidate() re-measures", async () => {
  const calls = [];
  fresh({ execFile: okExec({ screens: [MBP14] }, calls) });
  assert.equal(notch.peekScreens(), undefined);
  const [a, b] = await Promise.all([notch.measureScreens(), notch.measureScreens()]);
  assert.equal(a, b);
  assert.equal(calls.length, 1);
  await notch.measureScreens();
  assert.equal(calls.length, 1, "cached");
  assert.equal(notch.peekScreens(), a);
  notch.invalidate();
  assert.equal(notch.peekScreens(), undefined);
  await notch.measureScreens();
  assert.equal(calls.length, 2, "re-measured after invalidate");
});

test("a measurement started before invalidate() does not fill the cache", async () => {
  let release;
  fresh({ execFile: (f, a, o, cb) => { release = () => cb(null, JSON.stringify({ screens: [AIR] })); return {}; } });
  const old = notch.measureScreens();
  notch.invalidate();
  notch.configure({ execFile: okExec({ screens: [MBP14] }) });
  const now = await notch.measureScreens();
  release();
  await old;
  assert.equal(now[0].notch.width, 185);
  assert.equal(notch.peekScreens()[0].notch.width, 185);
});

test("failures are cached briefly (no osascript storm)", async () => {
  const calls = [];
  fresh({ execFile: okExec("garbage", calls) });
  assert.equal(await notch.measureScreens(), null);
  assert.equal(await notch.measureScreens(), null);
  assert.equal(calls.length, 1);
  assert.equal(notch.peekScreens(), null);
});

test("insane numbers are rejected; height falls back to the aux area height", () => {
  const { computeNotch, normalizeScreen } = _internals;
  const frame = { x: 0, y: 0, width: 1512, height: 982 };
  const L = (w, h = 32) => ({ x: 0, y: 950, width: w, height: h });
  assert.deepEqual(computeNotch(frame, L(656), L(656), 32), { x: 656, width: 200, height: 32 });
  assert.equal(computeNotch(frame, L(740), L(740), 32), null, "32 wide: too narrow");
  assert.equal(computeNotch(frame, L(500), L(500), 32), null, "512 wide: too wide");
  assert.deepEqual(computeNotch(frame, L(656, 38), L(656, 38), 0), { x: 656, width: 200, height: 38 }, "safe area 0 -> aux height");
  assert.deepEqual(computeNotch(frame, L(656, 38), L(656, 38), 300), { x: 656, width: 200, height: 38 }, "safe area insane -> aux height");
  assert.equal(computeNotch(frame, L(656, 4), L(656, 4), 0), null, "no sane height at all");
  assert.equal(computeNotch(frame, null, L(656), 32), null);
  assert.equal(computeNotch(frame, L(656), null, 32), null);
  // NaN / strings / negative sizes from a broken bridge
  const bad = normalizeScreen({ frame: { x: 0, y: 0, width: 1512, height: 982 }, left: { x: 0, y: 0, width: "662", height: 32 }, right: { x: 0, y: 0, width: 665, height: 32 }, safeTop: NaN }, 0);
  assert.equal(bad.notch, null);
  const neg = normalizeScreen({ frame: { x: 0, y: 0, width: 1512, height: 982 }, left: { x: 0, y: 0, width: -5, height: 32 }, right: { x: 0, y: 0, width: 665, height: 32 }, safeTop: 32 }, 0);
  assert.equal(neg.notch, null);
  const zero = normalizeScreen({ frame: { x: 0, y: 0, width: 1512, height: 982 }, left: { x: 0, y: 0, width: 0, height: 0 }, right: { x: 0, y: 0, width: 0, height: 0 }, safeTop: 0 }, 0);
  assert.equal(zero.notch, null, "NSZeroRect aux areas = no notch");
  assert.equal(normalizeScreen({ frame: { x: 0, y: 0, width: 0, height: 982 } }, 0), null);
  assert.equal(normalizeScreen("x", 0), null);
});

test("real notch sizes of every MacBook model are accepted", () => {
  const { computeNotch } = _internals;
  // [screen width, notch width, notch height] in points, across models and scalings
  for (const [w, nw, nh] of [[1512, 185, 32], [1512, 200, 38], [1728, 228, 37], [1470, 182, 32], [1710, 210, 37], [1800, 260, 44], [1352, 150, 30], [2056, 250, 44]]) {
    const side = (w - nw) / 2;
    const n = computeNotch({ x: 0, y: 0, width: w, height: 1000 }, { x: 0, y: 0, width: side, height: nh }, { x: 0, y: 0, width: side, height: nh }, nh);
    assert.deepEqual(n, { x: side, width: nw, height: nh }, `${w}/${nw}/${nh}`);
  }
});

// ---------- the JXA script itself, against a fake ObjC bridge ----------
function runJxa(screens, extra) {
  const wrapNum = (v) => ({ __num: v });
  const fakeScreens = screens.map((s) => {
    const o = {
      get frame() { return s.frame; },
      get backingScaleFactor() { return s.scale; },
      get deviceDescription() { return { objectForKey: (k) => (k === "NSScreenNumber" ? wrapNum(s.id) : undefined) }; },
      get localizedName() { return s.name === undefined ? undefined : { __str: s.name }; }
    };
    if ("left" in s) Object.defineProperty(o, "auxiliaryTopLeftArea", { get() { if (s.left === "throw") throw new Error("unrecognized selector"); return s.left; } });
    if ("right" in s) Object.defineProperty(o, "auxiliaryTopRightArea", { get() { return s.right; } });
    if ("insets" in s) Object.defineProperty(o, "safeAreaInsets", { get() { if (s.insets === "throw") throw new Error("no struct"); return s.insets; } });
    return o;
  });
  const sandbox = {
    ObjC: { import() {}, unwrap: (v) => (v && "__num" in v ? v.__num : v && "__str" in v ? v.__str : v) },
    $: extra && extra.broken ? {} : { NSScreen: { screens: { count: fakeScreens.length, objectAtIndex: (i) => fakeScreens[i] } } },
    JSON, String, Number, isFinite
  };
  vm.createContext(sandbox);
  vm.runInContext(_internals.JXA_SCRIPT, sandbox);
  return vm.runInContext("run()", sandbox);
}

test("JXA script: structs, missing selectors and exceptions always give JSON", () => {
  const rect = (x, y, w, h) => ({ origin: { x, y }, size: { width: w, height: h } });
  const out = runJxa([
    { id: 1, scale: 2, name: "Built-in", frame: rect(0, 0, 1512, 982), left: rect(0, 950, 662, 32), right: rect(847, 950, 665, 32), insets: { top: 32, left: 0, bottom: 0, right: 0 } },
    { id: 4, scale: 1, name: "External", frame: rect(1512, 0, 1920, 1080) }, // macOS 11: no aux / insets selectors
    { id: 5, frame: rect(0, 1080, 1280, 800), left: "throw", right: null, insets: "throw" },
    { id: 6, frame: "garbage", insets: { top: "x" } }
  ]);
  assert.equal(typeof out, "string");
  const screens = _internals.parseOutput(out);
  assert.equal(screens.length, 3, "screen with a garbage frame is dropped");
  assert.deepEqual(screens[0].notch, { x: 662, width: 185, height: 32 });
  assert.equal(screens[0].id, 1);
  assert.equal(screens[0].name, "Built-in");
  assert.equal(screens[1].notch, null);
  assert.equal(screens[2].notch, null);
  // A broken bridge still prints JSON with an error and no screens
  const broken = JSON.parse(runJxa([], { broken: true }));
  assert.ok(Array.isArray(broken.screens) && broken.screens.length === 0 && typeof broken.error === "string");
  assert.equal(_internals.parseOutput(JSON.stringify(broken)), null);
  // The script only reads AppKit (no Apple Events)
  assert.match(_internals.JXA_SCRIPT, /ObjC\.import\("AppKit"\)/);
  assert.doesNotMatch(_internals.JXA_SCRIPT, /Application\(/);
});
