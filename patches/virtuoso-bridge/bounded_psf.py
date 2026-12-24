"""Single-pass PSF ASCII reader for the offline bridge.

Only the explicitly selected iterator may scan arbitrarily large files. The
compatibility APIs share a budget across a complete directory/sweep call.
"""

from __future__ import annotations

import math
import os
import re
import stat
from contextvars import ContextVar
from functools import wraps
from pathlib import Path
from typing import Iterator

MAX_BYTES = 32 << 20
MAX_CELLS = 2_000_000
MAX_LINE = 64 << 10
MAX_HEADER = 4 << 20
MAX_HEADER_LINES = 100_000
MAX_KEYS = 64
MAX_LABELS = 200_000
MAX_LABEL_BYTES = 16 << 20


class PsfLimitError(ValueError):
    """Materializing the result or reading its metadata would be unsafe."""


def _limit(kind, actual, ceiling):
    if actual > ceiling:
        raise PsfLimitError(
            f"PSF {kind} limit exceeded ({actual} > {ceiling}). "
            "For large sweeps use iter_psf_ascii(path, ['out'], start=..., stop=...) "
            "or reduce saved signals/time range."
        )


def _open_psf(path):
    # Check the actual descriptor in _lines. Opening a FIFO must not block first.
    return open(path, "rb", opener=lambda name, flags: os.open(name, flags | os.O_NONBLOCK))


class _Budget:
    def __init__(self):
        self.size = self.cells = self.labels = self.label_bytes = 0

    def reserve(self, count):
        self.cells += count
        _limit("expanded cells", self.cells, MAX_CELLS)

    def label(self, key):
        # STRUCT expansion and directory prefixes can repeat long names.
        self.labels += 1
        self.label_bytes += len(key.encode())
        _limit("labels", self.labels, MAX_LABELS)
        _limit("label bytes", self.label_bytes, MAX_LABEL_BYTES)
        return key


_directory = ContextVar("psf_directory_budget", default=None)


def directory_budget(fn):
    @wraps(fn)
    def call(*args, **kwargs):
        token = _directory.set(_directory.get() or _Budget())
        try:
            return fn(*args, **kwargs)
        finally:
            _directory.reset(token)
    return call


def sorted_paths(paths):
    result = []
    for path in paths:
        _limit("directory candidates", len(result) + 1, 50_000)
        result.append(path)
    return sorted(result)


def _lines(fp, budget):
    info = os.fstat(fp.fileno())
    if not stat.S_ISREG(info.st_mode):
        raise ValueError("PSF must be a regular file")
    if budget:
        budget.size += info.st_size
        _limit("bytes", budget.size, MAX_BYTES)
        remaining = info.st_size
    header_size = 0
    while raw := fp.readline(MAX_LINE + 1):
        _limit("line bytes", len(raw), MAX_LINE)
        if budget:
            remaining -= len(raw)
            if remaining < 0:  # Files can grow after fstat.
                budget.size -= remaining
                remaining = 0
                _limit("bytes", budget.size, MAX_BYTES)
        if header_size is not None:
            header_size += len(raw)
            _limit("header bytes", header_size, MAX_HEADER)
            if raw.strip() in (b"VALUE", b"END"):
                header_size = None
        yield raw.decode("utf-8", errors="replace").strip()


def _header(lines):
    preamble, sections = [], {}
    for line in lines:
        _limit("header lines", len(preamble) + 1, MAX_HEADER_LINES)
        if line in ("HEADER", "TYPE", "SWEEP", "TRACE", "VALUE", "END"):
            sections[line] = len(preamble)
        preamble.append(line)
        if line in ("VALUE", "END"):
            break
    return preamble, sections


_QUOTED = re.compile(r'^"((?:[^"\\]|\\.)+)"')
_GROUP = re.compile(r'^"([^"]+)"\s+GROUP\s+(\d+)')


def _declarations(lines):
    # Property names inside PROP(...) are not traces or additional axes.
    depth = 0
    for line in lines:
        if depth:
            outside = re.sub(r'"(?:[^"\\]|\\.)*"', '', line)
            depth += outside.count("(") - outside.count(")")
            if depth < 0:
                raise ValueError("Unbalanced PSF property list")
            continue
        if line.endswith("PROP("):
            depth = 1
        if line.startswith('"'):
            yield line
    if depth:
        raise ValueError("Unterminated PSF property list")


def _layout(header, sections):
    begin = sections["SWEEP"] + 1
    trace = sections.get("TRACE", sections["VALUE"])
    axes = [m[1] for line in _declarations(header[begin:trace]) if (m := _QUOTED.match(line))]
    if len(axes) != 1:
        raise ValueError("Expected exactly one PSF sweep axis")
    axis = axes[0]
    names, aliases = {}, {}
    group = None
    for line in _declarations(header[trace + 1:sections["VALUE"]]):
        if marker := _GROUP.match(line):
            if marker[2] != "1" or group is not None or marker[1] in aliases:
                raise ValueError("Ambiguous PSF GROUP, expected one signal per GROUP")
            group = marker[1]
        elif match := _QUOTED.match(line):
            name = match[1]
            if name in names or name == axis:
                raise ValueError(f"Ambiguous PSF trace {name!r}")
            names[name] = None
            if group is not None:
                aliases[group] = name
                group = None
    if group is not None or axis in aliases or aliases.keys() & names.keys():
        raise ValueError("Incomplete or ambiguous PSF GROUP")
    return axis, names, aliases


def _number(token):
    if token.startswith('"'):  # optional type before the numeric token
        token = token[1:].partition('"')[2].strip()
    if token.startswith("(") and token.endswith(")"):
        real, imag = token[1:-1].split()
        return complex(float(real), float(imag))
    return float(token)


def _rows(lines, axis, names, aliases, start=None, stop=None, expected=None):
    # A snapshot is final only at the *next* axis marker or END. Even outside
    # the window keep updating state and consume the tail to detect truncation.
    state = dict.fromkeys(names, math.nan)
    point = None
    include = False
    count = 0
    for line in lines:
        if not line:
            continue
        if line == "END":
            if not count:
                raise ValueError("Empty PSF sweep")
            if expected is not None and count != expected:
                raise ValueError(f"PSF sweep points mismatch: expected {expected}, got {count}")
            if include:
                yield {axis: point, **state}
            return
        # The common path avoids a regex traversal for every unselected value.
        end = line.find('"', 1)
        if line[0] != '"' or end < 2:
            raise ValueError(f"Malformed PSF VALUE at point {count}")
        if line[end - 1] == "\\":
            match = _QUOTED.match(line)
            if not match:
                raise ValueError(f"Unterminated PSF key at point {count}")
            end = match.end() - 1
        key = line[1:end]
        name = aliases.get(key, key)
        if not count and key != axis:
            raise ValueError(f"PSF value for {key!r} before first sweep point")
        if key != axis and name not in state:
            continue
        try:
            value = _number(line[end + 1:].strip())
        except ValueError as exc:
            raise ValueError(f"Invalid PSF value for {key!r} at point {count}") from exc
        if key == axis:
            if isinstance(value, complex) or not math.isfinite(value):
                raise ValueError("PSF sweep axis must be finite and real")
            if include:
                yield {axis: point, **state}
            point = value
            include = (start is None or point >= start) and (stop is None or point <= stop)
            count += 1
        else:
            state[name] = value
    raise ValueError("Truncated PSF VALUE: missing END")


def _expected(header):
    count = header.get("PSF sweep points", "")
    return int(count) if count.isdecimal() else None


def iter_psf_ascii(path: Path, keys: list[str] | tuple[str, ...], *,
                   start: float | None = None, stop: float | None = None
                   ) -> Iterator[dict[str, float | complex]]:
    """Yield independent full-resolution rows, including the actual sweep key.

    Select exact TRACE names. Bounds are inclusive in native axis units.
    Exhaust the iterator before publishing results; an incomplete file raises
    even if its final records lie outside the window.
    """
    from .parsers import _parse_psf_ascii_header

    if not isinstance(keys, (list, tuple)) or not keys or len(keys) > MAX_KEYS:
        raise ValueError(f"Select 1..{MAX_KEYS} exact PSF trace keys")
    if any(not isinstance(k, str) or not k or len(k) > MAX_LINE for k in keys) or len(set(keys)) != len(keys):
        raise ValueError("Expected distinct nonempty PSF trace keys")
    for bound in (start, stop):
        if bound is not None and (type(bound) not in (int, float) or not math.isfinite(bound)):
            raise ValueError("PSF window bounds must be finite real numbers")
    if start is not None and stop is not None and start > stop:
        raise ValueError("PSF window requires start <= stop")
    with _open_psf(path) as fp:
        lines = _lines(fp, None)
        header, sections = _header(lines)
        if not {"SWEEP", "TRACE", "VALUE"} <= sections.keys():
            raise ValueError("Expected swept PSF ASCII with TRACE and VALUE")
        axis, traces, aliases = _layout(header, sections)
        for name in keys:
            if name not in traces:
                raise ValueError(f"PSF lacks required raw key: {name}")
        expected = _expected(_parse_psf_ascii_header("\n".join(header)))
        yield from _rows(lines, axis, keys, aliases, start, stop, expected)


def collect_sweep(header, sections, lines, budget, want=None, expected=None):
    axis, names, aliases = _layout(header, sections)
    if want is not None:
        names = {key for key in want if key in names}
    data = {budget.label(name): [] for name in (axis, *names)}
    for row in _rows(lines, axis, names, aliases, expected=expected):
        budget.reserve(len(data))
        for key, value in row.items():
            data[key].append(value)
    return data


def materialize(path, *, fast=False, want=None):
    from .parsers import _parse_psf_ascii_header, _parse_psf_non_swept_data

    budget = _directory.get() or _Budget()
    with _open_psf(path) as fp:
        lines = _lines(fp, budget)
        header, sections = _header(lines)
        if not any(header):
            if fast or _directory.get() is not None:
                return {}, {}
            raise ValueError("PSF ASCII file is empty")
        metadata = _parse_psf_ascii_header("\n".join(header))
        if "VALUE" not in sections:
            return {}, metadata
        if "SWEEP" in sections:
            return collect_sweep(header, sections, lines, budget, want, _expected(metadata)), metadata
        if fast:
            return {}, metadata

        # Only scalar/STRUCT operating points need the legacy indexed grammar.
        for line in lines:
            _limit("operating point lines", len(header) + 1, MAX_LABELS)
            header.append(line)
            if line == "END":
                sections["END"] = len(header) - 1
                break
        else:
            raise ValueError("Truncated PSF VALUE: missing END")
        data = _parse_psf_non_swept_data(header, len(header), sections, budget)
        budget.reserve(len(data))
        return data, metadata
