"""Fotos des Händler-Ankaufs im Ordner-Abgleich (18.12.2026).

Die Apps schreiben zu jeder Ankaufszeile mit Kamerafoto `eigen:<hex>.jpg`
und legen das Bild verschlüsselt als bilder/<name>.bild in den Ordner –
Kopf, Nonce, AES-GCM, „<ordner>/bilder/<name>“ gebunden. Windows (die SE im
Desktop-Modus) wendet dieselben Pakete an und muss die Bilder genauso holen
und schreiben, sonst fehlt dort das Foto oder ein anderes Gerät findet es
nicht.
"""
import pathlib
import secrets
import time

import pytest
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

import main  # noqa: F401
import core
import ordner
from test_ordner import Geraet

JPEG = b"\xff\xd8\xff\xe0" + secrets.token_bytes(500)
NAME = "0123456789abcdef0123456789abcdef.jpg"


class EigenesGeraet(Geraet):
    """Wie in test_ordner, aber mit eigenem Ordner – sonst teilten sich die
    Geräte den Fotoordner neben der Datenbank."""
    def __init__(self, tmp, name):
        (tmp / name).mkdir()
        super().__init__(tmp / name, name)

    def fotos(self):
        return pathlib.Path(self.db).parent / "uploads"

    def ankauf_mit_foto(self):
        with self.aktiv(), core.db() as conn:
            lid = conn.execute("INSERT INTO shopping_lists (name, art, created_at) "
                               "VALUES ('Ankauf', 'ankauf', ?)", (int(time.time()),)).lastrowid
            conn.execute("INSERT INTO ankauf_zeilen (list_id, nummer, art, name, sicher, "
                         "zeit, foto) VALUES (?, 'sw0001a', 'minifig', 'Droid', 90, ?, ?)",
                         (lid, int(time.time()), "eigen:" + NAME))
        self.fotos().mkdir(exist_ok=True)
        (self.fotos() / NAME).write_bytes(JPEG)

    def zeilen(self):
        with self.aktiv(), core.db() as conn:
            return [tuple(r) for r in conn.execute("SELECT nummer, foto FROM ankauf_zeilen")]


@pytest.fixture
def zwei(tmp_path):
    wolke = tmp_path / "OneDrive"
    wolke.mkdir()
    a, b = EigenesGeraet(tmp_path, "a"), EigenesGeraet(tmp_path, "b")
    a.einrichten(wolke)
    b.einrichten(wolke, a.code())
    return wolke, a, b


def test_foto_kommt_verschluesselt_beim_anderen_geraet_an(zwei):
    wolke, a, b = zwei
    a.ankauf_mit_foto()
    a.abgleichen()
    datei = wolke / "Nupplo-Abgleich" / "bilder" / (NAME + ".bild")
    assert datei.is_file()
    assert JPEG[4:40] not in datei.read_bytes(), "Bild liegt lesbar im Ordner"
    b.abgleichen()
    b.abgleichen()
    assert b.zeilen() == [("sw0001a", "eigen:" + NAME)]
    assert (b.fotos() / NAME).read_bytes() == JPEG


def test_format_wie_in_den_apps():
    """Kopf + Nonce (12) + Ciphertext + Tag (16), gebunden an
    „<ordner>/bilder/<name>“ – genau so öffnet es die iOS-App."""
    schluessel = secrets.token_bytes(32)
    roh = ordner.bild_verschluesseln(schluessel, "ord-1", NAME, JPEG)
    assert roh.startswith(ordner.KOPF)
    nonce = roh[len(ordner.KOPF):len(ordner.KOPF) + 12]
    assert AESGCM(schluessel).decrypt(nonce, roh[len(ordner.KOPF) + 12:],
                                      f"ord-1/bilder/{NAME}".encode()) == JPEG
    with pytest.raises(Exception):
        ordner.bild_entschluesseln(schluessel, "ord-1", "anderer.jpg", roh)
