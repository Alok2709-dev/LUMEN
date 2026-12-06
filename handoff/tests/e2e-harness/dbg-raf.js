// Diagnose whether requestAnimationFrame runs in this headless Chromium.
const { chromium } = require("playwright");
const path = require("path");
const fs = require("fs");
const repo = process.argv[2];
(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1180, height: 740 }, bypassCSP: true });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("pageerror", e.message));
  page.on("console", (m) => console.log("console", m.type(), m.text().slice(0, 200)));
  await page.route("https://**", (r) => r.abort());
  await page.addInitScript({ content: fs.readFileSync(path.join(__dirname, "mock.js"), "utf8") });
  await page.goto("file://" + path.join(repo, "src", "index.html"));
  await page.waitForTimeout(1500);
  console.log(await page.evaluate(async () => {
    let n = 0;
    const t0 = performance.now();
    await new Promise((r) => {
      const f = () => { n++; if (performance.now() - t0 > 1000) r(); else requestAnimationFrame(f); };
      requestAnimationFrame(f);
    });
    return { n, animationFrameId: typeof animationFrameId !== "undefined" ? animationFrameId : "undef", vis: document.visibilityState, measuredFps };
  }));
  await browser.close();
})();
