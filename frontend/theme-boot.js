/* Design vor dem ersten Zeichnen setzen, damit nichts aufblitzt.

   Steht bewusst in einer eigenen Datei und nicht als `<script>` im Dokument:
   Die Sicherheits-Regeln der App erlauben nur Skript aus der App selbst
   (`script-src 'self'`). Inline blockierte der Browser es – still, und wer
   ein dunkles Design nutzte, sah bei jedem Laden kurz das helle aufblitzen.

   Muss synchron im `<head>` laufen, vor dem Stylesheet-Aufbau. Deshalb hier
   nur diese paar Zeilen und nichts sonst. */
(function () {
  try {
    var t = localStorage.getItem("bf_theme");
    var c = { galaxy: "#0C1322", nova: "#0A0E1A" }[t];
    if (t && t !== "classic") {
      document.documentElement.dataset.theme = t;
      var m = document.querySelector('meta[name="theme-color"]');
      if (m && c) m.content = c;
    }
  } catch (e) { /* privater Modus o. Ä. */ }

  /* **Der Turm im Logo geht mit dem Kalender**: Baum vom ersten Advent bis
     28.12., Silvesterrakete vom 29. bis 31.12., buntes Kleeblatt vom 01.
     bis 07.01. (22.11. und 27.12.2026). Hier und nicht in `app.js`, damit
     schon der Startbildschirm das richtige Zeichen zeigt und nicht erst
     den Turm.

     `?fest=rakete` (`kleeblatt`, `weihnachten`, `aus`) stellt es zum
     Ansehen um und merkt es sich; `?fest=auto` gibt es wieder dem Kalender.
     `?weihnachten=an` / `aus` / `auto` geht weiter wie bisher. */
  try {
    var q = /[?&]fest=(weihnachten|rakete|kleeblatt|aus|auto)/.exec(location.search);
    var alt = /[?&]weihnachten=(an|aus|auto)/.exec(location.search);
    var wahl = q ? q[1] : alt ? (alt[1] === "an" ? "weihnachten" : alt[1]) : "";
    if (wahl) {
      // Der alte Schlüssel stünde sonst für immer im Speicher.
      localStorage.removeItem("bf_weihnachten");
      if (wahl === "auto") localStorage.removeItem("bf_fest");
      else localStorage.setItem("bf_fest", wahl);
    }
  } catch (e) { /* privater Modus o. Ä. */ }
  setzeFest();

  /* **Notausgang für den Startbildschirm.** Er ist von Haus aus sichtbar
     und deckt die ganze Seite ab; weggenommen wird er von `app.js`, wenn
     die erste Ansicht steht. Bricht die Datei ab – Syntaxfehler nach einem
     halben Update, blockiert von einer Erweiterung –, läge der Schirm für
     immer über einer App, die man nicht mehr bedienen kann.

     Lieber ohne Startbild als ausgesperrt. Sechs Sekunden sind dabei weit
     jenseits jedes normalen Starts; wer hier ankommt, hat ohnehin ein
     Problem, das ein Startbild nicht schöner macht.

     Gehört hierher und nicht als `<script>` ins Dokument: `script-src
     'self'` blockiert Inline-Skript still – die Sicherheitsprobe
     `test_kein_inline_skript` hat genau das beim Einbau gemeldet. */
  setTimeout(function () {
    var s = document.getElementById("splash");
    if (s) s.remove();
    // Die Marke hält den Inhalt unsichtbar – sie muss hier mit weg,
    // sonst stünde die App zwar da, aber durchsichtig.
    if (document.body) document.body.classList.remove("splash-laeuft");
  }, 6000);
})();

/* Welches Fest gerade ist – nach der Ortszeit des Geräts, so wie man den
   Kalender an der Wand liest. Leer heißt: der gewohnte Turm.

   Der erste Advent wandert: Er ist der vierte Sonntag vor dem 25.12., also
   zwischen 27.11. und 03.12. Ein festes Datum wäre in den meisten Jahren
   falsch. */
function festAm(d) {
  var j = d.getFullYear(), m = d.getMonth(), t = d.getDate();
  if (m === 0) return t <= 7 ? "kleeblatt" : "";
  if (m === 11 && t >= 29) return "rakete";
  if (m !== 10 && m !== 11) return "";
  var heilig = new Date(j, 11, 25);
  var tag = heilig.getDay();                       // 0 = Sonntag
  var advent4 = 25 - (tag === 0 ? 7 : tag);        // Dezembertag
  var advent1 = new Date(j, 11, advent4 - 21);     // kann im November liegen
  return new Date(j, m, t) >= advent1 ? "weihnachten" : "";
}

/* Setzt die Klasse am <html> und sagt, welches Fest gilt. `app.js` ruft das
   mit dem Gruß erneut auf: Wer die App über Mitternacht offen lässt, soll
   nicht „Gesundes neues Jahr“ neben der Rakete lesen. */
function setzeFest() {
  var fest = festAm(new Date());
  try {
    var w = localStorage.getItem("bf_fest");
    if (w) fest = w === "aus" ? "" : w;
  } catch (e) { /* dann entscheidet der Kalender */ }
  var k = document.documentElement.classList;
  ["weihnachten", "rakete", "kleeblatt"].forEach(function (f) { k.toggle(f, f === fest); });
  return fest;
}
