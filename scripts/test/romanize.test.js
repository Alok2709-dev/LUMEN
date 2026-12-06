// LUMEN 4.2 — Hinglish lyrics: unit tests for src/romanize.js
// LUMEN by Alok Shukla
// Run: node --test scripts/test/
//
// The accuracy table (romanize-table.json) holds single words and lyric-style
// lines written for LUMEN (no song lyrics are copied). Its "dev" part was used
// while writing the rules; the "test" part was held out and only measured.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..", "..");
const R = require(path.join(ROOT, "src", "romanize.js"));
const table = require("./romanize-table.json");

const DEVA = /[\u0900-\u097F]/;
const words = (s) => s.split(/\s+/).filter(Boolean);
const accepts = (acc, got) => acc.split("|").some((a) => a.toLowerCase() === String(got).toLowerCase());
const ch = (...codes) => String.fromCodePoint(...codes);

// ---------------------------------------------------------------- the table

test("table: at least 400 words and 60 lines, dev and test parts disjoint", () => {
  const allWords = [...table.words.dev, ...table.words.test];
  const allPhrases = [...table.phrases.dev, ...table.phrases.test];
  assert.ok(allWords.length >= 400, `words: ${allWords.length}`);
  assert.ok(allPhrases.length >= 60, `phrases: ${allPhrases.length}`);
  assert.ok(table.words.test.length >= 100 && table.phrases.test.length >= 20, "held-out part too small");
  for (const [deva, acc] of allWords) {
    assert.equal(typeof deva, "string");
    assert.ok(DEVA.test(deva), deva);
    assert.match(acc, /^[a-z]+(\|[a-z]+)*$/, `${deva}: ${acc}`);
  }
  for (const [line, acc] of allPhrases) {
    assert.ok(DEVA.test(line), line);
    assert.equal(words(acc).length, words(line).length, `accepted words must match the line: ${line}`);
  }
  const devWords = new Set(table.words.dev.map(([d]) => d));
  const devLines = new Set(table.phrases.dev.map(([l]) => l));
  assert.equal(table.words.test.filter(([d]) => devWords.has(d)).length, 0, "a test word is also in dev");
  assert.equal(table.phrases.test.filter(([l]) => devLines.has(l)).length, 0, "a test line is also in dev");
  assert.equal(new Set(allWords.map(([d]) => d)).size, allWords.length, "duplicate words");
});

// ---------------------------------------------------------------- accuracy

function wordAccuracy(rows) {
  let ok = 0;
  const misses = [];
  for (const [deva, acc] of rows) {
    const got = R.romanizeWord(deva);
    if (accepts(acc, got)) ok++;
    else misses.push(`${deva} -> ${got} (want ${acc})`);
  }
  return { ok, n: rows.length, rate: ok / rows.length, misses };
}

function phraseAccuracy(rows) {
  let ok = 0;
  let n = 0;
  const misses = [];
  for (const [line, acc] of rows) {
    const got = words(R.toLatin(line));
    const want = words(acc);
    want.forEach((a, i) => {
      n++;
      if (accepts(a, got[i])) ok++;
      else misses.push(`${got[i]} (want ${a}) in: ${line}`);
    });
  }
  return { ok, n, rate: ok / n, misses };
}

function report(t, label, r) {
  t.diagnostic(`${label}: ${r.ok}/${r.n} = ${(100 * r.rate).toFixed(1)}%`);
  for (const m of r.misses) t.diagnostic(`  miss: ${m}`);
}

test("accuracy: dev words and dev lines (the part the rules were written on)", (t) => {
  const w = wordAccuracy(table.words.dev);
  const p = phraseAccuracy(table.phrases.dev);
  report(t, "dev words", w);
  report(t, "dev line words", p);
  assert.ok(w.rate >= 0.98, `dev words ${w.rate}`);
  assert.ok(p.rate >= 0.98, `dev line words ${p.rate}`);
});

test("accuracy: held-out words and lines reach the 90% target", (t) => {
  const w = wordAccuracy(table.words.test);
  const p = phraseAccuracy(table.phrases.test);
  report(t, "held-out words", w);
  report(t, "held-out line words", p);
  assert.ok(w.rate >= 0.9, `held-out words ${w.rate}`);
  assert.ok(p.rate >= 0.9, `held-out line words ${p.rate}`);
});

test("accuracy without the nukta word list (rules only) is reported", (t) => {
  const { options } = R._internals;
  options.restoreNukta = false;
  try {
    report(t, "held-out words, rules only", wordAccuracy(table.words.test));
    report(t, "dev words, rules only", wordAccuracy(table.words.dev));
  } finally {
    options.restoreNukta = true;
  }
  assert.equal(R.romanizeWord("आवाज"), "aawaaz"); // list back on
});

// ---------------------------------------------------------------- word count

test("toLatin keeps the number of words of every table line", () => {
  for (const [line] of [...table.phrases.dev, ...table.phrases.test]) {
    const out = R.toLatin(line);
    assert.equal(words(out).length, words(line).length, `${line} -> ${out}`);
    assert.ok(!DEVA.test(out), `Devanagari left in: ${out}`);
  }
});

test("toLatin keeps word count and whitespace on random mixed lines (fuzz)", () => {
  let seed = 0x2f6e2b1;
  const rand = (n) => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return (seed >>> 8) % n;
  };
  const pool = [
    ...table.words.dev.slice(0, 120).map(([d]) => d),
    "Love", "you", "baby", "OK", "2026", "...", "—", "(", ")", "!", "?", "♪",
    "दिल,", "(प्यार)", "\u201Cतुम\u201D", "है।", "॥", "२०", "ॐ", "दिल-ए-नादान", "yaar-यारा",
    "क" + ch(0x094D, 0x200D) + "ष", ch(0x095B) + "\u093F\u0902दगी", "ज" + ch(0x093C) + "\u093F\u0902दगी"
  ];
  const spaces = [" ", " ", " ", "  ", "\t", " \u00A0"];
  for (let i = 0; i < 400; i++) {
    const n = 1 + rand(12);
    let line = rand(4) === 0 ? " " : "";
    for (let k = 0; k < n; k++) line += (k ? spaces[rand(spaces.length)] : "") + pool[rand(pool.length)];
    if (rand(4) === 0) line += "  ";
    const out = R.toLatin(line);
    assert.equal(out.split(/(\s+)/).length, line.split(/(\s+)/).length, `${JSON.stringify(line)} -> ${JSON.stringify(out)}`);
    assert.deepEqual(out.match(/\s+/g), line.match(/\s+/g), "whitespace changed");
    assert.ok(!DEVA.test(out), `Devanagari left in: ${out}`);
    for (const w of words(out)) assert.ok(w.length > 0);
  }
});

// ---------------------------------------------------------------- behaviour

test("text without Devanagari is returned unchanged", () => {
  for (const s of ["", " ", "We dance until the morning light", "Café 😊 — ¿qué?", "東京", "2026", "\n"]) {
    assert.equal(R.toLatin(s), s);
    assert.equal(R.hasDevanagari(s), false);
  }
});

test("mixed lines: Latin words stay as written, Hindi words are romanized", () => {
  assert.equal(R.toLatin("Love you यारा, रुक जा"), "Love you yaara, ruk ja");
  assert.equal(R.toLatin("baby तू"), "baby tu");
  assert.equal(R.toLatin("yaar-यारा"), "yaar-yaara");
});

test("the line's first letter is capitalised, nothing else", () => {
  assert.equal(R.toLatin("दिल की बातें आज कह दो"), "Dil ki baatein aaj keh do");
  assert.equal(R.toLatin("\u201Cदिल\u201D की"), "\u201CDil\u201D ki");
  assert.equal(R.toLatin("(दिल) की"), "(Dil) ki");
  assert.equal(R.romanizeWord("दिल"), "dil");
});

test("dandas, digits, OM and joiners", () => {
  assert.equal(R.toLatin("दिल है।"), "Dil hai");
  assert.equal(R.toLatin("दिल है ॥"), "Dil hai ."); // a danda alone keeps its word slot
  assert.equal(R.toLatin("२०२६ में"), "2026 mein");
  assert.equal(R.toLatin("ॐ शांति"), "Om shaanti");
  assert.equal(R.romanizeWord("क" + ch(0x094D, 0x200D) + "ष"), "ksh");
  // precomposed and decomposed nukta letters spell the same
  assert.equal(R.romanizeWord(ch(0x095B) + "\u093F\u0902दगी"), "zindagi");
  assert.equal(R.romanizeWord("ज" + ch(0x093C) + "\u093F\u0902दगी"), "zindagi");
});

test("non-string input never throws", () => {
  for (const v of [null, undefined, 42, {}, [], true]) {
    assert.equal(R.toLatin(v), "");
    assert.equal(R.romanizeWord(v), "");
    assert.equal(R.hasDevanagari(v), false);
  }
  assert.equal(R.createLineCache(5).get(null), "");
});

test("line cache: capped, insertion-order eviction, same answers as toLatin", () => {
  const cache = R.createLineCache(3);
  const lines = table.phrases.dev.slice(0, 6).map(([l]) => l);
  for (const l of lines) assert.equal(cache.get(l), R.toLatin(l));
  assert.equal(cache.size, 3);
  assert.equal(cache.get(lines[5]), R.toLatin(lines[5])); // a hit does not grow it
  assert.equal(cache.size, 3);
  cache.clear();
  assert.equal(cache.size, 0);
  const big = R.createLineCache(1e9);
  for (let i = 0; i < 5200; i++) big.get(`line ${i}`);
  assert.equal(big.size, 5000);
  const dflt = R.createLineCache();
  for (let i = 0; i < 450; i++) dflt.get(`line ${i}`);
  assert.equal(dflt.size, 400);
});

test("romanizing is cheap (a lyric line well under a millisecond)", () => {
  const lines = [...table.phrases.dev, ...table.phrases.test].map(([l]) => l);
  const start = process.hrtime.bigint();
  let n = 0;
  for (let round = 0; round < 25; round++) for (const l of lines) { R.toLatin(l); n++; }
  const msPerLine = Number(process.hrtime.bigint() - start) / 1e6 / n;
  assert.ok(msPerLine < 1, `${msPerLine.toFixed(3)} ms per line`);
});

// ---------------------------------------------------------------- settings (main.js)

test("main.js: lyricRomanize defaults to off and only off / latin / both pass the validator", () => {
  const src = fs.readFileSync(path.join(ROOT, "main.js"), "utf8");
  assert.match(src, /^\s*lyricRomanize: "off",/m, "default must be off");
  const modes = src.match(/^const LYRIC_ROMANIZE_MODES = (\[[^\]]*\]);/m);
  const validator = src.match(/^\s*lyricRomanize: (\(v\) => \(LYRIC_ROMANIZE_MODES\.includes\(v\) \? v : undefined\)),/m);
  assert.ok(modes && validator, "LYRIC_ROMANIZE_MODES or the lyricRomanize validator not found");
  const check = vm.runInNewContext(`const LYRIC_ROMANIZE_MODES = ${modes[1]}; (${validator[1]})`);
  for (const ok of ["off", "latin", "both"]) assert.equal(check(ok), ok);
  for (const bad of ["", "Latin", "hinglish", "on", null, undefined, 1, true, ["latin"], { v: "both" }, "both "]) {
    assert.equal(check(bad), undefined, JSON.stringify(bad));
  }
  assert.match(src, /if \(!LYRIC_ROMANIZE_MODES\.includes\(settings\.lyricRomanize\)\) settings\.lyricRomanize = "off";/,
    "a hand-edited settings file must fall back to off");
});

// ---------------------------------------------------------------- review regressions

test("review: intezaar (any nukta form), r + vocalic r, NFC exception keys", () => {
  for (const w of ["इंतज़ार", "इंतजार", "इन्तज़ार", "इन्तजार", ch(0x907, 0x902, 0x924, 0x95b, 0x93e, 0x930)]) {
    assert.equal(R.romanizeWord(w), "intezaar", w);
  }
  assert.equal(R.toLatin("तेरा इंतज़ार है"), "Tera intezaar hai");
  // र + ृ is "ri" (not "rri"); other consonants keep "ri"
  assert.equal(R.romanizeWord("श्रृंगार"), "shringaar");
  assert.equal(R.romanizeWord("कृपा"), "kripa");
  assert.equal(R.romanizeWord("प्रकृति"), "prakriti");
  // A precomposed nukta letter (U+0958 qa) still finds its exception
  assert.equal(R.romanizeWord(ch(0x907, 0x936, 0x94d, 0x958)), "ishq");
});
