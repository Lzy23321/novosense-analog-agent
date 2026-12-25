#!/usr/bin/env python3
"""Build a self-contained, offline patched virtuoso_bridge wheel with the
shared Novosense PDK-agnostic CDF parameter engine.

Never mutates /opt/virtuoso-bridge-lite. Mirrors patches/dsh-context/ discipline:
  - Seeds clean upstream snapshot into .runtime/cache/virtuoso-bridge-src once.
  - Verifies exact SHA-256 of every patched upstream file before patching.
  - Asserts every patch anchor matches exactly once.
  - Packs a reproducible PEP 427 wheel
    using only Python stdlib (zero network, zero build-backend downloads).
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import tempfile
import zipfile

WHEEL_VERSION = "1.0.0+ns9"
WHEEL_NAME = f"virtuoso_bridge-{WHEEL_VERSION}-py3-none-any.whl"
DIST_INFO = f"virtuoso_bridge-{WHEEL_VERSION}.dist-info"

EXPECTED_UPSTREAM_SHA256 = {
    "virtuoso_bridge/virtuoso/maestro/writer.py": "fda203a4566d5dc5a30d77b9f76ddf4efb42d6c415669064f598ba481d19fbf0",
    "virtuoso_bridge/virtuoso/maestro/ops.py": "2037f4fb07ba2af5f06f0e2c86ef49b93de8a01803099e80d09e285a2af30c5c",
    "virtuoso_bridge/virtuoso/maestro/__init__.py": "a6f377a1e63f2fd5c75d1e697065c7b42378c9b56370e03b580615113d52a9f8",
    "virtuoso_bridge/cli.py": "fc9d26e6191408406b27c64e7109731b3277c728219459d11166fd3781f87f0e",
    "virtuoso_bridge/virtuoso/basic/resources/ramic_bridge_daemon_3.py": "18051eee1cd7ba17e01448b0e3983ecf392d6b49d1f09b0b5d2b0cb33a8723d4",
    "virtuoso_bridge/virtuoso/basic/resources/ramic_bridge_daemon_27.py": "f7437670a0f66eee3e725a0ad2a088c69c346dd9a32090b7de232194752fab25",
    "virtuoso_bridge/spectre/parsers.py": "38340f19d61a61af5df1f20ee175ee41752680e3f4fd021dfa26778ad025dc00",
    "virtuoso_bridge/spectre/parsers_fast.py": "8b00aee36306582526513013eb622608c2ca032f5ae76297f0689ecdcbd3468e",
    "virtuoso_bridge/spectre/psf.py": "da12f2084dd2b9afee18f18cd3d0aa2f80e48f9d9903008ba3a97128fc10d357",
    "virtuoso_bridge/virtuoso/basic/bridge.py": "3a01ea1dc70123580d4297d7a98459fad2db63d061db52cbe6b16f55e2655229",
    "virtuoso_bridge/virtuoso/requests.py": "ab69d5b043292f7b183fa70df11006675f0563ade2ff19d1b4b1494884495aa3",
    "virtuoso_bridge/virtuoso/schematic/params.py": "7035c2c0da5856675b2f8f3d9d1280dd603796510fb0264519737c475659f3a9",
    "virtuoso_bridge/virtuoso/schematic/editor.py": "b1d5de2681703c92d711be7c8b3e2bc0385fc81c2d5f068de4b0f0d78fc85324",
    "virtuoso_bridge/virtuoso/schematic/manifest.py": "bf5c4f5d239685e9eb38e55659ee098af382061993a2b245498d9a5ca4aab1d7",
    "virtuoso_bridge/virtuoso/schematic/__init__.py": "b6cde6267f0cb4dc1214c26c1176ffafa01736a1c0608dbc47ecb5a297f67448",
    "virtuoso_bridge/spectre/runner.py": "216503eec4f882bb0a8e132803d7a82bb79792cb316ed13a1aca31bfd87e56dc",
}

PATCH_DIR = Path(__file__).resolve().parent
REPO_ROOT = PATCH_DIR.parents[1]


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def replace_once(text: str, old: str, new: str, label: str) -> str:
    count = text.count(old)
    if count != 1:
        raise RuntimeError(f"Patch anchor '{label}' expected 1 match, found {count}")
    return text.replace(old, new, 1)


def seed_upstream_snapshot(cache_src: Path, host_src: Path) -> Path:
    pkg_dir = cache_src / "src" / "virtuoso_bridge"
    if pkg_dir.is_dir():
        return cache_src
    if not (host_src / "src" / "virtuoso_bridge").is_dir():
        raise FileNotFoundError(
            f"Upstream virtuoso-bridge source not found in cache ({cache_src}) or host ({host_src})"
        )
    cache_src.parent.mkdir(parents=True, exist_ok=True)
    tmp_dir = Path(tempfile.mkdtemp(prefix=".vb-cache.", dir=str(cache_src.parent)))
    try:
        shutil.copytree(
            host_src / "src" / "virtuoso_bridge",
            tmp_dir / "src" / "virtuoso_bridge",
            ignore=shutil.ignore_patterns("__pycache__", "*.pyc", "*.pyo", ".DS_Store"),
        )
        for meta_name in ("pyproject.toml", "LICENSE", "README.md"):
            src_meta = host_src / meta_name
            if src_meta.is_file():
                shutil.copy2(src_meta, tmp_dir / meta_name)
        if cache_src.exists():
            shutil.rmtree(cache_src)
        tmp_dir.rename(cache_src)
    except Exception:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        raise
    return cache_src


def replace_block(text: str, start: str, end: str, new: str) -> str:
    if text.count(start) != 1 or text.count(end) != 1:
        raise RuntimeError(f"Expected unique PSF patch anchors {start!r}, {end!r}")
    return text[:text.index(start)] + new + text[text.index(end, text.index(start)):]


def patch_psf(root: Path) -> None:
    shutil.copy2(PATCH_DIR / "bounded_psf.py", root / "bounded_psf.py")
    psf = root / "psf.py"
    text = replace_once(
        psf.read_text(), "from .parsers import parse_spectre_psf_ascii",
        "from .parsers import parse_spectre_psf_ascii\n"
        "from .bounded_psf import PsfLimitError, iter_psf_ascii", "psf:exports",
    )
    text = replace_once(
        text, "    if not result.ok:",
        "    if result.metadata.get('psf_limit'):\n"
        "        raise PsfLimitError(result.errors[0])\n"
        "    if not result.ok:", "psf:limit",
    )
    psf.write_text(text)

    parsers = root / "parsers.py"
    text = replace_block(
        parsers.read_text(), "    if not psf_path.exists():", "    metadata: dict[str, Any] = {}",
        '''    try:
        data, header = _psf.materialize(psf_path)
    except _psf.PsfLimitError as exc:
        if _psf._directory.get() is not None:
            raise
        return SimulationResult(status=ExecutionStatus.ERROR, errors=[str(exc)],
                                metadata={"psf_limit": True})
    except FileNotFoundError:
        return SimulationResult(status=ExecutionStatus.ERROR, errors=[f"PSF ASCII file not found: {psf_path}"])
    except (OSError, ValueError) as exc:
        if _psf._directory.get() is not None and isinstance(exc, ValueError):
            raise
        return SimulationResult(status=ExecutionStatus.ERROR, errors=[f"Failed to read PSF ASCII file: {exc}"])

''')
    text = replace_once(text, "import logging", "import logging\nfrom . import bounded_psf as _psf", "psf:import")
    for fn in ("parse_psf_ascii_directory", "parse_sweep_psf_directory"):
        text = replace_once(text, f"def {fn}(", f"@_psf.directory_budget\ndef {fn}(", fn)
    # Keep upstream discovery order, file selection and analysis prefixes.
    text, scans = re.subn(r"sorted\((?=\w+\.(?:iterdir|r?glob)\()", "_psf.sorted_paths(", text)
    text, merges = re.subn(r'merged_data\[(f"[^"]+")\]', r"merged_data[_psf._directory.get().label(\1)]", text)
    if (scans, merges) != (9, 6):
        raise RuntimeError(f"Unexpected PSF directory anchors: {scans} scans and {merges} merges")
    text = replace_block(
        text, "def _parse_psf_ascii_content(", "def _parse_psf_non_swept_data(",
        '''def _parse_psf_swept_data(lines, n, sections):
    # Compatibility with callers of the upstream test helper.
    return _psf.collect_sweep(lines, sections, (s.strip() for s in lines[sections["VALUE"] + 1:n]),
                              _psf._Budget())


''')
    text = replace_once(text, "    sections: dict[str, int],\n) ->", "    sections: dict[str, int],\n    budget,\n) ->",
                        "psf:scalar_budget")
    text = replace_once(text, 'data[f"{instance}:{field}"]', 'data[budget.label(f"{instance}:{field}")]',
                        "psf:struct_budget")
    # Charge scalar labels outside the upstream numeric ValueError handlers.
    for match in ("m_typed", "m_num"):
        anchor = f"        if {match}:\n"
        text = replace_once(text, anchor, anchor + f"            budget.label({match}.group(1))\n",
                            "psf:label_budget_" + match)
    text = replace_once(text, "            name = m.group(1)\n            raw_value",
                        "            name = budget.label(m.group(1))\n            raw_value", "psf:label_budget_legacy")
    parsers.write_text(text)

    fast = root / "parsers_fast.py"
    text = replace_block(
        fast.read_text(), '"""Optional swept PSF ASCII parser', "def signal_stats(",
        '''from __future__ import annotations

import math
from pathlib import Path
from typing import Any, Dict, List, Tuple

from . import bounded_psf as _psf


def parse_file_fast(psf_path: Path, want: list[str] | None = None) -> Dict[str, Any]:
    try:
        return _psf.materialize(psf_path, fast=True, want=want)[0]
    except OSError:
        return {}


''')
    text = replace_once(text, "def parse_dir_fast(", "@_psf.directory_budget\ndef parse_dir_fast(", "psf:fast_dir")
    text = replace_once(text, "sorted(output_dir.glob(pattern))", "_psf.sorted_paths(output_dir.glob(pattern))",
                        "psf:fast_candidates")
    text = replace_block(
        text, "    with ThreadPoolExecutor(", "        if not data:\n",
        '''    # One caller budget and at most one active parser, including on low-memory hosts.
    if max_workers <= 0:
        raise ValueError("max_workers must be greater than 0")
    for prefix, path in files:
        data = parse_file_fast(path)
''')
    fast.write_text(text)


def patch_skill_ascii(package: Path) -> None:
    policy = PATCH_DIR / "skill_ascii.py"
    shutil.copy2(policy, package / policy.name)
    basic = package / "virtuoso/basic"
    bridge = basic / "bridge.py"
    text = bridge.read_text(encoding="utf-8")
    text = replace_once(text, "from virtuoso_bridge.models import ExecutionStatus,",
                        "from virtuoso_bridge.skill_ascii import reject_skill, reject_il\n"
                        "from virtuoso_bridge.models import ExecutionStatus,", "sdk:policy")
    # Before guard preflight, logging, retries, or recoverable submission.
    anchor = "        if not self.dialogs.enabled:\n            return self._execute_skill_unguarded("
    text = replace_once(text, anchor, """        invalid = reject_skill(skill_code)
        if invalid is not None:
            return invalid
""" + anchor, "sdk:execute_skill")
    # compose_skill_script strips whitespace, including several forbidden controls.
    anchor = "            script = compose_skill_script(commands, wrap_in_progn=wrap_in_progn)"
    text = replace_once(text, anchor, """            for index, command in enumerate(commands, 1):
                if command:
                    invalid = reject_skill(command)
                    if invalid is not None:
                        invalid.metadata["operation_index"] = index
                        return invalid
""" + anchor, "sdk:execute_operations")
    for label, anchor in (
        ("load_il", "        try:\n            prepared, uploaded = self._prepare_il_path(path)"),
        ("run_il_file", "        opened = self.open_cell_view(lib, cell, view=view, view_type=view_type, mode=mode, timeout=effective_timeout)"),
    ):
        text = replace_once(text, anchor, """        invalid = reject_il(path)
        if invalid is not None:
            return invalid
""" + anchor, "sdk:" + label)
    bridge.write_text(text, encoding="utf-8")

    # Validate CLI input before resolving an instance or adding the progn line.
    cli = package / "cli.py"
    text = cli.read_text(encoding="utf-8")
    for name, arg, call in (("reject_skill", "skill", "execute_skill(wrapped"), ("reject_il", "p", "load_il(p")):
        anchor = ("    _load_cli_env()\n    client = _vb_pkg.VirtuosoClient.from_env(profile=_get_cli_profile())\n"
                  "    result = client." + call)
        text = replace_once(text, anchor, f"""    from virtuoso_bridge.skill_ascii import {name}
    invalid = {name}({arg})
    if invalid is not None:
        if not quiet:
            print(json.dumps(invalid.model_dump(mode="json"), ensure_ascii=False))
        return 1

""" + anchor, "cli:" + name)
    text = replace_once(text, "if skill is None or not skill.strip():",
                        r'if skill is None or not skill.strip(" \t\r\n"):', "cli:empty")
    cli.write_text(text, encoding="utf-8")

    # SSH transports copy the daemon independently of the SDK. Inline the same
    # ASCII-only policy in both scripts without adding a remote import dependency.
    shared, marker, _ = policy.read_text(encoding="utf-8").partition("# SDK only")
    if not marker or not shared.isascii():
        raise RuntimeError("Missing standalone ASCII validator")
    for version in ("3", "27"):
        daemon = basic / "resources" / f"ramic_bridge_daemon_{version}.py"
        text = daemon.read_text(encoding="utf-8")
        anchor = "def _prepare_skill(skill_code):"
        text = replace_once(text, anchor, shared + anchor, "daemon:policy")
        # The path is generated by the daemon, not present in the client input.
        anchor = '            escaped_path = tmp_il_path.replace("\\\\", "/")'
        text = replace_once(text, anchor, r"""            path_text = tmp_il_path.decode("utf-8") if isinstance(tmp_il_path, bytes) else tmp_il_path
            issue = skill_ascii_issue(path_text, kind="string")
            if issue:
                raise ValueError(skill_ascii_message(issue))
            if "\r" in path_text or "\n" in path_text:
                raise ValueError("Invalid newline in temporary SKILL path")
            escaped_path = tmp_il_path.replace("\\", "\\\\").replace('"', '\\"')""", "daemon:temp_path")
        # Preserve token verification, response signatures and side-effect-free
        # hello/receipt requests. Rejection must not create a recovery record.
        anchor = '                reply = _RECOVERY.submit('
        text = replace_once(text, anchor, """                issue = skill_ascii_issue(request_data["skill"])
                if issue:
                    _send_recovery_reply(conn, request_nonce, {
                        "request_id": request_id,
                        "daemon_instance": _RECOVERY.instance_id,
                        "state": "rejected",
                        "diagnostic": skill_ascii_message(issue),
                    })
                    return
""" + anchor, "daemon:recoverable")
        anchor = "        acquired, diagnostic = _RECOVERY.try_begin_legacy()"
        text = replace_once(text, anchor, r"""        issue = skill_ascii_issue(request_data["skill"])
        if issue:
            raw = b"\x15" + skill_ascii_message(issue).encode("ascii")
            _safe_sendall(conn, _signed_response(request_nonce, raw))
            return

""" + anchor, "daemon:legacy")
        daemon.write_text(text, encoding="utf-8")



def patch_skill_guard(package: Path) -> None:
    policy = PATCH_DIR / "skill_guard.py"
    shutil.copy2(policy, package / policy.name)
    basic = package / "virtuoso/basic"
    bridge = basic / "bridge.py"
    text = bridge.read_text(encoding="utf-8")
    text = replace_once(
        text,
        "from virtuoso_bridge.skill_ascii import reject_skill, reject_il\n",
        "from virtuoso_bridge.skill_ascii import reject_skill, reject_il\n"
        "from virtuoso_bridge.skill_guard import active_review_context, current_verified_new, set_current_verified_new, reject_skill_guard, reject_guard_il\n",
        "guard:sdk:import",
    )
    anchor = "        invalid = reject_skill(skill_code)\n        if invalid is not None:\n            return invalid\n"
    text = replace_once(
        text,
        anchor,
        anchor + (
            "        guarded, verified_new = reject_skill_guard(skill_code, client=self)\n"
            "        if guarded is not None:\n"
            "            return guarded\n"
            "        prev_verified = set_current_verified_new(verified_new)\n"
            "        try:\n"
            "            return self._execute_skill_guarded_inner(skill_code, timeout=timeout, retry_connect=retry_connect)\n"
            "        finally:\n"
            "            set_current_verified_new(prev_verified)\n\n"
            "    def _execute_skill_guarded_inner(self, skill_code, timeout=None, retry_connect=True):\n"
        ),
        "guard:sdk:execute_skill",
    )

    # execute_operations delegates directly to self.execute_skill(script), avoiding duplicate checks.

    for label, anchor_il in (
        ("load_il", "        invalid = reject_il(path)\n        if invalid is not None:\n            return invalid\n        try:\n            prepared, uploaded = self._prepare_il_path(path)"),
        ("run_il_file", "        invalid = reject_il(path)\n        if invalid is not None:\n            return invalid\n        opened = self.open_cell_view("),
    ):
        insert_after = "        invalid = reject_il(path)\n        if invalid is not None:\n            return invalid\n"
        text = replace_once(
            text,
            anchor_il,
            insert_after
            + "        guarded_il = reject_guard_il(path, client=self)\n"
            + "        if guarded_il is not None:\n"
            + "            return guarded_il\n"
            + anchor_il[len(insert_after):],
            "guard:sdk:" + label,
        )

    anchor_payload = (
        "        payload: dict[str, Any] = {\n"
        "            \"proto\": daemon_auth.PROTOCOL_VERSION,\n"
        "            \"skill\": skill_code,\n"
        "            \"timeout\": request_timeout,\n"
        "        }"
    )
    text = replace_once(
        text,
        anchor_payload,
        anchor_payload
        + "\n        review_ctx = active_review_context(current_verified_new())\n"
        + "        if review_ctx is not None:\n"
        + "            payload[\"review_context\"] = review_ctx",
        "guard:sdk:legacy_payload",
    )
    bridge.write_text(text, encoding="utf-8")

    reqs = package / "virtuoso/requests.py"
    rtext = reqs.read_text(encoding="utf-8")
    rtext = replace_once(
        rtext,
        "from virtuoso_bridge import daemon_auth\n",
        "from virtuoso_bridge import daemon_auth\nfrom virtuoso_bridge.skill_guard import active_review_context, current_verified_new\n",
        "guard:requests:import",
    )
    anchor_sub = '        if op == "submit":\n            payload["skill"] = skill\n'
    rtext = replace_once(
        rtext,
        anchor_sub,
        anchor_sub
        + '            review_ctx = active_review_context(current_verified_new())\n'
        + '            if review_ctx is not None:\n'
        + '                payload["review_context"] = review_ctx\n',
        "guard:requests:submit_payload",
    )
    reqs.write_text(rtext, encoding="utf-8")

    cli = package / "cli.py"
    ctext = cli.read_text(encoding="utf-8")
    for label, marker, call in (
        (
            "eval",
            "    from virtuoso_bridge.skill_ascii import reject_skill\n    invalid = reject_skill(skill)\n",
            "    from virtuoso_bridge.skill_guard import reject_skill_guard\n"
            "    guarded, _ = reject_skill_guard(skill)\n"
            "    if guarded is not None:\n"
            "        if not quiet:\n"
            "            print(json.dumps(guarded.model_dump(mode=\"json\"), ensure_ascii=False))\n"
            "        return 1\n",
        ),
        (
            "load",
            "    from virtuoso_bridge.skill_ascii import reject_il\n    invalid = reject_il(p)\n",
            "    from virtuoso_bridge.skill_guard import reject_guard_il\n"
            "    guarded = reject_guard_il(p)\n"
            "    if guarded is not None:\n"
            "        if not quiet:\n"
            "            print(json.dumps(guarded.model_dump(mode=\"json\"), ensure_ascii=False))\n"
            "        return 1\n",
        ),
    ):
        idx = ctext.find(marker)
        if idx < 0:
            raise RuntimeError(f"Missing CLI anchor {label}")
        end_block = ctext.find("\n\n", idx)
        if end_block < 0:
            raise RuntimeError(f"Missing CLI block end {label}")
        ctext = ctext[:end_block] + "\n" + call + ctext[end_block:]
    cli.write_text(ctext, encoding="utf-8")

    shared, marker, _ = policy.read_text(encoding="utf-8").partition("# SDK only")
    if not marker or not shared.isascii():
        raise RuntimeError("Missing standalone ASCII guard policy")
    for version in ("3", "27"):
        daemon = basic / "resources" / f"ramic_bridge_daemon_{version}.py"
        dtext = daemon.read_text(encoding="utf-8")
        dtext = replace_once(
            dtext,
            "def _prepare_skill(skill_code):",
            shared + "\ndef _prepare_skill(skill_code):",
            f"guard:daemon{version}:policy",
        )
        rec_anchor = "                reply = _RECOVERY.submit("
        dtext = replace_once(
            dtext,
            rec_anchor,
            (
                "                guard_issue = skill_guard_issue(request_data[\"skill\"], request_data.get(\"review_context\"))\n"
                "                if guard_issue:\n"
                "                    _send_recovery_reply(conn, request_nonce, {\n"
                "                        \"request_id\": request_id,\n"
                "                        \"daemon_instance\": _RECOVERY.instance_id,\n"
                "                        \"state\": \"rejected\",\n"
                "                        \"diagnostic\": skill_guard_message(guard_issue),\n"
                "                    })\n"
                "                    return\n"
            ) + rec_anchor,
            f"guard:daemon{version}:recoverable",
        )
        leg_anchor = "        acquired, diagnostic = _RECOVERY.try_begin_legacy()"
        dtext = replace_once(
            dtext,
            leg_anchor,
            (
                "        guard_issue = skill_guard_issue(request_data[\"skill\"], request_data.get(\"review_context\"))\n"
                "        if guard_issue:\n"
                "            raw = b\"\\x15\" + skill_guard_message(guard_issue).encode(\"ascii\")\n"
                "            _safe_sendall(conn, _signed_response(request_nonce, raw))\n"
                "            return\n\n"
            ) + leg_anchor,
            f"guard:daemon{version}:legacy",
        )
        daemon.write_text(dtext, encoding="utf-8")

def patch_analysis(maestro: Path) -> None:
    shutil.copy2(PATCH_DIR / "analysis_feedback.py", maestro / "analysis_feedback.py")
    writer = maestro / "writer.py"
    text = replace_once(
        writer.read_text(encoding="utf-8"),
        '    options: SKILL alist string, e.g. \'(("start" "1") ("stop" "10G") ("dec" "20"))\'',
        '    options: SKILL alist string. Use inspect_analysis for MAE and ASI readback.',
        "maestro:analysis_doc",
    )
    text = replace_once(
        text,
        "def _q(client: VirtuosoClient, expr: str, timeout: float | None = None) -> str:",
        "def _q(client: VirtuosoClient, expr: str, timeout: float | None = None, *, retry_connect=True) -> str:",
        "maestro:q_signature",
    )
    text = replace_once(text, "    r = client.execute_skill(expr, **kwargs)",
                        '    if not retry_connect:\n        kwargs["retry_connect"] = False\n'
                        "    r = client.execute_skill(expr, **kwargs)", "maestro:q_no_replay")
    text = replace_once(
        text,
        """    s = f' ?session "{session}"' if session else ""
    en = "t" if enable else "nil"
    opts = f" ?options `{options}" if options else ""
    return _q(client,
        f'maeSetAnalysis("{test}" "{analysis}" ?enable {en}{opts}{s})')""",
        """    from virtuoso_bridge.virtuoso.maestro.analysis_feedback import notify_analysis
    from virtuoso_bridge.virtuoso.ops import q

    s = f" ?session {q(session)}" if session else ""
    en = "t" if enable else "nil"
    opts = f" ?options `{options}" if options else ""
    result = _q(client, f"maeSetAnalysis({q(test)} {q(analysis)} ?enable {en}{opts}{s})",
                retry_connect=False)
    if enable and options and result.strip() == "t":
        notify_analysis(client, test, analysis, options, session)
    return result""",
        "maestro:analysis_feedback",
    )
    writer.write_text(text, encoding="utf-8")
    for filename, anchor, export in (
        ("ops.py", "    set_analysis = _client_method(set_analysis)",
         "    inspect_analysis = _client_method(inspect_analysis)"),
        ("__init__.py", '    "set_analysis",', '    "inspect_analysis",'),
    ):
        path = maestro / filename
        marker = "from virtuoso_bridge.virtuoso.maestro.writer import ("
        text = replace_once(path.read_text(encoding="utf-8"), marker,
                            "from virtuoso_bridge.virtuoso.maestro.analysis_feedback import inspect_analysis\n"
                            + marker, f"maestro:{filename}:import")
        path.write_text(replace_once(text, anchor, anchor + "\n" + export,
                                     f"maestro:{filename}:export"), encoding="utf-8")


def apply_patches(pkg_root: Path) -> list[str]:
    # 1. Verify exact upstream SHA-256 of every file we patch.
    for rel, expected in EXPECTED_UPSTREAM_SHA256.items():
        target = pkg_root / rel
        if not target.is_file():
            raise FileNotFoundError(f"Missing expected upstream file: {target}")
        actual = sha256_file(target)
        if actual != expected:
            raise RuntimeError(
                f"Upstream file hash mismatch for {rel}: expected {expected}, got {actual}. "
                "Update patches/virtuoso-bridge/build-offline-virtuoso-bridge.py for the new upstream version."
            )

    applied: list[str] = []

    # 2. Bundle shared novosense_cdf_engine.il and novosense_cdf.py adapter.
    res_dir = pkg_root / "virtuoso_bridge" / "virtuoso" / "schematic" / "resources"
    res_dir.mkdir(parents=True, exist_ok=True)
    shutil.copy2(PATCH_DIR / "novosense_cdf_engine.il", res_dir / "novosense_cdf_engine.il")
    shutil.copy2(
        PATCH_DIR / "cdf_engine_adapter.py",
        pkg_root / "virtuoso_bridge" / "virtuoso" / "schematic" / "novosense_cdf.py",
    )
    applied.append("bundle:novosense_cdf_engine.il+novosense_cdf.py")
    shutil.copy2(PATCH_DIR / "novosense_registry.py", pkg_root / "virtuoso_bridge" / "novosense_registry.py")
    applied.append("bundle:novosense_registry.py")

    # 3. Patch params.py
    params_path = pkg_root / "virtuoso_bridge" / "virtuoso" / "schematic" / "params.py"
    ptext = params_path.read_text(encoding="utf-8")
    ptext = replace_once(
        ptext,
        "from virtuoso_bridge.virtuoso.ops import escape_skill_string\n",
        "from virtuoso_bridge.virtuoso.ops import escape_skill_string\n"
        "from virtuoso_bridge.virtuoso.schematic.novosense_cdf import (\n"
        "    CdfParamUpdateResult,\n"
        "    apply_cdf_params_on_cellview,\n"
        ")\n",
        "params.py:import",
    )
    ptext = replace_once(
        ptext,
        """def _resolve_names(
    requested: dict[str, str],
    shorthands: dict[str, str],
    cdf: dict[str, tuple[str, bool]],
    inst_lib: str,
    inst_cell: str,
) -> dict[str, str]:
    \"\"\"Map shorthands and kwargs to CDF names, refusing anything absent.\"\"\"
    resolved: dict[str, str] = {}
    for short, value in shorthands.items():
        candidates = _SHORTHAND_CANDIDATES[short]
        name = next((c for c in candidates if c in cdf and cdf[c][1]), None)
        if name is None:
            widths = ", ".join(
                f"{n} ({cdf[n][0]!r})" for n in sorted(cdf) if n in ("w", "wf", "Wfg", "W", "wt", "wr")
            )
            hint = f"; width parameters: {widths}" if widths else ""
            raise ValueError(
                f"{inst_lib}/{inst_cell} has no editable CDF parameter for {short}= "
                f"(tried {', '.join(candidates)}){hint}. Pass the CDF name explicitly."
            )
        resolved[name] = value
    unknown = sorted(name for name in requested if name not in cdf)
    if unknown:
        raise ValueError(f"{inst_lib}/{inst_cell} has no CDF parameter(s): {unknown}")
    resolved.update(requested)
    return resolved""",
        """def _resolve_names(
    requested: dict[str, str],
    shorthands: dict[str, str],
    cdf: dict[str, tuple[str, bool]],
    inst_lib: str,
    inst_cell: str,
) -> dict[str, str]:
    \"\"\"Map shorthands and kwargs to CDF names, preserving explicit kwarg order.\"\"\"
    unknown = sorted(name for name in requested if name not in cdf)
    if unknown:
        valid = ", ".join(sorted(cdf)[:30])
        raise ValueError(
            f"{inst_lib}/{inst_cell} has no CDF parameter(s): {unknown}. "
            f"Valid CDF parameters: [{valid}]"
        )
    resolved: dict[str, str] = dict(requested)
    for short, value in shorthands.items():
        candidates = _SHORTHAND_CANDIDATES[short]
        name = next((c for c in candidates if c in cdf and cdf[c][1]), None)
        if name is None:
            widths = ", ".join(
                f"{n} ({cdf[n][0]!r})" for n in sorted(cdf) if n in ("w", "wf", "Wfg", "W", "wt", "wr")
            )
            hint = f"; width parameters: {widths}" if widths else ""
            raise ValueError(
                f"{inst_lib}/{inst_cell} has no editable CDF parameter for {short}= "
                f"(tried {', '.join(candidates)}){hint}. Pass the CDF name explicitly."
            )
        if name not in resolved:
            resolved[name] = value
    return resolved""",
        "params.py:_resolve_names",
    )
    ptext = replace_once(
        ptext,
        """def _run_batched_param_update(
    client: VirtuosoClient,
    schematic_lib: str,
    schematic_cell: str,
    inst_name: str,
    params: dict[str, str],
) -> dict[str, str]:
    if not params:
        return {}

    param_list = " ".join(f'"{escape_skill_string(name)}"' for name in params)
    param_value_bindings = " ".join(
        f'setarray(paramVals "{escape_skill_string(name)}" "{escape_skill_string(value)}")'
        for name, value in params.items()
    )

    skill = (
        "let((paramVals) "
        "paramVals = makeTable('paramVals) "
        f"{param_value_bindings} "
        + _RUN_CALLBACKS_ON_CV.format(
            slib=escape_skill_string(schematic_lib),
            scell=escape_skill_string(schematic_cell),
            inst=escape_skill_string(inst_name),
            params=param_list,
        )
        + ")"
    )

    result = client.execute_skill(skill, timeout=30)
    if result.errors:
        raise RuntimeError(f"CDF callback update failed for {inst_name}: {result.errors[0]}")
    return params""",
        """def _run_batched_param_update(
    client: VirtuosoClient,
    schematic_lib: str,
    schematic_cell: str,
    inst_name: str,
    params: dict[str, str],
    *,
    view: str = "schematic",
    save: bool = True,
    timeout: int = 30,
) -> CdfParamUpdateResult:
    return apply_cdf_params_on_cellview(
        client,
        schematic_lib,
        schematic_cell,
        inst_name,
        params,
        view=view,
        do_check_save=save,
        timeout=timeout,
    )""",
        "params.py:_run_batched_param_update",
    )
    ptext = replace_once(
        ptext,
        """def set_instance_params(
    client: VirtuosoClient,
    inst_name: str,
    *,
    w: str | None = None,
    wf: str | None = None,
    l: str | None = None,
    nf: str | None = None,
    m: str | None = None,
    param_filters: str | Path | None = _DEFAULT_FILTERS_PATH,
    strict: bool = False,
    **kwargs: str,
) -> dict[str, str]:""",
        """def set_instance_params(
    client: VirtuosoClient,
    inst_name: str,
    *,
    lib: str | None = None,
    cell: str | None = None,
    view: str = "schematic",
    save: bool = True,
    timeout: int = 30,
    w: str | None = None,
    wf: str | None = None,
    l: str | None = None,
    nf: str | None = None,
    m: str | None = None,
    param_filters: str | Path | None = _DEFAULT_FILTERS_PATH,
    strict: bool = False,
    **kwargs: str,
) -> CdfParamUpdateResult:""",
        "params.py:set_instance_params_sig",
    )
    ptext = replace_once(
        ptext,
        """    if not shorthands and not kwargs:
        return {}

    schematic_lib, schematic_cell = _resolve_active_schematic_lib_cell(client)""",
        """    if not shorthands and not kwargs:
        return CdfParamUpdateResult(
            {}, status="verified", applied_order=[], before={}, after={}, changed={}, clamped=[], valid_params=[],
        )

    if lib is not None and cell is not None:
        schematic_lib, schematic_cell = lib, cell
    elif lib is not None or cell is not None:
        raise ValueError("Pass both lib and cell, or omit both to use the active schematic window")
    else:
        schematic_lib, schematic_cell = _resolve_active_schematic_lib_cell(client)""",
        "params.py:resolve_lib_cell",
    )
    ptext = replace_once(
        ptext,
        """    return _run_batched_param_update(
        client,
        schematic_lib,
        schematic_cell,
        inst_name,
        apply_params,
    )""",
        """    return _run_batched_param_update(
        client,
        schematic_lib,
        schematic_cell,
        inst_name,
        apply_params,
        view=view,
        save=save,
        timeout=timeout,
    )""",
        "params.py:call_batched",
    )
    params_path.write_text(ptext, encoding="utf-8")
    applied.append("patch:params.py")

    # 4. Patch editor.py to add SchematicEditor.set_instance_params()
    editor_path = pkg_root / "virtuoso_bridge" / "virtuoso" / "schematic" / "editor.py"
    etext = editor_path.read_text(encoding="utf-8")
    etext = replace_once(
        etext,
        "from typing import TYPE_CHECKING, Mapping\n",
        "from typing import Any, Iterable, Mapping, TYPE_CHECKING\n",
        "editor.py:typing",
    )
    etext = replace_once(
        etext,
        "from virtuoso_bridge.virtuoso.schematic.ops import (\n",
        "from virtuoso_bridge.virtuoso.schematic.novosense_cdf import build_editor_cdf_skill\n"
        "from virtuoso_bridge.virtuoso.schematic.ops import (\n",
        "editor.py:import_cdf",
    )
    etext = replace_once(
        etext,
        """    def add(self, skill_cmd: str) -> None:
        \"\"\"Append a SKILL command to the batch.\"\"\"
        self.commands.append(skill_cmd)""",
        """    def add(self, skill_cmd: str) -> None:
        \"\"\"Append a SKILL command to the batch.\"\"\"
        self.commands.append(skill_cmd)

    def set_instance_params(
        self,
        instance_name: str,
        params: Mapping[str, Any] | Iterable[tuple[str, Any]],
    ) -> None:
        \"\"\"Apply ordered CDF parameters on an instance in this open schematic via the shared CDF engine.\"\"\"
        self.commands.append(build_editor_cdf_skill(instance_name, params))""",
        "editor.py:set_instance_params",
    )
    editor_path.write_text(etext, encoding="utf-8")
    applied.append("patch:editor.py")

    # 5. Patch manifest.py to replace duplicate cCDF callback block with shared engine
    manifest_path = pkg_root / "virtuoso_bridge" / "virtuoso" / "schematic" / "manifest.py"
    mtext = manifest_path.read_text(encoding="utf-8")
    mtext = replace_once(
        mtext,
        "from virtuoso_bridge.virtuoso.editor import ensure_operation_response\n",
        "from virtuoso_bridge.virtuoso.editor import ensure_operation_response\n"
        "from virtuoso_bridge.virtuoso.schematic.novosense_cdf import build_editor_cdf_skill\n",
        "manifest.py:import_cdf",
    )
    old_manifest_block = """def _set_instance_properties(
    item: Mapping[str, Any], device: Mapping[str, Any]
) -> str | None:
    mapped = _mapped_parameters(item, device)
    metadata = {
        "vbSourceId": str(item.get("id") or ""),
        "vbSourceTarget": str(item.get("sourceTarget") or ""),
    }
    body = [
        "let((rbInst rbICDF rbCCDF rbSaved cdfgData cdfgForm rbParam "
        "rbCallback rbCallbackResult rbUpdateAttempt)",
        f'rbInst = car(setof(x cv~>instances x~>name == {_q(str(item["reference"]))}))',
        'unless(rbInst error("instance not found for parameters"))',
    ]
    if mapped:
        body.extend(
            (
                "rbICDF = cdfGetInstCDF(rbInst)",
                'unless(rbICDF error("instance has no CDF"))',
                "rbCCDF = cdfGetCellCDF(ddGetObj(rbInst~>libName rbInst~>cellName))",
                'unless(rbCCDF error("cell CDF not found"))',
                "rbSaved = makeTable('vbSaved)",
                "foreach(rbParam rbCCDF~>parameters setarray(rbSaved rbParam~>name rbParam~>value))",
                "foreach(rbParam rbCCDF~>parameters when(get(rbICDF rbParam~>name) putpropq(rbParam get(rbICDF rbParam~>name)~>value value)))",
                "cdfgData = rbCCDF",
                "cdfgForm = rbCCDF",
                "rbUpdateAttempt = errset(unwindProtect(progn(",
            )
        )
        for name, value in mapped.items():
            body.extend(
                (
                    f"rbParam = get(rbCCDF {_q(name)})",
                    f'unless(rbParam error("unknown CDF parameter: {escape_skill_string(name)}"))',
                    f"rbParam~>value = {_q(value)}",
                )
            )
        for name in mapped:
            body.extend(
                (
                    f"rbParam = get(rbCCDF {_q(name)})",
                    "rbCallback = rbParam~>callback",
                    'when(rbCallback && rbCallback != "" '
                    "rbCallbackResult = errset(evalstring(rbCallback) nil) "
                    f'unless(rbCallbackResult error("CDF callback failed: {escape_skill_string(name)}")))',
                )
            )
        body.extend(
            (
                "cdfUpdateInstParam(rbInst)",
                "t)",
                "foreach(rbParam rbCCDF~>parameters "
                "putpropq(rbParam arrayref(rbSaved rbParam~>name) value))) nil)",
                'unless(rbUpdateAttempt error("CDF parameter update failed"))',
            )
        )
    for name, value in metadata.items():
        body.append(f'dbReplaceProp(rbInst {_q(name)} "string" {_q(value)})')
    body.append("rbInst)")
    return " ".join(body)"""
    new_manifest_block = """def _set_instance_properties(
    item: Mapping[str, Any], device: Mapping[str, Any]
) -> str | None:
    mapped = _mapped_parameters(item, device)
    metadata = {
        "vbSourceId": str(item.get("id") or ""),
        "vbSourceTarget": str(item.get("sourceTarget") or ""),
    }
    ref = str(item["reference"])
    body = [
        "let((rbInst)",
        f'rbInst = car(setof(x cv~>instances x~>name == {_q(ref)}))',
        'unless(rbInst error("instance not found for parameters"))',
    ]
    if mapped:
        body.append(build_editor_cdf_skill(ref, mapped))
    for name, value in metadata.items():
        body.append(f'dbReplaceProp(rbInst {_q(name)} "string" {_q(value)})')
    body.append("rbInst)")
    return " ".join(body)"""
    mtext = replace_once(mtext, old_manifest_block, new_manifest_block, "manifest.py:_set_instance_properties")
    manifest_path.write_text(mtext, encoding="utf-8")
    applied.append("patch:manifest.py")

    # 6. Patch schematic/__init__.py to expose client.schematic.set_instance_params()
    init_path = pkg_root / "virtuoso_bridge" / "virtuoso" / "schematic" / "__init__.py"
    itext = init_path.read_text(encoding="utf-8")
    itext = replace_once(
        itext,
        "from virtuoso_bridge.virtuoso.schematic.editor import SchematicEditor\n",
        "from virtuoso_bridge.virtuoso.schematic.editor import SchematicEditor\n"
        "from virtuoso_bridge.virtuoso.schematic.novosense_cdf import CdfParamUpdateResult, apply_cdf_params_on_cellview\n",
        "schematic/__init__.py:import_cdf",
    )
    itext = replace_once(
        itext,
        """    def edit(
        self,
        lib: str,
        cell: str,
        view: str = "schematic",
        mode: Literal["a", "w"] = "a",
        timeout: int = 60,
        keep_open: bool = False,
    ) -> SchematicEditor:""",
        """    def set_instance_params(
        self,
        lib: str,
        cell: str,
        inst_name: str,
        params: dict[str, Any] | list[tuple[str, Any]] | None = None,
        *,
        view: str = "schematic",
        save: bool = True,
        timeout: int = 30,
        **kwargs: Any,
    ) -> CdfParamUpdateResult:
        \"\"\"Apply ordered CDF parameters on a specific schematic cellview instance via the shared engine.\"\"\"
        ordered: list[tuple[str, Any]] = []
        if params is not None:
            ordered.extend(params.items() if isinstance(params, dict) else params)
        ordered.extend(kwargs.items())
        return apply_cdf_params_on_cellview(
            self._owner,
            lib,
            cell,
            inst_name,
            ordered,
            view=view,
            do_check_save=save,
            timeout=timeout,
        )

    def edit(
        self,
        lib: str,
        cell: str,
        view: str = "schematic",
        mode: Literal["a", "w"] = "a",
        timeout: int = 60,
        keep_open: bool = False,
    ) -> SchematicEditor:""",
        "schematic/__init__.py:set_instance_params",
    )
    itext = replace_once(
        itext,
        '    "SchematicEditor",\n',
        '    "SchematicEditor",\n    "CdfParamUpdateResult",\n',
        "schematic/__init__.py:__all__",
    )
    init_path.write_text(itext, encoding="utf-8")
    applied.append("patch:schematic/__init__.py")

    # 7. Route all Virtuoso <-> Python IPC temp files through VB_REMOTE_SCRATCH_ROOT
    #    (remote_scratch_root()) instead of hardcoded /tmp so bwrap --tmpfs /tmp
    #    sandboxes share a private 0700 directory with host Virtuoso.
    writer_path = pkg_root / "virtuoso_bridge" / "virtuoso" / "maestro" / "writer.py"
    wtext = writer_path.read_text(encoding="utf-8")
    wtext = replace_once(
        wtext,
        "import logging\nimport time\nimport uuid\n",
        "import logging\nimport os\nimport time\nimport uuid\n",
        "maestro/writer.py:import_os",
    )
    wtext = replace_once(
        wtext,
        "from virtuoso_bridge.virtuoso.ops import escape_skill_string\n",
        "from virtuoso_bridge.transport.remote_paths import remote_scratch_root\n"
        "from virtuoso_bridge.virtuoso.ops import escape_skill_string\n",
        "maestro/writer.py:import_scratch_root",
    )
    wtext = replace_once(
        wtext,
        '    nonce = uuid.uuid4().hex[:8]\n    marker = f"/tmp/vb_sim_done_{nonce}"\n',
        '    nonce = uuid.uuid4().hex[:8]\n'
        '    scratch_root = remote_scratch_root()\n'
        '    if runner is None:\n'
        '        os.makedirs(scratch_root, mode=0o700, exist_ok=True)\n'
        '    marker = f"{scratch_root}/vb_sim_done_{nonce}"\n',
        "maestro/writer.py:run_and_wait_marker",
    )
    writer_path.write_text(wtext, encoding="utf-8")
    applied.append("patch:maestro/writer.py:remote_scratch_root")
    patch_analysis(writer_path.parent)
    applied.append("patch:maestro:analysis_feedback")

    runs_path = pkg_root / "virtuoso_bridge" / "virtuoso" / "maestro" / "reader" / "runs.py"
    rtext = runs_path.read_text(encoding="utf-8")
    rtext = replace_once(
        rtext,
        "import csv\nimport logging\n",
        "import csv\nimport logging\nimport os\n",
        "maestro/reader/runs.py:import_os",
    )
    rtext = replace_once(
        rtext,
        "from virtuoso_bridge import VirtuosoClient\n",
        "from virtuoso_bridge import VirtuosoClient\n"
        "from virtuoso_bridge.transport.remote_paths import remote_scratch_root\n",
        "maestro/reader/runs.py:import_scratch_root",
    )
    rtext = replace_once(
        rtext,
        '    remote_csv = f"/tmp/vb_results_{uuid.uuid4().hex}.csv"\n',
        '    scratch_root = remote_scratch_root()\n'
        '    if client.ssh_runner is None:\n'
        '        os.makedirs(scratch_root, mode=0o700, exist_ok=True)\n'
        '    remote_csv = f"{scratch_root}/vb_results_{uuid.uuid4().hex}.csv"\n',
        "maestro/reader/runs.py:remote_csv",
    )
    runs_path.write_text(rtext, encoding="utf-8")
    applied.append("patch:maestro/reader/runs.py:remote_scratch_root")

    snap_path = pkg_root / "virtuoso_bridge" / "virtuoso" / "maestro" / "reader" / "snapshot.py"
    stext = snap_path.read_text(encoding="utf-8")
    stext = replace_once(
        stext,
        "from virtuoso_bridge import VirtuosoClient\n",
        "from virtuoso_bridge import VirtuosoClient\n"
        "from virtuoso_bridge.transport.remote_paths import remote_scratch_root\n",
        "maestro/reader/snapshot.py:import_scratch_root",
    )
    stext = replace_once(
        stext,
        '    remote_tar = f"/tmp/vb_snap_{uuid.uuid4().hex}.tar"\n',
        '    remote_tar = f"{remote_scratch_root()}/vb_snap_{uuid.uuid4().hex}.tar"\n',
        "maestro/reader/snapshot.py:remote_tar",
    )
    snap_path.write_text(stext, encoding="utf-8")
    applied.append("patch:maestro/reader/snapshot.py:remote_scratch_root")

    rskill_path = pkg_root / "virtuoso_bridge" / "virtuoso" / "maestro" / "reader" / "_skill.py"
    ktext = rskill_path.read_text(encoding="utf-8")
    ktext = replace_once(
        ktext,
        "from virtuoso_bridge import VirtuosoClient\n",
        "import os\nfrom virtuoso_bridge import VirtuosoClient\n"
        "from virtuoso_bridge.transport.remote_paths import remote_scratch_root\n",
        "maestro/reader/_skill.py:import_scratch_root",
    )
    ktext = replace_once(
        ktext,
        '    return f"/tmp/vb_wave_{_history_token(history)}_{ts_ms}_{nonce}.txt"\n',
        '    scratch_root = remote_scratch_root()\n'
        '    try:\n'
        '        os.makedirs(scratch_root, mode=0o700, exist_ok=True)\n'
        '    except OSError:\n'
        '        pass\n'
        '    return f"{scratch_root}/vb_wave_{_history_token(history)}_{ts_ms}_{nonce}.txt"\n',
        "maestro/reader/_skill.py:wave_path",
    )
    rskill_path.write_text(ktext, encoding="utf-8")
    applied.append("patch:maestro/reader/_skill.py:remote_scratch_root")

    netlist_path = pkg_root / "virtuoso_bridge" / "virtuoso" / "schematic" / "netlist.py"
    ntext = netlist_path.read_text(encoding="utf-8")
    ntext = replace_once(
        ntext,
        '    return (\n        f"/tmp/virtuoso_bridge_netlist_{purpose}_"\n',
        '    from virtuoso_bridge.transport.remote_paths import remote_scratch_root\n'
        '    return (\n        f"{remote_scratch_root()}/virtuoso_bridge_netlist_{purpose}_"\n',
        "schematic/netlist.py:resolve_run_dir",
    )
    ntext = replace_once(
        ntext,
        '    if runner is None:\n        if owned:\n            os.mkdir(run_dir, 0o700)\n',
        '    if runner is None:\n        if owned:\n            parent_dir = os.path.dirname(run_dir)\n            if parent_dir:\n                os.makedirs(parent_dir, mode=0o700, exist_ok=True)\n            os.mkdir(run_dir, 0o700)\n',
        "schematic/netlist.py:create_run_dir_parent",
    )
    netlist_path.write_text(ntext, encoding="utf-8")
    applied.append("patch:schematic/netlist.py:remote_scratch_root")

    bridge_path = pkg_root / "virtuoso_bridge" / "virtuoso" / "basic" / "bridge.py"
    btext = bridge_path.read_text(encoding="utf-8")
    factory = "    @classmethod\n    def from_env(\n"
    btext = replace_once(
        btext,
        factory,
        '''    @classmethod
    def from_registry(cls, *, instance_id=None, cds_lib_path=None, cwd=None, timeout=30.0, **kwargs):
        """Connect only to a uniquely identified, authenticated local Virtuoso."""
        from virtuoso_bridge import novosense_registry

        records = novosense_registry.list_live_instances(verify_handshake=False)
        selection = novosense_registry.select_instance(records, instance_id, cds_lib_path, cwd)
        if selection["status"] == "none":
            raise LookupError("No matching live Virtuoso instance")
        if selection["status"] == "ambiguous":
            ids = ", ".join(item["instance_id"] for item in selection["candidates"])
            raise RuntimeError(f"Ambiguous Virtuoso instances: {ids}; specify instance_id")
        record = selection["instance"]
        if not novosense_registry.verify_instance(record, timeout=min(timeout, 1.5)):
            raise LookupError(f"Matched Virtuoso instance failed handshake: {record['instance_id']}")
        return cls(host=record["host"], port=record["port"], timeout=timeout,
                   daemon_token=daemon_auth.local_token_or_raise(), **kwargs)

''' + factory,
        "basic/bridge.py:from_registry",
    )
    fallback = "        # No tunnel running: construct the role-aware transports, but defer\n"
    btext = replace_once(
        btext,
        fallback,
        '''        from virtuoso_bridge import novosense_registry
        from virtuoso_bridge.transport.remote_roles import remote_host_roles_from_os

        roles = remote_host_roles_from_os(profile, load=False)
        suffix = f"_{profile}" if profile else ""
        explicit_instance = (os.getenv("RB_INSTANCE_ID") or "").strip() or None
        is_derived = os.getenv("NOVOSENSE_BRIDGE_PORT_SOURCE") == "derived"
        explicit = not is_derived and any(os.getenv(key) or os.getenv(key + suffix) for key in novosense_registry.PORT_KEYS)
        is_local = cls._is_local_host_name(roles.daemon_host) or (not profile and not roles.daemon_host)
        if not explicit and is_local:
            if explicit_instance:
                return cls.from_registry(instance_id=explicit_instance, timeout=timeout, log_to_ciw=log_to_ciw)
            if is_derived:
                raise LookupError("No explicit Virtuoso port or RB_INSTANCE_ID configured; refusing implicit fallback to derived port")

''' + fallback,
        "basic/bridge.py:from_env_registry",
    )
    applied.append("patch:basic/bridge.py:registry")
    screenshot_start = btext.index("    def screenshot(\n")
    screenshot_end = btext.index("\n    def ciw_print(", screenshot_start)
    new_screenshot_method = r'''    def screenshot(
        self,
        output: str | Path | None = None,
        *,
        target: str | int = "ciw",
        region: str = "window",
        max_dimension: int = 1600,
        timeout: int | None = None,
    ) -> VirtuosoResult:
        """Take a screenshot of a Virtuoso window or export a design offscreen."""
        import re as _re
        import secrets as _secrets
        from datetime import datetime
        from virtuoso_bridge.transport.remote_paths import (
            default_virtuoso_bridge_dir,
            resolve_client_id,
            resolve_remote_username,
        )

        valid_regions = ("auto", "entire_design", "visible_area", "window")
        if region not in valid_regions:
            return VirtuosoResult(
                status=ExecutionStatus.ERROR,
                errors=[f"Invalid screenshot region: {region!r} (expected one of {', '.join(valid_regions)})"],
            )
        cap = max(64, min(int(max_dimension), 4096))
        effective_timeout = timeout if timeout is not None else self._timeout

        if isinstance(target, str):
            invalid = reject_skill(target, kind="string")
            if invalid is not None:
                return invalid
        if target == "ciw":
            resolve_skill = 'w = hiGetCIWindow()'
        elif target == "current":
            resolve_skill = 'w = hiGetCurrentWindow()'
        elif isinstance(target, int) and not isinstance(target, bool):
            resolve_skill = (
                f'foreach(cand hiGetWindowList() '
                f'when(cand~>windowNum=={target} w=cand))'
            )
        else:
            escaped_view = _escape_skill_string(str(target))
            resolve_skill = (
                f'matches = nil '
                f'foreach(cand hiGetWindowList() '
                f'when(cand~>cellView && cand~>cellView~>viewName=="{escaped_view}" '
                f'matches = cons(cand matches))) '
                f'cur = hiGetCurrentWindow() '
                f'cond('
                f'(and(cur member(cur matches)) w = cur) '
                f'(length(matches)==1 w = car(matches)) '
                f'(length(matches)>1 '
                f'ambig = buildString(mapcar(lambda((m) sprintf(nil "#%L(%s/%s/%s)" '
                f'm~>windowNum m~>cellView~>libName m~>cellView~>cellName m~>cellView~>viewName)) '
                f'reverse(matches)) ", "))'
                f')'
            )

        username = resolve_remote_username(
            configured_user=self._tunnel._remote_user if self._tunnel else None,
            runner=self._tunnel._ssh_runner if self._tunnel else None,
        )
        client_id = resolve_client_id(getattr(self._tunnel, "_profile", None)) if self._tunnel else None
        screenshot_dir = default_virtuoso_bridge_dir(username, "screenshots", client_id)
        invalid = reject_skill(str(screenshot_dir), kind="string")
        if invalid is not None:
            return invalid
        if self._tunnel and self._tunnel._ssh_runner:
            self._tunnel._ssh_runner.run_command(f"mkdir -p {screenshot_dir}")
        else:
            Path(screenshot_dir).mkdir(parents=True, exist_ok=True)

        stamp = f"{datetime.now().strftime('%Y%m%d_%H%M%S')}_{_secrets.token_hex(4)}"
        label = str(target) if isinstance(target, int) else _re.sub(r"[^A-Za-z0-9_.-]+", "_", str(target))
        remote_path = f"{screenshot_dir}/{label}_{stamp}.png"
        escaped_path = _escape_skill_string(remote_path)

        export_entire = (
            f'car(errset(hiExportImage(?fileName "{escaped_path}" ?window w '
            f'?exportRegion \'entireDesign ?width {cap} ?height {cap} ?keepAspect t) nil))'
        )
        export_visible = (
            f'car(errset(hiExportImage(?fileName "{escaped_path}" ?window w '
            f'?exportRegion \'visibleArea ?width {cap} ?height {cap} ?keepAspect t) nil))'
        )
        save_canvas = (
            f'or('
            f'car(errset(hiWindowSaveImage(?target w ?path "{escaped_path}" ?format "png" '
            f'?toplevel nil ?centralWidget t ?grabFromScreen nil) nil)) '
            f'car(errset(hiWindowSaveImage(?target w ?path "{escaped_path}" ?format "png" '
            f'?toplevel nil) nil)))'
        )
        save_window = (
            f'or('
            f'car(errset(hiWindowSaveImage(?target w ?path "{escaped_path}" ?format "png" '
            f'?toplevel t ?grabFromScreen nil) nil)) '
            f'car(errset(hiWindowSaveImage(?target w ?path "{escaped_path}" ?format "png" '
            f'?toplevel t) nil)))'
        )

        if region == "entire_design":
            dispatch_skill = (
                f'cond('
                f'(not(isGraph) "error:unsupported_region") '
                f'(not(hasExport) "error:export_unavailable") '
                f'(not(hasBBox) "error:empty_design") '
                f'({export_entire} "ok:entire_design") '
                f'(t "error:export_failed"))'
            )
        elif region == "visible_area":
            dispatch_skill = (
                f'cond('
                f'(not(isGraph) "error:unsupported_region") '
                f'(not(hasExport) "error:export_unavailable") '
                f'({export_visible} "ok:visible_area") '
                f'(t "error:export_failed"))'
            )
        elif region == "window":
            dispatch_skill = (
                f'if({save_window} "ok:window" "error:window_save_failed")'
            )
        else:
            dispatch_skill = (
                f'if(isGraph '
                f'cond('
                f'(and(hasExport hasBBox {export_entire}) "ok:entire_design") '
                f'({save_canvas} "ok:window_canvas_degraded") '
                f'({save_window} "ok:window_degraded") '
                f'(t "error:capture_failed")) '
                f'if({save_window} "ok:window" "error:window_save_failed"))'
            )

        skill = (
            f'let((w matches cur ambig isGraph cv hasBBox hasExport) '
            f'{resolve_skill} '
            f'cond('
            f'(ambig strcat("error:ambiguous:" ambig)) '
            f'(not(w) "error:window not found") '
            f'(t '
            f'isGraph = and(getd(\'geIsGraphicalWindow) car(errset(geIsGraphicalWindow(w t) nil))) '
            f'cv = and(isGraph getd(\'geGetWindowCellView) car(errset(geGetWindowCellView(w) nil))) '
            f'hasBBox = and(cv cv~>bBox) '
            f'hasExport = and(getd(\'hiExportImage) t) '
            f'{dispatch_skill})))'
        )
        r = self.execute_skill(skill, timeout=effective_timeout)
        if r.status != ExecutionStatus.SUCCESS:
            return r
        out = (r.output or "").strip().strip('"')
        if out == "error:window not found":
            return VirtuosoResult(
                status=ExecutionStatus.ERROR,
                errors=[f"Window not found: {target}"],
                execution_time=r.execution_time,
            )
        if out.startswith("error:ambiguous:"):
            cands = out[len("error:ambiguous:"):]
            return VirtuosoResult(
                status=ExecutionStatus.ERROR,
                errors=[f"检测到多个 {target} 窗口，请指定整数窗口号 target：{cands}"],
                execution_time=r.execution_time,
            )
        if out.startswith("error:"):
            # Keep only protocol codes in SKILL. CIW %L escapes non-ASCII bytes.
            code = out.split(":", 2)[1]
            messages = {
                "unsupported_region": f'目标为非设计窗口，无法导出 {region}，请改用 region="window"。',
                "export_unavailable": '当前 Virtuoso 版本不支持 hiExportImage，请改用 region="window"。',
                "empty_design": '目标设计视图为空（无图形包围盒），请改用 region="window"。',
                "export_failed": f"hiExportImage 导出 {region} 失败。",
                "window_save_failed": "hiWindowSaveImage 截取窗口失败。",
                "capture_failed": "图形窗口离屏导出与窗口截图均失败。",
            }
            msg = messages.get(code, out)
            return VirtuosoResult(
                status=ExecutionStatus.ERROR,
                errors=[msg],
                execution_time=r.execution_time,
            )
        valid_modes = ("entire_design", "visible_area", "window", "window_canvas_degraded", "window_degraded")
        if not out.startswith("ok:") or out[3:] not in valid_modes:
            return VirtuosoResult(
                status=ExecutionStatus.ERROR,
                errors=[f"Unexpected screenshot result: {out or 'empty'}"],
                execution_time=r.execution_time,
            )

        capture_mode = out[3:]
        filename = f"{label}_{stamp}.png"
        if output is None:
            from virtuoso_bridge.runtime_paths import artifact_dir
            output_path = artifact_dir("screenshots") / filename
        else:
            output_path = Path(output)
            if output_path.is_dir():
                output_path = output_path / filename
        dl = self.download_file(remote_path, output_path, timeout=effective_timeout)
        if dl.status == ExecutionStatus.SUCCESS:
            meta = dict(dl.metadata or {})
            meta["capture_mode"] = capture_mode
            meta["degraded"] = capture_mode.endswith("_degraded")
            dl.metadata = meta
        return dl
'''
    btext = btext[:screenshot_start] + new_screenshot_method + btext[screenshot_end:]
    bridge_path.write_text(btext, encoding="utf-8")
    applied.append("patch:basic/bridge.py:screenshot_universal_export")
    patch_skill_ascii(pkg_root / "virtuoso_bridge")
    applied.append("patch:printable-ascii:sdk+cli+daemon3+daemon27")
    patch_skill_guard(pkg_root / "virtuoso_bridge")
    applied.append("patch:skill-guard:sdk+cli+requests+daemon3+daemon27")

    # 8. Guard open_gui_session() against nonexistent maestro views:
    #    Cadence deOpenCellView(..., "a") pops a blocking modal "Not Found"
    #    dialog that freezes CIW when lib/cell/maestro does not exist yet.
    #    Pre-create an empty saved maestro view via maeOpenSetup first.
    lifecycle_path = pkg_root / "virtuoso_bridge" / "virtuoso" / "maestro" / "lifecycle.py"
    ltext = lifecycle_path.read_text(encoding="utf-8")
    ltext = replace_once(
        ltext,
        '    logger.info("Opening GUI (editable): %s/%s/maestro", lib, cell)\n'
        '    r = client.execute_skill(\n'
        '        f\'deOpenCellView("{lib}" "{cell}" "maestro" "maestro" nil "a")\',\n'
        '        timeout=timeout)\n',
        '    # Ensure the maestro view exists before deOpenCellView so Cadence never\n'
        '    # pops a blocking modal "Not Found" dialog that locks CIW.\n'
        '    exists_r = client.execute_skill(\n'
        '        f\'if(ddGetObj("{lib}" "{cell}" "maestro") then "yes" else "no")\',\n'
        '        timeout=min(timeout, 30),\n'
        '    )\n'
        '    if (exists_r.output or "").strip().strip(\'"\') != "yes":\n'
        '        logger.info("Creating empty maestro view before GUI open: %s/%s/maestro", lib, cell)\n'
        '        seed_r = client.execute_skill(\n'
        '            f\'let((s) s = maeOpenSetup("{lib}" "{cell}" "maestro") \'\n'
        '            \'when(s maeSaveSetup(?session s) maeCloseSession(?session s ?forceClose t)) s)\',\n'
        '            timeout=min(timeout, 60),\n'
        '        )\n'
        '        seed_out = (seed_r.output or "").strip().strip(\'"\')\n'
        '        if seed_r.errors or not seed_out or seed_out == "nil":\n'
        '            raise RuntimeError(\n'
        '                f"Failed to create empty maestro view {lib}/{cell}/maestro: {seed_r.errors or seed_r.output}"\n'
        '            )\n'
        '    logger.info("Opening GUI (editable): %s/%s/maestro", lib, cell)\n'
        '    r = client.execute_skill(\n'
        '        f\'deOpenCellView("{lib}" "{cell}" "maestro" "maestro" nil "a")\',\n'
        '        timeout=timeout)\n',
        "maestro/lifecycle.py:open_gui_session_create_missing",
    )
    lifecycle_path.write_text(ltext, encoding="utf-8")
    applied.append("patch:maestro/lifecycle.py:open_gui_session_create_missing")

    # Disable direct Spectre simulation execution in virtuoso_bridge so all runs go
    # through novosense-sim's governed spectre_run tool.
    runner_path = pkg_root / "virtuoso_bridge" / "spectre" / "runner.py"
    rtext = runner_path.read_text(encoding="utf-8")
    disabled_msg = (
        "Direct Spectre execution via virtuoso_bridge is disabled in Novosense; "
        "use the DSH spectre_run tool instead "
        "(virtuoso_bridge.spectre.psf remains available for waveform parsing)."
    )
    rtext = replace_once(
        rtext,
        '    """Run Spectre as a local subprocess."""\n    params = params or {}',
        f'    """Run Spectre as a local subprocess."""\n    raise RuntimeError("{disabled_msg}")',
        "spectre/runner.py:disable_local",
    )
    rtext = replace_once(
        rtext,
        '    """Run Spectre on a remote host: upload netlist, run, download results."""\n    run_id = uuid.uuid4().hex[:8]',
        f'    """Run Spectre on a remote host: upload netlist, run, download results."""\n    raise RuntimeError("{disabled_msg}")',
        "spectre/runner.py:disable_remote",
    )
    rtext = replace_once(
        rtext,
        '    def __init__(\n'
        '        self,\n'
        '        simulator: "SpectreSimulator",\n'
        '        max_workers: int = DEFAULT_PARALLEL_WORKERS,\n'
        '    ) -> None:\n'
        '        self._simulator = simulator',
        '    def __init__(\n'
        '        self,\n'
        '        simulator: "SpectreSimulator",\n'
        '        max_workers: int = DEFAULT_PARALLEL_WORKERS,\n'
        '    ) -> None:\n'
        f'        raise RuntimeError("{disabled_msg}")',
        "spectre/runner.py:disable_pool",
    )
    rtext = replace_once(
        rtext,
        '        ssh_runner: SSHRunner | None = None,\n'
        '        profile: str | None = None,\n'
        '    ) -> None:\n'
        '        profile = resolve_profile(profile)',
        '        ssh_runner: SSHRunner | None = None,\n'
        '        profile: str | None = None,\n'
        '    ) -> None:\n'
        f'        raise RuntimeError("{disabled_msg}")',
        "spectre/runner.py:disable_simulator",
    )
    runner_path.write_text(rtext, encoding="utf-8")
    applied.append("patch:spectre/runner.py:disable_direct_spectre_execution")

    patch_psf(runner_path.parent)
    applied.append("patch:spectre/psf.py+parsers.py+parsers_fast.py:bounded_psf")

    return applied


def pack_wheel(pkg_root: Path, out_wheel: Path) -> tuple[int, str]:
    out_wheel.parent.mkdir(parents=True, exist_ok=True)
    metadata = "\n".join([
        "Metadata-Version: 2.1",
        "Name: virtuoso-bridge",
        f"Version: {WHEEL_VERSION}",
        "Summary: Lightweight Python bridge for Cadence Virtuoso SKILL execution and Spectre simulation (Novosense patched CDF engine)",
        "Requires-Python: >=3.9",
        "Requires-Dist: python-dotenv>=1.0",
        "Requires-Dist: pydantic>=2.0",
        "Requires-Dist: pyyaml>=6.0",
        "Requires-Dist: markdownify>=1.2",
        "",
    ]).encode("utf-8")
    wheel_meta = "\n".join([
        "Wheel-Version: 1.0",
        "Generator: novosense-offline-wheel-builder",
        "Root-Is-Purelib: true",
        "Tag: py3-none-any",
        "",
    ]).encode("utf-8")
    entry_points = "[console_scripts]\nvirtuoso-bridge = virtuoso_bridge.cli:main\n".encode("utf-8")

    records: list[tuple[str, str, int]] = []

    def add_bytes(zf: zipfile.ZipFile, arcname: str, data: bytes) -> None:
        info = zipfile.ZipInfo(arcname, date_time=(2026, 1, 1, 0, 0, 0))
        info.compress_type = zipfile.ZIP_DEFLATED
        info.external_attr = 0o644 << 16
        zf.writestr(info, data)
        digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode("ascii")
        records.append((arcname, f"sha256={digest}", len(data)))

    tmp_wheel = out_wheel.with_suffix(".whl.tmp")
    file_count = 0
    with zipfile.ZipFile(tmp_wheel, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for file_path in sorted((pkg_root / "virtuoso_bridge").rglob("*")):
            if not file_path.is_file():
                continue
            if "__pycache__" in file_path.parts or file_path.suffix in (".pyc", ".pyo"):
                continue
            arcname = file_path.relative_to(pkg_root).as_posix()
            add_bytes(zf, arcname, file_path.read_bytes())
            file_count += 1

        add_bytes(zf, f"{DIST_INFO}/METADATA", metadata)
        add_bytes(zf, f"{DIST_INFO}/WHEEL", wheel_meta)
        add_bytes(zf, f"{DIST_INFO}/entry_points.txt", entry_points)

        record_name = f"{DIST_INFO}/RECORD"
        record_lines = [f"{n},{h},{s}" for n, h, s in records]
        record_lines.append(f"{record_name},,")
        info = zipfile.ZipInfo(record_name, date_time=(2026, 1, 1, 0, 0, 0))
        info.compress_type = zipfile.ZIP_DEFLATED
        info.external_attr = 0o644 << 16
        zf.writestr(info, ("\n".join(record_lines) + "\n").encode("utf-8"))

    tmp_wheel.replace(out_wheel)
    return file_count, sha256_file(out_wheel)


def main() -> int:
    ap = argparse.ArgumentParser(description="Build offline patched virtuoso_bridge wheel")
    ap.add_argument(
        "--cache-src",
        type=Path,
        default=REPO_ROOT / ".runtime" / "cache" / "virtuoso-bridge-src",
        help="Offline cached upstream source snapshot directory",
    )
    ap.add_argument(
        "--host-src",
        type=Path,
        default=Path("/opt/virtuoso-bridge-lite/src"),
        help="Read-only host upstream source used only to seed --cache-src if missing",
    )
    ap.add_argument(
        "--output-dir",
        type=Path,
        required=True,
        help="Directory where the patched .whl will be written",
    )
    args = ap.parse_args()

    src_root = seed_upstream_snapshot(args.cache_src, args.host_src)
    with tempfile.TemporaryDirectory(prefix="vb-stage-") as stage_str:
        stage = Path(stage_str)
        shutil.copytree(src_root / "src" / "virtuoso_bridge", stage / "virtuoso_bridge")
        patches = apply_patches(stage)
        out_wheel = args.output_dir / WHEEL_NAME
        file_count, wheel_sha = pack_wheel(stage, out_wheel)

    print(
        json.dumps(
            {
                "ok": True,
                "wheel": str(out_wheel),
                "version": WHEEL_VERSION,
                "fileCount": file_count,
                "sha256": wheel_sha,
                "patches": patches,
            },
            ensure_ascii=False,
            indent=2,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
