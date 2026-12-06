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
  for (const mod of (process.env.ONLY || "v41-fix-checks").split(",")) {
    await require("./" + mod).run(browser, { newPage, check, out });
  }
  await browser.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
