"""Diagnostic: is the bass-kept method's low SDR caused by the causal crossover's phase shift?
Compare causal LR4 (sosfilt) with a zero-phase version (sosfiltfilt, offline only)."""
import numpy as np
from scipy.signal import sosfiltfilt
import exp2
from summarize import si_sdr
lp, hp = exp2._lr4(180.0)
r = {"causal": [], "zerophase": []}
for i in range(20):
    mix, voc, acc = exp2.load(i)
    m = 0.5 * (mix[0] + mix[1]); s = 0.5 * (mix[0] - mix[1])
    # sosfiltfilt applies the filter twice -> use 2nd-order Butterworth once each way (= LR4 magnitude, zero phase)
    lo = sosfiltfilt(lp[:1], m); hi = sosfiltfilt(hp[:1], s)
    zp = np.stack([lo + hi, lo - hi]).astype(np.float32)
    ca = np.load(f"est/centre_cancel_bass180/{i:02d}.npy")
    for k, e in (("causal", ca), ("zerophase", zp)):
        b = exp2.bss(e, mix, voc, acc)
        r[k].append((b[0], si_sdr(e, acc), b[1]))
for k, v in r.items():
    v = np.array(v); print(k, "median SDR %.2f  SI-SDR %.2f  SIR %.2f" % tuple(np.median(v, 0)))
