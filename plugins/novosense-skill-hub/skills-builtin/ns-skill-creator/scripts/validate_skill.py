#!/usr/bin/env python3
"""Validate a Skill directory against Novosense DSH + Agent Skills gates."""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

# This command is also run directly from writable skill checkouts.
sys.dont_write_bytecode = True
from utils import parse_skill_md

ALLOWED_FM_KEYS = {
    "name",
    "description",
    "license",
    "allowed-tools",
    "metadata",
    "compatibility",
    "disable-model-invocation",
    "user-invocable",
}
CATEGORIES = {
    "circuit-design",
    "sim-verify",
    "layout-phys",
    "eda-tool",
    "script-util",
    "report-flow",
    "other",
}
ALLOWED_SCRIPT_EXTS = {
    ".py", ".sh", ".bash", ".il", ".ils", ".tcl", ".ocn", ".js", ".mjs", ".cjs",
}
NAME_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
# The hub linter loads the same expression from the distributable skill.
SECRET_PATTERN = Path(__file__).resolve().parents[1] / "assets" / "secret-pattern.json"
SECRET_RE = re.compile(json.loads(SECRET_PATTERN.read_text(encoding="utf-8")), re.IGNORECASE | re.ASCII)
PERSONAL_HOME_RE = re.compile(r"/(?:home|nashome)/(?:ns\d+|mortal|colleague\d+)/")
PARENT_LINK_RE = re.compile(r"\]\(\s*\.\./")

MAX_NAME_CHARS = 200
MAX_DESC_CHARS = 450
MAX_BODY_CHARS = 6000


def validate_skill(skill_dir: Path, scope: str = "auto") -> dict:
    errors: list[str] = []
    warnings: list[str] = []

    if not skill_dir.is_dir():
        return {"ok": False, "errors": [f"Directory does not exist: {skill_dir}"], "warnings": []}

    skill_md = skill_dir / "SKILL.md"
    if not skill_md.is_file():
        return {"ok": False, "errors": ["Missing SKILL.md"], "warnings": []}

    try:
        _, _, body, fm = parse_skill_md(skill_dir)
    except Exception as exc:
        return {"ok": False, "errors": [str(exc)], "warnings": []}

    unexpected = set(fm.keys()) - ALLOWED_FM_KEYS
    if unexpected:
        errors.append(f"Unexpected frontmatter keys: {', '.join(sorted(unexpected))}")

    for flag in ("disable-model-invocation", "user-invocable"):
        if flag in fm and str(fm[flag]).lower() not in {"true", "false", "yes", "no", "on", "off", "1", "0"}:
            errors.append(f"'{flag}' must be a boolean")

    name = fm.get("name") if isinstance(fm.get("name"), str) else ""
    desc = fm.get("description") if isinstance(fm.get("description"), str) else ""
    if not name:
        errors.append("Missing 'name' in frontmatter")
    else:
        if not NAME_RE.fullmatch(name) or len(name) > MAX_NAME_CHARS:
            errors.append(f"Invalid name '{name}' (must be kebab-case <= {MAX_NAME_CHARS} chars)")
        if name != skill_dir.name:
            errors.append(f"Frontmatter name '{name}' does not match directory '{skill_dir.name}'")
        if scope == "personal" and name.startswith("ns-"):
            errors.append("Personal skills must not use reserved corporate prefix 'ns-'")
        elif scope == "corporate" and not name.startswith("ns-"):
            errors.append("Corporate skills must start with 'ns-'")

    desc_len = len(desc)
    if not desc.strip() or desc_len > MAX_DESC_CHARS:
        errors.append(f"Description length must be 1..{MAX_DESC_CHARS} and contain non-whitespace text")

    body_len = len(body)
    if body_len > MAX_BODY_CHARS:
        errors.append(f"SKILL.md body length {body_len} exceeds DSH compaction-safe limit {MAX_BODY_CHARS}")

    meta = fm.get("metadata") if isinstance(fm.get("metadata"), dict) else {}
    if not str(meta.get("title", "")).strip():
        warnings.append("Missing metadata.title (recommended concise Chinese title for Skill Hub UI)")
    cat = str(meta.get("category", "")).strip()
    if cat and cat not in CATEGORIES:
        warnings.append(f"Unrecognized metadata.category, using other for '{cat}' (allowed: {', '.join(sorted(CATEGORIES))})")
    elif not cat:
        warnings.append("Missing metadata.category")

    # Tree checks: no symlinks, valid script extensions, no secrets or hardcoded home paths
    for item in sorted(skill_dir.rglob("*")):
        rel = item.relative_to(skill_dir).as_posix()
        if item.is_symlink():
            errors.append(f"Symlink not allowed inside skill package: {rel}")
            continue
        if not item.is_file():
            continue
        raw = item.read_bytes()
        if b"\x00" in raw:
            errors.append(f"Binary file not allowed inside skill package: {rel}")
            continue
        if rel.startswith("scripts/") and item.suffix.lower() not in ALLOWED_SCRIPT_EXTS:
            errors.append(f"Disallowed script extension: {rel}")
        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError:
            errors.append(f"File must be UTF-8 text: {rel}")
            continue
        if SECRET_RE.search(text):
            errors.append(f"Potential secret/key detected in {rel}")
        if rel.endswith(".md"):
            if PARENT_LINK_RE.search(text):
                errors.append(f"Parent-directory markdown link ('../') not allowed in {rel}")
            if PERSONAL_HOME_RE.search(text):
                warnings.append(f"Hardcoded personal home path found in {rel}; replace with <workspace> or env var")

    return {
        "ok": len(errors) == 0,
        "name": name,
        "description_chars": desc_len,
        "body_chars": body_len,
        "errors": errors,
        "warnings": warnings,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate a Novosense DSH skill directory.")
    parser.add_argument("skill_dir", type=Path)
    parser.add_argument("--scope", choices=["auto", "personal", "corporate"], default="auto")
    parser.add_argument("--json", action="store_true", dest="as_json")
    args = parser.parse_args()

    res = validate_skill(args.skill_dir, scope=args.scope)
    if args.as_json:
        print(json.dumps(res, ensure_ascii=False, indent=2))
    else:
        status = "OK" if res["ok"] else "FAIL"
        print(f"{status}  {res.get('name', args.skill_dir.name)}  desc={res.get('description_chars', 0)}/{MAX_DESC_CHARS}  body={res.get('body_chars', 0)}/{MAX_BODY_CHARS}")
        for err in res["errors"]:
            print(f"  ERROR: {err}")
        for warn in res["warnings"]:
            print(f"  WARN:  {warn}")
    return 0 if res["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
