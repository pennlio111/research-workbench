"""Notes imported from files of many kinds — all invented content."""

from __future__ import annotations

import io
import zipfile


def _post(client, name, data):
    return client.post("/api/notebook/import", files={"file": (name, data)}, data={"project_id": ""})


def test_text_and_markdown(client):
    r = _post(client, "my-idea.txt", "A plain invented idea.".encode())
    assert r.status_code == 201 and r.json()["title"] == "my idea"
    r = _post(client, "x.md", "# Heading here\n\nbody".encode())
    assert r.json()["title"] == "Heading here"


def test_html(client):
    html = b"<html><head><style>x{}</style></head><body><h2>Invented</h2><p>One.</p><ul><li>a</li></ul></body></html>"
    r = _post(client, "page.html", html)
    assert r.status_code == 201
    assert r.json()["title"] == "Invented" and "- a" in r.json()["body"] and "x{}" not in r.json()["body"]


def test_docx(client):
    w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
    xml = (f'<w:document xmlns:w="{w}"><w:body>'
           f'<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Invented doc</w:t></w:r></w:p>'
           f'<w:p><w:r><w:t>Some words.</w:t></w:r></w:p></w:body></w:document>')
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("word/document.xml", xml)
    r = _post(client, "doc.docx", buf.getvalue())
    assert r.status_code == 201, r.text
    assert r.json()["title"] == "Invented doc" and "Some words." in r.json()["body"]


def test_pdf(client):
    import pymupdf

    doc = pymupdf.open()
    doc.new_page().insert_text((72, 72), "An invented PDF line.")
    data = doc.tobytes()
    r = _post(client, "paper-notes.pdf", data)
    assert r.status_code == 201, r.text
    t = r.json()
    # Kept as it is: the same bytes come back, and the note says what it holds.
    assert t["title"] == "paper-notes" and t["file"]["type"] == "pdf" and t["file"]["pages"] == 1
    assert client.get(f"/api/notebook/thoughts/{t['id']}/file").content == data
    assert client.delete(f"/api/notebook/thoughts/{t['id']}").status_code == 200
    assert client.get(f"/api/notebook/thoughts/{t['id']}/file").status_code == 404


def test_refused(client):
    assert _post(client, "a.exe", b"\x00\x01").status_code == 400
    assert _post(client, "empty.txt", b"   ").status_code == 400
