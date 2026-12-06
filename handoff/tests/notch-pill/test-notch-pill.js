// Dynamic Pill notch island behaviour (Chromium + mocked bridge). usage: node test-notch-pill.js [repo]
const { chromium } = require("playwright");
const path = require("path");
const fs = require("fs");
const repo = process.argv[2] || "/home/user/lumen/.claude/worktrees/wf_e0063c64-655-1";
const out = path.join(__dirname, "out-behaviour");
fs.mkdirSync(out, { recursive: true });
const mockSrc = fs.readFileSync(path.join(__dirname, "e2e", "mock.js"), "utf8");
const SYNCED = ["[00:00.00] Stars are falling over silver streets", "[00:03.00] We trace the night in borrowed light", "[00:06.00] Every heartbeat draws another line"].join("\n");
const NOTCH = { platform: "darwin", hasNotch: true, notchWidth: 200, notchHeight: 37, notchX: 656, menuBarHeight: 37, measured: true };
const WIN = { platform: "win32", hasNotch: false, notchWidth: 200, menuBarHeight: 0 };

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail !== undefined ? "  — " + JSON.stringify(detail) : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function open(browser, { info = NOTCH, reducedMotion = "no-preference", lyrics = SYNCED, media = true } = {}) {
  const context = await browser.newContext({ viewport: { width: 480, height: 240 }, deviceScaleFactor: 1, bypassCSP: true, reducedMotion });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/ERR_/.test(m.text())) errors.push(m.text()); });
  await page.route("https://lrclib.net/**", (r) => lyrics
    ? r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ syncedLyrics: lyrics, plainLyrics: "", duration: 200 }) })
    : r.fulfill({ status: 404, contentType: "application/json", body: "{}" }));
  await page.route("https://fonts.googleapis.com/**", (r) => r.fulfill({ status: 200, contentType: "text/css", body: "" }));
  const mediaJs = media ? `window.__lumenMock.media = { track: "Silver Streets", artist: "Test Artist", album: "Night Atlas", progressMs: 4500, durationMs: 200000, playing: true, image: "art.svg", device: "Spotify" };` : "";
  await page.addInitScript({ content: mockSrc + `\nwindow.__lumenMock.displayInfo = ${JSON.stringify(info)}; ${mediaJs}` });
  await page.goto("file://" + path.join(repo, "src", "index.html"));
  await page.waitForTimeout(2200);
  await page.mouse.move(478, 238);
  return { page, context, errors };
}
const ignoreCalls = (page) => page.evaluate(() => window.__lumenMock.calls.filter((c) => c[0] === "setIgnoreMouse").length);
const cls = (page) => page.evaluate(() => document.getElementById("dynamicPill").className);
const rect = (page) => page.evaluate(() => { const r = document.getElementById("dynamicPill").getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; });

(async () => {
  const browser = await chromium.launch();

  // ---------- A: entering the pill with a song already playing does not announce ----------
  {
    const { page, context, errors } = await open(browser);
    await page.evaluate(() => switchMode("pill"));
    await sleep(1200);
    let c = await cls(page);
    check("A1 notch layout + real lyric row on entering", /has-notch/.test(c) && /has-lyric/.test(c), c);
    check("A2 entering the pill with the current song does not announce", !/is-announcing/.test(c), c);
    const r = await rect(page);
    check("A3 island starts at y=0, notch+wings wide, notch+lyric row tall", r.y === 0 && Math.abs(r.w - (200 + 2 * 43)) < 0.6 && Math.abs(r.h - 63) < 0.6, r);

    // ---------- B: a real song change pops the island, visual only ----------
    const ign0 = await ignoreCalls(page);
    await page.evaluate(() => { window.__lumenMock.media = { ...window.__lumenMock.media, track: "Midnight Comets", artist: "Nova Lights", progressMs: 1000 }; });
    await page.waitForFunction(() => document.getElementById("dynamicPill").classList.contains("is-announcing"), null, { timeout: 4000 }).catch(() => {});
    const t0 = Date.now();
    c = await cls(page);
    check("B1 song change while visible announces", /is-announcing/.test(c), c);
    await sleep(700);
    const ann = await page.evaluate(() => ({ title: document.querySelector(".dp-title").textContent, artist: document.querySelector(".dp-artist").textContent, ctlVis: getComputedStyle(document.querySelector(".dp-controls")).visibility, infoOp: getComputedStyle(document.querySelector(".dp-info")).opacity, h: document.getElementById("dynamicPill").getBoundingClientRect().height }));
    check("B2 announcement shows the new song, no controls", ann.title === "Midnight Comets" && ann.artist === "Nova Lights" && ann.ctlVis === "hidden" && +ann.infoOp > 0.9, ann);
    await page.screenshot({ path: path.join(out, "B-announce.png") });
    check("B3 announcement never touches click-through (no setIgnoreMouse)", (await ignoreCalls(page)) === ign0, { before: ign0, after: await ignoreCalls(page) });
    const hoverCb = await page.evaluate(() => dynamicPill._hovering);
    check("B4 not hovering during the announcement", hoverCb === false);
    await page.waitForFunction(() => !document.getElementById("dynamicPill").classList.contains("is-announcing"), null, { timeout: 5000 }).catch(() => {});
    const dur = Date.now() - t0;
    check("B5 announcement ends after ~2.6 s", dur > 1700 && dur < 3600, dur);
    await sleep(700);
    c = await cls(page);
    check("B6 collapses back afterwards", !/is-expanded|is-announcing/.test(c), c);
    check("B7 still no setIgnoreMouse calls", (await ignoreCalls(page)) === ign0);
    check("B8 no page errors", errors.length === 0, errors);
    await context.close();
  }

  // ---------- C: resting pointer under the growing island: still click-through ----------
  {
    const { page, context } = await open(browser);
    await page.evaluate(() => switchMode("pill"));
    await sleep(1200);
    await page.mouse.move(240, 110); // empty, transparent area where the announcement will grow
    await sleep(300);
    const ign0 = await ignoreCalls(page);
    await page.evaluate(() => dynamicPill.announce(1500));
    await sleep(900);
    const st = await page.evaluate(() => ({ hovering: dynamicPill._hovering, expanded: dynamicPill._expanded, cls: document.getElementById("dynamicPill").className }));
    check("C1 resting pointer under the announcement: no hover, no IPC", !st.hovering && !st.expanded && (await ignoreCalls(page)) === ign0, st);
    // the user really moves: hover takes over and the island stays open after the announcement
    await page.mouse.move(250, 100, { steps: 4 });
    await sleep(300);
    const st2 = await page.evaluate(() => ({ hovering: dynamicPill._hovering, expanded: dynamicPill._expanded }));
    const calls = await page.evaluate(() => window.__lumenMock.calls.filter((c) => c[0] === "setIgnoreMouse").map((c) => c[1]));
    check("C2 real movement onto the announcement makes it clickable + expanded", st2.hovering && st2.expanded && calls[calls.length - 1] === false, { st2, calls });
    await sleep(1400);
    const st3 = await page.evaluate(() => ({ expanded: dynamicPill._expanded, cls: document.getElementById("dynamicPill").className }));
    check("C3 announcement ends while hovering: stays expanded", st3.expanded && !/is-announcing/.test(st3.cls) && /is-expanded/.test(st3.cls), st3);
    await page.mouse.move(478, 238);
    await sleep(900);
    check("C4 leaving collapses", !(await page.evaluate(() => dynamicPill._expanded)));
    // announce() API
    const api = await page.evaluate(() => {
      const a = dynamicPill.announce();
      const t = dynamicPill._announcing;
      dynamicPill.setVisible(false);
      const afterHide = dynamicPill._announcing;
      const b = dynamicPill.announce(1000);
      dynamicPill.setVisible(true);
      return { a, t, afterHide, b };
    });
    check("C5 announce() returns true, ends when hidden, refuses while hidden", api.a === true && api.t === true && api.afterHide === false && api.b === false, api);
    await context.close();
  }

  // ---------- D: first track / quiet / demo do not announce ----------
  {
    const { page, context } = await open(browser, { media: false });
    await page.evaluate(() => switchMode("pill"));
    await sleep(1000);
    const ign0 = await ignoreCalls(page);
    await page.evaluate(() => { window.__lumenMock.media = { track: "First Real Song", artist: "Someone", album: "X", progressMs: 1000, durationMs: 200000, playing: true, image: "art.svg", device: "Spotify" }; });
    await page.waitForFunction(() => document.querySelector(".dp-title").textContent === "First Real Song", null, { timeout: 6000 }).catch(() => {});
    await sleep(200);
    const c = await cls(page);
    check("D1 first real song after the demo does not announce", !/is-announcing/.test(c) && (await page.evaluate(() => document.querySelector(".dp-title").textContent)) === "First Real Song", c);
    await page.evaluate(() => { window.__lumenMock.media = { ...window.__lumenMock.media, track: "Second Real Song" }; });
    await page.waitForFunction(() => document.getElementById("dynamicPill").classList.contains("is-announcing"), null, { timeout: 6000 }).catch(() => {});
    check("D2 the next real song does announce", /is-announcing/.test(await cls(page)));
    const q = await page.evaluate(() => { dynamicPill._endAnnounce(); dynamicPill.setTrack({ title: "Quiet one", artist: "Q", quiet: true }); return dynamicPill._announcing; });
    check("D3 quiet setTrack does not announce", q === false);
    check("D4 announcements never called setIgnoreMouse", (await ignoreCalls(page)) === ign0);
    await context.close();
  }

  // ---------- E: no lyrics -> slim island; lyrics -> lyric row ----------
  {
    const { page, context } = await open(browser, { lyrics: null });
    await page.evaluate(() => switchMode("pill"));
    await sleep(1500);
    const st = await page.evaluate(() => ({ cls: document.getElementById("dynamicPill").className, h: document.getElementById("dynamicPill").getBoundingClientRect().height, label: document.getElementById("lyricsSourceLabel").textContent, toast: getComputedStyle(document.getElementById("appContainer")).getPropertyValue("--dp-toast-top") }));
    check("E1 song without lyrics: slim island exactly as tall as the notch", !/has-lyric/.test(st.cls) && Math.abs(st.h - 37) < 0.6, st);
    check("E2 toast anchored under the slim island", st.toast.trim() === "47px", st.toast);
    await page.screenshot({ path: path.join(out, "E-slim.png") });
    const st2 = await page.evaluate(async () => { dynamicPill.setLyric("A real line"); await new Promise((r) => setTimeout(r, 700)); return { cls: document.getElementById("dynamicPill").className, h: document.getElementById("dynamicPill").getBoundingClientRect().height }; });
    check("E3 a real lyric grows the lyric row", /has-lyric/.test(st2.cls) && Math.abs(st2.h - 63) < 0.6, st2);
    // the app marks the previous song's line as stale: it is not shown, the island turns slim
    // (the app-level flow with a real song change is covered by test-stale-swipe.js S1-S8)
    const st3 = await page.evaluate(() => { dynamicPill.setTrack({ title: "Another", artist: "B", quiet: true }); dynamicPill.setLyric("A real line", { stale: true }); return { lyric: dynamicPill._lyric, shown: document.querySelector(".dp-lyric-compact .dp-line:not(.is-out) .dp-txt").textContent, cls: document.getElementById("dynamicPill").className }; });
    check("E4 a stale line (previous song) is not shown: placeholder, slim island (notch)", st3.lyric === "" && st3.shown === "Another — B" && !/has-lyric/.test(st3.cls), st3);
    await context.close();
  }

  // ---------- F: swipe ----------
  {
    const { page, context } = await open(browser);
    await page.evaluate(() => switchMode("pill"));
    await sleep(1200);
    await page.evaluate(() => {
      window.__swipes = [];
      dynamicPill.callbacks.onNext = () => window.__swipes.push("next");
      dynamicPill.callbacks.onPrev = () => window.__swipes.push("prev");
    });
    await page.mouse.move(150, 15, { steps: 3 });
    await sleep(400);
    const wheel = (dx, dy) => page.mouse.wheel(dx, dy);
    // vertical scroll: nothing
    for (let i = 0; i < 6; i++) { await wheel(0, 60); await sleep(16); }
    // diagonal mostly-vertical: nothing
    for (let i = 0; i < 4; i++) { await wheel(30, 50); await sleep(16); }
    let s = await page.evaluate(() => window.__swipes.slice());
    check("F1 vertical / mostly-vertical scrolling does nothing", s.length === 0, s);
    await sleep(200);
    // too slow: 3 x 30 px spread over > 300 ms
    for (let i = 0; i < 3; i++) { await wheel(30, 0); await sleep(200); }
    s = await page.evaluate(() => window.__swipes.slice());
    check("F2 slow drift below the threshold does nothing", s.length === 0, s);
    await sleep(250);
    // swipe left (deltaX > 0) followed by a long momentum tail: exactly one "next"
    for (const d of [30, 40, 40, 35, 30, 26, 22, 19, 16, 14, 12, 10, 9, 8, 7, 6, 5, 4, 4, 3, 3, 2, 2, 2, 1, 1, 1, 1]) { await wheel(d, 0); await sleep(30); }
    s = await page.evaluate(() => window.__swipes.slice());
    check("F3 swipe left = next, momentum tail never skips twice", s.length === 1 && s[0] === "next", s);
    await sleep(700);
    // a new deliberate swipe right after a pause: "prev"
    for (let i = 0; i < 4; i++) { await wheel(-35, 2); await sleep(20); }
    s = await page.evaluate(() => window.__swipes.slice());
    check("F4 swipe right = previous", s.length === 2 && s[1] === "prev", s);
    // within the cooldown: ignored
    await sleep(150);
    for (let i = 0; i < 4; i++) { await wheel(-50, 0); await sleep(16); }
    s = await page.evaluate(() => window.__swipes.slice());
    check("F5 cooldown blocks an immediate second skip", s.length === 2, s);
    const ign = await page.evaluate(() => window.__lumenMock.calls.filter((c) => c[0] === "setIgnoreMouse").map((c) => c[1]));
    check("F6 hovering made the pill clickable (wheel reaches it)", ign.includes(false), ign);
    // real wiring: a swipe calls the app's next track
    await page.evaluate(() => { delete dynamicPill.callbacks.onNext; });
    await page.evaluate(() => { dynamicPill.callbacks.onNext = () => { window.__swipes.push("next2"); }; });
    await sleep(800);
    for (let i = 0; i < 4; i++) { await wheel(40, 0); await sleep(16); }
    s = await page.evaluate(() => window.__swipes.slice());
    check("F7 after the cooldown and a pause, swiping works again", s[s.length - 1] === "next2", s);
    await context.close();
  }

  // ---------- G: capsule (Windows) unchanged: no announce on song change, no swipe ----------
  {
    const { page, context } = await open(browser, { info: WIN });
    await page.evaluate(() => switchMode("pill"));
    await sleep(1200);
    await page.evaluate(() => { window.__swipes = []; dynamicPill.callbacks.onNext = () => window.__swipes.push("next"); dynamicPill.callbacks.onPrev = () => window.__swipes.push("prev"); });
    await page.evaluate(() => { window.__lumenMock.media = { ...window.__lumenMock.media, track: "Windows Song 2", artist: "W" }; });
    await page.waitForFunction(() => document.querySelector(".dp-title").textContent === "Windows Song 2", null, { timeout: 6000 }).catch(() => {});
    await sleep(200);
    const c = await cls(page);
    check("G1 capsule: song change does not announce", !/is-announcing|has-notch/.test(c), c);
    const box = await page.locator("#dynamicPill").boundingBox();
    await page.mouse.move(box.x + 40, box.y + 10, { steps: 3 });
    await sleep(300);
    for (let i = 0; i < 5; i++) { await page.mouse.wheel(40, 0); await sleep(16); }
    check("G2 capsule: horizontal swipe does nothing", (await page.evaluate(() => window.__swipes.length)) === 0);
    await context.close();
  }

  // ---------- H: reduced motion: no spring, quick fade ----------
  {
    const { page, context } = await open(browser, { reducedMotion: "reduce" });
    await page.evaluate(() => switchMode("pill"));
    await sleep(1200);
    const tA = Date.now();
    await page.evaluate(() => dynamicPill.announce(3000));
    // A 0.01s transition lands within a frame or two; headless frames can lag under
    // load, so wait for the size (capped far below the 0.56s spring) instead of a fixed sleep
    await page.waitForFunction(() => Math.abs(document.getElementById("dynamicPill").getBoundingClientRect().height - 133) < 1, null, { timeout: 250, polling: "raf" }).catch(() => {});
    const snapMs = Date.now() - tA;
    const m = await page.evaluate(() => {
      const p = document.getElementById("dynamicPill");
      const cs = getComputedStyle(p);
      const info = getComputedStyle(document.querySelector(".dp-info"));
      return { h: p.getBoundingClientRect().height, dur: cs.transitionDuration, infoTransition: info.transitionProperty + " / " + info.transitionDuration, infoTransform: info.transform, anim: cs.animationName };
    });
    check("H1 reduced motion: island snaps to the announcement size (no spring)", Math.abs(m.h - 133) < 1 && /0\.01s/.test(m.dur) && snapMs < 300, { ...m, snapMs });
    check("H2 reduced motion: content only fades (opacity), no transform", /opacity/.test(m.infoTransition) && m.infoTransform === "none", m);
    await page.screenshot({ path: path.join(out, "H-reduced-announce.png") });
    await context.close();
  }

  // ---------- I: spring overshoot stays inside the 480x240 window (sampled) ----------
  for (const [nw, nh] of [[150, 30], [160, 32], [200, 37], [235, 44], [260, 44], [260, 30]]) {
    const info = { ...NOTCH, notchWidth: nw, notchHeight: nh, menuBarHeight: nh };
    const { page, context } = await open(browser, { info });
    await page.evaluate(() => switchMode("pill"));
    await sleep(1200);
    const sample = page.evaluate(async () => {
      const p = document.getElementById("dynamicPill");
      let maxW = 0, maxH = 0, minX = 1e9, maxR = 0;
      const t0 = performance.now();
      dynamicPill._applyExpanded(true);
      while (performance.now() - t0 < 900) {
        const r = p.getBoundingClientRect();
        const ear = parseFloat(getComputedStyle(p).getPropertyValue("--dp-ear")) || 0;
        maxW = Math.max(maxW, r.width); maxH = Math.max(maxH, r.bottom); minX = Math.min(minX, r.left - ear); maxR = Math.max(maxR, r.right + ear);
        await new Promise((res) => requestAnimationFrame(res));
      }
      const g = dynamicPill._geometry;
      return { maxW, maxH, minX, maxR, eh: g.eh, toast: g.toastExpanded, artCx: g.artC.x, artW: g.artSize * g.artC.s, eqCx: g.eqC.x, cw: g.cw, nw: g.notchWidth, lyricY: g.lyricC.y };
    });
    const s = await sample;
    const notchL = (440 - s.nw) / 2, notchR = (440 + s.nw) / 2;
    const artInWing = s.artCx + s.artW <= notchL && s.artCx >= (440 - s.cw) / 2;
    const eqInWing = s.eqCx >= notchR && s.eqCx + 23 <= (440 + s.cw) / 2;
    check(`I ${nw}x${nh}: spring stays in the window, toast fits, art/EQ in the wings`, s.maxH <= 240 && s.minX >= 0 && s.maxR <= 480 && s.toast + 26 <= 240 && artInWing && eqInWing && s.lyricY >= nh - 1, s);
    await context.close();
  }

  await browser.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} notch pill checks passed`);
  process.exit(failed.length ? 1 : 0);
})();
