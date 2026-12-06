// LUMEN 4.1 review fixes (lyrics-ux track): Spotify player-refusal notice (F1), action toast
// pointer hand-off with the Dynamic Pill (F2), action toast never blocks controls (F3).
// Called from run.js after v41-checks.js.
"use strict";
const path = require("path");

const SPOT = { connected: true, track: "Silver Streets", artist: "Test Artist", album: "Night Atlas", progressMs: 4000, durationMs: 200000, playing: true, image: "art.svg", shuffleState: false, repeatState: "off" };
const MEDIA = { track: "Silver Streets", artist: "Test Artist", album: "Night Atlas", progressMs: 4000, durationMs: 200000, playing: true, image: "art.svg", device: "Spotify" };
const PLAYER_403 = { ok: false, error: "Spotify only lets Premium accounts control playback from apps. System Media works with free accounts (no setup).", errorCode: "premium-required", errorContext: "player", status: 403 };
const ACTION_TOAST = `toast("Controlling playback from LUMEN needs Spotify Premium", { action: { label: "Use System Media (no setup)", onClick: () => { window.__toastClicks = (window.__toastClicks || 0) + 1; } } })`;

async function run(browser, { newPage, check, out }) {
  const shot = (page, name) => page.screenshot({ path: path.join(out, name) });

  // ---------- F1: a refused playback command keeps its own explanation ----------
  {
    const { page, context, errors } = await newPage(browser, {
      pre: `window.__lumenMock.settings.musicService = "spotify"; window.__lumenMock.settings.connected = true;
            window.__lumenMock.spotify = ${JSON.stringify(SPOT)};`,
      settle: 2500
    });
    const ui = () => page.evaluate(() => {
      const t = document.getElementById("toastPill");
      return {
        notice: getComputedStyle(document.getElementById("spotifyPolicyNotice")).display,
        general: getComputedStyle(document.getElementById("spotifyPremiumBox")).display,
        noticeTitle: document.getElementById("spotifyPolicyTitle").textContent,
        noticeText: document.getElementById("spotifyPolicyText").textContent,
        cardTitle: document.getElementById("spotifyStatusTitle").textContent,
        cardSub: document.getElementById("spotifyStatusSubtitle").textContent,
        cardDisconnected: document.getElementById("spotifyStatusCard").classList.contains("disconnected"),
        toast: t.textContent, toastShown: t.classList.contains("show"), toastAction: !!t.querySelector(".toast-action"),
        code: spotifyPolicyCode, source: spotifyPolicySource
      };
    });
    await page.evaluate((r) => { window.__lumenMock.spotifyResult = r; }, PLAYER_403);
    await page.click("#ctlPlayPause");
    await page.waitForTimeout(250);
    const first = await ui();
    check("F1 refused Play (reads work): player toast, not the 'Client ID connection' one",
      first.toastShown && first.toastAction && /Controlling playback/.test(first.toast) && !/Client ID/.test(first.toast), first);
    check("F1 refused Play: card notice explains playback control (connection works)",
      first.notice === "flex" && first.general === "none" && /Controlling playback needs Spotify Premium/.test(first.noticeTitle) && /connection works/.test(first.noticeText) && /System Media/.test(first.noticeText) && /free accounts/.test(first.noticeText),
      first);
    check("F1 refused Play: card stays connected and says what is limited",
      !first.cardDisconnected && /Connected/.test(first.cardTitle) && /Premium/.test(first.cardSub), { cardTitle: first.cardTitle, cardSub: first.cardSub });

    // The next successful polls must not remove the explanation
    await page.evaluate(async () => { await pollSpotify(); await pollSpotify(); });
    await page.waitForTimeout(3800); // and one scheduled poll (3.5 s)
    const polled = await ui();
    const polls = await page.evaluate(() => window.__lumenMock.calls.filter((c) => c[0] === "currentSpotify").length);
    check("F1 the player notice survives the following successful polls",
      polled.notice === "flex" && polled.code === "premium-required" && polled.source === "player" && polled.cardTitle === first.cardTitle && polls >= 3,
      { notice: polled.notice, code: polled.code, cardTitle: polled.cardTitle, polls });

    await page.click("#openSettingsBtn");
    await page.click('.tab-btn[data-tab="tab-spotify"]');
    await page.waitForTimeout(400);
    await shot(page, "30-spotify-player-refused-card.png");
    const ctas = await page.evaluate(() => Array.from(document.querySelectorAll("#spotifyConfigSection button")).filter((b) => b.offsetParent && /Use System Media/.test(b.textContent)).map((b) => b.id));
    check("F1 Settings shows the player explanation with one System Media button", JSON.stringify(ctas) === JSON.stringify(["spotifyPolicyUseSystem"]), ctas);
    await page.click("#settingsCloseBtn");

    // Second refusal: plain message (one action toast per explanation per session)
    const again = await page.evaluate(async () => {
      const t = document.getElementById("toastPill");
      t.classList.remove("show"); t.textContent = "";
      const r = await runSpotifyAction(() => window.lumen.nextSpotify());
      return { r, text: t.textContent, action: !!t.querySelector(".toast-action") };
    });
    check("F1 second refusal: no second action toast", again.r.ok === false && !again.r.policyHandled && !again.action, again);

    // Spotify accepts a command (the account got Premium): explanation goes away
    await page.evaluate(() => { window.__lumenMock.spotifyResult = true; });
    await page.evaluate(() => runSpotifyAction(() => window.lumen.nextSpotify()));
    const accepted = await ui();
    check("F1 an accepted command clears the player notice and the card title",
      accepted.notice === "none" && accepted.general !== "none" && accepted.cardTitle === "Spotify Connected ✓" && accepted.code === "",
      { notice: accepted.notice, general: accepted.general, cardTitle: accepted.cardTitle });

    // Refused again, then reads start failing: the read explanation replaces the player one
    await page.evaluate((r) => { window.__lumenMock.spotifyResult = r; }, PLAYER_403);
    await page.evaluate(() => runSpotifyAction(() => window.lumen.playSpotify()));
    const back = await ui();
    await page.evaluate(async () => {
      window.__lumenMock.spotify = { connected: false, errorCode: "premium-required", status: 403, error: "Spotify now needs Spotify Premium for a Client ID connection." };
      await pollSpotify();
    });
    const readFail = await ui();
    check("F1 a failing read replaces the player notice with the connection notice",
      back.source === "player" && readFail.source === "read" && /needs Premium for this connection/.test(readFail.noticeTitle) && readFail.cardDisconnected && /Premium required/.test(readFail.cardTitle),
      { back: back.source, readFail: { source: readFail.source, title: readFail.noticeTitle, card: readFail.cardTitle } });
    // While reads fail, a refused command does not swap in the 'connection works' copy
    await page.evaluate(() => runSpotifyAction(() => window.lumen.playSpotify()));
    const keep = await ui();
    check("F1 while reads fail, a refused command keeps the connection notice", keep.source === "read" && /needs Premium for this connection/.test(keep.noticeTitle), { source: keep.source, title: keep.noticeTitle });

    // Reconnect clears everything
    await page.evaluate((s) => { window.__lumenMock.spotify = s; window.__lumenMock.emit("spotify:status", { connected: true }); }, SPOT);
    await page.waitForTimeout(250);
    const reconnected = await ui();
    check("F1 reconnect clears the notice", reconnected.notice === "none" && reconnected.code === "" && reconnected.cardTitle === "Spotify Connected ✓", { notice: reconnected.notice, card: reconnected.cardTitle });

    // A player notice, then Spotify reports 'not connected' (no code): the 'works' copy goes
    await page.evaluate(() => runSpotifyAction(() => window.lumen.playSpotify()));
    const pn = await ui();
    await page.evaluate(async () => { window.__lumenMock.spotify = null; await pollSpotify(); });
    const gone = await ui();
    check("F1 losing the connection clears a player notice", pn.source === "player" && gone.notice === "none" && gone.cardDisconnected, { before: pn.source, notice: gone.notice, card: gone.cardTitle });

    // Disconnect clears a player notice too
    await page.evaluate((s) => { window.__lumenMock.spotify = s; }, SPOT);
    await page.evaluate(async () => { await pollSpotify(); await runSpotifyAction(() => window.lumen.playSpotify()); });
    const pn2 = await ui();
    await page.click("#openSettingsBtn");
    await page.click('.tab-btn[data-tab="tab-spotify"]');
    await page.waitForTimeout(200);
    await page.click("#btnDisconnectSpotify");
    await page.waitForTimeout(200);
    const disc = await ui();
    check("F1 disconnect clears a player notice", pn2.source === "player" && disc.notice === "none" && disc.code === "", { before: pn2.source, notice: disc.notice });
    check("no page errors (F1 player notice)", errors.length === 0, errors);
    await context.close();
  }
  {
    // A refused sign-in reported by a playback command (errorContext "token") is a connection
    // problem, not a playback one: connection copy, never 'your connection works'
    const { page, context, errors } = await newPage(browser, {
      pre: `window.__lumenMock.settings.musicService = "spotify"; window.__lumenMock.settings.connected = true;
            window.__lumenMock.spotify = ${JSON.stringify(SPOT)};`,
      settle: 2500
    });
    const r = await page.evaluate(async () => {
      window.__lumenMock.spotifyResult = { ok: false, error: "Spotify now needs Spotify Premium for a Client ID connection.", errorCode: "premium-required", errorContext: "token" };
      const res = await runSpotifyAction(() => window.lumen.playSpotify());
      return { res, source: spotifyPolicySource, title: document.getElementById("spotifyPolicyTitle").textContent, toast: document.getElementById("toastPill").textContent };
    });
    check("F1 token refusal via a command uses the connection copy", r.source === "read" && /for this connection/.test(r.title) && /Client ID/.test(r.toast) && r.res.policyHandled, r);
    check("no page errors (F1 token context)", errors.length === 0, errors);
    await context.close();
  }

  // ---------- F2: fast moves between the action toast and the Dynamic Pill ----------
  {
    const { page, context, errors } = await newPage(browser, { viewport: { width: 480, height: 240 }, settle: 1500 });
    await page.mouse.move(470, 235);
    await page.evaluate(() => switchMode("pill"));
    await page.waitForTimeout(3500);
    await page.evaluate(ACTION_TOAST);
    await page.waitForTimeout(500);
    const geo = await page.evaluate(() => {
      const r = (el) => { const b = el.getBoundingClientRect(); return [b.left, b.top, b.right, b.bottom]; };
      return { pill: r(document.getElementById("dynamicPill")), toast: r(document.getElementById("toastPill")), btn: r(document.querySelector("#toastPill .toast-action")) };
    });
    await shot(page, "31-pill-action-toast.png");
    const ign = () => page.evaluate(() => window.__lumenMock.calls.filter((c) => c[0] === "setIgnoreMouse").map((c) => c[1]));
    const reset = () => page.evaluate(() => { window.__lumenMock.calls.length = 0; });
    const mid = (r) => [(r[0] + r[2]) / 2, (r[1] + r[3]) / 2];
    const [bx, by] = mid(geo.btn);
    const [px, py] = mid(geo.pill);
    await reset();
    await page.mouse.move(geo.toast[0] + 30, by, { steps: 3 });
    await page.waitForTimeout(120);
    const onText = await ign();
    check("F2 pill mode: the toast's text stays click-through", onText.length === 0, onText);
    await reset();
    await page.mouse.move(bx, by, { steps: 3 });
    await page.waitForTimeout(120);
    const onBtn = await ign();
    check("F2 pill mode: the toast's button takes the mouse", JSON.stringify(onBtn) === "[false]", onBtn);
    await reset();
    await page.mouse.move(px, py, { steps: 1 }); // one fast move from the button onto the pill
    await page.waitForTimeout(300);
    const seq = await ign();
    const hovering = await page.evaluate(() => dynamicPill._hovering);
    check("F2 toast -> pill in one move: the hovered pill keeps the mouse", hovering && seq.length > 0 && seq[seq.length - 1] === false, { seq, hovering });
    await reset();
    await page.mouse.move(470, 235, { steps: 1 });
    await page.waitForTimeout(250);
    const outSeq = await ign();
    check("F2 leaving the pill restores click-through", outSeq[outSeq.length - 1] === true, outSeq);
    check("no page errors (F2 pill toast)", errors.length === 0, errors);
    await context.close();
  }

  // ---------- F3: an action toast never blocks controls ----------
  {
    const coverage = (page) => page.evaluate(() => {
      const covered = [];
      document.querySelectorAll("button, #seekTrack, .sync-val").forEach((b) => {
        if (b.closest("#toastPill")) return;
        const r = b.getBoundingClientRect();
        if (!r.width || !r.height || !b.offsetParent) return;
        const pts = [[0.5, 0.5], [0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]];
        if (pts.some(([fx, fy]) => { const el = document.elementFromPoint(r.left + r.width * fx, r.top + r.height * fy); return el && el.closest("#toastPill"); })) covered.push(b.id || b.className);
      });
      const btn = document.querySelector("#toastPill .toast-action");
      const br = btn.getBoundingClientRect();
      const hitBtn = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2) === btn;
      return { covered, hitBtn };
    });
    const results = {};
    for (const vp of [{ width: 800, height: 560 }, { width: 1180, height: 740 }]) {
      const { page, context, errors } = await newPage(browser, { viewport: vp, pre: `window.__lumenMock.media = ${JSON.stringify(MEDIA)};`, settle: 2000 });
      for (const mode of ["desktop", "ambient-lock"]) {
        if (mode !== "desktop") { await page.evaluate((m) => switchMode(m), mode); await page.waitForTimeout(3200); }
        await page.evaluate(ACTION_TOAST);
        await page.waitForTimeout(400);
        results[`${mode}@${vp.width}`] = await coverage(page);
        await shot(page, `32-action-toast-${mode}-${vp.width}.png`);
      }
      if (errors.length) results[`errors@${vp.width}`] = errors;
      await context.close();
    }
    {
      const { page, context, errors } = await newPage(browser, { viewport: { width: 1440, height: 900 }, pre: `window.__lumenMock.media = ${JSON.stringify(MEDIA)};`, settle: 2500 });
      await page.evaluate(() => switchMode("everywhere"));
      await page.waitForTimeout(3200);
      await page.evaluate(ACTION_TOAST);
      await page.mouse.move(720, 870); // shows the HUD dock
      await page.waitForTimeout(600);
      results["everywhere@1440"] = await coverage(page);
      await shot(page, "32-action-toast-everywhere-1440.png");
      // The button still works (also with click-through on: it takes the mouse while hovered)
      await page.evaluate(async () => { await saveSettingsPatch({ clickThrough: true }); window.__lumenMock.calls.length = 0; });
      await page.evaluate(ACTION_TOAST);
      await page.waitForTimeout(400);
      await page.hover("#toastPill .toast-action");
      const held = await page.evaluate(() => window.__lumenMock.calls.filter((c) => c[0] === "setIgnoreMouse").map((c) => c[1]));
      await page.click("#toastPill .toast-action");
      await page.waitForTimeout(200);
      const after = await page.evaluate(() => ({ clicks: window.__toastClicks || 0, ign: window.__lumenMock.calls.filter((c) => c[0] === "setIgnoreMouse").map((c) => c[1]) }));
      check("F3 Everywhere click-through: the toast button takes the mouse, works, then gives it back",
        held[held.length - 1] === false && after.clicks === 1 && after.ign[after.ign.length - 1] === true, { held, after });
      if (errors.length) results["errors@1440"] = errors;
      await context.close();
    }
    const blocked = Object.entries(results).filter(([k, v]) => !k.startsWith("errors") && (v.covered.length || !v.hitBtn));
    check("F3 action toast covers no control (Desktop/Ambient Lock 800x560 + 1180x740, Everywhere HUD) and its button is reachable", blocked.length === 0, results);
    check("no page errors (F3 toast placement)", !Object.keys(results).some((k) => k.startsWith("errors")), Object.entries(results).filter(([k]) => k.startsWith("errors")));
  }
}

module.exports = { run };
