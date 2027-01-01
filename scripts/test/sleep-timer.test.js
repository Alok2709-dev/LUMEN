// LUMEN 4.2 by Alok Shukla — Sleep timer unit tests (node --test scripts/test/)
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const S = require(path.join(__dirname, "..", "..", "src", "sleep-timer.js"));

const MIN = 60 * 1000;

function fakeClock(start = 1_700_000_000_000) {
  const clock = { t: start, now: () => clock.t, advance: (ms) => { clock.t += ms; return clock.t; } };
  return clock;
}

// Move the clock forward in 30 s steps (a running window looks at it often), calling fn each step
function walk(clock, ms, fn, step = 30_000) {
  let left = ms;
  while (left > 0) {
    const d = Math.min(step, left);
    clock.advance(d);
    left -= d;
    fn();
  }
}

function makeTimer(extra = {}) {
  const clock = fakeClock();
  const fired = [];
  const changes = [];
  const timer = S.createSleepTimer({
    now: clock.now,
    onFire: (info) => fired.push(info),
    onChange: (st) => changes.push(st),
    ...extra
  });
  return { clock, timer, fired, changes };
}

const playing = (key, progressMs = 10_000, durationMs = 200_000) => ({ trackKey: key, playing: true, progressMs, durationMs });
const paused = (key, progressMs = 10_000, durationMs = 200_000) => ({ trackKey: key, playing: false, progressMs, durationMs });

// ---------- choices & validation ----------

test("parseChoice accepts only the six options", () => {
  assert.deepEqual(S.parseChoice("off"), { mode: "off", minutes: 0 });
  assert.deepEqual(S.parseChoice("end-of-song"), { mode: "end-of-song", minutes: 0 });
  for (const m of [15, 30, 45, 60]) {
    assert.deepEqual(S.parseChoice(m), { mode: "minutes", minutes: m });
    assert.deepEqual(S.parseChoice(String(m)), { mode: "minutes", minutes: m });
  }
  const hostile = [undefined, null, "", 0, 1, 14, 15.5, -15, 90, NaN, Infinity, "15 ", " 15", "015", "15abc", "1e3",
    "OFF", "tick", "__proto__", "constructor", {}, [], [15], { valueOf: () => 15 }, true, () => 15];
  for (const v of hostile) assert.equal(S.parseChoice(v), null, `rejects ${String(v)}`);
});

test("isCommand: the choices as strings, plus tick", () => {
  for (const v of ["off", "15", "30", "45", "60", "end-of-song", "tick"]) assert.equal(S.isCommand(v), true, v);
  for (const v of [15, "90", "", null, undefined, {}, "TICK", "toString"]) assert.equal(S.isCommand(v), false, String(v));
});

test("sanitizeReport rejects hostile IPC payloads and clamps the time left", () => {
  assert.deepEqual(S.sanitizeReport({ mode: "off", extra: "x" }), { mode: "off", minutes: 0, remainingMs: 0, waiting: false });
  assert.deepEqual(S.sanitizeReport({ mode: "minutes", minutes: 30, remainingMs: 1234.4 }),
    { mode: "minutes", minutes: 30, remainingMs: 1234, waiting: false });
  assert.equal(S.sanitizeReport({ mode: "minutes", minutes: 30, remainingMs: 9e15 }).remainingMs, 30 * MIN);
  assert.deepEqual(S.sanitizeReport({ mode: "end-of-song", waiting: "yes" }), { mode: "end-of-song", minutes: 0, remainingMs: 0, waiting: false });
  assert.equal(S.sanitizeReport({ mode: "end-of-song", waiting: true }).waiting, true);
  const bad = [null, undefined, "off", 15, [], [{ mode: "off" }], { mode: "minutes", minutes: 20, remainingMs: 1 },
    { mode: "minutes", minutes: "30", remainingMs: 1 }, { mode: "minutes", minutes: 30, remainingMs: -1 },
    { mode: "minutes", minutes: 30, remainingMs: NaN }, { mode: "minutes", minutes: 30, remainingMs: Infinity },
    { mode: "minutes", minutes: 30, remainingMs: "5" }, { mode: "minutes", minutes: 30 }, { mode: "sleep" }, {}];
  for (const v of bad) assert.equal(S.sanitizeReport(v), null, JSON.stringify(v));
});

test("normalizePlayback drops hostile snapshots", () => {
  assert.deepEqual(S.normalizePlayback({ trackKey: "a|b", playing: true, progressMs: -5, durationMs: NaN }),
    { trackKey: "a|b", playing: true, progressMs: 0, durationMs: 0 });
  assert.equal(S.normalizePlayback({ trackKey: "", playing: true }).playing, false);
  assert.equal(S.normalizePlayback({ trackKey: "x".repeat(5000), playing: true }).trackKey, null);
  assert.equal(S.normalizePlayback({ trackKey: "a", playing: "yes" }).playing, false);
  assert.equal(S.normalizePlayback(null).trackKey, null);
});

// ---------- minutes ----------

for (const minutes of [15, 30, 45, 60]) {
  test(`${minutes} minutes: counts down on the injected clock and fires exactly once`, () => {
    const { clock, timer, fired } = makeTimer();
    timer.update(playing("a|x"));
    assert.equal(timer.set(minutes), true);
    let st = timer.state();
    assert.equal(st.mode, "minutes");
    assert.equal(st.minutes, minutes);
    assert.equal(st.endsAt, clock.t + minutes * MIN);
    assert.equal(st.remainingMs, minutes * MIN);
    // tick every 30 s like a throttled window would, up to one second before the end
    for (let elapsed = 30_000; elapsed < minutes * MIN; elapsed += 30_000) {
      clock.advance(30_000);
      assert.equal(timer.tick(), null);
    }
    clock.advance(29_000);
    assert.equal(timer.tick(), null);
    assert.equal(timer.state().remainingMs, 1000);
    clock.advance(1000);
    const info = timer.tick();
    assert.equal(info.reason, "timer");
    assert.equal(info.playing, true);
    assert.equal(fired.length, 1);
    assert.equal(timer.state().mode, "off");
    for (let i = 0; i < 5; i++) {
      clock.advance(MIN);
      timer.tick();
      timer.update(playing("b|y", 199_900));
    }
    assert.equal(fired.length, 1, "never fires again");
  });
}

test("skipping to another song keeps a minutes timer running", () => {
  const { clock, timer, fired } = makeTimer();
  timer.update(playing("a|x"));
  timer.set("15");
  clock.advance(5 * MIN);
  timer.update(playing("b|y", 0));
  timer.update(playing("b|y", 199_500));
  timer.tick();
  assert.equal(fired.length, 0);
  assert.equal(timer.state().mode, "minutes");
  assert.equal(timer.state().remainingMs, 10 * MIN);
});

test("re-arming: set again restarts the countdown; set after firing works", () => {
  const { clock, timer, fired } = makeTimer();
  timer.set(30);
  walk(clock, 20 * MIN, () => timer.tick());
  timer.set(15);
  assert.equal(timer.state().remainingMs, 15 * MIN);
  walk(clock, 14 * MIN, () => timer.tick());
  assert.equal(fired.length, 0, "the old 30 min deadline is gone");
  walk(clock, MIN, () => timer.tick());
  assert.equal(fired.length, 1);
  timer.set(45);
  walk(clock, 45 * MIN, () => timer.tick());
  assert.equal(fired.length, 2);
  assert.equal(fired[1].reason, "timer");
  assert.equal(timer.state().mode, "off");
});

test("cancel stops the timer; invalid set leaves it untouched", () => {
  const { clock, timer, fired, changes } = makeTimer();
  timer.set(15);
  assert.equal(timer.set("90"), false);
  assert.equal(timer.set(NaN), false);
  assert.equal(timer.state().minutes, 15);
  assert.equal(timer.cancel(), true);
  assert.equal(timer.cancel(), false);
  clock.advance(20 * MIN);
  timer.tick();
  assert.equal(fired.length, 0);
  assert.deepEqual(changes.map((c) => c.mode), ["minutes", "off"]);
  assert.equal(timer.set("off"), true);
});

test("a manual play / pause cancels a running timer (not after it fired)", () => {
  const { clock, timer, fired } = makeTimer();
  timer.update(playing("a|x"));
  timer.set(30);
  assert.equal(timer.userPlayPause(), true);
  assert.equal(timer.state().mode, "off");
  timer.set(15);
  walk(clock, 15 * MIN, () => timer.tick());
  assert.equal(fired.length, 1);
  assert.equal(timer.userPlayPause(), false, "the timer's own pause is not a user cancel");
});

test("wall clock moving back keeps the time left", () => {
  const { clock, timer, fired } = makeTimer();
  timer.set(30);
  clock.advance(10 * MIN);
  timer.tick();
  clock.advance(-2 * 60 * MIN); // clock corrected two hours back
  assert.equal(timer.state().remainingMs, 20 * MIN);
  walk(clock, 20 * MIN - 1, () => timer.tick());
  assert.equal(fired.length, 0);
  clock.advance(1);
  timer.tick();
  assert.equal(fired.length, 1);
  assert.equal(fired[0].reason, "timer");
});

test("system sleep: a deadline passed while asleep ends the timer as missed (once)", () => {
  const { clock, timer, fired } = makeTimer();
  timer.update(playing("a|x"));
  timer.set(30);
  clock.advance(10 * MIN);
  timer.tick();
  clock.advance(8 * 60 * MIN); // lid closed overnight
  const info = timer.tick();
  assert.equal(info.reason, "missed");
  assert.equal(fired.length, 1);
  clock.advance(MIN);
  timer.tick();
  assert.equal(fired.length, 1);
});

test("system sleep: reading state() right after waking still reports missed on the next tick", () => {
  const { clock, timer, fired } = makeTimer();
  timer.set(15);
  clock.advance(3 * 60 * MIN);
  assert.equal(timer.state().remainingMs, 0);
  timer.tick();
  assert.equal(fired[0].reason, "missed");
});

test("system sleep that ends before the deadline: the timer keeps running on wall time", () => {
  const { clock, timer, fired } = makeTimer();
  timer.set(60);
  clock.advance(5 * MIN);
  timer.tick();
  clock.advance(30 * MIN); // asleep for 30 min
  timer.tick();
  assert.equal(fired.length, 0);
  assert.equal(timer.state().remainingMs, 25 * MIN);
  walk(clock, 25 * MIN, () => timer.tick());
  assert.equal(fired.length, 1);
  assert.equal(fired[0].reason, "timer");
});

test("a hostile clock (NaN) never fires or breaks the countdown", () => {
  let t = 1000;
  const fired = [];
  const timer = S.createSleepTimer({ now: () => t, onFire: (i) => fired.push(i) });
  timer.set(15);
  t = NaN;
  timer.tick();
  assert.equal(timer.state().remainingMs, 15 * MIN);
  t = 1000 + 15 * MIN;
  timer.tick();
  assert.equal(fired.length, 1);
});

// ---------- end of song ----------

test("end of song: fires when the track changes", () => {
  const { timer, fired } = makeTimer();
  timer.update(playing("a|x", 50_000));
  timer.set("end-of-song");
  assert.equal(timer.state().waiting, false);
  assert.equal(timer.state().remainingMs, 150_000);
  timer.update(playing("a|x", 60_000));
  assert.equal(fired.length, 0);
  const info = timer.update(playing("b|y", 1000));
  assert.equal(info.reason, "track-change");
  assert.equal(fired.length, 1);
  timer.update(playing("c|z", 1000));
  assert.equal(fired.length, 1, "fires once");
});

test("end of song: a song chosen in Search & Play takes over instead of being paused", () => {
  const { clock, timer, fired } = makeTimer();
  timer.update(playing("a|x", 50_000));
  timer.set("end-of-song");
  assert.equal(timer.trackChosen(), true);
  clock.advance(3000);
  timer.update(playing("b|y", 500)); // the chosen song starts
  assert.equal(fired.length, 0, "the chosen song is not paused");
  assert.equal(timer.state().remainingMs, 199_500, "now counts down the chosen song");
  const info = timer.update(playing("c|z", 1000)); // the song after it
  assert.equal(info.reason, "track-change");
  assert.equal(fired.length, 1);
});

test("end of song: the Search & Play hand-over expires; minutes timers ignore it", () => {
  const { clock, timer, fired } = makeTimer();
  timer.update(playing("a|x", 50_000));
  timer.set("end-of-song");
  timer.trackChosen();
  clock.advance(60_000); // the chosen song never started (e.g. play failed)
  timer.update(playing("b|y", 500));
  assert.equal(fired.length, 1, "a later natural track change still fires");
  const m = makeTimer();
  m.timer.set(15);
  assert.equal(m.timer.trackChosen(), false);
  assert.equal(m.timer.state().mode, "minutes");
});

test("end of song: fires within about 1 s of the end by progress", () => {
  const { timer, fired } = makeTimer();
  timer.update(playing("a|x", 190_000));
  timer.set("end-of-song");
  timer.update(playing("a|x", 198_900));
  assert.equal(fired.length, 0);
  const info = timer.update(playing("a|x", 199_000));
  assert.equal(info.reason, "song-end");
  assert.equal(info.playing, true);
  assert.equal(timer.state().mode, "off");
});

test("end of song: a paused song waits (no fire at a paused end), then fires once it plays to the end", () => {
  const { timer, fired } = makeTimer();
  timer.update(playing("a|x", 100_000));
  timer.set("end-of-song");
  timer.update(paused("a|x", 199_500));
  assert.equal(fired.length, 0);
  timer.update(playing("a|x", 199_600));
  assert.equal(fired[0].reason, "song-end");
});

test("end of song with nothing playing waits for the next song, then for its end", () => {
  const { timer, fired } = makeTimer();
  timer.update({ trackKey: null, playing: false });
  timer.set("end-of-song");
  assert.equal(timer.state().waiting, true);
  assert.equal(timer.isRunning(), false);
  assert.equal(timer.userPlayPause(), false, "pressing Play does not cancel a waiting timer");
  assert.equal(timer.state().mode, "end-of-song");
  timer.update(paused("a|x"));
  timer.update(playing("b|y", 0));
  assert.equal(fired.length, 0, "the first song to play is the one it waits for");
  assert.equal(timer.state().waiting, false);
  timer.update(playing("b|y", 120_000));
  assert.equal(fired.length, 0);
  timer.update(playing("c|z", 0));
  assert.equal(fired[0].reason, "track-change");
});

test("end of song: sources without a duration fire on the track change only", () => {
  const { timer, fired } = makeTimer();
  timer.update(playing("a|x", 500_000, 0));
  timer.set("end-of-song");
  timer.update(playing("a|x", 900_000, 0));
  assert.equal(fired.length, 0);
  timer.update(playing("b|y", 0, 0));
  assert.equal(fired.length, 1);
});

test("end of song: a manual play / pause cancels it once running; re-arm works", () => {
  const { timer, fired } = makeTimer();
  timer.update(playing("a|x"));
  timer.set("end-of-song");
  assert.equal(timer.userPlayPause(), true);
  timer.update(playing("b|y"));
  assert.equal(fired.length, 0);
  timer.set("end-of-song");
  timer.update(playing("b|y", 199_500));
  assert.equal(fired.length, 1);
});

test("no pause when already paused: the fire reports playing false", () => {
  const { clock, timer, fired } = makeTimer();
  timer.update(paused("a|x"));
  timer.set(15);
  walk(clock, 15 * MIN, () => timer.tick());
  assert.equal(fired[0].playing, false);
  assert.equal(fired[0].reason, "timer");
});

// ---------- controller: pause, fade, cancel, reports ----------

function makeController(opts = {}) {
  const clock = fakeClock();
  const log = { pause: 0, toasts: [], dim: [], reports: [], fires: [] };
  let pb = opts.playback || playing("a|x");
  const c = S.createController({
    now: clock.now,
    getPlayback: () => pb,
    refreshPlayback: async () => (opts.fresh ? opts.fresh() : pb),
    pause: async () => {
      log.pause++;
      if (opts.pauseFails) return false;
      pb = { ...pb, playing: false };
      return true;
    },
    toast: (t) => log.toasts.push(t),
    setDimmed: (on) => log.dim.push(on),
    report: (r) => log.reports.push(r),
    onFire: opts.onFire === null ? undefined : (info, done) => {
      log.fires.push({ info, done });
      if (opts.onFireThrows) throw new Error("listener broke");
    }
  });
  return { c, clock, log, setPlayback: (p) => { pb = p; } };
}

test("controller: onFire hears each fire once, with a promise of how it ended (4.3 karaoke)", async () => {
  const { c, clock, log } = makeController();
  c.step();
  c.set(15);
  walk(clock, 15 * MIN, () => c.step());
  assert.equal(log.fires.length, 1);
  assert.equal(log.fires[0].info.reason, "timer");
  assert.equal(await log.fires[0].done, "paused");
  const idle = makeController({ playback: paused("a|x") });
  idle.c.step();
  idle.c.set(15);
  walk(idle.clock, 15 * MIN, () => idle.c.step());
  assert.equal(await idle.log.fires[0].done, "idle");
  const failing = makeController({ pauseFails: true });
  failing.c.step();
  failing.c.set(15);
  walk(failing.clock, 15 * MIN, () => failing.c.step());
  assert.equal(await failing.log.fires[0].done, "failed");
});

test("controller: a throwing onFire listener doesn't stop the pause, or an optional one missing", async () => {
  const broken = makeController({ onFireThrows: true });
  broken.c.step();
  broken.c.set(15);
  walk(broken.clock, 15 * MIN, () => broken.c.step());
  assert.equal(await broken.c.lastFire(), "paused");
  assert.equal(broken.log.pause, 1);
  const none = makeController({ onFire: null });
  none.c.step();
  none.c.set(15);
  walk(none.clock, 15 * MIN, () => none.c.step());
  assert.equal(await none.c.lastFire(), "paused");
});

test("controller: when it fires it pauses a playing service once, dims, and toasts", async () => {
  const { c, clock, log } = makeController();
  c.step();
  c.set(15);
  walk(clock, 15 * MIN, () => c.step());
  assert.equal(await c.lastFire(), "paused");
  assert.equal(log.pause, 1);
  assert.deepEqual(log.dim, [true]);
  assert.equal(log.toasts.at(-1), "Sleep timer: paused");
  c.step();
  clock.advance(MIN);
  c.step();
  assert.equal(log.pause, 1, "fires once");
  assert.equal(c.isDimmed(), true);
});

test("controller: nothing playing (fresh read) means no pause command", async () => {
  const { c, clock, log } = makeController({ playback: paused("a|x") });
  c.step();
  c.set(30);
  walk(clock, 30 * MIN, () => c.step());
  assert.equal(await c.lastFire(), "idle");
  assert.equal(log.pause, 0);
  assert.equal(log.toasts.at(-1), "Sleep timer ended");
  assert.deepEqual(log.dim, [true]);
});

test("controller: a stale 'playing' snapshot is checked again before pausing", async () => {
  const { c, clock, log } = makeController({ fresh: () => paused("a|x") });
  c.step();
  c.set(15);
  walk(clock, 15 * MIN, () => c.step());
  await c.lastFire();
  assert.equal(log.pause, 0);
});

test("controller: a refused pause is reported, the lights still dim", async () => {
  const { c, clock, log } = makeController({ pauseFails: true });
  c.step();
  c.set(15);
  walk(clock, 15 * MIN, () => c.step());
  assert.equal(await c.lastFire(), "failed");
  assert.equal(log.toasts.at(-1), "Sleep timer: the player didn't pause");
  assert.deepEqual(log.dim, [true]);
});

test("controller: missed while asleep: no pause, no dim", async () => {
  const { c, clock, log } = makeController();
  c.step();
  c.set(15);
  clock.advance(10 * 60 * MIN);
  c.step();
  assert.equal(await c.lastFire(), "missed");
  assert.equal(log.pause, 0);
  assert.deepEqual(log.dim, []);
});

test("controller: interaction or playback restarting brings the lights back", async () => {
  const { c, clock, log, setPlayback } = makeController();
  c.step();
  c.set(15);
  walk(clock, 15 * MIN, () => c.step());
  await c.lastFire();
  c.step(); // sees the pause
  setPlayback(playing("a|x")); // a poll from before the pause still says playing
  clock.advance(1000);
  c.step();
  assert.equal(c.isDimmed(), true, "grace period");
  clock.advance(5000);
  c.step();
  assert.equal(c.isDimmed(), false);
  assert.deepEqual(log.dim, [true, false]);

  // interaction
  c.set(15);
  setPlayback(playing("a|x"));
  walk(clock, 15 * MIN, () => c.step());
  await c.lastFire();
  assert.equal(c.isDimmed(), true);
  c.interact();
  assert.equal(c.isDimmed(), false);
});

test("controller: cancel / interaction during the pause request drops the fade", async () => {
  const clock = fakeClock();
  let release;
  const dims = [];
  const c = S.createController({
    now: clock.now,
    getPlayback: () => playing("a|x"),
    refreshPlayback: async () => playing("a|x"),
    pause: () => new Promise((r) => { release = r; }),
    setDimmed: (on) => dims.push(on),
    toast: () => {}
  });
  c.step();
  c.set(15);
  walk(clock, 15 * MIN, () => c.step());
  await new Promise((r) => setImmediate(r));
  c.set("30"); // the user re-arms while the pause is on its way
  release(true);
  assert.equal(await c.lastFire(), "paused");
  assert.deepEqual(dims, [], "no dim after the user came back");
  assert.equal(c.state().mode, "minutes");
});

test("controller: pressing play / pause while the timer checks the player sends no pause", async () => {
  const clock = fakeClock();
  let release;
  let pauses = 0;
  const c = S.createController({
    now: clock.now,
    getPlayback: () => playing("a|x"),
    refreshPlayback: () => new Promise((r) => { release = r; }),
    pause: async () => { pauses++; return true; },
    toast: () => {}
  });
  c.step();
  c.set(15);
  walk(clock, 15 * MIN, () => c.step());
  c.userPlayPause(); // the user's own toggle got there first
  release(playing("a|x"));
  assert.equal(await c.lastFire(), "cancelled");
  assert.equal(pauses, 0);
});

test("controller: a manual play / pause cancels with a toast and wakes the lights", () => {
  const { c, log } = makeController();
  c.step();
  c.set(45);
  assert.equal(c.userPlayPause(), true);
  assert.equal(c.state().mode, "off");
  assert.equal(log.toasts.at(-1), "Sleep timer cancelled");
  assert.equal(c.userPlayPause(), false);
});

test("controller: tray commands are validated and always answered", async () => {
  const { c, log } = makeController();
  assert.equal(await c.command("bogus"), false);
  assert.equal(await c.command(30), false);
  assert.equal(await c.command({ toString: () => "30" }), false);
  assert.equal(c.state().mode, "off");
  const before = log.reports.length;
  assert.equal(await c.command("off"), true);
  assert.equal(log.reports.length, before + 1, "re-reported so the tray radio resyncs");
  assert.equal(await c.command("30"), true);
  assert.deepEqual(log.reports.at(-1), { mode: "minutes", minutes: 30, remainingMs: 30 * MIN });
  assert.equal(log.toasts.at(-1), "Sleep timer: 30 minutes");
  assert.equal(await c.command("tick"), true);
  assert.equal(c.state().mode, "minutes");
});

test("controller: reports to the tray about once a minute, not every step", () => {
  const { c, clock, log } = makeController();
  c.set(15);
  const start = log.reports.length;
  for (let i = 0; i < 120; i++) { clock.advance(500); c.step(); } // 60 s
  const sent = log.reports.length - start;
  assert.ok(sent >= 1 && sent <= 2, `sent ${sent}`);
  assert.equal(log.reports.at(-1).minutes, 15);
});

// ---------- text ----------

test("tray entries: radio state and minutes left in the label", () => {
  const e = S.trayEntries({ mode: "minutes", minutes: 30, remainingMs: 12 * MIN + 1 });
  assert.deepEqual(e.map((x) => x.value), ["off", "15", "30", "45", "60", "end-of-song"]);
  assert.deepEqual(e.filter((x) => x.checked).map((x) => x.label), ["30 minutes (13 min left)"]);
  assert.equal(S.trayEntries({ mode: "off" }).find((x) => x.checked).value, "off");
  assert.equal(S.trayEntries({ mode: "end-of-song", waiting: true }).find((x) => x.checked).label, "End of this song (waiting for music)");
  assert.equal(S.trayEntries({ mode: "hack" }).find((x) => x.checked).value, "off");
});

test("badge / status text", () => {
  assert.equal(S.badgeText({ mode: "minutes", minutes: 30, remainingMs: 29 * MIN + 1 }), "30 min");
  assert.equal(S.badgeText({ mode: "minutes", minutes: 15, remainingMs: 42_000 }), "0:42");
  assert.equal(S.badgeText({ mode: "end-of-song", waiting: false }), "End of song");
  assert.equal(S.badgeText({ mode: "off" }), "");
  assert.equal(S.statusText({ mode: "minutes", remainingMs: 754_200 }), "12:35");
  assert.equal(S.statusText({ mode: "off" }), "OFF");
  assert.equal(S.formatClock(60 * MIN), "60:00");
});
