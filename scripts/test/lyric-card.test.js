/* ==========================================================================
   LUMEN by Alok Shukla - Lyric card unit tests
   node --test scripts/test/
   Text wrapping / fitting (src/lyric-card.js), the file-name sanitizer and the
   PNG data-URL validator + card:copy / card:save handlers (lyric-card-main.js).
   ========================================================================== */

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");

const card = require("../../src/lyric-card.js");
const cardMain = require("../../lyric-card-main.js");

// A fake measure: every character is 50px wide at the reference size (100px)
const charMeasure = (s) => Array.from(String(s)).length * 50;

// ---------- a real (tiny) PNG ----------
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function makePng(width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc((width * 3 + 1) * Math.min(height, 4));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0))
  ]);
}
const pngUrl = (w, h) => "data:image/png;base64," + makePng(w, h).toString("base64");

// ---------- text layout ----------

test("tokenize: words, collapsed spaces, CJK characters and closing punctuation", () => {
  assert.deepEqual(card.tokenize("  Hold   the sky \n"), [
    { text: "Hold", glue: "" }, { text: "the", glue: " " }, { text: "sky", glue: " " }
  ]);
  assert.deepEqual(card.tokenize(""), []);
  assert.deepEqual(card.tokenize(null), []);
  const cjk = card.tokenize("君の声、遠く").map((t) => t.text);
  assert.deepEqual(cjk, ["君", "の", "声、", "遠", "く"]);
  const hindi = card.tokenize("तुझे देखा तो").map((t) => t.text);
  assert.deepEqual(hindi, ["तुझे", "देखा", "तो"]);
});

test("wrapGreedy fills lines, balanceLines evens them out with the same line count", () => {
  const widths = [100, 100, 100, 100, 100];
  const glues = [0, 10, 10, 10, 10];
  assert.deepEqual(card.wrapGreedy(widths, glues, 430), [[0, 4], [4, 5]]);
  const balanced = card.balanceLines(widths, glues, 430);
  assert.equal(balanced.length, 2);
  assert.deepEqual(balanced, [[0, 3], [3, 5]]); // 3 + 2, not 4 + a lonely word
  assert.deepEqual(card.balanceLines([50], [0], 400), [[0, 1]]);
  assert.deepEqual(card.balanceLines([], [], 400), []);
});

test("fitLyric: short lines are big, long lines shrink, at most 5 lines, every line fits", () => {
  const short = card.fitLyric("Baby", charMeasure, { maxWidth: 888 });
  assert.equal(short.fontSize, 112);
  assert.deepEqual(short.lines, ["Baby"]);
  assert.equal(short.truncated, false);

  const text = "And I will always love you, even when the morning comes and every light in the city fades away";
  const fit = card.fitLyric(text, charMeasure, { maxWidth: 888, maxHeight: 640 });
  assert.ok(fit.lines.length <= 5 && fit.lines.length >= 2);
  assert.ok(fit.fontSize < 112 && fit.fontSize >= 46);
  assert.equal(fit.lines.join(" "), text); // nothing lost, nothing added
  for (const line of fit.lines) assert.ok(charMeasure(line) * fit.fontSize / 100 <= 888 + 0.5, line);
  assert.ok(fit.lines.length * fit.fontSize * 1.12 <= 640);
});

test("fitLyric: a very long line is cut between words and ends in an ellipsis", () => {
  const text = Array.from({ length: 120 }, () => "la").join(" ");
  const fit = card.fitLyric(text, charMeasure, { maxWidth: 888, maxHeight: 640 });
  assert.equal(fit.truncated, true);
  assert.equal(fit.fontSize, 46);
  assert.ok(fit.lines.length <= 5);
  const last = fit.lines[fit.lines.length - 1];
  assert.ok(last.endsWith("la…"), last);
  for (const line of fit.lines) assert.ok(charMeasure(line) * 46 / 100 <= 888 + 0.5, line);
});

test("fitLyric: a long word makes the text smaller instead of being split", () => {
  // "heartbeat" (9 x 50 = 450 at 100px) does not fit 400px at 112px, does at 88px
  const fit = card.fitLyric("Every heartbeat draws", charMeasure, { maxWidth: 400 });
  assert.ok(fit.lines.includes("heartbeat") || fit.lines.some((l) => /(^| )heartbeat( |$)/.test(l)), JSON.stringify(fit.lines));
  assert.ok(fit.fontSize <= 88);
  assert.equal(fit.truncated, false);
});

test("fitLyric: a word too wide even at the smallest size is split, at the largest size that fits", () => {
  const fit = card.fitLyric("Supercalifragilisticexpialidocious", charMeasure, { maxWidth: 600 });
  assert.ok(fit.lines.length > 1);
  assert.equal(fit.fontSize, 112);
  assert.equal(fit.lines.join(""), "Supercalifragilisticexpialidocious");
  for (const line of fit.lines) assert.ok(charMeasure(line) * fit.fontSize / 100 <= 600 + 0.5);
});

test("fitLyric: Devanagari is never split inside a character cluster", () => {
  const fit = card.fitLyric("क्षत्रिय".repeat(12), charMeasure, { maxWidth: 400 });
  const clusters = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  for (const line of fit.lines) {
    const first = Array.from(clusters.segment(line))[0].segment;
    assert.ok(!/^[ा-्]/.test(first), `line starts with a vowel sign: ${line}`);
  }
});

test("ellipsize keeps text that fits and cuts text that doesn't", () => {
  assert.equal(card.ellipsize("Midnight City", charMeasure, 2000), "Midnight City");
  const cut = card.ellipsize("Constellations of a Very Long Song Title", charMeasure, 600);
  assert.ok(cut.endsWith("…"));
  assert.ok(charMeasure(cut) <= 600);
  assert.ok(!/\s…$/.test(cut));
});

test("displayLine shows Hinglish only when the setting is on and a romanizer is loaded", () => {
  const hindi = "कभी कभी मेरे दिल में";
  const fn = () => "kabhi kabhi mere dil mein";
  assert.deepEqual(card.displayLine(hindi, undefined, fn), { text: hindi, original: "" });
  assert.deepEqual(card.displayLine(hindi, "latin", null), { text: hindi, original: "" });
  assert.deepEqual(card.displayLine(hindi, "latin", fn), { text: "kabhi kabhi mere dil mein", original: "" });
  assert.deepEqual(card.displayLine(hindi, "both", { romanizeLine: fn }), { text: "kabhi kabhi mere dil mein", original: hindi });
  assert.deepEqual(card.displayLine(hindi, true, { romanize: fn }).text, "kabhi kabhi mere dil mein");
  assert.deepEqual(card.displayLine(hindi, "latin", { toLatin: fn, hasDevanagari: () => true }).text, "kabhi kabhi mere dil mein");
  assert.deepEqual(card.displayLine(hindi, "off", { toLatin: fn }).text, hindi);
  assert.deepEqual(card.displayLine("Hold the sky", "latin", fn), { text: "Hold the sky", original: "" });
  assert.deepEqual(card.displayLine(hindi, "latin", () => { throw new Error("x"); }), { text: hindi, original: "" });
  assert.deepEqual(card.displayLine(hindi, "latin", () => 42), { text: hindi, original: "" });
});

test("buildFontStack: the style's own fonts when available, else a serif; always Hindi fonts", () => {
  const syne = card.buildFontStack("Syne, sans-serif", (n) => n === "Syne");
  assert.match(syne, /^Syne, /);
  assert.match(syne, /"Nirmala UI"/);
  assert.match(syne, /sans-serif$/);
  const missing = card.buildFontStack("\"Nope Font\", sans-serif", () => false);
  assert.match(missing, /^"Playfair Display", Georgia/);
  assert.match(missing, /serif$/);
  const hostile = card.buildFontStack("\"a\\\"; } x{\", serif", () => true);
  assert.ok(!/[;{}]/.test(hostile.replace(/"[^"]*"/g, "")));
});

test("placeMenuBox keeps the menu on screen", () => {
  const vp = { width: 800, height: 560 };
  const size = { width: 300, height: 190 };
  assert.deepEqual(card.placeMenuBox({ point: true, x: 100, y: 100 }, size, vp), { x: 100, y: 100 });
  assert.deepEqual(card.placeMenuBox({ point: true, x: 790, y: 550 }, size, vp), { x: 490, y: 360 });
  const below = card.placeMenuBox({ rect: { left: 100, width: 600, top: 200, bottom: 260 } }, size, vp);
  assert.deepEqual(below, { x: 250, y: 274 });
  const above = card.placeMenuBox({ rect: { left: 100, width: 600, top: 400, bottom: 470 } }, size, vp);
  assert.equal(above.y, 400 - 190 - 14);
});

// ---------- file names ----------

test("cardFileName: safe on Windows and macOS", () => {
  assert.equal(cardMain.cardFileName("Midnight City"), "LUMEN - Midnight City.png");
  assert.equal(cardMain.cardFileName("AC/DC: Back <in> \"Black\"?*|"), "LUMEN - AC-DC - Back in 'Black' -.png");
  assert.equal(cardMain.cardFileName("../../etc/passwd"), "LUMEN - etc-passwd.png");
  assert.equal(cardMain.cardFileName(""), "LUMEN - Lyric card.png");
  assert.equal(cardMain.cardFileName(null), "LUMEN - Lyric card.png");
  assert.equal(cardMain.cardFileName({ toString: () => "x" }), "LUMEN - Lyric card.png");
  assert.equal(cardMain.cardFileName("..."), "LUMEN - Lyric card.png");
  assert.equal(cardMain.cardFileName("कभी कभी"), "LUMEN - कभी कभी.png");
});

test("sanitizeFileNamePart: no separators, controls, bidi overrides or trailing dots; bounded", () => {
  for (const hostile of ["a/b\\c", "x\u0000y\u001fz", "evil‮gnp.exe", "name. . .", "  .hidden", "a‏b", "CON"]) {
    const s = cardMain.sanitizeFileNamePart(hostile);
    assert.ok(!/[/\\<>:"|?*\u0000-\u001f‪-‮⁦-⁩‎‏]/.test(s), JSON.stringify(s));
    assert.ok(!/^[.\s]/.test(s) && !/[.\s]$/.test(s), JSON.stringify(s));
  }
  const long = cardMain.sanitizeFileNamePart("तुझे देखा तो ये जाना सनम ".repeat(40));
  assert.ok(Buffer.byteLength(long, "utf8") <= 150);
  assert.ok(Array.from(long).length <= 80);
  assert.equal(cardMain.sanitizeFileNamePart("x".repeat(100000)).length, 80);
  // Emoji with joiners are kept whole
  assert.equal(cardMain.sanitizeFileNamePart("Love 👩‍❤️‍👨"), "Love 👩‍❤️‍👨");
});

// ---------- data URL validation ----------

test("validateCardDataUrl accepts the card PNG", () => {
  const res = cardMain.validateCardDataUrl(pngUrl(1080, 1350));
  assert.equal(res.ok, true);
  assert.equal(res.width, 1080);
  assert.equal(res.height, 1350);
  assert.ok(Buffer.isBuffer(res.buffer));
  assert.equal(cardMain.validateCardDataUrl(pngUrl(2160, 2700)).ok, true);
});

test("validateCardDataUrl rejects hostile input", () => {
  const bad = (v) => cardMain.validateCardDataUrl(v).ok;
  assert.equal(bad(undefined), false);
  assert.equal(bad(42), false);
  assert.equal(bad({ length: 5, startsWith: () => true }), false);
  assert.equal(bad(["data:image/png;base64,AAAA"]), false);
  assert.equal(bad(""), false);
  assert.equal(bad("data:image/png;base64,"), false);
  assert.equal(bad("data:image/jpeg;base64," + makePng(10, 10).toString("base64")), false);
  assert.equal(bad("data:text/html;base64,PHNjcmlwdD4="), false);
  assert.equal(bad("DATA:image/png;base64," + makePng(10, 10).toString("base64")), false);
  assert.equal(bad("data:image/png;base64,!!!!" + makePng(10, 10).toString("base64")), false);
  assert.equal(bad("data:image/png;base64," + Buffer.from("GIF89a not a png at all, just text padding").toString("base64")), false);
  assert.equal(bad(pngUrl(2161, 100)), false);
  assert.equal(bad(pngUrl(100, 2701)), false);
  assert.equal(bad(pngUrl(0, 10)), false);
  // A PNG with its end cut off
  const cut = makePng(10, 10).subarray(0, -12);
  assert.equal(bad("data:image/png;base64," + cut.toString("base64")), false);
  // Too large: refused before anything is decoded
  const huge = "data:image/png;base64," + "A".repeat(cardMain.CARD_MAX_DATA_URL_CHARS);
  assert.deepEqual(cardMain.validateCardDataUrl(huge), { ok: false, error: "too-large" });
});

// ---------- IPC handlers ----------

function fakeElectron(opts = {}) {
  const handlers = new Map();
  const log = [];
  const deps = {
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    nativeImage: {
      createFromDataURL: (url) => {
        const v = cardMain.validateCardDataUrl(url);
        return { isEmpty: () => !v.ok, getSize: () => ({ width: v.width, height: v.height }) };
      }
    },
    clipboard: { writeImage: (img) => log.push(["writeImage", img.getSize()]) },
    dialog: {
      showSaveDialog: async (...args) => {
        const options = args[args.length - 1];
        log.push(["showSaveDialog", options]);
        return opts.dialogResult || { canceled: true };
      }
    },
    getWindow: () => null,
    getDefaultDir: () => opts.dir || os.tmpdir()
  };
  cardMain.registerLyricCardIpc(deps);
  return { invoke: (name, ...args) => handlers.get(name)({}, ...args), log, handlers };
}

test("card:copy writes a valid card to the clipboard and refuses anything else", async () => {
  const e = fakeElectron();
  assert.deepEqual(await e.invoke("card:copy", pngUrl(1080, 1350)), { ok: true });
  assert.deepEqual(e.log[0], ["writeImage", { width: 1080, height: 1350 }]);
  for (const hostile of [undefined, null, 7, {}, "javascript:alert(1)", "data:image/png;base64,AAAA", pngUrl(4000, 4000)]) {
    const res = await e.invoke("card:copy", hostile);
    assert.equal(res.ok, false);
  }
  assert.equal(e.log.length, 1);
});

test("card:save: sanitized default name, cancel, write, never a renderer-chosen path", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumen-card-"));
  const cancel = fakeElectron({ dir });
  assert.deepEqual(await cancel.invoke("card:save", pngUrl(1080, 1350), "AC/DC: ../../x"), { ok: false, canceled: true });
  const options = cancel.log[0][1];
  assert.equal(path.dirname(options.defaultPath), dir);
  assert.equal(path.basename(options.defaultPath), "LUMEN - AC-DC - ..-..-x.png");
  assert.deepEqual(options.filters, [{ name: "PNG image", extensions: ["png"] }]);

  const target = path.join(dir, "card.png");
  const save = fakeElectron({ dir, dialogResult: { canceled: false, filePath: target } });
  const res = await save.invoke("card:save", pngUrl(1080, 1350), { evil: true });
  assert.deepEqual(res, { ok: true, name: "card.png" });
  assert.deepEqual(fs.readFileSync(target), makePng(1080, 1350));
  assert.equal(path.basename(save.log[0][1].defaultPath), "LUMEN - Lyric card.png");

  // A path without .png gets it, and an existing file is never overwritten silently
  fs.writeFileSync(path.join(dir, "taken.png"), "keep");
  const noExt = fakeElectron({ dir, dialogResult: { canceled: false, filePath: path.join(dir, "taken") } });
  assert.deepEqual(await noExt.invoke("card:save", pngUrl(10, 10), "x"), { ok: false, error: "exists" });
  assert.equal(fs.readFileSync(path.join(dir, "taken.png"), "utf8"), "keep");

  // Invalid data never opens the dialog
  const bad = fakeElectron({ dir });
  assert.equal((await bad.invoke("card:save", "data:image/png;base64,AAAA", "x")).ok, false);
  assert.equal(bad.log.length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("card:save refuses a second save while its dialog is open", async () => {
  let release;
  const e = fakeElectron();
  e.handlers.get("card:save"); // registered
  const deps = {
    ipcMain: { handle: (name, fn) => e.handlers.set(name + ":slow", fn) },
    nativeImage: { createFromDataURL: () => ({ isEmpty: () => false, getSize: () => ({ width: 10, height: 10 }) }) },
    clipboard: {},
    dialog: { showSaveDialog: () => new Promise((r) => { release = r; }) },
    getWindow: () => null,
    getDefaultDir: () => ""
  };
  cardMain.registerLyricCardIpc(deps);
  const first = e.handlers.get("card:save:slow")({}, pngUrl(10, 10), "a");
  assert.deepEqual(await e.handlers.get("card:save:slow")({}, pngUrl(10, 10), "b"), { ok: false, error: "busy" });
  release({ canceled: true });
  assert.deepEqual(await first, { ok: false, canceled: true });
});
