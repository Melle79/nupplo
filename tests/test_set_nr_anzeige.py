"""Set-Nummern ohne „-1“ in der Anzeige (3.9.46).

„75060-1“ ist BrickLinks Zählung; auf der Packung steht „75060“. Die Web-App
zeigt die Endung „-1“ nicht mehr, andere Endungen bleiben. Gespeichert,
abgeglichen und abgefragt wird weiter die volle Nummer – und die Suche trifft
mit und ohne Endung."""
import json
import re
import shutil
import subprocess
import time
from pathlib import Path

import pytest

import core
import main
from fastapi.testclient import TestClient

APP = Path(__file__).resolve().parent.parent / "frontend" / "app.js"


@pytest.mark.skipif(not shutil.which("node"), reason="Node fehlt")
def test_nr_zeigen():
    q = APP.read_text(encoding="utf-8")
    fn = re.search(r"function nrZeigen\(nr\) \{.*?\n\}\n", q, re.S).group(0)
    fälle = ["75060-1", "75245-25", "10221-1", "sw0610", "3626pb1246",
             "71045-1", "5005376-1", "40640-2", None, ""]
    js = fn + f"console.log(JSON.stringify({json.dumps(fälle)}.map(nrZeigen)));"
    aus = subprocess.run(["node", "-e", js], capture_output=True, text=True,
                         check=True).stdout
    assert json.loads(aus) == ["75060", "75245-25", "10221", "sw0610",
                               "3626pb1246", "71045", "5005376", "40640-2",
                               "", ""]


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(core, "DB_PATH", str(tmp_path / "nr.db"))
    core.init_db()
    t = int(time.time())
    with core.db() as conn:
        uid = conn.execute(
            "INSERT INTO users (username, password_hash, is_admin, is_dealer, "
            "created_at) VALUES ('tester', 'x', 1, 0, ?)", (t,)).lastrowid
        conn.execute("INSERT INTO collection (item_id, item_type, name, quantity,"
                     " condition, added_at) VALUES ('75060-1', 'set', 'Slave I',"
                     " 1, 'new', ?)", (t,))
    c = TestClient(main.app)
    c.headers["Authorization"] = "Bearer " + core.create_token(uid, "tester", True)
    return c


def test_sammlungssuche_trifft_mit_und_ohne_endung(client):
    for q in ("75060", "75060-1"):
        items = client.get("/api/collection", params={"q": q}).json()["items"]
        assert [i["item_id"] for i in items] == ["75060-1"], q
