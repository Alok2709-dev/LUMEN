/* ==========================================================================
   LUMEN by Alok Shukla — MacBook notch measurement (macOS)

   The Dynamic Pill should look like part of the hardware notch, but notch
   sizes differ by model and by display scaling (14" vs 16", "More Space",
   Intel vs Apple Silicon). Guessing from the menu bar height is not exact
   enough to line the pill up, so this module asks AppKit for the real numbers.

     1. A small JXA script (osascript -l JavaScript, ObjC bridge) reads every
        NSScreen: frame, auxiliaryTopLeftArea / auxiliaryTopRightArea (the
        menu bar space left and right of the notch, macOS 12+) and
        safeAreaInsets.top (the notch height). It only reads AppKit, so no
        Automation (Apple Events) permission is involved.
     2. notch = { x: left area width, width: frame width - left - right,
        height: safeAreaInsets.top (fallback: aux area height) }, only when
        both areas exist and the numbers are sane; otherwise null.
     3. matchDisplay() picks the NSScreen for an Electron display (CGDirectDisplayID,
        then geometry: NSScreen uses a bottom-left origin, Electron top-left).

   The measurement is cached; invalidate() clears it (display changes).

   API: measureScreens()                 -> Promise<Screen[] | null> (never rejects;
                                            null off macOS or when AppKit cannot be read)
        matchDisplay(electronDisplay, screens) -> Screen | null
        notchForDisplay(electronDisplay, screens) -> { x, width, height } | null
        peekScreens()                    -> Screen[] | null | undefined (cached, sync)
        invalidate()                     -> void
        configure({ execFile, platform, timeoutMs })  (tests)

   Screen: { index, id, name, scaleFactor, frame: { x, y, width, height },
             leftArea, rightArea, safeAreaTop, notch: { x, width, height } | null }
   ========================================================================== */

"use strict";

const { execFile } = require("child_process");

const OSASCRIPT = "/usr/bin/osascript";
const TIMEOUT_MS = 2500;
const FAILURE_TTL_MS = 30 * 1000; // a failed measurement is retried after this
const MAX_OUTPUT_BYTES = 256 * 1024;

// Sanity limits (points). Real notches are ~150-260 wide and ~30-44 tall.
const NOTCH_MIN_WIDTH = 100;
const NOTCH_MAX_WIDTH = 400;
const NOTCH_MIN_HEIGHT = 20;
const NOTCH_MAX_HEIGHT = 60;

// JXA: always prints one JSON object, even when AppKit or a selector is missing.
// Structs (NSRect, NSEdgeInsets) are bridged to plain JS objects; every number
// is validated here and again in Node. Unknown selectors (macOS 11 and older)
// read as undefined and become null.
const JXA_SCRIPT = `
ObjC.import("AppKit");
function run() {
  var out = { screens: [] };
  function num(v) { return (typeof v === "number" && isFinite(v)) ? v : null; }
  function rect(r) {
    try {
      if (!r || typeof r !== "object") return null;
      var o = r.origin || {}, s = r.size || {};
      var x = num(o.x), y = num(o.y), w = num(s.width), h = num(s.height);
      if (x === null || y === null || w === null || h === null) return null;
      return { x: x, y: y, width: w, height: h };
    } catch (e) { return null; }
  }
  try {
    var list = $.NSScreen.screens;
    var count = Number(list.count) || 0;
    for (var i = 0; i < count; i++) {
      var item = { index: i };
      try {
        var s = list.objectAtIndex(i);
        try { item.frame = rect(s.frame); } catch (e) { item.frame = null; }
        try { item.scale = num(s.backingScaleFactor); } catch (e) {}
        try { item.id = num(ObjC.unwrap(s.deviceDescription.objectForKey("NSScreenNumber"))); } catch (e) {}
        try { var nm = s.localizedName; item.name = nm ? String(ObjC.unwrap(nm)) : null; } catch (e) {}
        try { item.left = rect(s.auxiliaryTopLeftArea); } catch (e) { item.left = null; }
        try { item.right = rect(s.auxiliaryTopRightArea); } catch (e) { item.right = null; }
        try { var ins = s.safeAreaInsets; item.safeTop = ins ? num(ins.top) : null; } catch (e) { item.safeTop = null; }
      } catch (e) {
        item.error = String((e && e.message) || e);
      }
      out.screens.push(item);
    }
  } catch (e) {
    out.error = String((e && e.message) || e);
  }
  return JSON.stringify(out);
}
`;

let deps = {
  execFile,
  platform: () => process.platform,
  timeoutMs: TIMEOUT_MS
};

let cache = null; // { at, screens: Screen[] | null }
let inflight = null; // Promise<Screen[] | null>
let generation = 0; // bumped by invalidate(); stale jobs do not fill the cache

// ----------------------------------------------------
// PURE HELPERS
// ----------------------------------------------------

function finite(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function cleanRect(raw, needArea) {
  if (!raw || typeof raw !== "object") return null;
  const x = finite(raw.x);
  const y = finite(raw.y);
  const width = finite(raw.width);
  const height = finite(raw.height);
  if (x === null || y === null || width === null || height === null) return null;
  if (width < 0 || height < 0) return null;
  if (needArea && (width <= 0 || height <= 0)) return null;
  return { x, y, width, height };
}

function inRange(value, min, max) {
  return value !== null && value >= min && value <= max;
}

/** Notch rectangle from one screen's numbers, or null when there is no (sane) notch. */
function computeNotch(frame, left, right, safeTop) {
  if (!frame || !left || !right) return null;
  const width = frame.width - left.width - right.width;
  if (!inRange(width, NOTCH_MIN_WIDTH, NOTCH_MAX_WIDTH)) return null;
  const x = left.width;
  if (x <= 0 || x + width > frame.width + 0.5) return null;
  const top = finite(safeTop);
  let height = inRange(top, NOTCH_MIN_HEIGHT, NOTCH_MAX_HEIGHT) ? top : null;
  if (height === null) {
    const aux = Math.max(left.height, right.height);
    height = inRange(aux, NOTCH_MIN_HEIGHT, NOTCH_MAX_HEIGHT) ? aux : null;
  }
  if (height === null) return null;
  return { x, width, height };
}

function normalizeScreen(raw, index) {
  if (!raw || typeof raw !== "object") return null;
  const frame = cleanRect(raw.frame, true);
  if (!frame) return null;
  const leftArea = cleanRect(raw.left, true);
  const rightArea = cleanRect(raw.right, true);
  const safeTop = finite(raw.safeTop);
  const id = finite(raw.id);
  const scale = finite(raw.scale);
  return {
    index: Number.isInteger(raw.index) ? raw.index : index,
    id,
    name: typeof raw.name === "string" ? raw.name.slice(0, 120) : "",
    scaleFactor: scale !== null && scale > 0 ? scale : null,
    frame,
    leftArea,
    rightArea,
    safeAreaTop: safeTop !== null && safeTop >= 0 ? safeTop : 0,
    notch: computeNotch(frame, leftArea, rightArea, safeTop)
  };
}

/** Parses the JXA output. Returns Screen[] (possibly empty) or null for unusable output. */
function parseOutput(stdout) {
  const text = String(stdout || "").trim();
  if (!text) return null;
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    const a = text.indexOf("{");
    const b = text.lastIndexOf("}");
    if (a < 0 || b <= a) return null;
    try {
      data = JSON.parse(text.slice(a, b + 1));
    } catch {
      return null;
    }
  }
  // osascript can print a quoted string result ("-s s" style): unwrap once
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (!data || typeof data !== "object" || !Array.isArray(data.screens)) return null;
  const screens = data.screens.map((raw, i) => normalizeScreen(raw, i)).filter(Boolean);
  if (!screens.length) return null;
  return screens;
}

function near(a, b) {
  return typeof a === "number" && typeof b === "number" && Math.abs(a - b) <= 1;
}

function sameSize(screen, bounds) {
  return !!bounds && near(screen.frame.width, bounds.width) && near(screen.frame.height, bounds.height);
}

/**
 * NSScreen for an Electron display.
 *   1. CGDirectDisplayID (Electron's display.id on macOS) with the same size
 *   2. geometry: NSScreen frames have a bottom-left origin relative to the
 *      primary screen (the one at 0,0 with the menu bar); Electron bounds have
 *      a top-left origin, so y_electron = primaryHeight - (y + height)
 *   3. the built-in display: the only screen that has a notch (same size)
 */
function matchDisplay(display, screens) {
  if (!display || !Array.isArray(screens) || !screens.length) return null;
  const bounds = display.bounds && typeof display.bounds === "object" ? display.bounds : null;

  const id = Number(display.id);
  if (Number.isFinite(id)) {
    const byId = screens.find((s) => s.id === id);
    if (byId && (!bounds || sameSize(byId, bounds))) return byId;
  }

  if (bounds) {
    const primary = screens.find((s) => s.frame.x === 0 && s.frame.y === 0) || screens[0];
    const primaryHeight = primary.frame.height;
    const byGeometry = screens.find((s) =>
      sameSize(s, bounds) &&
      near(s.frame.x, bounds.x) &&
      near(primaryHeight - (s.frame.y + s.frame.height), bounds.y)
    );
    if (byGeometry) return byGeometry;
  }

  if (display.internal === true) {
    const notched = screens.filter((s) => s.notch);
    if (notched.length === 1 && (!bounds || sameSize(notched[0], bounds))) return notched[0];
  }
  return null;
}

function notchForDisplay(display, screens) {
  const screen = matchDisplay(display, screens);
  return screen && screen.notch ? { ...screen.notch } : null;
}

// ----------------------------------------------------
// MEASUREMENT
// ----------------------------------------------------

function runScript() {
  return new Promise((resolve) => {
    let settled = false;
    let child = null;
    const limit = Math.max(50, Number(deps.timeoutMs) || TIMEOUT_MS);
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(guard);
      resolve(value);
    };
    // execFile's own timeout kills osascript; this guard also covers a child
    // that never reports back (and a stubbed execFile in tests)
    const guard = setTimeout(() => {
      try {
        if (child && typeof child.kill === "function") child.kill();
      } catch {
        // already gone
      }
      finish(null);
    }, limit + 250);

    try {
      child = deps.execFile(
        OSASCRIPT,
        ["-l", "JavaScript", "-e", JXA_SCRIPT],
        { timeout: limit, maxBuffer: MAX_OUTPUT_BYTES },
        (err, stdout) => {
          if (err) {
            finish(null);
            return;
          }
          let screens = null;
          try {
            screens = parseOutput(stdout);
          } catch {
            screens = null;
          }
          finish(screens);
        }
      );
    } catch {
      finish(null);
    }
  });
}

/**
 * Measures every screen once (cached). Never rejects.
 * Resolves Screen[] on macOS, null elsewhere or when AppKit could not be read.
 */
function measureScreens() {
  let platform = "";
  try {
    platform = deps.platform();
  } catch {
    platform = "";
  }
  if (platform !== "darwin") return Promise.resolve(null);

  if (cache && (cache.screens || Date.now() - cache.at < FAILURE_TTL_MS)) {
    return Promise.resolve(cache.screens);
  }
  if (inflight) return inflight;

  const gen = generation;
  const job = runScript()
    .catch(() => null)
    .then((screens) => {
      if (gen === generation) cache = { at: Date.now(), screens: screens || null };
      return screens || null;
    })
    .finally(() => {
      if (inflight === job) inflight = null;
    });
  inflight = job;
  return job;
}

/** Cached measurement without measuring: Screen[] | null (failed) | undefined (not measured yet). */
function peekScreens() {
  return cache ? cache.screens : undefined;
}

function invalidate() {
  generation++;
  cache = null;
  inflight = null;
}

function configure(overrides) {
  deps = { ...deps, ...(overrides || {}) };
}

module.exports = {
  measureScreens,
  matchDisplay,
  notchForDisplay,
  peekScreens,
  invalidate,
  configure,
  _internals: {
    JXA_SCRIPT,
    TIMEOUT_MS,
    computeNotch,
    normalizeScreen,
    parseOutput,
    reset: () => {
      invalidate();
      deps = { execFile, platform: () => process.platform, timeoutMs: TIMEOUT_MS };
    }
  }
};
