#!/usr/bin/env python3
"""Full end-to-end verification suite for BookBridge on Cloudflare Workers.

Tests multi-tenant isolation (User A vs User B), real EPUB/PDF/FB2/TXT binary
uploads, R2 SHA-256 verification, Range 206 streaming, library/reader state,
annotations CRUD/restore/export, bookmarks updated_at sync, FSRS trainer
capture/check/review/suggest/export, delta sync feed, permanent delete + R2
cleanup, and full scratch account cleanup via emailed confirmation links.

Usage:
  BOOKBRIDGE_AUTH_LOG=/tmp/wrangler.log python3 cloudflare/scripts/full-e2e.py --base http://127.0.0.1:8787
"""

import argparse
import hashlib
import http.cookiejar
import io
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
import zipfile

LOG = os.environ.get("BOOKBRIDGE_AUTH_LOG", "")
DELETE_TOKEN_RE = re.compile(r"delete-user/callback\?token=([A-Za-z0-9_-]+)")


def check(name, cond, detail=""):
    print(("PASS " if cond else "FAIL ") + name + (f" — {detail}" if detail and not cond else ""))
    if not cond:
        raise AssertionError(f"{name}: {detail}")


def log_offset():
    try:
        return os.path.getsize(LOG)
    except OSError:
        return 0


def wait_from_log(offset, pattern, timeout=15):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with open(LOG, encoding="utf-8", errors="replace") as f:
                f.seek(offset)
                text = f.read()
        except OSError:
            text = ""
        matches = pattern.findall(text)
        if matches:
            return matches[-1]
        time.sleep(0.25)
    raise AssertionError(f"Pattern {pattern.pattern!r} not found in {LOG}")


class Client:
    def __init__(self, base):
        self.base = base.rstrip("/")
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))

    def call(self, method, path, body=None, raw=None, headers=None):
        data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
        hdrs = {"origin": self.base}
        if body is not None:
            hdrs["content-type"] = "application/json"
        if headers:
            hdrs.update(headers)
        req = urllib.request.Request(self.base + path, data=data, method=method, headers=hdrs)
        try:
            with self.opener.open(req, timeout=30) as resp:
                raw_out = resp.read()
                ct = resp.headers.get("content-type", "")
                if "application/json" in ct:
                    return resp.status, json.loads(raw_out.decode()) if raw_out else {}
                return resp.status, raw_out
        except urllib.error.HTTPError as err:
            raw_out = err.read()
            try:
                return err.code, json.loads(raw_out.decode()) if raw_out else {}
            except Exception:
                return err.code, raw_out


def make_epub(title="Cloud Odyssey", text="Serendipity illuminates unfamiliar pages."):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("mimetype", "application/epub+zip", compress_type=zipfile.ZIP_STORED)
        zf.writestr(
            "META-INF/container.xml",
            '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
            '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
        )
        zf.writestr(
            "OEBPS/content.opf",
            f'<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/opf" version="3.0" unique-identifier="uid">'
            f'<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">urn:uuid:11111111-1111-1111-1111-111111111111</dc:identifier>'
            f'<dc:title>{title}</dc:title><dc:language>en</dc:language></metadata>'
            f'<manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>'
            f'<item id="c0" href="chapter0.xhtml" media-type="application/xhtml+xml"/></manifest>'
            f'<spine><itemref idref="c0"/></spine></package>',
        )
        zf.writestr(
            "OEBPS/nav.xhtml",
            '<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/ops">'
            '<body><nav epub:type="toc"><ol><li><a href="chapter0.xhtml">Chapter 1</a></li></ol></nav></body></html>',
        )
        zf.writestr(
            "OEBPS/chapter0.xhtml",
            f'<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Chapter 1</h1><p>{text}</p></body></html>',
        )
    return buf.getvalue()


def make_pdf():
    objs = [
        b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
        b"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>\nendobj\n",
        b"4 0 obj\n<< /Length 44 >>\nstream\nBT /F1 18 Tf 72 720 Td (Hello BookBridge) Tj ET\nendstream\nendobj\n",
    ]
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for o in objs:
        offsets.append(len(out))
        out.extend(o)
    xref_pos = len(out)
    out.extend(f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode())
    for off in offsets:
        out.extend(f"{off:010d} 00000 n \n".encode())
    out.extend(f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode())
    return bytes(out)


def make_fb2():
    return (
        '<?xml version="1.0" encoding="utf-8"?>'
        '<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">'
        "<description><title-info><book-title>Nebula Notes</book-title><author><first-name>Ada</first-name><last-name>Lovelace</last-name></author></title-info></description>"
        "<body><section><title><p>Part 1</p></title><p>Ephemeral constellations drift above silent valleys.</p></section></body>"
        "</FictionBook>"
    ).encode("utf-8")


def delete_account(client):
    if not LOG:
        return
    offset = log_offset()
    status, _ = client.call("POST", "/api/auth/delete-user", {"callbackURL": "/cabinet"})
    check("request delete-user", status == 200, f"{status}")
    token = wait_from_log(offset, DELETE_TOKEN_RE)
    client.call("GET", f"/api/auth/delete-user/callback?token={token}&callbackURL=%2Fcabinet")
    status, session = client.call("GET", "/api/auth/get-session")
    check("account deleted", not (isinstance(session, dict) and session.get("user")), f"{status} {session}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", default=os.environ.get("BOOKBRIDGE_CF_URL", "http://127.0.0.1:8787"))
    parser.add_argument("--local-d1-admin", action="store_true", help="also test admin RBAC & ban flows via local D1")
    args = parser.parse_args()

    stamp = int(time.time())
    pw = "strong-e2e-password-123"
    user_a = Client(args.base)
    user_b = Client(args.base)

    # 1. Workspace HTML & Health checks
    status, html = user_a.call("GET", "/")
    check("workspace root 200 (no guestGate)", status == 200 and b'id="app"' in html and b"guestGate" not in html, f"{status}")
    status, health = user_a.call("GET", "/api/health")
    check("health ok", status == 200 and health.get("ok") is True and health.get("db") is True, f"{status} {health}")

    # 2. Create User A & User B
    for label, cli, email in [("A", user_a, f"full-a-{stamp}@example.com"), ("B", user_b, f"full-b-{stamp}@example.com")]:
        st, _ = cli.call("POST", "/api/auth/sign-up/email", {"name": f"User {label}", "email": email, "password": pw})
        check(f"signup {label}", st in (200, 201), f"{st}")

    try:
        # 2b. Security: anti-enumeration, Cache/Vary headers, default user role & RBAC deny
        ghost_email = f"nonexistent-{stamp}@example.com"
        probe_client = Client(args.base)
        st_no_user, body_no_user = probe_client.call("POST", "/api/auth/sign-in/email", {"email": ghost_email, "password": pw})
        st_bad_pw, body_bad_pw = probe_client.call("POST", "/api/auth/sign-in/email", {"email": f"full-a-{stamp}@example.com", "password": "wrong-password-12345"})
        check(
            "anti-enumeration login identical error",
            st_no_user == 401 and st_bad_pw == 401 and body_no_user.get("code") == "INVALID_EMAIL_OR_PASSWORD" and body_bad_pw.get("code") == "INVALID_EMAIL_OR_PASSWORD",
            f"no_user=({st_no_user},{body_no_user}) bad_pw=({st_bad_pw},{body_bad_pw})",
        )
        st_rst, body_rst = probe_client.call("POST", "/api/auth/email-otp/request-password-reset", {"email": ghost_email})
        check("anti-enumeration reset returns 200", st_rst == 200 and (body_rst.get("status") is True or body_rst.get("success") is True), f"{st_rst} {body_rst}")

        req_me = urllib.request.Request(args.base.rstrip("/") + "/api/me")
        with user_a.opener.open(req_me, timeout=15) as r_me:
            hdrs_me = {k.lower(): v for k, v in r_me.headers.items()}
            me_data = json.loads(r_me.read().decode())
        check(
            "cache-control & vary headers on /api/me",
            "no-store" in hdrs_me.get("cache-control", "") and "cookie" in hdrs_me.get("vary", "").lower(),
            f"{hdrs_me}",
        )
        check("new user default role is user", me_data.get("user", {}).get("role") == "user", f"{me_data}")

        # Self-escalation via update-user must NOT grant admin
        user_a.call("POST", "/api/auth/update-user", {"name": "User A", "role": "admin"})
        st_adm_deny, _ = user_a.call("GET", "/api/admin/overview")
        check("regular user denied /api/admin/overview 403", st_adm_deny == 403, f"{st_adm_deny}")
        st_adm_users_deny, _ = user_a.call("GET", "/api/admin/users")
        check("regular user denied /api/admin/users 403", st_adm_users_deny == 403, f"{st_adm_users_deny}")

        # 3. Upload EPUB + verify SHA-256 mismatch 409
        epub_bytes = make_epub()
        epub_sha = hashlib.sha256(epub_bytes).hexdigest()
        bad_sha = ("0" if epub_sha[0] != "0" else "1") + epub_sha[1:]
        st, bad_book = user_a.call("POST", "/api/books", {
            "sha256": bad_sha, "name": "mismatch.epub", "title": "Mismatch", "author": "Test", "format": "epub",
        })
        check("register mismatch book", st == 201, f"{st}")
        st, _ = user_a.call("PUT", f"/api/books/{bad_book['id']}/file", raw=epub_bytes, headers={"content-type": "application/epub+zip"})
        check("SHA-256 mismatch rejected 409", st == 409, f"{st}")
        user_a.call("DELETE", f"/api/books/{bad_book['id']}")

        st, epub_book = user_a.call("POST", "/api/books", {
            "sha256": epub_sha, "name": "odyssey.epub", "title": "Cloud Odyssey", "author": "Homer", "format": "epub", "pages": 12,
        })
        check("register epub", st == 201 and len(epub_book["id"]) == 32, f"{st} {epub_book}")
        st, _ = user_a.call("PUT", f"/api/books/{epub_book['id']}/file", raw=epub_bytes, headers={"content-type": "application/epub+zip"})
        check("upload epub R2", st == 200, f"{st}")

        # Upload PDF, FB2 (+ prepared EPUB), TXT (+ prepared EPUB)
        pdf_bytes = make_pdf()
        st, pdf_book = user_a.call("POST", "/api/books", {
            "sha256": hashlib.sha256(pdf_bytes).hexdigest(), "name": "sample.pdf", "title": "Sample PDF", "author": "Author", "format": "pdf", "pages": 1,
        })
        check("register pdf", st == 201, f"{st}")
        st, _ = user_a.call("PUT", f"/api/books/{pdf_book['id']}/file", raw=pdf_bytes, headers={"content-type": "application/pdf"})
        check("upload pdf R2", st == 200, f"{st}")

        fb2_bytes = make_fb2()
        st, fb2_book = user_a.call("POST", "/api/books", {
            "sha256": hashlib.sha256(fb2_bytes).hexdigest(), "name": "nebula.fb2", "title": "Nebula Notes", "author": "Ada Lovelace", "format": "fb2",
        })
        check("register fb2", st == 201, f"{st}")
        st, _ = user_a.call("PUT", f"/api/books/{fb2_book['id']}/file", raw=fb2_bytes, headers={"content-type": "application/xml"})
        check("upload fb2 R2", st == 200, f"{st}")
        st, _ = user_a.call("PUT", f"/api/books/{fb2_book['id']}/prepared-epub", raw=epub_bytes, headers={"content-type": "application/epub+zip"})
        check("upload fb2 prepared epub", st == 200, f"{st}")

        txt_bytes = b"Eloquence requires patience.\n\nPatience illuminates every unfamiliar horizon.\n"
        st, txt_book = user_a.call("POST", "/api/books", {
            "sha256": hashlib.sha256(txt_bytes).hexdigest(), "name": "notes.txt", "title": "Quick Notes", "author": "", "format": "txt", "characters": len(txt_bytes),
        })
        check("register txt", st == 201, f"{st}")
        st, _ = user_a.call("PUT", f"/api/books/{txt_book['id']}/file", raw=txt_bytes, headers={"content-type": "text/plain; charset=utf-8"})
        check("upload txt R2", st == 200, f"{st}")
        st, _ = user_a.call("PUT", f"/api/books/{txt_book['id']}/prepared-epub", raw=epub_bytes, headers={"content-type": "application/epub+zip"})
        check("upload txt prepared epub", st == 200, f"{st}")

        # 4. Strict multi-tenant isolation checks (User B cannot access User A's data)
        st, lib_b = user_b.call("GET", "/api/library")
        check("user B library isolated", st == 200 and len(lib_b.get("books", [])) == 0, f"{st} {lib_b}")
        for isolated_call in [
            ("GET", f"/api/library/book?id={epub_book['id']}", None),
            ("GET", f"/api/source?id={epub_book['id']}", None),
            ("DELETE", f"/api/books/{epub_book['id']}", None),
            ("POST", "/api/library/position", {"id": epub_book["id"], "page": 3}),
            ("POST", "/api/reader/annotations", {"id": epub_book["id"], "anchor": {"start": "0", "end": "5", "quote": "x", "scope": "epub"}, "color": "yellow", "note": "hack"}),
        ]:
            st_iso, _ = user_b.call(*isolated_call)
            check(f"isolation {isolated_call[0]} {isolated_call[1]}", st_iso in (403, 404), f"{st_iso}")

        # 5. Range 206 streaming + prepared EPUB serving
        st, chunk = user_a.call("GET", f"/api/source?id={epub_book['id']}", headers={"Range": "bytes=0-15"})
        check("Range 206 exact bytes", st == 206 and chunk == epub_bytes[:16], f"{st} {len(chunk) if isinstance(chunk, bytes) else chunk}")
        st, prep = user_a.call("GET", f"/api/reader/book?id={fb2_book['id']}")
        check("prepared EPUB served for fb2", st == 200 and prep == epub_bytes, f"{st}")

        # 6. Library metadata, trash/restore, position, progress, appearance, prefs, state
        st, details = user_a.call("POST", "/api/library/details", {"id": epub_book["id"], "title": "Cloud Odyssey (Rev)", "author": "Homerus"})
        check("update details", st == 200 and details.get("title") == "Cloud Odyssey (Rev)", f"{st} {details}")
        st, tr = user_a.call("POST", "/api/library/trash", {"id": pdf_book["id"], "trashed": True})
        check("trash book", st == 200 and tr.get("trashed") is True, f"{st} {tr}")
        st, tr_lib = user_a.call("GET", "/api/library?trash=1")
        check("trashed listed in trash view", st == 200 and any(b["id"] == pdf_book["id"] for b in tr_lib.get("books", [])), f"{st}")
        st, tr2 = user_a.call("POST", "/api/library/trash", {"id": pdf_book["id"], "trashed": False})
        check("restore trashed book", st == 200 and tr2.get("trashed") is False, f"{st}")

        st, _ = user_a.call("POST", "/api/library/position", {"id": epub_book["id"], "page": 4})
        check("position saved", st == 200, f"{st}")
        st, _ = user_a.call("POST", "/api/library/progress", {"id": epub_book["id"], "progress": 0.45})
        check("progress saved", st == 200, f"{st}")
        st, _ = user_a.call("GET", "/api/reader/appearance")
        check("get appearance", st == 200, f"{st}")
        st, app_post = user_a.call("POST", "/api/reader/appearance", {"overrides": {"theme": "sepia", "font": "serif"}})
        check("post appearance", st == 200 and app_post.get("values", {}).get("theme") == "sepia", f"{st} {app_post}")
        st, _ = user_a.call("POST", "/api/reader/preferences", {"mode": "pages", "spread": "single"})
        check("post reader prefs", st == 200, f"{st}")
        st, rs_get = user_a.call("GET", f"/api/reader/state?kind=source&id={epub_book['id']}&engine=epub")
        check("get reader state", st == 200 and "settings" in rs_get, f"{st} {rs_get}")
        st, _ = user_a.call("POST", "/api/reader/state", {
            "kind": "source", "id": epub_book["id"], "engine": "epub",
            "writer": "a" * 32, "seq": 1, "changes": {"font_size": rs_get["settings"]["font_size"]},
        })
        check("post reader state", st == 200, f"{st}")

        # 7. Annotations CRUD + restore + export
        anchor_obj = {"start": "1", "end": "24", "quote": "Serendipity illuminates", "scope": "epub"}
        st, ann_res = user_a.call("POST", "/api/reader/annotations", {
            "id": epub_book["id"], "anchor": anchor_obj, "color": "yellow", "note": "Initial note",
        })
        check("create annotation", st == 200 and len(ann_res.get("marks", [])) >= 1, f"{st} {ann_res}")
        ann_id = ann_res["marks"][0]["id"]
        st, _ = user_a.call("POST", "/api/reader/annotations", {
            "id": epub_book["id"], "anchor": anchor_obj, "color": "green", "note": "Updated note",
        })
        check("update annotation", st == 200, f"{st}")
        st, _ = user_a.call("POST", "/api/reader/annotations/remove", {"id": epub_book["id"], "mark_id": ann_id})
        check("remove annotation", st == 200, f"{st}")
        st, _ = user_a.call("POST", "/api/reader/annotations/restore", {"id": epub_book["id"], "mark_id": ann_id})
        check("restore annotation", st == 200, f"{st}")
        st, ann_export = user_a.call("GET", f"/api/reader/annotations/export?id={epub_book['id']}")
        check(
            "export annotations json",
            st == 200 and isinstance(ann_export, dict) and ann_export.get("type") == "bookbridge.annotations"
            and any(m.get("note") == "Updated note" for m in ann_export.get("marks", [])),
            f"{st} {ann_export}",
        )

        # 8. Bookmarks updated_at & ?since= filtering + delete
        st, bm_res = user_a.call("POST", "/api/reader/bookmarks", {
            "id": epub_book["id"], "location": {"type": "page", "value": 4}, "label": "Key turning point",
        })
        check("create bookmark", st == 200 and len(bm_res.get("marks", [])) >= 1, f"{st} {bm_res}")
        bm_id = bm_res["marks"][0]["id"]
        st, bms = user_a.call("GET", "/api/bookmarks?since=0")
        check("bookmarks since=0", st == 200 and len(bms.get("bookmarks", [])) >= 1, f"{st} {bms}")
        future_ms = int(time.time() * 1000) + 600_000
        st, bms_future = user_a.call("GET", f"/api/bookmarks?since={future_ms}")
        check("bookmarks future since empty", st == 200 and len(bms_future.get("bookmarks", [])) == 0, f"{st}")
        st, _ = user_a.call("POST", "/api/reader/bookmarks/remove", {"id": epub_book["id"], "mark_id": bm_id})
        check("remove bookmark", st == 200, f"{st}")

        # 9. Trainer cards, capture, overview, session, check, review, suggest, export
        st, created_card = user_a.call("POST", "/api/trainer/cards", {
            "term": "ephemeral",
            "translation": "мимолётный",
            "context": "Ephemeral constellations drift.",
            "bookId": fb2_book["id"],
            "lang": "en",
            "target": "ru",
        })
        check("trainer create card", st == 201 and created_card.get("card", {}).get("term") == "ephemeral", f"{st} {created_card}")
        card_id = created_card["card"]["id"]
        st, cap = user_a.call("POST", "/api/trainer/capture", {
            "term": "horizon",
            "context": "Patience illuminates every unfamiliar horizon.",
            "book_id": txt_book["id"],
        })
        check("trainer capture", st == 200 and cap.get("card", {}).get("term") == "horizon", f"{st} {cap}")
        st, ov = user_a.call("GET", "/api/trainer/overview")
        check("trainer overview", st == 200 and (ov["counts"]["due"] + ov["counts"]["new"]) >= 1, f"{st} {ov}")
        st, sess = user_a.call("GET", "/api/trainer/session")
        check("trainer session", st == 200 and len(sess.get("cards", [])) >= 1, f"{st}")
        st, chk = user_a.call("POST", "/api/trainer/check", {"id": card_id, "mode": "typing", "answer": "мимолётный"})
        check("trainer check exact", st == 200 and chk.get("correct") is True and chk.get("exact") is True, f"{st} {chk}")
        st, rev = user_a.call("POST", "/api/trainer/review", {"id": card_id, "rating": "good"})
        check("trainer review FSRS", st == 200 and rev.get("card", {}).get("id") == card_id and rev.get("counts") is not None, f"{st} {rev}")
        st, sug = user_a.call("POST", "/api/trainer/suggest", {"book_id": txt_book["id"], "limit": 5})
        check("trainer suggest on txt", st == 200 and len(sug.get("suggestions", [])) >= 1, f"{st} {sug}")
        st, csv_out = user_a.call("GET", "/api/trainer/export?format=csv")
        check("trainer export csv", st == 200 and b"ephemeral" in csv_out, f"{st}")
        st, anki_out = user_a.call("GET", "/api/trainer/export?format=anki")
        check("trainer export anki", st == 200 and b"ephemeral" in anki_out, f"{st}")

        # 10. Delta sync feed
        st, delta = user_a.call("GET", "/api/sync/delta?afterSeq=0")
        check("sync delta cursor & entities", st == 200 and delta.get("cursor", 0) > 0 and len(delta.get("changes", {}).get("books", [])) >= 3, f"{st} {delta.get('cursor')}")

        # 11. Cover upload & retrieval + User B isolation + SSRF proxy negative checks
        tiny_png = (
            b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
            b"\x08\x06\x00\x00\x00\x1f\x15c4\x00\x00\x00\rIDATx\x9cc`\x00\x02\x00\x00\x05\x00\x01"
            b"\r\n-\xb4\x00\x00\x00\x00IEND\xaeB`\x82"
        )
        st, cov_put = user_a.call(
            "PUT",
            f"/api/books/{epub_book['id']}/cover",
            raw=tiny_png,
            headers={"content-type": "image/png"},
        )
        check("upload book cover R2", st == 200 and cov_put.get("ok") is True, f"{st} {cov_put}")
        st, cov_get = user_a.call("GET", f"/api/library/cover?id={epub_book['id']}")
        check("get own book cover 200", st == 200 and cov_get == tiny_png, f"{st}")
        st, cov_iso = user_b.call("GET", f"/api/library/cover?id={epub_book['id']}")
        check("user B cannot read user A cover", st == 204 and not cov_iso, f"{st}")

        ssrf_client = Client(args.base)
        for bad_url in [
            "http://example.com/feed.xml",
            "https://127.0.0.1/admin",
            "https://169.254.169.254/latest/meta-data/",
            "https://10.0.0.1/opds",
            "https://172.16.0.1/opds",
            "https://192.168.1.1/opds",
            "https://[::1]/opds",
            "https://[fc00::1]/opds",
            "https://service.internal/secret",
            "https://localhost/opds",
            "https://2130706433/opds",
        ]:
            st_bad, _ = ssrf_client.call("GET", f"/api/catalog/proxy?url={urllib.request.quote(bad_url, safe='')}")
            check(f"SSRF blocked {bad_url}", st_bad in (400, 403), f"{st_bad}")

        # 12. Permanent book delete & R2 cleanup
        st, _ = user_a.call("DELETE", f"/api/books/{txt_book['id']}")
        check("permanent delete book", st == 200, f"{st}")
        st, _ = user_a.call("GET", f"/api/source?id={txt_book['id']}")
        check("deleted book source gone 404", st == 404, f"{st}")

        # 13. Admin RBAC flow when --local-d1-admin is passed
        if args.local_d1_admin:
            import subprocess
            email_a = f"full-a-{stamp}@example.com"
            subprocess.run(
                [
                    "npx", "wrangler", "d1", "execute", "bookbridge-db", "--local", "--command",
                    f"UPDATE user SET role = 'admin' WHERE email = '{email_a}';",
                ],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            st, ov_adm = user_a.call("GET", "/api/admin/overview")
            check("admin overview 200", st == 200 and ov_adm.get("counts", {}).get("admins", 0) >= 1, f"{st} {ov_adm}")
            st, users_adm = user_a.call("GET", "/api/admin/users")
            check("admin users list", st == 200 and len(users_adm.get("users", [])) >= 2, f"{st}")
            b_user = next((u for u in users_adm["users"] if u["email"] == f"full-b-{stamp}@example.com"), None)
            check("user B found in admin users", b_user is not None, f"{users_adm}")
            st, pat_b = user_b.call("POST", "/api/tokens", {"name": "ban-check"})
            check("user B PAT created", st == 201 and pat_b.get("token"), f"{st}")
            st, _ = user_a.call("POST", f"/api/admin/users/{b_user['id']}/ban", {"banned": True, "reason": "e2e test"})
            check("admin bans user B", st == 200, f"{st}")
            st_pat_ban, _ = Client(args.base).call("GET", "/api/me", headers={"Authorization": f"Bearer {pat_b['token']}"})
            check("banned user B PAT revoked/rejected 401/403", st_pat_ban in (401, 403), f"{st_pat_ban}")
            st, _ = user_a.call("POST", f"/api/admin/users/{b_user['id']}/ban", {"banned": False})
            check("admin unbans user B", st == 200, f"{st}")
            st, _ = user_b.call("POST", "/api/auth/sign-in/email", {"email": f"full-b-{stamp}@example.com", "password": pw})
            check("unbanned user B signs back in", st == 200, f"{st}")
            st, audit_res = user_a.call("GET", "/api/admin/audit")
            check("admin audit logged ban/unban", st == 200 and len(audit_res.get("audit", [])) >= 2, f"{st} {audit_res}")

        print("ALL FULL-E2E CHECKS PASSED!")
    finally:
        delete_account(user_a)
        delete_account(user_b)


if __name__ == "__main__":
    try:
        main()
    except AssertionError as e:
        print(f"FAIL {e}", file=sys.stderr)
        sys.exit(1)
