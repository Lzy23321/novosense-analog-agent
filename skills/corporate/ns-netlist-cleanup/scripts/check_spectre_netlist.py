#!/usr/bin/env python3
"""Check curated Spectre netlists for residual generated-artifact issues.

Read-only checker compatible with Python 3.6+ (including Rocky Linux 8 default
python3 and python3.11+). It does not rewrite, split, rename, or modify files.
"""

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Dict, List, NamedTuple, Optional, Set, Tuple


DEFAULT_MOS_KEEP = ("l", "w", "nf", "fingers", "m", "multi")

ELEMENT_RE = re.compile(r"^(\s*)(\S+)\s*\(([^)]*)\)\s+(\S+)(.*)$")
SUBCKT_RE = re.compile(r"^\s*subckt\s+(\S+)\b", re.IGNORECASE)
ENDS_RE = re.compile(r"^\s*ends\b(?:\s+(\S+))?", re.IGNORECASE)
PARAM_RE = re.compile(r'([A-Za-z_]\w*)\s*=\s*("[^"]*"|\S+)')

RUN_DIRECTIVE_RE = re.compile(
    r"^\s*(?:ac|dc|tran|noise|pnoise|pss|stb|sp|hb|envlp|montecarlo|"
    r"save|probe|assert|checklimit|options|simulatorOptions)\b",
    re.IGNORECASE,
)
MODEL_DIRECTIVE_RE = re.compile(r"^\s*(?:include|library|section|endlibrary)\b", re.IGNORECASE)
PARAM_DIRECTIVE_RE = re.compile(r"^\s*(?:parameters|paramset)\b", re.IGNORECASE)

RANDOM_NODE_PATTERNS = (
    re.compile(r"^net\d+$", re.IGNORECASE),
    re.compile(r"^_net\d*$", re.IGNORECASE),
    re.compile(r"^[1-9]\d*$"),
    re.compile(r"^N_.+", re.IGNORECASE),
    re.compile(r"^c_\d+_[np]$", re.IGNORECASE),
    re.compile(r"^mesh_\d+$", re.IGNORECASE),
    re.compile(r"^noxref", re.IGNORECASE),
)

GENERIC_INSTANCE_RE = re.compile(r"^[MRCVIX]\d+(?:\\?<\d+\\?>)?$", re.IGNORECASE)


class Issue(NamedTuple):
    severity: str
    category: str
    path: str
    line: int
    subject: str
    message: str


def logical_lines(text: str) -> List[Tuple[int, str]]:
    lines: List[Tuple[int, str]] = []
    buf = ""
    start_line = 0
    for lineno, raw in enumerate(text.splitlines(), start=1):
        line = raw.rstrip()
        if not buf and not line.strip():
            lines.append((lineno, ""))
            continue
        if line.rstrip().endswith("\\") and not line.rstrip().endswith("\\\\"):
            if not buf:
                start_line = lineno
            buf += line.rstrip()[:-1].rstrip() + " "
            continue
        if buf:
            line = buf + line.lstrip()
            lineno = start_line
            buf = ""
            start_line = 0
        lines.append((lineno, line))
    if buf:
        lines.append((start_line, buf.rstrip()))
    return lines


def split_comment(line: str) -> str:
    if "//" not in line:
        return line
    return line.split("//", 1)[0].rstrip()


def is_mos_model(model: str, inst: str) -> bool:
    ml = model.lower()
    il = inst.lower()
    return (
        il.startswith("m")
        or ml.endswith("_mac")
        or "nch" in ml
        or "pch" in ml
        or "nmos" in ml
        or "pmos" in ml
        or "nfet" in ml
        or "pfet" in ml
    )


def line_issue(
    severity: str,
    category: str,
    path: Path,
    line: int,
    subject: str,
    message: str,
) -> Issue:
    return Issue(severity, category, str(path), line, subject, message)


def check_file(path: Path, mode: str, keep: Set[str]) -> List[Issue]:
    issues: List[Issue] = []
    subckt_depth = 0
    saw_subckt = False
    saw_run_directive = False
    saw_top_level_element = False

    text = path.read_text(encoding="utf-8", errors="replace")
    for lineno, raw_line in logical_lines(text):
        line = split_comment(raw_line).strip()
        if not line or line.startswith(("*", "//")):
            continue

        if SUBCKT_RE.match(line):
            saw_subckt = True
            subckt_depth += 1
            continue
        if ENDS_RE.match(line):
            if subckt_depth == 0:
                issues.append(
                    line_issue(
                        "error",
                        "structure",
                        path,
                        lineno,
                        "ends",
                        "`ends` without matching `subckt`.",
                    )
                )
            else:
                subckt_depth -= 1
            continue

        if RUN_DIRECTIVE_RE.match(line):
            saw_run_directive = True
            if mode == "dut":
                issues.append(
                    line_issue(
                        "warn",
                        "dut-boundary",
                        path,
                        lineno,
                        line.split()[0],
                        "DUT files should not own analyses, saves, probes, or simulator options.",
                    )
                )
            continue

        if mode == "dut" and MODEL_DIRECTIVE_RE.match(line):
            issues.append(
                line_issue(
                    "warn",
                    "dut-boundary",
                    path,
                    lineno,
                    line.split()[0],
                    "Model includes usually belong in run decks rather than reusable DUT files.",
                )
            )
            continue

        if mode == "dut" and subckt_depth == 0 and PARAM_DIRECTIVE_RE.match(line):
            issues.append(
                line_issue(
                    "warn",
                    "dut-boundary",
                    path,
                    lineno,
                    line.split()[0],
                    "Top-level parameters usually belong in run decks or testbenches.",
                )
            )
            continue

        match = ELEMENT_RE.match(line)
        if not match:
            continue

        _indent, inst, pins, model, tail = match.groups()
        if subckt_depth == 0:
            saw_top_level_element = True
            if mode == "dut":
                issues.append(
                    line_issue(
                        "warn",
                        "dut-boundary",
                        path,
                        lineno,
                        inst,
                        "Top-level elements in DUT files usually indicate testbench content.",
                    )
                )

        if GENERIC_INSTANCE_RE.match(inst):
            issues.append(
                line_issue(
                    "info",
                    "generic-instance",
                    path,
                    lineno,
                    inst,
                    "Generic tool instance name; rename when circuit function is known.",
                )
            )

        for pin in pins.split():
            clean = pin.replace("\\<", "<").replace("\\>", ">")
            if any(pattern.match(clean) for pattern in RANDOM_NODE_PATTERNS):
                issues.append(
                    line_issue(
                        "info",
                        "random-node",
                        path,
                        lineno,
                        pin,
                        "Random-looking node name; rename when semantic meaning is known.",
                    )
                )

        if is_mos_model(model, inst):
            extras = sorted({key for key, _value in PARAM_RE.findall(tail) if key.lower() not in keep})
            if extras:
                issues.append(
                    line_issue(
                        "warn",
                        "mos-tail-params",
                        path,
                        lineno,
                        inst,
                        "MOS has parameters outside the clean geometry keep-list: "
                        + ", ".join(extras),
                    )
                )

    if subckt_depth:
        issues.append(
            line_issue(
                "error",
                "structure",
                path,
                0,
                "subckt",
                "File ended before all subckt definitions were closed.",
            )
        )

    if mode == "any" and saw_subckt and (saw_run_directive or saw_top_level_element):
        issues.append(
            line_issue(
                "info",
                "monolithic-deck",
                path,
                0,
                "file",
                "File mixes subckt definitions with run/testbench content; consider splitting.",
            )
        )

    return issues


def parse_args(argv: List[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", nargs="+", type=Path, help="Curated Spectre netlist(s) to check")
    parser.add_argument(
        "--mode",
        choices=("any", "dut", "tb", "run"),
        default="any",
        help="Expected role of the checked file",
    )
    parser.add_argument(
        "--mos-keep",
        default=",".join(DEFAULT_MOS_KEEP),
        help="Comma-separated MOS parameter keep-list",
    )
    parser.add_argument("--format", choices=("text", "json"), default="text")
    parser.add_argument("--fail-on-issues", action="store_true")
    return parser.parse_args(argv)


def print_text(issues: List[Issue]) -> None:
    if not issues:
        print("no checker issues found")
        return
    for issue in issues:
        location = "{}:{}".format(issue.path, issue.line) if issue.line else issue.path
        print("{}: {}: {}: {}: {}".format(issue.severity, issue.category, location, issue.subject, issue.message))


def main(argv: Optional[List[str]] = None) -> int:
    args = parse_args(argv if argv is not None else sys.argv[1:])
    keep = {item.strip().lower() for item in args.mos_keep.split(",") if item.strip()}

    issues: List[Issue] = []
    for path in args.input:
        if not path.exists():
            issues.append(
                line_issue("error", "input", path, 0, str(path), "Input file does not exist.")
            )
            continue
        issues.extend(check_file(path, args.mode, keep))

    if args.format == "json":
        payload: List[Dict[str, object]] = [issue._asdict() for issue in issues]
        print(json.dumps(payload, indent=2))
    else:
        print_text(issues)

    if args.fail_on_issues and issues:
        return 2
    if any(issue.severity == "error" for issue in issues):
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
