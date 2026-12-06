// LUMEN by Alok Shukla - app icon "Sound Sun" (LUMEN 4.1)
// A warm half sun on a glowing horizon; its reflection on the dark water is a
// five-bar waveform. Generates every icon SVG LUMEN ships:
//   icon-mac.svg (1024, Big Sur tile), icon-win.svg, icon-small.svg (16-32 px),
//   icon-small-mac.svg (16-32 px with the macOS inset), tray-template.svg
//   (macOS menu bar, black template), tray-win.svg (Windows tray).
// Regenerate:  node scripts/icon/gen.js
// Then pack:   node scripts/icon/pack.js scripts/icon .
//   (needs Playwright + Chromium; writes build/icon.icns|ico|png|svg and the
//    tray / window icons in src/assets)
"use strict";
const fs = require("fs");
const path = require("path");
const OUT = process.env.OUT || __dirname;

const f = (n) => +(+n).toFixed(2);

// Continuous-curvature ("squircle") rounded rect, macOS style corner.
function squircle(x, y, w, h, r) {
  const seg = [
    ["C", [1.08849323, 0], [0.86840689, 0], [0.66993427, 0.065496]],
    ["L", [0.63149399, 0.074911]],
    ["C", [0.37282392, 0.16905899], [0.16905899, 0.37282392], [0.074911, 0.63149399]],
    ["L", [0.065496, 0.66993427]],
    ["C", [0, 0.86840689], [0, 1.08849323], [0, 1.52866483]],
  ];
  const corners = [
    (a, b) => [x + w - a * r, y + b * r],
    (a, b) => [x + w - b * r, y + h - a * r],
    (a, b) => [x + a * r, y + h - b * r],
    (a, b) => [x + b * r, y + a * r],
  ];
  let d = "";
  corners.forEach((P, i) => {
    const s = P(1.52866483, 0);
    d += (i === 0 ? "M" : "L") + f(s[0]) + " " + f(s[1]);
    for (const [cmd, ...pts] of seg) d += cmd + pts.map((p) => P(...p).map(f).join(" ")).join(" ");
  });
  return d + "Z";
}

// Rounded rect (radius r on all corners).
function rr(x, y, w, h, r) {
  return `M${f(x + r)} ${f(y)}H${f(x + w - r)}A${r} ${r} 0 0 1 ${f(x + w)} ${f(y + r)}V${f(y + h - r)}A${r} ${r} 0 0 1 ${f(x + w - r)} ${f(y + h)}H${f(x + r)}A${r} ${r} 0 0 1 ${f(x)} ${f(y + h - r)}V${f(y + r)}A${r} ${r} 0 0 1 ${f(x + r)} ${f(y)}Z`;
}
const capsule = (x, y, w, h) => rr(x, y, w, h, w / 2);

function sparkle(cx, cy, s, t = 0.18) {
  const k = s * t;
  return `M${f(cx)} ${f(cy - s)}C${f(cx + k * 0.3)} ${f(cy - k)} ${f(cx + k)} ${f(cy - k * 0.3)} ${f(cx + s)} ${f(cy)}C${f(cx + k)} ${f(cy + k * 0.3)} ${f(cx + k * 0.3)} ${f(cy + k)} ${f(cx)} ${f(cy + s)}C${f(cx - k * 0.3)} ${f(cy + k)} ${f(cx - k)} ${f(cy + k * 0.3)} ${f(cx - s)} ${f(cy)}C${f(cx - k)} ${f(cy - k * 0.3)} ${f(cx - k * 0.3)} ${f(cy - k)} ${f(cx)} ${f(cy - s)}Z`;
}

const stop = (o, c, a = 1) => `<stop offset="${f(o)}" stop-color="${c}"${a < 1 ? ` stop-opacity="${f(a)}"` : ""}/>`;

// ---------------------------------------------------------------------------
// Full-size artwork, local 824 x 824 tile space
// ---------------------------------------------------------------------------
const T = 824;
const CX = T / 2;
const R = 250; // sun radius
const H = 430; // horizon = sun's flat base
const GAP = 36; // dark water between the horizon and the top of the longest bar
const NB = 5;
const BG = 50; // gap between bars
const BW = (2 * R - (NB - 1) * BG) / NB;
const LMAX = 272;
const WAVE = [0.42, 0.79, 1, 0.6, 0.32]; // short / long / longest / medium / short
const SHIMMER = [[0.3, 8, 0.24], [0.56, 9, 0.15]]; // [depth as a fraction of LMAX, thickness, opacity]

function art(id, tileD, k = 1) {
  const top = H - R;
  const barTop = H + GAP;
  const mid = barTop + LMAX / 2; // waveform midline
  const xs = WAVE.map((_, i) => CX - R + i * (BW + BG));
  const bars = WAVE.map((w, i) => {
    const len = LMAX * w;
    const y0 = mid - len / 2;
    return { x: xs[i], y0, len, d: capsule(xs[i], y0, BW, len) };
  });
  const allBars = bars.map((b) => b.d).join("");

  const stars = [
    [150, 150, 4.5, 0.85],
    [232, 104, 3, 0.6],
    [306, 166, 3.2, 0.7],
    [96, 268, 2.6, 0.45],
    [690, 252, 3, 0.55],
    [748, 132, 2.4, 0.45],
    [560, 92, 2.4, 0.4],
  ];

  return `
  <defs>
    <clipPath id="${id}clip"><path d="${tileD}"/></clipPath>
    <clipPath id="${id}barsClip"><path d="${allBars}"/></clipPath>
    <clipPath id="${id}skyClip"><rect width="${T}" height="${H}"/></clipPath>
    <clipPath id="${id}waterClip"><rect y="${H}" width="${T}" height="${T - H}"/></clipPath>
    <linearGradient id="${id}sky" x1="0" y1="0" x2="0" y2="${T}" gradientUnits="userSpaceOnUse">
      ${stop(0, "#231931")}
      ${stop(0.3, "#1c1325")}
      ${stop((H - 90) / T, "#211320")}
      ${stop(H / T, "#3b1a12")}
      ${stop(H / T + 0.0005, "#160b0a")}
      ${stop((H + 150) / T, "#0c080b")}
      ${stop(1, "#07050a")}
    </linearGradient>
    <radialGradient id="${id}halo" cx="${CX}" cy="${H}" r="${R * 1.8}" gradientUnits="userSpaceOnUse">
      ${stop(0, "#ff8a20", 0.5)}
      ${stop(0.38, "#ff5a10", 0.2)}
      ${stop(0.7, "#ff3b00", 0.05)}
      ${stop(1, "#ff3b00", 0)}
    </radialGradient>
    <linearGradient id="${id}sun" x1="0" y1="${top}" x2="0" y2="${H}" gradientUnits="userSpaceOnUse">
      ${stop(0, "#fff0b8")}
      ${stop(0.38, "#ffc659")}
      ${stop(0.78, "#ff8a20")}
      ${stop(1, "#ff5c12")}
    </linearGradient>
    <!-- reflection: the disc's ramp mirrored (pale at the horizon, deeper orange lower down) -->
    <linearGradient id="${id}refl" x1="0" y1="${barTop}" x2="0" y2="${barTop + LMAX}" gradientUnits="userSpaceOnUse">
      ${stop(0, "#ffd88a")}
      ${stop(0.16, "#ffbb50")}
      ${stop(0.38, "#ff9c34")}
      ${stop(0.62, "#ff7d22")}
      ${stop(0.84, "#f25a18")}
      ${stop(1, "#d0420f")}
    </linearGradient>
    <!-- opacity: solid, then a short dissolve over the last ~22% of each bar -->
    <linearGradient id="${id}fadeG" x1="0" y1="0" x2="0" y2="1">
      ${stop(0, "#fff")}
      ${stop(0.78, "#fff")}
      ${stop(1, "#fff", 0.42)}
    </linearGradient>
    <mask id="${id}fade" maskContentUnits="objectBoundingBox"><rect width="1" height="1" fill="url(#${id}fadeG)"/></mask>
    <!-- glitter-path brightness across the column: the middle is hottest (bars only) -->
    <radialGradient id="${id}path" cx="${CX}" cy="${barTop}" r="${R * 1.1}" gradientTransform="translate(${CX} ${barTop}) scale(1 1.2) translate(${-CX} ${-barTop})" gradientUnits="userSpaceOnUse">
      ${stop(0, "#fff4d6", 0.34)}
      ${stop(0.4, "#ffe0a0", 0.12)}
      ${stop(1, "#ffe0a0", 0)}
    </radialGradient>
    <linearGradient id="${id}wash" x1="0" y1="${H}" x2="0" y2="${barTop + LMAX}" gradientUnits="userSpaceOnUse">
      ${stop(0, "#ff8a26", 0.16)}
      ${stop(0.5, "#ff6a18", 0.07)}
      ${stop(1, "#ff5a10", 0)}
    </linearGradient>
    <linearGradient id="${id}hz" x1="0" y1="0" x2="${T}" y2="0" gradientUnits="userSpaceOnUse">
      ${stop(0.03, "#ff8a20", 0)}
      ${stop(0.2, "#ff9a30", 0.7)}
      ${stop(0.5, "#fff2c8")}
      ${stop(0.8, "#ff9a30", 0.7)}
      ${stop(0.97, "#ff8a20", 0)}
    </linearGradient>
    <!-- the one hot glint: where the sun meets the horizon -->
    <radialGradient id="${id}glint" cx="${CX}" cy="${H}" r="${R * 1.15}" gradientTransform="translate(${CX} ${H}) scale(1 0.09) translate(${-CX} ${-H})" gradientUnits="userSpaceOnUse">
      ${stop(0, "#fff3cc", 0.85)}
      ${stop(0.35, "#ffc46a", 0.4)}
      ${stop(0.7, "#ff9a30", 0.1)}
      ${stop(1, "#ff8a20", 0)}
    </radialGradient>
    <linearGradient id="${id}shim" x1="0" y1="0" x2="1" y2="0">
      ${stop(0, "#fff1cc", 0.35)}
      ${stop(0.5, "#fff6e0")}
      ${stop(1, "#fff1cc", 0.35)}
    </linearGradient>
    <!-- tile edge light -->
    <linearGradient id="${id}rim" x1="0" y1="0" x2="0" y2="${T}" gradientUnits="userSpaceOnUse">
      ${stop(0, "#ffe9c6", 0.7)}
      ${stop(0.06, "#ffd9a6", 0.34)}
      ${stop(0.3, "#ffc98a", 0.1)}
      ${stop(0.7, "#ffb070", 0.08)}
      ${stop(1, "#ff9a50", 0.2)}
    </linearGradient>
    <linearGradient id="${id}rimSoft" x1="0" y1="0" x2="0" y2="${T}" gradientUnits="userSpaceOnUse">
      ${stop(0, "#ffd9a6", 0.22)}
      ${stop(0.25, "#ffc98a", 0.07)}
      ${stop(0.7, "#ffb070", 0.05)}
      ${stop(1, "#ff9a50", 0.12)}
    </linearGradient>
    <linearGradient id="${id}sheen" x1="0" y1="0" x2="0" y2="${T * 0.2}" gradientUnits="userSpaceOnUse">
      ${stop(0, "#ffdcae", 0.08)}
      ${stop(1, "#ffdcae", 0)}
    </linearGradient>
    <filter id="${id}glow" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="22"/></filter>
    <filter id="${id}bloom" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="14"/></filter>
    <filter id="${id}soft" x="-20%" y="-50%" width="140%" height="200%"><feGaussianBlur stdDeviation="6"/></filter>
    <filter id="${id}shimBlur" x="-10%" y="-100%" width="120%" height="300%"><feGaussianBlur stdDeviation="2.4"/></filter>
    <filter id="${id}rimBlur" x="-10%" y="-10%" width="120%" height="120%"><feGaussianBlur stdDeviation="7"/></filter>
  </defs>
  <path d="${tileD}" fill="url(#${id}sky)"/>
  <g clip-path="url(#${id}clip)"><g transform="translate(${CX} ${CX}) scale(${k}) translate(${-CX} ${-CX})">
    <rect width="${T}" height="${H}" fill="url(#${id}halo)"/>
    <rect y="${H}" width="${T}" height="${T - H}" fill="url(#${id}halo)" opacity="0.4"/>
    <g fill="#ffe394">
      ${stars.map(([x, y, r, o]) => `<circle cx="${x}" cy="${y}" r="${r}" opacity="${o}"/>`).join("\n      ")}
      <path d="${sparkle(642, 168, 22)}" opacity="0.9"/>
    </g>
    <path d="M150 150L232 104L306 166" fill="none" stroke="#ffe394" stroke-opacity="0.22" stroke-width="1.6"/>
    <!-- sun: flat warm gradient over a soft glow -->
    <path d="M${CX - R} ${H}A${R} ${R} 0 0 1 ${CX + R} ${H}Z" fill="#ff8a20" opacity="0.5" filter="url(#${id}glow)"/>
    <path d="M${CX - R} ${H}A${R} ${R} 0 0 1 ${CX + R} ${H}Z" fill="url(#${id}sun)"/>
    <!-- faint glitter-path wash on the water (dim: the gaps between the bars stay dark) -->
    <rect x="${CX - R * 0.9}" y="${H}" width="${R * 1.8}" height="${GAP + LMAX}" fill="url(#${id}wash)" filter="url(#${id}glow)"/>
    <!-- reflection: a tight bloom, then the bars (mirrored ramp + short end dissolve + glitter path) -->
    <path d="${allBars}" fill="#ff7418" opacity="0.34" filter="url(#${id}bloom)"/>
    ${bars.map((b) => `<g mask="url(#${id}fade)"><path d="${b.d}" fill="url(#${id}refl)"/><path d="${b.d}" fill="url(#${id}path)"/></g>`).join("\n    ")}
    <!-- shimmer: two faint soft bands, only inside the bars -->
    <g clip-path="url(#${id}barsClip)" filter="url(#${id}shimBlur)">
      ${SHIMMER.map(([d, t, o]) => bars.map((b) => `<rect x="${f(b.x)}" y="${f(barTop + LMAX * d - t / 2)}" width="${f(BW)}" height="${t}" fill="url(#${id}shim)" opacity="${o}"/>`).join("")).join("\n      ")}
    </g>
    <!-- horizon -->
    <rect x="0" y="${H - 9}" width="${T}" height="18" fill="url(#${id}hz)" opacity="0.5" filter="url(#${id}soft)"/>
    <rect width="${T}" height="${T}" fill="url(#${id}glint)"/>
    <rect x="0" y="${H - 1.5}" width="${T}" height="3.5" fill="url(#${id}hz)"/>
    <!-- tile edge light -->
    <rect width="${T}" height="${T * 0.2}" fill="url(#${id}sheen)"/>
  </g>
  <path d="${tileD}" fill="none" stroke="url(#${id}rimSoft)" stroke-width="26" filter="url(#${id}rimBlur)"/>
  </g>
  <path d="${tileD}" fill="none" stroke="url(#${id}rim)" stroke-width="4.5" clip-path="url(#${id}clip)"/>`;
}

// macOS: 824 tile at (100,100) with soft shadow
const macTile = squircle(0, 0, T, T, 185);
const mac = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">
  <defs>
    <filter id="sh" x="-20%" y="-20%" width="140%" height="140%">
      <feGaussianBlur in="SourceAlpha" stdDeviation="20" result="b1"/>
      <feOffset in="b1" dy="16" result="o1"/>
      <feComponentTransfer in="o1" result="s1"><feFuncA type="linear" slope="0.32"/></feComponentTransfer>
      <feGaussianBlur in="SourceAlpha" stdDeviation="5" result="b2"/>
      <feOffset in="b2" dy="5" result="o2"/>
      <feComponentTransfer in="o2" result="s2"><feFuncA type="linear" slope="0.28"/></feComponentTransfer>
      <feMerge><feMergeNode in="s1"/><feMergeNode in="s2"/></feMerge>
    </filter>
  </defs>
  <g transform="translate(100 100)">
    <path d="${macTile}" fill="#000" filter="url(#sh)"/>
    ${art("m", macTile)}
  </g>
</svg>
`;

// Windows: tile fills canvas with 16px margin, no outer shadow
const ws = 992 / T;
const winTile = squircle(0, 0, T, T, 150);
const win = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">
  <g transform="translate(16 16) scale(${f(ws * 10000) / 10000})">
    ${art("w", winTile, 1.08)}
  </g>
</svg>
`;

// ---------------------------------------------------------------------------
// Small mark (16-32 px), 32-unit grid. Straight edges on even units so the
// 16 px render is crisp. inset=true is the macOS Big Sur variant: tile 2..30
// (1 px margin at 16, 2 px at 32) with a faint contact shadow.
// ---------------------------------------------------------------------------
function small(id, { inset = false, rimBoost = 1 } = {}) {
  const o = inset ? 2 : 0;
  const S = 32 - 2 * o;
  const rad = inset ? 5.8 : 6.4;
  const tile = squircle(o, o, S, S, rad);
  const rimIn = 0.75; // centre of the 1.5-unit hairline
  const rimPath = squircle(o + rimIn, o + rimIn, S - 2 * rimIn, S - 2 * rimIn, rad - rimIn);
  const r = inset ? 10 : 12; // sun radius
  const hz = 16; // horizon = sun base; nothing is drawn across it below the sun
  // Three 4-unit bars at x 6-10 / 14-18 / 22-26 (whole pixels at 16 and 32), a
  // centred waveform: short / long / short (4 / 6 / 4 px at 16; 3 / 5 / 3 in the
  // inset tile). The longest starts 2 units (a full pixel of dark water at 16)
  // under the horizon; the short ones start a pixel lower still.
  const bars = (inset
    ? [[6, 20, 26], [14, 18, 28], [22, 20, 26]]
    : [[6, 20, 28], [14, 18, 30], [22, 20, 28]]
  ).map(([x, t, b]) => rr(x, t, 4, b - t, 1)).join("");
  return `
  <defs>
    <linearGradient id="${id}bg" x1="0" y1="${o}" x2="0" y2="${32 - o}" gradientUnits="userSpaceOnUse">
      ${stop(0, "#2a1d3a")}
      ${stop((hz - o) / S - 0.14, "#2a1622")}
      ${stop((hz - o) / S, "#552511")}
      ${stop((hz - o) / S + 0.001, "#150a09")}
      ${stop(1, "#07050a")}
    </linearGradient>
    <linearGradient id="${id}sun" x1="0" y1="${hz - r}" x2="0" y2="${hz}" gradientUnits="userSpaceOnUse">
      ${stop(0, "#ffeab0")}
      ${stop(0.45, "#ffbf4e")}
      ${stop(1, "#ff7a1c")}
    </linearGradient>
    <linearGradient id="${id}bar" x1="0" y1="18" x2="0" y2="30" gradientUnits="userSpaceOnUse">
      ${stop(0, "#ffb848")}
      ${stop(1, "#ff8a26")}
    </linearGradient>
    <linearGradient id="${id}rim" x1="0" y1="${o}" x2="0" y2="${32 - o}" gradientUnits="userSpaceOnUse">
      ${stop(0, "#ffe2b8", Math.min(1, 0.62 * rimBoost))}
      ${stop(0.2, "#ffc98a", 0.2 * rimBoost)}
      ${stop(0.75, "#ffb070", 0.16 * rimBoost)}
      ${stop(1, "#ff9a50", 0.3 * rimBoost)}
    </linearGradient>
    ${inset ? `<filter id="${id}sh" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="0.6"/></filter>` : ""}
  </defs>
  ${inset ? `<path d="${tile}" transform="translate(0 0.8)" fill="#000" opacity="0.32" filter="url(#${id}sh)"/>` : ""}
  <path d="${tile}" fill="url(#${id}bg)"/>
  <path d="M${16 - r} ${hz}A${r} ${r} 0 0 1 ${16 + r} ${hz}Z" fill="url(#${id}sun)"/>
  <path d="${bars}" fill="url(#${id}bar)"/>
  <path d="${rimPath}" fill="none" stroke="url(#${id}rim)" stroke-width="1.5"/>`;
}

const smallSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="32" height="32">${small("s")}
</svg>
`;
const smallMacSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="32" height="32">${small("k", { inset: true })}
</svg>
`;
const trayWin = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="32" height="32">${small("t", { rimBoost: 1.25 })}
</svg>
`;

// ---------------------------------------------------------------------------
// macOS menu-bar template: black on transparent, 36 grid, shown at 18 pt.
// A small half sun (r 10: x 8..28, y 4..14), a 2-unit (1 px) horizon gap, then
// its reflection as a five-bar waveform that is wider than the disc (a glitter
// path spreads on rippled water) and centred on y 24: 4 / 6 / 8 / 4 / 2 px long,
// 2 px wide with 1 px gaps (x 4..32). Glyph box x 4..32, y 4..32 = 14 x 14 px at
// 18 pt, centred. Every edge is on an even unit (a whole pixel at 1x).
// ---------------------------------------------------------------------------
function trayTemplate() {
  const bars = [[4, 20, 28], [10, 18, 30], [16, 16, 32], [22, 20, 28], [28, 22, 26]]
    .map(([x, t, b]) => `M${x} ${t}H${x + 4}V${b}H${x}Z`).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 36" width="36" height="36">
  <path d="M8 14A10 10 0 0 1 28 14Z" fill="#000"/>
  <path d="${bars}" fill="#000"/>
</svg>
`;
}

fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, "icon-mac.svg"), mac);
fs.writeFileSync(path.join(OUT, "icon-win.svg"), win);
fs.writeFileSync(path.join(OUT, "icon-small.svg"), smallSvg);
fs.writeFileSync(path.join(OUT, "icon-small-mac.svg"), smallMacSvg);
fs.writeFileSync(path.join(OUT, "tray-win.svg"), trayWin);
fs.writeFileSync(path.join(OUT, "tray-template.svg"), trayTemplate());
if (!process.env.QUIET) console.log("bar width", BW.toFixed(1));
