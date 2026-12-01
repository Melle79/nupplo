"""BrickLink-XML: Export, Vorschau, Import (Sven 01.12.2026).

Zugesichert: Das Format liest BrickLink selbst, die Vorschau ändert nichts,
der Import löscht nie etwas, und vor jeder Änderung liegt eine
Sicherheitskopie. Preise kommen nicht mit.
"""
import os
import time

import pytest
from fastapi.testclient import TestClient

import core
import main
import xml_austausch


@pytest.fixture
def c(tmp_path, monkeypatch):
    monkeypatch.setattr(core, "DB_PATH", str(tmp_path / "d.db"))
    core.init_db()
    now = int(time.time())
    with core.db() as conn:
        profi = conn.execute(
            "INSERT INTO users (username, password_hash, is_admin, is_dealer,"
            " created_at) VALUES ('admin', 'x', 1, 1, ?)", (now,)).lastrowid
        conn.execute("INSERT INTO katalog_index (item_no, item_type, name, updated_at) "
                     "VALUES ('sw0002', 'minifig', 'Han Solo', 1)")
    k = TestClient(main.app)
    k.headers["Authorization"] = "Bearer " + core.create_token(profi, "admin", True)
    return k


def _figur(c, nr, menge, zustand="used", preis=None):
    body = {"item_id": nr, "item_type": "minifig", "name": "Figur " + nr,
            "quantity": menge, "condition": zustand}
    if preis is not None:
        body["paid_price"] = preis
    assert c.post("/api/collection", json=body).status_code == 200


def _menge(nr, zustand="used"):
    with core.db() as conn:
        r = conn.execute("SELECT quantity FROM collection WHERE item_id = ? "
                         "AND condition = ?", (nr, zustand)).fetchone()
    return r["quantity"] if r else None


DATEI = """<?xml version="1.0" encoding="UTF-8"?>
<INVENTORY>
  <ITEM><ITEMTYPE>M</ITEMTYPE><ITEMID>sw0001</ITEMID><QTY>3</QTY>
        <CONDITION>U</CONDITION><PRICE>9.99</PRICE></ITEM>
  <ITEM><ITEMTYPE>M</ITEMTYPE><ITEMID>sw0002</ITEMID><QTY>1</QTY>
        <CONDITION>N</CONDITION><REMARKS>OVP</REMARKS></ITEM>
  <ITEM><ITEMTYPE>S</ITEMTYPE><ITEMID>75154</ITEMID><QTY>1</QTY></ITEM>
  <ITEM><ITEMTYPE>P</ITEMTYPE><ITEMID>3001</ITEMID><COLOR>11</COLOR><QTY>4</QTY></ITEM>
  <ITEM><ITEMTYPE>B</ITEMTYPE><ITEMID>b123</ITEMID><QTY>1</QTY></ITEM>
</INVENTORY>"""


def test_export_ist_bricklink_xml_ohne_preise(c):
    _figur(c, "sw0001", 2, preis=12.5)
    _figur(c, "sw0001", 1, zustand="new")
    r = c.get("/api/export/bricklink.xml")
    assert r.status_code == 200 and "attachment" in r.headers["content-disposition"]
    assert "<ITEMTYPE>M</ITEMTYPE>" in r.text and "<QTY>2</QTY>" in r.text
    assert "<CONDITION>N</CONDITION>" in r.text and "PRICE" not in r.text
    gelesen = xml_austausch.lesen(r.text)
    assert {(z["item_id"], z["zustand"], z["menge"]) for z in gelesen["zeilen"]} == {
        ("sw0001", "used", 2), ("sw0001", "new", 1)}


def test_wunschliste_als_wanted_list(c):
    c.post("/api/wanted", json={"item_id": "sw0003", "item_type": "minifig",
                                "name": "Figur"})
    r = c.get("/api/export/bricklink.xml?was=wunschliste")
    assert "<MINQTY>1</MINQTY>" in r.text and "<CONDITION>X</CONDITION>" in r.text
    assert xml_austausch.lesen(r.text)["wunschliste"] is True


def test_vorschau_aendert_nichts_und_nennt_alles(c):
    _figur(c, "sw0001", 2)
    r = c.post("/api/import/xml/vorschau", json={"xml": DATEI}).json()
    assert r["anzahl"] == {"zusammenfuehren": 1, "neu": 3}
    z = {e["item_id"]: e for e in r["zeilen"]}
    assert z["sw0001"]["bisher"] == 2 and z["sw0001"]["danach"] == 5
    assert z["75154-1"]["aktion"] == "neu"         # Endung wie beim Erfassen
    assert r["fehler_gesamt"] == 1 and "Buch" in r["fehler"][0]["grund"]
    assert _menge("sw0001") == 2 and _menge("sw0002", "new") is None


def test_zusammenfuehren_mit_namen_aus_dem_katalog_und_kopie(c, tmp_path):
    _figur(c, "sw0001", 2)
    r = c.post("/api/import/xml", json={"xml": DATEI}).json()
    assert r["ok"] and r["sicherheitskopie"]
    assert os.path.exists(tmp_path / "backups" / r["sicherheitskopie"])
    assert _menge("sw0001") == 5 and _menge("sw0002", "new") == 1
    with core.db() as conn:
        han = conn.execute("SELECT name, notes, paid_price FROM collection "
                           "WHERE item_id = 'sw0002'").fetchone()
        teil = conn.execute("SELECT notes FROM collection WHERE item_id = '3001'").fetchone()
    assert han["name"] == "Han Solo" and han["notes"] == "OVP"
    assert han["paid_price"] is None               # Preise kommen nicht mit
    assert "BrickLink-Farbe 11" in teil["notes"]


def test_ersetzen_setzt_mengen_und_loescht_nichts(c):
    _figur(c, "sw0001", 5, preis=10.0)
    _figur(c, "sw0009", 1)
    datei = ("<INVENTORY><ITEM><ITEMTYPE>M</ITEMTYPE><ITEMID>sw0001</ITEMID>"
             "<QTY>3</QTY><CONDITION>U</CONDITION></ITEM></INVENTORY>")
    v = c.post("/api/import/xml/vorschau",
               json={"xml": datei, "modus": "ersetzen"}).json()
    assert v["weniger"] == 1 and v["zeilen"][0]["danach"] == 3
    c.post("/api/import/xml", json={"xml": datei, "modus": "ersetzen"})
    assert _menge("sw0001") == 3 and _menge("sw0009") == 1


def test_wunschliste_import_nimmt_nur_neue(c):
    c.post("/api/wanted", json={"item_id": "sw0003", "item_type": "minifig",
                                "name": "Figur"})
    datei = ("<INVENTORY><ITEM><ITEMTYPE>M</ITEMTYPE><ITEMID>sw0003</ITEMID>"
             "<MINQTY>1</MINQTY></ITEM><ITEM><ITEMTYPE>M</ITEMTYPE>"
             "<ITEMID>sw0002</ITEMID><MINQTY>-1</MINQTY></ITEM></INVENTORY>")
    r = c.post("/api/import/xml", json={"xml": datei, "ziel": "wunschliste"}).json()
    assert r["anzahl"] == {"vorhanden": 1, "neu": 1}
    with core.db() as conn:
        assert conn.execute("SELECT COUNT(*) FROM wanted").fetchone()[0] == 2


@pytest.mark.parametrize("roh, grund", [
    ("", "leer"),
    ("<x/>", "INVENTORY"),
    ("<INVENTORY><ITEM>", "gültiges XML"),
    ('<!DOCTYPE x [<!ENTITY a "b">]><INVENTORY/>', "DTD"),
])
def test_kaputte_dateien_werden_abgewiesen(c, roh, grund):
    r = c.post("/api/import/xml/vorschau", json={"xml": roh or " "})
    assert r.status_code == 400 and grund in r.json()["detail"]


def test_nur_profis_importieren(c):
    with core.db() as conn:
        uid = conn.execute("INSERT INTO users (username, password_hash, is_admin,"
                           " is_dealer, created_at) VALUES ('kind', 'x', 0, 0, 1)").lastrowid
    c.headers["Authorization"] = "Bearer " + core.create_token(uid, "kind", False)
    assert c.post("/api/import/xml/vorschau", json={"xml": DATEI}).status_code == 403
    assert c.get("/api/export/bricklink.xml").status_code == 403
