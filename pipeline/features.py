"""Stage-model features and labels. Must match worker/src/lib.js (stageFeatures)."""
from __future__ import annotations

import math

FEATURE_NAMES = ["age_h", "log_vol_now", "log_vol_max", "ratio_now_max", "hours_since_max", "slope3", "meta_age_d"]
HOURS = 72          # corridor length shown on the site
LABEL_HORIZON = 48  # "peak is behind" = no higher hour in the next 48h
SERIES_HOURS = 120  # stored hourly history per token (HOURS + LABEL_HORIZON)


def log1p10(x: float) -> float:
    return math.log10(1 + max(0.0, x))


def stage_features(vol: list[float], age_h: int, meta_age_d: float | None) -> dict | None:
    n = len(vol)
    if not n:
        return None
    mx, arg = 0.0, 0
    for i, v in enumerate(vol):
        if v > mx:
            mx, arg = v, i
    now = vol[-1]
    last3 = vol[max(0, n - 3):]
    prev3 = vol[max(0, n - 6):max(0, n - 3)]
    mean = lambda a: sum(a) / len(a) if a else 0.0
    return {
        "age_h": age_h,
        "log_vol_now": log1p10(now),
        "log_vol_max": log1p10(mx),
        "ratio_now_max": now / mx if mx > 0 else 0.0,
        "hours_since_max": n - 1 - arg,
        "slope3": log1p10(mean(last3)) - log1p10(mean(prev3)),
        "meta_age_d": 0.0 if meta_age_d is None else meta_age_d,
    }


def training_samples(hourly: list[float], created_at: int, meta_first: int | None, step: int = 2):
    """Yields (features, label) at hours 2..72 where the 48h future is known."""
    for t in range(2, HOURS + 1, step):
        if t + LABEL_HORIZON >= len(hourly):
            break
        past = hourly[: t + 1]
        future = hourly[t + 1: t + 1 + LABEL_HORIZON]
        if max(past) <= 0:
            continue  # nothing traded yet: no signal
        meta_age = None
        if meta_first:
            meta_age = max(0.0, (created_at + t * 3600 - meta_first) / 86400)
        f = stage_features(past, t, meta_age)
        label = 1 if max(past) >= max(future) else 0
        yield f, label
