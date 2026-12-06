/* ==========================================================================
   LUMEN 4.2 — Hinglish lyrics (Devanagari -> romanized Hindi)
   LUMEN by Alok Shukla
   --------------------------------------------------------------------------
   Turns Hindi / Urdu lyrics written in Devanagari into the Latin spelling
   people use when they type Hindi ("dil", "pyaar", "zindagi", "main tumse").
   Rule-based and offline. It is a display aid only: LUMEN keeps the lyric
   timing of the original line, and text in any other script (English words,
   punctuation, numbers, emoji) passes through unchanged.

   Word count is preserved: toLatin() maps every whitespace-separated token to
   exactly one token, so the renderer's word-by-word highlight (which times
   the sung word by its index) lines up with the original line.

   How a word is spelled:
     1. Parse it into units: consonant (+ nukta) with its vowel (the inherent
        "a", a vowel sign, or none after a virama), independent vowels, and
        nasal (anusvara / chandrabindu) and visarga marks.
     2. Drop the inherent "a" where Hindi speech drops it (schwa deletion):
        - at the end of a word (kamal, not kamala), except one-consonant words
          ("na") and final conjuncts with r / y / v ("mitra", "satya");
        - in the middle, in the context  vowel C a C vowel, right to left
          ("dilbar", "aasmaan"), never before an h that would read as a
          digraph ("dopahar", not "dophar");
        - morphology: a consonant-initial ending (-na, -ne, -ta, -te, -ko,
          -se ...) attaches to a stem that is treated as a word of its own
          ("samajh-na", "chamak-te"); a vowel ending lets the stem's last
          "a" drop ("lahar" + "ein" -> "lahrein", "sapan" + "e" -> "sapne")
          but not after a cluster ("dhadkan" + "ein" -> "dhadkanein");
        - the prefix be- keeps the next "a" ("beqaraar", "bewafa").
     3. Spell with everyday Hinglish conventions: "aa" in the first syllable
        and in closed syllables, "a" in later open ones (pyaar, deewana,
        mera); "ee" / "oo" inside a word, "i" / "u" at its end (zindagi,
        aansu); "ein" for a final nasal e (baatein, mein); "eh" for an "a"
        before a silent h (kehna, pehla); n / m (before p, b, m) for nasals;
        z, f, q, kh, gh for the nukta letters.
     4. A short list of very common words the rules spell differently from
        how people write them (main, hain, nahin, yeh, woh, kyun ...).

   Public API (window.LumenRomanize in the browser, module.exports in Node):
     toLatin(text)            -> string  (whole lyric line, word count kept)
     romanizeWord(word)       -> string  (one Devanagari word)
     hasDevanagari(text)      -> boolean
     createLineCache(limit?)  -> { get(text), clear(), size }  capped Map cache
   ========================================================================== */

(function (root) {
  "use strict";

  const CONSONANTS = {
    "क": "k", "ख": "kh", "ग": "g", "घ": "gh", "ङ": "n",
    "च": "ch", "छ": "chh", "ज": "j", "झ": "jh", "ञ": "n",
    "ट": "t", "ठ": "th", "ड": "d", "ढ": "dh", "ण": "n",
    "त": "t", "थ": "th", "द": "d", "ध": "dh", "न": "n",
    "प": "p", "फ": "ph", "ब": "b", "भ": "bh", "म": "m",
    "य": "y", "र": "r", "ल": "l", "व": "v", "ळ": "l",
    "श": "sh", "ष": "sh", "स": "s", "ह": "h",
    "ऩ": "n", "ऱ": "r", "ऴ": "l"
  };

  // Consonant + nukta (NFC turns the precomposed letters U+0958..U+095F into base + nukta)
  const NUKTA = { "क": "q", "ख": "kh", "ग": "gh", "ज": "z", "झ": "zh", "ड": "d", "ढ": "dh", "फ": "f", "य": "y" };

  // Vowels by key; independent letters and vowel signs share the keys
  const INDEPENDENT_VOWELS = {
    "अ": "a", "आ": "aa", "इ": "i", "ई": "ee", "उ": "u", "ऊ": "oo", "ऋ": "ri", "ॠ": "ri", "ऌ": "li",
    "ए": "e", "ऐ": "ai", "ओ": "o", "औ": "au", "ऑ": "o", "ऍ": "e", "ऎ": "e", "ऒ": "o", "ॲ": "e"
  };
  const VOWEL_SIGNS = {
    "\u093E": "aa", "\u093F": "i", "\u0940": "ee", "\u0941": "u", "\u0942": "oo",
    "\u0943": "ri", "\u0944": "ri", "\u0962": "li", "\u0947": "e", "\u0948": "ai",
    "\u094B": "o", "\u094C": "au", "\u0949": "o", "\u0945": "e", "\u0946": "e", "\u094A": "o"
  };

  const VIRAMA = "\u094D";
  const NUKTA_SIGN = "\u093C";
  const ANUSVARA = "\u0902";
  const CHANDRABINDU = "\u0901";
  const VISARGA = "\u0903";
  const OM = "ॐ";
  const LABIALS = new Set(["प", "फ", "ब", "भ", "म"]);
  // Romanized as one letter that would read as an aspirate if an "h" followed it
  const DIGRAPH_BEFORE_H = new Set(["k", "g", "c", "p", "b"]);
  const LONG_VOWELS = new Set(["aa", "ee", "oo", "e", "ai", "o", "au"]);
  const FRONT_VOWELS = new Set(["i", "ee", "e"]);
  const W_AFTER = new Set(["a", "aa", "ee"]);
  const DIGITS = "०१२३४५६७८९";

  // Very common words the rules spell differently from everyday Hinglish
  const EXCEPTIONS = {
    "यह": "yeh", "वह": "woh", "वो": "woh", "माँ": "maa", "मां": "maa",
    "हूँ": "hoon", "हूं": "hoon", "क्यूँ": "kyun", "क्यूं": "kyun", "क्यों": "kyun",
    "मैं": "main", "हैं": "hain", "नहीं": "nahin", "कहीं": "kahin",
    "और": "aur", "ज्ञान": "gyaan", "कृष्ण": "krishna", "धर्म": "dharam",
    "करम": "karam", "शुक्रिया": "shukriya", "इश्क़": "ishq", "इश्क": "ishq",
    "हम": "hum", "हमसफ़र": "humsafar", "हमसफर": "humsafar", "मैंने": "maine",
    "जीवन": "jeevan", "बेहतर": "behtar", "सिंह": "singh",
    // intezaar, the way the word is typed (the rules give "intazaar")
    "इंतज़ार": "intezaar", "इंतजार": "intezaar", "इन्तज़ार": "intezaar", "इन्तजार": "intezaar"
  };
  // Keys are looked up after NFC (which splits ज़ / फ़ / क़ … into letter + nukta)
  for (const key of Object.keys(EXCEPTIONS)) {
    const nfc = key.normalize("NFC");
    if (nfc !== key && !Object.prototype.hasOwnProperty.call(EXCEPTIONS, nfc)) EXCEPTIONS[nfc] = EXCEPTIONS[key];
  }

  // Urdu words that lyric sites often write without their nukta: restored before
  // spelling (जिंदगी -> zindagi, सफर -> safar, not "jindagi" / "saphar").
  // Matched on the word with every nukta removed, alone or plus a plural / case
  // ending. Only ज़ / फ़ words: without the nukta ख़ ग़ क़ still read well (khushi, gam).
  const NUKTA_WORDS = (
    "ज़िंदगी ज़िन्दगी ज़िंदगानी ज़रा ज़माना ज़माने ज़मीं ज़मीन नज़र नज़ारा नज़ारे नज़राना आवाज़ " +
    "इंतज़ार अंदाज़ ज़ुल्फ़ ज़ख़्म ज़ख़्मी ज़हर ज़हरीला ज़ुबां ज़ुबाँ ज़ुबान ज़ालिम ज़रूरत ज़रूरी " +
    "नाज़ आज़ाद मज़ा मज़े हज़ार बाज़ार गुज़र गुज़रा गुज़रे गुज़री गुज़ारा गुज़ारिश रोज़ अज़ीज़ " +
    "मिज़ाज ज़िक्र जज़्बात जज़्बा ज़ंजीर नज़दीक नज़दीकियाँ इजाज़त कागज़ ज़रिया लफ़्ज़ अल्फ़ाज़ " +
    "ज़ोर ज़्यादा ज़िद ज़िद्दी ज़मीर शहज़ादी शहज़ादा ज़ेवर ज़र्रा ज़ाहिर ज़ायका राज़ी " +
    "सफ़र वफ़ा बेवफ़ा बेवफ़ाई फ़ासला फ़ासले फ़िक्र फ़ितरत फ़रियाद फ़ना फ़िज़ा फ़िज़ाएँ " +
    "तोहफ़ा मुसाफ़िर महफ़िल सिर्फ़ तरफ़ अफ़साना कफ़न गुफ़्तगू फ़ुर्सत फ़ैसला फ़लक फ़िदा " +
    "फ़र्ज़ दफ़ा तारीफ़ इंसाफ़ ख़िलाफ़ माफ़ माफ़ी साफ़ फ़रिश्ता फ़रिश्ते फ़कीर फ़िराक़"
  ).split(" ");
  const NUKTA_ENDINGS = ["", "\u0947\u0902", "\u094B\u0902", "\u0947", "\u0940", "\u093E", "\u094B", "\u0940\u0902"];
  const NUKTA_RESTORE = new Map();
  for (const w of NUKTA_WORDS) {
    const full = w.normalize("NFC");
    const bare = full.replace(/\u093C/g, "");
    if (bare !== full && !NUKTA_RESTORE.has(bare)) NUKTA_RESTORE.set(bare, full);
  }

  function restoreNukta(word) {
    const bare = word.replace(/\u093C/g, "");
    for (const ending of NUKTA_ENDINGS) {
      if (ending && (!bare.endsWith(ending) || bare.length <= ending.length)) continue;
      const stem = ending ? bare.slice(0, -ending.length) : bare;
      const full = NUKTA_RESTORE.get(stem);
      if (full) return full + ending;
    }
    return word;
  }

  // Consonant-initial endings: the stem before them is spelled as a word of its
  // own (samajh + na, chamak + te, hum + ko, tum + se). Keyed by the ending's
  // consonant, valued by the vowels it takes.
  const CONSONANT_ENDINGS = {
    "न": ["aa", "e", "ee", "i"], // karna, karne, karni
    "त": ["aa", "e", "ee", "i"], // chalta, chalte, chalti
    "क": ["o", "e"],             // humko, karke
    "स": ["e"]                   // tumse, mujhse
  };

  const DEVANAGARI_RE = /[\u0900-\u097F\uA8E0-\uA8FF\u1CD0-\u1CFF]/;
  // A run of Devanagari letters / signs / digits inside a token (dandas are punctuation)
  const RUN_RE = /[\u0900-\u0963\u0966-\u097F\uA8E0-\uA8FF\u1CD0-\u1CFF\u200C\u200D]+/g;
  const DANDA_RE = /[\u0964\u0965]/g;

  function hasDevanagari(text) {
    return typeof text === "string" && DEVANAGARI_RE.test(text);
  }

  // ------------------------------------------------------------------ parse
  // A word becomes a list of units:
  //   { t: "C", base, roman, v: "a" | vowel key | null (virama), nasal, visarga, nukta }
  //   { t: "V", v: vowel key, nasal, visarga }
  //   { t: "D", roman }   (digits, OM)
  function parse(word) {
    const chars = Array.from(word);
    const units = [];
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      if (CONSONANTS[ch]) {
        const unit = { t: "C", base: ch, roman: CONSONANTS[ch], v: "a", nasal: false, visarga: false, nukta: false, keep: false };
        if (chars[i + 1] === NUKTA_SIGN) {
          unit.roman = NUKTA[ch] || unit.roman;
          unit.nukta = true;
          i++;
        }
        units.push(unit);
        continue;
      }
      if (INDEPENDENT_VOWELS[ch]) {
        units.push({ t: "V", v: INDEPENDENT_VOWELS[ch], nasal: false, visarga: false });
        continue;
      }
      const last = units[units.length - 1];
      if (ch === VIRAMA) {
        if (last && last.t === "C") {
          last.v = null;
          last.virama = true; // written conjunct (not a dropped "a")
        }
        continue;
      }
      if (VOWEL_SIGNS[ch]) {
        if (last && last.t === "C" && last.v === "a") last.v = VOWEL_SIGNS[ch];
        continue;
      }
      if (ch === ANUSVARA || ch === CHANDRABINDU) {
        if (last && last.t !== "D") last.nasal = true;
        continue;
      }
      if (ch === VISARGA) {
        if (last && last.t !== "D") last.visarga = true;
        continue;
      }
      if (ch === OM) {
        units.push({ t: "D", roman: "om" });
        continue;
      }
      const digit = DIGITS.indexOf(ch);
      if (digit >= 0) {
        units.push({ t: "D", roman: String(digit) });
        continue;
      }
      // Avagraha, stray nukta, Vedic accents, ZWJ / ZWNJ: not spelled
    }
    return units;
  }

  // ------------------------------------------------------------------ schwa deletion
  function hasVowel(unit) {
    return !!unit && (unit.t === "V" || (unit.t === "C" && unit.v !== null));
  }

  function isCandidate(u) {
    return !!u && u.t === "C" && u.v === "a" && !u.nasal && !u.visarga && !u.keep;
  }

  // May the inherent "a" of units[i] go (vowel C a C vowel)?
  function medialDeletable(units, i) {
    const u = units[i];
    if (!isCandidate(u) || i < 1) return false;
    const before = units[i - 1];
    const next = units[i + 1];
    // Must follow a vowel directly (a nasal vowel already closes its syllable: sangat)
    if (!hasVowel(before) || before.nasal || before.t === "D") return false;
    // ... and be followed by exactly one consonant that carries a vowel
    if (!next || next.t !== "C" || next.v === null) return false;
    // "p" + "h" would read as "ph": dopahar, not dophar
    if (next.base === "ह" && DIGRAPH_BEFORE_H.has(u.roman)) return false;
    return true;
  }

  // Schwa deletion for units[0..end) spelled as a word of its own
  function deleteSchwas(units, end) {
    const n = end === undefined ? units.length : end;
    if (!n) return;
    const last = units[n - 1];
    if (n > 1 && last.t === "C" && last.v === "a" && !last.nasal && !last.visarga) {
      const prev = units[n - 2];
      const conjunct = prev && prev.t === "C" && prev.v === null;
      const keep = conjunct && (last.base === "र" || last.base === "य" || last.base === "व");
      if (!keep) last.v = null;
    }
    for (let i = n - 2; i >= 1; i--) {
      if (medialDeletable(units, i)) units[i].v = null;
    }
  }

  // ------------------------------------------------------------------ spell
  // Hinglish writes "aa" in a word's first syllable and in closed syllables
  // (pyaar, aasmaan, intezaar) but "a" in later open ones (deewana, hamara)
  function longAa(units, i, firstVowelIndex) {
    const u = units[i];
    const next = units[i + 1];
    if (i === firstVowelIndex) return true;
    if (u.nasal) return true;
    return !!next && next.t === "C" && next.v === null;
  }

  function spellVowel(units, i, firstVowelIndex) {
    const u = units[i];
    const prev = units[i - 1];
    const next = units[i + 1];
    const isLast = i === units.length - 1;
    const afterVowel = u.t === "V" && hasVowel(prev);
    const key = u.v;
    let vowel;
    switch (key) {
      case "a":
        // kah-na -> kehna, rah-te -> rehte, pah-la -> pehla, and the verbs keh / reh / beh;
        // not at the end of a longer word (subah, tarah)
        vowel = u.t === "C" && next && next.base === "ह" && next.v === null &&
          (i + 1 < units.length - 1 || units.length === 2) ? "e" : "a";
        break;
      case "aa":
        vowel = (isLast && !u.nasal) || !longAa(units, i, firstVowelIndex) ? "a" : "aa";
        // a word that is just "aa" (the verb "come")
        if (units.length === 1 && u.t === "V") vowel = "aa";
        break;
      case "ee":
        vowel = isLast ? "i" : "ee";
        if (afterVowel) vowel = "i"; // bhai, judai, gai
        break;
      case "oo":
        vowel = isLast && !u.nasal ? "u" : "oo";
        if (afterVowel) vowel = "u"; // paaun, gaaun
        break;
      case "e":
        vowel = afterVowel ? "ye" : "e"; // aaye, gaye, liye, jaayein
        if (u.nasal) vowel += isLast ? "i" : ""; // baatein, mein; karenge
        break;
      case "ri":
        // र + ृ is "ri", not "rri" (shringaar)
        vowel = u.t === "C" && u.base === "र" ? "i" : "ri";
        break;
      default:
        vowel = key || "";
    }
    return vowel;
  }

  function spell(units) {
    let out = "";
    const firstVowelIndex = units.findIndex((x) => hasVowel(x));
    const urdu = units.some((x) => x.nukta);
    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      if (u.t === "D") {
        out += u.roman;
        continue;
      }
      if (u.t === "C") {
        let roman = u.roman;
        const prev = units[i - 1];
        if (u.base === "व" && !u.nukta) roman = spellVa(units, i, urdu);
        // ज + virama + ञ is "gy" (gyaan)
        if (u.base === "ञ" && prev && prev.base === "ज" && prev.v === null) {
          out = out.slice(0, -1) + "g";
          roman = "y";
        }
        // च + virama + छ is "chh", not "chchh" (achha, ichha)
        if (u.base === "छ" && prev && prev.base === "च" && prev.v === null) {
          out = out.slice(0, -2);
        }
        out += roman;
        if (u.v === null) {
          if (u.visarga) out += "h";
          continue;
        }
      }
      out += spellVowel(units, i, firstVowelIndex);
      if (u.nasal) out += nasalFor(units, i);
      // visarga: "h" at the end (atah), silent before a consonant (dukh)
      if (u.visarga && i === units.length - 1) out += "h";
    }
    return out;
  }

  function nasalFor(units, i) {
    const next = units[i + 1];
    return next && next.t === "C" && LABIALS.has(next.base) ? "m" : "n";
  }

  // व is "w" after a consonant (swar, khwaab, bhagwan; but parvat), between
  // a / aa / ee and a / aa / o / u (hawa, sawaal, deewana; but kavita, shivaay,
  // devta) and at the start of an Urdu word (wafa, waqt: it has a nukta letter);
  // "v" elsewhere (vishwas, varsha, gaanv)
  function spellVa(units, i, urdu) {
    const prev = units[i - 1];
    const u = units[i];
    if (!prev) return urdu && u.v !== null && !FRONT_VOWELS.has(u.v) ? "w" : "v";
    if (prev.t === "C" && prev.v === null) return prev.virama && prev.base === "र" ? "v" : "w";
    if (u.v === null || FRONT_VOWELS.has(u.v)) return "v";
    if (prev.t === "V" || prev.t === "C") return W_AFTER.has(prev.v) && !prev.nasal ? "w" : "v";
    return "v";
  }

  // ------------------------------------------------------------------ words
  function romanizeWord(word) {
    if (typeof word !== "string" || !hasDevanagari(word)) return typeof word === "string" ? word : "";
    let clean = word.normalize("NFC").replace(/[\u200C\u200D]/g, "");
    if (Object.prototype.hasOwnProperty.call(EXCEPTIONS, clean)) return EXCEPTIONS[clean];
    if (options.restoreNukta) clean = restoreNukta(clean);
    const units = parse(clean);
    if (!units.length) return "";
    const n = units.length;
    // बे- ("without") is a prefix: its next syllable keeps its vowel (beqaraar, bewafa)
    if (clean.startsWith("बे") && n >= 3 && units[1].t === "C") units[1].keep = true;

    const last = units[n - 1];
    const beforeLast = units[n - 2];
    const consonantEnding = n >= 3 && last.t === "C" && !last.nasal &&
      Object.prototype.hasOwnProperty.call(CONSONANT_ENDINGS, last.base) &&
      CONSONANT_ENDINGS[last.base].includes(last.v) && hasVowel(beforeLast) &&
      // a stem ending in a cluster keeps its own last syllable (kalpana, mohabbaton)
      !(beforeLast.t === "C" && beforeLast.v === "a" && units[n - 3].t === "C" && units[n - 3].v === null);

    if (consonantEnding) {
      deleteSchwas(units, n - 1);
    } else if (n >= 3 && last.t === "C" && last.v !== null && last.v !== "a" &&
      !(beforeLast.base === "ह" && isCandidate(beforeLast) && isCandidate(units[n - 3]))) {
      // stem + vowel ending on its last consonant: spell the stem as a word, then
      // let its last "a" drop before the ending (sapan + e -> sapne, makhmal + i ->
      // makhmali) unless a cluster precedes it (dhadkan + ein -> dhadkanein). The
      // plural endings -ein / -on keep it after a long vowel (baadal + on ->
      // baadalon, chaahat + ein -> chaahatein). "C a h a C + vowel" skips this:
      // the "a" after h is the one that goes (sunahra -> sunehra, lahrein).
      const { v: vowel, nasal, visarga } = last;
      last.v = "a";
      last.nasal = false;
      last.visarga = false;
      deleteSchwas(units);
      Object.assign(last, { v: vowel, nasal, visarga });
      const before = units[n - 3];
      const plural = nasal && (vowel === "e" || vowel === "o");
      const keep = plural && !!before && LONG_VOWELS.has(before.v);
      if (!keep && medialDeletable(units, n - 2)) units[n - 2].v = null;
    } else {
      deleteSchwas(units);
    }
    return spell(units);
  }

  // ------------------------------------------------------------------ lines
  // One output token per input token (whitespace kept as is), so word timing by
  // index still matches. Only Devanagari runs change; the line's first letter is
  // capitalised when the line starts with a romanized word.
  function toLatin(text) {
    if (typeof text !== "string") return "";
    if (!hasDevanagari(text)) return text;
    const parts = text.split(/(\s+)/);
    let first = true;
    for (let p = 0; p < parts.length; p++) {
      const token = parts[p];
      if (!token || /^\s+$/.test(token)) continue;
      if (!hasDevanagari(token)) {
        first = false;
        continue;
      }
      let out = token.replace(RUN_RE, (run) => romanizeWord(run)).replace(DANDA_RE, "");
      if (!out) out = /[।॥]/.test(token) && token.replace(DANDA_RE, "") === "" ? "." : token;
      // capitalise only a romanized first word ("yaar-यारा" keeps its Latin "y")
      const lead = token.match(/^[^\p{L}\p{N}]*(.)/u);
      if (first && lead && DEVANAGARI_RE.test(lead[1])) {
        out = out.replace(/^([^A-Za-z]*)([a-z])/, (_m, before, letter) => before + letter.toUpperCase());
      }
      first = false;
      parts[p] = out;
    }
    return parts.join("");
  }

  // Small capped Map cache for whole lines (the renderer asks once per line change)
  function createLineCache(limit) {
    const max = Math.max(1, Math.min(5000, Number(limit) || 400));
    const map = new Map();
    return {
      get(text) {
        const key = typeof text === "string" ? text : "";
        if (map.has(key)) return map.get(key);
        const value = toLatin(key);
        if (map.size >= max) map.delete(map.keys().next().value);
        map.set(key, value);
        return value;
      },
      clear() {
        map.clear();
      },
      get size() {
        return map.size;
      }
    };
  }

  // Test hook: the evaluation reports accuracy with and without the nukta list
  const options = { restoreNukta: true };

  const LumenRomanize = {
    toLatin,
    romanizeWord,
    hasDevanagari,
    createLineCache,
    _internals: { parse, deleteSchwas, spell, restoreNukta, options, EXCEPTIONS, NUKTA_RESTORE }
  };
  if (root) root.LumenRomanize = LumenRomanize;
  if (typeof module !== "undefined" && module.exports) module.exports = LumenRomanize;
})(typeof window !== "undefined" ? window : null);
