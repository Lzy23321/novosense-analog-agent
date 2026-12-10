#!/usr/bin/env python3
"""DSH-native trigger evaluator using `dsh --profile headless --json`.

Tests whether a skill's description causes the model to invoke `skill(<name>)`
(or read its SKILL.md) for a set of real queries. Runs completely offline on
company intranet using the user's configured DSH_HOME and fastHub gateway.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ProcessPoolExecutor, as_completed
from pathlib import Path

from utils import build_dsh_env, format_skill_md, parse_skill_md, resolve_dsh_bin, resolve_dsh_home, resolve_models_patch


def run_single_query(
    query: str,
    skill_name: str,
    skill_description: str,
    skill_body: str,
    skill_fm: dict,
    timeout: int,
    dsh_bin: str,
    dsh_home: str,
    models_patch: str | None,
) -> dict:
    """Run one headless DSH query in an isolated temp workspace and detect skill trigger."""
    t0 = time.monotonic()
    tmp_ws = Path(tempfile.mkdtemp(prefix="ns-skill-eval-"))
    try:
        # Place candidate skill in temp workspace's .dsh/skills/<skill_name>/SKILL.md
        skill_dir = tmp_ws / ".dsh" / "skills" / skill_name
        skill_dir.mkdir(parents=True, exist_ok=True)
        fm = dict(skill_fm)
        fm["name"] = skill_name
        fm["description"] = skill_description
        fm.pop("disable-model-invocation", None)
        (skill_dir / "SKILL.md").write_text(format_skill_md(fm, skill_body), encoding="utf-8")

        cmd = [dsh_bin, "--profile", "headless"]
        if models_patch:
            cmd.extend(["--patch", models_patch])
        cmd.extend(["--json", "--approval-policy", "never", query])

        env = build_dsh_env(dsh_home)

        proc = subprocess.Popen(
            cmd,
            cwd=str(tmp_ws),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=env,
        )

        triggered = False
        first_tools: list[str] = []
        total_tokens = 0
        error_msg = ""
        try:
            deadline = time.monotonic() + timeout
            assert proc.stdout is not None
            for line in proc.stdout:
                if time.monotonic() > deadline:
                    error_msg = f"timeout>{timeout}s"
                    break
                line = line.strip()
                if not line.startswith("{"):
                    continue
                try:
                    ev = json.loads(line)
                except json.JSONDecodeError:
                    continue
                etype = ev.get("type", "")
                if etype == "status":
                    phase = ev.get("phase", "")
                    if phase == "step_end":
                        u = ev.get("usage") or {}
                        total_tokens += int(
                            u.get("totalTokens")
                            or (int(u.get("inputTokens", 0) or 0) + int(u.get("outputTokens", 0) or 0))
                        )
                    elif phase == "turn_end":
                        reason = ev.get("reason") or {}
                        if isinstance(reason, dict) and reason.get("kind") == "error":
                            err = reason.get("error") or {}
                            error_msg = str(err.get("message") or err)
                        break
                elif etype == "tool_call":
                    tname = str(ev.get("tool", ""))
                    targs = json.dumps(ev.get("input", ""), ensure_ascii=False)
                    first_tools.append(tname)
                    if tname == "skill" and skill_name in targs:
                        triggered = True
                        break
                    if tname == "read" and f"{skill_name}/SKILL.md" in targs:
                        triggered = True
                        break
                    if len(first_tools) >= 3:
                        break
                elif etype == "final":
                    reason = ev.get("reason") or {}
                    if isinstance(reason, dict) and reason.get("kind") == "error":
                        err = reason.get("error") or {}
                        error_msg = str(err.get("message") or err)
                    break
                elif etype == "error":
                    error_msg = str(ev.get("message", "unknown error"))
                    break
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=2)

        return {
            "triggered": triggered,
            "first_tools": first_tools,
            "total_tokens": total_tokens,
            "elapsed_sec": round(time.monotonic() - t0, 2),
            "error": error_msg,
        }
    finally:
        shutil.rmtree(tmp_ws, ignore_errors=True)


def run_eval(
    eval_set: list[dict],
    skill_name: str,
    description: str,
    skill_body: str,
    skill_fm: dict,
    num_workers: int,
    timeout: int,
    dsh_bin: str,
    dsh_home: str,
    models_patch: str | None,
    runs_per_query: int = 1,
    trigger_threshold: float = 0.5,
) -> dict:
    results = []
    with ProcessPoolExecutor(max_workers=num_workers) as executor:
        future_to_info = {}
        for item in eval_set:
            for run_idx in range(runs_per_query):
                fut = executor.submit(
                    run_single_query,
                    item["query"],
                    skill_name,
                    description,
                    skill_body,
                    skill_fm,
                    timeout,
                    dsh_bin,
                    dsh_home,
                    models_patch,
                )
                future_to_info[fut] = (item, run_idx)

        query_triggers: dict[str, list[bool]] = {}
        query_items: dict[str, dict] = {}
        for fut in as_completed(future_to_info):
            item, _ = future_to_info[fut]
            q = item["query"]
            query_items[q] = item
            query_triggers.setdefault(q, [])
            try:
                res = fut.result()
                query_triggers[q].append(bool(res["triggered"]))
            except Exception as exc:
                print(f"Warning: query failed ({q[:40]}): {exc}", file=sys.stderr)
                query_triggers[q].append(False)

    for q, triggers in query_triggers.items():
        item = query_items[q]
        rate = sum(triggers) / len(triggers)
        should = bool(item["should_trigger"])
        passed = (rate >= trigger_threshold) if should else (rate < trigger_threshold)
        results.append({
            "query": q,
            "should_trigger": should,
            "trigger_rate": rate,
            "triggers": sum(triggers),
            "runs": len(triggers),
            "pass": passed,
        })

    passed_n = sum(1 for r in results if r["pass"])
    total_n = len(results)
    return {
        "skill_name": skill_name,
        "description": description,
        "results": results,
        "summary": {
            "total": total_n,
            "passed": passed_n,
            "failed": total_n - passed_n,
        },
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Run DSH headless trigger evaluation for a skill description.")
    parser.add_argument("--eval-set", required=True, type=Path)
    parser.add_argument("--skill-path", required=True, type=Path)
    parser.add_argument("--description", default=None)
    parser.add_argument("--num-workers", type=int, default=4)
    parser.add_argument("--timeout", type=int, default=45)
    parser.add_argument("--runs-per-query", type=int, default=1)
    parser.add_argument("--trigger-threshold", type=float, default=0.5)
    parser.add_argument("--dsh-bin", default=None)
    parser.add_argument("--dsh-home", default=None)
    parser.add_argument("--patch", default=None)
    parser.add_argument("--verbose", action="store_true")
    args = parser.parse_args()

    eval_set = json.loads(args.eval_set.read_text(encoding="utf-8"))
    name, orig_desc, body, fm = parse_skill_md(args.skill_path)
    desc = args.description or orig_desc
    output = run_eval(
        eval_set=eval_set,
        skill_name=name,
        description=desc,
        skill_body=body,
        skill_fm=fm,
        num_workers=args.num_workers,
        timeout=args.timeout,
        dsh_bin=resolve_dsh_bin(args.dsh_bin),
        dsh_home=resolve_dsh_home(args.dsh_home),
        models_patch=resolve_models_patch(args.patch),
        runs_per_query=args.runs_per_query,
        trigger_threshold=args.trigger_threshold,
    )
    if args.verbose:
        s = output["summary"]
        print(f"Results: {s['passed']}/{s['total']} passed", file=sys.stderr)
        for r in output["results"]:
            tag = "PASS" if r["pass"] else "FAIL"
            print(f"  [{tag}] rate={r['triggers']}/{r['runs']} expected={r['should_trigger']}: {r['query'][:70]}", file=sys.stderr)
    print(json.dumps(output, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
