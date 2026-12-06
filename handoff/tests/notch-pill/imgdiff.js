// Pixel diff of two screenshot folders. usage: node imgdiff.js <dirA> <dirB> <outDir> <name...>
const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");
const [dirA, dirB, outDir, ...names] = process.argv.slice(2);
fs.mkdirSync(outDir, { recursive: true });
(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.setContent("<canvas id=c></canvas>");
  for (const name of names) {
    const a = "data:image/png;base64," + fs.readFileSync(path.join(dirA, name)).toString("base64");
    const b = "data:image/png;base64," + fs.readFileSync(path.join(dirB, name)).toString("base64");
    const res = await page.evaluate(async ([a, b]) => {
      const load = (src) => new Promise((r) => { const i = new Image(); i.onload = () => r(i); i.src = src; });
      const [ia, ib] = await Promise.all([load(a), load(b)]);
      const w = ia.width, h = ia.height;
      const get = (img) => { const c = document.createElement("canvas"); c.width = w; c.height = h; const x = c.getContext("2d"); x.drawImage(img, 0, 0); return x.getImageData(0, 0, w, h).data; };
      const da = get(ia), db = get(ib);
      const c = document.getElementById("c"); c.width = w; c.height = h; const ctx = c.getContext("2d");
      const out = ctx.createImageData(w, h);
      let n = 0, x0 = w, y0 = h, x1 = -1, y1 = -1;
      for (let i = 0; i < da.length; i += 4) {
        const d = Math.abs(da[i] - db[i]) + Math.abs(da[i + 1] - db[i + 1]) + Math.abs(da[i + 2] - db[i + 2]);
        const p = i / 4, x = p % w, y = (p / w) | 0;
        if (d > 24) { n++; if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y; out.data[i] = 255; out.data[i + 3] = 255; }
        else { out.data[i] = out.data[i + 1] = out.data[i + 2] = da[i + 1] * 0.3; out.data[i + 3] = 255; }
      }
      ctx.putImageData(out, 0, 0);
      return { w, h, diffPixels: n, bbox: n ? [x0, y0, x1, y1] : null, png: c.toDataURL("image/png") };
    }, [a, b]);
    fs.writeFileSync(path.join(outDir, "diff-" + name), Buffer.from(res.png.split(",")[1], "base64"));
    console.log(name, JSON.stringify({ diffPixels: res.diffPixels, bbox: res.bbox }));
  }
  await browser.close();
})();
