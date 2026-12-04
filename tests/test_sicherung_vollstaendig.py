"""JSON-Sicherung seit 3.11.1 (Sven 02.12.2026).

Zugesichert: Tauschverlauf, Schlüssel der Tauschpartner, Einstellungen je
Benutzer, gelernte Schachtel-Codes und Suchbegriffe kommen mit. Schlüssel
und Zugänge stehen nicht in der Datei, und das Einspielen nimmt der
Instanz ihre eigenen nicht weg.
"""
import time

import pytest
from fastapi.testclient import TestClient

import core
import integrations
import main

NEU = ("trades", "trade_messages", "hub_keys", "benutzer_einstellungen",
       "cmf_gelernt", "suchbegriffe")


@pytest.fixture
def c(tmp_path, monkeypatch):
    monkeypatch.setattr(core, "DB_PATH", str(tmp_path / "d.db"))
    core.init_db()
    with core.db() as conn:
        admin = conn.execute(
            "INSERT INTO users (username, password_hash, is_admin, is_dealer,"
            " created_at) VALUES ('admin', 'x', 1, 1, ?)", (int(time.time()),)).lastrowid
    k = TestClient(main.app)
    k.headers["Authorization"] = "Bearer " + core.create_token(admin, "admin", True)
    return k


def _zeile_in(conn, tabelle):
    """Eine Zeile mit Platzhaltern für jede Pflichtspalte."""
    werte = {}
    spalten = list(conn.execute(f"PRAGMA table_info({tabelle})"))
    schluessel = sum(1 for s in spalten if s[5])
    for _, name, typ, pflicht, vorgabe, pk in spalten:
        if pk and schluessel == 1 and typ.upper() == "INTEGER":
            continue               # rowid, vergibt die Datenbank
        if pflicht and vorgabe is None or pk:
            werte[name] = 1 if "INT" in typ.upper() or "REAL" in typ.upper() else f"probe-{name}"
    conn.execute(f"INSERT INTO {tabelle} ({', '.join(werte)}) VALUES "
                 f"({', '.join('?' * len(werte))})", list(werte.values()))


def test_neue_tabellen_kommen_mit_und_zurueck(c):
    with core.db() as conn:
        conn.execute("PRAGMA foreign_keys = OFF")
        for t in NEU:
            _zeile_in(conn, t)
    dump = c.get("/api/backup").json()
    for t in NEU:
        assert len(dump["tables"][t]) == 1, t
    with core.db() as conn:
        for t in NEU:
            conn.execute(f"DELETE FROM {t}")
    assert c.post("/api/restore", json=dump).status_code == 200
    with core.db() as conn:
        for t in NEU:
            assert conn.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0] == 1, t


def test_keine_geheimnisse_in_der_datei(c):
    core.set_setting("bl_token", "geheim-123")
    core.set_setting("google_refresh", "google-geheim")
    core.set_setting("price_region", "US")
    dump = c.get("/api/backup").json()
    namen = {z["name"] for z in dump["tables"]["settings"]}
    assert "price_region" in namen
    assert not namen & set(integrations.GEHEIME_SETTINGS)
    assert "geheim" not in str(dump)


def test_einspielen_laesst_die_geheimnisse_der_instanz_stehen(c):
    core.set_setting("bl_token", "alt")
    dump = c.get("/api/backup").json()
    core.set_setting("bl_token", "neu")
    core.set_setting("price_region", "GB")
    assert c.post("/api/restore", json=dump).status_code == 200
    assert core.get_setting("bl_token") == "neu"          # bleibt
    assert core.get_setting("price_region") in ("", None)  # wie in der Sicherung


def test_alte_sicherung_mit_geheimnis_fuellt_nur_auf(c):
    dump = c.get("/api/backup").json()
    dump["tables"]["settings"] += [{"name": "bl_token", "value": "aus-der-datei"},
                                   {"name": "rebrickable_key", "value": "rb-alt"}]
    core.set_setting("bl_token", "hier")
    with core.db() as conn:
        conn.execute("DELETE FROM settings WHERE name = 'rebrickable_key'")
    assert c.post("/api/restore", json=dump).status_code == 200
    assert core.get_setting("bl_token") == "hier"
    assert core.get_setting("rebrickable_key") == "rb-alt"


def test_sicherung_ohne_die_neuen_tabellen_laesst_sie_stehen(c):
    with core.db() as conn:
        _zeile_in(conn, "suchbegriffe")
    dump = c.get("/api/backup").json()
    del dump["tables"]["suchbegriffe"]           # wie eine Sicherung von 3.11.0
    assert c.post("/api/restore", json=dump).status_code == 200
    with core.db() as conn:
        assert conn.execute("SELECT COUNT(*) FROM suchbegriffe").fetchone()[0] == 1
