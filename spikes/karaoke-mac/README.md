# lumen-tap: karaoke feasibility test for macOS

This is a small test tool, not part of the LUMEN app. It checks one question:

> Can LUMEN grab the audio that Spotify (or Apple Music) is playing, mute the
> original, and play a "vocals turned down" version instead?

It uses Apple's Core Audio **process taps**, which need **macOS 14.2 or newer**.

## 1. Get the tool

The tool is built by GitHub Actions (workflow "karaoke-spike").

**Option A: website**
1. Open the repo on GitHub → **Actions** → **karaoke-spike (macOS tap test tool)**.
2. Click the newest green run.
3. Scroll down to **Artifacts** and download **lumen-tap-macos**.

**Option B: terminal**
```bash
gh run list --repo Alok2709-dev/LUMEN --branch claude/karaoke-spike --limit 3
gh run download <RUN_ID> --repo Alok2709-dev/LUMEN --name lumen-tap-macos --dir ~/lumen-tap
```

## 2. Unzip and unblock it

The download contains `build/lumen-tap.zip` (plus this README). In Terminal:

```bash
cd ~/lumen-tap            # or wherever you put the download
unzip -o build/lumen-tap.zip
chmod +x lumen-tap
xattr -d com.apple.quarantine lumen-tap   # "No such xattr" is fine, it means it is already clean
./lumen-tap --version
```

If macOS still says it "cannot be opened", go to System Settings → Privacy & Security
and click **Open Anyway**, then run it again.

## 3. Run it

1. Open Spotify and **start playing a song**.
2. In Terminal, list the audio processes:
   ```bash
   ./lumen-tap list
   ```
   Look for lines marked `<--` (Spotify is `com.spotify.client`, Apple Music is `com.apple.Music`).
   `OUT = yes` means that process is playing sound right now.
3. Start the test:
   ```bash
   ./lumen-tap run --app com.spotify.client
   ```
   While it runs, press these keys (no Enter needed):

   | key | mode | what you should hear |
   |-----|------|----------------------|
   | `p` | pass | the song, normal (played by lumen-tap, not by Spotify) |
   | `c` | center | a crude karaoke effect: vocals quieter, sounds thinner |
   | `o` | off | silence (proves Spotify's own sound is muted) |
   | `q` | quit | stops and gives Spotify its sound back |

   `Ctrl+C` also quits cleanly. You can start in a mode with `--mode center`, and stop
   automatically with `--seconds 30`.

Every second it prints a line like:
```
[  12s] mode center | in RMS  -18.2 dBFS  peak  -3.1 dBFS | callbacks  94 | app playing: yes
```
`in RMS` and `peak` show how loud the captured audio is. `-inf` means pure silence.

## 4. Permission (important)

macOS must allow your **terminal app** to record system audio.

- The first run may show a dialog: click **Allow**.
- If there is no dialog, or the tool warns "input is pure digital silence":
  1. System Settings → **Privacy & Security** → **Screen & System Audio Recording**.
  2. Turn on **Terminal** (or iTerm, etc.) under "System Audio Recording Only" or the
     main list. Use `+` to add it if it is missing.
  3. Quit Terminal completely (Cmd+Q), open it again, run the test again.

Note: without permission, macOS often does **not** show an error. You just get silence.
That is why the tool prints the input level.

## 5. If something goes wrong

- Spotify stays silent after the tool stopped: run `./lumen-tap list` and check the last
  line says `Process taps currently registered: 0`. If Spotify is still silent, quit and
  reopen Spotify, and please report it (that is a bug we need to know about).
- "No Core Audio process found": press play in Spotify first, then try again.
- You hear nothing in any mode but the levels move: report the `IO layout` line, then try
  `--in-buffer 0`.

## 6. TEST CHECKLIST (please send this back)

Copy this list, fill it in, and also paste the first ~30 lines the tool printed
(they include the latency and the `IO layout` line).

| # | Test | Result |
|---|------|--------|
| a | Spotify, mode `off` (`o`): is Spotify silent? | PASS / FAIL |
| b | Spotify, mode `pass` (`p`): does the song play normally through lumen-tap? | PASS / FAIL |
| c | Spotify, mode `center` (`c`): do the vocals get quieter? Score 1–5 (1 = no change, 5 = almost gone) | PASS / FAIL, score: _ |
| d | Printed latency (the "estimated extra delay" ms numbers). Do audio and LUMEN lyrics still feel in sync? | ___ ms, in sync: YES / NO |
| e | Apple Music: run `./lumen-tap run --app com.apple.Music` and repeat a–c. Do you get audio, or only silence / "pure digital silence" warnings? (This is the DRM check.) | AUDIO / SILENCE |
| f | After quitting (`q` and also `Ctrl+C`), does Spotify play normally again? | PASS / FAIL |
| g | macOS version (Apple menu → About This Mac) and Mac model (e.g. MacBook Air M2) | ______ |

Extra (optional): what output were you using (built-in speakers, wired headphones,
AirPods/Bluetooth)? Bluetooth adds a lot of delay, so please say which one.
