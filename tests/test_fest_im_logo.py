"""Rakete und Kleeblatt im Logo (27.12.2026 gewünscht: „guten Rutsch und
später ein gesundes neues Jahr“). Der Baum stand bis dahin bis zum 06.01.
im Logo – ohne neue Grenzen lägen Baum, Rakete und Kleeblatt übereinander.
Und der Gruß hing nur an der Uhrzeit: „Noch wach?“ um Mitternacht am
Neujahrstag."""
import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

FRONTEND = Path(__file__).resolve().parent.parent / "frontend"
BOOT = (FRONTEND / "theme-boot.js").read_text(encoding="utf-8")
APP = (FRONTEND / "app.js").read_text(encoding="utf-8")


def _fn(quelle, name):
    return re.search(r"function %s\(.*?\n\}\n" % name, quelle, re.S).group(0)


def _js(ausdruck):
    if not shutil.which("node"):
        pytest.skip("node fehlt")
    js = _fn(BOOT, "festAm") + _fn(APP, "festGruss") + (
        "const am=(j,m,t,h=12)=>festAm(new Date(j,m-1,t,h));"
        "const gruss=(j,m,t,n)=>{const d=new Date(j,m-1,t);return festGruss(festAm(d),d,n)};"
        "console.log(JSON.stringify(%s))" % ausdruck)
    return json.loads(subprocess.run(["node", "-e", js], capture_output=True,
                                     text=True, check=True).stdout)


def test_die_drei_zeiten_schliessen_aneinander_an():
    assert _js("[am(2026,12,28,23),am(2026,12,29,0),am(2026,12,31,23),"
               "am(2027,1,1,0),am(2027,1,7,23),am(2027,1,8,0)]") == [
        "weihnachten", "rakete", "rakete", "kleeblatt", "kleeblatt", ""]


def test_der_erste_advent_wandert_weiter():
    assert _js("[am(2026,11,28),am(2026,11,29),am(2028,12,2),am(2028,12,3),"
               "am(2033,11,26),am(2033,11,27),am(2026,6,29)]") == [
        "", "weihnachten", "", "weihnachten", "", "weihnachten", ""]


def test_gruss_passt_zum_bild():
    assert _js("[gruss(2026,12,26,true),gruss(2026,12,27,true),"
               "gruss(2026,12,31,false),gruss(2027,1,1,true),gruss(2027,1,8,true)]") == [
        "", "Guten Rutsch, {name}!", "Guten Rutsch!", "Gesundes neues Jahr, {name}!", ""]


def test_mitternacht_wechselt_auch_das_bild():
    """Der Gruß wird alle zehn Minuten neu gesetzt; er muss das Fest dabei
    neu bestimmen, sonst stünde „Gesundes neues Jahr“ neben der Rakete."""
    assert "festGruss(setzeFest()," in _fn(APP, "grussFuer")


def test_bilder_sind_da():
    css = (FRONTEND / "style.css").read_text(encoding="utf-8")
    for bild in ("turm-rakete", "turm-kleeblatt", "feuerwerk-1", "feuerwerk-2"):
        assert f"/static/icons/{bild}.svg" in css
        assert (FRONTEND / "icons" / f"{bild}.svg").exists()
