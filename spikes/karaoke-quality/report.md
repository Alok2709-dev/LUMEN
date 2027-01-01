# LUMEN karaoke mode: vocal-reduction experiment (exp2)

**Question:** which method could reduce the singer in whatever Spotify is playing, live, with an acceptable delay?
**Data:** the MUSDB18 7-s preview test set, first 20 tracks (6.8 s each, 44.1 kHz stereo). Ground-truth vocals and accompaniment are available. It was downloaded from zenodo via `musdb`. The audio stays in this folder: research and education use only.
**Machine:** Linux container, 4 CPU cores, no GPU, PyTorch 2.16 on CPU. **Not** the user's Apple Silicon Mac.
**Reproduce:** `exp2.py` (`prep`, `offline`, `eval`, `stream`, `eval_stream`, `listen`), then `run_chain.sh`, `run_chain2.sh`, `summarize.py` and `diag_crossover.py`. Raw numbers are in `results/*.json` and `results/*.log`.

## Metrics (target = accompaniment)
- **SDR:** BSSEval v4 via museval, 1-s frames, median over frames, then median over the 20 tracks. An SI-SDR computed in numpy is given as a cross-check.
- **Vocal leakage:** (a) **SIR** of the accompaniment estimate from BSSEval. This is the energy explained by the true accompaniment vs. the energy explained by the true vocals, using a 512-tap filtered projection onto the true vocals. Higher means less vocal. (b) **Vocal gain:** a per-channel least-squares fit, est ≈ a·acc + b·voc, reported as 20·log10|b|. It shows how loud the true vocal still is (0 dB = untouched). Caveats: (b) is zero-lag, so it misses reverberant or delayed vocal and is optimistic. (a) is a ratio, so a method that keeps more accompaniment (e.g. the bass) gets a higher SIR even if the same vocal remains.
- **RTF** = processing time / audio duration. One warm-up run, then all 20 clips, at `torch.set_num_threads(4)` and `(2)`.
- The unprocessed **mix** is included as a do-nothing baseline.

## Results (20 clips, medians)

| Method | SDR dB | SI-SDR dB | SIR dB (leakage, higher = better) | Vocal gain dB | RTF 4 thr | RTF 2 thr | Size MB | Licence (weights) | Live? |
|---|---|---|---|---|---|---|---|---|---|
| Mix (no processing) | 4.17 | 4.06 | 4.22 | 0.0 | – | – | – | – | – |
| Centre cancel (L−R)/2, R = −(L−R)/2 | 0.30 | −10.42 | 3.98 | −21.1 | 0.0001 | 0.0001 | 0 | none (DSP) | Yes, buffer-limited (~ms) |
| Centre cancel, literal mono (L−R)/2 on both channels | −0.72 | −27.62 | 3.98 | −21.1 | 0.0001 | 0.0001 | 0 | none | Yes |
| Centre cancel, bass kept (causal LR4 crossover at 180 Hz) | −1.61 | −17.78 | 11.71 | −25.9 | 0.0012 | 0.0012 | 0 | none | Yes, buffer-limited |
| ↳ same, zero-phase crossover (offline diagnostic only) | 4.78 | 3.15 | 10.83 | – | – | – | – | – | (needs linear-phase FIR, ~20–50 ms) |
| Open-Unmix UMX-HQ (vocals + residual, Wiener 1 iteration) | 11.10 | 10.27 | 15.21 | −16.0 | 0.070 | 0.109 | 35.6 | **MIT** (zenodo record 3370489, checked via API) | **Yes**, ~0.7 s delay |
| Open-Unmix UMX-L | 12.03 | 11.28 | 18.52 | −21.6 | 0.163 | 0.288 | 113.1 | Code MIT. Weights **not verified here** (zenodo API kept returning 429/500). From memory, the Open-Unmix README says UMX-L weights are CC BY-NC-SA 4.0 (non-commercial): check before shipping | **Yes at 4 threads** (~0.8 s). Marginal at 2 threads |
| Demucs htdemucs (shifts = 0, overlap 0.25, sum of the non-vocal stems) | **13.34** | 12.63 | **18.89** | −19.1 | 0.82* | 1.36* | 84.1 | MIT (code and repo). The README names no separate weight licence | **No** on this CPU (≥ ~6 s delay) |
| MDX-Net ONNX | not run | | | | | | | Skipped: community weights usually have no clear licence, and the budget was short | |

\*The htdemucs RTF is inflated on 6.8-s clips: the 25 %-overlap splitter runs **two** 7.8-s passes. One pass took 3.05–3.27 s at 4 threads and 4.98–5.34 s at 2 threads, measured directly on 1.5-s and 3-s windows. That suggests a full-song RTF of about 0.55 at 4 threads and about 0.9 at 2 threads (3.2 s or 5.2 s per 5.85-s stride). This is an estimate, not a measurement.

**Observations**
- htdemucs beats UMX-L on **20 of 20** clips (+1.3 dB median). UMX-L beats UMX-HQ on 15 of 20.
- The cheap methods score **below the unprocessed mix** on SDR. They delete centre-panned instruments too (kick, snare, bass, lead guitar). Plain centre cancel barely changes SIR (3.98 vs 4.22 dB), even though the dry lead vocal drops by about 21 dB on the zero-lag proxy. What is left is vocal reverb or doubles plus a thinned band, so relative to the remaining music the vocal is about as prominent as before.
- The SDR penalty for the bass-kept method comes from the causal crossover's phase shift. With the same crossover in zero phase, SDR goes from −1.61 to 4.78 dB (`results/diag_crossover.txt`). This is probably mostly a metric artefact. A live version should use a linear-phase FIR crossover with matched delay.

## Streaming (causal chunks, look-back context, 50-ms crossfade)
Every *hop*, the model runs on [now − ctx − hop, now] and keeps the newest *hop* samples. The output is crossfaded over 50 ms with the previous block. **Delay ≈ hop + 0.05 s + p95 compute per block.** Audio I/O and capture buffers are not included. ΔSDR is the paired per-track difference from the same model run on the whole clip (20 tracks; 2-thread timing on 5 tracks).

| Model, hop / look-back | SDR | ΔSDR median [IQR] | SIR | Compute per block p95 (4 thr) | RTF p95 (4 thr) | RTF p95 (2 thr) | Min. delay (4 thr) |
|---|---|---|---|---|---|---|---|
| UMX-HQ 0.5 s / 1 s | 10.91 | −0.15 [−0.30, +0.11] | 15.58 | 0.16 s | 0.32 | 0.46 | **0.71 s** |
| UMX-HQ 1 s / 1 s | 10.95 | −0.06 [−0.24, +0.11] | 15.43 | 0.21 s | 0.21 | 0.30 | 1.26 s |
| **UMX-L 0.5 s / 1 s** | 11.69 | −0.32 [−0.59, −0.14] | 17.81 | 0.24 s | 0.48 | **1.12 (not sustainable)** | **0.79 s** |
| UMX-L 0.5 s / 3 s | 11.79 | −0.21 [−0.37, −0.10] | 18.19 | 0.55 s | 1.11 (no) | 2.45 (no) | – |
| UMX-L 1 s / 1 s | 11.81 | −0.23 [−0.33, −0.06] | 18.46 | 0.29 s | 0.29 | 0.55 | 1.34 s |
| UMX-L 1 s / 3 s | 11.84 | −0.19 [−0.24, −0.08] | 18.75 | 0.73 s | 0.73 | 1.46 (no) | 1.78 s |
| UMX-L 2 s / 3 s | 11.93 | −0.11 [−0.20, −0.03] | 18.66 | 0.95 s | 0.48 | 0.90 | 3.00 s |
| htdemucs, any hop | – | not run in streaming mode | – | ~3.1–3.3 s fixed (every call is padded to a 7.8-s segment) | ≥1 unless hop ≥ ~3.3 s | ≥1 unless hop ≥ ~5.3 s | ≥ ~6.5 s (derived) |

**Key answer:** live karaoke with **under 1 s of delay is feasible on this CPU** with Open-Unmix at a 0.5-s hop and 1-s look-back. The delay is about 0.7–0.8 s and the cost is only **0.15–0.3 dB SDR** vs whole-clip processing. More look-back buys little: about 0.1 dB for 2–3× the compute. htdemucs (offline) is +1.4–2.4 dB above the streamed UMX variants but cannot run live here, because each call costs one full 7.8-s window. At 2 threads only UMX-HQ stays comfortably real-time at a 0.5-s hop. Steady-state SDR (frames ≥ 3 s) showed the same pattern.

## Recommendation for LUMEN on macOS
1. Build the live mode on **Open-Unmix in 0.5-s causal chunks with 1-s look-back** (~0.7–0.8 s delay). Start with **UMX-HQ (MIT, 36 MB, lightest)**. Switch to UMX-L (+0.8 dB) only after confirming its weight licence and that it stays real-time on the Mac.
2. Hide the delay: play the processed audio instead of the original, and shift the lyric timeline by the same measured delay. LUMEN already syncs lyrics, so this is a constant offset.
3. Offer **centre cancel with bass kept** (linear-phase crossover) only as an instant "lite" fallback. Tell users it leaves vocal reverb and thins the band. It is not a karaoke-quality result.
4. Use **htdemucs** only for an optional "prepare this song" mode (pre-process ahead of time), not live.
5. Next step on the Mac: export UMX to Core ML, or ONNX with the CoreML EP, and re-measure per-block time at 2 threads. Then run a small listening test that includes Hindi songs.

## Limitations
- MUSDB18 is mostly Western pop/rock, with **no Hindi or Bollywood** (different vocal styles, mixing, and heavy reverb or doubling). The results may not transfer.
- **Only 20 clips of 6.8 s each.** Medians plus paired IQRs are reported, but differences under about 0.3 dB should not be over-read. Short clips also cap the look-back and include a start-up transient. The MUSDB18 previews are lossy stems, and the numbers are not comparable to published full-track SiSEC scores.
- **This CPU is not an Apple Silicon Mac.** M-series CPUs, the GPU (MPS) or the ANE via Core ML could be much faster, or the gains could be uneven across layers (LSTMs). None of this was measured. The 2-thread UMX timings were 2–2.6× slower than 4 threads, not 2×, measured on only 5 tracks. The htdemucs single-pass time comes from 2 calls per thread setting.
- The PyTorch CPU index redirected to a host that is not on the allowlist (download-r2.pytorch.org). The PyPI build was used instead, running on CPU only.
- Possible training-data overlap: UMX-L was trained on a private ~400-h dataset (per its docstring), and it is unknown whether it includes the MUSDB test songs. htdemucs used MUSDB-HQ plus 800 songs, with the test set presumably held out (not verified). UMX-HQ was trained on the MUSDB18-HQ train split only.
- The leakage proxies are imperfect (see Metrics). No perceptual or listening test was done: use the files in `listen/`.
- Not assessed: how to capture Spotify's output on macOS (ScreenCaptureKit or a loopback device, plus muting the original), capture and output buffer latency, and whether processing Spotify audio fits Spotify's terms.

## Listening files (`listen/`, MP3 192 kbps, 6.8 s)
Three tracks, chosen as the lowest, median and highest htdemucs SDR: 09 Carlos Gonzalez (7.4 dB), 16 Hollow Ground (13.7 dB) and 10 Cristina Vane (20.1 dB). Each track has five versions: `1_original`, `2_centre_cancel`, `3_centre_cancel_bass180` (the best cheap method on SIR and vocal gain), `4_htdemucs` (the best neural method, offline) and `5_umxl_hop0.5_ctx1.0_4t` (**the live candidate, as it would sound when streamed**).
