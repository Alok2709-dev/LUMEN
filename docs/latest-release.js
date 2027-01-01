/* LUMEN website: point the download buttons at the newest GitHub release.
   LUMEN by Alok Shukla

   The buttons in index.html keep working links to a known release as the
   fallback (no JavaScript, offline, GitHub API rate limit). When the API
   answers, the newest published release's Windows installer and Mac disk
   image replace them, so a new release needs no website change. */
(function () {
  "use strict";
  var API = "https://api.github.com/repos/Alok2709-dev/LUMEN/releases/latest";
  var CACHE_KEY = "lumen-latest-release";
  var CACHE_MS = 10 * 60 * 1000;
  var SAFE_URL = /^https:\/\/github\.com\/Alok2709-dev\/LUMEN\/releases\/download\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

  function pick(release) {
    if (!release || release.draft || release.prerelease || !Array.isArray(release.assets)) return null;
    var win = null, mac = null;
    release.assets.forEach(function (a) {
      var name = String((a && a.name) || ""), url = String((a && a.browser_download_url) || "");
      if (!SAFE_URL.test(url)) return;
      if (!win && /^LUMEN-Setup-[0-9][0-9A-Za-z.-]*\.exe$/.test(name)) win = url;
      if (!mac && /^LUMEN-[0-9][0-9A-Za-z.-]*-mac\.dmg$/.test(name)) mac = url;
    });
    var version = String(release.tag_name || "").replace(/^v/, "");
    if (!win || !mac || !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(version)) return null;
    return { version: version, win: win, mac: mac };
  }

  function apply(info) {
    var w = document.getElementById("btnWin"), m = document.getElementById("btnMac"), v = document.getElementById("versionLabel");
    if (w) w.href = info.win;
    if (m) m.href = info.mac;
    if (v) v.textContent = "Version " + info.version;
  }

  function cached() {
    try {
      var c = JSON.parse(sessionStorage.getItem(CACHE_KEY) || "null");
      if (c && Date.now() - c.at < CACHE_MS && c.info) return c.info;
    } catch (e) { /* storage unavailable */ }
    return null;
  }

  function run() {
    var hit = cached();
    if (hit) return apply(hit);
    if (!window.fetch) return;
    fetch(API, { headers: { Accept: "application/vnd.github+json" } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (release) {
        var info = pick(release);
        if (!info) return;
        apply(info);
        try { sessionStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), info: info })); } catch (e) { /* ignore */ }
      })
      .catch(function () { /* keep the fallback links */ });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", run);
  else run();
})();
