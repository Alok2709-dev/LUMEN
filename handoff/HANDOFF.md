# LUMEN 4.1: where we stopped (6 Dec 2026, ~10:00 UTC)

This branch (`claude/lumen-v4.1-handoff`) only holds notes, review results and test
tools. It is not meant to be merged. The release work is on `claude/lumen-v4.1-themes`.

## Done, merged and pushed on `claude/lumen-v4.1-themes` (CI green on Windows + macOS)
- Windows taskbar thumbnail buttons + jump list (real Windows CI smoke: 9/9)
- Lyrics UX: tap-to-seek, per-song sync offsets, Spotify 2026 Premium messages
  ("Lyrics sync only" for free accounts), battery-aware frame rate, action toasts
- Notch-native Dynamic Pill (mac-notch.js measures the real notch) + review fixes
  (no stale lyric after a song change, swipe follows natural-scrolling setting)
- New app icon "Sound Sun" (build/icon.*, tray/menu bar icons, website favicon,
  generator in scripts/icon); CI checks the tray icon loads and the .app carries it
- Lyric theme host (src/lyric-themes.js) + README "What's New in 4.1" draft
- Local test results at the last merge: e2e 143/143, theme host 25/25, notch pill 41/41,
  stale/swipe 31/31, notch measure 16/16, main-notch 17/17, main 17/17, mac 19/19,
  taskbar 38/38, smoke mode 6/6

## Lyric themes (the user asked for more "pyara" themes like Constellation, not the same)
| Theme | Branch | State |
|---|---|---|
| Sakura Bloom | `claude/lumen-v4.1-theme-sakura` (141420e, based on 0b5c781) | built; reviewed 8/10 with 7 minor findings (reviews/sakura-review.json); fix was half done when stopped: patches/sakura-review-fixes-PARTIAL-unverified.patch (do not trust it, redo the fixes) |
| Firefly Meadow | `claude/lumen-v4.1-theme-fireflies` (cc1fbc9, based on ac7b115) | built, lab 13/13, ~0.16 ms/frame; review not done yet |
| Aurora Veil | `claude/lumen-v4.1-theme-aurora` (0e5e440, based on ac7b115) | built, lab 13/13, ~0.39 ms/frame; review not done yet. Note: in Ambient Lock the aurora runs behind the "NOW PLAYING" label |
| Bubble Pop | none | not started |
| Rainy Window | none | not started |

Each theme only adds src/themes/<id>.js, src/themes/<id>.css and two lines in
src/index.html. Build reports (design, perf, tests): reviews/theme-build-reports.json.
Theme briefs and the build -> review -> fix prompts: workflows/themes-retry.js.

## Next steps (tomorrow)
1. Run review -> fix for Aurora and Fireflies; redo the Sakura fixes from its review.
2. Build, review and fix Bubbles and Rain (briefs in workflows/themes-retry.js).
   IMPORTANT: launch workflows only while the session's working directory is the
   repo (/home/user/lumen); otherwise worktree agents fail at once with
   "not in a git repository". Worktree agents start from origin/main and must
   reset to the 4.1 base themselves.
3. Merge the five theme commits into claude/lumen-v4.1-themes (index.html lines may
   conflict: keep all theme lines), fill the README theme bullet (<!--THEMES-->).
4. `git merge -s ours origin/main`: main (PR #3 merge ebaf5f4) has exactly the tree of
   88e91c1 in the 4.1 history, only with different commit IDs; this makes the 4.1 PR
   merge cleanly.
5. Full tests, one integration review, push `claude/lumen-v4.1`, PR to main, CI,
   then the release link:
   https://github.com/Alok2709-dev/LUMEN/releases/new?tag=v4.1.0&target=claude%2Flumen-v4.1&title=LUMEN%20v4.1.0
6. Then 4.2 (v42/DESIGN.md): PRO search & play (Ctrl/Cmd+K), Hinglish lyrics
   (v42/romanize.js prototype, needs a held-out evaluation), lyric card, sleep timer.

## Test tools in this folder
- tests/e2e-harness: Playwright + mocked preload bridge. `node run.js <repo> <out>` (143
  checks), `node theme-int.js <repo> <out>` (25), `node theme-lab.js <repo> <id> <out>
  [--real-fonts]` (screenshots + perf for one theme), `LUMEN_REPO=<repo> node --test
  test-main.js test-mac.js`.
- tests/win-taskbar: `node test.js <repo>` (38), `node smoke-test.js <repo>` (6).
- tests/notch-pill: `LUMEN_REPO=<repo> node --test test-mac-notch.js test-main-notch.js`,
  `node test-notch-pill.js <repo>`, `node test-stale-swipe.js <repo>`.
Some scripts have absolute paths from the old cloud session (/tmp/claude-0/...): adjust them.
