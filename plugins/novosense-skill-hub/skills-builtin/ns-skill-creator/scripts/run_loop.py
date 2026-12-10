#!/usr/bin/env python3
"""DSH-native trigger eval + description optimization loop (60% train / 40% test)."""

from __future__ import annotations

import argparse
import json
import random
import sys
from pathlib import Path

from generate_report import generate_html
from improve_description import improve_description
from run_eval import run_eval
from utils import parse_skill_md, resolve_dsh_bin, resolve_dsh_home, resolve_models_patch


def split_eval_set(eval_set: list[dict], holdout: float, seed: int = 42) -> tuple[list[dict], list[dict]]:
    rng = random.Random(seed)
    pos = [e for e in eval_set if e["should_trigger"]]
    neg = [e for e in eval_set if not e["should_trigger"]]
    rng.shuffle(pos)
    rng.shuffle(neg)
    n_pos_test = max(1, int(len(pos) * holdout)) if len(pos) > 1 and holdout > 0 else 0
    n_neg_test = max(1, int(len(neg) * holdout)) if len(neg) > 1 and holdout > 0 else 0
    test = pos[:n_pos_test] + neg[:n_neg_test]
    train = pos[n_pos_test:] + neg[n_neg_test:]
    return train, test


def main() -> int:
    parser = argparse.ArgumentParser(description="Optimize skill description with train/test split via DSH headless.")
    parser.add_argument("--eval-set", required=True, type=Path)
    parser.add_argument("--skill-path", required=True, type=Path)
    parser.add_argument("--holdout", type=float, default=0.4)
    parser.add_argument("--max-iterations", type=int, default=5)
    parser.add_argument("--runs-per-query", type=int, default=3)
    parser.add_argument("--num-workers", type=int, default=4)
    parser.add_argument("--timeout", type=int, default=45)
    parser.add_argument("--report", type=Path, default=None)
    parser.add_argument("--dsh-bin", default=None)
    parser.add_argument("--dsh-home", default=None)
    parser.add_argument("--patch", default=None)
    args = parser.parse_args()

    eval_set = json.loads(args.eval_set.read_text(encoding="utf-8"))
    name, current_desc, body, fm = parse_skill_md(args.skill_path)
    dsh_bin = resolve_dsh_bin(args.dsh_bin)
    dsh_home = resolve_dsh_home(args.dsh_home)
    patch = resolve_models_patch(args.patch)

    train_set, test_set = split_eval_set(eval_set, args.holdout)
    history = []

    for iteration in range(1, args.max_iterations + 1):
        full_set = train_set + test_set
        full_res = run_eval(
            eval_set=full_set,
            skill_name=name,
            description=current_desc,
            skill_body=body,
            skill_fm=fm,
            num_workers=args.num_workers,
            timeout=args.timeout,
            dsh_bin=dsh_bin,
            dsh_home=dsh_home,
            models_patch=patch,
            runs_per_query=args.runs_per_query,
        )
        train_queries = {e["query"] for e in train_set}
        train_results = [r for r in full_res["results"] if r["query"] in train_queries]
        test_results = [r for r in full_res["results"] if r["query"] not in train_queries]

        train_passed = sum(1 for r in train_results if r["pass"])
        test_passed = sum(1 for r in test_results if r["pass"])
        rec = {
            "iteration": iteration,
            "description": current_desc,
            "train_passed": train_passed,
            "train_total": len(train_results),
            "train_results": train_results,
            "test_passed": test_passed,
            "test_total": len(test_results),
            "test_results": test_results,
            "passed": train_passed,
            "total": len(train_results),
            "results": train_results,
        }
        history.append(rec)
        print(
            f"Iter {iteration}: train={train_passed}/{len(train_results)} test={test_passed}/{len(test_results)} len={len(current_desc)}",
            file=sys.stderr,
        )
        if train_passed == len(train_results) and (not test_results or test_passed == len(test_results)):
            break
        if iteration == args.max_iterations:
            break
        train_eval = {"description": current_desc, "results": train_results}
        current_desc = improve_description(
            skill_name=name,
            skill_body=body,
            current_description=current_desc,
            eval_results=train_eval,
            history=history,
            dsh_bin=dsh_bin,
            dsh_home=dsh_home,
            models_patch=patch,
        )

    best = max(history, key=lambda h: (h["test_passed"] / max(1, h["test_total"]), h["train_passed"] / max(1, h["train_total"])))
    output = {
        "skill_name": name,
        "original_description": history[0]["description"],
        "best_description": best["description"],
        "best_iteration": best["iteration"],
        "best_score": f"{best['test_passed']}/{best['test_total']}" if best["test_total"] else f"{best['train_passed']}/{best['train_total']}",
        "history": history,
    }
    if args.report:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(generate_html(output, auto_refresh=False, skill_name=name), encoding="utf-8")
    print(json.dumps(output, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
