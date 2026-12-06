// LUMEN 4.0 renderer end-to-end harness (Chromium + mocked preload bridge)
// usage: node run.js <repoDir> <outDir>
const { chromium } = require("playwright");
const path = require("path");
const fs = require("fs");

const repo = process.argv[2] || "/home/user/lumen";
const out = process.argv[3] || path.join(__dirname, "out");
fs.mkdirSync(out, { recursive: true });
const mockSrc = fs.readFileSync(path.join(__dirname, "mock.js"), "utf8");
// LUMEN 4.1: the mock's saveSettings runs patches through main.js's real validator
const { loadMain } = require("./load-main");
const mainInternals = loadMain(repo).internals;
const indexUrl = "file://" + path.join(repo, "src", "index.html");

const SYNCED = [
  "[00:00.00] Stars are falling over silver streets",
  "[00:03.00] We trace the night in borrowed light",
  "[00:06.00] Every heartbeat draws another line",
  "[00:09.00] Hold the sky until the morning comes",
  "[00:12.00] Constellations written on your skin",
  "[00:15.00] Drifting softly through the midnight glow",
  "[00:18.00] Say my name and watch the comets run",
  "[00:21.00] We are made of everything that shines"
].join("\n");

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail !== undefined ? "  — " + JSON.stringify(detail) : ""}`);
};

async function newPage(browser, opts = {}) {
  const context = await browser.newContext({
    viewport: opts.viewport || { width: 1180, height: 740 },
    deviceScaleFactor: 1,
    bypassCSP: true
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
  page.on("console", (m) => {
    // The sandbox has no internet: fake https artwork URLs fail to load in <img>; not an app error
    if (m.type() === "error" && !/ERR_TUNNEL_CONNECTION_FAILED|ERR_NAME_NOT_RESOLVED|ERR_PROXY/.test(m.text())) {
      errors.push("console: " + m.text());
    }
  });
  await page.route("https://lrclib.net/**", (route) => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ syncedLyrics: SYNCED, plainLyrics: "", duration: 200 })
  }));
  await page.route("https://fonts.googleapis.com/**", (r) => r.fulfill({ status: 200, contentType: "text/css", body: "" }));
  const pre = opts.pre || "";
  if (opts.realValidator !== false) {
    await page.exposeFunction("__mainSanitizeSettings", (patch) => mainInternals.sanitizeSettingsPatch(patch));
  }
  await page.addInitScript({ content: mockSrc + "\n" + pre });
  await page.goto(indexUrl);
  await page.waitForTimeout(opts.settle ?? 1200);
  return { page, context, errors };
}

(async () => {
  const browser = await chromium.launch();

  // ---------- T1: Desktop load, no errors, modules present ----------
  {
    const { page, context, errors } = await newPage(browser);
    const mods = await page.evaluate(() => ({
      constellation: !!window.ConstellationField, chameleon: !!window.LumenChameleon, pill: !!window.DynamicPill,
      constellationInst: typeof constellation !== "undefined" && !!constellation,
      pillInst: typeof dynamicPill !== "undefined" && !!dynamicPill
    }));
    check("modules loaded", mods.constellation && mods.chameleon && mods.pill && mods.constellationInst && mods.pillInst, mods);
    await page.screenshot({ path: path.join(out, "01-desktop-reel3d-demo.png") });
    check("no page errors on load", errors.length === 0, errors);
    await context.close();
  }

  // ---------- T2/T3: frame-rate independence + DOM thrash ----------
  {
    const { page, context, errors } = await newPage(browser, {
      pre: `window.__lumenMock.media = { track: "Silver Streets", artist: "Test Artist", album: "Night Atlas", progressMs: 4000, durationMs: 200000, playing: true, image: "art.svg", device: "Spotify" };`,
      settle: 2500
    });
    const picked = await page.evaluate(() => ({ demoMode, track: document.getElementById("trackTitle").textContent, src: document.getElementById("lyricsSourceLabel").textContent }));
    check("universal media picked up", !picked.demoMode && picked.track === "Silver Streets", picked);

    await page.evaluate(() => window.__setManualRaf(true));
    await page.waitForFunction(() => window.__rafQueueLen() > 0, null, { timeout: 5000, polling: 50 });
    await page.evaluate(() => window.__drive(6, 60)); // absorb the real→virtual handover gap
    const measure = async (frames, hz) => page.evaluate(([f, h]) => {
      const p0 = localProgressMs;
      window.__drive(f, h);
      return localProgressMs - p0;
    }, [frames, hz]);
    const d60 = await measure(60, 60);
    const d120 = await measure(120, 120);
    const d144 = await measure(144, 144);
    const d240 = await measure(240, 240);
    const near = (v) => Math.abs(v - 1000) < 20;
    check("1s of playback at 60Hz advances ~1000ms", near(d60), d60);
    check("1s of playback at 120Hz advances ~1000ms", near(d120), d120);
    check("1s of playback at 144Hz advances ~1000ms", near(d144), d144);
    check("1s of playback at 240Hz advances ~1000ms", near(d240), d240);

    // FPS meter: auto mode at 144Hz should report ~144, battery ~60
    await page.evaluate(() => window.__drive(320, 144)); // >2 meter windows so one is purely 144Hz
    const fpsAuto = await page.evaluate(() => measuredFps);
    check("auto mode renders at native 144Hz", Math.abs(fpsAuto - 144) <= 3, fpsAuto);
    await page.evaluate(async () => { await saveSettingsPatch({ frameRateMode: "battery" }); });
    await page.evaluate(() => window.__drive(300, 144));
    const fpsBattery = await page.evaluate(() => measuredFps);
    check("battery saver caps at ~60 FPS on a 144Hz panel", fpsBattery >= 50 && fpsBattery <= 64, fpsBattery);
    const dBattery = await measure(240, 240);
    check("battery saver keeps lyric timing exact (240Hz panel)", near(dBattery), dBattery);
    await page.evaluate(async () => { await saveSettingsPatch({ frameRateMode: "auto" }); });

    // DOM thrash: count childList mutations of #lyricCurrent over 2.0s at 120Hz
    const thrash = await page.evaluate(() => {
      const el = document.getElementById("lyricCurrent");
      let childMut = 0, classMut = 0;
      const mo = new MutationObserver((list) => {
        for (const m of list) { if (m.type === "childList") childMut++; else if (m.type === "attributes") classMut++; }
      });
      mo.observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
      window.__drive(240, 120);
      const records = mo.takeRecords();
      for (const m of records) { if (m.type === "childList") childMut++; else classMut++; }
      mo.disconnect();
      return { childMut, classMut, progress: localProgressMs };
    });
    check("lyric DOM rebuilt only on line change (≤2 rebuilds in 2s at 120Hz)", thrash.childMut <= 2, thrash);
    check("word class toggles bounded (not per frame)", thrash.classMut < 120, thrash);

    // Seek bar uses transforms
    const seek = await page.evaluate(() => ({ fill: document.getElementById("seekFill").style.transform, w: document.getElementById("seekFill").style.width }));
    check("seek fill driven by scaleX transform", /scaleX\(/.test(seek.fill) && !seek.w, seek);

    // Offset shortcut
    await page.evaluate(() => window.__setManualRaf(false));
    await page.keyboard.press("]");
    await page.waitForTimeout(300);
    // 4.1: player nudges change this song's correction; the effective offset is what moves
    const off = await page.evaluate(() => ({ v: effectiveLyricOffset, label: document.getElementById("quickOffsetVal").textContent }));
    check("']' nudges lyrics +0.5s", off.v === 0.5 && /\+0\.5s/.test(off.label), off);
    await page.click("#quickOffsetMinus");
    await page.click("#quickOffsetMinus");
    await page.waitForTimeout(300);
    const off2 = await page.evaluate(() => effectiveLyricOffset);
    check("quick −0.5s button works", off2 === -0.5, off2);

    // Controls route to System Media
    await page.click("#ctlNext");
    await page.waitForTimeout(200);
    const calls = await page.evaluate(() => window.__lumenMock.calls.filter((c) => c[0] === "controlMedia"));
    check("Next routes to System Media control", calls.some((c) => c[1] === "next"), calls);

    await page.screenshot({ path: path.join(out, "02-desktop-universal-reel3d.png") });
    check("no page errors (universal run)", errors.length === 0, errors);
    await context.close();
  }

  // ---------- T4: Constellation style (desktop + ambient lock + everywhere) ----------
  {
    const { page, context, errors } = await newPage(browser, {
      pre: `window.__lumenMock.settings.lyricStyle = "constellation"; window.__lumenMock.media = { track: "Silver Streets", artist: "Test Artist", album: "Night Atlas", progressMs: 4500, durationMs: 200000, playing: true, image: "art.svg", device: "Spotify" };`,
      settle: 3000
    });
    const st = await page.evaluate(() => ({
      active: constellationActive, body: document.body.className,
      words: document.querySelectorAll("#lyricCurrent .cosmic-word").length,
      current: document.querySelectorAll("#lyricCurrent .cosmic-word.current").length
    }));
    check("constellation active with cosmic words", st.active && st.words > 0 && st.current === 1, st);
    const painted = await page.evaluate(() => {
      const c = document.getElementById("constellationCanvas");
      const ctx = c.getContext("2d");
      const d = ctx.getImageData(0, 0, c.width, c.height).data;
      let lit = 0;
      for (let i = 3; i < d.length; i += 4 * 7) if (d[i] > 10) lit++;
      return { w: c.width, h: c.height, lit };
    });
    check("starfield canvas is painting", painted.lit > 50, painted);
    await page.screenshot({ path: path.join(out, "03-desktop-constellation.png") });
    await page.evaluate(() => switchMode("ambient-lock"));
    await page.waitForTimeout(1800);
    await page.screenshot({ path: path.join(out, "04-ambient-lock-constellation.png") });
    await page.evaluate(() => { document.documentElement.style.background = "linear-gradient(135deg,#2b3a55,#6b4f7a 45%,#c97b63)"; });
    await page.evaluate(() => switchMode("everywhere"));
    await page.waitForTimeout(1500);
    await page.screenshot({ path: path.join(out, "05-everywhere-constellation.png") });

    // Switch style away -> canvas disabled + cleared
    await page.evaluate(async () => { await switchMode("desktop"); await saveSettingsPatch({ lyricStyle: "cinematic" }); });
    await page.waitForTimeout(1200);
    const off = await page.evaluate(() => ({ active: constellationActive, cin: document.querySelectorAll("#lyricCurrent .cin-word").length, lit: document.querySelectorAll("#lyricCurrent .cin-word.lit").length }));
    check("switching style disables starfield and uses cinematic classes", !off.active && off.cin > 0 && off.lit > 0, off);
    await page.screenshot({ path: path.join(out, "06-desktop-cinematic.png") });
    await page.evaluate(async () => { await saveSettingsPatch({ lyricStyle: "minimal" }); });
    await page.waitForTimeout(600);
    await page.screenshot({ path: path.join(out, "07-desktop-minimal.png") });
    check("no page errors (constellation run)", errors.length === 0, errors);
    await context.close();
  }

  // ---------- T5: Chameleon ----------
  {
    const { page, context, errors } = await newPage(browser, { settle: 1500 });
    const dataUrl = await page.evaluate(() => {
      const c = document.createElement("canvas"); c.width = 200; c.height = 200;
      const g = c.getContext("2d");
      const grad = g.createLinearGradient(0, 0, 200, 200);
      grad.addColorStop(0, "#7c3aed"); grad.addColorStop(0.5, "#6d28d9"); grad.addColorStop(1, "#14b8a6");
      g.fillStyle = grad; g.fillRect(0, 0, 200, 200);
      g.fillStyle = "#0ea5a4"; g.beginPath(); g.arc(140, 70, 45, 0, Math.PI * 2); g.fill();
      return c.toDataURL("image/png");
    });
    await page.evaluate((d) => {
      window.__lumenMock.artworkMap = { "https://img.example/cover.png": d };
      window.__lumenMock.media = { track: "Violet Tide", artist: "Test Artist", album: "Chroma", progressMs: 7000, durationMs: 180000, playing: true, image: "https://img.example/cover.png", device: "Chrome" };
    }, dataUrl);
    await page.waitForTimeout(2200);
    await page.evaluate(async () => { await saveSettingsPatch({ chameleon: true, lyricStyle: "constellation" }); });
    await page.waitForTimeout(2600);
    const colors = await page.evaluate(() => ({
      p: getComputedStyle(document.documentElement).getPropertyValue("--primary-color").trim(),
      s: getComputedStyle(document.documentElement).getPropertyValue("--secondary-color").trim(),
      rgb: getComputedStyle(document.documentElement).getPropertyValue("--primary-rgb").trim(),
      palette: artPalette, art: document.getElementById("albumArtImg").getAttribute("src").slice(0, 30)
    }));
    check("chameleon morphs theme to album colors", colors.palette && colors.p.toLowerCase() !== "#ff8a20", colors);
    await page.screenshot({ path: path.join(out, "08-chameleon-constellation.png") });
    await page.evaluate(async () => { await saveSettingsPatch({ chameleon: false }); });
    await page.waitForTimeout(1500);
    const back = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--primary-color").trim());
    check("chameleon off returns to manual theme", back.toLowerCase() === "#ff8a20", back);
    // Vinyl
    await page.evaluate(async () => { await saveSettingsPatch({ vinylSpin: true, lyricStyle: "reel-3d" }); });
    await page.waitForTimeout(800);
    const vin = await page.evaluate(() => document.getElementById("artworkFrame").className);
    check("vinyl class applied to artwork", /lumen-vinyl/.test(vin), vin);
    await page.screenshot({ path: path.join(out, "09-vinyl.png") });
    check("no page errors (chameleon run)", errors.length === 0, errors);
    await context.close();
  }

  // ---------- T6: Dynamic Pill ----------
  for (const variant of [{ name: "mac-notch", info: { platform: "darwin", hasNotch: true, menuBarHeight: 37, notchWidth: 200 } },
                         { name: "windows", info: { platform: "win32", hasNotch: false, menuBarHeight: 0, notchWidth: 200 } }]) {
    const { page, context, errors } = await newPage(browser, {
      viewport: { width: 480, height: 210 },
      pre: `window.__lumenMock.displayInfo = ${JSON.stringify(variant.info)}; window.__lumenMock.media = { track: "Silver Streets", artist: "Test Artist", album: "Night Atlas", progressMs: 4500, durationMs: 200000, playing: true, image: "art.svg", device: "Spotify" };`,
      settle: 2500
    });
    await page.evaluate(() => { document.documentElement.style.background = "linear-gradient(180deg,#1d2433,#3d4b66)"; });
    await page.evaluate(() => switchMode("pill"));
    await page.waitForTimeout(1500);
    const vis = await page.evaluate(() => {
      const isShown = (sel) => { const e = document.querySelector(sel); if (!e) return null; const cs = getComputedStyle(e); return cs.display !== "none" && cs.visibility !== "hidden" && +cs.opacity > 0.05; };
      return { pill: isShown("#dynamicPill"), titlebar: isShown(".window-titlebar"), stage: isShown(".experience-stage"), glow: isShown(".screen-perimeter-glow"), drawer: isShown(".settings-drawer") };
    });
    check(`pill (${variant.name}) visible and app chrome hidden`, vis.pill && !vis.titlebar && !vis.stage && !vis.glow, vis);
    await page.screenshot({ path: path.join(out, `10-pill-${variant.name}-collapsed.png`) });
    const box = await page.locator("#dynamicPill").boundingBox();
    if (box) await page.mouse.move(box.x + box.width / 2, box.y + Math.min(box.height / 2, 12));
    await page.waitForTimeout(900);
    await page.screenshot({ path: path.join(out, `11-pill-${variant.name}-expanded.png`) });
    const ign = await page.evaluate(() => window.__lumenMock.calls.filter((c) => c[0] === "setIgnoreMouse").map((c) => c[1]));
    check(`pill (${variant.name}) hover disables click-through`, ign.includes(false), ign);
    check(`no page errors (pill ${variant.name})`, errors.length === 0, errors);
    await context.close();
  }

  // ---------- T7: Settings drawer tabs + narrow titlebar ----------
  {
    const { page, context, errors } = await newPage(browser, { viewport: { width: 800, height: 600 }, settle: 1500 });
    await page.screenshot({ path: path.join(out, "12-titlebar-800px.png") });
    const overflow = await page.evaluate(() => {
      const tb = document.querySelector(".window-titlebar");
      return { scroll: tb.scrollWidth, client: tb.clientWidth };
    });
    check("titlebar fits at 800px minimum width", overflow.scroll <= overflow.client + 1, overflow);
    await page.click("#openSettingsBtn");
    for (const tab of ["tab-lighting", "tab-display", "tab-lyrics", "tab-spotify", "tab-system"]) {
      await page.click(`.tab-btn[data-tab="${tab}"]`);
      await page.waitForTimeout(350);
      await page.screenshot({ path: path.join(out, `13-settings-${tab}.png`) });
    }
    const fps = await page.locator("#fpsMeterVal").textContent();
    check("FPS meter shows a live value", /\d+ FPS/.test(fps), fps);
    check("no page errors (settings)", errors.length === 0, errors);
    await context.close();
  }

  // ---------- T8: Apple Music cover on macOS ----------
  {
    const COVER = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const { page, context, errors } = await newPage(browser, {
      pre: `window.__lumenMock.settings.musicService = "apple-music"; window.__lumenMock.platform = "darwin";
            window.lumen.currentAppleMusic = async () => ({ connected: true, service: "apple-music", playing: true,
              track: "Midnight City", artist: "M83", album: "Hurry Up, We're Dreaming", progressMs: 5000, durationMs: 240000,
              device: "Apple Music (Mac)", image: ${JSON.stringify(COVER)} });`,
      settle: 4500
    });
    const art = await page.evaluate(() => ({ big: document.getElementById("albumArtImg").getAttribute("src"), title: document.getElementById("trackTitle").textContent }));
    check("Apple Music cover shown on macOS", art.big === COVER && art.title === "Midnight City", { title: art.title, isCover: art.big === COVER });
    check("no page errors (apple music)", errors.length === 0, errors);
    await context.close();
  }

  // ---------- T9: Update panel (in-app download vs manual DMG fallback) ----------
  {
    const { page, context, errors } = await newPage(browser, { settle: 1500 });
    await page.click("#openSettingsBtn");
    await page.click('.tab-btn[data-tab="tab-system"]');
    const emit = (d) => page.evaluate((data) => (window.__lumenMock.listeners["updater:status"] || []).forEach((cb) => cb(data)), d);
    await emit({ status: "available", version: "4.0.1", isMac: true, manual: false });
    await emit({ status: "downloading", percent: 42, version: "4.0.1" });
    const mid = await page.evaluate(() => ({ text: document.getElementById("updateStatusText").textContent, bar: document.getElementById("updateProgressBar").style.display, btn: document.getElementById("btnInstallUpdate").style.display }));
    check("mac in-app update shows download progress (no DMG button)", /42%/.test(mid.text) && mid.bar === "block" && mid.btn === "none", mid);
    await emit({ status: "downloaded", version: "4.0.1" });
    await page.click("#btnInstallUpdate");
    await page.waitForTimeout(100);
    const installCalls = await page.evaluate(() => window.__lumenMock.calls.filter((c) => c[0] === "installUpdate").length);
    const btnText = await page.locator("#btnInstallUpdate").textContent();
    check("'Restart & Install' calls installUpdate", installCalls === 1 && /Restart/.test(btnText), { installCalls, btnText });
    await emit({ status: "available", version: "4.0.2", isMac: true, manual: true, macDownloadUrl: "https://github.com/Alok2709-dev/LUMEN/releases/download/v4.0.2/LUMEN-4.0.2-mac.dmg", message: "LUMEN v4.0.2 is available. Move LUMEN to your Applications folder to enable one-click updates." });
    await page.click("#btnInstallUpdate");
    await page.waitForTimeout(100);
    const opened = await page.evaluate(() => window.__lumenMock.calls.filter((c) => c[0] === "openExternal").map((c) => c[1]));
    const manualText = await page.locator("#updateStatusText").textContent();
    check("manual fallback opens the DMG link and explains why", opened.includes("https://github.com/Alok2709-dev/LUMEN/releases/download/v4.0.2/LUMEN-4.0.2-mac.dmg") && /Applications/.test(manualText), { opened, manualText });
    await emit({ status: "not-available", version: "" });
    const upToDate = await page.locator("#updateStatusText").textContent();
    check("up-to-date text uses the app version", /v4\.0\.0/.test(upToDate), upToDate);
    await page.screenshot({ path: path.join(out, "14-update-panel.png") });
    check("no page errors (updates)", errors.length === 0, errors);
    await context.close();
  }

  // ---------- T10: mode transition regressions found in review ----------
  {
    const { page, context, errors } = await newPage(browser, { settle: 1500 });
    // Pro modal + settings drawer open, then enter the pill
    await page.click("#trialPill").catch(() => {});
    await page.evaluate(() => { showProModal(); document.getElementById("settingsDrawer").classList.add("open"); });
    await page.evaluate(() => switchMode("pill"));
    await page.waitForTimeout(300);
    const st = await page.evaluate(() => ({ modal: document.getElementById("proModal").style.display, drawer: document.getElementById("settingsDrawer").classList.contains("open") }));
    check("entering pill hides Pro modal and closes drawer", st.modal === "none" && !st.drawer, st);
    // One Esc leaves the pill
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
    check("one Esc leaves the pill", await page.evaluate(() => settings.mode) === "desktop");
    // pill -> everywhere must not force the window clickable (click-through stays with main)
    await page.evaluate(() => switchMode("pill"));
    await page.waitForTimeout(200);
    await page.mouse.move(3, 360); // away from the Everywhere HUD (its hover-to-interact is legit)
    await page.evaluate(() => { window.__lumenMock.calls.length = 0; });
    await page.evaluate(() => switchMode("everywhere"));
    await page.waitForTimeout(300);
    const ignoreCalls = await page.evaluate(() => window.__lumenMock.calls.filter((c) => c[0] === "setIgnoreMouse"));
    check("pill -> everywhere leaves click-through to main", ignoreCalls.length === 0, ignoreCalls);
    await page.evaluate(() => switchMode("desktop"));
    // Main refuses a PRO mode (trial over in main, renderer countdown stale)
    await page.evaluate(() => {
      window.__lumenMock.trialMs = 0;
      window.lumen.setMode = async (m) => { window.__lumenMock.calls.push(["setMode", m]); return "desktop"; };
    });
    await page.evaluate(() => switchMode("everywhere"));
    await page.waitForTimeout(300);
    const refused = await page.evaluate(() => ({ mode: settings.mode, modal: document.getElementById("proModal").style.display, timer: document.getElementById("trialTimerText").textContent }));
    check("refused PRO mode resyncs trial and shows Pro modal", refused.mode === "desktop" && refused.modal === "flex" && /EXPIRED/.test(refused.timer), refused);
    check("no page errors (mode transitions)", errors.length === 0, errors);
    await context.close();
  }

  // LUMEN 4.1: tap-to-seek, per-song offsets, Spotify 2026 rules, power-aware frame rate
  await require("./v41-checks").run(browser, { newPage, check, out });
  // LUMEN 4.1 review fixes: Spotify player notice, action toast pointer + placement
  await require("./v41-fix-checks").run(browser, { newPage, check, out });

  await browser.close();
  const failed = results.filter((r) => !r.ok);
  fs.writeFileSync(path.join(out, "results.json"), JSON.stringify(results, null, 2));
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
