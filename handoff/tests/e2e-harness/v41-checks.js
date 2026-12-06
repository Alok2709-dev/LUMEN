// LUMEN 4.1 e2e checks: tap-to-seek, per-song lyric offsets, Spotify 2026 errors,
// battery-aware frame rate and adaptive quality. Called from run.js.
"use strict";
const path = require("path");

const MEDIA_A = { track: "Silver Streets", artist: "Test Artist", album: "Night Atlas", progressMs: 4000, durationMs: 200000, playing: true, image: "art.svg", device: "Spotify" };
const MEDIA_B = { track: "Comet Run", artist: "Test Artist", album: "Night Atlas", progressMs: 4000, durationMs: 200000, playing: true, image: "art.svg", device: "Spotify" };
const KEY_A = "test artist|silver streets";
const KEY_B = "test artist|comet run";

// controlMedia("seek") moves the fake player, like a real one would
const SEEKING_PLAYER = `
  window.lumen.controlMedia = async (a, b) => {
    window.__lumenMock.calls.push(["controlMedia", a, b]);
    if (a === "seek" && window.__lumenMock.media) window.__lumenMock.media.progressMs = b;
    return true;
  };`;

const poll = { polling: 50 };

async function run(browser, { newPage, check, out }) {
  const shot = (page, name) => page.screenshot({ path: path.join(out, name) });
  const calls = (page, name) => page.evaluate((n) => window.__lumenMock.calls.filter((c) => c[0] === n), name);

  // ---------- T11: tap a lyric line to seek (System Media, all styles, affordance) ----------
  {
    const { page, context, errors } = await newPage(browser, {
      pre: `window.__lumenMock.media = ${JSON.stringify(MEDIA_A)};` + SEEKING_PLAYER,
      settle: 2500
    });
    const st = await page.evaluate(() => ({
      body: document.body.classList.contains("lyrics-seekable"),
      prev: document.getElementById("lyricPrev").classList.contains("seekable"),
      next: document.getElementById("lyricNext").classList.contains("seekable"),
      cur: document.getElementById("lyricCurrent").classList.contains("seekable"),
      synced: lyricsSynced,
      nextText: document.getElementById("lyricNext").textContent
    }));
    check("tap-to-seek: prev/next lines seekable in Desktop (current is not)", st.body && st.prev && st.next && !st.cur && st.synced, st);

    // Each style: the neighbour line is the element under the pointer (not covered)
    const hit = {};
    for (const style of ["reel-3d", "cinematic", "minimal", "constellation"]) {
      await page.evaluate(async (s) => { await saveSettingsPatch({ lyricStyle: s }); }, style);
      await page.waitForTimeout(250);
      hit[style] = await page.evaluate(() => ["lyricPrev", "lyricNext"].every((id) => {
        const r = document.getElementById(id).getBoundingClientRect();
        const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return el && el.id === id;
      }));
    }
    check("tap-to-seek: prev/next lines are clickable in all four styles", Object.values(hit).every(Boolean), hit);
    await page.evaluate(async () => { await saveSettingsPatch({ lyricStyle: "reel-3d" }); });
    await page.waitForTimeout(300);

    await page.hover("#lyricNext");
    await page.waitForTimeout(350);
    const hover = await page.evaluate(() => {
      const el = document.getElementById("lyricNext");
      return { cursor: getComputedStyle(el).cursor, glow: getComputedStyle(el, "::before").opacity, color: getComputedStyle(el).color };
    });
    check("tap-to-seek: hover shows pointer + highlight", hover.cursor === "pointer" && Number(hover.glow) > 0.9, hover);
    await shot(page, "20-tap-seek-hover-reel3d.png");

    // Click the next line: seek = line.time - offset (6s), local clock jumps at once
    await page.evaluate(() => { window.__lumenMock.calls.length = 0; });
    const before = await page.evaluate(() => localProgressMs);
    const res = await page.evaluate(async () => {
      document.getElementById("lyricNext").click();
      const immediate = localProgressMs; // optimistic, before any poll
      await new Promise((r) => setTimeout(r, 120));
      return { immediate, current: document.getElementById("lyricCurrent").textContent.trim(), active: document.querySelectorAll("#lyricCurrent .lyric-word.active").length };
    });
    const seekCalls = await calls(page, "controlMedia");
    check("tap-to-seek (System Media): seeks to the line start", seekCalls.length === 1 && seekCalls[0][1] === "seek" && seekCalls[0][2] === 6002, { seekCalls, before });
    check("tap-to-seek: lyrics jump immediately (optimistic clock)", res.immediate === 6002 && /Every heartbeat/.test(res.current), res);
    check("tap-to-seek: word highlight restarts at the first word", res.active >= 1 && res.active <= 2, res.active);

    // With this song's correction (+0.5s): previous line (3s) -> 2.5s on the player
    await page.keyboard.press("]");
    await page.waitForTimeout(200);
    await page.evaluate(() => { window.__lumenMock.calls.length = 0; });
    const tSeek = Date.now(); // the seek starts here: later bounds count from it
    const syncsAtSeek = await page.evaluate(() => { document.getElementById("lyricPrev").click(); return progressSyncCount; });
    await page.waitForTimeout(150);
    const offCalls = await calls(page, "controlMedia");
    const afterPrev = await page.evaluate(() => ({ p: Math.round(localProgressMs), cur: document.getElementById("lyricCurrent").textContent.trim() }));
    check("tap-to-seek honours the lyric offset (target = time − offset)", offCalls.length === 1 && offCalls[0][2] === 2502 && /We trace/.test(afterPrev.cur), { offCalls, afterPrev });

    // The current line is not a seek target
    await page.evaluate(() => { window.__lumenMock.calls.length = 0; });
    await page.click("#lyricCurrent");
    await page.waitForTimeout(100);
    check("clicking the current line does not seek", (await calls(page, "controlMedia")).length === 0);

    // Next polls follow the moved player. System Media polls every 1.5 s and polls that start
    // inside the 1.6 s settle window are skipped, so the first applied one can take ~3 s.
    // The fake player stays at 2502 (it doesn't advance), so that poll must write ~2502.
    const follow = await page.evaluate(async (syncs0) => {
      const deadline = performance.now() + 5000;
      while (progressSyncCount === syncs0 && performance.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      return { applied: progressSyncCount - syncs0, atPoll: Math.round(localProgressMs) };
    }, syncsAtSeek);
    const kept = await page.evaluate(() => Math.round(localProgressMs));
    const sinceSeek = Date.now() - tSeek;
    check("after the seek the following polls agree with it",
      follow.applied >= 1 && follow.atPoll >= 2502 && follow.atPoll <= 2502 + 120 && kept >= 2502 && kept <= 2502 + sinceSeek + 400,
      { ...follow, kept, sinceSeek });

    // A poll already in flight when the seek is sent (it carries the OLD position) is ignored
    const guard = await page.evaluate(async () => {
      const realCurrent = window.lumen.currentMedia;
      window.lumen.currentMedia = async () => {
        const snapshot = { connected: true, service: "universal", ...window.__lumenMock.media };
        await new Promise((r) => setTimeout(r, 400));
        return snapshot;
      };
      window.__lumenMock.media.progressMs = 20500; // the player is at 20.5s ...
      await pollUniversal(); // ... and LUMEN follows (line "We are made of everything")
      const inflight = pollUniversal(); // a slow poll starts (snapshot = 20.5s)
      await new Promise((r) => setTimeout(r, 150)); // a few frames render the new line
      const t = performance.now();
      document.getElementById("lyricPrev").click(); // seek back to "Say my name" (18s - 0.5)
      const target = window.__lumenMock.media.progressMs;
      await inflight;
      const after = localProgressMs;
      const elapsed = performance.now() - t;
      window.lumen.currentMedia = realCurrent;
      return { target, after: Math.round(after), elapsed: Math.round(elapsed), cur: document.getElementById("lyricCurrent").textContent.trim() };
    });
    check("a poll that overlaps the seek can't drag the lyrics back", guard.target === 17502 && guard.after >= 17502 && guard.after <= 17502 + guard.elapsed + 40 && /Say my name/.test(guard.cur), guard);

    // Modes: Everywhere with click-through = no affordance, no seek; pill = none; lock = yes
    const modeState = async () => page.evaluate(() => ({
      seekable: document.body.classList.contains("lyrics-seekable"),
      cursor: getComputedStyle(document.getElementById("lyricNext")).cursor
    }));
    await page.evaluate(() => switchMode("everywhere"));
    await page.waitForTimeout(300);
    const evNoCt = await modeState();
    await page.evaluate(async () => { await saveSettingsPatch({ clickThrough: true }); });
    await page.waitForTimeout(200);
    const evCt = await modeState();
    await page.evaluate(() => { window.__lumenMock.calls.length = 0; });
    await page.evaluate(() => document.getElementById("lyricNext").click());
    await page.waitForTimeout(100);
    const evCalls = await calls(page, "controlMedia");
    check("Everywhere: seekable without click-through, not with it", evNoCt.seekable && !evCt.seekable && evCt.cursor !== "pointer" && evCalls.length === 0, { evNoCt, evCt, evCalls });
    await page.evaluate(async () => { await saveSettingsPatch({ clickThrough: false }); });
    await page.evaluate(() => switchMode("pill"));
    await page.waitForTimeout(300);
    const pill = await modeState();
    await page.evaluate(() => switchMode("ambient-lock"));
    await page.waitForTimeout(300);
    const lock = await modeState();
    check("pill: no lyric seeking; Ambient Lock: seekable", !pill.seekable && lock.seekable, { pill, lock });
    await page.evaluate(() => switchMode("desktop"));

    // Constellation style screenshot with hover
    await page.evaluate(async () => { await saveSettingsPatch({ lyricStyle: "constellation" }); });
    await page.waitForTimeout(800);
    await page.hover("#lyricPrev");
    await page.waitForTimeout(400);
    await shot(page, "21-tap-seek-hover-constellation.png");
    check("no page errors (tap-to-seek)", errors.length === 0, errors);
    await context.close();
  }

  // ---------- T11b: tap-to-seek on Spotify (ok + Premium refusal), Apple Music, demo ----------
  {
    const SPOT = { connected: true, ...MEDIA_A };
    const { page, context, errors } = await newPage(browser, {
      pre: `window.__lumenMock.settings.musicService = "spotify"; window.__lumenMock.settings.connected = true;
            window.__lumenMock.spotify = ${JSON.stringify(SPOT)};`,
      settle: 2500
    });
    const picked = await page.evaluate(() => ({ demo: demoMode, svc: activeMusicService, synced: lyricsSynced }));
    // Spotify polls every 3.5s: re-sync to 4.0s first so "next" is the 6s line
    await page.evaluate(async () => { await pollSpotify(); await new Promise((r) => setTimeout(r, 50)); });
    await page.evaluate(() => { window.__lumenMock.calls.length = 0; document.getElementById("lyricNext").click(); });
    await page.waitForTimeout(150);
    const sc = await calls(page, "seekSpotify");
    const p1 = await page.evaluate(() => Math.round(localProgressMs));
    check("tap-to-seek (Spotify): seekSpotify(ms) + optimistic jump", !picked.demo && sc.length === 1 && sc[0][1] === 6002 && p1 >= 6002 && p1 < 6400, { picked, sc, p1 });

    // Free account: Spotify refuses (403 PREMIUM_REQUIRED mapped by main) -> toast, clock goes back
    await page.evaluate(() => {
      window.__lumenMock.spotifyResult = { ok: false, error: "Spotify only lets Premium accounts control playback from apps. System Media works with free accounts (no setup).", errorCode: "premium-required" };
    });
    const refused = await page.evaluate(async () => {
      const before = localProgressMs;
      const t0 = performance.now();
      const ok = await seekToLyricLine(renderedNextLine);
      const toastEl = document.getElementById("toastPill");
      return {
        ok, before: Math.round(before), after: Math.round(localProgressMs), elapsed: Math.round(performance.now() - t0),
        toast: toastEl.textContent, action: !!toastEl.querySelector(".toast-action"), shown: toastEl.classList.contains("show"),
        notice: getComputedStyle(document.getElementById("spotifyPolicyNotice")).display
      };
    });
    check("Spotify seek refused: clock restored (does not move)", refused.ok === false && Math.abs(refused.after - refused.before) <= refused.elapsed + 40, refused);
    check("Spotify Premium refusal: toast with 'Use System Media' + Settings notice", refused.shown && refused.action && /Premium/.test(refused.toast) && refused.notice === "flex", refused);
    await shot(page, "22-spotify-premium-toast.png");
    const again = await page.evaluate(async () => {
      await seekToLyricLine(renderedNextLine);
      const el = document.getElementById("toastPill");
      return { text: el.textContent, action: !!el.querySelector(".toast-action") };
    });
    check("second refusal: plain toast only (one action toast per session)", !again.action && /Premium/.test(again.text), again);
    // Play/pause refused: icon goes back
    const play = await page.evaluate(async () => {
      const was = isPlaying;
      document.getElementById("ctlPlayPause").click();
      await new Promise((r) => setTimeout(r, 80));
      return { was, now: isPlaying };
    });
    check("Spotify play/pause refused: state restored", play.was === play.now, play);
    check("no page errors (spotify seek)", errors.length === 0, errors);
    await context.close();
  }
  {
    const AM = { connected: true, service: "apple-music", device: "Apple Music (Mac)", ...MEDIA_A };
    const { page, context, errors } = await newPage(browser, {
      pre: `window.__lumenMock.settings.musicService = "apple-music"; window.__lumenMock.platform = "darwin";
            window.__lumenMock.appleMusic = ${JSON.stringify(AM)};`,
      settle: 3500
    });
    await page.evaluate(async () => { await pollAppleMusic(); await new Promise((r) => setTimeout(r, 50)); });
    await page.evaluate(() => { window.__lumenMock.calls.length = 0; document.getElementById("lyricNext").click(); });
    await page.waitForTimeout(150);
    const am = await calls(page, "controlAppleMusic");
    const p = await page.evaluate(() => Math.round(localProgressMs));
    check("tap-to-seek (Apple Music): controlAppleMusic('seek', ms)", am.length === 1 && am[0][1] === "seek" && am[0][2] === 6002 && p >= 6002 && p < 6400, { am, p });
    check("no page errors (apple music seek)", errors.length === 0, errors);
    await context.close();
  }
  {
    const { page, context, errors } = await newPage(browser, { settle: 1500 });
    await page.evaluate(() => { demoStartTime = Date.now() - 5000; });
    await page.waitForTimeout(150);
    const before = await page.evaluate(() => ({ demo: demoMode, cur: document.getElementById("lyricCurrent").textContent.trim(), next: document.getElementById("lyricNext").textContent }));
    await page.evaluate(() => { window.__lumenMock.calls.length = 0; document.getElementById("lyricNext").click(); });
    await page.waitForTimeout(200);
    const after = await page.evaluate(() => ({ p: Math.round(localProgressMs), start: Date.now() - demoStartTime, cur: document.getElementById("lyricCurrent").textContent.trim() }));
    const anyControl = (await calls(page, "controlMedia")).length + (await calls(page, "seekSpotify")).length;
    check("tap-to-seek (demo): moves the demo clock only", before.demo && anyControl === 0 && after.p >= 8502 && after.p < 8900 && /Baby, baby girl/.test(after.cur), { before, after, anyControl });
    check("no page errors (demo seek)", errors.length === 0, errors);
    await context.close();
  }
  {
    // Unsynced (plain) lyrics have estimated timings: never seek the real player with them
    const { page, context, errors } = await newPage(browser, { pre: `window.__lumenMock.media = ${JSON.stringify(MEDIA_A)};`, settle: 600 });
    await page.route("https://lrclib.net/**", (route) => route.fulfill({
      status: 200, contentType: "application/json",
      body: JSON.stringify({ syncedLyrics: "", plainLyrics: "Line one\nLine two\nLine three\nLine four", duration: 200 })
    }));
    await page.evaluate((m) => { window.__lumenMock.media = { ...m, track: "Plain Song", progressMs: 5000 }; }, MEDIA_B);
    await page.waitForTimeout(2600);
    const st = await page.evaluate(() => ({
      src: document.getElementById("lyricsSourceLabel").textContent, synced: lyricsSynced,
      next: document.getElementById("lyricNext").classList.contains("seekable"), prev: document.getElementById("lyricPrev").classList.contains("seekable")
    }));
    await page.evaluate(() => { window.__lumenMock.calls.length = 0; document.getElementById("lyricNext").click(); });
    await page.waitForTimeout(100);
    check("unsynced lyrics are not seekable", /UNSYNCED/.test(st.src) && !st.synced && !st.next && !st.prev && (await calls(page, "controlMedia")).length === 0, st);
    check("no page errors (unsynced)", errors.length === 0, errors);
    await context.close();
  }

  // ---------- T12: per-song lyric offset memory ----------
  {
    const { page, context, errors } = await newPage(browser, { pre: `window.__lumenMock.media = ${JSON.stringify(MEDIA_A)};`, settle: 2500 });
    const read = () => page.evaluate(() => ({
      key: currentSongKey, eff: effectiveLyricOffset, song: songLyricOffset, base: settings.lyricOffset,
      map: { ...(settings.lyricOffsets || {}) }, mockMap: { ...(window.__lumenMock.settings.lyricOffsets || {}) },
      quick: document.getElementById("quickOffsetVal").textContent,
      tinted: document.getElementById("quickOffsetVal").classList.contains("has-song-offset"),
      pill: (document.querySelector(".dp-sync-val") || {}).textContent,
      settingsVal: document.getElementById("lyricOffsetVal").textContent,
      baseVal: document.getElementById("lyricBaseOffsetVal").textContent,
      songVal: document.getElementById("lyricSongOffsetVal").textContent,
      songName: document.getElementById("lyricSongOffsetName").textContent
    }));
    await page.keyboard.press("]");
    await page.click("#quickOffsetPlus");
    await page.waitForTimeout(300);
    const a1 = await read();
    check("song A: two +0.5 nudges remembered as A's correction", a1.key === KEY_A && a1.eff === 1 && a1.base === 0 && a1.map[KEY_A] === 1 && a1.mockMap[KEY_A] === 1, a1);
    check("effective offset shown in SYNC label, Settings and the pill", /\+1\.0s/.test(a1.quick) && a1.tinted && /\+1\.0s/.test(a1.pill || "") && a1.settingsVal === "+1.0s" && a1.songVal === "+1.0s" && a1.songName === "Silver Streets", a1);

    await page.evaluate((m) => { window.__lumenMock.media = { ...m }; }, MEDIA_B);
    await page.waitForFunction((k) => currentSongKey === k, KEY_B, { timeout: 5000, ...poll });
    await page.waitForTimeout(100);
    const b1 = await read();
    check("song B loads without A's correction", b1.eff === 0 && /±0\.0s/.test(b1.quick) && !b1.tinted && /±0\.0s/.test(b1.pill || ""), b1);
    await page.click("#quickOffsetMinus");
    await page.waitForTimeout(250);
    const b2 = await read();
    check("song B: −0.5 nudge stored separately", b2.map[KEY_B] === -0.5 && b2.map[KEY_A] === 1 && b2.eff === -0.5, b2.map);

    await page.evaluate((m) => { window.__lumenMock.media = { ...m }; }, MEDIA_A);
    await page.waitForFunction((k) => currentSongKey === k, KEY_A, { timeout: 5000, ...poll });
    await page.waitForTimeout(300);
    const a2 = await read();
    const keys = Object.keys(a2.mockMap);
    check("back to song A: its correction is applied again (and marked recently used)", a2.eff === 1 && keys[keys.length - 1] === KEY_A, { eff: a2.eff, keys });

    // Pill callback path (onOffset) nudges this song too
    await page.evaluate(() => { dynamicPill._fire ? dynamicPill._fire("onOffset", 0.5) : adjustLyricOffset(0.5); });
    await page.waitForTimeout(200);
    const a3 = await read();
    check("Dynamic Pill nudge changes the song correction", a3.map[KEY_A] === 1.5 && a3.eff === 1.5 && /\+1\.5s/.test(a3.pill || ""), { map: a3.map, pill: a3.pill });

    // Base (Settings) + song correction
    await page.click("#openSettingsBtn");
    await page.click('.tab-btn[data-tab="tab-lyrics"]');
    await page.click("#lyricOffsetPlus");
    await page.waitForTimeout(250);
    const a4 = await read();
    check("Settings base offset adds to the song correction", a4.base === 0.5 && a4.eff === 2 && a4.map[KEY_A] === 1.5 && a4.baseVal === "+0.5s" && a4.settingsVal === "+2.0s", a4);
    await page.evaluate(() => document.getElementById("lyricOffsetVal").closest(".setting-group").scrollIntoView({ block: "start" }));
    await page.waitForTimeout(150);
    await shot(page, "23-settings-lyrics-offsets.png");
    await page.click("#settingsCloseBtn");

    // Reset clears the song correction (click on the SYNC value), base stays
    await page.click("#quickOffsetVal", { force: true });
    await page.waitForTimeout(250);
    const a5 = await read();
    check("reset clears this song's correction only", !(KEY_A in a5.map) && a5.map[KEY_B] === -0.5 && a5.eff === 0.5 && a5.base === 0.5, a5);

    // Clamp to ±10
    await page.evaluate(async () => { await saveSettingsPatch({ lyricOffset: 9.5 }); });
    for (let i = 0; i < 3; i++) await page.keyboard.press("]");
    await page.waitForTimeout(250);
    const a6 = await read();
    check("effective offset clamped to +10s", a6.eff === 10 && a6.map[KEY_A] === 0.5, { eff: a6.eff, corr: a6.map[KEY_A] });
    await page.evaluate(async () => { await saveSettingsPatch({ lyricOffset: 0 }); });

    // main.js validator through the mock
    const v = await page.evaluate(async () => {
      const keep = { ...window.__lumenMock.settings.lyricOffsets };
      const r = {};
      await saveSettingsPatch({ lyricOffsets: [1, 2] });
      r.array = JSON.stringify(window.__lumenMock.settings.lyricOffsets) === JSON.stringify(keep);
      await saveSettingsPatch({ lyricOffsets: "x" });
      r.string = JSON.stringify(window.__lumenMock.settings.lyricOffsets) === JSON.stringify(keep);
      await saveSettingsPatch({ lyricOffsets: { "x|y": "1", "a|b": 1.26, ["k|" + "z".repeat(250)]: 2, "c|d": 77, "e|f": 0 } });
      r.cleaned = window.__lumenMock.settings.lyricOffsets;
      r.rendererSees = settings.lyricOffsets;
      return r;
    });
    check("validator (main.js via mock) rejects non-objects", v.array && v.string, v);
    check("validator cleans keys/values (≤200 chars, finite, 0.1s, ±10, no zeros)", JSON.stringify(v.cleaned) === JSON.stringify({ "a|b": 1.3, "c|d": 10 }) && JSON.stringify(v.rendererSees) === JSON.stringify(v.cleaned), v.cleaned);

    // 300-entry LRU cap from the renderer
    const lru = await page.evaluate(async (keyA) => {
      const big = {};
      for (let i = 0; i < 300; i++) big[`artist ${i}|song ${i}`] = 0.5;
      await saveSettingsPatch({ lyricOffsets: big });
      adjustLyricOffset(0.5); // song A: a new key -> the oldest entry goes
      await new Promise((r) => setTimeout(r, 150));
      const k = Object.keys(window.__lumenMock.settings.lyricOffsets);
      return { n: k.length, first: k[0], last: k[k.length - 1], hasA: k.includes(keyA) };
    }, KEY_A);
    check("LRU cap: 300 songs, least recently used dropped", lru.n === 300 && lru.first === "artist 1|song 1" && lru.last === KEY_A, lru);
    check("no page errors (offset memory)", errors.length === 0, errors);
    await context.close();
  }
  {
    // Remembered correction is applied on load (a fresh start with saved settings)
    const { page, context, errors } = await newPage(browser, {
      // 6.8s in, a -2.5s correction: "We trace..." with it, "Every heartbeat..." without it
      pre: `window.__lumenMock.settings.lyricOffsets = { "${KEY_A}": -2.5 }; window.__lumenMock.media = ${JSON.stringify({ ...MEDIA_A, progressMs: 6800 })};`,
      settle: 2500
    });
    // The shown line must be the one at (progress + effective offset); fixture lines are 3s apart
    const s = await page.evaluate(() => {
      const lineAt = (t) => { let i = -1; for (let k = 0; k < lyricLines.length; k++) if (lyricLines[k].time <= t) i = k; return i; };
      const p = localProgressMs / 1000;
      return {
        eff: effectiveLyricOffset, quick: document.getElementById("quickOffsetVal").textContent, p,
        cur: document.getElementById("lyricCurrent").textContent.trim(),
        withOffset: lyricLines[lineAt(p + effectiveLyricOffset)]?.text, withoutOffset: lyricLines[lineAt(p)]?.text
      };
    });
    check("saved per-song correction applies when the song loads", s.eff === -2.5 && /−2\.5s/.test(s.quick) && s.cur === s.withOffset && s.withOffset !== s.withoutOffset, s);
    check("no page errors (offset reload)", errors.length === 0, errors);
    await context.close();
  }

  // ---------- T13: Spotify 2026 errors in the renderer ----------
  {
    // No error yet: the general Premium explainer is what the connect card shows
    const { page, context, errors } = await newPage(browser, { pre: `window.__lumenMock.settings.musicService = "spotify";`, settle: 1500 });
    await page.click("#openSettingsBtn");
    await page.click('.tab-btn[data-tab="tab-spotify"]');
    await page.waitForTimeout(300);
    const plain = await page.evaluate(() => ({
      general: !!document.getElementById("spotifyPremiumBox").offsetParent,
      notice: !!document.getElementById("spotifyPolicyNotice").offsetParent,
      text: document.getElementById("spotifyPremiumBox").innerText.replace(/\s+/g, " ")
    }));
    check("connect card (no error): Premium explainer shown, System Media free + no setup", plain.general && !plain.notice && /Premium/.test(plain.text) && /free accounts/.test(plain.text) && /no setup/i.test(plain.text), plain);
    await page.evaluate(() => document.getElementById("spotifyPremiumBox").scrollIntoView({ block: "center" }));
    await page.waitForTimeout(150);
    await shot(page, "24a-spotify-settings-connect-card.png");
    await page.click("#spotifyUseSystemMedia");
    await page.waitForTimeout(300);
    const sw = await page.evaluate(() => ({ svc: activeMusicService, saved: window.__lumenMock.settings.musicService }));
    check("connect card 'Use System Media' button switches to universal", sw.svc === "universal" && sw.saved === "universal", sw);
    check("no page errors (spotify connect card)", errors.length === 0, errors);
    await context.close();
  }
  {
    const { page, context, errors } = await newPage(browser, {
      pre: `window.__lumenMock.settings.musicService = "spotify"; window.__lumenMock.settings.connected = true;
            window.__lumenMock.spotify = { connected: false, errorCode: "app-not-allowed", status: 403,
              error: "Spotify blocked this Client ID for your account (Development Mode apps: owner needs Premium, max 5 registered users). System Media works with free accounts (no setup)." };`,
      settle: 2000
    });
    const first = await page.evaluate(() => {
      const t = document.getElementById("toastPill");
      return {
        toast: t.textContent, shown: t.classList.contains("show"), action: (t.querySelector(".toast-action") || {}).textContent,
        notice: getComputedStyle(document.getElementById("spotifyPolicyNotice")).display,
        noticeTitle: document.getElementById("spotifyPolicyTitle").textContent,
        cardTitle: document.getElementById("spotifyStatusTitle").textContent
      };
    });
    check("403 app-not-allowed: toast with one-click System Media action", first.shown && /blocked/.test(first.toast) && first.action === "Use System Media (no setup)", first);
    check("403 app-not-allowed: explanation in the Spotify card", first.notice === "flex" && /isn't allowed/.test(first.noticeTitle) && /blocked/.test(first.cardTitle), first);
    await page.click("#openSettingsBtn");
    await page.click('.tab-btn[data-tab="tab-spotify"]');
    await page.waitForTimeout(400);
    await shot(page, "24-spotify-settings-403-notice.png");
    const copy = await page.evaluate(() => document.getElementById("spotifyConfigSection").innerText.replace(/\s+/g, " "));
    check("Spotify card copy: Client ID needs Premium; System Media free, no setup", /needs Premium|Premium needed/.test(copy) && /System Media/.test(copy) && /free accounts/.test(copy) && /no setup/i.test(copy), copy.slice(0, 200));
    const ctas = await page.evaluate(() => Array.from(document.querySelectorAll("#spotifyConfigSection button")).filter((b) => b.offsetParent && /Use System Media/.test(b.textContent)).map((b) => b.id));
    check("with the notice shown: one 'Use System Media' button (general explainer hidden)", JSON.stringify(ctas) === JSON.stringify(["spotifyPolicyUseSystem"]), ctas);
    await page.click("#settingsCloseBtn");

    // Polls keep failing: no second toast for the same code
    const repeat = await page.evaluate(async () => {
      const t = document.getElementById("toastPill");
      t.classList.remove("show"); t.textContent = "";
      await pollSpotify(); await pollSpotify();
      return { shown: t.classList.contains("show"), text: t.textContent };
    });
    check("one toast per session per error code", !repeat.shown && repeat.text === "", repeat);
    // A different code gets its own (single) toast; token-flow status event works too
    const other = await page.evaluate(async () => {
      (window.__lumenMock.listeners["spotify:status"] || []).forEach((cb) => cb({ connected: false, error: "Spotify now needs Spotify Premium for a Client ID connection.", errorCode: "premium-required" }));
      const t = document.getElementById("toastPill");
      return { text: t.textContent, action: !!t.querySelector(".toast-action"), title: document.getElementById("spotifyPolicyTitle").textContent };
    });
    check("premium-required (token flow): its own toast + notice text", /Premium/.test(other.text) && other.action && /Premium/.test(other.title), other);
    await page.hover("#toastPill .toast-action");
    await page.click("#toastPill .toast-action");
    await page.waitForTimeout(400);
    const switched = await page.evaluate(() => ({
      svc: activeMusicService, saved: window.__lumenMock.settings.musicService,
      btn: document.getElementById("btnServiceUniversal").classList.contains("active"),
      polled: window.__lumenMock.calls.some((c) => c[0] === "currentMedia")
    }));
    check("'Use System Media' switches the music service to universal", switched.svc === "universal" && switched.saved === "universal" && switched.btn && switched.polled, switched);
    check("no page errors (spotify 403)", errors.length === 0, errors);
    await context.close();
  }

  // ---------- T14: frame-rate modes + simulated power changes ----------
  {
    const { page, context, errors } = await newPage(browser, { pre: `window.__lumenMock.media = ${JSON.stringify(MEDIA_A)};`, settle: 2000 });
    const opts = await page.evaluate(() => Array.from(document.querySelectorAll("#frameRateSelect option")).map((o) => o.value));
    check("frame-rate select has auto / max / battery", JSON.stringify(opts) === JSON.stringify(["auto", "max", "battery"]), opts);
    await page.evaluate(() => window.__setManualRaf(true));
    await page.waitForFunction(() => window.__rafQueueLen() > 0, null, { timeout: 5000, ...poll });
    await page.evaluate(() => window.__drive(6, 60));
    const fpsAt = (hz) => page.evaluate((h) => { window.__drive(Math.round(h * 2.3), h); return measuredFps; }, hz);
    const hint = () => page.evaluate(() => document.getElementById("frameRateHint").textContent);
    const quality = () => page.evaluate(() => constellation.getStats().quality);
    const setMode = (v) => page.evaluate((val) => { const s = document.getElementById("frameRateSelect"); s.value = val; s.dispatchEvent(new Event("change")); }, v);
    const power = (b) => page.evaluate((onBattery) => window.__lumenMock.emit("power:changed", { onBattery }), b);

    const autoAc = await fpsAt(144);
    check("auto on AC: native 144 FPS", Math.abs(autoAc - 144) <= 3 && /Plugged in/.test(await hint()) && (await quality()) === "high", autoAc);
    await power(true);
    const autoBat = await fpsAt(144);
    const hBat = await hint();
    check("auto on battery (power:changed): 60 FPS + hint 'On battery: 60 FPS'", autoBat >= 55 && autoBat <= 64 && /On battery: 60 FPS/.test(hBat) && (await quality()) === "battery", { autoBat, hBat });
    const dBat = await page.evaluate(() => { const p0 = localProgressMs; window.__drive(240, 240); return localProgressMs - p0; });
    check("60 FPS cap keeps lyric timing exact", Math.abs(dBat - 1000) < 20, dBat);
    await setMode("max");
    await page.waitForTimeout(50);
    const maxBat = await fpsAt(144);
    check("max on battery: still native 144 FPS", Math.abs(maxBat - 144) <= 3 && /still/.test(await hint()) && (await page.evaluate(() => window.__lumenMock.settings.frameRateMode)) === "max", maxBat);
    await power(false);
    await setMode("battery");
    await page.waitForTimeout(50);
    const batAc = await fpsAt(144);
    check("battery mode on AC: 60 FPS", batAc >= 55 && batAc <= 64 && /always 60/.test(await hint()), batAc);
    await setMode("auto");
    await page.waitForTimeout(50);
    const back = await fpsAt(120);
    check("back to auto on AC: native 120 FPS", Math.abs(back - 120) <= 3, back);
    await page.evaluate(() => window.__setManualRaf(false));
    await page.click("#openSettingsBtn");
    await page.click('.tab-btn[data-tab="tab-system"]');
    await power(true);
    await page.waitForTimeout(300);
    await shot(page, "25-settings-frame-rate-on-battery.png");
    check("no page errors (frame-rate modes)", errors.length === 0, errors);
    await context.close();
  }
  {
    const { page, context, errors } = await newPage(browser, { pre: `window.__lumenMock.onBattery = true;`, settle: 1500 });
    await page.evaluate(() => window.__setManualRaf(true));
    await page.waitForFunction(() => window.__rafQueueLen() > 0, null, { timeout: 5000, ...poll });
    const fps = await page.evaluate(() => { window.__drive(6, 60); window.__drive(330, 144); return measuredFps; });
    check("starting on battery (app:info onBattery): 60 FPS from launch", fps >= 55 && fps <= 64, fps);
    check("no page errors (battery launch)", errors.length === 0, errors);
    await context.close();
  }

  // ---------- T15: adaptive quality with a simulated slow frame clock ----------
  {
    const { page, context, errors } = await newPage(browser, {
      pre: `window.__lumenMock.settings.lyricStyle = "constellation"; window.__lumenMock.media = ${JSON.stringify(MEDIA_A)};`,
      settle: 2000
    });
    await page.evaluate(() => window.__setManualRaf(true));
    await page.waitForFunction(() => window.__rafQueueLen() > 0, null, { timeout: 5000, ...poll });
    const state = () => page.evaluate(() => ({
      degraded: adaptive.degraded, locked: adaptive.locked, median: Math.round(adaptive.lastMedian * 10) / 10,
      body: document.body.classList.contains("reduced-effects"), quality: constellation.getStats().quality,
      hint: document.getElementById("frameRateHint").textContent
    }));
    const drive = (frames, hz) => page.evaluate(([f, h]) => window.__drive(f, h), [frames, hz]);
    const steps = (arr) => page.evaluate((a) => window.__driveSteps(a), arr);
    const reset = () => page.evaluate(() => { adaptive.policyKey = ""; refreshFrameRatePolicy(); });
    await reset();

    await drive(600, 120);
    const fast = await state();
    check("adaptive: 120 FPS frames keep full quality", !fast.degraded && fast.quality === "high" && !fast.body, fast);

    // Single long frames (GC pause, tab switch) never lower quality
    const s8 = 1000 / 120;
    await steps([...Array(200).fill(s8), 200, ...Array(300).fill(s8), 400, ...Array(600).fill(s8), 1500, ...Array(600).fill(s8)]);
    const spikes = await state();
    check("adaptive: single long frames (200ms, 400ms, 1.5s) don't lower quality", !spikes.degraded, spikes);

    // Sustained slow frames: 30 FPS. Not after 3s, yes after ~4-5s.
    await reset();
    await drive(90, 30);
    const at3 = await state();
    await drive(60, 30);
    const at5 = await state();
    check("adaptive: needs ~4s of slow frames (not degraded after 3s)", !at3.degraded, at3);
    check("adaptive: sustained 33ms frames -> starfield 'battery' quality + reduced effects", at5.degraded && at5.quality === "battery" && at5.body && /Effects reduced/.test(at5.hint), at5);
    await page.evaluate(() => window.__setManualRaf(false));
    await page.waitForTimeout(250);
    await shot(page, "26-adaptive-reduced-constellation.png");
    await page.evaluate(() => window.__setManualRaf(true));
    await page.waitForFunction(() => window.__rafQueueLen() > 0, null, { timeout: 5000, ...poll });
    await drive(6, 60); // absorb the real -> virtual clock handover

    // Lyric timing stays exact while reduced
    const dt = await page.evaluate(() => { const p0 = localProgressMs; window.__drive(120, 120); return localProgressMs - p0; });
    check("adaptive: lyric timing unchanged while reduced", Math.abs(dt - 1000) < 20, dt);

    // Smooth again: not restored after 6s, restored after ~10-14s (hysteresis)
    await drive(6 * 60, 60);
    const at6 = await state();
    await drive(8 * 60, 60);
    const at14 = await state();
    check("adaptive: restore waits ~10s of good frames", at6.degraded, at6);
    check("adaptive: restored after sustained good frames", !at14.degraded && at14.quality === "high" && !at14.body, at14);

    // Relapse soon after the restore: reduced for the session, no flip-flop
    await drive(5 * 30, 30);
    const relapse = await state();
    await drive(40 * 60, 60);
    const later = await state();
    check("adaptive: relapse within 60s locks reduced quality (no flip-flop)", relapse.degraded && relapse.locked && later.degraded && /this session/.test(later.hint), { relapse, later });

    // Changing the frame-rate mode is a fresh start; Battery Saver never measures
    await page.evaluate(() => { const s = document.getElementById("frameRateSelect"); s.value = "battery"; s.dispatchEvent(new Event("change")); });
    await page.waitForTimeout(30);
    await drive(8 * 30, 30);
    const bat = await state();
    check("adaptive: off in Battery Saver (no reduced-effects class)", !bat.degraded && !bat.body && bat.quality === "battery", bat);
    await page.evaluate(() => { const s = document.getElementById("frameRateSelect"); s.value = "max"; s.dispatchEvent(new Event("change")); });
    await page.waitForTimeout(30);
    const fresh = await state();
    check("adaptive: mode change clears the session lock", !fresh.degraded && !fresh.locked && fresh.quality === "high", fresh);

    // Hidden document: never measured
    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await drive(8 * 30, 30);
    const hidden = await state();
    await page.evaluate(() => {
      delete document.hidden;
      document.dispatchEvent(new Event("visibilitychange"));
    });
    check("adaptive: no measuring while the document is hidden", !hidden.degraded, hidden);
    // Max mode measures too
    await drive(6 * 30, 30);
    const maxSlow = await state();
    check("adaptive: active in Maximum mode", maxSlow.degraded, maxSlow);
    await page.evaluate(() => window.__setManualRaf(false));
    check("no page errors (adaptive quality)", errors.length === 0, errors);
    await context.close();
  }
}

module.exports = { run };
