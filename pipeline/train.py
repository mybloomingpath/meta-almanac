"""Retrain the stage model ("is the volume peak already behind this token?").

Labels come from what actually happened on-chain in the next 48 hours, not from
visitors, so they cannot be faked by voting. A new model goes live only if it
is at least as good as the current one on the same held-out (most recent) tokens.
"""
from __future__ import annotations

import json

import numpy as np

from common import WEB_DATA, D1, env_int, log, now, read_json, write_json
from features import FEATURE_NAMES, training_samples

MIN_TOKENS = env_int("TRAIN_MIN_TOKENS", 150)
MIN_AUC = 0.6
TOLERANCE = 0.005


def _predict(model: dict, X: np.ndarray) -> np.ndarray:
    z = ((X - np.array(model["mean"])) / np.array(model["scale"])) @ np.array(model["coef"]) + model["intercept"]
    return 1 / (1 + np.exp(-z))


def run(db: D1) -> dict:
    from sklearn.linear_model import LogisticRegression
    from sklearn.metrics import roc_auc_score

    rows = db.select_all(
        "SELECT t.address, t.pair_created_at, t.meta_id, s.hourly FROM tokens t JOIN series s ON s.address = t.address "
        "WHERE s.hourly IS NOT NULL AND s.hourly != '[]' AND t.pair_created_at IS NOT NULL AND t.rugged_at IS NULL ORDER BY t.pair_created_at")
    metas = {m["id"]: m for m in (read_json(WEB_DATA / "metas.json", {}) or {}).get("metas", [])}
    if len(rows) < MIN_TOKENS:
        log.info("train: %s tokens with history, need %s; keeping current model", len(rows), MIN_TOKENS)
        return {"trained": False, "tokens": len(rows)}

    split = int(len(rows) * 0.8)  # time-based: newest 20% of tokens are the test set
    Xtr, ytr, Xte, yte = [], [], [], []
    for i, r in enumerate(rows):
        hourly = json.loads(r["hourly"])
        first = metas.get(r["meta_id"], {}).get("first_token_at")
        for f, y in training_samples(hourly, r["pair_created_at"], first):
            (Xtr if i < split else Xte).append([f[k] for k in FEATURE_NAMES])
            (ytr if i < split else yte).append(y)
    Xtr, ytr, Xte, yte = map(np.array, (Xtr, ytr, Xte, yte))
    if len(set(ytr)) < 2 or len(set(yte)) < 2:
        log.info("train: not enough label variety yet")
        return {"trained": False, "tokens": len(rows)}

    mean, scale = Xtr.mean(0), Xtr.std(0)
    scale[scale == 0] = 1
    clf = LogisticRegression(max_iter=2000, class_weight="balanced").fit((Xtr - mean) / scale, ytr)
    new = {
        "version": now(),
        "features": FEATURE_NAMES,
        "mean": mean.round(6).tolist(),
        "scale": scale.round(6).tolist(),
        "coef": clf.coef_[0].round(6).tolist(),
        "intercept": round(float(clf.intercept_[0]), 6),
        "train_samples": int(len(ytr)),
        "test_samples": int(len(yte)),
        "tokens": len(rows),
    }
    new_auc = float(roc_auc_score(yte, _predict(new, Xte)))
    new["auc"] = round(new_auc, 4)

    current = read_json(WEB_DATA / "model.json")
    cur_auc = None
    if current and current.get("features") == FEATURE_NAMES:
        cur_auc = float(roc_auc_score(yte, _predict(current, Xte)))

    accept = new_auc >= MIN_AUC and (cur_auc is None or new_auc >= cur_auc - TOLERANCE)
    log.info("train: new AUC %.3f vs current %s on %s test samples -> %s",
             new_auc, f"{cur_auc:.3f}" if cur_auc is not None else "none", len(yte), "deploy" if accept else "keep current")
    if accept:
        write_json(WEB_DATA / "model.json", new)
    return {"trained": True, "deployed": accept, "auc": new_auc, "current_auc": cur_auc}
