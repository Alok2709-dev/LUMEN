// Shared page setup for the LUMEN theme tools (theme-int.js, theme-lab.js).
// Loads the real src/index.html with the mocked preload bridge (mock.js) and
// main.js's real settings validator, like run.js does.
"use strict";
const path = require("path");
const fs = require("fs");
const { loadMain } = require("./load-main");

const SYNCED = [
  "[00:00.00] Stars are falling over silver streets",
  "[00:03.00] We trace the night in borrowed light",
  "[00:06.00] तुझे देखा तो ये जाना सनम",
  "[00:09.00] Hold the sky until the morning comes",
  "[00:12.00] I",
  "[00:13.50] Constellations written on your skin tonight and every night until the end of time",
  "[00:18.00] Say my name and watch the comets run",
  "[00:21.00] We are made of everything that shines"
].join("\n");

function makeNewPage(repo) {
  const mockSrc = fs.readFileSync(path.join(__dirname, "mock.js"), "utf8");
  const mainInternals = loadMain(repo).internals;
  const indexUrl = "file://" + path.join(repo, "src", "index.html");
  return async function newPage(browser, opts = {}) {
    const context = await browser.newContext({
      viewport: opts.viewport || { width: 1180, height: 740 },
      deviceScaleFactor: opts.dpr || 1,
      reducedMotion: opts.reducedMotion ? "reduce" : "no-preference",
      bypassCSP: true
    });
    const page = await context.newPage();
    const errors = [];
    const warnings = [];
    page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
    page.on("console", (m) => {
      if (m.type() === "error" && !/ERR_TUNNEL_CONNECTION_FAILED|ERR_NAME_NOT_RESOLVED|ERR_PROXY|fonts\.g/.test(m.text())) errors.push("console: " + m.text());
      if (m.type() === "warning") warnings.push(m.text());
    });
    await page.route("https://lrclib.net/**", (route) => route.fulfill({
      status: 200, contentType: "application/json",
      body: JSON.stringify({ syncedLyrics: SYNCED, plainLyrics: "", duration: 200 })
    }));
    if (!opts.realFonts) {
      await page.route("https://fonts.googleapis.com/**", (r) => r.fulfill({ status: 200, contentType: "text/css", body: "" }));
    }
    await page.exposeFunction("__mainSanitizeSettings", (patch) => mainInternals.sanitizeSettingsPatch(patch));
    await page.addInitScript({ content: mockSrc + "\n" + (opts.pre || "") });
    await page.goto(indexUrl);
    await page.waitForTimeout(opts.settle ?? 1500);
    return { page, context, errors, warnings };
  };
}

const PLAYING = `window.__lumenMock.media = { track: "Silver Streets", artist: "Test Artist", album: "Night Atlas", progressMs: 4500, durationMs: 200000, playing: true, image: "art.svg", device: "Spotify" };`;

module.exports = { makeNewPage, SYNCED, PLAYING };
