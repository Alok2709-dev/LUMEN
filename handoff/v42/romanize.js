/* ==========================================================================
   LUMEN by Alok Shukla - Hindi (Devanagari) to Hinglish romanizer

   Turns Devanagari lyrics into the Latin spelling people use when they type
   Hindi ("dil", "pyaar", "zindagi", "main tumse"). It is a display aid only:
   lyric timing is untouched, and text in other scripts passes through as is.

   How it works:
     1. Split a Devanagari word into syllables: consonant (+ nukta) + vowel
        sign / virama, or an independent vowel, plus nasal / visarga marks.
     2. Drop the inherent "a" where Hindi speech drops it:
        - at the end of a word (kamal, not kamala), unless the word is a single
          consonant ("na") or ends in a conjunct with r / y / v ("mitra");
        - in the middle, by the V C a C V rule applied right to left
          ("karna", "samajhna", "dilbar").
     3. Spell with Hinglish conventions: aa in the middle but a at the end
        ("pyaar", "mera"), ee / i, oo / u, "mein" for म\u0947\u0902, nasal n / m.
     4. A short list of very common words that the rules get wrong.

   Public API (window.LumenRomanize, or module.exports in Node):
     romanizeLine(text)  -> string
     romanizeWord(word)  -> string
     hasDevanagari(text) -> boolean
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
    "श": "sh", "ष": "sh", "स": "s", "ह": "h"
  };

  // Consonant + nukta (both the combining form and the precomposed letters)
  const NUKTA = {
    "क": "q", "ख": "kh", "ग": "gh", "ज": "z", "ड": "d", "ढ": "dh", "फ": "f", "य": "y"
  };
  const PRECOMPOSED_NUKTA = {
    "\u0958": "क", "\u0959": "ख", "\u095A": "ग", "\u095B": "ज",
    "\u095C": "ड", "\u095D": "ढ", "\u095E": "फ", "\u095F": "य"
  };

  const INDEPENDENT_VOWELS = {
    "अ": "a", "आ": "aa", "इ": "i", "ई": "ee", "उ": "u", "ऊ": "oo",
    "ऋ": "ri", "ए": "e", "ऐ": "ai", "ओ": "o", "औ": "au", "ऑ": "o", "ऍ": "e"
  };

  const VOWEL_SIGNS = {
    "\u093E": "aa", "\u093F": "i", "\u0940": "ee", "\u0941": "u", "\u0942": "oo",
    "\u0943": "ri", "\u0947": "e", "\u0948": "ai", "\u094B": "o", "\u094C": "au",
    "\u0949": "o", "\u0945": "e"
  };

  const VIRAMA = "\u094D";
  const NUKTA_SIGN = "\u093C";
  const ANUSVARA = "\u0902";
  const CHANDRABINDU = "\u0901";
  const VISARGA = "\u0903";
  const LABIALS = new Set(["प", "फ", "ब", "भ", "म"]);
  const DIGITS = "०१२३४५६७८९";

  // Common words the rules spell differently from everyday Hinglish
  const EXCEPTIONS = {
    "यह": "yeh", "वह": "woh", "वो": "woh", "माँ": "maa", "मां": "maa",
    "हूँ": "hoon", "हूं": "hoon", "क्यूँ": "kyun", "क्यूं": "kyun", "क्यों": "kyun",
    "मैं": "main", "हैं": "hain", "नहीं": "nahin", "कहीं": "kahin",
    "और": "aur", "ज्ञान": "gyaan", "कृष्ण": "krishna", "धर्म": "dharam",
    "करम": "karam", "शुक्रिया": "shukriya", "इश्क़": "ishq", "इश्क": "ishq",
    "हम": "hum", "हमसफ़र": "humsafar", "हमसफर": "humsafar"
  };

  // Endings that attach to a stem: the stem loses its final "a" as if it were a
  // whole word (dhadkan + ein, samajh + na). Vowel-sign endings sit on the stem's
  // last consonant; syllable endings are a consonant of their own.
  const SIGN_ENDINGS = new Set(["e", "o"]); // e, o (with or without a nasal)
  const SYLLABLE_ENDINGS = {
    "न": ["aa", "e", "ee", "i"], // karna, karne, karni
    "त": ["aa", "e", "ee", "i"], // chalta, chalte, chalti
    "क": ["o"],                  // humko, tumko
    "स": ["e"]                   // tumse, mujhse
  };

  const DEVANAGARI_RE = /[\u0900-ॿ]/;
  const WORD_RE = /[\u0900-ॿ\u200C\u200D]+/g;

  function hasDevanagari(text) {
    return typeof text === "string" && DEVANAGARI_RE.test(text);
  }

  // ------------------------------------------------------------------ parse
  // A word becomes a list of units:
  //   { type: "C", base, roman, vowel: "a" | sign | null (virama), nasal, visarga }
  //   { type: "V", roman, nasal, visarga }
  function parse(word) {
    const chars = Array.from(word.normalize("NFC").replace(/[\u200C\u200D]/g, ""));
    const units = [];
    for (let i = 0; i < chars.length; i++) {
      let ch = chars[i];
      if (PRECOMPOSED_NUKTA[ch]) {
        ch = PRECOMPOSED_NUKTA[ch];
        units.push({ type: "C", base: ch, roman: NUKTA[ch], vowel: "a", nasal: false, visarga: false, nukta: true });
        continue;
      }
      if (CONSONANTS[ch]) {
        const unit = { type: "C", base: ch, roman: CONSONANTS[ch], vowel: "a", nasal: false, visarga: false, nukta: false };
        if (chars[i + 1] === NUKTA_SIGN) {
          unit.roman = NUKTA[ch] || unit.roman;
          unit.nukta = true;
          i++;
        }
        units.push(unit);
        continue;
      }
      if (INDEPENDENT_VOWELS[ch]) {
        units.push({ type: "V", roman: INDEPENDENT_VOWELS[ch], nasal: false, visarga: false });
        continue;
      }
      const last = units[units.length - 1];
      if (ch === VIRAMA) {
        if (last && last.type === "C") last.vowel = null;
        continue;
      }
      if (VOWEL_SIGNS[ch]) {
        if (last && last.type === "C" && last.vowel === "a") last.vowel = VOWEL_SIGNS[ch];
        continue;
      }
      if (ch === ANUSVARA || ch === CHANDRABINDU) {
        if (last) last.nasal = true;
        continue;
      }
      if (ch === VISARGA) {
        if (last) last.visarga = true;
        continue;
      }
      const digit = DIGITS.indexOf(ch);
      if (digit >= 0) {
        units.push({ type: "D", roman: String(digit) });
        continue;
      }
      // Danda, avagraha and anything unknown: dropped
    }
    return units;
  }

  // ------------------------------------------------------------------ schwa deletion
  function hasVowel(unit) {
    return !!unit && (unit.type === "V" || (unit.type === "C" && unit.vowel !== null));
  }

  function deleteSchwas(units) {
    const n = units.length;
    if (!n) return;
    const last = units[n - 1];

    // 1. Word-final inherent a
    if (last.type === "C" && last.vowel === "a" && !last.nasal && !last.visarga && n > 1) {
      const prev = units[n - 2];
      const conjunct = prev && prev.type === "C" && prev.vowel === null;
      const keep = conjunct && (last.base === "र" || last.base === "य" || last.base === "व");
      if (!keep) last.vowel = null;
    }

    // 2. Medial: V C a C V -> V C C V, right to left
    for (let i = n - 2; i >= 1; i--) {
      const u = units[i];
      if (u.type !== "C" || u.vowel !== "a" || u.nasal || u.visarga || u.keep) continue;
      const before = units[i - 1];
      const next = units[i + 1];
      // The consonant must follow a vowel directly (not a cluster, not a nasal coda)
      const precededByVowel = hasVowel(before) && !before.nasal;
      // ... and be followed by exactly one consonant that carries a vowel
      const singleConsonantThenVowel = next && next.type === "C" && next.vowel !== null && hasVowel(next);
      // Never create a three-consonant cluster
      if (precededByVowel && singleConsonantThenVowel && !(i >= 2 && units[i - 2] && units[i - 2].type === "C" && units[i - 2].vowel === null && before.type === "C" && before.vowel === null)) {
        u.vowel = null;
      }
    }
  }

  // ------------------------------------------------------------------ spell
  function spellVowel(sign, isLastUnit, longAa) {
    if (sign === "\u093E" || sign === "aa") return isLastUnit || !longAa ? "a" : "aa";
    if (sign === "\u0940" || sign === "ee") return isLastUnit ? "i" : "ee";
    if (sign === "\u0942" || sign === "oo") return isLastUnit ? "u" : "oo";
    return VOWEL_SIGNS[sign] || sign;
  }

  function nasalFor(units, i) {
    const next = units[i + 1];
    return next && next.type === "C" && LABIALS.has(next.base) ? "m" : "n";
  }

  // Hinglish writes "aa" in a word's first syllable and in closed syllables
  // (pyaar, aasmaan, intezaar) but "a" in later open ones (deewana, hamara)
  function longAaAt(units, i, firstVowelIndex) {
    const u = units[i];
    const next = units[i + 1];
    if (i === firstVowelIndex) return true;
    if (u.nasal) return true;
    return !!next && next.type === "C" && next.vowel === null;
  }

  function spell(units) {
    let out = "";
    const firstVowelIndex = units.findIndex((x) => hasVowel(x));
    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      const isLast = i === units.length - 1;
      if (u.type === "D") {
        out += u.roman;
        continue;
      }
      let vowel = "";
      if (u.type === "V") {
        vowel = u.roman === "aa" ? (isLast || !longAaAt(units, i, firstVowelIndex) ? "a" : "aa") : u.roman === "ee" ? (isLast ? "i" : "ee") : u.roman === "oo" ? (isLast ? "u" : "oo") : u.roman;
      } else {
        let roman = u.roman;
        const prev = units[i - 1];
        // va after a consonant cluster sounds like w: swar, dwaar
        if (u.base === "व" && prev && prev.type === "C" && prev.vowel === null) roman = "w";
        // ज\u094D + ञ is "gy" (gyaan)
        if (u.base === "ञ" && prev && prev.base === "ज" && prev.vowel === null) {
          out = out.slice(0, -1) + "g";
          roman = "y";
        }
        out += roman;
        const next = units[i + 1];
        if (u.vowel === "a") {
          // kah-na -> kehna, rah-te -> rehte, pah-la -> pehla (not at the word end: subah)
          vowel = next && next.base === "ह" && next.vowel === null && i + 1 < units.length - 1 ? "e" : "a";
        } else if (u.vowel) {
          vowel = spellVowel(u.vowel, isLast && !u.nasal && !u.stemEnd, longAaAt(units, i, firstVowelIndex));
        }
      }
      // e + nasal: म\u0947\u0902 -> mein, ब\u093Eत\u0947\u0902 -> baatein
      if (u.nasal && (vowel === "e")) vowel = "ei";
      // A long vowel stays long before a nasal at the end: ह\u093E\u0901 -> haan, नह\u0940\u0902 -> nahin
      if (u.nasal && isLast) {
        if (vowel === "a" && u.type === "C" && u.vowel !== "a") vowel = "aa";
      }
      out += vowel;
      if (u.nasal) out += nasalFor(units, i);
      if (u.visarga) out += "h";
    }
    return out;
  }

  function romanizeWord(word) {
    if (!hasDevanagari(word)) return word;
    const clean = word.normalize("NFC").replace(/[\u200C\u200D]/g, "");
    if (EXCEPTIONS[clean]) return EXCEPTIONS[clean];
    const units = parse(clean);
    // बे- (be-, "without") is a prefix: its next syllable keeps its vowel (beqaraar, bewafa)
    if (clean.startsWith("बे") && units.length >= 3 && units[1].type === "C") units[1].keep = true;
    const n = units.length;
    const last = units[n - 1];
    const beforeLast = units[n - 2];
    const syllableEnding = n >= 3 && last.type === "C" && !!SYLLABLE_ENDINGS[last.base] &&
      SYLLABLE_ENDINGS[last.base].includes(last.vowel) && hasVowel(beforeLast) &&
      // a nasal ending is a noun plural on the stem's own consonant: dhadkan + ein, baat + ein
      !last.nasal &&
      // a stem ending in a conjunct keeps its own last syllable: mohabbat + ein
      !(beforeLast.vowel === "a" && units[n - 3].type === "C" && units[n - 3].vowel === null);
    if (syllableEnding) {
      // stem + -na / -ta / -ko / -se syllable
      const stem = units.slice(0, n - 1);
      deleteSchwas(stem);
      stem[stem.length - 1].stemEnd = true;
    } else if (n >= 3 && last.type === "C" && SIGN_ENDINGS.has(last.vowel)) {
      // stem + vowel ending on its last consonant
      const { vowel, nasal } = last;
      last.vowel = "a";
      last.nasal = false;
      deleteSchwas(units);
      last.vowel = vowel;
      last.nasal = nasal;
    } else {
      deleteSchwas(units);
    }
    return spell(units);
  }

  function romanizeLine(text) {
    if (!hasDevanagari(text)) return text;
    let out = text.replace(WORD_RE, (word) => romanizeWord(word));
    out = out.replace(/\s*[।॥]+\s*/g, " ").replace(/\s{2,}/g, " ").trim();
    // Lines start with a capital, like typed lyrics
    return out.replace(/^([^A-Za-z]*)([a-z])/, (_m, lead, letter) => lead + letter.toUpperCase());
  }

  const LumenRomanize = { romanizeLine, romanizeWord, hasDevanagari, _internals: { parse, deleteSchwas, spell } };
  if (root) root.LumenRomanize = LumenRomanize;
  if (typeof module !== "undefined" && module.exports) module.exports = LumenRomanize;
})(typeof window !== "undefined" ? window : null);
