"""Build the markdown tables for report.md from results/*.json (+ numpy SI-SDR cross-check)."""
import json, os, glob
import numpy as np
import exp2

R = exp2.RES
off = json.load(open(os.path.join(R, "bss_offline.json")))
tim = json.load(open(os.path.join(R, "timing.json")))
bst = json.load(open(os.path.join(R, "bss_stream.json")))
stt = {}
for f in glob.glob(os.path.join(R, "stream_*_*t.json")):
    stt.update(json.load(open(f)))


def si_sdr(est, ref):
    est, ref = est.ravel().astype(np.float64), ref.ravel().astype(np.float64)
    a = est @ ref / (ref @ ref)
    return 10 * np.log10(np.sum((a * ref) ** 2) / np.sum((est - a * ref) ** 2))


def med(d, j):
    return float(np.median([v[j] for v in d.values()]))


rows = []
for name in off:
    sis = []
    for i in range(20):
        mix, voc, acc = exp2.load(i)
        est = mix if name == "mix" else np.load(os.path.join(exp2.EST, name, f"{i:02d}.npy"))
        sis.append(si_sdr(est, acc))
    rows.append((name, med(off[name], 0), float(np.median(sis)), med(off[name], 1), med(off[name], 2),
                 tim.get(name, {}).get("rtf_4t"), tim.get(name, {}).get("rtf_2t")))

print("| method | SDR (dB) | SI-SDR (dB) | SIR = vocal leakage (dB, higher=less) | vocal gain (dB) | RTF 4t | RTF 2t |")
print("|---|---|---|---|---|---|---|")
for r in rows:
    f = lambda x, p=2: "-" if x is None else f"{x:.{p}f}"
    print(f"| {r[0]} | {f(r[1])} | {f(r[2])} | {f(r[3])} | {f(r[4],1)} | {f(r[5],4)} | {f(r[6],4)} |")

print("\nStreaming (paired per-track SDR change vs the same model on the whole clip)")
print("| config | tracks | SDR | dSDR median [IQR] | SDR frames>=3s (offline) | SIR | block s med/p95 4t | RTF p95 4t | block s p95 2t | RTF p95 2t | delay 4t (s) |")
print("|---|---|---|---|---|---|---|---|---|---|---|")
for key in sorted(bst):
    model = key.split("_hop")[0]
    d = bst[key]; base = off[model]
    diffs = [d[k][0] - base[k][0] for k in d]
    q1, q2, q3 = np.percentile(diffs, [25, 50, 75])
    late_s = med(d, 3); late_o = float(np.median([base[k][3] for k in d])) if len(base["0"]) > 3 else float("nan")
    t4 = stt.get(key, {}); t2 = stt.get(key.replace("_4t", "_2t"), {})
    hop = t4["hop_s"]
    delay = hop + 0.05 + t4["t_p95"]
    print(f"| {key[:-3]} | {len(d)} | {med(d,0):.2f} | {q2:+.2f} [{q1:+.2f}, {q3:+.2f}] | {late_s:.2f} ({late_o:.2f}) | {med(d,1):.2f} | "
          f"{t4['t_med']:.2f}/{t4['t_p95']:.2f} | {t4['rtf_p95']:.2f} | {t2.get('t_p95', float('nan')):.2f} | "
          f"{t2.get('rtf_p95', float('nan')):.2f} | {delay:.2f} |")
