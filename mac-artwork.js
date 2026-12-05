/* ==========================================================================
   LUMEN by Alok Shukla — Apple Music album artwork (macOS)

   Music.app's AppleScript "now playing" data has no artwork URL, so LUMEN
   used to show the default art for every Apple Music song. This module finds
   the real cover:

     1. Local artwork: the current track's embedded artwork is exported with
        AppleScript ("raw data of artwork 1"), which covers library songs,
        purchases and downloaded Apple Music tracks.
     2. Apple Music catalog: streamed tracks often have no local artwork, so the
        public iTunes Search API is queried (the store of the Mac's region
        first, then the US store) and a 600x600 cover URL is used.

   Results are cached per album (including "no artwork" for 10 minutes), so the
   2-3 second Apple Music poll never repeats the work.

   API: getArtwork({ track, artist, album }) -> Promise<string>
        "" (none), "data:image/...;base64,..." (local) or "https://..." (catalog)
   ========================================================================== */

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");

const MAX_ART_BYTES = 4 * 1024 * 1024;
const CACHE_LIMIT = 24;
const NEGATIVE_TTL_MS = 10 * 60 * 1000;
const EXPORT_TIMEOUT_MS = 4000;
const SEARCH_TIMEOUT_MS = 5000;

// Exports the current track's artwork bytes to the file given as the first argument.
const EXPORT_SCRIPT = [
  "on run argv",
  "  set outPath to item 1 of argv",
  '  if application "Music" is not running then return "NONE"',
  '  tell application "Music"',
  "    try",
  '      if player state is stopped then return "NONE"',
  "      set t to current track",
  '      if (count of artworks of t) is 0 then return "NONE"',
  "      set artBytes to raw data of artwork 1 of t",
  "    on error",
  '      return "NONE"',
  "    end try",
  "  end tell",
  "  set fileRef to open for access (POSIX file outPath) with write permission",
  "  try",
  "    set eof fileRef to 0",
  "    write artBytes to fileRef",
  "    close access fileRef",
  "  on error",
  "    try",
  "      close access fileRef",
  "    end try",
  '    return "ERR"',
  "  end try",
  '  return "OK"',
  "end run"
];

let deps = {
  execFile,
  fetch: (...args) => globalThis.fetch(...args),
  platform: () => process.platform,
  country: () => ""
};

const cache = new Map(); // key -> { image, at }
const inflight = new Map(); // key -> Promise<string>

function normalize(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\(.*?\)|\[.*?\]/g, " ")
    .replace(/\b(feat|ft|featuring)\b.*$/, " ")
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();
}

function cacheKey({ track, artist, album }) {
  const a = normalize(artist);
  const b = normalize(album) || normalize(track);
  return a || b ? `${a}|${b}` : "";
}

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (!hit.image && Date.now() - hit.at > NEGATIVE_TTL_MS) {
    cache.delete(key);
    return undefined;
  }
  cache.delete(key);
  cache.set(key, hit);
  return hit.image;
}

function cacheSet(key, image) {
  cache.set(key, { image, at: Date.now() });
  while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
}

function sniffImageMime(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return "image/gif";
  if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return null;
}

function bufferToDataUrl(buf) {
  if (!buf || buf.length > MAX_ART_BYTES) return null;
  const mime = sniffImageMime(buf);
  return mime ? `data:${mime};base64,${buf.toString("base64")}` : null;
}

function exportLocalArtwork() {
  return new Promise((resolve) => {
    const outPath = path.join(os.tmpdir(), `lumen-art-${process.pid}-${Date.now()}.bin`);
    const args = [];
    for (const line of EXPORT_SCRIPT) args.push("-e", line);
    args.push(outPath);

    const finish = (value) => {
      fs.unlink(outPath, () => {});
      resolve(value);
    };

    try {
      deps.execFile("/usr/bin/osascript", args, { timeout: EXPORT_TIMEOUT_MS }, (err, stdout) => {
        if (err || String(stdout || "").trim() !== "OK") {
          finish(null);
          return;
        }
        fs.readFile(outPath, (readErr, buf) => finish(readErr ? null : bufferToDataUrl(buf)));
      });
    } catch {
      finish(null);
    }
  });
}

function upscaleArtworkUrl(url) {
  if (typeof url !== "string" || !/^https:\/\//i.test(url)) return null;
  return url.replace(/\/\d+x\d+(bb)?\.(jpg|jpeg|png|webp)$/i, "/600x600bb.jpg");
}

function matches(a, b) {
  if (!a || !b) return false;
  return a === b || a.startsWith(b) || b.startsWith(a);
}

function pickBestResult(results, query, entity) {
  if (!Array.isArray(results)) return null;
  const artist = normalize(query.artist);
  const target = normalize(entity === "album" ? query.album : query.track);
  let fallback = null;
  for (const r of results) {
    if (!r || typeof r.artworkUrl100 !== "string") continue;
    const rArtist = normalize(r.artistName);
    const rName = normalize(entity === "album" ? r.collectionName : r.trackName);
    const artistOk = !artist || matches(rArtist, artist) || rArtist.includes(artist) || artist.includes(rArtist);
    if (!artistOk) continue;
    if (matches(rName, target)) return r;
    // A song search for the right artist whose album matches is also a good cover
    if (entity === "song" && query.album && matches(normalize(r.collectionName), normalize(query.album))) return r;
    if (!fallback && entity === "album" && rName && target && (rName.includes(target) || target.includes(rName))) {
      fallback = r;
    }
  }
  return fallback;
}

async function searchCatalogArtwork(query) {
  const artist = String(query.artist || "").trim();
  const track = String(query.track || "").trim();
  const album = String(query.album || "").trim();
  if (!artist && !track) return null;

  const searches = [];
  if (album) searches.push({ entity: "album", term: `${artist} ${album}` });
  if (track) searches.push({ entity: "song", term: `${artist} ${track}` });

  const countries = [];
  const local = String(deps.country() || "").toUpperCase();
  if (/^[A-Z]{2}$/.test(local)) countries.push(local);
  if (!countries.includes("US")) countries.push("US");

  for (const country of countries) {
    for (const search of searches) {
      const url = "https://itunes.apple.com/search?media=music&limit=10" +
        `&entity=${search.entity}&country=${country}&term=${encodeURIComponent(search.term.trim().slice(0, 200))}`;
      try {
        const res = await deps.fetch(url, { signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS) });
        if (!res || !res.ok) continue;
        const json = await res.json();
        const best = pickBestResult(json && json.results, { artist, track, album }, search.entity);
        const art = best && upscaleArtworkUrl(best.artworkUrl100);
        if (art) return art;
      } catch {
        // network error / timeout: try the next search
      }
    }
  }
  return null;
}

/**
 * Album artwork for the Apple Music track that is playing now.
 * Never rejects; resolves "" when no artwork can be found.
 */
function getArtwork(query) {
  if (deps.platform() !== "darwin" || !query) return Promise.resolve("");
  const key = cacheKey(query);
  if (!key) return Promise.resolve("");

  const cached = cacheGet(key);
  if (cached !== undefined) return Promise.resolve(cached);
  if (inflight.has(key)) return inflight.get(key);

  const job = (async () => {
    let image = await exportLocalArtwork();
    if (!image) image = await searchCatalogArtwork(query);
    cacheSet(key, image || "");
    return image || "";
  })()
    .catch(() => "")
    .finally(() => inflight.delete(key));

  inflight.set(key, job);
  return job;
}

/** Returns the cached artwork synchronously ("" or undefined when not known yet). */
function peekArtwork(query) {
  const key = query ? cacheKey(query) : "";
  return key ? cacheGet(key) : undefined;
}

function configure(overrides) {
  deps = { ...deps, ...(overrides || {}) };
}

module.exports = {
  getArtwork,
  peekArtwork,
  configure,
  _internals: {
    EXPORT_SCRIPT,
    normalize,
    cacheKey,
    sniffImageMime,
    bufferToDataUrl,
    upscaleArtworkUrl,
    pickBestResult,
    searchCatalogArtwork,
    exportLocalArtwork,
    reset: () => {
      cache.clear();
      inflight.clear();
    }
  }
};
