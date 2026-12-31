"""Abgleich für externen Zugriff mit eigener Datenbank (backend/sync.py).

Die Gegenstelle gleicht ihre eigene Datenbank mit der Instanz ab: holen, was
sich seit ihrem letzten Stand geändert hat, schicken, was bei ihr geändert
wurde. Diese Tests beschreiben die Regeln, nach denen das geht.

Vor allem geprüft wird, was dabei schiefgehen kann, ohne dass es jemand
merkt: ein Schreibweg der Web-App, der den Stand nicht hochzählt (dann
erfährt das Gerät nie davon), eine Löschung ohne Vermerk (dann kommt der
Eintrag beim nächsten Abgleich zurück), ein Kaufpreis, der an einen
Standard-Benutzer geht.
"""
import time

import pytest
from fastapi.testclient import TestClient

import core
import main
import sync

FIGUR = {"item_id": "sw0001a", "item_type": "minifig", "name": "Battle Droid",
         "quantity": 2, "condition": "used"}


@pytest.fixture
def db(tmp_path, monkeypatch):
    monkeypatch.setattr(core, "DB_PATH", str(tmp_path / "sync.db"))
    core.init_db()
    with core.db() as conn:
        for n, (name, dealer) in enumerate((("profi", 1), ("standard", 0)), start=1):
            conn.execute("INSERT INTO users (id, username, password_hash, is_admin, "
                         "is_dealer, created_at) VALUES (?, ?, 'x', ?, ?, ?)",
                         (n, name, 1 if dealer else 0, dealer, int(time.time())))


def _client(nr, name, admin):
    c = TestClient(main.app)
    c.headers["Authorization"] = "Bearer " + core.create_token(nr, name, admin)
    return c


@pytest.fixture
def profi(db):
    return _client(1, "profi", True)


@pytest.fixture
def standard(db):
    return _client(2, "standard", False)


def _pull(c, since=0, **kw):
    r = c.get("/api/sync/pull", params={"since": since, **kw})
    assert r.status_code == 200, r.text
    return r.json()


def _saetze(c, since=0, table=None):
    return [s for s in _pull(c, since)["changes"] if table is None or s["table"] == table]


def _push(c, *changes):
    r = c.post("/api/sync/push", json={"changes": list(changes)})
    assert r.status_code == 200, r.text
    return r.json()


def _eintrag(c, **extra):
    c.post("/api/collection", json={**FIGUR, **extra})
    return c.get("/api/collection").json()["items"][0]


def _stand(c):
    return c.get("/api/sync/info").json()["rev"]


# ------------------------------------------------------------ Grundlagen

def test_bestand_bekommt_uuid_und_stand(profi):
    """Was schon vor dem Update da war, bekommt bei der Wanderung eine UUID
    und einen Stand – sonst sähe ein Gerät die alte Sammlung nie."""
    _eintrag(profi)
    with core.db() as conn:
        conn.execute("UPDATE collection SET uuid = NULL, rev = NULL")
    core.init_db()
    s = _saetze(profi, table="collection")
    assert len(s) == 1 and len(s[0]["uuid"]) == 36 and s[0]["rev"] > 0


def test_jeder_schreibweg_zaehlt_hoch(profi):
    """Stichprobe über die Endpunkte der Web-App, nicht über SQL: Jeder
    Weg muss den Stand hochzählen, sonst erfährt das Gerät nichts davon."""
    e = _eintrag(profi)
    wege = [
        lambda: profi.patch(f"/api/collection/{e['id']}", json={"quantity": 5}),
        lambda: profi.post(f"/api/collection/{e['id']}/purchases",
                           json={"quantity": 1, "price": 3.5, "source": "Börse"}),
        lambda: profi.post("/api/wanted", json={"item_id": "sw0002", "item_type": "minifig",
                                                "name": "Boba"}),
        lambda: profi.post("/api/lists", json={"name": "Flohmarkt"}),
        lambda: profi.post("/api/import/csv", json={"csv": "Nummer;Anzahl\nsw0003;1"}),
    ]
    for weg in wege:
        vorher = _stand(profi)
        assert weg().status_code == 200
        assert _stand(profi) > vorher


def test_stand_steigt_ueber_tabellen_hinweg_streng(profi):
    _eintrag(profi)
    profi.post("/api/wanted", json={"item_id": "sw0002", "item_type": "minifig", "name": "B"})
    revs = [s["rev"] for s in _saetze(profi)]
    assert revs == sorted(revs) and len(set(revs)) == len(revs)


def test_pull_in_seiten(profi):
    for i in range(5):
        profi.post("/api/wanted", json={"item_id": f"sw{i}", "item_type": "minifig", "name": "x"})
    erste = _pull(profi, limit=2)
    assert erste["more"] and len(erste["changes"]) == 2
    zweite = _pull(profi, since=erste["rev"], limit=10)
    assert not zweite["more"]
    uuids = [s["uuid"] for s in erste["changes"] + zweite["changes"]]
    assert len(uuids) == len(set(uuids)) == 5


def test_verweise_und_benutzer_werden_uebersetzt(profi):
    e = _eintrag(profi, paid_price=4.0, paid_source="manual")
    kauf = _saetze(profi, table="purchases")[0]
    eintrag = _saetze(profi, table="collection")[0]
    assert kauf["fields"]["entry_uuid"] == eintrag["uuid"]
    assert "entry_id" not in kauf["fields"] and "id" not in eintrag["fields"]
    assert eintrag["fields"]["added_by"] == "profi"
    assert e["id"]


# ------------------------------------------------------------ Löschen

def test_loeschen_in_der_web_app_hinterlaesst_vermerk(profi):
    """Ohne Vermerk käme der Eintrag beim nächsten Abgleich vom Gerät
    einfach wieder – mitsamt Kaufbuch."""
    e = _eintrag(profi, paid_price=4.0, paid_source="manual")
    stand = _stand(profi)
    profi.delete(f"/api/collection/{e['id']}")
    weg = _saetze(profi, since=stand)
    assert {s["table"] for s in weg} == {"collection", "purchases"}
    assert all(s.get("deleted") for s in weg)


def test_wiederhergestellt_ist_nicht_geloescht(profi):
    """Das Zurückspielen einer Sicherung löscht erst alles und fügt dann neu
    ein. Die Vermerke der gelöschten Zeilen dürfen nicht stehen bleiben –
    und die Geräte beginnen in einem neuen Zeitalter von vorn."""
    _eintrag(profi)
    vorher = profi.get("/api/sync/info").json()["epoch"]
    sicherung = profi.get("/api/backup").json()
    assert profi.post("/api/restore", json=sicherung).status_code == 200
    assert profi.get("/api/sync/info").json()["epoch"] != vorher
    alle = _saetze(profi)
    lebend = {s["uuid"] for s in alle if not s.get("deleted")}
    geloescht = {s["uuid"] for s in alle if s.get("deleted")}
    assert lebend and not (lebend & geloescht)


# ------------------------------------------------------------ Push

def test_neu_vom_geraet(profi):
    r = _push(profi, {"table": "collection", "uuid": "g-1", "updated_at": 1_700_000_000_000,
                      "fields": {**FIGUR, "added_at": 1_700_000_000, "added_by": "profi",
                                 "notes": "vom Handy"}})
    assert r["rejected"] == [] and r["accepted"][0]["uuid"] == "g-1"
    item = profi.get("/api/collection").json()["items"][0]
    assert item["notes"] == "vom Handy" and item["quantity"] == 2
    # Die Zeit des Geräts bleibt – sie entscheidet später über Konflikte.
    assert _saetze(profi, table="collection")[0]["updated_at"] == 1_700_000_000_000


def test_konflikt_neuer_gewinnt_gleichstand_instanz(profi):
    _eintrag(profi)
    s = _saetze(profi, table="collection")[0]
    alt = s["rev"]
    # Jemand ändert in der Web-App – danach schickt das Gerät auf altem Stand.
    profi.patch(f"/api/collection/{profi.get('/api/collection').json()['items'][0]['id']}",
                json={"notes": "Web"})
    aktuell = _saetze(profi, table="collection")[0]
    aelter = {"table": "collection", "uuid": s["uuid"], "updated_at": aktuell["updated_at"],
              "base_rev": alt, "fields": {"notes": "Handy"}}
    r = _push(profi, aelter)
    assert r["rejected"][0]["reason"] == "conflict"
    assert r["rejected"][0]["server"]["fields"]["notes"] == "Web"
    neuer = {**aelter, "updated_at": aktuell["updated_at"] + 1}
    assert _push(profi, neuer)["rejected"] == []


def test_gleiche_uuid_wird_nie_ueberschrieben(profi):
    """Zwei Geräte, dieselbe Figur, dieselbe UUID (die Gegenstelle leitet sie aus
    dem Artikel ab). Überschriebe die Instanz, wäre eine Figur weg."""
    _push(profi, {"table": "wanted", "uuid": "gleich", "updated_at": 1,
                  "fields": {"item_id": "sw9", "item_type": "minifig", "name": "a", "added_at": 1}})
    r = _push(profi, {"table": "wanted", "uuid": "gleich", "updated_at": 2, "base_rev": None,
                      "fields": {"item_id": "sw9", "item_type": "minifig", "name": "b", "added_at": 1}})
    assert r["rejected"][0]["reason"] == "conflict"
    assert r["rejected"][0]["server"]["fields"]["name"] == "a"


def test_doppelter_artikel_mit_anderer_uuid(profi):
    _eintrag(profi)
    r = _push(profi, {"table": "collection", "uuid": "anders", "updated_at": 1,
                      "fields": {**FIGUR, "added_at": 1}})
    assert r["rejected"][0]["reason"] == "duplicate"
    assert r["rejected"][0]["server"]["fields"]["item_id"] == "sw0001a"


def test_verwaister_kaufposten(profi):
    r = _push(profi, {"table": "purchases", "uuid": "k", "updated_at": 1,
                      "fields": {"entry_uuid": "gibts-nicht", "quantity": 1, "created_at": 1}})
    assert r["rejected"][0]["reason"] == "orphan"


@pytest.mark.parametrize("feld, wert", [("price_used", "1e999"), ("price_used", "-1"),
                                        ("condition", '"kaputt"'), ("quantity", "0")])
def test_ungueltiges_wird_abgewiesen(profi, feld, wert):
    """`1e999` als Preis legte die Web-App lahm (2.90.21) – über den Sync
    darf es genauso wenig herein. Roh geschickt: Pythons JSON liest
    `1e999` als unendlich, kann es aber selbst nicht schreiben."""
    import json
    felder = json.dumps({**FIGUR, "added_at": 1})[:-1] + f', "{feld}": {wert}}}'
    roh = ('{"changes": [{"table": "collection", "uuid": "x", "updated_at": 1, "fields": '
           + felder + '}]}')
    r = profi.post("/api/sync/push", content=roh, headers={"Content-Type": "application/json"})
    assert r.status_code == 200, r.text
    r = r.json()
    assert r["rejected"][0]["reason"] == "invalid"
    assert profi.get("/api/collection").json()["items"] == []


def test_ein_fehler_haelt_die_anderen_nicht_auf(profi):
    r = _push(profi,
              {"table": "collection", "uuid": "a", "updated_at": 1,
               "fields": {**FIGUR, "added_at": 1, "condition": "kaputt"}},
              {"table": "wanted", "uuid": "b", "updated_at": 1,
               "fields": {"item_id": "sw2", "item_type": "minifig", "name": "x", "added_at": 1}})
    assert [a["uuid"] for a in r["accepted"]] == ["b"]


def test_uhr_aus_der_zukunft_wird_gekuerzt(profi):
    """Ein Gerät, dessen Uhr ein Jahr vorgeht, gewönne sonst jeden Konflikt."""
    zukunft = int(time.time() * 1000) + 365 * 86_400_000
    _push(profi, {"table": "wanted", "uuid": "z", "updated_at": zukunft,
                  "fields": {"item_id": "sw2", "item_type": "minifig", "name": "x", "added_at": 1}})
    s = _saetze(profi, table="wanted")[0]
    assert s["updated_at"] <= int(time.time() * 1000) + sync.ZUKUNFT_MS


def test_geloescht_vom_geraet_samt_kaufbuch(profi):
    _eintrag(profi, paid_price=4.0, paid_source="manual")
    s = _saetze(profi, table="collection")[0]
    r = _push(profi, {"table": "collection", "uuid": s["uuid"], "updated_at": s["updated_at"] + 1,
                      "base_rev": s["rev"], "deleted": True})
    assert r["rejected"] == []
    with core.db() as conn:
        assert conn.execute("SELECT COUNT(*) FROM purchases").fetchone()[0] == 0


def test_kaufposten_zieht_die_summe_nach(profi):
    _eintrag(profi)
    e = _saetze(profi, table="collection")[0]
    _push(profi, {"table": "purchases", "uuid": "k1", "updated_at": 1,
                  "fields": {"entry_uuid": e["uuid"], "quantity": 2, "unit_price": 1.25,
                             "source": "Börse", "created_at": 1}})
    assert profi.get("/api/collection").json()["items"][0]["paid_price"] == 2.5


# ------------------------------------------------------------ Rechte

def test_standard_bekommt_keine_kaufpreise_und_kein_kaufbuch(profi, standard):
    _eintrag(profi, paid_price=4.0, paid_source="manual")
    s = _pull(standard)
    assert not s["dealer"]
    assert {x["table"] for x in s["changes"]} == {"collection", "price_history"} \
        or {x["table"] for x in s["changes"]} == {"collection"}
    felder = [x for x in s["changes"] if x["table"] == "collection"][0]["fields"]
    # Weggelassen, nicht auf null gesetzt: „fehlt“ heißt „nicht für dich“.
    assert "paid_price" not in felder and "paid_source" not in felder


def test_standard_kaufpreise_werden_ignoriert_kaufbuch_verboten(profi, standard):
    _eintrag(profi, paid_price=4.0, paid_source="manual")
    e = _saetze(profi, table="collection")[0]
    r = _push(standard, {"table": "collection", "uuid": e["uuid"], "updated_at": e["updated_at"] + 1,
                         "base_rev": e["rev"], "fields": {"paid_price": 0.01, "notes": "neu"}})
    assert r["rejected"] == []
    item = profi.get("/api/collection").json()["items"][0]
    assert item["paid_price"] == 4.0 and item["notes"] == "neu"
    r = _push(standard, {"table": "purchases", "uuid": "k", "updated_at": 1,
                         "fields": {"entry_uuid": e["uuid"], "quantity": 1, "created_at": 1}})
    assert r["rejected"][0]["reason"] == "forbidden"


def test_standard_darf_listen_nur_verbuchen(profi, standard):
    lid = profi.post("/api/lists", json={"name": "Börse"}).json()["id"]
    profi.post(f"/api/lists/{lid}/items", json={"item_id": "sw1", "name": "x", "paid_price": 3})
    liste = _saetze(profi, table="shopping_lists")[0]
    posten = _saetze(profi, table="shopping_items")[0]
    assert "paid_price" not in _saetze(standard, table="shopping_items")[0]["fields"]
    r = _push(standard, {"table": "shopping_lists", "uuid": liste["uuid"], "updated_at": 9**12,
                         "base_rev": liste["rev"], "fields": {"name": "meins"}})
    assert r["rejected"][0]["reason"] == "forbidden"
    r = _push(standard, {"table": "shopping_items", "uuid": posten["uuid"],
                         "updated_at": posten["updated_at"] + 1, "base_rev": posten["rev"],
                         "fields": {"done": 1, "done_by": "standard", "done_at": 5}})
    assert r["rejected"] == []
    r = _push(standard, {"table": "shopping_items", "uuid": posten["uuid"],
                         "updated_at": posten["updated_at"] + 2, "base_rev": r["accepted"][0]["rev"],
                         "fields": {"paid_price": 0}})
    assert r["rejected"][0]["reason"] == "forbidden"


def test_standard_verbucht_mit_ganzer_zeile_wie_die_apps(profi, standard):
    """iPhone und Mac schicken beim Abhaken die ganze Zeile. Die Instanz nahm
    von Standard-Benutzern aber nur die Verbuchen-Felder an und lehnte alles
    ab – der Posten war auf dem Gerät abgehakt, auf der Instanz nicht
    (Durchsicht 17.10.2026). Unverändertes geht durch, Geändertes nicht."""
    lid = profi.post("/api/lists", json={"name": "Börse"}).json()["id"]
    profi.post(f"/api/lists/{lid}/items", json={"item_id": "sw1", "name": "x", "paid_price": 3})
    posten = _saetze(standard, table="shopping_items")[0]
    felder = dict(posten["fields"], done=1, done_by="standard", done_at=5)
    r = _push(standard, {"table": "shopping_items", "uuid": posten["uuid"],
                         "updated_at": posten["updated_at"] + 1, "base_rev": posten["rev"],
                         "fields": felder})
    assert r["rejected"] == []
    neu = _saetze(profi, table="shopping_items")[0]["fields"]
    assert neu["done"] == 1 and neu["paid_price"] == 3
    r = _push(standard, {"table": "shopping_items", "uuid": posten["uuid"],
                         "updated_at": posten["updated_at"] + 2, "base_rev": r["accepted"][0]["rev"],
                         "fields": dict(felder, name="anders")})
    assert r["rejected"][0]["reason"] == "forbidden"


def test_archiv_verschwindet_fuer_standard_und_kommt_zurueck(profi, standard):
    """Das Archiv ist nur für Profis. Für Standard-Benutzer erscheint eine
    archivierte Liste samt Artikeln als gelöscht – und holt ein Profi sie
    zurück, müssen auch die Artikel wiederkommen."""
    lid = profi.post("/api/lists", json={"name": "Börse"}).json()["id"]
    profi.post(f"/api/lists/{lid}/items", json={"item_id": "sw1", "name": "x"})
    stand = _pull(standard)["rev"]
    profi.post(f"/api/lists/{lid}/archive", json={"archived": True})
    danach = _saetze(standard, since=stand)
    assert {s["table"] for s in danach} == {"shopping_lists", "shopping_items"}
    assert all(s.get("deleted") for s in danach)
    stand = _pull(standard)["rev"]
    profi.post(f"/api/lists/{lid}/archive", json={"archived": False})
    zurueck = _saetze(standard, since=stand)
    assert {s["table"] for s in zurueck} == {"shopping_lists", "shopping_items"}
    assert not any(s.get("deleted") for s in zurueck)


def test_ohne_anmeldung_nichts(db):
    c = TestClient(main.app)
    assert c.get("/api/sync/pull").status_code == 401
    assert c.post("/api/sync/push", json={"changes": []}).status_code == 401


def test_eintrag_samt_kaufposten_loeschen_kommt_durch(profi):
    """Der Vorfall aus dem ersten Lauf gegen eine echte Instanz: Das Gerät
    schickte die Löschung des Kaufpostens vor der des Eintrags. Der Posten
    zog die Summe nach, der Eintrag bekam die Uhrzeit der Instanz, seine
    Löschung galt als älter und wurde abgewiesen – der Eintrag kam zurück."""
    _eintrag(profi, paid_price=4.0, paid_source="manual")
    e = _saetze(profi, table="collection")[0]
    k = _saetze(profi, table="purchases")[0]
    geloescht = e["updated_at"] + 1
    r = _push(profi,
              {"table": "purchases", "uuid": k["uuid"], "updated_at": geloescht,
               "base_rev": k["rev"], "deleted": True},
              {"table": "collection", "uuid": e["uuid"], "updated_at": geloescht,
               "base_rev": e["rev"], "deleted": True})
    assert r["rejected"] == []
    assert profi.get("/api/collection").json()["items"] == []
    # Und in der anderen Reihenfolge – Eltern zuerst, wie es die Gegenstelle jetzt tut.
    _eintrag(profi, paid_price=4.0, paid_source="manual")
    e = _saetze(profi, table="collection")[-1]
    k = [s for s in _saetze(profi, table="purchases") if not s.get("deleted")][0]
    r = _push(profi,
              {"table": "collection", "uuid": e["uuid"], "updated_at": geloescht + 10,
               "base_rev": e["rev"], "deleted": True},
              {"table": "purchases", "uuid": k["uuid"], "updated_at": geloescht + 10,
               "base_rev": k["rev"], "deleted": True})
    assert r["rejected"] == []


def test_tagesstand_zurueckspielen_beginnt_neues_zeitalter(profi):
    """Ein Tagesstand ersetzt die ganze Datei – samt altem Zählerstand. Ein
    Gerät, das schon weiter war, hielte sich sonst für aktuell und sähe
    nichts, bis der Zähler wieder aufgeholt hat."""
    import os
    import sqlite3
    _eintrag(profi)
    bdir = os.path.join(os.path.dirname(core.DB_PATH), "backups")
    os.makedirs(bdir, exist_ok=True)
    name = "brickfolio-2026-09-01.db"
    live = sqlite3.connect(core.DB_PATH)
    ziel = sqlite3.connect(os.path.join(bdir, name))
    live.backup(ziel)
    ziel.close()
    live.close()
    vorher = profi.get("/api/sync/info").json()["epoch"]
    r = profi.post("/api/backup_restore_file", json={"name": name})
    assert r.status_code == 200, r.text
    assert profi.get("/api/sync/info").json()["epoch"] != vorher


# --------------------------------------------- Angebote nach dem Push (3.4.1)

def test_push_auf_angebotene_zeile_zieht_angebote_nach(profi, monkeypatch):
    """Verkauft das Gerät eine angebotene Figur und schickt das per Push,
    veröffentlicht die Instanz selbst neu – sonst stand das Angebot weiter im
    Netz, und neu veröffentlichen darf nur ein Admin."""
    import community
    nachgezogen = []
    monkeypatch.setattr(community, "angebote_nachziehen_im_hintergrund",
                        lambda: nachgezogen.append(1))
    _eintrag(profi)
    with core.db() as conn:
        conn.execute("UPDATE collection SET shared = 1, share_qty = 2")
    s = [x for x in _saetze(profi, table="collection")][0]
    _push(profi, {"table": "collection", "uuid": s["uuid"], "updated_at": int(time.time() * 1000),
                  "base_rev": s["rev"], "fields": {"shared": 0, "share_qty": None}})
    assert nachgezogen == [1]
    # Eine gewöhnliche Änderung an einer nie angebotenen Zeile löst nichts aus.
    _push(profi, {"table": "collection", "uuid": "neu-1", "updated_at": 1,
                  "fields": {**FIGUR, "item_id": "sw0002", "added_at": 1}})
    assert nachgezogen == [1]


def test_geraet_loescht_keine_marktpreise(profi):
    """Marktpreise führt die Instanz. Ein Gerät, das seine Preise verfallen
    ließ, schickte die Zeile mit leerem Preis zurück – 464 Einträge waren
    danach ohne Preis (08.11.2026)."""
    _eintrag(profi)
    with core.db() as conn:
        conn.execute("UPDATE collection SET price_new = 12.5, price_used = 8.0, "
                     "price_updated_at = 1")
    e = _saetze(profi, table="collection")[0]
    r = _push(profi, {"table": "collection", "uuid": e["uuid"], "updated_at": e["updated_at"] + 1,
                      "base_rev": e["rev"],
                      "fields": {"price_new": None, "price_used": None, "price_data": None,
                                 "price_updated_at": None, "notes": "neu"}})
    assert r["rejected"] == []
    item = profi.get("/api/collection").json()["items"][0]
    assert item["price_new"] == 12.5 and item["price_used"] == 8.0
    assert item["notes"] == "neu"


def test_neuer_eintrag_vom_geraet_ohne_fremden_preis(profi):
    _push(profi, {"table": "collection", "uuid": "neu", "updated_at": 1,
                  "fields": {**FIGUR, "added_at": 1, "price_used": 999.0}})
    assert profi.get("/api/collection").json()["items"][0]["price_used"] is None


def test_push_haelt_stand_wenn_nebenher_geschrieben_wird(profi, monkeypatch):
    """HTTP 500 im Abgleich einer App (17.12.2026): „database is
    locked“, genau als in der Web-App gleichzeitig der Katalog aufgefrischt
    wurde. Der Push lief in einer aufgeschobenen Transaktion: erst lesen,
    dann schreiben. Hatte dazwischen ein anderer geschrieben, verweigert
    SQLite im WAL-Modus das Hochstufen sofort – ohne die 10 s zu warten, die
    `core.db()` sonst gewährt. Der Push muss sich die Schreibsperre deshalb
    gleich zu Beginn holen; dann wartet der andere, nicht das Gerät."""
    import sqlite3
    echt = sync._anwenden
    nebenher = {}

    def mit_fremdem_schreiber(conn, *a, **k):
        conn.execute("SELECT COUNT(*) FROM collection").fetchone()   # Lesestand halten
        try:
            andere = sqlite3.connect(core.DB_PATH, timeout=0.2)
            andere.execute("INSERT OR REPLACE INTO settings (name, value) VALUES ('x', '1')")
            andere.commit()
            nebenher["geschrieben"] = True
        except sqlite3.OperationalError:
            nebenher["gewartet"] = True     # die Sperre hält der Push
        finally:
            andere.close()
        return echt(conn, *a, **k)

    monkeypatch.setattr(sync, "_anwenden", mit_fremdem_schreiber)
    r = _push(profi, {"table": "wanted", "uuid": "sperre-1", "updated_at": 1,
                      "fields": {"item_id": "sw9", "item_type": "minifig",
                                 "name": "a", "added_at": 1}})
    assert r["accepted"] and not r["rejected"]
    assert nebenher == {"gewartet": True}

def test_preispunkt_ohne_preis_wird_abgelehnt(profi):
    """18.12.2026: Ein Gerät schickte seit dem 15.12. täglich Hunderte
    Preispunkte ohne jeden Preis. Die Statistik nimmt den jüngsten Punkt je
    Artikel und fiel von rund 19.400 € auf 1.665 €. Solche Punkte nimmt die
    Instanz nicht mehr an; einer mit wenigstens einem Preis geht durch."""
    leer = {"table": "price_history", "uuid": "leer-1", "updated_at": 1,
            "fields": {"item_id": "sw0107", "item_type": "minifig", "ts": 1797532104,
                       "price_new": None, "price_used": None, "source": "auto"}}
    voll = {"table": "price_history", "uuid": "voll-1", "updated_at": 1,
            "fields": {"item_id": "sw0107", "item_type": "minifig", "ts": 1797532105,
                       "price_new": None, "price_used": 12.5, "source": "auto"}}
    r = _push(profi, leer, voll)
    assert [a["uuid"] for a in r["accepted"]] == ["voll-1"]
    assert r["rejected"][0]["uuid"] == "leer-1"
    assert r["rejected"][0]["reason"] == "invalid"


def test_statistik_ueberspringt_leere_punkte(profi):
    """Stehen schon leere Punkte im Verlauf, zählt für die Kurve der letzte
    echte Preis – nicht 0 €."""
    e = _eintrag(profi)
    with core.db() as conn:
        conn.execute("UPDATE collection SET price_new = 10, price_used = 10, "
                     "price_updated_at = ? WHERE id = ?", (int(time.time()), e["id"]))
        conn.execute("DELETE FROM price_history")
        tag = 86400 * 20000
        conn.execute("INSERT INTO price_history (item_id, item_type, ts, price_new, "
                     "price_used, source) VALUES ('sw0001a', 'minifig', ?, 10, 10, 'auto')",
                     (tag,))
        conn.execute("INSERT INTO price_history (item_id, item_type, ts, price_new, "
                     "price_used, source) VALUES ('sw0001a', 'minifig', ?, NULL, NULL, 'auto')",
                     (tag + 86400,))
    d = profi.get("/api/stats/dashboard").json()
    assert [p["value"] for p in d["timeline"]] == [20.0]

def _ankauf(uuid="ank-1", art="ankauf"):
    return {"table": "shopping_lists", "uuid": uuid, "updated_at": 1,
            "fields": {"name": "Ankauf Börse", "art": art, "created_at": 1_700_000_000}}


def _ankauf_posten(uuid="ankp-1", liste="ank-1"):
    return {"table": "shopping_items", "uuid": uuid, "updated_at": 1,
            "fields": {"list_uuid": liste, "item_id": "sw0001a", "item_type": "minifig",
                       "name": "Battle Droid", "qty": 1, "paid_price": 4.5,
                       "added_at": 1_700_000_000}}


def test_ankaufsliste_geht_unveraendert_durch_den_abgleich(profi):
    """18.12.2026: Die Apps führen für den Händler-Ankauf die Listenart
    „ankauf“. Die SE muss sie annehmen und genau so weitergeben – und darf
    sie in der eigenen Listenansicht nicht als Einkaufsliste zeigen."""
    r = _push(profi, _ankauf(), _ankauf_posten())
    assert not r["rejected"], r
    s = {x["uuid"]: x for x in _saetze(profi)}
    assert s["ank-1"]["fields"]["art"] == "ankauf"
    assert s["ankp-1"]["fields"]["paid_price"] == 4.5
    namen = [l["name"] for l in profi.get("/api/lists").json()["lists"]]
    assert "Ankauf Börse" not in namen


def test_ankauf_auch_ohne_sammlerprofi(standard):
    """Der Händlermodus hängt in den Apps nicht mehr am Sammlerprofi:
    Ankaufslisten samt Ankaufspreis gleichen auch Standard-Benutzer ab."""
    r = _push(standard, _ankauf(), _ankauf_posten())
    assert not r["rejected"], r
    s = {x["uuid"]: x for x in _saetze(standard)}
    assert s["ankp-1"]["fields"]["paid_price"] == 4.5


def test_einkaufsliste_wird_nicht_zur_ankaufsliste(profi, standard):
    """Die Ausnahme gilt nur für Ankaufslisten: Eine Einkaufsliste lässt sich
    nicht umschreiben, um die Profi-Regel zu umgehen."""
    _push(profi, _ankauf("ek-1", art="einkauf"))
    liste = {x["uuid"]: x for x in _saetze(profi)}["ek-1"]
    r = _push(standard, {"table": "shopping_lists", "uuid": "ek-1", "updated_at": 9**12,
                         "base_rev": liste["rev"], "fields": {"art": "ankauf"}})
    assert r["rejected"][0]["reason"] == "forbidden"


def _zeile(uuid="z-1", liste="ank-1", posten="ankp-1", **mehr):
    felder = {"list_uuid": liste, "item_uuid": posten, "nummer": "sw0001a",
              "art": "minifig", "name": "Battle Droid", "sicher": 92,
              "gleiche": True, "von_hand": False, "zeit": 1_700_000_000,
              "vorschlaege": [{"nummer": "sw0001a", "sicher": 92},
                              {"nummer": "sw0001b", "sicher": 40}],
              "foto": "/uploads/ankauf-abc123.jpg"}
    felder.update(mehr)
    return {"table": "ankauf_zeilen", "uuid": uuid, "updated_at": 1, "fields": felder}


def test_ankauf_zeilen_gehen_durch_den_abgleich(standard):
    """18.12.2026: Beim Händler-Ankauf hält die App je erkannter Figur fest,
    was der Scanner sah – Nummer, Sicherheit, Vorschläge, Foto. Die SE
    nimmt das auch ohne Sammlerprofi an und gibt es unverändert weiter;
    gelöscht kommt es als Löschmarke an."""
    r = _push(standard, _ankauf(), _ankauf_posten(), _zeile())
    assert not r["rejected"], r
    z = {x["uuid"]: x for x in _saetze(standard)}["z-1"]["fields"]
    assert z["list_uuid"] == "ank-1" and z["item_uuid"] == "ankp-1"
    assert z["foto"] == "/uploads/ankauf-abc123.jpg" and z["gleiche"] == 1
    assert z["sicher"] == 92
    import json as _json
    assert len(_json.loads(z["vorschlaege"])) == 2
    stand = _stand(standard)
    r = _push(standard, {"table": "ankauf_zeilen", "uuid": "z-1", "updated_at": 9**12,
                         "deleted": True, "fields": {}})
    assert not r["rejected"], r
    weg = [x for x in _pull(standard, stand)["changes"] if x["uuid"] == "z-1"]
    assert weg and weg[0].get("deleted")


def test_ankauf_zeilen_pruefung(profi):
    """Nur zu Ankaufslisten, höchstens sechs Vorschläge, Foto nur als
    eigener Upload."""
    _push(profi, _ankauf(), _ankauf_posten(), _ankauf("ek-2", art="einkauf"))
    falsch = [
        _zeile("z-a", vorschlaege=[{"nummer": str(i)} for i in range(7)]),
        _zeile("z-b", foto="https://fremd.example/x.jpg"),
        _zeile("z-c", foto="/uploads/../data/brickfolio.db"),
        _zeile("z-d", liste="ek-2", posten=None),
        _zeile("z-e", sicher=0.92),
        _zeile("z-f", sicher=101),
        _zeile("z-g", gleiche=2),
    ]
    r = _push(profi, *falsch, _zeile("z-ok", sicher=None, von_hand=True))
    assert {x["uuid"] for x in r["rejected"]} == {
        "z-a", "z-b", "z-c", "z-d", "z-e", "z-f", "z-g"}
    assert [x["uuid"] for x in r["accepted"]][-1] == "z-ok"


def test_ankauf_zeile_mit_ordner_foto_und_loeschen_mit_liste(standard):
    """Fotos aus dem Ordner-Abgleich heißen `eigen:<hex>.jpg` – die nimmt die
    SE auch an. Und wird die Ankaufsliste gelöscht, gehen ihre Zeilen mit."""
    r = _push(standard, _ankauf(), _ankauf_posten(),
              _zeile(foto="eigen:" + "ab" * 16 + ".jpg"))
    assert not r["rejected"], r
    r = _push(standard, {"table": "shopping_lists", "uuid": "ank-1", "updated_at": 9**12,
                         "deleted": True, "fields": {}})
    assert not r["rejected"], r
    with core.db() as conn:
        assert conn.execute("SELECT COUNT(*) FROM ankauf_zeilen").fetchone()[0] == 0


def test_neue_nummer_vom_geraet_nimmt_die_fotos_mit(profi):
    """30.12.2026: Die Apps stellen fig-… auf die BrickLink-Nummer um und
    schicken die Zeile mit derselben UUID. Die Fotos der Instanz hängen am
    Artikel (item_type, item_id) und müssen mit, sonst sind sie unsichtbar."""
    _eintrag(profi, item_id="fig-017911", name="Moff Gideon")
    with core.db() as conn:
        conn.execute("INSERT INTO item_photos (item_type, item_id, url, added_at)"
                     " VALUES ('minifig', 'fig-017911', '/uploads/" + "a" * 32 + ".jpg', 1)")
    s = _saetze(profi, table="collection")[0]
    r = _push(profi, {"table": "collection", "uuid": s["uuid"], "updated_at": s["updated_at"] + 1,
                      "base_rev": s["rev"], "fields": {"item_id": "sw1531"}})
    assert r["rejected"] == []
    with core.db() as conn:
        e = conn.execute("SELECT item_id, quantity, condition FROM collection").fetchone()
        fotos = [x[0] for x in conn.execute("SELECT item_id FROM item_photos")]
    assert tuple(e) == ("sw1531", 2, "used")
    assert fotos == ["sw1531"]


def test_fotos_bleiben_wenn_die_alte_nummer_noch_gefuehrt_wird(profi):
    _eintrag(profi, item_id="fig-017911", name="Moff Gideon")
    profi.post("/api/wanted", json={"item_id": "fig-017911", "item_type": "minifig",
                                    "name": "Moff Gideon"})
    with core.db() as conn:
        conn.execute("INSERT INTO item_photos (item_type, item_id, url, added_at)"
                     " VALUES ('minifig', 'fig-017911', '/uploads/" + "b" * 32 + ".jpg', 1)")
    s = _saetze(profi, table="collection")[0]
    _push(profi, {"table": "collection", "uuid": s["uuid"], "updated_at": s["updated_at"] + 1,
                  "base_rev": s["rev"], "fields": {"item_id": "sw1531"}})
    with core.db() as conn:
        assert [x[0] for x in conn.execute("SELECT item_id FROM item_photos")] == ["fig-017911"]
