// LUMEN lyric theme lab: renders ONE theme inside the real app page (mocked
// bridge) and reports how it looks and what it costs.
// usage: node theme-lab.js <repo> <themeId> <outDir> [--real-fonts]
// Writes PNG screenshots + summary.json to outDir and prints a summary.
// LOOK AT THE SCREENSHOTS (Read the PNG files): numbers alone don't say "beautiful".
"use strict";
const { chromium } = require("playwright");
const path = require("path");
const fs = require("fs");
const { makeNewPage, PLAYING } = require("./lab-common");

const [repo, themeId, out] = process.argv.slice(2);
const realFonts = process.argv.includes("--real-fonts");
if (!repo || !themeId || !out) {
  console.error("usage: node theme-lab.js <repo> <themeId> <outDir> [--real-fonts]");
  process.exit(2);
}
fs.mkdirSync(out, { recursive: true });
const summary = { theme: themeId, checks: [], perf: {}, shots: [] };
const check = (name, ok, detail) => {
  summary.checks.push({ name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail !== undefined ? "  — " + JSON.stringify(detail) : ""}`);
};
const shot = async (page, name) => {
  const file = path.join(out, `${name}.png`);
  await page.screenshot({ path: file });
  summary.shots.push(file);
};

// A busy fake desktop behind the transparent Everywhere window
const WALLPAPER = `
  document.documentElement.style.background = "linear-gradient(135deg,#dfe7f1 0%,#b9c7dc 40%,#f3d9c8 100%)";
  const deco = document.createElement("div");
  deco.id = "__fakeDesktop";
  deco.style.cssText = "position:fixed;inset:0;z-index:-1;pointer-events:none";
  deco.innerHTML = '<div style="position:absolute;left:6%;top:10%;width:46%;height:58%;background:#fff;border-radius:10px;box-shadow:0 10px 40px rgba(0,0,0,.18);padding:22px;font:14px/1.6 system-ui;color:#333">' +
    '<b>Quarterly notes.docx</b><br>' + 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(14) + '</div>' +
    '<div style="position:absolute;right:5%;top:22%;width:34%;height:52%;background:#1e1e1e;border-radius:10px;padding:18px;font:13px/1.5 monospace;color:#9cdcfe">' +
    'function render() {<br>&nbsp;&nbsp;return lyrics.map(x =&gt; x);<br>}<br>'.repeat(8) + '</div>';
  document.body.appendChild(deco);`;

const sceneStats = `(() => {
  const c = document.getElementById("themeSceneCanvas");
  const ctx = c.getContext("2d");
  const d = c.width && c.height ? ctx.getImageData(0, 0, c.width, c.height).data : [];
  let lit = 0, n = 0;
  for (let i = 3; i < d.length; i += 4 * 13) { n++; if (d[i] > 8) lit++; }
  return { on: document.body.classList.contains("theme-scene-on"), w: c.width, h: c.height, litRatio: n ? +(lit / n).toFixed(4) : 0,
    words: document.querySelectorAll("#lyricCurrent .lw").length, current: document.querySelectorAll("#lyricCurrent .lw.current").length,
    engine: document.getElementById("lyricsEngine").className };
})()`;

(async () => {
  const browser = await chromium.launch({ args: ["--enable-precise-memory-info"] });
  const newPage = makeNewPage(repo);
  const pre = `window.__lumenMock.settings.lyricStyle = ${JSON.stringify(themeId)};` + PLAYING;

  // 1. Desktop at 1x and 2x
  for (const dpr of [1, 2]) {
    const { page, context, errors } = await newPage(browser, { pre, settle: 2500, dpr, realFonts });
    const st = await page.evaluate(sceneStats);
    if (dpr === 1) {
      check("theme is registered and selected", st.engine.includes(`style-${themeId}`) && st.words > 0 && st.current === 1, st);
      check("scene runs and paints in desktop mode", st.on && st.litRatio > 0.002, st);
    }
    await shot(page, `desktop-${dpr}x-a`);
    await page.waitForTimeout(3200);
    await shot(page, `desktop-${dpr}x-b`);
    if (dpr === 1) {
      // Hindi line + very long line + one-word line
      await page.evaluate(() => { window.__lumenMock.media.progressMs = 6500; });
      await page.evaluate(() => { localProgressMs = 6500; });
      await page.waitForTimeout(900);
      await shot(page, "desktop-1x-hindi");
      await page.evaluate(() => { localProgressMs = 15000; });
      await page.waitForTimeout(900);
      await shot(page, "desktop-1x-longline");
      await page.evaluate(() => { localProgressMs = 12300; });
      await page.waitForTimeout(700);
      await shot(page, "desktop-1x-oneword");
      // Different palette (Chameleon / user colors)
      await page.evaluate(async () => { await saveSettingsPatch({ primaryColor: "#4cc9f0", secondaryColor: "#7209b7" }); localProgressMs = 3500; });
      await page.waitForTimeout(1500);
      await shot(page, "desktop-1x-palette-blue");
      // Style picker card (Settings > Lyrics)
      await page.click("#openSettingsBtn");
      await page.click('.tab-btn[data-tab="tab-lyrics"]');
      await page.waitForTimeout(600);
      const card = await page.$(`.style-choice-btn[data-style="${themeId}"]`);
      if (card) {
        await card.scrollIntoViewIfNeeded();
        await page.waitForTimeout(300);
        const box = await card.boundingBox();
        const file = path.join(out, "picker-card.png");
        await page.screenshot({ path: file, clip: { x: Math.max(0, box.x - 8), y: Math.max(0, box.y - 8), width: box.width + 16, height: box.height + 16 } });
        summary.shots.push(file);
      }
      check("picker card exists", !!card);
    }
    check(`no page errors (desktop ${dpr}x)`, errors.length === 0, errors);
    await context.close();
  }

  // 2. Ambient lock + Everywhere (over a busy desktop) + pill
  {
    const { page, context, errors } = await newPage(browser, { pre, settle: 2000, viewport: { width: 1440, height: 900 }, realFonts });
    await page.evaluate(() => switchMode("ambient-lock"));
    await page.waitForTimeout(2200);
    await shot(page, "ambient-lock");
    await page.evaluate(WALLPAPER);
    await page.evaluate(() => switchMode("everywhere"));
    await page.waitForTimeout(2200);
    const ev = await page.evaluate(sceneStats);
    check("scene runs in Everywhere mode", ev.on, ev);
    summary.everywhereLitRatio = ev.litRatio;
    await shot(page, "everywhere-over-desktop");
    await page.evaluate(() => switchMode("pill"));
    await page.waitForTimeout(1200);
    const pill = await page.evaluate(sceneStats);
    check("scene is off in Dynamic Pill mode", !pill.on, pill);
    check("no page errors (modes)", errors.length === 0, errors);
    await context.close();
  }

  // 3. Reduced motion: how much of the frame changes in 600 ms
  for (const reduced of [false, true]) {
    const { page, context } = await newPage(browser, { pre, settle: 2500, reducedMotion: reduced, realFonts });
    const diff = await page.evaluate(async () => {
      const c = document.getElementById("themeSceneCanvas");
      const grab = () => c.getContext("2d").getImageData(0, 0, c.width, c.height).data.slice();
      const a = grab();
      await new Promise((r) => setTimeout(r, 600));
      const b = grab();
      let changed = 0, n = 0;
      for (let i = 3; i < a.length; i += 4 * 11) { n++; if (Math.abs(a[i] - b[i]) > 12 || Math.abs(a[i - 3] - b[i - 3]) > 12) changed++; }
      return +(changed / Math.max(1, n)).toFixed(4);
    });
    summary[reduced ? "motionReduced" : "motionNormal"] = diff;
    if (reduced) await shot(page, "desktop-reduced-motion");
    await context.close();
  }
  check("reduced motion moves clearly less", summary.motionReduced <= Math.max(0.01, summary.motionNormal * 0.5),
    { normal: summary.motionNormal, reduced: summary.motionReduced });

  // 4. Scene cost per frame (virtual 120 Hz clock; CPU time of scene.frame only) + heap growth
  for (const quality of ["high", "battery"]) {
    const { page, context, errors } = await newPage(browser, { pre, settle: 2500, viewport: { width: 1920, height: 1080 }, realFonts });
    if (quality === "battery") {
      await page.evaluate(async () => { await saveSettingsPatch({ frameRateMode: "battery" }); });
      await page.waitForTimeout(400);
    }
    const perf = await page.evaluate(async (frames) => {
      const scene = themeHost && themeHost._scene;
      if (!scene) return { error: "no scene" };
      const times = [];
      let total = 0;
      const orig = scene.frame.bind(scene);
      scene.frame = (...a) => { const t = performance.now(); orig(...a); const d = performance.now() - t; times.push(d); total += d; };
      window.__setManualRaf(true);
      await new Promise((r) => setTimeout(r, 50));
      const heap0 = performance.memory ? performance.memory.usedJSHeapSize : 0;
      // audio: steady groove with beats
      for (let i = 0; i < frames; i++) {
        audioState.bass = 0.5 + 0.5 * Math.sin(i / 9); audioState.mid = 0.4; audioState.treble = 0.3 + 0.3 * Math.sin(i / 5);
        audioState.beat = i % 60 < 4 ? 1 : 0;
        window.__driveSteps([1000 / 120]);
      }
      const heap1 = performance.memory ? performance.memory.usedJSHeapSize : 0;
      window.__setManualRaf(false);
      times.sort((x, y) => x - y);
      const q = (p) => +times[Math.min(times.length - 1, Math.floor(p * times.length))].toFixed(3);
      return { frames: times.length, avg: +(total / Math.max(1, times.length)).toFixed(4), median: q(0.5), p95: q(0.95), max: q(0.999), heapGrowthKB: Math.round((heap1 - heap0) / 1024) };
    }, 1800);
    summary.perf[quality] = perf;
    console.log(`PERF  ${quality} @1920x1080, 1800 frames at 120 Hz: ${JSON.stringify(perf)}`);
    check(`scene frame cost OK (${quality})`, !perf.error && perf.avg < (quality === "high" ? 2.0 : 1.2) && perf.p95 < (quality === "high" ? 4.0 : 2.5), perf);
    check(`no page errors (perf ${quality})`, errors.length === 0, errors);
    await context.close();
  }

  // Heap growth of the app itself with a built-in style, for comparison
  {
    const { page, context } = await newPage(browser, { pre: `window.__lumenMock.settings.lyricStyle = "minimal";` + PLAYING, settle: 2500, viewport: { width: 1920, height: 1080 } });
    const base = await page.evaluate(async (frames) => {
      window.__setManualRaf(true);
      await new Promise((r) => setTimeout(r, 50));
      const h0 = performance.memory ? performance.memory.usedJSHeapSize : 0;
      for (let i = 0; i < frames; i++) window.__driveSteps([1000 / 120]);
      const h1 = performance.memory ? performance.memory.usedJSHeapSize : 0;
      window.__setManualRaf(false);
      return Math.round((h1 - h0) / 1024);
    }, 1800);
    summary.perf.baselineHeapGrowthKB = base;
    console.log(`PERF  app baseline (built-in Minimal style) heap growth over 1800 frames: ${base} KB (compare with the theme's heapGrowthKB)`);
    await context.close();
  }

  await browser.close();
  fs.writeFileSync(path.join(out, "summary.json"), JSON.stringify(summary, null, 2));
  const failed = summary.checks.filter((c) => !c.ok);
  console.log(`\n${summary.checks.length - failed.length}/${summary.checks.length} lab checks passed; screenshots in ${out}`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
