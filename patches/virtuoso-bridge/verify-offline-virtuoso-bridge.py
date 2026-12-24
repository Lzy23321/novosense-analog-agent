#!/usr/bin/env python3
"""Verify that a built standalone runtime/python contains our patched
virtuoso_bridge (NOT imported from /opt/virtuoso-bridge-lite) and that its
bundled novosense_cdf_engine.il matches the canonical shared engine."""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import runpy
import sys
import tempfile
import unittest
from unittest.mock import patch


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def verify_registry(py_dir: Path, repo_root: Path) -> None:
    from virtuoso_bridge import novosense_registry as registry
    from virtuoso_bridge.virtuoso.basic.bridge import VirtuosoClient

    module = Path(registry.__file__).resolve()
    assert module.is_relative_to(py_dir)
    assert sha256_file(module) == sha256_file(repo_root / "patches/virtuoso-bridge/novosense_registry.py")
    assert callable(VirtuosoClient.from_registry)
    with tempfile.TemporaryDirectory(prefix="vb-registry-", dir="/tmp") as root:
        env = {"NOVOSENSE_VIRTUOSO_REGISTRY_DIR": root + "/virtuoso-instances", "HOME": root,
               "VB_BRIDGE_TOKEN": root + "/token", "VB_REMOTE_HOST": "localhost"}
        with patch.dict(os.environ, env, clear=True):
            port = registry.pick_free_port()
            assert 26000 <= port <= 31999
            pid = os.getpid()
            library = Path(root) / "cds.lib"
            record = registry.register_instance(pid=pid, cwd=root, preferred_port=port, cds_lib_path=library)
            assert registry.list_live_instances(verify_handshake=False) == [record]
            assert 29000 <= registry.pick_free_port(kind="managed_xvfb") <= 31999
            other = dict(record, kind="managed_xvfb", instance_id="managed_xvfb-123-456")
            records = [other, record]
            assert registry.select_instance([record], cds_lib_path=library)["instance"] == record
            assert registry.select_instance(records, cds_lib_path=library)["status"] == "ambiguous"
            assert registry.select_instance(records, instance_id=other["instance_id"])["instance"] == other
            assert registry.select_instance(records)["status"] == "ambiguous"
            with patch.object(registry, "list_live_instances", return_value=[record]) as discover,                  patch.object(registry, "verify_instance", return_value=True):
                assert VirtuosoClient.from_registry(instance_id=record["instance_id"])._port == record["port"]
                os.environ["RB_INSTANCE_ID"] = record["instance_id"]
                assert VirtuosoClient.from_env()._port == record["port"]
                os.environ.pop("RB_INSTANCE_ID", None)
                os.environ["NOVOSENSE_BRIDGE_PORT_SOURCE"] = "derived"
                try:
                    VirtuosoClient.from_env()
                except LookupError:
                    pass
                else:
                    raise AssertionError("derived port without RB_INSTANCE_ID must fail closed")
                os.environ.pop("NOVOSENSE_BRIDGE_PORT_SOURCE", None)
                discover.reset_mock()
                os.environ["VB_REMOTE_PORT"] = "26010"
                assert VirtuosoClient.from_env()._port == 26010
                discover.assert_not_called()
            filename = registry.registry_dir() / f"{pid}.json"
            filename.write_text(json.dumps(dict(record, boot_id="previous-boot")))
            assert registry.list_live_instances(verify_handshake=False) == []
            assert not filename.exists()


def verify_screenshot_export() -> None:
    from virtuoso_bridge.models import ExecutionStatus, VirtuosoResult
    from virtuoso_bridge.virtuoso.basic.bridge import VirtuosoClient

    client = VirtuosoClient(host="127.0.0.1", port=27000, daemon_token="tok")
    captured_skills: list[str] = []

    def fake_exec(skill: str, timeout: int | None = None) -> VirtuosoResult:
        assert skill.isascii(), "screenshot must emit ASCII SKILL"
        captured_skills.append(skill)
        if "ambig" in skill and "fake_ambig" in skill:
            return VirtuosoResult(status=ExecutionStatus.SUCCESS, output='"error:ambiguous:#2(lib/a/layout), #3(lib/b/layout)"')
        if "unsupported_case" in skill:
            return VirtuosoResult(status=ExecutionStatus.SUCCESS, output='"error:unsupported_region"')
        if "malformed_ok" in skill:
            return VirtuosoResult(status=ExecutionStatus.SUCCESS, output='"ok:"')
        if "entireDesign" in skill:
            return VirtuosoResult(status=ExecutionStatus.SUCCESS, output='"ok:entire_design"')
        if "visibleArea" in skill:
            return VirtuosoResult(status=ExecutionStatus.SUCCESS, output='"ok:visible_area"')
        return VirtuosoResult(status=ExecutionStatus.SUCCESS, output='"ok:window"')

    def fake_dl(remote_path: str, local_path: Path, timeout: int | None = None) -> VirtuosoResult:
        Path(local_path).write_bytes(b"PNG")
        return VirtuosoResult(status=ExecutionStatus.SUCCESS, output=str(local_path), metadata={"remote": remote_path})

    with tempfile.TemporaryDirectory(prefix="vb-shot-", dir="/tmp") as tmp:
        out = Path(tmp) / "shot.png"
        with patch.object(client, "execute_skill", side_effect=fake_exec),              patch.object(client, "download_file", side_effect=fake_dl) as dl_mock:
            r_def = client.screenshot(out, target=2)
            assert r_def.status == ExecutionStatus.SUCCESS
            assert r_def.metadata.get("capture_mode") == "window"
            assert "hiWindowSaveImage" in captured_skills[-1] and "?grabFromScreen nil" in captured_skills[-1]
            assert "hiExportImage(" not in captured_skills[-1]

            r_auto = client.screenshot(out, target="layout", region="auto", max_dimension=1600)
            assert r_auto.status == ExecutionStatus.SUCCESS
            assert r_auto.metadata.get("capture_mode") == "entire_design"
            assert r_auto.metadata.get("degraded") is False
            sk = captured_skills[-1]
            assert "geIsGraphicalWindow(w t)" in sk and "geGetWindowCellView(w)" in sk
            assert "hiExportImage" in sk and "'entireDesign" in sk and "?centralWidget t" in sk
            assert "hiGetCurrentWindow()" in sk and "ambig" in sk

            r_vis = client.screenshot(out, target="symbol", region="visible_area")
            assert r_vis.status == ExecutionStatus.SUCCESS
            assert r_vis.metadata.get("capture_mode") == "visible_area"
            assert "'visibleArea" in captured_skills[-1]

            dl_mock.reset_mock()
            r_amb = client.screenshot(out, target="fake_ambig", region="auto")
            assert r_amb.status == ExecutionStatus.ERROR and "#2(lib/a/layout)" in r_amb.errors[0]
            dl_mock.assert_not_called()

            r_uns = client.screenshot(out, target="unsupported_case", region="entire_design")
            assert r_uns.status == ExecutionStatus.ERROR and "非设计窗口" in r_uns.errors[0]
            dl_mock.assert_not_called()

            for code, hint in (
                ("export_unavailable", "不支持 hiExportImage"),
                ("empty_design", "视图为空"),
                ("export_failed", "导出 visible_area 失败"),
                ("window_save_failed", "截取窗口失败"),
                ("capture_failed", "图形窗口离屏导出"),
            ):
                failure = VirtuosoResult(status=ExecutionStatus.SUCCESS, output=f'"error:{code}"')
                with patch.object(client, "execute_skill", return_value=failure):
                    result = client.screenshot(out, target="layout", region="visible_area")
                    assert not result.ok and hint in result.errors[0]
                dl_mock.assert_not_called()

            r_bad = client.screenshot(out, target="layout", region="bogus")
            assert r_bad.status == ExecutionStatus.ERROR

            r_mal = client.screenshot(out, target="malformed_ok", region="auto")
            assert r_mal.status == ExecutionStatus.ERROR
            dl_mock.assert_not_called()


def main() -> int:
    if len(sys.argv) < 3:
        print("Usage: verify-offline-virtuoso-bridge.py <py-dir> <repo-root>", file=sys.stderr)
        return 2

    py_dir = Path(sys.argv[1]).resolve()
    repo_root = Path(sys.argv[2]).resolve()

    import virtuoso_bridge
    from virtuoso_bridge.virtuoso.schematic import SchematicEditor, SchematicOps
    from virtuoso_bridge.virtuoso.schematic.novosense_cdf import (
        CdfParamUpdateResult,
        build_editor_cdf_skill,
        detect_clamped_params,
        engine_il_path,
        parse_cdf_result_string,
    )
    from virtuoso_bridge.virtuoso.schematic.params import set_instance_params

    vb_file = Path(virtuoso_bridge.__file__).resolve()
    assert str(vb_file).startswith(str(py_dir)), f"virtuoso_bridge imported from outside py_dir: {vb_file}"
    assert "/opt/virtuoso-bridge-lite" not in str(vb_file), f"virtuoso_bridge fell back to /opt: {vb_file}"

    packaged_il = engine_il_path().resolve()
    canonical_il = (repo_root / "patches" / "virtuoso-bridge" / "novosense_cdf_engine.il").resolve()
    sim_il = (repo_root / "plugins" / "novosense-sim" / "templates" / "novosense_cdf_engine.il").resolve()
    assert str(packaged_il).startswith(str(py_dir)), f"engine_il_path outside py_dir: {packaged_il}"
    assert sha256_file(packaged_il) == sha256_file(canonical_il), "packaged .il != patches/virtuoso-bridge/novosense_cdf_engine.il"
    assert sha256_file(sim_il) == sha256_file(canonical_il), "novosense-sim .il != patches/virtuoso-bridge/novosense_cdf_engine.il"

    # Unit checks on patched adapter functions
    assert hasattr(SchematicEditor, "set_instance_params")
    assert hasattr(SchematicOps, "set_instance_params")
    assert "lib" in set_instance_params.__kwdefaults__

    # Verify ordered SKILL generation preserves entryMode -> r order
    skill = build_editor_cdf_skill("R0", [("entryMode", "by R"), ("r", "10k")])
    assert skill.index('"entryMode"') < skill.index('"r"'), "parameter order was not preserved"
    assert "nsCdfApplyOrdered" in skill

    # Verify TSV parser & clamp detection
    sample = (
        '"OK\\t1\\nSTATUS\\tok\\nSTAGE\\tdone\\nPARAM\\t\\nERROR\\t\\n'
        'VALID\\tw\\tstring\\nVALID\\tfw\\tstring\\n'
        'BEFORE\\tw\\tstring\\t220n\\nBEFORE\\tfw\\tstring\\t220n\\n'
        'AFTER\\tw\\tstring\\t2u\\nAFTER\\tfw\\tstring\\t2u\\n'
        'CHANGED\\tw\\t220n\\t2u\\nCHANGED\\tfw\\t220n\\t2u"'
    )
    parsed = parse_cdf_result_string(sample)
    assert parsed["ok"] is True
    assert parsed["after"]["fw"] == "2u"
    assert parsed["changed"]["fw"] == ("220n", "2u")
    assert detect_clamped_params([("w", "2u")], parsed["after"]) == []
    clamped = detect_clamped_params([("w", "50n")], {"w": "220n"})
    assert len(clamped) == 1 and clamped[0]["numeric_clamped"] is True

    # Verify CdfParamUpdateResult backward compatibility as dict
    r = CdfParamUpdateResult(
        {"w": "2u"}, status="verified", applied_order=["w"],
        before={"w": "220n"}, after={"w": "2u", "fw": "2u"},
        changed={"w": ("220n", "2u"), "fw": ("220n", "2u")},
        clamped=[], valid_params=[("w", "string"), ("fw", "string")],
    )
    assert isinstance(r, dict) and r["w"] == "2u" and r.status == "verified"

    # Verify VB_REMOTE_SCRATCH_ROOT overrides all IPC temp paths (bwrap --tmpfs /tmp fix)
    import inspect
    from virtuoso_bridge.transport.remote_paths import default_virtuoso_bridge_dir, remote_scratch_root
    from virtuoso_bridge.virtuoso.maestro import lifecycle as maestro_lifecycle, writer as maestro_writer
    from virtuoso_bridge.virtuoso.maestro.reader import _skill as maestro_rskill, runs as maestro_runs
    from virtuoso_bridge.virtuoso.schematic import netlist as sch_netlist
    from virtuoso_bridge.virtuoso.basic.bridge import VirtuosoClient

    with tempfile.TemporaryDirectory(prefix="vb-scratch-test-") as custom_root:
        prev = os.environ.get("VB_REMOTE_SCRATCH_ROOT")
        os.environ["VB_REMOTE_SCRATCH_ROOT"] = custom_root
        try:
            assert remote_scratch_root() == custom_root
            assert default_virtuoso_bridge_dir("u1", "screenshots", "c1").startswith(custom_root + "/")
            assert maestro_rskill._unique_remote_wave_path("Interactive.0").startswith(custom_root + "/vb_wave_")
            assert sch_netlist._resolve_run_dir(None, "libA", "cellB").startswith(custom_root + "/virtuoso_bridge_netlist_")
            assert "remote_scratch_root()" in inspect.getsource(maestro_writer.run_and_wait)
            assert "remote_scratch_root()" in inspect.getsource(maestro_runs.read_results)
            assert "Path(screenshot_dir).mkdir" in inspect.getsource(VirtuosoClient.screenshot)
            assert "ddGetObj" in inspect.getsource(maestro_lifecycle.open_gui_session)
        finally:
            if prev is None:
                os.environ.pop("VB_REMOTE_SCRATCH_ROOT", None)
            else:
                os.environ["VB_REMOTE_SCRATCH_ROOT"] = prev

    from virtuoso_bridge import skill_ascii
    from virtuoso_bridge.spectre import bounded_psf
    patch_dir = repo_root / "patches/virtuoso-bridge"
    expected = runpy.run_path(str(patch_dir / "build-offline-virtuoso-bridge.py"))["WHEEL_VERSION"]
    assert virtuoso_bridge.__version__ == expected, f"Expected patched bridge {expected}"
    policy = Path(skill_ascii.__file__).resolve()
    assert policy.is_relative_to(py_dir)
    assert sha256_file(policy) == sha256_file(patch_dir / "skill_ascii.py"), "SKILL policy mismatch"
    for source in (packaged_il, policy.parent / "virtuoso/basic/resources/ramic_bridge.il"):
        issue = skill_ascii.skill_ascii_issue(source.read_text(encoding="utf-8"))
        assert issue is None, (source.name, issue)
    reader = Path(bounded_psf.__file__).resolve()
    assert reader.is_relative_to(py_dir)
    assert sha256_file(reader) == sha256_file(patch_dir / "bounded_psf.py"), "PSF reader mismatch"

    from virtuoso_bridge.virtuoso.maestro import analysis_feedback
    feedback = Path(analysis_feedback.__file__).resolve()
    assert feedback.is_relative_to(py_dir)
    assert sha256_file(feedback) == sha256_file(patch_dir / "analysis_feedback.py"), "Maestro reader mismatch"
    tests = runpy.run_path(str(patch_dir / "test_analysis.py"))["AnalysisFeedback"]
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(tests)
    if not unittest.TextTestRunner().run(suite).wasSuccessful():
        raise AssertionError("Maestro analysis feedback tests failed")

    # Verify direct Spectre execution is disabled while PSF waveform parsing stays intact
    from virtuoso_bridge.spectre.psf import frequency_hz, read_psf_ascii, result_file, scalar, vector
    from virtuoso_bridge.spectre.runner import (
        SpectrePool,
        SpectreSimulator,
        _run_spectre_local,
        _run_spectre_remote,
    )
    assert all(callable(fn) for fn in (frequency_hz, read_psf_ascii, result_file, scalar, vector))
    for label, fn in (
        ("SpectreSimulator()", lambda: SpectreSimulator()),
        ("SpectreSimulator.local()", lambda: SpectreSimulator.local()),
        ("SpectrePool(None)", lambda: SpectrePool(None)),
        ("_run_spectre_local", lambda: _run_spectre_local(netlist=Path("/tmp/x.scs"))),
        ("_run_spectre_remote", lambda: _run_spectre_remote(
            netlist=Path("/tmp/x.scs"), params={}, runner=None,
            remote_work_dir="/tmp", base_output_dir=Path("/tmp"),
        )),
    ):
        try:
            fn()
        except RuntimeError as exc:
            assert "spectre_run" in str(exc), f"{label} raised unexpected message: {exc}"
        else:
            raise AssertionError(f"{label} should be disabled and raise RuntimeError")

    verify_registry(py_dir, repo_root)
    verify_screenshot_export()
    print(f"OK: verified patched virtuoso_bridge at {vb_file} with shared CDF engine ({packaged_il.name}), VB_REMOTE_SCRATCH_ROOT, disabled direct Spectre runner and registry")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
