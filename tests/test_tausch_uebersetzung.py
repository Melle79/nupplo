"""Tauschnachrichten übersetzen (3.12.0).

Wunsch vom 11.12.2026: Eingehende Tauschnachrichten sollen sich auf der
Instanz übersetzen lassen – standardmäßig aus, nur eingehende, nur in die
Sprache der Oberfläche, Sprachpakete erst nach Rückfrage, Übersetzungen
nur lokal. Und die Moderation bekommt immer das Original: Sonst würde
jemand für einen Fehler der Maschine gemeldet.

Argos selbst wird hier nicht gebraucht – Erkennung, Pakete und Übersetzer
sind ersetzt. Die echte Übersetzung ist am 11.12.2026 von Hand geprüft
(fr→en, 67 MB, 0,7 s je Satz).
"""
import pathlib
import time

import pytest
from fastapi.testclient import TestClient

import core
import hub
import main
import sync
import uebersetzung

ROOT = pathlib.Path(__file__).resolve().parent.parent
FR = "Bonjour, je voudrais échanger votre figurine contre la mienne."


def _user(is_admin=1, name="anna"):
    with core.db() as conn:
        return conn.execute(
            "INSERT INTO users (username, password_hash, is_admin, is_dealer,"
            " created_at) VALUES (?, 'x', ?, 1, ?)",
            (name, is_admin, int(time.time()))).lastrowid


def _client(uid, name, admin):
    c = TestClient(main.app)
    c.headers["Authorization"] = "Bearer " + core.create_token(uid, name, admin)
    return c


@pytest.fixture
def welt(tmp_path, monkeypatch):
    monkeypatch.setattr(core, "DB_PATH", str(tmp_path / "ueb.db"))
    core.init_db()
    now = int(time.time())
    with core.db() as conn:
        conn.execute("INSERT INTO trades (id, direction, other_id, other_name,"
                     " item_id, item_name, created_at, updated_at) VALUES"
                     " ('trd_1', 'in', 'mem_x', 'Pierre', 'sw0442', 'Clone',"
                     " ?, ?)", (now, now))
        fremd = conn.execute(
            "INSERT INTO trade_messages (trade_id, mine, body, created_at)"
            " VALUES ('trd_1', 0, ?, ?)", (FR, now)).lastrowid
        eigen = conn.execute(
            "INSERT INTO trade_messages (trade_id, mine, body, created_at)"
            " VALUES ('trd_1', 1, 'Bonjour, gerne!', ?)", (now + 1,)).lastrowid
    # Argos ersetzen: Französisch erkennt der Anfang, Pakete und Übersetzer
    # sind Attrappen.
    paket = {"da": set()}
    monkeypatch.setattr(uebersetzung, "verfuegbar", lambda: True)
    monkeypatch.setattr(uebersetzung, "erkennen",
                        lambda t: "fr" if t.startswith("Bonjour") else "de")
    monkeypatch.setattr(uebersetzung, "_installiert", lambda: paket["da"])
    monkeypatch.setattr(uebersetzung, "fehlende", lambda von, nach: [
        {"von": a, "nach": b, "url": "u", "bytes": 66_000_000}
        for a, b in uebersetzung.kette(von, nach) if (a, b) not in paket["da"]])
    monkeypatch.setattr(uebersetzung, "_argos", lambda: (None, type(
        "T", (), {"translate": staticmethod(
            lambda text, von, nach: "[%s>%s] %s" % (von, nach, text))})))
    admin = _user()
    return {"admin": _client(admin, "anna", True), "fremd": fremd,
            "eigen": eigen, "paket": paket}


def _an(c, auto=False):
    r = c.post("/api/hub/uebersetzung", json={"an": True, "auto": auto})
    assert r.status_code == 200, r.text
    return r.json()


def _detail(c, lang="de"):
    return {m["id"]: m for m in
            c.get("/api/hub/trades/trd_1?lang=" + lang).json()["messages"]}


def test_standardmaessig_aus(welt):
    """Entschieden: aus, bis man es in den Einstellungen einschaltet.
    Ausgeschaltet bekommt keine Nachricht eine Sprache oder einen Knopf."""
    c = welt["admin"]
    st = c.get("/api/hub/uebersetzung").json()
    assert st["an"] is False and st["auto"] is False
    assert "sprache" not in _detail(c)[welt["fremd"]]
    r = c.post("/api/hub/trades/trd_1/messages/%d/uebersetzen" % welt["fremd"],
               json={"nach": "de"})
    assert r.status_code == 400


def test_nur_eingehende_bekommen_den_knopf(welt):
    c = welt["admin"]
    _an(c)
    msgs = _detail(c)
    assert msgs[welt["fremd"]]["sprache"] == "fr"
    assert msgs[welt["fremd"]]["bereit"] is False
    assert "sprache" not in msgs[welt["eigen"]]
    r = c.post("/api/hub/trades/trd_1/messages/%d/uebersetzen" % welt["eigen"],
               json={"nach": "de"})
    assert r.status_code == 400


def test_fehlende_pakete_kommen_mit_groesse_zurueck(welt):
    """Ohne Zustimmung wird nichts geladen: Der Server nennt, was fehlt und
    wie groß es ist – fragen tut der Browser. Französisch nach Deutsch geht
    über Englisch, also zwei Pakete."""
    c = welt["admin"]
    _an(c)
    r = c.post("/api/hub/trades/trd_1/messages/%d/uebersetzen" % welt["fremd"],
               json={"nach": "de"}).json()
    assert [(f["von"], f["nach"]) for f in r["fehlt"]] == [("fr", "en"), ("en", "de")]
    assert all(f["bytes"] == 66_000_000 for f in r["fehlt"])
    assert "text" not in r


def test_uebersetzung_lokal_gemerkt_original_bleibt(welt):
    c = welt["admin"]
    _an(c)
    welt["paket"]["da"] = {("fr", "en"), ("en", "de")}
    r = c.post("/api/hub/trades/trd_1/messages/%d/uebersetzen" % welt["fremd"],
               json={"nach": "de"}).json()
    assert r["text"] == "[fr>de] " + FR
    m = _detail(c)[welt["fremd"]]
    assert m["uebersetzung"] == "[fr>de] " + FR
    assert m["body"] == FR, "die Nachricht selbst bleibt das Original"
    # Für Englisch gibt es keine gemerkte Übersetzung – je Zielsprache.
    assert "uebersetzung" not in _detail(c, "en")[welt["fremd"]]


def test_meldung_traegt_das_original(welt, monkeypatch):
    """Meldet man das Gegenüber mit Verlauf, geht das Original an die
    Moderation, nie die Übersetzung."""
    c = welt["admin"]
    _an(c)
    welt["paket"]["da"] = {("fr", "en"), ("en", "de")}
    c.post("/api/hub/trades/trd_1/messages/%d/uebersetzen" % welt["fremd"],
           json={"nach": "de"})
    core.set_setting("hub_token", "x")
    gesendet = {}
    monkeypatch.setattr(hub, "report", lambda against, reason, trade_id, d:
                        gesendet.update(d=d) or {"id": 1})
    r = c.post("/api/hub/trades/trd_1/report",
               json={"reason": "unfreundlich", "include_history": True})
    assert r.status_code == 200, r.text
    texte = [x["text"] for x in gesendet["d"]]
    assert FR in texte and not any("[fr>de]" in t for t in texte)


def test_nicht_in_sicherung_und_abgleich(welt):
    """Übersetzungen lassen sich jederzeit neu erzeugen – sie gehören weder
    in die Sicherungsdatei noch in den Abgleich zwischen Geräten."""
    assert "tausch_uebersetzungen" not in main.BACKUP_TABLES
    assert "tausch_uebersetzungen" not in sync.TABELLEN


def test_loeschen_raeumt_uebersetzungen_mit_weg(welt):
    c = welt["admin"]
    _an(c)
    welt["paket"]["da"] = {("fr", "en"), ("en", "de")}
    c.post("/api/hub/trades/trd_1/messages/%d/uebersetzen" % welt["fremd"],
           json={"nach": "de"})
    assert c.delete("/api/hub/trades/trd_1").status_code == 200
    with core.db() as conn:
        n = conn.execute("SELECT COUNT(*) FROM tausch_uebersetzungen").fetchone()[0]
    assert n == 0


def test_schalten_und_laden_nur_fuer_admins(welt):
    """Ein Sprachpaket belegt 65–285 MB auf der Instanz – das entscheidet
    der Admin, nicht jeder Benutzer."""
    _an(welt["admin"])
    gast = _client(_user(is_admin=0, name="bob"), "bob", False)
    assert gast.post("/api/hub/uebersetzung",
                     json={"auto": True}).status_code == 403
    assert gast.post("/api/hub/uebersetzung/laden",
                     json={"von": "fr", "nach": "de"}).status_code == 403


def test_automatik_nur_mit_eingeschalteter_uebersetzung(welt):
    c = welt["admin"]
    c.post("/api/hub/uebersetzung", json={"auto": True})
    assert c.get("/api/hub/uebersetzung").json()["auto"] is False
    assert _an(c, auto=True)["auto"] is True


def test_kette_laeuft_ueber_englisch():
    assert uebersetzung.kette("fr", "de") == [("fr", "en"), ("en", "de")]
    assert uebersetzung.kette("fr", "en") == [("fr", "en")]
    assert uebersetzung.kette("en", "de") == [("en", "de")]
    assert uebersetzung.kette("de", "de") == []


def test_image_ohne_pytorch():
    """`pip install argostranslate` zieht stanza und PyTorch nach, über
    5 GB (am 11.12.2026 gemessen). Das Image installiert Argos deshalb ohne
    Abhängigkeiten und nur mit dem, was wirklich gebraucht wird."""
    docker = (ROOT / "Dockerfile").read_text()
    assert "--no-deps" in docker and "argostranslate" in docker
    req = "\n".join(z for z in (ROOT / "requirements-uebersetzung.txt")
                    .read_text().lower().splitlines()
                    if z.strip() and not z.lstrip().startswith("#"))
    assert "torch" not in req and "stanza" not in req
    assert "ctranslate2" in req and "py3langid" in req
