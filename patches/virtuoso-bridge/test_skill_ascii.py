"""Regression checks against the installed offline wheel, without a live CIW."""
import io
import json
import os
from pathlib import Path
import secrets
import socket
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from unittest.mock import Mock, patch

from virtuoso_bridge import VirtuosoClient, cli, daemon_auth, skill_ascii
from virtuoso_bridge.models import ExecutionStatus, VirtuosoResult
from virtuoso_bridge.virtuoso.basic import bridge


class SkillAscii(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="ns-skill-ascii-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.client = VirtuosoClient(daemon_token="test", log_to_ciw=False)

    def test_wire_characters_and_locations(self):
        for n in range(256):
            issue = skill_ascii.skill_ascii_issue(chr(n))
            self.assertEqual(issue is None, 32 <= n <= 126 or n in (9, 10, 13))
        for size in (127, 128, 1024, 65536, 65537):
            source = "a" * (size - 1)
            self.assertIsNone(skill_ascii.skill_ascii_issue(source + "~"))
            for invalid in ("\v", "\x00", "\x7f", "中"):
                self.assertEqual(skill_ascii.skill_ascii_issue(source + invalid)["column"], size)
        for source, point, line, col, context in [
            ("\ufeffx", "FEFF", 1, 1, "code"),
            (";中文", "4E2D", 1, 2, "line_comment"),
            ('"a\\";/*\u00a0', "00A0", 1, 8, "string"),
            ("; ignored\r\n\t/*\r\n;\u200b", "200B", 3, 2, "block_comment"),
            ('/* " */\r\\;，', "FF0C", 2, 3, "code"),
            ('"ok"\n\t😀', "1F600", 2, 2, "code"),
            (";\r\n\x0b", "000B", 2, 1, "code"),
            (";\ud83d\ude00", "1F600", 1, 2, "line_comment"),
            ("\ud83d", "D83D", 1, 1, "code"),
            ("a\x00", "0000", 1, 2, "code"),
        ]:
            self.assertEqual(skill_ascii.skill_ascii_issue(source + "tail中文"), {
                "code": "SKILL_INVALID_CHAR", "codepoint": "U+" + point,
                "line": line, "column": col, "context": context,
            })

    def test_no_guard_network_or_view_side_effects(self):
        client = self.client
        client.dialogs = Mock(enabled=True, protect_inflight=True)
        with patch.object(client, "_execute_skill_unguarded") as send, \
                patch.object(client.requests, "_execute") as submit, \
                patch.object(client, "open_cell_view") as view, \
                patch.object(client, "_prepare_il_path") as upload:
            source = self.root / "test.il"
            source.write_bytes('/*\r\nprivate-input中文 */'.encode())
            batch = client.execute_operations(["1", "\v2"])
            self.assertEqual(batch.metadata["operation_index"], 2)
            for result in [batch, client.execute_skill('("private-input中文")'),
                           client.load_il(source), client.load_il(self.root / "中文.il"),
                           client.run_il_file(source, "lib", "cell")]:
                self.assertEqual(result.status, ExecutionStatus.ERROR)
                self.assertEqual(result.metadata["code"], "SKILL_INVALID_CHAR")
                self.assertEqual(result.metadata["outcome"], "not_started")
                self.assertIs(result.metadata["request_sent"], False)
                self.assertNotIn("private-input", str(result))
            self.assertEqual(client.load_il(source).metadata["context"], "block_comment")
            self.assertEqual(client.load_il(source).metadata["line"], 2)
            source.write_bytes(b"bad\xff")
            self.assertEqual(client.load_il(source).metadata["code"], "SKILL_SOURCE_UNREADABLE")
            for method in (send, submit, view, upload, client.dialogs.preflight):
                method.assert_not_called()

    def test_paths_and_chunk_boundaries(self):
        path = self.root / "file.il"
        with patch.object(Path, "mkdir") as mkdir:
            for result in (self.client.load_il(self.root / 'a;"中文.il'),
                           self.client.screenshot(target='a;"中文')):
                self.assertEqual(result.metadata["context"], "string")
                self.assertEqual(result.metadata["codepoint"], "U+4E2D")
            mkdir.assert_not_called()
        path.write_bytes(b"x" * 200000)
        with patch.object(skill_ascii, "_skill_context") as context:
            self.assertIsNone(skill_ascii.reject_il(path))
            context.assert_not_called()
        for start, end in [("/", "*中"), ("/*", "/中"), ('"\\', '";中'), (";", "\r\n中"),
                           ("/*x*", "/中"), (";", "x" * 65538 + "中"), (";", "中")]:
            text = "a" * (65536 - len(start)) + start + end
            path.write_bytes(text.encode())
            expected = skill_ascii.skill_ascii_issue(text)
            got = skill_ascii.reject_il(path).metadata
            self.assertEqual({key: got[key] for key in expected}, expected)

    def test_ascii_passes_unchanged_and_output_is_unrestricted(self):
        text = 'printf("data")\r\n\t; OK\n'
        ok = VirtuosoResult(status=ExecutionStatus.SUCCESS, output="中文")
        with patch.object(self.client, "_execute_skill_unguarded", return_value=ok) as send:
            self.assertEqual(self.client.execute_skill(text).output, "中文")
            send.assert_called_once_with(text, None, retry_connect=True)

    def test_cli_uses_original_lines_before_wrapping(self):
        path = self.root / "input.il"
        path.write_text("a\n;中文", encoding="utf-8")
        with patch.object(VirtuosoClient, "from_env") as connect, patch.object(sys, "stdin", io.StringIO("a\n;中文")):
            for call in [lambda: cli.cli_eval(skill=None, stdin=True), lambda: cli.cli_load(file=str(path))]:
                with redirect_stdout(io.StringIO()) as output:
                    self.assertEqual(call(), 1)
                self.assertEqual(json.loads(output.getvalue())["metadata"]["line"], 2)
            self.assertEqual(cli.cli_eval(skill="\v", stdin=False, quiet=True), 1)
            connect.assert_not_called()

    def test_authenticated_daemon(self):
        resources = Path(bridge.__file__).parent / "resources"
        shared = Path(skill_ascii.__file__).read_text().split("# SDK only")[0]
        for version in ("27", "3"):
            path = resources / ("ramic_bridge_daemon_" + version + ".py")
            self.assertIn(shared, path.read_text())
        # Import without touching the caller's descriptor flags, home or network.
        env = {"HOME": str(self.root), "RB_TOKEN_PATH": str(self.root / "token")}
        with patch.dict(os.environ, env, clear=True), patch.object(sys, "argv", [str(path), "127.0.0.1", "0"]), \
                patch("fcntl.fcntl", return_value=0):
            from virtuoso_bridge.virtuoso.basic.resources import ramic_bridge_daemon_3 as daemon
        for name, reason in (("a;中", r"U\+4E2D.*\(string\)"), ("a\nb", "Invalid newline")):
            directory = self.root / name
            directory.mkdir()
            with patch.object(tempfile, "tempdir", str(directory)):
                with self.assertRaisesRegex(daemon.RequestNotStarted, reason):
                    daemon._prepare_skill("1\n2")
                self.assertEqual(list(directory.iterdir()), [])
        token = daemon.BRIDGE_TOKEN
        instance = daemon._RECOVERY.instance_id
        request_id = secrets.token_hex(16)

        def exchange(skill="", op=None, authenticated=True):
            nonce = secrets.token_hex(16)
            payload = {"proto": 1, "nonce": nonce}
            if op == "hello":
                payload.update(op=op, mac=daemon_auth.hello_mac(token, nonce=nonce))
            elif op:
                fields = dict(op=op, request_id=request_id, daemon_instance=instance, skill=skill)
                payload.update(**fields, mac=daemon_auth.recoverable_mac(token, nonce=nonce, **fields))
            else:
                payload.update(skill=skill, timeout=5, mac=daemon_auth.request_mac(token, nonce=nonce, skill=skill, timeout=5))
            if not authenticated:
                payload.pop("mac")
            sender, receiver = socket.socketpair()
            with sender, receiver:
                sender.settimeout(2)
                sender.sendall(json.dumps(payload).encode())
                sender.shutdown(socket.SHUT_WR)
                daemon.handle_external_connection(receiver, None)
                with sender.makefile("rb") as stream:
                    raw = stream.read()
                return daemon_auth.verify_response_bytes(raw, token, nonce) if authenticated else raw

        with patch.object(daemon, "_transmit_and_read", return_value=b"\x023") as send, \
                patch.object(daemon._RECOVERY, "submit") as enqueue, \
                patch.object(daemon._RECOVERY, "try_begin_legacy", wraps=daemon._RECOVERY.try_begin_legacy) as begin:
            self.assertEqual(json.loads(exchange(op="hello")[1:])["daemon_instance"], instance)
            self.assertTrue(exchange("中", authenticated=False).startswith(b"\x15AuthError"))
            for text in (";中文", '"\u200b"', "x\n/*中*/", "\ufeff", "\x00"):
                legacy = exchange(text)
                self.assertTrue(legacy.startswith(b"\x15SKILL_INVALID_CHAR"))
                reply = json.loads(exchange(text, "submit")[1:])
                self.assertEqual(reply["state"], "rejected")
                self.assertEqual(reply["diagnostic"], legacy[1:].decode("ascii"))
            self.assertNotEqual(json.loads(exchange(op="receipt")[1:])["state"], "running")
            begin.assert_not_called()
            enqueue.assert_not_called()
            send.assert_not_called()
            self.assertEqual(exchange("1+2"), b"\x023")
            send.assert_called_once_with("1+2", 5)
            enqueue.return_value = {"state": "running"}
            self.assertEqual(json.loads(exchange("1+2", "submit")[1:])["state"], "running")
            enqueue.assert_called_once()


if __name__ == "__main__":
    unittest.main()
