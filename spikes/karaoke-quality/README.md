# Karaoke spike: vocal-removal quality (experiment 2)

Offline comparison of vocal-reduction methods for a live karaoke mode: centre cancel, centre cancel with bass kept, Open-Unmix (UMX-HQ, UMX-L) and Demucs htdemucs. Metrics: BSSEval SDR/SIR on 20 MUSDB18 7-second test clips, real-time factor, and chunked streaming (0.5-2 s) latency.

- `report.md`: results, streaming table, recommendation, limitations
- `exp2.py`: the experiment; `summarize.py`: tables; `diag_crossover.py`: the bass-crossover check

The MUSDB18 audio is for research and education only and is not included. `exp2.py` downloads the 7-second preview set itself (`musdb` package, from zenodo.org).
