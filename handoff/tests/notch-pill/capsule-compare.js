// Deterministic capsule screenshots (frozen rAF / audio) for a before/after pixel diff.
// usage: node capsule-compare.js <repo> <outDir>
const { chromium } = require("playwright");
const path = require("path");
const fs = require("fs");
const repo = process.argv[2];
const out = process.argv[3];
fs.mkdirSync(out, { recursive: true });
const mockSrc = fs.readFileSync(path.join(__dirname, "e2e", "mock.js"), "utf8");
const SYNCED = ["[00:00.00] Stars are falling over silver streets", "[00:03.00] We trace the night in borrowed light"].join("\n");
const VARIANTS = [
  { n: "mac-nonotch", info: { platform: "darwin", hasNotch: false, notchWidth: 200, menuBarHeight: 25 } },
  { n: "mac-nonotch-v41", info: { platform: "darwin", hasNotch: false, notchWidth: 200, notchHeight: 0, notchX: null, menuBarHeight: 25, measured: true } },
  { n: "windows", info: { platform: "win32", hasNotch: false, notchWidth: 200, menuBarHeight: 0 } },
  { n: "windows-v41", info: { platform: "win32", hasNotch: false, notchWidth: 200, notchHeight: 0, notchX: null, menuBarHeight: 0, measured: false } }
];
(async () => {
  const browser = await chromium.launch();
  for (const v of VARIANTS) for (const wall of ["#1d2433", "#e9e4dc"]) for (const rm of ["no-preference", "reduce"]) {
    const ctx = await browser.newContext({ viewport: { width: 480, height: 240 }, deviceScaleFactor: 2, bypassCSP: true, reducedMotion: rm });
    const page = await ctx.newPage();
    await page.route("https://lrclib.net/**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ syncedLyrics: SYNCED, plainLyrics: "", duration: 200 }) }));
    await page.route("https://fonts.googleapis.com/**", (r) => r.fulfill({ status: 200, contentType: "text/css", body: "" }));
    await page.addInitScript({ content: mockSrc + `\nwindow.__lumenMock.displayInfo = ${JSON.stringify(v.info)}; window.__lumenMock.media = { track: "Silver Streets", artist: "Test Artist", album: "Night Atlas", progressMs: 4500, durationMs: 200000, playing: true, image: "art.svg", device: "Spotify" };` });
    await page.goto("file://" + path.join(repo, "src", "index.html"));
    await page.waitForTimeout(2000);
    await page.mouse.move(475, 238);
    await page.evaluate((bg) => { document.documentElement.style.background = bg; }, wall);
    await page.evaluate(() => switchMode("pill"));
    await page.waitForTimeout(1500);
    const freeze = async () => page.evaluate(() => {
      window.__setManualRaf(true);
      document.querySelectorAll("*").forEach((e) => { if (e.style && e.style.getPropertyValue("--audio-bass-boost")) e.style.setProperty("--audio-bass-boost", "1"); });
      document.documentElement.style.setProperty("--audio-bass-boost", "1");
      document.body.style.setProperty("--audio-bass-boost", "1");
      document.querySelectorAll("#dynamicPill .dp-bar").forEach((b, i) => { b.style.transform = `scaleY(${[0.3, 0.6, 0.9, 0.5, 0.4][i]})`; });
      const t = document.getElementById("toastPill"); if (t) t.style.visibility = "hidden";
    });
    await freeze();
    await page.evaluate(() => dynamicPill.setLyric("Deterministic lyric line"));
    await page.waitForTimeout(1200);
    await freeze();
    await page.screenshot({ path: path.join(out, `${v.n}-${wall.slice(1)}-${rm}-collapsed.png`), animations: "disabled" });
    await page.evaluate(() => dynamicPill.setLyric(""));
    await page.waitForTimeout(1200);
    await freeze();
    await page.screenshot({ path: path.join(out, `${v.n}-${wall.slice(1)}-${rm}-placeholder.png`), animations: "disabled" });
    const box = await page.locator("#dynamicPill").boundingBox();
    await page.mouse.move(box.x + 30, box.y + 12);
    await page.waitForTimeout(1300);
    await freeze();
    await page.screenshot({ path: path.join(out, `${v.n}-${wall.slice(1)}-${rm}-expanded.png`), animations: "disabled" });
    await ctx.close();
  }
  await browser.close();
  console.log("done", fs.readdirSync(out).length);
})();
