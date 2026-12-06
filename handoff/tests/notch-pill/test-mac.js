// Tests for LUMEN mac-artwork.js and mac-updater.js (run on Linux with stubs)
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const { execFileSync, spawn: realSpawn } = require("child_process");

const REPO = process.argv[2] || process.env.LUMEN_REPO || "/home/user/lumen";
const artwork = require(path.join(REPO, "mac-artwork.js"));
const updaterMod = require(path.join(REPO, "mac-updater.js"));
const U = updaterMod._internals;

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.randomBytes(64)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(64)]);

function itunesResponse(results) {
  return { ok: true, status: 200, json: async () => ({ resultCount: results.length, results }) };
}

// ---------------------------------------------------------------- mac-artwork
test("artwork: local export via AppleScript wins and is cached per album", async () => {
  artwork._internals.reset();
  let osaCalls = 0, fetchCalls = 0;
  artwork.configure({
    platform: () => "darwin",
    execFile: (file, args, opts, cb) => {
      osaCalls++;
      assert.strictEqual(file, "/usr/bin/osascript");
      assert.ok(args.includes("on run argv"));
      const out = args[args.length - 1];
      fs.writeFileSync(out, JPEG);
      setTimeout(() => cb(null, "OK\n", ""), 5);
    },
    fetch: async () => { fetchCalls++; return itunesResponse([]); },
    country: () => "IN"
  });
  const q = { track: "Kesariya", artist: "Arijit Singh", album: "Brahmastra" };
  const a = await artwork.getArtwork(q);
  assert.match(a, /^data:image\/jpeg;base64,/);
  const b = await artwork.getArtwork({ ...q, track: "Deva Deva" }); // same album -> cache
  assert.strictEqual(b, a);
  assert.strictEqual(osaCalls, 1);
  assert.strictEqual(fetchCalls, 0);
});

test("artwork: concurrent polls share one lookup", async () => {
  artwork._internals.reset();
  let osaCalls = 0;
  artwork.configure({
    platform: () => "darwin",
    execFile: (f, args, o, cb) => { osaCalls++; fs.writeFileSync(args[args.length - 1], PNG); setTimeout(() => cb(null, "OK", ""), 30); },
    fetch: async () => itunesResponse([])
  });
  const q = { track: "A", artist: "B", album: "C" };
  const [x, y] = await Promise.all([artwork.getArtwork(q), artwork.getArtwork(q)]);
  assert.strictEqual(x, y);
  assert.match(x, /^data:image\/png;base64,/);
  assert.strictEqual(osaCalls, 1);
});

test("artwork: streamed track falls back to Apple Music catalog (local store first)", async () => {
  artwork._internals.reset();
  const urls = [];
  artwork.configure({
    platform: () => "darwin",
    execFile: (f, args, o, cb) => cb(null, "NONE\n", ""),
    country: () => "IN",
    fetch: async (url) => {
      urls.push(url);
      return itunesResponse([
        { artistName: "Someone Else", collectionName: "Brahmastra", artworkUrl100: "https://is1-ssl.mzstatic.com/x/wrong/100x100bb.jpg" },
        { artistName: "Pritam & Arijit Singh", collectionName: "Brahmastra (Original Motion Picture Soundtrack)", artworkUrl100: "https://is1-ssl.mzstatic.com/image/thumb/Music/abc/100x100bb.jpg" }
      ]);
    }
  });
  const img = await artwork.getArtwork({ track: "Kesariya (From \"Brahmastra\")", artist: "Arijit Singh", album: "Brahmastra (Original Motion Picture Soundtrack)" });
  assert.strictEqual(img, "https://is1-ssl.mzstatic.com/image/thumb/Music/abc/600x600bb.jpg");
  assert.match(urls[0], /country=IN/);
  assert.match(urls[0], /entity=album/);
});

test("artwork: no match anywhere -> '' and negative cache (no refetch)", async () => {
  artwork._internals.reset();
  let fetchCalls = 0;
  artwork.configure({
    platform: () => "darwin",
    execFile: (f, args, o, cb) => cb(new Error("timeout")),
    country: () => "US",
    fetch: async () => { fetchCalls++; return itunesResponse([{ artistName: "Nope", collectionName: "Nope", artworkUrl100: "https://x/100x100bb.jpg" }]); }
  });
  const q = { track: "Unknown", artist: "Nobody", album: "Nothing" };
  assert.strictEqual(await artwork.getArtwork(q), "");
  const calls = fetchCalls;
  assert.strictEqual(calls, 2); // album + song in US only (country US de-duplicated)
  assert.strictEqual(await artwork.getArtwork(q), "");
  assert.strictEqual(fetchCalls, calls);
});

test("artwork: network failures never reject", async () => {
  artwork._internals.reset();
  artwork.configure({
    platform: () => "darwin",
    execFile: () => { throw new Error("spawn EACCES"); },
    fetch: async () => { throw new Error("offline"); }
  });
  assert.strictEqual(await artwork.getArtwork({ track: "x", artist: "y", album: "z" }), "");
});

test("artwork: non-mac and garbage input are no-ops", async () => {
  artwork._internals.reset();
  artwork.configure({ platform: () => "win32" });
  assert.strictEqual(await artwork.getArtwork({ track: "a", artist: "b" }), "");
  artwork.configure({ platform: () => "darwin" });
  assert.strictEqual(await artwork.getArtwork(null), "");
  assert.strictEqual(await artwork.getArtwork({}), "");
});

test("artwork: file bytes must be a real image within size limits", () => {
  const I = artwork._internals;
  assert.strictEqual(I.bufferToDataUrl(Buffer.from("<svg onload=alert(1)>............")), null);
  assert.strictEqual(I.bufferToDataUrl(Buffer.alloc(5 * 1024 * 1024, 0xff)), null);
  assert.match(I.bufferToDataUrl(PNG), /^data:image\/png;base64,/);
  assert.strictEqual(I.upscaleArtworkUrl("http://insecure/100x100bb.jpg"), null);
  assert.strictEqual(I.upscaleArtworkUrl("https://a.b/c/100x100bb.png"), "https://a.b/c/600x600bb.jpg");
  assert.strictEqual(I.normalize("Café Del Mar (Remastered) feat. X"), "cafe del mar");
  assert.strictEqual(I.normalize("तुम ही हो"), "तुम ही हो");
});

// ---------------------------------------------------------------- mac-updater: pure helpers
const SAMPLE_YML = `version: 4.0.1
files:
  - url: LUMEN-4.0.1-mac.zip
    sha512: AAAAzip==
    size: 1234
    blockMapSize: 99
  - url: LUMEN-4.0.1-mac.dmg
    sha512: BBBBdmg==
    size: 5678
path: LUMEN-4.0.1-mac.zip
sha512: AAAAzip==
releaseDate: '2026-12-05T10:00:00.000Z'
`;

test("updater: parses electron-builder latest-mac.yml", () => {
  const feed = U.parseLatestMacYml(SAMPLE_YML);
  assert.strictEqual(feed.version, "4.0.1");
  assert.deepStrictEqual(feed.files, [
    { url: "LUMEN-4.0.1-mac.zip", sha512: "AAAAzip==", size: 1234 },
    { url: "LUMEN-4.0.1-mac.dmg", sha512: "BBBBdmg==", size: 5678 }
  ]);
  assert.strictEqual(U.parseLatestMacYml("version: '5.0.0'\r\nfiles:\r\n  - url: a.zip\r\n    sha512: x\r\n").version, "5.0.0");
});

test("updater: version compare and zip choice per CPU", () => {
  assert.ok(U.isNewerVersion("4.0.1", "4.0.0"));
  assert.ok(U.isNewerVersion("v4.1.0", "4.0.9"));
  assert.ok(!U.isNewerVersion("4.0.0", "4.0.0"));
  assert.ok(!U.isNewerVersion("3.9.9", "4.0.0"));
  const single = [{ url: "LUMEN-4.0.1-mac.zip", sha512: "a" }, { url: "LUMEN-4.0.1-mac.dmg", sha512: "b" }];
  assert.strictEqual(U.pickZip(single, "arm64").url, "LUMEN-4.0.1-mac.zip");
  assert.strictEqual(U.pickZip(single, "x64").url, "LUMEN-4.0.1-mac.zip");
  const both = [{ url: "LUMEN-4.0.1-x64-mac.zip", sha512: "a" }, { url: "LUMEN-4.0.1-arm64-mac.zip", sha512: "b" }];
  assert.strictEqual(U.pickZip(both, "arm64").url, "LUMEN-4.0.1-arm64-mac.zip");
  assert.strictEqual(U.pickZip(both, "x64").url, "LUMEN-4.0.1-x64-mac.zip");
  assert.strictEqual(U.pickZip([{ url: "../evil.zip", sha512: "a" }], "arm64"), null);
  assert.strictEqual(U.pickZip([{ url: "LUMEN.zip", sha512: "" }], "arm64"), null);
});

// ---------------------------------------------------------------- mac-updater: end-to-end with a fake GitHub
function plist(id, version) {
  return `<?xml version="1.0"?><plist><dict><key>CFBundleIdentifier</key><string>${id}</string>` +
    `<key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>`;
}

function makeApp(dir, id, version, marker) {
  const app = path.join(dir, "LUMEN.app");
  fs.mkdirSync(path.join(app, "Contents", "MacOS"), { recursive: true });
  fs.writeFileSync(path.join(app, "Contents", "Info.plist"), plist(id, version));
  fs.writeFileSync(path.join(app, "Contents", "MacOS", "LUMEN"), marker);
  return app;
}

async function fixture({ id = "com.alokshukla.lumen", newId = id, newVersion = "4.0.1", feedVersion = "4.0.1", corrupt = false, exe, zipDelayMs = 0 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumen-upd-"));
  const installed = makeApp(path.join(root, "Applications"), id, "4.0.0", "OLD");
  const buildDir = path.join(root, "build");
  makeApp(buildDir, newId, newVersion, "NEW");
  const zipFile = path.join(root, "LUMEN-4.0.1-mac.zip");
  execFileSync("zip", ["-qr", zipFile, "LUMEN.app"], { cwd: buildDir });
  const zipBytes = fs.readFileSync(zipFile);
  const sha = crypto.createHash("sha512").update(zipBytes).digest("base64");
  const yml = `version: ${feedVersion}\nfiles:\n  - url: LUMEN-${feedVersion}-mac.zip\n    sha512: ${corrupt ? "x" + sha.slice(1) : sha}\n    size: ${zipBytes.length}\n  - url: LUMEN-${feedVersion}-mac.dmg\n    sha512: zzz\n    size: 1\npath: LUMEN-${feedVersion}-mac.zip\n`;

  const server = http.createServer((req, res) => {
    if (req.url.startsWith("/latest/download/latest-mac.yml")) { res.end(yml); return; }
    if (req.url === `/download/v${feedVersion}/LUMEN-${feedVersion}-mac.zip`) {
      res.setHeader("content-length", zipBytes.length);
      // stream in chunks to exercise progress
      let i = 0;
      const pump = () => { if (i >= zipBytes.length) return res.end(); res.write(zipBytes.subarray(i, i + 64)); i += 64; setImmediate(pump); };
      if (zipDelayMs) setTimeout(pump, zipDelayMs); else pump();
      return;
    }
    res.statusCode = 404; res.end("nope");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const net = { fetch: (url, opts) => globalThis.fetch(url.replace("https://github.com/Alok2709-dev/LUMEN/releases", base), opts) };

  const userData = path.join(root, "userData");
  fs.mkdirSync(userData);
  const quits = [];
  const app = {
    isPackaged: true,
    getVersion: () => "4.0.0",
    getPath: (n) => (n === "userData" ? userData : n === "exe" ? (exe || path.join(installed, "Contents", "MacOS", "LUMEN")) : root),
    quit: () => quits.push(Date.now())
  };
  const spawned = [];
  U.setSystem({
    execFile: (file, args, opts, cb) => {
      try {
        if (file === "/usr/bin/ditto") { execFileSync("unzip", ["-q", args[2], "-d", args[3]]); return cb(null, "", ""); }
        if (file === "/usr/bin/defaults") {
          const xml = fs.readFileSync(args[1] + ".plist", "utf8");
          const m = new RegExp(`<key>${args[2]}</key><string>([^<]*)</string>`).exec(xml);
          return m ? cb(null, m[1] + "\n", "") : cb(new Error("does not exist"), "", "does not exist");
        }
        if (file === "/usr/bin/xattr") return cb(null, "", "");
        if (file === "/usr/bin/lipo") return globalThis.__lipo ? cb(null, globalThis.__lipo + "\n", "") : cb(new Error("lipo: not found"), "", "");
        return cb(new Error("unexpected " + file));
      } catch (e) { cb(e, "", e.message); }
    },
    spawn: (cmd, args, opts) => { spawned.push({ cmd, args, opts }); return { unref() {} }; }
  });
  const events = [];
  const updater = updaterMod.createMacUpdater({ app, net, onStatus: (e) => events.push(e) });
  return { root, installed, userData, updater, events, spawned, quits, close: () => server.close() };
}

test("updater e2e: downloads, verifies, stages and installs in place", async () => {
  const f = await fixture();
  try {
    const res = await f.updater.check();
    assert.deepStrictEqual(res, { ok: true, available: true, version: "4.0.1" });
    const kinds = f.events.map((e) => e.status);
    assert.strictEqual(kinds[0], "checking");
    assert.ok(kinds.includes("available"));
    assert.ok(kinds.filter((k) => k === "downloading").length >= 3, "progress events");
    assert.strictEqual(kinds[kinds.length - 1], "downloaded");
    assert.strictEqual(f.events.find((e) => e.status === "available").manual, false);
    assert.ok(f.updater.hasStagedUpdate());

    // second check just re-announces the staged update
    f.events.length = 0;
    await f.updater.check();
    assert.deepStrictEqual(f.events.map((e) => e.status), ["downloaded"]);

    // Restart & Install spawns the swap script once, then quits
    assert.strictEqual(f.updater.install(), true);
    f.updater.installOnQuit(); // will-quit must not spawn a second swap
    assert.strictEqual(f.spawned.length, 1);
    const sp = f.spawned[0];
    assert.strictEqual(sp.cmd, "/bin/bash");
    assert.ok(sp.opts.detached);
    const [script, pid, target, newApp, relaunch, stage] = sp.args;
    assert.strictEqual(pid, String(process.pid));
    assert.strictEqual(target, f.installed);
    assert.strictEqual(relaunch, "1");
    await new Promise((r) => setTimeout(r, 80));
    assert.strictEqual(f.quits.length, 1);

    // Run the real swap script on Linux with shims for the macOS tools
    const shimDir = path.join(f.root, "shims");
    fs.mkdirSync(shimDir);
    fs.writeFileSync(path.join(shimDir, "ditto"), '#!/bin/bash\ncp -a "$1" "$2"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(shimDir, "xattr"), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
    fs.writeFileSync(path.join(shimDir, "open"), `#!/bin/bash\necho "$1" > "${f.root}/opened"\n`, { mode: 0o755 });
    const body = fs.readFileSync(script, "utf8").replace(/\/usr\/bin\/(ditto|xattr|open)/g, (_m, t) => path.join(shimDir, t));
    const testScript = path.join(f.root, "swap-test.sh");
    fs.writeFileSync(testScript, body, { mode: 0o755 });
    const sleeper = realSpawn("sleep", ["1"]);
    const t0 = Date.now();
    execFileSync("/bin/bash", [testScript, String(sleeper.pid), target, newApp, "1", stage]);
    const waited = Date.now() - t0;
    assert.ok(waited >= 700, `waited for LUMEN to exit (${waited}ms)`);
    assert.strictEqual(fs.readFileSync(path.join(target, "Contents", "MacOS", "LUMEN"), "utf8"), "NEW");
    assert.ok(!fs.existsSync(target.replace(/\.app$/, ".lumen-backup.app")), "backup removed");
    assert.ok(!fs.existsSync(stage), "staging dir removed");
    assert.strictEqual(fs.readFileSync(path.join(f.root, "opened"), "utf8").trim(), target);
  } finally {
    f.close();
  }
});

test("updater e2e: swap script rolls back when the copy fails", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumen-rb-"));
  const target = makeApp(path.join(root, "Applications"), "id", "4.0.0", "OLD");
  const newApp = makeApp(path.join(root, "stage", "app"), "id", "4.0.1", "NEW");
  const shimDir = path.join(root, "shims");
  fs.mkdirSync(shimDir);
  fs.writeFileSync(path.join(shimDir, "ditto"), '#!/bin/bash\nmkdir -p "$2"; exit 3\n', { mode: 0o755 });
  fs.writeFileSync(path.join(shimDir, "xattr"), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(path.join(shimDir, "open"), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
  const body = U.SWAP_SCRIPT.replace(/\/usr\/bin\/(ditto|xattr|open)/g, (_m, t) => path.join(shimDir, t));
  const script = path.join(root, "swap.sh");
  fs.writeFileSync(script, body, { mode: 0o755 });
  execFileSync("/bin/bash", [script, "999999", target, newApp, "0", path.join(root, "stage")]);
  assert.strictEqual(fs.readFileSync(path.join(target, "Contents", "MacOS", "LUMEN"), "utf8"), "OLD");
  // refuses non-.app targets
  assert.throws(() => execFileSync("/bin/bash", [script, "999999", "/", newApp, "0", ""]));
});

test("updater e2e: corrupted download is rejected and nothing is staged", async () => {
  const f = await fixture({ corrupt: true });
  try {
    const res = await f.updater.check();
    assert.strictEqual(res.ok, false);
    assert.match(res.error, /integrity/);
    assert.ok(!f.updater.hasStagedUpdate());
    assert.strictEqual(f.updater.install(), false);
    assert.strictEqual(f.events[f.events.length - 1].status, "error");
  } finally {
    f.close();
  }
});

test("updater e2e: package from another app or wrong version is rejected", async () => {
  for (const opts of [{ newId: "com.evil.app" }, { newVersion: "9.9.9" }]) {
    const f = await fixture(opts);
    try {
      const res = await f.updater.check();
      assert.strictEqual(res.ok, false, JSON.stringify(opts));
      assert.ok(!f.updater.hasStagedUpdate());
    } finally {
      f.close();
    }
  }
});

test("updater e2e: running from the DMG offers the download link instead", async () => {
  const f = await fixture({ exe: "/Volumes/LUMEN 4.0.0/LUMEN.app/Contents/MacOS/LUMEN" });
  try {
    const res = await f.updater.check();
    assert.strictEqual(res.manual, true);
    const ev = f.events.find((e) => e.status === "available");
    assert.strictEqual(ev.manual, true);
    assert.strictEqual(ev.macDownloadUrl, "https://github.com/Alok2709-dev/LUMEN/releases/download/v4.0.1/LUMEN-4.0.1-mac.dmg");
    assert.match(ev.message, /Applications/);
  } finally {
    f.close();
  }
});

test("updater e2e: up to date, and quiet background checks", async () => {
  const f = await fixture({ feedVersion: "4.0.0", newVersion: "4.0.0" });
  try {
    const res = await f.updater.check();
    assert.deepStrictEqual(res, { ok: true, available: false, version: "4.0.0" });
    assert.deepStrictEqual(f.events.map((e) => e.status), ["checking", "not-available"]);
    f.events.length = 0;
    await f.updater.check({ background: true });
    assert.deepStrictEqual(f.events, []);
  } finally {
    f.close();
  }
});

test("updater e2e: refuses a build for the wrong CPU, accepts a matching one", async () => {
  const wanted = process.arch === "arm64" ? "arm64" : "x86_64";
  const other = wanted === "arm64" ? "x86_64" : "arm64";
  globalThis.__lipo = other;
  let f = await fixture();
  try {
    const res = await f.updater.check();
    assert.strictEqual(res.ok, false);
    assert.match(res.error, /does not support this Mac/);
    assert.ok(!f.updater.hasStagedUpdate());
  } finally { f.close(); }
  globalThis.__lipo = `x86_64 arm64`;
  f = await fixture();
  try {
    const res = await f.updater.check();
    assert.strictEqual(res.ok, true);
    assert.ok(f.updater.hasStagedUpdate());
  } finally { f.close(); delete globalThis.__lipo; }
});

test("updater e2e: a manual check during the background check joins it (no false 'update available')", async () => {
  const f = await fixture({ feedVersion: "4.0.0", newVersion: "4.0.0" });
  try {
    const bg = f.updater.check({ background: true });
    const manual = await f.updater.check();
    assert.deepStrictEqual(manual, { ok: true, available: false, version: "4.0.0" });
    assert.deepStrictEqual(await bg, manual);
    assert.deepStrictEqual(f.events.map((e) => e.status), ["checking", "not-available"]);
    // the next background check is quiet again
    f.events.length = 0;
    await f.updater.check({ background: true });
    assert.deepStrictEqual(f.events, []);
  } finally {
    f.close();
  }
});

test("updater e2e: a manual check while the update downloads reports it at once", async () => {
  const f = await fixture({ zipDelayMs: 400 }); // keep the download in flight while the manual check runs
  try {
    const bg = f.updater.check({ background: true });
    // wait until the background check has announced the update and started downloading
    while (!f.events.some((e) => e.status === "available")) await new Promise((r) => setTimeout(r, 5));
    const before = f.events.length;
    const manual = await f.updater.check();
    assert.deepStrictEqual(manual, { ok: true, available: true, version: "4.0.1", manual: false });
    assert.strictEqual(f.events[before].status, "available");
    assert.strictEqual(f.events[before].version, "4.0.1");
    const done = await bg;
    assert.deepStrictEqual(done, { ok: true, available: true, version: "4.0.1" });
    assert.ok(f.events.some((e) => e.status === "downloaded"));
  } finally {
    f.close();
  }
});

test("updater e2e: a failed background download is reported once announced", async () => {
  const f = await fixture({ corrupt: true });
  try {
    const res = await f.updater.check({ background: true });
    assert.strictEqual(res.ok, false);
    const statuses = f.events.map((e) => e.status);
    assert.ok(statuses.includes("available"));
    assert.strictEqual(statuses[statuses.length - 1], "error");
  } finally {
    f.close();
  }
});
