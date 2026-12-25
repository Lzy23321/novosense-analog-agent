"""Virtuoso SKILL throat guard for Novosense review modes.

The offline builder embeds the shared top section into standalone
daemons (including Python 2.7). Keep it ASCII-only and dependency-free.
"""
import json
import os
import re
import threading

_GUARD_STR = (str, unicode) if str is bytes else (str,)  # noqa: F821
_GUARD_DRAFT_RE = re.compile(r"^.+__ai_draft_[A-Za-z0-9_-]+$")
_GUARD_SHELL_ESCAPE = frozenset([
    "sh", "system", "csh", "ipcBeginProcess", "ipcBatchProcess",
])
_GUARD_MAESTRO_DELETE = frozenset([
    "axlRemoveTest", "maeDeleteTest",
    "axlRemoveHistoryEntry", "maeDeleteHistory", "axlDeleteHistoryEntry",
])
_GUARD_IDENT_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_?]*")


def _guard_is_str(value):
    return isinstance(value, _GUARD_STR)


def _guard_is_draft_cell(cell):
    return _guard_is_str(cell) and bool(_GUARD_DRAFT_RE.match(cell))


def _guard_tokenize_skill(text):
    """Yield (kind, value, line, col, start, end) outside comments and escapes."""
    tokens = []
    n = len(text)
    i = 0
    line = 1
    line_start = 0
    while i < n:
        c = text[i]
        if c == "\n":
            line += 1
            i += 1
            line_start = i
            continue
        if c == "\r":
            line += 1
            i += 2 if (i + 1 < n and text[i + 1] == "\n") else 1
            line_start = i
            continue
        if c in " \t\f\v":
            i += 1
            continue
        if c == ";":
            while i < n and text[i] not in "\r\n":
                i += 1
            continue
        if c == "/" and i + 1 < n and text[i + 1] == "*":
            i += 2
            while i + 1 < n and not (text[i] == "*" and text[i + 1] == "/"):
                if text[i] == "\n":
                    line += 1
                    line_start = i + 1
                i += 1
            i = min(n, i + 2)
            continue
        start = i
        col = i - line_start + 1
        if c == '"':
            i += 1
            buf = []
            while i < n:
                ch = text[i]
                if ch == "\\" and i + 1 < n:
                    buf.append(text[i + 1])
                    i += 2
                    continue
                if ch == '"':
                    i += 1
                    break
                if ch == "\n":
                    line += 1
                    line_start = i + 1
                buf.append(ch)
                i += 1
            tokens.append(("str", "".join(buf), line, col, start, i))
            continue
        if c in "()=":
            tokens.append(("punct", c, line, col, start, i + 1))
            i += 1
            continue
        m = _GUARD_IDENT_RE.match(text, i)
        if m:
            tokens.append(("ident", m.group(0), line, col, start, m.end()))
            i = m.end()
            continue
        i += 1
    return tokens


def _guard_is_c_call(tokens, idx):
    """True when tokens[idx] is an ident immediately followed by '(' (C-style SKILL call)."""
    return (
        idx + 1 < len(tokens)
        and tokens[idx][0] == "ident"
        and tokens[idx + 1][0] == "punct"
        and tokens[idx + 1][1] == "("
        and tokens[idx][5] == tokens[idx + 1][4]
    )


def _guard_extract_call_args(tokens, open_paren_idx):
    """Return (top_level_arg_slices, close_paren_idx) for tokens[open_paren_idx] == '('."""
    args = []
    cur = []
    depth = 1
    i = open_paren_idx + 1
    n = len(tokens)
    while i < n and depth > 0:
        kind, val = tokens[i][0], tokens[i][1]
        if kind == "punct" and val == "(":
            if depth == 1 and cur:
                is_attached_call = (
                    len(cur) == 1
                    and cur[0][0] == "ident"
                    and cur[0][5] == tokens[i][4]
                )
                if not is_attached_call:
                    args.append(cur)
                    cur = []
            depth += 1
            cur.append(tokens[i])
        elif kind == "punct" and val == ")":
            depth -= 1
            if depth == 0:
                if cur:
                    args.append(cur)
                return args, i
            cur.append(tokens[i])
            if depth == 1:
                args.append(cur)
                cur = []
        else:
            if depth == 1:
                if cur and not (kind == "punct" and val == "="):
                    args.append(cur)
                    cur = []
                cur.append(tokens[i])
            else:
                cur.append(tokens[i])
        i += 1
    if cur:
        args.append(cur)
    return args, n - 1


def _guard_dd_get_obj_target(arg_tokens):
    """Parse `ddGetObj("lib" ["cell" ["view"]])` -> (lib, cell, view) or None."""
    if len(arg_tokens) < 3:
        return None
    if _guard_is_c_call(arg_tokens, 0) and arg_tokens[0][1] == "ddGetObj":
        inner, end_i = _guard_extract_call_args(arg_tokens, 1)
        if end_i != len(arg_tokens) - 1:
            return None
    elif (arg_tokens[0][1] == "("
          and arg_tokens[1][0] == "ident"
          and arg_tokens[1][1] == "ddGetObj"
          and not _guard_is_c_call(arg_tokens, 1)):
        raw_inner, end_i = _guard_extract_call_args(arg_tokens, 0)
        if end_i != len(arg_tokens) - 1:
            return None
        inner = raw_inner[1:]
    else:
        return None
    vals = []
    for slot in inner[:3]:
        if len(slot) == 1 and slot[0][0] == "str":
            vals.append(slot[0][1])
        elif len(slot) == 1 and slot[0][0] == "ident" and slot[0][1] == "nil":
            vals.append(None)
        else:
            vals.append(False)
    while len(vals) < 3:
        vals.append(None)
    if not _guard_is_str(vals[0]):
        return None
    cell = vals[1] if _guard_is_str(vals[1]) else None
    view = vals[2] if _guard_is_str(vals[2]) else None
    if vals[1] is False or vals[2] is False:
        return None
    return (vals[0], cell, view)


def _guard_norm_opt(value):
    return value if _guard_is_str(value) and value else None


def _guard_is_approved(approved_targets, op, lib=None, cell=None, view=None, name=None):
    """Require exact structural target equality; unresolved targets never pass."""
    if not isinstance(approved_targets, list):
        return False
    if op in ("delete_cellview", "overwrite_cellview"):
        n_lib = _guard_norm_opt(lib)
        n_cell = _guard_norm_opt(cell)
        n_view = _guard_norm_opt(view)
        if n_lib is None or n_cell is None:
            return False
        for item in approved_targets:
            if not isinstance(item, dict) or item.get("op") != op:
                continue
            if (_guard_norm_opt(item.get("lib")) == n_lib
                    and _guard_norm_opt(item.get("cell")) == n_cell
                    and _guard_norm_opt(item.get("view")) == n_view):
                return True
        return False

    if op in ("delete_maestro", "unlock_maestro"):
        n_name = _guard_norm_opt(name)
        if n_name is None:
            return False
        for item in approved_targets:
            if not isinstance(item, dict) or item.get("op") != op:
                continue
            if _guard_norm_opt(item.get("name")) == n_name:
                return True
        return False

    return False


def _guard_is_verified_new(verified_new, lib, cell, view):
    if not isinstance(verified_new, list) or not (lib and cell and view):
        return False
    for entry in verified_new:
        if isinstance(entry, (list, tuple)) and len(entry) == 3:
            if entry[0] == lib and entry[1] == cell and entry[2] == view:
                return True
    return False


def _guard_last_str_arg(args):
    found = None
    for slot in (args or []):
        if len(slot) == 1 and slot[0][0] == "str":
            found = slot[0][1]
    return found


def _guard_slot_str(args, idx):
    if not args or idx >= len(args):
        return None
    slot = args[idx]
    if len(slot) == 1 and slot[0][0] == "str":
        return slot[0][1]
    return None


def skill_guard_issue(text, review_context):
    """Inspect SKILL source under review_context. Returns issue dict or None."""
    if not isinstance(review_context, dict):
        return None
    mode = review_context.get("mode")
    if mode not in ("balanced", "strict"):
        return None
    approved = review_context.get("approved_targets") or []
    verified_new = review_context.get("verified_new") or []
    tokens = _guard_tokenize_skill(text)
    n = len(tokens)
    dd_vars = {}
    scope_stack = []

    i = 0
    while i < n:
        kind, val, line, col = tokens[i][0], tokens[i][1], tokens[i][2], tokens[i][3]

        # Track paren scopes so only unconditional top-level / progn assignments bind dd_vars.
        if kind == "punct" and val == "(":
            is_seq_paren = False
            if i > 0 and _guard_is_c_call(tokens, i - 1) and tokens[i - 1][1] == "progn":
                is_seq_paren = True
            elif (not (i > 0 and _guard_is_c_call(tokens, i - 1))
                  and i + 1 < n and tokens[i + 1][0] == "ident" and tokens[i + 1][1] == "progn"
                  and not _guard_is_c_call(tokens, i + 1)):
                is_seq_paren = True
            scope_stack.append("seq" if is_seq_paren else "branch")
        elif kind == "punct" and val == ")":
            if scope_stack:
                scope_stack.pop()
            i += 1
            continue

        in_sequential_scope = all(s == "seq" for s in scope_stack)

        # Assignment tracking: ALWAYS invalidate any stale binding on reassignment;
        # ONLY bind in provably sequential (non-branch, non-local) scope, and never skip RHS.
        if kind == "ident" and i + 1 < n and tokens[i + 1][0] == "punct" and tokens[i + 1][1] == "=":
            dd_vars.pop(val, None)
            if in_sequential_scope:
                if i + 3 < n and _guard_is_c_call(tokens, i + 2) and tokens[i + 2][1] == "ddGetObj":
                    _, end_i = _guard_extract_call_args(tokens, i + 3)
                    target = _guard_dd_get_obj_target(tokens[i + 2:end_i + 1])
                    if target is not None:
                        dd_vars[val] = target
                elif (i + 3 < n and tokens[i + 2][1] == "("
                      and tokens[i + 3][0] == "ident" and tokens[i + 3][1] == "ddGetObj"
                      and not _guard_is_c_call(tokens, i + 3)):
                    _, end_i = _guard_extract_call_args(tokens, i + 2)
                    target = _guard_dd_get_obj_target(tokens[i + 2:end_i + 1])
                    if target is not None:
                        dd_vars[val] = target
            i += 2
            continue

        fn_name = None
        fn_line, fn_col = line, col
        args = None
        if _guard_is_c_call(tokens, i):
            fn_name = val
            args, _ = _guard_extract_call_args(tokens, i + 1)
        elif (kind == "punct" and val == "("
              and not (i > 0 and _guard_is_c_call(tokens, i - 1))
              and i + 1 < n and tokens[i + 1][0] == "ident"
              and not _guard_is_c_call(tokens, i + 1)):
            fn_name = tokens[i + 1][1]
            fn_line, fn_col = tokens[i + 1][2], tokens[i + 1][3]
            raw_args, _ = _guard_extract_call_args(tokens, i)
            args = raw_args[1:] if len(raw_args) > 1 else []

        if fn_name:
            if fn_name == "setq" and args and len(args[0]) == 1 and args[0][0][0] == "ident":
                var_name = args[0][0][1]
                dd_vars.pop(var_name, None)
                # Note: if Lisp `(setq ...)` pushed "branch" on `(`, check outer scope excluding this paren.
                setq_seq = (
                    all(s == "seq" for s in scope_stack[:-1])
                    if (kind == "punct" and val == "(")
                    else in_sequential_scope
                )
                if setq_seq and len(args) >= 2:
                    target = _guard_dd_get_obj_target(args[1])
                    if target is not None:
                        dd_vars[var_name] = target

            if fn_name in ("let", "letseq", "prog") and args:
                # Shadowed local variables must invalidate any outer binding.
                for tok in args[0]:
                    if tok[0] == "ident":
                        dd_vars.pop(tok[1], None)

            if fn_name in _GUARD_SHELL_ESCAPE:
                return {
                    "code": "SKILL_SHELL_ESCAPE_DENIED",
                    "line": fn_line, "column": fn_col, "function": fn_name,
                    "detail": "Host shell call '%s' inside SKILL is blocked in review mode." % fn_name,
                }

            if fn_name == "ddDeleteObj":
                target = None
                if args and len(args) >= 1:
                    first = args[0]
                    target = _guard_dd_get_obj_target(first)
                    if target is None and len(first) == 1 and first[0][0] == "ident":
                        target = dd_vars.get(first[0][1])
                if target is not None and target[0] and target[1] is None and target[2] is None:
                    return {
                        "code": "SKILL_LIBRARY_DELETE_DENIED",
                        "line": fn_line, "column": fn_col, "function": fn_name,
                        "target": target[0],
                        "detail": "Deleting entire Virtuoso library '%s' via ddDeleteObj is forbidden." % target[0],
                    }
                lib = target[0] if target else None
                cell = target[1] if target else None
                view = target[2] if target else None
                if not _guard_is_draft_cell(cell) and not _guard_is_approved(approved, "delete_cellview", lib, cell, view):
                    label = "/".join([x for x in (lib, cell, view) if x]) or "unknown"
                    return {
                        "code": "SKILL_DELETE_DENIED",
                        "line": fn_line, "column": fn_col, "function": fn_name,
                        "target": label,
                        "detail": "Unapproved ddDeleteObj on '%s'. Request explicit review approval first." % label,
                    }

            if fn_name == "dbDeleteCellView":
                lib = _guard_slot_str(args, 0)
                cell = _guard_slot_str(args, 1)
                view = _guard_slot_str(args, 2)
                if not _guard_is_draft_cell(cell) and not _guard_is_approved(approved, "delete_cellview", lib, cell, view):
                    label = "/".join([x for x in (lib, cell, view) if x]) or "unknown"
                    return {
                        "code": "SKILL_DELETE_DENIED",
                        "line": fn_line, "column": fn_col, "function": fn_name,
                        "target": label,
                        "detail": "Unapproved dbDeleteCellView on '%s'. Request explicit review approval first." % label,
                    }

            if fn_name in _GUARD_MAESTRO_DELETE:
                target_name = _guard_last_str_arg(args)
                if not _guard_is_approved(approved, "delete_maestro", name=target_name):
                    return {
                        "code": "SKILL_MAESTRO_DELETE_DENIED",
                        "line": fn_line, "column": fn_col, "function": fn_name,
                        "target": target_name or "unknown",
                        "detail": "Unapproved Maestro deletion via '%s' on '%s'." % (fn_name, target_name or "unknown"),
                    }

            if fn_name == "axlSetHistoryEntryLocked":
                has_nil = any(len(a) == 1 and a[0][0] == "ident" and a[0][1] == "nil" for a in (args or []))
                target_name = _guard_last_str_arg(args)
                if has_nil and not _guard_is_approved(approved, "unlock_maestro", name=target_name):
                    return {
                        "code": "SKILL_MAESTRO_UNLOCK_DENIED",
                        "line": fn_line, "column": fn_col, "function": fn_name,
                        "target": target_name or "unknown",
                        "detail": "Unapproved Maestro history unlock via axlSetHistoryEntryLocked on '%s'." % (target_name or "unknown"),
                    }

            if fn_name == "dbOpenCellViewByType":
                # 5+ args: slot 4 is mode; only literal "r", "a", or nil are guaranteed non-overwrite.
                # 4 args: also treat literal "w" in slot 3 as overwrite.
                is_potential_overwrite = False
                if args and len(args) >= 5:
                    mode_slot = args[4]
                    is_safe_mode = (
                        len(mode_slot) == 1
                        and (
                            (mode_slot[0][0] == "str" and mode_slot[0][1] in ("r", "a"))
                            or (mode_slot[0][0] == "ident" and mode_slot[0][1] == "nil")
                        )
                    )
                    is_potential_overwrite = not is_safe_mode
                elif args and len(args) == 4:
                    mode_slot = args[3]
                    is_potential_overwrite = (
                        len(mode_slot) == 1 and mode_slot[0][0] == "str" and mode_slot[0][1] == "w"
                    )
                if is_potential_overwrite:
                    lib = _guard_slot_str(args, 0)
                    cell = _guard_slot_str(args, 1)
                    view = _guard_slot_str(args, 2)
                    if (not _guard_is_draft_cell(cell)
                            and not _guard_is_approved(approved, "overwrite_cellview", lib, cell, view)
                            and not _guard_is_verified_new(verified_new, lib, cell, view)):
                        label = "/".join([x for x in (lib, cell, view) if x]) or "unknown"
                        return {
                            "code": "SKILL_OVERWRITE_DENIED",
                            "line": fn_line, "column": fn_col, "function": fn_name,
                            "lib": lib, "cell": cell, "view": view, "target": label,
                            "detail": "Unapproved overwrite or dynamic mode open via dbOpenCellViewByType on '%s'." % label,
                        }
        i += 1
    return None


def skill_guard_message(issue):
    code = issue.get("code", "SKILL_GUARD_DENIED")
    line = issue.get("line", 1)
    col = issue.get("column", 1)
    detail = issue.get("detail", "Blocked by Novosense Virtuoso review guard.")
    return "%s at line %d, column %d: %s" % (code, line, col, detail)


# SDK only -------------------------------------------------------------------

_GUARD_TLS = threading.local()


def active_review_context(verified_new=None):
    """Build active review_context from Host-injected env vars, or None outside review modes."""
    mode = (os.environ.get("DSH_NOVOSENSE_REVIEW_MODE") or "").strip().lower()
    if mode not in ("balanced", "strict"):
        return None
    raw_targets = os.environ.get("DSH_NOVOSENSE_APPROVED_TARGETS") or ""
    approved = []
    if raw_targets.strip():
        try:
            parsed = json.loads(raw_targets)
            if isinstance(parsed, list):
                approved = [x for x in parsed if isinstance(x, dict)]
        except Exception:
            approved = []
    ctx = {"mode": mode, "approved_targets": approved}
    if verified_new:
        ctx["verified_new"] = [list(x) for x in verified_new]
    return ctx


def current_verified_new():
    return getattr(_GUARD_TLS, "verified_new", None)


def set_current_verified_new(value):
    prev = getattr(_GUARD_TLS, "verified_new", None)
    _GUARD_TLS.verified_new = value
    return prev


def _escape_skill_str(value):
    return value.replace("\\", "\\\\").replace('"', '\\"')


def _probe_cellview_absent(client, lib, cell, view):
    """Verify via read-only ddGetObj whether cellview truly does not exist yet."""
    if client is None or getattr(_GUARD_TLS, "probing", False):
        return False
    if not (lib and cell and view):
        return False
    if not hasattr(client, "_execute_skill_unguarded"):
        return False
    probe = 'if(ddGetObj("%s" "%s" "%s") "EXISTS" "ABSENT")' % (
        _escape_skill_str(lib), _escape_skill_str(cell), _escape_skill_str(view),
    )
    _GUARD_TLS.probing = True
    try:
        res = client._execute_skill_unguarded(probe, timeout=5, retry_connect=False)
        out = (getattr(res, "output", "") or "").strip().strip('"')
        return out == "ABSENT"
    except Exception:
        return False
    finally:
        _GUARD_TLS.probing = False


def _guard_rejected(issue):
    from virtuoso_bridge.models import ExecutionStatus, VirtuosoResult

    return VirtuosoResult(
        status=ExecutionStatus.ERROR,
        errors=[skill_guard_message(issue)],
        metadata=dict(issue, request_sent=False, outcome="not_started"),
    )


def reject_skill_guard(text, client=None):
    """Return (rejected_result, verified_new_list). Rejected result is None when allowed."""
    ctx = active_review_context()
    if ctx is None:
        return None, []
    verified_new = []
    issue = None
    for _ in range(8):
        issue = skill_guard_issue(text, active_review_context(verified_new))
        if issue is None:
            return None, verified_new
        if (issue.get("code") == "SKILL_OVERWRITE_DENIED"
                and issue.get("lib") and issue.get("cell") and issue.get("view")
                and _probe_cellview_absent(client, issue["lib"], issue["cell"], issue["view"])):
            verified_new.append([issue["lib"], issue["cell"], issue["view"]])
            continue
        return _guard_rejected(issue), verified_new
    return _guard_rejected(issue), verified_new


def reject_guard_il(path, client=None):
    """Scan local .il file under active review mode before upload/load (fail-closed)."""
    if active_review_context() is None:
        return None
    from pathlib import Path

    is_remote = getattr(getattr(client, "_tunnel", None), "ssh_runner", None) is not None
    try:
        p = Path(path)
        if not p.exists():
            if is_remote:
                return None
            return _guard_rejected({
                "code": "SKILL_SOURCE_UNREADABLE",
                "line": 1, "column": 1, "function": "load_il",
                "detail": "Local .il file does not exist or cannot be inspected under review mode.",
            })
        if not p.is_file():
            return _guard_rejected({
                "code": "SKILL_SOURCE_UNREADABLE",
                "line": 1, "column": 1, "function": "load_il",
                "detail": "Local .il path is not a regular readable file.",
            })
        if p.stat().st_size > 2 * 1024 * 1024:
            return _guard_rejected({
                "code": "SKILL_SOURCE_TOO_LARGE",
                "line": 1, "column": 1, "function": "load_il",
                "detail": "Local .il file exceeds 2 MiB guard inspection limit.",
            })
        text = p.read_text(encoding="utf-8")
    except Exception as exc:
        return _guard_rejected({
            "code": "SKILL_SOURCE_UNREADABLE",
            "line": 1, "column": 1, "function": "load_il",
            "detail": "Could not inspect local .il file under review mode: %s" % exc,
        })
    rejected, _ = reject_skill_guard(text, client=client)
    return rejected
