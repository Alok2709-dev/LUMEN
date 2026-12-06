// Theme host integration checks with a probe theme registered as "sakura".
// usage: node theme-int.js <repo> <outDir>
"use strict";
const { chromium } = require("playwright");
const path = require("path");
const fs = require("fs");
const { makeNewPage, PLAYING } = require("./lab-common");
const repo = process.argv[2] || "/home/user/lumen";
const out = process.argv[3] || path.join(__dirname, "out-int");
fs.mkdirSync(out, { recursive: true });
const results = [];
const check = (name, ok, detail) => { results.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail !== undefined ? "  — " + JSON.stringify(detail) : ""}`); };

// Registers the probe as soon as lyric-themes.js defines window.LumenLyricThemes
const PROBE = `
(() => {
  const log = window.__probeLog = { created: 0, frames: 0, lines: [], words: [], anchors: [], colors: [], quality: [], enabled: [], modes: [], resized: [], destroyed: 0, throwFrames: false, lastDt: 0, lastAudio: null };
  let holder;
  Object.defineProperty(window, "LumenLyricThemes", {
    configurable: true,
    get() { return holder; },
    set(v) {
      holder = v;
      v.register({
        id: "sakura", name: "Probe <b>Bold</b>", tagline: "Tag & <i>line</i>", wordClass: "probe-word", anchors: true,
        createScene(env) {
          log.created++;
          log.env0 = { w: env.width, h: env.height, dpr: env.dpr, hasCtx: !!env.ctx, mode: env.mode };
          return {
            frame(dt, audio, playing) {
              if (log.throwFrames) throw new Error("probe boom");
              log.frames++; log.lastDt = dt; log.lastAudio = audio; log.playing = playing;
              env.ctx.clearRect(0, 0, env.width, env.height);
              env.ctx.fillStyle = "rgba(255,120,200,0.9)";
              env.ctx.fillRect(10, 10, 60, 60);
            },
            resize(e) { log.resized.push([e.width, e.height, e.dpr]); },
            setColors(a, b) { log.colors.push([a, b]); },
            setQuality(q) { log.quality.push(q); },
            setAnchors(a) { log.anchors.push(a); },
            onLine(info) { log.lines.push(info); },
            onWord(i) { log.words.push(i); },
            setEnabled(on) { log.enabled.push(on); },
            setMode(m) { log.modes.push(m); },
            destroy() { log.destroyed++; }
          };
        }
      });
    }
  });
})();`;

(async () => {
  const browser = await chromium.launch();
  const newPage = makeNewPage(repo);
  const { page, context, errors, warnings } = await newPage(browser, {
    pre: PROBE + `window.__lumenMock.settings.lyricStyle = "sakura";` + PLAYING, settle: 3000
  });
  const s1 = await page.evaluate(() => {
    const btn = document.querySelector('.style-choice-btn[data-style="sakura"]');
    const words = Array.from(document.querySelectorAll("#lyricCurrent .lw"));
    const c = document.getElementById("themeSceneCanvas");
    return {
      card: btn ? btn.innerHTML : null,
      cardActive: btn ? btn.classList.contains("active") : null,
      engineClass: document.getElementById("lyricsEngine").className,
      words: words.length, probeWords: document.querySelectorAll("#lyricCurrent .lw.probe-word").length,
      firstI: words[0] ? words[0].style.getPropertyValue("--i") : null,
      current: document.querySelectorAll("#lyricCurrent .lw.current").length,
      active: document.querySelectorAll("#lyricCurrent .lw.active").length,
      bodyOn: document.body.classList.contains("theme-scene-on"), dataTheme: document.body.dataset.lyricTheme,
      canvas: { w: c.width, h: c.height, cw: c.clientWidth, ch: c.clientHeight, vis: getComputedStyle(c).visibility },
      log: window.__probeLog
    };
  });
  check("picker card added, name/tagline escaped", s1.card && s1.card.includes("Probe &lt;b&gt;Bold&lt;/b&gt;") && s1.card.includes("Tag &amp; &lt;i&gt;line&lt;/i&gt;") && s1.card.includes("preview-sakura"), s1.card);
  check("picker card marked active", s1.cardActive === true);
  check("lyrics engine uses style-sakura", /style-sakura/.test(s1.engineClass), s1.engineClass);
  check("words rendered with lw + theme class + --i", s1.words > 0 && s1.probeWords === s1.words && s1.firstI === "0", { words: s1.words, probe: s1.probeWords, i: s1.firstI });
  check("exactly one current word, active words marked", s1.current === 1 && s1.active >= 1, { current: s1.current, active: s1.active });
  check("scene created once and enabled", s1.log.created === 1 && s1.log.enabled[0] === true && s1.bodyOn && s1.dataTheme === "sakura", { created: s1.log.created, enabled: s1.log.enabled });
  check("canvas sized to its box", s1.canvas.w === s1.canvas.cw && s1.canvas.h === s1.canvas.ch && s1.canvas.vis === "visible", s1.canvas);
  check("scene receives frames with dt and audio", s1.log.frames > 30 && s1.log.lastDt > 0 && s1.log.lastDt <= 100 && s1.log.lastAudio && "bass" in s1.log.lastAudio && s1.log.playing === true, { frames: s1.log.frames, dt: s1.log.lastDt });
  check("scene gets colors and quality at start", s1.log.colors.length >= 1 && s1.log.quality.length >= 1, { colors: s1.log.colors.slice(0, 2), quality: s1.log.quality });
  check("scene gets onLine with text", s1.log.lines.length >= 1 && typeof s1.log.lines[0].text === "string" && s1.log.lines[0].wordCount > 0, s1.log.lines.slice(-1));
  check("scene gets onWord", s1.log.words.length >= 1, s1.log.words.slice(-3));
  const a = s1.log.anchors.filter((x) => x.length).slice(-1)[0];
  check("scene gets word anchors with box size", !!a && a[0].w > 0 && a[0].h > 0 && a[0].strength === 1 && a[0].x > 0 && a[0].y > 0, a && a[0]);
  check("scene resize() called with a real size", s1.log.resized.some((r) => r[0] > 0 && r[1] > 0), s1.log.resized);
  const painted = await page.evaluate(() => { const c = document.getElementById("themeSceneCanvas"); const d = c.getContext("2d").getImageData(20, 20, 1, 1).data; return Array.from(d); });
  check("scene draws on the canvas", painted[3] > 100, painted);
  await page.screenshot({ path: path.join(out, "int-desktop-probe.png") });

  // colors (picker) and quality (battery)
  await page.evaluate(async () => { await saveSettingsPatch({ primaryColor: "#33ccff" }); });
  await page.waitForTimeout(600);
  await page.evaluate(async () => { await saveSettingsPatch({ frameRateMode: "battery" }); });
  await page.waitForTimeout(600);
  const s2 = await page.evaluate(() => ({ colors: window.__probeLog.colors.slice(-1)[0], quality: window.__probeLog.quality.slice(-1)[0] }));
  check("color change reaches the scene", s2.colors && s2.colors[0].toLowerCase() === "#33ccff", s2.colors);
  check("battery mode sets scene quality to battery", s2.quality === "battery", s2.quality);

  // modes: everywhere -> setMode; pill -> scene off; back on
  await page.evaluate(() => switchMode("everywhere"));
  await page.waitForTimeout(800);
  const s3 = await page.evaluate(() => ({ modes: window.__probeLog.modes.slice(), on: document.body.classList.contains("theme-scene-on") }));
  check("everywhere mode reaches the scene", s3.modes.includes("everywhere") && s3.on, s3);
  await page.evaluate(() => switchMode("pill"));
  await page.waitForTimeout(800);
  const s4 = await page.evaluate(() => {
    const f = window.__probeLog.frames;
    return new Promise((r) => setTimeout(() => r({ on: document.body.classList.contains("theme-scene-on"), enabled: window.__probeLog.enabled.slice(-1)[0], frameDelta: window.__probeLog.frames - f }), 500));
  });
  check("pill mode turns the scene off (no frames)", !s4.on && s4.enabled === false && s4.frameDelta === 0, s4);
  await page.evaluate(() => switchMode("desktop"));
  await page.waitForTimeout(800);
  const s5 = await page.evaluate(() => ({ on: document.body.classList.contains("theme-scene-on"), created: window.__probeLog.created, enabled: window.__probeLog.enabled.slice(-1)[0] }));
  check("back to desktop re-enables the same scene", s5.on && s5.created === 1 && s5.enabled === true, s5);

  // switching to a built-in style destroys the scene and clears the canvas
  await page.evaluate(async () => { await saveSettingsPatch({ lyricStyle: "constellation" }); });
  await page.waitForTimeout(1000);
  const s6 = await page.evaluate(() => {
    const c = document.getElementById("themeSceneCanvas");
    const d = c.getContext("2d").getImageData(20, 20, 1, 1).data;
    return { destroyed: window.__probeLog.destroyed, on: document.body.classList.contains("theme-scene-on"), alpha: d[3], cosmic: document.querySelectorAll("#lyricCurrent .cosmic-word").length, constellationActive };
  });
  check("built-in style: scene destroyed, canvas cleared, constellation runs", s6.destroyed === 1 && !s6.on && s6.alpha === 0 && s6.cosmic > 0 && s6.constellationActive, s6);

  // back to the theme, then a scene that keeps throwing is dropped without breaking the page
  await page.evaluate(async () => { await saveSettingsPatch({ lyricStyle: "sakura" }); });
  await page.waitForTimeout(800);
  await page.evaluate(() => { window.__probeLog.throwFrames = true; });
  await page.waitForTimeout(1500);
  const s7 = await page.evaluate(() => ({ created: window.__probeLog.created, destroyed: window.__probeLog.destroyed, on: document.body.classList.contains("theme-scene-on"), lyrics: document.querySelectorAll("#lyricCurrent .lw").length }));
  check("throwing scene is dropped, lyrics keep working", s7.created === 2 && s7.destroyed === 2 && !s7.on && s7.lyrics > 0, s7);
  check("theme warnings are capped", warnings.filter((w) => /probe boom|frame\(\) failed/.test(w)).length <= 3, warnings.filter((w) => /Lyric theme/.test(w)).length);
  check("no page errors", errors.length === 0, errors);
  await context.close();

  // unknown saved style falls back cleanly: validator rejects, no scene
  const r2 = await newPage(browser, { pre: PROBE + PLAYING, settle: 2000 });
  const v = await r2.page.evaluate(async () => { await saveSettingsPatch({ lyricStyle: "not-a-theme" }); await new Promise((r) => setTimeout(r, 400)); return { style: settings.lyricStyle, created: window.__probeLog.created }; });
  check("validator rejects unknown styles; no scene started", v.style !== "not-a-theme" && v.created === 0, v);
  check("no page errors (validator)", r2.errors.length === 0, r2.errors);
  await r2.context.close();
  await browser.close();
  const pass = results.filter(Boolean).length;
  console.log(`\n${pass}/${results.length} theme integration checks passed`);
  process.exit(pass === results.length ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
