# LUMEN 4.2 design: Search & Play (PRO) + extras

Branch: claude/lumen-v4.2, cut from claude/lumen-v4.1 after 4.1 integration.

## Verified constraints (sources checked 2026-12-06)
- Spotify Development Mode, from the February 2026 changelog and migration guide:
  - The app owner must have Premium.
  - Max 5 users per app.
  - One Development Mode Client ID per developer.
  - GET /v1/search max `limit` is now 10 (was 50); default is 5 (was 20).
  - Applies to new apps from 11 Feb 2026 and to existing apps from 9 Mar 2026.
  - Extended quota apps are unaffected.
  - Consequence for LUMEN: in its "bring your own Client ID" model every user is the owner of their own app, so a free user can't use the Web API at all. Player endpoints have always needed Premium anyway.
- LRCLIB, from server source tranxuanthang/lrclib:
  - GET /api/search accepts `q` or `track_name` (+ `artist_name`, `album_name`). It returns ≤ 20 results with full lyrics.
  - GET /api/v2/search is a "pilot" endpoint returning metadata only: id, trackName, artistName, albumName, duration, instrumental, hasWordSync, hasPlainLyrics, hasSyncedLyrics, hasLyricsfile.
  - When saturated: 503 with Retry-After: 1. The hosted instance has a rate-limit layer that isn't in the public repo.
  - Search responses are cached server-side.
- iTunes Search API:
  - Promo content may be used only "to promote store content and not for entertainment purposes", next to a store badge.
  - About 20 calls/min is the commonly cited rate limit.
  - So: NOT used for search results in 4.2.
- Not verified, needs a real-machine check:
  - Whether `spotify:search:<q>` still opens the desktop app's search page.
  - Whether the `music://` search URLs open Music.app search.

## Feature 1: Search & Play palette (PRO; trial counts)
Opened with Ctrl/⌘+K inside LUMEN. Optional global shortcut Ctrl/⌘+Alt+F brings LUMEN forward and opens it.
- Non-PRO users with the trial over see the Pro modal (same gating as modes).

Capability tiers, auto-detected and shown as a small chip in the palette header:
1. **Spotify connected + Premium**
   - Search: Web API /v1/search, type=track, limit=10. "More" pages with offset. Debounced 180 ms, stale requests aborted.
   - Enter = play now: PUT /me/player/play {uris:[uri]}. With no active device, try GET /me/player/devices and pick the computer, else hand off.
   - ⌘/Ctrl+Enter = add to queue: POST /me/player/queue?uri=.
   - 403 PREMIUM_REQUIRED or 404 NO_ACTIVE_DEVICE fall back to tier 3 handoff with a clear message.
   - 429: respect Retry-After.
   - No new OAuth scopes (search needs none; play and queue use user-modify-playback-state, which is already granted).
2. **Apple Music on Mac**
   - Search the user's library with AppleScript: `search library playlist 1 for q only songs`. Cap at 25 results, with a timeout.
   - Enter = `play` that track (by persistent ID).
   - Catalog songs not in the library: "Open in Music" handoff.
3. **Free / everyone else (keyless)**
   - Search: LRCLIB, v2 metadata search first (light), falling back to v1. Results show "synced lyrics ✓" badges, which is LUMEN's own advantage.
   - Enter = hand off to the user's player:
     - Spotify: `spotify:search:<artist> <track>`, which opens the Spotify app on that search; the user presses play once.
     - Apple Music: music.apple.com search.
     - YouTube Music: music.youtube.com/search?q=.
     - Target picked in Settings ("Search opens in…"); default from the detected player.
   - Labelled honestly as "Open in Spotify", not "Play".
   - LUMEN's existing detection then picks up the track and syncs lyrics automatically.
   - Space on a result = preview its synced lyrics (LRCLIB /api/get/:id), "read before you play".

Security:
- Handoff URLs are built in main.js from (target, query) by a new IPC handler `search:handoff`, with an allowlist of schemes and hosts. The renderer never sends a raw URL.
- Query: trim, strip control characters, cap at 200 characters, and encodeURIComponent.

Performance and device fit:
- LRU cache of the last 50 queries.
- At most one request in flight per tier.
- Keyboard first: ↑↓, Enter, ⌘/Ctrl+Enter, Space, Esc, with a focus trap.
- Width clamp(360px, 52vw, 640px); works in the 800×560 minimum window.
- Respects prefers-reduced-motion; no layout shift while results stream in.
- Overlay modes: the palette opens centred, temporarily turns off click-through and restores it on close.

## Feature 2: Hinglish (romanized) lyrics
Toggle "Romanize Hindi lyrics". It transliterates Devanagari lines to readable Latin script:
- Rule-based, offline.
- Inherent-schwa deletion heuristics (word-final, and the VCVCV medial rule).
- Nasalisation (ं/ँ → n/m before labials), nukta forms (ज़ → z, फ़ → f).
- Chandrabindu and visarga handled.

Applied at display time only, so timing is unchanged. Optional "show both" (original small underneath).
Ship a test table of 200+ common words/lines, judged against conventional Hinglish spellings (e.g. "दिल" → "dil", "प्यार" → "pyaar" or "pyar"; aa doubling is configurable).

## Feature 3: Lyric card
Right-click (or press C on) the current line, then "Share lyric card":
- Renders a 1080×1350 PNG: blurred album art, the line, the song and artist, and a small LUMEN mark.
- Copies it to the clipboard (Electron clipboard.writeImage in main), with an optional Save.
- Canvas only, no network.

## Feature 4: Sleep timer
Tray menu, palette command and settings offer 15 / 30 / 45 / 60 min or "end of this song".
- At the end, pause only if playing, then fade LUMEN's own visuals.
- Cancelled by any manual play/pause change.
- Survives mode switches; does not survive restart.

## Dropped (and why)
- Local files: LUMEN isn't a player; it would need a whole audio stack.
- Scraping Spotify search for free users: ToS violation, and fragile.
- iTunes Search for results: Apple's terms limit it to store promotion.

## Tests
- Unit tests for:
  - Each tier adapter (fake fetch / fake osascript).
  - The handoff URL builder (allowlist, encoding).
  - The transliterator (table).
  - The sleep timer (fake clock).
- E2E (Playwright + mock):
  - Palette open, type, arrows, enter.
  - Tier chip.
  - Pro gating.
  - Overlay-mode click-through restore.
  - No console errors.
- macOS CI smoke: the AppleScript search script compiles (osacompile).
