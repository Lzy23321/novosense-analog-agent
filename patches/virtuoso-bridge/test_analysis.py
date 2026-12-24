"""Exercise the installed wheel without connecting to a live Virtuoso."""
from contextlib import redirect_stderr
from io import StringIO
from unittest import TestCase, main
from unittest.mock import Mock

from virtuoso_bridge.models import ExecutionStatus, VirtuosoResult
from virtuoso_bridge.virtuoso.maestro import MaestroOps, inspect_analysis
from virtuoso_bridge.virtuoso.requests import RequestRecoveryError


def response(output):
    return VirtuosoResult(status=ExecutionStatus.SUCCESS, output=output)


# Arbitrary names exercise the same logic as AC/STB, including selectors,
# inactive data, distinct options, nil formatting and list-valued aliases.
READBACK = '''("sub-version IC26.1-64b.42" "spectre" "demo" ("demo")
 (("mode" "Auto") ("sample" "secretValue") ("old" "12") ("nested" ("private")) ("x" "1")
  ("device" "/private") ("devices" ("/private")) ("alias" "/private") ("flag" "on"))
 (("x" "1.0") ("device" nil) ("devices" "[/private]"))
 (("flag" "on"))
 (("mode" ("Auto" "Manual")) ("sample" nil) ("old" nil) ("device" nil) ("alias" nil) ("x" nil)))'''
OPTIONS = '(("sample" "secretValue") ("mode" "Auto") ("device" "/private"))'


class AnalysisFeedback(TestCase):
    def setUp(self):
        self.client = Mock()
        self.ops = MaestroOps(self.client)
        self.call = self.client.execute_skill
        self.stderr = StringIO()
        self.enterContext(redirect_stderr(self.stderr))

    def test_inspect_is_a_single_scoped_read(self):
        self.call.return_value = response(READBACK)
        state = inspect_analysis(self.client, 'a"b', "demo", session="private", timeout=3)
        self.call.assert_called_once()
        code = self.call.call_args.args[0]
        self.assertTrue(code.startswith("let(("))
        self.assertNotIn("maeSet", code)
        self.assertEqual(code.count('?session "private"'), 3)
        self.assertEqual(code.count(r'"a\"b"'), 3)
        self.assertEqual(self.call.call_args.kwargs, dict(timeout=3, retry_connect=False))
        self.assertTrue(state["enabled"])
        self.assertEqual(state["configured"]["nested"], ["private"])
        self.assertEqual(state["field_choices"]["mode"], ["Auto", "Manual"])
        self.assertIsNone(state["sim_fields"]["device"])
        self.assertEqual(state["options"]["flag"], "on")
        self.assertEqual(self.stderr.getvalue(), "")

    def test_notice_is_immediate_private_and_scoped_to_this_write(self):
        self.call.side_effect = [response(" t\n"), response(READBACK)]
        self.assertEqual(self.ops.set_analysis("private", "demo", session="secret", options=OPTIONS), " t\n")
        write, read = self.call.call_args_list
        self.assertIn("maeSetAnalysis", write.args[0])
        self.assertFalse(write.kwargs["retry_connect"])
        self.assertNotIn("maeSet", read.args[0])
        self.assertNotIn("secretValue", read.args[0])
        self.assertIn('?session "secret"', read.args[0])
        self.assertLessEqual(read.kwargs["timeout"], 2)
        note = self.stderr.getvalue()
        for word in ("sample", "ASI", "inspect_analysis", "eda_api", "instance_id", "demo", "spectre"):
            self.assertIn(word, note)
        for word in ("secret", "private", "device", "mode", "old"):
            self.assertNotIn(word, note)

    def test_selectors_aliases_options_and_formatting_are_quiet(self):
        self.call.side_effect = [response("t"), response(READBACK)]
        opts = '(("mode" "Auto") ("device" "/private") ("alias" "/private") ("x" "1") ("flag" "on"))'
        self.assertEqual(self.ops.set_analysis("t", "demo", options=opts), "t")
        self.assertEqual(self.call.call_count, 2)
        self.assertEqual(self.stderr.getvalue(), "")

    def test_mae_text_difference(self):
        self.call.side_effect = [response("t"), response(READBACK)]
        self.ops.set_analysis("t", "demo", options='(("x" "private"))')
        self.assertIn("x 的配置回读文本", self.stderr.getvalue())
        self.assertNotIn("private", self.stderr.getvalue())

    def test_only_confirmed_enabled_writes_with_options_need_a_read(self):
        for result, opts, enable in [("nil", OPTIONS, True), ("", OPTIONS, True),
                                     ("t", OPTIONS, False), ("t", "", True)]:
            self.call.reset_mock()
            self.call.return_value = response(result)
            self.assertEqual(self.ops.set_analysis("t", "demo", options=opts, enable=enable), result)
            self.call.assert_called_once()
        self.assertEqual(self.stderr.getvalue(), "")

    def test_unknown_write_retains_recovery_handle_without_replay(self):
        handle = dict(virtuoso_pid=123, request_id="a" * 32, daemon_instance="b" * 32)
        self.call.return_value = VirtuosoResult(status=ExecutionStatus.ERROR, errors=["unknown"],
                                                metadata={"request_handle": handle})
        with self.assertRaises(RequestRecoveryError) as caught:
            self.ops.set_analysis("t", "demo", options=OPTIONS)
        self.assertEqual(caught.exception.handle.model_dump(), handle)
        self.call.assert_called_once()
        self.assertEqual(self.stderr.getvalue(), "")

    def test_read_or_stderr_failure_does_not_change_result(self):
        for failure in (TimeoutError("private"), response('(("private"')):
            self.call.reset_mock()
            self.call.side_effect = [response("t"), failure]
            self.assertEqual(self.ops.set_analysis("t", "demo", options=OPTIONS), "t")
            self.assertEqual(self.call.call_count, 2)
        self.assertNotIn("private", self.stderr.getvalue())
        self.assertIn("未能核对", self.stderr.getvalue())
        self.call.side_effect = [response("t"), response(READBACK)]
        with redirect_stderr(Mock(write=Mock(side_effect=BrokenPipeError))):
            self.assertEqual(self.ops.set_analysis("t", "demo", options=OPTIONS), "t")


if __name__ == "__main__":
    main()
