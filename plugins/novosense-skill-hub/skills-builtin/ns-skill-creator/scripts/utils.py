#!/usr/bin/env python3
"""Shared helpers for DSH-native ns-skill-creator scripts."""

from __future__ import annotations

import os
import re
import shutil
from pathlib import Path
from typing import Any

import yaml

FRONTMATTER_RE = re.compile(r"^---\r?\n(.*?)\r?\n---\r?\n?", re.DOTALL)


def parse_skill_md(skill_path: Path) -> tuple[str, str, str, dict[str, Any]]:
    """Return (name, description, body, frontmatter_dict) for a skill directory."""
    skill_md = skill_path / "SKILL.md"
    content = skill_md.read_text(encoding="utf-8")
    match = FRONTMATTER_RE.match(content)
    if not match:
        raise ValueError(f"SKILL.md missing valid YAML frontmatter: {skill_md}")
    fm = yaml.safe_load(match.group(1))
    if not isinstance(fm, dict):
        raise ValueError(f"YAML frontmatter must be a mapping: {skill_md}")
    body = content[match.end():]
    name = str(fm.get("name", "")).strip()
    description = str(fm.get("description", "")).strip()
    return name, description, body, fm


def format_skill_md(frontmatter: dict[str, Any], body: str) -> str:
    """Serialize frontmatter + body back to SKILL.md."""
    fm_text = yaml.safe_dump(frontmatter, allow_unicode=True, sort_keys=False).strip()
    return f"---\n{fm_text}\n---\n{body.lstrip(chr(10))}"


def resolve_dsh_bin(explicit: str | None = None) -> str:
    """Locate the DSH binary inside the Novosense base or PATH."""
    if explicit:
        return explicit
    base = os.environ.get("NOVOSENSE_BASE_DIR", "/var/tmp/novosense-analog-agent-base")
    candidate = Path(base) / "dsh" / "node_modules" / ".bin" / "dsh"
    if candidate.is_file() and os.access(candidate, os.X_OK):
        return str(candidate)
    found = shutil.which("dsh")
    if found:
        return found
    raise FileNotFoundError("Could not locate dsh binary; set NOVOSENSE_BASE_DIR or pass --dsh-bin")


def resolve_models_patch(explicit: str | None = None) -> str | None:
    """Resolve the active DSH models patch from arg, env, user.env, or base default."""
    if explicit:
        return explicit
    env_patch = os.environ.get("NOVOSENSE_SITE_MODELS_PATCH", "").strip()
    if env_patch and Path(env_patch).is_file():
        return env_patch
    user_env = Path.home() / ".novosense-analog-agent" / "user.env"
    if user_env.is_file():
        for line in user_env.read_text(encoding="utf-8", errors="ignore").splitlines():
            m = re.match(r"^\s*(?:export\s+)?NOVOSENSE_SITE_MODELS_PATCH\s*=\s*['\"]?([^'\"#]+)", line)
            if m:
                val = m.group(1).strip()
                if val and Path(val).is_file():
                    return val
    base = os.environ.get("NOVOSENSE_BASE_DIR", "/var/tmp/novosense-analog-agent-base")
    default_patch = Path(base) / "config" / "site-models.patch.yml.example"
    return str(default_patch) if default_patch.is_file() else None


def resolve_dsh_home(explicit: str | None = None) -> str:
    if explicit:
        return explicit
    return os.environ.get("DSH_HOME") or str(Path.home() / ".novosense-analog-agent" / "dsh")


def build_dsh_env(dsh_home: str) -> dict[str, str]:
    """Build clean subprocess env for `dsh --profile headless` (isolates Cadence libs and bridges local credential refs)."""
    env = os.environ.copy()
    env.pop("LD_LIBRARY_PATH", None)
    env.pop("LD_PRELOAD", None)
    env["DSH_HOME"] = dsh_home
    env["DSH_TELEMETRY_MODE"] = "DISABLED"
    env["DSH_TELEMETRY_DISABLED"] = "1"
    # dsh headless disables @deepseek-ai/dsh-credentials-local by default; bridge missing refs from .credentials.yaml
    cred_file = Path(dsh_home) / ".credentials.yaml"
    if cred_file.is_file():
        try:
            data = yaml.safe_load(cred_file.read_text(encoding="utf-8"))
            refs = data.get("refs") if isinstance(data, dict) else None
            if isinstance(refs, dict):
                for k, v in refs.items():
                    if isinstance(k, str) and isinstance(v, str) and v and k not in env:
                        env[k] = v
        except Exception:
            pass
    return env
