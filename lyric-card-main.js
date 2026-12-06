/* ==========================================================================
   LUMEN by Alok Shukla - Lyric card (main process)

   The renderer draws a lyric card (src/lyric-card.js) and sends it here as a
   data:image/png;base64 URL:
     card:copy (dataUrl)        -> the PNG goes to the clipboard
     card:save (dataUrl, title) -> a Save dialog, default name
                                   "LUMEN - <song title>.png", then the file

   Nothing from the renderer is trusted: the data URL must be a PNG (prefix,
   base64 alphabet, PNG signature, IHDR, IEND), at most 12 MB and at most
   2160 x 2700 pixels. The title only ever becomes a sanitized default file
   name in the dialog; the user picks the real path.

   Pure helpers (validateCardDataUrl, sanitizeFileNamePart, cardFileName) are
   unit-tested in scripts/test/lyric-card.test.js. Electron objects are passed
   in, so this file never requires "electron" itself.
   ========================================================================== */

"use strict";

const path = require("path");
const fsDefault = require("fs");

const CARD_DATA_URL_PREFIX = "data:image/png;base64,";
const CARD_MAX_DATA_URL_CHARS = 12 * 1024 * 1024;
const CARD_MAX_WIDTH = 2160;
const CARD_MAX_HEIGHT = 2700;
const CARD_TITLE_MAX_CHARS = 500; // longer titles are cut before sanitizing
const FILE_NAME_MAX_GRAPHEMES = 80;
const FILE_NAME_MAX_BYTES = 150; // UTF-8; macOS allows 255 bytes per name, Windows 255 UTF-16 units
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

// { ok: true, buffer, width, height } or { ok: false, error }
function validateCardDataUrl(dataUrl) {
  if (typeof dataUrl !== "string") return { ok: false, error: "not-a-string" };
  if (dataUrl.length > CARD_MAX_DATA_URL_CHARS) return { ok: false, error: "too-large" };
  if (!dataUrl.startsWith(CARD_DATA_URL_PREFIX)) return { ok: false, error: "not-png" };
  const b64 = dataUrl.slice(CARD_DATA_URL_PREFIX.length);
  if (!b64 || b64.length % 4 !== 0 || !BASE64_RE.test(b64)) return { ok: false, error: "bad-base64" };
  const buffer = Buffer.from(b64, "base64");
  // signature (8) + IHDR chunk (25) + IEND chunk (12)
  if (buffer.length < 45 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return { ok: false, error: "not-png" };
  if (buffer.readUInt32BE(8) !== 13 || buffer.toString("latin1", 12, 16) !== "IHDR") return { ok: false, error: "not-png" };
  if (!buffer.subarray(buffer.length - 12).equals(PNG_IEND)) return { ok: false, error: "not-png" };
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (!width || !height || width > CARD_MAX_WIDTH || height > CARD_MAX_HEIGHT) return { ok: false, error: "bad-size" };
  return { ok: true, buffer, width, height };
}

function graphemes(text) {
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    return Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text), (s) => s.segment);
  }
  return Array.from(text);
}

// A song title as part of a file name that works on Windows and macOS: no control or
// bidi-override characters (a reversed ".exe" can't hide in a name), none of
// < > : " / \ | ? *, no leading dot (hidden on macOS) or trailing dot / space (Windows),
// at most 80 characters and 150 UTF-8 bytes, cut between whole characters.
function sanitizeFileNamePart(text) {
  let s = typeof text === "string" ? text.slice(0, CARD_TITLE_MAX_CHARS) : "";
  s = s.normalize("NFC")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/[\u061c\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "")
    .replace(/\s*[:|]\s*/g, " - ")
    .replace(/[/\\]/g, "-")
    .replace(/"/g, "'")
    .replace(/[<>?*]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  let out = "";
  let bytes = 0;
  let count = 0;
  for (const g of graphemes(s)) {
    const size = Buffer.byteLength(g, "utf8");
    if (count + 1 > FILE_NAME_MAX_GRAPHEMES || bytes + size > FILE_NAME_MAX_BYTES) break;
    out += g;
    bytes += size;
    count++;
  }
  return out.replace(/^[\s.-]+/, "").replace(/[\s.]+$/, "");
}

function cardFileName(title) {
  const part = sanitizeFileNamePart(title);
  return part ? `LUMEN - ${part}.png` : "LUMEN - Lyric card.png";
}

// Registers card:copy and card:save. deps: { ipcMain, nativeImage, clipboard, dialog,
// getWindow, getDefaultDir, fs? }
function registerLyricCardIpc(deps) {
  const { ipcMain, nativeImage, clipboard, dialog } = deps;
  const fs = deps.fs || fsDefault;
  let saving = false;
  let lastDir = "";

  function decode(dataUrl) {
    const checked = validateCardDataUrl(dataUrl);
    if (!checked.ok) return checked;
    const image = nativeImage.createFromDataURL(dataUrl);
    if (!image || image.isEmpty()) return { ok: false, error: "decode-failed" };
    const size = image.getSize();
    if (size.width !== checked.width || size.height !== checked.height) return { ok: false, error: "decode-failed" };
    return { ok: true, image, buffer: checked.buffer };
  }

  ipcMain.handle("card:copy", (_e, dataUrl) => {
    try {
      const card = decode(dataUrl);
      if (!card.ok) return { ok: false, error: card.error };
      clipboard.writeImage(card.image);
      return { ok: true };
    } catch (err) {
      console.warn("Lyric card copy notice:", err.message);
      return { ok: false, error: "copy-failed" };
    }
  });

  ipcMain.handle("card:save", async (_e, dataUrl, title) => {
    if (saving) return { ok: false, error: "busy" };
    saving = true;
    try {
      const card = decode(dataUrl);
      if (!card.ok) return { ok: false, error: card.error };
      let dir = lastDir;
      if (!dir) {
        try {
          dir = deps.getDefaultDir();
        } catch {
          dir = "";
        }
      }
      const name = cardFileName(title);
      const options = {
        title: "Save lyric card",
        buttonLabel: "Save",
        defaultPath: dir ? path.join(dir, name) : name,
        filters: [{ name: "PNG image", extensions: ["png"] }],
        properties: ["createDirectory", "showOverwriteConfirmation"]
      };
      const win = deps.getWindow && deps.getWindow();
      const result = win && !win.isDestroyed()
        ? await dialog.showSaveDialog(win, options)
        : await dialog.showSaveDialog(options);
      if (!result || result.canceled || typeof result.filePath !== "string" || !result.filePath) {
        return { ok: false, canceled: true };
      }
      let file = result.filePath;
      // The dialogs add .png themselves; if one didn't, never overwrite a file the user wasn't asked about
      const added = !/\.png$/i.test(file);
      if (added) file += ".png";
      await fs.promises.writeFile(file, card.buffer, { flag: added ? "wx" : "w" });
      lastDir = path.dirname(file);
      return { ok: true, name: path.basename(file) };
    } catch (err) {
      console.warn("Lyric card save notice:", err.message);
      return { ok: false, error: err && err.code === "EEXIST" ? "exists" : "write-failed" };
    } finally {
      saving = false;
    }
  });
}

module.exports = {
  registerLyricCardIpc,
  validateCardDataUrl,
  sanitizeFileNamePart,
  cardFileName,
  CARD_MAX_DATA_URL_CHARS,
  CARD_MAX_WIDTH,
  CARD_MAX_HEIGHT
};
