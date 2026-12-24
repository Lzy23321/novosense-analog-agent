"""Read-only lookup for the packaged Bridge and the site's immutable FTS5 catalogs."""
from contextlib import closing
import hashlib
from importlib import metadata
import inspect
import json
import os
from pathlib import Path
import re
import sqlite3
import sys


def response(status, versions=(), hits=(), **extra):
    return dict(status=status, versions=list(versions), hits=list(hits), **extra)


def bridge(req):
    from virtuoso_bridge import VirtuosoClient

    dist = metadata.distribution("virtuoso-bridge")
    versions = [dist.version]
    if req.get("version", dist.version) != dist.version:
        return response("version_mismatch", versions)
    record = dist.read_text("RECORD") or ""
    archive = json.loads(dist.read_text("direct_url.json") or "{}").get("archive_info", {})
    digest = archive.get("hashes", {}).get("sha256")
    generation = ("wheel:" + digest if digest else "record:" + hashlib.sha256(record.encode()).hexdigest())
    info = dict(version=dist.version, generation=generation)
    if req["action"] == "versions":
        return response("ok", versions, **info)

    # The packaged constructor binds its domain facades locally. Never open a
    # daemon connection or perform getattr with a name supplied by the caller.
    client = VirtuosoClient()
    domains = [("client", client)] + [
        ("client." + key, value) for key, value in vars(client).items()
        if not key.startswith("_") and type(value).__module__.startswith("virtuoso_bridge.")
    ]
    query = req["term"].casefold()
    hits = []
    for prefix, obj in domains:
        for name, method in inspect.getmembers_static(type(obj)):
            if not (inspect.isfunction(method) or isinstance(method, (classmethod, staticmethod))):
                continue
            if name.startswith("_"):
                continue
            title = prefix + "." + name
            doc = inspect.getdoc(method) or ""
            exact = title.casefold() == query or title.casefold().endswith("." + query)
            if not exact and (req["action"] == "describe" or
                              not all(t in (title + " " + doc).casefold() for t in query.split())):
                continue
            try:
                signature = str(inspect.signature(method.__get__(obj, type(obj))))
            except (ValueError, TypeError):
                signature = " (signature unavailable)"
            hits.append((not exact, dict(kind="python", title=title, source=method.__module__,
                                          text=(title + signature + "\n" + doc).strip()[:1800])))
    hits.sort(key=lambda pair: pair[0])
    return response("ok" if hits else "no_match", versions, [h for _, h in hits[:req["limit"]]], **info)


def directories(ic):
    if ic and os.getenv("NOVOSENSE_CADENCE_INDEX_DIR"):
        roots = [Path(os.environ["NOVOSENSE_CADENCE_INDEX_DIR"])]
    else:
        roots = [Path(os.environ[key]) / ("cadence-index" if ic else "spectre-index")
                 for key in ("NOVOSENSE_SHARED_DIR", "NOVOSENSE_BASE_DIR") if os.getenv(key)]
    for root in dict.fromkeys(roots):
        if not root.is_absolute() or root.is_symlink() or not root.is_dir():
            continue
        databases = [root / "search.sqlite", *sorted(root.glob("*/search.sqlite"))]
        if not any(db.is_file() for db in databases):
            continue
        for db in databases:
            if db.is_file() and not db.is_symlink() and not db.parent.is_symlink():
                yield db, db.parent != root
        # The active shared catalog supersedes the packaged one as a unit, as for IC.
        return


def manifest(db, nested, ic):
    mirror = db.with_name("manifest.json")
    if mirror.is_symlink() or not mirror.is_file() or mirror.stat().st_size > 1048576:
        raise ValueError("invalid manifest")
    data = json.loads(mirror.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("invalid manifest")
    tag = data.get("ic_tag" if ic else "spectre_tag")
    root = data.get("install_root")
    if (not isinstance(tag, str) or not re.fullmatch(("IC" if ic else "SPECTRE") + r"[0-9][\w.-]{0,63}", tag)
            or ((nested or re.fullmatch(r"(IC|SPECTRE)[0-9][\w.-]*", db.parent.name)) and tag != db.parent.name)
            or not isinstance(root, str) or not Path(root).is_absolute() or (ic and root != data.get("cds_dir"))
            or not isinstance(data.get("generation"), str) or not data["generation"]
            or not re.fullmatch(r"[0-9a-f]{64}", str(data.get("doc_fingerprint")))):
        raise ValueError("invalid catalog identity")
    return tag, data


def lookup(con, req):
    # Quote FTS terms, including names that are themselves FTS operators.
    term = req["term"]
    tokens = re.findall(r"\w+", term)
    if not tokens or len(tokens) > 20:
        return []
    match = " ".join('"' + token + '"' for token in tokens)
    describe = req["action"] == "describe"
    sql = """SELECT kind,title,path,substr(body,1,2400),snippet(entries,-1,'','', '…',58)
             FROM entries WHERE entries MATCH ? AND kind IN ('doc','skill') """
    params = [match]
    if describe:
        sql += " AND title = ? COLLATE NOCASE "
        params.append(term)
    sql += """ORDER BY (title = ? COLLATE NOCASE) DESC, bm25(entries) LIMIT ?"""
    params += [term, req["limit"]]
    return [dict(kind=k, title=(t or "")[:200], source=(p or "")[:512],
                 text=((body if describe or k == "skill" else snippet) or "").strip()[:2400])
            for k, t, p, body, snippet in con.execute(sql, params)]


def check_identity(con, man):
    con.execute("PRAGMA trusted_schema=OFF")
    row = con.execute("SELECT value FROM index_metadata WHERE key='manifest'").fetchone()
    if not row or json.loads(row[0]) != man:
        raise ValueError("index generation mismatch")
    con.execute("SELECT title FROM entries LIMIT 0")


def catalog(req):
    ic = req["product"] == "virtuoso"
    entries, damaged = {}, 0
    for db, nested in directories(ic):
        try:
            tag, man = manifest(db, nested, ic)
            if req["action"] == "versions" and not req.get("version"):
                with closing(sqlite3.connect(db.as_uri() + "?mode=ro&immutable=1", uri=True)) as con:
                    check_identity(con, man)
            entries.setdefault(tag, {})[db.resolve()] = man
        except (ValueError, OSError, sqlite3.Error):
            damaged += 1
    versions = sorted(entries)
    if not versions:
        return response("invalid_index" if damaged else "missing_index")
    tag = req.get("version")
    if req.get("install_root"):
        root = str(Path(req["install_root"]).resolve(strict=True))
        if not tag:
            same_release = [v for v in versions if re.split(r"[._-]", v, 1)[0] == req["release"]]
            if not same_release:
                return response("version_mismatch", versions)
            matching = [v for v in same_release if any(m["install_root"] == root for m in entries[v].values())]
            if len(matching) != 1:
                return response("ambiguous_index" if matching else "installation_mismatch", versions)
            tag = matching[0]
    if not tag and req["action"] == "versions":
        return response("partial" if damaged or any(len(e) > 1 for e in entries.values()) else "ok", versions)
    if not tag:
        if len(versions) > 1 or damaged:
            return response("choose_version", versions)
        tag = versions[0]
    if tag not in entries:
        return response("invalid_index" if damaged else "version_mismatch", versions)
    if len(entries[tag]) != 1:
        return response("ambiguous_index", versions)
    db, man = next(iter(entries[tag].items()))
    if req.get("install_root") and root != man["install_root"]:
        return response("installation_mismatch", versions)
    if req.get("install_root"):
        build, indexed = req.get("build"), man.get("sub_version")
        if build and indexed and build != indexed:
            return response("build_mismatch", versions)
        # Do not infer an ISR. A matching full build can identify an unlabeled live instance.
        if req.get("isr") != man.get("isr") and (
                req.get("isr") or not build or build != indexed):
            return response("isr_mismatch", versions)
        if not req.get("isr") and not (build and indexed):
            return response("build_unverified", versions)
    info = dict(version=tag, generation=man["generation"], install_root=man["install_root"])
    for k in ("isr", "sub_version"):
        if isinstance(man.get(k), str):
            info[k] = man[k]
    # Pin the checked generation until all results have been materialized.
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro&immutable=1", uri=True)) as con:
        check_identity(con, man)
        if req["action"] == "versions":
            return response("ok", versions, **info)
        hits = lookup(con, req)
    return response("ok" if hits else "no_match", versions, hits, **info)


if __name__ == "__main__":
    request = json.loads(sys.argv[1])
    try:
        result = bridge(request) if request["product"] == "bridge" else catalog(request)
    except (ImportError, metadata.PackageNotFoundError):
        result = response("missing_sdk")
    except (OSError, ValueError, sqlite3.Error, RuntimeError):
        result = response("invalid_index")
    print(json.dumps(result, ensure_ascii=False))
