"""Nupplo – FastAPI-Backend (Scan, Sammlung, Benutzer)."""
import asyncio
import base64
import hashlib
import collections
import functools
import html
import io
import ipaddress
import json
import math
import os
import re
import sqlite3
import threading
import time
import urllib.parse
import uuid
from typing import Literal

import requests
from fastapi import (Depends, FastAPI, File, Form, HTTPException, Request,
                     Response, UploadFile)
from fastapi.exceptions import RequestValidationError
from starlette.concurrency import run_in_threadpool
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

import brickmerge
import cmf
import core
import crypto_box
import figurteile
import hub
import hubpreise
import integrations
import katalogschutz
import namensfarben
import push
import totp
import themes

app = FastAPI(title="Nupplo SE", docs_url=None, redoc_url=None)

FRONTEND_DIR = os.environ.get("FRONTEND_DIR", "/app/frontend")


# Antworten komprimieren. Die Sammlung ist eine lange Liste sehr ähnlicher
# Datensätze – so etwas schrumpft dramatisch (gemessen: 1,82 MB auf 0,03 MB).
# Betrifft auch app.js, style.css und index.html. Hinter dem Cloudflare-Tunnel
# würde Cloudflare komprimieren; im Heimnetz, wo die meisten die App
# benutzen, tat es bisher niemand.
# Stufe 6 statt der Voreinstellung 9: Gemessen an app.js 22 statt 45 ms
# Rechenzeit für 179,1 statt 178,5 KB – praktisch dieselbe Größe für die
# Hälfte der CPU, und die ist auf einem NAS knapp.
app.add_middleware(GZipMiddleware, minimum_size=1024, compresslevel=6)


@app.middleware("http")
async def security_headers(request: Request, call_next):
    """Grundschutz im Browser.

    Kostet nichts und nimmt drei Angriffswege aus dem Spiel: fremde Seiten
    dürfen die App nicht in einen Rahmen stecken (Klickfallen), der Browser
    darf Dateitypen nicht raten, und Adressen fließen nicht an fremde Seiten
    ab. Die Regeln für Inhalte lassen Bilder von BrickLink und Rebrickable
    ausdrücklich zu – ohne sie bliebe der halbe Katalog leer.
    """
    response = await call_next(request)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "SAMEORIGIN")
    response.headers.setdefault("Referrer-Policy", "same-origin")
    # Was die App nicht braucht, soll auch niemand von ihr aus anfordern
    # können – etwa über eine eingebettete Fremdseite. **Die Kamera bleibt
    # erlaubt**: Gescannt wird zwar über ein Dateifeld mit `capture`, das
    # diese Regel gar nicht betrifft, aber ein `camera=()` wäre eine Falle
    # für den Tag, an dem jemand auf `getUserMedia` umstellt.
    response.headers.setdefault(
        "Permissions-Policy",
        "camera=(self), microphone=(), geolocation=(), payment=(), "
        "usb=(), midi=(), serial=()")
    if not request.url.path.startswith("/api/"):
        response.headers.setdefault("Content-Security-Policy", "; ".join([
            "default-src 'self'",
            # Katalogbilder liegen bei BrickLink, Rebrickable – und, für
            # alles Gescannte, bei Brickognize. Dessen Vorschaubilder
            # liegen in einem Google-Storage-Bucket; CSP kennt keine
            # Pfade, deshalb steht hier der ganze Host. Fehlte er, blieben
            # genau die Artikel ohne Bild, die per Foto erfasst wurden.
            # `blob:` ist das gerade aufgenommene bzw. hereingezogene Foto:
            # Die Vorschau zeigt es aus dem Arbeitsspeicher, bevor es
            # überhaupt hochgeladen wird. Ohne diese Erlaubnis blockierte der
            # Browser genau das Bild, das man selbst ausgewählt hat – die
            # Vorschau blieb ein Platzhalter. Es verweist immer auf Daten
            # dieser Seite, kann also nichts von außen nachladen.
            "img-src 'self' data: blob: https://img.bricklink.com "
            "https://cdn.rebrickable.com https://*.bricklink.com "
            "https://*.rebrickable.com https://storage.googleapis.com "
            # Brickmerges Setbilder lädt der Browser selbst (3.9.13), nur
            # mit „Setbilder von Brickmerge zeigen“ – der Server behält
            # davon keine Kopie.
            "https://www.brickmerge.de",
            "style-src 'self' 'unsafe-inline'",
            "script-src 'self'",
            "connect-src 'self'",
            "frame-ancestors 'self'",
            "base-uri 'self'",
            "form-action 'self'",
        ]))
    return response


@app.middleware("http")
async def cache_control(request: Request, call_next):
    """Wie lange dürfen Browser Frontend-Dateien behalten?

    Adressen mit Versionsmarke (`/static/app.js?v=1.50.2`) dürfen sie
    dauerhaft behalten: Die Marke setzt die Startseite aus APP_VERSION ein,
    eine neue Version ergibt also eine neue Adresse. Das spart bei jedem
    Start mehrere Rückfragen – am Handy der spürbare Teil.

    Alles ohne Marke – die Startseite selbst, sw.js, das Manifest, Symbole –
    muss beim Server nachfragen, sonst käme ein Update nie an.
    """
    response = await call_next(request)
    path = request.url.path
    # Schriftdateien tragen ihren Schnitt im Namen und ändern sich nie – ein
    # anderer Schnitt hieße eine andere Datei. Sie dürfen deshalb ohne Marke
    # dauerhaft bleiben; das spart bei jedem Start sechs Rückfragen.
    versioniert = (request.query_params.get("v")
                   or path.startswith("/static/fonts/"))
    if path.startswith("/static/") and versioniert:
        response.headers["Cache-Control"] = \
            "public, max-age=31536000, immutable"
    elif (path == "/" or path.startswith("/static/")
            or path in ("/sw.js", "/manifest.webmanifest")):
        response.headers["Cache-Control"] = "no-cache"
    return response


# ------------------------------------------------- Von außen genutzt?
#
# **Merken statt Prüfen.** Ob die App von außen *erreichbar* ist, lässt sich
# von innen nicht zuverlässig ausprobieren: Sie kennt ihre öffentliche
# Adresse nicht, und ein Aufruf aus dem eigenen Netz an die eigene
# öffentliche Adresse leitet der Router oft intern um. Ob sie von außen
# *genutzt* wird, verrät dagegen jede Anfrage: Über Cloudflare kommen
# `CF-Ray`/`CF-Connecting-IP` mit, über Cloudflare Access zusätzlich dessen
# Anmeldenachweis (`Cf-Access-Jwt-Assertion`, Cookie `CF_Authorization`);
# ein eigener Reverse Proxy mit Portfreigabe setzt `X-Forwarded-For` mit
# einer öffentlichen Adresse. Die Absenderadresse selbst hilft nicht – im
# Container kommt alles aus dem Docker-Netz, auch der Aufruf vom Sofa.
#
# Gezählt werden nur **angemeldete** App-Anfragen: Manifest, Symbole oder
# eine Ausnahme in der Access-Richtlinie ergäben sonst ein falsches „ohne
# Schutz". Gefälschte Kopfzeilen aus dem Heimnetz ändern nur die Anzeige.
EXTERN_FRIST = 30 * 86400           # so lange gilt „von außen genutzt"
EXTERN_SCHREIBTAKT = 600            # höchstens alle zehn Minuten schreiben
_extern_geschrieben = {"mit": 0.0, "ohne": 0.0, "connect": 0.0}


def _extern_art(request: Request):
    """(Weg, mit Access) für eine Anfrage von außen – sonst None."""
    # Über den Vermittler (connect.py): steht im ASGI-Scope, nicht in einer
    # Kopfzeile – die ließe sich aus dem Heimnetz fälschen.
    if request.scope.get("nupplo.connect"):
        return "connect", False
    h = request.headers
    if h.get("cf-ray") or h.get("cf-connecting-ip"):
        weg = "cloudflare"
    else:
        erste = (h.get("x-forwarded-for") or "").split(",")[0].strip()
        try:
            if not erste or not ipaddress.ip_address(erste).is_global:
                return None
        except ValueError:
            return None
        weg = "proxy"
    access = bool(h.get("cf-access-jwt-assertion")
                  or request.cookies.get("CF_Authorization"))
    return weg, access


def _extern_merken(weg: str, access: bool) -> None:
    jetzt = time.time()
    # Über den Vermittler kommen nur gekoppelte Geräte – das ist weder „ohne
    # Zugangsschutz“ noch Cloudflare Access, sondern ein eigener Fall.
    art = "connect" if weg == "connect" else "mit" if access else "ohne"
    if jetzt - _extern_geschrieben[art] < EXTERN_SCHREIBTAKT:
        return
    _extern_geschrieben[art] = jetzt
    core.set_setting("extern_zuletzt", str(int(jetzt)))
    core.set_setting("extern_weg", weg)
    if art == "connect":
        core.set_setting("extern_connect", str(int(jetzt)))
        return
    if access:
        core.set_setting("extern_mit_access", str(int(jetzt)))
    else:
        core.set_setting("extern_ohne_access", str(int(jetzt)))
    if access:
        return
    # Das Passwort steht allein vor der App. Einmal sagen, wenn ein Admin
    # dann ohne zweiten Faktor dasteht – `_notify` legt denselben Hinweis
    # nie zweimal an, auch nicht nach dem Wegklicken.
    with core.db() as conn:
        offen = conn.execute(
            "SELECT 1 FROM users WHERE is_admin = 1 AND "
            "(totp_secret IS NULL OR totp_secret = '') LIMIT 1").fetchone()
    if offen:
        # Fester Schlüssel statt NULL: Im eindeutigen Index der Tabelle ist
        # NULL nie gleich NULL – ohne ihn käme der Hinweis immer wieder.
        _notify("sicherheit",
                "Nupplo wird von außen genutzt – ohne Zugangsschutz davor",
                "Vor der App steht nur das Passwort. Mit der "
                "Zwei-Faktor-Anmeldung kommt ein Code aus einer "
                "Authenticator-App dazu.",
                item_type="system", item_id="extern")


def extern_stand() -> dict:
    """Was die Oberfläche über die Nutzung von außen weiß."""
    jetzt = time.time()

    def zeit(schluessel):
        try:
            return int(core.get_setting(schluessel) or 0)
        except ValueError:
            return 0
    zuletzt = zeit("extern_zuletzt")
    mit, ohne = zeit("extern_mit_access"), zeit("extern_ohne_access")
    ueber_connect = zeit("extern_connect")
    return {"genutzt": jetzt - zuletzt < EXTERN_FRIST,
            "zuletzt": zuletzt or None,
            "weg": core.get_setting("extern_weg") or None,
            "mit_access": jetzt - mit < EXTERN_FRIST,
            "ohne_access": jetzt - ohne < EXTERN_FRIST,
            "ohne_access_zuletzt": ohne or None,
            "connect": jetzt - ueber_connect < EXTERN_FRIST}


@app.middleware("http")
async def preise_verfallen_lassen(request: Request, call_next):
    """Vor jeder Antwort: zu alte zentrale Preise aus dem Weg räumen.

    Höchstens einmal je Minute, siehe `_preise_verfallen`. So hängt die
    Grenze nicht am stündlichen Hintergrundlauf.
    """
    if request.url.path.startswith("/api/") \
            and time.time() - _verfall_zuletzt[0] > 60:
        _verfall_zuletzt[0] = time.time()
        try:
            await run_in_threadpool(_preise_verfallen)
        except Exception:
            pass
    return await call_next(request)


@app.middleware("http")
async def extern_beobachten(request: Request, call_next):
    response = await call_next(request)
    try:
        if request.url.path.startswith("/api/") \
                and request.headers.get("authorization") \
                and response.status_code < 400:
            art = _extern_art(request)
            if art:
                # Im Threadpool: `_extern_merken` schreibt alle paar Minuten
                # in die Datenbank, und das darf die Ereignisschleife nicht
                # anhalten, während ein Hintergrundlauf die Datei sperrt.
                await run_in_threadpool(_extern_merken, *art)
    except Exception:
        pass                      # Beobachten darf nie eine Anfrage stören
    return response


def _umbenennung_melden() -> None:
    """Einmal sagen, dass Brickfolio jetzt Nupplo SE heißt (3.0.0).

    Nur auf Instanzen, die es schon gab – eine frisch eingerichtete kennt
    den alten Namen nicht. Der Merker verhindert, dass der Hinweis nach dem
    Wegklicken bei jedem Neustart wiederkommt.
    """
    if core.get_setting("hinweis_nupplo"):
        return
    with core.db() as conn:
        bestehend = conn.execute("SELECT COUNT(*) FROM users").fetchone()[0]
    if bestehend:
        _notify("umbenennung", "Brickfolio heißt jetzt Nupplo SE",
                "SE steht für Server Edition – die Fassung, die du selbst "
                "betreibst. Neuer Name, neues Logo – sonst bleibt alles, wie "
                "es war: "
                "deine Sammlung, deine Einstellungen und die Verbindung zum "
                "Tausch-Netzwerk. Das Symbol auf dem Startbildschirm "
                "aktualisiert sich beim nächsten Hinzufügen.",
                item_type="system", item_id="nupplo")
    core.set_setting("hinweis_nupplo", "1")


@app.on_event("startup")
def startup():
    core.init_db()
    try:
        _umbenennung_melden()
    except Exception as e:                      # nie am Start scheitern
        print(f"[nupplo] Hinweis zur Umbenennung übersprungen: {e}", flush=True)
    threading.Thread(target=_price_refresher, daemon=True).start()
    threading.Thread(target=_preis_takt, daemon=True).start()
    threading.Thread(target=hubpreise.waechter,
                     args=(integrations.price_region,), daemon=True).start()
    threading.Thread(target=_sicherungs_waechter, daemon=True).start()
    # Die breiten Merkmalswörter im Hintergrund bereitlegen. Steht das
    # Ergebnis schon in den Einstellungen, ist das in Millisekunden vorbei;
    # muss gezählt werden, wartet wenigstens niemand vor dem Suchfeld.
    threading.Thread(target=_breite_merkmalswoerter, daemon=True).start()



# Wie oft nachgesehen wird, ob der heutige Tagesstand schon liegt. Der
# Aufruf ist billig – gibt es die Datei, kehrt er sofort zurück.
SICHERUNG_TAKT = 15 * 60


def _sicherungs_waechter():
    """Sieht viertelstündlich nach, ob die Tagessicherung schon liegt.

    **Vorher hing das an der Preisschleife, und die schläft zwölf Stunden.**
    Damit entstand der Tagesstand irgendwann zwischen Mitternacht und Mittag
    – je nachdem, wann der Container zuletzt neu startete –, und der halbe
    Tag davor war ungeschützt.

    Am 30.08.2026 ist genau das eingetreten: Letzter Neustart 29.08. um
    23:33, Sicherung dort übersprungen (die des 29. lag schon), nächster
    Lauf wäre 30.08. um 11:35 gewesen. Zurückgespielt wurde um 10:55 – vierzig
    Minuten zu früh, und ein ganzer Tag Arbeit hing an der Sicherheitskopie,
    die das Zurückspielen selbst anlegt.

    Ein eigener Faden, weil die Sicherung nichts mit Preisen zu tun hat und
    nicht davon abhängen soll, wie lange ein BrickLink-Lauf dauert.
    """
    time.sleep(60)          # den Start nicht ausbremsen
    while True:
        try:
            _auto_backup()
        except Exception as e:
            print(f"[nupplo] Auto-Sicherung übersprungen: {e}",
                  flush=True)
        time.sleep(SICHERUNG_TAKT)

def preis_stapel(anzahl: int, stale_s: int = 0) -> int:
    """Wie viele Einträge ein Lauf nimmt, damit alle rechtzeitig drankommen.

    **Vorher waren es feste 40 – und das reichte irgendwann nicht mehr.**
    Zwei Läufe am Tag zu 40 sind 80 Preise täglich; wer 926 Artikel hat,
    bräuchte 133. Die Folge war kein Fehler, sondern ein Rückstand: Jeder
    Artikel kam nur alle 11,6 Tage dran, und damit stand dauerhaft ein
    Drittel der Sammlung als »älter als 7 Tage« da. Am 05.09.2026 waren es
    328 von 926 – genau die Zahl, die diese Rechnung vorhersagt.

    Also wird der Stapel aus der Menge berechnet: Er muss reichen, um in
    `PRICE_STALE_SECONDS` einmal durch alles zu kommen. Ein Viertel
    Zuschlag für Ausfälle, ein Deckel fürs Kontingent. Bei zwei API-Rufen
    je Artikel sind das am Deckel 1.600 Rufe am Tag – gegen BrickLinks
    5.000, und der Namens-Nachtrag teilt sich dasselbe Kontingent.

    **Ab etwa 5.600 Artikeln greift der Deckel**, dann dauert eine Runde
    wieder länger als sieben Tage. Das ist Absicht: Lieber ein ehrlicher
    Rückstand als ein gesperrter Zugang.
    """
    # Seit 3.9.17 muss eine Runde so schnell durch sein, wie neu geholt
    # wird (`_auffrischen_nach_s`), bei stündlichen Läufen.
    tage = (stale_s or PRICE_STALE_SECONDS) / 86400
    noetig = anzahl / (tage * PRICE_LAEUFE_JE_TAG)
    return max(PRICE_STAPEL_MIN,
               min(PRICE_STAPEL_MAX, math.ceil(noetig * 1.25)))


def _preis_takt():
    """Stündlich: Altes verfallen lassen, dann frische Preise holen.

    Bis 3.9.16 lief das im Zwölf-Stunden-Takt und frischte erst nach
    sieben Tagen auf. Jetzt wird jede Stunde geholt, was fällig ist: aus
    dem Hub alles älter als `PRICE_STALE_SECONDS` (20 Stunden), mit eigenem
    Schlüssel nach dem Abstand, den der Betreiber gewählt hat.
    """
    time.sleep(120)   # Start nicht ausbremsen
    while True:
        try:
            _preise_verfallen()
            _preise_auffrischen()
        except Exception as e:
            print(f"[nupplo] Preis-Refresh übersprungen: {e}", flush=True)
        time.sleep(3600)


def _preis_artikel() -> int:
    """Wie viele Einträge aller Listen einen Preis brauchen."""
    with core.db() as conn:
        return sum(conn.execute(
            f"SELECT COUNT(*) FROM {table} WHERE "
            "item_id NOT LIKE 'fig-%' AND item_id NOT LIKE "
            "'manuell-%' AND item_id NOT LIKE 'custom-%'").fetchone()[0]
            for table in PRICE_TABLES)


# Mit eigenem Schlüssel entscheidet der Betreiber, wie oft geholt wird:
# „wenn jemand seinen eigenen Bricklink-Key eingibt, sollte er selbst
# entscheiden können wie oft der die Preise abruft. Das einzige was wir
# machen, dass wir voreingestellt aller 24 Stunden angeben.“ – „und ich
# würde es in Stunden angeben.“ (15.10.2026)
PREISABRUF_STD = 24
PREISABRUF_MAX = 720             # 30 Tage


def preisabruf_stunden() -> int:
    """Alle wie viele Stunden mit eigenem Schlüssel neu geholt wird."""
    try:
        n = int(core.get_setting("preisabruf_stunden") or 0)
    except (TypeError, ValueError):
        n = 0
    return n if 1 <= n <= PREISABRUF_MAX else PREISABRUF_STD


def _auffrischen_nach_s() -> int:
    """Ab welchem Alter ein Preis neu geholt wird.

    Aus dem Hub nach 20 Stunden – das bleibt unter seinen 26. Mit eigenem
    Schlüssel nach der gewählten Zahl Stunden, eine halbe Stunde früher,
    damit der stündliche Lauf sie nicht um fast eine Stunde verpasst.
    """
    if hubpreise.an():
        return PRICE_STALE_SECONDS
    return max(1800, preisabruf_stunden() * 3600 - 1800)


def _anzeige_ab() -> int:
    """Gespeicherte Preise, die älter sind, werden nicht gezeigt.

    Seit 3.9.31 gibt es diese Grenze nicht mehr (0): Ein Preis verschwindet
    nie, er bleibt mit seinem Stand stehen, bis ein neuerer kommt (30.10.2026). Bis 3.9.30 löschte die Instanz Figurenpreise aus dem Hub
    nach 26 Stunden – holte der Preisdienst nicht rechtzeitig nach, stand
    die Figur ohne Preis da (Testsammlung: 173 statt 161 ohne Preis).
    """
    return 0


def _preise_auffrischen() -> None:
    """Was älter als `_auffrischen_nach_s` ist, neu holen.

    Aus dem Hub wird nur im lokalen Abzug nachgeschlagen; das kostet nichts
    und darf deshalb alles auf einmal nehmen.
    """
    if not integrations.preise_moeglich():
        return
    hub_an = hubpreise.an()
    nach = _auffrischen_nach_s()
    # Der Stapel gilt für alle Listen zusammen, die Sammlung kommt zuerst.
    rest = -1 if hub_an else preis_stapel(_preis_artikel(), nach)
    for table in PRICE_TABLES:
        if rest == 0:
            break
        cutoff = int(time.time()) - nach
        with core.db() as conn:
            # **Zuerst die ältesten.** Ohne `ORDER BY` entscheidet die
            # Zeilennummer, und ein Artikel, dessen Abruf dauernd scheitert,
            # käme in jedem Lauf wieder vorn zu liegen – während die dahinter
            # nie an die Reihe kämen.
            rows = conn.execute(
                f"SELECT * FROM {table} WHERE "
                "item_id NOT LIKE 'fig-%' AND item_id NOT LIKE 'manuell-%' "
                "AND item_id NOT LIKE 'custom-%' "
                "AND (price_updated_at IS NULL OR price_updated_at < ?) "
                "ORDER BY COALESCE(price_updated_at, 0) "
                "LIMIT ?", (cutoff, rest)).fetchall()
        if rest > 0:
            rest -= len(rows)
        geholt = 0
        for row in rows:
            # Nupplo für Windows: Ist das Tageslimit dieses Geräts erreicht,
            # warten die übrigen bis morgen (`integrations.kontingent_stand`).
            if not hub_an and desktop.an() and not integrations.kontingent_stand()["frei"]:
                rest = 0
                break
            try:
                _fetch_and_store_prices(dict(row), table)
                geholt += 1
            except Exception:
                pass
            # BrickLink nicht fluten; der Hub-Abzug liegt lokal.
            time.sleep(0 if hub_an else 2)
        if geholt:
            print(f"[nupplo] Preis-Refresh ({table}): "
                  f"{geholt} Einträge", flush=True)


# Wann zuletzt verfallen gelassen wurde – siehe `preise_verfallen_lassen`.
_verfall_zuletzt = [0.0]


def _preise_verfallen() -> int:
    """Zentrale Figurenpreise älter als `hubpreise.FRISCH_STUNDEN` leeren.
    Setpreise bleiben bis zu einem neueren Abruf stehen. Mit eigenem
    Schlüssel geschieht nichts (`_anzeige_ab`).

    **Gelöscht wird nur, was angezeigt würde**: Ø-Preise und die
    Preisübersicht am Eintrag. Wann zuletzt geholt wurde, bleibt stehen –
    daran hängen Reihenfolge und Hinweise. Damit zeigt keine Ansicht mehr
    einen alten Figurenpreis, ohne dass jede Stelle einzeln prüfen muss.
    """
    grenze = _anzeige_ab()
    if not grenze:
        return 0
    n = 0
    with core.db() as conn:
        for table in PRICE_TABLES:
            n += conn.execute(
                f"UPDATE {table} SET price_new = NULL, price_used = NULL, "
                "price_data = NULL WHERE COALESCE(price_updated_at, 0) < ? "
                "AND item_type != 'set' "
                "AND (price_new IS NOT NULL OR price_used IS NOT NULL "
                "OR price_data IS NOT NULL)", (grenze,)).rowcount
    return n

def _price_refresher():
    """Jahre und Set-Inhalte nachtragen, Katalog und Teiledatei holen.
    Die Preise selbst holt `_preis_takt`."""
    time.sleep(120)   # Start nicht ausbremsen
    while True:
        try:
            # Preise gehen auch ohne eigenen Schlüssel, wenn sie aus dem Hub
            # kommen; Jahre und Set-Inhalte brauchen dagegen BrickLink.
            mit_bl = integrations.bricklink_enabled()
            if integrations.preise_moeglich():
                for table in PRICE_TABLES:
                    # Fehlende Erscheinungsjahre nachtragen (NULL = nie geprüft)
                    with core.db() as conn:
                        yrows = conn.execute(
                            f"SELECT id, item_type, item_id FROM {table} WHERE "
                            "year IS NULL AND item_id NOT LIKE 'fig-%' "
                            "AND item_id NOT LIKE 'manuell-%' LIMIT 60").fetchall()
                    if not mit_bl:
                        yrows = []
                    filled = 0
                    for r in yrows:
                        try:
                            item = integrations.bricklink_item(r["item_type"],
                                                               r["item_id"])
                            year = item.get("year") or 0
                        except LookupError:
                            year = 0    # geprüft, BrickLink kennt kein Jahr
                        except Exception:
                            time.sleep(1.5)
                            continue
                        with core.db() as conn:
                            conn.execute(
                                f"UPDATE {table} SET year = ? WHERE id = ?",
                                (year, r["id"]))
                        filled += 1
                        time.sleep(1.5)
                    if filled:
                        print(f"[nupplo] Jahres-Nachtrag ({table}): "
                              f"{filled} Einträge", flush=True)
                with core.db() as conn:
                    srows = conn.execute(
                        "SELECT DISTINCT item_id FROM collection WHERE "
                        "item_type = 'set' AND item_id NOT LIKE 'manuell-%' "
                        "AND item_id NOT IN (SELECT set_no FROM set_meta) "
                        "LIMIT 10").fetchall()
                if not mit_bl:
                    srows = []
                for r in srows:
                    try:
                        _store_set_contents(
                            r["item_id"],
                            integrations.bricklink_subsets(r["item_id"]))
                    except Exception:
                        pass
                    time.sleep(2)
                if srows:
                    print(f"[nupplo] Set-Inhalte: {len(srows)} Sets "
                          f"geladen", flush=True)
        except Exception as e:
            print(f"[nupplo] Preis-Refresh übersprungen: {e}", flush=True)
        try:
            _resolve_gone_items()
        except Exception as e:
            print(f"[nupplo] Change-Log-Abgleich übersprungen: {e}",
                  flush=True)
        try:
            _katalog_changelog()
        except Exception as e:
            print(f"[nupplo] Katalog-Abgleich übersprungen: {e}",
                  flush=True)
        try:
            _katalog_ziehen()
        except Exception as e:
            print(f"[nupplo] Katalog holen übersprungen: {e}", flush=True)
        try:
            figurteile.ziehen()
        except Exception as e:
            print(f"[nupplo] Teiledatei holen übersprungen: {e}", flush=True)
        try:
            _setnamen_ziehen()
        except Exception as e:
            print(f"[nupplo] Setnamen holen übersprungen: {e}", flush=True)
        try:
            _setdaten_ziehen()
        except Exception as e:
            print(f"[nupplo] Setdaten holen übersprungen: {e}", flush=True)
        try:
            _junge_sets_nachpruefen()
        except Exception as e:
            print(f"[nupplo] Junge Sets prüfen übersprungen: {e}", flush=True)
        try:
            # Nach dem Ziehen: Die neuen Zeilen haben noch keinen Namen.
            _katalog_namen()
        except Exception as e:
            print(f"[nupplo] Namen nachschlagen übersprungen: {e}",
                  flush=True)
        time.sleep(12 * 3600)


# ---------------------------------------------------------------- Auth-Helfer

def current_user(request: Request) -> dict:
    header = request.headers.get("Authorization", "")
    if not header.startswith("Bearer "):
        raise HTTPException(401, "Nicht angemeldet")
    payload = core.decode_token(header[7:])
    if not payload:
        raise HTTPException(401, "Sitzung abgelaufen – bitte neu anmelden")
    # Die Zwischenmarke aus dem ersten Anmeldeschritt ist keine Sitzung.
    # Ohne diese Zeile käme man mit halb erledigter Anmeldung an alle Daten –
    # die Zwei-Faktor-Prüfung wäre damit wirkungslos.
    if payload.get("zweck"):
        raise HTTPException(401, "Anmeldung ist noch nicht abgeschlossen")
    with core.db() as conn:
        row = conn.execute(
            "SELECT id, username, is_admin, is_dealer, theme, sort_pref, lang, "
            "token_epoch, totp_secret FROM users "
            "WHERE id = ?", (int(payload["sub"]),)).fetchone()
    if not row:
        raise HTTPException(401, "Sitzung ungültig – bitte neu anmelden")
    _connect_zweiter_faktor(request, row)
    # Rechte und Gültigkeit kommen aus der Datenbank, nicht aus dem Token:
    # Ein Passwortwechsel zählt den Stand hoch und beendet damit alle
    # bisherigen Sitzungen – sonst liefe ein abhandengekommenes Token bis zu
    # 90 Tage weiter, obwohl das Passwort längst ein anderes ist.
    if int(payload.get("tv") or 0) != int(row["token_epoch"] or 0):
        raise HTTPException(401, "Sitzung beendet – bitte neu anmelden")
    return {"id": row["id"], "name": row["username"],
            "is_admin": bool(row["is_admin"]),
            "is_dealer": bool(row["is_dealer"]),
            "theme": row["theme"], "sort_pref": row["sort_pref"],
            "lang": row["lang"]}


CONNECT_OHNE_2FA = ("Über den Zugriff ohne Portfreigabe geht es auf dieser "
                    "Instanz nur mit zweitem Faktor – bitte in der Web-App "
                    "unter Profil die Zwei-Faktor-Anmeldung einrichten.")


def _connect_zweiter_faktor(request: Request, row) -> None:
    """Über Nupplo Connect nur mit zweitem Faktor, wenn der Admin es will.

    **Bei jeder Anfrage, nicht nur beim Anmelden.** Das Gerät meldet sich zu
    Hause oft direkt an und geht erst unterwegs über den Vermittler – eine
    Prüfung nur beim Anmelden ließe diese Sitzung durch. Gewünscht am
    30.09.2026, nachdem über den Vermittler keine Code-Abfrage kam: Das
    Konto hatte keinen zweiten Faktor, und Cloudflare Access, das sonst vor
    der Web-App fragt, liegt auf diesem Weg nicht dazwischen.
    """
    if not request.scope.get("nupplo.connect"):
        return
    if core.get_setting("connect_nur_2fa") != "1":
        return
    if not ("totp_secret" in row.keys() and row["totp_secret"]):
        raise HTTPException(403, CONNECT_OHNE_2FA)


def dealer_user(user: dict = Depends(current_user)) -> dict:
    if not user["is_dealer"]:
        raise HTTPException(403, "Nur für Sammlerprofis")
    return user


def pflege_user(user: dict = Depends(current_user)) -> dict:
    """Admin oder Sammlerprofi – für Eingriffe, die die ganze Instanz
    betreffen (Nummern umstellen, Zeilen zusammenführen, Themen nachladen).
    Bis 2.90.21 durfte das jedes Konto."""
    if not (user["is_admin"] or user["is_dealer"]):
        raise HTTPException(403, "Nur für Admins und Sammlerprofis")
    return user


def admin_user(user: dict = Depends(current_user)) -> dict:
    if not user["is_admin"]:
        raise HTTPException(403, "Nur für Admins")
    return user


# ---------------------------------------------------------------- Modelle

def _benutzername(roh: str) -> str:
    """Prüft einen Benutzernamen und gibt ihn aufgeräumt zurück.

    Bisher stand an drei Stellen je eine eigene, halbe Fassung: Die
    Längenprüfung von Pydantic zählt die **rohe** Eingabe, danach wurde
    gestrippt. „  " kam damit als zwei Zeichen durch und landete als leerer
    Name in der Datenbank – anmelden konnte sich damit niemand mehr, und in
    der Benutzerverwaltung stand eine namenlose Zeile.

    Steuerzeichen sind ebenfalls draußen: Ein Name mit Zeilenumbruch zerlegt
    jede Liste, in der er auftaucht.

    Doppelte Namen fängt die Datenbank ab (`UNIQUE … COLLATE NOCASE`), die
    Aufrufer prüfen zusätzlich vorher, um eine verständliche Meldung zu geben.
    """
    name = (roh or "").strip()
    if len(name) < 2:
        raise HTTPException(400, "Der Benutzername braucht mindestens "
                                 "zwei Zeichen")
    if len(name) > 60:
        raise HTTPException(400, "Der Benutzername ist zu lang "
                                 "(höchstens 60 Zeichen)")
    if any(ord(z) < 32 or ord(z) == 127 for z in name):
        raise HTTPException(400, "Der Benutzername enthält Zeichen, die "
                                 "nicht erlaubt sind")
    return name


class LoginBody(BaseModel):
    username: str = Field(min_length=1, max_length=60)
    password: str = Field(min_length=1, max_length=200)


class UserBody(BaseModel):
    username: str = Field(min_length=2, max_length=60)
    password: str = Field(min_length=8, max_length=200)
    is_admin: bool = False


# Nur die drei Sorten, die es im Katalog gibt. `condition` wurde schon immer
# geprüft, `item_type` nicht – so landete "raumschiff" klaglos in der
# Datenbank und tauchte danach in Adressen und Auswertungen wieder auf.
ITEM_TYPE_RE = "^(minifig|set|part)$"

# Bild: entweder eine Adresse auf der eigenen Instanz oder http(s). Alles
# andere (javascript:, data:, file: …) hat hier nichts verloren.
IMG_URL_RE = r"^$|^/(uploads|catalog)/|^/catalog\?|^https?://"


class AddItemBody(BaseModel):
    item_id: str = Field(min_length=1, max_length=60)
    year: int = Field(default=0, ge=0, le=2100)
    item_type: str = Field(default="minifig", pattern=ITEM_TYPE_RE)
    name: str = Field(min_length=1, max_length=300)
    img_url: str = Field(default="", max_length=600, pattern=IMG_URL_RE)
    bricklink_url: str = Field(default="", max_length=600)
    quantity: int = Field(default=1, ge=1, le=999)
    condition: str = Field(default="used", pattern="^(new|used)$")
    notes: str = Field(default="", max_length=1000)
    paid_price: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    paid_source: str | None = Field(default=None, pattern="^(manual|set)$")


class UpdateItemBody(BaseModel):
    quantity: int | None = Field(default=None, ge=0, le=999)
    condition: str | None = Field(default=None, pattern="^(new|used)$")
    notes: str | None = Field(default=None, max_length=1000)
    item_id: str | None = Field(default=None, min_length=1, max_length=60)
    name: str | None = Field(default=None, min_length=1, max_length=300)
    img_url: str | None = Field(default=None, max_length=600, pattern=IMG_URL_RE)
    bricklink_url: str | None = Field(default=None, max_length=600)
    year: int | None = Field(default=None, ge=0, le=2100)
    # Von Hand gesetztes Thema. Leer heißt „Ohne Thema“ – und die
    # Automatik rührt ein vorhandenes ohnehin nicht an, ein von Hand
    # gesetztes bleibt also stehen.
    theme: str | None = Field(default=None, max_length=60)
    paid_price: float | None = Field(default=None, ge=0, allow_inf_nan=False)


# ---------------------------------------------------------------- Auth

def _owner_name() -> str:
    """Anzeigename für Logo/Titel: DB-Einstellung, sonst ENV, sonst leer.

    Leer ist ein gültiger Zustand: Dann trägt das Symbol keinen Namen und der
    Titel lautet schlicht »Dein Nupplo«. Früher stand hier ein fester
    Vorname – der erschien dann bei jedem, der nichts eingestellt hatte.
    """
    import os as _os
    # NUPPLO_NAME seit 3.0.0; BRICKFOLIO_NAME gilt weiter, damit bestehende
    # docker-compose-Dateien nach dem Umbenennen nichts verlieren.
    name = core.get_setting("owner_name") or (
        _os.environ.get("NUPPLO_NAME") or _os.environ.get(
            "BRICKFOLIO_NAME", "")).strip()
    return name


def _app_title() -> str:
    """»Xs Nupplo«, solange ein Name gesetzt ist – sonst »Dein Nupplo«."""
    wer = _owner_name()
    if not wer:
        return "Dein Nupplo"
    # „Lukas' Nupplo“, nicht „Lukas's“ – wie in der Oberfläche.
    return wer + ("'" if re.search(r"[sßxz]$", wer, re.I) else "'s") + " Nupplo"


@app.get("/api/setup")
def setup_status():
    """Öffentlich: Steht die Ersteinrichtung noch aus?"""
    with core.db() as conn:
        count = conn.execute("SELECT COUNT(*) c FROM users").fetchone()["c"]
    return {"needed": count == 0, "owner_name": _owner_name(),
            "default_theme": core.get_setting("default_theme") or "classic"}


class SetupBody(BaseModel):
    username: str = Field(min_length=2, max_length=40)
    password: str = Field(min_length=8, max_length=200)


_setup_sperre = threading.Lock()


@app.post("/api/setup")
def setup_create_admin(body: SetupBody):
    """Legt das erste Admin-Konto an – nur solange keine Benutzer existieren."""
    username = _benutzername(body.username)
    # Zählen und Anlegen unter einer Sperre: Zwei gleichzeitige Aufrufe
    # hätten sonst beide „noch kein Konto“ gesehen und zwei Admins angelegt.
    with _setup_sperre, core.db() as conn:
        count = conn.execute("SELECT COUNT(*) c FROM users").fetchone()["c"]
        if count > 0:
            raise HTTPException(409, "Die Einrichtung ist bereits "
                                     "abgeschlossen – bitte anmelden")
        # Wer die Instanz einrichtet, ist ihr Eigner – und bekommt deshalb
        # auch die Profi-Rolle. Vorher blieb er Standard-Benutzer: Kaufpreise,
        # Einkaufslisten und Verkaufsliste waren ausgeblendet, und der Weg
        # dorthin führte über die Benutzerverwaltung, wo er sich selbst zum
        # Profi machen musste. Ein Einrichtungsassistent, nach dem man sich
        # erst selbst freischaltet, ist keiner.
        cur = conn.execute(
            "INSERT INTO users (username, password_hash, is_admin, "
            "is_dealer, created_at) VALUES (?, ?, 1, 1, ?)",
            (username, core.hash_password(body.password),
             int(time.time())))
        uid = cur.lastrowid
    token = core.create_token(uid, username, True)
    return {"token": token, "username": username,
            "is_admin": True, "is_dealer": True}


@app.get("/api/me")
def whoami(user: dict = Depends(current_user)):
    return {"username": user["name"], "is_admin": user["is_admin"],
            "is_dealer": user["is_dealer"],
            "theme": user.get("theme"), "lang": user.get("lang"),
            "sort_pref": user.get("sort_pref"),
            "default_theme": core.get_setting("default_theme") or "classic"}


# --------------------------------------------- Schutz vor Passwortraten
#
# Ohne Bremse kann jemand beliebig oft raten – im Heimnetz verschmerzbar, bei
# einer Portfreigabe nicht. Gezählt wird je Konto *und* je Herkunft:
#
#   je Konto   – dagegen hilft dem Angreifer kein Wechsel der Adresse
#   je Herkunft– dagegen hilft ihm keine Liste von Benutzernamen
#
# Bewusst kein hartes Sperren des Kontos: Sonst könnte ein Fremder jeden
# aussperren, indem er absichtlich falsch rät. Nach der Wartezeit geht es
# von selbst weiter.
LOGIN_MAX = 10                 # Fehlversuche
LOGIN_WINDOW = 15 * 60         # innerhalb dieser Zeit (Sekunden)
_login_fails: dict = {}


def _login_key(request: Request) -> str:
    """Herkunft der Anfrage. Hinter einem Tunnel steht die echte Adresse im
    Header – der ist fälschbar, taugt also nur als grobe Streuung; die
    eigentliche Bremse ist die Zählung je Konto."""
    direkt = request.client.host if request.client else "?"
    # Über Connect setzt das Gerät die Kopfzeilen selbst; die Herkunft steht
    # dort im Scope (Vermittler-IP oder feste Kennung je Gerät).
    if request.scope.get("nupplo.connect"):
        return direkt
    # Den Kopfzeilen nur glauben, wenn die Anfrage von einem Rechner im
    # eigenen Netz kommt – dort sitzt der Tunnel oder Proxy. Kommt sie direkt
    # aus dem Internet, ist die Absenderadresse echt und die Kopfzeile
    # beliebig; mit ihr ließ sich die Bremse je Herkunft umgehen
    # (Gesamttest 26.09.2026).
    try:
        vertraut = not ipaddress.ip_address(direkt).is_global
    except ValueError:
        vertraut = False
    if not vertraut:
        return direkt
    fwd = request.headers.get("cf-connecting-ip") or \
        request.headers.get("x-forwarded-for", "").split(",")[0].strip()
    return fwd or direkt


def _login_blocked(*schluessel) -> int:
    """Wie viele Sekunden muss noch gewartet werden? 0 = freie Bahn."""
    jetzt = time.time()
    wartezeit = 0
    for s in schluessel:
        versuche = [t for t in _login_fails.get(s, []) if jetzt - t < LOGIN_WINDOW]
        _login_fails[s] = versuche
        if len(versuche) >= LOGIN_MAX:
            wartezeit = max(wartezeit, int(LOGIN_WINDOW - (jetzt - versuche[0])))
    return wartezeit


def _login_failed(*schluessel):
    jetzt = time.time()
    for s in schluessel:
        _login_fails.setdefault(s, []).append(jetzt)
    # Nicht unbegrenzt wachsen lassen – abgelaufene Einträge wegräumen.
    if len(_login_fails) > 2000:
        for s in list(_login_fails):
            _login_fails[s] = [t for t in _login_fails[s]
                               if jetzt - t < LOGIN_WINDOW]
            if not _login_fails[s]:
                del _login_fails[s]


@app.post("/api/login")
def login(body: LoginBody, request: Request):
    name = body.username.strip()
    keys = (f"u:{name.lower()}", f"i:{_login_key(request)}")
    warte = _login_blocked(*keys)
    if warte:
        raise HTTPException(429, "Zu viele Fehlversuche – bitte "
                                 f"{max(1, warte // 60)} Minuten warten")
    with core.db() as conn:
        row = conn.execute(
            "SELECT * FROM users WHERE username = ?", (name,)
        ).fetchone()
    if not row or not core.verify_password(body.password, row["password_hash"]):
        _login_failed(*keys)
        raise HTTPException(401, "Benutzername oder Passwort falsch")
    # Geglückt: beide Zähler zurücksetzen. Auch den für die Herkunft – sonst
    # sperrt eine Familie hinter einer Adresse sich gegenseitig aus, wenn
    # jemand ein paarmal danebentippt. Wer sich erfolgreich anmeldet, hat
    # gültige Zugangsdaten; wer keine hat, kommt nie an diese Stelle.
    for k in keys:
        _login_fails.pop(k, None)
    # Schon hier, nicht erst beim ersten Datenzugriff: Wer ohne zweiten
    # Faktor über den Vermittler kommt, soll gleich lesen, warum.
    _connect_zweiter_faktor(request, row)

    # Zweiter Faktor, falls eingeschaltet: Das Passwort allein reicht dann
    # nicht. Statt des Sitzungs-Tokens kommt eine kurzlebige Zwischenmarke
    # zurück – sie erlaubt ausschließlich den zweiten Schritt.
    if "totp_secret" in row.keys() and row["totp_secret"]:
        return {"totp_required": True,
                "challenge": core.create_token(row["id"], row["username"],
                                               False, minutes=5,
                                               zweck="2fa")}
    return _login_antwort(row)


def _login_antwort(row) -> dict:
    token = core.create_token(row["id"], row["username"], row["is_admin"])
    is_dealer = bool(row["is_dealer"]) if "is_dealer" in row.keys() else False
    theme = row["theme"] if "theme" in row.keys() else None
    sort_pref = row["sort_pref"] if "sort_pref" in row.keys() else None
    lang = row["lang"] if "lang" in row.keys() else None
    return {"token": token, "username": row["username"],
            "is_admin": bool(row["is_admin"]), "is_dealer": is_dealer,
            "theme": theme, "sort_pref": sort_pref, "lang": lang,
            "default_theme": core.get_setting("default_theme") or "classic"}


class TotpLoginBody(BaseModel):
    challenge: str
    code: str = Field(min_length=4, max_length=40)


@app.post("/api/login/2fa")
def login_2fa(body: TotpLoginBody, request: Request):
    """Zweiter Schritt: Einmalcode oder Rettungscode."""
    daten = core.decode_token(body.challenge)
    if not daten or daten.get("zweck") != "2fa":
        raise HTTPException(401, "Anmeldung abgelaufen – bitte neu beginnen")
    uid = int(daten["sub"])
    keys = (f"t:{uid}", f"i:{_login_key(request)}")
    warte = _login_blocked(*keys)
    if warte:
        raise HTTPException(429, "Zu viele Fehlversuche – bitte "
                                 f"{max(1, warte // 60)} Minuten warten")
    with core.db() as conn:
        row = conn.execute("SELECT * FROM users WHERE id = ?", (uid,)).fetchone()
    if not row or not row["totp_secret"]:
        raise HTTPException(401, "Zwei-Faktor ist nicht aktiv")

    schritt = totp.pruefe(row["totp_secret"], body.code, row["totp_last"])
    if schritt is not None:
        with core.db() as conn:
            conn.execute("UPDATE users SET totp_last = ? WHERE id = ?",
                         (schritt, uid))
        for k in keys:
            _login_fails.pop(k, None)
        return _login_antwort(row)

    # Kein gültiger Einmalcode – dann vielleicht ein Rettungscode.
    rest = json.loads(row["totp_recovery"] or "[]")
    gehasht = next((h for h in totp.rettungscode_hashes(body.code)
                    if h in rest), None)
    if gehasht:
        rest.remove(gehasht)                 # gilt genau einmal
        with core.db() as conn:
            conn.execute("UPDATE users SET totp_recovery = ? WHERE id = ?",
                         (json.dumps(rest), uid))
        for k in keys:
            _login_fails.pop(k, None)
        antwort = _login_antwort(row)
        antwort["recovery_used"] = True
        antwort["recovery_left"] = len(rest)
        return antwort

    _login_failed(*keys)
    raise HTTPException(401, "Code stimmt nicht")


THEMES = ("classic", "galaxy", "nova")


class ThemeBody(BaseModel):
    theme: str = Field(max_length=20)


@app.post("/api/me/theme")
def set_my_theme(body: ThemeBody, user: dict = Depends(current_user)):
    """Gewähltes Design im Profil speichern – gilt dann auf allen Geräten."""
    if body.theme not in THEMES:
        raise HTTPException(400, "Unbekanntes Design")
    with core.db() as conn:
        conn.execute("UPDATE users SET theme = ? WHERE id = ?",
                     (body.theme, user["id"]))
    return {"ok": True, "theme": body.theme}


LANGS = ("de", "en")


class LangBody(BaseModel):
    lang: str = Field(max_length=5)


# --------------------------------------------- Zwei-Faktor (freiwillig)

@app.get("/api/me/2fa")
def totp_status(user: dict = Depends(current_user)):
    with core.db() as conn:
        row = conn.execute("SELECT totp_secret, totp_recovery FROM users "
                           "WHERE id = ?", (user["id"],)).fetchone()
    aktiv = bool(row["totp_secret"])
    return {"active": aktiv,
            "recovery_left": len(json.loads(row["totp_recovery"] or "[]"))
            if aktiv else 0,
            "extern": extern_stand()}


class TotpStartBody(BaseModel):
    password: str = Field(min_length=1, max_length=200)


@app.post("/api/me/2fa/start")
def totp_start(body: TotpStartBody, user: dict = Depends(current_user)):
    """Einrichtung beginnen. Das Passwort wird nochmal verlangt – sonst
    könnte an einem offen stehenden Gerät jemand fremd einen zweiten Faktor
    einrichten und den Besitzer aussperren."""
    with core.db() as conn:
        row = conn.execute("SELECT password_hash, totp_secret FROM users "
                           "WHERE id = ?", (user["id"],)).fetchone()
    if not core.verify_password(body.password, row["password_hash"]):
        raise HTTPException(403, "Das Passwort ist falsch")
    if row["totp_secret"]:
        raise HTTPException(409, "Zwei-Faktor ist bereits aktiv")
    secret = totp.neuer_schluessel()
    with core.db() as conn:
        conn.execute("UPDATE users SET totp_pending = ? WHERE id = ?",
                     (secret, user["id"]))
    return {"secret": secret,
            "otpauth": totp.otpauth_url(secret, user["name"],
                                        _app_title())}


@app.get("/api/me/2fa/qr")
def totp_qr(user: dict = Depends(current_user)):
    """QR-Code zur laufenden Einrichtung, als SVG.

    Bewusst erst nach dem Anmelden erreichbar und nur für den eigenen,
    noch unbestätigten Schlüssel – der Code enthält schließlich das
    Geheimnis im Klartext.
    """
    with core.db() as conn:
        row = conn.execute("SELECT totp_pending FROM users WHERE id = ?",
                           (user["id"],)).fetchone()
    if not row["totp_pending"]:
        raise HTTPException(404, "Keine Einrichtung begonnen")
    import io

    import segno
    url = totp.otpauth_url(row["totp_pending"], user["name"],
                           _app_title())
    puffer = io.BytesIO()
    # **Mit viewBox statt fester Größe** (`omitsize`). Die Oberfläche zeigt
    # den Code in 200 px; ein SVG mit festen 265 px und ohne viewBox wird
    # dabei nicht verkleinert, sondern **abgeschnitten** – rechts und unten
    # fehlte ein Drittel, und keine Authenticator-App konnte ihn lesen
    # (gemeldet am 25.09.2026 mit dem Google Authenticator). Dazu der Rand,
    # den die Norm verlangt (4 Module), und ein weißer Grund im Bild selbst,
    # damit es auf keinem dunklen Design dunkel auf dunkel steht.
    segno.make(url, error="m").save(puffer, kind="svg", scale=5, border=4,
                                    omitsize=True, light="#fff")
    return Response(puffer.getvalue(), media_type="image/svg+xml",
                    headers={"Cache-Control": "no-store"})


class TotpCodeBody(BaseModel):
    code: str = Field(min_length=4, max_length=40)


@app.post("/api/me/2fa/confirm")
def totp_confirm(body: TotpCodeBody, user: dict = Depends(current_user)):
    """Erst wenn ein Code aus der App stimmt, wird eingeschaltet – so kann
    sich niemand mit einem falsch übertragenen Schlüssel aussperren."""
    with core.db() as conn:
        row = conn.execute("SELECT totp_pending FROM users WHERE id = ?",
                           (user["id"],)).fetchone()
    if not row["totp_pending"]:
        raise HTTPException(400, "Keine Einrichtung begonnen")
    schritt = totp.pruefe(row["totp_pending"], body.code)
    if schritt is None:
        raise HTTPException(403, "Code stimmt nicht – Uhrzeit des Geräts prüfen")
    codes = totp.neue_rettungscodes()
    with core.db() as conn:
        conn.execute("UPDATE users SET totp_secret = totp_pending, "
                     "totp_pending = NULL, totp_last = ?, totp_recovery = ? "
                     "WHERE id = ?",
                     (schritt, json.dumps([totp.rettungscode_hash(c)
                                           for c in codes]), user["id"]))
    # **Alle anderen Sitzungen enden.** Wer den zweiten Faktor einschaltet,
    # will auch, dass ein Gerät, das schon angemeldet ist, ihn braucht –
    # vorher blieb es bis zu 90 Tage drin. Das eigene Gerät bekommt, wie beim
    # Passwortwechsel, eine frische Sitzung mit.
    core.sitzungen_beenden(user["id"])
    with core.db() as conn:
        urow = conn.execute("SELECT id, username, is_admin FROM users "
                            "WHERE id = ?", (user["id"],)).fetchone()
    token = core.create_token(urow["id"], urow["username"], urow["is_admin"])
    # Die Rettungscodes gehen genau hier einmal hinaus – danach liegen nur
    # noch ihre Hashes in der Datenbank.
    return {"ok": True, "recovery_codes": codes, "token": token}


class TotpOffBody(BaseModel):
    password: str = Field(min_length=1, max_length=200)
    code: str = Field(min_length=4, max_length=40)


@app.post("/api/me/2fa/disable")
def totp_disable(body: TotpOffBody, user: dict = Depends(current_user)):
    """Ausschalten verlangt beides – Passwort und einen gültigen Code."""
    with core.db() as conn:
        row = conn.execute("SELECT password_hash, totp_secret, totp_last "
                           "FROM users WHERE id = ?", (user["id"],)).fetchone()
    if not row["totp_secret"]:
        raise HTTPException(400, "Zwei-Faktor ist nicht aktiv")
    if not core.verify_password(body.password, row["password_hash"]):
        raise HTTPException(403, "Das Passwort ist falsch")
    if totp.pruefe(row["totp_secret"], body.code, row["totp_last"]) is None:
        raise HTTPException(403, "Code stimmt nicht")
    with core.db() as conn:
        conn.execute("UPDATE users SET totp_secret = NULL, totp_pending = NULL,"
                     " totp_last = NULL, totp_recovery = NULL WHERE id = ?",
                     (user["id"],))
    return {"ok": True}


@app.post("/api/users/{user_id}/2fa/reset")
def totp_reset(user_id: int, user: dict = Depends(admin_user)):
    """Notausgang: Der Admin nimmt den zweiten Faktor ab, wenn jemand sein
    Telefon verloren hat und keine Rettungscodes mehr besitzt. Ohne das wäre
    ein verlorenes Gerät ein verlorenes Konto."""
    with core.db() as conn:
        cur = conn.execute(
            "UPDATE users SET totp_secret = NULL, totp_pending = NULL, "
            "totp_last = NULL, totp_recovery = NULL WHERE id = ?", (user_id,))
        if cur.rowcount == 0:
            raise HTTPException(404, "Benutzer nicht gefunden")
    # Der zweite Faktor fällt weg, weil ein Gerät abhandenkam – dann darf eine
    # Sitzung von genau diesem Gerät nicht einfach weiterlaufen. Nimmt ein
    # Admin ihn sich selbst ab, bekommt er eine frische Sitzung: Sich beim
    # eigenen Handgriff auszusperren wäre kein Sicherheitsgewinn.
    core.sitzungen_beenden(user_id)
    if user_id == user["id"]:
        return {"ok": True, "token": core.create_token(
            user["id"], user["name"], user["is_admin"])}
    return {"ok": True}


@app.post("/api/me/lang")
def set_my_lang(body: LangBody, user: dict = Depends(current_user)):
    """Gewählte Sprache im Profil speichern – gilt dann auf allen Geräten."""
    if body.lang not in LANGS:
        raise HTTPException(400, "Unbekannte Sprache")
    with core.db() as conn:
        conn.execute("UPDATE users SET lang = ? WHERE id = ?",
                     (body.lang, user["id"]))
    return {"ok": True, "lang": body.lang}


@app.post("/api/settings/default_theme")
def set_default_theme(body: ThemeBody, user: dict = Depends(admin_user)):
    """Standard-Design der Instanz: gilt für den Login-Bildschirm und für
    alle Benutzer, die noch keine eigene Wahl getroffen haben."""
    if body.theme not in THEMES:
        raise HTTPException(400, "Unbekanntes Design")
    core.set_setting("default_theme", body.theme)
    return {"ok": True, "default_theme": body.theme}


_UPDATE_CACHE = {"ts": 0.0, "data": None, "fehler_ts": 0.0, "fehler": None}
# **Nicht über die API.** Die fragte ohne Anmeldung – 60 Abfragen je Stunde
# für den ganzen Internetanschluss, geteilt mit jedem anderen Gerät dahinter.
# Ist das aufgebraucht, blieb der Update-Hinweis aus (so geschehen beim Live-
# Scanner am 25.09.2026). Die Release-Seite leitet auf die neueste Fassung
# weiter und zählt nicht mit; mehr als Kennung und Adresse braucht die
# Oberfläche nicht.
_UPDATE_SEITE = "https://github.com/Melle79/nupplo/releases/latest"
# Ein Fehlschlag wird eine halbe Stunde gemerkt. Vorher fragte jeder Aufruf
# des Mehr-Tabs erneut – gerade dann, wenn GitHub gerade nicht antwortet.
_UPDATE_FEHLER_PAUSE = 30 * 60


def _neueste_fassung() -> tuple:
    """(Kennung, Seite) der neuesten Fassung – aus der Weiterleitung von
    `…/releases/latest`, ohne auf der Release-Seite selbst zu landen.

    **Höchstens drei Sprünge, nur innerhalb von github.com.** Seit dem
    Umzug von Melle79/brickfolio nach Melle79/nupplo (3.0.1) kann vor der
    Weiterleitung auf die Fassung eine zweite stehen: die vom alten auf den
    neuen Repo-Namen. Fassungen bis 3.0.0 folgten der nicht und sahen nach
    dem Umzug keinen Update-Hinweis mehr."""
    url = _UPDATE_SEITE
    for _ in range(3):
        r = requests.head(url, allow_redirects=False, timeout=10,
                          headers={"User-Agent": integrations.USER_AGENT})
        ziel = urllib.parse.urljoin(url, r.headers.get("Location", ""))
        if r.status_code not in (301, 302, 303, 307, 308) \
                or urllib.parse.urlsplit(ziel).hostname != "github.com":
            raise requests.RequestException(
                "keine Weiterleitung (%s)" % r.status_code)
        if "/releases/tag/" in ziel:
            break
        url = ziel
    else:
        raise requests.RequestException("zu viele Weiterleitungen")
    kennung = urllib.parse.unquote(
        ziel.rsplit("/releases/tag/", 1)[1]).split("?")[0].split("#")[0]
    if not kennung:
        raise requests.RequestException("leere Kennung")
    return kennung, ziel


def _ver_tuple(v: str):
    """„2.90.20“ → (2, 90, 20). Ein Anhang wie „-rc1“ oder „-probe…“ zählt
    nicht mit – bisher wurde daraus (0,), und jede solche Fassung meldete
    ein „Update“ auf eine ältere."""
    m = re.match(r"\s*v?(\d+(?:\.\d+)*)", v or "")
    if not m:
        return (0,)
    return tuple(int(x) for x in m.group(1).split("."))


@app.get("/api/price_log")
def price_log(limit: int = 50, user: dict = Depends(dealer_user)):
    """Die jüngsten Preisverlaufs-Punkte mit Artikelnamen (Profi).

    **Mit dem jeweils vorherigen Wert desselben Artikels.** Eine Zahl allein
    sagt nicht, ob sie gut ist: „Ø 4,55 €" liest sich gleich, ob der Preis
    gestiegen oder gefallen ist. `LAG` holt den Punkt davor, und die
    Oberfläche macht daraus einen Pfeil.

    Das Fenster läuft über den **ganzen** Verlauf, nicht über die
    angezeigten Zeilen: Der vorherige Punkt eines Artikels liegt fast immer
    außerhalb der letzten 50 Zeilen, und mit `LIMIT` davor wäre er weg.
    """
    limit = max(1, min(limit, 200))
    stunden = hubpreise.FRISCH_STUNDEN if hubpreise.an() \
        else preisabruf_stunden()
    with core.db() as conn:
        rows = conn.execute(
            "WITH verlauf AS ("
            "  SELECT rowid AS rid, item_id, item_type, ts, price_new,"
            "         price_used, source,"
            "         LAG(price_new) OVER ("
            "           PARTITION BY item_id, item_type ORDER BY ts, rowid"
            "         ) AS vorher_new,"
            "         LAG(price_used) OVER ("
            "           PARTITION BY item_id, item_type ORDER BY ts, rowid"
            "         ) AS vorher_used"
            "  FROM price_history"
            "  WHERE price_new IS NOT NULL OR price_used IS NOT NULL) "
            "SELECT v.item_id, v.item_type, v.ts, v.price_new, "
            "v.price_used, v.source, v.vorher_new, v.vorher_used, "
            "COALESCE(c.name, w.name, si.name, v.item_id) AS name "
            "FROM verlauf v "
            "LEFT JOIN collection c ON c.item_id = v.item_id "
            "  AND c.item_type = v.item_type "
            "LEFT JOIN wanted w ON w.item_id = v.item_id "
            "  AND w.item_type = v.item_type "
            "LEFT JOIN shopping_items si ON si.item_id = v.item_id "
            "  AND si.item_type = v.item_type "
            # Aus dem Hub nur, was höchstens 26 Stunden alt ist: Das
            # Protokoll zeigt Preise, und ältere dürfen nicht dastehen.
            "WHERE v.ts >= ? "
            "GROUP BY v.rid "
            "ORDER BY v.ts DESC LIMIT ?",
            (_anzeige_ab(), limit)).fetchall()
        stale = conn.execute(
            "SELECT COUNT(*) AS c FROM collection WHERE "
            "item_id NOT LIKE 'fig-%' AND item_id NOT LIKE 'manuell-%' AND item_id NOT LIKE 'custom-%' "
            "AND COALESCE(price_updated_at, 0) < ?",
            (int(time.time()) - stunden * 3600,)).fetchone()["c"]
    return {"entries": [dict(r) for r in rows],
            "stale_count": stale, "stale_hours": stunden}


@app.get("/api/update_check")
def update_check(force: int = 0, user: dict = Depends(admin_user)):
    """Prüft gegen das neueste GitHub-Release (gecacht, max. alle 6 h)."""
    now = time.time()
    if not force and _UPDATE_CACHE["data"] \
            and now - _UPDATE_CACHE["ts"] < 6 * 3600:
        return _UPDATE_CACHE["data"]
    if not force and _UPDATE_CACHE["fehler"] \
            and now - _UPDATE_CACHE["fehler_ts"] < _UPDATE_FEHLER_PAUSE:
        return _UPDATE_CACHE["fehler"]
    data = {"current": core.APP_VERSION, "latest": None,
            "update_available": False, "url": "", "notes": ""}
    try:
        kennung, seite = _neueste_fassung()
    except requests.RequestException:
        data["error"] = "GitHub gerade nicht erreichbar"
        _UPDATE_CACHE["fehler_ts"] = now
        _UPDATE_CACHE["fehler"] = data
        return data
    latest = kennung.lstrip("vV")
    data.update({
        "latest": latest or None,
        "update_available": bool(latest) and
        _ver_tuple(latest) > _ver_tuple(core.APP_VERSION),
        "url": seite,
    })
    _UPDATE_CACHE["ts"] = now
    _UPDATE_CACHE["data"] = data
    _UPDATE_CACHE["fehler"] = None
    return data


# Startzeit dieses Prozesses: ändert sich beim Neustart des Containers und
# ist damit das verlässliche Signal „Server ist wieder da" – auch dann, wenn
# die Versionsnummer gleich geblieben ist.
_STARTED_AT = int(time.time())


# ---------------------------------------------------------------- Fehlerberichte

ERROR_LOG_KEEP = 100          # ältere Einträge fallen automatisch weg
GITHUB_REPO = os.environ.get("GITHUB_REPO", "Melle79/nupplo")
# Der alte Name leitet weiter – aber nicht für jede Anfrage: Ein POST auf
# eine 301 wird unterwegs zum GET, und das Issue entstünde nie.
if GITHUB_REPO.lower() == "melle79/brickfolio":
    GITHUB_REPO = "Melle79/nupplo"


class ErrorReportBody(BaseModel):
    message: str = Field(min_length=1, max_length=500)
    detail: str | None = Field(default=None, max_length=4000)
    context: str | None = Field(default=None, max_length=500)
    app_version: str | None = Field(default=None, max_length=40)


@app.post("/api/errors")
def report_error(body: ErrorReportBody, user: dict = Depends(current_user),
                 request: Request = None):
    """Einen aufgetretenen Fehler melden – von jedem Gerät der Familie.

    Gleichartige Fehler werden zusammengefasst, damit ein wiederkehrendes
    Problem nicht die Liste flutet.
    """
    import hashlib
    # Bis 2.18.0 ging der **Detailtext** in die Kennung ein, der Ort aber
    # nicht. Genau verkehrt herum: Die Stelle im Code ist stabil, das Detail
    # ist der wechselnde Teil – bei „Script error." steht dort die Spur der
    # letzten Schritte, die jedes Mal anders aussieht. Derselbe Fehler
    # erzeugte so bei jedem Auftreten einen neuen Eintrag, und das
    # Zusammenfassen, das die Liste sauber halten soll, lief ins Leere.
    fp = hashlib.sha256(
        (body.message + "|" + (body.context or "")).encode()).hexdigest()[:32]
    now = int(time.time())
    neu = False
    agent = (request.headers.get("User-Agent", "")[:200] if request else "")
    with core.db() as conn:
        row = conn.execute("SELECT id FROM error_log WHERE fingerprint = ?",
                           (fp,)).fetchone()
        if row:
            # **Der jüngste Text kommt dazu, der erste bleibt.** Beides ist
            # nützlich: Der erste zeigt, womit es anfing, der jüngste, ob es
            # nach einer Behebung noch auftritt. Bis 2.88.14 gab es nur den
            # ersten – und ein Eintrag mit alter Fassungsnummer ließ offen,
            # ob er von vor oder nach der Änderung stammte.
            conn.execute(
                "UPDATE error_log SET count = count + 1, last_at = ?, "
                "last_detail = ?, last_version = ? WHERE id = ?",
                (now, (body.detail or "")[:4000],
                 body.app_version or core.APP_VERSION, row["id"]))
        else:
            conn.execute(
                "INSERT INTO error_log (fingerprint, message, detail, context, "
                "app_version, user_agent, username, first_at, last_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (fp, body.message[:500], (body.detail or "")[:4000],
                 body.context, body.app_version or core.APP_VERSION,
                 agent, user["name"], now, now))
            conn.execute(
                "DELETE FROM error_log WHERE issue_url IS NULL AND id NOT IN "
                "(SELECT id FROM error_log ORDER BY last_at DESC LIMIT ?)",
                (ERROR_LOG_KEEP,))
            neu = True
    if neu:
        _note_error(body.message, fp)
    return {"ok": True}


class CrashReportBody(BaseModel):
    # Der Verlauf, genau wie er vor dem Senden gezeigt wurde. Kein Objekt,
    # sondern Text: Was der Absender liest, ist dann auch das, was ankommt.
    payload: str = Field(min_length=1, max_length=200_000)
    crashes: int = Field(default=0, ge=0, le=10_000)
    views: str = Field(default="", max_length=200)


@app.get("/api/diag/report")
def crash_report_status(user: dict = Depends(current_user)):
    """Kann diese Instanz Fehlerberichte abliefern?

    Die Antwort entscheidet, was der Knopf im Verlauf tut: senden oder zum
    Kopieren anbieten. Von vier Instanzen im Haushalt hatten zwei keinen
    Hub-Zugang – ohne diese Auskunft wäre der Knopf dort tot gewesen, ohne
    dass es jemandem auffällt.
    """
    return {"can_send": hub.report_enabled()}


@app.post("/api/diag/report")
def send_crash_report(body: CrashReportBody,
                      user: dict = Depends(current_user)):
    """Fehlerbericht an den Hub geben. Darf jeder, der die App benutzt –
    es sind seine eigenen Messwerte, und er hat sie vorher gesehen."""
    if not hub.report_enabled():
        raise HTTPException(409, "Für diese Instanz ist kein Berichts-Token "
                                 "hinterlegt")
    try:
        hub.send_crash_report(body.payload, app_version=core.APP_VERSION,
                              crashes=body.crashes, views=body.views)
    except hub.HubError as e:
        raise HTTPException(502, f"Der Hub nahm den Bericht nicht an: "
                                 f"{scrub(e.message)}")
    except requests.RequestException:
        raise HTTPException(502, "Der Hub ist nicht erreichbar")
    return {"ok": True}


class CrashTokenBody(BaseModel):
    token: str = Field(default="", max_length=200)


@app.post("/api/settings/crash_token")
def set_crash_token(body: CrashTokenBody, user: dict = Depends(admin_user)):
    """Berichts-Token hinterlegen. Leer bedeutet: Kanal wieder abschalten."""
    core.set_setting("crash_token", body.token.strip())
    return {"ok": True, "can_send": hub.report_enabled()}


@app.get("/api/katalog/stand")
def katalog_stand(user: dict = Depends(admin_user)):
    """Wie steht es um den Abzug?

    Das Einzige, was von der Katalogsteuerung in den Einstellungen übrig
    ist – und mehr braucht es hier auch nicht: Erzeugt wird er anderswo,
    diese Instanz holt ihn nur. Ohne die Anzeige sähe man erst zwölf Stunden
    später am Protokoll, ob das überhaupt ankommt.
    """
    # **Getrennt zählen, nicht zusammen.** Im Abzug stehen Figuren *und*
    # Sets - wer die Katalogdatei für Sets eingelesen hat, hatte hier
    # plötzlich »40.878 Figuren« stehen, bei einem Katalog von gut 19.000.
    # Die Zahl war richtig, die Beschriftung nicht.
    #
    # »beschrieben« und »ohne_namen« gelten nur für Figuren: Die
    # Bildbeschreibung gibt es nur für sie, und der Namens-Nachtrag greift
    # ebenfalls nur nach Zeilen mit Beschreibung.
    with core.db() as conn:
        r = conn.execute(
            "SELECT"
            " SUM(CASE WHEN item_type = 'minifig' THEN 1 ELSE 0 END)"
            " AS figuren,"
            " SUM(CASE WHEN item_type = 'set' THEN 1 ELSE 0 END) AS sets,"
            " SUM(CASE WHEN item_type = 'minifig'"
            "          AND merkmale NOT IN ('', '–') THEN 1 ELSE 0 END)"
            " AS beschrieben,"
            " SUM(CASE WHEN item_type = 'minifig' AND name = ''"
            "          AND merkmale NOT IN ('', '–') THEN 1 ELSE 0 END)"
            " AS ohne_namen"
            " FROM katalog_index").fetchone()
        # Was der Katalog seit 3.9.x ohne BrickLink mitbringt (Setdatei,
        # Setnamen, Teileliste). Die Karte zeigt danach nur noch die
        # BrickLink-Wege, die wirklich etwas nachzuholen hätten.
        zusatz = conn.execute(
            "SELECT"
            " (SELECT COUNT(*) FROM set_daten) AS setdaten,"
            " (SELECT COUNT(*) FROM set_namen WHERE sprache = 'de')"
            "   AS setnamen,"
            " (SELECT COUNT(*) FROM figurteile) AS figurteile,"
            # Sets mit BrickLink-Kategorie (aus der Sets.xml), deren Baum
            # noch fehlt. Nur dafür ist „Kategorien holen“ gut – Sets aus
            # der Setdatei tragen ihr Thema als `rb:<Thema>` selbst.
            " (SELECT COUNT(*) FROM katalog_index k WHERE k.item_type = 'set'"
            "   AND k.category_id != '' AND k.category_id NOT LIKE 'rb:%'"
            "   AND k.category_id NOT IN (SELECT id FROM katalog_kategorien))"
            "   AS sets_ohne_thema").fetchone()
    return {"aktiv": core.get_setting("katalog_aus") != "1",
            "figuren": r["figuren"] or 0,
            "sets": r["sets"] or 0,
            "beschrieben": r["beschrieben"] or 0,
            # Namen fehlen am Anfang **allen**: Der veröffentlichte Abzug
            # enthält sie nicht, jede Installation schlägt sie über ihren
            # eigenen Zugang nach. Gefunden wird die Figur trotzdem – dafür
            # sorgt die Beschreibung.
            "ohne_namen": r["ohne_namen"] or 0,
            "setdaten": zusatz["setdaten"] or 0,
            "setnamen": zusatz["setnamen"] or 0,
            "figurteile": zusatz["figurteile"] or 0,
            "sets_ohne_thema": zusatz["sets_ohne_thema"] or 0,
            "namen_laufen": _namen_lauf["aktiv"],
            "namen_fehler": _namen_lauf["fehler"],
            "hat_bricklink": integrations.bricklink_enabled(),
            "geholt_at": int(core.get_setting("katalog_geholt_at") or 0),
            "geprueft_at": int(core.get_setting("katalog_geprueft_at") or 0),
            "quelle": _katalog_quelle()}



# ---------------------------------------------------------------------------
# Katalog durchblättern
#
# Die Suche beantwortet „wo ist X?". Diese Liste beantwortet die andere
# Frage: „was gibt es überhaupt, und was davon fehlt mir?" Dafür muss man
# alle 1.579 Star-Wars-Figuren der Reihe nach sehen können, mit dem eigenen
# Besitzstand daneben – und zwar in der Nummernfolge des Katalogs, nicht
# alphabetisch. Nach Nummer sortiert stehen Varianten beieinander
# (sw0001a bis sw0001d) und das Jahr wächst von oben nach unten.
# ---------------------------------------------------------------------------


def _bricklink_link(item_no: str, item_type: str) -> str:
    """Katalogseite bei BrickLink – `M` für Figuren, `S` für Sets."""
    kuerzel = {"minifig": "M", "set": "S", "part": "P"}.get(item_type, "M")
    return ("https://www.bricklink.com/v2/catalog/catalogitem.page?"
            + kuerzel + "=" + item_no)

@functools.lru_cache(maxsize=65536)
def _nummer_teile(item_no: str):
    """Kürzel und Zifferngruppe, z. B. `sw0001a` → `("sw", "0001")`.

    Gemerkt, weil Themenliste und Katalogliste sie für jede der 19.000
    Nummern bei jedem Aufruf brauchen – auf dem NAS war das ein großer Teil
    der 0,8 s, die die Themenliste nach 3.8.2 noch brauchte. Die Antwort
    hängt allein an der Nummer.
    """
    m = re.match(r"^([a-z]+)(\d+)", (item_no or "").strip().lower())
    return (m.group(1), m.group(2)) if m else ("", "")


# Kategoriebaum, im Prozess gehalten – er ändert sich im Jahrestakt.
_kategorien_cache: dict = {}
# Eigenes Merkmal statt „Cache nicht leer“: Die Tabelle ist leer, bis ein
# Admin den Baum einmal holt – und das ist auf den meisten Instanzen nie
# geschehen. Bis 3.8.1 las deshalb jeder Aufruf neu, und `_thema_von` ruft
# ihn für jede Figur mit Ziffernnummer: ~1.280 Verbindungen je Themenliste,
# gemessen 1,2 s, auf dem NAS mehrere Sekunden bei jedem Öffnen des Katalogs.
_kategorien_geladen = False


def _kategorien_vergessen() -> None:
    """Nach dem Holen des Baums – der nächste Aufruf liest neu."""
    global _kategorien_geladen
    _kategorien_cache.clear()
    _themen_cache.clear()
    _kategorien_geladen = False


def _kategorien_lesen() -> dict:
    """`{id: (name, eltern_id)}` aus der Datenbank, einmal je Prozess."""
    global _kategorien_geladen
    if _kategorien_geladen:
        return _kategorien_cache
    with core.db() as conn:
        for r in conn.execute(
                "SELECT id, name, parent_id FROM katalog_kategorien"):
            _kategorien_cache[r["id"]] = (r["name"], r["parent_id"])
    _kategorien_geladen = True
    return _kategorien_cache


def _kategorie_oberthema(cid: str) -> str:
    """Der oberste Vorfahr einer Kategorie – das ist das Thema.

    BrickLink schachtelt: „Star Wars ▸ Episode I" hängt unter „Star Wars".
    Für die Auswahl will man das Dach, nicht jeden Zweig – sonst stünden
    dort hunderte Einträge mit je einer Handvoll Sets.
    """
    # Sets aus der Setdatei (3.9.3) tragen statt einer BrickLink-Kategorie
    # gleich Rebrickables Thema – BrickLinks Baum kennt sie nicht.
    if str(cid or "").startswith("rb:"):
        return str(cid)[3:]
    baum = _kategorien_lesen()
    gesehen = set()
    aktuell = str(cid or "")
    while aktuell in baum and aktuell not in gesehen:
        gesehen.add(aktuell)
        name, eltern = baum[aktuell]
        if not eltern or eltern not in baum:
            return name
        aktuell = eltern
    return ""


# Thema je (Nummer, Kategorie), im Prozess gemerkt – aus demselben Grund wie
# bei `_nummer_teile`. Hängt außerdem am Kategoriebaum und an den
# Bereichsregeln in `themes`; deshalb leert `_kategorien_vergessen` es mit.
_themen_cache: dict = {}


def _thema_von(item_no: str, kategorie: str = "") -> str:
    """Thema einer Katalognummer – oder das Kürzel, wenn keines bekannt ist.

    Geht über `themes.from_minifig_number`, nicht über die Kürzeltabelle:
    Nur so greifen die Bereichsregeln. `cc4063` ist Studios, `cc4443`
    Coca-Cola – dieselben zwei Buchstaben, zwei Themen.

    **Sets tragen kein Kürzel.** `75192-1` sagt nichts über sein Thema; das
    steht nur in der BrickLink-Kategorie. Deshalb der zweite Weg über den
    Kategoriebaum, sobald die Nummer nicht mit Buchstaben beginnt.
    """
    schluessel = (item_no, kategorie or "")
    if schluessel in _themen_cache:
        return _themen_cache[schluessel]
    kuerzel, _ = _nummer_teile(item_no)
    if not kuerzel:
        thema = _kategorie_oberthema(kategorie)
    else:
        thema = themes.from_minifig_number(item_no) or kuerzel.upper()
    # Die Schlüssel kommen aus dem Katalog (rund 19.000 Nummern), aber auch
    # aus Sammlungseinträgen von Hand – damit das nicht ohne Ende wächst:
    if len(_themen_cache) > 100_000:
        _themen_cache.clear()
    _themen_cache[schluessel] = thema
    return thema


def _praefixe_zum_thema(thema: str) -> list:
    """Alle Kürzel, unter denen dieses Thema vorkommen kann.

    Dient nur als Vorfilter in SQL – die genaue Zuordnung macht danach
    `_thema_von`. Ein Kürzel kann zwei Themen tragen, deshalb reicht der
    Vorfilter allein nicht.
    """
    treffer = {p for p, t in themes.MINIFIG_PREFIXES.items() if t == thema}
    for p, bereiche in getattr(themes, "MINIFIG_BEREICHE", {}).items():
        if any(t == thema for _, t in bereiche):
            treffer.add(p)
    if not treffer and re.fullmatch(r"[A-Z]+", thema or ""):
        # Ein Thema ohne Namen ist sein eigenes Kürzel.
        treffer.add(thema.lower())
    return sorted(treffer)


KATALOG_THEMEN_WAHL = "katalog_themen"


def _themen_wahl(user_id: int) -> dict:
    """Favoriten und ausgeblendete Themen dieses Benutzers.

    Gespeichert wird unter dem **Themennamen**, nicht unter dem Kürzel:
    Ein Thema kann unter mehreren Kürzeln laufen (Belville unter vier), und
    das Kürzel ist auch nicht das, was in der Auswahl steht. Wird ein Thema
    später umbenannt, verliert es still seine Markierung – das ist der
    Preis, und er ist kleiner als eine Zuordnung, die niemand nachvollzieht.
    """
    roh = core.get_user_setting(user_id, KATALOG_THEMEN_WAHL)
    if not roh:
        return {"fav": [], "aus": []}
    try:
        d = json.loads(roh)
        return {"fav": [str(x) for x in d.get("fav", [])][:400],
                "aus": [str(x) for x in d.get("aus", [])][:400]}
    except (ValueError, TypeError, AttributeError):
        return {"fav": [], "aus": []}


def _themen_wahl_setzen(user_id: int, wahl: dict) -> None:
    core.set_user_setting(user_id, KATALOG_THEMEN_WAHL,
                          json.dumps({"fav": sorted(set(wahl["fav"])),
                                      "aus": sorted(set(wahl["aus"]))}))


# **Lesen, ändern, schreiben muss am Stück laufen.**
#
# Die ganze Wahl steht als eine JSON-Zeile in den Benutzereinstellungen.
# Wer in der Liste zügig fünf Themen antippt, schickt fünf Anfragen, die
# sich überholen: Jede liest denselben alten Stand, ändert ihr eigenes
# Thema und schreibt zurück – vier Änderungen sind danach weg. Gemessen am
# 29.08.2026: von fünf Tippern kam einer an.
#
# Eine Sperre reicht, weil alles in einem Prozess läuft. Die Alternative
# wäre eine Zeile je Thema in der Datenbank; das wären bei 199 Themen 199
# Zeilen je Benutzer für eine Handvoll Markierungen.
_themen_sperre = threading.Lock()


@app.get("/api/katalog/liste/themen")
def katalog_themen(art: str = "minifig", alle: int = 0,
                   user: dict = Depends(current_user)):
    """Welche Themen liegen im Index, und wie viele hat man schon?

    **Gruppiert wird nach Thema, nicht nach Kürzel.** Belville steht unter
    vier Kürzeln (`belvfemale`, `belvmale`, `belvfairy`, `belvbaby`), Scala
    unter dreien, Duplo unter vieren. Nach Kürzeln gruppiert stünde
    „Belville" viermal in der Auswahl, und jeder Eintrag zeigte ein Viertel
    der Figuren.
    """
    art = "set" if art == "set" else "minifig"
    with core.db() as conn:
        rows = conn.execute(
            "SELECT item_no, category_id FROM katalog_index"
            " WHERE item_type = ?", (art,)).fetchall()
        besitz = {r["item_id"].lower() for r in conn.execute(
            "SELECT item_id FROM collection WHERE item_type = ?", (art,))}

    zaehler: dict = {}
    kuerzel_je_thema: dict = {}
    for r in rows:
        thema = _thema_von(r["item_no"], r["category_id"])
        if not thema:
            continue
        eintrag = zaehler.setdefault(thema, [0, 0])
        eintrag[0] += 1
        if r["item_no"].lower() in besitz:
            eintrag[1] += 1
        kuerzel_je_thema.setdefault(thema, set()).add(
            _nummer_teile(r["item_no"])[0])

    wahl = _themen_wahl(user["id"])
    fav, versteckt = set(wahl["fav"]), set(wahl["aus"])

    liste = []
    for thema, (gesamt, hat) in zaehler.items():
        if not alle and thema in versteckt:
            continue
        kuerzel = sorted(kuerzel_je_thema[thema])
        liste.append({"thema": thema, "anzahl": gesamt, "besitz": hat,
                      # Was über dem Sprungbalken steht. Bei einem einzelnen
                      # Kürzel dessen Großschreibung, sonst das Thema selbst –
                      # „BELVFEMALE" hülfe niemandem.
                      "kopf": kuerzel[0].upper() if len(kuerzel) == 1
                              else thema[:9],
                      "mehrteilig": len(kuerzel) > 1,
                      "fav": thema in fav,
                      "aus": thema in versteckt})
    # Favoriten nach oben, darunter nach Größe. In der Einstellungsliste
    # (`alle=1`) dagegen alphabetisch: Dort sucht man einen bestimmten
    # Namen, und der springt aus einer Größenfolge nicht ins Auge.
    if alle:
        liste.sort(key=lambda x: x["thema"].lower())
    else:
        liste.sort(key=lambda x: (not x["fav"], -x["anzahl"], x["thema"]))
    with core.db() as conn:
        arten = {r["item_type"]: r["n"] for r in conn.execute(
            "SELECT item_type, COUNT(*) AS n FROM katalog_index"
            " GROUP BY item_type")}
    return {"themen": liste,
            "versteckt": sum(1 for t in zaehler if t in versteckt),
            # Womit die Oberfläche den Schalter „Figuren/Sets" richtig
            # stellen kann: Der veröffentlichte Abzug enthält bisher **nur
            # Minifiguren**. „Sets" führte damit in einen leeren Raum, und
            # die Meldung dort sagte fälschlich, es sei gar kein Katalog
            # geladen (29.08.2026).
            "arten": {"minifig": arten.get("minifig", 0),
                      "set": arten.get("set", 0)}}


class ThemenWahlBody(BaseModel):
    thema: str = Field(min_length=1, max_length=120)
    fav: bool | None = None
    sichtbar: bool | None = None


@app.post("/api/katalog/themen/wahl")
def katalog_themen_wahl(body: ThemenWahlBody,
                        user: dict = Depends(current_user)):
    """Ein Thema als Favorit markieren oder aus der Auswahl nehmen.

    Beides einzeln schaltbar: Ein ausgeblendetes Thema bleibt Favorit, wenn
    es einer war – wer es wieder einblendet, findet es dort, wo er es
    hinterlassen hat.
    """
    with _themen_sperre:
        wahl = _themen_wahl(user["id"])
        fav, aus = set(wahl["fav"]), set(wahl["aus"])
        if body.fav is not None:
            (fav.add if body.fav else fav.discard)(body.thema)
        if body.sichtbar is not None:
            (aus.discard if body.sichtbar else aus.add)(body.thema)
        _themen_wahl_setzen(user["id"], {"fav": fav, "aus": aus})
    return {"ok": True, "fav": body.thema in fav, "aus": body.thema in aus}


class ThemenWahlAllesBody(BaseModel):
    was: str = Field(pattern="^(alle_ein|alle_aus|nur_favoriten)$")


@app.post("/api/katalog/themen/wahl/alle")
def katalog_themen_wahl_alle(body: ThemenWahlAllesBody, art: str = "minifig",
                             user: dict = Depends(current_user)):
    """Alle auf einmal – bei 199 Themen sonst 199 Tipper.

    `nur_favoriten` blendet alles aus, was kein Favorit ist. Das ist der
    Weg, den man wirklich will: erst ein paar Sterne setzen, dann den Rest
    wegräumen.
    """
    art = "set" if art == "set" else "minifig"
    with core.db() as conn:
        rows = conn.execute(
            "SELECT item_no, category_id FROM katalog_index"
            " WHERE item_type = ?", (art,)).fetchall()
    alle_themen = {t for t in (_thema_von(r["item_no"], r["category_id"])
                               for r in rows) if t}
    with _themen_sperre:
        wahl = _themen_wahl(user["id"])
        fav = set(wahl["fav"])
        if body.was == "alle_ein":
            aus: set = set()
        elif body.was == "alle_aus":
            aus = set(alle_themen)
        else:
            aus = {t for t in alle_themen if t not in fav}
        _themen_wahl_setzen(user["id"], {"fav": fav, "aus": aus})
    return {"ok": True, "versteckt": len(aus), "gesamt": len(alle_themen)}


@app.get("/api/katalog/liste")
def katalog_liste(thema: str = "", art: str = "minifig", q: str = "",
                  nur: str = "", offset: int = 0, limit: int = 60,
                  user: dict = Depends(current_user)):
    """Ein Stück des Katalogs, mit dem eigenen Besitzstand daneben.

    `nur` grenzt ein: `fehlt` zeigt, was noch aussteht, `habe` das
    Gegenteil, `wunsch` die gemerkten. Gefiltert wird **nach** dem
    Verbinden mit der Sammlung, sonst wäre der Besitzstand nicht bekannt.
    """
    art = "set" if art == "set" else "minifig"
    limit = max(1, min(200, limit))
    offset = max(0, offset)   # negativ lieferte über den Slice das Ende
    praefixe = _praefixe_zum_thema(thema) if thema else []

    with core.db() as conn:
        bedingung = ["item_type = ?"]
        werte: list = [art]
        if thema and art != "set":
            # Bei Sets gibt es kein Kürzel, über das sich vorfiltern ließe –
            # dort entscheidet allein `_thema_von` über die Kategorie.
            if not praefixe:
                return {"gesamt": 0, "eintraege": [], "hat_katalog": True}
            # Vorfilter in SQL über die Kürzel; die genaue Zuordnung macht
            # danach `_thema_von`. `substr` statt `LIKE 'sw%'`: `LIKE`
            # fängt bei „sw" auch „swtv" mit, und das ist ein anderes Thema.
            teile = []
            for p in praefixe:
                teile.append("(lower(substr(item_no, 1, ?)) = ?"
                             " AND substr(item_no, ?, 1) BETWEEN '0' AND '9')")
                werte += [len(p), p, len(p) + 1]
            bedingung.append("(" + " OR ".join(teile) + ")")
        if q.strip():
            bedingung.append("(such LIKE ? OR lower(item_no) LIKE ?)")
            n = "%" + _such_norm(q.strip()) + "%"
            werte += [n, "%" + q.strip().lower() + "%"]
        wo = " WHERE " + " AND ".join(bedingung)
        # **Ohne Thema und ohne `nur` blättert SQL selbst.** Bis 3.8.1 lud
        # jede Seite mit 60 Einträgen den ganzen Katalog – 19.000 Zeilen
        # samt Sammlung und Wunschliste – und schnitt danach zurecht:
        # gemessen 77 ms je Seite, auf dem NAS ein Vielfaches bei jedem
        # Weiterblättern. Mit Thema oder `nur` geht das nicht: Dort
        # entscheiden `_thema_von` und der Besitzstand erst in Python, was
        # dazugehört – und die Liste eines Themas ist ohnehin kurz.
        seitenweise = not thema and nur not in ("fehlt", "habe", "wunsch")
        if seitenweise:
            gesamt = conn.execute("SELECT COUNT(*) FROM katalog_index" + wo,
                                  werte).fetchone()[0]
            rows = conn.execute(
                "SELECT item_no, name, img_url, jahr, category_id"
                " FROM katalog_index" + wo + " ORDER BY item_no"
                " LIMIT ? OFFSET ?", werte + [limit, offset]).fetchall()
        else:
            rows = conn.execute(
                "SELECT item_no, name, img_url, jahr, category_id"
                " FROM katalog_index" + wo + " ORDER BY item_no",
                werte).fetchall()

        besitz: dict = {}
        for r in conn.execute(
                "SELECT item_id, SUM(quantity) AS n FROM collection"
                " WHERE item_type = ? GROUP BY item_id", (art,)):
            besitz[r["item_id"].lower()] = r["n"] or 0
        wunsch = {r["item_id"].lower() for r in conn.execute(
            "SELECT item_id FROM wanted WHERE item_type = ?", (art,))}

    mehrteilig = len(praefixe) > 1
    eintraege = []
    for r in rows:
        # Der Vorfilter kann zu viel geliefert haben: `cc` trägt Studios
        # **und** Coca-Cola.
        if thema and _thema_von(r["item_no"], r["category_id"]) != thema:
            continue
        nr = r["item_no"].lower()
        n = besitz.get(nr, 0)
        w = nr in wunsch
        if nur == "fehlt" and n:
            continue
        if nur == "habe" and not n:
            continue
        if nur == "wunsch" and not w:
            continue
        kuerzel, ziffern = _nummer_teile(r["item_no"])
        eintraege.append({
            "item_no": r["item_no"], "name": r["name"],
            "img_url": r["img_url"], "jahr": r["jahr"],
            # Der Sprungbalken am Rand. Normalerweise die ersten beiden
            # Ziffern der Nummer – bei Themen, die unter mehreren Kürzeln
            # laufen (Belville, Scala, Duplo), stattdessen das Kürzel: Dort
            # wären die Zifferngruppen doppelt und dazu bedeutungslos.
            "kuerzel": kuerzel,
            "block": ziffern[:2] if len(ziffern) >= 3 else ziffern,
            "besitz": n, "wunsch": w})

    if mehrteilig:
        # Bei Themen unter mehreren Kürzeln zeigt der Sprungbalken die
        # Kürzel statt der Ziffern – die wären bei jedem Kürzel dieselben
        # und dazu bedeutungslos.
        #
        # Gerechnet wird über die Kürzel, die **wirklich vorkommen**, nicht
        # über alle theoretisch zugeordneten: Zu Belville gehört auch `bel`,
        # und mit dem im Satz bliebe vom gemeinsamen Anfang nichts übrig,
        # obwohl im Index nur `belvbaby`, `belvfairy`, `belvfemale` und
        # `belvmale` stehen.
        vorhanden = sorted({e["kuerzel"] for e in eintraege})
        gemeinsam = os.path.commonprefix(vorhanden) if len(vorhanden) > 1 else ""
        if len(gemeinsam) < 3 or any(len(k) - len(gemeinsam) < 2
                                     for k in vorhanden):
            gemeinsam = ""
        for e in eintraege:
            e["block"] = e["kuerzel"][len(gemeinsam):].upper()
    for e in eintraege:
        e.pop("kuerzel", None)

    if seitenweise:
        return {"gesamt": gesamt, "eintraege": eintraege,
                "hat_katalog": bool(gesamt) or _katalogsuche_moeglich()}
    return {"gesamt": len(eintraege),
            "eintraege": eintraege[offset:offset + limit],
            "hat_katalog": bool(rows) or _katalogsuche_moeglich()}


class KatalogMarkeBody(BaseModel):
    item_no: str = Field(min_length=1, max_length=60)
    item_type: str = Field(default="minifig", pattern=ITEM_TYPE_RE)
    marke: str = Field(pattern="^(habe|wunsch)$")
    an: bool = True


@app.post("/api/katalog/marke")
def katalog_marke(body: KatalogMarkeBody, user: dict = Depends(current_user)):
    """Haken oder Herz in der Katalogliste umlegen.

    Beim Durchblättern eines Themas will man im Gehen abhaken, nicht für
    jede Figur ein Formular ausfüllen. Name und Bild holt der Server aus
    dem Index – die Liste müsste sie sonst mitschicken, und dann stünde in
    der Sammlung, was das Handy gerade zufällig im Speicher hatte.

    **Ausgehakt wird nur, was nichts wert ist.** Ein Tippfehler auf einem
    44-Pixel-Knopf darf keine Kaufpreise, Notizen oder Stückzahlen
    wegräumen; in dem Fall verweist die Antwort auf den Eintrag selbst.
    """
    with core.db() as conn:
        k = conn.execute(
            "SELECT name, img_url, jahr FROM katalog_index"
            " WHERE lower(item_no) = ? AND item_type = ?",
            (body.item_no.lower(), body.item_type)).fetchone()
        if not k:
            raise HTTPException(404, "Nicht im Katalog")
        nr, name = body.item_no, k["name"] or body.item_no
        tabelle = "collection" if body.marke == "habe" else "wanted"

        if not body.an:
            # Groß-/Kleinschrift wie beim Nachschlagen im Index: Sonst meldete
            # „CAS001“ Erfolg, und der Eintrag „cas001“ blieb stehen.
            zeilen = conn.execute(
                f"SELECT * FROM {tabelle} WHERE lower(item_id) = ? "
                "AND item_type = ?",
                (nr.lower(), body.item_type)).fetchall()
            if body.marke == "habe":
                # Auch ein Kaufpreis ist „mehr dahinter“ – das verspricht
                # der Docstring, geprüft wurden aber nur Menge und Notiz.
                schwer = [z for z in zeilen
                          if (z["quantity"] or 1) > 1
                          or (z["notes"] or "").strip()
                          or z["paid_price"] is not None]
                if len(zeilen) > 1 or schwer:
                    return {"ok": False, "grund": "mehr_dahinter",
                            "eintraege": len(zeilen)}
            for z in zeilen:
                conn.execute(f"DELETE FROM {tabelle} WHERE id = ?", (z["id"],))
                if tabelle == "collection":
                    conn.execute("DELETE FROM purchases WHERE entry_id = ?",
                                 (z["id"],))
            weg = [(z["item_type"], z["item_id"]) for z in zeilen]
        else:
            weg = None
    if weg is not None:
        for typ, nummer in weg:
            _fotos_aufraeumen(typ, nummer)
        if tabelle == "wanted":
            _wuensche_geaendert()
        return {"ok": True, "an": False}
    with core.db() as conn:
        now = int(time.time())
        if body.marke == "habe":
            conn.execute(
                "INSERT INTO collection (item_id, item_type, name, img_url,"
                " bricklink_url, quantity, condition, added_by, added_at)"
                " VALUES (?, ?, ?, ?, ?, 1, 'used', ?, ?)"
                " ON CONFLICT (item_id, item_type, condition) DO UPDATE"
                " SET quantity = quantity + 1",
                (nr, body.item_type, name, k["img_url"] or "",
                 _bricklink_link(nr, body.item_type), user["id"], now))
        else:
            conn.execute(
                "INSERT OR IGNORE INTO wanted (item_id, item_type, name,"
                " img_url, bricklink_url, year, added_by, added_at)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (nr, body.item_type, name, k["img_url"] or "",
                 _bricklink_link(nr, body.item_type), k["jahr"] or 0,
                 user["id"], now))
    if body.marke != "habe":
        _wuensche_geaendert()
    return {"ok": True, "an": True}

class KatalogAnBody(BaseModel):
    aktiv: bool = True


@app.post("/api/katalog/aktiv")
def katalog_aktiv(body: KatalogAnBody, user: dict = Depends(admin_user)):
    """Den Abzug an- oder abschalten.

    Er kostet etwas: 3,3 MB alle zwölf Stunden und beim ersten Mal rund
    9.700 BrickLink-Abrufe für die Namen. Wer die Suche nach dem Aussehen
    nicht braucht, soll das nicht zahlen müssen.

    Abgeschaltet bleibt der bereits geholte Bestand liegen – er stört nicht
    und wäre beim Wiedereinschalten sonst noch einmal zu holen.
    """
    core.set_setting("katalog_aus", "" if body.aktiv else "1")
    if body.aktiv:
        threading.Thread(target=_katalog_ziehen, daemon=True).start()
    return {"ok": True, "aktiv": body.aktiv}


# Wie groß die hochgeladene Katalogdatei höchstens sein darf. BrickLinks
# Minifiguren-Ausfuhr hat rund 5 MB; 40 MB sind ein Vielfaches davon und
# trotzdem eine Grenze – ohne Deckel legt ein Fehlgriff den Container lahm.
KATALOG_DATEI_MAX = 40 * 1024 * 1024

# BrickLinks Kürzel für die Artikelart in der Ausfuhrdatei. Der Abzug führt
# nur Minifiguren; Teile und Sets haben eigene Wege in der App und gehören
# nicht in dieselbe Tabelle.
ITEM_ARTEN = {"M": "minifig", "S": "set", "P": "part", "B": "book",
              "G": "gear", "C": "catalog", "I": "instruction", "O": "box"}


_BL_IMG_CODE_KATALOG = {"minifig": "MN", "set": "SN", "part": "PN"}


def _katalog_bildadresse(art: str, nr: str) -> str:
    """Die Katalogbild-Adresse zu einer Nummer.

    Für Figuren gab es dafür `integrations.minifig_bild`; Sets brauchen
    denselben Weg mit `SN` statt `MN`.

    **Nicht `_katalog_bild` nennen** – den Namen trägt weiter unten schon
    eine ganz andere Funktion (die das Bild in den Zwischenspeicher holt).
    Python nimmt die spätere Definition, und der Import legte daraufhin
    lautlos `None` in eine NOT-NULL-Spalte.
    """
    if art == "minifig":
        # `minifig_bild` kann leer zurückkommen; die Spalte ist NOT NULL.
        return integrations.minifig_bild(nr) or ""
    code = _BL_IMG_CODE_KATALOG.get(art)
    if not code:
        return ""
    return ("https://img.bricklink.com/ItemImage/%s/0/%s.png"
            % (code, requests.utils.quote(nr)))


@app.post("/api/katalog/datei")
async def katalog_datei(request: Request, user: dict = Depends(admin_user)):
    """BrickLinks eigene Katalogdatei einlesen – Nummer, Name, Jahr, Kategorie.

    **Warum das der beste Weg ist.** Der veröffentlichte Index enthält
    bewusst keine Namen: Die sind BrickLinks Inhalt, und dessen Weitergabe
    an Dritte untersagen deren Nutzungsbedingungen. Jede Installation holt
    sie deshalb selbst – bisher über die API, gedrosselt, rund 9.700 Abrufe
    über gut drei Tage.

    Dieselben Namen stehen in einer Datei, die BrickLink jedem Mitglied zum
    Herunterladen anbietet (*My Account → Downloads → Catalog Items*). Wer
    Nupplo betreibt, hat ohnehin ein Konto – ohne das gibt es keine
    Preise. Ein Import dauert Sekunden statt Tage, kostet kein Kontingent
    und ist vollständig: alle 19.158 Figuren, nicht nur die im Abzug.

    Und er ist unbedenklich: Jeder lädt seine eigene Datei. Weitergegeben
    wird nichts.

    `merkmale` wird **nicht** angefasst – was das Sehmodell beschrieben hat,
    bleibt. Neue Zeilen kommen ohne Beschreibung herein und stehen damit von
    selbst in der Warteschlange.
    """
    roh = await request.body()
    # **Die Arbeit läuft im Threadpool, nicht hier.** Bis 3.8.1 lief das
    # Einlesen – bis 40 MB XML und rund 19.000 Abfragen plus Schreibvorgänge –
    # direkt in der Ereignisschleife. Solange es lief, stand die ganze
    # Instanz: keine Seiten, keine Bilder, kein Nupplo Connect. Auf einem
    # NAS etliche Sekunden. Nur das Lesen des Körpers braucht `async`.
    return await run_in_threadpool(_katalog_datei_einlesen, roh)


def _katalog_datei_einlesen(roh: bytes) -> dict:
    if not roh:
        raise HTTPException(400, "Keine Datei empfangen")
    if len(roh) > KATALOG_DATEI_MAX:
        raise HTTPException(413, "Die Datei ist zu groß")
    if roh[:2] == b"\x1f\x8b":                 # gepackt hochgeladen
        import gzip
        try:
            roh = gzip.decompress(roh)
        except Exception:
            raise HTTPException(400, "Die gepackte Datei ist unlesbar")

    import xml.etree.ElementTree as ET
    jetzt = int(time.time())
    neu = geaendert = uebersprungen = 0
    try:
        wurzel = ET.fromstring(roh.decode("utf-8", "replace"))
    except ET.ParseError as e:
        raise HTTPException(400, "Kein lesbares XML: %s" % str(e)[:120])

    with core.db() as conn:
        for el in wurzel.iter("ITEM"):
            nr = (el.findtext("ITEMID") or "").strip()
            # **Doppelt kodiert.** In der Datei steht `&amp;#40;`; das XML
            # macht daraus `&#40;`, und erst `unescape` macht daraus `(`.
            # Ohne diese Zeile standen 3.558 Namen als `Knights&#39; Kingdom`
            # im Abzug – und wer nach „Knights' Kingdom" suchte, fand sie
            # nicht (25.08.2026). Der API-Weg entschlüsselt seit jeher.
            name = html.unescape((el.findtext("ITEMNAME") or "").strip())
            if not nr or not name:
                continue
            # **Die Artikelart steht in der Datei – sie ist zu beachten.**
            # Ohne diese Zeile landete am 24.08.2026 eine `Parts.xml` als
            # 118.000 „Minifiguren" im Abzug: 137.156 Zeilen statt 19.158,
            # und die Suche nach einer Figur lieferte Steine. Wer die
            # falsche Datei erwischt, soll das erfahren, nicht ausbaden.
            art = ITEM_ARTEN.get((el.findtext("ITEMTYPE") or "").strip().upper())
            # **Figuren und Sets.** Bis 2.65.1 flog alles außer Minifiguren
            # heraus – damals richtig, denn es gab keinen Ort für Sets. Seit
            # der Katalogliste gibt es einen, und eine Sets.xml wurde
            # bisher vollständig verworfen.
            if art not in ("minifig", "set"):
                uebersprungen += 1
                continue
            jahr = (el.findtext("ITEMYEAR") or "").strip()
            vorher = conn.execute(
                "SELECT name FROM katalog_index WHERE item_no = ? AND "
                "item_type = ?", (nr, art)).fetchone()
            conn.execute(
                "INSERT INTO katalog_index (item_no, item_type, name, such,"
                " woerter, img_url, category_id, jahr, updated_at)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
                " ON CONFLICT(item_no, item_type) DO UPDATE SET"
                " name = excluded.name, such = excluded.such,"
                " woerter = excluded.woerter,"
                " category_id = excluded.category_id, jahr = excluded.jahr,"
                " img_url = excluded.img_url,"
                " updated_at = excluded.updated_at",
                (nr, art, name, _wortanfaenge(name)[0], core.suchwoerter(name),
                 _katalog_bildadresse(art, nr),
                 (el.findtext("CATEGORY") or "").strip(),
                 int(jahr) if jahr.isdigit() else 0, jetzt))
            if vorher is None:
                neu += 1
            elif vorher["name"] != name:
                geaendert += 1
    with core.db() as conn:
        gesamt = conn.execute(
            "SELECT COUNT(*) AS n FROM katalog_index").fetchone()["n"]
    with core.db() as conn:
        aufteilung = conn.execute(
            "SELECT"
            " SUM(CASE WHEN item_type = 'minifig' THEN 1 ELSE 0 END) AS f,"
            " SUM(CASE WHEN item_type = 'set' THEN 1 ELSE 0 END) AS s"
            " FROM katalog_index").fetchone()
    print("[nupplo] Katalogdatei eingelesen: %d neu, %d berichtigt, "
          "%d übersprungen" % (neu, geaendert, uebersprungen), flush=True)
    if uebersprungen and not neu and not geaendert:
        # Die ganze Datei war für uns nichts – das ist fast sicher die
        # falsche, und ein stilles „0 neu" ließe einen daran zweifeln, ob
        # der Knopf überhaupt etwas tut.
        raise HTTPException(
            400, "Diese Datei enthält weder Figuren noch Sets (%d andere "
                 "Artikel übersprungen). Gebraucht wird der Download mit "
                 "Item Type „Minifigures\" oder „Sets\"." % uebersprungen)
    return {"ok": True, "neu": neu, "berichtigt": geaendert,
            "uebersprungen": uebersprungen, "gesamt": gesamt,
            "figuren": aufteilung["f"] or 0, "sets": aufteilung["s"] or 0}


@app.post("/api/katalog/kategorien")
def katalog_kategorien_holen(user: dict = Depends(admin_user)):
    """BrickLinks Kategoriebaum einmal holen und aufheben.

    Ein einziger Aufruf der offiziellen API. Ohne ihn stehen Sets in der
    Katalogliste unter Nummern statt unter „Star Wars" – Figuren tragen ihr
    Thema im Kürzel, Sets nur in der Kategorie.

    Der Baum ändert sich im Jahrestakt; deshalb von Hand angestoßen und
    nicht bei jedem Start.
    """
    if not integrations.bricklink_enabled():
        raise HTTPException(400, "Dafür wird ein BrickLink-Zugang gebraucht.")
    try:
        baum = integrations.bricklink_categories()
    except Exception as e:
        raise HTTPException(502, "BrickLink-Kategorien nicht abrufbar: %s"
                            % str(e)[:120])
    jetzt = int(time.time())
    with core.db() as conn:
        for cid, (name, eltern) in baum.items():
            conn.execute(
                "INSERT INTO katalog_kategorien (id, name, parent_id,"
                " geholt_at) VALUES (?, ?, ?, ?)"
                " ON CONFLICT(id) DO UPDATE SET name = excluded.name,"
                " parent_id = excluded.parent_id,"
                " geholt_at = excluded.geholt_at",
                (cid, name, eltern, jetzt))
    _kategorien_vergessen()
    return {"ok": True, "kategorien": len(baum)}


# Beim Öffnen der App nachsehen (3.4.3) – höchstens alle 15 Minuten.
KATALOG_START_PAUSE = 15 * 60
_katalog_sperre = threading.Lock()


def _katalog_beim_oeffnen() -> None:
    if not _katalog_sperre.acquire(blocking=False):
        return                      # läuft schon – einmal reicht
    try:
        _katalog_ziehen()
    except Exception as e:
        print(f"[nupplo] Katalog beim Öffnen übersprungen: {e}", flush=True)
    # Die Teiledatei trägt auch die von Hand eingetragenen Doppelgänger.
    # Nur im Zwölfstundenlauf geholt, kam ein neues Paar in der SE einen
    # halben Tag nach dem iPhone an (17.10.2026). Mit ETag kostet es nichts.
    try:
        figurteile.ziehen()
    except Exception as e:
        print(f"[nupplo] Teiledatei beim Öffnen übersprungen: {e}", flush=True)
    try:
        _setnamen_ziehen()
    except Exception as e:
        print(f"[nupplo] Setnamen beim Öffnen übersprungen: {e}", flush=True)
    try:
        _setdaten_ziehen()
    except Exception as e:
        print(f"[nupplo] Setdaten beim Öffnen übersprungen: {e}", flush=True)
    finally:
        _katalog_sperre.release()


@app.post("/api/katalog/auffrischen")
def katalog_auffrischen(user: dict = Depends(current_user)):
    """Beim Öffnen der App den Abzug nachsehen, wie es die übrigen
    Nupplo-Oberflächen auch tun – statt bis zu zwölf Stunden auf den
    nächsten Hintergrundlauf zu warten.

    Kostet kein BrickLink-Kontingent: Es ist ein Abruf mit `If-None-Match`,
    bei unverändertem Stand ein paar hundert Byte. **Namen schlägt dieser Weg
    bewusst nicht nach** – das Tagesbudget dafür ist auf die zwei
    Hintergrundläufe zugeschnitten, jedes Öffnen wäre ein dritter, vierter …
    Gefunden werden neue Figuren trotzdem, über die Beschreibung.

    Für jeden angemeldeten Benutzer, nicht nur Admins: Die App öffnen auch
    die Kinder, und der Abruf verändert nichts, was einer Erlaubnis bedürfte.
    """
    if core.get_setting("katalog_aus") == "1":
        return {"angestossen": False, "grund": "abgeschaltet"}
    zuletzt = int(core.get_setting("katalog_geprueft_at") or 0)
    if time.time() - zuletzt < KATALOG_START_PAUSE:
        return {"angestossen": False, "grund": "eben erst nachgesehen"}
    threading.Thread(target=_katalog_beim_oeffnen, daemon=True).start()
    return {"angestossen": True}


@app.post("/api/katalog/holen")
def katalog_holen_jetzt(user: dict = Depends(admin_user)):
    """Von Hand nachziehen, statt bis zum nächsten Zwölfstundenlauf zu warten."""
    try:
        erg = _katalog_ziehen()
    except Exception as e:
        raise HTTPException(502, fehlertext(e))
    try:
        erg["figurteile"] = figurteile.ziehen().get("geholt", 0)
    except Exception as e:
        print(f"[nupplo] Teiledatei holen übersprungen: {e}", flush=True)
    try:
        erg["setnamen"] = _setnamen_ziehen().get("geholt", 0)
    except Exception as e:
        print(f"[nupplo] Setnamen holen übersprungen: {e}", flush=True)
    try:
        erg["setdaten"] = _setdaten_ziehen().get("geholt", 0)
    except Exception as e:
        print(f"[nupplo] Setdaten holen übersprungen: {e}", flush=True)
    threading.Thread(target=_katalog_namen, daemon=True).start()
    return erg


@app.get("/api/errors")
def list_errors(user: dict = Depends(admin_user)):
    with core.db() as conn:
        rows = conn.execute(
            "SELECT * FROM error_log ORDER BY last_at DESC LIMIT 50").fetchall()
    token = core.get_setting("github_token")
    return {"items": [dict(r) for r in rows],
            "can_report": bool(token),
            # Wie bei den API-Schlüsseln: maskiert zeigen, dass etwas da ist.
            # „Gespeichert?" war bisher nur daran zu erkennen, ob der
            # Melden-Knopf erschien – und das sieht man erst mit einem Fehler.
            "token_masked": _mask(token) if token else "",
            "repo": GITHUB_REPO}


@app.delete("/api/errors")
def clear_errors(user: dict = Depends(admin_user)):
    """Bericht leeren – und die Zettel dazu gleich mit.

    Sie blieben bisher stehen und zeigten danach auf Fehler, die es nicht
    mehr gab: „Ein Fehler wurde aufgezeichnet", und der Bericht dahinter
    leer. Wer den Bericht wegräumt, will auch den Hinweis darauf los sein.
    """
    with core.db() as conn:
        conn.execute("DELETE FROM error_log")
        conn.execute("UPDATE notifications SET dismissed_at = ? "
                     "WHERE kind = 'error' AND dismissed_at IS NULL",
                     (int(time.time()),))
    return {"ok": True}


def _fassungen(e: dict, mark: str = "") -> str:
    """Erste und jüngste Fassung eines zusammengefassten Fehlers.

    Die Karte zeigte das schon („v2.92.0 → v3.4.0“), der kopierte Text und
    das Issue nur die erste – ein heute aufgetretener Fehler sah dort aus,
    als käme er von einer Seite, die seit Tagen nicht neu geladen wurde."""
    erst = e.get("app_version") or "?"
    zuletzt = e.get("last_version")
    if zuletzt and zuletzt != erst:
        return f"{mark}{erst}{mark} → {mark}{zuletzt}{mark} (zuerst → zuletzt)"
    return f"{mark}{erst}{mark}"


def _issue_body(e: dict) -> str:
    """Meldung für GitHub – bewusst ohne Benutzernamen und ohne Schlüssel."""
    when = time.strftime("%d.%m.%Y %H:%M", time.localtime(e["last_at"]))
    parts = [
        f"**Fehler:** {e['message']}",
        "",
        f"- Version: {_fassungen(e, '`')}",
        f"- Aufgetreten: {e['count']}×, zuletzt {when}",
    ]
    if e.get("context"):
        parts.append(f"- Stelle: `{e['context']}`")
    if e.get("user_agent"):
        parts.append(f"- Browser: `{e['user_agent']}`")
    if e.get("detail"):
        parts += ["", "<details><summary>Details</summary>", "",
                  "```", scrub(e["detail"], 3000), "```", "", "</details>"]
    parts += ["", "*Automatisch aus Nupplo gemeldet.*"]
    return "\n".join(parts)


@app.post("/api/errors/{error_id}/issue")
def create_issue(error_id: int, user: dict = Depends(admin_user)):
    """Aus einem Fehler ein GitHub-Issue anlegen."""
    token = core.get_setting("github_token")
    if not token:
        raise HTTPException(501, "Kein GitHub-Token hinterlegt "
                                 "(Mehr → Fehlerbericht).")
    with core.db() as conn:
        row = conn.execute("SELECT * FROM error_log WHERE id = ?",
                           (error_id,)).fetchone()
    if not row:
        raise HTTPException(404, "Fehler nicht gefunden")
    e = dict(row)
    if e.get("issue_url"):
        return {"ok": True, "url": e["issue_url"], "existed": True}
    try:
        resp = requests.post(
            f"https://api.github.com/repos/{GITHUB_REPO}/issues",
            headers={"Authorization": f"Bearer {token}",
                     "Accept": "application/vnd.github+json"},
            json={"title": f"Fehler: {e['message'][:80]}",
                  "body": _issue_body(e)},
            timeout=20)
    except requests.RequestException:
        raise HTTPException(502, "GitHub nicht erreichbar")
    if resp.status_code == 401:
        raise HTTPException(400, "GitHub-Token ungültig oder abgelaufen")
    if resp.status_code == 403:
        raise HTTPException(403, "Token darf keine Issues anlegen – "
                                 "Berechtigung „Issues: Read and write“ nötig")
    if resp.status_code >= 400:
        raise HTTPException(502, f"GitHub-Fehler ({resp.status_code})")
    url = resp.json().get("html_url", "")
    with core.db() as conn:
        conn.execute("UPDATE error_log SET issue_url = ? WHERE id = ?",
                     (url, error_id))
    return {"ok": True, "url": url, "existed": False}


# ------------------------------------------------- Benachrichtigung aufs Gerät

class PushSubBody(BaseModel):
    subscription: dict


class PushOffBody(BaseModel):
    endpoint: str = Field(min_length=10, max_length=600)


@app.get("/api/push")
def push_status(request: Request, user: dict = Depends(admin_user)):
    """Öffentlicher Schlüssel und die Geräte, die schon eingetragen sind."""
    if not push.verfuegbar():
        return {"available": False, "devices": []}
    return {"available": True, "key": push.public_key(),
            "devices": [{"id": d["id"], "name": d["user_agent"] or "?",
                         "created_at": d["created_at"]}
                        for d in push.geraete(user["id"])]}


@app.post("/api/push/subscribe")
def push_subscribe(body: PushSubBody, request: Request,
                   user: dict = Depends(admin_user)):
    if not push.verfuegbar():
        raise HTTPException(501, "Push ist auf diesem Server nicht verfügbar")
    schluessel = body.subscription.get("keys") or {}
    # Ohne `p256dh` und `auth` lässt sich nichts verschlüsseln – so ein
    # Gerät stünde in der Liste, bekäme aber nie eine Meldung.
    if (not body.subscription.get("endpoint") or not isinstance(schluessel, dict)
            or not schluessel.get("p256dh") or not schluessel.get("auth")):
        raise HTTPException(400, "Ungültiges Abonnement")
    push.abonnieren(user["id"], body.subscription,
                    request.headers.get("User-Agent", "") if request else "")
    return {"ok": True}


@app.post("/api/push/unsubscribe")
def push_unsubscribe(body: PushOffBody, user: dict = Depends(admin_user)):
    push.abbestellen(body.endpoint)
    return {"ok": True}


@app.post("/api/push/test")
def push_test(user: dict = Depends(admin_user)):
    """Eine Probemeldung – sonst merkt man erst beim echten Fehler, dass
    unterwegs etwas klemmt."""
    if not push.verfuegbar():
        raise HTTPException(501, "Push ist auf diesem Server nicht verfügbar")
    n = push.senden("🧱 Nupplo", "Probemeldung – die Zustellung klappt.", "/")
    return {"ok": True, "sent": n}


class GithubTokenBody(BaseModel):
    token: str = Field(default="", max_length=200)


@app.post("/api/settings/github_token")
def set_github_token(body: GithubTokenBody, user: dict = Depends(admin_user)):
    token = body.token.strip()
    core.set_setting("github_token", token)
    return {"ok": True, "set": bool(token),
            "masked": _mask(token) if token else ""}


@app.post("/api/settings/github_token/test")
def test_github_token(user: dict = Depends(admin_user)):
    """Prüft, ob der hinterlegte Token das Repository sehen darf.

    Bewusst nur lesend: Ob er *schreiben* darf, ließe sich nur beweisen,
    indem man ein Issue anlegt – und Müll im Repo als Nebenwirkung einer
    Prüfung wäre ein schlechter Tausch. Die Antwort sagt das auch so.
    """
    token = core.get_setting("github_token")
    if not token:
        return {"ok": False, "info": "Kein Token hinterlegt."}
    try:
        resp = requests.get(
            f"https://api.github.com/repos/{GITHUB_REPO}",
            headers={"Authorization": f"Bearer {token}",
                     "Accept": "application/vnd.github+json"}, timeout=15)
    except requests.RequestException:
        return {"ok": False, "info": "GitHub nicht erreichbar."}
    if resp.status_code == 401:
        return {"ok": False, "info": "Token ungültig oder abgelaufen."}
    # Der Repository-Name steht als Platzhalter drin, nicht im Satz: Er ist
    # über GITHUB_REPO einstellbar, und ein eingebauter Name hätte für jede
    # abweichende Einstellung einen eigenen Katalogeintrag gebraucht.
    if resp.status_code == 404:
        return {"ok": False, "repo": GITHUB_REPO,
                "info": "Token gültig, aber {repo} ist für ihn nicht "
                        "freigegeben (Repository access)."}
    if resp.status_code >= 400:
        return {"ok": False, "code": resp.status_code,
                "info": "GitHub antwortet mit {code}."}
    return {"ok": True, "repo": GITHUB_REPO,
            "info": "Token gültig, {repo} erreichbar. Ob er Issues anlegen "
                    "darf, zeigt sich beim ersten Melden – das prüft GitHub "
                    "erst beim Schreiben."}


# ------------------------------------------------------- Benachrichtigungen

TYPE_LABEL = {"set": "Set", "minifig": "Figur", "part": "Teil"}


def _notify(kind: str, title: str, body: str = "", item_type: str = None,
            item_id: str = None, new_item_id: str = None) -> None:
    """Hinweis hinterlegen. Bleibt stehen, bis ihn jemand wegklickt.

    Gibt es ihn schon (gleiche Art, gleicher Artikel), passiert nichts – auch
    dann nicht, wenn er bereits weggeklickt wurde: Wer den Hinweis gesehen und
    entschieden hat, soll ihn nicht bei jedem Preislauf erneut bekommen.
    """
    with core.db() as conn:
        conn.execute(
            "INSERT OR IGNORE INTO notifications (kind, item_type, item_id, "
            "new_item_id, title, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (kind, item_type, item_id, new_item_id, title, body,
             int(time.time())))


# Hinweise, die nur Admins etwas angehen. Der Fehlerbericht liegt in einer
# Admin-Karte – ein Zettel dorthin wäre für alle anderen eine Sackgasse.
ADMIN_NOTES = ("error", "sicherheit")


def _note_error(message: str, fp: str) -> None:
    """Auf einen neu aufgezeichneten Fehler hinweisen.

    Höchstens **ein** offener Zettel gleichzeitig: Ein Problem löst oft
    mehrere verschiedene Fehler aus, und zehn Karten übereinander helfen
    niemandem. Ist der eine weggeklickt, meldet sich der nächste neue Fehler
    wieder – die Fingerabdruck-Kennung sorgt dafür, dass es wirklich ein
    neuer ist und nicht derselbe zum zweiten Mal.
    """
    with core.db() as conn:
        # Nur ein Zettel blockiert, dessen Fehler es **noch gibt**.
        #
        # Vorher genügte irgendein offener Zettel. Wer den Bericht leerte,
        # ließ damit einen verwaisten stehen – er zeigte auf einen Fehler,
        # den es nicht mehr gab („Ein Fehler wurde aufgezeichnet", Bericht
        # leer), und verhinderte obendrein **jede weitere** Meldung. Der
        # Zettel, der auf Probleme hinweisen soll, machte die App also
        # stumm, und zwar für immer.
        verwaist = conn.execute(
            "SELECT n.id FROM notifications n LEFT JOIN error_log e "
            "ON e.fingerprint = n.item_id WHERE n.kind = 'error' "
            "AND n.dismissed_at IS NULL AND e.id IS NULL").fetchall()
        for r in verwaist:
            conn.execute("UPDATE notifications SET dismissed_at = ? "
                         "WHERE id = ?", (int(time.time()), r["id"]))
        offen = conn.execute(
            "SELECT 1 FROM notifications n JOIN error_log e "
            "ON e.fingerprint = n.item_id WHERE n.kind = 'error' "
            "AND n.dismissed_at IS NULL LIMIT 1").fetchone()
    if offen:
        return
    # Auch aufs Gerät, wenn jemand das eingeschaltet hat. Bewusst nach dem
    # „höchstens einer offen"-Riegel: Sonst käme bei einem kaputten Update
    # ein Dutzend Meldungen hintereinander.
    try:
        push.senden("🐞 Nupplo", "Ein Fehler wurde aufgezeichnet.", "/")
    except Exception:
        pass          # Melden darf nie stören
    _notify("error", "🐞 Ein Fehler wurde aufgezeichnet",
            f"„{message[:140]}“ – nachzulesen unter Mehr → Wartung → "
            "Fehlerbericht. Von dort lässt sich daraus ein GitHub-Issue "
            "anlegen; von allein geht nichts nach außen.",
            "error", fp)


def _note_item_gone(entry: dict) -> None:
    """BrickLink kennt eine Nummer aus der Sammlung nicht mehr."""
    label = TYPE_LABEL.get(entry.get("item_type"), "Artikel")
    name = entry.get("name") or entry.get("item_id")
    _notify(
        "item_gone",
        f"{label} {entry['item_id']} gibt es bei BrickLink nicht mehr",
        f"„{name}“ liefert seit dem letzten Preisabruf keine Daten mehr. "
        "BrickLink hat die Nummer vermutlich geändert oder den Eintrag "
        "gelöscht. Der Preis bleibt so lange auf dem alten Stand.",
        entry.get("item_type"), entry["item_id"])


def _resolve_gone_items() -> None:
    """Für verschwundene Nummern die neue im Change Log suchen.

    BrickLink hat dafür keine API, nur die öffentliche Log-Seite – deshalb
    wird sie nur angefasst, wenn tatsächlich etwas fehlt.
    """
    with core.db() as conn:
        rows = conn.execute(
            "SELECT * FROM notifications WHERE kind = 'item_gone' "
            "AND new_item_id IS NULL AND dismissed_at IS NULL LIMIT 5").fetchall()
    for row in rows:
        with core.db() as conn:
            prev = conn.execute(
                "SELECT MAX(price_updated_at) AS t FROM collection "
                "WHERE item_id = ?", (row["item_id"],)).fetchone()
        since = (prev["t"] if prev and prev["t"] else row["created_at"]) - 86400
        try:
            hit = integrations.find_number_change(row["item_id"], since)
        except Exception:
            continue
        if not hit:
            continue
        label = TYPE_LABEL.get(row["item_type"], "Artikel")
        was = ("zusammengelegt" if hit["kind"] == "merged" else "umbenannt")
        with core.db() as conn:
            conn.execute(
                "UPDATE notifications SET new_item_id = ?, title = ?, body = ? "
                "WHERE id = ?",
                (hit["new_id"],
                 f"{label} {row['item_id']} heißt bei BrickLink jetzt "
                 f"{hit['new_id']}",
                 f"BrickLink hat den Eintrag {was}. Mit „Nummer übernehmen“ "
                 "wird die neue Nummer überall eingetragen – in Sammlung, "
                 "Wunschliste und Einkaufslisten – und der Preisabruf "
                 "funktioniert wieder.",
                 row["id"]))


# Wie weit der erste Abgleich zurückgeht, wenn noch kein Stand vermerkt ist.
# Zwei Monate, weil der Abzug frisch ist – alles Ältere steckt ohnehin schon
# in den Namen, mit denen er aufgebaut wurde.
KATALOG_LOG_RUECKBLICK = 2


def _katalog_changelog() -> dict:
    """Namens- und Nummernänderungen aus dem BrickLink Change Log übernehmen.

    **Warum nicht die bekannten Nummern neu abfragen.** Naheliegend wäre, den
    Abzug reihum gegen die API zu prüfen – 9.741 Abrufe, gut zweieinhalb
    Stunden, und das Kontingent teilt sich der Lauf mit den Preisen. Der
    Change Log leistet dasselbe für eine Handvoll HTML-Seiten und ohne
    Kontingent: Im August 2026 waren es 12 umbenannte Minifiguren im ganzen
    Monat.

    **Gelöschte Figuren sind kein Fall.** Die Log-Seite kennt zwar eine
    Aktion „Item Marked for Deletion", aber in den Monaten Juni bis August
    2026 stand dort kein einziger Eintrag. BrickLink löscht nicht, es legt
    zusammen (`M`) oder nummeriert um (`I`) – beides steht im Log und wird
    hier übernommen.

    Die Sammlung bleibt ausdrücklich unangetastet. Für Figuren, die jemand
    besitzt, gibt es den Weg über die Benachrichtigung mit „Nummer
    übernehmen" – dort bestätigt ein Mensch die Änderung, statt dass sie
    still geschieht. Hier geht es nur um den Suchindex.
    """
    import datetime
    heute = datetime.date.today()
    stand = core.get_setting("katalog_log_stand") or ""
    try:
        jahr, monat = (int(x) for x in stand.split("-"))
    except ValueError:
        zurueck = heute.month - KATALOG_LOG_RUECKBLICK
        jahr, monat = heute.year, zurueck
        while monat < 1:
            jahr, monat = jahr - 1, monat + 12
    umbenannt = neunummeriert = 0
    while (jahr, monat) <= (heute.year, heute.month):
        namen = integrations.catalog_name_changes(jahr, monat)
        nummern = integrations.catalog_number_changes(jahr, monat)
        with core.db() as conn:
            for nr, name in namen.items():
                cur = conn.execute(
                    "UPDATE katalog_index SET name = ?, such = ?, woerter = ?, "
                    "updated_at = ? WHERE lower(item_no) = ? AND name != ?",
                    (name, _wortanfaenge(name)[0], core.suchwoerter(name), int(time.time()),
                     nr.lower(), name))
                umbenannt += cur.rowcount
            for alt, hin in nummern.items():
                neu_nr = hin.get("new_id") or ""
                if not neu_nr:
                    continue
                da = conn.execute(
                    "SELECT 1 FROM katalog_index WHERE lower(item_no) = ?",
                    (neu_nr.lower(),)).fetchone()
                if da:
                    # Ziel gibt es schon – die alte Zeile ist die Dublette.
                    # Ein UPDATE liefe in den Primärschlüssel.
                    cur = conn.execute(
                        "DELETE FROM katalog_index WHERE lower(item_no) = ?",
                        (alt.lower(),))
                else:
                    cur = conn.execute(
                        "UPDATE katalog_index SET item_no = ?, updated_at = ? "
                        "WHERE lower(item_no) = ?",
                        (neu_nr, int(time.time()), alt.lower()))
                neunummeriert += cur.rowcount
        monat += 1
        if monat > 12:
            jahr, monat = jahr + 1, 1
    # Der laufende Monat wird beim nächsten Mal erneut gelesen: Er ist noch
    # nicht zu Ende, und eine Änderung von morgen fehlte sonst für immer.
    core.set_setting("katalog_log_stand", "%d-%d" % (heute.year, heute.month))
    if umbenannt or neunummeriert:
        print("[nupplo] Change Log: %d umbenannt, %d neu nummeriert"
              % (umbenannt, neunummeriert), flush=True)
    return {"umbenannt": umbenannt, "neunummeriert": neunummeriert}


# Wo der veröffentlichte Abzug liegt. Eine Datei, kein Dienst: Sie ist über
# GitHub für jede Installation erreichbar, ohne dass jemand einen Zugang von
# irgendwem braucht und ohne dass bei irgendwem etwas laufen muss.
#
# **Seit 3.9.15 verschlüsselt** (`katalogschutz.py`). An der alten Adresse
# steht nur noch ein Hinweis für ältere Fassungen, der ihre Suche um ein
# Update bitten lässt. Wer die alte Adresse von Hand eingetragen hatte – sie
# war bis dahin die Vorgabe –, wird still auf die neue umgelenkt; sonst
# bekäme er genau diesen Hinweis.
KATALOG_QUELLE = ("https://raw.githubusercontent.com/Melle79/nupplo/"
                  "main/katalog/index.nupplo")
KATALOG_QUELLE_ALT = ("https://raw.githubusercontent.com/Melle79/nupplo/"
                      "main/katalog/index.ndjson")

# Wie viel die Datei höchstens haben darf. Bei 9.741 Figuren sind es 3,3 MB;
# 32 MB sind ein Vielfaches davon und trotzdem eine Grenze – die Adresse
# lässt sich verstellen, und ohne Deckel zöge die Instanz sich alles.
KATALOG_MAX_BYTES = 32 * 1024 * 1024

# Wie viele Namen je Durchgang nachgeschlagen werden, und wie schnell.
#
# Die Rechnung dahinter: BrickLink lässt 5.000 Abrufe am Tag zu, und
# dasselbe Kontingent trägt die Preise – die braucht man täglich, den
# vollständigen Namensbestand einmal. 1.500 je Durchgang und zwei Durchgänge
# am Tag sind 3.000; die restlichen 2.000 bleiben den Preisen.
#
# 300 waren es zuerst – bei den damaligen 9.700 Namen wären das
# **sechzehn Tage** gewesen, und so lange fehlt der Suche der halbe Text.
# Ein Durchgang dauert bei einem Abruf je Sekunde rund 25 Minuten und
# läuft im Hintergrund.
#
# **Der Abzug ist seitdem gewachsen:** 19.267 Figuren (Stand 22.09.2026),
# also rund **sechseinhalb Tage** statt der früher hier genannten drei.
# So lange sucht eine frische Instanz nur über die Bildbeschreibungen –
# „knight sword" findet dann nichts, „gelber Kopf" schon. Seit 2.85.1
# rechnet `katalog_namen_je_lauf()` den Stapel aus dem übrigen Tagesbudget
# aus – bei leerer Sammlung sind das rund 1.960 je Lauf und damit knapp
# fünf Tage.
# **Fest war die falsche Antwort.** 1.500 je Lauf stammten aus einer Zeit
# mit 9.700 Namen; bei inzwischen 19.267 wären das sechseinhalb Tage, in
# denen eine neue Instanz nur über die Bildbeschreibungen sucht. Einfach
# hochsetzen geht aber nicht: Preise, Jahres-Nachtrag, Set-Inhalte und
# Change-Log teilen sich dasselbe Kontingent, und am Preis-Deckel ist es
# bereits ausgeschöpft.
#
# Nur trifft dieser Deckel genau die Instanzen, die den Namenslauf längst
# hinter sich haben – wer gerade erst installiert, hat eine **leere**
# Sammlung, und die Preise brauchen fast nichts. Deshalb wird der Stapel
# gerechnet statt gesetzt: Was nach den Preisen vom Tagesbudget übrig
# bleibt, gehört den Namen.
KATALOG_NAMEN_TAKT = 1.0
KATALOG_NAMEN_MIN = 300              # nie ganz verhungern lassen
KATALOG_NAMEN_MAX = 2200             # Deckel gegen Ausreißer nach oben

# BrickLink lässt 5.000 Abrufe am Tag zu. Die Rücklage deckt, was neben
# Preisen und Namen noch anfällt: Jahres-Nachtrag (bis 60 je Tabelle und
# Lauf), Set-Inhalte, Change-Log – und den Kopf für alles, was jemand von
# Hand auslöst, während die Läufe arbeiten.
BRICKLINK_TAGESBUDGET = 5000
BRICKLINK_RUECKLAGE = 900


def katalog_namen_je_lauf() -> int:
    """Wie viele Namen ein Lauf nachschlägt – der Rest des Tagesbudgets.

    Geschätzt wird der Preisbedarf mit `preise_je_tag`: zwei API-Rufe je
    Artikel. Das ist die obere Schranke, nicht der tatsächliche Verbrauch –
    ein Lauf holt nur, was wirklich älter als 20 Stunden ist. Lieber zu vorsichtig schätzen: Ein
    gesperrter Zugang kostet mehr als ein Tag Wartezeit.
    """
    try:
        preise = preise_je_tag(_preis_artikel()) * 2
    except Exception:
        return KATALOG_NAMEN_MIN          # im Zweifel bescheiden
    frei = BRICKLINK_TAGESBUDGET - preise - BRICKLINK_RUECKLAGE
    return max(KATALOG_NAMEN_MIN,
               min(KATALOG_NAMEN_MAX, frei // NAMEN_LAEUFE_JE_TAG))


# Der Namenslauf hängt am Zwölf-Stunden-Takt von `_price_refresher`.
NAMEN_LAEUFE_JE_TAG = 2


def preise_je_tag(anzahl: int) -> int:
    """Höchstens so viele Artikel holt `_preis_takt` am Tag: nie mehr, als
    der Stapel erlaubt, und nie öfter als alle `_auffrischen_nach_s`."""
    if anzahl <= 0:
        return 0
    nach = _auffrischen_nach_s()
    return min(preis_stapel(anzahl, nach) * PRICE_LAEUFE_JE_TAG,
               math.ceil(anzahl * 86400 / nach))

_namen_lauf = {"aktiv": False, "getan": 0, "stop": False, "fehler": ""}


def _katalog_quelle() -> str:
    quelle = core.get_setting("katalog_quelle") or KATALOG_QUELLE
    return KATALOG_QUELLE if quelle == KATALOG_QUELLE_ALT else quelle


def _katalog_ziehen() -> dict:
    """Den veröffentlichten Abzug holen – Nummer und Beschreibung.

    Was in der Datei steht, gehört **uns**: die BrickLink-Nummer als Kennung
    und der Text, den ein Sehmodell über das Katalogfoto geschrieben hat.
    Name, Jahr, Kategorie und Bildadresse stehen **nicht** darin – das ist
    BrickLinks Inhalt, und dessen Weitergabe an Dritte untersagen deren
    Nutzungsbedingungen. Den Namen schlägt jede Installation über ihren
    eigenen Zugang nach (`_katalog_namen`).

    Die Datei ist ein vollständiger Stand, kein Zuwachs. Über `ETag` merkt
    sich die Instanz, welchen sie schon hat – ist er unverändert, kostet der
    Abruf ein paar hundert Byte statt gut 6 MB.
    """
    if core.get_setting("katalog_aus") == "1":
        return {"geholt": 0, "grund": "abgeschaltet"}
    quelle = _katalog_quelle()
    kopf = {"User-Agent": integrations.USER_AGENT}
    etag = core.get_setting("katalog_etag")
    if etag:
        kopf["If-None-Match"] = etag
    r = requests.get(quelle, headers=kopf, timeout=120)
    # Wann zuletzt *nachgesehen* wurde – `katalog_geholt_at` rückt nur vor,
    # wenn sich die Datei geändert hat, und sähe sonst nach Stillstand aus.
    core.set_setting("katalog_geprueft_at", str(int(time.time())))
    if r.status_code == 304:
        return {"geholt": 0, "grund": "unverändert"}
    r.raise_for_status()
    if len(r.content) > KATALOG_MAX_BYTES:
        raise ValueError("Die Katalogdatei ist zu groß")

    neu = geaendert = 0
    jetzt = int(time.time())
    with core.db() as conn:
        # Die Hinweise, die ältere Fassungen aus der alten Datei holen,
        # stehen als „Figur“ mit dem Satz als Nummer im Index. Wer erst
        # danach aktualisiert hat, soll sie nicht weiter in der Suche haben.
        # Echte BrickLink-Nummern tragen nie ein Leerzeichen.
        conn.execute("DELETE FROM katalog_index WHERE item_type = 'minifig'"
                     " AND item_no LIKE '% %'")
        for zeile in r.text.splitlines():
            text = katalogschutz.zeile_lesen(zeile)
            if text is None:
                continue          # Hinweis, Falle oder fremde Zeile
            try:
                d = json.loads(text)
            except ValueError:
                continue          # eine kaputte Zeile wirft nicht alles weg
            nr = str(d.get("item_no") or "").strip()
            if not nr:
                continue
            # Eingedeutscht **vor** dem Vergleich: Nach dem Hinweis der
            # alten Datei kommt jede Beschreibung neu, und ohne das fände
            # „gelber Kopf“ danach nichts mehr (siehe `core`).
            merkmale = core.merkmale_eindeutschen(str(d.get("merkmale") or ""))
            # **Nur unsere Felder anfassen.** `name`, `such`, `jahr` und
            # `category_id` füllt die Instanz selbst; sie hier zu
            # überschreiben hieße, die Arbeit von `_katalog_namen` bei jedem
            # Abruf wegzuwerfen.
            vorher = conn.execute(
                "SELECT merkmale FROM katalog_index WHERE item_no = ? AND "
                "item_type = 'minifig'", (nr,)).fetchone()
            conn.execute(
                "INSERT INTO katalog_index (item_no, item_type, name, such,"
                " img_url, farben, art, merkmale, updated_at)"
                " VALUES (?, 'minifig', '', '', ?, ?, ?, ?, ?)"
                " ON CONFLICT(item_no, item_type) DO UPDATE SET"
                " farben = excluded.farben, art = excluded.art,"
                " merkmale = excluded.merkmale,"
                " updated_at = excluded.updated_at"
                # **Nur was sich geändert hat.** Bis 3.8.1 bekam jede Zeile
                # bei jedem Abzug eine neue Zeit, auch unverändert – und der
                # Abgleich mit dem externen Zugriff liefert nach Zeit. Jeder
                # nächtliche Abzug schickte damit allen gekoppelten Geräten
                # wieder den ganzen Katalog, 19.000 Zeilen, statt der paar
                # neuen; die Instanz schrieb dazu Megabytes ohne Not.
                " WHERE katalog_index.farben IS NOT excluded.farben"
                " OR katalog_index.art IS NOT excluded.art"
                " OR katalog_index.merkmale IS NOT excluded.merkmale",
                (nr, integrations.minifig_bild(nr),
                 str(d.get("farben") or ""), str(d.get("art") or ""),
                 merkmale, jetzt))
            if vorher is None:
                neu += 1
            elif vorher["merkmale"] != merkmale:
                geaendert += 1
    if r.headers.get("ETag"):
        core.set_setting("katalog_etag", r.headers["ETag"])
    core.set_setting("katalog_geholt_at", str(jetzt))
    print("[nupplo] Katalog geholt: %d neu, %d geändert"
          % (neu, geaendert), flush=True)
    return {"geholt": neu + geaendert, "neu": neu, "geaendert": geaendert}


# Die Setnamen in anderen Sprachen liegen neben dem Abzug (Katalogdienst
# 1.19.0). Eigene Datei: Instanzen, die nur Figuren suchen, laden sonst für
# jedes Set eine Zeile mit.
SETNAMEN_QUELLE = ("https://raw.githubusercontent.com/Melle79/nupplo/"
                   "main/katalog/setnamen.ndjson")
SETNAMEN_MAX_BYTES = 16 * 1024 * 1024


def _setnamen_ziehen() -> dict:
    """Die Setnamen holen, wie LEGO sie auf die Schachtel druckt.

    Anlass: „Supersternzerstörer Executor" fand nichts – BrickLink und
    Rebrickable kennen das Set nur als „Executor Super Star Destroyer"
    (10.10.2026). Das Wörterbuch übersetzt vieles, aber nicht jeden Namen;
    die echten deutschen Namen hat nur LEGO, und die holt der Katalogdienst.

    Die Datei ist ein vollständiger Stand und ersetzt die Tabelle. Fehlt
    sie (404), ist das kein Fehler: Bis sie veröffentlicht ist, sucht die
    Instanz wie bisher über das Wörterbuch.
    """
    if core.get_setting("katalog_aus") == "1":
        return {"geholt": 0, "grund": "abgeschaltet"}
    # Die Umgebung vor der Vorgabe: Die Testinstanz holt die Datei direkt
    # vom Probe-Katalogdienst im LAN, solange sie noch nicht veröffentlicht
    # ist (wie FIGURTEILE_QUELLE für die Teileliste).
    quelle = (core.get_setting("setnamen_quelle")
              or os.environ.get("SETNAMEN_QUELLE", "").strip()
              or SETNAMEN_QUELLE)
    kopf = {"User-Agent": integrations.USER_AGENT}
    etag = core.get_setting("setnamen_etag")
    if etag:
        kopf["If-None-Match"] = etag
    r = requests.get(quelle, headers=kopf, timeout=120)
    if r.status_code == 304:
        return {"geholt": 0, "grund": "unverändert"}
    if r.status_code == 404:
        return {"geholt": 0, "grund": "noch keine Datei"}
    r.raise_for_status()
    if len(r.content) > SETNAMEN_MAX_BYTES:
        raise ValueError("Die Setnamendatei ist zu groß")
    zeilen = []
    for zeile in r.text.splitlines():
        try:
            d = json.loads(zeile)
        except ValueError:
            continue
        nr = str(d.get("nr") or "").strip()
        sprache = str(d.get("sprache") or "").strip().lower()[:5]
        name = str(d.get("name") or "").strip()
        if nr and sprache and name:
            zeilen.append((nr, sprache, name, core.suchwoerter(name)))
    if not zeilen:
        # Eine leere oder kaputte Datei löscht nicht, was schon da ist.
        return {"geholt": 0, "grund": "leer"}
    with core.db() as conn:
        conn.execute("DELETE FROM set_namen")
        conn.executemany("INSERT OR REPLACE INTO set_namen"
                         " (nr, sprache, name, woerter) VALUES (?, ?, ?, ?)",
                         zeilen)
    if r.headers.get("ETag"):
        core.set_setting("setnamen_etag", r.headers["ETag"])
    print("[nupplo] Setnamen geholt: %d" % len(zeilen), flush=True)
    return {"geholt": len(zeilen)}


# Teile, Thema, Jahr und Figuren je Set (Katalogdienst 1.20.0), seit
# Hub 1.41.0 vom Hub statt von GitHub.
SETDATEN_MAX_BYTES = 32 * 1024 * 1024


def _setdaten_ziehen() -> dict:
    """Die Angaben für den Set-Steckbrief holen.

    Anlass: Sven wollte bei Sets Teileanzahl, Themenwelt und Jahr sehen wie
    auf jeder Händlerseite (10.10.2026). Jahr und Thema kamen bis dahin nur
    über BrickLink, die Teileanzahl gar nicht. Die Datei stammt aus
    Rebrickables freien Downloads; die Instanz fragt dafür niemanden außer
    der Quelle selbst.

    Fehlt sie (404), bleibt der Steckbrief wie bisher. Eine leere oder
    kaputte Datei löscht nicht, was schon da ist.
    """
    if core.get_setting("katalog_aus") == "1":
        return {"geholt": 0, "grund": "abgeschaltet"}
    # Vom Hub, nicht von GitHub (17.10.2026). Eine eigene Adresse
    # geht weiter – die Testinstanz zeigt über SETDATEN_QUELLE auf den
    # Probe-Katalogdienst.
    quelle = (core.get_setting("setdaten_quelle")
              or os.environ.get("SETDATEN_QUELLE", "").strip())
    kopf = {"User-Agent": integrations.USER_AGENT}
    etag = core.get_setting("setdaten_etag")
    if etag:
        kopf["If-None-Match"] = etag
    if quelle:
        r = requests.get(quelle, headers=kopf, timeout=120)
    else:
        r = hubpreise.katalog_datei("setdaten", kopf)
    if r.status_code == 304:
        return {"geholt": 0, "grund": "unverändert"}
    if r.status_code == 404:
        return {"geholt": 0, "grund": "noch keine Datei"}
    r.raise_for_status()
    if len(r.content) > SETDATEN_MAX_BYTES:
        raise ValueError("Die Setdatei ist zu groß")
    sets, figs = [], []
    for zeile in r.text.splitlines():
        try:
            d = json.loads(zeile)
        except ValueError:
            continue
        if not isinstance(d, dict):
            continue
        try:
            if d.get("nr"):
                figuren = [[str(f)[:20], int(n)] for f, n in d.get("figuren") or []]
                sets.append((str(d["nr"])[:30], str(d.get("name") or "")[:200],
                             int(d.get("jahr") or 0), int(d.get("teile") or 0),
                             str(d.get("thema") or "")[:80],
                             str(d.get("unterthema") or "")[:80],
                             json.dumps(figuren),
                             _monat(d.get("erschienen")),
                             _monat(d.get("eol"), jahr_reicht=True),
                             1 if d.get("eol_geschaetzt") is True else 0,
                             _euro(d.get("uvp_eur")),
                             json.dumps(_setbilder(d.get("bilder")))))
            elif d.get("fig"):
                figs.append((str(d["fig"])[:20], str(d.get("name") or "")[:200],
                             int(d.get("teile") or 0)))
        except (TypeError, ValueError):
            continue                    # eine schiefe Zeile, nicht die Datei
    if not sets:
        return {"geholt": 0, "grund": "leer"}
    with core.db() as conn:
        conn.execute("DELETE FROM set_daten")
        conn.execute("DELETE FROM set_daten_fig")
        conn.executemany("INSERT OR REPLACE INTO set_daten (nr, name, jahr,"
                         " teile, thema, unterthema, figuren, erschienen, eol,"
                         " eol_geschaetzt, uvp_eur, bilder)"
                         " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", sets)
        conn.executemany("INSERT OR REPLACE INTO set_daten_fig (fig, name,"
                         " teile) VALUES (?, ?, ?)", figs)
    if r.headers.get("ETag"):
        core.set_setting("setdaten_etag", r.headers["ETag"])
    print("[nupplo] Setdaten geholt: %d Sets" % len(sets), flush=True)
    try:
        neu_im_katalog = _sets_in_den_katalog()
    except Exception as e:
        neu_im_katalog = 0
        print(f"[nupplo] Sets in den Katalog übersprungen: {e}", flush=True)
    try:
        gefuellt = _setinhalte_nachfuellen()
    except Exception as e:
        gefuellt = 0
        print(f"[nupplo] Setinhalte nachfüllen übersprungen: {e}", flush=True)
    # Sets tragen ihr Thema als `rb:<Thema>` – der Themenspeicher aus 3.8.2
    # kennte ein neues sonst erst nach dem nächsten Neustart.
    _kategorien_vergessen()
    return {"geholt": len(sets), "setinhalte": gefuellt,
            "katalog_neu": neu_im_katalog}


def _sets_in_den_katalog() -> int:
    """Sets aus der Setdatei in den Katalog, wo sie noch fehlen.

    Anlass: Der nächtliche Abzug brachte nur Figuren; Sets kamen nur in den
    Katalog, wenn jemand von Hand BrickLinks `Sets.xml` hochlud. „Die Sets
    sind ja auch wichtig“ (10.10.2026). Jetzt reichen die freien
    Rebrickable-Daten.

    **Nur ergänzen, nichts überschreiben.** Wer die `Sets.xml` geladen hat,
    hat BrickLinks Namen und Kategorien; die bleiben. Das Thema kommt als
    `rb:<Thema>` in `category_id`, das liest `_kategorie_oberthema`.

    Nur Sets mit Teilen: Bücher, Schlüsselanhänger und Kleidung führt
    Rebrickable als Sets mit null Teilen, BrickLink gar nicht als Sets.
    """
    jetzt = int(time.time())
    with core.db() as conn:
        da = {r["item_no"] for r in conn.execute(
            "SELECT item_no FROM katalog_index WHERE item_type = 'set'")}
        neu = [r for r in conn.execute(
            "SELECT nr, name, jahr, thema FROM set_daten WHERE teile > 0"
            " AND name != ''") if r["nr"] not in da]
        conn.executemany(
            "INSERT OR IGNORE INTO katalog_index (item_no, item_type, name,"
            " such, woerter, img_url, category_id, jahr, updated_at)"
            " VALUES (?, 'set', ?, ?, ?, ?, ?, ?, ?)",
            [(r["nr"], r["name"], _wortanfaenge(r["name"])[0],
              core.suchwoerter(r["name"]),
              _katalog_bildadresse("set", r["nr"]),
              "rb:" + r["thema"] if r["thema"] else "",
              r["jahr"] or 0, jetzt) for r in neu])
    if neu:
        _themen_cache.clear()
        print("[nupplo] Sets in den Katalog: %d neu" % len(neu), flush=True)
    return len(neu)


def _monat(wert, jahr_reicht: bool = False) -> str:
    """„JJJJ-MM“ oder leer – was sonst in der Datei stünde, kommt nicht in
    die Oberfläche. Beim EOL reicht ein Jahr: Angekündigt wird oft nur
    „Ende 2028“."""
    s = str(wert or "").strip()
    muster = r"(19[4-9]\d|20\d\d)" + ("(-(0[1-9]|1[0-2]))?" if jahr_reicht
                                       else "-(0[1-9]|1[0-2])")
    return s if re.fullmatch(muster, s) else ""


def _euro(wert):
    """UVP in Euro, oder None. Ein Text oder ein Unsinnsbetrag bleibt
    draußen."""
    try:
        v = round(float(wert), 2)
    except (TypeError, ValueError):
        return None
    return v if 0 < v < 100000 else None


def _json_liste(text) -> list:
    try:
        wert = json.loads(text or "[]")
    except ValueError:
        return []
    return wert if isinstance(wert, list) else []


def _setbilder(wert) -> list:
    """Brickmerges Bilddateien aus der Setdatei, höchstens zwölf.

    Dort stehen nur Dateinamen in `brickmerge.BILDORDNER` (rund 49.000
    Bilder; mit Adresse wäre die Datei 2 MB größer). Ein Name mit
    Schrägstrich oder sonst etwas Seltsamem bleibt draußen – die Adresse
    wird hier zusammengesetzt, und sie darf nirgendwo anders hinzeigen.
    """
    if not isinstance(wert, list):
        return []
    aus = []
    for name in wert:
        if (isinstance(name, str) and re.fullmatch(r"[\w.\-]{1,120}", name)
                and ".." not in name and name not in aus):
            aus.append(name)
    return aus[:12]


def _setdaten(nr: str):
    """Die Zeile zu einer Setnummer. BrickLink und Rebrickable schreiben
    beide `7190-1`; selbst eingetippt steht oft nur `7190` da."""
    with core.db() as conn:
        for kandidat in (nr, nr + "-1") if "-" not in nr else (nr,):
            row = conn.execute("SELECT * FROM set_daten WHERE nr = ?",
                               (kandidat,)).fetchone()
            if row:
                return row
    return None


def _setname_de(nr: str) -> str:
    with core.db() as conn:
        for kandidat in (nr, nr + "-1") if "-" not in nr else (nr,):
            row = conn.execute("SELECT name FROM set_namen WHERE nr = ? AND"
                               " sprache = 'de'", (kandidat,)).fetchone()
            if row and row["name"].strip():
                return row["name"].strip()
    return ""


def _namen_de_anhaengen(eintraege: list) -> list:
    """Deutsche Setnamen für die Anzeige anhängen (`name_de`).

    Nur zum Anzeigen: Der gespeicherte Name bleibt, wie er ist – sonst
    änderte sich still, was in der Sammlung steht, und die Sicherung
    trüge plötzlich andere Namen (10.10.2026: „in der
    Sammlungsübersicht stehen noch die englischen Namen“).
    """
    nrs = {e.get("item_id") for e in eintraege
           if (e.get("item_type") or "") == "set" and e.get("item_id")}
    if not nrs:
        return eintraege
    namen = {}
    with core.db() as conn:
        liste = sorted(nrs)
        for i in range(0, len(liste), 500):
            teil = liste[i:i + 500]
            for r in conn.execute(
                    "SELECT nr, name FROM set_namen WHERE sprache = 'de' AND nr IN"
                    " (%s)" % ",".join("?" * len(teil)), teil):
                if (r["name"] or "").strip():
                    namen[r["nr"]] = r["name"].strip()
    for e in eintraege:
        if (e.get("item_type") or "") == "set" and e.get("item_id") in namen:
            e["name_de"] = namen[e["item_id"]]
    return eintraege


@app.get("/api/setdaten/{nr}")
def setdaten_eines(nr: str, user: dict = Depends(current_user)):
    """Teile, Thema, Jahr und Figurenzahl für den Set-Steckbrief.

    Keine Zeile ist kein Fehler, nur „weiß ich nicht“: eigene Sets, eine
    Instanz ohne die Datei. Der Steckbrief zeigt dann einfach nichts dazu.
    """
    row = _setdaten(nr)
    if not row:
        return {"nr": nr, "bekannt": False, "name_de": _setname_de(nr)}
    try:
        figuren = json.loads(row["figuren"] or "[]")
    except ValueError:
        figuren = []
    return {"nr": row["nr"], "bekannt": True, "name": row["name"],
            "jahr": row["jahr"], "teile": row["teile"],
            "thema": row["thema"], "unterthema": row["unterthema"],
            "figuren": sum(int(n) for _, n in figuren),
            # Über den Katalogdienst, wo bekannt. `eol` ist „JJJJ-MM“ oder
            # nur „JJJJ“, in der Zukunft das angekündigte Ende;
            # `eol_geschaetzt` heißt „≈“.
            "erschienen": row["erschienen"], "eol": row["eol"],
            "eol_geschaetzt": bool(row["eol_geschaetzt"]),
            "uvp_eur": row["uvp_eur"],
            # Brickmerges Setbilder, ganze Adressen (seit 3.9.12 aus der
            # Setdatei; das erste ist die Schachtel). Geholt werden sie wie
            # alle Katalogbilder vom eigenen Server.
            "bilder": [brickmerge.BILDORDNER + b
                       for b in _setbilder(_json_liste(row["bilder"]))],
            # Der deutsche Name aus `set_namen`, sonst leer – die Oberfläche
            # bleibt dann beim englischen. Die Suche fand „Supersternzerstörer“
            # schon, der Steckbrief zeigte trotzdem „Executor Super Star
            # Destroyer“ (10.10.2026).
            "name_de": _setname_de(row["nr"])}


@app.get("/api/brickmerge/{nr}")
def brickmerge_eines(nr: str, user: dict = Depends(current_user)):
    """Brickmerges Angebotspreis für den Steckbrief – nur mit Zustimmung.

    **Erscheinung, EOL, UVP und Bilder kommen seit 3.9.12 aus der
    Setdatei** des Katalogdienstes, der Brickmerge im Takt abfragt („wobei
    ich gedacht hätte, die setdaten ziehen wir uns selber und diese werden
    im katalog hinterlegt“, 10.10.2026). Was bleibt, ist der Preis:
    Der ändert sich stündlich, und er ist ein Schalter je Benutzer. Ohne
    Zustimmung geht nichts nach draußen; die Antwort trägt dann nur die
    Adresse.
    """
    url = brickmerge.link(nr)
    if not brickmerge.nummer(nr):
        raise HTTPException(404, "Kein Set")
    if core.get_user_setting(user["id"], "brickmerge_preise") != "1":
        return {"url": url}
    d = brickmerge.abrufen(nr)
    aus = {"url": d.get("url") or url}
    if d.get("ab_eur"):
        aus["ab_eur"] = d["ab_eur"]
    return aus


def _sets_anreichern(eintraege: list) -> list:
    """Set-Treffer mit Jahr und Teilezahl aus der Setdatei versehen.

    „Supersternzerstörer“ fand 75457-1 und 75356-1, und LEGO nennt beide
    „Supersternzerstörer Executor“ – ohne Jahr sahen die Treffer gleich aus
    (11.10.2026). `sub` wird zu „2026 · 6.130 Teile“.
    """
    nrs = [e["item_id"] for e in eintraege
           if (e.get("item_type") or "") == "set" and e.get("item_id")]
    if not nrs:
        return eintraege
    daten = {}
    with core.db() as conn:
        for i in range(0, len(nrs), 500):
            teil = nrs[i:i + 500]
            try:
                for r in conn.execute(
                        "SELECT nr, jahr, teile FROM set_daten WHERE nr IN (%s)"
                        % ",".join("?" * len(teil)), teil):
                    daten[r["nr"]] = (r["jahr"], r["teile"])
            except sqlite3.Error:
                return eintraege     # ohne Setdatei bleibt es, wie es war
    for e in eintraege:
        jahr, teile = daten.get(e.get("item_id"), (None, None))
        try:
            jahr = int(jahr or e.get("year") or 0)
        except (TypeError, ValueError):
            jahr = 0
        teile_n = int(teile) if str(teile or "").isdigit() else 0
        if (e.get("item_type") or "") != "set" or not (jahr or teile_n):
            continue
        teile_txt = ("{:,}".format(teile_n).replace(",", ".") + " Teile"
                     if teile_n else "")
        e["year"] = jahr
        e["sub"] = " · ".join(x for x in (str(jahr) if jahr else "", teile_txt) if x)
    return eintraege


def _setnamen_suchen(begriff: str, hoechstens: int = 20) -> list:
    """Sets über ihren Namen in anderen Sprachen finden.

    **Wortteile zählen, ab sechs Buchstaben.** Deutsche Setnamen kleben
    zusammen: „Sternzerstörer" steckt in „Supersternzerstörer Executor",
    beginnt dort aber kein Wort. Bei kurzen Wörtern bleibt es beim
    Wortanfang, sonst fände „turm" auch jeden „Sturm".
    """
    woerter = _such_woerter(begriff)
    if not woerter:
        return []
    bedingungen, werte = [], []
    for w in woerter:
        bedingungen.append("(woerter LIKE ? OR nr LIKE ?)")
        werte += [("%" if len(w) >= 6 else "% ") + w + "%", w + "%"]
    with core.db() as conn:
        rows = conn.execute(
            "SELECT nr, sprache, name FROM set_namen WHERE "
            + " AND ".join(bedingungen) + " ORDER BY nr DESC LIMIT ?",
            werte + [hoechstens * 3]).fetchall()
    treffer, gesehen = [], set()
    for row in rows:
        if row["nr"] in gesehen:
            continue                 # dasselbe Set in zwei Sprachen
        gesehen.add(row["nr"])
        treffer.append({
            "item_id": row["nr"], "item_type": "set", "name": row["name"],
            "img_url": "https://cdn.rebrickable.com/media/sets/%s.jpg"
                       % row["nr"],
            "sub": "", "year": 0,
            "bricklink_url": ("https://www.bricklink.com/v2/catalog/"
                              "catalogitem.page?S=" + row["nr"])})
        if len(treffer) >= hoechstens:
            break
    return treffer


def _katalog_namen(grenze: int | None = None) -> dict:
    """Die Namen nachschlagen – über den **eigenen** BrickLink-Zugang.

    Der veröffentlichte Abzug enthält sie nicht, und das ist der Punkt: So
    geht nichts von BrickLink an Dritte. Jede Installation holt sie selbst –
    und ohne BrickLink-Zugang tut eine Installation ohnehin nichts.

    Gedrosselt und in Häppchen. Beim ersten Mal sind es rund 19.000 Abrufe,
    verteilt über ein paar Tage: Dasselbe Kontingent trägt die Preise, und
    die braucht man täglich. Wie viele je Lauf, rechnet
    `katalog_namen_je_lauf()` aus dem aus, was die Preise übriglassen. Bis
    ein Name da ist, steht in der Suche die Nummer – **gefunden** wird die
    Figur trotzdem, denn dafür sorgt die Beschreibung, und die ist längst
    da.
    """
    if grenze is None:
        grenze = katalog_namen_je_lauf()
    if core.get_setting("katalog_aus") == "1":
        return {"getan": 0, "grund": "abgeschaltet"}
    if not integrations.bricklink_enabled():
        return {"getan": 0, "grund": "kein BrickLink-Zugang"}
    if _namen_lauf["aktiv"]:
        return {"getan": 0, "grund": "läuft bereits"}
    _namen_lauf.update({"aktiv": True, "getan": 0, "stop": False,
                        "fehler": ""})
    try:
        with core.db() as conn:
            rows = conn.execute(
                "SELECT item_no FROM katalog_index WHERE name = '' "
                "AND merkmale NOT IN ('', '–') LIMIT ?",
                (max(1, int(grenze)),)).fetchall()
        for r in rows:
            if _namen_lauf["stop"]:
                break
            try:
                d = integrations.bricklink_item("minifig", r["item_no"])
            except requests.HTTPError as e:
                code = e.response.status_code if e.response is not None else 0
                if code == 404:
                    # Die Nummer gibt es nicht mehr. Einen Strich setzen,
                    # sonst greift jeder Lauf wieder nach derselben Zeile.
                    with core.db() as conn:
                        conn.execute("UPDATE katalog_index SET name = '–' "
                                     "WHERE item_no = ?", (r["item_no"],))
                    continue
                # 401 oder 429 gelten für alle folgenden mit – der Zugang
                # ist derselbe. Weiterzulaufen machte beides schlimmer.
                _namen_lauf["fehler"] = "BrickLink antwortet mit %d" % code
                break
            except Exception as e:
                _namen_lauf["fehler"] = fehlertext(e)
                break
            name = ((d or {}).get("name") or "").strip()
            if name:
                with core.db() as conn:
                    conn.execute(
                        # Mit neuer Zeit, damit gekoppelte Geräte den Namen
                        # beim nächsten Abgleich bekommen. Bis 3.8.1 holte
                        # das der nächtliche Abzug nach, weil er jede Zeile
                        # neu stempelte; seit er Unverändertes in Ruhe lässt,
                        # käme der Name sonst nie an. Der Strich bei 404
                        # oben bekommt bewusst keine – er ist kein Name.
                        "UPDATE katalog_index SET name = ?, such = ?, woerter = ?, "
                        "jahr = ?, category_id = ?, updated_at = ?"
                        " WHERE item_no = ?",
                        (name, _wortanfaenge(name)[0], core.suchwoerter(name),
                         (d.get("year_released") or 0),
                         str(d.get("category_id") or ""), int(time.time()),
                         r["item_no"]))
                _namen_lauf["getan"] += 1
            time.sleep(KATALOG_NAMEN_TAKT)
    finally:
        _namen_lauf["aktiv"] = False
    return {"getan": _namen_lauf["getan"], "fehler": _namen_lauf["fehler"]}


def _apply_new_number(old_id: str, new_id: str) -> int:
    """Neue BrickLink-Nummer überall eintragen. Gibt geänderte Zeilen zurück."""
    changed = 0
    with core.db() as conn:
        # **Steht die neue Nummer schon da, wird zusammengeführt.** Ein
        # blindes UPDATE stieß an `UNIQUE (item_id, item_type, condition)`
        # und endete mit 500 (Gesamttest 26.09.2026) – genau dann, wenn man
        # die neue Nummer schon gescannt hatte, also im häufigsten Fall.
        for alt in conn.execute(
                "SELECT id, item_type, condition, quantity FROM collection "
                "WHERE item_id = ?", (old_id,)).fetchall():
            ziel = conn.execute(
                "SELECT id FROM collection WHERE item_id = ? AND "
                "item_type = ? AND condition = ?",
                (new_id, alt["item_type"], alt["condition"])).fetchone()
            if not ziel:
                continue
            conn.execute("UPDATE collection SET quantity = quantity + ? "
                         "WHERE id = ?", (alt["quantity"], ziel["id"]))
            conn.execute("UPDATE purchases SET entry_id = ? WHERE entry_id = ?",
                         (ziel["id"], alt["id"]))
            conn.execute("DELETE FROM collection WHERE id = ?", (alt["id"],))
            _kaufsumme_nachziehen(conn, ziel["id"])
            changed += 1
        conn.execute(
            "DELETE FROM wanted WHERE item_id = ? AND EXISTS (SELECT 1 FROM "
            "wanted w WHERE w.item_id = ? AND w.item_type = wanted.item_type)",
            (old_id, new_id))
        for table in PRICE_TABLES:
            cur = conn.execute(
                f"UPDATE {table} SET item_id = ?, price_updated_at = NULL "
                "WHERE item_id = ?", (new_id, old_id))
            changed += cur.rowcount
        # Set-Verknüpfungen ziehen mit, sonst zeigt „👥 3/4" ins Leere
        conn.execute("UPDATE set_contents SET fig_no = ? WHERE fig_no = ?",
                     (new_id, old_id))
        conn.execute("UPDATE set_contents SET set_no = ? WHERE set_no = ?",
                     (new_id, old_id))
        conn.execute("UPDATE price_history SET item_id = ? WHERE item_id = ?",
                     (new_id, old_id))
        # Die Fotos hängen am Artikel, nicht an der Zeile – sie fehlten hier
        # und blieben unter der alten Nummer unsichtbar liegen (30.12.2026).
        conn.execute("UPDATE OR IGNORE item_photos SET item_id = ? "
                     "WHERE item_id = ?", (new_id, old_id))
        conn.execute("DELETE FROM item_photos WHERE item_id = ?", (old_id,))
    return changed


def _nummer_mitnehmen(conn, item_type: str, alt: str, neu: str) -> int:
    """Was am Artikel hängt statt an der Zeile – Fotos, Preisverlauf,
    Set-Verknüpfungen –, zur neuen Nummer mitnehmen (3.9.49).

    **Anlass, 30.12.2026:** Die Apps stellen gespeicherte Rebrickable-
    Nummern (fig-…) auf die BrickLink-Nummer um und schicken die Zeile mit
    derselben UUID. Die Zeile kam an, ihre Fotos blieben unter fig-… und
    waren in keiner Galerie mehr zu sehen.

    Nur wenn die alte Nummer nirgends mehr geführt wird: Steht dieselbe
    Figur noch woanders unter fig-…, gehören die Fotos auch dorthin.
    Ein Foto, das unter der neuen Nummer schon hängt, fällt weg – die
    Datei bleibt, sie gehört ja der neuen Zeile. Gibt die Zahl der
    umgehängten Fotos zurück."""
    if not alt or not neu or alt == neu:
        return 0
    for tabelle in PRICE_TABLES:
        if conn.execute(f"SELECT 1 FROM {tabelle} WHERE item_id = ? AND "
                        "item_type = ? LIMIT 1", (alt, item_type)).fetchone():
            return 0
    n = conn.execute("UPDATE OR IGNORE item_photos SET item_id = ? WHERE "
                     "item_type = ? AND item_id = ?", (neu, item_type, alt)).rowcount
    conn.execute("DELETE FROM item_photos WHERE item_type = ? AND item_id = ?",
                 (item_type, alt))
    conn.execute("UPDATE price_history SET item_id = ? WHERE item_id = ? "
                 "AND item_type = ?", (neu, alt, item_type))
    conn.execute("UPDATE set_contents SET fig_no = ? WHERE fig_no = ?", (neu, alt))
    return n


# ------------------------------------------------- Dieselbe Nummer, zweimal
#
# Auf der Packung steht `21306`, BrickLink führt dasselbe Set als `21306-1`.
# Wer eines von Hand erfasst und das andere scannt, hat zwei Zeilen für ein
# Set – und die Sammlung zählt es doppelt. Zusammenführen kann die App das
# nicht von sich aus: Ob jemand wirklich zwei besitzt oder nur zweimal
# erfasst hat, weiß nur er selbst.

def _bricklink_nummer(item_id: str, item_type: str, name: str = "") -> tuple:
    """Nummer und Namen auf den BrickLink-Stand bringen.

    Auf der Packung steht `21306`, im Katalog heißt dasselbe Set `21306-1`.
    Wer von Hand erfasst, tippt die Zahl von der Packung – und hat danach
    eine Zeile, die zu keiner gescannten passt. Deshalb wird die Endung hier
    ergänzt, bevor irgendetwas gespeichert wird.

    Sind die BrickLink-Schlüssel hinterlegt, wird zusätzlich nachgefragt:
    Dann gilt der Name aus dem Katalog. Er ist der, unter dem alle anderen
    dasselbe Set führen – „Yellow Submarine" statt „gelbes U-Boot vom
    Flohmarkt". Ohne Schlüssel bleibt der eingetippte Name stehen.

    Gibt der Katalog nichts her (falsche Nummer, Dienst weg), bleibt alles
    wie eingetippt: Eine Erfassung soll nicht daran scheitern.
    """
    nummer = (item_id or "").strip()
    if item_type != "set" or not re.fullmatch(r"\d{2,8}", nummer):
        return nummer, name
    nummer = f"{nummer}-1"
    if not integrations.bricklink_enabled():
        return nummer, name
    try:
        d = integrations.bricklink_item("set", nummer)
    except Exception:
        return nummer, name          # Nummer ergänzt, Rest wie eingetippt
    return d.get("item_id") or nummer, d.get("name") or name


def _nummer_kern(item_id: str) -> str:
    """Nummer ohne die BrickLink-Endung. `21306-1` und `21306` werden gleich.

    Nur die Endung `-<Ziffern>` fällt weg. Figurennummern wie `sw0312`
    bleiben unangetastet, und `fig-001234` (Rebrickable) ebenfalls – dort
    steht die Ziffernfolge nicht am Ende einer Variante, sondern *ist* die
    Nummer.
    """
    kern = (item_id or "").strip().lower()
    if kern.startswith(("fig-", "manuell-", "custom-")):
        return kern
    return re.sub(r"-\d+$", "", kern)


def _dubletten_suchen(conn) -> list:
    """Paare finden, die sich nur in der Endung unterscheiden."""
    rows = conn.execute(
        "SELECT id, item_id, item_type, name, quantity, condition "
        "FROM collection ORDER BY id").fetchall()
    nach_kern = {}
    for r in rows:
        schluessel = (r["item_type"], _nummer_kern(r["item_id"]))
        nach_kern.setdefault(schluessel, []).append(r)
    paare = []
    for (typ, kern), gruppe in nach_kern.items():
        if len(gruppe) < 2:
            continue
        # Die Zeile mit der BrickLink-Endung ist die belastbarere: Sie hat
        # Preise, Set-Inhalte und passt zum Katalog.
        mit = [g for g in gruppe if re.search(r"-\d+$", g["item_id"] or "")]
        ohne = [g for g in gruppe if g not in mit]
        if not mit or not ohne:
            continue          # zwei echte Varianten – da mischt sich niemand ein
        paare.append({"behalten": mit[0], "aufgeben": ohne[0], "typ": typ})
    return paare


def dubletten_pruefen() -> int:
    """Hinweise für gefundene Paare hinterlegen. Gibt die Zahl zurück."""
    with core.db() as conn:
        paare = _dubletten_suchen(conn)
    for p in paare:
        a, b = p["behalten"], p["aufgeben"]
        _notify("dublette",
              "Dasselbe Set zweimal erfasst?",
              f"\u201e{b['name']}\u201c ist als {b['item_id']} und als "
              f"{a['item_id']} in der Sammlung \u2013 bei BrickLink ist das "
              f"dieselbe Nummer, die Endung geh\u00f6rt dort dazu.",
              item_type=p["typ"], item_id=b["item_id"], new_item_id=a["item_id"])
    return len(paare)


class DubletteBody(BaseModel):
    modus: str = Field(pattern="^(zusammen|ersetzen)$")


@app.post("/api/notifications/{note_id}/merge")
def dublette_zusammenfuehren(note_id: int, body: DubletteBody,
                             user: dict = Depends(pflege_user)):
    """Zwei Zeilen zu einer machen.

    `zusammen` addiert die Stückzahlen – für den Fall, dass wirklich zwei
    Exemplare da sind. `ersetzen` behält die Stückzahl der bleibenden Zeile,
    wenn dasselbe Set schlicht zweimal erfasst wurde.
    """
    with core.db() as conn:
        note = conn.execute("SELECT * FROM notifications WHERE id = ?",
                            (note_id,)).fetchone()
        if not note or note["kind"] != "dublette":
            raise HTTPException(404, "Hinweis nicht gefunden")
        alt = conn.execute(
            "SELECT * FROM collection WHERE item_id = ? AND item_type = ?",
            (note["item_id"], note["item_type"])).fetchall()
        neu = conn.execute(
            "SELECT * FROM collection WHERE item_id = ? AND item_type = ?",
            (note["new_item_id"], note["item_type"])).fetchall()
        if not alt or not neu:
            conn.execute("UPDATE notifications SET dismissed_at = ? WHERE id = ?",
                         (int(time.time()), note_id))
            raise HTTPException(400, "Einer der beiden Einträge gibt es nicht "
                                     "mehr – der Hinweis ist erledigt.")
        menge = 0
        for a in alt:
            # Zielzeile mit passendem Zustand suchen, sonst die erste
            ziel = next((n for n in neu if n["condition"] == a["condition"]), neu[0])
            if body.modus == "zusammen":
                conn.execute("UPDATE collection SET quantity = quantity + ? "
                             "WHERE id = ?", (a["quantity"], ziel["id"]))
                conn.execute("UPDATE purchases SET entry_id = ? "
                             "WHERE entry_id = ?", (ziel["id"], a["id"]))
                menge += a["quantity"]
            else:
                # Beim Ersetzen zählt nur, was die bleibende Zeile hat – das
                # Kaufbuch der aufgegebenen stünde sonst für einen Kasten
                # zweimal drin. Erst löschen, dann die Zeile: umgekehrt wären
                # die Posten schon umgezogen.
                conn.execute("DELETE FROM purchases WHERE entry_id = ?",
                             (a["id"],))
            conn.execute("DELETE FROM collection WHERE id = ?", (a["id"],))
            _kaufsumme_nachziehen(conn, ziel["id"])
        # Der Katalogname gilt. Die bleibende Zeile trägt ihn schon – hier
        # steht es trotzdem ausdrücklich, damit ein späterer Umbau der
        # Auswahl ihn nicht versehentlich mitnimmt.
        conn.execute("UPDATE collection SET name = COALESCE(NULLIF(name, ''), ?) "
                     "WHERE id = ?", (alt[0]["name"], neu[0]["id"]))
        conn.execute("UPDATE notifications SET dismissed_at = ? WHERE id = ?",
                     (int(time.time()), note_id))
    return {"ok": True, "modus": body.modus, "uebernommen": menge}


@app.get("/api/notifications")
def list_notifications(user: dict = Depends(current_user)):
    dubletten_pruefen()
    with core.db() as conn:
        rows = conn.execute(
            "SELECT * FROM notifications WHERE dismissed_at IS NULL "
            "ORDER BY created_at DESC LIMIT 20").fetchall()
    items = [dict(r) for r in rows]
    if not user["is_admin"]:
        items = [i for i in items if i["kind"] not in ADMIN_NOTES]
    return {"items": items}


@app.delete("/api/notifications/{note_id}")
def dismiss_notification(note_id: int, user: dict = Depends(current_user)):
    with core.db() as conn:
        row = conn.execute("SELECT kind FROM notifications WHERE id = ?",
                           (note_id,)).fetchone()
        # Wer einen Hinweis gar nicht sieht (Fehlermeldungen sind für Admins),
        # darf ihn auch nicht wegklicken – die Nummern sind fortlaufend.
        if not row or (row["kind"] in ADMIN_NOTES and not user["is_admin"]):
            raise HTTPException(404, "Hinweis nicht gefunden")
        conn.execute("UPDATE notifications SET dismissed_at = ? WHERE id = ?",
                     (int(time.time()), note_id))
    return {"ok": True}


@app.post("/api/notifications/{note_id}/apply")
def apply_notification(note_id: int, user: dict = Depends(pflege_user)):
    """Die im Hinweis genannte neue Nummer übernehmen."""
    with core.db() as conn:
        row = conn.execute("SELECT * FROM notifications WHERE id = ?",
                           (note_id,)).fetchone()
    if not row:
        raise HTTPException(404, "Hinweis nicht gefunden")
    if not row["new_item_id"]:
        raise HTTPException(400, "Zu diesem Hinweis ist keine neue Nummer "
                                 "bekannt")
    changed = _apply_new_number(row["item_id"], row["new_item_id"])
    with core.db() as conn:
        conn.execute("UPDATE notifications SET dismissed_at = ? WHERE id = ?",
                     (int(time.time()), note_id))
    return {"ok": True, "changed": changed, "new_item_id": row["new_item_id"]}


# Preise, die nicht mehr zur Einstellung passen – nach Gebiet *oder*
# Währung. Beides steckt in derselben Bedingung, damit „umrechnen" nach einem
# Wechsel der Währung genauso greift wie nach einem Wechsel des Gebiets. Alte
# Bestände haben keine Währung gespeichert; die galten immer als Euro.
_STALE = ("item_id NOT LIKE 'fig-%' AND item_id NOT LIKE 'manuell-%' "
          "AND item_id NOT LIKE 'custom-%' AND price_updated_at IS NOT NULL "
          "AND (COALESCE(price_region, '') != ? "
          "OR COALESCE(price_currency, 'EUR') != ?)")


def _prices_pending(conn, region: str, waehrung: str = None) -> int:
    """Wie viele Sammlungs-Artikel haben noch Preise aus einem anderen Gebiet
    oder in einer anderen Währung?"""
    waehrung = integrations.currency() if waehrung is None else waehrung
    return conn.execute(
        f"SELECT COUNT(*) AS c FROM collection WHERE {_STALE}",
        (region, waehrung)).fetchone()["c"]


# Artikel, die zwar abgefragt wurden, aber weder für neu noch für gebraucht
# einen Preis haben. Meist, weil im gewählten Gebiet nichts verkauft wurde –
# genau diese profitieren vom Rückfall Europa → weltweit.
# `price_updated_at IS NOT NULL` stand hier bis 2.18.0 mit drin – gedacht als
# „schon einmal versucht, nichts gefunden". Damit blieben aber ausgerechnet
# die Artikel außen vor, die **noch nie** versucht wurden: Ein CSV-Import legt
# sie ohne Preisstand an, und „Preislose erneut abrufen" fand sie nie. Sie
# standen für immer ohne Preis da.
_NO_PRICE = ("item_id NOT LIKE 'fig-%' AND item_id NOT LIKE 'manuell-%' AND item_id NOT LIKE 'custom-%' "
             "AND COALESCE(price_new, 0) = 0 AND COALESCE(price_used, 0) = 0")


def _prices_missing(conn, before: int = None) -> int:
    """Sammlungs-Artikel ganz ohne Preis. `before` grenzt auf die ein, die
    im laufenden Durchgang noch nicht neu versucht wurden."""
    sql = f"SELECT COUNT(*) AS c FROM collection WHERE {_NO_PRICE}"
    args: tuple = ()
    if before is not None:
        sql += " AND COALESCE(price_updated_at, 0) < ?"
        args = (before,)
    return conn.execute(sql, args).fetchone()["c"]


@app.get("/api/settings/price_region")
def get_price_region(user: dict = Depends(current_user)):
    """Gebiet, Währung, Auswahllisten und offener Nachrechen-Bedarf."""
    region = integrations.price_region()
    waehrung = integrations.currency()
    with core.db() as conn:
        pending = _prices_pending(conn, region, waehrung)
        missing = _prices_missing(conn)
    return {"region": region,
            "currency": waehrung,
            "options": [{"value": k, "label": v}
                        for k, v in integrations.PRICE_REGIONS.items()],
            "currencies": [{"value": k, "label": v}
                           for k, v in integrations.CURRENCIES.items()],
            "suggested": integrations.LAND_WAEHRUNG,
            "pending": pending,
            "missing": missing,
            "can_fetch": integrations.preise_moeglich()}


class PreisabrufBody(BaseModel):
    stunden: int = Field(ge=1, le=PREISABRUF_MAX)


@app.get("/api/settings/preisquelle")
def get_preisquelle(user: dict = Depends(current_user)):
    """Woher die Preise kommen und wie viel vom Hub schon da ist.

    Seit 3.9.17 ohne Wahl: Mit eigenem BrickLink-Schlüssel immer BrickLink,
    ohne immer der Hub (siehe `hubpreise.py`).
    """
    return {"quelle": "hub" if hubpreise.an() else "bricklink",
            "bricklink": integrations.bricklink_enabled(),
            "abruf_stunden": preisabruf_stunden(),
            "frisch_stunden": hubpreise.FRISCH_STUNDEN,
            **hubpreise.status()}


@app.post("/api/settings/preisabruf")
def set_preisabruf(body: PreisabrufBody, user: dict = Depends(admin_user)):
    """Mit eigenem Schlüssel: alle wie viele Stunden neu geholt wird.

    „wenn jemand seinen eigenen Bricklink-Key eingibt, sollte er selbst
    entscheiden können wie oft der die Preise abruft“ (15.10.2026).
    Vorgabe 24 Stunden. Wer viel hat und oft holt, stößt an den Stapel
    (`PRICE_STAPEL_MAX`) – der schützt das Kontingent.
    """
    core.set_setting("preisabruf_stunden", str(body.stunden))
    return {"ok": True, **get_preisquelle(user)}


class GeraetLimitBody(BaseModel):
    n: int = Field(ge=integrations.GERAET_LIMIT_MIN, le=integrations.GERAET_LIMIT_MAX)


@app.get("/api/preisabruf")
def preisabruf_stand(user: dict = Depends(current_user)):
    """Statuszeile für Nupplo für Windows: wie viele Preise aktuell sind,
    wie viele Abrufe heute, wann zuletzt – und das Tageslimit des Geräts
    (siehe `integrations.kontingent_stand`)."""
    if not desktop.an():
        raise HTTPException(404, "Nicht gefunden")
    grenze = int(time.time()) - _auffrischen_nach_s()
    aktuell = gesamt = 0
    with core.db() as conn:
        for table in PRICE_TABLES:
            bedingung = ("item_id NOT LIKE 'fig-%' AND item_id NOT LIKE 'manuell-%' "
                         "AND item_id NOT LIKE 'custom-%'")
            gesamt += conn.execute(f"SELECT COUNT(*) FROM {table} WHERE {bedingung}").fetchone()[0]
            aktuell += conn.execute(f"SELECT COUNT(*) FROM {table} WHERE {bedingung} "
                                    "AND COALESCE(price_updated_at, 0) >= ?", (grenze,)).fetchone()[0]
    return {"aktuell": aktuell, "gesamt": gesamt,
            "eigener_schluessel": integrations.bricklink_enabled() and not hubpreise.an(),
            **integrations.kontingent_stand()}


@app.post("/api/preisabruf/limit")
def preisabruf_limit(body: GeraetLimitBody, user: dict = Depends(admin_user)):
    """Höchstens so viele BrickLink-Abrufe am Tag auf diesem Gerät."""
    if not desktop.an():
        raise HTTPException(404, "Nicht gefunden")
    core.set_setting("bl_geraet_limit", str(body.n))
    return preisabruf_stand(user)


@app.post("/api/settings/preisquelle/laden")
def preisquelle_laden(user: dict = Depends(admin_user)):
    """Abzug von Hand neu holen (höchstens einmal am Tag je Gebiet)."""
    if not hubpreise.an():
        raise HTTPException(400, "Preisquelle ist nicht der Hub")
    try:
        erg = hubpreise.laden_kette(integrations.price_region(), erzwingen=True)
    except requests.RequestException:
        raise HTTPException(502, "Hub nicht erreichbar")
    return {"ok": True, "geladen": erg, **get_preisquelle(user)}


class PriceRegionBody(BaseModel):
    region: str = Field(default="", max_length=20)
    currency: str | None = Field(default=None, max_length=3)


@app.post("/api/settings/price_region")
def set_price_region(body: PriceRegionBody, user: dict = Depends(admin_user)):
    if body.region not in integrations.PRICE_REGIONS:
        raise HTTPException(400, "Unbekanntes Preisgebiet")
    if body.currency is not None and body.currency not in integrations.CURRENCIES:
        raise HTTPException(400, "Unbekannte Währung")
    core.set_setting("price_region", body.region)
    if body.currency is not None:
        core.set_setting("currency", body.currency)
    if hubpreise.an():
        # Der Abzug gilt je Gebiet – das neue gleich holen.
        try:
            hubpreise.laden_kette(body.region)
        except Exception as e:
            print(f"[nupplo] Hub-Preise fürs neue Gebiet übersprungen: {e}",
                  flush=True)
    waehrung = integrations.currency()
    with core.db() as conn:
        pending = _prices_pending(conn, body.region, waehrung)
    return {"ok": True, "region": body.region, "currency": waehrung,
            "pending": pending}


@app.post("/api/prices/refresh_region")
def refresh_prices_region(limit: int = 20, user: dict = Depends(admin_user)):
    """Preise schrittweise auf das eingestellte Gebiet umrechnen.

    Läuft in Häppchen: Jeder Artikel kostet zwei BrickLink-Abrufe (neu und
    gebraucht), und BrickLink hat ein Tageskontingent. Die Antwort sagt, wie
    viele noch offen sind – die App ruft so lange nach, wie es sinnvoll ist.
    """
    if not integrations.preise_moeglich():
        raise HTTPException(501, "BrickLink-API nicht konfiguriert")
    limit = max(1, min(limit, 50))
    region = integrations.price_region()
    waehrung = integrations.currency()
    with core.db() as conn:
        rows = conn.execute(
            f"SELECT * FROM collection WHERE {_STALE} "
            "ORDER BY price_updated_at LIMIT ?",
            (region, waehrung, limit)).fetchall()
    done, failed = 0, []
    for r in rows:
        try:
            _fetch_and_store_prices(dict(r), "collection")
            done += 1
        except Exception as e:
            failed.append({"item_id": r["item_id"], "error": fehlertext(e, 120)})
            # Trotzdem als bearbeitet markieren, sonst hängt der Lauf ewig an
            # derselben Nummer (z. B. wenn BrickLink sie nicht kennt).
            with core.db() as conn:
                conn.execute("UPDATE collection SET price_region = ?, "
                             "price_currency = ? WHERE id = ?",
                             (region, waehrung, r["id"]))
    with core.db() as conn:
        pending = _prices_pending(conn, region, waehrung)
    return {"ok": True, "updated": done, "remaining": pending, "failed": failed}


@app.post("/api/prices/refresh_missing")
def refresh_prices_missing(limit: int = 20, user: dict = Depends(admin_user)):
    """Preislose Artikel erneut abrufen – jetzt mit dem Rückfall Europa → weltweit.

    Jeder Artikel wird pro Durchgang nur einmal versucht: `price_updated_at`
    wird bei jedem Versuch hochgesetzt (auch ohne Treffer), und gezählt werden
    nur die, deren Stand älter ist als der Beginn dieses Durchgangs. So dreht
    sich der Lauf nicht endlos an Artikeln, die wirklich nirgends verkauft
    wurden.
    """
    if not integrations.preise_moeglich():
        raise HTTPException(501, "BrickLink-API nicht konfiguriert")
    limit = max(1, min(limit, 50))
    started = int(time.time())
    with core.db() as conn:
        rows = conn.execute(
            f"SELECT * FROM collection WHERE {_NO_PRICE} "
            "AND COALESCE(price_updated_at, 0) < ? "
            "ORDER BY COALESCE(price_updated_at, 0) LIMIT ?",
            (started, limit)).fetchall()
    done, filled, failed = 0, 0, []
    for r in rows:
        try:
            res = _fetch_and_store_prices(dict(r), "collection")
            done += 1
            if (res.get("new") and res["new"].get("avg")) or \
               (res.get("used") and res["used"].get("avg")):
                filled += 1
        except Exception as e:
            failed.append({"item_id": r["item_id"], "error": fehlertext(e, 120)})
            # Versuch vermerken, sonst bleibt der Artikel im nächsten Häppchen
            # sofort wieder ganz vorn (z. B. wenn BrickLink die Nummer nicht kennt).
            with core.db() as conn:
                conn.execute(
                    "UPDATE collection SET price_updated_at = ? WHERE id = ?",
                    (started, r["id"]))
    with core.db() as conn:
        remaining = _prices_missing(conn, before=started)
    return {"ok": True, "updated": done, "filled": filled,
            "remaining": remaining, "failed": failed}


def _update_flag_path() -> str:
    """Markierungsdatei im geteilten Datenverzeichnis (Host sieht sie auch)."""
    return os.path.join(os.path.dirname(core.DB_PATH), "update-requested.json")


# Der Helfer auf dem Server hinterlässt bei jedem Lauf ein Lebenszeichen.
# Ist es frisch, läuft er – nur dann bietet die App das Update an.
HELPER_MAX_AGE = 300


def _helper_seen_at() -> int | None:
    path = os.path.join(os.path.dirname(core.DB_PATH), "update-watch-alive")
    try:
        return int(os.path.getmtime(path))
    except OSError:
        return None


def _read_update_flag() -> dict | None:
    try:
        with open(_update_flag_path(), "r") as f:
            data = json.load(f)
        if not isinstance(data, dict):
            return None
        return data
    except (OSError, ValueError):
        return None


class UpdateRequestBody(BaseModel):
    # Karenzzeit, damit laufende Eingaben abgeschlossen werden können
    delay: int = Field(default=60, ge=0, le=3600)


@app.post("/api/update/request")
def request_update(body: UpdateRequestBody, user: dict = Depends(admin_user)):
    """Update anfordern. Ausgeführt wird es vom Helfer auf dem Server.

    Die App selbst rührt Docker nicht an – sie legt nur eine Markierung im
    Datenverzeichnis ab. `execute_after` sorgt dafür, dass die Karenzzeit
    auch dann eingehalten wird, wenn der Browser zwischendurch zugeht.
    """
    seen = _helper_seen_at()
    if not (seen and int(time.time()) - seen < HELPER_MAX_AGE):
        # Ohne Helfer würde die App auf ein Update warten, das nie kommt.
        raise HTTPException(409, "Der Update-Helfer läuft nicht auf dem "
                                 "Server. Ohne ihn bliebe die App hängen – "
                                 "siehe README (update-watch.sh als Aufgabe "
                                 "einrichten).")
    # Vor der Markierung: update.sh sichert die Datenbankdatei von außen,
    # die eines älteren Stands nur `brickfolio.db` ohne `-wal`.
    core.wal_zusammenfuehren()
    now = int(time.time())
    data = {"requested_at": now, "execute_after": now + body.delay,
            "by": user["name"], "version": core.APP_VERSION}
    try:
        with open(_update_flag_path(), "w") as f:
            json.dump(data, f)
    except OSError as e:
        raise HTTPException(500, f"Markierung nicht schreibbar: {scrub(str(e))}")
    return {"ok": True, **data}


@app.post("/api/update/cancel")
def cancel_update(user: dict = Depends(admin_user)):
    try:
        os.remove(_update_flag_path())
    except FileNotFoundError:
        pass
    except OSError as e:
        raise HTTPException(500, f"Markierung nicht löschbar: {scrub(str(e))}")
    return {"ok": True}


@app.get("/api/laufzeit")
def laufzeit():
    """Version und Startzeitpunkt – **ohne Anmeldung.**

    Die Wache im Browser erkennt einen Neustart daran, dass sich
    `started_at` ändert. Hing das an `/update/status`, und ging während des
    Updates die Anmeldung verloren, erfuhr die Seite nie, dass der Server
    zurück ist: Die Sperre „Update wird installiert" blieb stehen, bis
    jemand von Hand neu lud (nachgebaut am 29.08.2026).

    Geheim ist hier nichts. Die Version steht ohnehin in jeder ausgelieferten
    Seite als `?v=` an den Dateien; der Startzeitpunkt sagt nur, wann der
    Container hochkam. Alles Weitere – Countdown, Helfer, wer es angefordert
    hat – bleibt hinter der Anmeldung.
    """
    return {"version": core.APP_VERSION, "started_at": _STARTED_AT}


@app.get("/api/update/status")
def update_status(user: dict = Depends(current_user)):
    """Läuft gleich ein Update? Wird von allen Browsern kurz abgefragt."""
    seen = _helper_seen_at()
    base = {"version": core.APP_VERSION, "started_at": _STARTED_AT,
            "helper_seen_at": seen,
            "helper_active": bool(seen
                                  and int(time.time()) - seen < HELPER_MAX_AGE)}
    flag = _read_update_flag()
    if not flag:
        return {"pending": False, **base}
    left = int(flag.get("execute_after", 0)) - int(time.time())
    return {"pending": True,
            "seconds_left": max(0, left),
            "execute_after": flag.get("execute_after"),
            "by": flag.get("by", ""),
            **base}


@app.get("/favicon.ico")
def favicon():
    """Das Symbol im Browser-Reiter – aus demselben Erzeuger wie /icon/….

    Bis 2.79.2 lag hier eine feste Datei aus dem Repo, und die trug einen festen Vornamen.
    Damit stand auf **jeder** Instanz dieser Name im Reiter, obwohl das
    App-Symbol längst den eigenen zeigte: Am 20.09.2026 lieferte eine
    Instanz unter `/icon/192.png` ihr eigenes Namenssymbol und unter
    `/favicon.ico` dieselbe Datei wie das Repo, Prüfsumme gleich.

    Fällt der Erzeuger aus (kein Pillow), bleibt die mitgelieferte Datei –
    sie ist seit 2.80.0 namenlos.
    """
    from fastapi.responses import FileResponse
    wer = _owner_name().upper()[:12]
    schluessel = (wer, "ico")
    if schluessel not in _icon_cache:
        try:
            gebaut = _ico_bauen(wer)
        except Exception:
            return FileResponse(
                os.path.join(FRONTEND_DIR, "icons", "favicon.ico"),
                media_type="image/x-icon")
        _icon_cache.clear()          # Name geändert: alte Größen sind hinfällig
        _icon_cache[schluessel] = gebaut
    return Response(_icon_cache[schluessel], media_type="image/x-icon",
                    headers={"Cache-Control": "public, max-age=3600"})


def _offer_percent() -> int:
    try:
        val = int(core.get_setting("offer_percent") or 60)
        return val if 1 <= val <= 100 else 60
    except (TypeError, ValueError):
        return 60


class JedipediaBody(BaseModel):
    an: bool


@app.post("/api/settings/jedipedia")
def set_jedipedia(body: JedipediaBody, user: dict = Depends(current_user)):
    """Verweis auf die Jedipedia bei Star-Wars-Figuren – je Benutzer.

    Ausgeschaltet voreingestellt: Es ist ein Verweis nach draußen, und
    solche gehören nicht ungefragt in eine Anwendung, die sonst
    vollständig im eigenen Netz läuft.
    """
    core.set_user_setting(user["id"], "jedipedia", "1" if body.an else "0")
    return {"ok": True, "an": body.an}


class BauanleitungBody(BaseModel):
    wo: Literal["aus", "browser", "handy", "beide"]


@app.post("/api/settings/bauanleitung")
def set_bauanleitung(body: BauanleitungBody, user: dict = Depends(current_user)):
    """Verweis auf LEGOs Bauanleitungen bei Sets – je Benutzer, und wo:
    nur in der Browseransicht, nur in der Handyansicht oder in beiden
    (08.10.2026 gewünscht). Ausgeschaltet voreingestellt, wie jeder Verweis
    nach draußen."""
    core.set_user_setting(user["id"], "bauanleitung", body.wo)
    return {"ok": True, "wo": body.wo}


class AngebotspreiseBody(BaseModel):
    an: bool


@app.post("/api/settings/angebotspreise")
def set_angebotspreise(body: AngebotspreiseBody,
                       user: dict = Depends(current_user)):
    """Angebotspreise zusätzlich anzeigen – je Benutzer.

    **Ausgeschaltet voreingestellt.** Die gewohnte Ansicht bleibt, wie sie
    ist; wer die zweite Zahl will, schaltet sie dazu. Sie kostet außerdem
    zusätzliche BrickLink-Abrufe, und das soll niemand ungefragt zahlen.
    """
    core.set_user_setting(user["id"], "angebotspreise",
                          "1" if body.an else "0")
    return {"ok": True, "an": body.an}


@app.post("/api/settings/brickmerge_preise")
def set_brickmerge_preise(body: AngebotspreiseBody,
                          user: dict = Depends(current_user)):
    """Brickmerges Angebotspreis im Steckbrief zeigen – je Benutzer.

    „die angebotspreise von brickmerge sollten, genauso wie die ab-Preise
    von Bricklink optional sein“ (10.10.2026). Also wie dort:
    ausgeschaltet voreingestellt, gleich daneben in den Einstellungen.
    """
    core.set_user_setting(user["id"], "brickmerge_preise",
                          "1" if body.an else "0")
    return {"ok": True, "an": body.an}


@app.post("/api/settings/brickmerge_bilder")
def set_brickmerge_bilder(body: AngebotspreiseBody,
                          user: dict = Depends(current_user)):
    """Brickmerges Setbilder im Steckbrief zeigen – je Benutzer.

    „Die Bilder bitte nicht mit ziehen, diese sollen von dort aus geöffnet
    werden. Aber auch abschaltbar bitte.“ (10.10.2026). Wie der
    Angebotspreis gleich darüber: ausgeschaltet voreingestellt. Eingeschaltet
    lädt der Browser die Bilder direkt bei brickmerge.de.
    """
    core.set_user_setting(user["id"], "brickmerge_bilder",
                          "1" if body.an else "0")
    return {"ok": True, "an": body.an}


class SchonendBody(BaseModel):
    schonend: bool


@app.post("/api/settings/schonend")
def set_schonend(body: SchonendBody, user: dict = Depends(current_user)):
    """Den schonenden Bildmodus für **diesen Benutzer** merken.

    Er lag bis 2.47.1 allein im `localStorage` – und der gehört zur
    Adresse, nicht zum Gerät. Er war eingeschaltet, und trotzdem
    stürzte der Renderer ab: Die abgestürzte Sitzung lief über
    `http://192.168.1.20:8300`, die eingeschaltete über HTTPS. Zwei
    Adressen, zwei Speicher, und niemand sieht es (25.08.2026).

    Für eine Einstellung, die Abstürze verhindern soll, ist das der
    schlechteste denkbare Ort. Serverseitig folgt sie dem Benutzer über
    beide Wege.
    """
    core.set_user_setting(user["id"], "schonend", "1" if body.schonend else "0")
    return {"ok": True, "schonend": body.schonend}


def _schonend(user: dict):
    """Was der Server über den schonenden Modus dieses Benutzers weiß.

    `None` heißt „nie gesetzt" – dann behält die Oberfläche, was in ihrem
    `localStorage` steht, statt eine Wahl zu überschreiben, die nur noch
    nicht hier angekommen ist.
    """
    w = core.get_user_setting(user["id"], "schonend")
    return None if w is None else w == "1"


@app.get("/api/config")
def config(user: dict = Depends(current_user)):
    return {"bricklink_prices": integrations.preise_moeglich(),
            "bricklink_lookup": integrations.bricklink_enabled(),
            "catalog_search": _katalogsuche_moeglich(),
            "schonend": _schonend(user),
            "jedipedia": core.get_user_setting(user["id"],
                                              "jedipedia") == "1",
            # Angebote („ab“) gibt es nur mit eigenem Schlüssel.
            "angebotspreise": core.get_user_setting(
                user["id"], "angebotspreise") == "1"
            and integrations.bricklink_enabled(),
            "brickmerge_preise": core.get_user_setting(
                user["id"], "brickmerge_preise") == "1",
            "brickmerge_bilder": core.get_user_setting(
                user["id"], "brickmerge_bilder") == "1",
            # aus | browser | handy | beide – „handy" gilt für die schmale
            # Ansicht und für andere Oberflächen auf dem Telefon.
            "bauanleitung": core.get_user_setting(
                user["id"], "bauanleitung") or "aus",
            "offer_percent": _offer_percent(),
            "owner_name": _owner_name(),
            "betreiber_kontakt": core.get_setting("betreiber_kontakt") or "",
            "currency": integrations.currency(),
            "price_region": integrations.price_region(),
            "ki_suche": integrations.ollama_enabled(),
            # **Übersetzt wird immer.** Das mitgelieferte Wörterbuch
            # braucht kein Modell; `ki_suche` sagt nur noch, ob zusätzlich
            # eins bereitsteht. Die Oberfläche hing ihren ganzen
            # Übersetzungsweg an `ki_suche` – ohne Ollama fragte sie gar
            # nicht erst nach, und das Wörterbuch kam nie zum Zug.
            "such_uebersetzung": True,
            "hub_connected": hub.enabled(),
            "cmf_teilen": cmf.teilen_an(),
            # Woher die Preise kommen: Die Oberfläche erklärt Angebotspreise
            # und Preis-Protokoll je nach Quelle anders.
            "preisquelle": "hub" if hubpreise.an() else "bricklink",
            "preisabruf_stunden": preisabruf_stunden()}


class BetreiberKontaktBody(BaseModel):
    kontakt: str = Field(default="", max_length=200)


@app.post("/api/settings/betreiber_kontakt")
def set_betreiber_kontakt(body: BetreiberKontaktBody,
                          user: dict = Depends(admin_user)):
    """Kontaktadresse des Betreibers dieser Instanz.

    BrickLinks API-Bedingungen verlangen eine sichtbar hinterlegte
    Kontaktadresse in der Anwendung („a prominently displayed email address
    on Your Application for third parties to contact You").

    **Gemeint ist die des Betreibers, nicht die des Projekts.** Die
    API-Zugangsdaten registriert jede Instanz selbst; damit ist auch jeder
    Betreiber selbst der „Developer" im Sinne dieser Bedingungen. Eine feste
    Projektadresse hier einzutragen wäre also nicht nur nutzlos, sondern
    falsch.

    Leer ist ein gültiger Zustand: Wer ohne BrickLink-Zugang arbeitet,
    braucht die Angabe nicht.
    """
    core.set_setting("betreiber_kontakt", body.kontakt.strip())
    return {"ok": True, "kontakt": body.kontakt.strip()}


class OfferPercentBody(BaseModel):
    percent: int = Field(ge=1, le=100)


@app.post("/api/settings/offer_percent")
def set_offer_percent(body: OfferPercentBody,
                      user: dict = Depends(dealer_user)):
    core.set_setting("offer_percent", str(body.percent))
    return {"ok": True, "percent": body.percent}


@app.get("/api/lookup/{item_type}/{item_no}")
def bricklink_lookup(item_type: str, item_no: str, frisch: bool = False,
                     user: dict = Depends(current_user)):
    # Der eigene Katalog antwortet zuerst: Figuren aus dem Abzug, Sets aus
    # der Setdatei. Ohne eigenen BrickLink-Zugang kam hier bis 2.x ein 501,
    # und der Live-Scanner bekam zu einer längst bekannten Nummer keinen
    # Namen. Mit Zugang fragte die SE bis 3.9.21 trotzdem zuerst BrickLink
    # live – iPhone und Mac fragen seit 17.10.2026 in jedem Fall zuerst den
    # Katalog (Sven: „dass die Daten auch so gezogen werden wie es
    # eingestellt wurde“), und alle Apps sollen sich gleich verhalten.
    # BrickLink bleibt Rückfall für Nummern, die der Katalog nicht kennt.
    # `frisch` kommt nur vom ↻ am Bild: Dort will jemand ausdrücklich das
    # Bild von BrickLink, und der Katalog hätte nur dasselbe alte geliefert.
    mit_bl = integrations.bricklink_enabled()
    if not (frisch and mit_bl):
        treffer = _lookup_katalog(item_type, item_no.strip())
        # Ohne Bild hilft der Katalogtreffer dem ↻ nicht – dann BrickLink.
        if treffer and (treffer["img_url"] or not mit_bl):
            return treffer
    if not mit_bl:
        # Gefragt wurde der eigene Katalog, nicht BrickLink – also auch so sagen.
        raise HTTPException(404, "Diese Nummer ist im Katalog nicht bekannt.")

    def hole(nr: str) -> tuple:
        """(Treffer, Fehler) – „kennt BrickLink nicht" ist beides nicht.

        `requests.HTTPError` ist eine Unterklasse von `RequestException`.
        Ohne eigenen Zweig davor landete ein schlichtes 404 im Ast
        „BrickLink nicht erreichbar" – am ↻ neben dem Bild stand deshalb
        **Fehler 502**, wo in Wahrheit nur die Nummer nicht passte.
        """
        try:
            return integrations.bricklink_item(item_type, nr), None
        except LookupError:
            return None, None
        except requests.HTTPError as e:
            code = e.response.status_code if e.response is not None else 0
            if code == 404:
                return None, None
            return None, HTTPException(502, f"BrickLink-Fehler ({code})")
        except requests.Timeout:
            return None, HTTPException(504, "BrickLink antwortet nicht")
        except requests.RequestException:
            return None, HTTPException(502, "BrickLink nicht erreichbar")
        except ValueError as e:
            return None, HTTPException(400, str(e))

    nummer = item_no.strip()
    treffer, fehler = hole(nummer)
    if fehler:
        raise fehler
    if treffer:
        return treffer
    # Bedruckte Teile heißen bei BrickLink anders (`2586pr0028` → `2586ps1`).
    # Dieselbe Übersetzung wie beim Preis – sonst holt das ↻ nie ein Bild.
    ersatz = _bl_nummer(item_type, nummer)
    if ersatz and ersatz != nummer:
        treffer, fehler = hole(ersatz)
        if fehler:
            raise fehler
        if treffer:
            return treffer
    raise HTTPException(404, _unbekannt_meldung(nummer, katalog=True))


_TYPEN = ("minifig", "set", "part")


def _andere_typen(q: str, item_type: str, je_typ: int = 5) -> list:
    """Treffer unter den **anderen** Typen, aus den eigenen Daten.

    Wer „Supersternzerstörer“ tippt und Minifigur ausgewählt lässt (die
    Vorgabe), fand nichts – das Set kam erst nach dem Umstellen auf „Set“
    (10.10.2026). Rebrickable wird dafür nicht gefragt: Das hier
    läuft nur, wenn der gewählte Typ leer blieb, und soll nichts kosten.
    """
    aus = []
    for t in _TYPEN:
        if t == item_type:
            continue
        try:
            if t == "set":
                treffer = _setnamen_suchen(q, je_typ) + _katalog_suchen(
                    q, je_typ, "set", genug=je_typ)
            elif t == "part":
                # Nur über die Nummer: Die Teilesuche ist breit (Farben,
                # Wortteile) und lieferte zu „Supersternzerstörer“ einen
                # bedruckten Stein – als Beifang unter dem Set störte das.
                treffer = []
            else:
                treffer = _katalog_suchen(q, je_typ, "minifig", genug=je_typ)
        except Exception as e:
            print(f"[nupplo] Suche unter {t} übersprungen: {e}", flush=True)
            treffer = []
        exakt = _nummer_treffer(q, t)
        if exakt:
            treffer = [exakt] + treffer
        gesehen = set()
        for x in treffer:
            if x.get("item_id") in gesehen:
                continue
            gesehen.add(x.get("item_id"))
            aus.append(dict(x, item_type=x.get("item_type") or t))
            if len(gesehen) >= je_typ:
                break
    return _sets_anreichern(aus)


_NUMMER_MUSTER = re.compile(r"^[a-z]{0,8}\d+[a-z0-9]*(?:-\d+)?$", re.I)


def _nummer_treffer(q: str, item_type: str) -> dict | None:
    """Sieht die Eingabe wie eine Katalognummer aus (sw1422, 75192,
    75192-1, 3626px34) und steht sie im eigenen Katalog, als Suchtreffer."""
    nummer = q.strip()
    if not _NUMMER_MUSTER.match(nummer):
        return None
    t = _lookup_katalog(item_type, nummer)
    if not t and nummer != nummer.lower():
        t = _lookup_katalog(item_type, nummer.lower())
    if not t:
        return None
    return {"item_id": t["item_id"], "item_type": t["item_type"],
            "name": t["name"], "img_url": t["img_url"],
            "sub": t["sub"], "year": t["year"],
            "bricklink_url": t["bricklink_url"]}


def _lookup_katalog(item_type: str, nummer: str) -> dict | None:
    """Eine Nummer im eigenen Katalog nachschlagen – in derselben Form wie
    der BrickLink-Abruf, mit `quelle: "katalog"`. Sets auch ohne „-1“."""
    if not nummer:
        return None
    namen = [nummer]
    if item_type == "set" and "-" not in nummer:
        namen.append(f"{nummer}-1")
    marken = ",".join("?" * len(namen))
    with core.db() as conn:
        row = conn.execute(
            f"SELECT item_no, name, img_url, category_id, jahr FROM katalog_index "
            f"WHERE item_type = ? AND item_no IN ({marken}) "
            "ORDER BY item_no = ? DESC LIMIT 1",
            [item_type, *namen, nummer]).fetchone()
    if not row:
        return None
    no = row["item_no"]
    kuerzel = {"minifig": "M", "set": "S", "part": "P"}.get(item_type, "M")
    try:
        jahr = int(row["jahr"] or 0)
    except (TypeError, ValueError):
        jahr = 0
    kat = row["category_id"]
    return {
        "item_id": no,
        "item_type": item_type,
        "name": row["name"] or no,
        "img_url": row["img_url"] or "",
        "alternate_no": "",
        # „rb:Star Wars“ ist ein Thema aus der Setdatei, keine BrickLink-ID.
        "category_id": int(kat) if str(kat or "").isdigit() else None,
        "year": jahr,
        "sub": str(jahr) if jahr else "",
        "bricklink_url": ("https://www.bricklink.com/v2/catalog/catalogitem.page?"
                          f"{kuerzel}={requests.utils.quote(no)}"),
        "quelle": "katalog",
    }


def _katalogsuche_moeglich() -> bool:
    """Kann diese Instanz überhaupt im Katalog suchen?

    Bis 2.45.0 hing das allein an Rebrickable – und die Oberfläche zeigte
    „Katalogsuche ist nicht eingerichtet", **bevor** sie den Server fragte.
    Auf einer Instanz lagen dabei 19.158 Figuren im eigenen Abzug, und die
    Suche blieb trotzdem stumm (24.08.2026).

    Ein eigener Abzug mit Inhalt reicht für Figuren völlig; Rebrickable
    braucht es erst für Sets, Teile und ganz neue Figuren.
    """
    if integrations.rebrickable_enabled():
        return True
    with core.db() as conn:
        # Die Setnamen zählen mit: Wer „Polizeistatio" tippt und nichts
        # trifft, hat „nichts gefunden", nicht „nicht eingerichtet".
        return bool(conn.execute(
            "SELECT 1 FROM katalog_index UNION ALL"
            " SELECT 1 FROM set_namen LIMIT 1").fetchone()) or \
            _figurteile_da()


def _figurteile_da() -> bool:
    """Auch die Teile der Figuren machen eine Suche möglich (Einzelteile)."""
    try:
        with core.db() as conn:
            return bool(conn.execute(
                "SELECT 1 FROM figurteile_teil LIMIT 1").fetchone())
    except Exception:
        return False                  # Tabelle gibt es noch nicht


@app.get("/api/search")
def catalog_search(q: str = "", item_type: str = "minifig", page: int = 1,
                   user: dict = Depends(current_user)):
    """Im Katalog suchen – **zuerst im eigenen Abzug**, dann bei Rebrickable.

    Der eigene wurde hier lange gar nicht befragt: Die Funktion stieg mit
    einem 501 aus, wenn kein Rebrickable-Schlüssel hinterlegt war. Auf
    einer Instanz lagen dabei 19.158 Figuren mit Namen und Beschreibung –
    und jede Suche im manuellen Erfassen blieb stumm (24.08.2026).

    Die neue Reihenfolge ist auch für alle anderen besser: Der eigene Abzug
    antwortet ohne Netz, ohne Wartezeit und ohne fremdes Kontingent, und er
    kennt die **beschreibenden** BrickLink-Namen – `R-3PO Protocol Droid`
    statt bloß `R-3PO`. Rebrickable ergänzt, was er nicht hat (Sets, Teile,
    ganz neue Figuren).
    """
    q = q.strip()
    if len(q) < 3:
        return {"items": [], "count": 0, "page": 1, "has_more": False}
    page = max(1, min(page, 200))

    # Der eigene Abzug kennt kein Blättern – er trägt deshalb nur zur
    # ersten Seite bei. Auf Seite zwei geht es bei Rebrickable weiter.
    #
    # **Bei Figuren gibt er alles heraus, was er hat** (bis SUGGEST_MAX),
    # weil er dort seit 2.86.3 allein antwortet und es keine zweite Seite
    # mehr gibt. Die Schwelle für den Farb-Rückfall bleibt davon unberührt
    # bei 20 – siehe `_katalog_suchen`.
    grenze = SUGGEST_MAX if item_type == "minifig" else 20
    eigene = (_katalog_suchen(q, grenze, item_type, genug=20)
              if page == 1 else [])
    if item_type == "set" and page == 1:
        # Sets kennt der eigene Abzug nicht – aber ihre Namen auf Deutsch
        # (und weiteren Sprachen), wie LEGO sie druckt. Getroffen wird mit
        # dem Getippten selbst, ohne Übersetzung.
        eigene = _setnamen_suchen(q) + eigene
    if item_type == "part" and page == 1:
        # Die Teile der Figuren, mit Farbe und BrickLinks beschreibendem
        # Namen – Rebrickable kennt Teile nur farblos und englisch
        # („weißer Stormtrooper-Helm" fand dort nichts, 10.10.2026).
        try:
            eigene = figurteile.suchen(q) + eigene
        except Exception as e:
            print(f"[nupplo] Teilesuche übersprungen: {e}", flush=True)

    # **Eine getippte Nummer ist ein exakter Treffer und steht oben.** Die
    # Suche vergleicht Namen und Farben, keine Nummern – „sw1422“ fand im
    # manuellen Erfassen nichts, obwohl die Figur im Abzug stand
    # (10.10.2026). Erst nach Setnamen und Teilen, sonst stünde dasselbe
    # Set unter deutschem und englischem Namen zweimal da.
    if page == 1:
        exakt = _nummer_treffer(q, item_type)
        if exakt:
            treffer_da = next((e for e in eigene
                               if e.get("item_id") == exakt["item_id"]), None)
            eigene = [treffer_da or exakt] + [
                e for e in eigene if e.get("item_id") != exakt["item_id"]]
    if page == 1 and item_type == "set":
        _sets_anreichern(eigene)

    if not integrations.rebrickable_enabled():
        if eigene or _katalogsuche_moeglich():
            # **Kein 501, wenn gesucht werden konnte.** „roter droide" findet
            # im englischen Abzug nichts – das ist „nichts gefunden", nicht
            # „nicht eingerichtet". Der Unterschied ist der zwischen einem
            # Hinweis, der stimmt, und einem, der in die Irre führt
            # (gemeldet am 24.08.2026).
            antwort = {"items": eigene[:SUGGEST_MAX], "count": len(eigene),
                       "page": 1, "has_more": False,
                       "eigene_leer": not eigene}
            if not eigene and page == 1:
                antwort["andere"] = _andere_typen(q, item_type)
            return antwort
        raise HTTPException(501, "Katalogsuche nicht konfiguriert "
                                 "(REBRICKABLE_KEY in docker-compose setzen)")
    # **Bei Figuren fragt Rebrickable nur, wenn der eigene Abzug leer
    # blieb.** Beide Quellen kennen dieselben Figuren, aber unter
    # verschiedenen Nummern: `dis080` hier, `fig-012635` dort. Die
    # Entdoppelung vergleicht Nummer plus Typ und kann das nicht fangen –
    # und über die Namen ginge es auch nicht, die sind nur
    # gleichbedeutend („Qui-Gon Jinn (Yellow Head)" gegen „Qui-Gon Jinn,
    # Yellow Skin"). Eine Brücke gibt es nicht: Rebrickable liefert für
    # Figuren **keine** BrickLink-Nummer, weder in der Suche noch im
    # Einzelabruf (geprüft am 22.09.2026; für Teile dagegen schon).
    #
    # Also stand jede Figur zweimal in der Liste, und die zweite Hälfte war
    # die schlechtere: ohne Preis, ohne Set-Zugehörigkeit, ohne
    # BrickLink-Nummer – also ohne alles, woran hier die Bewertung hängt.
    if item_type == "minifig" and eigene:
        return {"items": eigene[:SUGGEST_MAX], "count": len(eigene),
                "page": 1, "has_more": False, "eigene_leer": False}
    try:
        fremd = integrations.search_catalog(q, item_type, page=page)
        if not eigene:
            # **Der eigene Abzug war leer.** Das ist für die Oberfläche
            # wichtig: Sie startet die KI-Übersetzung nur, wenn *gar nichts*
            # gefunden wurde – und Rebrickable rät unscharf. „ritter"
            # lieferte von dort `Miss Fritter`, und weil das ein Ergebnis
            # ist, wurde `Knight` nie gesucht (28.08.2026).
            fremd["eigene_leer"] = True
            if not fremd.get("items") and page == 1:
                fremd["andere"] = _andere_typen(q, item_type)
            return fremd
        # Der eigene zuerst, Rebrickable dahinter – und nichts doppelt.
        gesehen = {(e["item_id"], e["item_type"]) for e in eigene}
        zusatz = [i for i in fremd.get("items", [])
                  if (i.get("item_id"), i.get("item_type")) not in gesehen]
        return {"eigene_leer": False,
                "items": (eigene + zusatz)[:SUGGEST_MAX],
                "count": len(eigene) + fremd.get("count", 0),
                "page": page, "has_more": fremd.get("has_more", False)}
    except (requests.RequestException, ValueError) as e:
        # **Ein Ausfall bei Rebrickable wirft den eigenen Abzug nicht weg.**
        # Vorher endete die Suche hier mit einem Fehler, obwohl die Antwort
        # längst dalag.
        if eigene:
            return {"items": eigene[:SUGGEST_MAX], "count": len(eigene),
                    "page": 1, "has_more": False,
                    "eigene_leer": not eigene}
        if isinstance(e, ValueError):
            raise HTTPException(400, str(e))
        if isinstance(e, requests.Timeout):
            raise HTTPException(504, "Rebrickable antwortet nicht")
        if isinstance(e, requests.HTTPError):
            code = e.response.status_code if e.response is not None else "?"
            raise HTTPException(502, "Rebrickable-Key ungültig oder abgelaufen"
                                if code in (401, 403)
                                else f"Rebrickable-Fehler ({code})")
        raise HTTPException(502, "Rebrickable nicht erreichbar")


# ---------------------------------------------------------------- Benutzer (Admin)

@app.get("/api/users")
def list_users(user: dict = Depends(admin_user)):
    with core.db() as conn:
        rows = conn.execute(
            "SELECT id, username, is_admin, is_dealer FROM users "
            "ORDER BY username"
        ).fetchall()
    return [dict(r) for r in rows]


@app.post("/api/users")
def create_user(body: UserBody, user: dict = Depends(admin_user)):
    name = _benutzername(body.username)
    with core.db() as conn:
        exists = conn.execute(
            "SELECT 1 FROM users WHERE username = ?", (name,)).fetchone()
        if exists:
            raise HTTPException(409, "Benutzername ist schon vergeben")
        conn.execute(
            "INSERT INTO users (username, password_hash, is_admin, created_at) "
            "VALUES (?, ?, ?, ?)",
            (name, core.hash_password(body.password),
             int(body.is_admin), int(time.time())),
        )
    return {"ok": True}


@app.delete("/api/users/{user_id}")
def delete_user(user_id: int, user: dict = Depends(admin_user)):
    if user_id == user["id"]:
        raise HTTPException(400, "Du kannst dich nicht selbst löschen")
    with core.db() as conn:
        # Was der Sammlung gehört, bleibt der Sammlung – nur der Name des
        # Einstellers fällt weg. Sonst nähme das Löschen eines Benutzers
        # Stücke, Wünsche und Listen mit, die alle gemeinsam pflegen.
        if not conn.execute("SELECT 1 FROM users WHERE id = ?",
                            (user_id,)).fetchone():
            raise HTTPException(404, "Benutzer nicht gefunden")
        # `item_photos` fehlte hier: Hatte er ein Foto angehängt, scheiterte
        # das Löschen am Fremdschlüssel mit 500 (Gesamttest 26.09.2026).
        for tabelle, spalte in (("collection", "added_by"),
                                ("wanted", "added_by"),
                                ("shopping_lists", "created_by"),
                                ("shopping_items", "done_by"),
                                ("item_photos", "added_by")):
            conn.execute(f"UPDATE {tabelle} SET {spalte} = NULL "
                         f"WHERE {spalte} = ?", (user_id,))
        # Die Push-Anmeldung gehört dagegen nur ihm und geht mit – sonst
        # bekäme sein Gerät weiter Meldungen dieser Instanz.
        conn.execute("DELETE FROM push_subs WHERE user_id = ?", (user_id,))
        # Ebenso seine gekoppelten Geräte und offenen Kopplungscodes – sonst
        # kamen sie über den externen Zugriff weiter bis zur Anmeldeseite
        # (Sicherheitsprüfung 06.10.2026).
        geraete = [z["schluessel"] for z in conn.execute(
            "SELECT schluessel FROM connect_geraete WHERE user_id = ?", (user_id,))]
        conn.execute("DELETE FROM connect_geraete WHERE user_id = ?", (user_id,))
        conn.execute("DELETE FROM connect_codes WHERE user_id = ?", (user_id,))
        # Seine eigenen Einstellungen (Sprache, Design …) ebenso – sonst erbte
        # sie ein später angelegter Benutzer mit derselben Nummer.
        conn.execute("DELETE FROM benutzer_einstellungen WHERE user_id = ?",
                     (user_id,))
        conn.execute("DELETE FROM users WHERE id = ?", (user_id,))
    import connect
    for schluessel in geraete:
        connect.verbinder.entkoppelt(schluessel)
    return {"ok": True}


class PasswordBody(BaseModel):
    password: str = Field(min_length=8, max_length=200)


class OwnPasswordBody(BaseModel):
    current_password: str = Field(min_length=1, max_length=200)
    new_password: str = Field(min_length=8, max_length=200)


class UsernameBody(BaseModel):
    username: str = Field(min_length=2, max_length=60)


@app.post("/api/me/username")
def change_own_username(body: UsernameBody,
                        user: dict = Depends(current_user)):
    name = _benutzername(body.username)
    with core.db() as conn:
        row = conn.execute("SELECT id FROM users WHERE username = ?",
                           (name,)).fetchone()
        if row and row["id"] != user["id"]:
            raise HTTPException(409, "Dieser Benutzername ist schon vergeben")
        conn.execute("UPDATE users SET username = ? WHERE id = ?",
                     (name, user["id"]))
        urow = conn.execute("SELECT * FROM users WHERE id = ?",
                            (user["id"],)).fetchone()
    token = core.create_token(urow["id"], urow["username"], urow["is_admin"])
    return {"ok": True, "token": token, "username": urow["username"],
            "is_admin": bool(urow["is_admin"])}


@app.post("/api/me/password")
def change_own_password(body: OwnPasswordBody,
                        user: dict = Depends(current_user)):
    with core.db() as conn:
        row = conn.execute("SELECT password_hash FROM users WHERE id = ?",
                           (user["id"],)).fetchone()
        if not row or not core.verify_password(body.current_password,
                                               row["password_hash"]):
            raise HTTPException(403, "Das aktuelle Passwort ist falsch")
        conn.execute("UPDATE users SET password_hash = ? WHERE id = ?",
                     (core.hash_password(body.new_password), user["id"]))
    core.sitzungen_beenden(user["id"])
    # Wer gerade das Passwort geändert hat, soll nicht selbst rausfliegen –
    # er bekommt eine frische Sitzung mit dem neuen Stand.
    return {"ok": True,
            "token": core.create_token(user["id"], user["name"],
                                       user["is_admin"])}


class DealerBody(BaseModel):
    is_dealer: bool


@app.post("/api/users/{user_id}/dealer")
def set_dealer(user_id: int, body: DealerBody,
               user: dict = Depends(admin_user)):
    with core.db() as conn:
        cur = conn.execute("UPDATE users SET is_dealer = ? WHERE id = ?",
                           (int(body.is_dealer), user_id))
        if cur.rowcount == 0:
            raise HTTPException(404, "Benutzer nicht gefunden")
    return {"ok": True, "is_dealer": body.is_dealer}


class AdminBody(BaseModel):
    is_admin: bool


@app.post("/api/users/{user_id}/admin")
def set_admin(user_id: int, body: AdminBody, user: dict = Depends(admin_user)):
    """Admin-Rechte vergeben oder entziehen. Der letzte Admin bleibt Admin,
    sonst könnte sich niemand mehr um die Instanz kümmern."""
    with core.db() as conn:
        row = conn.execute("SELECT id, is_admin FROM users WHERE id = ?",
                           (user_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Benutzer nicht gefunden")
        if row["is_admin"] and not body.is_admin:
            admins = conn.execute(
                "SELECT COUNT(*) FROM users WHERE is_admin = 1").fetchone()[0]
            if admins <= 1:
                raise HTTPException(
                    400, "Das ist der einzige Admin – die Rechte lassen sich "
                         "nicht entziehen. Zuerst jemand anderen zum Admin machen.")
        conn.execute("UPDATE users SET is_admin = ? WHERE id = ?",
                     (int(body.is_admin), user_id))
    return {"ok": True, "is_admin": body.is_admin}


@app.post("/api/users/{user_id}/password")
def reset_user_password(user_id: int, body: PasswordBody,
                        user: dict = Depends(admin_user)):
    with core.db() as conn:
        cur = conn.execute("UPDATE users SET password_hash = ? WHERE id = ?",
                           (core.hash_password(body.password), user_id))
        if cur.rowcount == 0:
            raise HTTPException(404, "Benutzer nicht gefunden")
    # Setzt ein Admin ein Passwort zurück, weil ein Gerät weg ist, muss die
    # alte Sitzung enden – sonst war das Zurücksetzen wirkungslos.
    core.sitzungen_beenden(user_id)
    return {"ok": True}


def _set_bound_map(conn) -> dict:
    """Wie viele Exemplare je Figuren-Zeile stecken in eigenen Sets?

    Ergebnis: {collection.id: gebundene_Menge}. Grundlage ist der
    Set-Inhalt (set_contents) mal der Anzahl der besessenen Sets.
    Zuerst werden zustandsgleiche Figuren-Zeilen gebunden.
    """
    sets = conn.execute(
        "SELECT item_id, quantity, condition FROM collection "
        "WHERE item_type = 'set'").fetchall()
    if not sets:
        return {}
    contents: dict = {}
    for r in conn.execute("SELECT set_no, fig_no, qty FROM set_contents"):
        contents.setdefault(r["set_no"], []).append(
            (r["fig_no"], r["qty"] or 1))
    need: dict = {}
    for s in sets:
        for fig_no, q in contents.get(s["item_id"], []):
            need.setdefault(fig_no, {})
            need[fig_no][s["condition"]] = (
                need[fig_no].get(s["condition"], 0) + q * s["quantity"])
    if not need:
        return {}
    by_fig: dict = {}
    for r in conn.execute(
            "SELECT id, item_id, quantity, condition FROM collection "
            "WHERE item_type = 'minifig'").fetchall():
        by_fig.setdefault(r["item_id"], []).append(r)
    bound: dict = {}
    for fig_no, conds in need.items():
        rows = by_fig.get(fig_no)
        if not rows:
            continue
        for cond, amount in conds.items():
            remaining = amount
            ordered = sorted(
                rows, key=lambda x: 0 if x["condition"] == cond else 1)
            for r in ordered:
                if remaining <= 0:
                    break
                free = r["quantity"] - bound.get(r["id"], 0)
                if free <= 0:
                    continue
                take = min(free, remaining)
                bound[r["id"]] = bound.get(r["id"], 0) + take
                remaining -= take
    return bound


@app.get("/api/stats/dashboard")
def stats_dashboard(user: dict = Depends(current_user)):
    with core.db() as conn:
        items = conn.execute(
            "SELECT id, item_id, item_type, name, img_url, quantity, "
            "condition, year, price_new, price_used, paid_price, "
            "paid_source FROM collection").fetchall()
        # Leere Punkte überspringen (18.12.2026): Sonst gilt ein Punkt ohne
        # Preis als jüngster Stand, und der Artikel zählt mit 0 €.
        hist = conn.execute(
            "SELECT item_id, item_type, ts, price_new, price_used "
            "FROM price_history WHERE price_new IS NOT NULL "
            "OR price_used IS NOT NULL ORDER BY ts").fetchall()
        bound = _set_bound_map(conn)
        # Einkaufspreise je Liste (offen UND archiviert). Als inventarisiert
        # markierte Listen bleiben aus der Summe heraus, tauchen im Popup aber
        # weiter auf, damit man sie wieder mitzählen kann.
        lrows = conn.execute(
            "SELECT l.id, l.name, l.archived, l.inventoried, "
            "COALESCE(SUM(si.paid_price), 0) AS paid "
            "FROM shopping_lists l "
            "LEFT JOIN shopping_items si ON si.list_id = l.id "
            "AND si.paid_price IS NOT NULL "
            # Auf einer Verkaufsliste steht im Preisfeld der Erlös, kein
            # Einkauf – der gehört nicht in diese Summe.
            "WHERE l.art = 'einkauf' "
            "GROUP BY l.id HAVING paid > 0 "
            "ORDER BY l.inventoried, l.archived, l.created_at DESC").fetchall()

    total_value = 0.0
    paid_sum = 0.0
    value_of_paid_items = 0.0
    pieces = 0
    top = []
    winners = []
    by_type: dict = {}
    by_cond: dict = {}
    by_year: dict = {}
    bound_value = 0.0
    paid_estimated = 0.0
    for r in items:
        unit = _unit_price(r["condition"], r["price_new"], r["price_used"])
        value = round((unit or 0) * r["quantity"], 2)
        # In eigenen Sets steckende Figuren nicht doppelt zählen
        in_sets = bound.get(r["id"], 0)
        net = round((unit or 0) * max(0, r["quantity"] - in_sets), 2)
        bound_value += value - net
        pieces += r["quantity"]
        total_value += net
        bt = by_type.setdefault(r["item_type"], {"pieces": 0, "value": 0.0})
        bt["pieces"] += r["quantity"]
        bt["value"] += net
        bc = by_cond.setdefault(r["condition"], {"pieces": 0, "value": 0.0})
        bc["pieces"] += r["quantity"]
        bc["value"] += net
        if r["year"]:
            by = by_year.setdefault(r["year"], {"pieces": 0, "value": 0.0})
            by["pieces"] += r["quantity"]
            by["value"] += net
        # „bezahlt": alles zählt – auch ⚙️ geschätzte Preise, denn bezahlt
        # wurde ja irgendwann etwas. Ausnahme: Figuren, die in einem eigenen
        # Set stecken UND deren Preis nur automatisch ermittelt wurde – die
        # deckt der Set-Preis bereits ab. Selbst eingetragene (✏️) Preise
        # zählen immer, auch bei Set-Figuren (separat dazugekauft).
        skip_paid = (r["item_type"] == "minifig"
                     and in_sets > 0
                     and (r["paid_source"] or "auto") != "manual")
        if r["paid_price"] is not None and not skip_paid:
            paid_sum += r["paid_price"]
            value_of_paid_items += value
            # Ohne Marktpreis ist nichts zu vergleichen: Solche Einträge
            # standen mit dem ganzen Kaufpreis unter „Größte Wertverluste“,
            # als wären sie wertlos (Gesamttest 26.09.2026).
            if value > 0:
                winners.append({"item_id": r["item_id"], "name": r["name"],
                                "img_url": r["img_url"],
                                "item_type": r["item_type"],
                                "gain": round(value - r["paid_price"], 2)})
        elif r["paid_price"] is not None:
            paid_estimated += r["paid_price"]
        if value > 0:
            top.append({"item_id": r["item_id"], "name": r["name"],
                        "img_url": r["img_url"], "item_type": r["item_type"],
                        "quantity": r["quantity"], "value": value})
    top.sort(key=lambda x: x["value"], reverse=True)
    winners.sort(key=lambda x: x["gain"], reverse=True)
    # Verluste bekommen eine eigene Liste. Vorher rutschten sie unten in die
    # „Besten Wertsteigerungen" – aber nur dann, wenn es weniger als fünf
    # Gewinner gab. Wer viel gewonnen *und* viel verloren hatte, sah seine
    # Verluste nie; wer wenig gewonnen hatte, fand sie unter einer
    # Überschrift, die das Gegenteil versprach.
    #
    # Getrennt heißt auch: In den Gewinnen steht ab jetzt nur Gewinn. Ein
    # rotes Minus unter „Beste Wertsteigerungen" war immer schon seltsam.
    losers = sorted((w for w in winners if w["gain"] < 0),
                    key=lambda x: x["gain"])
    winners = [w for w in winners if w["gain"] > 0]

    # Zeitreihe: pro Tag mit Preisdaten der Gesamtwert der heutigen Sammlung
    # Je Nummer **alle** Zeilen: Dieselbe Figur kann neu und gebraucht
    # dastehen. Ein einfaches Wörterbuch behielt nur die zuletzt gelesene
    # Zeile, und der Verlauf zeigte 0 €, wenn ausgerechnet die ganz in
    # eigenen Sets gebunden war (Gesamttest 26.09.2026).
    coll: dict = {}
    for r in items:
        coll.setdefault((r["item_id"], r["item_type"]), []).append(r)
    latest: dict = {}
    timeline = []
    day = None

    def _snapshot():
        s = 0.0
        for k, prices in latest.items():
            for r in coll[k]:
                u = _unit_price(r["condition"], prices[0], prices[1])
                qty = max(0, r["quantity"] - bound.get(r["id"], 0))
                s += (u or 0) * qty
        return round(s, 2)

    for h in hist:
        key = (h["item_id"], h["item_type"])
        if key not in coll:
            continue
        d = h["ts"] // 86400
        if day is not None and d != day:
            timeline.append({"ts": day * 86400 + 43200, "value": _snapshot()})
        latest[key] = (h["price_new"], h["price_used"])
        day = d
    if day is not None:
        timeline.append({"ts": day * 86400 + 43200, "value": _snapshot()})
    # Der Verlauf ist Zugabe zu einem frischen Wert, nie Ersatz dafür.
    if total_value <= 0:
        timeline = []

    ergebnis = {"totals": {"pieces": pieces,
                       "unique": len(items),
                       "value": round(total_value, 2),
                       "in_sets_value": round(bound_value, 2),
                       "paid_estimated": round(paid_estimated, 2),
                       "avg_piece": round(total_value / pieces, 2)
                       if pieces else 0,
                       "paid": round(paid_sum, 2),
                       "profit": round(value_of_paid_items - paid_sum, 2),
                       # Kennzahl auf der Übersicht: nur offene Listen
                       # (archivierte sieht man im Popup).
                       "lists_paid": round(
                           sum(r["paid"] for r in lrows
                               if not r["inventoried"] and not r["archived"]),
                           2),
                       "lists_count": sum(
                           1 for r in lrows
                           if not r["inventoried"] and not r["archived"])},
            "lists_breakdown": [
                {"id": r["id"], "name": r["name"],
                 "archived": bool(r["archived"]),
                 "inventoried": bool(r["inventoried"]),
                 "paid": round(r["paid"], 2)} for r in lrows],
            "by_type": {k: {"pieces": v["pieces"],
                            "value": round(v["value"], 2)}
                        for k, v in by_type.items()},
            "by_condition": {k: {"pieces": v["pieces"],
                                 "value": round(v["value"], 2)}
                             for k, v in by_cond.items()},
            "by_year": [{"year": y, "pieces": v["pieces"],
                         "value": round(v["value"], 2)}
                        for y, v in sorted(by_year.items())],
            "timeline": timeline[-240:],
            "top": top[:10],
            "winners": winners[:5],
            "losers": losers[:5]}
    if not user["is_dealer"]:
        # Bezahlt, Gewinn und Listen-Einkäufe sind Profisache – die Karten
        # dafür zeigt die Oberfläche ohnehin nur Profis.
        for k in ("paid", "profit", "paid_estimated", "lists_paid"):
            ergebnis["totals"][k] = None
        ergebnis["totals"]["lists_count"] = 0
        ergebnis["lists_breakdown"] = []
        ergebnis["winners"] = ergebnis["losers"] = []
    return ergebnis


class CsvImportBody(BaseModel):
    csv: str = Field(min_length=1, max_length=2_000_000)


CSV_TYPE_MAP = {"figur": "minifig", "minifig": "minifig", "fig": "minifig",
                "set": "set", "teil": "part", "part": "part"}
CSV_COND_MAP = {"neu": "new", "new": "new",
                "gebraucht": "used", "used": "used"}


def _csv_betrag(roh: str) -> float | None:
    """Preis aus einer CSV-Zelle – deutsch („1.234,56“) wie englisch („1,234.56“).

    Das Zeichen, das zuletzt steht, trennt die Nachkommastellen; das andere
    gliedert Tausender. Bisher galt jedes Komma als Dezimalzeichen, und aus
    „1,234.56“ wurden 1,23 €. `inf` und `nan` nimmt `float()` klaglos an –
    ein unendlicher Kaufpreis legte danach Sammlung und Sicherung lahm.
    """
    roh = roh.strip()
    if "," in roh and "." in roh:
        if roh.rfind(",") > roh.rfind("."):
            roh = roh.replace(".", "").replace(",", ".")
        else:
            roh = roh.replace(",", "")
    elif "," in roh:
        roh = roh.replace(",", ".")
    wert = float(roh)
    if not math.isfinite(wert) or wert < 0:
        return None
    return round(wert, 2)


@app.post("/api/import/csv")
def import_csv(body: CsvImportBody, user: dict = Depends(dealer_user)):
    import csv as csvmod
    import io
    text = body.csv.lstrip("\ufeff").strip()
    if not text:
        raise HTTPException(400, "Die Datei ist leer")
    first = text.splitlines()[0]
    delim = ";" if first.count(";") >= first.count(",") else ","
    # Ein einzelnes offenes Anführungszeichen macht aus dem ganzen Rest der
    # Datei ein Feld. Python bricht dann bei 128 KB ab – bisher mit einem
    # nackten „Internal Server Error", bei dem niemand ahnt, woran es liegt.
    try:
        rows = list(csvmod.reader(io.StringIO(text), delimiter=delim))
    except csvmod.Error:
        raise HTTPException(400, "Die Datei lässt sich nicht lesen. Häufigste "
                                 "Ursache: ein einzelnes Anführungszeichen, "
                                 "das nicht wieder geschlossen wird.")
    if len(rows) < 2:
        raise HTTPException(400, "Keine Datenzeilen gefunden (Kopfzeile + "
                                 "mindestens eine Zeile nötig)")
    header = [h.strip().lower() for h in rows[0]]

    def col(*names):
        for i, h in enumerate(header):
            if h in names:
                return i
        return None

    idx = {"num": col("nummer", "item_id", "no", "number"),
           # `item_type` gehört dazu, seit `item_id` als Nummer gilt: Wer die
           # eine Schreibweise nimmt, nimmt auch die andere. Fehlte die
           # Spalte, wurde still „Figur" angenommen – ein Set landete als
           # Minifigur, und Preise, Themen und Filter stimmten nie wieder.
           "type": col("typ", "type", "item_type", "art"),
           "name": col("name"),
           "qty": col("anzahl", "menge", "qty", "quantity"),
           "cond": col("zustand", "condition"),
           "paid": col("bezahlt", "kaufpreis", "einkauf", "paid"),
           "year": col("jahr", "year"),
           "notes": col("notizen", "notes", "bemerkung"),
           "theme": col("thema", "theme")}
    if idx["num"] is None:
        raise HTTPException(400, "Spalte 'Nummer' fehlt in der Kopfzeile")

    def cell(row, key):
        i = idx[key]
        return row[i].strip() if i is not None and i < len(row) else ""

    created = merged = 0
    errors = []
    now = int(time.time())
    with core.db() as conn:
        for line_no, row in enumerate(rows[1:], start=2):
            if not any(c.strip() for c in row):
                continue
            num = cell(row, "num")
            if not num:
                errors.append({"line": line_no, "error": "Nummer fehlt"})
                continue
            if "\n" in num or "\r" in num or len(num) > 60:
                # Ein nicht geschlossenes Anführungszeichen zieht die
                # folgenden Zeilen in ein Feld – so eine „Nummer“ legte bisher
                # einen Artikel mit Zeilenumbruch an (Gesamttest).
                errors.append({"line": line_no, "error":
                               "Nummer ungültig – vermutlich fehlt ein "
                               "schließendes Anführungszeichen"})
                continue
            typ = CSV_TYPE_MAP.get(cell(row, "type").lower(), "minifig")
            name = cell(row, "name") or num
            # Auch hier: Nummern aus fremden Listen tragen oft die Zahl von
            # der Packung. Ohne Endung landeten sie neben den gescannten.
            num, name = _bricklink_nummer(num, typ, name)
            cond = CSV_COND_MAP.get(cell(row, "cond").lower(), "used")
            try:
                qty = int(cell(row, "qty") or 1)
                if not 1 <= qty <= 999:
                    raise ValueError
            except ValueError:
                errors.append({"line": line_no,
                               "error": f"Ungültige Anzahl bei {num}"})
                continue
            paid = None
            raw_paid = cell(row, "paid").replace("€", "").strip()
            if raw_paid:
                try:
                    paid = _csv_betrag(raw_paid)
                    if paid is None:
                        raise ValueError
                except ValueError:
                    errors.append({"line": line_no,
                                   "error": f"Ungültiger Preis bei {num}"})
                    continue
            year = None
            if cell(row, "year"):
                try:
                    year = int(cell(row, "year"))
                    if not 1900 <= year <= 2100:
                        year = None
                except ValueError:
                    year = None
            notes = cell(row, "notes")[:500]

            ex = conn.execute(
                "SELECT id, paid_price FROM collection WHERE item_id = ? "
                "AND item_type = ? AND condition = ?",
                (num, typ, cond)).fetchone()
            if ex:
                conn.execute("UPDATE collection SET quantity = quantity + ? "
                             "WHERE id = ?", (qty, ex["id"]))
                if paid is not None:
                    _kauf_buchen(conn, ex["id"], qty, paid, "CSV-Import", now)
                merged += 1
            else:
                # Thema aus der Datei, sonst wie beim Erfassen ermittelt –
                # bisher standen importierte Figuren bis „Themen nachladen“
                # ohne Thema da.
                thema = (cell(row, "theme")[:60]
                         or themes.for_item(num, typ) or None)
                cur_csv = conn.execute(
                    "INSERT INTO collection (item_id, item_type, name, "
                    "img_url, bricklink_url, quantity, condition, notes, "
                    "year, paid_price, paid_source, paid_at, added_by, "
                    "added_at, theme) VALUES (?, ?, ?, '', '', ?, ?, ?, ?, "
                    "?, ?, ?, ?, ?, ?)",
                    (num, typ, name, qty, cond, notes, year, paid,
                     "manual" if paid is not None else None,
                     now if paid is not None else None, user["id"], now,
                     thema))
                if paid is not None:
                    _kauf_buchen(conn, cur_csv.lastrowid, qty, paid,
                                 "CSV-Import", now)
                created += 1
    return {"ok": True, "created": created, "merged": merged,
            "errors": errors[:20], "error_count": len(errors)}


# ---------------------------------------------------------------- BrickLink-XML

# Export und Import im Format von BrickLinks Upload (Sven 01.12.2026). Das
# Format steht in `xml_austausch.py`. Der Import geht in zwei Schritten:
# `vorschau` sagt genau, was sich ändern würde, erst `import` schreibt – und
# legt vorher eine Sicherheitskopie an. Preise und Kaufbuch kommen nicht mit.


class XmlImportBody(BaseModel):
    xml: str = Field(min_length=1, max_length=5_000_000)
    ziel: str = Field(default="sammlung", pattern="^(sammlung|wunschliste)$")
    # zusammenfuehren: Mengen addieren. ersetzen: Mengen aus der Datei
    # übernehmen. Was nicht in der Datei steht, bleibt in beiden Fällen.
    modus: str = Field(default="zusammenfuehren", pattern="^(zusammenfuehren|ersetzen)$")


@app.get("/api/export/bricklink.xml")
def export_bricklink_xml(was: str = "sammlung", user: dict = Depends(dealer_user)):
    """Nur für Sammlerprofis, wie der Import (Sven 01.12.2026: eine Art
    Elternmodus)."""
    import xml_austausch
    if was not in ("sammlung", "wunschliste"):
        raise HTTPException(400, "Unbekannt – sammlung oder wunschliste")
    with core.db() as conn:
        if was == "sammlung":
            zeilen = [dict(r) for r in conn.execute(
                "SELECT item_type, item_id, quantity, condition, notes "
                "FROM collection ORDER BY item_type, item_id, condition")]
        else:
            zeilen = [dict(r) for r in conn.execute(
                "SELECT item_type, item_id, 1 AS quantity, notes "
                "FROM wanted ORDER BY item_type, item_id")]
    datei = "nupplo-%s.xml" % was
    return Response(xml_austausch.schreiben(zeilen, wunschliste=was == "wunschliste"),
                    media_type="application/xml",
                    headers={"Content-Disposition": f'attachment; filename="{datei}"'})


def _xml_plan(conn, body: XmlImportBody) -> dict:
    """Was der Import täte – für Vorschau und Import dasselbe."""
    import xml_austausch
    try:
        gelesen = xml_austausch.lesen(body.xml)
    except xml_austausch.XmlFehler as e:
        raise HTTPException(400, str(e))
    plan, gesehen = [], {}
    for z in gelesen["zeilen"]:
        nummer, _ = _bricklink_nummer(z["item_id"], z["item_type"])
        z = {**z, "item_id": nummer}
        if body.ziel == "wunschliste":
            schluessel = (nummer.lower(), z["item_type"])
            if schluessel in gesehen:
                continue
            gesehen[schluessel] = True
            da = conn.execute("SELECT 1 FROM wanted WHERE lower(item_id) = ? "
                              "AND item_type = ?", schluessel).fetchone()
            plan.append({**z, "aktion": "vorhanden" if da else "neu", "bisher": None})
            continue
        zustand = z["zustand"] or "used"
        schluessel = (nummer.lower(), z["item_type"], zustand)
        if schluessel in gesehen:      # dieselbe Figur zweimal in der Datei
            gesehen[schluessel]["menge"] += z["menge"]
            continue
        ex = conn.execute("SELECT id, quantity FROM collection WHERE "
                          "lower(item_id) = ? AND item_type = ? AND condition = ?",
                          schluessel).fetchone()
        eintrag = {**z, "zustand": zustand, "id": ex["id"] if ex else None,
                   "bisher": ex["quantity"] if ex else None,
                   "aktion": "neu" if not ex else body.modus}
        gesehen[schluessel] = eintrag
        plan.append(eintrag)
    for e in plan:
        if body.ziel == "sammlung" and e["bisher"] is not None:
            e["danach"] = (e["bisher"] + e["menge"] if body.modus == "zusammenfuehren"
                           else e["menge"])
            if e["danach"] == e["bisher"]:
                e["aktion"] = "unveraendert"
        elif body.ziel == "sammlung":
            e["danach"] = e["menge"]
    return {"wunschliste_datei": gelesen["wunschliste"], "plan": plan,
            "fehler": gelesen["fehler"]}


def _xml_zaehlen(plan: list) -> dict:
    n = {}
    for e in plan:
        n[e["aktion"]] = n.get(e["aktion"], 0) + 1
    return n


@app.post("/api/import/xml/vorschau")
def import_xml_vorschau(body: XmlImportBody, user: dict = Depends(dealer_user)):
    """Ändert nichts. Sagt je Zeile, was der Import täte."""
    with core.db() as conn:
        p = _xml_plan(conn, body)
    zeilen = [{k: e.get(k) for k in ("item_type", "item_id", "zustand", "menge",
                                      "bisher", "danach", "aktion")}
              for e in p["plan"]]
    weniger = sum(1 for e in p["plan"]
                  if e.get("danach") is not None and e["bisher"] is not None
                  and e["danach"] < e["bisher"])
    return {"ziel": body.ziel, "modus": body.modus,
            "wunschliste_datei": p["wunschliste_datei"],
            "anzahl": _xml_zaehlen(p["plan"]), "weniger": weniger,
            "zeilen": zeilen[:500], "zeilen_gesamt": len(zeilen),
            "fehler": p["fehler"][:50], "fehler_gesamt": len(p["fehler"])}


def _sicherheitskopie(grund: str) -> str:
    """Den jetzigen Stand wegschreiben, bevor ein Import Mengen ändert."""
    import datetime
    bdir = os.path.join(os.path.dirname(core.DB_PATH), "backups")
    os.makedirs(bdir, exist_ok=True)
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    ziel = os.path.join(bdir, f"brickfolio-manuell-{stamp}.db")
    live, dst = sqlite3.connect(core.DB_PATH), sqlite3.connect(ziel)
    try:
        live.backup(dst)
        core.als_einzeldatei(dst)
    finally:
        dst.close()
        live.close()
    print(f"[nupplo] Sicherheitskopie vor {grund}: {os.path.basename(ziel)}", flush=True)
    return os.path.basename(ziel)


@app.post("/api/import/xml")
def import_xml(body: XmlImportBody, user: dict = Depends(dealer_user)):
    """Den Plan aus der Vorschau ausführen.

    Gelöscht wird nie etwas: Was nicht in der Datei steht, bleibt. „Ersetzen“
    setzt nur die Mengen der Einträge, die in der Datei stehen. Vorher legt
    Nupplo eine Sicherheitskopie an, sie steht unter Mehr → Sicherung.
    """
    now = int(time.time())
    with core.db() as conn:
        p = _xml_plan(conn, body)
    aendert = any(e["aktion"] not in ("vorhanden", "unveraendert") for e in p["plan"])
    kopie = _sicherheitskopie("dem XML-Import") if aendert else None
    with core.db() as conn:
        for e in p["plan"]:
            notiz = e["notiz"]
            if e["farbe"]:
                # Nupplo führt keine Teilefarben; so geht sie nicht verloren.
                notiz = (notiz + " · " if notiz else "") + f"BrickLink-Farbe {e['farbe']}"
            if body.ziel == "wunschliste":
                if e["aktion"] != "neu":
                    continue
                name = _xml_name(conn, e["item_id"], e["item_type"])
                conn.execute(
                    "INSERT INTO wanted (item_id, item_type, name, img_url, "
                    "bricklink_url, notes, added_by, added_at) "
                    "VALUES (?, ?, ?, '', '', ?, ?, ?)",
                    (e["item_id"], e["item_type"], name, notiz, user["id"], now))
            elif e["aktion"] == "neu":
                name = _xml_name(conn, e["item_id"], e["item_type"])
                conn.execute(
                    "INSERT INTO collection (item_id, item_type, name, img_url, "
                    "bricklink_url, quantity, condition, notes, added_by, "
                    "added_at, theme) VALUES (?, ?, ?, '', '', ?, ?, ?, ?, ?, ?)",
                    (e["item_id"], e["item_type"], name, e["danach"], e["zustand"],
                     notiz, user["id"], now,
                     themes.for_item(e["item_id"], e["item_type"]) or None))
            elif e["aktion"] in ("zusammenfuehren", "ersetzen"):
                conn.execute("UPDATE collection SET quantity = ? WHERE id = ?",
                             (e["danach"], e["id"]))
                if e["danach"] < e["bisher"]:
                    # Weniger Stücke: das Kaufbuch geht mit, wie beim Verkauf.
                    _kaufbuch_abgang(conn, e["id"], e["bisher"] - e["danach"])
    return {"ok": True, "anzahl": _xml_zaehlen(p["plan"]),
            "fehler_gesamt": len(p["fehler"]), "sicherheitskopie": kopie}


def _xml_name(conn, nummer: str, typ: str) -> str:
    """BrickLink-XML hat keine Namen. Der Katalog der Instanz kennt sie."""
    r = conn.execute("SELECT name FROM katalog_index WHERE lower(item_no) = ? "
                     "AND item_type = ? LIMIT 1", (nummer.lower(), typ)).fetchone()
    return (r["name"] if r and r["name"] else nummer)


# ---------------------------------------------------------------- Sicherung (Admin)

# `purchases` fehlte hier bis 2.18.0 – das Kaufbuch war damit nach jeder
# Wiederherstellung leer, während der aufsummierte Kaufpreis an der Zeile
# stehen blieb. Wer wissen wollte, was er wann und wo bezahlt hat, hatte es
# verloren, ohne dass es jemandem auffiel.
BACKUP_TABLES = ["users", "collection", "purchases", "wanted",
                 "shopping_lists", "shopping_items", "price_history",
                 "set_contents", "set_meta", "fig_sets", "fig_parts",
                 "item_photos", "settings",
                 # Seit 3.11.1 (Sven 02.12.2026): Tauschverlauf – der Hub
                 # löscht Nachrichten nach der Zustellung, lesbar sind sie nur
                 # hier –, die gemerkten Schlüssel der Tauschpartner, die
                 # Einstellungen je Benutzer und was die Instanz selbst gelernt
                 # hat (Schachtel-Codes, Suchbegriffe).
                 "trades", "trade_messages", "hub_keys",
                 "benutzer_einstellungen", "cmf_gelernt", "suchbegriffe",
                 # Erkennungen beim Händler-Ankauf (18.12.2026), samt
                 # Foto-Adresse; die Fotos selbst liegen unter uploads/.
                 "ankauf_zeilen"]


class OwnerNameBody(BaseModel):
    name: str = Field(default="", max_length=40)


@app.post("/api/settings/owner_name")
def set_owner_name(body: OwnerNameBody, user: dict = Depends(admin_user)):
    """Anzeigename anpassen (leer = namenloses Symbol, Titel »Dein Nupplo«)."""
    core.set_setting("owner_name", body.name.strip())
    return {"ok": True, "owner_name": _owner_name()}


@app.get("/api/stand")
def datenstand(user: dict = Depends(current_user)):
    """Ein billiger Fingerabdruck der Daten – „hat sich etwas geändert?".

    Gedacht zum häufigen Abfragen: Die Oberfläche holt das alle paar
    Sekunden und lädt die Ansicht **nur dann** neu, wenn sich die Zahl
    geändert hat. Damit sieht man, was ein anderes Gerät oder ein Werkzeug
    an der Schnittstelle angelegt hat, ohne dafür ständig ganze Listen zu
    übertragen.

    Gezählt wird nicht nur die Anzahl: Ein Artikel, der weggeht, und einer,
    der dazukommt, ergäben dieselbe. Die Summe der Schlüssel ändert sich
    dabei aber – und die Summen von Menge, Haken und Preis fangen auch das
    Ändern einer bestehenden Zeile.
    """
    def fingerabdruck(conn, tabelle: str, felder: tuple) -> str:
        teile = ["COUNT(*)", "COALESCE(SUM(id), 0)"]
        teile += [f"COALESCE(SUM({f}), 0)" for f in felder]
        zeile = conn.execute(
            f"SELECT {', '.join(teile)} FROM {tabelle}").fetchone()
        return "-".join(str(w) for w in zeile)

    with core.db() as conn:
        return {
            "collection": fingerabdruck(
                conn, "collection",
                ("quantity", "CAST(COALESCE(paid_price, 0) * 100 AS INTEGER)")),
            "wanted": fingerabdruck(conn, "wanted", ()),
            "lists": fingerabdruck(conn, "shopping_lists", ("archived",))
            + "|" + fingerabdruck(
                conn, "shopping_items",
                ("qty", "done",
                 "CAST(COALESCE(paid_price, 0) * 100 AS INTEGER)")),
        }


@app.get("/api/backup_info")
def backup_info(user: dict = Depends(admin_user)):
    files = _backup_list()
    return {"keep": BACKUP_KEEP, "count": len(files),
            "latest": files[-1]["name"] if files else None,
            "files": list(reversed(files))}


@app.get("/api/backup_file/{name}")
def backup_file(name: str, user: dict = Depends(admin_user)):
    """Einen automatischen Tagesstand herunterladen (Admin)."""
    from fastapi.responses import FileResponse
    valid = {f["name"] for f in _backup_list()}
    if name not in valid:
        raise HTTPException(404, "Sicherung nicht gefunden")
    bdir = os.path.join(os.path.dirname(core.DB_PATH), "backups")
    return FileResponse(os.path.join(bdir, name),
                        media_type="application/octet-stream",
                        filename=name)


class RestoreFileBody(BaseModel):
    name: str = Field(min_length=1, max_length=80)


@app.post("/api/backup_restore_file")
def backup_restore_file(body: RestoreFileBody,
                        user: dict = Depends(admin_user)):
    """Stellt einen automatischen Tagesstand wieder her (Admin).

    Vorher wird der aktuelle Stand als zusätzliche Sicherung weggeschrieben,
    die Aktion ist also selbst wieder umkehrbar.
    """
    import datetime
    valid = {f["name"] for f in _backup_list()}
    if body.name not in valid:
        raise HTTPException(404, "Sicherung nicht gefunden")
    bdir = os.path.join(os.path.dirname(core.DB_PATH), "backups")
    snap_path = os.path.join(bdir, body.name)

    # Schnappschuss prüfen: lesbar + enthält mindestens einen Admin
    try:
        check = sqlite3.connect(f"file:{snap_path}?mode=ro", uri=True)
        admins = check.execute(
            "SELECT COUNT(*) FROM users WHERE is_admin = 1").fetchone()[0]
        check.close()
    except sqlite3.Error:
        raise HTTPException(400, "Sicherung ist beschädigt oder kein "
                                 "Nupplo-Stand")
    if admins < 1:
        raise HTTPException(400, "Sicherung enthält keinen Admin – "
                                 "Wiederherstellung würde aussperren")

    # Sicherheitskopie des aktuellen Stands
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    safety = os.path.join(bdir, f"brickfolio-manuell-{stamp}.db")
    live = sqlite3.connect(core.DB_PATH)
    dst = sqlite3.connect(safety)
    try:
        live.backup(dst)
        core.als_einzeldatei(dst)
    finally:
        dst.close()

    # Schnappschuss in die laufende Datenbank zurückspielen
    snap = sqlite3.connect(snap_path)
    try:
        snap.backup(live)
    finally:
        snap.close()
        live.close()

    # **Migrationen nachziehen.** `backup()` überschreibt die Datenbank
    # samt Aufbau – ein alter Stand bringt also den alten Aufbau mit. Am
    # 30.08.2026 fehlte danach `katalog_kategorien` (tags zuvor
    # dazugekommen), und die Themenauswahl im Katalog antwortete mit 500,
    # bis der Container das nächste Mal startete.
    #
    # `init_db` ist absichtlich wiederholbar: Es legt nur an, was fehlt.
    core.init_db()
    # **Neues Zeitalter für den Abgleich.** Mit der Datei kommt auch der
    # alte Zählerstand zurück – ein Gerät, das schon weiter war, hielte
    # sich für aktuell und übersähe alles, bis der Zähler aufgeholt hat.
    import sync
    with core.db() as conn:
        sync.neues_zeitalter(conn)
    # Der Kategoriebaum und die Themen sind je Prozess gemerkt; mit der
    # Datei kann ein anderer Baum zurückgekommen sein.
    _kategorien_vergessen()

    print(f"[nupplo] Wiederhergestellt: {body.name} "
          f"(Sicherheitskopie: {os.path.basename(safety)})", flush=True)
    return {"ok": True, "restored": body.name,
            "safety": os.path.basename(safety)}


# Eigene Bilder sind Dateien, keine Datenbankzeilen – ohne sie trüge die
# Sicherung nur den Verweis, und nach einem Umzug zeigten die Artikel ins
# Leere. Mitgenommen werden sie deshalb als Base64 im selben Dokument: Eine
# Datei bleibt eine Datei, und der Weg zum Einspielen (auch der aus der
# Ersteinrichtung) muss nichts Neues können.
UPLOAD_NAME = re.compile(r"^[0-9a-f]{32}\.jpg$")
UPLOADS_MAX = 150 * 1024 * 1024      # darüber wird die JSON-Datei unhandlich
UPLOAD_EINZEL_MAX = 8 * 1024 * 1024


def _uploads_liste() -> list:
    """Vorhandene eigene Bilder mit ihrer Größe."""
    d = _uploads_dir()
    raus = []
    for name in sorted(os.listdir(d)):
        if not UPLOAD_NAME.match(name):
            continue
        try:
            raus.append({"name": name,
                         "bytes": os.path.getsize(os.path.join(d, name))})
        except OSError:
            pass
    return raus


@app.get("/api/uploads_info")
def uploads_info(user: dict = Depends(admin_user)):
    """Wie viele eigene Bilder liegen hier, und wie schwer wiegen sie?"""
    dateien = _uploads_liste()
    return {"count": len(dateien), "bytes": sum(f["bytes"] for f in dateien),
            "max_bytes": UPLOADS_MAX}


@app.get("/api/backup")
def download_backup(images: int = 0, user: dict = Depends(admin_user)):
    # **Die Kennung bleibt „brickfolio“,** auch seit der Umbenennung in
    # Nupplo (3.0.0): Ältere Instanzen und andere Leser prüfen genau dieses
    # Feld – eine Sicherung von heute soll sich dort weiter einspielen lassen.
    dump = {"app": "brickfolio", "version": 1,
            "created_at": int(time.time()), "tables": {}}
    with core.db() as conn:
        for t in BACKUP_TABLES:
            rows = conn.execute(f"SELECT * FROM {t}").fetchall()
            dump["tables"][t] = [dict(r) for r in rows]
        # Keine Geheimnisse in der Datei (Sven 02.12.2026): Eigener
        # BrickLink-Schlüssel, Google-Anmeldung, Zugang zum Tausch-Netzwerk
        # und Ähnliches stehen sonst im Klartext in einer Datei, die man
        # herunterlädt und irgendwo ablegt. Beim Einspielen bleiben die
        # Geheimnisse der Instanz stehen (`_sicherung_einspielen`).
        dump["tables"]["settings"] = [
            z for z in dump["tables"]["settings"]
            if z.get("name") not in integrations.GEHEIME_SETTINGS]
    if images:
        dateien = _uploads_liste()
        gesamt = sum(f["bytes"] for f in dateien)
        if gesamt > UPLOADS_MAX:
            raise HTTPException(413, "Die eigenen Bilder sind zusammen zu "
                                     "groß für eine Sicherungsdatei. Sichert "
                                     "stattdessen den Ordner data/uploads/ "
                                     "als Ganzes.")
        d = _uploads_dir()
        dump["uploads"] = {}
        for f in dateien:
            try:
                with open(os.path.join(d, f["name"]), "rb") as fh:
                    dump["uploads"][f["name"]] = base64.b64encode(
                        fh.read()).decode("ascii")
            except OSError:
                pass                 # eine fehlende Datei kippt nicht alles
    return dump


class RestoreBody(BaseModel):
    app: str = ""
    version: int = 0
    tables: dict
    # Ältere Sicherungen haben das nicht – dann bleibt es eben leer.
    uploads: dict = {}


def _sicherung_pruefen(body: "RestoreBody") -> list:
    """Ist das eine brauchbare Sicherung? Gibt die Benutzer daraus zurück."""
    if body.app not in ("brickfolio", "nupplo") or body.version != 1             or not isinstance(body.tables, dict)             or "collection" not in body.tables:
        raise HTTPException(400, "Das ist keine gültige Nupplo-Sicherung")
    # Jede Tabelle eine Liste von Zeilen, jede Zeile ein Objekt – eine von
    # Hand verbogene Datei endete sonst mit 500 statt mit einem Satz.
    for name, zeilen in body.tables.items():
        if not isinstance(zeilen, list) or any(
                not isinstance(z, dict) for z in zeilen):
            raise HTTPException(400, "Das ist keine gültige Nupplo-"
                                     f"Sicherung (Tabelle „{name}“)")
    users = body.tables.get("users") or []
    if any(not str(u.get("username") or "").strip() for u in users):
        raise HTTPException(400, "Sicherung enthält einen Benutzer ohne Namen "
                                 "– Einspielen abgebrochen")
    if not any(u.get("is_admin") for u in users):
        raise HTTPException(400, "Sicherung enthält keinen Admin-Benutzer – "
                                 "Einspielen abgebrochen")
    return users


def _sicherung_einspielen(body: "RestoreBody") -> dict:
    counts = {}
    with core.db() as conn:
        conn.execute("PRAGMA foreign_keys = OFF")
        for t in BACKUP_TABLES:
            rows = body.tables.get(t)
            if rows is None:
                continue
            cols = {r[1] for r in conn.execute(f"PRAGMA table_info({t})")}
            geheim = tuple(integrations.GEHEIME_SETTINGS)
            if t == "settings":
                # Die Geheimnisse der Instanz bleiben, auch wenn die Sicherung
                # keine enthält. Eine alte Sicherung mit Geheimnissen füllt nur
                # auf, was hier fehlt – etwa nach einem Umzug.
                conn.execute("DELETE FROM settings WHERE name NOT IN (%s)"
                             % ",".join("?" * len(geheim)), geheim)
            else:
                conn.execute(f"DELETE FROM {t}")
            n = 0
            for row in rows:
                keys = [k for k in row if k in cols]
                if not keys:
                    continue
                befehl = ("INSERT OR IGNORE" if t == "settings"
                          and row.get("name") in geheim else "INSERT")
                conn.execute(
                    f"{befehl} INTO {t} ({', '.join(keys)}) "
                    f"VALUES ({', '.join(['?'] * len(keys))})",
                    [row[k] for k in keys])
                n += 1
            counts[t] = n
        conn.execute("PRAGMA foreign_keys = ON")
        # Nach dem Zurückspielen stimmt nichts mehr, was ein Gerät über diese
        # Instanz weiß: neues Zeitalter, und die Gegenstelle beginnt von vorn. Eine
        # Sicherung aus der Zeit vor dem Sync bekommt dabei auch erst jetzt
        # ihre UUIDs – ohne neues Zeitalter stünde auf den Geräten alles doppelt.
        import sync
        sync.migrieren(conn)
        sync.neues_zeitalter(conn)
    _kategorien_vergessen()
    counts["uploads"] = _bilder_zurueckschreiben(body.uploads)
    return counts


def _bilder_zurueckschreiben(uploads: dict) -> int:
    """Eigene Bilder aus der Sicherung wieder als Dateien anlegen.

    Der Name ist zugleich der Verweis aus der Datenbank – er muss also genau
    so wiederkommen. Deshalb wird er streng geprüft: Was nicht wie ein von
    uns vergebener Name aussieht, wird übergangen. Sonst könnte eine
    manipulierte Sicherungsdatei irgendwohin schreiben.
    """
    if not isinstance(uploads, dict) or not uploads:
        return 0
    d = _uploads_dir()
    n = 0
    for name, roh in uploads.items():
        if not isinstance(name, str) or not UPLOAD_NAME.match(name):
            continue
        if not isinstance(roh, str) or len(roh) > UPLOAD_EINZEL_MAX * 4 // 3 + 8:
            continue
        try:
            daten = base64.b64decode(roh, validate=True)
        except Exception:
            continue
        if not daten or len(daten) > UPLOAD_EINZEL_MAX:
            continue
        try:
            with open(os.path.join(d, name), "wb") as f:
                f.write(daten)
            n += 1
        except OSError:
            pass
    return n


@app.post("/api/restore")
def restore_backup(body: RestoreBody, user: dict = Depends(admin_user)):
    _sicherung_pruefen(body)
    return {"ok": True, "restored": _sicherung_einspielen(body)}


@app.post("/api/setup/restore")
def setup_restore(body: RestoreBody):
    """Eine Sicherung einspielen, *bevor* es ein Konto gibt.

    Der übliche Weg (Mehr → Sicherung) verlangt einen Admin – auf einer
    frischen Instanz gibt es aber keinen, und ein eben angelegter würde vom
    Einspielen sofort wieder überschrieben. Wer umzieht, soll deshalb gleich
    hier ankommen können.

    Ohne Anmeldung, aber **nur solange die Instanz leer ist**: Wer sie in
    diesem Zustand erreicht, könnte ohnehin über `/api/setup` das erste
    Admin-Konto anlegen und wäre damit Herr über alles. Dieser Weg gibt also
    nichts preis, was nicht schon offenstünde – und sobald ein Benutzer
    existiert, ist er zu.
    """
    with core.db() as conn:
        count = conn.execute("SELECT COUNT(*) c FROM users").fetchone()["c"]
    if count > 0:
        raise HTTPException(409, "Die Einrichtung ist bereits abgeschlossen – "
                                 "eine Sicherung spielt der Admin unter "
                                 "Mehr → Sicherung ein")
    _sicherung_pruefen(body)
    # Bewusst ohne die Benutzernamen aus der Sicherung: Der Anmeldebogen
    # danach ist eine Seite, an der noch niemand angemeldet ist – dort haben
    # fremde Namen nichts zu suchen, auch nicht als Hilfestellung.
    return {"ok": True, "restored": _sicherung_einspielen(body)}


# ---------------------------------------------------------------- API-Schlüssel (Admin)

class SettingsBody(BaseModel):
    rebrickable_key: str | None = Field(default=None, max_length=200)
    bl_consumer_key: str | None = Field(default=None, max_length=200)
    bl_consumer_secret: str | None = Field(default=None, max_length=200)
    bl_token: str | None = Field(default=None, max_length=200)
    bl_token_secret: str | None = Field(default=None, max_length=200)


def _mask(value: str) -> str:
    return ("…" + value[-4:]) if len(value) >= 4 else ("•" * len(value))


def _config_flags() -> dict:
    return {"bricklink_prices": integrations.preise_moeglich(),
            "bricklink_lookup": integrations.bricklink_enabled(),
            "catalog_search": _katalogsuche_moeglich()}


@app.get("/api/settings")
def get_settings(user: dict = Depends(admin_user)):
    out = {}
    for name in integrations.SETTING_ENV:
        value = integrations.setting(name)
        out[name] = {"set": bool(value), "masked": _mask(value),
                     "from_env": bool(value) and not core.get_setting(name)}
    out["flags"] = _config_flags()
    return out


@app.put("/api/settings")
def save_settings(body: SettingsBody, user: dict = Depends(admin_user)):
    changed = 0
    for name in integrations.SETTING_ENV:
        value = getattr(body, name)
        if value is not None:
            core.set_setting(name, value.strip())
            changed += 1
    return {"ok": True, "changed": changed, "flags": _config_flags()}


# ---------------------------------------------------------------- Lokale KI (Admin)

@app.get("/api/settings/ollama")
def get_ollama(user: dict = Depends(admin_user)):
    """Adresse und Modell im Klartext – anders als bei den API-Schlüsseln.

    Eine Adresse muss man beim Einrichten sehen können, sonst tippt man sie
    bei jeder Korrektur neu. Aus Fehlerberichten wird sie trotzdem entfernt,
    dafür steht sie in `GEHEIME_SETTINGS`.
    """
    return {"url": integrations.ollama_setting("ollama_url"),
            "model": integrations.ollama_setting("ollama_model"),
            "default_model": integrations.OLLAMA_STD_MODELL,
            "enabled": integrations.ollama_enabled()}


class OllamaBody(BaseModel):
    url: str = Field(default="", max_length=200)
    model: str = Field(default="", max_length=100)


@app.post("/api/settings/ollama")
def set_ollama(body: OllamaBody, user: dict = Depends(admin_user)):
    url = body.url.strip()
    if url and not re.match(r"^https?://", url):
        raise HTTPException(400, "Die Adresse muss mit http:// oder https:// "
                                 "beginnen")
    core.set_setting("ollama_url", url)
    core.set_setting("ollama_model", body.model.strip())
    # Der Zwischenspeicher hängt am alten Dienst – nach einem Wechsel wäre
    # sonst nicht nachvollziehbar, warum die neue Adresse nichts ändert.
    integrations._begriff_cache.clear()
    return {"ok": True, "enabled": integrations.ollama_enabled()}


class BegriffBody(BaseModel):
    begriff: str = Field(min_length=1, max_length=60)
    begriffe: str = Field(default="", max_length=300)


BEGRIFFE_SEITE = 25

# ------------------------------------------------------- Katalog-Abzug
#
# **Erzeugt wird er nicht mehr hier.** Bis 2.40.0 klapperte jede Instanz
# BrickLink selbst ab und liess ein eigenes Sehmodell die Bilder beschreiben
# – viermal dieselbe Arbeit fuer dasselbe Ergebnis, denn der Abzug beschreibt
# BrickLinks Fotos, nicht die Sammlung von irgendwem. Und jede Instanz
# brauchte dafuer eigene BrickLink-Zugangsdaten und ein Sehmodell; drei von
# vier hatten seit dem 23.08.2026 keines mehr.
#
# Seit 2.41.0 erzeugt ihn der Hub einmal zentral. Was hier bleibt, ist das
# Nuetzliche: der lokale Abzug in `katalog_index` und die Suche darin. Geholt
# wird er von `_katalog_ziehen`, die Namen von `_katalog_namen`.

# Welche gröbere Farbe das Sehmodell benutzt, wenn es die feine nicht
# benennt. **Gemessen, nicht geraten** (25.08.2026, an 17.286 beschriebenen
# Figuren mit echtem BrickLink-Namen): Von den Figuren, die laut Namen
# „Tan" sind, nennt es 714 „yellow"; bei „Gold" sagt es 152-mal „yellow",
# bei „Silver" 134-mal „gray".
#
# Das ist kein Fehler, sondern eine gröbere Antwort: Gold *ist* gelblich,
# Silber *ist* grau. Bei der Bildgröße, mit der das Modell arbeitet, ist
# das die ehrliche Auskunft. Nur waren dadurch rund 1.900 Figuren über
# ihre tatsächliche Farbe nicht auffindbar.
#
# **Einseitig, und mit Absicht.** „gold" darf auf gelbe Figuren ausweichen;
# „yellow" nicht auf goldene – „yellow" trifft ohnehin 9.231 Figuren, und
# eine Verwandtschaft, die *dorthin* führt, macht die Suche nur breiter.
FARBVERWANDT = {
    "gold": ("yellow",),
    "silver": ("gray", "grey"),
    "tan": ("yellow", "beige"),
    "beige": ("tan", "yellow"),
    "orange": ("yellow", "brown"),
    "bronze": ("brown", "gold"),
    "grey": ("gray",),
}


# Farbwörter, die in einer Suche eine **Eigenschaft der Figur** meinen und
# nicht ein Detail im Fließtext.
# **Deutsch gehört dazu.** Die Farbprüfung verlangt, dass eine gesuchte
# Farbe wirklich die Figur beschreibt und nicht nur ein Detail. Stand hier
# nur Englisch, entfiel sie bei jeder deutschen Farbe stillschweigend:
# „helm weiss" fand Figuren, die gar nicht weiß sind, während „helmet
# white" sie richtig aussortierte. Gemessen am 21.09.2026 an 30 Figuren –
# die deutsche Fassung traf 76-mal, die englische 51-mal, und der ganze
# Unterschied war diese fehlende Prüfung.
#
# Gebraucht wird das, seit die Anfrage auch roh deutsch durchlaufen kann
# und die Bildbeschreibung deutsche Abschnitte enthalten darf.
FARBWOERTER = frozenset("""
red blue green yellow black white tan orange brown gray grey silver gold
pink purple azure lime olive magenta lavender turquoise bronze copper beige
maroon teal
rot blau gruen gelb schwarz weiss grau braun silber lila rosa tuerkis
orange oliv bronze kupfer beige purpur
""".split())


def _farbe_passt(begriff: str, name: str, farben: str) -> bool:
    """Steht jede gesuchte Farbe im Namen oder in der Farbliste?

    `merkmale` reicht dafür **nicht**. Der Droideka (`sw0063`) ist braun und
    grau, aber seine Beschreibung sagt „head light gray cylindrical with red
    and white sections" – ein rotes Detail am Kopf. Damit stand er unter den
    roten Droiden (28.08.2026).

    Die Farbliste allein reicht ebenso wenig: `Battle Droid - Sand Red` hat
    `farben=tan`, und `R5-D4 - Dome Head with Short Red Stripes` hat
    `farben=white, tan`. Bei beiden trägt der **Name** die Farbe, und beide
    sind richtige Treffer.

    Also beides zusammen – Katalogwahrheit oder Zusammenfassung, aber nicht
    jede Erwähnung im Fließtext.
    """
    gesucht = [w for w in _such_woerter(begriff) if w in FARBWOERTER]
    if not gesucht:
        return True
    ganz, anfaenge = core.wortanfaenge(" ".join((name or "", farben or "")))
    return all(any(ganz.startswith(f, a) for a in anfaenge) for f in gesucht)


def _wortrang(begriff: str, name: str) -> tuple:
    """Wie viele Wörter treffen nur als **Anfang** statt ganz? Kleiner ist
    besser.

    `_passt` erlaubt Wortanfänge, damit „c3 po" den Artikel `C-3PO` findet
    und halb Getipptes schon etwas zeigt. Das trifft aber auch daneben:
    „Gru" passt auf **Gru**mpy, **Gru**mlo und **Gru**nt. Wer „grugo" sucht,
    bekam zehn Grumpys, bevor `Gru - Dark Blue Jacket` an die Reihe kam
    (28.08.2026).

    Der ganze Treffer ist der bessere. Ausgeschlossen wird der Anfang
    trotzdem nicht – sonst fände „ritt" keinen Ritter mehr.
    """
    ganz, anfaenge = core.wortanfaenge(name or "")
    if not ganz:
        return (99, 999)
    laenge = {a: (anfaenge[i + 1] - a if i + 1 < len(anfaenge) else len(ganz) - a)
              for i, a in enumerate(anfaenge)}
    nur_anfang, frueheste = 0, 999
    for w in _such_woerter(begriff):
        stellen = [a for a in anfaenge if ganz.startswith(w, a)]
        if not stellen:
            continue
        if not any(laenge[a] == len(w) for a in stellen):
            nur_anfang += 1
        frueheste = min(frueheste, anfaenge.index(min(stellen)))
    # **Wo im Namen das Wort steht, sagt etwas über die Figur.** „ritter"
    # übersetzt zu `Knight`, und das trifft `Jedi Knight (Jedi Bob)` genauso
    # wie `Knight - Blue`. Beim ersten ist „Knight" das zweite Wort und
    # beschreibt einen Jedi; beim zweiten ist es das erste und beschreibt
    # einen Ritter. Wer „Ritter" tippt, meint den zweiten (28.08.2026).
    return (nur_anfang, frueheste)


def _farbrang(begriff: str, name: str, farben: str):
    """Wie sehr **ist** die Figur in dieser Farbe? Kleiner ist besser.

    Maßgeblich ist die **Farbliste**, nicht der Name. Bei Droiden nennt der
    Name fast immer ein Detail: `Short Red Stripes`, `Small Red Dots`,
    `Red and White Wires Pattern`. Wer „roter droide" sucht, meint keinen
    weißen R5-D4 mit roten Streifen (28.08.2026).

    Die Farbliste ist die Zusammenfassung des Sehmodells über die **ganze**
    Figur, und sie weiß es besser: `R5-D4` hat `farben=white`, `Battle
    Droid - Sand Red` hat `farben=tan`. Der rote Droide, den jeder meint,
    ist `R-3PO Protocol Droid` – `farben=red`, und im Namen steht kein
    einziges „Red".

    Der Rang bevorzugt, was die Figur ausmacht: früh in der Liste zählt
    mehr als spät, und eine kurze Liste mehr als eine lange. `red` allein
    schlägt `tan, red`, und das schlägt `black, white, clear, red`.

    `None` heißt: Die Farbe steht nicht in der Liste – kein Treffer.
    """
    woerter = _such_woerter(begriff)
    gesucht = [w for w in woerter if w in FARBWOERTER]
    if not gesucht:
        return 0
    liste = [x for x in re.split(r"[^a-z0-9]+", (farben or "").lower()) if x]
    # **Was der Name Teil für Teil sagt, ist Katalogwahrheit** – und kein
    # Detail wie „Short Red Stripes", denn gelesen wird nur „<Farbe>
    # <Teil>". Bis 3.4.3 zählte hier allein die Farbliste: Eine Figur mit
    # „Red Legs" im Namen fiel bei „rote Beine" heraus, wenn das Sehmodell
    # Rot nicht in seiner Zusammenfassung hatte. Umgekehrt kam „Red Torso,
    # Blue Legs" herein, weil Rot irgendwo stand (04.10.2026).
    namen = namensfarben.teilfarben(name)
    teile = namensfarben.teile_in(woerter)
    rang = 0
    for f in gesucht:
        # Fragt jemand nach einem Teil, und der Name nennt **dieses** Teil
        # in einer anderen Farbe, ist es nicht die gesuchte Figur – gleich,
        # was die Farbliste sagt.
        if any(t in namen and f not in namen[t].split() for t in teile):
            return None
        im_namen = {t for t, c in namen.items() if f in c.split()}
        if teile & im_namen:
            continue        # Rang 0: genau das gefragte Teil, laut Katalog
        if f in liste:
            rang += liste.index(f) * 10 + len(liste)
        elif im_namen:
            # **Ohne gefragtes Teil zählt, was die ganze Figur ausmacht.**
            # Ein Droide mit „Dark Red Torso" ist nicht der rote Droide,
            # den jeder meint – das ist `R-3PO` mit `farben=red` (Test
            # `test_wer_die_farbe_ausmacht_steht_vorn`). Hereingelassen
            # wird er trotzdem, aber hinter jede Zusammenfassung.
            rang += 1000
        else:
            return None
    return rang


def _farbvarianten(begriff: str) -> list:
    """Denselben Begriff mit gröberen Farbwörtern – für den zweiten Versuch.

    Gibt nur die Abwandlungen zurück, nicht den Begriff selbst. Enthält er
    keine Farbe mit Verwandtschaft, ist die Liste leer und es bleibt beim
    einen Versuch.
    """
    woerter = _such_woerter(begriff)
    aus = []
    for i, w in enumerate(woerter):
        for ersatz in FARBVERWANDT.get(w, ()):
            aus.append(" ".join(woerter[:i] + [ersatz] + woerter[i + 1:]))
    return aus


def _katalog_suchen(begriff: str, hoechstens: int = 20,
                    item_type: str = "minifig", genug: int | None = None) -> list:
    """Im eigenen Abzug suchen – erst genau, dann mit gröberen Farben.

    **Der zweite Versuch ist ein Rückfall, keine Verbreiterung.** Er läuft
    nur, wenn der erste nicht genug hergab. Würde „gold" von vornherein
    auch „yellow" bedeuten, zöge eine Farbsuche 9.231 Figuren herein – das
    ist derselbe Fehler wie „Minifigure" in der Begriffsliste, nur an
    anderer Stelle. So greift die Verwandtschaft genau dort, wo sie
    gebraucht wird: „goldener Ritter" findet strikt nichts, mit „yellow
    knight" aber die Figur, die das Modell eben so gesehen hat.

    **`genug` ist nicht `hoechstens`.** Wie viele Treffer zurückkommen und
    ab wann es „reicht" sind zwei Fragen. Seit der Abzug bei Figuren allein
    antwortet, gibt er bis zu 200 Treffer heraus – würde damit auch die
    Schwelle wandern, liefe die Verbreiterung praktisch immer, und „gold"
    hieße wieder „yellow". Die Schwelle bleibt deshalb bei 20.
    """
    genug = hoechstens if genug is None else genug
    treffer = _katalog_lauf_suchen(begriff, hoechstens, item_type)
    if len(treffer) >= genug:
        return treffer
    gesehen = {t["item_id"] for t in treffer}
    for variante in _farbvarianten(begriff):
        for t in _katalog_lauf_suchen(variante, hoechstens, item_type):
            if t["item_id"] not in gesehen:
                gesehen.add(t["item_id"])
                treffer.append(t)
                if len(treffer) >= genug:
                    return treffer
    return treffer


# ── Wörter, die in fast jeder Bildbeschreibung stehen ─────────────────
#
# Die Merkmale kommen vom Sehmodell und beschreiben **jede** Figur Teil für
# Teil: „torso …", „yellow head", „legs …". Gemessen am 21.09.2026 an
# 19.267 Figuren: `torso` steht in 19.266 Beschreibungen, `legs` in 19.188,
# `yellow` in 13.209 – im **Namen** dagegen nur 833, 5.801 und 1.155 Mal.
#
# Ein Wort, das fast überall steht, trennt nichts. Wer „gelb" sucht, bekam
# darüber zwei Drittel des Katalogs.
#
# **Weggeworfen wird die Auskunft trotzdem nicht** – ein gelber Kopf *ist*
# gelb. Sie soll nur nicht auf ein einzelnes Wort anspringen: „gelber Kopf"
# darf sie finden, „gelb" allein nicht. Die Beschreibung ist dafür
# gegliedert (`head … ; torso … ; arms …`), und ein Abschnitt zählt nur
# mit, wenn die Anfrage dort **etwas Eigenes** trifft: ein Wort, das nicht
# überall steht, oder zwei Wörter zusammen.
#
# Die Grenze rechnet sich aus den Daten selbst aus, es gibt keine gepflegte
# Liste, die veralten könnte.
MERKMAL_GRENZE = 0.30          # Anteil der Beschreibungen
# **Erst ab einer nennenswerten Menge.** Bei fünf beschriebenen Figuren
# steht jedes Wort in mehr als 30 % der Beschreibungen – die Regel würde
# dann alles für belanglos erklären und die Bildanalyse komplett
# entwerten. Gemessen an zwei Zeilen in den Proben: „tunic" galt als
# überall stehend, und die Figur war nicht mehr zu finden. Darunter gilt
# schlicht keine Beschränkung; der Fall, für den die Regel gebaut ist,
# entsteht ohnehin erst bei Tausenden.
MERKMAL_MINDESTZEILEN = 200
_merkmal_breit: tuple = ()     # (Zeilenzahl, Menge der Wörter)


def _breite_merkmalswoerter() -> set:
    """Welche Wörter stehen in mehr als `MERKMAL_GRENZE` der Beschreibungen?

    **Das Zählen kostet eine Sekunde je 4.000 Beschreibungen.** Es liest
    jede einzelne und zerlegt sie – bei 19.267 Figuren gemessene **5,1 s**
    auf der NAS. Deshalb wird das Ergebnis gemerkt, und zwar zweifach:

    * im Arbeitsspeicher, für alle weiteren Suchen dieses Prozesses,
    * in den Einstellungen, damit ein **Neustart** nicht von vorn anfängt.

    Der Schlüssel ist die Zeilenzahl. Ändert sie sich – nach einem
    Katalogabzug –, wird neu gezählt; bleibt sie gleich, ist das Ergebnis
    dasselbe. Ohne die zweite Ebene zahlte die **erste Suche nach jedem
    Containerstart** die vollen fünf Sekunden, und niemand konnte sich
    erklären, warum ausgerechnet diese eine Anfrage hängt (22.09.2026).
    """
    global _merkmal_breit
    with core.db() as conn:
        zeilen = conn.execute(
            "SELECT COUNT(*) c FROM katalog_index WHERE item_type = 'minifig'"
            " AND merkmale <> ''").fetchone()["c"]
        if _merkmal_breit and _merkmal_breit[0] == zeilen:
            return _merkmal_breit[1]
        if zeilen < MERKMAL_MINDESTZEILEN:
            _merkmal_breit = (zeilen, set())
            return _merkmal_breit[1]
        gemerkt = core.get_setting("merkmal_breit")
        if gemerkt:
            try:
                daten = json.loads(gemerkt)
                if daten.get("zeilen") == zeilen:
                    _merkmal_breit = (zeilen, set(daten["woerter"]))
                    return _merkmal_breit[1]
            except (ValueError, KeyError, TypeError):
                pass                  # unbrauchbar gemerkt – neu zählen
        zaehler: collections.Counter = collections.Counter()
        for (text,) in conn.execute(
                "SELECT merkmale FROM katalog_index WHERE item_type = 'minifig'"
                " AND merkmale <> ''"):
            zaehler.update(set(_such_woerter(text)))
    grenze = zeilen * MERKMAL_GRENZE
    worte = {w for w, n in zaehler.items() if n > grenze}
    _merkmal_breit = (zeilen, worte)
    try:
        core.set_setting("merkmal_breit", json.dumps(
            {"zeilen": zeilen, "woerter": sorted(worte)}))
    except Exception:
        pass                          # Merken ist Kür, Zählen ist Pflicht
    return worte


def _merkmale_fuer(merkmale: str, woerter: list, breit: set) -> str:
    """Die Abschnitte der Beschreibung, die für *diese* Anfrage zählen.

    Ein Abschnitt (`head green yoda s face …`) zählt mit, wenn die Anfrage
    dort etwas Eigenes trifft: ein Wort, das nicht in fast jeder
    Beschreibung steht, oder zwei Wörter zusammen. „gelber Kopf" findet
    damit den gelben Kopf; „gelb" allein findet ihn nicht, denn `yellow`
    steht in 13.209 von 19.267 Beschreibungen und sagt für sich genommen
    nichts.
    """
    if not merkmale:
        return ""
    gesucht = set(woerter)
    behalten = []
    for teil in merkmale.split(";"):
        drin = [w for w in _such_woerter(teil) if w in gesucht]
        if any(w not in breit for w in drin) or len(set(drin)) > 1:
            behalten.append(teil)
    return " ".join(behalten)


def _katalog_lauf_suchen(begriff: str, hoechstens: int = 20,
                         item_type: str = "minifig") -> list:
    """Ein einzelner Suchlauf – mit derselben Elle wie die Sammlung.

    Nicht per SQL-LIKE: `_passt` wirft Satzzeichen weg und verlangt alle
    Wörter. „c3 po" findet damit `C-3PO`, und „Knight Hunter" zieht nicht
    jeden Ritter herein. Genau daran hing 2.28.1.

    **Der Typ gehört dazu.** Im Index stehen nur Figuren. Wer oben „Set"
    eingestellt hat und trotzdem eine Figur bekommt, hat nicht gesucht,
    was er suchen wollte – und weil der Index vorzeitig zurückkehrt, fand
    die eigentliche Set-Suche gar nicht mehr statt.
    """
    woerter = _such_woerter(begriff)
    if not woerter:
        return []
    with core.db() as conn:
        # Vorauswahl **über alle Wörter**, damit nicht der ganze Index
        # durch Python muss: Bei 1.400 Figuren egal, bei allen Themen nicht.
        # Farben zählen mit: „R-3PO Protocol Droid" sagt nirgends „rot",
        # das steht nur im Bild. Deshalb greift der Vorfilter auf beides zu.
        # **Am Wortanfang, und über jedes Wort.** Zwei Fehler steckten
        # hier, beide am 21.09.2026 gemessen:
        #
        # 1. `such` klebt alle Wörter aneinander („crownkingwith"). Ein
        #    `LIKE '%king%'` traf damit auch „Markings" und „Parking" –
        #    377 Zeilen, die Vorauswahl brach bei 400 ab, und kein
        #    einziger echter König kam durch. `woerter` trägt dieselben
        #    Wörter mit Leerzeichen dazwischen; `'% king%'` trifft „King"
        #    und „Kingdom", aber nicht „Markings".
        # 2. Gefiltert wurde nur über das **längste** Wort. Bei
        #    „schwarzer ninja" war das „black", und die 400 Zeilen waren
        #    voll, bevor der erste Ninja kam.
        #
        # Jetzt muss **jedes** Wort am Wortanfang vorkommen, in Name,
        # Farben oder Merkmalen – genau das, was `_passt` gleich danach
        # verlangt. Die 400 sind damit keine Hungerfalle mehr, sondern
        # nur noch eine Obergrenze.
        #
        # **Ohne Textverkettung.** `(woerter || farben || merkmale) LIKE`
        # wäre kürzer, kostet aber je Zeile einen neuen String: gemessen
        # 146 ms statt 40. Zwei Muster je Wort tun dasselbe – `'wort%'`
        # fängt den Anfang des Feldes ab, `'% wort%'` alles Weitere.
        # **Bei mehreren Wörtern zählt auch der zusammengeklebte Text.**
        # „gold c3po" meint den `C-3PO - Pearl Light Gold`, und dessen
        # Wörter sind „c" und „3po" – „c3po" steht dort nur, wenn man alles
        # aneinanderschreibt. Erlaubt ist das nur, wenn mehrere Wörter
        # zusammen filtern: Bei **einem** Wort brächte `such` wieder
        # „Markings" für „king" herein und füllte die 400 Zeilen.
        geklebt = len(woerter) > 1
        breit = _breite_merkmalswoerter()
        # Ein einzelnes breites Wort darf gar nicht erst über die
        # Beschreibung hereinkommen; im Verbund prüft die Feinprüfung
        # abschnittsweise nach.
        bedingungen, werte = [], [item_type]
        for w in woerter:
            teil = "(woerter LIKE ? OR farben LIKE ? OR farben LIKE ?"
            werte += ["% " + w + "%", w + "%", "% " + w + "%"]
            if w not in breit or len(woerter) > 1:
                teil += " OR merkmale LIKE ? OR merkmale LIKE ?"
                werte += [w + "%", "% " + w + "%"]
            if geklebt:
                teil += " OR such LIKE ?"
                werte.append("%" + w + "%")
            bedingungen.append(teil + ")")
        spalten = ("SELECT item_no, item_type, name, jahr, img_url, farben, "
                   "category_id, merkmale FROM katalog_index")
        rows = conn.execute(
            spalten + " WHERE item_type = ? AND " + " AND ".join(bedingungen)
            + " LIMIT 400", werte).fetchall()
        # **Zweiter Griff für über Wortgrenzen hinweg.** „c3 po" meint den
        # `C-3PO`, und dessen Wörter sind „c" und „3po" – am Wortanfang
        # findet man das nie. Dafür gibt es `such`, wo alles aneinander
        # klebt. Als eigener Durchgang und nicht als ODER daneben: Sonst
        # zöge „king" über `such` wieder „Markings" herein und füllte die
        # 400 Zeilen, genau der Fehler, der hier gerade behoben wurde.
        if len(rows) < 400:
            gesehen = {(r["item_no"], r["item_type"]) for r in rows}
            ganz = _such_norm(begriff)
            rows = list(rows) + [
                r for r in conn.execute(
                    spalten + " WHERE item_type = ? AND such LIKE ?"
                    " LIMIT 400", (item_type, "%" + ganz + "%")).fetchall()
                if (r["item_no"], r["item_type"]) not in gesehen]
    treffer = []
    for r in rows:
        # Name **und** Farben als ein Text: „roter Protokolldroide" braucht
        # beides – die Art aus dem Namen, die Farbe aus dem Bild.
        #
        # **`art` steht bewusst nicht darin.** Die vom Bildmodell geratene
        # Art der Figur ist ein einziges Wort für die ganze Figur, und die
        # Kategorien sind breit genug, um ständig zu kollidieren: Am
        # 22.08.2026 lieferte „Ritter" Luke Skywalker, einen Imperial Royal
        # Guard und den siebenjährigen Boba Fett – alle drei mit
        # `art='knight'`. Das ist Greedo unter den Rittern aus 2.28.1, nur
        # durch eine andere Tür.
        #
        # Den Namen mitzugeben behebt es nicht: Gemessen an denselben drei
        # Figuren verschwand „Knight" zwar, wurde aber durch „Pilot" bzw.
        # „Soldier" ersetzt – eine andere Vermutung, die mit anderen
        # Begriffen kollidiert. Zwei von drei blieben falsch.
        #
        # Was bleibt, ist entweder Katalogwahrheit (Name) oder Beobachtetes
        # (Farben, Teilbeschreibung). Geraten wird im Index nicht mehr.
        # `art` bleibt in der Datenbank, wird aber nirgends gelesen.
        # Abschnittsweise: „head yellow eyes" zählt für „gelber Kopf",
        # aber nicht für „gelb" allein.
        merkmale = _merkmale_fuer(r["merkmale"] or "", woerter, breit)
        volltext = " ".join((r["name"] or "", r["farben"] or "", merkmale))
        if not _passt(begriff, volltext):
            continue
        # Eine gesuchte Farbe muss die Figur beschreiben, nicht ein Detail.
        rang = _farbrang(begriff, r["name"], r["farben"])
        if rang is None:
            continue
        # **Die Reihenfolge der Kriterien ist entscheidend.** Erst das
        # ganze Wort gegen den blossen Wortanfang (`Gru` vor `Grumpy`),
        # dann die Farbe (`R-3PO` mit `farben=red` vor dem Droideka mit
        # `red, gray`), erst zuletzt die Stellung im Namen. Andersherum
        # überstimmte die Stellung die Farbe, und der Droideka stand wieder
        # vor R-3PO.
        ganz_wort, stelle = _wortrang(begriff, r["name"])
        treffer.append({"_rang": (ganz_wort, rang, stelle),
                        "_kat": str(r["category_id"] or ""),
                        "item_id": r["item_no"], "item_type": r["item_type"],
                        "name": r["name"], "img_url": r["img_url"] or "",
                        "sub": str(r["jahr"] or ""), "year": r["jahr"] or 0,
                        "bricklink_url":
                            "https://www.bricklink.com/v2/catalog/"
                            "catalogitem.page?M=" + r["item_no"]})
        # **Nicht früh abbrechen.** Die Rangfolge kann nur ordnen, was
        # eingesammelt wurde: Bei „Knight" standen nach zwölf Zeilen nur
        # Knights of Ren da – die Castle-Ritter kamen in der
        # Datenbankreihenfolge später und waren nie im Rennen (28.08.2026).
        #
        # Der Vorfilter begrenzt ohnehin auf 400 Zeilen; die alle durch
        # Python zu schicken kostet nichts Messbares.
    # **Katalogwahrheit vor Modellzusammenfassung.** „roter droide" fand 30
    # Droiden mit Rot – darunter den Droideka „Copper Top" (kupferrote
    # Kuppel) und R7-A7 (rote Markierungen). Beide führen `red` in `farben`,
    # und das ist nicht falsch. Nur stand es gleichauf mit den Figuren, die
    # „Red" im **Namen** tragen (28.08.2026).
    # **Wo ein Begriff zu Hause ist, verrät die Häufigkeit.** „Knight"
    # trifft 274 Figuren in der Kategorie 9 (Castle) und 10 bei Star Wars.
    # Wer „Ritter" tippt, meint die 274 – nicht `Knight of Ren`. Das
    # braucht kein Wissen über Themen: Die Menge sagt es selbst
    # (28.08.2026).
    haeufig = collections.Counter(x["_kat"] for x in treffer if x["_kat"])
    treffer.sort(key=lambda x: (x["_rang"][0],
                                -haeufig.get(x["_kat"], 0),
                                x["_rang"][1], x["_rang"][2]))
    for x in treffer:
        del x["_rang"]
        del x["_kat"]
    return treffer[:hoechstens]


@app.get("/api/settings/begriffe")
def get_begriffe(q: str = "", nur: str = "", limit: int = BEGRIFFE_SEITE,
                 offset: int = 0, user: dict = Depends(admin_user)):
    """Was die Suche gelernt hat – von Hand Gepflegtes zuerst.

    Sichtbar zu machen ist der halbe Zweck: Bis 2.31.0 lag diese Zuordnung
    nur im Arbeitsspeicher, und man konnte nicht nachsehen, warum „roter
    c3po" ausgerechnet C-3PO-Varianten ergab.

    **Seitenweise und durchsuchbar**, nicht am Stück: Die Liste wächst mit
    jedem Suchlauf, und ein geplanter Durchlauf über die BrickLink-Nummern
    brächte Tausende Zeilen auf einen Schlag. Vollständig ausgegeben würde
    sie die Einstellungen unbrauchbar machen – und die Antwort nebenbei
    megabyteweise aufblähen.

    Gesucht wird in beiden Richtungen: „ritter" findet man über den
    deutschen Begriff, „Knight" über das, was dabei herauskommt.
    """
    limit = max(1, min(limit, 200))
    offset = max(0, offset)
    wo, werte = [], []
    if q.strip():
        wo.append("(begriff LIKE ? OR begriffe LIKE ?)")
        werte += ["%" + q.strip() + "%"] * 2
    if nur in ("hand", "ki"):
        wo.append("quelle = ?")
        werte.append(nur)
    bedingung = (" WHERE " + " AND ".join(wo)) if wo else ""
    with core.db() as conn:
        gesamt = conn.execute("SELECT COUNT(*) AS n FROM suchbegriffe"
                              + bedingung, werte).fetchone()["n"]
        # Die beiden Zahlen für die Übersicht gelten immer für alles, nicht
        # für die gefilterte Sicht – sonst sagt „12 eigene" plötzlich etwas
        # anderes, nur weil jemand etwas ins Suchfeld getippt hat.
        alle = conn.execute("SELECT COUNT(*) AS n, "
                            "SUM(quelle = 'hand') AS eigene "
                            "FROM suchbegriffe").fetchone()
        rows = conn.execute(
            "SELECT begriff, begriffe, quelle, created_at FROM suchbegriffe"
            + bedingung + " ORDER BY quelle = 'ki', begriff LIMIT ? OFFSET ?",
            werte + [limit, offset]).fetchall()
    return {"begriffe": [{"begriff": r["begriff"],
                          "begriffe": json.loads(r["begriffe"]),
                          "quelle": r["quelle"],
                          "created_at": r["created_at"]} for r in rows],
            "gefunden": gesamt,
            "mehr": offset + len(rows) < gesamt,
            "gesamt": alle["n"] or 0,
            "eigene": alle["eigene"] or 0}


@app.post("/api/settings/begriffe")
def set_begriff(body: BegriffBody, user: dict = Depends(admin_user)):
    """Eine Zeile von Hand eintragen oder korrigieren.

    `quelle = 'hand'`, damit das Modell sie nicht wieder überschreibt – und
    damit sie auch dann gilt, wenn gar keine KI eingerichtet ist.
    """
    liste = [t.strip() for t in body.begriffe.split(",") if t.strip()][:8]
    if not liste:
        raise HTTPException(400, "Mindestens ein Begriff, mit Komma getrennt")
    integrations.begriffe_merken(body.begriff, liste, "hand")
    integrations._begriff_cache.pop(body.begriff.casefold().strip(), None)
    return {"ok": True}


@app.delete("/api/settings/begriffe/{begriff}")
def del_begriff(begriff: str, user: dict = Depends(admin_user)):
    with core.db() as conn:
        cur = conn.execute("DELETE FROM suchbegriffe WHERE begriff = ?",
                           (begriff.casefold().strip(),))
    gemerkt = integrations._begriff_cache.pop(begriff.casefold().strip(), None)
    if cur.rowcount == 0 and gemerkt is None:
        raise HTTPException(404, "Begriff nicht gefunden")
    return {"ok": True}


@app.get("/api/settings/ollama/models")
def ollama_models(url: str = "", user: dict = Depends(admin_user)):
    """Die auf dem Server liegenden Modelle zur Auswahl anbieten.

    Vorher stand hier ein leeres Textfeld, in das man den Namen exakt so
    tippen musste, wie Ollama ihn führt – `qwen2.5:14b`, nicht `qwen2.5-14b`
    und nicht `qwen 2.5`. Ein Tippfehler sah aus wie ein kaputter Dienst:
    Die Verbindung stand, nur das Modell gab es nicht.

    `url` fragt eine noch nicht gespeicherte Adresse ab – sonst müsste man
    erst sichern, um zu sehen, was zur Wahl steht.
    """
    url = (url or "").strip()
    if url and not re.match(r"^https?://", url):
        raise HTTPException(400, "Die Adresse muss mit http:// oder https:// "
                                 "beginnen")
    d = integrations.ollama_modelle(url)
    # Die Bildmodelle sind seit 2.41.0 weg: Bilder sieht sich der Hub an,
    # nicht mehr jede Instanz. Was hier bleibt, übersetzt Suchbegriffe.
    return {"models": d["models"],
            "vision": d["vision"],
            "current": integrations.ollama_setting("ollama_model"),
            "default_model": integrations.OLLAMA_STD_MODELL}


@app.post("/api/settings/ollama/test")
def test_ollama(user: dict = Depends(admin_user)):
    """Einmal wirklich fragen statt nur die Adresse anzuschauen.

    Geprüft wird mit einem festen deutschen Begriff: Kommt „Knight" zurück,
    stimmen Adresse, Modell und Antwortform.
    """
    if not integrations.ollama_enabled():
        return {"ok": False, "info": "Keine Adresse hinterlegt"}
    begriffe = integrations.ollama_begriffe("Ritter")
    if not begriffe:
        return {"ok": False,
                "info": f"{integrations.ollama_modell()} antwortet nicht "
                        "(Adresse, Modellname oder Dienst prüfen)"}
    return {"ok": True,
            "info": f"Verbunden mit {integrations.ollama_modell()} – "
                    f"„Ritter“ ergibt: {', '.join(begriffe)}"}


def fehlertext(e: Exception, limit: int = 200) -> str:
    """Ausnahme als Satz für die Oberfläche.

    Ohne Netz stand dort bisher die rohe Python-Meldung –
    „HTTPSConnectionPool(host='api.bricklink.com', …): ProxyError …“
    (Gesamttest 26.09.2026). Netzwerkfehler bekommen einen verständlichen
    Satz; alles andere läuft wie bisher durch `scrub`.
    """
    if isinstance(e, requests.exceptions.Timeout):
        return "Keine Antwort – der Dienst hat sich nicht rechtzeitig gemeldet."
    if isinstance(e, requests.exceptions.ConnectionError):
        return ("Keine Verbindung – der Dienst ist gerade nicht erreichbar "
                "(Netzwerk oder Dienst gestört).")
    return scrub(str(e), limit)


def scrub(msg: str, limit: int = 200) -> str:
    """Geheimnisse aus Fehlermeldungen entfernen, bevor sie nach außen gehen.

    Der Bezugspunkt ist `GEHEIME_SETTINGS` – **eine** Liste, nicht mehrere
    verstreute Sonderfälle. Vorher deckte diese Funktion nur die
    API-Schlüssel und den GitHub-Token ab; der Hub-Token, der private
    Hub-Schlüssel und der Push-Schlüssel wären in einer Fehlermeldung
    stehen geblieben – und die kann als Issue öffentlich werden.
    """
    for name in integrations.GEHEIME_SETTINGS:
        wert = core.get_setting(name)
        if not wert and name in integrations.SETTING_ENV:
            wert = integrations.setting(name)
        # Kurze Werte nicht ersetzen: Ein zweistelliges „Geheimnis" käme in
        # jedem zweiten Wort vor und machte die Meldung unlesbar.
        if wert and len(wert) >= 8:
            msg = msg.replace(wert, "***")
    return msg[:limit]


@app.post("/api/settings/test")
def test_settings(user: dict = Depends(admin_user)):
    results = {}
    if integrations.bricklink_enabled():
        try:
            item = integrations.bricklink_item("minifig", "sw0815")
            results["bricklink"] = {"ok": True,
                                    "info": f'Verbunden – Test: {item["name"]}'}
        except Exception as e:
            results["bricklink"] = {"ok": False, "info": fehlertext(e)}
    else:
        missing = integrations.bricklink_missing()
        results["bricklink"] = {
            "ok": False,
            "info": "Keine Schlüssel hinterlegt" if len(missing) == 4
                    else "Es fehlt noch: " + ", ".join(missing)}
    if integrations.rebrickable_enabled():
        try:
            hits = integrations.search_catalog("stormtrooper", "minifig",
                                               page=1, page_size=1)
            results["rebrickable"] = {"ok": True,
                                      "info": f"Verbunden – {hits['count']} "
                                              "Treffer im Test"}
        except Exception as e:
            results["rebrickable"] = {"ok": False, "info": fehlertext(e)}
    else:
        results["rebrickable"] = {"ok": False, "info": "Kein Schlüssel hinterlegt"}
    # Den Preisdienst nur melden, wenn er gewählt ist. Wer mit eigenem
    # Schlüssel arbeitet, soll beim Test kein rotes Kreuz für einen Dienst
    # sehen, den er gar nicht nutzt.
    if hubpreise.an():
        st = hubpreise.status()
        results["preisdienst"] = (
            {"ok": True, "info": f"{st['saetze']} Preise geladen",
             # Die Zahl einzeln, damit die Oberfläche den Satz übersetzen
             # kann – fertig mit Zahl findet ihn kein Wörterbuch.
             "anzahl": st["saetze"]}
            if st["saetze"] else
            {"ok": False, "info": "Noch keine Preise geladen"})
    return results


class SuggestInfoItem(BaseModel):
    item_id: str = Field(min_length=1, max_length=60)
    item_type: str = Field(default="minifig", pattern=ITEM_TYPE_RE)


class SuggestInfoBody(BaseModel):
    # Die Grundangaben (vorhanden? gemerkt? in welchen eigenen Sets?) sind
    # reine SQLite-Abfragen und dürfen für alle sichtbaren Treffer kommen.
    # Die teuren BrickLink-Details bleiben unabhängig davon gedeckelt.
    items: list[SuggestInfoItem] = Field(max_length=60)


FIG_SETS_TTL = 30 * 86400
COLORS_TTL = 90 * 86400
_category_cache: dict = {"at": 0, "map": {}}


def _bl_category_map() -> dict:
    """BrickLink-Kategorien {id: (Name, Eltern-ID)}, wie die Farben gecacht."""
    now = int(time.time())
    if _category_cache["map"] and now - _category_cache["at"] < COLORS_TTL:
        return _category_cache["map"]
    raw = core.get_setting("bl_categories")
    if raw:
        try:
            obj = json.loads(raw)
            if obj.get("map") and now - obj.get("at", 0) < COLORS_TTL:
                _category_cache.update(at=obj["at"], map=obj["map"])
                return _category_cache["map"]
        except ValueError:
            pass
    try:
        cmap = integrations.bricklink_categories()
    except Exception:
        return _category_cache["map"] or {}
    _category_cache.update(at=now, map=cmap)
    core.set_setting("bl_categories", json.dumps({"at": now, "map": cmap}))
    return cmap


def _top_category(cat_id: str) -> str | None:
    """Oberste Kategorie zu einer ID – das ist das Thema (z. B. „Star Wars")."""
    cmap = _bl_category_map()
    seen = set()
    cur = str(cat_id)
    while cur and cur in cmap and cur not in seen:
        seen.add(cur)
        name, parent = cmap[cur]
        if not parent or parent in ("0", "") or parent not in cmap:
            # Auch hier entmaskieren: In einer schon gespeicherten
            # Kategorieliste steckt noch „LEGO Ideas &#40;CUUSOO&#41;".
            return html.unescape(name) if name else None
        cur = parent
    return None


def _theme_aus_figuren(set_no: str) -> str | None:
    """Thema eines Sets aus den Figuren, die drinstecken.

    Der Weg über die BrickLink-Kategorie versagt vereinzelt: Die Kategorie-ID
    eines Sets taucht nicht immer in der Kategorieliste auf, und dann bleibt
    die Kette gleich am ersten Glied stehen. Genau ein Set stand deshalb unter
    „Ohne Thema", während 787 andere richtig einsortiert waren.

    Die Figuren wissen es aber ohnehin: `sw0xxx` heißt Star Wars, ganz ohne
    Abruf. Es zählt, was am häufigsten vorkommt – ein Set mit sechs
    Star-Wars-Figuren und einer Sammelfigur ist Star Wars.
    """
    with core.db() as conn:
        figs = [r["fig_no"] for r in conn.execute(
            "SELECT fig_no FROM set_contents WHERE set_no = ?", (set_no,))]
    if not figs:
        return None
    zaehler: dict = {}
    for f in figs:
        t = themes.from_minifig_number(f)
        if t:
            zaehler[t] = zaehler.get(t, 0) + 1
    if not zaehler:
        return None
    return max(zaehler.items(), key=lambda kv: kv[1])[0]


def _bl_teil(item_id: str) -> tuple:
    """Katalogeintrag eines Teils holen – notfalls über die andere Nummer.

    Die beiden Kataloge zählen Bedruckungen unterschiedlich: Bei Rebrickable
    heißt der Gungan-Schild `2586pr0028`, bei BrickLink `2586ps1`. Wer mit der
    einen Nummer beim anderen anfragt, bekommt nichts – **und zwar für alles**:
    weder Zweitnummer noch Kategorie. Deshalb wird die Nummer **einmal**
    geklärt und danach für beides verwendet.

    Zurück kommt (Nummer, Daten) – Daten ist None, wenn der Katalog nichts
    hergibt.
    """
    if not integrations.bricklink_enabled():
        return item_id, None
    nummern = [item_id]
    if integrations.rebrickable_enabled():
        try:
            bl = integrations.bricklink_nummer_fuer_teil(item_id)
        except Exception:
            bl = ""
        if bl and bl != item_id:
            nummern.append(bl)
    for nr in nummern:
        try:
            return nr, integrations.bricklink_item("part", nr)
        except Exception:
            continue
    return item_id, None


def _thema_aus_zweitnummer(item_id: str, daten: dict | None = None) -> str | None:
    """Thema eines **Teils** über seine Zweitnummer im BrickLink-Katalog.

    Die Kategorie eines Teils sagt nichts über das Thema: BrickLink sortiert
    Teile nach Form („Minifigure, Utensil, Decorated"). Bedruckte Teile tragen
    dort aber oft eine zweite Nummer – die der Figur, zu der sie gehören. Beim
    Karbonitblock steht `sw0978` daneben, und `sw…` heißt Star Wars.

    Nicht jedes Teil hat eine: Der Gungan-Schild `2586ps1` steht dort ohne.
    Dann bleibt die Kategorie – siehe `_theme_nachschlagen`.
    """
    d = daten if daten is not None else _bl_teil(item_id)[1]
    if not d:
        return None
    for stueck in re.split(r"[,;\s]+", d.get("alternate_no") or ""):
        thema = themes.from_minifig_number(stueck.strip())
        if thema:
            return thema
    return None


def _theme_nachschlagen(item_id: str, item_type: str) -> str | None:
    """Thema für Sets und Teile – erst BrickLink, dann die eigenen Daten.

    Der Rückfall über die Figuren steht **außerhalb** der BrickLink-Prüfung:
    Er braucht keinen Abruf, die Set-Inhalte liegen längst hier. Stand er
    innerhalb, blieb ein Set ohne Thema, sobald die Schlüssel fehlten oder
    abgelaufen waren – obwohl die Antwort in der eigenen Datenbank stand.
    """
    if item_id.startswith(("fig-", "manuell-", "custom-")):
        return None
    thema = None
    nummer, daten = (item_id, None)
    if (item_type or "").lower() == "part":
        # Nummer einmal klären, dann für beide Wege benutzen.
        nummer, daten = _bl_teil(item_id)
        # Zuerst die Zweitnummer: Sie nennt ein echtes Thema („Star Wars"),
        # während die Kategorie nur die Form beschreibt („Minifigure, Shield").
        thema = _thema_aus_zweitnummer(nummer, daten)
    if not thema and integrations.bricklink_enabled():
        cid = daten.get("category_id") if daten else None
        if cid is None:
            try:
                cid = integrations.bricklink_category_id(item_type, nummer)
            except Exception:
                cid = None
        thema = _top_category(cid) if cid else None
    if not thema and (item_type or "").lower() == "set":
        thema = _theme_aus_figuren(item_id)
    return thema


# Alter Name, damit Bestandsaufrufe (und Tests) weiter funktionieren.
_theme_from_bricklink = _theme_nachschlagen
_color_cache = {"at": 0, "map": {}}


def _bl_color_map() -> dict:
    """BrickLink-Farben {id: name}, im Speicher und in settings gecacht.
    Bei Problemen (kein Schlüssel, API weg) lieber leer als laut."""
    now = int(time.time())
    if _color_cache["map"] and now - _color_cache["at"] < COLORS_TTL:
        return _color_cache["map"]
    raw = core.get_setting("bl_colors")
    if raw:
        try:
            obj = json.loads(raw)
            if obj.get("map") and now - obj.get("at", 0) < COLORS_TTL:
                _color_cache.update(at=obj["at"], map=obj["map"])
                return _color_cache["map"]
        except ValueError:
            pass
    try:
        cmap = integrations.bricklink_colors()
    except Exception:
        # abgelaufener Cache ist besser als gar keine Namen
        return _color_cache["map"] or (json.loads(raw)["map"] if raw else {})
    _color_cache.update(at=now, map=cmap)
    core.set_setting("bl_colors", json.dumps({"at": now, "map": cmap}))
    return cmap


def _fill_part_colors(parts: list) -> list:
    """Fehlende Farbnamen aus der BrickLink-Farbtabelle ergänzen."""
    if not any(not p.get("color_name") for p in parts):
        return parts
    cmap = _bl_color_map()
    for p in parts:
        if not p.get("color_name"):
            p["color_name"] = cmap.get(str(p.get("color_id")), "")
    return parts


def _fig_sets_cached(fig_no: str) -> list:
    """Alle Sets einer Figur, mit 30-Tage-Cache in der DB."""
    now = int(time.time())
    with core.db() as conn:
        row = conn.execute("SELECT data, fetched_at FROM fig_sets "
                           "WHERE fig_no = ?", (fig_no,)).fetchone()
    if row and now - row["fetched_at"] < FIG_SETS_TTL:
        try:
            return json.loads(row["data"])
        except ValueError:
            pass
    sets = integrations.bricklink_supersets(fig_no)
    with core.db() as conn:
        conn.execute(
            "INSERT INTO fig_sets (fig_no, data, fetched_at) VALUES (?, ?, ?) "
            "ON CONFLICT(fig_no) DO UPDATE SET data = excluded.data, "
            "fetched_at = excluded.fetched_at",
            (fig_no, json.dumps(sets), now))
    return sets


@app.get("/api/fig_sets/{fig_no}")
def fig_sets(fig_no: str, user: dict = Depends(current_user)):
    """Alle Sets, in denen diese Figur vorkommt (BrickLink-Supersets) – auch
    solche, die man selbst nicht besitzt. Ohne BrickLink-Nummer oder -Schlüssel
    gibt es nichts zu holen."""
    if fig_no.startswith(("fig-", "manuell-", "custom-")):
        return {"sets": []}
    # Zuerst die Teiledatei des Katalogdienstes (13.10.2026): kein BrickLink-
    # Abruf, und sie kennt auch ganz neue Figuren, die BrickLink noch keinem
    # Set zugeordnet hat. Im Wirkbetrieb wollen wir von der API weg.
    aus_datei = figurteile.sets_aus_datei(fig_no)
    if aus_datei:
        return {"sets": aus_datei}
    if not integrations.bricklink_enabled():
        return {"sets": []}
    try:
        return {"sets": _fig_sets_cached(fig_no)}
    except Exception:
        return {"sets": []}


def _fig_parts_cached(fig_no: str) -> list:
    """Teile einer Figur, mit 30-Tage-Cache in der DB (analog fig_sets)."""
    now = int(time.time())
    with core.db() as conn:
        row = conn.execute("SELECT data, fetched_at FROM fig_parts "
                           "WHERE fig_no = ?", (fig_no,)).fetchone()
    if row and now - row["fetched_at"] < FIG_SETS_TTL:
        try:
            return json.loads(row["data"])
        except ValueError:
            pass
    parts = integrations.bricklink_minifig_parts(fig_no)
    with core.db() as conn:
        conn.execute(
            "INSERT INTO fig_parts (fig_no, data, fetched_at) VALUES (?, ?, ?) "
            "ON CONFLICT(fig_no) DO UPDATE SET data = excluded.data, "
            "fetched_at = excluded.fetched_at",
            (fig_no, json.dumps(parts), now))
    return parts


@app.get("/api/fig_parts/{fig_no}")
def fig_parts(fig_no: str, user: dict = Depends(current_user)):
    """Aus welchen Teilen besteht diese Minifigur? (BrickLink-Subsets,
    30-Tage-Cache). Ohne BrickLink-Nummer oder -Schlüssel gibt es nichts."""
    # Zuerst die Teiledatei (3.9.0): Sie kostet kein BrickLink und geht
    # auch ohne Schlüssel.
    d = figurteile.aus_datei(fig_no)
    if d is not None:
        return {"items": d["teile"]}
    if fig_no.startswith(("fig-", "manuell-", "custom-")) \
            or not integrations.bricklink_enabled():
        return {"items": []}
    try:
        return {"items": _fill_part_colors(_fig_parts_cached(fig_no))}
    except LookupError as e:
        raise HTTPException(404, str(e))
    except requests.Timeout:
        raise HTTPException(504, "BrickLink antwortet nicht")
    except requests.HTTPError as e:
        # Ohne eigenen Zweig fiele auch das in „nicht erreichbar" – ein 404
        # heißt aber nur: zu dieser Figur führt BrickLink keine Teile.
        code = e.response.status_code if e.response is not None else 0
        if code == 404:
            raise HTTPException(404, "BrickLink führt zu dieser Figur keine Teile")
        raise HTTPException(502, f"BrickLink-Fehler ({code})")
    except requests.RequestException:
        raise HTTPException(502, "BrickLink nicht erreichbar")


# Wie viele Vorschläge einen **teuren** Abruf bekommen – Jahr, Preise und
# Set-Zugehörigkeit von BrickLink, bis zu drei Anfragen je Artikel.
#
# **Die Zahl muss zur Seitengröße der Oberfläche passen.** Bis zum
# 22.09.2026 standen hier 5 und dort 8: Die Oberfläche setzte acht Karten
# auf „lade Jahr & Preise …", bekam für fünf etwas und räumte bei den
# übrigen den Hinweis kommentarlos wieder weg. Sichtbar wurde es an „gelber
# Umhang" – fünf Karten mit Preis, fünf ohne, obwohl BrickLink für alle
# etwas hat.
#
# Jetzt sind es zehn, so viele wie eine Seite zeigt (`SEITE` in app.js).
# Das kostet Kontingent: bis zu 30 BrickLink-Abrufe je Suche, gedeckt aus
# der Rücklage von 900 am Tag (siehe `BRICKLINK_RUECKLAGE`). Die
# Preisabfrage hat einen eigenen Zwischenspeicher, wiederholte Suchen nach
# demselben Begriff kosten also nichts.
SUGGEST_DETAIL_MAX = 10


@app.post("/api/suggest_info")
def suggest_info(body: SuggestInfoBody, detail: int = 0,
                 user: dict = Depends(current_user)):
    """Vorschläge anreichern: schon vorhanden? Jahr? Ø-Preise?"""
    out = {}
    with core.db() as conn:
        for it in body.items:
            row = conn.execute(
                "SELECT COALESCE(SUM(quantity), 0) AS quantity, MAX(year) "
                "AS year, MAX(price_new) AS price_new, MAX(price_used) "
                "AS price_used FROM collection "
                "WHERE item_id = ? AND item_type = ?",
                (it.item_id, it.item_type)).fetchone()
            info = {"owned": row["quantity"] if row else 0}
            if row and not (row["price_new"] or row["price_used"]):
                # Nicht in der Sammlung, aber auf Wunsch- oder Einkaufsliste:
                # Deren gespeicherte Preise gelten auch hier. Der Steckbrief
                # sagte sonst „nichts verkauft“, während die Wunschkarte
                # daneben Preise zeigte (Gesamttest 26.09.2026).
                row = conn.execute(
                    "SELECT MAX(quantity) AS quantity, MAX(year) AS year, "
                    "MAX(price_new) AS price_new, MAX(price_used) AS price_used "
                    "FROM (SELECT ? AS quantity, year, price_new, price_used "
                    "FROM wanted WHERE item_id = ? AND item_type = ? "
                    "UNION ALL SELECT ?, year, price_new, price_used "
                    "FROM shopping_items WHERE item_id = ? AND item_type = ?)",
                    (row["quantity"], it.item_id, it.item_type,
                     row["quantity"], it.item_id, it.item_type)).fetchone() or row
            wrow = conn.execute(
                "SELECT 1 FROM wanted WHERE item_id = ? AND item_type = ?",
                (it.item_id, it.item_type)).fetchone()
            info["wanted"] = bool(wrow)
            lrows = conn.execute(
                "SELECT DISTINCT l.name FROM shopping_items i "
                "JOIN shopping_lists l ON l.id = i.list_id "
                "WHERE i.item_id = ? AND i.item_type = ? "
                "AND i.done = 0 AND l.archived = 0",
                (it.item_id, it.item_type)).fetchall()
            if lrows:
                info["on_lists"] = [r["name"] for r in lrows]
            # **Der Zustand des Sets gehört dazu.** Ein neues, ungeöffnetes
            # Set enthält seine Figuren noch – ein gebrauchtes in aller
            # Regel nicht mehr, denn wer ein Set mit Figuren kauft, trägt
            # die Figuren einzeln ein. Ohne diese Angabe kann der
            # Live-Scanner beides nicht unterscheiden (30.08.2026).
            #
            # Als **viertes** Feld angehängt: Wer nur drei liest, bekommt
            # weiterhin genau das, was er bisher bekam.
            srow = conn.execute(
                "SELECT GROUP_CONCAT(c2.item_id || '|' || c2.name || '|' || "
                "sc.qty || '|' || c2.condition, ';;') AS s "
                "FROM set_contents sc JOIN collection c2 "
                "ON c2.item_type = 'set' AND c2.item_id = sc.set_no "
                "WHERE sc.fig_no = ?", (it.item_id,)).fetchone()
            if srow and srow["s"]:
                info["in_sets"] = srow["s"]
            if row:   # gespeicherte Werte sofort wiederverwenden
                if row["year"]:
                    info["year"] = row["year"]
                if row["price_new"]:
                    info["new"] = row["price_new"]
                if row["price_used"]:
                    info["used"] = row["price_used"]
            out[it.item_id] = info

    # Auch mit dem Preisdienst: Sonst stand bei jedem Treffer „noch kein
    # Preis im Preisdienst“, obwohl der Abzug den Preis hatte (10.12.2026,
    # Gesamttest Windows 0.10.0, sw0010 im Live-Scanner).
    if detail and integrations.preise_moeglich():
        nur_hub = not integrations.bricklink_enabled()

        def enrich(it):
            info = out[it.item_id]
            if nur_hub:
                pass   # Sets und Jahr gibt es nur mit eigenem Schlüssel
            elif it.item_type == "minifig":
                try:
                    info["all_sets"] = _fig_sets_cached(it.item_id)[:12]
                except Exception:
                    pass
            if "year" not in info and not nur_hub:
                try:
                    bl = integrations.bricklink_item(it.item_type, it.item_id)
                    if bl.get("year"):
                        info["year"] = bl["year"]
                except Exception:
                    pass
            for cond, key in (("N", "new"), ("U", "used")):
                if key in info:
                    continue
                try:
                    pg = integrations.price_guide(it.item_type, it.item_id,
                                                  cond, use_cache=True)
                    if pg.get("avg"):
                        info[key] = float(pg["avg"])
                except Exception:
                    pass

        todo = [it for it in body.items
                if not it.item_id.startswith(("fig-", "manuell-", "custom-"))
                and not all(k in out[it.item_id] for k in ("year", "new", "used"))
                ][:SUGGEST_DETAIL_MAX]
        if todo:
            from concurrent.futures import ThreadPoolExecutor
            with ThreadPoolExecutor(max_workers=5) as pool:
                list(pool.map(enrich, todo))
    return out


# ---------------------------------------------------------------- Scan

# Brickognize stellt seine Erkennung kostenlos bereit – ein einzelner Dienst,
# keine bezahlte Schnittstelle. Ein Foto kostet normalerweise eine Anfrage, mit
# Ausschnitten ein paar mehr. Was hier verhindert wird, ist der Ausreißer: eine
# Schleife, die aus einem Regalfoto vierzig Anfragen im Sekundentakt macht.
# Die Grenze sitzt bewusst **hier** und nicht nur in der Oberfläche – sie gilt
# damit für alle Benutzer der Instanz und auch dann, wenn jemand am Browser
# vorbei anfragt.
SCAN_FENSTER = 60           # Sekunden
SCAN_MAX = 40               # Anfragen je Fenster, über die ganze Instanz
_scan_zeiten: list = []
_scan_sperre = threading.Lock()


def _scan_kontingent() -> None:
    """Eine Anfrage buchen – oder mit 429 abweisen."""
    jetzt = time.time()
    with _scan_sperre:
        while _scan_zeiten and jetzt - _scan_zeiten[0] > SCAN_FENSTER:
            _scan_zeiten.pop(0)
        if len(_scan_zeiten) >= SCAN_MAX:
            # Bewusst ohne eingesetzte Sekundenzahl: Der Satz ist der
            # Übersetzungsschlüssel, und ein eingebauter Zahlenwert fände dort
            # nie seine Entsprechung.
            raise HTTPException(429, "Zu viele Erkennungen in kurzer Zeit. Der "
                                     "Dienst wird kostenlos bereitgestellt – "
                                     "bitte eine Minute warten.")
        _scan_zeiten.append(jetzt)


@app.post("/api/scan")
def scan(file: UploadFile = File(...), nur_figuren: bool = Form(False),
         user: dict = Depends(current_user)):
    raw = file.file.read()
    if not raw:
        raise HTTPException(400, "Kein Bild empfangen")
    if len(raw) > 25 * 1024 * 1024:
        raise HTTPException(413, "Bild zu groß (max. 25 MB)")
    # Sammelfiguren-Schachtel? Der Data-Matrix-Code verrät die Figur – dann
    # geht das Foto gar nicht erst zu Brickognize (siehe cmf.py) und zählt
    # auch nicht gegen dessen Bremse.
    gelesen = cmf.lesen(raw)
    if gelesen:
        return _schachtel_antwort(cmf.nachschlagen(gelesen[0]), gelesen[1])
    _scan_kontingent()
    try:
        result = integrations.recognize(raw, nur_figuren=nur_figuren)
    except requests.Timeout:
        raise HTTPException(504, "Brickognize antwortet nicht – später erneut versuchen")
    except requests.RequestException as e:
        raise HTTPException(502, f"Erkennung fehlgeschlagen: {fehlertext(e)}")
    except Exception:
        raise HTTPException(400, "Bild konnte nicht verarbeitet werden")
    return result


def _schachtel_antwort(fund: dict, roh: str = "") -> dict:
    """Antwort auf einen gelesenen Schachtel-Code, im Format von `/api/scan`.

    Unbekannt heißt: keine Treffer, und die Oberfläche bietet das Anlernen
    an. Das Foto geht auch dann nicht zu Brickognize – auf der Schachtel ist
    keine Figur zu sehen, nur ihr Code.
    """
    schachtel = {"code": fund["code"], "roh": roh,
                 "bekannt": bool(fund["item_no"]),
                 "quelle": fund["quelle"],
                 "liste_fehlt": bool(fund.get("liste_fehlt"))}
    items = [cmf.treffer(fund["item_no"])] if fund["item_no"] else []
    return {"items": items, "schachtel": schachtel}


class SchachtelBody(BaseModel):
    code: str = Field(min_length=6, max_length=200)
    roh: str = Field(default="", max_length=200)


@app.post("/api/cmf/nachschlagen")
def cmf_nachschlagen(body: SchachtelBody, user: dict = Depends(current_user)):
    """Einen schon gelesenen Code erneut nachschlagen – mit frisch geholter
    Liste. Für „Code-Liste wird geladen …“, ohne die Schachtel neu zu
    fotografieren."""
    code = cmf.schluessel(body.code)
    if not code:
        raise HTTPException(400, "Kein gültiger Schachtel-Code")
    return _schachtel_antwort(cmf.nachschlagen(code, erzwingen=True), body.roh)


class SchachtelLernenBody(SchachtelBody):
    item_no: str = Field(min_length=4, max_length=20)


@app.post("/api/cmf/lernen")
def cmf_lernen(body: SchachtelLernenBody, user: dict = Depends(current_user)):
    """Eine unbekannte Schachtel anlernen: Code → Sammelfigur (nur col…)."""
    try:
        r = cmf.lernen(body.code, body.item_no, body.roh)
    except ValueError as e:
        raise HTTPException(400, str(e))
    return {**r, "items": [cmf.treffer(r["item_no"])]}


class CmfTeilenBody(BaseModel):
    an: bool


@app.post("/api/settings/cmf_teilen")
def set_cmf_teilen(body: CmfTeilenBody, user: dict = Depends(admin_user)):
    """„Gelernte Schachtel-Codes teilen“ – für die ganze Instanz.

    Ausgeschaltet voreingestellt, wie in der iOS-App: „später auf die teilen
    (natürlich nur mit Zustimmung)“ (Sven). Eingeschaltet geht beim Anlernen
    nur Code und Figurnummer an den Hub, ohne Namen.
    """
    core.set_setting("cmf_teilen", "1" if body.an else "0")
    return {"ok": True, "an": body.an}


# ------------------------------------------------- Eigene Bilder (Custom)

def _uploads_dir() -> str:
    """Ordner für selbst hochgeladene Bilder – liegt neben der Datenbank,
    landet damit automatisch im Docker-Volume."""
    d = os.path.join(os.path.dirname(core.DB_PATH), "uploads")
    os.makedirs(d, exist_ok=True)
    return d


# --------------------------------------------- Katalogbilder auf der Instanz
#
# Gespeichert war bisher nur die *Adresse* eines Katalogbildes; geholt hat es
# der Browser bei BrickLink, Rebrickable oder Brickognize. Dorthin ging zwar
# nichts aus der Sammlung, aber eben doch bei jedem Blättern ein Abruf – und
# die Adresse nennt die Teilenummer. Wer die Instanz betreibt, damit die Daten
# zu Hause bleiben, erwartet das nicht.
#
# Deshalb holt der Server das Bild einmal, verkleinert es und legt es neben
# der Datenbank ab. Danach fragt der Browser nur noch die eigene Instanz.
# Bewusst eng gehalten: nur Artikel, die wirklich in der Sammlung stehen,
# nur verkleinert, kein Abzug des Katalogs.

# **800, nicht mehr 400.** Der alte Wert stand da mit dem Vermerk „reicht
# für Karte und Popup" – und das stimmte, solange das Popup eine Briefmarke
# von 72 px neben dem Namen zeigte. Seit es mit dem Bild über die volle
# Breite aufmacht, sind es auf dem Telefon 375 Punkte und auf einem
# Retina-Schirm damit 750 echte Bildpunkte; am Rechner bis zu 1280. Ein auf
# 400 verkleinertes Bild wird dort hochgerechnet und sieht ausgefranst aus.
#
# Bereits abgelegte 400er werden von selbst ersetzt: beim Aufrufen eines
# Artikels (`_bild_nachschaerfen`) und im Rutsch über „Bilder holen" in den
# Einstellungen, das sie seit 2.88.15 als offen zählt.
#
# **Das kostet kein BrickLink-Kontingent.** Bilder kommen von den CDNs
# (`img.bricklink.com`, `cdn.rebrickable.com`); das Tageslimit von 5000
# gilt für `api.bricklink.com`. Bis 2.88.14 stand hier das Gegenteil – und
# dieses falsche Argument hatte den Sammellauf verhindert.
BILD_KANTE = 800


def _katalog_dir() -> str:
    d = os.path.join(os.path.dirname(core.DB_PATH), "catalog")
    os.makedirs(d, exist_ok=True)
    return d


def _katalog_name(url: str) -> str:
    """Dateiname für eine Bildadresse.

    Über `_img_key` fallen die verschiedenen BrickLink-Endpunkte derselben
    Figur zusammen – ein Motiv, eine Datei. Der Schlüssel der Instanz geht in
    den Hash ein: Sonst könnte jemand, der die App im Netz erreicht, aus einer
    Teilenummer den Dateinamen ausrechnen und so erfahren, was hier steht.
    """
    roh = (_img_key(url) + "|" + core.SECRET_KEY).encode()
    return hashlib.sha256(roh).hexdigest() + ".jpg"


def _temp_name(pfad: str, endung: str) -> str:
    """Zwischendatei für einen Abruf – je Faden eine eigene.

    Bis 3.8.1 trug sie nur die Prozessnummer. Holten zwei Fäden desselben
    Prozesses dasselbe Bild – `/catalog` und der Hintergrundabruf beim
    Erfassen, oder dieselbe Figur zweimal auf einer Seite –, schrieben beide
    in dieselbe Datei. Der zweite `os.replace` fand sie nicht mehr, und
    diese Anfrage bekam den Platzhalter statt des Bildes.
    """
    return f"{pfad}.{os.getpid()}.{threading.get_ident()}.{endung}"


def _katalog_bild(url: str, holen: bool = True) -> str | None:
    """Lokaler Pfad zum Bild – bei Bedarf wird es einmal geholt.

    Gibt None zurück, wenn die Adresse nicht erlaubt ist oder der Abruf nicht
    klappt. Fehlschläge werden **nicht** gemerkt: Ein Aussetzer beim CDN soll
    ein Bild nicht dauerhaft verschwinden lassen.
    """
    if not url or not url.startswith(("http://", "https://", "//")):
        return None
    if url.startswith("//"):
        url = "https:" + url
    pfad = os.path.join(_katalog_dir(), _katalog_name(url))
    if os.path.isfile(pfad):
        return pfad
    if not holen:
        return None
    # Einmal nachfassen: Ein einzelner Aussetzer beim CDN – Zeitüberschreitung,
    # kurzer Netzhänger – ließ das Bild sonst als Platzhalter stehen, bis
    # jemand die Seite neu lud. Zwei Versuche kosten wenig und decken den
    # Großteil dieser Fälle ab.
    roh = None
    for versuch in (1, 2):
        try:
            roh = integrations.fetch_catalog_image(url, integrations.BILD_HOSTS)
            break
        except ValueError:
            return None          # Adresse nicht erlaubt – kein zweiter Versuch
        except Exception:
            if versuch == 2:
                return None
            time.sleep(0.6)
    try:
        klein = integrations.prepare_image(roh, max_side=BILD_KANTE)
    except Exception:
        return None
    # Erst vollständig schreiben, dann umbenennen: Ein abgebrochener Abruf
    # hinterlässt sonst eine halbe Datei, die für immer als „fertig" gilt.
    temp = _temp_name(pfad, "part")
    try:
        with open(temp, "wb") as f:
            f.write(klein)
        os.replace(temp, pfad)
    except OSError:
        return None
    return pfad


def _bild_holen_async(url: str) -> None:
    """Bild für einen neuen Eintrag im Hintergrund holen.

    Es ginge auch ohne: `/catalog` holt beim ersten Anzeigen nach. Aber genau
    dieses erste Anzeigen wäre dann langsam – und beim Scannen kommt es
    unmittelbar. Also gleich beim Erfassen, ohne die Antwort aufzuhalten.
    """
    if not url or not url.startswith(("http://", "https://", "//")):
        return

    def run():
        try:
            _katalog_bild(url)
        except Exception:
            pass          # Bild ist nice-to-have, der Eintrag zählt

    threading.Thread(target=run, daemon=True).start()


# Erlaubte Daumennagel-Größen. Keine freie Zahl: Sonst könnte jemand mit
# 500 Anfragen 500 Dateien erzeugen lassen.
DAUMEN_GROESSEN = (160,)


def _daumennagel(pfad: str, kante: int) -> str | None:
    """Eine kleinere Fassung des Katalogbildes – einmal erzeugt, dann da.

    **Warum das zählt:** Abgelegt wird mit 400 px, angezeigt in den Karten
    mit 72. Der Browser entpackt aber die volle Größe – 400x400 sind gut
    0,6 MB je Bild, und zwar **außerhalb** des JS-Speichers, wo keine
    Messung sie sieht. Bei 130 Karten sind das rund 80 MB, die niemand
    bemerkt. Mit 160 px bleiben davon 13 MB.
    """
    if kante not in DAUMEN_GROESSEN:
        return None
    ziel = f"{pfad}.{kante}.jpg"
    if os.path.isfile(ziel):
        return ziel
    try:
        with open(pfad, "rb") as f:
            klein = integrations.prepare_image(f.read(), max_side=kante)
        temp = _temp_name(ziel, "part")
        with open(temp, "wb") as f:
            f.write(klein)
        os.replace(temp, ziel)
        return ziel
    except Exception:
        return None


# Welche Bilder gerade nachgeholt werden – damit ein zweiter Aufruf nicht
# denselben Abruf ein zweites Mal startet.
_schaerfen_laeuft: set[str] = set()
_schaerfen_sperre = threading.Lock()


def _bild_nachschaerfen(url: str, pfad: str) -> None:
    """Ein zu klein abgelegtes Bild im Hintergrund noch einmal holen.

    **Warum überhaupt.** Bis 2.87.1 wurde mit 400 Pixeln abgelegt – das
    reichte, solange das Popup eine Briefmarke von 72 Pixeln zeigte. Seit es
    mit dem Bild über die volle Breite aufmacht, sind 400 zu wenig. Schon
    abgelegte Bilder blieben aber klein.

    **Beim Aufrufen, nicht beim Blättern.** Nachgeholt wird beim vollen
    Bild – das fragt nur der Steckbrief an –, nicht beim Daumennagel im
    Raster. Sonst stünden bei jedem Blick in die Sammlung Hunderte Abrufe
    an, für Bilder, die man nur im Vorbeigehen sieht.

    Wer es im Rutsch will, nimmt „Bilder holen" in den Einstellungen; das
    zählt die zu kleinen seit 2.88.15 mit.

    Der Aufrufer bekommt diesmal noch das alte Bild; das neue liegt beim
    nächsten Öffnen da. Ein Abruf im Vordergrund hätte das Fenster
    aufgehalten, für einen Unterschied, den man erst beim zweiten Hinsehen
    bemerkt.
    """
    try:
        from PIL import Image          # nur hier gebraucht
        with Image.open(pfad) as bild:
            if max(bild.size) >= BILD_KANTE:
                return
    except Exception:
        return
    with _schaerfen_sperre:
        if url in _schaerfen_laeuft:
            return
        _schaerfen_laeuft.add(url)

    def lauf():
        try:
            _bild_ersetzen(url, pfad)
        finally:
            with _schaerfen_sperre:
                _schaerfen_laeuft.discard(url)

    threading.Thread(target=lauf, daemon=True).start()


def _bild_ersetzen(url: str, pfad: str) -> bool:
    """Holt das Bild neu und ersetzt die abgelegte Fassung.

    Von zwei Seiten benutzt: vom Nachschärfen beim Aufrufen eines Artikels
    (im Hintergrund) und von „Bilder holen" in den Einstellungen (in
    Häppchen). Ein Aussetzer beim CDN darf nichts kaputtmachen – dann bleibt
    schlicht das alte Bild liegen.
    """
    try:
        roh = integrations.fetch_catalog_image(url, integrations.BILD_HOSTS)
        gross = integrations.prepare_image(roh, max_side=BILD_KANTE)
        # Erst vollständig schreiben, dann umbenennen: Ein abgebrochener
        # Abruf hinterlässt sonst eine halbe Datei, die für immer als
        # „fertig" gilt.
        temp = _temp_name(pfad, "neu")
        with open(temp, "wb") as f:
            f.write(gross)
        os.replace(temp, pfad)
        # Die abgeleiteten Daumennägel stammen noch vom kleinen Bild.
        for kante in DAUMEN_GROESSEN:
            try:
                os.remove(f"{pfad}.{kante}.jpg")
            except OSError:
                pass
        # Merken, dass für diese Zielgröße geholt wurde – auch wenn das
        # Ergebnis klein blieb, weil die Quelle nicht mehr hergibt.
        try:
            with open(_bild_marke(pfad), "w"):
                pass
        except OSError:
            pass
        return True
    except Exception:
        return False


# Höchstens so viele Bilder gleichzeitig von draußen holen. Bis 3.8.1 gab es
# keine Grenze: Eine Seite mit 60 neuen Figuren schickte 60 Abrufe los, jeder
# bis zu 41 s (zwei Versuche à 20 s), und die belegten alle 40 Plätze des
# Threadpools – jede andere Anfrage der Instanz wartete mit. Jetzt warten die
# übrigen in der Ereignisschleife, wo Warten nichts kostet.
_bild_abrufe = asyncio.Semaphore(4)

# Bild-Rückfall auf Rebrickable (21.11.2026, Sven, BrickLink wieder
# ausgefallen): Wann BrickLink zuletzt kein Figurenbild lieferte – zehn
# Minuten lang geht es danach gleich zu Rebrickable, sonst hinge jedes Bild
# erst an BrickLink.
_bricklink_still = 0.0
_bl_rb_tabelle: dict = {}


def _bricklink_figur(url: str) -> str | None:
    """Die Figurnummer aus einer BrickLink-Bildadresse
    (`/ItemImage/MN/0/sw0001a.png`, `/M/sw0001a.gif`, `/ML/Sw0810.jpg`),
    klein geschrieben."""
    p = urllib.parse.urlparse(url if not url.startswith("//") else "https:" + url)
    if p.hostname != "img.bricklink.com":
        return None
    teile = [t for t in p.path.split("/") if t]
    if len(teile) >= 4 and teile[0] == "ItemImage" and teile[1] in ("MN", "ML"):
        datei = teile[-1]
    elif len(teile) >= 2 and teile[0] in ("M", "ML", "MN"):
        datei = teile[-1]
    else:
        return None
    nr = datei.rsplit(".", 1)[0].lower()
    return nr or None


def _bricklink_set(url: str) -> str | None:
    """Die Setnummer aus `/ItemImage/SN/0/75192-1.png`, klein geschrieben."""
    p = urllib.parse.urlparse(url if not url.startswith("//") else "https:" + url)
    teile = [t for t in p.path.split("/") if t]
    # Auch die alte Form `/SL/75222-1.jpg` älterer Einträge (23.11.2026).
    if p.hostname != "img.bricklink.com" or not (
            len(teile) >= 4 and teile[:2] == ["ItemImage", "SN"] or len(teile) >= 2 and teile[0] in ("SL", "S")):
        return None
    return teile[-1].rsplit(".", 1)[0].lower() or None


def _rebrickable_ersatz(url: str) -> str | None:
    """Ersatzbild, wenn BrickLink keins liefert: Figuren von Rebrickable laut
    Teiledatei (Feld `rb`), Sets von Rebrickable unter derselben Nummer,
    Teile gar nicht. Nur eindeutige Rebrickable-Nummern: Teilen sich mehrere
    BrickLink-Figuren eine, stünde sonst dasselbe Bild bei verschiedenen
    Figuren – dann wie ohne Nummer das Vorschaubild von Brickognize."""
    global _bl_rb_tabelle
    set_nr = _bricklink_set(url)
    if set_nr:
        return f"https://cdn.rebrickable.com/media/sets/{set_nr}.jpg"
    nr = _bricklink_figur(url)
    if not nr:
        return None
    if not _bl_rb_tabelle:
        paare: dict = {}
        with core.db() as conn:
            try:
                rows = conn.execute("SELECT item_no, rb FROM figurteile"
                                    " WHERE rb LIKE 'fig-%'").fetchall()
            except Exception:
                rows = []
        for r in rows:
            paare.setdefault(r["rb"], []).append(r["item_no"].lower())
        _bl_rb_tabelle = {nos[0]: rb for rb, nos in paare.items() if len(nos) == 1}
    rb = _bl_rb_tabelle.get(nr)
    if rb:
        return f"https://cdn.rebrickable.com/media/sets/{rb}.jpg"
    # Ohne (eindeutige) Rebrickable-Nummer das Vorschaubild von Brickognize –
    # das gibt es je BrickLink-Nummer, auch für neue Figuren (wie iOS d5ab335).
    if re.fullmatch(r"[a-z]{2,4}[0-9]{3,4}[a-z]?", nr):
        return f"https://storage.googleapis.com/brickognize-static/thumbnails/v2.22/fig/{nr}/0.webp"
    return None


@app.get("/catalog")
async def serve_katalogbild(u: str, s: int = 0):
    """Katalogbild ausliefern – aus dem eigenen Speicher.

    Die Oberfläche schickt jedes fremde Bild hierüber. Liegt es schon da, geht
    es sofort raus; sonst holt der Server es einmal, verkleinert es und behält
    es. Danach fragt der Browser nie wieder nach draußen.

    Bewusst ohne Login: Ein `<img>` trägt keinen Token, und wer die App im Netz
    erreicht, ist ohnehin angemeldet. Geholt werden kann nur von den vier
    festen Katalog-Hosts – als Weg nach außen taugt das nicht.
    """
    # Der häufige Fall – das Bild liegt schon da – ist ein Blick ins
    # Dateisystem und braucht keinen Faden.
    global _bricklink_still
    pfad = _katalog_bild(u, holen=False)
    ersatz = None
    if not pfad and time.time() - _bricklink_still < 600:
        # BrickLink ist gerade still – gleich das Rebrickable-Bild.
        ersatz = await run_in_threadpool(_rebrickable_ersatz, u)
    if not pfad and not ersatz:
        async with _bild_abrufe:
            pfad = await run_in_threadpool(_katalog_bild, u)
        if not pfad:
            ersatz = await run_in_threadpool(_rebrickable_ersatz, u)
            if ersatz:
                _bricklink_still = time.time()
    if not pfad and ersatz:
        # Das Rebrickable-Bild liegt unter seiner eigenen Adresse; das
        # BrickLink-Bild wird wieder geholt, sobald BrickLink liefert.
        pfad = _katalog_bild(ersatz, holen=False)
        if not pfad:
            async with _bild_abrufe:
                pfad = await run_in_threadpool(_katalog_bild, ersatz)
        if pfad:
            u = ersatz
        else:
            ersatz = None
    if not pfad:
        # Kein Bild – die Oberfläche setzt daraufhin ihren Platzhalter. Kein
        # Verweis auf die Originaladresse: Das wäre genau der Abruf nach
        # außen, den dieser Endpunkt vermeiden soll.
        raise HTTPException(404, "Bild nicht verfügbar")
    if s:
        pfad = await run_in_threadpool(_daumennagel, pfad, s) or pfad
    else:
        # Das volle Bild fragt nur das Detail-Popup an. Genau dort lohnt es,
        # ein zu klein abgelegtes einmal nachzuholen.
        _bild_nachschaerfen(u, pfad)
    # Ein Ersatzbild nur kurz im Browser halten: Er merkt es sich unter der
    # BrickLink-Adresse und fragte sonst ein Jahr lang nicht wieder nach.
    dauer = "max-age=600" if ersatz else "public, max-age=31536000"
    return FileResponse(pfad, media_type="image/jpeg",
                        headers={"Cache-Control": dauer})


# Was noch kein Bild auf der Instanz hat. Gezählt wird über alle drei
# Bestände – Sammlung, Wunschliste und Einkaufslisten –, damit der Knopf in
# den Einstellungen dieselbe Zahl nennt, die er danach abarbeitet.
_BILD_QUELLEN = ("collection", "wanted", "shopping_items")


def _bild_zu_klein(pfad: str) -> bool:
    """Liegt das Bild noch in der alten, kleinen Fassung?

    Bis 2.87.1 wurde mit 400 Pixeln abgelegt – genug, solange das Popup eine
    Briefmarke von 72 Pixeln zeigte. Seit es mit dem Bild über die volle
    Breite aufmacht, sind es auf einem Retina-Telefon 750 echte Bildpunkte
    und mehr; ein 400er wird dort hochgerechnet und franst aus.

    **Größer als die Quelle geht nicht.** Von BrickLink kommen die meisten
    Figurenbilder mit 400 Pixeln – nachgemessen am 23.09.2026: von 100
    frisch geholten waren 91 genau 400 groß und acht 800. `prepare_image`
    verkleinert nur, es erfindet keine Pixel. Ohne die Merkdatei unten
    hätte jeder Lauf dieselben Bilder wieder und wieder geholt, weil sie
    hinterher genauso klein sind wie vorher.
    """
    if os.path.exists(_bild_marke(pfad)):
        return False              # schon einmal geholt, größer gibt es nicht
    try:
        from PIL import Image
        with Image.open(pfad) as bild:
            return max(bild.size) < BILD_KANTE
    except Exception:
        return False              # unlesbar? Dann lieber nichts anfassen


def _bild_marke(pfad: str) -> str:
    """Die Merkdatei, die sagt: für diese Zielgröße schon geholt.

    Neben dem Bild, nicht in der Datenbank: Sie gehört zur Datei und
    verschwindet mit ihr. Die Zielgröße steht im Namen – wird sie später
    erhöht, gilt die Marke nicht mehr und alles wird noch einmal versucht.
    """
    return f"{pfad}.k{BILD_KANTE}"


def _bild_fehlt_oder_zu_klein(url: str) -> bool:
    """Gilt dieses Bild als offen?

    **Zu klein zählt seit 2.88.15 mit.** „Bilder holen" holte nur, was ganz
    fehlte; die alten 400er blieben liegen und wurden erst scharf, wenn
    jemand den Artikel öffnete. Bei 780 Figuren dauert das seine Zeit.

    Das kostet **kein** BrickLink-Kontingent: Bilder kommen von den CDNs
    (`img.bricklink.com`, `cdn.rebrickable.com`), das Tageslimit von 5000
    gilt für `api.bricklink.com`. Diese Verwechslung stand bis 2.88.14 im
    Changelog und hat eine bessere Lösung verhindert.
    """
    pfad = _katalog_bild(url, holen=False)
    return not pfad or _bild_zu_klein(pfad)


def _bild_urls(conn, nur_offene: bool = True, limit: int | None = None) -> list:
    urls, gesehen = [], set()
    for tabelle in _BILD_QUELLEN:
        for r in conn.execute(
                f"SELECT img_url FROM {tabelle} WHERE img_url IS NOT NULL "
                "AND img_url != ''"):
            u = r["img_url"]
            if not u.startswith(("http://", "https://", "//")):
                continue        # eigene Uploads liegen längst hier
            if u in gesehen:
                continue
            gesehen.add(u)
            if nur_offene and not _bild_fehlt_oder_zu_klein(u):
                continue
            urls.append(u)
            if limit and len(urls) >= limit:
                return urls
    return urls


# Artikel ganz ohne Bildadresse.
#
# Bis 2.18.0 gab es für sie **keinen Weg**. `_bild_urls` sammelt nur, was
# schon eine Adresse hat – „🖼 Bilder jetzt holen" spiegelte also vorhandene
# Bilder auf die Instanz, fand aber keine neuen. Wer per CSV importiert,
# legt genau solche Zeilen an: Der Import schreibt `img_url = ''`, und der
# nächtliche Lauf trägt Jahr und Preis nach, aber kein Bild. Die Artikel
# blieben für immer beim Platzhalter – nur wer jede Karte einzeln aufmachte
# und das ↻ drückte, kam an eins.
#
# Eigenbauten (`custom-`, `manuell-`, `fig-`) bleiben außen vor: Für die hat
# BrickLink nichts, und ein Abruf je Durchgang wäre reine Wartezeit.
_OHNE_BILD = ("(img_url IS NULL OR img_url = '') "
              "AND item_id NOT LIKE 'fig-%' AND item_id NOT LIKE 'manuell-%' "
              "AND item_id NOT LIKE 'custom-%'")


def _ohne_bild(conn, limit: int | None = None) -> list:
    sql = (f"SELECT id, item_type, item_id FROM collection WHERE {_OHNE_BILD}")
    if limit:
        sql += f" LIMIT {int(limit)}"
    return [dict(r) for r in conn.execute(sql)]


def _bildadressen_nachtragen(limit: int) -> int:
    """Fehlende Bildadressen im Katalog nachschlagen und eintragen."""
    if not integrations.bricklink_enabled():
        return 0
    with core.db() as conn:
        offen = _ohne_bild(conn, limit)
    getroffen = 0
    for r in offen:
        try:
            d = integrations.bricklink_item(r["item_type"], r["item_id"])
        except Exception:
            continue                 # unbekannte Nummer, Dienst weg: später
        if not d.get("img_url"):
            continue
        with core.db() as conn:
            conn.execute("UPDATE collection SET img_url = ? WHERE id = ?",
                         (d["img_url"], r["id"]))
        getroffen += 1
    return getroffen


@app.get("/api/images/status")
def bilder_status(user: dict = Depends(current_user)):
    """Wie viele Bilder liegen noch nicht auf der Instanz?"""
    with core.db() as conn:
        offen = len(_bild_urls(conn)) + len(_ohne_bild(conn))
        gesamt = len(_bild_urls(conn, nur_offene=False)) + len(_ohne_bild(conn))
    return {"pending": offen, "total": gesamt}


@app.post("/api/images/fetch")
def bilder_holen(limit: int = 25, user: dict = Depends(admin_user)):
    """Fehlende Katalogbilder holen – in Häppchen, wie beim Umrechnen.

    Jedes Bild ist ein Abruf beim CDN; bei einer großen Sammlung wäre alles
    auf einmal unhöflich und würde die Antwort ewig blockieren. Die Antwort
    sagt, wie viele noch offen sind, und die Oberfläche ruft nach.
    """
    limit = max(1, min(limit, 100))
    # Erst die Adressen klären, die gar keine haben – sonst hätte der Lauf
    # für einen CSV-Import nichts zu tun und meldete „fertig", während jede
    # Karte weiter den Platzhalter zeigt.
    nachgetragen = _bildadressen_nachtragen(limit)
    with core.db() as conn:
        urls = _bild_urls(conn, limit=limit)
    # **Fehlend und zu klein gehen verschiedene Wege.** `_katalog_bild`
    # holt nur, was gar nicht da ist – ein zu klein abgelegtes Bild gäbe es
    # kommentarlos zurück, und der Lauf meldete „geholt", ohne etwas zu tun.
    geholt = 0
    for u in urls:
        vorhanden = _katalog_bild(u, holen=False)
        if vorhanden:
            if _bild_ersetzen(u, vorhanden):
                geholt += 1
        elif _katalog_bild(u):
            geholt += 1
    with core.db() as conn:
        offen = len(_bild_urls(conn)) + len(_ohne_bild(conn))
    return {"ok": True, "fetched": geholt, "tried": len(urls),
            "resolved": nachgetragen, "remaining": offen}


@app.get("/api/themes/status")
def themes_status(user: dict = Depends(current_user)):
    """Wie viele Einträge haben noch kein Thema?"""
    with core.db() as conn:
        row = conn.execute(
            "SELECT COUNT(*) AS c FROM collection WHERE (theme IS NULL OR "
            "theme = '') AND item_id NOT LIKE 'fig-%' "
            "AND item_id NOT LIKE 'manuell-%' "
            "AND item_id NOT LIKE 'custom-%'").fetchone()
    return {"pending": row["c"], "can_fetch": integrations.bricklink_enabled()}


@app.post("/api/themes/refresh")
def refresh_themes(limit: int = 25, user: dict = Depends(pflege_user)):
    """Fehlende Themen bestimmen: Minifiguren aus der Nummer (ohne Abruf),
    Sets und Teile über die BrickLink-Kategorie. Läuft in Häppchen, damit die
    App Rückmeldung geben kann."""
    limit = max(1, min(limit, 100))
    with core.db() as conn:
        rows = conn.execute(
            "SELECT id, item_id, item_type FROM collection "
            "WHERE (theme IS NULL OR theme = '') "
            "AND item_id NOT LIKE 'fig-%' AND item_id NOT LIKE 'manuell-%' "
            "AND item_id NOT LIKE 'custom-%' ORDER BY id").fetchall()
    done = 0
    offen: list = []
    for r in rows[:limit]:
        theme = themes.for_item(r["item_id"], r["item_type"])
        if not theme:
            theme = _theme_nachschlagen(r["item_id"], r["item_type"])
        if not theme:
            # Merken statt still übergehen: Sonst steht dort für immer „1
            # Eintrag offen", ohne dass jemand erfährt, welcher.
            offen.append(r["item_id"])
            continue
        with core.db() as conn:
            conn.execute("UPDATE collection SET theme = ? WHERE id = ?",
                         (theme, r["id"]))
        done += 1
    with core.db() as conn:
        left = conn.execute(
            "SELECT COUNT(*) AS c FROM collection WHERE (theme IS NULL OR "
            "theme = '') AND item_id NOT LIKE 'fig-%' "
            "AND item_id NOT LIKE 'manuell-%' "
            "AND item_id NOT LIKE 'custom-%'").fetchone()["c"]
    return {"ok": True, "updated": done, "remaining": left,
            "unresolved": offen[:20]}


# Erlaubte Sortierungen der Sammlung (Reihenfolge wie in der Oberfläche)
COLLECTION_SORTS = ("added", "year_desc", "year_asc", "name", "number",
                    "value_desc", "value_asc", "theme",
                    "paid_desc", "profit_desc", "profit_asc")
# Nach Kaufpreis und Gewinn sortiert nur, wer Kaufpreise überhaupt sieht:
# Für alle anderen verriete schon die Reihenfolge, was bezahlt wurde.
PROFI_SORTS = ("paid_desc", "profit_desc", "profit_asc")


class SortPrefBody(BaseModel):
    sort: str = Field(min_length=1, max_length=20)


@app.post("/api/me/sort")
def set_sort_pref(body: SortPrefBody, user: dict = Depends(current_user)):
    """Bevorzugte Sortierung der Sammlung – je Benutzer gespeichert."""
    if body.sort not in COLLECTION_SORTS:
        raise HTTPException(400, "Unbekannte Sortierung")
    if body.sort in PROFI_SORTS and not user["is_dealer"]:
        raise HTTPException(403, "Nur für Sammlerprofis")
    with core.db() as conn:
        conn.execute("UPDATE users SET sort_pref = ? WHERE id = ?",
                     (body.sort, user["id"]))
    return {"ok": True, "sort": body.sort}


@app.get("/api/next_custom_id")
def next_custom_id(user: dict = Depends(current_user)):
    """Nächste freie Nummer für eine eigene Figur, z. B. custom-003.

    Schaut in Sammlung, Wunschliste und Einkaufslisten nach der höchsten
    bereits vergebenen Zahl – so bleiben Nummern auch dann eindeutig, wenn
    ein Eintrag wieder gelöscht wurde.
    """
    highest = 0
    with core.db() as conn:
        for table in ("collection", "wanted", "shopping_items"):
            for r in conn.execute(
                    f"SELECT item_id FROM {table} "
                    "WHERE item_id LIKE 'custom-%'"):
                m = re.fullmatch(r"custom-0*(\d+)", r["item_id"])
                if m:
                    highest = max(highest, int(m.group(1)))
    return {"item_id": f"custom-{highest + 1:03d}",
            "number": f"{highest + 1:03d}"}


@app.post("/api/upload_image")
def upload_image(file: UploadFile = File(...),
                 user: dict = Depends(current_user)):
    """Eigenes Bild für eine Custom-Figur speichern.

    Wird verkleinert und als JPEG abgelegt – das begrenzt den Platzbedarf und
    entfernt nebenbei EXIF-Daten (z. B. GPS aus Handyfotos).
    """
    raw = file.file.read()
    if not raw:
        raise HTTPException(400, "Kein Bild empfangen")
    if len(raw) > 25 * 1024 * 1024:
        raise HTTPException(413, "Bild zu groß (max. 25 MB)")
    try:
        data = integrations.prepare_image(raw, max_side=800)
    except Exception:
        raise HTTPException(400, "Datei ist kein lesbares Bild")
    name = f"{uuid.uuid4().hex}.jpg"
    with open(os.path.join(_uploads_dir(), name), "wb") as f:
        f.write(data)
    return {"url": f"/uploads/{name}"}


class ItemPhotoBody(BaseModel):
    item_type: str = Field(min_length=1, max_length=20, pattern=ITEM_TYPE_RE)
    item_id: str = Field(min_length=1, max_length=60)
    url: str = Field(min_length=10, max_length=200)


@app.post("/api/item_photos")
def add_item_photo(body: ItemPhotoBody, user: dict = Depends(current_user)):
    """Ein eigenes Foto an einen Artikel hängen – neben das Katalogbild.

    Angenommen wird nur, was diese Instanz selbst abgelegt hat: Sonst könnte
    hier jede beliebige fremde Adresse landen, und die Galerie holte beim
    Anschauen unbemerkt etwas von außen.
    """
    name = body.url.rsplit("/", 1)[-1]
    if not body.url.startswith("/uploads/") or not UPLOAD_NAME.match(name):
        raise HTTPException(400, "Nur eigene Bilder dieser Instanz")
    if not os.path.isfile(os.path.join(_uploads_dir(), name)):
        raise HTTPException(404, "Bild nicht gefunden")
    with core.db() as conn:
        conn.execute(
            "INSERT OR IGNORE INTO item_photos (item_type, item_id, url,"
            " added_by, added_at) VALUES (?, ?, ?, ?, ?)",
            (body.item_type, body.item_id, body.url, user["id"],
             int(time.time())))
        row = conn.execute(
            "SELECT id FROM item_photos WHERE item_type = ? AND item_id = ?"
            " AND url = ?", (body.item_type, body.item_id, body.url)).fetchone()
    return {"ok": True, "id": row["id"] if row else None}


@app.delete("/api/item_photos/{photo_id}")
def delete_item_photo(photo_id: int, user: dict = Depends(current_user)):
    """Foto vom Artikel lösen.

    Die Datei bleibt, solange **irgendein** Artikel noch auf sie zeigt – eine
    Aufnahme kann an mehreren hängen, und einem anderen Artikel das Bild
    wegzureißen wäre schlimmer als eine verwaiste Datei. Zeigt niemand mehr
    darauf, ist sie durch nichts mehr erreichbar und kann weg.
    """
    with core.db() as conn:
        row = conn.execute("SELECT url FROM item_photos WHERE id = ?",
                           (photo_id,)).fetchone()
        cur = conn.execute("DELETE FROM item_photos WHERE id = ?", (photo_id,))
    if cur.rowcount == 0:
        raise HTTPException(404, "Foto nicht gefunden")
    return {"ok": True, "file_removed": _datei_wegwerfen(row["url"])}


_BILD_DA_CACHE: dict = {}
BILD_DA_TTL_JA = 24 * 3600      # gibt es das Bild, ändert sich das kaum
BILD_DA_TTL_NEIN = 10 * 60      # ein Aussetzer beim CDN soll nichts festnageln


def _bild_fehlt_sicher(url: str) -> bool:
    """Sagt der Server ausdrücklich, dass es dieses Bild **nicht** gibt?

    Die ItemImage-Adresse wird aus Typ und Nummer zusammengebaut – das ist
    eine Vermutung, keine Auskunft. Stimmt sie nicht (andere Bildkennung,
    Artikel ohne Katalogbild), stand ein toter Verweis in der Galerie: ein
    leerer Rahmen zum Durchblättern, den niemand erklären konnte.

    Gefragt wird deshalb nach – aber die Beweislast liegt beim Weglassen.
    Nur ein klares „gibt es nicht" (404/410) wirft die Adresse raus. Eine
    Zeitüberschreitung, ein abgelehnter HEAD oder gar kein Netz heißen
    *unbekannt*, und dann bleibt die Vermutung stehen: Ein Bild, das
    vielleicht lädt, ist besser als eine leere Galerie, nur weil das CDN
    gerade hustet.

    Geprüft wird nur, was nicht ohnehin schon im Katalog liegt. Das Ergebnis
    wird gemerkt, sonst fragt jede geöffnete Galerie erneut nach – ein „gibt
    es nicht" allerdings deutlich kürzer als ein „gibt es".
    """
    if not url:
        return False
    try:
        if os.path.isfile(os.path.join(_katalog_dir(), _katalog_name(url))):
            return False                  # liegt hier, also gibt es das
    except Exception:
        pass
    jetzt = time.time()
    merk = _BILD_DA_CACHE.get(url)
    if merk and jetzt - merk[0] < (BILD_DA_TTL_NEIN if merk[1]
                                   else BILD_DA_TTL_JA):
        return merk[1]
    fehlt = False
    try:
        antwort = requests.head(url, timeout=4, allow_redirects=True)
        # Nicht jeder Server mag HEAD. Wer es ablehnt, wird gefragt, ob er
        # den Anfang der Datei herausrückt – gelesen wird davon nichts.
        if antwort.status_code in (405, 501):
            antwort = requests.get(url, timeout=4, stream=True)
            antwort.close()
        fehlt = antwort.status_code in (404, 410)
    except requests.RequestException:
        return False                      # unbekannt – nicht merken, nicht werfen
    _BILD_DA_CACHE[url] = (jetzt, fehlt)
    return fehlt


def _datei_wegwerfen(url: str) -> bool:
    """Löscht die hochgeladene Datei hinter `url` – aber nur, wenn kein
    Artikel mehr auf sie zeigt. Dieselbe Aufnahme kann an mehreren Artikeln
    hängen; wer das übersieht, reißt einem anderen Artikel das Bild weg."""
    if not url or "/uploads/" not in url:
        return False                      # kein eigenes Foto, nichts zu tun
    with core.db() as conn:
        noch_da = conn.execute(
            "SELECT 1 FROM item_photos WHERE url = ? LIMIT 1", (url,)).fetchone()
    if noch_da:
        return False
    name = url.rsplit("/", 1)[-1]
    if not re.fullmatch(r"[0-9a-f]{32}\.jpg", name):
        return False                      # nichts löschen, was wir nicht kennen
    try:
        os.remove(os.path.join(_uploads_dir(), name))
        return True
    except OSError:
        return False


def _fotos_aufraeumen(item_type: str, item_id: str) -> int:
    """Fotos eines Artikels wegräumen, **wenn** ihn niemand mehr führt.

    Aus dem Betrieb: Wer einen Artikel aus der Sammlung löschte, ließ seine
    Fotos liegen – die Zeilen in `item_photos` **und** die Dateien. Sichtbar
    war das nirgends, erreichbar auch nicht: Ohne Artikel gibt es keine
    Galerie, in der sie auftauchen könnten. Nur der Platz auf der Platte
    wuchs weiter.

    Gelöscht wird trotzdem erst, wenn der Artikel **überall** weg ist. Das
    Foto hängt am Artikel, nicht an der Zeile (Handbuch 5.6): Dieselbe Figur
    kann ein zweites Mal in der Sammlung stehen – in anderem Zustand –, auf
    der Wunschliste liegen oder auf einer Einkaufsliste warten. In all diesen
    Fällen will man das Foto behalten.
    """
    with core.db() as conn:
        for tabelle in ("collection", "wanted", "shopping_items"):
            if conn.execute(
                    f"SELECT 1 FROM {tabelle} WHERE item_id = ? "
                    "AND item_type = ? LIMIT 1",
                    (item_id, item_type)).fetchone():
                return 0                  # es gibt ihn noch woanders
        urls = [r["url"] for r in conn.execute(
            "SELECT url FROM item_photos WHERE item_type = ? AND item_id = ?",
            (item_type, item_id))]
        if not urls:
            return 0
        conn.execute("DELETE FROM item_photos WHERE item_type = ? "
                     "AND item_id = ?", (item_type, item_id))
    # Erst nach dem Löschen der Zeilen fragen, ob die Datei noch gebraucht
    # wird – sonst zählt man sich selbst mit.
    for u in urls:
        _datei_wegwerfen(u)
    return len(urls)


def _eigene_fotos(item_type: str, item_id: str) -> list:
    with core.db() as conn:
        rows = conn.execute(
            "SELECT id, url FROM item_photos WHERE item_type = ? AND"
            " item_id = ? ORDER BY added_at, id", (item_type, item_id)
        ).fetchall()
    return [{"id": r["id"], "url": r["url"]} for r in rows]


@app.get("/uploads/{name}")
def serve_upload(name: str):
    """Hochgeladenes Bild ausliefern. Bewusst ohne Login, damit die Bilder
    wie andere Katalogbilder eingebettet werden können – der Dateiname ist
    zufällig und nicht erratbar."""
    if not re.fullmatch(r"[0-9a-f]{32}\.jpg", name):
        raise HTTPException(404, "Nicht gefunden")
    path = os.path.join(_uploads_dir(), name)
    if not os.path.isfile(path):
        raise HTTPException(404, "Nicht gefunden")
    return FileResponse(path, media_type="image/jpeg",
                        headers={"Cache-Control": "public, max-age=31536000"})


class ResolveBody(BaseModel):
    img_url: str = Field(min_length=10, max_length=600)


@app.post("/api/resolve")
def resolve_bricklink(body: ResolveBody, user: dict = Depends(current_user)):
    """Katalogbild durch Brickognize schicken, um die BrickLink-Nummer zu finden."""
    try:
        raw = integrations.fetch_catalog_image(body.img_url)
        return integrations.recognize(raw)
    except ValueError as e:
        raise HTTPException(400, str(e))
    except requests.Timeout:
        raise HTTPException(504, "Erkennungsdienst antwortet nicht")
    except requests.RequestException:
        raise HTTPException(502, "Nummern-Suche fehlgeschlagen – später erneut versuchen")


_BL_IMG_CODE = {"minifig": "MN", "part": "PN", "set": "SN"}

_BL_IMG_RE = re.compile(
    r"^img\.bricklink\.com/.*/([^/]+?)(?:\.t\d+)?\.(?:png|jpe?g|gif)$")


def _img_key(u: str) -> str:
    """Vergleichsschlüssel für Bilder. BrickLink liefert dieselbe Figur unter
    mehreren Endpunkten – alle bekommen über die Artikelnummer denselben
    Schlüssel, damit nur eins übrig bleibt. Andere Quellen: Protokoll weg."""
    k = re.sub(r"^https?://", "", u.strip().lower())
    k = re.sub(r"^//", "", k)
    m = _BL_IMG_RE.match(k)
    return "bl:" + m.group(1) if m else k


@app.get("/api/images/{item_type}/{item_no}")
def item_images(item_type: str, item_no: str,
                user: dict = Depends(current_user)):
    """Katalogbilder einer Figur (BrickLink + Rebrickable) – ohne Dubletten.

    Dieselbe Figur liefert BrickLink über verschiedene Endpunkte/Auflösungen
    (ItemImage, ML, das API-`image_url`) – alles dasselbe Motiv. Solche werden
    über die Artikelnummer zusammengefasst; übrig bleibt ein Bild pro Quelle,
    mehrere nur, wenn sie sich wirklich unterscheiden.
    """
    urls: list[str] = []
    seen: set[str] = set()

    def add(u):
        if not u:
            return
        u = u.strip()
        if u.startswith("//"):
            u = "https:" + u
        key = _img_key(u)
        if key in seen:
            return
        seen.add(key)
        urls.append(u)

    if item_no.startswith("fig-"):
        if integrations.rebrickable_enabled():
            try:
                add(integrations.rebrickable_minifig_image(item_no))
            except Exception:
                pass
    elif not item_no.startswith(("manuell-", "custom-")):
        # **Nur das konstruierte ItemImage.** Der Kommentar hier sagte, die
        # API habe „meist bessere Auflösung" – gemessen war das nie, und es
        # stimmt nicht: An vier Figuren nachgeprüft (29.08.2026) liefern
        # beide **dieselben Maße**, aber die API gibt `/ML/*.jpg` (JPEG,
        # 44–82 KB) und die gebaute Adresse `ItemImage/*.png` (verlustfrei,
        # 85–129 KB). Dasselbe Motiv, einmal verlustbehaftet.
        #
        # Zwei Fassungen desselben Bildes in der Galerie sind kein Gewinn,
        # sondern ein Abruf und ein Wisch zu viel. Der Aufruf an die
        # BrickLink-API entfällt damit ebenfalls – er kostete ein Stück vom
        # Tageskontingent für nichts.
        # **Teile brauchen eine andere Adresse.** `ItemImage/<code>/0/`
        # trägt bei Figuren und Sets, weil die keine Farbe haben. Ein Teil
        # schon – dort steht statt der Null die Farbnummer, und die kennen
        # wir hier nicht. `ItemImage/PN/0/…` war bei allen sieben geprüften
        # Teilen ein 404 (29.08.2026), und weil es die einzige Adresse in
        # der Galerie war, ging die Großansicht sofort wieder zu.
        #
        # `PL/<nr>.jpg` ist farbunabhängig und trägt bei vier von sieben.
        # Für den Rest bleibt die Galerie leer – dann nimmt die Oberfläche
        # die Adresse, die an der Karte steht.
        art = item_type.lower()
        safe = requests.utils.quote(item_no)
        code = _BL_IMG_CODE.get(art)
        geraten = ""
        if art == "part":
            geraten = f"https://img.bricklink.com/PL/{safe}.jpg"
        elif code:
            geraten = f"https://img.bricklink.com/ItemImage/{code}/0/{safe}.png"
        if geraten:
            # Die Adresse ist geraten – raus fliegt sie nur, wenn der Server
            # ausdrücklich sagt, dass es das Bild nicht gibt. Steht ohnehin
            # schon eine aus der API in der Liste, fasst `add` beide zusammen
            # und der Abruf ist gespart.
            if _img_key(geraten) in seen or not _bild_fehlt_sicher(geraten):
                add(geraten)
    # Eigene Fotos ans Ende, nicht an den Anfang: Das Katalogbild zeigt die
    # Figur sauber freigestellt und bleibt das erste, was man sieht. Getrennt
    # ausgewiesen, damit die Galerie sie kennzeichnen und löschen lassen kann.
    eigene = _eigene_fotos(item_type, item_no)
    for f in eigene:
        if f["url"] not in urls:
            urls.append(f["url"])
    return {"images": urls, "own": eigene}


# ---------------------------------------------------------------- Sammlung

@app.get("/api/collection")
def get_collection(q: str = "", sort: str = "added", item_type: str = "",
                   user: dict = Depends(current_user)):
    sql = ("SELECT c.*, u.username AS added_by_name, "
           "(SELECT GROUP_CONCAT(c2.item_id || '|' || c2.name || '|' || sc.qty, ';;') "
           " FROM set_contents sc JOIN collection c2 "
           " ON c2.item_type = 'set' AND c2.item_id = sc.set_no "
           " WHERE sc.fig_no = c.item_id) AS in_sets, "
           "(SELECT COUNT(*) FROM set_contents sc WHERE "
           "sc.set_no = c.item_id) AS figs_total, "
           "(SELECT COUNT(*) FROM set_contents sc WHERE "
           "sc.set_no = c.item_id AND EXISTS (SELECT 1 FROM collection c3 "
           "WHERE c3.item_type = 'minifig' AND c3.item_id = sc.fig_no)) "
           "AS figs_owned "
           "FROM collection c "
           "LEFT JOIN users u ON u.id = c.added_by")
    where, params_list = [], []
    if q.strip():
        # `%` und `_` sind in LIKE Platzhalter – gesucht ist hier der Text.
        roh = (q.strip().replace("\\", "\\\\").replace("%", "\\%")
               .replace("_", "\\_"))
        like = f"%{roh}%"
        # Auch der deutsche Setname zählt – angezeigt wird er ja auch.
        where.append("(c.name LIKE ? ESCAPE '\\' OR c.item_id LIKE ? ESCAPE '\\'"
                     " OR EXISTS (SELECT 1 FROM set_namen sn WHERE"
                     " sn.nr = c.item_id AND sn.sprache = 'de'"
                     " AND sn.name LIKE ? ESCAPE '\\'))")
        params_list += [like, like, like]
    if item_type in ("minifig", "part", "set"):
        where.append("c.item_type = ?")
        params_list.append(item_type)
    if where:
        sql += " WHERE " + " AND ".join(where)
    params: tuple = tuple(params_list)
    _year_known = "CASE WHEN c.year IS NULL OR c.year = 0 THEN 1 ELSE 0 END"
    _unit_value = ("CASE WHEN c.condition = 'new' "
                   "THEN COALESCE(c.price_new, c.price_used) "
                   "ELSE COALESCE(c.price_used, c.price_new) END")
    _value_known = f"CASE WHEN {_unit_value} IS NULL THEN 1 ELSE 0 END"
    orders = {
        "added": "c.added_at DESC",
        "year_desc": f"{_year_known}, c.year DESC, c.name COLLATE NOCASE",
        "year_asc": f"{_year_known}, c.year ASC, c.name COLLATE NOCASE",
        "name": "c.name COLLATE NOCASE ASC",
        "number": "c.item_id COLLATE NOCASE ASC, c.name COLLATE NOCASE",
        "value_desc": f"{_value_known}, {_unit_value} DESC, c.name COLLATE NOCASE",
        "value_asc": f"{_value_known}, {_unit_value} ASC, c.name COLLATE NOCASE",
        # Ohne erkanntes Thema ans Ende, innerhalb des Themas nach Name
        "theme": ("CASE WHEN c.theme IS NULL OR c.theme = '' THEN 1 ELSE 0 END, "
                  "c.theme COLLATE NOCASE ASC, c.name COLLATE NOCASE ASC"),
        # Ohne Kaufpreis ans Ende – „nicht erfasst“ ist nicht „gratis“.
        "paid_desc": ("CASE WHEN c.paid_price IS NULL THEN 1 ELSE 0 END, "
                      "c.paid_price DESC, c.name COLLATE NOCASE"),
        # Gewinn wie auf der Karte: Wert der ganzen Zeile minus bezahlt.
        # Fehlt eins von beidem, lässt sich nichts rechnen – ans Ende.
        "profit_desc": (f"CASE WHEN c.paid_price IS NULL OR {_unit_value} IS NULL "
                        f"THEN 1 ELSE 0 END, ({_unit_value} * c.quantity "
                        "- c.paid_price) DESC, c.name COLLATE NOCASE"),
        "profit_asc": (f"CASE WHEN c.paid_price IS NULL OR {_unit_value} IS NULL "
                       f"THEN 1 ELSE 0 END, ({_unit_value} * c.quantity "
                       "- c.paid_price) ASC, c.name COLLATE NOCASE"),
    }
    if sort in PROFI_SORTS and not user["is_dealer"]:
        sort = "added"
    sql += " ORDER BY " + orders.get(sort, orders["added"])
    value_expr = ("CASE WHEN condition = 'new' "
                  "THEN COALESCE(price_new, price_used) "
                  "ELSE COALESCE(price_used, price_new) END")
    stats_where = ""
    stats_params: tuple = ()
    if item_type in ("minifig", "part", "set"):
        stats_where = " WHERE item_type = ?"
        stats_params = (item_type,)
    with core.db() as conn:
        rows = conn.execute(sql, params).fetchall()
        if sort == "number":
            # Zahlen als Zahlen: Rein nach Zeichen stand 10179-1 vor 3001 und
            # sw1000 vor sw200 (Gesamttest 26.09.2026). `re.split` mit Gruppe
            # liefert abwechselnd Text und Ziffern – die Stellen vergleichen
            # also immer Gleiches mit Gleichem.
            rows = sorted(rows, key=lambda r: (
                [int(t) if t.isdigit() else t
                 for t in re.split(r"(\d+)", (r["item_id"] or "").lower())],
                (r["name"] or "").lower()))
        # Einmal ermitteln, zweimal gebraucht: für die Kopfsumme und für den
        # Wert je Eintrag. Beim Typfilter braucht es die Aufstellung nicht.
        bound = _set_bound_map(conn) if not item_type else {}
        stats = conn.execute(
            "SELECT COUNT(*) AS unique_items, "
            "COALESCE(SUM(quantity),0) AS total, "
            f"COALESCE(SUM(quantity * {value_expr}), 0) AS total_value, "
            f"COALESCE(SUM(CASE WHEN {value_expr} IS NULL THEN 1 ELSE 0 END), 0) "
            f"AS unpriced FROM collection{stats_where}", stats_params
        ).fetchone()
        stats = dict(stats)
        stats["in_sets_value"] = 0.0
        # Nur in der Gesamtansicht (Sets UND Figuren) doppelt gezählte
        # Set-Figuren herausrechnen – beim Filter "Figuren" bleibt der
        # volle Figurenwert stehen.
        if not item_type:
            if bound:
                dedup = 0.0
                for r in conn.execute(
                        "SELECT id, condition, price_new, price_used "
                        "FROM collection WHERE item_type = 'minifig'"):
                    n = bound.get(r["id"], 0)
                    if not n:
                        continue
                    unit = _unit_price(r["condition"], r["price_new"],
                                       r["price_used"])
                    dedup += (unit or 0) * n
                stats["in_sets_value"] = round(dedup, 2)
                stats["total_value"] = round(
                    max(0.0, (stats["total_value"] or 0) - dedup), 2)

        # Wert je Eintrag mitliefern – nach derselben Regel wie die Kopfsumme.
        # Sonst rechnet die Oberfläche (z. B. die Themenkarten) anders als der
        # Kopf, und die Summen passen nicht zusammen.
        items = []
        profi = bool(user["is_dealer"])
        for r in rows:
            d = dict(r)
            if not profi:
                # Kaufpreise sehen nur Sammlerprofis (Handbuch, Kapitel 3) –
                # die Oberfläche blendete sie aus, die Schnittstelle nicht.
                d["paid_price"] = d["paid_source"] = d["paid_at"] = None
            unit = _unit_price(d["condition"], d["price_new"], d["price_used"])
            in_sets = bound.get(d["id"], 0) if d["item_type"] == "minifig" else 0
            d["unit_price"] = unit
            d["bound_qty"] = in_sets
            d["value"] = round((unit or 0) * d["quantity"], 2) if unit else None
            d["net_value"] = (round((unit or 0)
                                    * max(0, d["quantity"] - in_sets), 2)
                              if unit else None)
            # **Steht das Thema fest?** `sw1213` ist Star Wars, da gibt es
            # nichts zu bearbeiten – und an 910 Einträgen nachgesehen
            # (29.08.2026) hat auch nie jemand etwas anderes gesetzt.
            #
            # **Sets zählen seit 23.09.2026 mit.** `for_item()` beantwortet
            # nur Minifiguren und eigene Figuren; für Sets liefert es immer
            # `None`. Dadurch stand an **jedem** Set ein Stift, obwohl das
            # Thema längst automatisch gefunden wurde – über die Kategorie
            # bei BrickLink oder über die enthaltenen Figuren
            # (`_theme_nachschlagen`).
            #
            # **Teile bleiben außen vor**, so schlüssig es klänge: Ihre
            # Kategorie bei BrickLink beschreibt die *Form* („Brick,
            # Modified"), nicht das Thema. Ein Grundstein wie `3001` hat
            # keines, und was dort landet, kann daneben liegen – dann ist
            # der Stift der einzige Weg zurück.
            #
            # Ebenso wenig zählen selbst angelegte Einträge (`fig-`,
            # `manuell-`): Sie stehen in keinem Katalog. Zusammen waren das
            # 159 der 910 Einträge (29.08.2026).
            d["theme_auto"] = (
                bool(themes.for_item(d["item_id"], d["item_type"]))
                or ((d["item_type"] or "").lower() == "set"
                    and not str(d["item_id"]).startswith(("fig-", "manuell-"))))
            items.append(d)
    return {"items": _namen_de_anhaengen(items), "stats": stats}


# Wie viele Zeilen ein Vorschlag höchstens zurückgibt. „Ritter" kann über die
# Oberbegriffe halbe Themen einsammeln – die Liste soll eine Hilfe bleiben und
# nicht die eigentliche Suche verdrängen.
SUGGEST_MAX = 200


def _such_norm(text: str) -> str:
    """Alles außer Buchstaben und Ziffern weg, klein geschrieben.

    BrickLink schreibt `C-3PO` und `R2-D2` mit Bindestrichen, getippt wird
    „c3 po" oder „r2d2". Ein einfaches LIKE fand deshalb nichts – und das
    ausgerechnet bei den bekanntesten Figuren überhaupt.
    """
    return re.sub(r"[^a-z0-9]", "", text.lower())


def _such_woerter(text: str) -> list:
    # Dieselbe Faltung wie im gespeicherten Suchtext – siehe `core.falten`.
    # Anfrage und Index müssen mit derselben Elle gemessen werden.
    return [t for t in re.split(r"[^a-z0-9]+", core.falten(text)) if len(t) >= 2]


# Liegt in `core`, weil die Migration dort denselben Suchtext bilden muss.
# Nachgebaut war er einmal fast richtig – `isalnum()` statt `[^a-z0-9]`
# behandelt Umlaute anders, und ein halb geheilter Name ist schlimmer als
# ein kaputter: Er sieht richtig aus.
_wortanfaenge = core.wortanfaenge


def _passt(begriff: str, name: str) -> bool:
    """Trifft ein vorgeschlagener Begriff diesen Artikelnamen?

    Zwei Wege, und der zweite ist nicht bloß Feinschliff: Das Modell liefert
    je nach Anfrage „C-3PO red" (dann greift der erste) oder „Blue-Ninja",
    während der Artikel „Ninja - Blue" heißt (dann greift der zweite).
    Mehrere Wörter müssen **alle** vorkommen – sonst zöge „Knight Hunter"
    jeden Ritter herein, obwohl es den Begriff so nicht gibt.
    """
    ganz_name, anfaenge = _wortanfaenge(name)
    if not ganz_name:
        return False

    def steht_da(teil: str) -> bool:
        """Kommt der Teil vor – und beginnt dort auch ein Wort?"""
        stelle = ganz_name.find(teil)
        while stelle != -1:
            if stelle in anfaenge:
                return True
            stelle = ganz_name.find(teil, stelle + 1)
        return False

    ganz = _such_norm(begriff)
    if ganz and steht_da(ganz):
        return True
    woerter = _such_woerter(begriff)
    return len(woerter) >= 2 and all(steht_da(w) for w in woerter)


def _begriffe_bewaehrt(q: str, treffer: list):
    """Merken, was sich bewährt hat – und nur das.

    Bis 2.37.5 merkte sich die Übersetzung selbst, was das Modell gesagt
    hatte, ganz gleich ob damit etwas gefunden wurde. Die Liste wird aber
    **vor** dem Modell befragt: Eine erfundene Übersetzung war damit für
    immer festgeschrieben, und die Liste füllte sich mit Anfragen, die nie
    wiederkehren. Gemerkt wird jetzt nur, was wirklich etwas getroffen hat.
    """
    if not treffer:
        return
    try:
        integrations.begriffe_merken(q, treffer, "ki")
    except Exception:
        pass              # Merken darf eine gelungene Suche nie stören


# Ab wie vielen Treffern der eingegrenzten Begriffe der weitere Begriff
# **nicht mehr** drankommt.
#
# Vorher stand hier `SUGGEST_MAX` (200), und damit lief der Rückfall
# praktisch immer: „roter droide" fand sechs rote und hängte danach jeden
# weiteren Droiden an – Droideka „Copper Top", R7-A7, Sentry Droid. Wer
# eine Farbe eingibt, will nicht die Liste ohne Farbe hinterher
# (28.08.2026).
#
# Fünf, weil ein Rückfall dann helfen soll, wenn die enge Suche fast nichts
# hergab – nicht, wenn sie funktioniert hat.
BREITER_AB = 5


def _teilmengen_teilen(je_begriff: list) -> tuple:
    """Eingegrenzte Begriffe von den weiteren trennen.

    „roter droide" ergibt `Red Droid` **und** `Droid`. Der zweite ist eine
    Teilmenge des ersten: Alles, was er zusätzlich findet, erfüllt die
    Farbe *nicht*. In einer echten Suche standen dadurch R2-D2 und ein Pit
    Droid mit braunen Armen auf Platz 3 und 4 (28.08.2026).

    **Weggeworfen wird der weitere trotzdem nicht.** Bei „roter c3 po" ist
    `C-3PO` genauso eine Teilmenge von `C-3PO (red)` – dort sind die
    übrigen C-3POs aber willkommen. Der Unterschied ist nicht die
    Teilmenge, sondern wie viel sie hereinzieht: eine Handvoll C-3POs
    gegen 295 Droiden.

    Deshalb wird nicht entschieden, sondern geordnet: Die eingegrenzten
    kommen zuerst und reihum, die weiteren erst danach und nur, solange
    noch Platz ist. Wer „roter droide" sucht, sieht die roten oben; wer
    „roter c3 po" sucht, findet den roten zuerst und die anderen darunter.
    """
    eng, weit = [], []
    for begriff, treffer in je_begriff:
        woerter = set(_such_woerter(begriff))
        enger_da = any(b != begriff and tr and woerter < set(_such_woerter(b))
                       for b, tr in je_begriff)
        (weit if enger_da else eng).append((begriff, treffer))
    return (eng, weit) if eng else (je_begriff, [])


def _reihum(je_begriff: list, kennung, gesehen: set,
            hoechstens: int = SUGGEST_MAX, portion: int = 2) -> tuple:
    """Treffer reihum aus den Begriffen nehmen, statt einen leerzuräumen.

    Vorher lief Begriff für Begriff: Der erste sammelte alles ein, was er
    fand, dann der zweite. Bei „goldener Droide" heißt der erste Begriff
    `Gold Droid` und trifft fünf Astromechs mit zufälligen Goldanteilen –
    einen goldenen Helmstreifen, einen goldenen Torso. Der goldene Droide,
    den jeder meint, stand danach: `C-3PO` auf Platz 6.

    Die Sortierung nach Wortzahl ist trotzdem richtig – ohne sie liefe
    `Minifigure` vor `Knight`. Sie sagt nur, welcher Begriff **anfängt**,
    nicht, dass er alles bekommt. Wortreicher heißt eingegrenzter, nicht
    treffender.

    Reihum bedeutet: je Runde höchstens `portion` Treffer pro Begriff, dann
    ist der nächste dran. Kein Begriff verhungert mehr hinter einem anderen,
    und die Reihenfolge der Begriffe bleibt erhalten – der genaueste führt
    weiterhin, er räumt nur nicht mehr ab.

    `gesehen` wird mitgeführt und verändert: Der Katalogzweig befragt danach
    noch Rebrickable und darf dort nichts doppelt aufnehmen.
    """
    items: list = []
    treffer: list = []
    reste = [(b, list(e)) for b, e in je_begriff]
    while reste and len(items) < hoechstens:
        weiter = []
        for begriff, eintraege in reste:
            genommen = 0
            while eintraege and genommen < portion and len(items) < hoechstens:
                eintrag = eintraege.pop(0)
                k = kennung(eintrag)
                if k in gesehen:
                    continue          # Dublette zählt nicht gegen die Portion
                gesehen.add(k)
                items.append(eintrag)
                genommen += 1
                if begriff not in treffer:
                    treffer.append(begriff)
            if eintraege:
                weiter.append((begriff, eintraege))
        if not weiter:
            break
        reste = weiter
    return items, treffer


def _beschrieben(begriff: str, item_type: str) -> set:
    """Welche Katalognummern trifft ein Begriff über Name **oder**
    Bildbeschreibung? Dieselbe Suche wie im Katalog – mit ihren Regeln für
    Wörter, die in fast jeder Beschreibung stehen."""
    arten = [item_type] if item_type else ["minifig", "set"]
    return {t["item_id"] for art in arten
            for t in _katalog_suchen(begriff, SUGGEST_MAX, art)}


def _passt_eintrag(begriff: str, eintrag: dict, item_type: str,
                   merker: dict) -> bool:
    """Trifft ein Begriff diesen Sammlungseintrag?

    Bisher nur über den Namen. Der „Hot Tub Stormtrooper" heißt aber nicht
    nach seiner Badehose – die steht nur in der Bildbeschreibung. Die
    Katalogsuche fand ihn darüber, die eigene Sammlung nicht, obwohl er
    zweimal darin lag (08.10.2026). `merker` gilt je Anfrage."""
    if _passt(begriff, eintrag.get("name") or ""):
        return True
    if begriff not in merker:
        merker[begriff] = _beschrieben(begriff, item_type)
    return eintrag.get("item_id") in merker[begriff]


@app.get("/api/collection/suggest")
def suggest_collection(q: str = "", item_type: str = "",
                       user: dict = Depends(current_user)):
    """Zweiter Versuch für eine Suche, die nichts gefunden hat.

    Die Namen in der Sammlung kommen von BrickLink und sind englisch; die
    Oberfläche ist deutsch. Wer „Ritter" sucht, bekam bisher nichts, obwohl
    die Figuren als „Knight" in der Datenbank liegen. Die lokale KI übersetzt
    nur den **Suchbegriff** – gefunden wird weiterhin ausschließlich in der
    eigenen Datenbank, und gemeldet werden nur Begriffe, die wirklich etwas
    getroffen haben.

    **Auch ohne KI.** Bis 2.81.0 stand hier ein `ollama_enabled()`, und der
    ganze Weg blieb zu, wenn kein Modell eingerichtet war – auf zwei
    Instanzen im Betrieb also immer. Seit dem mitgelieferten Wörterbuch gibt es
    eine zweite Quelle für Übersetzungen, und `suchbegriffe` entscheidet
    selbst, welche greift. Bleibt es dabei ohne Begriffe, ist die Antwort
    leer wie zuvor.
    """
    if not q.strip():
        return {"begriffe": [], "items": []}
    # **Zuerst ohne Modell.** Das Wörterbuch antwortet sofort und immer
    # gleich; gefragt wird das Modell erst, wenn damit nichts gefunden
    # wurde (siehe unten). Vorher genügte ein einziges unbekanntes Wort,
    # um es zu bemühen – und bei „Jedi mit gelbem Kopf" ist das ein
    # Eigenname, den keine Liste je enthalten wird, während die Übersetzung
    # ringsum tadellos ist.
    begriffe = integrations.suchbegriffe(q, nur_liste=True)
    # Einmal alles holen und in Python vergleichen: Der Vergleich ignoriert
    # Satzzeichen, das bekäme SQL nur mit verschachtelten replace() hin – und
    # der Zweig läuft ohnehin nur, wenn die gewöhnliche Suche nichts fand.
    alle = get_collection(q="", sort="name", item_type=item_type,
                          user=user)["items"]
    gesehen: set = set()
    merker: dict = {}
    # Der genaueste Begriff zuerst, nicht der vom Modell zuerst genannte.
    # „roter c3 po" ergibt `C-3PO` und `C-3PO (red)`; in Modellreihenfolge
    # sammelte der breite Begriff alle C-3POs ein, und die Farbvariante kam
    # auf null neue Treffer – die Eingrenzung verpuffte.
    #
    # **Nur** nach Wortzahl, ausdrücklich nicht nach Länge: „Ritter" ergibt
    # `Knight, Minifigure, Hero, Character`, und mit der Länge als zweitem
    # Maß lief `Minifigure` vor `Knight`. In einer echten Sammlung stand
    # daraufhin Greedo unter den Rittern. Innerhalb gleicher Wortzahl bleibt
    # deshalb die Reihenfolge des Modells stehen – es nennt den Eigennamen
    # zuerst und die Oberbegriffe zuletzt.
    begriffe.sort(key=lambda b: len(_such_woerter(b)), reverse=True)
    eng, weit = _teilmengen_teilen(
        [(b, [e for e in alle if _passt_eintrag(b, e, item_type, merker)])
         for b in begriffe])
    items, treffer = _reihum(eng, lambda e: e["id"], gesehen)
    if len(items) < BREITER_AB and weit:
        mehr, treffer2 = _reihum(weit, lambda e: e["id"], gesehen,
                                 hoechstens=SUGGEST_MAX - len(items))
        items += mehr
        treffer += [b for b in treffer2 if b not in treffer]
    if not items:
        # Zweiter Anlauf, jetzt darf das Modell. Es sieht den ganzen Satz
        # und kennt Wörter, die in keiner Katalogliste stehen – „Bademantel"
        # ist ein `bathrobe`.
        begriffe = [b for b in integrations.suchbegriffe(q)
                    if b not in begriffe]
        if begriffe:
            begriffe.sort(key=lambda b: len(_such_woerter(b)), reverse=True)
            eng, weit = _teilmengen_teilen(
                [(b, [e for e in alle if _passt_eintrag(b, e, item_type, merker)])
                 for b in begriffe])
            items, treffer = _reihum(eng, lambda e: e["id"], gesehen)
            if len(items) < BREITER_AB and weit:
                mehr, treffer2 = _reihum(weit, lambda e: e["id"], gesehen,
                                         hoechstens=SUGGEST_MAX - len(items))
                items += mehr
                treffer += [b for b in treffer2 if b not in treffer]
    _begriffe_bewaehrt(q, treffer)
    return {"begriffe": treffer, "items": items[:SUGGEST_MAX]}


# Wie viele übersetzte Begriffe im Katalog wirklich versucht werden.
#
# In der Sammlung ist ein Begriff mehr fast gratis – die Einträge liegen
# schon im Speicher. Hier geht jeder Versuch als eigene Anfrage zu
# Rebrickable: mehr Wartezeit für den Tippenden und mehr Last auf einem
# fremden Kontingent. Zwei decken den Fall ab, für den das hier gebaut wurde
# („roter c3 po" → `C-3PO`, dann `C-3PO red`), ohne aus einer Suche fünf zu
# machen.
KATALOG_KI_VERSUCHE = 2


@app.get("/api/search/suggest")
def suggest_catalog(q: str = "", item_type: str = "minifig",
                    user: dict = Depends(current_user)):
    """Zweiter Versuch für eine Katalogsuche, die nichts gefunden hat.

    Das Gegenstück zu `/api/collection/suggest`, und aus demselben Grund:
    Rebrickable kennt nur englische Namen. Wer beim manuellen Erfassen
    „Roter c3po" eintippt, bekam eine leere Liste – dabei ist genau das der
    Ort, an dem eine Übersetzung am meisten hilft. In der Sammlung sucht man
    etwas, das man schon hat und notfalls durchblättern kann; im Katalog
    sucht man etwas Unbekanntes, und ohne Treffer hat man gar nichts.

    Gemeldet wird nur der Begriff, der wirklich etwas gefunden hat – ein vom
    Modell erfundener bleibt unsichtbar, weil er im Katalog nichts trifft.

    **Auch ohne KI** – siehe `/api/collection/suggest`.
    """
    if not q.strip():
        return {"begriffe": [], "items": []}
    # **Rebrickable wird hier nicht mehr vorausgesetzt.** Es stand ein
    # `return` an dieser Stelle, und das war falsch: Der eigene Abzug
    # braucht Rebrickable nicht – er liegt lokal. Wer keinen Schlüssel
    # hinterlegt hat, bekam trotzdem eine leere Liste, obwohl 19.158
    # Figuren mit Beschreibung danebenlagen (auf einer Instanz, 24.08.2026).
    #
    # Gebraucht wird Rebrickable erst weiter unten, wenn der eigene Abzug
    # nichts hergibt. Dort steht die Prüfung jetzt auch.
    kennung = lambda e: (e["item_id"], e["item_type"])          # noqa: E731
    gesehen: set = set()

    def im_abzug(begriffe):
        """Denselben Weg für eine Menge Begriffe gehen."""
        if not begriffe:
            return [], []
        # Dieselbe Sortierung wie in der Sammlung: der genaueste Begriff
        # zuerst, nach Wortzahl und ausdrücklich nicht nach Länge. Sonst
        # liefe wieder `Minifigure` vor `Knight`.
        begriffe = sorted(begriffe, key=lambda b: len(_such_woerter(b)),
                          reverse=True)
        eng, weit = _teilmengen_teilen(
            [(b, _katalog_suchen(b, item_type=item_type)) for b in begriffe])
        items, treffer = _reihum(eng, kennung, gesehen)
        if len(items) < BREITER_AB and weit:
            mehr, treffer2 = _reihum(weit, kennung, gesehen,
                                     hoechstens=SUGGEST_MAX - len(items))
            items += mehr
            treffer += [b for b in treffer2 if b not in treffer]
        return items, treffer

    # **Zuerst ohne Modell und zuerst im eigenen Index.** Beides kostet
    # nichts. Der Index kennt die beschreibenden BrickLink-Namen und findet
    # damit, was Rebrickable nicht hergibt: `R-3PO` heißt dort nur so, bei
    # BrickLink „R-3PO Protocol Droid".
    aus_liste = integrations.suchbegriffe(q, nur_liste=True)
    items, treffer = im_abzug(aus_liste)
    # `begriffe` sammelt **alles Versuchte** – der Rebrickable-Teil weiter
    # unten arbeitet damit weiter, wenn der eigene Abzug nichts hergab.
    begriffe = list(aus_liste)
    if not items:
        # Jetzt erst das Modell – es sieht den ganzen Satz und kennt
        # Wörter, die in keiner Katalogliste stehen.
        vom_modell = [b for b in integrations.suchbegriffe(q)
                      if b not in begriffe]
        mehr, treffer2 = im_abzug(vom_modell)
        items += mehr
        treffer += [b for b in treffer2 if b not in treffer]
        begriffe += vom_modell
    if not begriffe:
        return {"begriffe": [], "items": []}
    # **Auch für Rebrickable gilt: der genaueste Begriff zuerst.** Sortiert
    # wird sonst nur noch innerhalb von `im_abzug`; hier unten lief danach
    # „C-3PO" vor „C-3PO red", und die Eingrenzung verpuffte.
    begriffe.sort(key=lambda b: len(_such_woerter(b)), reverse=True)
    # Hat der eigene Abzug etwas, ist Rebrickable nicht mehr nötig: Die
    # Antwort ist da, kostenlos und mit den beschreibenden Namen. Jede
    # weitere Anfrage wäre nur Wartezeit für den Tippenden und Last auf
    # einem fremden Kontingent.
    if items:
        _begriffe_bewaehrt(q, treffer)
        return {"begriffe": treffer, "items": items[:SUGGEST_MAX]}
    if not integrations.rebrickable_enabled():
        # Ohne Schlüssel gibt es keinen zweiten Versuch – aber das ist kein
        # Grund, den ersten wegzuwerfen.
        _begriffe_bewaehrt(q, treffer)
        return {"begriffe": treffer, "items": items[:SUGGEST_MAX]}
    for begriff in begriffe[:KATALOG_KI_VERSUCHE]:
        try:
            gefunden = integrations.search_catalog(begriff, item_type, page=1)
        except (requests.RequestException, ValueError):
            # Ein Fehlschlag beim Zusatzversuch darf die Suche nicht mit
            # einem Fehler beenden – ohne KI stand hier vorher schlicht eine
            # leere Liste, und dabei soll es bleiben.
            continue
        neu = 0
        for eintrag in gefunden.get("items", []):
            kennung = (eintrag.get("item_id"), eintrag.get("item_type"))
            if kennung in gesehen:
                continue
            gesehen.add(kennung)
            items.append(eintrag)
            neu += 1
        if neu:
            treffer.append(begriff)
        if len(items) >= SUGGEST_MAX:
            break
    _begriffe_bewaehrt(q, treffer)
    return {"begriffe": treffer, "items": items[:SUGGEST_MAX]}


@app.post("/api/collection")
def add_item(body: AddItemBody, user: dict = Depends(current_user)):
    # Kaufpreise gehören den Sammlerprofis; von allen anderen wird der Preis
    # übergangen wie beim Wareneingang aus der Einkaufsliste.
    if not user["is_dealer"]:
        body.paid_price, body.paid_source = None, None
    # Vor allem anderen: Nummer und Name auf den Katalogstand bringen. Damit
    # landet eine von Hand getippte `21306` in derselben Zeile wie die
    # gescannte `21306-1`, statt daneben.
    body.item_id, body.name = _bricklink_nummer(
        body.item_id, body.item_type, body.name)
    with core.db() as conn:
        row = conn.execute(
            "SELECT id, quantity, paid_price, condition, price_new, "
            "price_used FROM collection WHERE item_id = ? AND item_type = ? "
            "AND condition = ?",
            (body.item_id, body.item_type, body.condition),
        ).fetchone()
        if row:
            conn.execute("UPDATE collection SET quantity = quantity + ? WHERE id = ?",
                         (body.quantity, row["id"]))
            if body.paid_price is not None:
                # Ein angegebener Preis gehört als eigener Posten ins Buch –
                # genau der Fall „dasselbe Set, anderswo, anderer Preis".
                _kauf_buchen(conn, row["id"], body.quantity, body.paid_price,
                             body.paid_source or "")
            elif row["paid_price"] is not None and body.paid_source != "set":
                unit = _unit_price(row["condition"], row["price_new"],
                                   row["price_used"])
                if unit:
                    _kauf_buchen(conn, row["id"], body.quantity,
                                 round(unit * body.quantity, 2), "geschätzt")
            return {"ok": True, "merged": True,
                    "quantity": row["quantity"] + body.quantity}
        try:
            cur = conn.execute(
                "INSERT INTO collection (item_id, item_type, name, img_url, "
                "bricklink_url, quantity, condition, notes, year, paid_price, "
                "paid_source, paid_at, theme, added_by, added_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (body.item_id, body.item_type, body.name, body.img_url,
                 body.bricklink_url, body.quantity, body.condition, body.notes,
                 body.year or None, body.paid_price,
                 ((body.paid_source or "manual")
                  if body.paid_price is not None else None),
                 int(time.time()) if body.paid_price is not None else None,
                 themes.for_item(body.item_id, body.item_type),
                 user["id"], int(time.time())),
            )
            if body.paid_price is not None:
                _kauf_buchen(conn, cur.lastrowid, body.quantity,
                             body.paid_price, body.paid_source or "")
        except sqlite3.IntegrityError:
            # Zwei Anfragen für denselben, noch nicht vorhandenen Artikel
            # gleichzeitig: Beide sahen oben keine Zeile, eine legt sie an,
            # die zweite lief in die eindeutige Bedingung – und der Anwender
            # bekam einen Serverfehler, während sein Stück verschwand.
            # Jetzt wird daraus nachträglich das Zusammenführen.
            conn.execute(
                "UPDATE collection SET quantity = quantity + ? WHERE "
                "item_id = ? AND item_type = ? AND condition = ?",
                (body.quantity, body.item_id, body.item_type, body.condition))
            neu = conn.execute(
                "SELECT id, quantity FROM collection WHERE item_id = ? AND "
                "item_type = ? AND condition = ?",
                (body.item_id, body.item_type, body.condition)).fetchone()
            return {"ok": True, "merged": True,
                    "quantity": neu["quantity"] if neu else body.quantity}
        new_id = cur.lastrowid
    _maybe_fetch_prices_async(new_id, body.item_id)
    _bild_holen_async(body.img_url)
    _maybe_fetch_theme_async(body.item_id, body.item_type)
    if body.item_type == "set":
        _maybe_fetch_set_contents_async(body.item_id)
    return {"ok": True, "merged": False, "quantity": body.quantity}


@app.patch("/api/collection/{entry_id}")
def update_item(entry_id: int, body: UpdateItemBody,
                user: dict = Depends(current_user)):
    with core.db() as conn:
        row = conn.execute("SELECT * FROM collection WHERE id = ?",
                           (entry_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Eintrag nicht gefunden")
        # Kaufpreise sind Sache der Sammlerprofis – sehen wie setzen. Bisher
        # nahm die Schnittstelle den Preis von jedem an und setzte dabei das
        # ganze Kaufbuch auf einen Posten zurück.
        # „Bezahlt“ geleert kommt als `null` – und ist etwas anderes als
        # „nicht angegeben“. Bisher galt beides als nicht angegeben: Das Feld
        # stand leer da, der Preis blieb in der Datenbank und war nach dem
        # Neuladen zurück (Gesamttest 26.09.2026).
        preis_leeren = ("paid_price" in body.model_fields_set
                        and body.paid_price is None)
        if ((body.paid_price is not None or preis_leeren)
                and not user["is_dealer"]):
            raise HTTPException(403, "Kaufpreise setzen nur Sammlerprofis")
        if preis_leeren:
            conn.execute("UPDATE collection SET paid_price = NULL, "
                         "paid_source = NULL, paid_at = NULL WHERE id = ?",
                         (entry_id,))
            conn.execute("DELETE FROM purchases WHERE entry_id = ?",
                         (entry_id,))
        if body.item_id and body.item_id != row["item_id"]:
            dup = conn.execute(
                "SELECT 1 FROM collection WHERE item_id = ? AND item_type = ? "
                "AND condition = ? AND id != ?",
                (body.item_id, row["item_type"],
                 body.condition or row["condition"], entry_id),
            ).fetchone()
            if dup:
                raise HTTPException(409, "Diese Nummer ist schon in der Sammlung "
                                         "– lösche stattdessen diesen Eintrag und "
                                         "erhöhe dort die Anzahl")
        if body.condition and body.condition != row["condition"]:
            other = conn.execute(
                "SELECT id, quantity, paid_price, paid_source FROM collection "
                "WHERE item_id = ? AND item_type = ? AND condition = ? "
                "AND id != ?",
                (body.item_id or row["item_id"], row["item_type"],
                 body.condition, entry_id)).fetchone()
            if other:
                # Zielzustand existiert schon: Einträge zusammenführen
                paid_sum = None
                if row["paid_price"] is not None or other["paid_price"] is not None:
                    paid_sum = round((row["paid_price"] or 0)
                                     + (other["paid_price"] or 0), 2)
                src_manual = (row["paid_source"] == "manual"
                              or other["paid_source"] == "manual")
                conn.execute(
                    "UPDATE collection SET quantity = quantity + ?, "
                    "paid_price = ?, paid_source = ?, paid_at = ? "
                    "WHERE id = ?",
                    (row["quantity"], paid_sum,
                     ("manual" if src_manual else "auto")
                     if paid_sum is not None else None,
                     int(time.time()) if paid_sum is not None else None,
                     other["id"]))
                # Das Kaufbuch zieht mit um – sonst verlöre die
                # zusammengeführte Zeile ihre Einzelposten.
                conn.execute("UPDATE purchases SET entry_id = ? WHERE "
                             "entry_id = ?", (other["id"], entry_id))
                conn.execute("DELETE FROM collection WHERE id = ?",
                             (entry_id,))
                _kaufsumme_nachziehen(conn, other["id"])
                return {"ok": True, "merged": True,
                        "merged_into": other["id"]}
        fields, params = [], []
        for key in ("quantity", "condition", "notes", "item_id", "name",
                    "img_url", "bricklink_url", "year", "paid_price",
                    "theme"):
            value = getattr(body, key)
            if value is not None:
                fields.append(f"{key} = ?")
                params.append(value)
        if body.paid_price is not None:
            fields.append("paid_source = ?")
            params.append("manual")
            fields.append("paid_at = ?")
            params.append(int(time.time()))
        if body.item_id and body.item_id != row["item_id"]:
            # Andere Nummer, andere Preise: Die der alten Nummer blieben
            # sonst an der Zeile stehen, bis irgendwann ein Abruf kam – ohne
            # BrickLink-Schlüssel nie (Gesamttest 26.09.2026).
            fields += ["price_new = NULL", "price_used = NULL",
                       "price_data = NULL", "price_updated_at = NULL"]
        if not fields:
            return {"ok": True}
        params.append(entry_id)
        conn.execute(
            f"UPDATE collection SET {', '.join(fields)} WHERE id = ?", params)
        if body.paid_price is not None:
            # Von Hand gesetzt heißt: Das ist ab jetzt der Betrag für diese
            # Zeile. Das Buch wird auf einen Posten zurückgesetzt, sonst
            # stünde daneben eine Aufstellung, die etwas anderes ergibt.
            menge = conn.execute("SELECT quantity FROM collection WHERE id = ?",
                                 (entry_id,)).fetchone()
            conn.execute("DELETE FROM purchases WHERE entry_id = ?", (entry_id,))
            _kauf_buchen(conn, entry_id, menge["quantity"] if menge else 1,
                         body.paid_price, "manual")
        elif (body.quantity is not None and 0 < body.quantity < row["quantity"]):
            # Weniger Stück heißt weniger bezahlt: Das Kaufbuch geht mit,
            # wie beim Tausch. Sonst standen nach „3 → 1“ weiter die 8 € für
            # drei Stück an der Zeile, und Einkauf wie Gewinn logen.
            _kaufbuch_abgang(conn, entry_id, row["quantity"] - body.quantity)
        if body.quantity == 0:
            conn.execute("DELETE FROM collection WHERE id = ?", (entry_id,))
            conn.execute("DELETE FROM purchases WHERE entry_id = ?", (entry_id,))
            geloescht = True
        else:
            geloescht = False
    if geloescht:
        # Wie beim Löschen über den Mülleimer: Fotos gehören zum Eintrag.
        fotos = _fotos_aufraeumen(row["item_type"], row["item_id"])
        return {"ok": True, "deleted": True, "photos_removed": fotos}
    if body.item_id:
        _maybe_fetch_prices_async(entry_id, body.item_id)
    return {"ok": True}


class KaufBody(BaseModel):
    quantity: int = Field(default=1, ge=1, le=999)
    price: float | None = Field(default=None, ge=0, allow_inf_nan=False)   # Gesamtpreis des Kaufs
    source: str = Field(default="", max_length=80)
    bought_at: int | None = Field(default=None, ge=0, le=4102444800)
    note: str = Field(default="", max_length=300)


@app.get("/api/collection/{entry_id}/purchases")
def kaeufe_lesen(entry_id: int, user: dict = Depends(dealer_user)):
    """Die einzelnen Käufe zu einem Eintrag – neueste zuerst."""
    with core.db() as conn:
        rows = conn.execute(
            "SELECT id, quantity, unit_price, source, bought_at, note "
            "FROM purchases WHERE entry_id = ? "
            "ORDER BY COALESCE(bought_at, created_at) DESC, id DESC",
            (entry_id,)).fetchall()
    return {"purchases": [dict(r) for r in rows]}


@app.post("/api/collection/{entry_id}/purchases")
def kauf_anlegen(entry_id: int, body: KaufBody,
                 user: dict = Depends(dealer_user)):
    """Einen weiteren Kauf eintragen – dasselbe Set, anderswo, anderer Preis.

    Die Stückzahl des Eintrags wächst mit: Wer einen zweiten Kauf einträgt,
    hat auch ein zweites Exemplar.
    """
    with core.db() as conn:
        row = conn.execute("SELECT id FROM collection WHERE id = ?",
                           (entry_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Eintrag nicht gefunden")
        conn.execute("UPDATE collection SET quantity = quantity + ? WHERE id = ?",
                     (body.quantity, entry_id))
        _kauf_buchen(conn, entry_id, body.quantity, body.price,
                     body.source, body.bought_at, body.note)
        stand = conn.execute(
            "SELECT quantity, paid_price FROM collection WHERE id = ?",
            (entry_id,)).fetchone()
    return {"ok": True, "quantity": stand["quantity"],
            "paid_price": stand["paid_price"]}


@app.delete("/api/collection/{entry_id}/purchases/{kauf_id}")
def kauf_loeschen(entry_id: int, kauf_id: int,
                  user: dict = Depends(dealer_user)):
    """Einen Kauf zurücknehmen – die Stückzahl geht mit zurück."""
    with core.db() as conn:
        k = conn.execute(
            "SELECT quantity FROM purchases WHERE id = ? AND entry_id = ?",
            (kauf_id, entry_id)).fetchone()
        if not k:
            raise HTTPException(404, "Kauf nicht gefunden")
        conn.execute("DELETE FROM purchases WHERE id = ?", (kauf_id,))
        # Nie unter ein Stück: Der Eintrag selbst wird hier nicht gelöscht,
        # dafür gibt es den Papierkorb an der Karte.
        conn.execute("UPDATE collection SET quantity = MAX(1, quantity - ?) "
                     "WHERE id = ?", (k["quantity"], entry_id))
        _kaufsumme_nachziehen(conn, entry_id)
        stand = conn.execute(
            "SELECT quantity, paid_price FROM collection WHERE id = ?",
            (entry_id,)).fetchone()
    return {"ok": True, "quantity": stand["quantity"],
            "paid_price": stand["paid_price"] if stand else None}


@app.delete("/api/collection/{entry_id}")
def delete_item(entry_id: int, user: dict = Depends(current_user)):
    with core.db() as conn:
        row = conn.execute(
            "SELECT item_id, item_type FROM collection WHERE id = ?",
            (entry_id,)).fetchone()
        cur = conn.execute("DELETE FROM collection WHERE id = ?", (entry_id,))
        if cur.rowcount == 0:
            raise HTTPException(404, "Eintrag nicht gefunden")
        # Das Kaufbuch gehört zum Eintrag – sonst bliebe es als Waise liegen
        # und tauchte bei einer neu angelegten Zeile mit derselben Nummer
        # wieder auf.
        conn.execute("DELETE FROM purchases WHERE entry_id = ?", (entry_id,))
    fotos = _fotos_aufraeumen(row["item_type"], row["item_id"]) if row else 0
    return {"ok": True, "photos_removed": fotos}


# ---------------------------------------------------------------- Wunschliste

class WantedBody(BaseModel):
    item_id: str = Field(min_length=1, max_length=60)
    item_type: str = Field(default="minifig", pattern=ITEM_TYPE_RE)
    name: str = Field(min_length=1, max_length=300)
    img_url: str = Field(default="", max_length=600, pattern=IMG_URL_RE)
    bricklink_url: str = Field(default="", max_length=600)
    year: int = Field(default=0, ge=0, le=2100)
    notes: str = Field(default="", max_length=1000)


class AcquireBody(BaseModel):
    condition: str = Field(default="used", pattern="^(new|used)$")
    paid_price: float | None = Field(default=None, ge=0, allow_inf_nan=False)


@app.get("/api/wanted")
def get_wanted(user: dict = Depends(current_user)):
    with core.db() as conn:
        rows = conn.execute(
            "SELECT w.*, u.username AS added_by_name, "
            "(SELECT SUM(c.quantity) FROM collection c WHERE c.item_id = w.item_id "
            "AND c.item_type = w.item_type) AS owned, "
            "(SELECT GROUP_CONCAT(c2.item_id || '|' || c2.name || '|' || sc.qty, ';;') "
            " FROM set_contents sc JOIN collection c2 "
            " ON c2.item_type = 'set' AND c2.item_id = sc.set_no "
            " WHERE sc.fig_no = w.item_id AND w.item_type = 'minifig') AS in_sets "
            "FROM wanted w "
            "LEFT JOIN users u ON u.id = w.added_by "
            "ORDER BY w.added_at DESC").fetchall()
        # Steht der Wunsch schon auf einer offenen Einkaufsliste, ist er
        # unterwegs – das gehört an die Karte, sonst kauft ihn jemand zweimal.
        auf_listen: dict = {}
        for r in conn.execute(
                "SELECT i.item_id, i.item_type, i.qty, l.name "
                "FROM shopping_items i "
                "JOIN shopping_lists l ON l.id = i.list_id "
                "WHERE i.done = 0 AND l.archived = 0 AND l.art = 'einkauf'"):
            e = auf_listen.setdefault((r["item_id"], r["item_type"]),
                                      {"qty": 0, "names": []})
            e["qty"] += r["qty"] or 1
            if r["name"] not in e["names"]:
                e["names"].append(r["name"])
        stats = conn.execute(
            "SELECT COUNT(*) AS count, "
            "COALESCE(SUM(COALESCE(price_used, price_new)), 0) AS est_cost, "
            "COALESCE(SUM(COALESCE(price_new, price_used)), 0) AS est_cost_new "
            "FROM wanted").fetchone()
        # „Im Bau x/y" (3.9.0): Wer schon Teile abgehakt hat, sieht, wie
        # viele es insgesamt sind.
        im_bau = [r["item_id"] for r in rows if r["teile_da"]]
        gesamt = figurteile.anzahl_teile(conn, im_bau)
    items = []
    for r in rows:
        d = dict(r)
        e = auf_listen.get((d["item_id"], d["item_type"]))
        d["on_lists"] = e["names"] if e else []
        d["on_lists_qty"] = e["qty"] if e else 0
        d["teile_da"] = figurteile.haken_lesen(d.get("teile_da"))
        d["im_bau"] = ({"da": len(d["teile_da"]),
                        "gesamt": gesamt.get(d["item_id"], 0)}
                       if d["teile_da"] else None)
        items.append(d)
    return {"items": _namen_de_anhaengen(items), "stats": dict(stats)}


def _wuensche_geaendert() -> None:
    """Zeigt diese Instanz ihre Wunschliste im Tausch-Netzwerk, zieht sie
    nach – im Hintergrund, und nur dann. Sonst passiert hier nichts."""
    try:
        import community
        community.wuensche_nachziehen_im_hintergrund()
    except Exception:
        pass


@app.post("/api/wanted")
def add_wanted(body: WantedBody, user: dict = Depends(current_user)):
    body.item_id, body.name = _bricklink_nummer(
        body.item_id, body.item_type, body.name)
    with core.db() as conn:
        exists = conn.execute(
            "SELECT 1 FROM wanted WHERE item_id = ? AND item_type = ?",
            (body.item_id, body.item_type)).fetchone()
        if exists:
            return {"ok": True, "exists": True}
        owned = conn.execute(
            "SELECT COALESCE(SUM(quantity), 0) AS quantity FROM collection "
            "WHERE item_id = ? AND item_type = ?",
            (body.item_id, body.item_type)).fetchone()
        cur = conn.execute(
            "INSERT INTO wanted (item_id, item_type, name, img_url, "
            "bricklink_url, year, notes, added_by, added_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (body.item_id, body.item_type, body.name, body.img_url,
             body.bricklink_url, body.year or None, body.notes,
             user["id"], int(time.time())))
        new_id = cur.lastrowid
    _maybe_fetch_prices_async(new_id, body.item_id, table="wanted")
    _wuensche_geaendert()
    return {"ok": True, "exists": False,
            "owned": owned["quantity"] if owned else 0}


class WantedUpdateBody(BaseModel):
    item_id: str | None = Field(default=None, min_length=1, max_length=60)
    name: str | None = Field(default=None, min_length=1, max_length=300)
    img_url: str | None = Field(default=None, max_length=600)
    bricklink_url: str | None = Field(default=None, max_length=600)
    year: int | None = Field(default=None, ge=0, le=2100)
    notes: str | None = Field(default=None, max_length=1000)


@app.patch("/api/wanted/{wanted_id}")
def update_wanted(wanted_id: int, body: WantedUpdateBody,
                  user: dict = Depends(current_user)):
    with core.db() as conn:
        row = conn.execute("SELECT * FROM wanted WHERE id = ?",
                           (wanted_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Eintrag nicht gefunden")
        if body.item_id and body.item_id != row["item_id"]:
            dup = conn.execute(
                "SELECT 1 FROM wanted WHERE item_id = ? AND item_type = ? "
                "AND id != ?",
                (body.item_id, row["item_type"], wanted_id)).fetchone()
            if dup:
                raise HTTPException(409, "Diese Nummer steht schon auf der "
                                         "Wunschliste")
        fields, params = [], []
        for key in ("item_id", "name", "img_url", "bricklink_url", "year",
                    "notes"):
            value = getattr(body, key)
            if value is not None:
                fields.append(f"{key} = ?")
                params.append(value)
        if fields:
            params.append(wanted_id)
            conn.execute(f"UPDATE wanted SET {', '.join(fields)} WHERE id = ?",
                         params)
    if body.item_id:
        _maybe_fetch_prices_async(wanted_id, body.item_id, table="wanted")
    return {"ok": True}


@app.post("/api/wanted/{wanted_id}/refresh_prices")
def refresh_wanted_prices(wanted_id: int, user: dict = Depends(current_user)):
    if not integrations.preise_moeglich():
        raise HTTPException(501, "BrickLink-API nicht konfiguriert")
    with core.db() as conn:
        row = conn.execute("SELECT * FROM wanted WHERE id = ?",
                           (wanted_id,)).fetchone()
    if not row:
        raise HTTPException(404, "Eintrag nicht gefunden")
    entry = dict(row)
    if entry["item_id"].startswith(("fig-", "manuell-", "custom-")):
        raise HTTPException(400, "Ohne BrickLink-Nummer kein Preis")
    try:
        _fetch_and_store_prices(entry, "wanted", source="manuell")
        return {"ok": True}
    except LookupError as e:
        raise HTTPException(404, str(e))
    except requests.Timeout:
        raise HTTPException(504, "BrickLink antwortet nicht")
    except requests.RequestException:
        raise HTTPException(502, "BrickLink nicht erreichbar")


@app.delete("/api/wanted/{wanted_id}")
def delete_wanted(wanted_id: int, user: dict = Depends(current_user)):
    with core.db() as conn:
        row = conn.execute(
            "SELECT item_id, item_type FROM wanted WHERE id = ?",
            (wanted_id,)).fetchone()
        cur = conn.execute("DELETE FROM wanted WHERE id = ?", (wanted_id,))
        if cur.rowcount == 0:
            raise HTTPException(404, "Eintrag nicht gefunden")
    fotos = _fotos_aufraeumen(row["item_type"], row["item_id"]) if row else 0
    _wuensche_geaendert()
    return {"ok": True, "photos_removed": fotos}


@app.post("/api/wanted/{wanted_id}/acquire")
def acquire_wanted(wanted_id: int, body: AcquireBody,
                   user: dict = Depends(current_user)):
    """Gekauft! Wunsch in die Sammlung verschieben."""
    with core.db() as conn:
        w = conn.execute("SELECT * FROM wanted WHERE id = ?",
                         (wanted_id,)).fetchone()
        if not w:
            raise HTTPException(404, "Eintrag nicht gefunden")
        unit = _unit_price(body.condition, w["price_new"], w["price_used"])
        manual = body.paid_price is not None and bool(user["is_dealer"])
        paid_val = round(body.paid_price, 2) if manual \
            else (round(unit, 2) if unit else None)
        now = int(time.time())
        row = conn.execute(
            "SELECT id, paid_price FROM collection WHERE item_id = ? "
            "AND item_type = ? AND condition = ?",
            (w["item_id"], w["item_type"], body.condition)).fetchone()
        if row:
            conn.execute("UPDATE collection SET quantity = quantity + 1 "
                         "WHERE id = ?", (row["id"],))
            if manual:
                _kauf_buchen(conn, row["id"], 1, paid_val, "manual", now)
            elif row["paid_price"] is not None and unit:
                _kauf_buchen(conn, row["id"], 1, round(unit, 2), "geschätzt", now)
        else:
            cur_neu = conn.execute(
                "INSERT INTO collection (item_id, item_type, name, img_url, "
                "bricklink_url, quantity, condition, notes, year, price_new, "
                "price_used, price_updated_at, price_data, price_region, "
                "price_currency, paid_price, "
                "paid_source, paid_at, added_by, added_at) "
                "VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, "
                "?, ?, ?)",
                (w["item_id"], w["item_type"], w["name"], w["img_url"],
                 w["bricklink_url"], body.condition, w["notes"], w["year"],
                 w["price_new"], w["price_used"], w["price_updated_at"],
                 w["price_data"], w["price_region"], w["price_currency"],
                 paid_val,
                 ("manual" if manual else "auto") if paid_val is not None else None,
                 now if paid_val is not None else None,
                 user["id"], now))
            if paid_val is not None:
                _kauf_buchen(conn, cur_neu.lastrowid, 1, paid_val,
                             "manual" if manual else "geschätzt", now)
        conn.execute("DELETE FROM wanted WHERE id = ?", (wanted_id,))
    _wuensche_geaendert()
    return {"ok": True, "merged": bool(row)}


def _store_set_contents(set_no: str, figs: list):
    with core.db() as conn:
        conn.execute("DELETE FROM set_contents WHERE set_no = ?", (set_no,))
        for f in figs:
            conn.execute(
                "INSERT OR REPLACE INTO set_contents "
                "(set_no, fig_no, qty, name, img_url) VALUES (?, ?, ?, ?, ?)",
                (set_no, f["item_id"], f.get("qty", 1),
                 f.get("name") or None, f.get("img_url") or None))
        conn.execute(
            "INSERT INTO set_meta (set_no, figs_fetched_at) VALUES (?, ?) "
            "ON CONFLICT(set_no) DO UPDATE SET figs_fetched_at = excluded.figs_fetched_at",
            (set_no, int(time.time())))


def _maybe_fetch_set_contents_async(set_no: str):
    if not integrations.bricklink_enabled() or set_no.startswith("manuell-"):
        return

    def run():
        try:
            _store_set_contents(set_no, integrations.bricklink_subsets(set_no))
        except Exception:
            return
        # Jetzt erst kann der Rückfall über die Figuren greifen – vorher gab
        # es die Set-Inhalte noch gar nicht.
        _thema_nachtragen(set_no, "set")

    threading.Thread(target=run, daemon=True).start()


def _thema_nachtragen(item_id: str, item_type: str) -> None:
    """Thema für einen Eintrag bestimmen und speichern, falls noch keins da
    ist. Läuft im Hintergrund, weil dahinter ein BrickLink-Abruf steckt."""
    try:
        thema = _theme_nachschlagen(item_id, item_type)
    except Exception:
        return
    if not thema:
        return
    with core.db() as conn:
        conn.execute(
            "UPDATE collection SET theme = ? WHERE item_id = ? "
            "AND item_type = ? AND (theme IS NULL OR theme = '')",
            (thema, item_id, item_type))


def _maybe_fetch_theme_async(item_id: str, item_type: str):
    """Neu erfasste Sets und Teile bekommen ihr Thema von selbst.

    Bei Minifiguren steht es schon in der Nummer und wird beim Einfügen
    gesetzt. Für Sets und Teile braucht es einen Abruf – der lief bisher
    nur, wenn jemand von Hand „Themen nachladen" drückte. Wer das nicht
    wusste, sammelte nach und nach Einträge unter „Ohne Thema".
    """
    if (item_type or "").lower() == "minifig":
        return          # steht in der Nummer, ist schon gesetzt
    if item_id.startswith(("fig-", "manuell-", "custom-")):
        return
    threading.Thread(target=_thema_nachtragen, args=(item_id, item_type),
                     daemon=True).start()


@app.get("/api/set_figs/{set_no}")
def get_set_figs(set_no: str, user: dict = Depends(current_user)):
    """Welche Minifiguren stecken in diesem Set – und welche gibt es nur
    hier (`exklusiv`)?"""
    d = _set_figs(set_no)
    _exklusiv_markieren(set_no, d.get("items") or [])
    return d


# Figur → Basisnummern der Sets, in denen sie steckt. Neu gebaut, sobald
# sich Setdatei oder Teiledatei ändern (`marke`); 45.000 Zeilen einmal je
# Nacht zu zählen kostet weniger als jede Abfrage einzeln.
_exklusiv_stand: dict = {"marke": None, "index": {}}


def _exklusiv_index() -> dict:
    """**Nach BrickLink-Nummer zählen, wo es eine eindeutige gibt.** Die
    gezeigten Inhalte kommen oft von BrickLink oder aus `set_contents` und
    tragen deren Nummern; nach Rebrickable gezählt fände die Markierung sie
    nicht. Ohne eindeutige Abbildung bleibt die Rebrickable-Nummer – die
    steht dann auch in der Liste. Gezählt wird die **Basisnummer**
    des Sets: 75192-1 und eine Neuauflage 75192-2 sind dasselbe Set.
    """
    with core.db() as conn:
        try:
            teile = tuple(conn.execute("SELECT COUNT(*), MAX(rowid) FROM"
                                       " figurteile").fetchone())
        except Exception:
            teile = ()            # Teiledatei noch nie geholt
        marke = (tuple(conn.execute("SELECT COUNT(*), MAX(rowid) FROM"
                                    " set_daten").fetchone()), teile)
        if marke == _exklusiv_stand["marke"]:
            return _exklusiv_stand["index"]
        zeilen = conn.execute("SELECT nr, figuren FROM set_daten WHERE"
                              " figuren != '[]'").fetchall()
    abbildung = _rb_auf_bl()
    index: dict = {}
    for r in zeilen:
        try:
            figuren = json.loads(r["figuren"] or "[]")
        except ValueError:
            continue
        basis = r["nr"].split("-")[0]
        for rb, _ in figuren:
            index.setdefault(abbildung.get(rb, rb), set()).add(basis)
    _exklusiv_stand.update(marke=marke, index=index)
    return index


def _exklusiv_markieren(set_no: str, figs: list) -> None:
    """„eine "exclusiv" markierung …, wenn die Figur nur in diesem Set
    vorhanden ist“ (10.10.2026). Markiert wird nur, was die Setdatei
    in genau diesem Set kennt – eine Figur, von der sie nichts weiß, ist
    unbekannt, nicht exklusiv."""
    if not figs:
        return
    index = _exklusiv_index()
    basis = set_no.split("-")[0]
    for f in figs:
        if index.get(f.get("item_id")) == {basis}:
            f["exklusiv"] = True


def _set_figs(set_no: str) -> dict:
    # Eigene/manuelle Sets kennt BrickLink nicht – gar nicht erst anfragen.
    if set_no.startswith(("custom-", "manuell-")):
        return {"items": []}
    # Ohne eigenen BrickLink-Zugang (der Normalfall seit dem Preisdienst)
    # zählt, was schon gespeichert ist: Beim Erfassen eines Sets und aus
    # Sicherungen kommt der Inhalt mit. Vorher antwortete der Knopf hier mit
    # 501, obwohl die Figuren längst in `set_contents` standen.
    lokal = _set_contents_lokal(set_no)
    # Ein **leerer** gespeicherter Inhalt ist kein Beleg: BrickLink führt
    # die Figuren neuer Sets oft erst Wochen nach dem Erscheinen (75455-1
    # stand im August ohne sw1538 da). Also nur ein gefüllter Inhalt zählt.
    katalog = _set_figs_katalog(set_no)
    if not integrations.bricklink_enabled():
        if lokal and not _katalog_kennt_mehr(katalog, lokal):
            return {"items": lokal, "quelle": "lokal"}
        if katalog is not None:
            return _katalog_antwort(set_no, katalog)
        if lokal:
            return {"items": lokal, "quelle": "lokal"}
        return {"items": [], "quelle": "", "unbekannt": True}
    try:
        figs = integrations.bricklink_subsets(set_no)
        # BrickLink führt neue Sets oft erst Wochen später mit Figuren
        # (75455-1 ohne Boba Fett, 10.10.2026). Weiß der Katalog mehr,
        # gilt der.
        if _katalog_kennt_mehr(katalog, figs):
            return _katalog_antwort(set_no, katalog)
        _store_set_contents(set_no, figs)
        return {"items": figs, "quelle": "bricklink"}
    except LookupError as e:
        if katalog is not None:
            return _katalog_antwort(set_no, katalog)
        raise HTTPException(404, str(e))
    except requests.RequestException as e:
        # BrickLink gestört: lieber den gespeicherten Stand als gar nichts.
        if lokal and not _katalog_kennt_mehr(katalog, lokal):
            return {"items": lokal, "quelle": "lokal"}
        if katalog is not None:
            return _katalog_antwort(set_no, katalog)
        if lokal:
            return {"items": lokal, "quelle": "lokal"}
        if isinstance(e, requests.Timeout):
            raise HTTPException(504, "BrickLink antwortet nicht")
        if isinstance(e, requests.HTTPError):
            code = e.response.status_code if e.response is not None else 0
            raise HTTPException(502, f"BrickLink-Fehler ({code})")
        raise HTTPException(502, "BrickLink nicht erreichbar")


def _set_contents_lokal(set_no: str) -> list | None:
    """Gespeicherter Inhalt eines Sets – None, wenn er nie geholt wurde,
    eine leere Liste, wenn er leer geholt wurde. BrickLink-Nummern ohne Variante stehen mit „-1“ da, deshalb beide.
    """
    namen = [set_no] if "-" in set_no else [set_no, f"{set_no}-1"]
    marken = ",".join("?" * len(namen))
    with core.db() as conn:
        rows = conn.execute(
            f"SELECT set_no, fig_no, qty, name, img_url FROM set_contents "
            f"WHERE set_no IN ({marken}) ORDER BY rowid", namen).fetchall()
        if not rows and not conn.execute(
                f"SELECT 1 FROM set_meta WHERE set_no IN ({marken})",
                namen).fetchone():
            return None
    out = []
    for r in rows:
        no = r["fig_no"]
        safe = requests.utils.quote(no)
        out.append({
            "item_id": no, "item_type": "minifig",
            "name": r["name"] or no, "qty": r["qty"] or 1,
            "img_url": r["img_url"]
            or f"https://img.bricklink.com/ItemImage/MN/0/{safe}.png",
            "bricklink_url": ("https://www.bricklink.com/v2/catalog/"
                              f"catalogitem.page?M={safe}"),
        })
    return out


def _rb_auf_bl() -> dict:
    """Rebrickable-Figur → BrickLink-Nummer, aus der Teiledatei (3.9.0).

    Nur eindeutige: Tragen zwei BrickLink-Figuren dasselbe Gegenstück –
    Varianten, die sich nur im Aufdruck auf der Rückseite unterscheiden –,
    wäre jede Wahl geraten. Dann bleibt die Rebrickable-Nummer stehen.
    """
    paare = {}
    with core.db() as conn:
        try:
            rows = conn.execute("SELECT item_no, rb FROM figurteile"
                                " WHERE rb != ''").fetchall()
        except Exception:
            return {}
    for r in rows:
        paare.setdefault(r["rb"], []).append(r["item_no"])
    eindeutig = {rb: nos[0] for rb, nos in paare.items() if len(nos) == 1}
    # Die Datei schreibt Nummern klein (seit KD 1.22.3); gespeichert wird in
    # der Schreibweise des Katalogs, sonst passte „LLP002" in der Sammlung
    # nicht zu „llp002" im Setinhalt.
    if eindeutig:
        with core.db() as conn:
            try:
                schreib = {r[0].lower(): r[0] for r in conn.execute(
                    "SELECT item_no FROM katalog_index WHERE item_type = 'minifig'")}
            except Exception:
                schreib = {}
        eindeutig = {rb: schreib.get(no.lower(), no) for rb, no in eindeutig.items()}
    return eindeutig


def _set_figs_katalog(set_no: str, abbildung: dict | None = None):
    """Die Figuren eines Sets aus der Setdatei (Rebrickable, 3.9.3).

    None heißt: Die Datei kennt das Set nicht. Eine leere Liste heißt: Sie
    kennt es, und es hat keine Figuren – das ist eine Antwort.

    Anlass: Ohne eigenen BrickLink-Zugang blieb „Enthaltene Figuren“ bei
    jedem Set leer, dessen Inhalt nicht schon gespeichert war (10.10.2026).
    Rebrickable führt die Figuren unter eigenen Nummern; über die
    Teiledatei werden daraus BrickLink-Nummern, sonst bleibt `fig-…` stehen
    und die Zeile zeigt Rebrickables Namen und Bild.
    """
    row = _setdaten(set_no)
    if row is None:
        return None
    try:
        figuren = json.loads(row["figuren"] or "[]")
    except ValueError:
        figuren = []
    if not figuren:
        return []
    if abbildung is None:
        abbildung = _rb_auf_bl()
    with core.db() as conn:
        namen = {r["fig"]: r["name"] for r in conn.execute(
            "SELECT fig, name FROM set_daten_fig WHERE fig IN (%s)"
            % ",".join("?" * len(figuren)), [f for f, _ in figuren])}
        bl_namen = {}
        bl = [abbildung[f] for f, _ in figuren if f in abbildung]
        if bl:
            bl_namen = {r["item_no"]: r["name"] for r in conn.execute(
                "SELECT item_no, name FROM katalog_index WHERE item_type ="
                " 'minifig' AND item_no IN (%s)" % ",".join("?" * len(bl)), bl)}
    out = []
    for rb, n in figuren:
        no = abbildung.get(rb)
        if no:
            safe = requests.utils.quote(no)
            out.append({
                "item_id": no, "item_type": "minifig",
                "name": bl_namen.get(no) or namen.get(rb) or no,
                "qty": int(n) or 1,
                "img_url": f"https://img.bricklink.com/ItemImage/MN/0/{safe}.png",
                "bricklink_url": ("https://www.bricklink.com/v2/catalog/"
                                  f"catalogitem.page?M={safe}")})
        else:
            out.append({
                "item_id": rb, "item_type": "minifig",
                "name": namen.get(rb) or rb, "qty": int(n) or 1,
                "img_url": f"https://cdn.rebrickable.com/media/sets/{rb}.jpg",
                "bricklink_url": "", "rebrickable": True})
    return out


def _katalog_kennt_mehr(katalog, figs) -> bool:
    """Hat die Setdatei mehr Figuren als BrickLink oder der gespeicherte
    Stand? Dann ist der andere unvollständig, nicht der Katalog."""
    if not katalog:
        return False
    return (sum(f.get("qty", 1) for f in katalog)
            > sum(f.get("qty", 1) for f in (figs or [])))


def _katalog_antwort(set_no: str, katalog: list) -> dict:
    """Antwort aus der Setdatei – und speichern, **wenn alles abgebildet ist**.

    Eine `fig-…`-Nummer in `set_contents` brächte „👥 3/4“, die Fehlliste
    und die Rückfrage beim Löschen durcheinander: Die rechnen mit
    BrickLink-Nummern der Sammlung. Fehlt eine Abbildung, wird der Inhalt
    nur gezeigt.
    """
    if katalog and not any(f.get("rebrickable") for f in katalog):

        _store_set_contents(set_no, katalog)
    return {"items": katalog, "quelle": "katalog"}


def _inhalt_ergaenzen(nr: str, figs: list) -> None:
    """Einen gespeicherten Set-Inhalt im Hintergrund ergänzen – und merken,
    welche Figuren neu dazukamen.

    **Nicht still.** „wenn man ein set schon in der Sammlung hat und eine
    Figur dazu kommt, sollte die App fragen, ob diese in die Sammlung
    hinzugefügt werden soll“ (10.10.2026). Beim Erfassen eines Sets
    fragt die App das schon; ein Inhalt, der erst Wochen später vollständig
    wird (75455-1), entging dieser Frage bisher ganz. Gefragt wird nur, wenn
    es vorher einen gespeicherten Inhalt gab.
    """
    vorher = _set_contents_lokal(nr)
    _store_set_contents(nr, figs)
    # Nie geholt heißt nicht „Figuren kamen dazu“: Auf einer frischen
    # Installation mit übernommener Sammlung (Windows, 23.11.2026) fragte
    # die App sonst beim ersten Start jedes Set einzeln nach.
    if vorher is None:
        return
    alt = {f["item_id"]: f.get("qty", 1) for f in vorher}
    jetzt = int(time.time())
    with core.db() as conn:
        for f in figs:
            mehr = f.get("qty", 1) - alt.get(f["item_id"], 0)
            if mehr > 0 and not str(f["item_id"]).startswith("fig-"):
                conn.execute(
                    "INSERT OR REPLACE INTO set_neue_figuren (set_no, fig_no,"
                    " qty, name, img_url, seit) VALUES (?, ?, ?, ?, ?, ?)",
                    (nr, f["item_id"], mehr, f.get("name"), f.get("img_url"),
                     jetzt))


def _setinhalte_nachfuellen() -> int:
    """Eigene Sets ohne oder mit zu kleinem Inhalt aus der Setdatei füllen.

    Damit „👥 3/4“ und die fehlenden Set-Figuren auch ohne BrickLink-Zugang
    stimmen – bisher kam der Inhalt nur beim Erfassen über BrickLink. Nur,
    wo jede Figur eine BrickLink-Nummer hat (siehe `_katalog_antwort`).
    Was dazukommt, fragt die App nach (`_inhalt_ergaenzen`).
    """
    abbildung = _rb_auf_bl()
    with core.db() as conn:
        sets = [r["item_id"] for r in conn.execute(
            "SELECT DISTINCT item_id FROM collection WHERE item_type = 'set'")]
    gefuellt = 0
    for nr in sets:
        if nr.startswith(("custom-", "manuell-")):
            continue
        katalog = _set_figs_katalog(nr, abbildung)
        if not katalog or any(f.get("rebrickable") for f in katalog):
            continue
        if _katalog_kennt_mehr(katalog, _set_contents_lokal(nr)):
            _inhalt_ergaenzen(nr, katalog)
            gefuellt += 1
    return gefuellt


JUNG_JAHRE = 1                 # dieses und letztes Jahr
JUNG_PRUEFEN_ALLE = 14 * 86400
JUNG_JE_LAUF = 10


def _junge_sets_nachpruefen(hoechstens: int = JUNG_JE_LAUF) -> int:
    """Junge eigene Sets bei BrickLink noch einmal ansehen – alle zwei Wochen.

    Anlass: 75455-1 wurde zum Erscheinen gekauft und erfasst; BrickLink
    führte Boba Fett da noch nicht, und der leere Inhalt stand zwei Monate
    (10.10.2026). Ein Inhalt wurde bisher nur einmal geholt. Jetzt
    sieht der Nachtlauf bei Sets aus diesem und dem letzten Jahr nach, ob
    BrickLink inzwischen mehr weiß – nur mit eigenem Zugang, und nur ein
    paar je Nacht, damit das Kontingent den Preisen bleibt. Ohne Zugang
    erledigt das der Abgleich mit der Setdatei (`_setinhalte_nachfuellen`).

    Geändert wird nur der Set-Inhalt, nie die Sammlung – ob neue Figuren
    hinein sollen, fragt die App (`_inhalt_ergaenzen`). Weniger Figuren als
    gespeichert übernimmt er nicht, nur das Prüfdatum.
    """
    if not integrations.bricklink_enabled():
        return 0
    jetzt = int(time.time())
    ab = time.localtime().tm_year - JUNG_JAHRE
    with core.db() as conn:
        rows = conn.execute(
            "SELECT DISTINCT c.item_id FROM collection c"
            " LEFT JOIN set_daten d ON d.nr = c.item_id"
            " LEFT JOIN set_meta m ON m.set_no = c.item_id"
            " WHERE c.item_type = 'set'"
            " AND MAX(COALESCE(d.jahr, 0), COALESCE(c.year, 0)) >= ?"
            " AND COALESCE(m.figs_fetched_at, 0) < ?"
            " ORDER BY COALESCE(m.figs_fetched_at, 0) LIMIT ?",
            (ab, jetzt - JUNG_PRUEFEN_ALLE, hoechstens)).fetchall()
    geaendert = 0
    for r in rows:
        nr = r["item_id"]
        if nr.startswith(("custom-", "manuell-")):
            continue
        try:
            figs = integrations.bricklink_subsets(nr)
        except Exception:
            continue                  # morgen wieder; einzelne überspringen
        alt = _set_contents_lokal(nr) or []
        if sum(f.get("qty", 1) for f in figs) > sum(f.get("qty", 1) for f in alt):
            _inhalt_ergaenzen(nr, figs)
            geaendert += 1
        else:
            with core.db() as conn:
                conn.execute(
                    "INSERT INTO set_meta (set_no, figs_fetched_at) VALUES (?, ?)"
                    " ON CONFLICT(set_no) DO UPDATE SET"
                    " figs_fetched_at = excluded.figs_fetched_at", (nr, jetzt))
    return geaendert


@app.get("/api/set_neue_figuren")
def set_neue_figuren(user: dict = Depends(current_user)):
    """Eigene Sets, zu denen nachträglich Figuren bekannt wurden – je Set
    mit Name, Zustand und den neuen Figuren, für die Nachfrage beim Öffnen.

    Nur Sets, die noch in der Sammlung sind; was zu einem inzwischen
    gelöschten Set gehört, fällt weg.
    """
    with core.db() as conn:
        rows = conn.execute(
            "SELECT n.*, c.name AS set_name, c.condition FROM set_neue_figuren n"
            " JOIN collection c ON c.item_type = 'set' AND c.item_id = n.set_no"
            " ORDER BY n.set_no, n.fig_no").fetchall()
    sets: dict = {}
    for r in rows:
        e = sets.setdefault(r["set_no"], {
            "item_id": r["set_no"], "item_type": "set", "name": r["set_name"],
            "condition": r["condition"], "figuren": []})
        if any(f["item_id"] == r["fig_no"] for f in e["figuren"]):
            continue             # Set in zwei Zuständen erfasst
        safe = requests.utils.quote(r["fig_no"])
        e["figuren"].append({
            "item_id": r["fig_no"], "item_type": "minifig",
            "name": r["name"] or r["fig_no"], "qty": r["qty"],
            "img_url": r["img_url"]
            or f"https://img.bricklink.com/ItemImage/MN/0/{safe}.png",
            "bricklink_url": ("https://www.bricklink.com/v2/catalog/"
                              f"catalogitem.page?M={safe}")})
    return {"sets": list(sets.values())}


class NeueFigurenErledigtBody(BaseModel):
    set_no: str = Field(min_length=1, max_length=40)


@app.post("/api/set_neue_figuren/erledigt")
def set_neue_figuren_erledigt(body: NeueFigurenErledigtBody,
                              user: dict = Depends(current_user)):
    """Gefragt ist gefragt – ob übernommen oder nicht, nicht noch einmal."""
    with core.db() as conn:
        conn.execute("DELETE FROM set_neue_figuren WHERE set_no = ?",
                     (body.set_no,))
    return {"ok": True}


@app.get("/api/set_figs_owned/{set_no}")
def set_figs_owned(set_no: str, user: dict = Depends(current_user)):
    """Welche Figuren dieses Sets sind in der Sammlung – und wie viele
    Exemplare gehören rechnerisch zu diesem Set?

    Arbeitet rein lokal auf set_contents (kein BrickLink-Abruf), damit die
    Rückfrage beim Löschen auch ohne API-Schlüssel funktioniert.
    """
    with core.db() as conn:
        srow = conn.execute(
            "SELECT quantity, condition FROM collection "
            "WHERE item_type = 'set' AND item_id = ?", (set_no,)).fetchone()
        set_qty = srow["quantity"] if srow else 1
        set_cond = srow["condition"] if srow else "used"
        contents = conn.execute(
            "SELECT fig_no, qty FROM set_contents WHERE set_no = ?",
            (set_no,)).fetchall()
        out = []
        for c in contents:
            need = (c["qty"] or 1) * max(1, set_qty)
            rows = conn.execute(
                "SELECT id, item_id, name, img_url, condition, quantity "
                "FROM collection WHERE item_type = 'minifig' AND item_id = ?",
                (c["fig_no"],)).fetchall()
            # zuerst zustandsgleiche Zeilen abbauen
            for r in sorted(rows, key=lambda x: 0
                            if x["condition"] == set_cond else 1):
                if need <= 0:
                    break
                take = min(r["quantity"], need)
                need -= take
                out.append({"id": r["id"], "item_id": r["item_id"],
                            "name": r["name"], "img_url": r["img_url"],
                            "condition": r["condition"],
                            "quantity": r["quantity"], "remove": take})
    return {"items": out}


@app.get("/api/missing_set_figs")
def missing_set_figs(user: dict = Depends(current_user)):
    """Welche Minifiguren fehlen über alle eigenen Sets hinweg?

    Rechnet rein lokal: Bedarf = Set-Inhalt × Anzahl besessener Sets,
    summiert über alle Sets. Davon wird der Bestand abgezogen; was übrig
    bleibt, fehlt. Preise kommen aus der Wunschliste bzw. dem Preisverlauf.
    """
    with core.db() as conn:
        sets = conn.execute(
            "SELECT item_id, name, quantity FROM collection "
            "WHERE item_type = 'set'").fetchall()
        contents = conn.execute(
            "SELECT set_no, fig_no, qty, name, img_url "
            "FROM set_contents").fetchall()
        owned = {r["item_id"]: r["n"] for r in conn.execute(
            "SELECT item_id, COALESCE(SUM(quantity), 0) AS n FROM collection "
            "WHERE item_type = 'minifig' GROUP BY item_id")}
        wanted = {r["item_id"]: r for r in conn.execute(
            "SELECT item_id, price_new, price_used FROM wanted "
            "WHERE item_type = 'minifig'")}

        # Namen aus Sammlung/Wunschliste als Rückfall, falls der Set-Inhalt
        # noch aus einer Version ohne Namensspalte stammt
        known = {r["item_id"]: r for r in conn.execute(
            "SELECT item_id, name, img_url FROM collection "
            "WHERE item_type = 'minifig' "
            "UNION SELECT item_id, name, img_url FROM wanted "
            "WHERE item_type = 'minifig'")}

        # Steht die fehlende Figur schon auf einer Einkaufsliste (z. B.
        # „Flohmarkt")? Dann ist sie unterwegs – das gehört an die Karte.
        on_lists: dict = {}
        for r in conn.execute(
                "SELECT i.item_id, l.name AS list_name, i.qty "
                "FROM shopping_items i "
                "JOIN shopping_lists l ON l.id = i.list_id "
                "WHERE i.item_type = 'minifig' AND i.done = 0 "
                "AND l.archived = 0 AND l.art = 'einkauf'"):
            e = on_lists.setdefault(r["item_id"], {"qty": 0, "lists": []})
            e["qty"] += r["qty"] or 1
            if r["list_name"] not in e["lists"]:
                e["lists"].append(r["list_name"])

        by_set: dict = {}
        stale = set()
        for c in contents:
            by_set.setdefault(c["set_no"], []).append(c)
            if not c["name"]:
                stale.add(c["set_no"])

        need: dict = {}
        for s in sets:
            for c in by_set.get(s["item_id"], []):
                e = need.setdefault(c["fig_no"], {
                    "needed": 0, "name": None, "img_url": None, "sets": []})
                e["needed"] += (c["qty"] or 1) * max(1, s["quantity"])
                e["name"] = e["name"] or c["name"]
                e["img_url"] = e["img_url"] or c["img_url"]
                e["sets"].append({"no": s["item_id"], "name": s["name"],
                                  "qty": c["qty"] or 1})

        items = []
        est_cost = 0.0
        incomplete = set()
        for fig_no, e in need.items():
            have = owned.get(fig_no, 0)
            missing = e["needed"] - have
            if missing <= 0:
                continue
            for s in e["sets"]:
                incomplete.add(s["no"])
            w = wanted.get(fig_no)
            price_new = w["price_new"] if w else None
            price_used = w["price_used"] if w else None
            if price_new is None and price_used is None:
                prow = conn.execute(
                    "SELECT price_new, price_used FROM price_history "
                    "WHERE item_id = ? AND item_type = 'minifig' "
                    "AND (price_new IS NOT NULL OR price_used IS NOT NULL) "
                    "ORDER BY ts DESC LIMIT 1", (fig_no,)).fetchone()
                if prow:
                    price_new, price_used = prow["price_new"], prow["price_used"]
            unit = price_used or price_new
            if unit:
                est_cost += unit * missing
            k = known.get(fig_no)
            items.append({
                "item_id": fig_no,
                "name": e["name"] or (k["name"] if k else None) or fig_no,
                "img_url": e["img_url"] or (k["img_url"] if k else "") or "",
                "bricklink_url": (
                    "https://www.bricklink.com/v2/catalog/catalogitem.page?M="
                    + requests.utils.quote(fig_no)),
                "needed": e["needed"], "owned": have, "missing": missing,
                "sets": e["sets"], "wanted": fig_no in wanted,
                "price_new": price_new, "price_used": price_used,
                "unit_price": unit,
                "on_lists": on_lists.get(fig_no, {}).get("lists", []),
                "on_lists_qty": on_lists.get(fig_no, {}).get("qty", 0),
            })
    # Set-Inhalte ohne Namen stammen aus einer älteren Version. Wie viele
    # Sets noch Details brauchen, meldet die Antwort mit – nachladen kann
    # man sie gezielt über /api/set_contents/refresh.
    owned_nos = {s["item_id"] for s in sets}
    pending = sorted(stale & owned_nos)

    items.sort(key=lambda x: x["name"].lower())
    return {"items": items,
            "stats": {"figs": len(items),
                      "pieces": sum(i["missing"] for i in items),
                      "est_cost": round(est_cost, 2),
                      "sets_incomplete": len(incomplete),
                      "sets_total": len(sets),
                      "details_pending": len(pending),
                      "can_fetch": integrations.bricklink_enabled()}}


@app.post("/api/set_contents/refresh")
def refresh_set_contents(limit: int = 10, user: dict = Depends(current_user)):
    """Namen und Bilder der Set-Figuren von BrickLink nachladen.

    Arbeitet die Sets ab, deren gespeicherter Inhalt noch keine Namen hat
    (Altbestand). Läuft bewusst synchron und in Häppchen, damit die App
    Rückmeldung geben kann, statt still im Hintergrund zu werkeln.
    """
    if not integrations.bricklink_enabled():
        raise HTTPException(501, "BrickLink-API nicht konfiguriert "
                                 "(eigener Zugang unter Mehr → Preise)")
    limit = max(1, min(limit, 25))
    with core.db() as conn:
        rows = conn.execute(
            "SELECT DISTINCT sc.set_no FROM set_contents sc "
            "JOIN collection c ON c.item_type = 'set' AND c.item_id = sc.set_no "
            "WHERE sc.name IS NULL OR sc.name = '' "
            "ORDER BY sc.set_no").fetchall()
    todo = [r["set_no"] for r in rows]
    done, failed = 0, []
    for set_no in todo[:limit]:
        try:
            _store_set_contents(set_no, integrations.bricklink_subsets(set_no))
            done += 1
        except Exception as e:                      # einzelne Sets überspringen
            failed.append({"set_no": set_no, "error": fehlertext(e, 120)})
    return {"ok": True, "updated": done,
            "remaining": max(0, len(todo) - done),
            "failed": failed}


@app.get("/api/duplicates")
def get_duplicates(user: dict = Depends(dealer_user)):
    """Alles mit Menge > 1: pro Eintrag bleibt eins, der Rest ist abgebbar."""
    return _duplicate_items()


def _duplicate_items() -> dict:
    """Abgebbarer Bestand (Menge > 1 minus Behalten/Set-Reservierung)."""
    with core.db() as conn:
        rows = conn.execute(
            "SELECT c.*, "
            "(SELECT COALESCE(SUM(sc.qty * c2.quantity), 0) "
            " FROM set_contents sc JOIN collection c2 "
            " ON c2.item_type = 'set' AND c2.item_id = sc.set_no "
            " WHERE sc.fig_no = c.item_id) AS reserved "
            "FROM collection c "
            "ORDER BY c.name COLLATE NOCASE").fetchall()
    # Zeilen je Artikel gruppieren: Reservierung gilt pro Artikel,
    # nicht pro Zustands-Zeile. Behalten wird bevorzugt "Neu",
    # abgebbar sind zuerst die gebrauchten Exemplare.
    groups = {}
    for r in rows:
        groups.setdefault((r["item_id"], r["item_type"]), []).append(r)
    items = []
    total_value = 0.0
    total_pieces = 0
    for group in groups.values():
        total_qty = sum(r["quantity"] for r in group)
        keep = max(group[0]["reserved"] or 0, 1)
        if total_qty - keep <= 0:
            continue
        # Wie viele werden WIRKLICH für eigene Sets gebraucht?
        set_need = group[0]["reserved"] or 0
        # Behalten-Kontingent zuerst auf Neu-Zeilen anrechnen; dabei
        # trennen, was für Sets reserviert ist und was nur die Behalte-1 ist
        remaining_keep = keep
        remaining_set = set_need
        for r in sorted(group, key=lambda x: 0 if x["condition"] == "new"
                        else 1):
            alloc = min(r["quantity"], remaining_keep)
            remaining_keep -= alloc
            set_alloc = min(alloc, remaining_set)
            remaining_set -= set_alloc
            surplus = r["quantity"] - alloc
            if surplus <= 0:
                continue
            unit = _unit_price(r["condition"], r["price_new"],
                               r["price_used"])
            value = round(unit * surplus, 2) if unit else None
            items.append({
                "id": r["id"], "item_id": r["item_id"],
                "item_type": r["item_type"], "name": r["name"],
                "img_url": r["img_url"], "bricklink_url": r["bricklink_url"],
                "condition": r["condition"], "quantity": r["quantity"],
                "reserved": min(r["quantity"], alloc),
                "set_reserved": set_alloc, "surplus": surplus,
                "unit_price": unit, "value": value,
            })
            total_pieces += surplus
            if value:
                total_value += value
    items.sort(key=lambda x: (x["name"] or "").lower())
    return {"items": items,
            "stats": {"pieces": total_pieces,
                      "value": round(total_value, 2)}}


# ---------------------------------------------------------------- Tausch-Netzwerk
# Liegt seit 2.88.52 in `community.py` und wird am Ende dieser Datei
# eingebunden.

# ---------------------------------------------------------------- Einkaufslisten

class ListBody(BaseModel):
    name: str = Field(min_length=1, max_length=120, pattern=r"\S")


class ListArchiveBody(BaseModel):
    archived: bool = True


class ListItemBody(BaseModel):
    item_id: str = Field(min_length=1, max_length=60)
    item_type: str = Field(default="minifig", pattern=ITEM_TYPE_RE)
    name: str = Field(min_length=1, max_length=300)
    img_url: str = Field(default="", max_length=600, pattern=IMG_URL_RE)
    bricklink_url: str = Field(default="", max_length=600)
    year: int = Field(default=0, ge=0, le=2100)
    qty: int = Field(default=1, ge=1, le=99)
    condition: str = Field(default="used", pattern="^(new|used)$")
    paid_price: float | None = Field(default=None, ge=0, allow_inf_nan=False)


class ReceiveBody(BaseModel):
    condition: str = Field(default="used", pattern="^(new|used)$")
    paid_price: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    mode: str | None = Field(default=None, pattern="^(add|replace)$")


def _maybe_autoarchive(list_id: int) -> bool:
    """Liste automatisch archivieren, wenn alle Artikel abgearbeitet sind."""
    with core.db() as conn:
        row = conn.execute(
            "SELECT COUNT(*) AS c, "
            "SUM(CASE WHEN done = 0 THEN 1 ELSE 0 END) AS o "
            "FROM shopping_items WHERE list_id = ?", (list_id,)).fetchone()
        if row["c"] and (row["o"] or 0) == 0:
            cur = conn.execute(
                "UPDATE shopping_lists SET archived = 1, archived_at = ? "
                "WHERE id = ? AND archived = 0",
                (int(time.time()), list_id))
            return cur.rowcount > 0
    return False


@app.get("/api/lists")
def get_lists(archived: int = 0, user: dict = Depends(current_user)):
    if archived and not user["is_dealer"]:
        raise HTTPException(403, "Das Archiv ist nur für Sammlerprofis")
    with core.db() as conn:
        # Ankaufslisten (18.12.2026) gehören den Apps: Händler erfassen dort,
        # was sie jemandem abkaufen. Die SE nimmt sie per Abgleich an und
        # gibt sie unverändert weiter, zeigt sie aber nicht unter den
        # Einkaufslisten – abgehakt würden sie hier wie ein Einkauf gebucht.
        lists = conn.execute(
            "SELECT l.*, u.username AS created_by_name FROM shopping_lists l "
            "LEFT JOIN users u ON u.id = l.created_by "
            "WHERE l.archived = ? AND l.art != 'ankauf' "
            "ORDER BY l.created_at DESC",
            (1 if archived else 0,)).fetchall()
        # Alle Artikel in einer Abfrage statt einer je Liste – und die
        # deutschen Namen einmal für alle (Durchsicht 17.10.2026).
        alle = conn.execute(
            "SELECT i.*, u.username AS done_by_name FROM shopping_items i "
            "JOIN shopping_lists l ON l.id = i.list_id "
            "LEFT JOIN users u ON u.id = i.done_by "
            "WHERE l.archived = ? AND l.art != 'ankauf' "
            "ORDER BY i.done, i.added_at",
            (1 if archived else 0,)).fetchall()
        mit_namen = _namen_de_anhaengen([dict(r) for r in alle])
        # Auf Verkaufslisten steht unter jedem offenen Posten, was davon in
        # der Sammlung ist – je Zustand, wie in der iOS-App (Sven 01.12.2026).
        verkauf = {l["id"] for l in lists if l["art"] == "verkauf"}
        if verkauf:
            bestand: dict = {}
            for r in conn.execute(
                    "SELECT item_id, item_type, condition, SUM(quantity) AS n "
                    "FROM collection GROUP BY item_id, item_type, condition"):
                bestand.setdefault((r["item_id"], r["item_type"]), {})[
                    "new" if r["condition"] == "new" else "used"] = r["n"]
            for r, z in zip(alle, mit_namen):
                if r["list_id"] in verkauf and not r["done"]:
                    b = bestand.get((r["item_id"], r["item_type"]), {})
                    z["bestand"] = {"new": b.get("new", 0), "used": b.get("used", 0)}
        je_liste: dict = {}
        for r, z in zip(alle, mit_namen):
            je_liste.setdefault(r["list_id"], []).append((r, z))
        out = []
        for entry in lists:
            paare = je_liste.get(entry["id"], [])
            items = [r for r, _ in paare]
            est_used = sum((r["price_used"] or r["price_new"] or 0) * r["qty"]
                           for r in items)
            est_new = sum((r["price_new"] or r["price_used"] or 0) * r["qty"]
                          for r in items)
            est = sum((_unit_price(r["condition"], r["price_new"],
                                   r["price_used"]) or 0) * r["qty"]
                      for r in items)
            open_n = sum(1 for r in items if not r["done"])
            paid_sum = sum(r["paid_price"] or 0 for r in items)
            zeilen = [z for _, z in paare]
            if not user["is_dealer"]:
                # Listen sehen alle, was dafür bezahlt wurde nur Profis.
                for z in zeilen:
                    z["paid_price"] = None
                paid_sum = 0
            out.append({**dict(entry),
                        "items": zeilen,
                        "stats": {"count": len(items), "open": open_n,
                                  "est": round(est, 2),
                                  "est_used": round(est_used, 2),
                                  "est_new": round(est_new, 2),
                                  "paid_sum": round(paid_sum, 2)}})
    return {"lists": out}


def _listen_bild(item: dict) -> str | None:
    """Ein kleines Bild zum Artikel für das PDF – eigene Uploads direkt,
    Katalogbilder aus dem eigenen Speicher (einmal geholt, danach lokal)."""
    url = item.get("img_url") or ""
    try:
        if url.startswith("/uploads/"):
            pfad = os.path.join(_uploads_dir(), os.path.basename(url))
            return pfad if os.path.isfile(pfad) else None
        if url:
            pfad = _katalog_bild(url)
            return (_daumennagel(pfad, 160) or pfad) if pfad else None
    except Exception:
        return None
    return None


@app.get("/api/lists/{list_id}/pdf")
def list_pdf(list_id: int, art: str = "einkauf", prozent: float = 100,
             sprache: str = "de", user: dict = Depends(current_user)):
    """Die Liste als PDF – `art` ist „einkauf“ oder „verkauf“. Einkaufspreise
    stehen nur in der Einkaufsliste und nur für Profis (wie in der Liste
    selbst); in der Verkaufsliste nie."""
    import listen_pdf
    if art not in ("einkauf", "verkauf"):
        raise HTTPException(422, "Unbekannte Fassung")
    with core.db() as conn:
        liste = conn.execute("SELECT * FROM shopping_lists WHERE id = ?",
                             (list_id,)).fetchone()
        if not liste:
            raise HTTPException(404, "Liste nicht gefunden")
        if liste["archived"] and not user["is_dealer"]:
            raise HTTPException(403, "Das Archiv ist nur für Sammlerprofis")
        items = [dict(r) for r in conn.execute(
            "SELECT * FROM shopping_items WHERE list_id = ? "
            "ORDER BY done, added_at", (list_id,))]
    if not user["is_dealer"]:
        for z in items:
            z["paid_price"] = None
    waehrung = next((z["price_currency"] for z in items
                     if z.get("price_currency")), None) or "EUR"
    sprache = "en" if sprache == "en" else "de"
    daten = listen_pdf.erzeugen(
        dict(liste), items, art=art, prozent=prozent, sprache=sprache,
        waehrung=waehrung, absender=_app_title(), bild_fuer=_listen_bild,
        profi=bool(user["is_dealer"]))
    name = listen_pdf.dateiname(liste["name"], art, sprache)
    return Response(content=daten, media_type="application/pdf", headers={
        "Content-Disposition": "attachment; filename*=UTF-8''"
                               + urllib.parse.quote(name),
        "Cache-Control": "no-store"})


@app.post("/api/lists")
def create_list(body: ListBody, user: dict = Depends(dealer_user)):
    with core.db() as conn:
        cur = conn.execute(
            "INSERT INTO shopping_lists (name, created_by, created_at) "
            "VALUES (?, ?, ?)",
            (body.name.strip(), user["id"], int(time.time())))
    return {"ok": True, "id": cur.lastrowid}


class RenameListBody(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    # Einkaufs- oder Verkaufsliste; ohne Angabe bleibt es, wie es ist.
    art: str | None = Field(default=None, pattern="^(einkauf|verkauf|ankauf)$")


@app.post("/api/lists/{list_id}/rename")
def rename_list(list_id: int, body: RenameListBody,
                user: dict = Depends(dealer_user)):
    name = body.name.strip()
    if not name:
        raise HTTPException(400, "Bitte einen Namen eingeben")
    with core.db() as conn:
        row = conn.execute("SELECT id FROM shopping_lists WHERE id = ?",
                           (list_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Liste nicht gefunden")
        conn.execute("UPDATE shopping_lists SET name = ?, "
                     "art = COALESCE(?, art) WHERE id = ?",
                     (name, body.art, list_id))
    return {"ok": True, "name": name}


class InventoriedBody(BaseModel):
    inventoried: bool


@app.post("/api/lists/{list_id}/inventoried")
def set_list_inventoried(list_id: int, body: InventoriedBody,
                         user: dict = Depends(dealer_user)):
    """Liste als inventarisiert markieren – dann zählt ihr Einkauf nicht mehr
    in der Statistik-Summe mit (bereits erfasst)."""
    with core.db() as conn:
        cur = conn.execute(
            "UPDATE shopping_lists SET inventoried = ? WHERE id = ?",
            (int(body.inventoried), list_id))
        if cur.rowcount == 0:
            raise HTTPException(404, "Liste nicht gefunden")
    return {"ok": True, "inventoried": body.inventoried}


@app.post("/api/lists/{list_id}/archive")
def archive_list(list_id: int, body: ListArchiveBody,
                 user: dict = Depends(dealer_user)):
    with core.db() as conn:
        cur = conn.execute(
            "UPDATE shopping_lists SET archived = ?, archived_at = ? "
            "WHERE id = ?",
            (int(body.archived),
             int(time.time()) if body.archived else None, list_id))
        if cur.rowcount == 0:
            raise HTTPException(404, "Liste nicht gefunden")
    return {"ok": True}


@app.delete("/api/lists/{list_id}")
def delete_list(list_id: int, user: dict = Depends(dealer_user)):
    with core.db() as conn:
        conn.execute("DELETE FROM shopping_items WHERE list_id = ?",
                     (list_id,))
        cur = conn.execute("DELETE FROM shopping_lists WHERE id = ?",
                           (list_id,))
        if cur.rowcount == 0:
            raise HTTPException(404, "Liste nicht gefunden")
    return {"ok": True}


@app.post("/api/lists/{list_id}/items")
def add_list_item(list_id: int, body: ListItemBody,
                  user: dict = Depends(dealer_user)):
    with core.db() as conn:
        lst = conn.execute("SELECT archived FROM shopping_lists WHERE id = ?",
                           (list_id,)).fetchone()
        if not lst:
            raise HTTPException(404, "Liste nicht gefunden")
        if lst["archived"]:
            raise HTTPException(400, "Liste ist archiviert")
        ex = conn.execute(
            "SELECT id, qty FROM shopping_items WHERE list_id = ? AND "
            "item_id = ? AND item_type = ? AND condition = ? AND done = 0",
            (list_id, body.item_id, body.item_type,
             body.condition)).fetchone()
        if ex:
            conn.execute("UPDATE shopping_items SET qty = qty + ? "
                         "WHERE id = ?", (body.qty, ex["id"]))
            if body.paid_price is not None:
                conn.execute(
                    "UPDATE shopping_items SET paid_price = "
                    "COALESCE(paid_price, 0) + ? WHERE id = ?",
                    (round(body.paid_price, 2), ex["id"]))
            return {"ok": True, "merged": True, "qty": ex["qty"] + body.qty}
        cur = conn.execute(
            "INSERT INTO shopping_items (list_id, item_id, item_type, name, "
            "img_url, bricklink_url, year, qty, condition, paid_price, "
            "added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (list_id, body.item_id, body.item_type, body.name, body.img_url,
             body.bricklink_url, body.year or None, body.qty, body.condition,
             round(body.paid_price, 2) if body.paid_price is not None
             else None,
             int(time.time())))
        new_id = cur.lastrowid
    _maybe_fetch_prices_async(new_id, body.item_id, table="shopping_items")
    return {"ok": True, "merged": False}


class ItemPriceBody(BaseModel):
    paid_price: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    condition: str | None = Field(default=None, pattern="^(new|used)$")


@app.patch("/api/lists/items/{item_id}")
def update_list_item(item_id: int, body: ItemPriceBody,
                     user: dict = Depends(dealer_user)):
    fields, params = [], []
    if body.paid_price is not None:
        fields.append("paid_price = ?")
        params.append(round(body.paid_price, 2))
    elif "paid_price" in body.model_fields_set:
        # Ausdrücklich geleert: kein Einkaufspreis, es gilt der BrickLink-Ø.
        fields.append("paid_price = NULL")
    if body.condition is not None:
        fields.append("condition = ?")
        params.append(body.condition)
    if not fields:
        return {"ok": True}
    params.append(item_id)
    with core.db() as conn:
        cur = conn.execute(
            f"UPDATE shopping_items SET {', '.join(fields)} WHERE id = ?",
            params)
        if cur.rowcount == 0:
            raise HTTPException(404, "Artikel nicht gefunden")
    return {"ok": True}


@app.delete("/api/lists/items/{item_id}")
def delete_list_item(item_id: int, user: dict = Depends(dealer_user)):
    with core.db() as conn:
        row = conn.execute(
            "SELECT list_id, item_id AS nr, item_type FROM shopping_items "
            "WHERE id = ?", (item_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Artikel nicht gefunden")
        conn.execute("DELETE FROM shopping_items WHERE id = ?", (item_id,))
    fotos = _fotos_aufraeumen(row["item_type"], row["nr"])
    _maybe_autoarchive(row["list_id"])
    return {"ok": True, "photos_removed": fotos}


class OfferBody(BaseModel):
    total: float = Field(ge=0, allow_inf_nan=False)


def _distribute_offer_shares(total: float, values: list) -> list:
    """Verteilt `total` anteilig nach Marktwert auf die Artikel.

    `values` ist der Marktwert je Artikel (Ø-Preis × Menge) in Reihenfolge.
    Artikel ohne Wert (<= 0) bekommen als Gewicht den Ø der bewerteten
    Artikel; sind alle ohne Wert, wird gleichmäßig verteilt. Die Summe
    ergibt exakt `total`. Gibt die Anteile in derselben Reihenfolge zurück.

    Gerechnet wird in Cent: Jeder bekommt seinen abgerundeten Anteil, die
    übrigen Cent gehen an die größten Nachkommareste. Bis 2.90.20 landete
    der ganze Rundungsrest beim letzten Artikel – bei 5 Cent auf sieben
    Artikel stand dort −0,01 € (Gesamttest 26.09.2026).
    """
    priced = [v for v in values if v > 0]
    fallback = (sum(priced) / len(priced)) if priced else 1.0
    weights = [(v if v > 0 else fallback) for v in values]
    total_w = sum(weights) or 1.0
    cent_gesamt = int(round(total * 100))
    genau = [cent_gesamt * w / total_w for w in weights]
    cent = [int(g) for g in genau]
    rest = cent_gesamt - sum(cent)
    # Bei gleichem Rest bekommt wie bisher der hintere Artikel den Cent.
    for i in sorted(range(len(genau)), key=lambda i: (genau[i] - cent[i], i),
                    reverse=True)[:rest]:
        cent[i] += 1
    return [c / 100 for c in cent]


class NetzBody(BaseModel):
    an: bool = True


@app.post("/api/lists/{list_id}/netz")
def liste_ins_netz(list_id: int, body: NetzBody, user: dict = Depends(dealer_user)):
    """Eine Verkaufsliste im Tausch-Netzwerk anbieten – oder herausnehmen.

    Angebote im Netz sind Zeilen der Sammlung (`shared`). Für jeden offenen
    Artikel der Liste wird die passende Zeile (Nummer und Zustand) als
    Verkauf angeboten: so viele Stück, wie auf der Liste stehen, zum Preis
    aus dem Preisfeld der Liste (geteilt durch die Menge) oder sonst zum
    Ø-Marktwert des Zustands. War die Zeile schon zum Tausch angeboten,
    heißt es danach „Tausch oder Verkauf“.

    Herausnehmen nimmt die Angebote dieser Liste wieder aus dem Netz.
    """
    import community
    if not hub.enabled():
        raise HTTPException(400, "Nicht mit dem Tausch-Netzwerk verbunden")
    with core.db() as conn:
        lst = conn.execute("SELECT art, archived FROM shopping_lists WHERE id = ?",
                           (list_id,)).fetchone()
        if not lst:
            raise HTTPException(404, "Liste nicht gefunden")
        if lst["art"] != "verkauf":
            raise HTTPException(400, "Nur Verkaufslisten lassen sich anbieten")
        items = conn.execute(
            "SELECT * FROM shopping_items WHERE list_id = ? AND done = 0",
            (list_id,)).fetchall()
        angeboten, fehlt = [], []
        for it in items:
            z = conn.execute(
                "SELECT * FROM collection WHERE item_id = ? AND item_type = ? "
                "AND condition = ?", (it["item_id"], it["item_type"],
                                      it["condition"])).fetchone()
            if not body.an:
                if it["im_netz"] and z:
                    conn.execute("UPDATE collection SET shared = 0, share_qty = NULL, "
                                 "share_price = NULL, share_deal = CASE WHEN "
                                 "share_deal = 'beides' THEN 'tausch' ELSE share_deal END "
                                 "WHERE id = ?", (z["id"],))
                conn.execute("UPDATE shopping_items SET im_netz = 0 WHERE id = ?",
                             (it["id"],))
                continue
            if not z:
                fehlt.append(it["name"])
                continue
            menge = min(it["qty"] or 1, z["quantity"])
            if it["paid_price"] is not None:
                preis = round(it["paid_price"] / max(1, it["qty"] or 1), 2)
            else:
                unit = _unit_price(it["condition"], it["price_new"], it["price_used"])
                preis = round(unit, 2) if unit else None
            deal = "beides" if (z["shared"] and (z["share_deal"] or "tausch")
                                in ("tausch", "beides")) else "verkauf"
            conn.execute("UPDATE collection SET shared = 1, share_qty = ?, "
                         "share_deal = ?, share_price = ? WHERE id = ?",
                         (menge, deal, preis, z["id"]))
            conn.execute("UPDATE shopping_items SET im_netz = 1 WHERE id = ?",
                         (it["id"],))
            angeboten.append(it["name"])
    try:
        community._angebote_senden()
        gesendet = True
    except Exception:
        gesendet = False             # der nächste Abgleich holt es nach
    return {"ok": True, "angeboten": len(angeboten), "fehlt": fehlt,
            "veroeffentlicht": gesendet}


@app.post("/api/lists/{list_id}/offer")
def distribute_offer(list_id: int, body: OfferBody,
                     user: dict = Depends(dealer_user)):
    """Gesamtpreis anteilig nach BrickLink-Wert auf offene Artikel verteilen."""
    with core.db() as conn:
        lst = conn.execute("SELECT archived FROM shopping_lists WHERE id = ?",
                           (list_id,)).fetchone()
        if not lst:
            raise HTTPException(404, "Liste nicht gefunden")
        if lst["archived"]:
            raise HTTPException(400, "Liste ist archiviert")
        items = conn.execute(
            "SELECT id, qty, condition, price_new, price_used "
            "FROM shopping_items WHERE list_id = ? AND done = 0 ORDER BY id",
            (list_id,)).fetchall()
        if not items:
            raise HTTPException(400, "Keine offenen Artikel in der Liste")

        # Gewicht = Marktwert passend zum Zustand; ohne Preis: Ø der übrigen
        values = [(_unit_price(r["condition"], r["price_new"],
                               r["price_used"]) or 0) * r["qty"]
                  for r in items]
        share_vals = _distribute_offer_shares(body.total, values)
        shares = list(zip(share_vals, [r["id"] for r in items]))
        for share, iid in shares:
            conn.execute("UPDATE shopping_items SET paid_price = ? "
                         "WHERE id = ?", (share, iid))
    return {"ok": True, "count": len(shares),
            "shares": [{"id": iid, "paid_price": s} for s, iid in shares]}


# Was „Rückgängig“ nach einem Verkauf nicht aus dem Schnappschuss zurückschreibt:
# Die Schlüssel vergibt die Datenbank neu, der Abgleich zählt selbst.
_SCHNAPPSCHUSS_OHNE = {"id", "uuid", "updated_at", "rev"}


def _verkaufen(conn, it, body: "ReceiveBody", user: dict, list_name: str,
               now: int) -> dict:
    """Abhaken auf einer **Verkaufsliste**: das Gegenteil des Wareneingangs.

    Die Stücke gehen aus der Sammlung heraus – aus der Zeile mit derselben
    Nummer und demselben Zustand. Das Kaufbuch geht mit (vom jüngsten
    Posten her, wie beim Tausch), und fällt die Menge auf null, verschwindet
    die Zeile. Vorher wird festgehalten, wie Zeile und Kaufbuch aussahen:
    „Rückgängig“ legt es genau so zurück.

    Im Preisfeld steht hier der **Erlös**, nicht ein Einkauf.
    """
    zustand = body.condition
    row = conn.execute(
        "SELECT * FROM collection WHERE item_id = ? AND item_type = ? "
        "AND condition = ?", (it["item_id"], it["item_type"], zustand)).fetchone()
    if not row:
        raise HTTPException(409, "Nicht in der Sammlung ({z})".format(
            z="neu" if zustand == "new" else "gebraucht"))
    menge = it["qty"] or 1
    if row["quantity"] < menge:
        raise HTTPException(409, f"In der Sammlung sind nur {row['quantity']} Stück")
    posten = [dict(p) for p in conn.execute(
        "SELECT * FROM purchases WHERE entry_id = ? ORDER BY id", (row["id"],))]
    schnappschuss = json.dumps({"zeile": dict(row), "kaufbuch": posten},
                               ensure_ascii=False)
    rest = row["quantity"] - menge
    if rest > 0:
        conn.execute("UPDATE collection SET quantity = ? WHERE id = ?",
                     (rest, row["id"]))
        _kaufbuch_abgang(conn, row["id"], menge)
        # Stand das Stück im Tausch-Netzwerk, gehen die verkauften aus dem
        # Angebot – sonst bietet man an, was schon weg ist.
        if row["shared"]:
            angeboten = (row["share_qty"] or row["quantity"]) - menge
            if angeboten > 0:
                conn.execute("UPDATE collection SET share_qty = ? WHERE id = ?",
                             (angeboten, row["id"]))
            else:
                conn.execute("UPDATE collection SET shared = 0, share_qty = NULL, "
                             "share_price = NULL WHERE id = ?", (row["id"],))
        import datetime as _dt
        tag = _dt.datetime.fromtimestamp(now).strftime("%d.%m.%Y")
        zeile = f"{menge}× verkauft über Liste »{list_name}« ({tag})"
        notiz = ((row["notes"] or "") + ("\n" if row["notes"] else "")
                 + zeile).strip()[:1000]
        conn.execute("UPDATE collection SET notes = ? WHERE id = ?",
                     (notiz, row["id"]))
    else:
        conn.execute("DELETE FROM purchases WHERE entry_id = ?", (row["id"],))
        conn.execute("DELETE FROM collection WHERE id = ?", (row["id"],))
    erloes = (round(body.paid_price, 2)
              if body.paid_price is not None and user["is_dealer"]
              else it["paid_price"])
    conn.execute(
        "UPDATE shopping_items SET done = 1, done_at = ?, done_by = ?, "
        "condition = ?, paid_price = ?, recv_entry_id = ?, "
        "recv_mode = 'verkauft', recv_purchase_id = NULL, recv_snapshot = ?, "
        "im_netz = 0 WHERE id = ?",
        (now, user["id"], zustand, erloes, row["id"] if rest > 0 else None,
         schnappschuss, it["id"]))
    return {"ok": True, "sold": True, "rest": rest,
            "war_im_netz": bool(row["shared"])}


def _verkauf_zuruecknehmen(conn, row) -> bool:
    """Den Verkauf aus `_verkaufen` rückgängig machen – Menge und Kaufbuch
    wie vorher. Steht die Zeile noch, bekommt sie die Stücke zurück;
    ist sie weg, wird sie aus dem Schnappschuss neu angelegt."""
    try:
        schnapp = json.loads(row["recv_snapshot"] or "")
    except ValueError:
        return False
    alt = schnapp.get("zeile") or {}
    menge = row["qty"] or 1
    jetzt = conn.execute(
        "SELECT id FROM collection WHERE item_id = ? AND item_type = ? "
        "AND condition = ?",
        (alt.get("item_id"), alt.get("item_type"), alt.get("condition"))).fetchone()
    kaufbuch = schnapp.get("kaufbuch") or []
    if jetzt:
        ziel = jetzt["id"]
        conn.execute("UPDATE collection SET quantity = quantity + ? WHERE id = ?",
                     (menge, ziel))
        if ziel == alt.get("id"):
            # Dieselbe Zeile wie beim Verkauf: Kaufbuch und Notiz wie vorher.
            # Der Abgang hat Posten gekürzt oder gelöscht – welche genau,
            # rechnet man nicht nach, man legt den alten Stand zurück.
            conn.execute("DELETE FROM purchases WHERE entry_id = ?", (ziel,))
            if alt.get("notes") is not None:
                conn.execute("UPDATE collection SET notes = ? WHERE id = ?",
                             (alt["notes"], ziel))
        else:
            # Die alte Zeile ist weg, inzwischen gibt es eine neue: deren
            # Buch bleibt, die verkauften Stücke kommen mit ihrem Anteil dazu.
            kaufbuch = [dict(p, quantity=min(p.get("quantity") or 0, menge))
                        for p in kaufbuch[-1:]] if kaufbuch else []
    else:
        spalten = {r[1] for r in conn.execute("PRAGMA table_info(collection)")}
        werte = {k: v for k, v in alt.items()
                 if k in spalten and k not in _SCHNAPPSCHUSS_OHNE}
        werte["quantity"] = menge
        ziel = conn.execute(
            f"INSERT INTO collection ({', '.join(werte)}) VALUES "
            f"({', '.join('?' for _ in werte)})", tuple(werte.values())).lastrowid
    pspalten = {r[1] for r in conn.execute("PRAGMA table_info(purchases)")}
    for p in kaufbuch:
        werte = {k: v for k, v in p.items()
                 if k in pspalten and k not in _SCHNAPPSCHUSS_OHNE}
        werte["entry_id"] = ziel
        conn.execute(f"INSERT INTO purchases ({', '.join(werte)}) VALUES "
                     f"({', '.join('?' for _ in werte)})", tuple(werte.values()))
    _kaufsumme_nachziehen(conn, ziel)
    return True


@app.post("/api/lists/items/{item_id}/receive")
def receive_list_item(item_id: int, body: ReceiveBody,
                      user: dict = Depends(current_user)):
    """Artikel ist da: in die Sammlung verschieben (darf jeder)."""
    now = int(time.time())
    with core.db() as conn:
        it = conn.execute("SELECT * FROM shopping_items WHERE id = ?",
                          (item_id,)).fetchone()
        if not it:
            raise HTTPException(404, "Artikel nicht gefunden")
        if it["done"]:
            raise HTTPException(409, "Artikel ist schon in der Sammlung")
        lst = conn.execute("SELECT name, art FROM shopping_lists WHERE id = ?",
                           (it["list_id"],)).fetchone()
        list_name = lst["name"] if lst else ""
        if lst and lst["art"] == "verkauf":
            antwort = _verkaufen(conn, it, body, user, list_name, now)
            list_id = it["list_id"]
    if lst and lst["art"] == "verkauf":
        antwort["list_archived"] = _maybe_autoarchive(list_id)
        if antwort.get("war_im_netz"):
            import community
            community.angebote_nachziehen_im_hintergrund()
        return antwort
    with core.db() as conn:
        import datetime as _dt
        _d = _dt.datetime.fromtimestamp(now).strftime("%d.%m.%Y")
        note_line = f"Von Liste »{list_name}« ({_d})" if list_name else ""
        unit = _unit_price(body.condition, it["price_new"], it["price_used"])
        if body.paid_price is not None and user["is_dealer"]:
            paid_val, manual = round(body.paid_price, 2), True
        elif it["paid_price"] is not None:
            paid_val, manual = round(it["paid_price"], 2), True
        else:
            paid_val = round(unit * it["qty"], 2) if unit else None
            manual = False
        row = conn.execute(
            "SELECT id, quantity, paid_price FROM collection WHERE "
            "item_id = ? AND item_type = ? AND condition = ?",
            (it["item_id"], it["item_type"], body.condition)).fetchone()
        if row and body.mode is None:
            # Schon vorhanden: Frontend soll nachfragen
            return {"ok": False, "need_mode": True,
                    "owned": row["quantity"]}
        # **Jeder Kauf gehört ins Kaufbuch** – `paid_price` ist nur die Summe
        # daraus. Hier wurde der Preis bisher direkt in die Zeile
        # geschrieben: Kam danach ein zweites Exemplar mit Preis dazu, rechnete
        # `_kaufsumme_nachziehen` die Summe aus dem Buch neu, und der Kauf
        # von der Liste war weg (5 € + 2 € ergaben 2 €, gefunden in der
        # Testinstanz am 24.09.2026). „Zusätzlich" mittelte obendrein die
        # beiden Preise, statt sie zu addieren. Als Quelle steht der
        # Listenname im Buch – genau dafür ist das Feld da („Flohmarkt").
        quelle = (list_name or "Einkaufsliste") if manual else "geschätzt"
        if row and body.mode == "replace":
            conn.execute("DELETE FROM purchases WHERE entry_id = ?",
                         (row["id"],))
            conn.execute(
                "UPDATE collection SET quantity = ?, condition = ?, "
                "name = ?, img_url = ?, bricklink_url = ?, "
                "year = COALESCE(?, year), "
                "price_new = COALESCE(?, price_new), "
                "price_used = COALESCE(?, price_used), "
                "paid_source = ? WHERE id = ?",
                (it["qty"], body.condition, it["name"], it["img_url"],
                 it["bricklink_url"], it["year"], it["price_new"],
                 it["price_used"],
                 ("manual" if manual else "auto") if paid_val is not None
                 else None, row["id"]))
            ziel = row["id"]
            if paid_val is not None:
                _kauf_buchen(conn, ziel, it["qty"], paid_val, quelle, now)
            else:
                _kaufsumme_nachziehen(conn, ziel)
        elif row:   # mode == "add": Menge erhöhen, Kauf dazubuchen
            conn.execute("UPDATE collection SET quantity = quantity + ? "
                         "WHERE id = ?", (it["qty"], row["id"]))
            ziel = row["id"]
            if paid_val is not None:
                conn.execute(
                    "UPDATE collection SET "
                    "paid_source = CASE WHEN ? THEN 'manual' "
                    "ELSE COALESCE(paid_source, 'auto') END WHERE id = ?",
                    (int(manual), ziel))
                _kauf_buchen(conn, ziel, it["qty"], paid_val, quelle, now)
        else:
            cur_neu = conn.execute(
                "INSERT INTO collection (item_id, item_type, name, img_url, "
                "bricklink_url, quantity, condition, notes, year, price_new, "
                "price_used, price_updated_at, price_data, price_region, "
                "price_currency, paid_price, "
                "paid_source, paid_at, added_by, added_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, "
                "?, ?, ?)",
                (it["item_id"], it["item_type"], it["name"], it["img_url"],
                 it["bricklink_url"], it["qty"], body.condition, it["year"],
                 it["price_new"], it["price_used"], it["price_updated_at"],
                 it["price_data"], it["price_region"], it["price_currency"],
                 paid_val,
                 ("manual" if manual else "auto") if paid_val is not None
                 else None,
                 now if paid_val is not None else None, user["id"], now))
            # Die Zeilennummer **vor** dem Buchen merken: Danach zeigte
            # `last_insert_rowid()` auf den Kaufbuch-Posten.
            ziel = cur_neu.lastrowid
            if paid_val is not None:
                _kauf_buchen(conn, ziel, it["qty"], paid_val, quelle, now)
        # Listenname in die Notizen der betroffenen Sammlung-Zeile übernehmen
        if note_line:
            cur = conn.execute("SELECT notes FROM collection WHERE id = ?",
                               (ziel,)).fetchone()
            notes = (cur["notes"] if cur else "") or ""
            marker = f"Von Liste »{list_name}«"
            if marker not in notes:
                merged_notes = (notes + ("\n" if notes else "")
                                + note_line).strip()[:1000]
                conn.execute("UPDATE collection SET notes = ? WHERE id = ?",
                             (merged_notes, ziel))
        posten = conn.execute(
            "SELECT MAX(id) AS id FROM purchases WHERE entry_id = ?",
            (ziel,)).fetchone()["id"] if paid_val is not None else None
        art = "replace" if row and body.mode == "replace" else (
            "add" if row else "neu")
        conn.execute("UPDATE shopping_items SET done = 1, done_at = ?, "
                     "done_by = ?, recv_entry_id = ?, recv_mode = ?, "
                     "recv_purchase_id = ? WHERE id = ?",
                     (now, user["id"], ziel, art, posten, item_id))
        list_id = it["list_id"]
    archived = _maybe_autoarchive(list_id)
    if it["item_type"] == "set":
        _maybe_fetch_set_contents_async(it["item_id"])
    return {"ok": True, "merged": bool(row), "list_archived": archived}


@app.post("/api/lists/items/{item_id}/undo")
def undo_list_item(item_id: int, user: dict = Depends(dealer_user)):
    """Wareneingang zurücknehmen – samt Menge und Kaufposten.

    Bis 2.90.20 setzte das nur den Haken zurück. Menge und Kaufbuch blieben
    stehen, und wer den Artikel danach noch einmal annahm, hatte ihn doppelt
    (3 → 6 → 9 Stück, gefunden beim Gesamttest am 26.09.2026). Jetzt merkt
    sich der Eingang, was er gebucht hat, und das wird zurückgenommen.
    „Ersetzen“ lässt sich nicht umkehren – die alte Menge und das alte Buch
    sind weg; dort bleibt es beim Hinweis, die Sammlung anzupassen.
    """
    zurueck, fotos_von = False, None
    with core.db() as conn:
        row = conn.execute("SELECT * FROM shopping_items WHERE id = ?",
                           (item_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Artikel nicht gefunden")
        if not row["done"]:
            return {"ok": True, "reverted": False}
        eintrag = conn.execute(
            "SELECT id, quantity, item_id, item_type FROM collection "
            "WHERE id = ?", (row["recv_entry_id"],)).fetchone() \
            if row["recv_entry_id"] else None
        if row["recv_mode"] == "netz":
            raise HTTPException(409, "Über das Tausch-Netzwerk verkauft – das "
                                     "Austragen dort hat die Sammlung geändert")
        if row["recv_mode"] == "verkauft" and not row["recv_snapshot"]:
            # In der iOS-App verkauft: Sie hält den alten Stand nur bei sich
            # und pusht keinen Schnappschuss. Ohne ihn ließe sich hier nur
            # der Haken zurücksetzen – die Stücke fehlten weiter in der
            # Sammlung. Lieber ehrlich ablehnen; die App macht es umgekehrt
            # genauso.
            raise HTTPException(409, "In der App verkauft – bitte dort zurücknehmen")
        if row["recv_mode"] == "verkauft":
            zurueck = _verkauf_zuruecknehmen(conn, row)
        elif eintrag and row["recv_mode"] in ("neu", "add"):
            if row["recv_purchase_id"]:
                conn.execute("DELETE FROM purchases WHERE id = ? AND "
                             "entry_id = ?",
                             (row["recv_purchase_id"], eintrag["id"]))
            rest = eintrag["quantity"] - row["qty"]
            if rest > 0:
                conn.execute("UPDATE collection SET quantity = ? WHERE id = ?",
                             (rest, eintrag["id"]))
                _kaufsumme_nachziehen(conn, eintrag["id"])
            else:
                conn.execute("DELETE FROM collection WHERE id = ?",
                             (eintrag["id"],))
                conn.execute("DELETE FROM purchases WHERE entry_id = ?",
                             (eintrag["id"],))
                fotos_von = (eintrag["item_type"], eintrag["item_id"])
            zurueck = True
        conn.execute("UPDATE shopping_items SET done = 0, done_at = NULL, "
                     "done_by = NULL, recv_entry_id = NULL, recv_mode = NULL, "
                     "recv_purchase_id = NULL, recv_snapshot = NULL "
                     "WHERE id = ?", (item_id,))
        conn.execute("UPDATE shopping_lists SET archived = 0, "
                     "archived_at = NULL WHERE id = ?", (row["list_id"],))
    if fotos_von:
        _fotos_aufraeumen(*fotos_von)
    return {"ok": True, "reverted": zurueck}


# ---------------------------------------------------------------- Preise

# Aus dem Hub wird neu nachgeschlagen, was älter als 20 Stunden ist – so
# bleibt Luft bis zur Grenze (`hubpreise.FRISCH_STUNDEN`). Mit eigenem
# Schlüssel gilt `preisabruf_stunden`. Bis 3.9.16 waren es sieben Tage.
PRICE_STALE_SECONDS = 20 * 3600
# `_preis_takt` läuft jede Stunde.
PRICE_LAEUFE_JE_TAG = 24
PRICE_STAPEL_MIN = 10
# Deckel für alle Listen zusammen: 72 Artikel je Stunde sind gut 1.700 am
# Tag, mit zwei Abrufen je Artikel 3.456 von BrickLinks 5.000. Der Rest
# bleibt für Rücklage und Namen (`katalog_namen_je_lauf`). Wer mehr hat,
# sieht beim Rest keinen Preis, statt dass der Zugang gesperrt wird.
PRICE_STAPEL_MAX = 72


PRICE_TABLES = ("collection", "wanted", "shopping_items")

BACKUP_KEEP = int(os.environ.get("BACKUP_KEEP", "14"))


# `brickfolio-2026-08-30.db` – der tägliche Stand.
TAGESSICHERUNG_RE = re.compile(r"^brickfolio-\d{4}-\d{2}-\d{2}\.db$")
# `brickfolio-manuell-20260830-105508.db` – die Kopie, die das Zurückspielen
# vor sich selbst anlegt.
KOPIE_RE = re.compile(r"^brickfolio-manuell-\d{8}-\d{6}\.db$")


def _sicherungen_aufraeumen(bdir: str) -> None:
    """Alte Sicherungen wegräumen – **getrennt nach Art**.

    Vorher lief das über ein einziges `glob("brickfolio-*.db")`, und das
    fängt die Sicherheitskopien mit. Alphabetisch sortiert steht
    `brickfolio-manuell-…` **hinter** `brickfolio-2026-…`, gilt damit als
    die neueste Datei und bleibt immer liegen – gelöscht wurde stattdessen
    der älteste Tagesstand.

    Jede Sicherheitskopie kostete so einen Tag Historie, lautlos. Auf einer
    Instanz waren aus 14 Tagen 12 geworden (30.08.2026).

    Beide Töpfe behalten jetzt je `BACKUP_KEEP` Stände. Was in keines der
    beiden Muster passt, wird **nicht** angefasst: Wer eine Datei von Hand
    dort ablegt, soll sie wiederfinden.
    """
    import glob
    alle = glob.glob(os.path.join(bdir, "*.db"))
    for muster in (TAGESSICHERUNG_RE, KOPIE_RE):
        passend = sorted(f for f in alle
                         if muster.match(os.path.basename(f)))
        for f in passend[:-BACKUP_KEEP] if BACKUP_KEEP > 0 else []:
            os.remove(f)
            print("[nupplo] alte Sicherung entfernt: %s"
                  % os.path.basename(f), flush=True)


def _auto_backup():
    """Tägliche Sicherung der Datenbank (konsistent via SQLite-Backup-API).

    Läuft im Hintergrundjob; legt höchstens eine Sicherung pro Tag an und
    behält die letzten BACKUP_KEEP Tagesstände. BACKUP_KEEP=0 schaltet ab.
    """
    if BACKUP_KEEP <= 0:
        return
    import glob
    import datetime
    bdir = os.path.join(os.path.dirname(core.DB_PATH), "backups")
    os.makedirs(bdir, exist_ok=True)
    target = os.path.join(
        bdir, f"brickfolio-{datetime.date.today().isoformat()}.db")
    if os.path.exists(target):
        return
    src_conn = sqlite3.connect(core.DB_PATH)
    dst_conn = sqlite3.connect(target)
    try:
        src_conn.backup(dst_conn)
        core.als_einzeldatei(dst_conn)
    finally:
        dst_conn.close()
        src_conn.close()
    _sicherungen_aufraeumen(bdir)
    print(f"[nupplo] Auto-Sicherung angelegt: {target}", flush=True)


def _backup_list():
    import glob
    bdir = os.path.join(os.path.dirname(core.DB_PATH), "backups")
    files = sorted(glob.glob(os.path.join(bdir, "brickfolio-*.db")))
    return [{"name": os.path.basename(f),
             "size": os.path.getsize(f),
             "mtime": int(os.path.getmtime(f))} for f in files]


def _unit_price(condition, price_new, price_used):
    """Ø-Stückpreis passend zum Zustand, mit Fallback auf den anderen."""
    prefer = price_new if condition == "new" else price_used
    return prefer or price_used or price_new


# ------------------------------------------------------------- Kaufbuch
#
# `collection.paid_price` ist die Summe über die Zeile. Sie wurde bisher an
# sechs Stellen einzeln fortgeschrieben – beim Anlegen, Zusammenführen,
# CSV-Import, Zustandswechsel, Bearbeiten und Verbuchen aus der Liste. Damit
# Summe und Einzelposten nicht auseinanderlaufen, geht das jetzt überall
# durch diese beiden Funktionen.

def _kauf_buchen(conn, entry_id: int, quantity: int, betrag: float | None,
                 quelle: str = "", wann: int | None = None,
                 notiz: str = "") -> None:
    """Einen Kauf ins Buch schreiben und die Summe nachziehen.

    `betrag` ist der **Gesamtpreis** dieses Kaufs, nicht der Stückpreis –
    so steht es auf dem Kassenzettel.
    """
    stueck = max(1, int(quantity or 1))
    einzel = None if betrag is None else round(float(betrag) / stueck, 4)
    # **Eine Summe ohne Buch erst ins Buch holen.** Sonst rechnet
    # `_kaufsumme_nachziehen` gleich nur noch den neuen Posten zusammen, und
    # der alte Betrag ist weg. Den Bestand überführt `init_db` beim Start;
    # was seitdem ohne Posten dazukam, fängt das hier. Die Menge ist schon
    # erhöht – übrig bleibt, was vorher da war. Ist das nichts, wurde die
    # Zeile eben erst angelegt und die Summe *ist* dieser Kauf.
    alt = conn.execute(
        "SELECT quantity, paid_price, paid_source, paid_at FROM collection "
        "WHERE id = ? AND paid_price IS NOT NULL AND NOT EXISTS "
        "(SELECT 1 FROM purchases WHERE entry_id = ?)",
        (entry_id, entry_id)).fetchone()
    if alt and (alt["quantity"] or 0) - stueck > 0:
        vorher = alt["quantity"] - stueck
        conn.execute(
            "INSERT INTO purchases (entry_id, quantity, unit_price, source, "
            "bought_at, note, created_at) VALUES (?, ?, ?, ?, ?, '', ?)",
            (entry_id, vorher, round(alt["paid_price"] / vorher, 4),
             "geschätzt" if alt["paid_source"] == "auto" else "",
             alt["paid_at"], int(time.time())))
    conn.execute(
        "INSERT INTO purchases (entry_id, quantity, unit_price, source, "
        "bought_at, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        (entry_id, stueck, einzel, quelle or "",
         wann or int(time.time()), notiz or "", int(time.time())))
    _kaufsumme_nachziehen(conn, entry_id)


def _kaufsumme_nachziehen(conn, entry_id: int) -> None:
    """`paid_price` = Summe des Kaufbuchs. Ohne Posten bleibt sie leer."""
    row = conn.execute(
        "SELECT ROUND(SUM(quantity * unit_price), 2) AS summe, "
        "MAX(bought_at) AS zuletzt, COUNT(unit_price) AS mit_preis "
        "FROM purchases WHERE entry_id = ?", (entry_id,)).fetchone()
    if not row or not row["mit_preis"]:
        conn.execute("UPDATE collection SET paid_price = NULL, paid_at = NULL "
                     "WHERE id = ?", (entry_id,))
        return
    conn.execute("UPDATE collection SET paid_price = ?, paid_at = ? "
                 "WHERE id = ?", (row["summe"], row["zuletzt"], entry_id))


def _kaufbuch_abgang(conn, entry_id: int, stueck: int) -> None:
    """Stücke gehen weg (Tausch, Verkauf) – das Kaufbuch geht mit.

    Bis 2.90 sank beim Austragen nur die Stückzahl: Bei einer R2-D2 standen
    danach „10,37 € für 5 Stück“ im Buch, aber nur noch 4 in der Sammlung,
    und Einkauf wie Gewinn der Zeile stimmten nicht mehr (gefunden am
    25.09.2026 beim Durchspielen von Tauschen).

    Abgebucht wird **vom jüngsten Posten her**: Was man abgibt, ist fast
    immer ein Doppelter, und der ist meist das zuletzt dazugekommene Stück.
    Das zuerst gekaufte bleibt mit seinem Preis in der Sammlung. Ohne Buch,
    aber mit Summe, schrumpft die Summe anteilig.
    """
    rest = max(0, int(stueck or 0))
    if not rest:
        return
    posten = conn.execute(
        "SELECT id, quantity FROM purchases WHERE entry_id = ? "
        "ORDER BY bought_at DESC, id DESC", (entry_id,)).fetchall()
    if not posten:
        z = conn.execute("SELECT quantity, paid_price FROM collection "
                         "WHERE id = ?", (entry_id,)).fetchone()
        # `quantity` ist hier schon die neue Menge – vorher waren es `rest` mehr.
        if z and z["paid_price"] is not None and z["quantity"]:
            vorher = z["quantity"] + rest
            conn.execute("UPDATE collection SET paid_price = ? WHERE id = ?",
                         (round(z["paid_price"] * z["quantity"] / vorher, 2),
                          entry_id))
        return
    for k in posten:
        if not rest:
            break
        weg = min(rest, k["quantity"])
        if weg >= k["quantity"]:
            conn.execute("DELETE FROM purchases WHERE id = ?", (k["id"],))
        else:
            conn.execute("UPDATE purchases SET quantity = quantity - ? "
                         "WHERE id = ?", (weg, k["id"]))
        rest -= weg
    _kaufsumme_nachziehen(conn, entry_id)


def _maybe_fetch_prices_async(entry_id: int, item_id: str,
                              table: str = "collection"):
    """Preise für einen neuen/korrigierten Eintrag im Hintergrund holen."""
    if table not in PRICE_TABLES or not integrations.preise_moeglich():
        return
    if item_id.startswith(("fig-", "manuell-", "custom-")):
        return

    def run():
        try:
            with core.db() as conn:
                row = conn.execute(f"SELECT * FROM {table} WHERE id = ?",
                                   (entry_id,)).fetchone()
            if row:
                _fetch_and_store_prices(dict(row), table)
        except Exception:
            pass

    threading.Thread(target=run, daemon=True).start()


BL_NUMMER_TTL = 30 * 24 * 3600      # ein Fehlschlag wird irgendwann neu geprüft


def _bl_nummer(item_type: str, item_id: str) -> str:
    """Unter welcher Nummer BrickLink dieses **Teil** führt.

    Die beiden Kataloge zählen Bedruckungen unterschiedlich: Der Gungan-Schild
    heißt bei Rebrickable `2586pr0028` und bei BrickLink `2586ps1`, der
    Karbonitblock `87561pr0001` bzw. `87561pb01`. Fürs Thema wird das seit
    jeher übersetzt (`_bl_teil`), beim Preis nicht – und deshalb stand bei
    genau diesen Teilen „BrickLink kennt diese Nummer nicht", obwohl der
    Katalog sie sehr wohl führt.

    Gefragt wird erst, wenn die eigene Nummer nichts ergeben hat. Das Ergebnis
    bleibt gespeichert, auch ein leeres: Sonst ginge dieselbe vergebliche
    Frage bei jedem Aufklappen erneut nach draußen.
    """
    if (item_type or "").lower() != "part":
        return ""
    jetzt = int(time.time())
    with core.db() as conn:
        row = conn.execute("SELECT bl_no, checked_at FROM bl_nummern "
                           "WHERE item_id = ?", (item_id,)).fetchone()
    if row and (row["bl_no"] or jetzt - row["checked_at"] < BL_NUMMER_TTL):
        return row["bl_no"]
    nummer = _bl_teil(item_id)[0]
    if nummer == item_id:
        nummer = ""                 # nichts Besseres gefunden
    with core.db() as conn:
        conn.execute(
            "INSERT INTO bl_nummern (item_id, bl_no, checked_at) "
            "VALUES (?, ?, ?) ON CONFLICT(item_id) DO UPDATE SET "
            "bl_no = excluded.bl_no, checked_at = excluded.checked_at",
            (item_id, nummer, jetzt))
    return nummer


def _unbekannt_meldung(item_id: str, katalog: bool = False) -> str:
    """Was man tun kann, wenn BrickLink zu einer Nummer nichts hergibt.

    Der alte Text schob es pauschal auf eine Rebrickable-Figurennummer und
    verwies auf „BrickLink-Nr. setzen“ – ein Feld, das die Oberfläche nur bei
    `fig-`, `manuell-` und `custom-` überhaupt anbietet. Bei einem Teil stand
    dort also ein falscher Grund und ein Rat, den man nicht befolgen kann.

    `katalog` unterscheidet die beiden Fälle: Beim Preis fehlen **Verkäufe**,
    beim Bild fehlt der **Eintrag**. Stand am Bild die Preis-Fassung, klang
    es, als wäre nur gerade nichts verkauft worden – dabei kennt der Katalog
    die Nummer schlicht nicht.
    """
    if item_id.startswith(("fig-", "manuell-", "custom-")):
        return ("BrickLink kennt diese Nummer nicht – vermutlich eine "
                "Rebrickable-Nummer (fig-…). „BrickLink-Nr. setzen“ nutzen.")
    if katalog:
        return ("BrickLink kennt diese Nummer nicht – auch nicht unter einer "
                "Zweitnummer.")
    return ("BrickLink führt zu dieser Nummer keine verkauften Artikel – "
            "auch nicht unter einer Zweitnummer.")


def _preise_beider_zustaende(item_type: str, item_no: str,
                             use_cache: bool = False) -> tuple:
    """(Ergebnis, Anzahl 404) für „neu" und „gebraucht".

    Alles außer 404 fliegt weiter – ein Zeitüberlauf ist keine unbekannte
    Nummer und darf nicht als solche durchgehen.
    """
    result, not_found, ohne_hub = {}, 0, None
    for cond, key in (("N", "new"), ("U", "used")):
        try:
            result[key] = integrations.price_guide(item_type, item_no, cond,
                                                   use_cache=use_cache)
        except hubpreise.KeinHubPreis as e:
            # Hub-Abzug: Fehlt nur ein Zustand, bleibt der andere stehen.
            # Fehlen beide, ist das kein Preis von null, sondern keiner.
            if ohne_hub:
                raise
            ohne_hub = e
            result[key] = None
        except requests.HTTPError as e:
            code = e.response.status_code if e.response is not None else 0
            if code != 404:
                raise
            not_found += 1
            result[key] = None
    return result, not_found


def _angebote_beider_zustaende(item_type: str, item_no: str,
                               use_cache: bool = True) -> dict:
    """Billigstes aktuelles Angebot für „neu" und „gebraucht".

    Anders als bei den Verkäufen ist ein fehlendes Angebot **kein Fehler**:
    Eine Figur, die gerade niemand anbietet, ist ein gültiger Zustand und
    darf die Anzeige der anderen Hälfte nicht verhindern. Deshalb fliegt
    hier nichts, es bleibt schlicht leer.

    **Nur mit eigenem Schlüssel** (3.9.17). Der Preisdienst führt nur
    Verkäufe: „Dann sind die App preise an einen eigenen Schlüßel gebunden.
    Das können wir nicht auch noch.“ (15.10.2026)
    """
    if hubpreise.an():
        return {}
    out = {}
    for cond, key in (("N", "new"), ("U", "used")):
        try:
            out[key] = integrations.price_guide(
                item_type, item_no, cond, use_cache=use_cache,
                guide_type="stock")
        except (requests.RequestException, ValueError, RuntimeError):
            out[key] = None
    return out


def _preise_mit_zweitnummer(item_type: str, item_no: str,
                            use_cache: bool = False) -> tuple:
    """Preise holen und bei einem Teil notfalls die BrickLink-Nummer nehmen.

    Zurück kommt (Ergebnis, Anzahl 404, benutzte Nummer).
    """
    result, not_found = _preise_beider_zustaende(item_type, item_no, use_cache)
    if not_found < 2:
        return result, not_found, item_no
    ersatz = _bl_nummer(item_type, item_no)
    if not ersatz:
        return result, not_found, item_no
    zweit, fehlt = _preise_beider_zustaende(item_type, ersatz, use_cache)
    if fehlt == 2:
        return result, not_found, item_no
    return zweit, fehlt, ersatz


def _fetch_and_store_prices(entry: dict, table: str = "collection",
                            source: str = "auto") -> dict:
    """Beide Zustände von BrickLink holen und Ø-Preise am Eintrag speichern."""
    assert table in PRICE_TABLES
    result, not_found, benutzt = _preise_mit_zweitnummer(
        entry["item_type"], entry["item_id"])
    if not_found == 2:
        # Hatte der Artikel schon einmal einen Preis, kannte BrickLink die
        # Nummer früher – dann ist sie jetzt umbenannt oder gelöscht worden
        # und das ist ein Hinweis wert. Ohne früheren Preis ist es dagegen
        # meist eine von Hand falsch eingetippte oder eine Rebrickable-Nummer.
        if entry.get("price_updated_at"):
            _note_item_gone(entry)
        raise LookupError(_unbekannt_meldung(entry["item_id"]))

    def avg(d):
        # Auf Cent (3.9.32): Die Preise aus dem Hub tragen bis zu sieben
        # Nachkommastellen als Wasserzeichen. Die bleiben im lokalen Abzug;
        # was in die Sammlung und damit in den Abgleich geht, ist gerundet.
        try:
            value = round(float(d["avg"]), 2) if d and d.get("avg") else None
            return value if value else None
        except (TypeError, ValueError):
            return None

    now = int(time.time())
    # Aus dem Hub zählt, wann der Katalogdienst den Preis bei BrickLink
    # geholt hat, nicht wann hier nachgeschlagen wurde – sonst lebte ein
    # Preis vom Vortag hier noch einmal einen ganzen Tag.
    stand = min((d["geholt_am"] for d in (result.get("new"), result.get("used"))
                 if d and d.get("geholt_am")), default=now)
    payload = json.dumps({"new": result.get("new"), "used": result.get("used")})
    # Gebiet mitschreiben, damit nach einer Umstellung erkennbar ist, welche
    # Preise noch aus dem alten Gebiet stammen.
    region = integrations.price_region()
    waehrung = integrations.currency()
    with core.db() as conn:
        conn.execute(
            f"UPDATE {table} SET price_new = ?, price_used = ?, "
            "price_updated_at = ?, price_data = ?, price_region = ?, "
            "price_currency = ? WHERE id = ?",
            (avg(result.get("new")), avg(result.get("used")), stand, payload,
             region, waehrung, entry["id"]))
    if not entry.get("year"):
        try:
            item = integrations.bricklink_item(entry["item_type"], entry["item_id"])
            with core.db() as conn:
                conn.execute(f"UPDATE {table} SET year = ? WHERE id = ?",
                             (item.get("year") or 0, entry["id"]))
        except Exception:
            pass   # Jahr ist nice-to-have, Preise sind wichtiger
    if table == "collection":
        with core.db() as conn:
            r = conn.execute(
                "SELECT id, paid_price, quantity, condition FROM collection "
                "WHERE id = ?", (entry["id"],)).fetchone()
            if r and r["paid_price"] is None:
                unit = _unit_price(r["condition"], avg(result.get("new")),
                                   avg(result.get("used")))
                if unit:
                    conn.execute(
                        "UPDATE collection SET paid_price = ?, "
                        "paid_source = 'auto', paid_at = ? WHERE id = ?",
                        (round(unit * r["quantity"], 2), now, r["id"]))
    history_ts = stand if hubpreise.an() else now
    with core.db() as conn:
        last = conn.execute(
            "SELECT id, ts FROM price_history WHERE item_id = ? AND "
            "item_type = ? ORDER BY ts DESC LIMIT 1",
            (entry["item_id"], entry["item_type"])).fetchone()
        neu_n, neu_u = avg(result.get("new")), avg(result.get("used"))
        if neu_n is None and neu_u is None:
            pass   # ohne Preis kein Punkt – er verdrängte sonst den letzten echten
        elif not last or history_ts - last["ts"] > 20 * 3600:
            conn.execute(
                "INSERT INTO price_history (item_id, item_type, ts, "
                "price_new, price_used, source) VALUES (?, ?, ?, ?, ?, ?)",
                (entry["item_id"], entry["item_type"], history_ts,
                 avg(result.get("new")), avg(result.get("used")), source))
        elif source == "manuell" and not hubpreise.an():
            # Innerhalb der 20h: jüngsten Punkt aktualisieren statt
            # verwerfen – so stimmt das Protokoll, das Chart bleibt sauber
            conn.execute(
                "UPDATE price_history SET ts = ?, price_new = ?, "
                "price_used = ?, source = 'manuell' WHERE id = ?",
                (now, avg(result.get("new")), avg(result.get("used")),
                 last["id"]))
    result["updated_at"] = stand
    # Kam der Preis unter der BrickLink-Nummer, gehört die dazugesagt: Sonst
    # steht im Popup ein Preis, den man auf BrickLink unter der eigenen
    # Nummer nirgends wiederfindet.
    if benutzt != entry["item_id"]:
        result["bl_no"] = benutzt
    return result


# Was der Hub auf eine Set-Anfrage zuletzt sagte – für den Satz unter
# „Preis bei BrickLink ansehen“. Nur im Speicher, je Nummer: (Antwort, Zeit).
_set_anfragen: dict = {}
# Jedes Öffnen eines Sets ohne Preis fragte den Hub erneut, obwohl er eben
# „vorgemerkt“ gesagt hatte. Die iOS-App merkt sich die Antwort eine Stunde
# lang; die SE jetzt auch (Durchsicht 17.10.2026).
SET_ANFRAGE_PAUSE = 3600


def _hub_set_anfragen(item_type: str, item_no: str) -> bool:
    """Ein Set ohne frischen Preis beim Hub anfragen. True, wenn er einen
    frischen hatte – dann steht er jetzt im lokalen Abzug."""
    if item_type != "set" or not hubpreise.an():
        return False
    zuletzt = _set_anfragen.get(item_no.lower())
    if zuletzt and zuletzt[0] != "frisch" \
            and time.time() - zuletzt[1] < SET_ANFRAGE_PAUSE:
        return False
    try:
        status = hubpreise.anfrage(item_no, integrations.price_region())
    except Exception as e:
        print(f"[nupplo] Set-Preis anfragen übersprungen: {e}", flush=True)
        return False
    _set_anfragen[item_no.lower()] = (status, time.time())
    return status == "frisch"


def _kein_hub_preis_satz(item_type: str, item_no: str,
                         fehler: Exception) -> str:
    zuletzt = _set_anfragen.get(item_no.lower()) if item_type == "set" else None
    status = zuletzt[0] if zuletzt else None
    if status == "vorgemerkt":
        return "Preis ist angefragt. Schau später noch mal rein."
    if status == "nicht_im_dienst":
        return "Für dieses Set hat der Preisdienst keinen Preis."
    return str(fehler)


@app.get("/api/collection/{entry_id}/price")
def entry_price(entry_id: int, refresh: int = 0, angebote: int = 0,
                user: dict = Depends(current_user)):
    """Preise zu einem Sammlungseintrag.

    `angebote=1` hängt die **aktuellen Angebote** an. Sie werden bewusst
    **nicht** mitgespeichert: Was eine Figur gerade kostet, ist morgen
    überholt, und der gespeicherte Wert der Sammlung soll weiter auf dem
    beruhen, was tatsächlich bezahlt wurde.
    """
    if not integrations.preise_moeglich():
        raise HTTPException(501, "Keine Preisquelle eingerichtet "
                                 "(Preisdienst oder eigener Zugang unter Mehr → Preise)")
    with core.db() as conn:
        row = conn.execute("SELECT * FROM collection WHERE id = ?",
                           (entry_id,)).fetchone()
    if not row:
        raise HTTPException(404, "Eintrag nicht gefunden")
    entry = dict(row)
    if entry["item_id"].startswith(("fig-", "manuell-", "custom-")):
        raise HTTPException(400, "Ohne BrickLink-Nummer kein Preis – "
                                 "„BrickLink-Nr. setzen“ in den Details nutzen.")

    def _mit_angeboten(antwort: dict) -> dict:
        if angebote:
            antwort["stock"] = _angebote_beider_zustaende(
                entry["item_type"], entry["item_id"])
        return antwort

    # **Ist er fällig, prüft der Server die Quelle erneut** – bei Hub-Sets
    # kann das den letzten bekannten Preis liefern, bis ein neuerer vorliegt.
    frisch = (entry.get("price_updated_at") or 0) \
        >= int(time.time()) - _auffrischen_nach_s() \
        and (entry.get("price_data") or entry.get("price_new")
             or entry.get("price_used"))
    if not refresh and frisch:
        if entry.get("price_data"):
            try:
                data = json.loads(entry["price_data"])
            except ValueError:
                data = {}
            return _mit_angeboten(
                {"new": data.get("new"), "used": data.get("used"),
                 "updated_at": entry.get("price_updated_at"), "cached": True})
        return _mit_angeboten(
            {"new": {"avg": entry["price_new"]} if entry.get("price_new") else None,
             "used": {"avg": entry["price_used"]} if entry.get("price_used") else None,
             "updated_at": entry.get("price_updated_at"), "cached": True})
    try:
        return _mit_angeboten(_fetch_and_store_prices(
            entry, source="manuell" if refresh else "auto"))
    except hubpreise.KeinHubPreis as e:
        if _hub_set_anfragen(entry["item_type"], entry["item_id"]):
            try:
                return _mit_angeboten(_fetch_and_store_prices(entry))
            except (LookupError, hubpreise.KeinHubPreis):
                pass
        raise HTTPException(404, _kein_hub_preis_satz(entry["item_type"], entry["item_id"], e))
    except LookupError as e:
        raise HTTPException(404, str(e))
    except requests.Timeout:
        raise HTTPException(504, "BrickLink antwortet nicht")
    except requests.HTTPError as e:
        code = e.response.status_code if e.response is not None else 0
        raise HTTPException(502, f"BrickLink-Fehler ({code})")
    except requests.RequestException:
        raise HTTPException(502, "BrickLink nicht erreichbar")


@app.get("/api/price/{item_type}/{item_no}")
def get_price(item_type: str, item_no: str, angebote: int = 0,
              user: dict = Depends(current_user)):
    """Preise zu einer Katalognummer.

    `angebote=1` hängt zusätzlich die **aktuellen Angebote** an (was die
    Figur gerade kostet) — das kostet zwei weitere BrickLink-Abrufe und
    wird deshalb nur auf Verlangen geholt.
    """
    if not integrations.preise_moeglich():
        raise HTTPException(501, "Keine Preisquelle eingerichtet "
                                 "(Preisdienst oder eigener Zugang unter Mehr → Preise)")
    try:
        result, not_found, benutzt = _preise_mit_zweitnummer(
            item_type, item_no, use_cache=True)
    except requests.Timeout:
        raise HTTPException(504, "BrickLink antwortet nicht")
    except requests.HTTPError as e:
        code = e.response.status_code if e.response is not None else 0
        raise HTTPException(502, f"BrickLink-Fehler ({code})")
    except requests.RequestException:
        raise HTTPException(502, "BrickLink nicht erreichbar")
    except hubpreise.KeinHubPreis as e:
        if not _hub_set_anfragen(item_type, item_no):
            raise HTTPException(404, _kein_hub_preis_satz(item_type, item_no, e))
        try:
            result, not_found, benutzt = _preise_mit_zweitnummer(
                item_type, item_no, use_cache=True)
        except hubpreise.KeinHubPreis as e2:
            raise HTTPException(404, _kein_hub_preis_satz(item_type, item_no, e2))
    except (ValueError, RuntimeError) as e:
        raise HTTPException(400, str(e))
    if not_found == 2:
        raise HTTPException(404, _unbekannt_meldung(item_no))
    # Kam der Preis unter der BrickLink-Nummer, gehört die dazugesagt: Sonst
    # steht im Popup ein Preis, den man auf BrickLink unter der eigenen
    # Nummer nirgends wiederfindet.
    if benutzt != item_no:
        result["bl_no"] = benutzt
    if angebote:
        # Scheitert der Angebotsteil, bleibt der Verkaufsteil trotzdem
        # stehen — er ist die wichtigere Zahl.
        result["stock"] = _angebote_beider_zustaende(item_type, benutzt)
    return result


class AngeboteBody(BaseModel):
    """Bis zu 60 Katalognummern auf einmal."""
    items: list[dict] = Field(default_factory=list, max_length=60)


@app.post("/api/prices/angebote")
def get_angebote(body: AngeboteBody, user: dict = Depends(current_user)):
    """Billigstes aktuelles Angebot für eine ganze Liste.

    **Ein Aufruf statt einer je Zeile.** Eine Wunschliste mit fünfzig
    Einträgen wäre sonst fünfzig Anfragen aus dem Browser, und die
    Oberfläche stünde zappelnd da, während sie eintröpfeln.

    Die Obergrenze von 60 Nummern ist Absicht: Dahinter stehen bis zu 60
    BrickLink-Abrufe, und das Tageslimit liegt bei 5.000. Wer eine längere
    Liste hat, holt sie in Häppchen — der Zwischenspeicher von 20 Minuten
    fängt die Wiederholungen ab.

    Je Eintrag wird nur der **angefragte Zustand** geholt, nicht beide:
    Auf einer Wunschliste steht, in welchem Zustand das Stück gesucht wird.
    """
    if not integrations.preise_moeglich():
        raise HTTPException(501, "Keine Preisquelle eingerichtet "
                                 "(Preisdienst oder eigener Zugang unter Mehr → Preise)")
    out = {}
    if hubpreise.an():
        # Angebote nur mit eigenem Schlüssel, siehe
        # `_angebote_beider_zustaende`.
        return {"angebote": out}
    for eintrag in body.items:
        nr = str(eintrag.get("item_no") or "").strip()
        typ = str(eintrag.get("item_type") or "minifig").strip()
        cond = "N" if str(eintrag.get("condition") or "U").upper() == "N" else "U"
        if not nr:
            continue
        schluessel = f"{typ}:{nr}:{cond}"
        try:
            out[schluessel] = integrations.price_guide(
                typ, nr, cond, use_cache=True, guide_type="stock")
        except (requests.RequestException, ValueError, RuntimeError):
            # Eine Figur ohne Angebot darf die anderen 59 nicht mitreissen.
            out[schluessel] = None
    return {"angebote": out}


@app.get("/api/history/{item_type}/{item_no}")
def get_price_history(item_type: str, item_no: str,
                      user: dict = Depends(current_user)):
    """Der Verlauf – **nur neben einem frischen Preis**.

    Er ist Zugabe zu einem frischen Wert, nie Ersatz dafür (aus dem Hub
    höchstens `hubpreise.FRISCH_STUNDEN` alt). Hat der Artikel gerade keinen, bleibt der Verlauf leer.
    """
    with core.db() as conn:
        frisch = any(conn.execute(
            f"SELECT 1 FROM {t} WHERE item_id = ? AND item_type = ? AND "
            "price_updated_at >= ? AND (price_new IS NOT NULL OR "
            "price_used IS NOT NULL) LIMIT 1",
            (item_no, item_type, _anzeige_ab())).fetchone()
            for t in PRICE_TABLES)
        if not frisch:
            return {"points": [], "frisch": False}
        rows = conn.execute(
            "SELECT ts, price_new, price_used FROM price_history "
            "WHERE item_id = ? AND item_type = ? AND (price_new IS NOT NULL "
            "OR price_used IS NOT NULL) ORDER BY ts ASC LIMIT 400",
            (item_no, item_type)).fetchall()
    return {"points": [dict(r) for r in rows], "frisch": True}


# ---------------------------------------------------------------- Frontend

@app.exception_handler(HTTPException)
def http_error(request: Request, exc: HTTPException):
    return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail})


@app.exception_handler(RequestValidationError)
def eingabe_fehler(request: Request, exc: RequestValidationError):
    """Eingabefehler ohne die Eingabe selbst.

    FastAPI wiederholt jeden abgelehnten Wert in der Antwort – auch ein zu
    kurzes Passwort. Und ein abgelehntes `NaN` ließ sich gar nicht erst als
    JSON schreiben: Aus dem 422 wurde ein 500. Die Oberfläche braucht nur
    den Grund (`msg`).
    """
    return JSONResponse(status_code=422, content={"detail": [
        {"loc": [str(t) for t in f.get("loc", ())], "msg": str(f.get("msg", "")),
         "type": str(f.get("type", ""))} for f in exc.errors()]})


app.mount("/static", StaticFiles(directory=FRONTEND_DIR), name="static")


@app.get("/manifest.webmanifest")
def manifest():
    """Name der Installation aus der Einstellung, nicht aus einer Datei.

    Legt man die App aufs Handy, steht dort der Name aus dem Manifest – bisher
    ein fest eingebauter Name, auch wenn die Instanz längst anders heißt. Das
    Manifest wird deshalb erzeugt statt ausgeliefert.
    """
    wer = _owner_name()
    return JSONResponse({
        "name": f"{_app_title()} – Deine LEGO-Sammlung",
        "short_name": _app_title(),
        "description": "LEGO Minifiguren scannen, erkennen und "
                       "gemeinsam verwalten",
        "start_url": "/",
        "display": "standalone",
        "background_color": "#E9EBEE",
        "theme_color": "#FFCF00",
        "lang": "de",
        "icons": [
            {"src": "/icon/192.png", "sizes": "192x192", "type": "image/png"},
            {"src": "/icon/512.png", "sizes": "512x512", "type": "image/png"},
        ],
    }, media_type="application/manifest+json")


# Erzeugte Symbole je Name und Größe. Die Zeichnung ist immer dieselbe, nur
# der Schriftzug wechselt – gerechnet wird deshalb einmal und dann gemerkt.
_icon_cache: dict = {}


@app.get("/icon/{groesse}.png")
def icon(groesse: int):
    """App-Symbol mit dem Namen der Instanz statt eines festen Vornamens."""
    if groesse not in (180, 192, 512):
        raise HTTPException(404, "Nicht gefunden")
    wer = _owner_name().upper()[:12]
    schluessel = (wer, groesse)
    if schluessel not in _icon_cache:
        _icon_cache.clear()          # Name geändert: alte Größen sind hinfällig
        _icon_cache[schluessel] = _icon_bauen(wer, groesse)
    return Response(_icon_cache[schluessel], media_type="image/png",
                    headers={"Cache-Control": "public, max-age=3600"})


def _ico_bauen(wer: str) -> bytes:
    """Dasselbe Symbol als .ico, in den drei Größen, die Browser abholen.

    Ein .ico ist ein Behälter; Pillow packt aus dem großen Bild selbst die
    kleineren. Gerechnet wird aus dem 192er, nicht aus dem 512er – der
    Schriftzug bleibt so beim Verkleinern lesbarer.
    """
    import io as _io
    from PIL import Image
    im = Image.open(_io.BytesIO(_icon_bauen(wer, 192))).convert("RGBA")
    puffer = _io.BytesIO()
    im.save(puffer, format="ICO", sizes=[(16, 16), (32, 32), (48, 48)])
    return puffer.getvalue()


def _icon_bauen(wer: str, groesse: int) -> bytes:
    """Das Nupplo-Symbol: der Steinturm auf Gelb – mit dem Namen darüber.

    Ohne Namen ist es genau das Symbol der Marke. Mit Namen rückt der Turm
    etwas kleiner nach unten, und der Name steht oben, wie zuvor auf dem
    Nupplo-Symbol: Jede Instanz trägt ihr eigenes Zeichen.
    """
    from PIL import Image, ImageDraw, ImageFont
    ordner = os.path.join(FRONTEND_DIR, "icons")
    if not wer:
        im = Image.open(os.path.join(ordner, "icon-basis.png")).convert("RGBA")
    else:
        im = Image.new("RGBA", (512, 512), (255, 207, 0, 255))
        turm = Image.open(os.path.join(ordner, "turm.png")).convert("RGBA")
        hoehe = 262
        breite_t = round(turm.width * hoehe / turm.height)
        im.paste(turm.resize((breite_t, hoehe), Image.LANCZOS),
                 ((512 - breite_t) // 2, 196))
        d = ImageDraw.Draw(im)
        # Größte Schrift, die in das freie Feld über dem Turm passt.
        breite, kasten = 0, 400
        for gr in range(92, 20, -4):
            f = ImageFont.load_default(size=gr)
            l, t, r, b = d.textbbox((0, 0), wer, font=f)
            breite = r - l
            if breite <= kasten:
                break
        # Dunkel auf Gelb wie die Wortmarke; der Rand in derselben Farbe
        # macht die mitgelieferte, dünnere Schrift kräftig.
        d.text(((im.width - breite) / 2 - l, 112 - (b - t) / 2 - t), wer, font=f,
               fill=(29, 29, 27, 255), stroke_width=max(1, gr // 28),
               stroke_fill=(29, 29, 27, 255))
    if groesse != im.width:
        im = im.resize((groesse, groesse), Image.LANCZOS)
    raus = io.BytesIO()
    im.save(raus, "PNG")
    return raus.getvalue()


@app.get("/sw.js")
def service_worker():
    return FileResponse(os.path.join(FRONTEND_DIR, "sw.js"),
                        media_type="application/javascript")



def _dateimarke() -> str:
    """Die Marke `?v=` an den Oberflächendateien: Version plus Prüfsumme
    der Dateien.

    Nur die Version reichte nicht: Nupplo für Windows bringt neue
    Oberflächen mit derselben SE-Version (0.6.0 mit 3.9.37 wie 0.5.4), und
    WebView2 hielt die alte `app.js` dann dauerhaft fest (VM, 23.11.2026).
    """
    return f"{core.APP_VERSION}-{_dateien_pruefsumme()}"


@functools.lru_cache(maxsize=1)
def _dateien_pruefsumme() -> str:
    h = hashlib.sha256()
    for name in sorted(os.listdir(FRONTEND_DIR)):
        pfad = os.path.join(FRONTEND_DIR, name)
        if name.endswith((".js", ".css", ".html")) and os.path.isfile(pfad):
            with open(pfad, "rb") as f:
                h.update(name.encode() + b"\0" + f.read())
    return h.hexdigest()[:8]

@app.get("/")
def index():
    """Startseite mit eingesetzter Versionsnummer.

    Die Marke `?v=` an den Adressen von app.js, style.css und fonts.css kommt
    aus APP_VERSION, statt in der Datei zu stehen. Damit erneuert jede neue
    Version den Zwischenspeicher der Browser von selbst – und niemand kann
    vergessen, die Zahl von Hand hochzusetzen. Genau darauf beruht das lange
    Cachen der versionierten Dateien (siehe cache_control).
    """
    with open(os.path.join(FRONTEND_DIR, "index.html"), encoding="utf-8") as f:
        # `__APPTITLE__` statt des nackten Namens: Ohne gesetzten Namen
        # stand im Reiter sonst „'s Nupplo" – die Vorlage klebte das
        # Genitiv-s an eine leere Zeichenkette. `_app_title()` kennt den
        # Fall und liefert dann »Dein Nupplo«.
        seite = (f.read().replace("?v=__APPVERSION__", "?v=" + _dateimarke())
                 .replace("__APPVERSION__", core.APP_VERSION)
                 # Die eine Stelle **im Attribut** zuerst und mit
                 # Anführungszeichen-Schutz: Ein Name mit `"` brach sonst aus
                 # `content="…"` aus (Gesamttest 26.09.2026).
                 .replace('content="__APPTITLE__"',
                          'content="' + html.escape(_app_title(), True) + '"')
                 # `quote=False`: Die übrigen Marken stehen in Textinhalt,
                 # nicht in einem Attribut. Sonst würde aus „Anna's
                 # Nupplo" im Reiter „Anna&#x27;s Nupplo".
                 .replace("__APPTITLE__", html.escape(_app_title(), False))
                 .replace("__OWNERUP__",
                          html.escape(_owner_name().upper(), False))
                 .replace("__OWNER__", html.escape(_owner_name(), False)))
    return HTMLResponse(seite)


# ---------------------------------------------------------------- Tausch-Netzwerk
# **Am Ende, nicht oben:** `community.py` holt sich von hier Anmeldung,
# Sammlung und Einkaufslisten – die müssen dafür schon definiert sein.
import community  # noqa: E402

app.include_router(community.router)

# Teile je Figur und „Im Bau" – braucht Anmeldung und den BrickLink-Weg
# von hier, also ebenfalls am Ende.
app.include_router(figurteile.router)

# Abgleich für externen Zugriff – aus demselben Grund am Ende.
import sync  # noqa: E402

app.include_router(sync.router)

# Externer Zugriff ohne Portfreigabe – ruft den Server im Prozess auf, braucht
# ihn also fertig.
import connect  # noqa: E402
import desktop  # noqa: E402

app.include_router(connect.router)

# Nupplo als Programm auf einem einzelnen Rechner (Nupplo für Windows) – ohne
# `NUPPLO_DESKTOP=1` antwortet `/desktop/start` mit 404, und es wird kein
# Konto angelegt.

app.include_router(desktop.router)


# Abgleich mit der SE zu Hause – nur im Desktop-Modus (Nupplo für Windows).
import abgleich  # noqa: E402

app.include_router(abgleich.router)

# … oder über einen eigenen Cloud-Ordner, ganz ohne SE (Windows 0.4.0).
import ordner  # noqa: E402

app.include_router(ordner.router)

# Live-Scanner im Fenster der App, ohne eigenes Programm (Windows 0.5.0).
import bildschirm  # noqa: E402

app.include_router(bildschirm.router)


@app.on_event("startup")
def _desktop_einrichten():
    # Nach `startup` oben, das die Tabellen anlegt – Starlette ruft die
    # Startfunktionen in der Reihenfolge ihrer Anmeldung auf.
    desktop.einrichten()
    if desktop.an():
        with core.db() as conn:
            abgleich.migrieren(conn)
            ordner.migrieren(conn)
        threading.Thread(target=abgleich.waechter, daemon=True).start()


@app.on_event("startup")
async def _connect_starten():
    # Im laufenden Ereignis-Loop, weil die Leitung zum Vermittler asynchron
    # ist. Ist der Zugriff aus (Vorgabe), passiert hier nichts weiter als das
    # Anlegen der Schlüssel.
    if desktop.an():
        # Nupplo für Windows ist keine Connect-Instanz (siehe connect.py) –
        # nicht einmal Schlüssel anlegen. Eine mitgenommene SE-Datenbank mit
        # `connect_an=1` meldete sich sonst beim Vermittler an.
        return
    try:
        connect.verbinder.einrichten(app)
    except Exception as e:                  # nie am Start scheitern
        print(f"[connect] nicht gestartet: {e}", flush=True)
