"""SKILL transport policy. The builder embeds this prefix into standalone
daemons (including Python 2.7). Keep it ASCII-only and dependency-free.
"""
import re

_SKILL_BAD = re.compile(r"[^\x20-\x7e\t\r\n]")
# Derive the C-level fast path from exactly the same policy as diagnostics.
_SKILL_ALLOWED = bytes(bytearray(i for i in range(128) if not _SKILL_BAD.search(chr(i))))
_SKILL_EVENTS = re.compile(r'[";\\/*\r\n]')


def _skill_context(text, end, state="code"):
    # Only inspect the valid prefix on failure. Comments and strings change
    # the hint, never the whitelist. Consume both characters of delimiters.
    skip = -1
    for event in _SKILL_EVENTS.finditer(text, 0, end):
        i = event.start()
        if i < skip:
            continue
        c = text[i]
        if state == "line_comment":
            if c in "\r\n":
                state = "code"
        elif state == "block_comment":
            if text.startswith("*/", i):
                state = "code"
                skip = i + 2
        elif c == "\\":
            skip = i + 2
        elif c == '"':
            state = "code" if state == "string" else "string"
        elif state == "code":
            if c == ";":
                state = "line_comment"
            elif text.startswith("/*", i):
                state = "block_comment"
                skip = i + 2
    return state, skip > end


def skill_ascii_issue(text, state="code", kind="source"):
    # The temporary byte buffers are bounded. Nothing is ever rewritten or
    # sent from this probe. Older daemon interpreters use the regex directly.
    if (128 <= len(text) <= 65536 and hasattr(text, "isascii") and text.isascii()
            and not text.encode("ascii").translate(None, _SKILL_ALLOWED)):
        return None
    bad = _SKILL_BAD.search(text)
    if bad is None:
        return None
    i = bad.start()
    line = 1 + text.count("\n", 0, i) + text.count("\r", 0, i) - text.count("\r\n", 0, i)
    column = i - max(text.rfind("\n", 0, i), text.rfind("\r", 0, i))
    point = ord(text[i])
    # Narrow Python 2 builds expose a supplementary character as two units.
    if 0xD800 <= point <= 0xDBFF and i + 1 < len(text):
        low = ord(text[i + 1])
        if 0xDC00 <= low <= 0xDFFF:
            point = 0x10000 + ((point - 0xD800) << 10) + low - 0xDC00
    return {"code": "SKILL_INVALID_CHAR", "line": line, "column": column,
            "codepoint": "U+%04X" % point, "context": "string" if kind == "string" else _skill_context(text, i, state)[0]}


def skill_ascii_message(issue):
    return ("%(code)s: %(codepoint)s at line %(line)d, column %(column)d (%(context)s). "
            "Use printable ASCII, TAB, CR or LF only.") % issue


# SDK only
def _rejected(issue):
    from virtuoso_bridge.models import ExecutionStatus, VirtuosoResult

    hints = {
        "code": "请改用半角英文字符并移除 BOM、零宽字符和其他控制符。",
        "string": "请使用 ASCII 字符串和路径，中文说明请放到 Python 侧。",
        "line_comment": "请将行注释改为英文，或移到 SKILL 源码之外。",
        "block_comment": "请将块注释改为英文，或移到 SKILL 源码之外。",
    }
    return VirtuosoResult(status=ExecutionStatus.ERROR,
                          errors=[skill_ascii_message(issue) + " " + hints[issue["context"]]],
                          metadata=dict(issue, request_sent=False, outcome="not_started"))


def reject_skill(text, kind="source"):
    issue = skill_ascii_issue(text, kind=kind)
    return _rejected(issue) if issue else None


def _locate_file_issue(source):
    # Revisit a rejected file in bounded blocks. TextIO normalizes CRLF and
    # CR to LF. One lookahead character handles split escapes and /* or */.
    source.seek(0)
    carry, state = "", "code"
    lines = column_offset = 0
    while chunk := source.read(65536):
        text = carry + chunk
        issue = skill_ascii_issue(text, state)
        if issue:
            if issue["line"] == 1:
                issue["column"] += column_offset
            issue["line"] += lines
            return _rejected(issue)
        state, consumed = _skill_context(text, len(text) - 1, state)
        carry = "" if consumed else text[-1:]
        prefix = text if consumed else text[:-1]
        lines += prefix.count("\n")
        last = prefix.rfind("\n")
        column_offset = len(prefix) - last - 1 if last >= 0 else column_offset + len(prefix)
    raise OSError("SKILL file changed during validation")


def reject_il(path):
    """Check the path and any local source before opening a view or uploading."""
    from pathlib import Path
    from virtuoso_bridge.models import ExecutionStatus, VirtuosoResult

    path = Path(path)
    invalid = reject_skill(str(path), kind="string")
    if invalid is not None:
        return invalid
    try:
        # A remote-only reference has no local payload. Its load command
        # still goes through execute_skill like every other command.
        if not path.is_file():
            return None
        with path.open(encoding="utf-8") as source:
            while chunk := source.read(65536):
                if not chunk.isascii() or chunk.encode("ascii").translate(None, _SKILL_ALLOWED):
                    return _locate_file_issue(source)
    except (OSError, UnicodeError) as error:
        return VirtuosoResult(status=ExecutionStatus.ERROR,
                              errors=["SKILL_SOURCE_UNREADABLE: 无法按 UTF-8 读取 SKILL 文件，请检查权限和编码。"],
                              metadata={"code": "SKILL_SOURCE_UNREADABLE", "reason": type(error).__name__,
                                        "request_sent": False, "outcome": "not_started"})
    return None
