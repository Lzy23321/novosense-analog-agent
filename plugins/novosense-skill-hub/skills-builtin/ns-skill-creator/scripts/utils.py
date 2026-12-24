#!/usr/bin/env python3
"""Shared helpers for DSH-native ns-skill-creator scripts."""

from __future__ import annotations

import atexit
import os
import re
import shutil
import stat
import tempfile
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import yaml

FRONTMATTER_RE = re.compile(r"^---\r?\n(.*?)\r?\n---\r?\n?", re.DOTALL)
_DEFAULT_FASTHUB_URL = "http://192.168.6.44:8080"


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


def _discover_base_dir() -> tuple[Path | None, bool]:
    """Return (base_dir, explicit_from_env) as canonical absolute path (fail closed if explicit env is invalid)."""
    env_base = os.environ.get("NOVOSENSE_BASE_DIR", "").strip()
    if env_base:
        resolved = Path(env_base).expanduser().resolve()
        if not resolved.is_dir():
            raise FileNotFoundError(f"NOVOSENSE_BASE_DIR does not exist or is not a directory: {resolved}")
        return resolved, True
    for parent in Path(__file__).resolve().parents:
        if (parent / "dsh" / "node_modules" / ".bin" / "dsh").is_file():
            return parent.resolve(), False
    fallback = Path("/var/tmp/novosense-analog-agent-base")
    return (fallback.resolve(), False) if fallback.is_dir() else (None, False)


def resolve_dsh_bin(explicit: str | None = None) -> str:
    """Locate the DSH binary inside the Novosense base (fail closed when NOVOSENSE_BASE_DIR is explicit) or PATH."""
    if explicit:
        cand = Path(explicit).expanduser().resolve()
        if not (cand.is_file() and os.access(cand, os.X_OK)):
            raise FileNotFoundError(f"Specified DSH binary is missing or not executable: {cand}")
        return str(cand)
    base, explicit_base = _discover_base_dir()
    if base is not None:
        candidate = base / "dsh" / "node_modules" / ".bin" / "dsh"
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return str(candidate.resolve())
        if explicit_base:
            raise FileNotFoundError(f"Configured NOVOSENSE_BASE_DIR lacks executable DSH binary: {candidate}")
    found = shutil.which("dsh")
    if found:
        return str(Path(found).resolve())
    raise FileNotFoundError("Could not locate dsh binary; set NOVOSENSE_BASE_DIR or pass --dsh-bin")


def _expand_launcher_value(value: str, base: Path | None) -> str:
    """Mirror scripts/novosense-dsh expand_value() for HOME / NOVOSENSE_BASE_DIR / BASE_DIR."""
    home = str(Path.home())
    out = value.replace("${HOME}", home).replace("$HOME", home)
    if base is not None:
        base_str = str(base)
        out = (
            out.replace("${NOVOSENSE_BASE_DIR}", base_str)
            .replace("$NOVOSENSE_BASE_DIR", base_str)
            .replace("${BASE_DIR}", base_str)
        )
    return out


def _validate_site_env(base: Path) -> Path | None:
    """Mirror scripts/novosense-dsh:282-286 site.env security checks."""
    config_dir = base / "config"
    site = config_dir / "site.env"
    if not (site.exists() or site.is_symlink()):
        return None
    if config_dir.is_symlink() or site.is_symlink():
        raise PermissionError("站点配置必须是普通单链接文件")
    st = site.lstat()
    if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
        raise PermissionError("站点配置必须是普通单链接文件")
    if (st.st_mode & 0o002) != 0:
        raise PermissionError("站点配置不能允许其他用户写入")
    return site


def _apply_env_file(env_file: Path, prefix: str, base: Path | None, file_env: dict[str, str]) -> str | None:
    """Mirror scripts/novosense-dsh read_env(): update file_env per line and return latest patch assignment."""
    patch_val: str | None = None
    if not env_file.is_file() or not os.access(env_file, os.R_OK):
        return patch_val
    line_re = re.compile(r"^(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=(.*)$")
    for raw_line in env_file.read_text(encoding="utf-8", errors="ignore").splitlines():
        line = raw_line.rstrip("\r").strip()
        m = line_re.match(line)
        if not m:
            continue
        key, val = m.group(1), m.group(2).strip()
        if key not in ("NOVOSENSE_SITE_MODELS_PATCH", "NOVOSENSE_FASTHUB_URL"):
            continue
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
            val = val[1:-1]
        else:
            val = re.split(r"\s+#", val, maxsplit=1)[0].strip()
        expanded = _expand_launcher_value(val, base)
        if key == "NOVOSENSE_SITE_MODELS_PATCH":
            patch_val = expanded
        elif prefix == "SITE" or expanded or key not in file_env:
            file_env[key] = expanded
    return patch_val


def _load_launcher_env(base: Path | None) -> tuple[str | None, str | None, str | None]:
    """Return (site_patch, user_patch, effective_fasthub_url) mirroring scripts/novosense-dsh."""
    file_env: dict[str, str] = {}
    site_patch: str | None = None
    if base is not None:
        site_file = _validate_site_env(base)
        if site_file is not None:
            site_patch = _apply_env_file(site_file, "SITE", base, file_env)
    user_patch = _apply_env_file(Path.home() / ".novalab" / "user.env", "USER", base, file_env)

    if "NOVOSENSE_FASTHUB_URL" in os.environ:
        effective_fasthub: str | None = os.environ["NOVOSENSE_FASTHUB_URL"].strip()
    else:
        effective_fasthub = file_env.get("NOVOSENSE_FASTHUB_URL")

    return (
        site_patch or None,
        user_patch or None,
        effective_fasthub or None,
    )


def _render_fasthub_patch(template: Path, gateway_raw: str) -> str:
    gateway = gateway_raw.rstrip("/")
    invalid_msg = (
        "Invalid NOVOSENSE_FASTHUB_URL: expected plain http(s)://host[:port][/path] "
        "without credentials, query, or fragment"
    )
    try:
        parsed = urlparse(gateway)
        port = parsed.port
    except ValueError:
        raise ValueError(invalid_msg) from None
    if (
        parsed.scheme not in ("http", "https")
        or not parsed.hostname
        or (port is not None and not (1 <= port <= 65535))
        or parsed.username is not None
        or parsed.password is not None
        or parsed.query
        or parsed.fragment
        or any(ch.isspace() or ch == "\\" for ch in gateway)
    ):
        raise ValueError(invalid_msg)

    uid = os.getuid() if hasattr(os, "getuid") else 0
    runtime_dirs: list[Path] = []
    inst_dir = os.environ.get("NOVOSENSE_DSH_INSTANCE", "").strip()
    if inst_dir:
        runtime_dirs.append(Path(inst_dir))
    user_key = os.environ.get("USER") or Path.home().name
    if re.fullmatch(r"[a-zA-Z0-9_.-]+", user_key):
        runtime_dirs.append(Path(f"/tmp/novalab-{user_key}"))

    content = template.read_text(encoding="utf-8").replace(_DEFAULT_FASTHUB_URL, gateway)
    for rdir in runtime_dirs:
        rendered = rdir / "site-models.patch.yml"
        try:
            st = rendered.lstat()
            if rendered.is_file() and not rendered.is_symlink() and st.st_uid == uid and os.access(rendered, os.R_OK):
                if rendered.read_text(encoding="utf-8", errors="ignore") == content:
                    return str(rendered.resolve())
        except OSError:
            pass

    fd, tmp_name = tempfile.mkstemp(prefix="novalab-skill-eval-models-patch-", suffix=".yml")
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(content)
    atexit.register(lambda path=tmp_name: os.unlink(path) if os.path.exists(path) else None)
    return str(Path(tmp_name).resolve())


def resolve_models_patch(explicit: str | None = None) -> str:
    """Resolve the active DSH models patch mirroring scripts/novosense-dsh (fail closed if missing)."""
    base, _ = _discover_base_dir()
    site_patch, user_patch, fasthub_url = _load_launcher_env(base)

    raw_patch: str | None = None
    if explicit:
        raw_patch = _expand_launcher_value(explicit.strip(), base)
    else:
        env_patch = os.environ.get("NOVOSENSE_SITE_MODELS_PATCH", "").strip()
        if env_patch:
            raw_patch = _expand_launcher_value(env_patch, base)
        elif user_patch:
            raw_patch = user_patch
        elif site_patch:
            raw_patch = site_patch
        elif base is not None:
            raw_patch = "config/site-models.patch.yml.example"

    if not raw_patch:
        raise FileNotFoundError(
            "Could not locate active DSH models patch; set NOVOSENSE_SITE_MODELS_PATCH, NOVOSENSE_BASE_DIR, or pass --patch"
        )

    patch_path = Path(raw_patch).expanduser()
    if not patch_path.is_absolute():
        if explicit:
            patch_path = patch_path.resolve()
        elif base is not None:
            patch_path = (base / patch_path).resolve()
        else:
            raise FileNotFoundError(f"Relative models patch {raw_patch!r} requires NOVOSENSE_BASE_DIR")
    else:
        patch_path = patch_path.resolve()

    if not patch_path.is_file() or not os.access(patch_path, os.R_OK):
        raise FileNotFoundError(f"Active DSH models patch does not exist or is unreadable: {patch_path}")

    if base is not None:
        default_patch = base / "config" / "site-models.patch.yml.example"
        if default_patch.is_file() and patch_path == default_patch.resolve():
            if fasthub_url and fasthub_url.rstrip("/") != _DEFAULT_FASTHUB_URL:
                return _render_fasthub_patch(default_patch, fasthub_url)

    return str(patch_path)


def resolve_dsh_home(explicit: str | None = None) -> str:
    if explicit:
        return str(Path(explicit).expanduser().resolve())
    raw = os.environ.get("DSH_HOME") or str(Path.home() / ".novalab" / "dsh")
    return str(Path(raw).expanduser().resolve())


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
