"""Novosense shared PDK-agnostic CDF parameter engine adapter for virtuoso_bridge."""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from pathlib import Path
import re
from typing import Any, TYPE_CHECKING

from virtuoso_bridge.virtuoso.ops import escape_skill_string

if TYPE_CHECKING:
    from virtuoso_bridge import VirtuosoClient

_ENGINE_IL_PATH = Path(__file__).resolve().parent / "resources" / "novosense_cdf_engine.il"

_SPICE_SCALE: dict[str, float] = {
    "f": 1e-15,
    "p": 1e-12,
    "n": 1e-9,
    "u": 1e-6,
    "m": 1e-3,
    "k": 1e3,
    "meg": 1e6,
    "g": 1e9,
    "t": 1e12,
}

_SPICE_NUM_RE = re.compile(
    r"^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*(meg|[fpnumkgt])?(?:[a-zA-Z\u03a9]*)?$",
    re.IGNORECASE,
)


def engine_il_path() -> Path:
    """Absolute path to the packaged shared novosense_cdf_engine.il."""
    if not _ENGINE_IL_PATH.is_file():
        raise FileNotFoundError(f"Packaged CDF engine SKILL file not found: {_ENGINE_IL_PATH}")
    return _ENGINE_IL_PATH


def ensure_engine_loaded_skill() -> str:
    """SKILL prologue that loads novosense_cdf_engine.il on demand (zero extra roundtrip)."""
    path_str = escape_skill_string(str(engine_il_path()))
    return f'unless(isCallable(\'nsCdfApplyOrdered) load("{path_str}"))'


def parse_spice_number(raw: str) -> float | None:
    s = raw.strip()
    if not s:
        return None
    m = _SPICE_NUM_RE.match(s)
    if not m:
        return None
    try:
        base = float(m.group(1))
    except ValueError:
        return None
    suffix = (m.group(2) or "").lower()
    if not suffix:
        return base
    scale = _SPICE_SCALE.get(suffix)
    return None if scale is None else base * scale


def normalize_ordered_params(
    params: Mapping[str, Any] | Iterable[tuple[str, Any]],
) -> list[tuple[str, str]]:
    """Preserve exact caller ordering while converting scalar values to strings."""
    items = params.items() if isinstance(params, Mapping) else params
    ordered: list[tuple[str, str]] = []
    for key, val in items:
        k = str(key).strip()
        if not k:
            raise ValueError("CDF parameter name must be a non-empty string")
        if isinstance(val, bool):
            v = "t" if val else "nil"
        else:
            v = str(val)
        ordered.append((k, v))
    return ordered


def _skill_ordered_pairs_expr(ordered_params: list[tuple[str, str]]) -> str:
    if not ordered_params:
        return "nil"
    parts = [
        f'list("{escape_skill_string(k)}" "{escape_skill_string(v)}")'
        for k, v in ordered_params
    ]
    return "list(" + " ".join(parts) + ")"


class CdfParamUpdateResult(dict[str, str]):
    """Backward-compatible dict of applied readback values with full CDF verification metadata."""

    def __init__(
        self,
        readback: Mapping[str, str],
        *,
        status: str,
        applied_order: list[str],
        before: dict[str, str],
        after: dict[str, str],
        changed: dict[str, tuple[str, str]],
        clamped: list[dict[str, Any]],
        valid_params: list[tuple[str, str]],
    ) -> None:
        super().__init__(readback)
        self.status = status
        self.applied_order = applied_order
        self.before = before
        self.after = after
        self.changed = changed
        self.clamped = clamped
        self.valid_params = valid_params


def parse_cdf_result_string(raw: str) -> dict[str, Any]:
    """Parse the TSV output produced by nsCdfFormatResultString()."""
    text = raw.strip()
    if len(text) >= 2 and text[0] == '"' and text[-1] == '"':
        # Decode SKILL quoted string escapes (\n, \t, \", \\).
        text = (
            text[1:-1]
            .replace("\\n", "\n")
            .replace("\\t", "\t")
            .replace('\\"', '"')
            .replace("\\\\", "\\")
        )

    parsed: dict[str, Any] = {
        "ok": False,
        "status": "failed",
        "stage": "",
        "param": "",
        "error": "",
        "unknown": [],
        "valid_params": [],
        "before": {},
        "after": {},
        "changed": {},
    }
    saw_header = False
    for line in text.splitlines():
        if not line:
            continue
        fields = line.split("\t")
        tag = fields[0]
        if tag == "OK" and len(fields) >= 2:
            parsed["ok"] = fields[1] == "1"
            saw_header = True
        elif tag == "STATUS" and len(fields) >= 2:
            parsed["status"] = fields[1]
        elif tag == "STAGE" and len(fields) >= 2:
            parsed["stage"] = fields[1]
        elif tag == "PARAM" and len(fields) >= 2:
            parsed["param"] = fields[1]
        elif tag == "ERROR" and len(fields) >= 2:
            parsed["error"] = fields[1]
        elif tag == "UNKNOWN" and len(fields) >= 2:
            parsed["unknown"].append(fields[1])
        elif tag == "VALID" and len(fields) >= 3:
            parsed["valid_params"].append((fields[1], fields[2]))
        elif tag == "BEFORE" and len(fields) >= 4:
            parsed["before"][fields[1]] = fields[3]
        elif tag == "AFTER" and len(fields) >= 4:
            parsed["after"][fields[1]] = fields[3]
        elif tag == "CHANGED" and len(fields) >= 4:
            parsed["changed"][fields[1]] = (fields[2], fields[3])

    if not saw_header:
        parsed["error"] = f"Unexpected CDF engine output: {raw[:300]}"
    return parsed


def detect_clamped_params(
    ordered_params: list[tuple[str, str]],
    after: Mapping[str, str],
) -> list[dict[str, Any]]:
    clamped: list[dict[str, Any]] = []
    # Deduplicate by final requested value per parameter.
    final_requested: dict[str, str] = {}
    for k, v in ordered_params:
        final_requested[k] = v
    for param, req_raw in final_requested.items():
        act_raw = after.get(param)
        if act_raw is None or act_raw == "":
            continue
        req_num = parse_spice_number(req_raw)
        act_num = parse_spice_number(act_raw)
        if req_num is not None and act_num is not None:
            denom = max(abs(req_num), abs(act_num), 1e-18)
            if abs(req_num - act_num) / denom > 1e-4 and abs(req_num - act_num) > 1e-18:
                clamped.append({
                    "param": param,
                    "requested": req_raw,
                    "actual": act_raw,
                    "numeric_clamped": True,
                })
        elif req_raw.strip() != act_raw.strip():
            clamped.append({
                "param": param,
                "requested": req_raw,
                "actual": act_raw,
                "numeric_clamped": False,
            })
    return clamped


def apply_cdf_params_on_cellview(
    client: VirtuosoClient,
    lib: str,
    cell: str,
    inst_name: str,
    params: Mapping[str, Any] | Iterable[tuple[str, Any]],
    *,
    view: str = "schematic",
    do_check_save: bool = True,
    timeout: int = 30,
) -> CdfParamUpdateResult:
    """Apply ordered CDF parameters on a schematic instance using the shared engine."""
    ordered = normalize_ordered_params(params)
    if not ordered:
        return CdfParamUpdateResult(
            {},
            status="verified",
            applied_order=[],
            before={},
            after={},
            changed={},
            clamped=[],
            valid_params=[],
        )

    pairs_expr = _skill_ordered_pairs_expr(ordered)
    skill = (
        f"progn({ensure_engine_loaded_skill()} "
        f'nsCdfApplyOnCellView("{escape_skill_string(lib)}" '
        f'"{escape_skill_string(cell)}" '
        f'"{escape_skill_string(view)}" '
        f'"{escape_skill_string(inst_name)}" '
        f"{pairs_expr} "
        f'{"t" if do_check_save else "nil"}))'
    )
    res = client.execute_skill(skill, timeout=timeout)
    if res.errors:
        raise RuntimeError(f"CDF engine SKILL error on {lib}/{cell}:{inst_name}: {res.errors[0]}")

    parsed = parse_cdf_result_string(res.output or "")
    if not parsed["ok"]:
        status = parsed["status"]
        valid_preview = ", ".join(f"{n}({t})" for n, t in parsed["valid_params"][:25])
        if len(parsed["valid_params"]) > 25:
            valid_preview += f", ... ({len(parsed['valid_params'])} total)"
        if status == "unknown_param":
            raise ValueError(
                f"{parsed['error']}. Valid CDF parameters: [{valid_preview}]"
            )
        if status == "type_error":
            raise ValueError(parsed["error"])
        raise RuntimeError(
            f"CDF update failed [{status}] at stage '{parsed['stage']}'"
            + (f" param '{parsed['param']}'" if parsed["param"] else "")
            + f" on {lib}/{cell}:{inst_name}: {parsed['error']}"
        )

    after: dict[str, str] = parsed["after"]
    before: dict[str, str] = parsed["before"]
    changed: dict[str, tuple[str, str]] = parsed["changed"]
    clamped = detect_clamped_params(ordered, after)

    readback = {k: after.get(k, v) for k, v in ordered}
    if clamped:
        outcome = "clamped"
    elif all(
        (parse_spice_number(v) is not None and parse_spice_number(after.get(k, "")) is not None)
        or after.get(k, "").strip() == v.strip()
        for k, v in ordered
    ):
        outcome = "verified"
    else:
        outcome = "unverified"

    return CdfParamUpdateResult(
        readback,
        status=outcome,
        applied_order=[k for k, _ in ordered],
        before=before,
        after=after,
        changed=changed,
        clamped=clamped,
        valid_params=parsed["valid_params"],
    )


def build_editor_cdf_skill(
    inst_name: str,
    params: Mapping[str, Any] | Iterable[tuple[str, Any]],
) -> str:
    """Build SKILL expression that applies ordered CDF parameters on already-open `cv`."""
    ordered = normalize_ordered_params(params)
    if not ordered:
        return "t"
    pairs_expr = _skill_ordered_pairs_expr(ordered)
    inst_q = escape_skill_string(inst_name)
    return (
        f"let((rbInst rbCdfRes) "
        f"{ensure_engine_loaded_skill()} "
        f'rbInst = car(setof(x cv~>instances x~>name == "{inst_q}")) '
        f'unless(rbInst error("instance not found for CDF parameters: {inst_q}")) '
        f"rbCdfRes = nsCdfApplyOrdered(rbInst {pairs_expr}) "
        f'unless(rbCdfRes->ok error(sprintf(nil "CDF update failed [%s/%s/%s]: %s" '
        f'rbCdfRes->status rbCdfRes->stage rbCdfRes->param rbCdfRes->error))) '
        f"rbInst)"
    )
