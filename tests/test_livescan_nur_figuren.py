"""Live-Scan sucht nur unter Figuren (3.12.0).

Anlass 14.12.2026, Fehltreffer im Live-Scan vom Bildschirm: Im
Stream hält jemand fast immer eine Figur in die Kamera. Unter allem
gesucht, drängten sich Teile und Sets vor die Figur – ein Helm in der Hand
ergab ein Teil statt der Figur, und der Filter „Nur Figuren“ im Browser
ließ danach oft gar nichts mehr übrig. Brickognize hat dafür eine eigene
Suche (/predict/figs/), die Antwort sieht aus wie bei /predict/.

Das normale Foto sucht weiter unter allem.
"""
import io
import time
from pathlib import Path

import pytest
from PIL import Image
from fastapi.testclient import TestClient

import core
import integrations
import main


def _jpeg():
    p = io.BytesIO()
    Image.new("RGB", (60, 80), (200, 200, 200)).save(p, format="JPEG")
    return p.getvalue()


class _Antwort:
    def raise_for_status(self):
        pass

    def json(self):
        return {"items": [{"id": "sw0002a", "type": "fig", "score": 0.8,
                           "name": "Boba Fett", "img_url": ""}],
                "listing_id": "x", "bounding_box": {}}


@pytest.fixture
def adressen(monkeypatch):
    gesehen = []
    monkeypatch.setattr(integrations.requests, "post",
                        lambda url, **_: gesehen.append(url) or _Antwort())
    return gesehen


def test_recognize_waehlt_die_figurensuche(adressen):
    integrations.recognize(_jpeg(), nur_figuren=True)
    integrations.recognize(_jpeg())
    assert adressen == ["https://api.brickognize.com/predict/figs/",
                        "https://api.brickognize.com/predict/"]


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(core, "DB_PATH", str(tmp_path / "figs.db"))
    core.init_db()
    with core.db() as conn:
        uid = conn.execute(
            "INSERT INTO users (username, password_hash, is_admin, is_dealer,"
            " created_at) VALUES ('anna', 'x', 1, 1, ?)",
            (int(time.time()),)).lastrowid
    main._scan_zeiten.clear()
    c = TestClient(main.app)
    c.headers["Authorization"] = "Bearer " + core.create_token(uid, "anna", True)
    return c


def test_scan_nimmt_das_formularfeld(client, adressen):
    """Der Live-Scan schickt `nur_figuren=1`, ein Foto schickt nichts."""
    datei = {"file": ("scan.jpg", _jpeg(), "image/jpeg")}
    assert client.post("/api/scan", files=datei,
                       data={"nur_figuren": "1"}).status_code == 200
    assert client.post("/api/scan", files=datei).status_code == 200
    assert adressen == ["https://api.brickognize.com/predict/figs/",
                        "https://api.brickognize.com/predict/"]


def test_live_scan_setzt_das_feld():
    """Die Oberfläche schickt das Feld nur aus dem Live-Scan, und „Nur
    Figuren“ ist dort ab Werk an."""
    app = (Path(__file__).resolve().parents[1] / "frontend" / "app.js").read_text()
    teil = app[app.index("async function livescanErkennen"):]
    teil = teil[:teil.index("\n}\n")]
    assert 'form.append("nur_figuren", "1")' in teil
    assert app.count('form.append("nur_figuren"') == 1
    assert '["livescan-nurfiguren", LIVESCAN_NURFIGUREN_KEY, true]' in app
