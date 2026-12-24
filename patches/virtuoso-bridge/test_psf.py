"""Run with the candidate runtime's python3 -I -B. Add --stress for a real 4 GiB scan."""

import math
import os
from pathlib import Path
import resource
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from virtuoso_bridge.spectre import bounded_psf, parsers, parsers_fast
from virtuoso_bridge.spectre.psf import (
    PsfLimitError, frequency_hz, iter_psf_ascii, read_psf_ascii, result_file, scalar, vector,
)


BUS = r"DOUT\<0\>"
SWEEP = f'''HEADER
"analysis type" "tran"
"PSF sweep points" 3
SWEEP
"time" "s"
TRACE
" 42" GROUP 1
"{BUS}" "V"
"late" "V"
VALUE
"time" 0
" 42" 1.2345678901234567
"time" 1
"late" (3 -4)
"time" 2
" 42" 0
END
'''


class TestPsf(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="ns-psf-", dir="/tmp")
        self.addCleanup(directory.cleanup)
        self.raw = Path(directory.name)
        self.path = self.raw / "tran.tran"
        self.path.write_text(SWEEP)

    def test_sweep(self):
        result = parsers.parse_spectre_psf_ascii(self.path)
        self.assertTrue(result.ok)
        self.assertEqual(result.metadata["psf_header"]["analysis type"], "tran")
        self.assertEqual(result_file(self.raw, "*.tran"), self.path)
        for data in (result.data, read_psf_ascii(self.path), parsers_fast.parse_file_fast(self.path)):
            self.assertEqual(data["time"], [0, 1, 2])
            self.assertEqual(data[BUS], [1.2345678901234567, 1.2345678901234567, 0])
            self.assertTrue(math.isnan(data["late"][0]))
            self.assertEqual(data["late"][1:], [3-4j, 3-4j])
            with self.assertRaisesRegex(ValueError, "non-finite"):
                vector(data, "late")
        self.assertEqual(parsers_fast.parse_file_fast(self.path, want=[]), {"time": [0, 1, 2]})
        fast = parsers_fast.parse_file_fast(self.path, want=[BUS])
        self.assertEqual(fast, {"time": result.data["time"], BUS: result.data[BUS]})
        rows = list(iter_psf_ascii(self.path, [BUS, "late"]))
        self.assertTrue(math.isnan(rows[0]["late"]))
        self.assertEqual(rows[-1], {"time": 2, BUS: 0, "late": 3-4j})
        self.assertEqual(list(iter_psf_ascii(self.path, [BUS], start=1, stop=1)),
                         [{"time": 1, BUS: 1.2345678901234567}])
        self.assertEqual(list(iter_psf_ascii(self.path, [BUS], stop=-1)), [])

    def test_property_names_are_not_traces(self):
        self.path.write_text(SWEEP.replace('"V"\n', '"V" PROP(\n"units" "V"\n)\n'))
        self.assertEqual(set(read_psf_ascii(self.path)), {"time", BUS, "late"})
        with self.assertRaisesRegex(ValueError, "required raw key"):
            next(iter_psf_ascii(self.path, ["units"]))

    def test_malformed_points_and_quoted_properties(self):
        for invalid in (SWEEP.replace('"PSF sweep points" 3', '"PSF sweep points" 0'),
                        SWEEP.replace('VALUE\n', 'VALUE\n"late" 99\n'),
                        SWEEP.replace('"late" "V"', '"late" "V" PROP(\n))')):
            self.path.write_text(invalid)
            with self.assertRaises(ValueError):
                list(iter_psf_ascii(self.path, [BUS]))
        self.path.write_text(SWEEP.replace('"late" "V"', '"late" "V" PROP(\n"desc" "V(a))"\n"units" "V"\n)'))
        self.assertEqual(set(read_psf_ascii(self.path)), {"time", BUS, "late"})

    def test_selection(self):
        for keys in ([], [BUS, BUS], ["DOUT<0>"], [" 42"], ["time"], BUS, ["absent"]):
            with self.subTest(keys=keys), self.assertRaises(ValueError):
                next(iter_psf_ascii(self.path, keys))
        for bounds in ({"start": math.nan}, {"stop": math.inf}, {"start": 1, "stop": 0}):
            with self.assertRaises(ValueError):
                next(iter_psf_ascii(self.path, [BUS], **bounds))

    def test_scalar_and_struct(self):
        self.path.write_text('''HEADER
TYPE
"mos" STRUCT(
"gm" FLOAT DOUBLE
"region" STRING
)
VALUE
"bias" "V" 1.5 PROP(
)
"M0" "mos" (
0.000123
"saturation"
)
END
''')
        data = read_psf_ascii(self.path)
        self.assertEqual(scalar(data, "bias"), 1.5)
        self.assertEqual(scalar(data, "M0:gm"), 0.000123)
        self.assertEqual(data["M0:region"], "saturation")
        self.assertEqual(parsers_fast.parse_file_fast(self.path), {})
        with self.assertRaisesRegex(ValueError, "swept"):
            next(iter_psf_ascii(self.path, [BUS]))

    def test_ac(self):
        self.path.write_text(SWEEP.replace('"time"', '"freq"')
                             .replace('"freq" 0', '"freq" 0\n"late" (1 2)'))
        data = read_psf_ascii(self.path)
        self.assertEqual(frequency_hz(data), [0, 1, 2])
        self.assertEqual(vector(data, "late"), [1+2j, 3-4j, 3-4j])
        self.assertEqual(list(iter_psf_ascii(self.path, ["late"], start=2)), [{"freq": 2, "late": 3-4j}])

    def test_bad_tail_even_outside_window(self):
        for invalid in (SWEEP[:-4], SWEEP.replace('points" 3', 'points" 4'),
                        SWEEP.replace('" 42" 0', '" 42" (1')):
            self.path.write_text(invalid)
            with self.assertRaises(ValueError):
                list(iter_psf_ascii(self.path, [BUS], stop=0))
            with self.assertRaises(ValueError):
                read_psf_ascii(self.path)
            with self.assertRaises(ValueError):
                parsers_fast.parse_file_fast(self.path)

    def check_limit(self, kind):
        result = parsers.parse_spectre_psf_ascii(self.path)
        self.assertEqual(result.status.value, "error")
        self.assertEqual(result.data, {})
        self.assertIn(kind, result.errors[0])
        self.assertIn("iter_psf_ascii", result.errors[0])
        for fn, arg in [(read_psf_ascii, self.path), (parsers_fast.parse_file_fast, self.path),
                        (parsers.parse_psf_ascii_directory, self.raw), (parsers_fast.parse_dir_fast, self.raw)]:
            with self.subTest(fn=fn), self.assertRaisesRegex(PsfLimitError, kind):
                fn(arg)

    def test_sparse_file_and_line(self):
        with self.path.open("ab") as f:
            f.truncate(4 << 30)
        self.check_limit("bytes")
        with self.assertRaisesRegex(PsfLimitError, "bytes"):
            parsers_fast.parse_file_fast(self.path, want=[BUS])
        self.path.write_bytes(b"HEADER\n" + b"x" * (bounded_psf.MAX_LINE + 1))
        self.check_limit("line")
        with self.assertRaisesRegex(PsfLimitError, "line"):
            next(iter_psf_ascii(self.path, [BUS]))
        with patch.object(bounded_psf, "MAX_HEADER", 64):
            self.path.write_text(SWEEP)
            self.check_limit("header")
            with self.assertRaisesRegex(PsfLimitError, "header"):
                next(iter_psf_ascii(self.path, [BUS]))

    def test_fifo_and_changed_size(self):
        fifo = self.raw / "pipe"
        os.mkfifo(fifo)
        with self.assertRaisesRegex(ValueError, "regular file"):
            next(iter_psf_ascii(fifo, [BUS]))
        info = self.path.stat()
        # Simulate a file growing between fstat and the bounded read loop.
        with patch.object(bounded_psf.os, "fstat", return_value=os.stat_result(
                (*info[:6], 1, *info[7:]))), patch.object(bounded_psf, "MAX_BYTES", 40):
            with self.assertRaisesRegex(PsfLimitError, "bytes"):
                read_psf_ascii(self.path)

    def test_large_line_in_value_section(self):
        self.path.write_text(SWEEP.replace("END", '"late" ' + "1" * bounded_psf.MAX_LINE + "\nEND"))
        self.check_limit("line bytes")
        with self.assertRaisesRegex(PsfLimitError, "line bytes"):
            list(iter_psf_ascii(self.path, [BUS], stop=0))

    def test_small_delta_file_expands_past_limit(self):
        traces = "".join(f'"s{i}" "V"\n' for i in range(2000))
        points = "".join(f'"time" {i}\n' for i in range(1000))
        self.path.write_text(f'SWEEP\n"time" 1\nTRACE\n{traces}VALUE\n{points}END\n')
        self.check_limit("expanded cells")
        self.assertEqual(len(parsers_fast.parse_file_fast(self.path, ["s0"])["s0"]), 1000)
        self.assertEqual(sum(1 for _ in iter_psf_ascii(self.path, ["s0"])), 1000)

    def test_directory_budget(self):
        self.path.write_text(SWEEP + " " * 1024)
        (self.raw / "ac.ac").write_text(SWEEP)
        for fn in (parsers.parse_psf_ascii_directory, parsers_fast.parse_dir_fast):
            with patch.object(bounded_psf, "MAX_BYTES", 1024 + len(SWEEP) + 1), self.assertRaises(PsfLimitError):
                fn(self.raw)
            with patch.object(bounded_psf, "MAX_CELLS", 17), self.assertRaises(PsfLimitError):
                fn(self.raw)
            self.assertEqual(fn(self.raw)["ac_time"], [0, 1, 2])

    def test_sweep_budget_both_layouts(self):
        for layout in ("sw1-{i:03}_tran.tran.tran", "sw1.sweep1/{i}/tran.tran"):
            for i in (1, 2):
                path = self.raw / layout.format(i=i)
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(SWEEP)
            with patch.object(bounded_psf, "MAX_CELLS", 17), self.assertRaises(PsfLimitError):
                parsers.parse_sweep_psf_directory(self.raw)
            parsed = parsers.parse_sweep_psf_directory(self.raw)
            self.assertEqual(sorted(parsed), [2, 3] if "-" in layout else [1, 2])
            for i in (1, 2):
                (self.raw / layout.format(i=i)).unlink()


def stress():
    """Write all bytes and validate every point. Requires 4.4 GB temporary space."""
    with tempfile.TemporaryDirectory(prefix="ns-psf-stress-", dir="/tmp") as directory:
        path = Path(directory) / "tran.tran"
        count = 4_194_304
        names = [f"XAMP.XSTG{i}.XBIAS.XTAIL.VOUT<{i}>" for i in range(18)]
        header = f'HEADER\n"PSF sweep points" {count}\nSWEEP\n"time" "s"\nTRACE\n" 7" GROUP 1\n"out" "V"\n'
        block = ''.join(f'"{name}" {i}.2345678901234567e-03\n' for i, name in enumerate(names)).encode()
        with path.open("wb") as fp:
            fp.write((header + ''.join(f'"{name}" "V"\n' for name in names) + 'VALUE\n').encode())
            for i in range(count):
                fp.write(f'"time" {i}\n'.encode())
                if i == 0:
                    fp.write(b'" 7" 1.2345678901234567\n')
                elif i == count - 1:
                    fp.write(b'" 7" 5.0\n')
                fp.write(block)
            fp.write(b"END\n")
        assert path.stat().st_size > 4 << 30
        with unittest.TestCase().assertRaises(PsfLimitError):
            read_psf_ascii(path)
        start = time.monotonic()
        for i, row in enumerate(iter_psf_ascii(path, ["out"]), 1):
            assert row["time"] == i - 1
            assert row["out"] == (5 if i == count else 1.2345678901234567)
        assert i == count
        print(f"bytes={path.stat().st_size} rows={i} seconds={time.monotonic()-start:.2f} "
              f"peak_rss_kib={resource.getrusage(resource.RUSAGE_SELF).ru_maxrss}")


if __name__ == "__main__":
    soft, hard = resource.getrlimit(resource.RLIMIT_AS)
    cap = min(value for value in (soft, hard, 256 << 20) if value != resource.RLIM_INFINITY)
    resource.setrlimit(resource.RLIMIT_AS, (cap, hard))
    if sys.argv[1:] == ["--stress"]:
        stress()
    else:
        unittest.main()
