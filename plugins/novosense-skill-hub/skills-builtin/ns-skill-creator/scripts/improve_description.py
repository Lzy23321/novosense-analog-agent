#!/usr/bin/env python3
"""Improve a skill description (<= 450 chars) using `dsh --profile headless`."""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

from utils import build_dsh_env, parse_skill_md, resolve_dsh_bin, resolve_dsh_home, resolve_models_patch

MAX_DESC_CHARS = 450


def improve_description(
    skill_name: str,
    skill_body: str,
    current_description: str,
    eval_results: dict,
    history: list[dict],
    dsh_bin: str,
    dsh_home: str,
    models_patch: str | None,
) -> str:
    failed_pos = [r for r in eval_results["results"] if r["should_trigger"] and not r["pass"]]
    failed_neg = [r for r in eval_results["results"] if not r["should_trigger"] and not r["pass"]]

    prompt_lines = [
        f"你在优化一个 DSH 模拟 IC 技能 `{skill_name}` 的 YAML `description` 字段，让模型在该触发时主动调用它、在不该触发时不误用。",
        f"当前 description（{len(current_description)} 字符）：\n{current_description}",
        "",
        "技能正文摘要：",
        skill_body[:1800],
        "",
    ]
    if failed_pos:
        prompt_lines.append("漏触发的正例（应该触发但没触发）：")
        for r in failed_pos:
            prompt_lines.append(f"- ({r['triggers']}/{r['runs']}) {r['query']}")
    if failed_neg:
        prompt_lines.append("误触发的反例（不该触发但触发了）：")
        for r in failed_neg:
            prompt_lines.append(f"- ({r['triggers']}/{r['runs']}) {r['query']}")
    if history:
        prompt_lines.append("\n历史尝试（避免重复）：")
        for h in history[-3:]:
            prompt_lines.append(f"- 得分 {h.get('train_passed')}/{h.get('train_total')}: {h.get('description')}")

    prompt_lines.extend([
        "",
        "改写要求：",
        f"1. 严格不超过 {MAX_DESC_CHARS} 个字符，不能包含 '<' 或 '>'；",
        "2. 用自然通俗的工程师语言，概括一类场景而不是硬塞上面某一条测试原句；",
        "3. 写清什么时候该先读本技能、什么时候该走别的技能或直接处理；",
        "4. 只输出包裹在 <new_description>...</new_description> 里的最终描述文本，不要解释。",
    ])
    prompt = "\n".join(prompt_lines)

    tmp_ws = Path(tempfile.mkdtemp(prefix="ns-skill-improve-"))
    try:
        cmd = [dsh_bin, "--profile", "headless"]
        if models_patch:
            cmd.extend(["--patch", models_patch])
        cmd.extend(["--approval-policy", "never", "-"])
        env = build_dsh_env(dsh_home)

        proc = subprocess.run(
            cmd,
            input=prompt,
            cwd=str(tmp_ws),
            capture_output=True,
            text=True,
            timeout=90,
            env=env,
        )
        text = proc.stdout.strip()
        m = re.search(r"<new_description>(.*?)</new_description>", text, re.DOTALL)
        candidate = (m.group(1) if m else text).strip().strip('"').strip("'")
        candidate = re.sub(r"\s+", " ", candidate).replace("<", "").replace(">", "")
        return candidate[:MAX_DESC_CHARS] if candidate else current_description
    finally:
        import shutil
        shutil.rmtree(tmp_ws, ignore_errors=True)


def main() -> int:
    parser = argparse.ArgumentParser(description="Propose an improved skill description via DSH headless.")
    parser.add_argument("--eval-results", required=True, type=Path)
    parser.add_argument("--skill-path", required=True, type=Path)
    parser.add_argument("--dsh-bin", default=None)
    parser.add_argument("--dsh-home", default=None)
    parser.add_argument("--patch", default=None)
    args = parser.parse_args()

    eval_results = json.loads(args.eval_results.read_text(encoding="utf-8"))
    name, cur_desc, body, _ = parse_skill_md(args.skill_path)
    improved = improve_description(
        skill_name=name,
        skill_body=body,
        current_description=eval_results.get("description", cur_desc),
        eval_results=eval_results,
        history=[],
        dsh_bin=resolve_dsh_bin(args.dsh_bin),
        dsh_home=resolve_dsh_home(args.dsh_home),
        models_patch=resolve_models_patch(args.patch),
    )
    print(json.dumps({"description": improved, "length": len(improved)}, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
