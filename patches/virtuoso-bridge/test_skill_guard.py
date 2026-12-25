"""Regression checks for Virtuoso Bridge SKILL throat guard (SDK, CLI, and Daemons)."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
import zipfile


def _load_modules():
    """Import installed patched wheel, or build into a temp dir when run standalone."""
    try:
        from virtuoso_bridge import VirtuosoClient, skill_guard
        from virtuoso_bridge.models import ExecutionStatus, VirtuosoResult
        from virtuoso_bridge.virtuoso.basic import bridge
        return VirtuosoClient, skill_guard, ExecutionStatus, VirtuosoResult, bridge, None
    except ImportError:
        patch_dir = Path(__file__).resolve().parent
        tmp = tempfile.TemporaryDirectory(prefix="ns-skill-guard-test-")
        subprocess.run(
            [sys.executable, str(patch_dir / "build-offline-virtuoso-bridge.py"), "--output-dir", tmp.name],
            check=True,
            stdout=subprocess.DEVNULL,
        )
        whl = next(Path(tmp.name).glob("*.whl"))
        unpack = Path(tmp.name) / "site"
        with zipfile.ZipFile(whl) as zf:
            zf.extractall(unpack)
        for mod in list(sys.modules):
            if mod == "virtuoso_bridge" or mod.startswith("virtuoso_bridge."):
                del sys.modules[mod]
        sys.path.insert(0, str(unpack))
        from virtuoso_bridge import VirtuosoClient, skill_guard
        from virtuoso_bridge.models import ExecutionStatus, VirtuosoResult
        from virtuoso_bridge.virtuoso.basic import bridge
        return VirtuosoClient, skill_guard, ExecutionStatus, VirtuosoResult, bridge, tmp


VirtuosoClient, skill_guard, ExecutionStatus, VirtuosoResult, bridge_mod, _TMP_HOLDER = _load_modules()


class SkillGuardTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="ns-guard-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.client = VirtuosoClient(daemon_token="test", log_to_ciw=False)
        self._saved_env = {
            "DSH_NOVOSENSE_REVIEW_MODE": os.environ.pop("DSH_NOVOSENSE_REVIEW_MODE", None),
            "DSH_NOVOSENSE_APPROVED_TARGETS": os.environ.pop("DSH_NOVOSENSE_APPROVED_TARGETS", None),
        }
        self.addCleanup(self._restore_env)

    def _restore_env(self):
        for key, val in self._saved_env.items():
            if val is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = val

    def test_inactive_outside_review_mode(self):
        self.assertIsNone(skill_guard.active_review_context())
        for src in [
            'sh("ls")',
            'ddDeleteObj(ddGetObj("any_lib"))',
            'dbOpenCellViewByType("lib" "cell" "schematic" "schematic" "w")',
        ]:
            rejected, verified = skill_guard.reject_skill_guard(src)
            self.assertIsNone(rejected)
            self.assertEqual(verified, [])

    def test_comments_and_strings_do_not_false_positive(self):
        ctx = {"mode": "strict", "approved_targets": []}
        safe_sources = [
            '; ddDeleteObj(ddGetObj("my_lib")) sh("rm -rf /")',
            '/* dbDeleteCellView("a" "b" "c") axlRemoveTest("t") */ 1 + 1',
            'msg = "do not run ddDeleteObj or sh(\\"x\\")"',
            'cv = dbOpenCellViewByType("lib" "cell" "schematic" "schematic" "a")',
        ]
        for src in safe_sources:
            self.assertIsNone(skill_guard.skill_guard_issue(src, ctx), msg=src)

    def test_hard_redlines_block_even_with_grants(self):
        ctx = {
            "mode": "balanced",
            "approved_targets": [
                {"op": "delete_cellview", "lib": "my_lib"},
                {"op": "overwrite_cellview", "lib": "my_lib"},
            ],
        }
        for src, expected in [
            ('sh("rm -rf /tmp/x")', "SKILL_SHELL_ESCAPE_DENIED"),
            ('ipcBeginProcess("bash -c id")', "SKILL_SHELL_ESCAPE_DENIED"),
            ('ddDeleteObj(ddGetObj("my_lib"))', "SKILL_LIBRARY_DELETE_DENIED"),
            ('vbLib = ddGetObj("my_lib")\nddDeleteObj(vbLib)', "SKILL_LIBRARY_DELETE_DENIED"),
        ]:
            issue = skill_guard.skill_guard_issue(src, ctx)
            self.assertIsNotNone(issue, msg=src)
            self.assertEqual(issue["code"], expected)

    def test_cellview_delete_and_maestro_require_exact_grant_or_draft(self):
        base_ctx = {"mode": "strict", "approved_targets": []}
        # Unapproved real cellview delete -> blocked
        issue = skill_guard.skill_guard_issue('ddDeleteObj(ddGetObj("work" "amp" "schematic"))', base_ctx)
        self.assertEqual(issue["code"], "SKILL_DELETE_DENIED")

        # Draft cellview delete -> allowed automatically
        self.assertIsNone(skill_guard.skill_guard_issue(
            'ddDeleteObj(ddGetObj("work" "amp__ai_draft_9f0a" "schematic"))', base_ctx
        ))

        # Approved for DIFFERENT cell -> still blocked
        wrong_grant = {"mode": "strict", "approved_targets": [{"op": "delete_cellview", "lib": "work", "cell": "other", "view": "schematic"}]}
        self.assertEqual(
            skill_guard.skill_guard_issue('ddDeleteObj(ddGetObj("work" "amp" "schematic"))', wrong_grant)["code"],
            "SKILL_DELETE_DENIED",
        )

        # Approved for exact cell -> allowed
        right_grant = {"mode": "strict", "approved_targets": [{"op": "delete_cellview", "lib": "work", "cell": "amp", "view": "schematic"}]}
        self.assertIsNone(skill_guard.skill_guard_issue('ddDeleteObj(ddGetObj("work" "amp" "schematic"))', right_grant))

        # B3: approving cellview work/amp/schematic MUST NOT widen to whole cell work/amp or unresolved var
        self.assertEqual(
            skill_guard.skill_guard_issue('ddDeleteObj(ddGetObj("work" "amp"))', right_grant)["code"],
            "SKILL_DELETE_DENIED",
        )
        self.assertEqual(
            skill_guard.skill_guard_issue('ddDeleteObj(unknownVar)', right_grant)["code"],
            "SKILL_DELETE_DENIED",
        )
        # B3: Maestro delete/unlock requires exact target name match
        self.assertEqual(skill_guard.skill_guard_issue('axlRemoveHistoryEntry(sdb "Interactive.0")', base_ctx)["code"], "SKILL_MAESTRO_DELETE_DENIED")
        self.assertEqual(skill_guard.skill_guard_issue('axlSetHistoryEntryLocked(sdb "Interactive.0" nil)', base_ctx)["code"], "SKILL_MAESTRO_UNLOCK_DENIED")
        self.assertEqual(
            skill_guard.skill_guard_issue('axlRemoveHistoryEntry(sdb "Interactive.0")', {"mode": "balanced", "approved_targets": [{"op": "delete_maestro", "name": "Interactive.1"}]})["code"],
            "SKILL_MAESTRO_DELETE_DENIED",
        )
        self.assertIsNone(skill_guard.skill_guard_issue('axlRemoveHistoryEntry(sdb "Interactive.0")', {"mode": "balanced", "approved_targets": [{"op": "delete_maestro", "name": "Interactive.0"}]}))

    def test_mode_w_allows_brand_new_or_draft_and_blocks_existing(self):
        os.environ["DSH_NOVOSENSE_REVIEW_MODE"] = "strict"
        src = 'cv = dbOpenCellViewByType("work" "ota_new" "schematic" "schematic" "w")'

        # Existing cellview -> blocked before dispatch
        with patch.object(self.client, "_execute_skill_unguarded", return_value=VirtuosoResult(status=ExecutionStatus.SUCCESS, output='"EXISTS"')):
            res = self.client.execute_skill(src)
            self.assertEqual(res.status, ExecutionStatus.ERROR)
            self.assertEqual(res.metadata["code"], "SKILL_OVERWRITE_DENIED")
            self.assertIs(res.metadata["request_sent"], False)

        # Absent (brand-new) cellview -> verified new and allowed
        with patch.object(self.client, "_execute_skill_unguarded", return_value=VirtuosoResult(status=ExecutionStatus.SUCCESS, output='"ABSENT"')):
            rejected, verified = skill_guard.reject_skill_guard(src, client=self.client)
            self.assertIsNone(rejected)
            self.assertEqual(verified, [["work", "ota_new", "schematic"]])

        # Draft cellview -> allowed without probe
        draft_src = 'cv = dbOpenCellViewByType("work" "ota__ai_draft_12ab" "schematic" "schematic" "w")'
        with patch.object(self.client, "_execute_skill_unguarded") as probe:
            rejected, _ = skill_guard.reject_skill_guard(draft_src, client=self.client)
            self.assertIsNone(rejected)
            probe.assert_not_called()

    def test_load_il_scans_local_file_before_upload(self):
        os.environ["DSH_NOVOSENSE_REVIEW_MODE"] = "balanced"
        il_path = self.root / "bad.il"
        il_path.write_text('ddDeleteObj(ddGetObj("work" "amp" "schematic"))\n', encoding="utf-8")
        with patch.object(self.client, "_prepare_il_path") as upload:
            res = self.client.load_il(il_path)
            self.assertEqual(res.status, ExecutionStatus.ERROR)
            self.assertEqual(res.metadata["code"], "SKILL_DELETE_DENIED")
            upload.assert_not_called()
        # H4: unreadable .il file fails closed in review mode
        bad_bytes = self.root / "bad_utf8.il"
        bad_bytes.write_bytes(b"\xff\xfeinvalid")
        with patch.object(self.client, "_prepare_il_path") as upload:
            res = skill_guard.reject_guard_il(bad_bytes)
            self.assertIsNotNone(res)
            self.assertEqual(res.metadata["code"], "SKILL_SOURCE_UNREADABLE")
            upload.assert_not_called()

    def test_embedded_daemons_guard_both_py3_and_py27(self):
        res_dir = Path(bridge_mod.__file__).resolve().parent / "resources"
        for ver in ("3", "27"):
            src = (res_dir / f"ramic_bridge_daemon_{ver}.py").read_text(encoding="ascii")
            self.assertIn("def skill_guard_issue(", src)
            self.assertIn('request_data.get("review_context")', src)
        # Execute embedded py3 AND py27 daemon guard shared blocks directly (H3)
        for ver in ("3", "27"):
            ns = {}
            dsrc = (res_dir / f"ramic_bridge_daemon_{ver}.py").read_text(encoding="utf-8")
            prefix = dsrc.split('"""Virtuoso SKILL throat guard')[1].split("def _prepare_skill(skill_code):")[0]
            prefix = '"""Virtuoso SKILL throat guard' + prefix
            exec(compile(prefix, f"ramic_bridge_daemon_{ver}.py", "exec"), ns)
            self.assertIn("_GUARD_STR", ns)
            self.assertIsNone(ns["skill_guard_issue"]('ddDeleteObj(ddGetObj("x"))', None))
            issue = ns["skill_guard_issue"]('ddDeleteObj(ddGetObj("x"))', {"mode": "balanced", "approved_targets": []})
            self.assertEqual(issue["code"], "SKILL_LIBRARY_DELETE_DENIED")
            # Draft cell still allowed via _guard_is_str
            self.assertIsNone(ns["skill_guard_issue"](
                'ddDeleteObj(ddGetObj("w" "ota__ai_draft_99" "schematic"))',
                {"mode": "strict", "approved_targets": []},
            ))



    def test_reassignment_invalidates_stale_dd_vars_and_scans_nested_rhs(self):
        ctx = {
            "mode": "strict",
            "approved_targets": [{"op": "delete_cellview", "lib": "work", "cell": "amp", "view": "schematic"}],
        }
        # B3: binding to approved target, then reassigning to dynamic expression MUST fail closed
        reassigned_dyn = 'obj = ddGetObj("work" "amp" "schematic")\nobj = someDynamicObj\nddDeleteObj(obj)'
        issue = skill_guard.skill_guard_issue(reassigned_dyn, ctx)
        self.assertIsNotNone(issue)
        self.assertEqual(issue["code"], "SKILL_DELETE_DENIED")

        # B3: binding to draft, then reassigning to dynamic ddGetObj MUST fail closed
        reassigned_draft = 'obj = ddGetObj("work" "amp__ai_draft_1" "schematic")\nobj = ddGetObj(dynLib "other")\nddDeleteObj(obj)'
        issue2 = skill_guard.skill_guard_issue(reassigned_draft, ctx)
        self.assertIsNotNone(issue2)
        self.assertEqual(issue2["code"], "SKILL_DELETE_DENIED")

        # B3: setq reassignment also invalidates stale binding
        reassigned_setq = '(setq obj (ddGetObj "work" "amp" "schematic"))\n(setq obj otherObj)\n(ddDeleteObj obj)'
        issue3 = skill_guard.skill_guard_issue(reassigned_setq, ctx)
        self.assertIsNotNone(issue3)
        self.assertEqual(issue3["code"], "SKILL_DELETE_DENIED")

        # Nested call inside RHS must NOT be skipped
        nested_rhs = 'res = ddDeleteObj(ddGetObj("work" "other" "schematic"))'
        issue4 = skill_guard.skill_guard_issue(nested_rhs, ctx)
        self.assertIsNotNone(issue4)
        self.assertEqual(issue4["code"], "SKILL_DELETE_DENIED")

    def test_progn_and_lisp_wrappers_preserve_exact_targets(self):
        ctx = {
            "mode": "strict",
            "approved_targets": [{"op": "delete_cellview", "lib": "work", "cell": "amp", "view": "schematic"}],
        }
        # H5: SDK execute_operations default progn(...) wrapper
        progn_approved = 'progn(ddDeleteObj(ddGetObj("work" "amp" "schematic")))'
        self.assertIsNone(skill_guard.skill_guard_issue(progn_approved, ctx))

        progn_multiline = 'progn(\n  ddDeleteObj(ddGetObj("work" "amp" "schematic"))\n)'
        self.assertIsNone(skill_guard.skill_guard_issue(progn_multiline, ctx))

        progn_draft = 'progn(ddDeleteObj(ddGetObj("work" "amp__ai_draft_2" "schematic")))'
        self.assertIsNone(skill_guard.skill_guard_issue(progn_draft, {"mode": "strict", "approved_targets": []}))

        progn_unapproved = 'progn(ddDeleteObj(ddGetObj("work" "other" "schematic")))'
        issue = skill_guard.skill_guard_issue(progn_unapproved, ctx)
        self.assertIsNotNone(issue)
        self.assertEqual(issue["code"], "SKILL_DELETE_DENIED")
        self.assertEqual(issue["target"], "work/other/schematic")

        # Lisp-style (progn (ddDeleteObj (ddGetObj ...)))
        lisp_approved = '(progn (ddDeleteObj (ddGetObj "work" "amp" "schematic")))'
        self.assertIsNone(skill_guard.skill_guard_issue(lisp_approved, ctx))

        lisp_unapproved = '(progn (ddDeleteObj (ddGetObj "work" "other" "schematic")))'
        issue2 = skill_guard.skill_guard_issue(lisp_unapproved, ctx)
        self.assertIsNotNone(issue2)
        self.assertEqual(issue2["code"], "SKILL_DELETE_DENIED")
        self.assertEqual(issue2["target"], "work/other/schematic")

        # End-to-end through patched VirtuosoClient.execute_operations
        from virtuoso_bridge.virtuoso.basic.bridge import VirtuosoClient
        from virtuoso_bridge.models import ExecutionStatus, VirtuosoResult

        class DummyClient(VirtuosoClient):
            def __init__(self):
                self._timeout = 30
                self.sent = []
            def _execute_skill_guarded_inner(self, skill_code, timeout=None, retry_connect=True):
                self.sent.append(skill_code)
                return VirtuosoResult(status=ExecutionStatus.SUCCESS, output="t")

        old_mode = os.environ.get("DSH_NOVOSENSE_REVIEW_MODE")
        old_targets = os.environ.get("DSH_NOVOSENSE_APPROVED_TARGETS")
        try:
            os.environ["DSH_NOVOSENSE_REVIEW_MODE"] = "strict"
            os.environ["DSH_NOVOSENSE_APPROVED_TARGETS"] = json.dumps(ctx["approved_targets"])
            c = DummyClient()
            ok = c.execute_operations(['ddDeleteObj(ddGetObj("work" "amp" "schematic"))'])
            self.assertEqual(ok.status, ExecutionStatus.SUCCESS)
            self.assertEqual(len(c.sent), 1)
            bad = c.execute_operations(['ddDeleteObj(ddGetObj("work" "other" "schematic"))'])
            self.assertEqual(bad.status, ExecutionStatus.ERROR)
            self.assertEqual(bad.metadata.get("code"), "SKILL_DELETE_DENIED")
        finally:
            if old_mode is None:
                os.environ.pop("DSH_NOVOSENSE_REVIEW_MODE", None)
            else:
                os.environ["DSH_NOVOSENSE_REVIEW_MODE"] = old_mode
            if old_targets is None:
                os.environ.pop("DSH_NOVOSENSE_APPROVED_TARGETS", None)
            else:
                os.environ["DSH_NOVOSENSE_APPROVED_TARGETS"] = old_targets

    def test_load_il_missing_local_rejected_and_remote_allowed(self):
        old_mode = os.environ.get("DSH_NOVOSENSE_REVIEW_MODE")
        try:
            os.environ["DSH_NOVOSENSE_REVIEW_MODE"] = "strict"
            missing = "/tmp/definitely_missing_novosense_guard_test_12345.il"
            rej_local = skill_guard.reject_guard_il(missing, client=None)
            self.assertIsNotNone(rej_local)
            self.assertEqual(rej_local.metadata.get("code"), "SKILL_SOURCE_UNREADABLE")

            class FakeTunnel:
                ssh_runner = object()
            class FakeRemoteClient:
                _tunnel = FakeTunnel()
            self.assertIsNone(skill_guard.reject_guard_il(missing, client=FakeRemoteClient()))
        finally:
            if old_mode is None:
                os.environ.pop("DSH_NOVOSENSE_REVIEW_MODE", None)
            else:
                os.environ["DSH_NOVOSENSE_REVIEW_MODE"] = old_mode

    def test_branch_and_local_scope_cannot_poison_dd_vars_and_dynamic_mode_blocked(self):
        empty_ctx = {"mode": "strict", "approved_targets": []}
        # B3: conditional branch binding draft MUST NOT poison outer real object
        branch_poison = (
            'obj = ddGetObj("work" "real" "schematic")\n'
            'when(nil obj = ddGetObj("work" "ota__ai_draft_1" "schematic"))\n'
            'ddDeleteObj(obj)'
        )
        issue = skill_guard.skill_guard_issue(branch_poison, empty_ctx)
        self.assertIsNotNone(issue)
        self.assertEqual(issue["code"], "SKILL_DELETE_DENIED")

        # B3: let local scope binding draft MUST NOT poison outer real object
        let_poison = (
            'obj = ddGetObj("work" "real" "schematic")\n'
            'let((obj) obj = ddGetObj("work" "ota__ai_draft_1" "schematic"))\n'
            'ddDeleteObj(obj)'
        )
        issue2 = skill_guard.skill_guard_issue(let_poison, empty_ctx)
        self.assertIsNotNone(issue2)
        self.assertEqual(issue2["code"], "SKILL_DELETE_DENIED")

        # Sequential progn binding still works for approved target
        approved_ctx = {
            "mode": "strict",
            "approved_targets": [{"op": "delete_cellview", "lib": "work", "cell": "amp", "view": "schematic"}],
        }
        seq_ok = 'progn(obj = ddGetObj("work" "amp" "schematic")\nddDeleteObj(obj))'
        self.assertIsNone(skill_guard.skill_guard_issue(seq_ok, approved_ctx))

        # High: dynamic mode variable in dbOpenCellViewByType MUST be treated as potential overwrite
        dyn_mode = 'mode = "w"\ndbOpenCellViewByType("work" "other" "schematic" "schematic" mode)'
        issue3 = skill_guard.skill_guard_issue(dyn_mode, empty_ctx)
        self.assertIsNotNone(issue3)
        self.assertEqual(issue3["code"], "SKILL_OVERWRITE_DENIED")
        self.assertEqual(issue3["target"], "work/other/schematic")

        # Safe literal "r" / "a" / nil modes still allowed
        self.assertIsNone(skill_guard.skill_guard_issue('dbOpenCellViewByType("work" "other" "schematic" "schematic" "r")', empty_ctx))
        self.assertIsNone(skill_guard.skill_guard_issue('dbOpenCellViewByType("work" "other" "schematic" "schematic" "a")', empty_ctx))

if __name__ == "__main__":
    unittest.main()
