"""Read Maestro configuration and ASI netlisting candidates without running ADE."""
from __future__ import annotations

import re
import sys
from typing import Any

from virtuoso_bridge.virtuoso.ops import q
from virtuoso_bridge.virtuoso.skill_output import is_single_complete_skill_list, parse_sexpr


def _pairs(rows):
    if rows is None:
        return {}
    if not isinstance(rows, list) or not all(
        isinstance(row, list) and len(row) == 2 and isinstance(row[0], str) for row in rows
    ):
        raise ValueError("Invalid Maestro field list")
    return dict(rows)


def inspect_analysis(client, test: str, analysis: str, *, session: str = "",
                     timeout: float = 5.0) -> dict[str, Any]:
    """Return MAE values, ASI field choices, simulator candidates and separate options.

    Candidate membership is significant even with a nil formatted value. These
    are not the final netlist or a measure of the number of simulation points.
    """
    from virtuoso_bridge.virtuoso.maestro.writer import _q

    target = f" ?session {q(session)}" if session else ""
    # String keys avoid SKILL printing e.g. (log (...)) as log((...)).
    # Read everything in one local scope, never evaluating the writer's options.
    expr = f"""let((nsTestSession nsAnalysis)
      nsTestSession = maeGetTestSession({q(test)}{target})
      nsAnalysis = asiGetAnalysis(nsTestSession stringToSymbol({q(analysis)}))
      when(nsAnalysis
        list(getVersion(t) asiGetSimName(nsTestSession)
          symbolToString(asiGetAnalysisName(nsAnalysis))
          maeGetEnabledAnalysis({q(test)}{target})
          maeGetAnalysis({q(test)} {q(analysis)} ?includeEmpty t{target})
          foreach(mapcar nsField asiGetAnalysisSimFieldList(nsTestSession nsAnalysis)
            list(symbolToString(asiGetName(nsField)) car(errset(asiGetFormattedVal(nsField)))))
          foreach(mapcar nsField asiGetAnalysisOptionList(nsAnalysis)
            list(symbolToString(asiGetName(nsField)) car(errset(asiGetFormattedVal(nsField)))))
          foreach(mapcar nsField asiGetAnalysisFieldList(nsAnalysis)
            list(symbolToString(asiGetName(nsField))
              car(errset(asiGetAnalysisFieldChoices(nsAnalysis asiGetName(nsField)))))))))"""
    raw = _q(client, expr, timeout=timeout, retry_connect=False)
    if not is_single_complete_skill_list(raw):
        raise ValueError("Incomplete Maestro analysis response")
    version, simulator, name, enabled, config, fields, options, choices = parse_sexpr(raw)
    if name != analysis or not config or not choices or (enabled is not None and not isinstance(enabled, list)):
        raise ValueError("Missing or inconsistent Maestro analysis")
    return dict(ic_version=version.strip(), simulator=simulator, analysis=name, enabled=name in (enabled or []),
                configured=_pairs(config), sim_fields=_pairs(fields), options=_pairs(options),
                field_choices=_pairs(choices))


def _labels(keys):
    # Only schema identifiers, never raw arguments, paths, values or errors.
    names = [key for key in keys if re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,39}", key)][:4]
    label = ", ".join(names) or "部分字段"
    return label if len(names) == len(keys) else f"{label}（共 {len(keys)} 项）"


def _notice(state, requested):
    if not state["enabled"]:
        return "当前启用列表中未见该分析"
    # Compare like-for-like MAE text only. A nil formatted value still counts
    # as an ASI candidate. Selectors and list aliases need no same-name field.
    config, choices = state["configured"], state["field_choices"]
    candidates = state["sim_fields"].keys() | state["options"].keys()
    aliases = {item for key in candidates if isinstance(config.get(key), list)
               for item in config[key] if isinstance(item, str)}
    changed, missing = [], []
    for key, value in requested.items():
        if (not isinstance(value, str) or not value.strip() or value in aliases
                or not isinstance(config.get(key), str) or key not in choices and key not in candidates):
            continue
        if config[key] != value:
            changed.append(key)
        elif key in choices and not choices[key] and key not in candidates:
            missing.append(key)
    notes = []
    if changed:
        notes.append(f"{_labels(changed)} 的配置回读文本与本次输入不同")
    if missing:
        notes.append(f"本次设置的 {_labels(missing)} 已在配置中，当前 ASI 候选中未见同名字段")
    return "，".join(notes)


def notify_analysis(client, test, analysis, options, session):
    """Best effort after confirmed success. A failure here must never imply a failed write."""
    query = "Explorer Choosing Analyses"
    try:
        if not is_single_complete_skill_list(options):
            return
        requested = _pairs(parse_sexpr(options))
        if not requested:
            return
        state = inspect_analysis(client, test, analysis, session=session, timeout=2.0)
        note = _notice(state, requested)
        if not note:
            return
        for name in (state["analysis"], state["simulator"]):
            if isinstance(name, str) and re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,31}", name):
                query += " " + name
    except Exception:
        note = "写入返回 t，未能核对当前 ASI 候选"
    try:
        print(f"[Maestro] {note}。查配置用 client.maestro.inspect_analysis(test, analysis, session=session)，"
              f'查对应版本文档用 eda_api(product="virtuoso", action="search", instance_id=instance_id, '
              f'query="{query}")。', file=sys.stderr)
    except Exception:
        # A closed pipe or a failing stderr hook cannot invalidate a write.
        return
