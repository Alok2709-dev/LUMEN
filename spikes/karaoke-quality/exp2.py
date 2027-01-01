"""LUMEN karaoke experiment 2: vocal reduction methods on MUSDB18 7-s previews.

Usage (inside venv, TORCH_HOME=./torchhome):
  python exp2.py prep        # decode 20 test tracks -> cache/*.npz
  python exp2.py offline     # whole-clip estimates + RTF at 4 and 2 threads
  python exp2.py eval        # BSSEval v4 (museval) SDR / SIR on offline estimates
  python exp2.py stream M    # chunked streaming simulation for model M (umxl|umxhq|htdemucs)
  python exp2.py listen      # write listening MP3s for 3 tracks
All audio stays in this folder (MUSDB18 is research/education-only).
"""
import json, os, sys, time, glob
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
CACHE, EST, RES = [os.path.join(HERE, d) for d in ("cache", "est", "results")]
SR = 44100
N_TRACKS = 20
for d in (CACHE, EST, RES):
    os.makedirs(d, exist_ok=True)


# ----------------------------------------------------------------- data
def prep():
    import musdb
    db = musdb.DB(root=os.path.join(HERE, "data", "musdb"), download=True, subsets="test")
    names = []
    for i, t in enumerate(db.tracks[:N_TRACKS]):
        mix = t.audio.T.astype(np.float32)                       # (2, T)
        voc = t.targets["vocals"].audio.T.astype(np.float32)
        acc = t.targets["accompaniment"].audio.T.astype(np.float32)
        np.savez(os.path.join(CACHE, f"{i:02d}.npz"), mix=mix, voc=voc, acc=acc)
        names.append(t.name)
    json.dump(names, open(os.path.join(CACHE, "names.json"), "w"), indent=1)
    print(len(names), "tracks cached")


def load(i):
    z = np.load(os.path.join(CACHE, f"{i:02d}.npz"))
    return z["mix"], z["voc"], z["acc"]


# ----------------------------------------------------------------- methods
def centre_cancel(mix):
    """(L-R)/2, stereo-consistent: L_out = S, R_out = -S."""
    s = 0.5 * (mix[0] - mix[1])
    return np.stack([s, -s])


def centre_cancel_mono(mix):
    """Literal (L-R)/2 on both channels."""
    s = 0.5 * (mix[0] - mix[1])
    return np.stack([s, s])


def _lr4(fc):
    from scipy.signal import butter
    lp = butter(2, fc, "low", fs=SR, output="sos")
    hp = butter(2, fc, "high", fs=SR, output="sos")
    return np.vstack([lp, lp]), np.vstack([hp, hp])   # Linkwitz-Riley 4th order


def centre_cancel_bass(mix, fc=180.0):
    """Remove centre only above fc: out = LP(M) +/- HP(S), causal LR4 crossover."""
    from scipy.signal import sosfilt
    lp, hp = _lr4(fc)
    m = 0.5 * (mix[0] + mix[1]); s = 0.5 * (mix[0] - mix[1])
    lo = sosfilt(lp, m); hi = sosfilt(hp, s)
    return np.stack([lo + hi, lo - hi]).astype(np.float32)


_MODELS = {}


def get_model(name):
    if name in _MODELS:
        return _MODELS[name]
    import openunmix
    if name == "umxl":
        m = openunmix.umxl(targets=["vocals"], residual=True, niter=1, device="cpu")
    elif name == "umxhq":
        m = openunmix.umxhq(targets=["vocals"], residual=True, niter=1, device="cpu")
    elif name == "htdemucs":
        from demucs.pretrained import get_model as gm
        m = gm("htdemucs")
    m.eval()
    _MODELS[name] = m
    return m


def neural(name, mix):
    import torch
    m = get_model(name)
    x = torch.from_numpy(np.ascontiguousarray(mix))
    with torch.inference_mode():
        if name.startswith("umx"):
            y = m(x[None])[0]                           # (targets=[vocals,residual], 2, T)
            acc = y[1]
        else:
            from demucs.apply import apply_model
            y = apply_model(m, x[None], shifts=0, split=True, overlap=0.25,
                            device="cpu", progress=False)[0]   # (4, 2, T)
            vi = m.sources.index("vocals")
            acc = sum(y[k] for k in range(len(m.sources)) if k != vi)  # demucs 'add' two-stem
    return acc.numpy().astype(np.float32)


METHODS = {
    "centre_cancel": centre_cancel,
    "centre_cancel_mono": centre_cancel_mono,
    "centre_cancel_bass180": centre_cancel_bass,
    "umxhq": lambda x: neural("umxhq", x),
    "umxl": lambda x: neural("umxl", x),
    "htdemucs": lambda x: neural("htdemucs", x),
}


def offline():
    import torch
    timing = {}
    n = len(glob.glob(os.path.join(CACHE, "*.npz")))
    for name, fn in METHODS.items():
        os.makedirs(os.path.join(EST, name), exist_ok=True)
        timing[name] = {}
        for th in (4, 2):
            torch.set_num_threads(th)
            fn(load(0)[0])                                 # warm-up
            tot_t, tot_dur = 0.0, 0.0
            for i in range(n):
                mix = load(i)[0]
                t0 = time.perf_counter(); est = fn(mix); dt = time.perf_counter() - t0
                tot_t += dt; tot_dur += mix.shape[1] / SR
                if th == 4:
                    np.save(os.path.join(EST, name, f"{i:02d}.npy"), est)
            timing[name][f"rtf_{th}t"] = tot_t / tot_dur
            print(name, th, "threads RTF", round(tot_t / tot_dur, 4), flush=True)
    json.dump(timing, open(os.path.join(RES, "timing.json"), "w"), indent=1)


# ----------------------------------------------------------------- metrics
def bss(est_acc, mix, voc, acc):
    """BSSEval v4 (museval), 1-s frames. Returns median-over-frames SDR and SIR of the
    accompaniment estimate. SIR = energy of the part of the estimate explained by the
    true accompaniment vs the part explained by the true vocals (512-tap filtered
    projection) -> our vocal-leakage measure (higher = less vocal left)."""
    import museval
    refs = np.stack([acc.T, voc.T])
    ests = np.stack([est_acc.T, (mix - est_acc).T])
    # museval's silence check sums over channels, so an anti-phase (S, -S) estimate or an
    # all-zero vocal estimate (mix baseline) is rejected; add -140 dBFS noise (no effect on metrics)
    ests = ests + 1e-7 * np.random.default_rng(0).standard_normal(ests.shape)
    sdr, isr, sir, sar = museval.evaluate(refs, ests, win=SR, hop=SR)
    # 4th value: SDR over frames starting at >= 3 s only (steady state for streaming with 3-s look-back)
    return (float(np.nanmedian(sdr[0])), float(np.nanmedian(sir[0])), vocal_gain_db(est_acc, voc, acc),
            float(np.nanmedian(sdr[0][3:])))


def vocal_gain_db(est, voc, acc):
    """Simple leakage proxy: per channel, least-squares fit est ~ a*acc + b*voc (zero lag);
    20*log10|b| = level of the true vocal left in the output (0 dB = untouched). Mean over
    the 2 channels. Misses lagged/reverberant vocal energy, so it is optimistic."""
    g = []
    for c in range(2):
        A = np.stack([acc[c], voc[c]], 1).astype(np.float64)
        coef = np.linalg.lstsq(A, est[c].astype(np.float64), rcond=None)[0]
        g.append(20 * np.log10(abs(coef[1]) + 1e-6))
    return float(np.mean(g))


def evaluate_dir(name, idx=None):
    n = len(glob.glob(os.path.join(CACHE, "*.npz")))
    out = {}
    for i in (idx if idx is not None else range(n)):
        mix, voc, acc = load(i)
        est = mix if name == "mix" else np.load(os.path.join(EST, name, f"{i:02d}.npy"))
        T = min(est.shape[1], mix.shape[1])
        out[i] = bss(est[:, :T], mix[:, :T], voc[:, :T], acc[:, :T])
    return out


def eval_all():
    res = {}
    for name in ["mix"] + list(METHODS):
        t0 = time.time()
        r = evaluate_dir(name)
        res[name] = {str(k): v for k, v in r.items()}
        sdr, sir, vg = [np.median([v[j] for v in r.values()]) for j in range(3)]
        print(f"{name:24s} SDR {sdr:6.2f}  SIR {sir:6.2f}  vocal-gain {vg:6.1f} dB ({time.time()-t0:.0f}s)", flush=True)
    json.dump(res, open(os.path.join(RES, "bss_offline.json"), "w"), indent=1)


# ----------------------------------------------------------------- streaming
def stream_one(name, mix, hop_s, ctx_s, xfade_s=0.05, **kw):
    """Causal block processing: every hop, run the model on [now-ctx-hop, now], keep the
    newest hop samples; crossfade the xfade samples before the block boundary with the
    previous block's estimate (so output lags input by hop + xfade + compute)."""
    hop, ctx, X = int(hop_s * SR), int(ctx_s * SR), int(xfade_s * SR)
    assert ctx >= X
    T = mix.shape[1]
    out = np.zeros_like(mix)
    f_in = np.sin(0.5 * np.pi * np.arange(X) / X) ** 2
    times = []
    for s in range(0, T, hop):
        e = min(s + hop, T)
        a = max(0, s - ctx)
        t0 = time.perf_counter(); y = neural(name, mix[:, a:e])
        times.append((time.perf_counter() - t0, s - a == ctx and e - s == hop))  # (secs, steady-state?)
        out[:, s:e] = y[:, s - a:e - a]
        if s > 0 and X > 0:
            cur = y[:, s - X - a:s - a]
            out[:, s - X:s] = out[:, s - X:s] * (1 - f_in) + cur * f_in
    return out, times


def stream(name, configs, threads=4, idx=None, save_tag=None):
    import torch
    torch.set_num_threads(threads)
    n = len(glob.glob(os.path.join(CACHE, "*.npz")))
    idx = list(range(n)) if idx is None else idx
    neural(name, load(0)[0][:, :SR])                       # warm-up
    results = {}
    for hop_s, ctx_s in configs:
        key = f"{name}_hop{hop_s}_ctx{ctx_s}_{threads}t"
        d = os.path.join(EST, key); os.makedirs(d, exist_ok=True)
        times, full = [], []
        for i in idx:
            mix = load(i)[0]
            out, t = stream_one(name, mix, hop_s, ctx_s)
            np.save(os.path.join(d, f"{i:02d}.npy"), out)
            times += t
        steady = [x for x, ok in times if ok]                 # full look-back and full hop only
        times = np.array(steady if steady else [x for x, _ in times])
        results[key] = dict(hop_s=hop_s, ctx_s=ctx_s, threads=threads, n_blocks=len(times),
                            t_med=float(np.median(times)), t_p95=float(np.percentile(times, 95)),
                            rtf_med=float(np.median(times) / hop_s),
                            rtf_p95=float(np.percentile(times, 95) / hop_s))
        print(key, {k: round(v, 3) for k, v in results[key].items() if k.startswith(("t_", "rtf"))}, flush=True)
    p = os.path.join(RES, f"stream_{save_tag or name}_{threads}t.json")
    json.dump(results, open(p, "w"), indent=1)


def eval_stream(keys):
    res = {}
    for key in keys:
        files = sorted(glob.glob(os.path.join(EST, key, "*.npy")))
        idx = [int(os.path.basename(f)[:2]) for f in files]
        r = evaluate_dir(key, idx)
        res[key] = {str(k): v for k, v in r.items()}
        print(key, "SDR", round(np.median([v[0] for v in r.values()]), 2),
              "SIR", round(np.median([v[1] for v in r.values()]), 2),
              "vgain", round(np.median([v[2] for v in r.values()]), 1), flush=True)
    p = os.path.join(RES, "bss_stream.json")
    old = json.load(open(p)) if os.path.exists(p) else {}
    old.update(res)
    json.dump(old, open(p, "w"), indent=1)


# ----------------------------------------------------------------- listening files
def listen(tracks, cheap, neural_name, extras=()):
    import subprocess, soundfile as sf
    names = json.load(open(os.path.join(CACHE, "names.json")))
    d = os.path.join(HERE, "listen"); os.makedirs(d, exist_ok=True)
    for i in tracks:
        mix = load(i)[0]
        items = {"1_original": mix,
                 "2_centre_cancel": np.load(os.path.join(EST, "centre_cancel", f"{i:02d}.npy")),
                 f"3_{cheap}": np.load(os.path.join(EST, cheap, f"{i:02d}.npy")),
                 f"4_{neural_name}": np.load(os.path.join(EST, neural_name, f"{i:02d}.npy"))}
        for j, extra in enumerate(extras):                       # e.g. the live (streamed) candidate
            items[f"{5 + j}_{extra}"] = np.load(os.path.join(EST, extra, f"{i:02d}.npy"))
        slug = names[i].replace(" ", "_").replace("'", "")
        for tag, x in items.items():
            x = np.clip(x, -1, 1).T
            wav = os.path.join(d, f"tmp.wav"); sf.write(wav, x, SR)
            mp3 = os.path.join(d, f"{i:02d}_{slug}_{tag}.mp3")
            subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", wav, "-b:a", "192k", mp3], check=True)
        os.remove(os.path.join(d, "tmp.wav"))
    print("wrote", len(os.listdir(d)), "files")


if __name__ == "__main__":
    cmd = sys.argv[1]
    if cmd == "prep": prep()
    elif cmd == "offline": offline()
    elif cmd == "eval": eval_all()
    elif cmd == "stream":
        # python exp2.py stream MODEL THREADS "hop:ctx,hop:ctx" [track-list] [tag]
        cfg = [tuple(float(v) for v in c.split(":")) for c in sys.argv[4].split(",")]
        idx = [int(x) for x in sys.argv[5].split(",")] if len(sys.argv) > 5 and sys.argv[5] != "all" else None
        stream(sys.argv[2], cfg, threads=int(sys.argv[3]), idx=idx, save_tag=sys.argv[6] if len(sys.argv) > 6 else None)
    elif cmd == "eval_stream": eval_stream(sys.argv[2].split(","))
    elif cmd == "listen":
        listen([int(x) for x in sys.argv[2].split(",")], sys.argv[3], sys.argv[4], sys.argv[5:])
    else: raise SystemExit(cmd)
