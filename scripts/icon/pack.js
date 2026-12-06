// Renders a chosen icon design into every file LUMEN ships, and packs ICNS / ICO.
// The macOS 16/32 px entries (icp4/icp5/ic11) use icon-small-mac.svg when the
// design has one, so the Big Sur inset reaches the .icns.
// usage: node scripts/icon/pack.js <designFolder> <repo>
//   designFolder must contain icon-mac.svg, icon-win.svg, icon-small.svg,
//   tray-template.svg (36x36, black on transparent) and tray-win.svg (32x32);
//   optional icon-small-mac.svg (32x32, inset) for the macOS 16/32 px slots.
"use strict";
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");

const [designDir, repo] = process.argv.slice(2);
if (!designDir || !repo) {
  console.error("usage: node pack.js <designFolder> <repo>");
  process.exit(1);
}

async function renderSvg(page, svgText, size) {
  const html = `<!doctype html><html><head><style>html,body{margin:0;padding:0;background:transparent}
    svg{display:block;width:${size}px;height:${size}px}</style></head><body>${svgText}</body></html>`;
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(html);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  return page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
}

function packIcns(entries) {
  // entries: [[type, pngBuffer]]
  const chunks = entries.map(([type, data]) => {
    const head = Buffer.alloc(8);
    head.write(type, 0, "ascii");
    head.writeUInt32BE(data.length + 8, 4);
    return Buffer.concat([head, data]);
  });
  const body = Buffer.concat(chunks);
  const head = Buffer.alloc(8);
  head.write("icns", 0, "ascii");
  head.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([head, body]);
}

function packIco(images) {
  // images: [[size, pngBuffer]] (PNG-compressed entries, Windows Vista+)
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  const dir = Buffer.alloc(16 * images.length);
  let offset = 6 + dir.length;
  images.forEach(([size, png], i) => {
    const o = i * 16;
    dir.writeUInt8(size >= 256 ? 0 : size, o);
    dir.writeUInt8(size >= 256 ? 0 : size, o + 1);
    dir.writeUInt8(0, o + 2);
    dir.writeUInt8(0, o + 3);
    dir.writeUInt16LE(1, o + 4);
    dir.writeUInt16LE(32, o + 6);
    dir.writeUInt32LE(png.length, o + 8);
    dir.writeUInt32LE(offset, o + 12);
    offset += png.length;
  });
  return Buffer.concat([header, dir, ...images.map(([, png]) => png)]);
}

(async () => {
  const read = (f) => fs.readFileSync(path.join(designDir, f), "utf8");
  const mac = read("icon-mac.svg");
  const win = read("icon-win.svg");
  const small = read("icon-small.svg");
  const trayTpl = read("tray-template.svg");
  const trayWin = read("tray-win.svg");

  const browser = await chromium.launch();
  const page = await (await browser.newContext({ deviceScaleFactor: 1 })).newPage();
  const r = (svg, size) => renderSvg(page, svg, size);

  const buildDir = path.join(repo, "build");
  const assetDir = path.join(repo, "src", "assets");
  fs.mkdirSync(buildDir, { recursive: true });
  fs.mkdirSync(assetDir, { recursive: true });

  // macOS 16/32 px slots (icp4, icp5, ic11): the small mark, with the Big Sur
  // 1 px inset from icon-small-mac.svg when the design provides it (Sound Sun r1/r2).
  // Windows keeps the full-bleed icon-small.svg.
  const macSmallPath = path.join(designDir, "icon-small-mac.svg");
  const macSmallSvg = fs.existsSync(macSmallPath) ? fs.readFileSync(macSmallPath, "utf8") : small;
  console.log("macOS 16/32 px entries from", fs.existsSync(macSmallPath) ? "icon-small-mac.svg" : "icon-small.svg");
  const icns = packIcns([
    ["icp4", await r(macSmallSvg, 16)],
    ["icp5", await r(macSmallSvg, 32)],
    ["ic11", await r(macSmallSvg, 32)],
    ["ic12", await r(mac, 64)],
    ["ic07", await r(mac, 128)],
    ["ic13", await r(mac, 256)],
    ["ic08", await r(mac, 256)],
    ["ic14", await r(mac, 512)],
    ["ic09", await r(mac, 512)],
    ["ic10", await r(mac, 1024)],
  ]);
  fs.writeFileSync(path.join(buildDir, "icon.icns"), icns);

  const ico = packIco([
    [16, await r(small, 16)],
    [20, await r(small, 20)],
    [24, await r(small, 24)],
    [32, await r(small, 32)],
    [40, await r(win, 40)],
    [48, await r(win, 48)],
    [64, await r(win, 64)],
    [128, await r(win, 128)],
    [256, await r(win, 256)],
  ]);
  fs.writeFileSync(path.join(buildDir, "icon.ico"), ico);
  fs.writeFileSync(path.join(buildDir, "icon.png"), await r(win, 1024));
  fs.writeFileSync(path.join(buildDir, "icon.svg"), mac);

  // Tray / menu bar
  fs.writeFileSync(path.join(assetDir, "trayTemplate.png"), await r(trayTpl, 18));
  fs.writeFileSync(path.join(assetDir, "trayTemplate@2x.png"), await r(trayTpl, 36));
  const trayIco = packIco([
    [16, await r(trayWin, 16)],
    [20, await r(trayWin, 20)],
    [24, await r(trayWin, 24)],
    [32, await r(trayWin, 32)],
    [48, await r(trayWin, 48)],
  ]);
  fs.writeFileSync(path.join(assetDir, "tray.ico"), trayIco);
  fs.writeFileSync(path.join(assetDir, "tray.png"), await r(trayWin, 32));
  // Window / in-app logo
  fs.writeFileSync(path.join(assetDir, "icon-256.png"), await r(win, 256));
  fs.writeFileSync(path.join(assetDir, "icon.svg"), win);

  await browser.close();
  const sizes = ["build/icon.icns", "build/icon.ico", "build/icon.png", "src/assets/trayTemplate.png", "src/assets/trayTemplate@2x.png", "src/assets/tray.ico", "src/assets/icon-256.png"]
    .map((f) => `${f} ${fs.statSync(path.join(repo, f)).size}B`);
  console.log(sizes.join("\n"));
})().catch((e) => { console.error(e); process.exit(1); });
