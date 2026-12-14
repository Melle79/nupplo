"""Tauschnachrichten übersetzen – auf der Instanz, ohne fremden Dienst (3.12.0).

Wunsch vom 11.12.2026: Kommt eine Tauschnachricht in einer anderen Sprache,
soll SE sie selbst übersetzen können. Die Nachrichten sind Ende-zu-Ende-
verschlüsselt und nur hier lesbar; sie an einen Übersetzungsdienst zu
schicken, würde genau das aufheben. Deshalb Argos Translate: läuft auf der
CPU, braucht Internet nur zum Laden eines Sprachpakets, und der Server
dort erfährt dabei nur das Sprachpaar, nie den Text.

Entschieden (11.12.2026):
- standardmäßig aus, einschaltbar in den Einstellungen;
- nur eingehende Nachrichten, in die Sprache der Oberfläche;
- erst ein Knopf „Übersetzen“, danach „Immer automatisch übersetzen“;
- Sprachpakete von argos-net.com, erst nach Rückfrage mit Größe;
- Übersetzungen nur lokal (eigene Tabelle) – nicht in der Sicherung, nicht
  im Abgleich, und Meldungen tragen immer das Original.

Argos selbst ist schwer zu installieren: `pip install argostranslate` zieht
stanza und damit PyTorch nach, über 5 GB. Gebraucht wird davon nichts – der
Satz-Erkenner läuft hier fest über MiniSBD. Im Image steht Argos deshalb
mit `--no-deps` und nur den echten Laufzeit-Abhängigkeiten
(requirements-uebersetzung.txt). `import stanza` steht in Argos trotzdem
ganz oben; ein leeres Modul an seiner Stelle reicht, weil es nie benutzt
wird. Fehlt Argos ganz (alte Images, eigene Installation), gibt es einfach
keinen Knopf.
"""
import importlib.util
import os
import sys
import threading
import time
import types
from pathlib import Path

import requests

import core

# argos-net.com lehnt den Standard-Kennsatz von urllib mit 403 ab (am
# 11.12.2026 getestet) – und genau den benutzt Argos beim eigenen Laden.
# Deshalb lädt Nupplo Index und Pakete selbst, mit eigenem Kennsatz.
KENNSATZ = "Nupplo-SE (+https://nupplo.com)"
INDEX_URL = ("https://raw.githubusercontent.com/argosopentech/"
             "argospm-index/main/index.json")
INDEX_FRIST = 24 * 3600
ZWISCHEN = "en"                    # Argos übersetzt alles über Englisch
# Kurze Zeilen („ok“, „👍“, „sw0442?“) erkennt niemand zuverlässig. Ein
# falscher Knopf unter „ok“ wäre schlimmer als gar keiner.
MIN_BUCHSTABEN = 12
MIN_SICHERHEIT = 0.80
# Was Argos am 11.12.2026 anbot (Index), in den Kürzeln von py3langid.
# Norwegisch heißt dort „no“, bei Argos „nb“ (ARGOS_KUERZEL).
SPRACHEN = ["ar", "az", "bg", "bn", "ca", "cs", "da", "de", "el", "en", "eo",
            "es", "et", "eu", "fa", "fi", "fr", "ga", "gl", "he", "hi", "hu",
            "id", "it", "ja", "ko", "ky", "lt", "lv", "ms", "no", "nl", "pl",
            "pt", "ro", "ru", "sk", "sl", "sq", "sv", "sw", "th", "tl", "tr",
            "uk", "ur", "vi", "zh"]
ARGOS_KUERZEL = {"no": "nb"}

_lock = threading.Lock()           # eine Übersetzung zur Zeit – CPU schonen
_index = {"am": 0, "daten": None}
_groessen: dict = {}
_laden = {"laeuft": False, "paar": "", "geladen": 0, "gesamt": 0,
          "fehler": "", "fertig_am": 0}
_argos_geladen = {"mod": None}
_erkenner = {"mod": None}


def ordner() -> Path:
    """Sprachpakete liegen neben der Datenbank, damit sie ein neues Image
    überleben – 65–285 MB je Richtung lädt man nicht bei jedem Update neu."""
    return Path(os.path.dirname(core.DB_PATH) or ".") / "uebersetzung"


def verfuegbar() -> bool:
    """Ist Argos überhaupt installiert? Ohne Import – der kostet Sekunden."""
    return all(importlib.util.find_spec(m) is not None
               for m in ("argostranslate", "ctranslate2", "py3langid"))


def eingeschaltet() -> bool:
    return core.get_setting("tausch_uebersetzung") == "1"


def automatisch() -> bool:
    return eingeschaltet() and core.get_setting("tausch_uebersetzung_auto") == "1"


def _argos():
    """Argos laden – einmal, mit fester Einstellung, ohne stanza/PyTorch."""
    if _argos_geladen["mod"] is not None:
        return _argos_geladen["mod"]
    pakete = ordner() / "pakete"
    pakete.mkdir(parents=True, exist_ok=True)
    os.environ["ARGOS_PACKAGES_DIR"] = str(pakete)
    os.environ["ARGOS_CHUNK_TYPE"] = "MINISBD"
    if importlib.util.find_spec("stanza") is None:
        sys.modules.setdefault("stanza", types.ModuleType("stanza"))
    from argostranslate import package, sbd, translate
    # MiniSBD holt sein kleines Satzmodell beim ersten Mal selbst; es soll
    # beim Paket liegen, nicht im Heimordner des Containers, der beim
    # nächsten Update weg ist.
    try:
        sbd.minisbd_models.cache_dir = str(ordner() / "minisbd")
    except AttributeError:
        pass
    _argos_geladen["mod"] = (package, translate)
    return _argos_geladen["mod"]


def erkennen(text: str):
    """Sprache einer Nachricht oder None, wenn es nicht sicher ist.

    Das Land im Profil hilft nicht: Ein Belgier schreibt Französisch,
    Niederländisch oder Deutsch. Also erkennt der Text selbst.
    """
    if sum(ch.isalpha() for ch in text or "") < MIN_BUCHSTABEN:
        return None
    if _erkenner["mod"] is None:
        from py3langid.langid import MODEL_FILE, LanguageIdentifier
        erk = LanguageIdentifier.from_model_file(MODEL_FILE, norm_probs=True)
        # Nur Sprachen, für die es bei Argos ein Paket gibt: Sonst landet ein
        # kurzer deutscher Satz schon mal bei Luxemburgisch, und dafür gäbe
        # es ohnehin nichts zu laden.
        erk.set_languages(SPRACHEN)
        _erkenner["mod"] = erk
    sprache, sicher = _erkenner["mod"].classify(text)
    if sicher < MIN_SICHERHEIT:
        return None
    return ARGOS_KUERZEL.get(sprache, sprache)


def kette(von: str, nach: str) -> list:
    """Welche Pakete es braucht. Argos hat nur Paare mit Englisch – eine
    französische Nachricht auf Deutsch braucht fr→en und en→de."""
    if von == nach:
        return []
    if ZWISCHEN in (von, nach):
        return [(von, nach)]
    return [(von, ZWISCHEN), (ZWISCHEN, nach)]


def _installiert() -> set:
    pakete = ordner() / "pakete"
    if not pakete.is_dir():
        return set()
    aus = set()
    for p in pakete.iterdir():
        # Argos legt je Paket einen Ordner „translate-fr_en-1_9“ an.
        name = p.name
        if p.is_dir() and name.startswith("translate-") and "_" in name:
            paar = name[len("translate-"):].split("-")[0]
            von, _, nach = paar.partition("_")
            aus.add((von, nach))
    return aus


def bereit(von: str, nach: str) -> bool:
    k = kette(von, nach)
    return bool(k) and set(k) <= _installiert()


def index() -> list:
    jetzt = time.time()
    if _index["daten"] is None or jetzt - _index["am"] > INDEX_FRIST:
        r = requests.get(INDEX_URL, headers={"User-Agent": KENNSATZ},
                         timeout=20)
        r.raise_for_status()
        _index.update(am=jetzt, daten=r.json())
    return _index["daten"]


def _eintrag(von: str, nach: str):
    for p in index():
        if (p.get("from_code") == von and p.get("to_code") == nach
                and p.get("type", "translate") == "translate" and p.get("links")):
            return p
    return None


def _groesse(url: str) -> int:
    if url not in _groessen:
        r = requests.head(url, headers={"User-Agent": KENNSATZ},
                          timeout=20, allow_redirects=True)
        r.raise_for_status()
        _groessen[url] = int(r.headers.get("Content-Length") or 0)
    return _groessen[url]


def fehlende(von: str, nach: str) -> list:
    """Was noch zu laden ist, mit Größe – für die Rückfrage vorher."""
    da = _installiert()
    aus = []
    for paar in kette(von, nach):
        if paar in da:
            continue
        e = _eintrag(*paar)
        if not e:
            raise LookupError("Für %s→%s gibt es kein Sprachpaket" % paar)
        aus.append({"von": paar[0], "nach": paar[1], "url": e["links"][0],
                    "bytes": _groesse(e["links"][0])})
    return aus


def laden_stand() -> dict:
    return dict(_laden)


def laden_starten(von: str, nach: str) -> bool:
    """Pakete im Hintergrund laden. False, wenn schon ein Laden läuft."""
    if _laden["laeuft"]:
        return False
    liste = fehlende(von, nach)
    _laden.update(laeuft=True, paar="%s>%s" % (von, nach), geladen=0,
                  gesamt=sum(p["bytes"] for p in liste), fehler="",
                  fertig_am=0)
    threading.Thread(target=_laden_lauf, args=(liste,), daemon=True).start()
    return True


def _laden_lauf(liste: list) -> None:
    ziel = ordner() / "laden"
    ziel.mkdir(parents=True, exist_ok=True)
    try:
        package, translate = _argos()
        for p in liste:
            datei = ziel / ("%s_%s.argosmodel" % (p["von"], p["nach"]))
            with requests.get(p["url"], headers={"User-Agent": KENNSATZ},
                              stream=True, timeout=60) as r:
                r.raise_for_status()
                with open(datei, "wb") as f:
                    for stueck in r.iter_content(1 << 20):
                        f.write(stueck)
                        _laden["geladen"] += len(stueck)
            package.install_from_path(datei)
            datei.unlink(missing_ok=True)
        # Argos merkt sich die installierten Sprachen; ohne das sähe es die
        # neuen erst nach einem Neustart.
        translate.get_installed_languages.cache_clear()
    except Exception as e:
        _laden["fehler"] = str(e)[:200]
    finally:
        for rest in ziel.glob("*.argosmodel"):
            rest.unlink(missing_ok=True)
        _laden.update(laeuft=False, fertig_am=int(time.time()))


def uebersetzen(text: str, von: str, nach: str) -> str:
    if not bereit(von, nach):
        raise LookupError("Sprachpaket fehlt")
    _, translate = _argos()
    with _lock:
        return translate.translate(text, von, nach)


# ------------------------------------------------- lokal gemerkt, nie geteilt

def gemerkt(msg_ids: list, nach: str) -> dict:
    if not msg_ids:
        return {}
    with core.db() as conn:
        zeilen = conn.execute(
            "SELECT msg_id, von, text FROM tausch_uebersetzungen"
            " WHERE nach = ? AND msg_id IN (%s)" % ",".join("?" * len(msg_ids)),
            [nach, *msg_ids]).fetchall()
    return {z["msg_id"]: {"von": z["von"], "text": z["text"]} for z in zeilen}


def merken(msg_id: int, von: str, nach: str, text: str) -> None:
    with core.db() as conn:
        conn.execute(
            "INSERT INTO tausch_uebersetzungen (msg_id, von, nach, text,"
            " created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(msg_id, nach)"
            " DO UPDATE SET von = excluded.von, text = excluded.text,"
            " created_at = excluded.created_at",
            (msg_id, von, nach, text, int(time.time())))
