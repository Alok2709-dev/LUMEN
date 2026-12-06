// F1 (stale lyric after a song change) + F2 (swipe direction vs macOS natural scrolling)
// Real index.html + mocked bridge in Chromium. usage: node test-stale-swipe.js [repo]
const { chromium } = require("playwright");
const path = require("path");
const fs = require("fs");
const repo = process.argv[2] || "/home/user/lumen/.claude/worktrees/wf_e0063c64-655-1";
const out = path.join(__dirname, "out-stale");
fs.mkdirSync(out, { recursive: true });
const mockSrc = fs.readFileSync(path.join(__dirname, "e2e", "mock.js"), "utf8");

const LYRICS = {
  A: ["[00:00.00] Stars are falling over silver streets", "[00:03.00] We trace the night in borrowed light", "[00:06.00] Every heartbeat draws another line"].join("\n"),
  B: ["[00:00.00] Bravo first line", "[00:03.00] Bravo second line"].join("\n"),
  C: ["[00:00.00] Charlie opens the door", "[00:03.00] Charlie closes it"].join("\n")
};
const A_LINES = LYRICS.A.split("\n").map((l) => l.replace(/^\[[^\]]+\]\s*/, ""));
const NOTCH = { platform: "darwin", hasNotch: true, notchWidth: 200, notchHeight: 37, notchX: 656, menuBarHeight: 37, measured: true };
const WIN = { platform: "win32", hasNotch: false, notchWidth: 200, menuBarHeight: 0 };
const SONG_A = { track: "Silver Streets", artist: "Alpha", album: "X", progressMs: 7000, durationMs: 200000, playing: true, image: "art.svg", device: "Spotify" };

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail !== undefined ? "  — " + JSON.stringify(detail) : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// lyricPlan: { Bravo: { delay, lyrics|null }, ... } keyed by a word of the track name
async function open(browser, { info = NOTCH, media = SONG_A, lyricPlan = {}, mode = "pill", extra = "", settle = 2200 } = {}) {
  const context = await browser.newContext({ viewport: { width: 480, height: 240 }, deviceScaleFactor: 1, bypassCSP: true });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
  await page.route("https://lrclib.net/**", async (r) => {
    const u = decodeURIComponent(r.request().url());
    const key = Object.keys(lyricPlan).find((k) => u.includes(k));
    const plan = key ? lyricPlan[key] : { delay: 0, lyrics: LYRICS.A };
    if (plan.delay) await sleep(plan.delay);
    if (!plan.lyrics) return r.fulfill({ status: 404, contentType: "application/json", body: "{}" }).catch(() => {});
    const item = { syncedLyrics: plan.lyrics, plainLyrics: "", duration: 200 };
    const body = /\/api\/search/.test(u) ? [item] : item;
    return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) }).catch(() => {});
  });
  await page.route("https://fonts.googleapis.com/**", (r) => r.fulfill({ status: 200, contentType: "text/css", body: "" }));
  const mediaJs = media ? `window.__lumenMock.media = ${JSON.stringify(media)};` : "";
  await page.addInitScript({ content: mockSrc + `\nwindow.__lumenMock.displayInfo = ${JSON.stringify(info)}; ${mediaJs} ${extra}` });
  await page.goto("file://" + path.join(repo, "src", "index.html"));
  await page.waitForTimeout(settle);
  await page.mouse.move(478, 238);
  if (mode === "pill") {
    await page.evaluate(() => switchMode("pill"));
    await sleep(1300);
  }
  return { page, context, errors };
}

const snap = (page) => page.evaluate(() => {
  const root = document.getElementById("dynamicPill");
  return {
    title: document.querySelector(".dp-title").textContent,
    lyric: dynamicPill._lyric,
    shown: [...document.querySelectorAll(".dp-lyric-compact .dp-line:not(.is-out) .dp-txt")].map((e) => e.textContent).join(" | "),
    cls: root.className.replace("dynamic-pill ", ""),
    h: Math.round(root.getBoundingClientRect().height)
  };
});

// Records every pill lyric text visible while the title is `title` (all frames, via rAF)
const startWatch = (page, title) => page.evaluate((t) => {
  window.__seen = [];
  window.__hasLyricOff = 0;
  const tick = () => {
    if (!window.__watching) return;
    if (document.querySelector(".dp-title").textContent === t) {
      const txt = [...document.querySelectorAll(".dp-lyric-compact .dp-line:not(.is-out) .dp-txt")].map((e) => e.textContent).join(" | ");
      if (!window.__seen.includes(txt)) window.__seen.push(txt);
    }
    requestAnimationFrame(tick);
  };
  window.__watching = true;
  requestAnimationFrame(tick);
}, title);
const stopWatch = (page) => page.evaluate(() => { window.__watching = false; return window.__seen.slice(); });
const hasA = (texts) => texts.some((t) => A_LINES.some((a) => t.includes(a)));
const setMedia = (page, patch) => page.evaluate((p) => { window.__lumenMock.media = { ...window.__lumenMock.media, ...p }; }, patch);
const waitTitle = (page, t) => page.waitForFunction((x) => document.querySelector(".dp-title").textContent === x, t, { timeout: 6000 });

(async () => {
  const browser = await chromium.launch();

  // ---------- S1: the reviewer's scenario: notch, A on a later line, B's lyrics take 4 s ----------
  {
    const { page, context, errors } = await open(browser, { lyricPlan: { Bravo: { delay: 4000, lyrics: LYRICS.B } } });
    const before = await snap(page);
    check("S1.0 song A shows its lyric in the island", before.lyric === A_LINES[2] && /has-lyric/.test(before.cls), before);
    await startWatch(page, "Bravo Song");
    await setMedia(page, { track: "Bravo Song", artist: "Second Artist", progressMs: 500 });
    await waitTitle(page, "Bravo Song");
    await sleep(100);
    const s100 = await snap(page);
    check("S1.1 t+100ms: old lyric gone, the new song's placeholder shows", s100.lyric === "" && s100.shown === "Bravo Song — Second Artist" && !/has-lyric/.test(s100.cls), s100);
    check("S1.2 t+100ms: the song announcement still runs", /is-announcing/.test(s100.cls), s100.cls);
    await sleep(3100);
    const s3200 = await snap(page);
    check("S1.3 after the announcement: slim island (notch height), still no old lyric", s3200.lyric === "" && !/has-lyric|is-announcing/.test(s3200.cls) && s3200.h === 37, s3200);
    await page.screenshot({ path: path.join(out, "S1-loading.png") });
    await page.waitForFunction(() => /Bravo/.test(dynamicPill._lyric), null, { timeout: 5000 }).catch(() => {});
    await sleep(700);
    const sB = await snap(page);
    check("S1.4 B's lyrics arrive: B's line in the lyric row", /^Bravo (first|second) line$/.test(sB.lyric) && /has-lyric/.test(sB.cls) && sB.h === 63, sB);
    await page.screenshot({ path: path.join(out, "S1-loaded.png") });
    const seen = await stopWatch(page);
    check("S1.5 no frame ever showed one of A's lines under B's title", !hasA(seen), seen);
    check("S1.6 no page errors", errors.length === 0, errors);
    await context.close();
  }

  // ---------- S2: A still on its first line (the engine picks no new line) ----------
  {
    const { page, context } = await open(browser, { media: { ...SONG_A, progressMs: 1000 }, lyricPlan: { Bravo: { delay: 3000, lyrics: LYRICS.B } } });
    const before = await snap(page);
    check("S2.0 A on line 0", before.lyric === A_LINES[0], before);
    await startWatch(page, "Bravo Song");
    await setMedia(page, { track: "Bravo Song", artist: "Second Artist", progressMs: 300 });
    await waitTitle(page, "Bravo Song");
    await sleep(60);
    const s = await snap(page);
    check("S2.1 same line index (0 -> 0): the old line is still cleared at once", s.lyric === "" && !/has-lyric/.test(s.cls), s);
    await page.waitForFunction(() => /Bravo/.test(dynamicPill._lyric), null, { timeout: 5000 }).catch(() => {});
    const seen = await stopWatch(page);
    check("S2.2 never A's line under B's title; B's line arrives", !hasA(seen) && /Bravo/.test((await snap(page)).lyric), seen);
    await context.close();
  }

  // ---------- S3: Windows capsule: placeholder instead of the old song's line ----------
  {
    const { page, context } = await open(browser, { info: WIN, lyricPlan: { Bravo: { delay: 3000, lyrics: LYRICS.B } } });
    await startWatch(page, "Bravo Song");
    await setMedia(page, { track: "Bravo Song", artist: "Second Artist", progressMs: 500 });
    await waitTitle(page, "Bravo Song");
    await sleep(400);
    const s = await snap(page);
    check("S3.1 capsule: no announcement, placeholder while B's lyrics load", !/is-announcing|has-notch/.test(s.cls) && s.lyric === "" && s.shown === "Bravo Song — Second Artist", s);
    await page.screenshot({ path: path.join(out, "S3-capsule-loading.png") });
    await page.waitForFunction(() => /Bravo/.test(dynamicPill._lyric), null, { timeout: 5000 }).catch(() => {});
    await sleep(500);
    const seen = await stopWatch(page);
    const s2 = await snap(page);
    check("S3.2 capsule: B's line once loaded, never A's", !hasA(seen) && /Bravo/.test(s2.shown), { seen, s2 });
    await page.screenshot({ path: path.join(out, "S3-capsule-loaded.png") });
    await context.close();
  }

  // ---------- S4: song changed while in desktop mode, pill entered before B's lyrics arrive ----------
  {
    const { page, context } = await open(browser, { mode: "desktop", lyricPlan: { Bravo: { delay: 4000, lyrics: LYRICS.B } } });
    await setMedia(page, { track: "Bravo Song", artist: "Second Artist", progressMs: 500 });
    await page.waitForFunction(() => document.getElementById("trackTitle").textContent === "Bravo Song", null, { timeout: 6000 });
    await sleep(300);
    await page.evaluate(() => switchMode("pill"));
    await sleep(800);
    const s = await snap(page);
    check("S4.1 entering the pill while B's lyrics load: no old line, slim island, no announcement", s.lyric === "" && !/has-lyric|is-announcing/.test(s.cls) && s.title === "Bravo Song", s);
    await page.waitForFunction(() => /Bravo/.test(dynamicPill._lyric), null, { timeout: 6000 }).catch(() => {});
    check("S4.2 then B's line", /Bravo/.test((await snap(page)).lyric));
    await context.close();
  }

  // ---------- S5: B has no lyrics at all: title fallback, slim island ----------
  {
    const { page, context } = await open(browser, { lyricPlan: { Bravo: { delay: 1500, lyrics: null } } });
    await startWatch(page, "Bravo Song");
    await setMedia(page, { track: "Bravo Song", artist: "Second Artist", progressMs: 500 });
    await waitTitle(page, "Bravo Song");
    await page.waitForFunction(() => /INSTRUMENTAL/.test(document.getElementById("lyricsSourceLabel").textContent), null, { timeout: 8000 }).catch(() => {});
    await sleep(3200);
    const s = await snap(page);
    const seen = await stopWatch(page);
    check("S5.1 no lyrics for B: title fallback keeps the island slim, never A's line", s.lyric === "Bravo Song" && !/has-lyric/.test(s.cls) && s.h === 37 && !hasA(seen), { s, seen });
    await context.close();
  }

  // ---------- S6: only the artist label changes (artist-less source switches app): line kept ----------
  {
    const { page, context } = await open(browser, { media: { ...SONG_A, artist: "", device: "Chrome" } });
    const before = await snap(page);
    check("S6.0 artist-less source shows A's lyric", A_LINES.includes(before.lyric), before);
    const calls = await page.evaluate(async () => {
      const log = [];
      const orig = dynamicPill.setLyric.bind(dynamicPill);
      dynamicPill.setLyric = (t, m) => { log.push([t, m]); return orig(t, m); };
      window.__lumenMock.media = { ...window.__lumenMock.media, device: "Edge" };
      await new Promise((r) => setTimeout(r, 2600));
      dynamicPill.setLyric = orig;
      return log;
    });
    const s = await snap(page);
    check("S6.1 same song, artist label 'Chrome' -> 'Edge': no refetch, lyric line kept", s.title === "Silver Streets" && A_LINES.includes(s.lyric) && /has-lyric/.test(s.cls) && !calls.some((c) => c[1] && c[1].stale), { s, calls: calls.length });
    await context.close();
  }

  // ---------- S7: demo track change: the new demo lyrics replace the old ones without a flash ----------
  {
    const { page, context } = await open(browser, { media: null });
    const st = await page.evaluate(async () => {
      const root = document.getElementById("dynamicPill");
      const log = [];
      let lostLyricRow = 0;
      const mo = new MutationObserver(() => { if (!root.classList.contains("has-lyric")) lostLyricRow++; });
      mo.observe(root, { attributes: true, attributeFilter: ["class"] });
      const orig = dynamicPill.setLyric.bind(dynamicPill);
      dynamicPill.setLyric = (t, m) => { log.push([t, !!(m && m.stale)]); return orig(t, m); };
      const t0 = document.querySelector(".dp-title").textContent;
      controls.nextTrack();
      await new Promise((r) => setTimeout(r, 800));
      mo.disconnect();
      dynamicPill.setLyric = orig;
      return { demo: demoMode, t0, t1: document.querySelector(".dp-title").textContent, log, lostLyricRow, cls: root.className };
    });
    check("S7.1 demo next track: title changed, the new demo line arrives, no stale clear, island never lost its lyric row",
      st.demo && st.t0 !== st.t1 && st.log.length >= 1 && st.log.every((c) => c[0] && !c[1]) && st.lostLyricRow === 0 && /has-lyric/.test(st.cls), st);
    await context.close();
  }

  // ---------- S8: fast lyrics (150 ms) and a rapid A -> B -> C change ----------
  {
    const { page, context } = await open(browser, { lyricPlan: { Bravo: { delay: 2500, lyrics: LYRICS.B }, Charlie: { delay: 1200, lyrics: LYRICS.C } } });
    await startWatch(page, "Charlie Song");
    await setMedia(page, { track: "Bravo Song", artist: "Second Artist", progressMs: 500 });
    await waitTitle(page, "Bravo Song");
    await setMedia(page, { track: "Charlie Song", artist: "Third Artist", progressMs: 200 });
    await waitTitle(page, "Charlie Song");
    await sleep(200);
    const s = await snap(page);
    check("S8.1 A -> B -> C before B's lyrics arrived: placeholder for C", s.lyric === "" && s.shown === "Charlie Song — Third Artist", s);
    await page.waitForFunction(() => /Charlie/.test(dynamicPill._lyric), null, { timeout: 5000 }).catch(() => {});
    await sleep(2500); // B's late answer must be ignored
    const s2 = await snap(page);
    const seen = await stopWatch(page);
    check("S8.2 C's lyrics win, B's late answer and A's lines never show under C", /Charlie/.test(s2.lyric) && !hasA(seen) && !seen.some((t) => /Bravo/.test(t) && !/Charlie/.test(t) && t !== ""), { s2, seen });
    await context.close();
  }
  {
    const { page, context } = await open(browser, { lyricPlan: { Bravo: { delay: 150, lyrics: LYRICS.B } } });
    await setMedia(page, { track: "Bravo Song", artist: "Second Artist", progressMs: 3500 });
    await waitTitle(page, "Bravo Song");
    await sleep(600);
    const s = await snap(page);
    check("S8.3 fast lyrics: B's line right away (not stuck as stale)", s.lyric === "Bravo second line", s);
    await context.close();
  }

  // ---------- S9/S10: Spotify and Apple Music pollers take the same path ----------
  for (const svc of [
    { id: "S9 Spotify", service: "spotify", fn: "currentSpotify" },
    { id: "S10 Apple Music", service: "apple-music", fn: "currentAppleMusic" }
  ]) {
    const extra = `window.__lumenMock.settings.musicService = "${svc.service}"; window.__lumenMock.settings.connected = true;
      window.__svcTrack = { connected: true, track: "Silver Streets", artist: "Alpha", album: "X", progressMs: 7000, durationMs: 200000, playing: true, image: "art.svg" };
      window.lumen.${svc.fn} = async () => ({ ...window.__svcTrack, progressMs: window.__svcTrack.progressMs });`;
    const { page, context, errors } = await open(browser, { media: null, extra, settle: 4200, lyricPlan: { Bravo: { delay: 4000, lyrics: LYRICS.B } } });
    const before = await snap(page);
    check(`${svc.id}.0 song A with its lyric`, before.title === "Silver Streets" && A_LINES.includes(before.lyric), before);
    await startWatch(page, "Bravo Song");
    await page.evaluate(() => { window.__svcTrack = { ...window.__svcTrack, track: "Bravo Song", artist: "Second Artist", progressMs: 500 }; });
    await page.waitForFunction(() => document.querySelector(".dp-title").textContent === "Bravo Song", null, { timeout: 8000 });
    await sleep(150);
    const s = await snap(page);
    check(`${svc.id}.1 song change: placeholder, no old line`, s.lyric === "" && !/has-lyric/.test(s.cls), s);
    await page.waitForFunction(() => /Bravo/.test(dynamicPill._lyric), null, { timeout: 6000 }).catch(() => {});
    const seen = await stopWatch(page);
    check(`${svc.id}.2 B's line arrives, A's never shown under B`, /Bravo/.test((await snap(page)).lyric) && !hasA(seen) && errors.length === 0, { seen, errors });
    await context.close();
  }

  // ---------- W: swipe direction follows the fingers with natural scrolling on or off ----------
  const swipeRun = async (info, extraSetNotch) => {
    const { page, context } = await open(browser, { info });
    await page.evaluate((x) => {
      if (x) dynamicPill.setNotch(x);
      window.__swipes = [];
      dynamicPill.callbacks.onNext = () => window.__swipes.push("next");
      dynamicPill.callbacks.onPrev = () => window.__swipes.push("prev");
    }, extraSetNotch || null);
    await page.mouse.move(150, 15, { steps: 3 });
    await sleep(400);
    // positive deltaX = what Chromium reports for "scroll right"
    for (let i = 0; i < 4; i++) { await page.mouse.wheel(40, 0); await sleep(16); }
    await sleep(900);
    for (let i = 0; i < 4; i++) { await page.mouse.wheel(-40, 0); await sleep(16); }
    const res = await page.evaluate(() => ({ swipes: window.__swipes.slice(), natural: dynamicPill._naturalScroll }));
    await context.close();
    return res;
  };
  {
    const r = await swipeRun({ ...NOTCH, naturalScroll: true });
    check("W1 natural scrolling on: +deltaX (fingers left) = next, -deltaX = previous", r.natural === true && r.swipes.join() === "next,prev", r);
    const r2 = await swipeRun({ ...NOTCH, naturalScroll: false });
    check("W2 natural scrolling off (from display:info): +deltaX (fingers right) = previous, -deltaX = next", r2.natural === false && r2.swipes.join() === "prev,next", r2);
    const r3 = await swipeRun(NOTCH);
    check("W3 display info without the flag (older main): default natural, as before", r3.natural === true && r3.swipes.join() === "next,prev", r3);
    const r4 = await swipeRun({ ...NOTCH, naturalScroll: false }, { ...NOTCH, naturalScroll: true });
    check("W4 the flag is re-read on every setNotch (setting changed, same geometry)", r4.natural === true && r4.swipes.join() === "next,prev", r4);
  }

  await browser.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} stale-lyric / swipe checks passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
