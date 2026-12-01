"""Sammlung und Wunschliste als BrickLink-XML – Export und Import.

**Wozu.** Sven, 01.12.2026: „XML Im- und Export wäre ne feine Sache.“ Das
Format ist das, was BrickLink selbst zum Hochladen von Inventar und
Wunschlisten nimmt (*Wanted → Upload*, *Inventory → Upload*). So lässt sich
eine Sammlung mit BrickLink und den Werkzeugen austauschen, die dieses
Format ebenfalls lesen und schreiben.

    <INVENTORY>
      <ITEM>
        <ITEMTYPE>M</ITEMTYPE>        M Figur, S Set, P Teil
        <ITEMID>sw0001a</ITEMID>
        <COLOR>11</COLOR>             nur bei Teilen, BrickLink-Farbnummer
        <QTY>2</QTY>                  Sammlung; Wunschliste: MINQTY
        <CONDITION>U</CONDITION>      N neu, U gebraucht, X egal (Wunschliste)
        <REMARKS>Flohmarkt</REMARKS>  Notiz
      </ITEM>
    </INVENTORY>

**Was nicht mitkommt:** Preise, Kaufbuch, Bilder und Fotos. Preise holt
Nupplo selbst, und was jemand bezahlt hat, gehört nicht in eine Datei, die
man weitergibt. Beim Lesen werden `PRICE`, `MAXPRICE` und Ähnliches
übergangen.

Nur dieses Modul kennt das Format; `main.py` ruft `lesen` und `schreiben`.
"""
import re
import xml.etree.ElementTree as ET

# Größer ist keine Sammlung, und das Lesen hält alles im Speicher.
GROESSTE_DATEI = 5_000_000
TYP_NACH_XML = {"minifig": "M", "set": "S", "part": "P"}
XML_NACH_TYP = {v: k for k, v in TYP_NACH_XML.items()}
# BrickLink kennt mehr Arten, Nupplo nicht. Sie werden genannt, nicht geraten.
ANDERE_ARTEN = {"G": "Gear", "B": "Buch", "C": "Katalog", "I": "Bauanleitung",
                "O": "Originalverpackung", "U": "Unbekannt"}
# Steuerzeichen, die in XML 1.0 nicht stehen dürfen.
_UNGUELTIG = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f]")


class XmlFehler(ValueError):
    """Die Datei ist kein lesbares BrickLink-XML."""


def _text(knoten, name: str) -> str:
    k = knoten.find(name)
    return (k.text or "").strip() if k is not None and k.text else ""


def lesen(roh: str) -> dict:
    """Die Datei in Zeilen zerlegen. Gespeichert wird hier nichts.

    Zurück kommt `{"wunschliste": bool, "zeilen": [...], "fehler": [...]}`.
    Eine Zeile: `item_type`, `item_id`, `menge`, `zustand` ("new", "used"
    oder None für egal), `notiz`, `farbe` und `nr` (die wievielte in der
    Datei). Ein Fehler: `nr`, `item_id` und `grund`.
    """
    if len(roh) > GROESSTE_DATEI:
        raise XmlFehler("Die Datei ist zu groß (höchstens 5 MB).")
    roh = roh.lstrip("﻿").strip()
    if not roh:
        raise XmlFehler("Die Datei ist leer.")
    # Keine DTD, keine Entitäten: Eine präparierte Datei könnte sonst
    # Dateien der Instanz einlesen oder sie mit verschachtelten Entitäten
    # lahmlegen. BrickLinks eigene Dateien haben nie eine.
    if re.search(r"<!(DOCTYPE|ENTITY)", roh, re.I):
        raise XmlFehler("Die Datei enthält eine DTD – das nimmt Nupplo nicht an.")
    try:
        wurzel = ET.fromstring(roh)
    except ET.ParseError as e:
        raise XmlFehler(f"Die Datei ist kein gültiges XML ({e}).")
    if wurzel.tag.upper() != "INVENTORY":
        raise XmlFehler("Kein BrickLink-XML: Es fehlt <INVENTORY> außen herum.")
    items = [k for k in wurzel if k.tag.upper() == "ITEM"]
    # Eine Wunschliste erkennt man an MINQTY oder WANTEDLISTID – BrickLink
    # schreibt keine eigene Kennung in die Datei.
    wunsch = any(k.find("MINQTY") is not None or k.find("WANTEDLISTID") is not None
                 for k in items)
    zeilen, fehler = [], []
    for nr, k in enumerate(items, start=1):
        art = _text(k, "ITEMTYPE").upper()
        nummer = _text(k, "ITEMID")
        if not nummer:
            fehler.append({"nr": nr, "item_id": "", "grund": "Nummer fehlt"})
            continue
        if len(nummer) > 60 or _UNGUELTIG.search(nummer):
            fehler.append({"nr": nr, "item_id": nummer[:60], "grund": "Nummer ungültig"})
            continue
        typ = XML_NACH_TYP.get(art)
        if not typ:
            fehler.append({"nr": nr, "item_id": nummer, "grund":
                           "Art „%s“ führt Nupplo nicht" % ANDERE_ARTEN.get(art, art or "?")})
            continue
        roh_menge = _text(k, "MINQTY" if wunsch else "QTY") or _text(k, "QTY") or "1"
        try:
            menge = int(roh_menge)
        except ValueError:
            menge = 0
        if wunsch and menge < 1:
            menge = 1                  # MINQTY -1 heißt bei BrickLink „egal“
        if not 1 <= menge <= 9999:
            fehler.append({"nr": nr, "item_id": nummer, "grund": "Ungültige Anzahl"})
            continue
        zustand = {"N": "new", "U": "used"}.get(_text(k, "CONDITION").upper())
        if zustand is None and not wunsch:
            zustand = "used"           # Inventar ohne Angabe: wie im CSV-Import
        farbe = _text(k, "COLOR")
        zeilen.append({"nr": nr, "item_type": typ, "item_id": nummer,
                       "menge": menge, "zustand": zustand,
                       "farbe": farbe if farbe.isdigit() else "",
                       "notiz": _UNGUELTIG.sub("", _text(k, "REMARKS"))[:500]})
    return {"wunschliste": wunsch, "zeilen": zeilen, "fehler": fehler}


def _element(eltern, name: str, wert) -> None:
    ET.SubElement(eltern, name).text = _UNGUELTIG.sub("", str(wert))


def schreiben(zeilen: list, wunschliste: bool = False) -> str:
    """Zeilen als BrickLink-XML. Eine Zeile wie aus der Datenbank:
    `item_type`, `item_id`, `quantity`, `condition`, `notes`.

    Für die Wunschliste schreibt es MINQTY und CONDITION X, so wie
    BrickLinks Upload sie erwartet.
    """
    wurzel = ET.Element("INVENTORY")
    for z in zeilen:
        typ = TYP_NACH_XML.get(z.get("item_type"))
        if not typ:
            continue
        item = ET.SubElement(wurzel, "ITEM")
        _element(item, "ITEMTYPE", typ)
        _element(item, "ITEMID", z["item_id"])
        if typ == "P" and str(z.get("color") or "").isdigit():
            _element(item, "COLOR", z["color"])
        if wunschliste:
            _element(item, "MINQTY", max(1, int(z.get("quantity") or 1)))
            _element(item, "CONDITION", "X")
            _element(item, "NOTIFY", "N")
        else:
            _element(item, "QTY", max(1, int(z.get("quantity") or 1)))
            _element(item, "CONDITION", "N" if z.get("condition") == "new" else "U")
        if (z.get("notes") or "").strip():
            _element(item, "REMARKS", z["notes"].strip()[:255])
    ET.indent(wurzel, space="  ")
    return ('<?xml version="1.0" encoding="UTF-8"?>\n'
            + ET.tostring(wurzel, encoding="unicode") + "\n")
