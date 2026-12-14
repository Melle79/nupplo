"""Grundabsicherung: Passwortraten bremsen, Schutz-Header setzen.

Wichtig, sobald jemand die App über eine Portfreigabe erreichbar macht –
im Heimnetz fällt beides nicht auf, draußen sehr wohl.
"""
import time

import pytest

import core
import integrations
import main
from fastapi.testclient import TestClient


@pytest.fixture(autouse=True)
def frischer_zaehler():
    main._login_fails.clear()
    yield
    main._login_fails.clear()


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(core, "DB_PATH", str(tmp_path / "sec.db"))
    core.init_db()
    now = int(time.time())
    with core.db() as conn:
        conn.execute("INSERT INTO users (username, password_hash, is_admin, "
                     "created_at) VALUES ('anna', ?, 1, ?)",
                     (core.hash_password("richtig123"), now))
    return TestClient(main.app)


def test_falsches_passwort_wird_abgelehnt(client):
    r = client.post("/api/login", json={"username": "anna", "password": "x"})
    assert r.status_code == 401


def test_raten_wird_nach_zehn_versuchen_gebremst(client):
    for _ in range(main.LOGIN_MAX):
        client.post("/api/login", json={"username": "anna", "password": "x"})
    r = client.post("/api/login", json={"username": "anna", "password": "x"})
    assert r.status_code == 429
    assert "Fehlversuche" in r.json()["detail"]


def test_bremse_gilt_auch_bei_richtigem_passwort(client):
    """Sonst könnte man die Sperre mit dem erratenen Passwort sofort umgehen."""
    for _ in range(main.LOGIN_MAX):
        client.post("/api/login", json={"username": "anna", "password": "x"})
    r = client.post("/api/login",
                    json={"username": "anna", "password": "richtig123"})
    assert r.status_code == 429


def test_erfolgreiche_anmeldung_setzt_den_zaehler_zurueck(client):
    for _ in range(main.LOGIN_MAX - 1):
        client.post("/api/login", json={"username": "anna", "password": "x"})
    assert client.post("/api/login",
                       json={"username": "anna", "password": "richtig123"}
                       ).status_code == 200
    # Danach wieder volle Anzahl Versuche
    for _ in range(main.LOGIN_MAX - 1):
        assert client.post("/api/login",
                           json={"username": "anna", "password": "x"}
                           ).status_code == 401


def test_zaehlung_je_konto_traegt_ueber_adressen_hinweg(client):
    """Ein Wechsel der Herkunft darf die Kontosperre nicht aushebeln."""
    for i in range(main.LOGIN_MAX):
        client.post("/api/login", json={"username": "anna", "password": "x"},
                    headers={"x-forwarded-for": f"10.0.0.{i}"})
    r = client.post("/api/login", json={"username": "anna", "password": "x"},
                    headers={"x-forwarded-for": "10.0.0.99"})
    assert r.status_code == 429


def test_schutz_header_auf_der_startseite(client):
    h = client.get("/").headers
    assert h["x-content-type-options"] == "nosniff"
    assert h["x-frame-options"] == "SAMEORIGIN"
    assert "default-src 'self'" in h["content-security-policy"]


def test_katalogbilder_bleiben_erlaubt(client):
    """Ohne diese Ausnahme bliebe der halbe Katalog leer."""
    csp = client.get("/").headers["content-security-policy"]
    assert "img.bricklink.com" in csp and "cdn.rebrickable.com" in csp


def _csp_teil(client, name):
    csp = client.get("/").headers["content-security-policy"]
    return [t for t in csp.split(";") if t.strip().startswith(name)][0]


def test_benutzte_schemata_sind_erlaubt(client):
    """Die Regeln müssen zu dem passen, was die Oberfläche tatsächlich tut.

    Das ist inzwischen viermal schiefgegangen: blockierte Katalogbilder, der
    Ersatz für kaputte Bilder, das Setzen des Designs – und zuletzt die
    Vorschau des eigenen Fotos. Sie zeigt das Bild als `blob:` aus dem
    Arbeitsspeicher, noch bevor es hochgeladen ist; ohne Erlaubnis blockierte
    der Browser ausgerechnet das Bild, das man selbst ausgewählt hatte, und
    es blieb bei einem Platzhalter.

    Deshalb wird hier nicht eine feste Liste geprüft, sondern **aus dem
    Quelltext abgeleitet**, welche Schemata vorkommen."""
    from pathlib import Path
    js = (Path(__file__).resolve().parents[1] / "frontend" / "app.js").read_text()
    img = _csp_teil(client, "img-src")
    if "createObjectURL" in js:
        assert " blob:" in img, "createObjectURL benutzt, aber blob: fehlt"
    if "data:image" in js:
        assert " data:" in img, "Daten-URLs benutzt, aber data: fehlt"


def test_scan_bilder_bleiben_erlaubt(client):
    """Brickognize legt seine Vorschaubilder in einem Google-Storage-Bucket
    ab. Fehlt der Host, verlieren genau die Artikel ihr Bild, die per Foto
    erfasst wurden – und zwar still, nur die Browser-Konsole sagt es."""
    csp = client.get("/").headers["content-security-policy"]
    assert "storage.googleapis.com" in csp


def test_kein_inline_skript():
    """`script-src 'self'` verbietet auch `<script>…</script>` im Dokument.

    Genau daran hing das Setzen des Designs: Der Browser blockierte es still,
    und wer ein dunkles Design nutzte, sah bei jedem Laden kurz das helle
    aufblitzen. Skript gehört in eine eigene Datei."""
    import re
    from pathlib import Path
    html = (Path(__file__).resolve().parents[1]
            / "frontend" / "index.html").read_text()
    inline = [m.group(0)[:60] for m in
              re.finditer(r"<script(?![^>]*\bsrc=)[^>]*>", html)]
    assert not inline, f"Skript im Dokument statt in einer Datei: {inline}"


def test_kein_skript_in_attributen():
    """`script-src 'self'` verbietet `onerror="…"` & Co. Steht so etwas doch
    im Frontend, führt der Browser es nie aus – der Fehlerfall fällt dann
    einfach aus, ohne dass es jemandem auffällt. Deshalb: gar nicht erst
    schreiben. Erklärende Kommentare dürfen den Namen nennen, sie werden
    vorher entfernt."""
    import re
    from pathlib import Path
    frontend = Path(__file__).resolve().parents[1] / "frontend"
    ohne_kommentar = lambda t: re.sub(r"/\*.*?\*/|<!--.*?-->", " ", t, flags=re.S)
    treffer = []
    for datei in ("app.js", "index.html", "sw.js", "theme-boot.js"):
        text = ohne_kommentar((frontend / datei).read_text())
        for m in re.finditer(r'\bon[a-z]{3,}\s*=\s*["\']', text):
            treffer.append(f"{datei}: …{text[max(0, m.start() - 30):m.end()]}")
    assert not treffer, "Skript in Attributen: " + "; ".join(treffer[:3])


# ------------------------------------ Sitzungen enden mit dem Passwort

def _neuer_client(name="anna", passwort="alt12345", admin=True):
    import time as _t
    with core.db() as conn:
        uid = conn.execute(
            "INSERT INTO users (username, password_hash, is_admin, is_dealer,"
            " created_at) VALUES (?, ?, ?, 1, ?)",
            (name, core.hash_password(passwort), int(admin),
             int(_t.time()))).lastrowid
    c = TestClient(main.app)
    tok = c.post("/api/login", json={"username": name,
                                     "password": passwort}).json()["token"]
    c.headers["Authorization"] = "Bearer " + tok
    return c, uid


def test_passwortwechsel_beendet_alte_sitzungen(client):
    """Ohne das liefe ein abhandengekommenes Token bis zu 90 Tage weiter,
    obwohl das Passwort längst ein anderes ist."""
    handy, uid = _neuer_client("wechsler")
    rechner = TestClient(main.app)
    rechner.headers["Authorization"] = handy.headers["Authorization"]
    assert rechner.get("/api/me").status_code == 200

    r = handy.post("/api/me/password", json={"current_password": "alt12345",
                                             "new_password": "ganzneu123"})
    assert r.status_code == 200
    assert rechner.get("/api/me").status_code == 401


def test_wer_das_passwort_aendert_bleibt_selbst_drin(client):
    """Sonst fliegt man beim eigenen Passwortwechsel aus der App."""
    c, _ = _neuer_client("bleibt")
    r = c.post("/api/me/password", json={"current_password": "alt12345",
                                         "new_password": "ganzneu123"})
    neu = r.json().get("token")
    assert neu
    c.headers["Authorization"] = "Bearer " + neu
    assert c.get("/api/me").status_code == 200


def test_admin_zuruecksetzen_wirft_das_geraet_raus(client):
    """Wird ein Passwort zurückgesetzt, weil ein Gerät weg ist, muss die
    Sitzung von genau diesem Gerät enden."""
    admin, _ = _neuer_client("chef", "chef12345", admin=True)
    kind, kid = _neuer_client("kind2", "kind1234", admin=False)
    assert kind.get("/api/me").status_code == 200
    assert admin.post(f"/api/users/{kid}/password",
                      json={"password": "vomAdmin123"}).status_code == 200
    assert kind.get("/api/me").status_code == 401


def test_alte_token_ohne_zaehler_bleiben_gueltig(client):
    """Beim Update darf niemand ausgeloggt werden – Bestand hat keinen Stand
    im Token und muss als 0 durchgehen."""
    import jwt as _jwt
    _, uid = _neuer_client("bestand")
    alt = _jwt.encode({"sub": str(uid), "name": "bestand", "adm": True,
                       "exp": int(time.time()) + 3600},
                      core.SECRET_KEY, algorithm="HS256")
    c = TestClient(main.app)
    c.headers["Authorization"] = "Bearer " + alt
    assert c.get("/api/me").status_code == 200


# ------------------------------------ Geheimnisse gehen nie nach draußen

def test_scrub_entfernt_alle_geheimnisse(client):
    """Eine Fehlermeldung kann als GitHub-Issue **öffentlich** werden."""
    werte = {
        "bl_token": "blt_geheim_1234567890",
        "github_token": "github_pat_geheim_abcdef",
        "hub_token": "bft_hub_geheim_9876543210",
        "hub_privkey": "PRIVKEY-geheim-aaaaaaaaaaaa",
        "vapid_private": "-----BEGIN PRIVATE KEY----- geheimgeheim",
    }
    for name, wert in werte.items():
        core.set_setting(name, wert)
    text = "Fehler bei " + " und ".join(werte.values())
    sauber = main.scrub(text, limit=2000)
    for name, wert in werte.items():
        assert wert not in sauber, f"{name} steht noch drin"


def test_jede_gespeicherte_einstellung_ist_eingeordnet():
    """Der eigentliche Schutz: Kommt eine neue Einstellung dazu, muss jemand
    entscheiden, ob sie geheim ist. Sonst rutscht das nächste Geheimnis
    unbemerkt an `scrub()` vorbei."""
    import re
    from pathlib import Path
    backend = Path(__file__).resolve().parents[1] / "backend"
    namen = set()
    for datei in backend.glob("*.py"):
        namen |= set(re.findall(r'set_setting\(\s*"([a-z_]+)"',
                                datei.read_text()))
        namen |= set(re.findall(r'set_setting\(\s*([A-Z_]+)\s*,',
                                datei.read_text()))
    # Konstanten auflösen (z. B. VAPID_PRIV = "vapid_private")
    import push
    aufgeloest = {getattr(push, n, n) if n.isupper() else n for n in namen}
    OFFEN = {                       # bewusst nicht geheim
        "bl_categories", "bl_colors", "currency", "default_theme",
        "hub_blocked", "hub_verwaist", "hinweis_nupplo", "hub_display_name", "hub_instance_code", "hub_is_admin",
        "hub_key_sent", "hub_last_publish", "hub_member_id", "offer_percent",
        "owner_name", "price_region", "vapid_public",
        "ollama_model",         # nur ein Modellname wie „qwen2.5:14b“;
                                # die zugehörige Adresse steht dagegen in
                                # GEHEIME_SETTINGS
        "ollama_bild_model",    # dasselbe für das Modell, das Bilder ansieht
        "cmf_teilen",           # „Gelernte Schachtel-Codes teilen“, 0/1
        # Tauschnachrichten übersetzen (3.12.0), je 0/1
        "tausch_uebersetzung", "tausch_uebersetzung_auto",
        # Tageslimit je Gerät (Windows, 25.11.2026): Zahlen und Tage, kein
        # Schlüssel
        "bl_geraet_limit", "bl_verbrauch_tag", "bl_verbrauch_n",
        "bl_verbrauch_zuletzt", "bl_erschoepft_tag",
        "bl_andere_tag", "bl_andere_n", "bl_andere_geraete", "bl_andere_erschoepft",
        "bl_geraet_name",
        "desktop_willkommen",   # Assistent am eigenen Rechner gezeigt, 0/1
        "abgleich_an", "abgleich_seit", "abgleich_geschickt",  # Stände
        "abgleich_epoch", "abgleich_zuletzt", "abgleich_fehler",
        "abgleich_adresse",     # Adresse der SE zu Hause, wie ollama_model
        "abgleich_benutzer",    # Benutzername dort, kein Zugang
        "abgleich_weg",         # „heimnetz“ oder „connect“, zuletzt benutzt
        "abgleich_name",        # Anzeigename der SE dort
        "abgleich_unterwegs_grund",  # warum nicht für unterwegs gekoppelt
        "ordner_an", "ordner_geschickt", "ordner_gelesen",  # Stände des
        "ordner_nummer", "ordner_zuletzt", "ordner_fehler",  # Cloud-Ordners
        "ordner_id",            # Kennung des Ordners, steht dort offen
        "ordner_geraet",        # zufällige Kennung dieses Geräts im Ordner
        "bildschirm_bereich",   # Lage des Live-Scanner-Bereichs, vier Zahlen
        "bildschirm_stufe",     # Empfindlichkeit, „hoch“/„mittel“/„niedrig“
        "preisabruf_stunden",   # alle wie viele Stunden, z. B. „24“
        "katalog_themen",       # Nummernpräfixe wie „sw,cty“ – Wissen
                                # über BrickLinks Nummernschema, kein Zugang
        "katalog_log_stand",    # bis wann der Change Log abgeglichen ist,
                                # z. B. „2026-8“ – ein Datum, kein Zugang
        "katalog_hub_stand",    # bis wohin der Abzug zum Hub geschoben ist –
                                # ein Zeitstempel, kein Zugang
        "katalog_hub_geholt",   # dasselbe für die Gegenrichtung: bis wohin
                                # vom Hub nachgezogen wurde
        "merkmal_breit",        # welche Wörter in fast jeder
                                # Bildbeschreibung stehen, z. B. „torso,
                                # legs, yellow“ – ein Ergebnis aus den
                                # eigenen Katalogdaten, damit der Zähllauf
                                # einen Neustart überlebt. Kein Zugang,
                                # nichts Persönliches; steht so ähnlich
                                # schon im Quelltext als Kommentar.
        "katalog_etag",         # welchen Stand der veröffentlichten Datei
                                # diese Instanz schon hat – spart 3,3 MB,
                                # wenn sich nichts geändert hat
        "setnamen_etag",        # dasselbe für die Setnamendatei
        "setnamen_quelle",      # andere Adresse der Setnamendatei (Test)
        "setdaten_etag",        # dasselbe für die Setdatei (Teile, Thema)
        "katalog_geholt_at",    # wann zuletzt geholt wurde
        "katalog_geprueft_at",  # wann zuletzt nachgesehen wurde
        "katalog_aus",          # „1" heißt: Diese Instanz holt den Abzug
                                # nicht. Eine Entscheidung, kein Zugang
        "figurteile_etag",      # Stand der Teiledatei (3.9.0), wie oben
        "figurteile_geholt_at",  # wann sie zuletzt geholt wurde
        "figurteile_geprueft_at",  # wann zuletzt nachgesehen wurde
        "figurteile_farben",    # BrickLink-Farbnummer → Name aus der
        "figurteile_farben_de", # dasselbe auf Deutsch (10.10.2026)
                                # Datei – öffentliche Katalogdaten
        "extern_zuletzt",       # wann die App zuletzt von außen genutzt
        "extern_mit_access",    # wurde, mit bzw. ohne Cloudflare Access –
        "extern_ohne_access",   # Zeitstempel, kein Zugang, keine Adresse
        "extern_weg",           # „cloudflare", „proxy" oder „connect"
        "extern_connect",       # zuletzt über den Vermittler genutzt –
                                # Zeitstempel, keine Adresse
        "connect_an",           # „1" = Zugriff ohne Portfreigabe an. Die
                                # Schlüssel liegen in einer eigenen Datei,
                                # nicht in den Einstellungen
        "connect_vermittler",   # Adresse eines eigenen Vermittlers
        "connect_nur_2fa",      # „1" = über den Vermittler nur mit zweitem
                                # Faktor. Eine Entscheidung, kein Zugang
        "hub_wuensche_zeigen",  # Merker „Wunschliste im Netzwerk zeigen" –
                                # die Quelle ist das Hub-Profil
        "hub_wuensche_stand",   # Prüfsumme der zuletzt gezeigten Liste, damit
                                # nur bei Änderungen gesendet wird
        "hub_pause",            # letzte Pause wegen Inaktivität (von/bis) –
                                # zwei Zeitstempel vom Hub
        "hub_pause_gemeldet",   # bis wohin der Hinweis schon hinterlegt ist
        "hub_inaktiv_tage",     # Pausenfrist des Hubs, nur zur Anzeige
        "hub_block_info",       # Grund und Ende einer Sperre – vom Hub, für
                                # den Sperrhinweis der eigenen Instanz
        "hub_hinweise",         # offene Mitteilungen des Hub-Admins
        "hub_hinweise_gemeldet",  # welche davon schon als Hinweis kamen
        "hub_installation_gesperrt",  # Grund/Ende, wenn schon der Beitritt
                                # abgelehnt wurde, weil die Installation
                                # gesperrt ist – vom Hub, nur zur Anzeige
        "preisquelle",          # „hub" oder leer – eine Entscheidung
        "hub_preise_ruhe_bis",  # Notbremse des Preisdiensts: bis wann Ruhe (3.9.32)
        "hub_uhr_versatz",      # Uhrversatz zum Hub für x-nupplo-zeit (3.9.32)
        "hub_preise_stand",     # ETag, Zeitpunkt und Anzahl des letzten
                                # Hub-Preisabzugs je Gebiet
        "hub_preise_kurse",     # EZB-Kurse aus dem Abzug, öffentlich
        "katalog_quelle",       # Adresse der veröffentlichten Datei. Kein
                                # Zugang: Sie ist öffentlich, und genau
                                # deshalb steht kein BrickLink-Inhalt darin
    }
    unbekannt = aufgeloest - set(integrations.GEHEIME_SETTINGS) - OFFEN
    assert not unbekannt, (
        "Neue Einstellung(en) ohne Einordnung: " + ", ".join(sorted(unbekannt))
        + " – entweder in GEHEIME_SETTINGS aufnehmen oder hier als offen "
          "eintragen.")


def test_jede_erzeugte_objektadresse_wird_wieder_freigegeben():
    """`createObjectURL` hält die Datei bis zum Neuladen der Seite im
    Speicher. Bei der Scan-Vorschau fehlte die Freigabe: Wer nacheinander
    Bildschirmfotos hineinzog, sammelte sie alle an – jedes 2560×1440-Bild
    entpackt rund 14 MB. Irgendwann beendet der Browser den Tab.

    Geprüft wird die Zahl, nicht die Stelle: Jede erzeugte Adresse braucht
    ihr Gegenstück, sonst ist der nächste Speicherfresser schon gebaut."""
    import re
    from pathlib import Path
    js = (Path(__file__).resolve().parents[1] / "frontend" / "app.js").read_text()
    erzeugt = len(re.findall(r"URL\.createObjectURL\(", js))
    freigegeben = len(re.findall(r"URL\.revokeObjectURL\(", js))
    assert freigegeben >= erzeugt, (
        f"{erzeugt}× createObjectURL, aber nur {freigegeben}× revokeObjectURL")


def test_kartenhintergrund_nur_in_sichtweite():
    """Der weiche Hintergrund einer Sammlungskarte ist ein zweites Bild je
    Eintrag – und für CSS-Hintergründe gibt es kein `loading="lazy"`.

    Gemessen mit 815 Einträgen: Das Öffnen der Sammlung holte 815 Bilder auf
    einmal, ohne eine Zeile zu scrollen. Der JS-Speicher blieb dabei
    unauffällig (2 MB) – Bildmaterial liegt außerhalb, und genau daran ist
    der Tab wiederholt gestorben.

    Zwei Bedingungen: Die Adresse hängt am Element und geht durch `imgSrc`
    (also über die eigene Instanz, verkleinert – sonst wäre es zusätzlich
    das Original von BrickLink, und jede Karte verriete beim Anzeigen, was
    hier steht). Und `--bg-img` wird ausschließlich dort gesetzt, wo es auch
    wieder weggenommen wird."""
    import re
    from pathlib import Path
    js = (Path(__file__).resolve().parents[1] / "frontend" / "app.js").read_text()

    assert 'data-bg="${imgSrc(' in js, (
        "Der Kartenhintergrund muss über imgSrc laufen")

    gesetzt = re.findall(r'setProperty\(\s*"--bg-img"', js)
    assert len(gesetzt) == 1, (
        f"--bg-img wird an {len(gesetzt)} Stellen gesetzt – erlaubt ist nur"
        " die Stelle, die es auch wieder freigibt")

    start = js.index("function hintergrundBeobachten(")
    ende = js.index("\n}\n", start)
    rumpf = js[start:ende]
    assert "IntersectionObserver" in rumpf
    assert 'setProperty("--bg-img"' in rumpf
    assert 'removeProperty("--bg-img")' in rumpf, (
        "Ohne Freigabe wächst der Bildspeicher beim Scrollen weiter")


def test_sammlung_kommt_blockweise():
    """Die Sammlung darf nicht mehr auf einen Schlag ins Dokument.

    Gemessen bei 815 Einträgen: vorher 14.697 Elemente und 837 Bilder in
    einem Rutsch, danach 1.952 Elemente und 64 Bilder. Der JS-Speicher sagt
    zu beidem nichts – entpackte Bilder liegen außerhalb, und genau daran ist
    der Tab wiederholt gestorben.

    Geprüft wird, dass der flache Zweig über den Nachschub läuft und nicht
    wieder über ein `map` über alle Einträge."""
    from pathlib import Path
    js = (Path(__file__).resolve().parents[1] / "frontend" / "app.js").read_text()

    anfang = js.index("function renderCollection(")
    rumpf_render = js[anfang:js.index("\n}\n", anfang)]
    assert "collCardHtml" not in rumpf_render, (
        "renderCollection baut wieder selbst Karten – der Nachschub ist weg")
    assert "kartenNachschub(list, items)" in rumpf_render

    start = js.index("function kartenNachschub(")
    rumpf = js[start:js.index("\n}\n", start)]
    assert "KARTEN_BLOCK" in rumpf, "Ohne Blockgröße ist es kein Nachschub"
    assert "IntersectionObserver" in rumpf, (
        "Nachgeladen wird beim Scrollen, nicht auf Verdacht")

    css = (Path(__file__).resolve().parents[1] / "frontend" / "style.css").read_text()
    assert "content-visibility: auto" in css, (
        "Ohne content-visibility zahlt der Browser für jede Karte, die "
        "irgendwann einmal angehängt wurde")


def test_zug_zum_neuladen_bleibt_nachvollziehbar():
    """Nach unten ziehen lädt die Seite neu – und muss dabei seinen Grund
    hinterlassen.

    Sonst steht im Speicher-Verlauf ein Start wenige Sekunden nach dem
    letzten Messwert, und die Auswertung hält das für einen Absturz. Genau
    diese Verwechslung hat schon einmal auf die falsche Fährte geführt: Der
    „Absturz" um 09:19:44 war in Wahrheit das Update.

    Zweite Bedingung: Die Geste gibt es nur vom Startbildschirm aus. Im
    Browser bringt sie die Adressleiste schon mit – zwei Anzeigen
    übereinander wären keine Verbesserung."""
    from pathlib import Path
    js = (Path(__file__).resolve().parents[1] / "frontend" / "app.js").read_text()
    start = js.index("function zugZumNeuladen(")
    rumpf = js[start:js.index("\n}\n", start)]

    assert "isStandalone()" in rumpf, "Die Geste gehört nur in die App"
    assert "neuLadenMit(" in rumpf, (
        "Neu laden muss über neuLadenMit gehen, sonst zählt der Verlauf es"
        " als Absturz")
    assert "location.reload()" not in rumpf


def test_permissions_policy_sperrt_ungenutzte_geraete(client):
    """Was die App nicht braucht, soll sie auch nicht anfordern dürfen.

    Ergänzt am 22.09.2026 beim Sicherheits-Durchgang. Die Kamera bleibt
    ausdrücklich erlaubt: Gescannt wird über ein Dateifeld mit `capture`,
    das diese Regel nicht betrifft – ein `camera=()` wäre aber eine Falle
    für den Tag, an dem jemand auf `getUserMedia` umstellt.
    """
    kopf = client.get("/").headers.get("permissions-policy", "")
    assert "camera=(self)" in kopf
    for gesperrt in ("microphone=()", "geolocation=()", "payment=()"):
        assert gesperrt in kopf, f"{gesperrt} fehlt"
