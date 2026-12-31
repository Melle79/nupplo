/* Nupplo – Frontend-Logik */
"use strict";

const $ = (id) => document.getElementById(id);
const state = {
  token: localStorage.getItem("bf_token") || "",
  user: JSON.parse(localStorage.getItem("bf_user") || "null"),
  bricklinkPrices: false,
  catalogSearch: false,
  bricklinkLookup: false,
  // Zuletzt bekannte Währung: Sie steht schon beim ersten Zeichnen fest,
  // sonst blitzten die Beträge kurz in Euro auf, bevor /config antwortet.
  currency: localStorage.getItem("bf_currency") || "EUR",
  collection: [],
};

/* ------------------------------------------------------------- Sprache

   Nachträglich übersetzen, ohne die Oberfläche umzubauen: Der **deutsche
   Text ist der Schlüssel** (wie bei gettext). Das hat drei Folgen, die uns
   hier entgegenkommen:

   - Deutsch braucht keinen Katalog und keine zusätzliche Anfrage. Es ist
     das, was ohnehin im Dokument steht – kein Aufblitzen, kein Umweg.
   - Fehlt eine Übersetzung, erscheint der deutsche Satz. Nie ein nackter
     Schlüssel wie „nav.scan", nie eine leere Stelle.
   - Die 500 Textstellen in index.html mussten nicht angefasst werden.
     `translateTree` läuft einmal über das Dokument und tauscht, was im
     Katalog steht.

   Für Texte, die JavaScript baut, gibt es `tr()`. Platzhalter als {name}. */

const APP_I18N_V = (document.querySelector('meta[name="app-version"]')
  || {}).content || "0";
const LANGS = { de: "Deutsch", en: "English" };
let lang = "de";
let dict = {};                     // deutscher Satz -> Übersetzung

/* Übersetzen. Unbekanntes bleibt deutsch – besser als eine Lücke. */
function tr(text, vars) {
  let out = dict[text] || text;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      out = out.split("{" + k + "}").join(v);
    }
  }
  return out;
}

/* Meldungen des Servers mit eingesetzten Werten (3.9.27): „Preis zuletzt am
   21.10.2026 geholt, …“ steht so nicht im Wörterbuch, wohl aber mit
   „{datum}“. Erst der genaue Satz, dann die Muster mit Platzhaltern. */
function trServer(text) {
  if (dict[text] || lang !== "en") return tr(text);
  for (const muster of SERVER_MUSTER) {
    const m = text.match(muster.re);
    if (m) return tr(muster.key, Object.fromEntries(muster.namen.map((n, i) => [n, m[i + 1]])));
  }
  return text;
}
const SERVER_MUSTER = [
  "Preis zuletzt am {datum} geholt, wird bald aktualisiert.",
].map((key) => {
  const namen = [];
  const re = new RegExp("^" + key.replace(/[.*+?^$()|[\]\\]/g, "\\$&")
    .replace(/\{(\w+)\}/g, (_, n) => { namen.push(n); return "(.+?)"; }) + "$");
  return { key, re, namen };
});

/* Datum und Uhrzeit in der Schreibweise der gewählten Sprache. */
function dateLocale() { return lang === "en" ? "en-GB" : "de-DE"; }

/* Welche Sprache gilt? Profil zuerst, sonst der Browser, sonst Deutsch. */
function pickLang() {
  const gespeichert = (state.user && state.user.lang)
    || localStorage.getItem("bf_lang");
  if (gespeichert && LANGS[gespeichert]) return gespeichert;
  for (const l of navigator.languages || [navigator.language || "de"]) {
    const kurz = String(l).slice(0, 2).toLowerCase();
    if (LANGS[kurz]) return kurz;
  }
  return "de";
}

async function loadLang(next) {
  lang = next || pickLang();
  localStorage.setItem("bf_lang", lang);
  document.documentElement.lang = lang;
  if (lang === "de") { dict = {}; return; }   // Quellsprache, nichts zu laden
  try {
    const r = await fetch(`/static/i18n/${lang}.json?v=${APP_I18N_V}`);
    dict = r.ok ? await r.json() : {};
  } catch (_) { dict = {}; }
}

/* Diese Attribute tragen ebenfalls sichtbaren Text. */
const I18N_ATTRS = ["placeholder", "title", "aria-label", "alt"];

/* Einmal über einen Teilbaum und alles ersetzen, was im Katalog steht.
   Reine Zahlen, Symbole und Nutzerdaten stehen dort nicht – die bleiben. */
/* Was vor dem Übersetzen dastand. Damit lässt sich zurückschalten, ohne die
   Seite neu zu laden – wichtig beim ersten Start, wo sonst der halb
   ausgefüllte Anmeldebogen verloren ginge. */
const i18nVorher = new Map();

/* Der Speicher oben hält **echte Verweise** auf DOM-Knoten. Wird eine Liste
   neu gezeichnet, sind die alten Knoten aus dem Dokument raus – aus dieser
   Karte aber nicht, und damit bleiben sie im Speicher. Bei tausend Karten und
   jedem Neuzeichnen summiert sich das. Deshalb ab und zu ausmisten: Was nicht
   mehr im Dokument hängt, kann auch nicht mehr zurückgesetzt werden. */
function i18nAufraeumen() {
  if (i18nVorher.size < 3000) return;
  for (const knoten of [...i18nVorher.keys()]) {
    if (knoten !== document && !knoten.isConnected) i18nVorher.delete(knoten);
  }
}

function translateTree(root = document.body) {
  if (lang === "de" || !Object.keys(dict).length) return;

  // Erst ganze Elemente: Ein Satz mit Auszeichnung („… einen <b>Code</b> von
  // jemandem") steht als eine Einheit im Katalog. Würde man nur Textknoten
  // vergleichen, zerfiele er in Bruchstücke – und Bruchstücke wie „und" darf
  // man nie ersetzen.
  //
  // Von außen nach innen, und das ist wesentlich: Übersetzt man erst das
  // innere <b>, passt der Satz des Elternteils nicht mehr auf seinen
  // Schlüssel – der ganze Absatz bliebe deutsch, mit einem einzelnen
  // englischen Wort darin. Der äußere Treffer gewinnt, seine Kinder sind
  // damit erledigt.
  const kandidaten = [root, ...root.querySelectorAll("*")];
  kandidaten.forEach((el) => {
    if (el.dataset.i18nDone) return;
    const inhalt = el.innerHTML.replace(/\s+/g, " ").trim();
    if (!inhalt || !dict[inhalt]) return;
    if (!i18nVorher.has(el)) i18nVorher.set(el, ["html", el.innerHTML]);
    el.innerHTML = dict[inhalt];
    el.dataset.i18nDone = "1";
    el.querySelectorAll("*").forEach((k) => { k.dataset.i18nDone = "1"; });
  });

  // Danach der Rest: einzelne Textknoten ohne umgebende Auszeichnung.
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const treffer = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.parentElement && n.parentElement.dataset.i18nDone) continue;
    const roh = n.nodeValue;
    const kern = roh.trim();
    if (kern.length < 2) continue;
    // Zeilenumbrüche im Quelltext sind Einrückung, kein Text: Ein Satz, der
    // in der Vorlage über zwei Zeilen läuft, soll denselben Schlüssel haben
    // wie derselbe Satz in einer Zeile.
    const wert = dict[kern] || dict[kern.replace(/\s+/g, " ")];
    if (!wert) continue;
    treffer.push([n, roh.replace(kern, wert)]);
  }
  treffer.forEach(([n, wert]) => {
    if (!i18nVorher.has(n)) i18nVorher.set(n, ["text", n.nodeValue]);
    n.nodeValue = wert;
  });

  i18nAufraeumen();

  root.querySelectorAll("*").forEach((el) => {
    I18N_ATTRS.forEach((a) => {
      const v = el.getAttribute(a);
      if (!v || !dict[v.trim()]) return;
      const merker = el.dataset.i18nAttr ? el.dataset.i18nAttr.split("|") : [];
      if (!merker.includes(a)) {
        el.setAttribute("data-i18n-" + a, v);
        el.dataset.i18nAttr = merker.concat(a).join("|");
      }
      el.setAttribute(a, dict[v.trim()]);
    });
  });
  // Der Titel des Fensters gehört auch dazu.
  if (root === document.body && dict[document.title]) {
    if (!i18nVorher.has(document)) {
      i18nVorher.set(document, ["title", document.title]);
    }
    document.title = dict[document.title];
  }
}

/* Alles auf den deutschen Stand zurücksetzen – die Quellsprache steht ja
   nirgends geschrieben, sie ist das, was vorher dastand. */
function restoreLang() {
  i18nVorher.forEach(([art, wert], knoten) => {
    if (art === "html") knoten.innerHTML = wert;
    else if (art === "text") knoten.nodeValue = wert;
    else if (art === "title") document.title = wert;
  });
  i18nVorher.clear();
  document.querySelectorAll("[data-i18n-done]").forEach((el) => {
    delete el.dataset.i18nDone;
  });
  document.querySelectorAll("[data-i18n-attr]").forEach((el) => {
    el.dataset.i18nAttr.split("|").forEach((a) => {
      const alt = el.getAttribute("data-i18n-" + a);
      if (alt !== null) { el.setAttribute(a, alt); }
      el.removeAttribute("data-i18n-" + a);
    });
    delete el.dataset.i18nAttr;
  });
}

/* Sprache im laufenden Betrieb wechseln, ohne neu zu laden. */
async function switchLang(pick) {
  if (pick === lang) return;
  if (i18nBeobachter) { i18nBeobachter.disconnect(); i18nBeobachter = null; }
  restoreLang();
  await loadLang(pick);
  translateTree(document.body);
  watchForTranslation();
}

/* Neu gezeichnete Listen mitnehmen.

   Die Oberfläche baut ihre Karten an 92 Stellen per innerHTML zusammen.
   Jede einzeln anzufassen wäre fehleranfällig und ginge bei der nächsten
   neuen Ansicht wieder vergessen. Stattdessen beobachten wir, was dazukommt,
   und übersetzen genau diesen Teilbaum – das gilt dann auch für Code, den es
   heute noch nicht gibt.

   Während des Übersetzens hört der Beobachter weg: translateTree ändert ja
   selbst den Baum und würde sich sonst endlos wiederholen. */
let i18nBeobachter = null;

function watchForTranslation() {
  if (lang === "de" || i18nBeobachter || !window.MutationObserver) return;
  const optionen = { childList: true, subtree: true };
  i18nBeobachter = new MutationObserver((aenderungen) => {
    const neu = [];
    aenderungen.forEach((a) => a.addedNodes.forEach((n) => {
      if (n.nodeType === 1) neu.push(n);
    }));
    if (!neu.length) return;
    i18nBeobachter.disconnect();
    try { neu.forEach((el) => translateTree(el)); }
    finally { i18nBeobachter.observe(document.body, optionen); }
  });
  i18nBeobachter.observe(document.body, optionen);
}

/* ---------------------------------------------------------------- API */
/* Die Prüfung der Eingaben macht die Bibliothek im Server, und die schreibt
   englisch: „Field required", „String should have at least 1 character".
   Ungefiltert stand das mitten im deutschen Satz – halb deutsch, halb
   englisch. Hier wird ein deutscher Satz daraus, der dann wie jeder andere
   durch die Übersetzung geht. */
const PRUEF_TEXTE = [
  [/^Field required$/, "Da fehlt eine Angabe"],
  [/^Input should be a valid integer/, "Hier gehört eine ganze Zahl hin"],
  [/^Input should be a valid number/, "Hier gehört eine Zahl hin"],
  [/^Input should be greater than or equal to (\d+)/, "Der Wert ist zu klein"],
  [/^Input should be less than or equal to (\d+)/, "Der Wert ist zu groß"],
  [/^String should have at least (\d+) character/, "Der Text ist zu kurz"],
  [/^String should have at most (\d+) character/, "Der Text ist zu lang"],
  [/^String should match pattern/, "Das passt nicht ins vorgegebene Format"],
  [/^Value error/, "Der Wert passt nicht"],
];

function pruefText(msg) {
  if (!msg) return "";
  for (const [muster, satz] of PRUEF_TEXTE) {
    if (muster.test(msg)) return tr(satz);
  }
  return msg;                    // Unbekanntes lieber im Original zeigen
}

async function api(path, options = {}) {
  const headers = options.headers || {};
  if (state.token) headers["Authorization"] = "Bearer " + state.token;
  if (options.body && !(options.body instanceof FormData)) {
    headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(options.body);
  }
  let resp;
  try {
    resp = await fetch("/api" + path, { ...options, headers });
  } catch (_) {
    // Kein Netz, Server aus, NAS im Schlaf, Update läuft: `fetch` wirft dann
    // „Failed to fetch" – englisch, technisch, und das stand bisher als
    // ganzer Inhalt in der Statistik. Hier wird ein Satz daraus, den man
    // auch versteht.
    throw new Error(tr("Keine Verbindung zur Instanz. Läuft der Server, "
      + "und ist das Gerät im richtigen Netz?"));
  }
  let data = {};
  const roh = await resp.text();
  if (roh) {
    try {
      data = JSON.parse(roh);
    } catch (_) {
      // Antwort kam an, ist aber keine von uns. Typischer Fall: Zwischen App
      // und Instanz sitzt ein Zugangsschutz (Cloudflare Access) oder ein
      // Zwischenserver, der seine eigene Seite ausliefert – mit Status 200.
      // Ungeprüft wurde daraus ein leeres Objekt, die Oberfläche baute auf
      // Nichts weiter und fiel erst viel später über ein fehlendes Element.
      if (resp.ok) {
        throw new Error(tr("Unerwartete Antwort von der Instanz – dazwischen "
          + "sitzt etwas, das eine Anmeldung verlangt. Bitte neu laden."));
      }
    }
  }
  // Fehlertexte gleich hier übersetzen, nicht erst beim Anzeigen: Sie landen
  // an gut einem Dutzend Stellen – in Kurzmeldungen, in Fehlerzeilen, in
  // leeren Listen. Der Server schickt den deutschen Satz, und der ist der
  // Schlüssel.
  // Ein 401 bedeutet normalerweise „Sitzung abgelaufen" – dann abmelden.
  // Bei den Anmeldewegen selbst heißt es dagegen nur „falsche Eingabe";
  // dort abzumelden würde einen Tippfehler im Einmalcode zum Rauswurf aus
  // dem ganzen Vorgang machen.
  if (resp.status === 401 && !path.startsWith("/login")) {
    logout();
    throw new Error(tr(data.detail || "Bitte neu anmelden"));
  }
  if (!resp.ok) {
    // Bei Eingabefehlern schickt der Server eine Liste von Einzelfehlern statt
    // eines Satzes. Ungeprüft stünde dort „[object Object]" – lieber ein
    // verständlicher Satz mit dem Grund, sofern einer dabei ist.
    const d = data.detail;
    let text;
    if (typeof d === "string" && d) text = trServer(d);
    else if (Array.isArray(d) && d.length) {
      // Gleiche Gründe nur einmal: „Der Text ist zu kurz; Der Text ist zu
      // kurz“ stand da, wenn Name und Passwort beide zu kurz waren.
      const grund = [...new Set(d.map((f) => pruefText(f && f.msg))
        .filter(Boolean))].join("; ");
      text = grund ? tr("Eingabe nicht gültig: {grund}", { grund })
        : tr("Eingabe nicht gültig");
    } else if (resp.status === 502 || resp.status === 503
               || resp.status === 504) {
      // **Ein Zwischenserver, der die Instanz nicht erreicht.** Beim
      // Ausrollen ist das der Normalfall: Cloudflared hält eine offene
      // Verbindung zu einem Behälter, der darunter neu startet, und
      // antwortet mit seiner eigenen Fehlerseite. Ungeprüft stand da
      // „Fehler 504" und darunter der halbe HTML-Quelltext (28.08.2026).
      //
      // Die App erkennt „Server nicht erreichbar" längst und meldet es
      // freundlich – nur griff das bei einer Antwort *mit* Körper nicht.
      text = tr("Der Server ist gerade nicht erreichbar – "
        + "vermutlich startet er neu. Gleich noch einmal versuchen.");
    } else text = tr("Fehler {code}", { code: resp.status });
    serverfehlerMelden(path, options, resp.status, text, roh);
    throw new Error(text);
  }
  return data;
}

/* Ein Fehlschlag vom Server gehört ins Protokoll.

   Aufgezeichnet wurde bisher nur, was niemand auffing: `window.onerror`,
   abgewiesene Versprechen, blockierte Anfragen. Ein `catch`, das den Text in
   eine Kurzmeldung schreibt – und das tun fast alle Knöpfe – war unsichtbar.
   Auf dem Bildschirm stand also „Fehler 502", und der Bericht meldete
   „keine Fehler". Damit war die eine Frage, die zählt, nicht zu beantworten:
   **wo** kam der Fehler her?

   Genau dafür steht der Anfang der Antwort mit im Protokoll. Kommt der
   Fehler aus der App, ist das ihr JSON mit `detail`; kommt er von etwas
   davor – Zwischenserver, Tunnel, Zugangsschutz –, ist es deren HTML-Seite.
   Ohne diesen Unterschied sucht man den Fehler an der falschen Stelle.

   Nur ab 500: Ein 404 („kennt BrickLink nicht") und ein 400 („Eingabe nicht
   gültig") sind gewöhnlicher Betrieb und würden das Protokoll zumüllen. */
function serverfehlerMelden(path, options, code, text, roh) {
  if (code < 500 || path.startsWith("/errors")) return;
  const art = (options && options.method) || "GET";
  const anfang = String(roh || "").replace(/\s+/g, " ").trim().slice(0, 300);
  // **Ein 502 mit Antwort der App ist ein fremder Ausfall, kein Fehler.**
  // Die App schickt 502 nur, wenn BrickLink, Brickognize, GitHub oder der
  // Hub versagt haben – sie hat den Fall abgefangen und sagt es. Aufgezeichnet
  // wurde es trotzdem, samt großem Hinweis und Push an den Admin
  // (Gesamttest 26.09.2026). Echte Fehler der App kommen als 500.
  if (code === 502 && anfang.startsWith("{")) return;
  const melden = () => reportError(
    tr("{code} bei {weg}", { code, weg: art + " /api" + path }),
    (text ? text + "\n\n" : "")
    + (anfang ? tr("Antwort begann mit:") + " " + anfang
       : tr("Die Antwort war leer.")),
    "api " + code);
  if (![502, 503, 504].includes(code) || !anfang.startsWith("<")) {
    melden();
    return;
  }
  // **Ein Zwischenserver-Fehler während eines Neustarts ist kein Fehler.**
  // Beim Ausrollen ist der Behälter ein paar Sekunden weg, Cloudflared
  // antwortet mit seiner eigenen HTML-Seite – und die Hintergrundabfragen
  // (Tauschbörse jede Minute, Update-Wache) laufen genau hinein. Am
  // 24.09.2026 kam so ein „502 bei POST /api/hub/trades/sync" als Bericht
  // an; das Tunnelprotokoll zeigte 17 Sekunden Neustart und mittendrin
  // genau diese eine Anfrage.
  //
  // Nicht verschwiegen wird er deshalb aber: Ein echter Tunnelausfall bei
  // laufendem Server soll auffallen. Also kurz warten und nachfragen, seit
  // wann der Server läuft (`/api/laufzeit` braucht keine Anmeldung). Ist er
  // um den Fehler herum frisch gestartet, war es der Neustart.
  //
  // **Mehrmals nachfragen, nicht einmal.** Bis 2.90.4 kam nach 20 Sekunden
  // genau eine Nachfrage – am 25.09.2026 stand der neue Behälter da noch
  // auf „Created“, die Nachfrage lief ins Leere, und ein Neustart ging als
  // Fehler raus. Jetzt wird gewartet, bis der Server antwortet: frisch
  // gestartet → kein Fehler; läuft er schon lange → melden; nach gut zwei
  // Minuten immer noch weg → ein echter Ausfall, melden.
  const zeitpunkt = Date.now();
  const nachsehen = async (versuch) => {
    try {
      const r = await fetch("/api/laufzeit", { cache: "no-store" });
      const lz = await r.json();
      if (lz && lz.started_at) {
        if (lz.started_at * 1000 >= zeitpunkt - NEUSTART_SPIELRAUM_MS) return;
        melden();                // läuft schon lange – der Fehler war echt
        return;
      }
    } catch (_) { /* noch weg – weiter warten */ }
    if (versuch < NEUSTART_VERSUCHE) {
      setTimeout(() => nachsehen(versuch + 1), NEUSTART_PRUEFEN_MS);
    } else {
      melden();
    }
  };
  setTimeout(() => nachsehen(1), NEUSTART_PRUEFEN_MS);
}
/* Wie oft und in welchem Abstand nach einem Zwischenserver-Fehler
   nachgefragt wird (6 × 20 s = zwei Minuten), und wie weit ein Neustart
   davor liegen darf – ein Update dauert rund eine Minute (Bauen, dann der
   Neustart), die Uhren von Gerät und Server gehen nicht auf die Sekunde
   gleich. */
const NEUSTART_PRUEFEN_MS = 20000;
const NEUSTART_VERSUCHE = 6;
const NEUSTART_SPIELRAUM_MS = 180000;

/* ---------------------------------------------------------------- UI-Helfer */
let toastTimer;
/* So lange bleibt ein angekommener Einkaufsartikel grün markiert stehen,
   bevor die Liste aufräumt – lang genug zum Sehen, kurz genug, um beim
   Abhaken mehrerer Artikel nicht zu bremsen. */
const ANGEKOMMEN_MS = 1400;

function toast(msg) {
  const el = $("toast");
  // Hier zentral übersetzen: Die rund 200 Aufrufstellen übergeben den
  // deutschen Satz – und der ist ja der Schlüssel. Meldungen, in die Zahlen
  // eingesetzt werden, rufen tr() selbst auf und kommen fertig hier an.
  el.textContent = tr(msg);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/* Der Platzhalter – die vier Steine des Ladezeichens als stehendes Bild.

   **Vorher war es die alte Handschrift:** ein flächiger gelber Stein mit
   3 px schwarzer Kontur. Die App zeichnet Steine längst anders – weiche
   Ecken, keine Kontur, eine dunklere Unterkante als Tiefe (siehe
   `.spinner-welle i` und `.logo-studs i`). Dieselben vier Farben in
   derselben Reihenfolge wie dort: Gelb, Rot, Blau, Grün.

   **Die Farben stehen fest im Bild**, nicht als CSS-Variablen: Eine
   `data:`-Adresse kennt die Seite nicht, aus der sie stammt. Das gilt auch
   für den alten Platzhalter und für die weiße Fläche hinter den Bildern –
   und es stört nicht, weil beide auf ebendieser weißen Fläche liegen.

   Er erscheint an zwei Stellen: solange ein Bild lädt, und dauerhaft dort,
   wo es keines gibt (eigene Figuren ohne Foto). */
const IMG_PLACEHOLDER = "data:image/svg+xml;utf8," + encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 72 72">
     <rect x="9"  y="29" width="24" height="11" rx="4" fill="#FFCF00"/>
     <rect x="9"  y="36" width="24" height="4"  rx="2" fill="#E0B400"/>
     <rect x="39" y="29" width="24" height="11" rx="4" fill="#D01012"/>
     <rect x="39" y="36" width="24" height="4"  rx="2" fill="#A50D0F"/>
     <rect x="9"  y="44" width="24" height="11" rx="4" fill="#0057A6"/>
     <rect x="9"  y="51" width="24" height="4"  rx="2" fill="#003F7A"/>
     <rect x="39" y="44" width="24" height="11" rx="4" fill="#00963E"/>
     <rect x="39" y="51" width="24" height="4"  rx="2" fill="#00702E"/>
   </svg>`);

/* Woher ein Bild kommt.

   Fremde Adressen laufen über die eigene Instanz: Die holt das Bild einmal,
   legt es ab und liefert es fortan selbst. Der Browser fragt damit nie bei
   BrickLink, Rebrickable oder Brickognize an – die erfahren also nicht, wer
   hier gerade welche Figur ansieht. Eigene Uploads und Daten-URLs bleiben,
   wie sie sind. Klappt der Abruf nicht, antwortet die Instanz mit 404, und
   der Platzhalter springt ein. */
/* Die Kante, in der Karten-Daumennägel geholt werden. Angezeigt werden sie
   mit 72 px, auf einem Retina-Schirm also mit 144 – 160 ist knapp darüber.

   **Warum das wichtig ist:** Der Browser entpackt jedes Bild in voller
   Größe, egal wie klein es dargestellt wird. Bei 400 px sind das 0,6 MB je
   Bild, und zwar außerhalb des JS-Speichers, wo keine Messung hinschaut.
   Eine Sammlungsansicht mit 130 Karten hielt so rund 80 MB entpackte
   Bilder, ohne dass die Kurve etwas anzeigte. Mit 160 px sind es 13. */
const DAUMEN_KANTE = 160;
/* **Der Kartenhintergrund nimmt denselben Daumennagel.** Er lag bis
   2.56.1 in voller Größe vor – obwohl er mit `blur(20px)` hinter der Karte
   liegt und niemand ein Bildpunkt davon erkennt.
   
   Damit lud jede Karte dasselbe Motiv **zweimal**: den Daumennagel als
   `<img>` und die volle Fassung als CSS-Hintergrund. Auf einer Instanz standen
   724 Bilder im Dokument – und die Messung sah nur die Hälfte, denn sie
   zählt `<img>`-Elemente; CSS-Hintergründe sind darin unsichtbar
   (29.08.2026, im Betrieb bemerkt).
   
   Gleiche Adresse heißt jetzt: **eine** entpackte Bitmap für beides. Der
   Browser hält sie einmal und benutzt sie zweimal. */

function imgSrc(url, klein = false) {
  if (!url) return IMG_PLACEHOLDER;
  if (/^(https?:)?\/\//.test(url)) {
    return esc("/catalog?u=" + encodeURIComponent(url)
      + (klein ? "&s=" + DAUMEN_KANTE : ""));
  }
  return esc(url);
}

/* Die volle Fassung zu einer Daumennagel-Adresse – für die Großansicht. */
/* Brickmerges Setbildordner – der einzige Ort, aus dem der Browser selbst
   Bilder lädt, statt über den eigenen Server (siehe setbilderEinsetzen). */
const BRICKMERGE_BILDER = "https://www.brickmerge.de/img/sets/l/";

function imgGross(adresse) {
  return String(adresse || "").replace(/&s=\d+$/, "");
}

/* Die vier Steine aus dem Logo, die nacheinander hüpfen – derselbe Takt
   wie der Startbildschirm, in dem sie von oben hereinfallen.

   **Auch beim Herunterziehen zum Aktualisieren.** Dort saß zunächst
   weiter der drehende Stein, weil eine Reihe aus vier Steinen nicht in
   den runden Knopf passte – aus dem Knopf ist deshalb eine Pille
   geworden, und `klein` schrumpft die Steine auf Knopfgröße. Der Takt
   der Geste bleibt: Beim Ziehen stehen sie still, gehüpft wird erst,
   wenn das Neuladen losgeht. */
function brickWelle(label, klein = false) {
  return `<span class="spinner-welle${klein ? " klein" : ""}"`
    + ` role="status" aria-label="${esc(label)}">`
    + "<i></i><i></i><i></i><i></i></span>";
}

/* Ganzer Lade-Block: Steine plus Text, wie in der Sammlung. */
function brickLoading(text) {
  return `<div class="list-loading">${brickWelle(text)}`
    + `<span>${esc(text)}</span></div>`;
}

/* Für <img>: lädt die Quelle nicht (404, offline), zeigt den Platzhalter
   statt eines kaputten Bildsymbols. */
/* Bild kaputt oder blockiert? Dann den Platzhalter zeigen.

   Früher stand dafür ein `onerror="…"` im Markup. Das war ein Fehler: Die
   Sicherheits-Regeln der App verbieten Skript in Attributen (`script-src
   'self'`), der Browser führte es also nie aus – ein fehlgeschlagenes Bild
   blieb als zerbrochenes Symbol stehen. Ein einziger Lauscher am Dokument
   erledigt es für *alle* Bilder: `error` steigt zwar nicht auf, lässt sich
   aber auf dem Weg nach unten abfangen. */
document.addEventListener("error", (ev) => {
  const el = ev.target;
  if (el && el.tagName === "IMG" && el.getAttribute("src") !== IMG_PLACEHOLDER) {
    el.src = IMG_PLACEHOLDER;
  }
}, true);

/* Geldbeträge in der eingestellten Währung. BrickLink liefert die Preise
   bereits umgerechnet, hier wird also nur noch geschrieben – kein eigener
   Kurs, keine zweite Quelle, nichts, was veralten könnte. */
function fmtEur(value) {
  const w = state.currency || "EUR";
  try {
    return Number(value).toLocaleString(dateLocale(),
      { style: "currency", currency: w });
  } catch (_) {
    return Number(value).toFixed(2) + " " + w;
  }
}

/* Nur das Zeichen – für Eingabefelder („Bezahlt €"), wo der Betrag daneben
   steht und nicht mitformatiert wird. */
function curSymbol() {
  const w = state.currency || "EUR";
  try {
    const s = (0).toLocaleString(dateLocale(), { style: "currency",
      currency: w, minimumFractionDigits: 0, maximumFractionDigits: 0 });
    return s.replace(/[0-9\s\u00a0.,]/g, "") || w;
  } catch (_) { return w; }
}

/* Währung merken und alles nachziehen, was schon gezeichnet ist. */
function setCurrency(w) {
  const neu = w || "EUR";
  const anders = neu !== state.currency;
  state.currency = neu;
  localStorage.setItem("bf_currency", neu);
  applyCurrency();
  return anders;
}

/* Zeichen überall nachziehen, wo es fest im Dokument steht. Läuft nach dem
   Laden der Einstellungen und nach jedem Wechsel. */
function applyCurrency() {
  const z = curSymbol();
  document.querySelectorAll("[data-cur]").forEach((el) => {
    if (el.firstChild && el.firstChild.nodeType === 3) {
      el.firstChild.nodeValue = el.firstChild.nodeValue.replace(/\S+/, z);
    } else {
      el.textContent = z;
    }
  });
  const paid = document.querySelector('label[for="m-paid"]');
  if (paid) paid.textContent = tr("Bezahlt {cur} (optional)", { cur: z });
}

/* Preisgebiete → Flagge/Name. Stammt ein Ø-Preis nicht aus dem eingestellten
   Gebiet (weil es dort keine Verkäufe gab), zeigt eine Flagge das Gebiet, aus
   dem er wirklich kommt. */
const REGION_FLAG = { "": "🌍", DE: "🇩🇪", AT: "🇦🇹", CH: "🇨🇭", europe: "🇪🇺" };
const REGION_NAME = { "": "weltweit", DE: "Deutschland", AT: "Österreich",
                      CH: "Schweiz", europe: "Europa" };

function scopeFlag(scope) {
  return REGION_FLAG[scope ?? ""] || "🌍";
}

/* Für einen Preis-Datensatz (neu/gebraucht): Flagge als HTML mit Tooltip.

   **Immer, nicht nur beim Ausweichen.** Bis 2.90.11 stand sie nur, wenn der
   Preis aus einem größeren Gebiet kam – dann sah man die EU-Fahne und
   fragte sich, woher die Zeile ohne Fahne stammt (gewünscht am 26.09.2026).
   Jetzt trägt jede Preiszeile im Steckbrief ihr Gebiet; der Hinweis auf
   das Ausweichen steht weiter im Tooltip. Die kurze Kartenzeile bleibt bei
   „nur beim Ausweichen“ (`fallbackFlagText`). */
function scopeFlagHtml(d) {
  if (!d || d.used_scope === undefined) return "";
  const name = tr(REGION_NAME[d.used_scope ?? ""] || "weltweit");
  const titel = d.fell_back
    ? tr("Preis aus {gebiet} – im eingestellten Gebiet gab es nichts",
      { gebiet: name })
    : tr("Preis aus {gebiet}", { gebiet: name });
  // Geschütztes Leerzeichen: Sonst rutscht die Fahne allein in die nächste
  // Zeile, und man weiß nicht mehr, zu welcher Angabe sie gehört.
  return `\u00a0<span class="price-flag" title="${esc(titel)}">`
    + `${scopeFlag(d.used_scope)}</span>`;
}

/* Der Preis-Datensatz, der in der Karte gezeigt wird – spiegelt unitValue():
   der Zustand des Eintrags zuerst, sonst der jeweils andere. */
function shownPriceData(it) {
  let pd = null;
  try { pd = it.price_data ? JSON.parse(it.price_data) : null; } catch (_) { pd = null; }
  if (!pd) return null;
  const hasAvg = (x) => x && x.avg != null;
  const primary = it.condition === "new" ? pd.new : pd.used;
  const other = it.condition === "new" ? pd.used : pd.new;
  return hasAvg(primary) ? primary : (hasAvg(other) ? other : null);
}

/* Nur die Flaggen-Emoji (ohne Tooltip) für die eingeklappte Unterzeile. */
function fallbackFlagText(it) {
  const d = shownPriceData(it);
  return d && d.fell_back ? " " + scopeFlag(d.used_scope) : "";
}

/* Grundangaben (vorhanden / gemerkt / in eigenen Sets) für ALLE sichtbaren
   Treffer holen – das sind reine lokale Abfragen. Die teuren BrickLink-
   Details (Jahr, Preise) bleiben auf die ersten Treffer beschränkt. */
const SUGGEST_INFO_MAX = 60;    // Grenze des Endpoints
// Teure Abrufe – **so viele, wie eine Seite zeigt**. Stand hier eine
// andere Zahl als im Backend (dort waren es 5, hier 8), setzte die
// Oberfläche acht Karten auf „lade …", bekam fünf beantwortet und nahm
// den Hinweis bei den übrigen wortlos wieder weg.
const SUGGEST_DETAIL_MAX = 10;

/* `detailVon` sagt, ab welchem Treffer die **teuren** Abrufe ansetzen.

   Vorher waren es immer die ersten acht. Das reichte, solange die Liste
   bei rund dreißig endete – seit 2.86.3 liefert der eigene Abzug bis zu
   200, und wer blätterte, bekam ab Treffer neun nie wieder ein Jahr oder
   einen Preis zu sehen. Jetzt wandert das Fenster mit der Seite mit. */
async function enrichSuggestions(items, detailVon = 0) {
  const all = items.slice(0, SUGGEST_INFO_MAX).map((i) => ({
    item_id: i.item_id, item_type: i.item_type || "minifig" }));
  if (!all.length) return;
  try {
    const info = await api("/suggest_info",
      { method: "POST", body: { items: all } });
    applySuggestInfo(info, true);   // gespeicherte Jahre/Preise sofort zeigen
  } catch (_) { /* Badges sind nice-to-have */ }

  const detail = all.slice(detailVon, detailVon + SUGGEST_DETAIL_MAX);
  const detailIds = new Set(detail.map((i) => i.item_id));
  const hasBl = detail.some((i) => !/^(fig-|manuell-|custom-)/.test(i.item_id));
  if (state.bricklinkPrices && hasBl) {
    document.querySelectorAll("[data-sug-id]").forEach((card) => {
      const sub = card.querySelector("[data-sug-sub]");
      if (sub && detailIds.has(card.dataset.sugId)
          && !/^(fig-|manuell-|custom-)/.test(card.dataset.sugId)
          && sub.textContent === card.dataset.sugBase) {
        sub.textContent = card.dataset.sugBase + " · lade Jahr & Preise …";
      }
    });
    try {
      const info = await api("/suggest_info?detail=1",
        { method: "POST", body: { items: detail } });
      applySuggestInfo(info, true, detailIds);
      // Angereicherte Details am Item merken, damit das Detail-Popup sie
      // nicht ein zweites Mal von BrickLink holen muss.
      items.forEach((it) => {
        if (info[it.item_id]) (it._infoById ||= {})[it.item_id] = info[it.item_id];
      });
    } catch (_) { /* dito */ }
    // Ladehinweis entfernen, wo nichts kam
    document.querySelectorAll("[data-sug-id]").forEach((card) => {
      const sub = card.querySelector("[data-sug-sub]");
      if (sub && sub.textContent.endsWith("lade Jahr & Preise …")) {
        sub.textContent = card.dataset.sugBase;
      }
    });
  }
}

/* `vorbereiten` ist der Haken für das eigene Scan-Foto: Wer ihn mitgibt,
   bekommt es vor dem Anlegen an den Treffer geheftet. Aus der Katalogsuche
   heraus gibt es keins, dort bleibt der Parameter weg. */
function wireWantButtons(box, items, vorbereiten = null) {
  box.querySelectorAll("[data-want]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const it = items[Number(btn.dataset.want)];
      btn.disabled = true;
      try {
        if (vorbereiten) await vorbereiten(it, Number(btn.dataset.want));
        const res = await api("/wanted", { method: "POST", body: {
          item_id: it.item_id, item_type: it.item_type || "minifig",
          name: it.name, img_url: it.img_url || "",
          bricklink_url: it.bricklink_url || "", year: it.year || 0,
        }});
        if (res.exists) toast("Steht schon auf der Wunschliste ⭐");
        else if (res.owned > 0) toast(tr("Gemerkt ⭐ (hast du schon {n}×)", { n: res.owned }));
        else toast("Auf die Wunschliste gesetzt ⭐");
        // Ein Knopf, der nur ein Zeichen trägt, bekommt keins: „⭐ Gemerkt"
        // sprengte die 46 Pixel. Der gefüllte Stern und die Tönung sagen
        // dasselbe, und der Zuruf hat es ohnehin schon gesagt.
        if (btn.classList.contains("zeichen")) {
          btn.textContent = "\u2605";
          btn.classList.add("an");
          btn.title = tr("Gemerkt");
          btn.setAttribute("aria-label", tr("Gemerkt"));
        } else {
          btn.textContent = tr("⭐ Gemerkt");
        }
      } catch (e) {
        toast(e.message);
      } finally {
        btn.disabled = false;
      }
    });
  });
}

async function loadWanted() {
  try {
    const data = await api("/wanted");
    $("stat-wanted").textContent = data.stats.count;
    $("stat-wanted-cost").textContent = data.stats.est_cost
      ? fmtEur(data.stats.est_cost) : "–";
    $("stat-wanted-cost-new").textContent = data.stats.est_cost_new
      ? fmtEur(data.stats.est_cost_new) : "–";
    renderWanted(data.items);
  } catch (e) { toast(e.message); }
}

function renderWanted(items) {
  const list = $("wanted-list");
  $("wanted-empty").hidden = items.length > 0;
  list.innerHTML = items.map((it) => {
    const prices = [
      it.price_new ? tr("Ø neu") + " " + fmtEur(it.price_new) : "",
      it.price_used ? tr("Ø gebr.") + " " + fmtEur(it.price_used) : "",
    ].filter(Boolean).join(" · ");
    const needsBlNo = /^(fig-|manuell-|custom-)/.test(it.item_id);
    return `
    <div class="card" data-wid="${it.id}">
      <div class="card-head">
        <img class="card-img" src="${imgSrc(it.img_url, true)}" data-gid="${esc(it.item_id)}" data-gtype="${esc(it.item_type || "minifig")}" alt="" loading="lazy">
        <div class="card-title tappbar" data-info="${esc(it.item_type || "minifig")}|${esc(it.item_id)}" data-info-name="${esc(it.name)}" data-info-img="${esc(it.img_url || "")}">
          <strong>${esc(nameAnzeige(it))}</strong>
          <div class="sub">${esc(nrZeigen(it.item_id))}${it.year > 0 ? " · " + it.year : ""}${prices ? " · " + prices : ""}</div>
          ${it.owned > 0 ? `<span class="badge badge-owned">${esc(tr("✔ {n}× in deiner Sammlung", { n: it.owned }))}</span>` : ""}
          ${it.on_lists && it.on_lists.length ? `<span class="badge badge-list" title="${esc(tr("Schon eingeplant – nicht doppelt kaufen"))}">🛒 ${it.on_lists_qty > 1 ? it.on_lists_qty + "× " : ""}${esc(tr("auf Einkaufsliste"))}: ${esc(it.on_lists.join(", "))}</span>` : ""}
          ${it.in_sets && !it.owned ? `<div class="sub in-sets"><span class="in-sets-label">${esc(tr("🧩 fehlt zu deinem Set:"))}</span>${inSetLinks(it.in_sets)}</div>` : ""}
          ${it.im_bau ? `<span class="badge badge-bau" data-bau-badge>${esc(imBauText(it.im_bau))}</span>` : ""}
        </div>
      </div>
      ${needsBlNo && state.bricklinkLookup ? `
      <div class="detail-row">
        <input data-wfix-no placeholder="BrickLink-Nr. für Preise, z. B. sw0815" class="fix-input" autocapitalize="none">
        <button class="mini-btn add" data-wfix-btn>Setzen</button>
        ${it.img_url ? `<button class="mini-btn" data-wfix-auto>🔍 Auto</button>` : ""}
      </div>` : ""}
      <!-- Wie die Trefferkarte im Scan: eine Hauptsache, Löschen als rotes
           Zeichen (es fragt nach), die Wege nach draußen als Verweise. Vorher
           vier gleich große Knöpfe im Raster. -->
      <div class="card-actions scan-tasten">
        <button class="mini-btn add" data-buy>${esc(tr("✔ Gekauft!"))}</button>
        ${(it.item_type || "minifig") === "minifig" && !needsBlNo
          ? `<button class="mini-btn" data-bau>${esc(tr("🧩 Teil für Teil"))}</button>` : ""}
        <button class="mini-btn zeichen loesch" data-del
          title="${esc(tr("Löschen"))}" aria-label="${esc(tr("Löschen"))}">🗑</button>
      </div>
      <div class="set-figs" data-bau-out hidden></div>
      ${priceGuideUrl(it) || it.bricklink_url ? `<div class="karte-weiter">
        ${priceGuideUrl(it) ? `<a href="${esc(priceGuideUrl(it))}" target="_blank" rel="noopener">${esc(tr("Preisverlauf"))} ↗</a>` : ""}
        ${it.bricklink_url ? `<a href="${esc(it.bricklink_url)}" target="_blank" rel="noopener">${esc(tr("Bei BrickLink ansehen"))} ↗</a>` : ""}
      </div>` : ""}
    </div>`;
  }).join("");

  angeboteEintragen(list);

  list.querySelectorAll(".card").forEach((card) => {
    const wid = Number(card.dataset.wid);
    const item = items.find((i) => i.id === wid);

    card.querySelectorAll("[data-jump-set]").forEach((b) => {
      b.addEventListener("click", (ev) => {
        ev.stopPropagation();
        jumpToSet(b.dataset.jumpSet);
      });
    });
    const moreBtn = card.querySelector("[data-more-sets]");
    if (moreBtn) {
      moreBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const span = card.querySelector(".more-sets");
        span.hidden = !span.hidden;
        moreBtn.textContent = span.hidden
          ? `+${span.querySelectorAll(".set-link").length} weitere ▾`
          : "weniger ▴";
      });
    }

    const wfixBtn = card.querySelector("[data-wfix-btn]");
    if (wfixBtn) {
      wfixBtn.addEventListener("click", async () => {
        const no = card.querySelector("[data-wfix-no]").value.trim();
        if (!no) return;
        wfixBtn.disabled = true;
        try {
          const found = await api(`/lookup/${item.item_type}/${encodeURIComponent(no)}`);
          await api("/wanted/" + wid, { method: "PATCH", body: {
            item_id: found.item_id, name: found.name,
            img_url: found.img_url, bricklink_url: found.bricklink_url,
            year: found.year || 0,
          }});
          toast(tr("{id} gesetzt – hole Preise …", { id: nrZeigen(found.item_id) }));
          await api(`/wanted/${wid}/refresh_prices`, { method: "POST" })
            .catch(() => {});
          loadWanted();
        } catch (e) {
          toast(e.message);
        } finally {
          wfixBtn.disabled = false;
        }
      });
    }
    const wfixAuto = card.querySelector("[data-wfix-auto]");
    if (wfixAuto) {
      wfixAuto.addEventListener("click", async () => {
        wfixAuto.disabled = true;
        wfixAuto.textContent = tr("Suche …");
        try {
          const data = await api("/resolve", { method: "POST",
            body: { img_url: item.img_url } });
          const filtered = (data.items || [])
            .filter((c) => !c.item_type || c.item_type === item.item_type);
          const best = filtered[0] || (data.items || [])[0];
          if (!best) {
            toast("Keine BrickLink-Nummer gefunden – bitte manuell eintragen");
            return;
          }
          await api("/wanted/" + wid, { method: "PATCH", body: {
            item_id: best.item_id, name: best.name,
            img_url: best.img_url || item.img_url,
            bricklink_url: best.bricklink_url || "",
          }});
          toast(tr("Gefunden: {name} ({id}, {score} % sicher) – hole Preise …",
      { name: best.name, id: best.item_id, score: best.score }));
          await api(`/wanted/${wid}/refresh_prices`, { method: "POST" })
            .catch(() => {});
          loadWanted();
        } catch (e) {
          toast(e.message);
        } finally {
          wfixAuto.disabled = false;
          wfixAuto.textContent = tr("🔍 Auto");
        }
      });
    }

    const bauBtn = card.querySelector("[data-bau]");
    if (bauBtn) bauBtn.addEventListener("click", () => teilFuerTeil(card, item, bauBtn));

    card.querySelector("[data-buy]").addEventListener("click", () => {
      const actions = card.querySelector(".card-actions");
      const dealer = state.user && state.user.is_dealer;
      // Dieselbe Zeile wie der Zustands-Schritt im Scan:
      // [Preis €] [Gebraucht] [Neu] [✕] – ein Tipp auf den Zustand übernimmt.
      // „leer = BrickLink-Ø" steht als Erklärung am Feld statt als eigene Zeile.
      actions.className = "zust-reihe";
      actions.innerHTML = `
        ${dealer ? `<input data-buy-paid class="paid-input" inputmode="decimal"
          placeholder="${esc(tr("Preis {cur}", { cur: curSymbol() }))}"
          title="${esc(tr("leer = BrickLink-Ø"))}"
          aria-label="${esc(tr("Preis {cur} – leer = BrickLink-Ø", { cur: curSymbol() }))}">` : ""}
        <button class="mini-btn add" data-buy-cond="used"
          title="${esc(tr("Als gebraucht aufnehmen"))}">${esc(tr("Gebraucht"))}</button>
        <button class="mini-btn add" data-buy-cond="new"
          title="${esc(tr("Als neu aufnehmen"))}">${esc(tr("Neu"))}</button>
        <button class="mini-btn zust-abbruch" data-buy-cancel
          title="${esc(tr("Abbrechen"))}" aria-label="${esc(tr("Abbrechen"))}">✕</button>`;
      actions.querySelectorAll("[data-buy-cond]").forEach((b) => {
        b.addEventListener("click", async () => {
          const paidEl = actions.querySelector("[data-buy-paid]");
          let paid = null;
          if (paidEl && paidEl.value.trim() !== "") {
            paid = Number(paidEl.value.trim().replace(",", "."));
            if (!isFinite(paid) || paid < 0) {
              toast("Bitte einen gültigen Preis eingeben");
              return;
            }
          }
          b.disabled = true;
          try {
            const res = await api(`/wanted/${wid}/acquire`, { method: "POST",
              body: { condition: b.dataset.buyCond, paid_price: paid } });
            toast(res.merged
              ? "In der Sammlung: Anzahl erhöht ✔"
              : tr("In die Sammlung übernommen ✔ ({zustand})",
                  { zustand: b.dataset.buyCond === "new" ? tr("Neu") : tr("Gebraucht") }));
            await askSetFigures(item, b.dataset.buyCond);
            loadWanted();
          } catch (e) {
            toast(e.message);
            b.disabled = false;
          }
        });
      });
      actions.querySelector("[data-buy-cancel]").addEventListener("click",
        () => renderWanted(items));
    });
    card.querySelector("[data-del]").addEventListener("click", async () => {
      if (!(await frage(tr("„{name}“ von der Wunschliste löschen?", { name: item.name }), { gefahr: true }))) return;
      try {
        await api("/wanted/" + wid, { method: "DELETE" });
        loadWanted();
      } catch (e) { toast(e.message); }
    });
  });
}

/* `geprueft` nennt die Nummern, für die der **teure** Abruf wirklich
   gelaufen ist. Nur bei denen heißt „kein Preis" auch „es gibt keinen" –
   bei allen anderen heißt es bloß „noch nicht gefragt", und das darf man
   nicht als Auskunft hinstellen. */
function applySuggestInfo(info, withDetail, geprueft) {
  document.querySelectorAll("[data-sug-id]").forEach((card) => {
    const d = info[card.dataset.sugId];
    if (!d) return;
    if (d.wanted && livescanTonFaellig && card.closest("#scan-results")) {
      livescanTonFaellig = false;
      livescanTon();
    }
    const ownedEl = card.querySelector("[data-owned]");
    const hasSets = d.in_sets || (d.all_sets && d.all_sets.length);
    if (hasSets) {
      const sub = card.querySelector("[data-sug-sub]");
      let el = card.querySelector(".in-sets");
      if (sub && !el) {
        el = document.createElement("div");
        el.className = "sub in-sets";
        sub.insertAdjacentElement("afterend", el);
      }
      if (el) {
        const links = [];
        const seen = new Set();
        if (d.in_sets) {
          parseSetRefs(d.in_sets).forEach(({ no, qty, name }) => {
            seen.add(no);
            links.push(`<button class="set-link owned" data-jump-set="${esc(no)}">`
              + `✔ ${esc(name)} (${esc(nrZeigen(no))}${qty > 1 ? `, ${qty}×` : ""})</button>`);
          });
        }
        (d.all_sets || []).forEach((s) => {
          if (seen.has(s.no)) return;
          seen.add(s.no);
          links.push(`<a class="set-link ext" href="https://www.bricklink.com/v2/catalog/catalogitem.page?S=${encodeURIComponent(s.no)}" target="_blank" rel="noopener">`
            + `${esc(s.name)} (${esc(nrZeigen(s.no))}${s.qty > 1 ? `, ${s.qty}×` : ""})</a>`);
        });
        // Gehört zu einem eigenen Set und fehlt noch? Dann deutlich sagen.
        const missingForOwn = d.in_sets && !(d.owned > 0);
        el.classList.toggle("missing", !!missingForOwn);
        let html = (missingForOwn ? tr("🧩 fehlt zu deinem Set:") + " "
          : tr("📦 in Sets:") + " ")
          + links[0];
        if (links.length > 1) {
          html += `<span class="more-sets" hidden> · ${links.slice(1).join(" · ")}</span> `
            + `<button class="set-link more-toggle" data-more-sets>+${links.length - 1} weitere ▾</button>`;
        }
        el.innerHTML = html;
        el.querySelectorAll("[data-jump-set]").forEach((b) => {
          b.addEventListener("click", (ev) => {
            ev.stopPropagation();
            jumpToSet(b.dataset.jumpSet);
          });
        });
        const mb = el.querySelector("[data-more-sets]");
        if (mb) {
          mb.addEventListener("click", (ev) => {
            ev.stopPropagation();
            const span = el.querySelector(".more-sets");
            span.hidden = !span.hidden;
            mb.textContent = span.hidden
              ? `+${span.querySelectorAll(".set-link").length} weitere ▾`
              : "weniger ▴";
          });
        }
      }
    }
    if (ownedEl && d.owned > 0) {
      ownedEl.textContent = tr("✔ {n}× in deiner Sammlung", { n: d.owned });
      ownedEl.hidden = false;
    } else if (ownedEl && d.wanted) {
      ownedEl.textContent = tr("⭐ auf deiner Wunschliste");
      ownedEl.classList.remove("badge-owned");
      ownedEl.classList.add("badge-wanted");
      ownedEl.hidden = false;
    }
    // Steht der Artikel schon auf der Wunschliste, ist der Stern von
    // vornherein gefüllt – wie in der Katalogliste. Vorher sah man das erst
    // nach dem Tippen, und dann nur als Zuruf „Steht schon drauf".
    const stern = card.querySelector(".zeichen[data-want]");
    if (stern && d.wanted) {
      stern.textContent = "\u2605";
      stern.classList.add("an");
      stern.title = tr("Gemerkt");
      stern.setAttribute("aria-label", tr("Gemerkt"));
    }
    // „Nur Foto dazu" hängt ein Foto an einen Artikel, den es schon gibt.
    // Ohne Artikel gibt es nichts, woran es hängen könnte – der Knopf bleibt
    // dann weg. Die Wunschliste zählt hier bewusst nicht: Was man sich
    // wünscht, hat man gerade nicht.
    const vorhanden = d.owned > 0 || (d.on_lists && d.on_lists.length > 0);
    const fotoBtn = card.querySelector("[data-foto]");
    if (fotoBtn && vorhanden) fotoBtn.hidden = false;

    if (d.on_lists && d.on_lists.length) {
      const card2 = ownedEl ? ownedEl.closest(".card") : null;
      if (card2 && !card2.querySelector(".badge-list")) {
        const lb = document.createElement("span");
        lb.className = "badge badge-list";
        lb.textContent = d.on_lists.length === 1
          ? `🛒 auf »${d.on_lists[0]}«`
          : `🛒 auf ${d.on_lists.length} Einkaufslisten`;
        if (ownedEl && !ownedEl.hidden) ownedEl.after(lb);
        else if (ownedEl) ownedEl.parentElement.appendChild(lb);
      }
    }
    if (withDetail) {
      const sub = card.querySelector("[data-sug-sub]");
      const parts = [];
      // Das Jahr steht schon da, wenn der eigene Katalog es mitgab – er
      // liefert es als `sub`, und das ist Teil von `sugBase`. Vorher hieß es
      // dann „sw0815 · 2017 · 2017 · Ø neu …" (gemeldet am 25.09.2026).
      const schonDa = (card.dataset.sugBase || "").split(" · ");
      if (d.year > 0 && !schonDa.includes(String(d.year))) {
        parts.push(String(d.year));
      }
      if (d.new != null) parts.push(tr("Ø neu") + " " + fmtEur(d.new));
      if (d.used != null) parts.push(tr("Ø gebr.") + " " + fmtEur(d.used));
      // **Leer ist nicht kaputt.** Manche BrickLink-Einträge haben keinen
      // einzigen Verkauf im Preisfenster – `cas123` etwa, eine
      // Castle-Figur von 1987. Dann stand dort bisher gar nichts, und die
      // Karte sah neben ihren Nachbarn aus, als fehle etwas. Gesagt wird
      // es nur, wo tatsächlich nachgefragt wurde.
      if (geprueft && geprueft.has(card.dataset.sugId)
          && d.new == null && d.used == null) {
        // Mit dem Preisdienst fragt die Instanz BrickLink gar nicht – dann
        // fehlt der Preis im Hub, nicht bei BrickLink (10.10.2026).
        parts.push(keinPreisSatz(false));
      }
      if (sub && parts.length) {
        sub.textContent = card.dataset.sugBase + " · " + parts.join(" · ");
      }
    }
  });
}

/* Was dasteht, wenn eine Figur keinen Preis hat – je nach Preisquelle.
   Mit dem Preisdienst fragt die Instanz BrickLink gar nicht; dann fehlt
   der Preis im Hub, nicht bei BrickLink (10.10.2026). **Die einzige Stelle
   mit diesen Sätzen** – ein Test hält das fest, damit nicht wieder eine
   Ansicht den BrickLink-Satz fest verdrahtet. */
/* „Preis bei BrickLink ansehen“ – steht überall, wo kein frischer Preis da
   ist (3.9.17). Ohne eigenen Schlüssel gibt es nur Star Wars und Herr der
   Ringe; die Stelle soll trotzdem nicht leer bleiben. */
function preisBeiBrickLink(it) {
  const url = priceGuideUrl(it);
  return url ? `<a class="price-note" href="${esc(url)}" target="_blank"
    rel="noopener">${esc(tr("Preis bei BrickLink ansehen"))} ↗</a>` : "";
}

function keinPreisSatz(satzanfang) {
  const hub = state.preisquelle === "hub";
  if (satzanfang) {
    return hub ? tr("Noch kein Preis im Preisdienst.")
               : tr("Keine Preisdaten bei BrickLink.");
  }
  return hub ? tr("noch kein Preis im Preisdienst")
             : tr("keine Preisdaten bei BrickLink");
}

/* Anzeigename: bei Sets der deutsche Name, wenn es einen gibt und die
   Oberfläche deutsch ist. Nur fürs Auge – gespeichert bleibt `name`. */
function nameAnzeige(it) {
  if (!it) return "";
  return (state.lang !== "en" && it.name_de) || it.name;
}

let gallery = { urls: [], idx: 0 };

/* Vergleichsschlüssel: dieselbe BrickLink-Figur (egal welcher Endpunkt/
   Auflösung) gilt als gleiches Bild; sonst nur Protokoll unabhängig. */
function imgKey(u) {
  let roh = (u || "").trim();
  // **Die weitergereichte Adresse ist dasselbe Bild.** Kartenbilder laufen
  // über `/catalog?u=…&s=…`, die Liste aus dem Backend nennt die Quelle
  // direkt. Ungeprüft galten sie als zwei Quellen, und die Galerie zeigte
  // dasselbe Motiv zweimal – „1/2" mit identischem Bild (29.08.2026).
  const durchgereicht = roh.match(/[?&]u=([^&]+)/);
  if (durchgereicht && /\/catalog\?/.test(roh)) {
    try { roh = decodeURIComponent(durchgereicht[1]); } catch (_) { /* egal */ }
  }
  const k = roh.toLowerCase()
    .replace(/^https?:\/\//, "").replace(/^\/\//, "");
  const m = k.match(/^img\.bricklink\.com\/.*\/([^/]+?)(?:\.t\d+)?\.(?:png|jpe?g|gif)$/);
  return m ? "bl:" + m[1] : k;
}

// `dazu`: weitere Bilder, die mit in die Galerie gehören (Brickmerges
// Setbilder, siehe `setbilderEinsetzen`) – zum Wischen, ohne Umweg.
function openGallery(startUrl, gid, gtype, dazu = []) {
  // `ersatz` ist die Adresse, die an der Karte steht. Sie fliegt aus der
  // Galerie, sobald der Server etwas liefert – sonst stünde dasselbe Motiv
  // zweimal drin. Aufgehoben wird sie trotzdem: Lädt das Katalogbild
  // nicht, ist sie das Einzige, was noch bleibt.
  const mitDazu = (liste) => {
    const gesehen = new Set(liste.map(imgKey));
    dazu.forEach((u) => {
      if (u && !gesehen.has(imgKey(u))) { gesehen.add(imgKey(u)); liste.push(u); }
    });
    return liste;
  };
  const startIdx = (liste) =>
    Math.max(0, liste.findIndex((u) => imgKey(u) === imgKey(startUrl || "")));
  gallery = { urls: mitDazu(startUrl ? [startUrl] : []), idx: 0, eigene: {},
              ersatz: startUrl || "" };
  gallery.idx = startIdx(gallery.urls);
  renderGallery();
  $("lightbox").hidden = false;
  if (gid && !gid.startsWith("manuell-")) {
    api(`/images/${encodeURIComponent(gtype || "minifig")}/${encodeURIComponent(gid)}`)
      .then((d) => {
        // Welches Bild ist ein eigenes? Danach richtet sich der Löschknopf.
        gallery.eigene = {};
        (d.own || []).forEach((f) => { gallery.eigene[f.url] = f.id; });
        // **Die Liste vom Server ist vollständig – das Startbild fliegt
        // raus, sobald sie etwas enthält.**
        //
        // Sie prüft das Katalogbild auf Existenz und hängt eigene Fotos
        // selbst an; mehr gibt es nicht. Das Startbild ist die gespeicherte
        // Adresse der Karte, und die stammt bei gescannten Figuren vom
        // Erkenner: ein kleines Vorschaubild von einer ganz anderen
        // Adresse. Über den Schlüssel fiel es deshalb nicht mit dem
        // Katalogbild zusammen, und die Galerie zeigte zweimal dieselbe
        // Figur – das zweite Bild besser als das erste.
        //
        // Gemessen an einer Sammlung im Betrieb (29.08.2026): 379 von 910 Einträgen
        // betroffen, 368 davon Vorschaubilder von Brickognize.
        //
        // Bleibt die Liste leer – eigene Figuren, oder BrickLink hat kein
        // Bild –, bleibt das Startbild das einzige, was es gibt.
        const seen = new Set();
        const urls = [];
        (d.images || []).forEach((u) => {
          const k = imgKey(u);
          if (u && !seen.has(k)) { seen.add(k); urls.push(u); }
        });
        if (startUrl && !urls.length) urls.push(startUrl);
        mitDazu(urls);
        if (urls.length) {
          // Steht man schon auf einem anderen Bild, bleibt es dabei.
          const jetzt = gallery.urls[gallery.idx];
          gallery.urls = urls;
          const da = urls.findIndex((u) => imgKey(u) === imgKey(jetzt || ""));
          gallery.idx = da >= 0 ? da : Math.min(gallery.idx, urls.length - 1);
          renderGallery();
        }
      })
      .catch(() => {});
  }
}

function renderGallery() {
  const aktuell = gallery.urls[gallery.idx] || "";
  $("lightbox-img").src = aktuell;
  // Blättert man in der Großansicht, wandert die Bilderreihe darunter mit.
  document.querySelectorAll(".sb-galerie").forEach((l) => {
    const i = (l._voll || []).indexOf(aktuell);
    if (i >= 0) galerieMarkieren(l, i);
  });
  const many = gallery.urls.length > 1;
  const eigen = gallery.eigene && gallery.eigene[aktuell];
  $("lb-count").textContent = (many
    ? `${gallery.idx + 1} / ${gallery.urls.length}` : "")
    + (eigen ? (many ? " · " : "") + tr("mein Foto") : "");
  $("lb-prev").hidden = !many;
  $("lb-next").hidden = !many;
  // **Nur vom Wischen reden, wenn es etwas zu blättern gibt.** Bei einer
  // einzigen Figur ohne eigene Fotos ist die Galerie ein Bild – und der
  // Hinweis versprach eine Geste, die nichts tut. Mehrere Bilder gibt es
  // in aller Regel erst, wenn man selbst eines dazugehängt hat.
  const hinweis = $("lb-hint");
  if (hinweis) {
    hinweis.textContent = many
      ? tr("Wischen zum Blättern · Tippen zum Schließen")
      : tr("Tippen zum Schließen");
  }
  const weg = $("lb-del");
  if (weg) weg.hidden = !eigen;
}

/* Ein eigenes Foto wieder vom Artikel lösen. Die Datei bleibt liegen – sie
   kann an einem anderen Artikel hängen. */
async function eigenesFotoEntfernen() {
  const url = gallery.urls[gallery.idx];
  const id = gallery.eigene && gallery.eigene[url];
  if (!id) return;
  if (!await appDialog({
    titel: tr("Mein Foto entfernen?"),
    text: tr("Der Artikel behält sein Katalogbild."),
    ok: tr("Entfernen"), gefahr: true,
  })) return;
  try {
    await api(`/item_photos/${id}`, { method: "DELETE" });
    delete gallery.eigene[url];
    gallery.urls.splice(gallery.idx, 1);
    if (!gallery.urls.length) { closeGallery(); }
    else {
      gallery.idx = Math.min(gallery.idx, gallery.urls.length - 1);
      renderGallery();
    }
    toast(tr("Foto entfernt"));
  } catch (e) { toast(e.message); }
}

function stepGallery(delta) {
  const n = gallery.urls.length;
  if (n < 2) return;
  gallery.idx = (gallery.idx + delta + n) % n;
  renderGallery();
}

function closeGallery() {
  $("lightbox").hidden = true;
  neuladenNachholen();
  // **Attribut entfernen, nicht auf "" setzen.** Eine leere Quelle lässt
  // den Browser die Seite selbst laden – und meldet dann einen Fehler.
  $("lightbox-img").removeAttribute("src");
  gallery = { urls: [], idx: 0, eigene: {}, ersatz: "" };
  const weg = $("lb-del");
  if (weg) weg.hidden = true;
}

function priceGuideUrl(it) {
  if (/^(fig-|manuell-|custom-)/.test(it.item_id)) return "";
  const prefix = BL_URL_PREFIX[it.item_type] || "M";
  return `https://www.bricklink.com/v2/catalog/catalogitem.page?${prefix}=${encodeURIComponent(it.item_id)}#T=P`;
}

// Nach dem Hinzufügen eines Sets: enthaltene Figuren mit übernehmen?
// `neue`: Figuren, die zu einem schon erfassten Set erst später bekannt
// wurden (siehe `neueSetFigurenFragen`) – dann nur diese, ohne Abruf.
// `rest`: wie viele Sets danach noch fragen – dann gibt es „Alle
// überspringen“, und die Antwort ist -1.
async function askSetFigures(item, condition, neue = null, rest = 0) {
  if ((item.item_type || "") !== "set") return 0;
  // Eigene und manuelle Sets stehen in keinem Katalog – nicht nachfragen.
  if (/^(custom-|manuell-)/.test(item.item_id || "")) return 0;
  const overlay = $("setfigs-overlay");
  const body = $("setfigs-body");
  if (!overlay || !body) return 0;
  let figs = neue || [];
  if (!neue) {
    try {
      const data = await api(`/set_figs/${encodeURIComponent(item.item_id)}`);
      figs = data.items || [];
    } catch (_) {
      return 0; // Set unbekannt: still überspringen
    }
  }
  if (!figs.length) return 0;
  const cond = condition === "new" ? "new" : "used";
  const frage = neue
    ? `Zu „${esc(item.name)}" aus deiner Sammlung gehört jetzt auch
      <b>${figs.length === 1 ? tr("diese Minifigur") : tr("{n} weitere Minifiguren", { n: figs.length })}</b>.
      ${tr("Hast du sie?")}`
    : `„${esc(item.name)}" enthält
      <b>${figs.length} Minifigur${figs.length === 1 ? "" : "en"}</b>.
      Welche davon sind dabei?`;
  body.innerHTML = `
    <p class="search-hint">${frage}</p>
    <div class="setfigs-cond">
      <label for="setfigs-cond">Zustand der Figuren</label>
      <select id="setfigs-cond">
        <option value="used"${cond === "used" ? " selected" : ""}>Gebraucht</option>
        <option value="new"${cond === "new" ? " selected" : ""}>Neu</option>
      </select>
    </div>
    <button class="mini-btn setfigs-all" id="setfigs-toggle">Alle ab-/anwählen</button>
    <div class="setfigs-list">
      ${figs.map((f, i) => `
        <label class="setfigs-row">
          <input type="checkbox" data-fig="${i}" checked>
          <img class="card-img fig-img" src="${imgSrc(f.img_url, true)}" alt="" loading="lazy">
          <span><strong>${esc(f.name)}</strong><br>
            <span class="sub">${esc(nrZeigen(f.item_id))}${f.qty > 1 ? ` · ${f.qty}× im Set` : ""}</span>
          </span>
        </label>`).join("")}
    </div>
    <div class="btn-grid">
      <button class="btn btn-outline" id="setfigs-none">Keine übernehmen</button>
      <button class="btn btn-primary" id="setfigs-ok">Übernehmen</button>
    </div>
    ${rest > 0 ? `<button class="mini-btn setfigs-rest" id="setfigs-rest">${esc(
      rest === 1 ? tr("Auch das nächste Set überspringen")
        : tr("Auch die übrigen {n} Sets überspringen", { n: rest }))}</button>` : ""}`;
  overlay.hidden = false;

  return new Promise((resolve) => {
    const finish = (n) => { overlay.hidden = true; resolve(n); };
    $("btn-setfigs-close").onclick = () => finish(0);
    $("setfigs-none").onclick = () => finish(0);
    if ($("setfigs-rest")) $("setfigs-rest").onclick = () => finish(-1);
    $("setfigs-toggle").onclick = () => {
      const boxes = [...body.querySelectorAll("[data-fig]")];
      const anyOff = boxes.some((b) => !b.checked);
      boxes.forEach((b) => { b.checked = anyOff; });
    };
    $("setfigs-ok").onclick = async (ev) => {
      const btn = ev.currentTarget;
      const chosen = [...body.querySelectorAll("[data-fig]")]
        .filter((b) => b.checked).map((b) => figs[Number(b.dataset.fig)]);
      if (!chosen.length) return finish(0);
      const c = $("setfigs-cond").value;
      btn.disabled = true;
      btn.textContent = tr("Übernehme …");
      let done = 0;
      for (const f of chosen) {
        try {
          await api("/collection", { method: "POST", body: {
            item_id: f.item_id, item_type: "minifig", name: f.name,
            img_url: f.img_url, bricklink_url: f.bricklink_url,
            condition: c, quantity: f.qty || 1,
            // kam mit dem Set: kein eigener Kaufpreis, keine ⚙️-Schätzung
            paid_price: 0, paid_source: "set",
          }});
          done += 1;
        } catch (_) { /* einzelne Fehler überspringen */ }
      }
      toast(done === 1 ? tr("1 Figur zum Set übernommen 👥")
      : tr("{n} Figuren zum Set übernommen 👥", { n: done }));
      finish(done);
    };
  });
}

// Ein Set, das zum Release gekauft und erfasst wurde, kannte BrickLink oft
// noch ohne Figur (75455-1). Der Nachtlauf ergänzt den Inhalt später; „so
// still bitte nicht“ (10.10.2026) – also hier dieselbe Frage wie beim
// Erfassen, je Set einmal, ob übernommen oder nicht.
async function neueSetFigurenFragen() {
  let sets = [];
  try { sets = (await api("/set_neue_figuren")).sets || []; } catch (_) { return; }
  // Viele auf einmal (eine frische Windows-Installation bis 0.5.4 fragte
  // jedes Polybag einzeln): „Auch die übrigen überspringen“ erledigt den Rest.
  let alle = false;
  for (const [i, s] of sets.entries()) {
    if (!alle && await askSetFigures(s, s.condition, s.figuren, sets.length - i - 1) === -1) alle = true;
    try {
      await api("/set_neue_figuren/erledigt",
        { method: "POST", body: { set_no: s.item_id } });
    } catch (_) { /* dann eben beim nächsten Öffnen */ }
  }
  if (sets.length && typeof loadCollection === "function") loadCollection();
}

// Beim Löschen eines Sets: enthaltene Figuren mit entfernen?
async function askRemoveSetFigures(item) {
  if ((item.item_type || "") !== "set") return 0;
  const overlay = $("setfigs-overlay");
  const body = $("setfigs-body");
  if (!overlay || !body) return 0;
  let figs = [];
  try {
    const data = await api(
      `/set_figs_owned/${encodeURIComponent(item.item_id)}`);
    figs = data.items || [];
  } catch (_) {
    return 0;
  }
  if (!figs.length) return 0;
  body.innerHTML = `
    <p class="search-hint">Zu „${esc(item.name)}" sind
      <b>${figs.length} Figur${figs.length === 1 ? "" : "en"}</b> in deiner
      Sammlung. Sollen sie mit entfernt werden?</p>
    <button class="mini-btn setfigs-all" id="setfigs-toggle">Alle ab-/anwählen</button>
    <div class="setfigs-list">
      ${figs.map((f, i) => `
        <label class="setfigs-row">
          <input type="checkbox" data-fig="${i}" checked>
          <img class="card-img fig-img" src="${imgSrc(f.img_url, true)}" alt="" loading="lazy">
          <span><strong>${esc(f.name)}</strong><br>
            <span class="sub">${esc(nrZeigen(f.item_id))} ·
              ${f.condition === "new" ? tr("Neu") : tr("Gebraucht")} ·
              ${f.remove}× entfernen${f.quantity > f.remove
                ? " " + tr("(von {q}, {rest} bleiben)",
                    { q: f.quantity, rest: f.quantity - f.remove })
                : ""}</span>
          </span>
        </label>`).join("")}
    </div>
    <div class="btn-grid">
      <button class="btn btn-outline" id="setfigs-none">Figuren behalten</button>
      <button class="btn btn-primary" id="setfigs-ok">Mit entfernen</button>
    </div>`;
  overlay.hidden = false;

  return new Promise((resolve) => {
    const finish = (n) => { overlay.hidden = true; resolve(n); };
    $("btn-setfigs-close").onclick = () => finish(0);
    $("setfigs-none").onclick = () => finish(0);
    $("setfigs-toggle").onclick = () => {
      const boxes = [...body.querySelectorAll("[data-fig]")];
      const anyOff = boxes.some((b) => !b.checked);
      boxes.forEach((b) => { b.checked = anyOff; });
    };
    $("setfigs-ok").onclick = async (ev) => {
      const btn = ev.currentTarget;
      const chosen = [...body.querySelectorAll("[data-fig]")]
        .filter((b) => b.checked).map((b) => figs[Number(b.dataset.fig)]);
      if (!chosen.length) return finish(0);
      btn.disabled = true;
      btn.textContent = tr("Entferne …");
      let done = 0;
      for (const f of chosen) {
        const rest = f.quantity - f.remove;
        try {
          if (rest > 0) {
            await api("/collection/" + f.id, { method: "PATCH",
              body: { quantity: rest } });
          } else {
            await api("/collection/" + f.id, { method: "DELETE" });
          }
          done += 1;
        } catch (_) { /* einzelne Fehler überspringen */ }
      }
      toast(done === 1 ? tr("1 Figur mit entfernt 🗑")
      : tr("{n} Figuren mit entfernt 🗑", { n: done }));
      finish(done);
    };
  });
}

async function loadSetFigs(card, item, btn) {
  const out = card.querySelector("[data-figs-out]");
  if (out.dataset.loaded) {
    out.hidden = !out.hidden;
    btn.textContent = out.hidden
      ? "👥 Enthaltene Figuren anzeigen" : "👥 Figuren ausblenden";
    return;
  }
  btn.disabled = true;
  btn.textContent = tr("Lade Figuren …");
  try {
    const data = await api(`/set_figs/${encodeURIComponent(item.item_id)}`);
    const figs = data.items || [];
    out.dataset.loaded = "1";
    if (data.unbekannt) {
      out.innerHTML = `<div class="price-note">${esc(tr("Welche Figuren in diesem Set stecken, ist hier noch nicht gespeichert."))}</div>`;
    } else if (!figs.length) {
      out.innerHTML = `<div class="price-note">${esc(tr("Dieses Set enthält keine Minifiguren."))}</div>`;
    } else {
      out.innerHTML = figs.map((f, i) => `
        <div class="fig-row tappbar" data-fig-row="${i}" data-info="minifig|${esc(f.item_id)}" data-info-name="${esc(f.name)}" data-info-img="${esc(f.img_url || "")}">
          <img class="card-img fig-img" src="${imgSrc(f.img_url, true)}" data-gid="${esc(f.item_id)}" data-gtype="minifig" alt="" loading="lazy">
          <div class="fig-info">
            <strong>${esc(f.name)}</strong>
            <div class="sub">${esc(nrZeigen(f.item_id))}${f.qty > 1 ? ` · ${f.qty}× im Set` : ""}
              ${f.exklusiv ? `<span class="badge badge-exklusiv" title="${esc(tr("Gibt es nur in diesem Set"))}">${esc(tr("Exklusiv"))}</span>` : ""}
              <span class="badge badge-owned" data-fig-badge hidden></span></div>
            <div class="fig-actions" data-fig-actions>
              <button class="mini-btn add" data-fig-add="${i}">${esc(tr("＋ Sammlung"))}</button>
              <button class="mini-btn" data-fig-want="${i}">☆ Merken</button>
            </div>
          </div>
        </div>`).join("");
      wireFigActions(out, figs);
      const own = await markFigOwnership(out, figs);
      const missing = figs.filter((f) => {
        const d = own[f.item_id] || {};
        return !(d.owned > 0) && !d.wanted;
      });
      if (missing.length) {
        const mrow = document.createElement("div");
        mrow.className = "fig-missing-row";
        mrow.innerHTML = `<button class="mini-btn" data-want-missing>${esc(tr("☆ {n} fehlende auf die Wunschliste", { n: missing.length }))}</button>`;
        out.appendChild(mrow);
        mrow.querySelector("[data-want-missing]").addEventListener("click",
          async (ev) => {
            const b = ev.currentTarget;
            b.disabled = true;
            let done = 0;
            for (const f of missing) {
              try {
                await api("/wanted", { method: "POST", body: {
                  item_id: f.item_id, item_type: "minifig", name: f.name,
                  img_url: f.img_url, bricklink_url: f.bricklink_url,
                }});
                done += 1;
              } catch (_) { /* einzelne Fehler überspringen */ }
            }
            toast(tr("{n} Figuren auf die Wunschliste gesetzt ⭐", { n: done }));
            mrow.remove();
            markFigOwnership(out, figs);
          });
      }
    }
    btn.textContent = tr("👥 Figuren ausblenden");
  } catch (e) {
    toast(e.message);
    btn.textContent = tr("👥 Enthaltene Figuren anzeigen");
  } finally {
    btn.disabled = false;
  }
}

/* „Im Bau 2/3" (3.9.0): Wer von einer gewünschten Figur schon Teile hat,
   hakt sie ab. Die Häkchen stehen am Wunsch (`teile_da`) und gehen mit dem
   Abgleich auf die iOS-App. */
function artName(art) {
  return ({ kopf: tr("Kopf"), haare: tr("Haare"), kopfbedeckung: tr("Kopfbedeckung"),
    torso: tr("Oberkörper"), beine: tr("Beine"), hals: tr("Halsteil"),
    zubehoer: tr("Zubehör"), sonst: "" })[art] || "";
}

function imBauText(b) {
  return b.gesamt
    ? tr("🧱 Im Bau {da}/{gesamt}", { da: b.da, gesamt: b.gesamt })
    : tr("🧱 Im Bau");
}

/* BrickLink-Seite eines Teils, die Farbe gleich vorgewählt. */
function teilBricklinkUrl(t) {
  if (!t || !t.item_id) return "";
  const basis = t.bricklink_url
    || "https://www.bricklink.com/v2/catalog/catalogitem.page?P="
       + encodeURIComponent(t.item_id);
  return t.color_id != null && t.color_id !== ""
    ? basis + (basis.includes("?") ? "&" : "?") + "idColor="
      + encodeURIComponent(t.color_id)
    : basis;
}

function bauListeHtml(teile, teileDa, hinweis = "") {
  const da = new Set(teileDa || []);
  return `<div class="price-head"><span>${esc(tr("Welche Teile hast du schon?"))}</span></div>`
    + (hinweis ? `<div class="price-note">${esc(hinweis)}</div>` : "")
      // **Nur das Kästchen hakt ab, das Teil führt zu BrickLink** – mit der
      // Farbe vorgewählt (11.10.2026). Vorher war die ganze Zeile ein
      // <label>, und jeder Tipp auf Bild oder Namen schaltete den Haken um.
      + teile.map((t, i) => {
        const bl = teilBricklinkUrl(t);
        const teil = `<img class="card-img fig-img" src="${imgSrc(t.img_url, true)}" alt="" loading="lazy">
        <div class="fig-info">
          ${artName(t.art) ? `<div class="sub bau-art">${esc(artName(t.art))}</div>` : ""}
          <strong>${esc(t.name || t.item_id)}</strong>
          <div class="sub">${esc(nrZeigen(t.item_id))}${t.color_name ? ` · ${esc(t.color_name)}` : ""}${t.qty > 1 ? ` · ${t.qty}×` : ""}</div>
        </div>`;
        return `
      <div class="fig-row bau-teil${da.has(t.key) ? " bau-da" : ""}">
        <input type="checkbox" data-bau-key="${esc(t.key)}" ${da.has(t.key) ? "checked" : ""}
          aria-label="${esc(tr("{teil} schon da", { teil: t.name || t.item_id }))}">
        ${bl ? `<a class="bau-teil-link" href="${esc(bl)}" target="_blank" rel="noopener"
          title="${esc(tr("Bei BrickLink ansehen"))}">${teil}</a>` : teil}
      </div>`;
      }).join("");
}

/* „Teil für Teil" auch in Suche und Steckbrief (3.9.14). Bis dahin ging das
   Puzzle nur über die Wunschliste: Figur suchen, merken, zur Wunschliste,
   aufklappen. 11.10.2026: „können wir das nicht auch in der Suche
   unterbringen … wandert es automatisch in die Wunschliste?" – Der erste
   Haken setzt die Figur auf die Wunschliste. Wer abhakt, sammelt sie;
   gesagt wird es trotzdem, vorher im Hinweis und danach als Meldung.
   `ziel`: davor kommt der Abschnitt. `daten`: schon geholte Teile. */
async function teilFuerTeilAnbieten(ziel, fig, daten, beiNeu) {
  if (!ziel || !fig || /^(fig-|manuell-|custom-)/.test(fig.item_id)) return;
  let d = daten;
  try {
    if (!d || d.teile_da === undefined) {
      d = await api(`/figurteile/${encodeURIComponent(fig.item_id)}`);
    }
  } catch (_) { return; }
  const teile = (d && d.teile) || [];
  if (!teile.length || !ziel.isConnected) return;
  let teileDa = d.teile_da || [];
  let aufListe = !!d.auf_wunschliste;
  const zeile = document.createElement("div");
  zeile.className = "detail-row";
  zeile.innerHTML = `<button class="mini-btn" data-bau-such>${esc(tr("🧩 Teil für Teil"))}</button>`
    + `<span class="badge badge-bau" data-bau-such-badge hidden></span>`;
  const out = document.createElement("div");
  out.className = "set-figs";
  out.hidden = true;
  ziel.before(zeile, out);
  const badge = zeile.querySelector("[data-bau-such-badge]");
  const badgeZeigen = (b) => {
    badge.hidden = !b || !b.da;
    if (b && b.da) badge.textContent = imBauText(b);
  };
  if (teileDa.length) badgeZeigen({ da: teileDa.length, gesamt: teile.length });

  zeile.querySelector("[data-bau-such]").addEventListener("click", () => {
    if (out.dataset.loaded) { out.hidden = !out.hidden; return; }
    out.dataset.loaded = "1";
    out.hidden = false;
    out.innerHTML = bauListeHtml(teile, teileDa, aufListe ? ""
      : tr("Hak ab, was du schon hast. Die Figur kommt dann auf deine Wunschliste."));
    out.querySelectorAll("[data-bau-key]").forEach((cb) => {
      cb.addEventListener("change", async () => {
        const keys = [...out.querySelectorAll("[data-bau-key]:checked")]
          .map((x) => x.dataset.bauKey);
        cb.closest(".bau-teil").classList.toggle("bau-da", cb.checked);
        try {
          const r = await api(`/figurteile/${encodeURIComponent(fig.item_id)}/haken`, {
            method: "PUT", body: { teile_da: keys, name: fig.name || "",
              img_url: fig.img_url || "", bricklink_url: fig.bricklink_url || "",
              year: fig.year > 0 ? fig.year : 0 } });
          teileDa = keys;
          badgeZeigen(r);
          if (r.neu) {
            aufListe = true;
            const note = out.querySelector(".price-note");
            if (note) note.remove();
            toast(tr("Auf die Wunschliste gesetzt ⭐"));
            if (beiNeu) beiNeu();
          }
        } catch (e) {
          cb.checked = !cb.checked;
          cb.closest(".bau-teil").classList.toggle("bau-da", cb.checked);
          toast(e.message);
        }
      });
    });
  });
}

/* Vom Einzelteil zu den Figuren, die es tragen (3.9.14): Wer in der
   Teilesuche einen weißen Stormtrooper-Helm findet, kommt von hier zur
   Figur und dort zum Puzzle. Ein Tipp öffnet den Steckbrief der Figur. */
async function inFigurenAnbieten(ziel, nr, farbe) {
  if (!ziel || !nr) return;
  let d;
  try {
    const f = farbe === undefined || farbe === null ? "" : String(farbe);
    d = await api(`/figurteile/teil/${encodeURIComponent(nr)}`
      + (f ? `?farbe=${encodeURIComponent(f)}` : ""));
  } catch (_) { return; }
  const figuren = (d && d.figuren) || [];
  if (!figuren.length || !ziel.isConnected) return;
  const box = document.createElement("div");
  box.innerHTML = `<div class="price-head"><span>${esc(tr("🧍 Steckt in diesen Figuren"))}</span></div>`
    + figuren.map((p) => `
      <div class="fig-row tappbar" data-info="minifig|${esc(p.item_no)}" data-info-name="${esc(p.name || p.item_no)}" data-info-img="${esc(p.img_url || "")}">
        <img class="card-img fig-img" src="${imgSrc(p.img_url, true)}" alt="" loading="lazy">
        <div class="fig-info"><strong>${esc(p.name || p.item_no)}</strong>
          ${p.name ? `<div class="sub">${esc(nrZeigen(p.item_no))}</div>` : ""}</div>
      </div>`).join("")
    + (d.weitere ? `<div class="price-note">${esc(
        tr("und {n} weitere", { n: d.weitere }))}</div>` : "");
  ziel.before(box);
}

async function teilFuerTeil(card, item, btn) {
  const out = card.querySelector("[data-bau-out]");
  if (out.dataset.loaded) {
    out.hidden = !out.hidden;
    return;
  }
  btn.disabled = true;
  try {
    const d = await api(`/figurteile/${encodeURIComponent(item.item_id)}`);
    const teile = d.teile || [];
    out.dataset.loaded = "1";
    out.hidden = false;
    if (!teile.length) {
      out.innerHTML = `<div class="price-note">${esc(tr("Zu dieser Figur kennen wir noch keine Teile."))}</div>`;
      return;
    }
    out.innerHTML = bauListeHtml(teile, item.teile_da);
    out.querySelectorAll("[data-bau-key]").forEach((cb) => {
      cb.addEventListener("change", async () => {
        const keys = [...out.querySelectorAll("[data-bau-key]:checked")]
          .map((x) => x.dataset.bauKey);
        cb.closest(".bau-teil").classList.toggle("bau-da", cb.checked);
        try {
          const r = await api(`/wanted/${item.id}/teile`, { method: "PUT",
            body: { teile_da: keys } });
          item.teile_da = keys;
          item.im_bau = keys.length ? { da: r.da, gesamt: r.gesamt } : null;
          let badge = card.querySelector("[data-bau-badge]");
          if (item.im_bau) {
            if (!badge) {
              badge = document.createElement("span");
              badge.className = "badge badge-bau";
              badge.dataset.bauBadge = "";
              card.querySelector(".card-title").appendChild(badge);
            }
            badge.textContent = imBauText(item.im_bau);
          } else if (badge) {
            badge.remove();
          }
        } catch (e) {
          cb.checked = !cb.checked;
          cb.closest(".bau-teil").classList.toggle("bau-da", cb.checked);
          toast(e.message);
        }
      });
    });
  } catch (e) {
    toast(e.message);
  } finally {
    btn.disabled = false;
  }
}

/* „Zwei Figuren, ein Unterschied" (3.9.0): Figuren, die sich nur in einem
   Teil unterscheiden, und woran man sie auseinanderhält. Ist nur der Kopf
   anders und tragen beide einen Helm, sieht man es erst ohne Helm. */
function teilKurz(t, englisch) {
  // Auf Deutsch das Ding selbst („Entfernungsmesser (Hellblaugrau)"), seit
  // die Prüffrage am 10.10.2026 englisch dastand. Der Katalogdienst liefert
  // es mit; fehlt es, bleibt BrickLinks Name.
  if (lang === "de" && !englisch && t.name_de) {
    const farbe = t.color_name_de || t.color_name;
    return `${t.name_de}${farbe ? ` (${farbe})` : ""}`;
  }
  // BrickLink stellt Figurenteilen ein „Minifigure, " voran – in der
  // Prüffrage unter dem Scan-Treffer machte das aus dem Entfernungsmesser
  // von sw1423 vier Zeilen Text (Simulator, 10.10.2026).
  const name = (t.name || t.item_id).replace(/^Minifigure,\s*/i, "");
  return `${name}${t.color_name ? ` (${t.color_name})` : ""}`;
}

/* Hier- und Dort-Teile eines Doppelgängers als Text. Zwei verschiedene
   Helme heißen auf Deutsch beide „Helm" – dann trennt nur BrickLinks
   englischer Name, und den nehmen wir. */
function dgTeile(p) {
  const text = (l, en) => l.map((t) => teilKurz(t, en)).join(", ");
  let hier = text(p.hier);
  let dort = text(p.dort);
  if (hier && hier === dort) {
    hier = text(p.hier, true);
    dort = text(p.dort, true);
  }
  return { hier, dort };
}

/* Die unterscheidenden Teile als Streifen unter dem Satz – „könnte man das
   Teil noch einblenden lassen?" und „welcher Kopf gehört wohin?" (11.10.2026). Links die Teile der offenen Figur (`hier`) mit ihrer
   Nummer, „↔", rechts die des Doppelgängers (`dort`) mit seiner. Fehlt auf
   einer Seite ein Teil, steht dort ein gestrichelter Kasten „ohne". Wie in
   der iOS-App (0.49.16). Jedes Bild führt zu BrickLink in der Farbe. */
/* Der kurze Satz über dem Streifen: nur Teileart und Farbe, die Bilder
   zeigen den Rest. „Mit Head, Modified SW Yoda Straight Ears … statt Head,
   Modified SW Yoda …" war bei sw0446a zwei Zeilen englischer Text. */
const ANDERES_TEIL = {
  kopf: "Mit anderem Kopf", torso: "Mit anderem Oberkörper",
  beine: "Mit anderen Beinen", kopfbedeckung: "Mit anderer Kopfbedeckung",
  haare: "Mit anderen Haaren", hals: "Mit anderem Halsteil",
  zubehoer: "Mit anderem Zubehör",
};
function dgKurzSatz(p) {
  const hier = p.hier || [], dort = p.dort || [];
  const name = (t) => t.name_de || artName(t.art) || teilKurz(t);
  const farbe = dgFarbe;
  const mitFarbe = (t) => `${name(t)}${farbe(t) ? ` (${farbe(t)})` : ""}`;
  const liste = (l) => l.map(mitFarbe).join(", ");
  if (hier.length && !dort.length) return tr("Ohne {teil}", { teil: liste(hier) });
  if (!hier.length && dort.length) return tr("Zusätzlich mit {teil}", { teil: liste(dort) });
  if (hier.length === 1 && dort.length === 1) {
    const [a, b] = [hier[0], dort[0]];
    if (name(a) === name(b)) {
      if (farbe(a) && farbe(b) && farbe(a) !== farbe(b)) {
        return tr("Mit {teil} ({b}) statt ({a})", { teil: name(b), b: farbe(b), a: farbe(a) });
      }
      if (ANDERES_TEIL[b.art] && b.art === a.art) return tr(ANDERES_TEIL[b.art]);
    }
  }
  // Dieselben Teile, alle in einer anderen Farbe: „Beine und Oberkörper in
  // Hellblaugrau statt Hellgrau" statt zweimal jedes Teil mit Farbe
  // (sw0002/sw0002a, 16.10.2026).
  // Mehrere Farbpaare mit Komma: „Beine in Hellblaugrau statt Hellgrau,
  // Helm in …“ – wie in der iOS-App.
  const u = dgUnterschiede(p);
  if (u.farbe.length && !u.aufdruck.length && !u.anders.length && !u.ohne.length
      && !u.mit.length && u.farbe.every(([a, b]) => dgFarbe(a) && dgFarbe(b))) {
    const paare = new Map();
    u.farbe.forEach(([a, b]) => {
      const k = `${dgFarbe(a)}|${dgFarbe(b)}`;
      paare.set(k, [...(paare.get(k) || []), a]);
    });
    return [...paare].map(([k, teile]) => {
      const [fa, fb] = k.split("|");
      return tr("{teil} in {b} statt {a}", { teil: dgNamen(teile), a: fa, b: fb });
    }).join(", ");
  }
  if (u.aufdruck.length > 1 && !u.farbe.length && !u.anders.length
      && !u.ohne.length && !u.mit.length) {
    return tr("{teil}: anderer Aufdruck", { teil: dgNamen(u.aufdruck.map(([, b]) => b)) });
  }
  return tr("Mit {b} statt {a}", { a: liste(hier), b: liste(dort) });
}

/* Ein Teil groß: Bild, Name, Farbe, zu welcher Figur es gehört, BrickLink. */
function teilGrossZeigen(t) {
  document.getElementById("teil-gross")?.remove();
  const o = document.createElement("div");
  o.id = "teil-gross";
  o.className = "teil-gross-overlay";
  const url = teilBricklinkUrl(t);
  const farbe = t.color_name_de || t.color_name || "";
  o.innerHTML = `<div class="teil-gross" role="dialog" aria-modal="true">
      <button class="card-modal-close" data-zu aria-label="${esc(tr("Schließen"))}">✕</button>
      <img src="${imgGross(imgSrc(t.img_url))}" alt="">
      <strong>${esc(t.name_de || t.name || t.item_id)}</strong>
      ${t.name_de && t.name ? `<div class="sub">${esc(t.name.replace(/^Minifigure,\s*/i, ""))}</div>` : ""}
      <div class="sub">${esc(nrZeigen(t.item_id))}${farbe ? ` · ${esc(farbe)}` : ""}</div>
      ${t.figur ? `<div class="sub">${esc(tr("gehört zu {nr}", { nr: t.figur }))}</div>` : ""}
      ${url ? `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(tr("Bei BrickLink ansehen"))} ↗</a>` : ""}
    </div>`;
  const zu = () => { o.remove(); document.removeEventListener("keydown", taste, true); };
  const taste = (ev) => { if (ev.key === "Escape") { ev.stopPropagation(); zu(); } };
  o.addEventListener("click", (ev) => {
    if (ev.target === o || ev.target.closest("[data-zu]")) zu();
  });
  document.addEventListener("keydown", taste, true);
  document.body.appendChild(alsEigenMerken(o));
}
document.addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-dg-teil]");
  if (!b) return;
  ev.stopPropagation();
  try { teilGrossZeigen(JSON.parse(b.dataset.dgTeil)); } catch (_) { /* kaputt: nichts */ }
});

function dgTeileBilder(p, eigeneNr, nehmen = false) {
  if (p.verdeckt || (!(p.hier || []).length && !(p.dort || []).length)) return "";
  // **Groß ansehen statt BrickLink** (11.10.2026): Ein Tipp öffnet
  // das Teil im eigenen Fenster mit Name, Farbe und Figur; BrickLink steht
  // dort als Verweis. „Teil für Teil" behält den direkten Weg.
  const bild = (t, nr) => {
    const titel = teilKurz(t);
    return `<button type="button" class="dg-teil" data-dg-teil="${esc(JSON.stringify(
      { ...t, figur: nr || "" }))}" title="${esc(titel)}" aria-label="${esc(titel)}"><img src="${
      imgSrc(t.img_url, true)}" alt="" loading="lazy"></button>`;
  };
  // `nehmen`: Unter dem Scan-Treffer sind die Nummern Knöpfe – ein Tipp
  // übernimmt genau diese Figur, darum geht es in der Prüffrage.
  const nummer = (nr, wer) => nehmen
    ? `<button type="button" class="dg-nr dg-nehmen" data-dg-nehmen="${wer}"
        title="${esc(tr("{nr} übernehmen", { nr }))}">${esc(nr || "")}</button>`
    : `<div class="dg-nr">${esc(nr || "")}</div>`;
  const seite = (teile, nr, wer) => `<div class="dg-seite">
      <div class="dg-bilder">${teile.length ? teile.map((t) => bild(t, nr)).join("")
        : `<span class="dg-teil dg-ohne">${esc(tr("ohne"))}</span>`}</div>
      ${nummer(nr, wer)}
    </div>`;
  return `<div class="dg-teile">${seite(p.hier || [], eigeneNr, "eigen")}
    <span class="dg-pfeil" aria-hidden="true">↔</span>${seite(p.dort || [], p.item_no, "andere")}</div>`;
}

function doppelgaengerHtml(liste, eigeneNr = "") {
  if (!liste || !liste.length) return "";
  // Dieselbe Figur in anderer Schreibweise (LLP002a / llp002a) nur einmal,
  // und nie die offene Figur selbst – die Datei der Probe hatte beides.
  const gesehen = new Set([String(eigeneNr).toLowerCase()]);
  liste = liste.filter((p) => {
    const k = String(p.item_no || "").toLowerCase();
    if (!k || gesehen.has(k)) return false;
    gesehen.add(k);
    return true;
  });
  if (!liste.length) return "";
  const zeilen = liste.slice(0, 4).map((p) => {
    let wie;
    if (p.verdeckt) {
      wie = tr("Nur ohne Helm zu unterscheiden: Der Kopf ist anders.");
    // **Aus Sicht der Figur in der Zeile.** „Hier zusätzlich: Entfernungs-
    // messer" stand unter sw1422 im Steckbrief von sw1423 – gemeint war die
    // offene Figur, gelesen wurde die Zeile (11.10.2026). Jetzt sagt
    // jede Zeile, wie sich die genannte Figur unterscheidet – derselbe
    // Wortlaut wie in der iOS-App.
    } else if (p.hier.length || p.dort.length) {
      wie = dgKurzSatz(p);
    } else if (p.hier.length && !p.dort.length) {
      wie = tr("Ohne {teil}", { teil: dgTeile(p).hier });
    } else if (!p.hier.length && p.dort.length) {
      wie = tr("Zusätzlich mit {teil}", { teil: dgTeile(p).dort });
    } else if (p.hier.length) {
      wie = tr("Mit {b} statt {a}", { a: dgTeile(p).hier, b: dgTeile(p).dort });
    } else {
      wie = tr("Dieselben Teile – nicht zu unterscheiden.");
    }
    return `<div class="fig-row tappbar" data-info="minifig|${esc(p.item_no)}" data-info-name="${esc(p.name || p.item_no)}" data-info-img="${esc(p.img_url || "")}">
      <img class="card-img fig-img" src="${imgSrc(p.img_url, true)}" data-gid="${esc(p.item_no)}" data-gtype="minifig" alt="" loading="lazy">
      <div class="fig-info">
        <strong>${esc(p.name || p.item_no)}</strong>
        <div class="sub">${esc(nrZeigen(p.item_no))}</div>
        <div class="sub dg-wie">${esc(wie)}</div>
        ${dgTeileBilder(p, eigeneNr)}
      </div>
    </div>`;
  }).join("");
  return `<div class="price-head"><span>${esc(tr("👯 Leicht zu verwechseln"))}</span></div>${zeilen}`;
}

/* Gleich unter dem Scan-Treffer (3.9.0, Svens Wunsch vom 09.10.2026):
   „Mit Entfernungsmesser? Dann sw1423, sonst sw1422." – ohne Artikel,
   denn welcher passt, hängt am Teil (der Helm, die Antenne).
   Im Steckbrief stand das schon – aber wer fotografiert, übernimmt meist
   direkt aus der Trefferliste und sieht den Steckbrief nie. */
function scanPruefFrage(it, p) {
  const a = it.item_id;
  const b = p.item_no;
  const { hier, dort } = dgTeile(p);
  if (p.verdeckt) {
    return tr("Nimm den Helm ab: {a} und {b} unterscheidet nur der Kopf.", { a, b });
  }
  if (p.hier.length && !p.dort.length) {
    return tr("Mit {teil}? Dann {a}, sonst {b}.", { teil: hier, a, b });
  }
  if (!p.hier.length && p.dort.length) {
    return tr("Mit {teil}? Dann {b}, sonst {a}.", { teil: dort, a, b });
  }
  if (p.hier.length) {
    return tr("{ta}: {a} · {tb}: {b}", { ta: hier, a, tb: dort, b });
  }
  return tr("Von {b} nicht zu unterscheiden – dieselben Teile.", { b });
}

/* Was genau trennt zwei Figuren? Die Teile, die nur eine hat, werden
   zuerst gepaart: gleiche Teilenummer in anderer Farbe ist ein Farbwechsel,
   gleiche Grundform mit anderem Aufdruck (`pb…` in BrickLinks Nummer) ein
   Aufdruck, sonst ein anderes Teil derselben Art. Was übrig bleibt, hat
   nur eine Seite. Anlass: Bei Boba Fett sw0002 stand zweimal „Mit oder
   ohne Beine?“, obwohl sw0002a und sw0002b dieselben Beine und denselben
   Oberkörper haben, nur in Hellblaugrau statt Hellgrau (16.10.2026). */
function dgUnterschiede(p) {
  const rang = (t) => { const i = REIHE.indexOf(t.art); return i < 0 ? REIHE.length : i; };
  const hier = [...(p.hier || [])].sort((x, y) => rang(x) - rang(y));
  const dort = [...(p.dort || [])].sort((x, y) => rang(x) - rang(y));
  // `form` (seit 3.9.19 vom Server) ist die Nummer ohne BrickLinks Zusatz
  // „cNN“: Die echten Beine von sw0002 und sw0002a heißen 970c09 und
  // 970c86, dieselbe Form in Hellgrau und Hellblaugrau. Ohne das wurde
  // daraus „Welche Beine?“ (Nupplo Test, 16.10.2026).
  const form = (t) => String(t.form || t.item_id || "").toLowerCase();
  // Aufdruck heißt bei BrickLink „pb…“, bei alten Teilen „px…“ (Helme
  // x50px1 gegen x50px3 bei sw0002/sw0002b, iOS-App 16.10.2026).
  const grund = (t) => form(t).replace(/p[bx]\d+[a-z]?/g, "");
  const sicht = (t) => dgFarbe(t);
  const farbe = [], aufdruck = [], anders = [];
  const paaren = (passt, ziel) => {
    for (let i = 0; i < hier.length; i++) {
      const j = dort.findIndex((d) => passt(hier[i], d));
      if (j < 0) continue;
      ziel.push([hier[i], dort[j]]);
      hier.splice(i--, 1);
      dort.splice(j, 1);
    }
  };
  // Gleiche Form in gleicher Farbe (Arme anders, c01 gegen c02) ist keine
  // Farbfrage; das fällt unten unter „anderes Teil“.
  paaren((a, b) => form(a) && form(a) === form(b) && sicht(a) !== sicht(b), farbe);
  paaren((a, b) => grund(a) && grund(a) === grund(b), aufdruck);
  paaren((a, b) => a.art && a.art !== "sonst" && a.art === b.art, anders);
  return { farbe, aufdruck, anders, ohne: hier, mit: dort };
}

/* Die Farbe, in der man das Teil sieht: bei Beinen 970cNN die der Beine,
   nicht die der Hüfte, die im Eintrag steht. */
function dgFarbe(t) {
  return (lang === "de" && (t.form_farbe_de || t.color_name_de))
    || t.form_farbe || t.color_name || "";
}

const REIHE = ["kopfbedeckung", "haare", "kopf", "hals", "torso", "beine", "zubehoer"];

/* „Helm, Oberkörper und Beine" – die Namen der Teile für eine Frage. */
function dgNamen(teile) {
  // Auf Englisch die übersetzte Art („Legs and Torso") – `name_de` stand
  // sonst deutsch im englischen Satz.
  const name = (t) => (lang === "de" && t.name_de) || artName(t.art)
    || (t.name || t.item_id || "").replace(/^Minifigure,\s*/i, "");
  // Von oben nach unten wie an der Figur und wie in der iOS-App: „Helm,
  // Oberkörper und Beine“ – auf :8399 stand „Helm, Beine und Oberkörper“,
  // weil die Reihenfolge der Teileliste galt (17.10.2026).
  const rang = (t) => { const i = REIHE.indexOf(t.art); return i < 0 ? REIHE.length : i; };
  const n = [...new Set([...teile].sort((x, y) => rang(x) - rang(y)).map(name))];
  return n.length > 1 ? `${n.slice(0, -1).join(", ")} ${tr("und")} ${n[n.length - 1]}` : (n[0] || "");
}

/* Die kurze Frage über dem Teilestreifen unter einem Treffer: „Welcher
   Kopf? Davon hängt die Nummer ab." Die beiden langen englischen Kopfnamen
   bei sw0637/sw0637a waren vier Zeilen (11.10.2026). Seit 3.9.18
   nennt sie die Art des Unterschieds: Farbe, Aufdruck, anderes Teil oder
   ein Teil, das nur eine der beiden hat. */
function scanKurzFrage(p) {
  const u = dgUnterschiede(p);
  const fragen = [];
  // Farbwechsel nach Farbpaar: „Beine und Oberkörper in Hellgrau oder
  // Hellblaugrau?" – zuerst die Farbe der Figur im Treffer.
  const farbname = dgFarbe;
  const paare = new Map();
  u.farbe.forEach(([a, b]) => {
    const k = `${farbname(a)}|${farbname(b)}`;
    paare.set(k, [...(paare.get(k) || []), a]);
  });
  paare.forEach((teile, k) => {
    const [a, b] = k.split("|");
    fragen.push(a && b
      ? tr("{teil} in {a} oder {b}?", { teil: dgNamen(teile), a, b })
      : tr("{teil} in welcher Farbe?", { teil: dgNamen(teile) }));
  });
  const welche = [];
  // Mehrere Teile nur anders bedruckt (Scout Trooper sw0518/sw1002: Helm,
  // Oberkörper und Beine, 17.10.2026) – dreimal „Welcher Aufdruck auf …“
  // hintereinander las sich wie ein Formular.
  if (u.aufdruck.length > 1) {
    fragen.push(tr("{teil}: anderer Aufdruck.", { teil: dgNamen(u.aufdruck.map(([a]) => a)) }));
  } else {
    u.aufdruck.forEach(([a]) => welche.push(tr(AUFDRUCK[a.art] || "Welcher Aufdruck")));
  }
  u.anders.forEach(([a]) => welche.push(tr(WELCHE[a.art] || "Welches Teil")));
  const w = [...new Set(welche)];
  if (w.length) {
    fragen.push(`${w.map((x, i) => (i ? x.charAt(0).toLowerCase() + x.slice(1) : x))
      .join(` ${tr("und")} `)}?`);
  }
  const einseitig = u.ohne.concat(u.mit);
  if (einseitig.length) {
    fragen.push(tr("Mit oder ohne {teil}?", { teil: dgNamen(einseitig) }));
  }
  if (!fragen.length) return tr("Dieselben Teile – nicht zu unterscheiden.");
  return fragen.length === 1 ? `${fragen[0]} ${tr("Davon hängt die Nummer ab.")}` : fragen.join(" ");
}
const WELCHE = { kopf: "Welcher Kopf", torso: "Welcher Oberkörper",
  beine: "Welche Beine", kopfbedeckung: "Welche Kopfbedeckung",
  haare: "Welche Haare", hals: "Welches Halsteil", zubehoer: "Welches Zubehör" };
const AUFDRUCK = { kopf: "Welches Gesicht", torso: "Welcher Aufdruck auf dem Oberkörper",
  beine: "Welcher Aufdruck auf den Beinen", kopfbedeckung: "Welcher Aufdruck auf der Kopfbedeckung",
  haare: "Welcher Aufdruck auf den Haaren", hals: "Welcher Aufdruck auf dem Halsteil",
  zubehoer: "Welcher Aufdruck auf dem Zubehör" };

/* Zwei Doppelgänger mit derselben Frage untereinander sahen aus wie ein
   doppelter Eintrag (16.10.2026). Dann steht vor jeder die Nummer,
   um die es geht. */
function scanFragen(liste) {
  const texte = liste.map(scanKurzFrage);
  return texte.map((t, i) => (texte.indexOf(t) !== texte.lastIndexOf(t)
    ? `${liste[i].item_no}: ${t}` : t));
}

function scanDoppelgaenger(box, items) {
  items.slice(0, 3).forEach((it, i) => {
    if ((it.item_type || "minifig") !== "minifig") return;
    api(`/figurteile/${encodeURIComponent(it.item_id)}?nur_datei=1`).then((t) => {
      const gesehen = new Set([it.item_id.toLowerCase()]);
      const liste = (t.doppelgaenger || []).filter((p) => {
        const k = String(p.item_no || "").toLowerCase();
        if (!k || gesehen.has(k)) return false;
        gesehen.add(k);
        return true;
      }).slice(0, 3);
      const card = box.querySelectorAll("[data-sug-id]")[i];
      if (!liste.length || !card || card.dataset.sugId !== it.item_id) return;
      const fragen = scanFragen(liste);
      const zeilen = liste.map((p, k) => {
        const streifen = !p.verdeckt && ((p.hier || []).length || (p.dort || []).length);
        if (!streifen) {
          return `<div class="scan-dg-zeile tappbar"
          data-info="minifig|${esc(p.item_no)}" data-info-name="${esc(p.name || p.item_no)}"
          data-info-img="${esc(p.img_url || "")}">${esc(scanPruefFrage(it, p))}</div>`;
        }
        return `<div class="scan-dg-zeile" data-dg-k="${k}">${esc(fragen[k])}
          ${dgTeileBilder(p, it.item_id, true)}</div>`;
      }).join("");
      card.querySelector(".card-actions").insertAdjacentHTML("beforebegin",
        `<div class="scan-dg"><strong>${esc(tr("👯 Erst prüfen – es gibt eine fast gleiche Figur"))}</strong>${zeilen}</div>`);
      card.querySelectorAll("[data-dg-nehmen]").forEach((b) => {
        b.addEventListener("click", (ev) => {
          ev.stopPropagation();
          const p = liste[Number(b.closest("[data-dg-k]").dataset.dgK)];
          if (b.dataset.dgNehmen === "andere") {
            // Die Karte wird zur anderen Figur: dieselben Knöpfe lesen
            // `items[i]`, also genügt es, den Eintrag zu tauschen.
            const nr = p.item_no;
            items[i] = { ...items[i], item_id: nr, name: p.name || nr,
              img_url: p.img_url || "", bricklink_url:
                "https://www.bricklink.com/v2/catalog/catalogitem.page?M="
                + encodeURIComponent(nr) };
            card.dataset.sugId = nr;
            const st = card.querySelector(".card-title strong");
            if (st) st.textContent = p.name || nr;
            const sub = card.querySelector("[data-sug-sub]");
            if (sub) sub.textContent = nr;
            const img = card.querySelector(".card-img");
            if (img && p.img_url) img.src = imgSrc(p.img_url, true);
          }
          card.querySelector(".scan-dg")?.remove();
          card.querySelector("[data-add], [data-suggest]")?.click();
        });
      });
    }).catch(() => {});
  });
}

async function loadFigParts(card, item, btn) {
  const out = card.querySelector("[data-parts-out]");
  if (out.dataset.loaded) {
    out.hidden = !out.hidden;
    btn.textContent = out.hidden
      ? "🧩 Enthaltene Teile anzeigen" : "🧩 Teile ausblenden";
    return;
  }
  btn.disabled = true;
  btn.textContent = tr("Lade Teile …");
  try {
    const data = await api(`/fig_parts/${encodeURIComponent(item.item_id)}`);
    const parts = data.items || [];
    out.dataset.loaded = "1";
    if (!parts.length) {
      out.innerHTML = `<div class="price-note">Für diese Figur hat BrickLink keine Teileliste.</div>`;
    } else {
      out.innerHTML = parts.map((p) => `
        <div class="fig-row tappbar" data-info="part|${esc(p.item_id)}" data-info-name="${esc(p.name)}" data-info-img="${esc(p.img_url || "")}">
          <img class="card-img fig-img" src="${imgSrc(p.img_url, true)}" data-gid="${esc(p.item_id)}" data-gtype="part" alt="" loading="lazy">
          <div class="fig-info">
            <strong>${esc(p.name)}</strong>
            <div class="sub">${esc(nrZeigen(p.item_id))}${p.color_name ? ` · ${esc(p.color_name)}` : ""}${p.qty > 1 ? ` · ${p.qty}×` : ""}</div>
            ${p.bricklink_url ? `<div class="fig-actions"><a class="mini-btn link" href="${esc(p.bricklink_url)}" target="_blank" rel="noopener">BrickLink ↗</a></div>` : ""}
          </div>
        </div>`).join("");
    }
    btn.textContent = tr("🧩 Teile ausblenden");
  } catch (e) {
    toast(e.message);
    btn.textContent = tr("🧩 Enthaltene Teile anzeigen");
  } finally {
    btn.disabled = false;
  }
}

async function markFigOwnership(out, figs) {
  const result = {};
  for (let i = 0; i < figs.length; i += 8) {
    const chunk = figs.slice(i, i + 8);
    try {
      const info = await api("/suggest_info", { method: "POST", body: {
        items: chunk.map((f) => ({ item_id: f.item_id, item_type: "minifig" })),
      }});
      chunk.forEach((f, j) => {
        result[f.item_id] = info[f.item_id] || {};
        const row = out.querySelector(`[data-fig-row="${i + j}"]`);
        const badge = row && row.querySelector("[data-fig-badge]");
        const d = info[f.item_id];
        if (!badge || !d) return;
        if (d.owned > 0) {
          badge.textContent = `✔ ${d.owned}× vorhanden`;
          badge.hidden = false;
        } else if (d.wanted) {
          badge.textContent = tr("⭐ auf der Wunschliste");
          badge.classList.remove("badge-owned");
          badge.classList.add("badge-wanted");
          badge.hidden = false;
        }
        // Liegt die Figur schon auf einer Einkaufsliste? Das ist eine eigene
        // Information – sie kann zugleich fehlen und bereits eingeplant sein.
        const old = row.querySelector("[data-fig-list]");
        if (old) old.remove();
        if (d.on_lists && d.on_lists.length) {
          const lb = document.createElement("span");
          lb.className = "badge badge-list";
          lb.setAttribute("data-fig-list", "");
          lb.textContent = d.on_lists.length === 1
            ? `🛒 auf »${d.on_lists[0]}«`
            : `🛒 auf ${d.on_lists.length} Listen`;
          badge.after(lb);
        }
      });
    } catch (_) { /* Badges sind nice-to-have */ }
  }
  return result;
}

/* ------------------------------------------------------------------ Steckbrief

   Überall, wo eine Figur nur als Zeile auftaucht – im Set, in der Teileliste,
   unter den fehlenden Set-Figuren, auf den Listen –, fehlte bisher die
   Antwort auf die eine Frage, die man dort hat: *Was ist das, habe ich es
   schon, und was ist es wert?* Der Steckbrief beantwortet sie an Ort und
   Stelle, ohne dass man die Ansicht verlässt.                                */

let steckbriefZuletzt = null;
/* Durchblättern: Wer den Steckbrief aus einer Liste öffnet (die Figuren
   eines Sets), kommt mit ‹ ›, den Pfeiltasten oder einem Wisch zur
   nächsten, ohne ihn zu schließen (wie Nupplo für Mac, 23.11.2026, Sven:
   „sollte man diese durchswipen können“). `liste`: [{typ, id, name, img}]. */
let steckbriefFolge = null;

function steckbriefBlaettern(schritt) {
  const f = steckbriefFolge;
  if (!f || $("figinfo-overlay").hidden) return false;
  const i = f.index + schritt;
  if (i < 0 || i >= f.liste.length) return false;
  const e = f.liste[i];
  steckbriefOeffnen(e.id, e.typ, { name: e.name, img_url: e.img }, { liste: f.liste, index: i });
  return true;
}

function steckbriefFolgeZeigen() {
  const f = steckbriefFolge;
  const zurueck = $("btn-figinfo-zurueck"), vor = $("btn-figinfo-vor");
  if (!zurueck || !vor) return;
  const an = !!f && f.liste.length > 1;
  zurueck.hidden = vor.hidden = !an;
  $("figinfo-zaehler").hidden = !an;
  if (!an) return;
  zurueck.disabled = f.index <= 0;
  vor.disabled = f.index >= f.liste.length - 1;
  $("figinfo-zaehler").textContent = `${f.index + 1} / ${f.liste.length}`;
}

function steckbriefSchliessen() {
  const ov = $("figinfo-overlay");
  if (!ov || ov.hidden) return;
  ov.hidden = true;
  document.body.style.overflow = "";
}

function steckbriefBesitzHtml(d) {
  const teile = [];
  if (d.owned > 0) {
    teile.push(`<span class="badge badge-owned">${esc(
      tr("✔ {n}× in deiner Sammlung", { n: d.owned }))}</span>`);
  }
  (d.on_lists || []).forEach((name) => {
    teile.push(`<span class="badge badge-list">🛒 ${esc(name)}</span>`);
  });
  if (d.wanted) {
    teile.push(`<span class="badge badge-wanted">${esc(
      tr("⭐ auf deiner Wunschliste"))}</span>`);
  }
  if (!teile.length) {
    teile.push(`<span class="badge badge-none">${esc(
      tr("noch nirgends erfasst"))}</span>`);
  }
  return `<div class="fi-badges">${teile.join(" ")}</div>`;
}

function steckbriefSetsHtml(d) {
  const links = [];
  const gesehen = new Set();
  // Eigene Sets zuerst und anklickbar – dort steckt die Figur wirklich.
  parseSetRefs(d.in_sets).forEach(({ no, qty: anzahl, name }) => {
    gesehen.add(no);
    links.push(`<button class="set-link owned" data-fi-jump="${esc(no)}">`
      + `✔ ${esc(name)} (${esc(nrZeigen(no))}${anzahl > 1 ? `, ${anzahl}×` : ""})</button>`);
  });
  (d.all_sets || []).forEach((s) => {
    if (gesehen.has(s.no)) return;
    gesehen.add(s.no);
    links.push(`<a class="set-link ext" target="_blank" rel="noopener" href="`
      + `https://www.bricklink.com/v2/catalog/catalogitem.page?S=`
      + `${encodeURIComponent(s.no)}">${esc(s.name)} (${esc(nrZeigen(s.no))}`
      + `${s.qty > 1 ? `, ${s.qty}×` : ""})</a>`);
  });
  if (!links.length) return "";
  // Dieselben Klassen wie im Detailblock einer Karte: Abschnittszeile
  // `price-head`, Inhalt darunter. Eigene Schriftgrößen führen sonst dazu,
  // dass derselbe Inhalt an zwei Stellen verschieden aussieht.
  return `<div class="price-head"><span>${esc(
    tr("📦 Steckt in diesen Sets"))}</span></div>`
    + `<div class="in-sets">${links.join(" ")}</div>`;
}

function steckbriefPreiseHtml(d) {
  const teile = [];
  if (d.new != null) teile.push(`${tr("Ø neu")} <b>${fmtEur(d.new)}</b>`);
  if (d.used != null) teile.push(`${tr("Ø gebr.")} <b>${fmtEur(d.used)}</b>`);
  return `<div class="price-head"><span>${esc(tr("💶 Marktpreis"))}</span></div>`
    + `<div class="price-result" data-fi-preise>`
    + (teile.length ? teile.join(" · ")
       : `<span class="price-note">${esc(
           tr("Bei BrickLink wurde dazu zuletzt nichts verkauft."))}</span>`)
    + `</div>`;
}

async function steckbriefOeffnen(itemId, itemType, vorschau, folge = null) {
  const ov = $("figinfo-overlay");
  const body = $("figinfo-body");
  if (!ov || !body) return;
  const typ = itemType || "minifig";
  steckbriefZuletzt = { itemId, typ };
  steckbriefFolge = folge;
  steckbriefFolgeZeigen();
  $("figinfo-head").textContent = vorschau && vorschau.name
    ? vorschau.name : itemId;
  body.innerHTML = `
    <div class="fi-head">
      <img class="fi-img card-img" src="${imgSrc(vorschau && vorschau.img_url, true)}"
           data-gid="${esc(itemId)}" data-gtype="${esc(typ)}" alt="">
      <div class="fi-meta"><div class="sub">${esc(nrZeigen(itemId))}</div></div>
    </div>
    <div class="price-note">${esc(tr("Lade Steckbrief …"))}</div>`;
  ov.hidden = false;
  document.body.style.overflow = "hidden";

  let d = {};
  try {
    const info = await api("/suggest_info?detail=1", { method: "POST",
      body: { items: [{ item_id: itemId, item_type: typ }] } });
    d = info[itemId] || {};
  } catch (e) {
    // Der Steckbrief bleibt trotzdem stehen: Nummer und Bild kennen wir
    // auch ohne die Anreicherung, und die Verknüpfungen funktionieren.
    d = { _fehler: e.message };
  }
  // Zwischenzeitlich weitergetippt? Dann gehört die Antwort nicht mehr hierher.
  if (!steckbriefZuletzt || steckbriefZuletzt.itemId !== itemId) return;

  const jahr = d.year || (vorschau && vorschau.year) || 0;
  const bl = (vorschau && vorschau.bricklink_url)
    || `https://www.bricklink.com/v2/catalog/catalogitem.page?`
       + `${typ === "set" ? "S" : typ === "part" ? "P" : "M"}=`
       + encodeURIComponent(itemId);
  body.innerHTML = `
    <div class="fi-head">
      <img class="fi-img card-img" src="${imgSrc(vorschau && vorschau.img_url, true)}"
           data-gid="${esc(itemId)}" data-gtype="${esc(typ)}" alt="">
      <div class="fi-meta">
        <div class="sub">${esc(nrZeigen(itemId))}${jahr > 0 ? " · " + jahr : ""}</div>
        ${steckbriefBesitzHtml(d)}
      </div>
    </div>
    ${steckbriefPreiseHtml(d)}
    ${steckbriefSetsHtml(d)}
    ${d._fehler ? `<div class="price-note">⚠️ ${esc(d._fehler)}</div>` : ""}
    <div class="fi-actions btn-grid">
      <button class="mini-btn add" data-fi-add>${esc(tr("＋ Sammlung"))}</button>
      ${d.wanted ? "" : `<button class="mini-btn" data-fi-want>☆ Merken</button>`}
      <a class="mini-btn link" href="${esc(bl)}" target="_blank" rel="noopener">BrickLink ↗</a>
    </div>`;

  if (typ === "minifig") {
    api(`/figurteile/${encodeURIComponent(itemId)}`).then((t) => {
      if (!steckbriefZuletzt || steckbriefZuletzt.itemId !== itemId) return;
      const html = doppelgaengerHtml(t.doppelgaenger, itemId);
      const ziel = body.querySelector(".fi-actions");
      if (html && ziel) ziel.insertAdjacentHTML("beforebegin",
        `<div class="fi-doppelgaenger">${html}</div>`);
      teilFuerTeilAnbieten(ziel, { item_id: itemId, name: (vorschau && vorschau.name) || "",
        img_url: (vorschau && vorschau.img_url) || "", bricklink_url: bl, year: jahr },
      t, () => {
        const w = body.querySelector("[data-fi-want]");
        if (w) w.remove();
        const keins = body.querySelector(".fi-badges .badge-none");
        if (keins) {
          keins.className = "badge badge-wanted";
          keins.textContent = tr("⭐ auf deiner Wunschliste");
        }
      });
    }).catch(() => {});
  }
  if (typ === "part") {
    inFigurenAnbieten(body.querySelector(".fi-actions"), itemId,
      vorschau && vorschau.color_id);
  }

  // Wie im Steckbrief der Sammlung: erst die Kurzzeile, dann die vollen
  // Preise mit Spanne, Verkaufszahl, Gebiet und Angeboten (seit 2.90.15).
  const fiPreise = body.querySelector("[data-fi-preise]");
  if (fiPreise && (d.new != null || d.used != null)) {
    preiseVollLaden(fiPreise, typ, itemId);
  }

  body.querySelectorAll("[data-fi-jump]").forEach((b) => {
    b.addEventListener("click", () => {
      steckbriefSchliessen();
      jumpToSet(b.dataset.fiJump);
    });
  });
  const addBtn = body.querySelector("[data-fi-add]");
  if (addBtn) {
    addBtn.addEventListener("click", async () => {
      addBtn.disabled = true;
      try {
        await api("/collection", { method: "POST", body: {
          item_id: itemId, item_type: typ,
          name: (vorschau && vorschau.name) || itemId,
          img_url: (vorschau && vorschau.img_url) || "",
          bricklink_url: bl, quantity: 1, condition: "used",
        }});
        toast(tr("In die Sammlung übernommen ✔"));
        steckbriefSchliessen();
        if (typeof loadCollection === "function") loadCollection();
      } catch (e) { toast(e.message); addBtn.disabled = false; }
    });
  }
  const wantBtn = body.querySelector("[data-fi-want]");
  if (wantBtn) {
    wantBtn.addEventListener("click", async () => {
      wantBtn.disabled = true;
      try {
        await api("/wanted", { method: "POST", body: {
          item_id: itemId, item_type: typ,
          name: (vorschau && vorschau.name) || itemId,
          img_url: (vorschau && vorschau.img_url) || "",
          bricklink_url: bl,
        }});
        toast(tr("Auf die Wunschliste gesetzt ⭐"));
        wantBtn.remove();
      } catch (e) { toast(e.message); wantBtn.disabled = false; }
    });
  }
}

function wireFigActions(out, figs) {
  out.querySelectorAll("[data-fig-add]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const f = figs[Number(btn.dataset.figAdd)];
      const area = btn.closest("[data-fig-actions]");
      const orig = area.innerHTML;
      // Derselbe Schritt wie auf der Trefferkarte im Scan: Ein Tipp auf den
      // Zustand nimmt auf, Abbrechen ist ein rotes ✕ (seit 2.88.37 – vorher
      // ein schwarzes, als einzige Stelle der App).
      area.innerHTML = `
        <button class="mini-btn add" data-fc="used"
          title="${esc(tr("Als gebraucht aufnehmen"))}">${esc(tr("Gebraucht"))}</button>
        <button class="mini-btn add" data-fc="new"
          title="${esc(tr("Als neu aufnehmen"))}">${esc(tr("Neu"))}</button>
        <button class="mini-btn zust-abbruch" data-fcx
          title="${esc(tr("Abbrechen"))}" aria-label="${esc(tr("Abbrechen"))}">✕</button>`;
      area.querySelector("[data-fcx]").addEventListener("click", () => {
        area.innerHTML = orig;
        wireFigActions(out, figs);
      });
      area.querySelectorAll("[data-fc]").forEach((b) => {
        b.addEventListener("click", async () => {
          b.disabled = true;
          try {
            const res = await api("/collection", { method: "POST", body: {
              item_id: f.item_id, item_type: "minifig", name: f.name,
              img_url: f.img_url, bricklink_url: f.bricklink_url,
              condition: b.dataset.fc,
            }});
            toast(res.merged
              ? tr("Schon vorhanden – Anzahl erhöht (jetzt {n}×)", { n: res.quantity })
              : tr("Zur Sammlung hinzugefügt ✔ ({zustand})",
                  { zustand: b.dataset.fc === "new" ? tr("Neu") : tr("Gebraucht") }));
            area.innerHTML = orig;
            wireFigActions(out, figs);
            markFigOwnership(out, figs);
          } catch (e) {
            toast(e.message);
            b.disabled = false;
          }
        });
      });
    });
  });
  out.querySelectorAll("[data-fig-want]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const f = figs[Number(btn.dataset.figWant)];
      btn.disabled = true;
      try {
        const res = await api("/wanted", { method: "POST", body: {
          item_id: f.item_id, item_type: "minifig", name: f.name,
          img_url: f.img_url, bricklink_url: f.bricklink_url,
        }});
        if (res.exists) toast("Steht schon auf der Wunschliste ⭐");
        else if (res.owned > 0) toast(tr("Gemerkt ⭐ (hast du schon {n}×)", { n: res.owned }));
        else toast("Auf die Wunschliste gesetzt ⭐");
        markFigOwnership(out, figs);
      } catch (e) {
        toast(e.message);
      } finally {
        btn.disabled = false;
      }
    });
  });
}

function fmtPaidInput(v) {
  return v == null ? "" : v.toFixed(2).replace(".", ",");
}

function paidSrcIcon(it) {
  const date = it.paid_at
    ? new Date(it.paid_at * 1000).toLocaleDateString(dateLocale()) : "";
  return it.paid_source === "manual"
    ? `<span title="${esc(date ? tr("manuell eingetragen am {datum}", { datum: date }) : tr("manuell eingetragen"))}">✏️</span>`
    : `<span title="automatisch: BrickLink-Ø${date ? " vom " + date : ""}">⚙️</span>`;
}

/* Was der Artikel heute wert ist, gegen das Bezahlte.

   Der Betrag stand hier noch einmal, obwohl er direkt darüber im Feld
   „Bezahlt" steht – zweimal dieselbe Zahl untereinander. Jetzt beginnt die
   Zeile mit dem Wert; ohne Marktpreis bleibt sie leer, weil dann nur der
   Betrag von oben dastünde. */
function profitLine(it) {
  if (it.paid_price == null) return "";
  const value = unitValue(it) ? unitValue(it) * it.quantity : null;
  if (value == null) return "";
  const diff = value - it.paid_price;
  const cls = diff >= 0 ? "profit-pos" : "profit-neg";
  // **Ohne das Wort „Wert".** Es steht seit 2.70.0 als Beschriftung links
  // daneben; hier noch einmal hieße „Wert  Wert 11,31 €".
  // **Zwei Kacheln, kein Satz.** Bis 2.87.1 stand hier „773,84 € · +500,84 €"
  // in einer Zeile zwischen vier gleich lauten Zeilen. Seit dem Umbau auf
  // das große Bild stehen Wert und Gewinn als eigene Kacheln neben dem
  // Kaufpreis – die drei Zahlen, wegen derer man das Fenster öffnet.
  //
  // Die Kacheln entstehen **hier** und nicht im Aufbau, weil die
  // Verdrahtung an drei Stellen `[data-profit]` neu befüllt, wenn sich
  // Kaufpreis oder Menge ändern. Dieses Element steht auf `display:
  // contents`, damit die zwei Kacheln im Raster daneben landen.
  return `<div class="sb-kachel">
      <span class="sb-kachel-label">${esc(tr("Wert"))}</span>
      <span class="sb-kachel-zahl">${esc(fmtEur(value))}</span>
    </div>
    <div class="sb-kachel">
      <span class="sb-kachel-label">${esc(tr("Gewinn"))}</span>
      <span class="sb-kachel-zahl ${cls}">${diff >= 0 ? "+" : "−"}${esc(fmtEur(Math.abs(diff)))}</span>
    </div>`;
}

const TRASH_SVG = `<svg viewBox="0 0 24 24" width="18" height="18" `
  + `fill="none" stroke="currentColor" stroke-width="2.4" `
  + `stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">`
  + `<path d="M4 7h16"/><path d="M10 4h4a1 1 0 0 1 1 1v2H9V5a1 1 0 0 1 1-1z"/>`
  + `<path d="M6 7l1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13"/>`
  + `<path d="M10 11v6M14 11v6"/></svg>`;

/* Die Unterzeile der Karte steht auf zwei Zeilen: oben Nummer und Jahr,
   unten Zustand, Ø-Preis (mit Herkunfts-Flagge) und ggf. Set-Figuren. */
/* Das Thema im Kopf des Steckbriefs.

   **Ohne Stift, wo es aus der Nummer folgt.** `sw1213` ist Star Wars, da
   gibt es nichts zu entscheiden – an 910 Einträgen nachgesehen hat auch
   nie jemand etwas anderes gesetzt (29.08.2026). Bei eigenen Figuren,
   Teilen und unbekannten Kürzeln – 159 der 910 – weiß die App es nicht;
   dort bleibt der Stift die einzige Möglichkeit, und ohne Thema steht dort
   eine Einladung statt einer leeren Zeile. */
/* Das Thema im Kopf – und der Weg, es zu setzen, gleich daneben.

   **Kein Stift, wo das Thema feststeht.** `sw1213` ist Star Wars, da gibt
   es nichts zu entscheiden; seit 23.09.2026 zählen auch Sets und Teile aus
   dem Katalog dazu (`theme_auto`), denn deren Thema kommt automatisch über
   BrickLink. Vorher stand an jedem Set ein Stift für etwas, das schon
   richtig war.

   Übrig bleiben selbst angelegte Einträge (`fig-`, `manuell-`) – 159 von
   910 (29.08.2026). Ohne den Stift stünden die für immer ohne Thema.

   **Das Feld steht hier und nicht mehr unter „Einordnung".** Dort lag es
   seit dem Umbau auf einem anderen Blatt: Der Stift blendete die Zeile aus
   und ein Feld ein, das man nicht sehen konnte – es sah aus, als wäre das
   Thema verschwunden. */
function themaKopfzeile(it) {
  const fest = !!it.theme_auto;
  if (fest && !it.theme) return "";
  const wert = esc(it.theme || tr("Thema setzen"));
  const stift = fest ? "" : `<button class="thema-stift" data-thema-aendern
      title="${esc(tr("Thema ändern"))}"
      aria-label="${esc(tr("Thema ändern"))}">✏️</button>`;
  const feld = fest ? "" : `
    <div class="detail-row sb-thema-feld" data-thema-feld hidden>
      <input data-theme list="themen-liste" class="fix-input"
        placeholder="${esc(tr("z. B. Star Wars – leer = Ohne Thema"))}"
        value="${esc(it.theme || "")}" maxlength="60">
      <button class="mini-btn add" data-theme-save>${esc(tr("Setzen"))}</button>
    </div>`;
  return `<div class="sub sub-thema${it.theme ? "" : " ohne"}" data-thema-fest>
      <span class="thema-wert" data-thema-wert>${wert}</span>${stift}
    </div>${feld}`;
}

/* Set-Nummer zum Anzeigen (3.9.46): Die Endung „-1“ ist BrickLinks
   Zählung, nicht die LEGO-Nummer – „75060-1“ heißt auf der Packung „75060“.
   Nur die Anzeige: Datenbank, API, Abgleich, Links und Preise behalten die
   volle Nummer. Andere Endungen (75245-25) bleiben stehen. */
function nrZeigen(nr) {
  return String(nr ?? "").replace(/^(\d{3,7}[a-z]?)-1$/i, "$1");
}

function collSubId(it) {
  return `${nrZeigen(it.item_id)}${it.year > 0 ? " · " + it.year : ""}`;
}

function collSubMeta(it) {
  let s = it.condition === "new" ? tr("Neu") : tr("Gebraucht");
  if (unitValue(it)) s += " · Ø " + fmtEur(unitValue(it)) + fallbackFlagText(it);
  if (state.preisquelle === "hub" && it.item_type === "set" && unitValue(it)
      && it.price_updated_at
      && Date.now() / 1000 - it.price_updated_at > 26 * 3600) {
    const datum = new Date(it.price_updated_at * 1000)
      .toLocaleDateString(dateLocale());
    s += " · " + tr("Preisstand {datum}", { datum });
  }
  return s;
}

/* Vollständigkeit der Set-Figuren („👥 3/4 ✔") – steht auf einer eigenen
   Zeile, damit das Icon nicht am Zeilenende umbricht. */
function setFigsText(it) {
  if (it.item_type !== "set" || !it.figs_total) return "";
  return `👥 ${it.figs_owned}/${it.figs_total}`
    + `${it.figs_owned === it.figs_total ? " ✔" : ""}`;
}

function inSetLinks(raw) {
  const links = parseSetRefs(raw).map(({ no, qty, name }) => {
    return `<button class="set-link owned" data-jump-set="${esc(no)}">`
      + `✔ ${esc(name)} (${esc(nrZeigen(no))}${qty > 1 ? `, ${qty}×` : ""})</button>`;
  });
  if (links.length <= 1) return links.join("");
  return links[0]
    + `<span class="more-sets" hidden> · ${links.slice(1).join(" · ")}</span> `
    + `<button class="set-link more-toggle" data-more-sets>+${links.length - 1} weitere ▾</button>`;
}

/* „Nummer|Name|Anzahl“ – beim Steckbrief kommt seit 30.08.2026 als viertes
   Feld der Zustand des Sets dazu („…|2|new“). Wer blind das letzte Feld als
   Anzahl las, bekam „…(2nd edition)|2“ als Namen und keine Anzahl
   (Gesamttest 26.09.2026). Deshalb liest nur noch diese eine Stelle. */
function parseSetRefs(raw) {
  if (!raw) return [];
  return raw.split(";;").filter(Boolean).map((s) => {
    const parts = s.split("|");
    const zustand = ["new", "used"].includes(parts[parts.length - 1])
      ? parts.pop() : "";
    return { no: parts[0], qty: Number(parts[parts.length - 1]) || 1,
             name: parts.slice(1, -1).join("|"), zustand };
  });
}

/* Alle Sets einer Figur im Popup: eigene mit ✔ (Sprung in die Sammlung),
   fremde als BrickLink-Link. Die eigenen stehen sofort da, die vollständige
   Liste kommt von BrickLink nach (30-Tage-Cache). */
function renderFigSets(root, item) {
  const el = root.querySelector("[data-fig-sets]");
  if (!el) return;
  const owned = parseSetRefs(item.in_sets);

  const paint = (allSets) => {
    const seen = new Set();
    const links = [];
    owned.forEach((s) => {
      seen.add(s.no);
      links.push(`<button class="set-link owned" data-jump-set="${esc(s.no)}">`
        + `✔ ${esc(s.name)} (${esc(nrZeigen(s.no))}${s.qty > 1 ? `, ${s.qty}×` : ""})</button>`);
    });
    (allSets || []).forEach((s) => {
      if (seen.has(s.no)) return;
      seen.add(s.no);
      links.push(`<a class="set-link ext" href="https://www.bricklink.com/v2/catalog/catalogitem.page?S=${encodeURIComponent(s.no)}" target="_blank" rel="noopener">`
        + `${esc(s.name)} (${esc(nrZeigen(s.no))}${s.qty > 1 ? `, ${s.qty}×` : ""})</a>`);
    });
    if (!links.length) { el.hidden = true; return; }
    el.hidden = false;
    let html = `<span class="in-sets-label">${esc(tr("📦 Kommt vor in:"))}</span>`
      + links[0];
    if (links.length > 1) {
      html += `<span class="more-sets" hidden> · ${links.slice(1).join(" · ")}</span> `
        + `<button class="set-link more-toggle" data-more-sets>+${links.length - 1} weitere ▾</button>`;
    }
    el.innerHTML = html;
    el.querySelectorAll("[data-jump-set]").forEach((b) => {
      b.addEventListener("click", (ev) => {
        ev.stopPropagation();
        closeCardModal();
        jumpToSet(b.dataset.jumpSet);
      });
    });
    const mb = el.querySelector("[data-more-sets]");
    if (mb) {
      mb.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const span = el.querySelector(".more-sets");
        span.hidden = !span.hidden;
        mb.textContent = span.hidden
          ? `+${span.querySelectorAll(".set-link").length} weitere ▾` : "weniger ▴";
      });
    }
  };

  paint(null);   // eigene Sets sofort anzeigen
  // Ohne BrickLink-Schlüssel auch: Die Sets kommen zuerst aus der Teiledatei.
  if (item.item_type === "minifig"
      && !/^(fig-|manuell-|custom-)/.test(item.item_id)) {
    api(`/fig_sets/${encodeURIComponent(item.item_id)}`)
      .then((d) => paint(d.sets)).catch(() => { /* eigene bleiben stehen */ });
  }
}

async function jumpToSet(setNo) {
  /* **Erst die Felder, dann der Wechsel.** `showTab` stößt den Ladevorgang
     selbst an; stand das Suchfeld dabei noch leer, lief ein zweiter mit
     leerer Abfrage – und dessen Antwort kam zuletzt an. Das Set blitzte
     auf und wich der vollständigen Sammlung. */
  $("type-filter").value = "";
  $("search").value = setNo;
  await showTab("collection");
  const item = state.collection.find(
    (i) => i.item_id === setNo && i.item_type === "set");
  if (!item) { toast("Set nicht in der Sammlung gefunden"); return; }
  // Liegt das Set hinter dem ersten Block, ist seine Karte noch gar nicht da.
  karteSicherstellen(item.id);
  const card = $("collection-list").querySelector(`[data-id="${item.id}"]`);
  if (!card) return;
  const details = card.querySelector(".card-details");
  if (details && details.hidden) card.querySelector(".card-head").click();
  card.scrollIntoView({ behavior: "smooth", block: "start" });
  card.classList.add("flash");
  setTimeout(() => card.classList.remove("flash"), 1600);
}

function unitValue(it) {
  return it.condition === "new"
    ? (it.price_new ?? it.price_used)
    : (it.price_used ?? it.price_new);
}

/* Eine Preiszeile: das gelbe Schild links, alles andere in einer eigenen
   Spalte daneben (`.price-wert`). Bricht dort etwas um, bleibt es unter dem
   Preis eingerückt – bis 2.90.17 rutschte „· 13× verkauft 🇩🇪“ auf dem
   Handy an den linken Rand unter das Schild (gemeldet am 26.09.2026). Die
   Verkaufszahl samt Fahne steht in `.price-sold`; auf schmalen Schirmen
   bekommt sie grundsätzlich eine eigene Zeile. */
function priceLine(label, d) {
  if (!d || !d.avg) {
    return `<div class="price-row"><span class="price-tag">${label}</span>`
      + `<span class="price-wert">${esc(tr("keine Verkäufe"))}</span></div>`;
  }
  const range = (d.min != null && d.max != null)
    ? ` <span class="price-range">(${fmtEur(d.min)} – ${fmtEur(d.max)})</span>` : "";
  const sold = d.times_sold != null
    // Das Leerzeichen *vor* dem Block ist die Umbruchstelle: Passt die
    // Verkaufszahl nicht mehr, wandert sie als Ganzes in die nächste Zeile,
    // die Spanne bleibt beim Preis.
    ? ` <span class="price-sold"><span class="price-sep">·\u00a0</span>`
      + `${esc(tr("{n}× verkauft", { n: d.times_sold }))}${scopeFlagHtml(d)}</span>`
    : scopeFlagHtml(d);
  return `<div class="price-row"><span class="price-tag">${label}</span>`
    + `<span class="price-wert"><strong>Ø ${fmtEur(d.avg)}</strong>${range}${sold}`
    + `</span></div>`;
}

/** „ab X € zu haben" – das billigste aktuelle Angebot.
 *
 * Bewusst eine **eigene Zeile** unter dem Verkaufspreis und nicht daneben:
 * Es sind zwei verschiedene Zahlen, und nebeneinander gestellt liest man
 * sie als Spanne desselben Werts.
 */
function angebotLine(label, d) {
  if (!d || d.min == null) return "";
  const stueck = d.angebote
    ? ` <span class="price-menge"><span class="price-sep">·\u00a0</span>`
      + `${esc(tr("{n} im Angebot", { n: d.angebote }))}${scopeFlagHtml(d)}</span>`
    : scopeFlagHtml(d);
  return `<div class="price-row angebot"><span class="price-tag">${label}</span>`
    + `<span class="price-wert">${esc(tr("ab"))} <strong>${fmtEur(d.min)}</strong>`
    + `${stueck}</span></div>`;
}

/** Beide Zustände als Angebotszeilen, mit erklärender Fußnote. */
function angebotBlock(stock) {
  if (!stock) return "";
  const zeilen = angebotLine(tr("Neu"), stock.new)
               + angebotLine(tr("Gebraucht"), stock.used);
  if (!zeilen) return "";
  return zeilen + `<div class="price-note">`
    + esc(tr("Billigstes Angebot gerade jetzt (BrickLink) – kein Verkaufswert"))
    + `</div>`;
}

/** Trägt „ab X €" in die Zeilen einer Liste nach.
 *
 * **Ein Aufruf für die ganze Liste**, nicht einer je Zeile: Fünfzig
 * Einzelanfragen wären fünfzig Runden zum Server und ein Zappeln in der
 * Anzeige. Gesucht werden die Zeilen an ihrem `data-info` — das tragen
 * Wunschliste und Einkaufslisten gleichermaßen, also deckt eine Funktion
 * beide ab.
 *
 * **Je Zeile ein Zustand – der, den die Zeile trägt** (`data-zustand`):
 * Eine neue Figur mit „ab 2,70 € gebraucht“ daneben führt in die Irre.
 * Wo eine Zeile keinen Zustand hat (Wunschliste), wird gebraucht geholt –
 * fast immer der günstigste Einstieg. Beide Zustände je Zeile wären der
 * doppelte Verbrauch am BrickLink-Tageslimit.
 *
 * Läuft nachträglich und still: Schlägt es fehl, bleibt die Liste, wie sie
 * ist — die Angebotspreise sind eine Zugabe, kein Inhalt.
 */
async function angeboteEintragen(container) {
  // In Nupplo für Windows nur im Steckbrief: Für ganze Listen verdoppelten
  // die „ab“-Preise die Abrufe am Tageslimit des Geräts (25.11.2026).
  if (!state.angebote || !container || state.desktop) return;
  const zeilen = [...container.querySelectorAll("[data-info]")];
  const gesucht = new Map();
  zeilen.forEach((el) => {
    const [typ, nr] = (el.dataset.info || "").split("|");
    // Eigene Figuren ohne Katalognummer haben dort nichts zu suchen.
    if (!nr || /^(fig-|manuell-|custom-)/.test(nr)) return;
    const z = el.dataset.zustand === "new" ? "N" : "U";
    gesucht.set(`${typ}:${nr}:${z}`, { item_type: typ, item_no: nr, condition: z });
  });
  if (!gesucht.size) return;

  const alle = [...gesucht.values()];
  const treffer = {};
  for (let i = 0; i < alle.length; i += 60) {
    try {
      const res = await api("/prices/angebote",
        { method: "POST", body: { items: alle.slice(i, i + 60) } });
      Object.assign(treffer, res.angebote || {});
    } catch (e) {
      return;                       // still aufgeben, nichts kaputtmachen
    }
  }

  zeilen.forEach((el) => {
    const [typ, nr] = (el.dataset.info || "").split("|");
    const z = el.dataset.zustand === "new" ? "N" : "U";
    const d = treffer[`${typ}:${nr}:${z}`];
    if (!d || d.min == null) return;
    if (el.querySelector(".angebot-badge")) return;   // nicht doppelt
    const span = document.createElement("span");
    span.className = "angebot-badge";
    span.title = tr("Billigstes Angebot gerade jetzt (BrickLink) – kein Verkaufswert");
    span.textContent = z === "N" ? tr("ab {p} neu", { p: fmtEur(d.min) })
      : tr("ab {p} gebraucht", { p: fmtEur(d.min) });
    (el.querySelector(".sub") || el).appendChild(span);
  });
}

const ANSICHT_KEY = "bf_ansicht";

function showTab(name) {
  // „live“ ist keine eigene Seite, sondern Scannen im Live-Modus – wie in
  // der Mac-App, wo derselbe Scan-Bildschirm mit `bildschirm: true` läuft
  // (07.11.2026: „in der Menüleiste links, genau so wie in der
  // Mac-App“). Erkennung, Treffer und Knöpfe sind damit dieselben.
  const live = name === "live";
  if (live) name = "scan";
  ["scan", "collection", "lists", "stats", "hub", "settings"].forEach((t) => {
    $("view-" + t).hidden = t !== name;
  });
  $("view-scan").classList.toggle("live-modus", live);
  spur("Ansicht: " + (live ? "live" : name));
  try { localStorage.setItem(ANSICHT_KEY, name); } catch (_) { /* egal */ }
  sammlungFreigeben(name);
  listenFreigeben(name);
  // Wer den Scan-Tab verlässt, braucht das entpackte Foto nicht mehr. Es
  // liegt außerhalb des JS-Speichers und taucht in keiner Messung auf –
  // umso wichtiger, es an einer klaren Grenze loszuwerden.
  //
  // **Dasselbe gilt für die Reihum-Fläche.** Sie trägt das Foto in voller
  // Auflösung – bei 12 Megapixeln rund 49 MB – und blieb bisher liegen,
  // sobald „Weitersuchen" angeboten wurde. Wer dann durch die Ansichten
  // ging und den Tab in den Hintergrund schob, trug sie die ganze Zeit mit.
  //
  // Nicht anfassen, solange die Suche läuft: Die Schleife zeichnet aus
  // genau dieser Fläche, und eine Fläche der Größe null liefert nichts.
  neuladenNachholen();
  if (name !== "scan") {
    // **Auch die Kamera – und zwar sofort.** Sie liefe sonst hinter einer
    // anderen Ansicht weiter, zöge Strom und ließe die Leuchte am Gerät
    // an. Der Nachlauf aus `kameraSchliessen` gilt hier ausdrücklich
    // nicht: Wer in die Sammlung wechselt, fotografiert gerade nicht.
    kameraSchliessen(true);
    arbeitBildFreigeben();
    // Die Reihum-Fläche ist mit rund 4 MB kein Riese, blieb aber liegen,
    // sobald „Weitersuchen" angeboten wurde – und dann durch alle
    // Ansichten und in den Hintergrund mit. Weg an derselben Grenze.
    if (!reihumLaeuft) reihumAufraeumen();
  }
  document.querySelectorAll(".tab").forEach((b) =>
    b.classList.toggle("active", b.dataset.tab === (live ? "live" : name)));
  letzterStand = null;           // frisch geladen ist per Definition aktuell
  /* **Der Ladevorgang wird zurückgegeben**, damit ein Aufrufer darauf warten
     kann. `jumpToSet` brauchte das: Es lud sonst ein zweites Mal, und die
     beiden Läufe kamen sich in die Quere. */
  let geladen;
  if (name === "collection") geladen = loadCollection(true);
  if (name === "lists") showListsTab(listsTab);
  if (name === "stats") loadStats();
  if (name === "hub") loadHubView();
  else updatePolling();          // außerhalb des Tausch-Tabs ruhiger takten
  if (name === "settings") { loadSettings(); katThemenLadenAlle(); ladeAbgleich(); }
  return geladen;
}

/* Die Sammlung ist mit Abstand die größte Ansicht: bei 815 Einträgen rund
   14.700 Elemente und ebenso viele Bilder. Bisher blieb das alles im
   Dokument stehen, auch wenn man längst in der Statistik war – gemessen bei
   5.000 Einträgen: 86.753 Elemente, dauerhaft. Wachsen tut das nicht, aber
   es ist der Sockel, auf dem jeder weitere Verbrauch aufsetzt.

   Beim Verlassen wird die Liste deshalb geleert. Die Daten bleiben in
   `state.collection`; beim Zurückkommen baut `loadCollection` sie neu auf. */
function sammlungFreigeben(neuerTab) {
  if (neuerTab === "collection") return;
  const liste = $("collection-list");
  if (!liste || !liste.firstChild) return;
  if (bgBeobachter) bgBeobachter.disconnect();
  liste.innerHTML = "";
}

/* Dasselbe für die Listen – dort fehlte es noch.

   Aus einem eingeschickten Verlauf: Nach einem Blick in die Einkaufslisten
   standen **4631 Elemente und 310 Bilder** im Dokument, und sie blieben dort
   auch nach dem Weiterklicken in Sammlung, Statistik und Einstellungen –
   fast eine Stunde lang unverändert, bis der Tab starb. Eine Ansicht, die
   niemand mehr sieht, muss nicht im Dokument stehen.

   Beim Zurückkommen baut `showListsTab` sie ohnehin neu auf (jeder Wechsel
   in den Tab lädt frisch), es geht also nichts verloren. */
function listenFreigeben(neuerTab) {
  if (neuerTab === "lists") return;
  ["lists-container", "archive-container", "wanted-list"].forEach((id) => {
    const box = $(id);
    if (box && box.firstChild) box.innerHTML = "";
  });
}

/* Wünsche, Einkaufslisten und Archiv liegen in einem Tab.

   Vorher waren es zwei Einträge in der Leiste für dieselbe Frage – „was will
   ich noch, was nehme ich mit?" –, und das Archiv war ein Knopf, der
   dieselben Karten mit anderem Symbol zeigte. Als eigener Reiter ist es auf
   einen Blick etwas anderes. */
let listsTab = "wanted";

function showListsTab(name) {
  // Sind Einkaufslisten ausgeblendet, gibt es dort nichts zu sehen. Der
  // Katalog hängt nicht daran – er ist auch ohne Einkaufslisten da.
  if (name !== "wanted" && name !== "katalog" && $("listtab-shop").hidden) {
    name = "wanted";
  }
  listsTab = name;
  state.showArchive = name === "archive";
  ["wanted", "shop", "archive", "katalog"].forEach((t) => {
    $("listpane-" + t).hidden = t !== name;
  });
  document.querySelectorAll("[data-listtab]").forEach((b) =>
    b.classList.toggle("sel", b.dataset.listtab === name));
  if (name === "katalog") katalogReiterOeffnen();
  else if (name === "wanted") loadWanted();
  else loadLists();
}

/* Tausch-Tab nur zeigen, wenn diese Instanz mit dem Hub verbunden ist. */
function updateHubTab() {
  const tab = $("tab-hub");
  if (!tab) return;
  tab.hidden = !state.hubConnected;
  if (tab.hidden && !$("view-hub").hidden) showTab("scan");
}

/* Nach dem Zurückkommen (Tab/App wieder im Vordergrund) sofort nachsehen,
   statt bis zum nächsten Takt zu warten. */
/* Zurück am Tab: nachsehen, ob sich etwas geändert hat.

   Bisher wurde nur das Tausch-Netzwerk abgefragt – die Ansicht selbst blieb
   auf dem Stand von vorhin. Das fällt auf, sobald **mehr als ein Weg** in
   die Daten führt: das Handy eines Familienmitglieds, ein zweiter Tab, oder
   ein Werkzeug, das über die Schnittstelle etwas auf eine Einkaufsliste
   legt. Man sah dann eine Liste, die es so nicht mehr gab.

   Nur, wenn der Tab wirklich eine Weile weg war: Wer zwischen zwei Fenstern
   hin- und herklickt, soll nicht bei jedem Klick ein Neuladen auslösen. */
const AUFFRISCH_PAUSE = 4000;
let zuletztWeg = 0;

document.addEventListener("visibilitychange", () => {
  if (document.hidden) { zuletztWeg = Date.now(); return; }
  if (state.hubConnected) pollTrades();
  if (Date.now() - zuletztWeg < AUFFRISCH_PAUSE) return;
  ansichtAuffrischen();
});

/* Die gerade offene Ansicht neu laden – ohne die Ladeanzeige, damit es
   nicht flackert, und ohne den Scan-Tab: Dort steht ein Foto samt Treffern,
   das niemand verlieren will, nur weil er kurz woanders war. */
async function ansichtAuffrischen() {
  if (!state.token) return;
  // Wer gerade ein Popup offen hat, arbeitet daran. Ein Neuaufbau nimmt ihm
  // die Karten unter den Füßen weg – `renderCollection` schließt das Popup
  // dabei mit. Also warten, bis es zu ist.
  if (document.getElementById("card-modal")) { auffrischenOffen = true; return; }
  auffrischenOffen = false;
  const offen = document.querySelector(".tab.active");
  const name = offen && offen.dataset.tab;
  if (name === "collection") await mitPlatz(loadCollection);
  else if (name === "lists") showListsTab(listsTab);
  else if (name === "stats") loadStats();
}

let auffrischenOffen = false;

/* Ein aufgeschobenes Auffrischen nachholen, sobald das Popup zu ist.

   Über eine Runde Verzögerung, weil `closeCardModal` auch am Anfang von
   `openCardModal` steht: Wer von einem Popup ins nächste geht, soll nicht
   dazwischen einen Neuaufbau bekommen. Ist gleich wieder eins offen, bleibt
   der Merker stehen – sonst ginge die Änderung ganz verloren, denn der
   Fingerabdruck gilt schon als gesehen. */
function auffrischenNachholen() {
  if (!auffrischenOffen) return;
  setTimeout(() => {
    if (document.getElementById("card-modal")) return;
    auffrischenOffen = false;
    ansichtAuffrischen();
  }, 0);
}

/* Neu laden, ohne den Platz in der Liste zu verlieren.

   Die Sammlung baut sich blockweise auf (`kartenNachschub`), und ein
   Neuaufbau fängt wieder beim ersten Block von 60 Karten an. Die Seite wird
   damit kurz sehr kurz – der Browser setzt das Fenster nach oben, und wer
   bei Nummer 300 stand, sah danach den Anfang.

   Ausgelöst wurde das nicht nur, wenn jemand etwas anlegt: auch beim bloßen
   Zurückkommen aus einem anderen Fenster und nach jedem Preisabruf, der
   einen Kaufpreis nachträgt – denn dessen Summe steckt im Fingerabdruck.

   Deshalb wird gemerkt, wie viele Karten im Dokument standen und wo das
   Fenster stand. Danach werden ebenso viele Karten nachgeschoben und der
   Platz wieder eingenommen. */
/* Nach einer Änderung neu laden – ohne den Platz zu verlieren.

   Für alles, was einen Eintrag ändert und danach die Liste braucht: löschen,
   Nummer richtigstellen, Thema setzen, Benachrichtigung übernehmen. Der
   nackte `loadCollection()` warf hier dieselbe Stelle weg wie das
   Auffrischen – nur dass man die Änderung selbst ausgelöst hatte und
   trotzdem oben landete.

   **Nicht** hierfür: Sortierung, Suche, Filter. Dort steht danach etwas
   anderes in der Liste, und der Anfang ist die richtige Stelle. */
function sammlungAuffrischen() {
  return mitPlatz(loadCollection);
}

/* Neu laden, aber erst wenn das Popup zu ist.

   Ein Thema zu setzen ändert bei Sortierung nach Thema die Gruppe – die
   Liste muss also neu. Mitten im Popup ist das der falsche Moment: Man hat
   gerade „Setzen" gedrückt und steht plötzlich ohne Popup da. Der Merker
   ist derselbe wie beim Takt, `closeCardModal` holt es nach. */
function auffrischenSpaeter() {
  if (document.getElementById("card-modal")) auffrischenOffen = true;
  else ansichtAuffrischen();
}

async function mitPlatz(laden) {
  const list = $("collection-list");
  const vorher = list ? list.querySelectorAll(".card").length : 0;
  const hoehe = window.scrollY;
  await laden();
  if (!list || !vorher || !hoehe) return;
  // `nachschubLaden` hängt je Aufruf einen Block an. Die Schranke bremst
  // nur den Unfug – bei leerer Liste liefert der Aufruf nichts mehr nach.
  let schutz = 100;
  while (list.querySelectorAll(".card").length < vorher
         && nachschubLaden && schutz-- > 0) nachschubLaden();
  window.scrollTo(0, hoehe);
  // Bilder kommen nachträglich und können die Höhe noch verschieben.
  requestAnimationFrame(() => window.scrollTo(0, hoehe));
}

/* ------------------------------------------------- Von selbst mitbekommen

   Auf den Fensterwechsel zu warten reicht nicht, wenn zwei Fenster
   nebeneinander liegen: Wer aus einem Werkzeug heraus etwas auf eine Liste
   legt und dabei die App im Blick hat, will nicht erst hin- und herklicken
   müssen.

   Deshalb fragt die App alle paar Sekunden einen **Fingerabdruck** der Daten
   ab – eine Handvoll Zahlen, kein Datenbestand. Nur wenn der sich ändert,
   wird die offene Ansicht neu geladen. Das kostet fast nichts und wirkt
   trotzdem sofort. */
const STAND_TAKT = 5000;
let standTimer = null;
let letzterStand = null;

async function standPruefen() {
  if (!state.token || document.hidden) return;
  const offen = document.querySelector(".tab.active");
  const name = offen && offen.dataset.tab;
  // Nur dort, wo ein Neuladen überhaupt etwas ändert.
  if (!["collection", "lists", "stats"].includes(name)) return;
  let jetzt;
  try {
    jetzt = await api("/stand");
  } catch (_) {
    return;                       // Server kurz weg – beim nächsten Mal
  }
  // Statistik hängt an der Sammlung, Listen an ihrem eigenen Abschnitt.
  //
  // **Die Wunschliste zählt auf dem Listen-Tab mit.** Sie steht im selben
  // Tab, verglichen wurden aber nur die Einkaufslisten: Was der Live-Scanner
  // auf eine Liste legte, erschien sofort, was er merkte oder wieder von der
  // Wunschliste nahm, erst nach dem nächsten Neuladen (25.09.2026). Der
  // Server liefert ihren Fingerabdruck längst mit.
  const schluessel = name === "lists" ? "lists"
    : name === "stats" ? "collection" : "collection";
  const wert = name === "lists"
    ? jetzt.lists + "#" + (jetzt.wanted || "")
    : jetzt[schluessel];
  // `letzterStand && …` gäbe **null** zurück, wenn noch nichts gemerkt ist –
  // und `null !== undefined` ist wahr. Damit galt jeder erste Blick nach
  // einem Ansichtswechsel als Änderung, und die gerade frisch geladene
  // Ansicht lud sofort ein zweites Mal. Bei einer Sammlung mit hundert
  // Bildern ist das kein Schönheitsfehler.
  const vorher = letzterStand ? letzterStand[name] : undefined;
  letzterStand = { ...(letzterStand || {}), [name]: wert };
  if (vorher !== undefined && vorher !== wert) {
    spur("Daten haben sich geändert – lade neu");
    ansichtAuffrischen();
  }
}

function standTaktStarten() {
  clearInterval(standTimer);
  standTimer = setInterval(standPruefen, STAND_TAKT);
}

/* Das Code-Feld beim Anmelden: sechs Ziffern aus der Authenticator-App –
   oder ein Rettungscode, der Buchstaben hat und die volle Tastatur braucht. */
function totpFeldAls(rettung) {
  const f = $("totp-code");
  f.inputMode = rettung ? "text" : "numeric";
  f.autocomplete = rettung ? "off" : "one-time-code";
  f.autocapitalize = "none";
  f.placeholder = rettung ? "xxxx-xxxx-xxxx" : "123456";
  $("btn-totp-rettung").hidden = rettung;
  if (rettung) { f.blur(); f.focus(); }   // damit das Handy die Tastatur tauscht
}

/* Escape schließt das oberste Tausch-Fenster. */
document.addEventListener("keydown", (ev) => {
  if (ev.key !== "Escape") return;
  if (!$("report-overlay").hidden) { closeReport(); return; }
  if (!$("interest-overlay").hidden) { closeInterest(); return; }
  if (!$("trade-overlay").hidden) closeTrade();
});

/* ---------------------------------------------------------------- Login */
async function refreshMe() {
  try {
    const me = await api("/me");
    state.user = { username: me.username, is_admin: me.is_admin,
      is_dealer: me.is_dealer, sortPref: me.sort_pref || "added" };
    applySortPref();
    localStorage.setItem("bf_user", JSON.stringify(state.user));
    applyServerTheme(me);
  } catch (_) { /* 401 wird von api() behandelt */ }
  updateListsTab();
  updateManualListBtn();
  checkForUpdate(false).then((info) => {
    if (info && info.update_available && !state.updateToastShown) {
      state.updateToastShown = true;
      toast(tr("⬆️ Update v{v} verfügbar – Details im Mehr-Tab", { v: info.latest }));
    }
  });
}

/* Der Tab ist immer da – die Wünsche gibt es ja immer. Ob es *Einkaufslisten*
   zu sehen gibt, entscheidet dagegen weiter der Bestand: Wer keine führt,
   soll auch keine leeren Reiter vor sich haben. */
async function updateListsTab() {
  const shop = $("listtab-shop");
  const arch = $("listtab-archive");
  if (!shop) return;
  let zeigen = !!(state.user && state.user.is_dealer);
  if (!zeigen) {
    try {
      const data = await api("/lists");
      zeigen = !!(data.lists && data.lists.length);
    } catch (_) { zeigen = false; }
  }
  shop.hidden = arch.hidden = !zeigen;
  if (!zeigen && listsTab !== "wanted" && !$("view-lists").hidden) {
    showListsTab("wanted");
  }
}

/* Titel der App inkl. Anzeigename – auch für Kopfzeilen im Druck.
   Ohne gesetzten Namen heisst sie schlicht „Dein Nupplo"; frueher stand
   dort ein fester Vorname, den jede fremde Installation mitschleppte. */
/* „Svens Nupplo“ mit Apostroph wie bisher – aber bei einem Namen auf
   s, ß, x oder z nur der Apostroph: „Lukas' Nupplo“, wie es der
   Hinweis im Assistenten verspricht (nicht „Lukas's“). */
function besitzTitel(name) {
  return name + (/[sßxz]$/i.test(name) ? "'" : "'s") + " Nupplo";
}

function appTitle() {
  return state.ownerName ? besitzTitel(state.ownerName) : "Dein Nupplo";
}

function applyOwnerName(name) {
  // **Auch der leere Name ist ein Name.** Vorher stand hier ein frühes
  // `return`: Wer keinen setzte, behielt den festen Vornamen aus der Vorlage im Logo
  // und „'s Nupplo" im Reiter – auf jeder frischen Installation.
  state.ownerName = name || "";
  document.querySelectorAll(".logo-name").forEach((el) => {
    el.textContent = state.ownerName.toUpperCase();
  });
  document.title = appTitle();
}

function showLogin() {
  $("view-login").hidden = false;
  $("app").hidden = true;
  // Ein angefangener zweiter Anmeldeschritt gehört zurückgesetzt – sonst
  // stünde nach dem Abmelden noch das Code-Feld von vorhin da.
  totpChallenge = "";
  if ($("totp-box")) $("totp-box").hidden = true;
  checkSetup();
}

async function checkSetup() {
  try {
    const s = await api("/setup");
    applyOwnerName(s.owner_name);
    // **Die eigene Wahl auf diesem Gerät geht vor.** Angemeldet gilt
    // `data.theme || defaultTheme` – auf dem Anmeldebogen kennt die App
    // den Benutzer noch nicht, wohl aber das zuletzt hier benutzte
    // Design. Stand nur der Instanz-Standard, setzte `theme-boot.js` beim
    // Zeichnen erst richtig Dunkel und diese Zeile eine Zehntelsekunde
    // später wieder Hell – genau das Aufblitzen, gegen das theme-boot.js
    // überhaupt geschrieben wurde (22.09.2026, beim Startbildschirm
    // aufgefallen).
    let eigenes = "";
    try { eigenes = localStorage.getItem("bf_theme") || ""; } catch (_) { /* egal */ }
    if (!eigenes && s.default_theme) applyTheme(s.default_theme);
    // Diese Abfrage läuft nebenher. Steht inzwischen der zweite
    // Anmeldeschritt auf dem Schirm, darf sie den Anmeldebogen nicht
    // wieder darüberlegen – sonst stünden beide Kästen gleichzeitig da.
    const im2fa = $("totp-box") && !$("totp-box").hidden;
    $("setup-box").hidden = !s.needed;
    $("login-box").hidden = s.needed || im2fa;
    if (s.needed) $("setup-user").focus();
  } catch (_) {
    const im2fa = $("totp-box") && !$("totp-box").hidden;
    $("setup-box").hidden = true;
    $("login-box").hidden = !!im2fa;
  }
}

async function doSetup() {
  const err = $("setup-error");
  err.hidden = true;
  const username = $("setup-user").value.trim();
  const p1 = $("setup-pass").value;
  const p2 = $("setup-pass2").value;
  if (username.length < 2) {
    err.textContent = tr("Bitte einen Benutzernamen eingeben (mind. 2 Zeichen)");
    err.hidden = false;
    return;
  }
  if (p1.length < 8) {
    err.textContent = tr("Das Passwort braucht mindestens 8 Zeichen");
    err.hidden = false;
    return;
  }
  if (p1 !== p2) {
    err.textContent = tr("Die Passwörter stimmen nicht überein");
    err.hidden = false;
    return;
  }
  $("btn-setup").disabled = true;
  try {
    const data = await api("/setup", { method: "POST",
      body: { username, password: p1 } });
    state.token = data.token;
    state.user = { username: data.username, is_admin: data.is_admin,
      is_dealer: data.is_dealer, sortPref: data.sort_pref || "added" };
    applySortPref();
    localStorage.setItem("bf_token", data.token);
    localStorage.setItem("bf_user", JSON.stringify(state.user));
    // Die Sprache, die beim Anlegen gewählt wurde, gehört ins frische Profil –
    // sonst gilt sie nur auf diesem Gerät.
    state.user.lang = lang;
    try { await api("/me/lang", { method: "POST", body: { lang } }); }
    catch (_) { /* lokal gilt sie trotzdem */ }
    toast(tr("Willkommen, {name}! 🧱", { name: data.username }));
    wizPasswort = p1;
    startWizard();
  } catch (e) {
    err.textContent = e.message;
    err.hidden = false;
  } finally {
    $("btn-setup").disabled = false;
  }
}

/* Umzug: Sicherung einspielen, bevor es ein Konto gibt. Danach meldet man
   sich mit den Zugangsdaten aus der Sicherung an – ein hier angelegtes
   Konto würde vom Einspielen ohnehin gleich wieder überschrieben. */
async function setupSicherungEinspielen(file) {
  const err = $("setup-error");
  err.hidden = true;
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch (_) {
    err.textContent = tr("Datei ist kein gültiges JSON");
    err.hidden = false;
    return;
  }
  const wann = data.created_at
    ? new Date(data.created_at * 1000).toLocaleString(dateLocale())
    : tr("unbekannt");
  const ok = await appDialog({
    titel: tr("Sicherung einspielen?"),
    text: tr("Sicherung vom {wann}. Konten und Sammlung kommen daraus – "
             + "danach meldest du dich mit deinem bisherigen Passwort an.",
             { wann }),
    ok: tr("Einspielen"),
  });
  if (!ok) return;
  const knopf = $("btn-setup-restore");
  knopf.disabled = true;
  try {
    const res = await api("/setup/restore", { method: "POST", body: data });
    const n = (res.restored && res.restored.collection) ?? "?";
    const bilder = (res.restored && res.restored.uploads) || 0;
    toast(tr("Sicherung eingespielt ✔ ({n} Sammlungseinträge)", { n })
      + (bilder ? tr(" · {n} eigene Bilder", { n: bilder }) : ""));
    // Der Anmeldebogen tritt an die Stelle des Assistenten – die Instanz
    // ist ab jetzt eingerichtet. Ohne Namen: Wer die Sicherung eingespielt
    // hat, kennt seine Zugangsdaten; auf den Bildschirm gehören sie nicht.
    $("setup-box").hidden = true;
    $("login-box").hidden = false;
    const hinweis = $("login-hint");
    if (hinweis) {
      hinweis.textContent = tr("Sicherung eingespielt – melde dich jetzt mit "
                               + "deinen bisherigen Zugangsdaten an.");
      hinweis.hidden = false;
    }
    $("login-user").focus();
  } catch (e) {
    err.textContent = e.message;
    err.hidden = false;
  } finally {
    knopf.disabled = false;
  }
}

/* ------------------------------------------- Einrichtungsassistent
   Läuft genau einmal, direkt nach dem Anlegen des Admin-Kontos. Jeder
   Schritt ist überspringbar – die App ist ohne Schlüssel benutzbar (Scannen
   braucht keinen), deshalb darf hier nichts blockieren. */

const WIZ_LAST = 8;
const WIZ_TFA = 7;              // der Schritt „Absichern mit Zwei-Faktor"
let wizStep = 1;
// Das Passwort vom Anlegen des Kontos – nur für den Schritt „Absichern",
// damit man es eine Minute später nicht noch einmal tippen muss. Liegt
// ausschließlich hier im Speicher und wird beim Ende des Assistenten
// geleert.
let wizPasswort = "";

function startWizard() {
  $("view-login").hidden = true;
  // Am eigenen Rechner ist die App beim Start schon sichtbar (das Konto
  // legt das Programm selbst an). Ohne das lag der Assistent über der
  // Seite und blieb dort, auch im Tab Sammlung (Probelauf 06.11.2026).
  // `endWizard` zeigt sie über `showApp` wieder.
  $("app").hidden = true;
  $("view-wizard").hidden = false;
  wizStep = 1;
  showWizStep();
  wireWizardOnce();
  ladeWizGebiet();
}

/* Welches Land steckt in den Browsereinstellungen? „en-GB" → GB. Ohne
   Länderteil bleibt nur die Sprache: Deutsch spricht für Deutschland,
   Englisch – mangels besserem Anhaltspunkt – für Großbritannien. */
function browserLand() {
  for (const l of navigator.languages || [navigator.language || ""]) {
    const teile = String(l).split("-");
    const land = teile.length > 1 ? teile[teile.length - 1].toUpperCase() : "";
    if (land.length === 2) return land;
  }
  const kurz = String(navigator.language || "de").slice(0, 2).toLowerCase();
  return kurz === "en" ? "GB" : kurz.toUpperCase();
}

/* Gebiet und Währung im Assistenten vorbelegen. Nichts wird hier gespeichert
   – erst „Weiter" schreibt die Auswahl weg. */
async function ladeWizGebiet() {
  try {
    const s = await api("/settings/price_region");
    const land = browserLand();
    const kennt = s.options.some((o) => o.value === land);
    const gebiet = s.region || (kennt ? land : "");
    const waehrung = s.currency !== "EUR" ? s.currency
      : (s.suggested[gebiet] || s.suggested[land] || "EUR");
    fuelleAuswahl($("wiz-region"), s.options, gebiet);
    fuelleAuswahl($("wiz-currency"), s.currencies, waehrung);
    // Land gewechselt? Dann die passende Währung mitziehen – wer bewusst
    // eine andere wählt, wird danach nicht mehr überstimmt.
    $("wiz-region").addEventListener("change", (ev) => {
      const w = s.suggested[ev.currentTarget.value];
      if (w) $("wiz-currency").value = w;
    });
  } catch (_) { /* ohne Liste bleibt der Schritt leer und überspringbar */ }
}

/* Der Block aus dem Profil zieht für den Schritt „Absichern" in den
   Assistenten und danach zurück. Eine Oberfläche, nicht zwei: Was dort
   behoben wird (der QR-Code etwa), gilt hier von selbst mit. */
function tfaBlockUmziehen(inDenAssistenten) {
  const block = $("tfa-block");
  if (!block) return;
  const ziel = inDenAssistenten ? $("wiz-tfa-platz") : $("tfa-heimat");
  if (block.parentElement !== ziel) ziel.appendChild(block);
  if (inDenAssistenten) {
    wireTfaOnce();
    ladeTfaStatus();
    if (wizPasswort && !$("tfa-pass").value) $("tfa-pass").value = wizPasswort;
  } else {
    $("tfa-pass").value = "";
  }
}

function showWizStep() {
  document.querySelectorAll("#view-wizard .wiz-step").forEach((el) => {
    el.hidden = Number(el.dataset.step) !== wizStep;
  });
  if (state.desktop) abgleichBlockUmziehen(wizStep === WIZ_TFA);
  else tfaBlockUmziehen(wizStep === WIZ_TFA);
  $("wiz-step-of").textContent = tr("Schritt {n} von {max}",
    { n: wizStep, max: WIZ_LAST });
  $("wiz-back").hidden = wizStep === 1;
  $("wiz-skip").hidden = wizStep === WIZ_LAST;
  $("wiz-next").textContent = wizStep === WIZ_LAST
    ? tr("Loslegen") : tr("Weiter");
  $("wiz-error").hidden = true;
}

function endWizard() {
  tfaBlockUmziehen(false);
  abgleichBlockUmziehen(false);
  wizPasswort = "";
  $("view-wizard").hidden = true;
  showApp();
}

/* Speichert, was der aktuelle Schritt eingesammelt hat. Leere Felder sind
   kein Fehler – dann wurde der Schritt eben nicht ausgefüllt. */
async function saveWizStep() {
  if (wizStep === 1) {
    const name = $("wiz-owner").value.trim();
    if (name) {
      await api("/settings/owner_name", { method: "POST", body: { name } });
      state.ownerName = name;
      applyOwnerName(name);
    }
  } else if (wizStep === 2) {
    const sel = $("wiz-region");
    if (sel && sel.options.length) {
      const res = await api("/settings/price_region", { method: "POST",
        body: { region: sel.value, currency: $("wiz-currency").value } });
      setCurrency(res.currency);
    }
    // Erst das Gebiet, dann die Quelle: Beim Wechsel auf den Preisdienst
    // lädt der Server sofort die Liste des eingestellten Gebiets.
    // „Erst mal keine Preise“ und nichts gewählt ändern nichts.
    // Ohne Schlüssel gibt es nichts zu speichern: Die Quelle folgt dem
    // Schlüssel. Mit Schlüssel nur, alle wie viele Stunden geholt wird.
    const wahl = document.querySelector('input[name="wiz-quelle"]:checked');
    const stunden = parseInt($("wiz-abruf-stunden").value, 10);
    if (wahl && wahl.value === "bricklink" && stunden >= 1) {
      await api("/settings/preisabruf", { method: "POST",
        body: { stunden } });
    }
  } else if (wizStep === 3 || wizStep === 4) {
    const fields = wizStep === 3
      ? { rebrickable_key: "wiz-rb" }
      : { bl_consumer_key: "wiz-bck", bl_consumer_secret: "wiz-bcs",
          bl_token: "wiz-bt", bl_token_secret: "wiz-bts" };
    const body = {};
    for (const [name, id] of Object.entries(fields)) {
      const v = $(id).value.trim();
      if (v) body[name] = v;
    }
    if (Object.keys(body).length) {
      const res = await api("/settings", { method: "PUT", body });
      state.bricklinkPrices = res.flags.bricklink_prices;
      state.bricklinkLookup = res.flags.bricklink_lookup;
      state.catalogSearch = res.flags.catalog_search;
    }
  } else if (wizStep === 6) {
    const invite_code = $("wiz-invite").value.trim();
    const display_name = $("wiz-hubname").value.trim();
    if (invite_code) {
      if (!display_name) throw new Error(tr("Bitte auch einen Anzeigenamen angeben."));
      await api("/hub/connect", { method: "POST",
        body: { invite_code, display_name } });
      state.hubConnected = true;
    }
  }
}

let wizWired = false;

/* Am eigenen Rechner (Nupplo für Windows) steht auf Schritt 7 statt
   „Absichern“ der Abgleich – beides im Markup, das CSS zeigt eines. */
function wizNaechster(schritt, richtung) {
  return schritt + richtung;
}

function wireWizardOnce() {
  if (wizWired) return;
  wizWired = true;

  // „Preise holen alle … Stunden“ nur mit eigenem Schlüssel.
  document.querySelectorAll('input[name="wiz-quelle"]').forEach((r) => {
    r.addEventListener("change", () => {
      $("wiz-abruf").hidden = r.value !== "bricklink" || !r.checked;
    });
  });

  $("wiz-owner").addEventListener("input", () => {
    // Vorschau zeigt den **fertigen Titel**, nicht den nackten Namen –
    // bei leerem Feld stand dort sonst „'s Nupplo".
    const roh = $("wiz-owner").value.trim();
    $("wiz-name-preview").textContent =
      roh ? besitzTitel(roh) : "Dein Nupplo";
  });

  $("wiz-next").addEventListener("click", async () => {
    const btn = $("wiz-next");
    btn.disabled = true;
    try {
      await saveWizStep();
      if (wizStep === WIZ_LAST) { endWizard(); return; }
      wizStep = wizNaechster(wizStep, 1);
      showWizStep();
    } catch (e) {
      $("wiz-error").textContent = e.message;
      $("wiz-error").hidden = false;
    } finally { btn.disabled = false; }
  });

  $("wiz-skip").addEventListener("click", () => {
    wizStep = Math.min(wizNaechster(wizStep, 1), WIZ_LAST);
    showWizStep();
  });
  $("wiz-back").addEventListener("click", () => {
    wizStep = Math.max(wizNaechster(wizStep, -1), 1);
    showWizStep();
  });
  $("wiz-quit").addEventListener("click", endWizard);

  $("wiz-test").addEventListener("click", async () => {
    const out = $("wiz-test-out");
    out.hidden = false;
    out.textContent = tr("Teste …");
    try {
      const r = await api("/settings/test", { method: "POST" });
      out.innerHTML = testZeilen(r).map(esc).join("<br>");
    } catch (e) { out.textContent = e.message; }
  });
}

/* Der Gruß zur Tageszeit – im Startbild unter der Wortmarke und in der
   Kopfleiste daneben. **Beide Stellen sprechen gleich** – und genauso wie
   die übrigen Nupplo-Oberflächen: Niemand soll zweimal verschieden gegrüßt
   werden. Ohne Namen – im Startbild vor der ersten Anmeldung –
   schlicht „Guten Morgen!“.

   Gesetzt wird er beim Öffnen und jedes Mal, wenn die App wieder nach vorn
   kommt: Eine morgens geöffnete Seite soll abends nicht „Guten Morgen“
   sagen. */
function grussText(stunde, mitName) {
  if (stunde >= 5 && stunde < 11) return mitName ? "Guten Morgen, {name}!" : "Guten Morgen!";
  if (stunde >= 11 && stunde < 18) return mitName ? "Hallo, {name}!" : "Hallo!";
  if (stunde >= 18 && stunde < 23) return mitName ? "Guten Abend, {name}!" : "Guten Abend!";
  return mitName ? "Noch wach, {name}?" : "Noch wach?";
}

/* Benutzernamen sind oft klein geschrieben („mia“) – in der Anrede groß.
   Wer sich „McFly“ nennt, bleibt so. */
function anrede(name) {
  const n = (name || "").trim();
  return n && n === n.toLowerCase() ? n.charAt(0).toUpperCase() + n.slice(1) : n;
}

/* Um den Jahreswechsel tritt der Festgruß an die Stelle der Tageszeit:
   „Guten Rutsch“ ab 27.12., wenn Weihnachten vorbei ist, „Gesundes neues
   Jahr“, solange das Kleeblatt im Logo steht. Er hängt am Fest aus
   `theme-boot.js` und nicht an eigenen Tagen, damit Bild und Gruß nie
   auseinanderlaufen. */
function festGruss(fest, d, mitName) {
  if (fest === "kleeblatt") return mitName ? "Gesundes neues Jahr, {name}!" : "Gesundes neues Jahr!";
  if (fest === "rakete" || (fest === "weihnachten" && d.getMonth() === 11 && d.getDate() >= 27)) {
    return mitName ? "Guten Rutsch, {name}!" : "Guten Rutsch!";
  }
  return "";
}

function grussFuer(name) {
  const n = anrede(name), jetzt = new Date();
  return tr(festGruss(setzeFest(), jetzt, !!n) || grussText(jetzt.getHours(), !!n), { name: n });
}

function setzeGruss() {
  const el = $("topbar-gruss");
  if (!el) return;
  const u = state.user && state.user.username;
  if (!u) { el.textContent = ""; return; }
  // In der Leiste ohne Namen: „Gesundes neues Jahr, Mia!“ würde am Handy
  // mitten im Wort abgeschnitten, und der Name steht rechts ohnehin.
  el.textContent = tr(festGruss(setzeFest(), new Date(), false)) || grussFuer(u);
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) setzeGruss();
});
setInterval(setzeGruss, 10 * 60 * 1000);

function showApp() {
  updateListsTab();
  updateManualListBtn();
  updateInstallCard();
  $("view-login").hidden = true;
  $("app").hidden = false;
  livescanLaden();
  $("whoami").textContent = state.user ? state.user.username : "";
  setzeGruss();
  api("/config").then((c) => {
    state.offerPercent = c.offer_percent || 60;
    state.bricklinkPrices = c.bricklink_prices;
    state.catalogSearch = c.catalog_search;
    schonendUebernehmen(c.schonend);
    state.bricklinkLookup = c.bricklink_lookup;
    state.ownerName = c.owner_name || "";
    applyOwnerName(state.ownerName);
    state.betreiberKontakt = c.betreiber_kontakt || "";
    rechtlichesAktualisieren();
    setCurrency(c.currency);
    state.hubConnected = !!c.hub_connected;
    state.kiSuche = !!c.ki_suche;
    // Übersetzt wird auch ohne Modell – siehe `such_uebersetzung`.
    state.uebersetzt = c.such_uebersetzung !== false;
    state.jedipedia = !!c.jedipedia;
    state.bauanleitung = c.bauanleitung || "aus";
    if ($("opt-bauanleitung")) $("opt-bauanleitung").value = state.bauanleitung;
    if ($("opt-jedipedia")) $("opt-jedipedia").checked = state.jedipedia;
    state.angebote = !!c.angebotspreise;
    if ($("opt-angebote")) $("opt-angebote").checked = state.angebote;
    state.brickmergePreise = !!c.brickmerge_preise;
    if ($("opt-brickmerge-preise")) {
      $("opt-brickmerge-preise").checked = state.brickmergePreise;
    }
    state.brickmergeBilder = !!c.brickmerge_bilder;
    if ($("opt-brickmerge-bilder")) {
      $("opt-brickmerge-bilder").checked = state.brickmergeBilder;
    }
    state.preisquelle = c.preisquelle || "bricklink";
    angeboteHinweis();
    updateHubTab();
    updatePolling();
    standTaktStarten();
    // Beim Öffnen einmal richtig nachsehen: `refreshUnread` allein liest nur
    // den zuletzt bekannten Stand aus der eigenen Datenbank – neue
    // Nachrichten lägen dann bis zum ersten Takt unbemerkt da.
    if (state.hubConnected) syncTrades(true).then(refreshUnread);
  }).catch(() => {});
  startUpdateWatch();
  // Den Katalog-Abzug nachsehen lassen, wie es die übrigen Oberflächen beim
  // Start auch tun. Der Server holt im Hintergrund nur, was sich geändert
  // hat, und höchstens alle 15 Minuten – hier wird auf nichts gewartet.
  api("/katalog/auffrischen", { method: "POST" }).catch(() => {});
  neueSetFigurenFragen();
  // **Vor** der Diagnose: Sie schreibt gleich in ihre Startzeile, was in der
  // Seite fremd ist – und das geht nur, wenn vorher feststeht, was von uns
  // stammt.
  eigeneKinderMerken();
  diagStarten();                 // setzt absturzZuvor
  initErrorReporting();
  loadNotifications();
  // Nach einem Abbruch dorthin zurück, wo man war. Bei einem normalen Start
  // bleibt es beim Scan-Tab – niemand will nach dem Öffnen in den
  // Einstellungen landen, nur weil er dort zuletzt etwas nachgesehen hat.
  let ansicht = "scan";
  if (absturzZuvor) {
    try {
      const gemerkt = localStorage.getItem(ANSICHT_KEY);
      if (gemerkt && ["scan", "collection", "lists", "stats", "hub",
        "settings"].includes(gemerkt)) ansicht = gemerkt;
    } catch (_) { /* egal */ }
  }
  showTab(ansicht);
  if (absturzZuvor) {
    entwurfHolen();
    if (ansicht !== "scan") toast(tr("Nach dem Abbruch wieder da, wo du warst."));
  }
}

async function doLogin() {
  const err = $("login-error");
  err.hidden = true;
  try {
    const data = await api("/login", {
      method: "POST",
      body: { username: $("login-user").value.trim(), password: $("login-pass").value },
    });
    // Zweiter Faktor eingeschaltet? Dann kommt statt der Sitzung nur eine
    // Zwischenmarke zurück, die allein den nächsten Schritt erlaubt.
    if (data.totp_required) {
      totpChallenge = data.challenge;
      $("login-pass").value = "";
      $("login-box").hidden = true;
      $("totp-box").hidden = false;
      $("totp-code").value = "";
      totpFeldAls(false);
      $("totp-code").focus();
      return;
    }
    uebernehmeAnmeldung(data);
    return;
  } catch (e) {
    err.textContent = e.message;
    err.hidden = false;
  }
}

/* Der zweite Schritt: Einmalcode oder Rettungscode. */
let totpChallenge = "";

function abbrechenTotp() {
  totpChallenge = "";
  $("totp-box").hidden = true;
  $("login-box").hidden = false;
  $("totp-error").hidden = true;
}

async function doTotpLogin() {
  const err = $("totp-error");
  err.hidden = true;
  const code = $("totp-code").value.trim();
  if (!code) return;
  try {
    const data = await api("/login/2fa", { method: "POST",
      body: { challenge: totpChallenge, code } });
    totpChallenge = "";
    $("totp-box").hidden = true;
    $("login-box").hidden = false;
    if (data.recovery_used) {
      toast(tr("Rettungscode verbraucht – noch {n} übrig", 
        { n: data.recovery_left }));
    }
    uebernehmeAnmeldung(data);
  } catch (e) {
    err.textContent = e.message;
    err.hidden = false;
    $("totp-code").select();
  }
}


/* ------------------------------------------- Zwei-Faktor im Profil

   Vier Zustände, die sich gegenseitig ausschließen: aus, gerade in
   Einrichtung, Rettungscodes anzeigen, an. */

async function ladeTfaStatus() {
  if (!$("tfa-off")) return;
  try {
    const s = await api("/me/2fa");
    zeigeTfa(s.active ? "an" : "aus", s);
    zeigeExtern(s.extern, s.active);
  } catch (_) { /* nicht angemeldet o. Ä. */ }
}

/* Zugriff ohne Portfreigabe (backend/connect.py). Admins schalten ihn in den
   Einstellungen ein; koppeln darf danach jeder im eigenen Profil. */
let connectVerdrahtet = false;
async function ladeConnect() {
  if (!connectVerdrahtet) {
    connectVerdrahtet = true;
    $("connect-an").addEventListener("change", async (ev) => {
      const an = ev.target.checked;
      try {
        await api("/connect", { method: "POST", body: { an } });
        $("connect-stand").textContent = an ? tr("⏳ Verbindet …") : tr("Aus.");
        $("connect-2fa-block").hidden = !an;
        // Die Leitung baut sich im Hintergrund auf – kurz danach den
        // echten Stand zeigen, samt Grund, falls der Vermittler abweist.
        if (an) setTimeout(ladeConnect, 3000);
      } catch (e) {
        ev.target.checked = !an;
        toast(e.message);
      }
    });
  }
  if (!$("connect-2fa").dataset.verdrahtet) {
    $("connect-2fa").dataset.verdrahtet = "1";
    $("connect-2fa").addEventListener("change", async (ev) => {
      const nur2fa = ev.target.checked;
      try {
        await api("/connect", { method: "POST", body: { nur_2fa: nur2fa } });
      } catch (e) {
        ev.target.checked = !nur2fa;
        toast(e.message);
      }
    });
  }
  try {
    const d = await api("/connect");
    $("connect-an").checked = d.an;
    $("connect-2fa").checked = !!d.nur_2fa;
    $("connect-2fa-block").hidden = !d.an;
    const el = $("connect-stand");
    if (!d.an) el.textContent = tr("Aus.");
    else if (d.verbunden) {
      el.textContent = tr("✅ Mit dem Vermittler verbunden seit {zeit}.", {
        zeit: new Date(d.seit * 1000).toLocaleString(dateLocale(),
          { day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit" }) });
    } else if (d.fehler) {
      el.textContent = tr("⏳ Noch nicht verbunden – {grund}", { grund: d.fehler });
    } else el.textContent = tr("⏳ Verbindet …");
    $("connect-id-zeile").hidden = !d.an || !d.instanz_id;
    $("connect-id").textContent = d.instanz_id || "";
  } catch (_) { /* Stand ist Zugabe – die Karte bleibt bedienbar */ }
}

let koppelnUhr = null, koppelnAbfrage = null, koppelnVerdrahtet = false;

function koppelnBeenden() {
  clearInterval(koppelnUhr);
  clearInterval(koppelnAbfrage);
  koppelnUhr = koppelnAbfrage = null;
  $("koppeln-code").hidden = true;
  $("koppeln-qr").innerHTML = "";
}

async function ladeKoppeln() {
  koppelnBeenden();
  $("koppeln-fehler").hidden = true;
  let d;
  try { d = await api("/connect"); } catch (_) { d = { an: false }; }
  $("koppeln-block").hidden = !d.an;
  if (!d.an) return;
  if (!koppelnVerdrahtet) {
    koppelnVerdrahtet = true;
    $("btn-koppeln").addEventListener("click", koppelnStarten);
    $("koppeln-liste").addEventListener("click", async (ev) => {
      const knopf = ev.target.closest("[data-entkoppeln]");
      if (!knopf) return;
      const ok = await frage(tr("Gerät entkoppeln?") + "\n\n" + tr("Es kommt danach von "
        + "unterwegs nicht mehr durch – auch nicht bis zur Anmeldung. Wieder koppeln geht jederzeit."),
        { gefahr: true, ok: tr("Entkoppeln") });
      if (!ok) return;
      try {
        await api("/connect/geraete/" + knopf.dataset.entkoppeln, { method: "DELETE" });
        zeigeGeraete();
      } catch (e) { toast(e.message); }
    });
  }
  zeigeGeraete();
}

async function zeigeGeraete() {
  let liste = [];
  try { liste = await api("/connect/geraete"); } catch (_) { return []; }
  const wann = (ts) => ts ? new Date(ts * 1000).toLocaleDateString(dateLocale(),
    { day: "numeric", month: "numeric", year: "2-digit" }) : "–";
  $("koppeln-liste").innerHTML = liste.map((g) => `
    <li>
      <span><b>${esc(g.name || tr("Gerät ohne Namen"))}</b>${g.eigenes ? ""
        : " · " + esc(g.benutzer || tr("gelöschtes Konto"))}<br>
        <small>${esc(tr("gekoppelt {am}, zuletzt {zuletzt}",
          { am: wann(g.gekoppelt), zuletzt: wann(g.zuletzt) }))}</small></span>
      <button class="mini-btn" data-entkoppeln="${g.id}">${esc(tr("Entkoppeln"))}</button>
    </li>`).join("");
  return liste;
}

async function koppelnStarten() {
  $("koppeln-fehler").hidden = true;
  try {
    const r = await api("/connect/koppeln", { method: "POST" });
    // Das Bild mit Anmeldung holen – ein <img> könnte sie nicht mitschicken.
    const svg = await fetch("/api/connect/koppeln.svg?link=" + encodeURIComponent(r.link),
      { headers: { Authorization: "Bearer " + state.token } });
    $("koppeln-qr").innerHTML = svg.ok ? await svg.text() : "";
    $("koppeln-text").textContent = r.code;
    $("koppeln-code").hidden = false;
    clearInterval(koppelnUhr);
    const ticken = () => {
      const rest = r.ablauf - Math.floor(Date.now() / 1000);
      if (rest <= 0) { koppelnBeenden(); return; }
      $("koppeln-frist").textContent = tr("Gilt noch {min}:{sek} und nur einmal.",
        { min: Math.floor(rest / 60), sek: String(rest % 60).padStart(2, "0") });
    };
    ticken();
    koppelnUhr = setInterval(ticken, 1000);
    // Sobald das Gerät gescannt hat, steht es in der Liste – dann den Code
    // wegnehmen, er ist verbraucht.
    const vorher = (await zeigeGeraete()).length;
    clearInterval(koppelnAbfrage);
    koppelnAbfrage = setInterval(async () => {
      const jetzt = await zeigeGeraete();
      if (jetzt.length > vorher) {
        koppelnBeenden();
        toast(tr("Gerät gekoppelt ✔"));
      }
    }, 3000);
  } catch (e) {
    $("koppeln-fehler").textContent = e.message;
    $("koppeln-fehler").hidden = false;
  }
}

/* Wird die App von außen genutzt – und steht etwas davor? Der Server merkt
   es sich an den Kopfzeilen der Anfragen (Cloudflare, Access, Proxy); hier
   steht nur, was daraus folgt. */
function zeigeExtern(e, aktiv) {
  const el = $("tfa-extern");
  if (!el) return;
  if (!e) { el.hidden = true; return; }
  const wann = (ts) => {
    if (!ts) return "";
    const d = new Date(ts * 1000);
    const heute = new Date();
    const gestern = new Date(Date.now() - 86400000);
    if (d.toDateString() === heute.toDateString()) return tr("heute");
    if (d.toDateString() === gestern.toDateString()) return tr("gestern");
    return d.toLocaleDateString(state.lang === "en" ? "en-GB" : "de-DE",
      { day: "numeric", month: "numeric" });
  };
  el.classList.toggle("warn-line", !!e.ohne_access && !aktiv);
  if (e.ohne_access) {
    el.textContent = tr("🌐 Von außen genutzt – ohne Zugangsschutz davor "
      + "(zuletzt {wann}). Vor der App steht nur das Passwort.",
      { wann: wann(e.ohne_access_zuletzt) })
      + (aktiv ? "" : " " + tr("Zwei-Faktor wird empfohlen."));
  } else if (e.connect && !e.mit_access) {
    el.textContent = tr("🌐 Von außen genutzt über den Zugriff ohne "
      + "Portfreigabe (zuletzt {wann}). Nur gekoppelte Geräte kommen durch.",
      { wann: wann(e.zuletzt) });
  } else if (e.mit_access) {
    el.textContent = tr("🌐 Von außen genutzt, geschützt durch Cloudflare "
      + "Access (zuletzt {wann}). Zwei-Faktor ist hier eine zusätzliche "
      + "Stufe – nötig ist sie nicht.", { wann: wann(e.zuletzt) });
  } else {
    el.textContent = tr("🏠 In den letzten 30 Tagen nur aus dem Heimnetz genutzt.");
  }
  el.hidden = false;
  // Der feste Satz „Empfehlenswert, sobald die App von außen erreichbar
  // ist" widerspricht sonst direkt darunter einem „nötig ist sie nicht".
  // Jetzt, wo die App es weiß, sagt die Zeile darüber das Passende.
  const fest = $("tfa-off-hint");
  if (fest) fest.hidden = true;
}

function zeigeTfa(zustand, daten) {
  $("tfa-off").hidden = zustand !== "aus";
  $("tfa-setup").hidden = zustand !== "einrichtung";
  $("tfa-codes").hidden = zustand !== "codes";
  $("tfa-on").hidden = zustand !== "an";
  $("tfa-error").hidden = true;
  const info = $("tfa-info");
  if (zustand === "an") {
    info.textContent = tr("Aktiv – noch {n} Rettungscodes übrig.",
      { n: (daten && daten.recovery_left) || 0 });
  } else if (zustand === "aus") {
    info.textContent = tr("Zurzeit aus.");
  } else {
    info.textContent = "";
  }
}

function wireTfaOnce() {
  if (!$("btn-tfa-start") || $("btn-tfa-start").dataset.wired) return;
  $("btn-tfa-start").dataset.wired = "1";
  const err = $("tfa-error");
  const zeigeFehler = (e) => { err.textContent = e.message; err.hidden = false; };

  $("btn-tfa-start").addEventListener("click", async () => {
    err.hidden = true;
    try {
      const r = await api("/me/2fa/start", { method: "POST",
        body: { password: $("tfa-pass").value } });
      $("tfa-pass").value = "";
      $("tfa-secret").textContent = r.secret.replace(/(.{4})/g, "$1 ").trim();
      // QR frisch laden – der Endpunkt liefert ihn nur für die eigene,
      // noch offene Einrichtung.
      const svg = await fetch("/api/me/2fa/qr", {
        headers: { Authorization: "Bearer " + state.token } });
      $("tfa-qr").innerHTML = svg.ok ? await svg.text() : "";
      zeigeTfa("einrichtung");
      $("tfa-confirm").focus();
    } catch (e) { zeigeFehler(e); }
  });

  $("btn-tfa-confirm").addEventListener("click", async () => {
    err.hidden = true;
    try {
      const r = await api("/me/2fa/confirm", { method: "POST",
        body: { code: $("tfa-confirm").value.trim() } });
      // Das Einschalten beendet alle Sitzungen – auch diese. Der Server legt
      // deshalb eine frische bei; ohne sie flöge man hier sofort hinaus.
      if (r.token) {
        state.token = r.token;
        localStorage.setItem("bf_token", r.token);
      }
      $("tfa-confirm").value = "";
      $("tfa-codeliste").textContent = r.recovery_codes.join("\n");
      zeigeTfa("codes");
    } catch (e) { zeigeFehler(e); }
  });

  $("btn-tfa-copy").addEventListener("click", async () => {
    await kopieren($("tfa-codeliste").textContent,
      tr("Rettungscodes kopiert 📋"));
  });

  $("btn-tfa-done").addEventListener("click", () => {
    ladeTfaStatus();
    toast(tr("Zwei-Faktor ist aktiv 🔐 – andere Geräte müssen sich neu anmelden"));
    // Im Assistenten geht es danach gleich weiter – das Profil bleibt stehen.
    if (!$("view-wizard").hidden && wizStep === WIZ_TFA) $("wiz-next").click();
  });

  $("btn-tfa-disable").addEventListener("click", async () => {
    err.hidden = true;
    try {
      await api("/me/2fa/disable", { method: "POST", body: {
        password: $("tfa-off-pass").value, code: $("tfa-off-code").value.trim() } });
      $("tfa-off-pass").value = ""; $("tfa-off-code").value = "";
      toast(tr("Zwei-Faktor ausgeschaltet"));
      ladeTfaStatus();
    } catch (e) { zeigeFehler(e); }
  });
}

/* Gemeinsamer Abschluss beider Wege – mit und ohne zweiten Faktor. */
function uebernehmeAnmeldung(data) {
  state.token = data.token;
  state.user = { username: data.username, is_admin: data.is_admin,
    is_dealer: data.is_dealer, sortPref: data.sort_pref || "added" };
  applySortPref();
  localStorage.setItem("bf_token", data.token);
  localStorage.setItem("bf_user", JSON.stringify(state.user));
  applyServerTheme(data);
  $("login-pass").value = "";
  showApp();
}

function logout() {
  if (state.desktop) {
    // Am eigenen Rechner gibt es kein Passwort, das man eingeben könnte;
    // ein neues Token bringt nur ein Neustart des Programms (90 Tage oder
    // ein zurückgesetzter Sitzungszähler).
    toast(tr("Bitte Nupplo neu starten"));
  }
  state.token = "";
  state.user = null;
  localStorage.removeItem("bf_token");
  localStorage.removeItem("bf_user");
  // Offene Overlays schließen – sonst bleiben sie über dem Login stehen
  closeCardModal();
  ["profile-overlay", "help-overlay", "figinfo-overlay"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.hidden = true;
  });
  document.body.style.overflow = "";
  showLogin();
}

/* ---------------------------------------------------------------- Scannen */

/* Adresse der aktuellen Vorschau. Sie muss gemerkt werden, um sie wieder
   freigeben zu können: Eine mit `createObjectURL` erzeugte Adresse hält die
   Datei **bis zum Neuladen der Seite** im Speicher, auch wenn längst ein
   anderes Bild angezeigt wird. Wer nacheinander mehrere Bildschirmfotos
   hineinzieht, sammelt sie also alle an – ein 2560×1440-Bild belegt entpackt
   rund 14 MB. Nach ein paar Dutzend ist der Tab am Ende, und der Browser
   beendet ihn („Auf dieser Seite gibt es ein Problem"). */
let vorschauUrl = null;

/* Ein Bild auf Arbeitsgröße bringen, **bevor** es irgendwo landet.

   Ein Bildschirmfoto ist schnell 2560×1440 oder größer. Der Browser hält es
   dann entpackt im Speicher – rund 14 MB bei dieser Größe, bei 4K das
   Doppelte –, obwohl die Vorschau es auf 300 Pixel Höhe zeigt. Wer mehrere
   nacheinander hineinzieht, treibt den Verbrauch so hoch, dass das System den
   Tab beendet („Auf dieser Seite gibt es ein Problem", Fehlercode 5).

   Verloren geht dabei nichts: Der Server verkleinert jedes Bild ohnehin auf
   1200 Pixel, bevor er es zur Erkennung weiterreicht. Wir tun es nur früher –
   und sparen nebenbei die Übertragung von zehn Megabyte durch den Tunnel. */
const SCAN_KANTE = 1200;

/* Maße lesen, ohne das Bild zu entpacken. `naturalWidth` steht nach dem
   Laden bereit; entpackt wird erst beim Zeichnen. */
async function bildMasse(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    await new Promise((fertig, schief) => {
      img.onload = fertig;
      img.onerror = schief;
      img.src = url;
    });
    return { w: img.naturalWidth, h: img.naturalHeight };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/* ---------------------------------------------------------- Schonend
   Was diese App mit Bildern tut, tun die wenigsten Seiten: entpacken,
   auf Zeichenflächen malen, Bildpunkte auslesen, wieder als JPEG kodieren –
   und das reihum ein Dutzend Mal. Der Browser schiebt das gern auf die
   Grafikeinheit. Bricht der Renderer dort ab, sieht man auf einer
   gewöhnlichen Seite nie etwas davon.

   Der schonende Modus geht denselben Weg zu Fuß: Entpacken über ein
   gewöhnliches Bildelement statt `createImageBitmap`, und alle
   Zeichenflächen mit `willReadFrequently` – das hält sie im Hauptspeicher
   statt auf der Grafikeinheit. Etwas langsamer, dafür ohne den Umweg, der
   im Verdacht steht. */
const SCHONEND_KEY = "bf_schonend";
let schonendAn = localStorage.getItem(SCHONEND_KEY) === "1";

/* Was der Server über den schonenden Modus weiß, gilt.

   Er lag bis 2.47.1 allein im `localStorage` – und der gehört zur Adresse,
   nicht zum Gerät. Dieselbe App im Heimnetz über `http://…:8300` und von
   außen über HTTPS sind zwei getrennte Speicher: Der Schalter war gesetzt
   und wirkte trotzdem nicht, weil er auf der anderen Adresse nie gesetzt
   worden war. Für eine Einstellung, die Abstürze verhindern soll, ist das
   der schlechteste denkbare Ort.

   `null` heißt „der Server weiß nichts" – dann bleibt es beim lokalen
   Wert, statt eine Wahl zu überschreiben, die nur noch nicht dort steht.
   Und wer lokal schon eingeschaltet hatte, trägt es gleich nach; sonst
   ginge die Einstellung beim ersten Laden nach dem Update verloren. */
function schonendUebernehmen(vomServer) {
  if (vomServer === null || vomServer === undefined) {
    if (schonendAn) {
      api("/settings/schonend", { method: "POST", body: { schonend: true } })
        .catch(() => {});
    }
    return;
  }
  if (vomServer === schonendAn) return;
  schonendAn = vomServer;
  localStorage.setItem(SCHONEND_KEY, schonendAn ? "1" : "0");
  const feld = $("diag-schonend");
  if (feld) feld.checked = schonendAn;
  spur("Schonender Bildmodus vom Server: " + (schonendAn ? "an" : "aus"));
}

function flaeche2d(c, lesen = false) {
  return c.getContext("2d", { willReadFrequently: schonendAn || lesen });
}

/* Entpackt ein Bild und liefert etwas, das `drawImage` frisst – je nach
   Modus eine Bitmap, ein Bildelement oder eine Zeichenfläche. Maße kommen
   immer aus dem Rückgabewert, nie aus `.width` des Elements: Bei einem
   Bildelement wäre das die Anzeigebreite, nicht die echte. */
async function bildEntpacken(quelle, zielB = 0, zielH = 0) {
  if (!schonendAn) {
    const bmp = zielB
      ? await createImageBitmap(quelle, { resizeWidth: zielB,
        resizeHeight: zielH, resizeQuality: "high" })
      : await createImageBitmap(quelle);
    return { bild: bmp, breite: bmp.width, hoehe: bmp.height,
      schliessen: () => bmp.close() };
  }
  const url = URL.createObjectURL(quelle);
  let img;
  try {
    img = new Image();
    // Kein `img.decode()`: Bei einem Bild, das nicht im Dokument hängt,
    // kommt das Versprechen unter Umständen nie zurück – nachgemessen, der
    // ganze Scan blieb daran stehen. `onload` genügt für `drawImage`.
    await new Promise((fertig, schief) => {
      img.onload = fertig;
      img.onerror = () => schief(new Error("Bild nicht lesbar"));
      img.src = url;
    });
  } catch (e) {
    URL.revokeObjectURL(url);
    throw e;
  }
  const bw = img.naturalWidth, bh = img.naturalHeight;
  if (!zielB || zielB >= bw) {
    return { bild: img, breite: bw, hoehe: bh,
      schliessen: () => URL.revokeObjectURL(url) };
  }
  // Verkleinern übernimmt hier die Zeichenfläche, nicht der Entpacker.
  const c = document.createElement("canvas");
  c.width = zielB;
  c.height = zielH;
  flaeche2d(c).drawImage(img, 0, 0, zielB, zielH);
  URL.revokeObjectURL(url);
  return { bild: c, breite: zielB, hoehe: zielH,
    schliessen: () => { c.width = c.height = 0; } };
}

async function verkleinern(file, maxSeite = SCAN_KANTE) {
  // Kein `createImageBitmap` mehr vorausgesetzt: Der schonende Modus kommt
  // ohne aus, und misslingt das Entpacken, geht die Datei ohnehin unverändert
  // weiter.
  if (!file) return file;
  let masse;
  try {
    masse = await bildMasse(file);
  } catch (_) {
    // **Jede Stelle, die hier das Original durchreicht, sagt es.** Bis 2.80.1
    // ging das lautlos, und das Bild kam größer beim Server an, als der
    // Browser dachte – die Rahmen der Erkennung saßen daneben, ohne dass
    // irgendwo etwas davon stand. Der Server rechnet das inzwischen zurück;
    // dass es überhaupt passiert, gehört trotzdem in die Spur.
    spur("Verkleinern: Maße nicht lesbar – Original geht raus");
    return file;                     // kein lesbares Bild – der Server sagt es
  }
  if (!masse.w || !masse.h) {
    spur("Verkleinern: Maße 0 – Original geht raus");
    return file;
  }
  spur(`Foto ${Math.round(masse.w * masse.h / 1e5) / 10} MP, `
    + `${Math.round(file.size / 104858) / 10} MB`);
  const faktor = Math.min(1, maxSeite / Math.max(masse.w, masse.h));
  if (faktor === 1) return file;                      // schon klein genug
  const bw = Math.round(masse.w * faktor);
  const bh = Math.round(masse.h * faktor);
  // **Beim Entpacken** verkleinern, nicht danach. Ein Handyfoto hat
  // heute leicht 50 Megapixel – vollständig entpackt sind das rund
  // 200 MB, in einem Stück, außerhalb des JS-Speichers. Genau dort sieht
  // keine Messung etwas, und genau dort ist der Tab wiederholt gestorben,
  // während die Kurve flach blieb.
  let entpackt;
  try {
    entpackt = await bildEntpacken(file, bw, bh);
  } catch (_) {
    try { entpackt = await bildEntpacken(file); }      // älterer Browser
    catch (_2) {
      spur("Verkleinern: Entpacken misslungen – Original geht raus");
      return file;
    }
  }
  const c = document.createElement("canvas");
  c.width = bw;
  c.height = bh;
  flaeche2d(c).drawImage(entpackt.bild, 0, 0, bw, bh);
  entpackt.schliessen();             // das Original sofort freigeben
  const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.9));
  c.width = c.height = 0;            // auch die Zeichenfläche
  if (!blob) {
    // Auf iOS gibt `toBlob` unter Speicherdruck nichts zurück. Dann geht das
    // Original hinaus – in voller Größe.
    spur(`Verkleinern: toBlob leer – Original ${masse.w}×${masse.h} geht raus`);
    return file;
  }
  spur(`verkleinert auf ${bw}×${bh}`);
  return new File([blob], "scan.jpg", { type: "image/jpeg" });
}

/* ── Die Kamera in der App ──────────────────────────────────────────────

   **Warum nicht der Systemdialog.** `capture="environment"` öffnet die
   Kamera des Geräts – dort gibt es keinen Weg zur Mediathek. Lässt man
   `capture` weg, kommt erst eine Auswahlliste, und die Kamera kostet einen
   Tipp mehr. Gewollt war: Antippen zeigt das Livebild, und die Mediathek
   liegt *darin* daneben.

   **Voraussetzung ist HTTPS.** `getUserMedia` gibt es nur im sicheren
   Kontext. Über die Cloudflare-Adresse ist das gegeben; wer eine Instanz
   im Heimnetz über `http://…` aufruft, bekommt die Schnittstelle gar nicht
   erst zu sehen – der Browser fragt nicht einmal. Dort (und bei
   verweigerter Freigabe) springt der Dateidialog ein, also genau das
   Verhalten von vorher. Nichts wird schlechter, nur besser.

   Das aufgenommene Bild geht denselben Weg wie eine gewählte Datei:
   `handlePhoto()`. Die Kamera ist eine zweite Tür, kein zweiter Ablauf. */
let kameraStrom = null;
let kameraZoom = 1;        // was der Nutzer gewählt hat, als Faktor
let kameraNativ = null;    // {min, max}, wenn das Gerät wirklich zoomen kann
let kameraNachlauf = null; // Frist, nach der der Strom wirklich endet

/* **Die Zahl sagt, wie viel näher – nicht, mit welchem Objektiv.**

   Hier stand kurzzeitig 1/2/5, weil moderne iPhones dort einrasten. Das
   war ein Versprechen, das die App nicht halten kann: Auf einem Modell
   ohne Teleobjektiv wäre die 5 rein gerechnet, und selbst auf einem mit
   5×-Tele ist ein 3× eine Zwischenstufe. **Die Schnittstelle verrät
   nirgends, welcher Faktor mit Glas und welcher mit Rechnung entsteht** –
   sie meldet nur einen durchgehenden Bereich (`min`, `max`, `step`), in
   dem der digitale Zoom mitzählt (beim iPhone bis 25×).

   Was sich nicht unterscheiden lässt, darf die Leiste auch nicht
   behaupten. Also eine gleichmäßige Leiter, die nichts über Objektive
   sagt, und die Kneifgeste für alles dazwischen und darüber. Gefiltert
   wird trotzdem: Was der gemeldete Bereich nicht hergibt, erscheint
   nicht.

   Warum nicht weiter als 3: Ohne Gerätezoom wird nur beschnitten, und bei
   5× blieben von einem Sucherausschnitt von 599 Pixeln noch 120 übrig. */
const KAMERA_STUFEN = [1, 2, 3];

/* **Warum der Strom nicht sofort endet.**

   iOS merkt sich die Kamerafreigabe für einen Web-App-Start *nicht* – das
   ist WebKits Verhalten, nicht unseres, und keine Zeile JavaScript ändert
   daran etwas (WebKit-Fehler 215884). Einmal je Start muss also gefragt
   werden.

   Was wir verhindern können, ist **mehrfaches** Fragen im selben Start:
   Bis 2.88.22 endete der Strom beim Schließen sofort, und das nächste Foto
   rief `getUserMedia` erneut auf – auf iOS oft mit neuer Rückfrage. Wer
   fünf Figuren hintereinander scannt, wurde fünfmal gefragt.

   Der Strom bleibt darum eine halbe Minute stehen. So lange leuchtet die
   Kameraanzeige des Geräts weiter – deshalb nicht länger, und deshalb
   endet er sofort, sobald die App in den Hintergrund geht. */
const KAMERA_NACHLAUF_MS = 30000;

function kameraStromBeenden() {
  clearTimeout(kameraNachlauf);
  kameraNachlauf = null;
  if (kameraStrom) {
    kameraStrom.getTracks().forEach((t) => t.stop());
    kameraStrom = null;
  }
  kameraNativ = null;
}

function kameraLebt() {
  const spur = kameraStrom && kameraStrom.getVideoTracks()[0];
  return !!spur && spur.readyState === "live";
}

/* `sofort` beendet den Strom ohne Nachlauf. Das gilt überall dort, wo man
   die Kamera nicht gleich wieder braucht: beim Wechsel in einen anderen
   Tab und beim Griff in die Mediathek. Der Nachlauf ist für den einen
   Fall gedacht, in dem er etwas bringt – noch eine Figur, gleich danach. */
function kameraSchliessen(sofort) {
  const sicht = $("kamera");
  if (sicht) sicht.hidden = true;
  const v = $("kamera-bild");
  if (v) { v.srcObject = null; v.style.transform = ""; }
  kameraZoom = 1;
  clearTimeout(kameraNachlauf);
  if (sofort === true) { kameraStromBeenden(); return; }
  kameraNachlauf = setTimeout(kameraStromBeenden, KAMERA_NACHLAUF_MS);
}

async function kameraOeffnen() {
  const sicht = $("kamera");
  const video = $("kamera-bild");
  const mediaOk = navigator.mediaDevices
    && typeof navigator.mediaDevices.getUserMedia === "function";
  if (!sicht || !video || !mediaOk) { $("file-input").click(); return; }
  clearTimeout(kameraNachlauf);
  kameraNachlauf = null;
  // Läuft der Strom vom letzten Mal noch, kein zweites `getUserMedia` –
  // genau daran hängt die wiederholte Rückfrage auf iOS.
  if (!kameraLebt()) {
    try {
      kameraStrom = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: "environment" },
          width: { ideal: 1920 }, height: { ideal: 1920 },
        },
        audio: false,
      });
    } catch (_) {
      // Kein Zugriff – abgelehnt, keine Kamera, oder unsicherer Kontext.
      // Der gewohnte Weg bleibt offen, ohne Fehlermeldung über uns selbst.
      kameraStrom = null;
      $("file-input").click();
      return;
    }
  }
  video.srcObject = kameraStrom;
  video.style.transform = "";
  kameraZoom = 1;
  sicht.hidden = false;
  try { await video.play(); } catch (_) { /* iOS spielt von selbst */ }
  lichtKnopfPruefen();
  kameraZoomPruefen();
}

/* Licht nur zeigen, wo es das Gerät kann. Ein Knopf, der nichts tut, ist
   schlimmer als keiner – und `torch` beherrscht längst nicht jedes Gerät. */
function lichtKnopfPruefen() {
  const knopf = $("kamera-licht");
  if (!knopf) return;
  knopf.hidden = true;
  knopf.setAttribute("aria-pressed", "false");
  const spur = kameraStrom && kameraStrom.getVideoTracks()[0];
  if (!spur || typeof spur.getCapabilities !== "function") return;
  let kann = false;
  try { kann = !!spur.getCapabilities().torch; } catch (_) { kann = false; }
  knopf.hidden = !kann;
}

async function kameraLicht() {
  const knopf = $("kamera-licht");
  const spur = kameraStrom && kameraStrom.getVideoTracks()[0];
  if (!knopf || !spur) return;
  const an = knopf.getAttribute("aria-pressed") === "true";
  try {
    await spur.applyConstraints({ advanced: [{ torch: !an }] });
    knopf.setAttribute("aria-pressed", String(!an));
  } catch (_) { knopf.hidden = true; }
}

/* ── Zoom ───────────────────────────────────────────────────────────────

   **Zwei Wege, ein Knopf.** Kann das Gerät wirklich zoomen (`zoom` in den
   Fähigkeiten der Spur), zoomt der Sensor – das bringt echte Details.
   Sonst wird der Ausschnitt verkleinert: Die Vorschau vergrößert per CSS,
   und `kameraAusloesen` schneidet passend zu. Das erfindet keine Details,
   schickt der Erkennung aber die Figur groß im Bild statt klein im Eck –
   und Brickognize rechnet ohnehin auf 1024 Pixel herunter.

   **Die Einheit ist nicht überall dieselbe.** Manche Geräte zählen den
   Zoom als Faktor (min 1), andere in Prozent (min 100). Ein fest
   verdrahtetes `zoom: 2` wäre auf dem zweiten Gerät ein Herauszoomen auf
   2 %.

   **Und der kleinste Wert ist nicht die Ausgangslage.** Ein iPhone bietet
   die Rückseite als *eine* Kamera an, die intern zwischen Ultraweitwinkel,
   Weitwinkel und Tele umschaltet. Deren kleinster Zoomwert gehört zum
   Ultraweitwinkel – die Ansicht beim Öffnen liegt darüber. Gegen `min`
   gerechnet hätte „1×" also **heraus**gezoomt, auf ein weiteres Bild als
   das, was man gerade sieht. Bezugspunkt ist darum, was die Spur beim
   Öffnen meldet: Was man sieht, ist 1×. */
function kameraZoomStufen() {
  if (!kameraNativ) return KAMERA_STUFEN.slice();
  const max = kameraNativ.max / kameraNativ.basis;
  return KAMERA_STUFEN.filter((s) => s <= max + 0.01);
}

function kameraZoomPruefen() {
  kameraNativ = null;
  const spur = kameraStrom && kameraStrom.getVideoTracks()[0];
  if (spur && typeof spur.getCapabilities === "function") {
    let f = null;
    try { f = spur.getCapabilities().zoom; } catch (_) { f = null; }
    if (f && typeof f.min === "number" && f.max > f.min) {
      // Der Bezugspunkt ist die Ansicht beim Öffnen, nicht `f.min` –
      // siehe oben. Meldet die Spur keinen Wert, bleibt nur `min`.
      let jetzt = null;
      try {
        jetzt = spur.getSettings ? spur.getSettings().zoom : null;
      } catch (_) { jetzt = null; }
      const basis = typeof jetzt === "number" && jetzt > 0 ? jetzt : f.min;
      if (f.max > basis) kameraNativ = { basis, max: f.max };
    }
  }
  const leiste = $("kamera-zoom");
  if (!leiste) return;
  const stufen = kameraZoomStufen();
  // Eine Reihe mit nur „1×" wäre ein Bedienteil ohne Bedienung.
  leiste.hidden = stufen.length < 2;
  leiste.innerHTML = stufen.map((s) => `
    <button type="button" class="kamera-stufe" data-zoom="${s}"
      aria-pressed="${s === kameraZoom}">${s}×</button>`).join("");
}

/* Zwischenwerte aus der Kneifgeste stehen auf der Stufe darunter: Bei 1,6×
   zeigt die „1" den Wert an und gilt als gewählt. Ohne das stünde in der
   Leiste „1×", während das Bild schon anderthalbfach vergrößert ist – die
   Anzeige widerspräche dem, was man sieht.

   **Welche Stufe „darunter" ist, muss gesucht werden.** Hier stand
   `Math.floor(kameraZoom)` – das setzt voraus, dass die Stufen 1, 2, 3
   heißen. Seit sie den Rastpunkten der Kamera folgen (1, 2, 5), stimmt das
   nicht mehr: Bei 3,4× käme 3 heraus, und die gibt es dort gar nicht –
   keine Stufe trüge den Wert, die Leiste zeigte weiter „2×". */
function kameraZoomAnzeigen() {
  const knoepfe = [...document.querySelectorAll("#kamera-zoom .kamera-stufe")];
  const werte = knoepfe.map((b) => Number(b.dataset.zoom));
  const darunter = werte.filter((s) => s <= kameraZoom + 0.05).pop();
  knoepfe.forEach((b) => {
    const s = Number(b.dataset.zoom);
    const genau = Math.abs(s - kameraZoom) < 0.05;
    const traegt = genau || s === darunter;
    b.setAttribute("aria-pressed", String(traegt));
    b.textContent = (genau || !traegt
      ? s : kameraZoom.toFixed(1).replace(".", ",")) + "×";
  });
}

async function kameraZoomSetzen(stufe) {
  const stufen = kameraZoomStufen();
  kameraZoom = Math.max(1, Math.min(stufen[stufen.length - 1] || 1, stufe));
  if (kameraNativ) {
    const spur = kameraStrom && kameraStrom.getVideoTracks()[0];
    const ziel = Math.min(kameraNativ.max, kameraNativ.basis * kameraZoom);
    try {
      await spur.applyConstraints({ advanced: [{ zoom: ziel }] });
    } catch (_) {
      // Die Fähigkeit war da, das Stellen ging trotzdem nicht – dann eben
      // digital, statt einen Knopf anzubieten, der nichts tut.
      kameraNativ = null;
    }
  }
  const video = $("kamera-bild");
  if (video) {
    video.style.transform = kameraNativ ? "" : `scale(${kameraZoom})`;
  }
  kameraZoomAnzeigen();
}

/* Kneifen zum Zoomen – auf einem Kamerabild probiert das jeder zuerst.
   Zwei Finger, das Verhältnis der Abstände; die Stufenknöpfe bleiben für
   alle, die lieber tippen. */
const kameraFinger = new Map();
let kameraKniffStart = 0;
let kameraKniffZoom = 1;

function kameraAbstand() {
  const p = [...kameraFinger.values()];
  return Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y);
}

function kameraZeigerAn(e) {
  kameraFinger.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (kameraFinger.size === 2) {
    kameraKniffStart = kameraAbstand();
    kameraKniffZoom = kameraZoom;
  }
}

function kameraZeigerBewegt(e) {
  if (!kameraFinger.has(e.pointerId)) return;
  kameraFinger.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (kameraFinger.size !== 2 || !kameraKniffStart) return;
  e.preventDefault();
  kameraZoomSetzen(kameraKniffZoom * (kameraAbstand() / kameraKniffStart));
}

function kameraZeigerAb(e) {
  kameraFinger.delete(e.pointerId);
  if (kameraFinger.size < 2) kameraKniffStart = 0;
}

/* Welcher Teil des Sensorbildes aufgenommen wird.

   **Der Sucher zeigt viel weniger, als die Kamera liefert.** Das Video
   steht auf `object-fit: cover`: Ein 1920×1080-Bild in einem hochkanten
   Telefonfenster (375×812) zeigt davon **499 Pixel Breite – 26 %**.
   Nachgemessen am 24.09.2026, mit einem Canvas als Ersatzkamera.

   Bis 2.88.22 nahm `kameraAusloesen` trotzdem das **ganze** Bild auf, mit
   der Begründung, sonst fehle der Rand, an dem die Figur oft steht. Der
   Gedanke stimmt, die Größenordnung nicht: 74 % sind kein Rand. Wer eine
   Figur im Sucher einrahmt, bekam sie im Foto auf ein Viertel der Breite
   geschrumpft – und Brickognize rechnet jedes Bild auf 1024 Pixel
   herunter, also kam dort ein Viertel der Figur an.

   Jetzt wird aufgenommen, **was der Sucher zeigt, plus ein Fünftel
   Sicherheitsrand** – damit bleibt der alte Einwand berücksichtigt, ohne
   dass die Figur in einem Meer aus Unsichtbarem untergeht.

   `zoom` verkleinert den Ausschnitt zusätzlich. Bei echtem Gerätezoom ist
   er 1: Dann zoomt der Sensor selbst, und im Bild steht die Figur bereits
   groß. */
const KAMERA_RAND = 1.2;

function kameraAusschnitt(video, zoom) {
  const vw = video.videoWidth, vh = video.videoHeight;
  const kasten = video.getBoundingClientRect();
  const cw = kasten.width || vw, ch = kasten.height || vh;
  const deckung = Math.max(cw / vw, ch / vh);   // object-fit: cover
  const teiler = Math.max(1, zoom || 1);
  const sw = Math.min(vw, (cw / deckung) * KAMERA_RAND / teiler);
  const sh = Math.min(vh, (ch / deckung) * KAMERA_RAND / teiler);
  return { sx: (vw - sw) / 2, sy: (vh - sh) / 2, sw, sh };
}

function kameraAusloesen() {
  const video = $("kamera-bild");
  if (!video || !video.videoWidth) return;
  // Beim Gerätezoom hat der Sensor die Arbeit schon getan – dann darf der
  // Ausschnitt nicht ein zweites Mal verkleinert werden.
  const a = kameraAusschnitt(video, kameraNativ ? 1 : kameraZoom);
  const tafel = document.createElement("canvas");
  tafel.width = Math.max(1, Math.round(a.sw));
  tafel.height = Math.max(1, Math.round(a.sh));
  tafel.getContext("2d").drawImage(video, a.sx, a.sy, a.sw, a.sh,
                                  0, 0, tafel.width, tafel.height);
  tafel.toBlob((brocken) => {
    kameraSchliessen();
    if (!brocken) return;
    handlePhoto(new File([brocken], "scan.jpg", { type: "image/jpeg" }));
  }, "image/jpeg", 0.92);
}

async function handlePhoto(file, vorab = null) {
  if (!file) return;
  // Das Original bleibt als Datei-Handle liegen (nicht entpackt, kostet also
  // nichts): Ausschnitte kommen von dort, nicht aus der Vorschau. Aus 1200 px
  // geschnitten hat eine einzelne Figur unter vielen kaum 150 px Breite –
  // damit kann die Erkennung wenig anfangen.
  originalScanFile = file;
  scanBoxen = [];               // Rahmen des vorigen Fotos gelten nicht mehr
  arbeitBildFreigeben();
  reihumAufraeumen();
  file = await verkleinern(file);
  lastScanFile = file;          // fürs Anlegen einer eigenen Figur aufheben
  updateScanCustomBtns();
  if (vorschauUrl) URL.revokeObjectURL(vorschauUrl);
  vorschauUrl = URL.createObjectURL(file);
  const url = vorschauUrl;
  $("preview-img").src = url;
  rahmenZeigen(null);
  auswahlAnzeigen(null);
  scanAuswahl = null;
  document.querySelectorAll(".scan-mehr").forEach((e) => e.remove());
  gemerkteRahmen = [];
  gemerkteAnzeigen();
  $("scan-alle").hidden = false;
  $("scan-preview").hidden = false;
  $("scan-status").hidden = false;
  $("scan-results").innerHTML = "";

  const form = new FormData();
  form.append("file", file, "scan.jpg");
  spur("Erkennung läuft");
  try {
    // `vorab`: Der Live-Scanner hat schon gefragt – er muss vorher wissen,
    // ob etwas erkannt wurde, sonst ersetzte ein leerer Abzug den Treffer.
    const data = vorab || await api("/scan", { method: "POST", body: form });
    spur(`Erkennung fertig (${(data.items || []).length} Treffer)`);
    const b = data.box;
    scanBoxen = b && b.right > b.left && b.lower > b.upper
      ? [{ x: b.left, y: b.upper, w: b.right - b.left, h: b.lower - b.upper }]
      : [];
    // Schachtel-Code erkannt (cmf.py)? Den Scanner dafür gibt es nur in den
    // mobilen Apps (16.10.2026); hier zählt nur der Treffer. Das Foto
    // zeigt dann die Schachtel, nicht die Figur – als Bild am Artikel
    // taugt es nicht.
    if (data.schachtel) { lastScanFile = null; updateScanCustomBtns(); }
    renderScanResults(data.items || []);
    rahmenZeigen(data.box);
  } catch (e) {
    spur("Erkennung fehlgeschlagen");
    toast(e.message);
  } finally {
    $("scan-status").hidden = true;
  }
}

/* ------------------------------------------------- Mehrere Figuren im Bild

   Die Erkennung sucht **ein** Objekt je Anfrage – so ist der Dienst gebaut,
   die Antwort enthält genau einen Rahmen. Liegen mehrere Figuren auf dem
   Foto, rät sie über eine davon und der Rest bleibt unbeachtet.

   Deshalb zeigt die Vorschau jetzt, *worüber* geraten wurde, und man kann
   einen eigenen Rahmen um die nächste Figur ziehen. Das Zuschneiden
   passiert hier im Browser; zum Server geht nur noch der Ausschnitt. */

let scanBox = null;              // vom Dienst erkannter Bereich
let gemerkteRahmen = [];         // selbst gezogene, für mehrere Figuren

function gemerkteAnzeigen() {
  const box = $("scan-gemerkt");
  if (!box) return;
  box.hidden = !gemerkteRahmen.length;
  const n = gemerkteRahmen.length;
  box.querySelector("[data-gemerkt-zahl]").textContent = n === 1
    ? tr("1 Rahmen gemerkt") : tr("{n} Rahmen gemerkt", { n });
}
let scanAuswahl = null;          // selbst gezogener Bereich (Bildkoordinaten)

function rahmenZeigen(box) {
  scanBox = box || null;
  const el = $("scan-rahmen");
  const tipp = $("scan-tipp");
  if (!el) return;
  el.hidden = !box;
  if (tipp) tipp.hidden = !box;
  if (!box) return;
  // Beschriftung, damit der Rahmen für sich spricht. Ohne sie stand er
  // neben den nummerierten Rahmen und sah aus wie eine weitere Figur –
  // dabei sagt er nur, wo die Erkennung hingeschaut hat.
  el.dataset.was = tr("hier geschaut");
  const img = $("preview-img");
  const skal = () => {
    if (!img.naturalWidth) return;
    const fx = img.clientWidth / img.naturalWidth;
    const fy = img.clientHeight / img.naturalHeight;
    el.style.left = (box.left * fx) + "px";
    el.style.top = (box.upper * fy) + "px";
    el.style.width = ((box.right - box.left) * fx) + "px";
    el.style.height = ((box.lower - box.upper) * fy) + "px";
  };
  if (img.complete) skal(); else img.addEventListener("load", skal, { once: true });
}

function auswahlAnzeigen(a) {
  const el = $("scan-auswahl");
  const knopf = $("scan-ausschnitt");
  const img = $("preview-img");
  if (!el || !img.naturalWidth) return;
  if (!a) {
    el.hidden = true;
    knopf.hidden = true;
    $("scan-merken").hidden = true;
    return;
  }
  const fx = img.clientWidth / img.naturalWidth;
  const fy = img.clientHeight / img.naturalHeight;
  el.hidden = false;
  el.style.left = (a.x * fx) + "px";
  el.style.top = (a.y * fy) + "px";
  el.style.width = (a.w * fx) + "px";
  el.style.height = (a.h * fy) + "px";
  // Zu kleine Ausschnitte ergeben keine brauchbare Erkennung
  const brauchbar = a.w > 40 && a.h > 40;
  knopf.hidden = !brauchbar;
  $("scan-merken").hidden = !brauchbar;
}

function scanAuswahlEinrichten() {
  const img = $("preview-img");
  const knopf = $("scan-ausschnitt");
  if (!img || !knopf) return;
  let start = null;

  const bildPunkt = (ev) => {
    const r = img.getBoundingClientRect();
    const p = ev.touches ? ev.touches[0] : ev;
    return {
      x: Math.max(0, Math.min(img.naturalWidth,
        (p.clientX - r.left) / r.width * img.naturalWidth)),
      y: Math.max(0, Math.min(img.naturalHeight,
        (p.clientY - r.top) / r.height * img.naturalHeight)),
    };
  };
  const ziehen = (ev) => {
    if (!start) return;
    ev.preventDefault();
    const jetzt = bildPunkt(ev);
    scanAuswahl = {
      x: Math.min(start.x, jetzt.x), y: Math.min(start.y, jetzt.y),
      w: Math.abs(jetzt.x - start.x), h: Math.abs(jetzt.y - start.y),
    };
    auswahlAnzeigen(scanAuswahl);
  };
  const ende = () => {
    start = null;
    document.removeEventListener("pointermove", ziehen);
    document.removeEventListener("pointerup", ende);
  };
  img.addEventListener("pointerdown", (ev) => {
    if (!lastScanFile) return;
    ev.preventDefault();
    start = bildPunkt(ev);
    scanAuswahl = null;
    auswahlAnzeigen(null);
    document.addEventListener("pointermove", ziehen);
    document.addEventListener("pointerup", ende);
  });

  $("scan-alle").addEventListener("click", () => alleFigurenErkennen(false));
  $("scan-weiter").addEventListener("click", () => alleFigurenErkennen(true));

  // Mehrere Rahmen sammeln. Für Figuren, die kreuz und quer liegen oder
  // versetzt hintereinander stehen, findet keine automatische Trennung
  // verlässlich die Grenzen – das habe ich in vier Anläufen gemessen. Von
  // Hand gezogene Rahmen stimmen dagegen immer, und mehrere hintereinander
  // sind schnell gezogen.
  $("scan-merken").addEventListener("click", () => {
    if (!scanAuswahl) return;
    gemerkteRahmen.push({ ...scanAuswahl });
    mehrfachRahmen(gemerkteRahmen);
    $("scan-rahmen").hidden = true;
    auswahlAnzeigen(null);
    scanAuswahl = null;
    gemerkteAnzeigen();
  });

  $("scan-gemerkt-los").addEventListener("click", async () => {
    if (!gemerkteRahmen.length || !lastScanFile) return;
    // Von Hand gezogene Rahmen waren bisher unbegrenzt – anders als die
    // automatische Trennung, die seit jeher bei FIND_MAX aufhört. Dieselbe
    // Zahl gilt jetzt für beide Wege.
    if (gemerkteRahmen.length > FIND_MAX) {
      toast(tr("Höchstens {max} Rahmen auf einmal – der Erkennungsdienst wird "
        + "kostenlos bereitgestellt.", { max: FIND_MAX }));
      return;
    }
    const status = $("scan-status");
    const gefunden = [];
    const kaesten = [];
    const nummern = [];
    try {
      const werk = await arbeitBildHolen();
      try {
        for (let i = 0; i < gemerkteRahmen.length; i++) {
          status.hidden = false;
          status.querySelector("[data-scan-text]").textContent =
            tr("Figur {i} von {n} …", { i: i + 1, n: gemerkteRahmen.length });
          const teil = await ausschnittBild(gemerkteRahmen[i], werk);
          if (!teil) continue;
          const fd = new FormData();
          fd.append("file", teil, "scan.jpg");
          try {
            const d = await api("/scan", { method: "POST", body: fd });
            if (d.items && d.items[0]) {
              gefunden.push(d.items[0]);
              kaesten.push(gemerkteRahmen[i]);
              nummern.push(i + 1);
            }
          } catch (_) { /* eine weniger, der Rest läuft weiter */ }
        }
      } finally { arbeitBildFreigeben(); }
      if (!gefunden.length) { toast(tr("Nichts erkannt.")); return; }
      scanBoxen = kaesten;
      renderScanResults(gefunden, nummern);
      toast(gefunden.length === 1 ? tr("1 Figur erkannt ✔")
        : tr("{n} Figuren erkannt ✔", { n: gefunden.length }));
    } finally {
      status.hidden = true;
      status.querySelector("[data-scan-text]").textContent = tr("Erkenne …");
    }
  });

  $("scan-gemerkt-weg").addEventListener("click", () => {
    gemerkteRahmen = [];
    document.querySelectorAll(".scan-mehr").forEach((e) => e.remove());
    gemerkteAnzeigen();
  });

  knopf.addEventListener("click", async () => {
    if (!scanAuswahl || !lastScanFile) return;
    knopf.disabled = true;
    $("scan-status").hidden = false;
    try {
      const gewaehlt = scanAuswahl;
      const teil = await ausschnittBild(scanAuswahl);
      arbeitBildFreigeben();
      const form = new FormData();
      form.append("file", teil, "scan.jpg");
      const data = await api("/scan", { method: "POST", body: form });
      scanBoxen = (data.items || []).length ? [gewaehlt] : [];
      renderScanResults(data.items || []);
      if (!(data.items || []).length) toast(tr("In diesem Ausschnitt nichts erkannt."));
      auswahlAnzeigen(null);
      scanAuswahl = null;
    } catch (e) {
      toast(e.message);
    } finally {
      knopf.disabled = false;
      $("scan-status").hidden = true;
    }
  });
}

const FIND_MAX = 10;   // mehr Figuren fragen wir in einem Durchgang nicht ab

/* Zu jedem angezeigten Treffer der Rahmen, aus dem er stammt – in denselben
   Maßen wie die Vorschau, also direkt für `ausschnittBild` brauchbar. Leer,
   wo es keinen gibt; dann kommt das ganze Foto zum Zug. */
let scanBoxen = [];

/* Hintergrundfarbe des Fotos – aus den vier Ecken gemittelt.

   Zum Ausblenden einer schon gefundenen Figur. Eine fest gewählte Farbe (weiß
   etwa) hinterlässt auf einem dunklen Tisch ein leuchtendes Rechteck, und
   genau solche Kanten hält der Erkennungsdienst dann für ein Objekt –
   gemessen: Mit unpassender Maskenfarbe fand er nach drei Figuren nichts
   mehr, mit passender alle vier. */
function hintergrundFarbe(ctx, w, h) {
  const ecken = [[2, 2], [w - 3, 2], [2, h - 3], [w - 3, h - 3]];
  let r = 0, g = 0, b = 0;
  ecken.forEach(([x, y]) => {
    const p = ctx.getImageData(x, y, 1, 1).data;
    r += p[0]; g += p[1]; b += p[2];
  });
  const n = ecken.length;
  return `rgb(${Math.round(r / n)}, ${Math.round(g / n)}, ${Math.round(b / n)})`;
}

/* Mehrere Figuren finden – reihum, mit dem Erkennungsdienst selbst.

   Die alte Spaltenanalyse suchte senkrechte Lücken und schnitt das Bild in
   Streifen. Bei Figuren, die sich berühren, gibt es keine Lücke: Auf einem
   Foto mit vier Klonkriegern nebeneinander wurde in **keinem** Streifen etwas
   erkannt.

   Der Dienst kann aber selbst lokalisieren – jede Antwort bringt einen Rahmen
   mit („hier geschaut"). Also: erkennen, den gefundenen Bereich in
   Hintergrundfarbe ausblenden, erneut fragen. Was übrig bleibt, wird beim
   nächsten Mal zum auffälligsten Objekt. Gemessen an genau diesem Foto:
   **4 von 4 Figuren, 73 bis 91 % sicher** – gegenüber 55 % für das Bild als
   Ganzes. Die Schleife hört von selbst auf, sobald nichts mehr kommt.

   Jede Runde liefert Fundort **und** Bestimmung in einer Antwort. Der Weg
   kostet damit nicht mehr Anfragen als der alte (dort: einmal suchen, dann je
   Ausschnitt eine) – und er kommt auch mit mehreren Reihen zurecht, weil
   nicht mehr senkrecht geschnitten wird. */
/* Zustand einer laufenden Reihum-Suche.

   Die Suche hört nach FIND_MAX Figuren auf – nicht weil mehr technisch nicht
   ginge, sondern weil jede Runde eine Anfrage an einen **kostenlos**
   bereitgestellten Dienst ist. Statt einer Wand gibt es deshalb ein
   „Weitersuchen": Die schon abgesuchte Zeichenfläche bleibt liegen, und wer
   mehr will, sagt es ausdrücklich. So entscheidet der Anwender über den
   Aufwand, nicht eine automatische Schleife.

   Die Zeichenfläche kostet rund vier Megabyte. Sie wird deshalb beim nächsten
   Foto und beim Verlassen des Ergebnisses wieder freigegeben. */
let reihumZustand = null;
let reihumLaeuft = false;

/* Megapixel, die außerhalb jeder anderen Zahl im Bericht liegen.

   Zwei blinde Flecken auf einmal:

   - Die Reihum-Zeichenfläche ist kein `<img>` (zählt also nicht bei
     „Bilder geladen"), hängt nicht im Dokument (`getElementsByTagName`
     findet sie nicht) und ihr Puffer liegt außerhalb von
     `usedJSHeapSize`. Sie ist mit rund 1,4 Megapixeln (das Foto wird auf
     1200 px verkleinert) kein Riese – aber sie war schlicht unsichtbar.

   - **Wichtiger: die Größe der geladenen Bilder.** „12 von 95 geladen"
     sagt nichts darüber, ob das 12 Daumennägel sind oder 12 Plakate.
     Entpackt kostet ein Bild Breite × Höhe × 4 Byte, und das steht in
     keiner Zahl, die dieser Bericht bisher führte. Beim Absturz vom
     29.08.2026 um 17:31 stand dort „7 MB · 12/95" – harmlos, solange man
     die Maße nicht kennt. */
function reihumMegapixel() {
  const c = reihumZustand && reihumZustand.c;
  return c ? c.width * c.height : 0;
}

function bildMegapixel() {
  let px = 0;
  const bilder = document.getElementsByTagName("img");
  for (let i = 0; i < bilder.length; i++) {
    const b = bilder[i];
    if (b.src && !b.src.startsWith("data:")) {
      px += (b.naturalWidth || 0) * (b.naturalHeight || 0);
    }
  }
  return px;
}

function reihumAufraeumen() {
  if (reihumZustand) {
    reihumZustand.c.width = reihumZustand.c.height = 0;
    reihumZustand = null;
  }
  const w = $("scan-weiter");
  if (w) w.hidden = true;
}

async function alleFigurenErkennen(weiter = false) {
  if (!lastScanFile) return;
  const knopf = $("scan-alle");
  const weiterKnopf = $("scan-weiter");
  const status = $("scan-status");
  knopf.disabled = true;
  if (weiterKnopf) weiterKnopf.disabled = true;

  if (!weiter || !reihumZustand) {
    reihumAufraeumen();
    const c = document.createElement("canvas");
    try {
      // Die Bitmap wird nur einmal gebraucht: zum Füllen der Zeichenfläche.
      // Danach hielten beide dieselbe Bildfläche doppelt im Speicher.
      const entpackt = await bildEntpacken(lastScanFile);
      c.width = entpackt.breite;
      c.height = entpackt.hoehe;
      const ctx = c.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(entpackt.bild, 0, 0);
      entpackt.schliessen();
      reihumZustand = { c, ctx, farbe: hintergrundFarbe(ctx, c.width, c.height),
        gefunden: [], treffer: [] };
    } catch (e) {
      c.width = c.height = 0;
      knopf.disabled = false;
      if (weiterKnopf) weiterKnopf.disabled = false;
      toast(e.message);
      return;
    }
  }
  const z = reihumZustand;
  reihumLaeuft = true;
  const flaeche = z.c.width * z.c.height;
  const vorher = z.gefunden.length;
  let anschlag = false;
  spur(weiter ? "Reihum: weitersuchen" : "Reihum-Suche startet");

  try {
    for (let runde = 0; runde < FIND_MAX; runde++) {
      anschlag = runde === FIND_MAX - 1;
      status.hidden = false;
      status.querySelector("[data-scan-text]").textContent =
        tr("Figur {i} suchen …", { i: z.gefunden.length + 1 });
      const blob = await new Promise((r) => z.c.toBlob(r, "image/jpeg", 0.9));
      if (!blob) { anschlag = false; break; }
      const fd = new FormData();
      fd.append("file", new File([blob], "scan.jpg", { type: "image/jpeg" }),
        "scan.jpg");
      let d;
      try {
        d = await api("/scan", { method: "POST", body: fd });
      } catch (e) {
        if (!z.gefunden.length) throw e;
        anschlag = false;
        break;                   // Kontingent erschöpft: mit dem Bisherigen weiter
      }
      const b = d.box;
      if (!d.items || !d.items[0] || !b || b.right <= b.left
          || b.lower <= b.upper) { anschlag = false; break; }
      const kasten = { x: b.left, y: b.upper,
        w: b.right - b.left, h: b.lower - b.upper };
      // Deckt der Rahmen fast das ganze Bild ab, ist nichts mehr zu trennen.
      if (kasten.w * kasten.h > flaeche * 0.8) {
        if (!z.gefunden.length) { z.gefunden.push(d.items[0]); z.treffer.push(kasten); }
        anschlag = false;
        break;
      }
      // Derselbe Fleck zweimal? Dann bringt Weitersuchen nichts mehr.
      const doppelt = z.treffer.some((t) => {
        const bx = Math.max(0, Math.min(t.x + t.w, kasten.x + kasten.w)
          - Math.max(t.x, kasten.x));
        const by = Math.max(0, Math.min(t.y + t.h, kasten.y + kasten.h)
          - Math.max(t.y, kasten.y));
        return bx * by > 0.7 * kasten.w * kasten.h;
      });
      if (doppelt) { spur("Reihum: derselbe Bereich – Schluss"); anschlag = false; break; }
      z.gefunden.push(d.items[0]);
      z.treffer.push(kasten);
      spur(`Reihum ${z.gefunden.length}: ${d.items[0].item_id} `
        + `(${d.items[0].score} %)`);
      z.ctx.fillStyle = z.farbe;
      z.ctx.fillRect(kasten.x, kasten.y, kasten.w, kasten.h);
    }

    if (!z.gefunden.length) {
      mehrfachRahmen([]);
      scanBoxen = [];
      reihumAufraeumen();
      toast(tr("Nichts erkannt – Rahmen von Hand ziehen."));
      return;
    }
    // In Lesereihenfolge nummerieren: Zeile für Zeile von oben, in der Zeile
    // von links. Die Erkennung findet die Figuren in beliebiger Folge – die
    // obere Reihe hieß sonst „16, 8, 13, 5 …" (11.10.2026).
    const folge = leseReihenfolge(z.treffer);
    z.treffer = folge.map((i) => z.treffer[i]);
    z.gefunden = folge.map((i) => z.gefunden[i]);
    mehrfachRahmen(z.treffer);
    scanBoxen = z.treffer;
    renderScanResults(z.gefunden, z.gefunden.map((_, i) => i + 1));
    const neu = z.gefunden.length - vorher;
    toast(neu === 1 ? tr("1 Figur erkannt ✔")
      : tr("{n} Figuren erkannt ✔", { n: neu }));
    // Am Anschlag ist womöglich noch mehr da – aber die nächste Runde kostet
    // wieder Anfragen, also entscheidet das der Anwender.
    if (weiterKnopf) weiterKnopf.hidden = !anschlag;
    if (!anschlag) reihumAufraeumen();
  } catch (e) {
    spur("Reihum abgebrochen: " + String(e.message).slice(0, 30));
    toast(e.message);
  } finally {
    reihumLaeuft = false;
    neuladenNachholen();
    // Die Zahl vorher merken: Endet die Suche endgültig, ist der Suchstand an
    // dieser Stelle schon freigegeben – im Protokoll stand dann „(–)" statt
    // der Zahl der gefundenen Figuren.
    spur(`Reihum-Suche fertig (${z.gefunden.length})`);
    knopf.disabled = false;
    if (weiterKnopf) weiterKnopf.disabled = false;
    status.hidden = true;
    status.querySelector("[data-scan-text]").textContent = tr("Erkenne …");
  }
}

/* Indizes der Rahmen `{x, y, w, h}` in Lesereihenfolge.

   Zeilen: nach der Mitte von oben nach unten durchgehen; ein Rahmen gehört
   zur laufenden Zeile, solange seine Mitte höchstens eine halbe mittlere
   Rahmenhöhe unter der Mitte der Zeile liegt. Dann jede Zeile von links nach
   rechts. Figuren auf einem Regalbrett stehen nie ganz gleich hoch – ein
   reines Sortieren nach y risse sie auseinander. */
function leseReihenfolge(boxen) {
  const mitte = (b) => b.y + b.h / 2;
  const hoehen = boxen.map((b) => b.h).sort((a, b) => a - b);
  const halb = (hoehen[Math.floor(hoehen.length / 2)] || 0) / 2;
  const nachY = boxen.map((b, i) => i).sort((a, b) => mitte(boxen[a]) - mitte(boxen[b]));
  const zeilen = [];
  for (const i of nachY) {
    const z = zeilen[zeilen.length - 1];
    if (z && mitte(boxen[i]) - z.mitte <= halb) {
      z.idx.push(i);
      z.mitte = z.idx.reduce((s, k) => s + mitte(boxen[k]), 0) / z.idx.length;
    } else {
      zeilen.push({ idx: [i], mitte: mitte(boxen[i]) });
    }
  }
  return zeilen.flatMap((z) => z.idx.sort((a, b) => boxen[a].x - boxen[b].x));
}

/* Alle gefundenen Bereiche gleichzeitig einrahmen. */
function mehrfachRahmen(boxen) {
  const wrap = document.querySelector(".scan-bild");
  const img = $("preview-img");
  wrap.querySelectorAll(".scan-mehr").forEach((e) => e.remove());
  // Zwei Bedeutungen in derselben Farbe verunsichern nur: Sobald die
  // nummerierten Rahmen stehen, verschwindet der des Dienstes.
  $("scan-rahmen").hidden = true;
  if (!img.naturalWidth) return;
  const fx = img.clientWidth / img.naturalWidth;
  const fy = img.clientHeight / img.naturalHeight;
  boxen.forEach((b, i) => {
    const d = document.createElement("div");
    d.className = "scan-rahmen scan-mehr";
    d.style.left = (b.x * fx) + "px";
    d.style.top = (b.y * fy) + "px";
    d.style.width = (b.w * fx) + "px";
    d.style.height = (b.h * fy) + "px";
    d.dataset.nr = i + 1;
    wrap.appendChild(d);
  });
}

/* Ausschnitt aus dem aufgenommenen Bild – mit etwas Rand, weil die
   Erkennung mit ein wenig Umgebung besser zurechtkommt. */
/* Arbeitskopie fürs Zuschneiden: das Original, entpackt auf höchstens
   ARBEIT_KANTE. Warum nicht die 1200-px-Vorschau nehmen, die ohnehin dasteht?
   Weil eine einzelne Figur unter vierzig darin keine 150 Pixel breit ist – und
   genau dieser Ausschnitt geht an die Erkennung. Mit 2400 hat derselbe
   Ausschnitt die **vierfache Fläche**.

   Warum nicht gleich das Original? Gemessen: Ein Ausschnitt direkt aus der
   12-MP-Datei (Quellrechteck) kostet rund 50 ms – **je Ausschnitt**, weil
   dabei jedes Mal das ganze Bild entpackt wird. Bei vierzig Figuren wären das
   vierzig volle Entpackvorgänge, und genau daran ist der Tab schon gestorben.
   Einmal auf 2400 entpacken kostet dieselben ~300 ms **insgesamt** und hält
   gut 17 MB, deren Lebensdauer wir kennen. */
const ARBEIT_KANTE = 2400;


let arbeitBildTimer = null;

function arbeitBildFreigeben() {
  clearTimeout(arbeitBildTimer);
  arbeitBildTimer = null;
  if (arbeitBild) { arbeitBild.schliessen(); arbeitBild = null; }
}

/* Wieder loslassen – aber nicht sofort: Wer mehrere Figuren nacheinander
   anlegt, soll das Foto nicht jedes Mal neu entpacken müssen.
   **Warum das überhaupt zählt:** Eine entpackte Bitmap von 2400 px liegt bei
   rund 23 MB, und die liegen **außerhalb** des JS-Speichers. In der Kurve
   unter „Speicher-Verlauf" sieht man davon nichts – im Renderer des Browsers
   ist sie trotzdem da. Genau solche unsichtbaren Brocken sind es, die einen
   Tab umbringen, während die Kurve flach bleibt. */
function arbeitBildSpaeterFreigeben(ms = 8000) {
  clearTimeout(arbeitBildTimer);
  arbeitBildTimer = setTimeout(arbeitBildFreigeben, ms);
}

async function arbeitBildHolen() {
  if (arbeitBild) return arbeitBild;
  const vorschau = $("preview-img");
  const quelle = originalScanFile || lastScanFile;
  if (!quelle) return null;
  let entpackt;
  try {
    const m = await bildMasse(quelle);
    const f = Math.min(1, ARBEIT_KANTE / Math.max(m.w, m.h));
    entpackt = f < 1
      ? await bildEntpacken(quelle, Math.round(m.w * f), Math.round(m.h * f))
      : await bildEntpacken(quelle);
  } catch (_) {
    try { entpackt = await bildEntpacken(lastScanFile); }
    catch (_2) { return null; }
  }
  // Die Rahmen liegen in den Maßen der Vorschau – hier wird umgerechnet.
  const breite = (vorschau && vorschau.naturalWidth) || entpackt.breite;
  arbeitBild = { ...entpackt, faktor: entpackt.breite / breite };
  return arbeitBild;
}

async function ausschnittBild(a, arbeit = null) {
  // Bei mehreren Ausschnitten wird **einmal** entpackt und wiederverwendet.
  // Vorher entpackte jeder Ausschnitt das Foto neu – bei fünf Figuren fünfmal
  // gut 20 MB, und die lagen zeitweise nebeneinander im Speicher.
  const werk = arbeit || await arbeitBildHolen();
  if (!werk) return null;
  const k = werk.faktor;
  const rand = Math.round(Math.max(a.w, a.h) * k * 0.08);
  const x = Math.max(0, Math.round(a.x * k) - rand);
  const y = Math.max(0, Math.round(a.y * k) - rand);
  const w = Math.min(werk.breite - x, Math.round(a.w * k) + rand * 2);
  const h = Math.min(werk.hoehe - y, Math.round(a.h * k) + rand * 2);
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  flaeche2d(c).drawImage(werk.bild, x, y, w, h, 0, 0, w, h);
  const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.9));
  c.width = c.height = 0;
  return new File([blob], "scan.jpg", { type: "image/jpeg" });
}

const EIGENBILD_KEY = "bf_eigenbild";
let eigenbildAn = localStorage.getItem(EIGENBILD_KEY) === "1";

/* Das eigene Foto **zusätzlich** an den Artikel hängen – wie die Bilder, die
   Käufer bei BrickLink beisteuern. Das Katalogbild bleibt, wo es ist; das
   Foto erscheint in der Galerie daneben.

   Hochgeladen wird erst beim Anlegen, nicht beim Anzeigen der Treffer: Wer
   nur schaut oder abbricht, lädt nichts hoch. */
async function eigenbildAnhaengen(it, i, erzwingen = false) {
  if (!it || it._eigenbild) return;
  // Im Live-Scanner entscheiden die Haken an den Ansichten, nicht der
  // Schalter „Mein Foto zusätzlich“ – den gibt es dort nicht (Mac-App).
  if (livescanModus() && livescanEintrag()) return livescanAnsichtenAnhaengen(it);
  if (!eigenbildAn && !erzwingen) return;
  let datei = null;
  try {
    datei = scanBoxen[i] ? await ausschnittBild(scanBoxen[i]) : null;
  } catch (_) { /* dann das ganze Foto */ } finally {
    // `ausschnittBild` entpackt das Foto dafür in voller Arbeitsgröße. Ohne
    // diese Zeile blieb es bis zum nächsten Foto liegen – unsichtbar für
    // jede Messung, aber sehr wohl im Speicher des Browsers.
    arbeitBildSpaeterFreigeben();
  }
  if (!datei) datei = lastScanFile || null;
  if (!datei) return;
  const form = new FormData();
  form.append("file", datei);
  try {
    const res = await api("/upload_image", { method: "POST", body: form });
    await api("/item_photos", { method: "POST", body: {
      item_type: it.item_type || "minifig", item_id: it.item_id,
      url: res.url,
    }});
    it._eigenbild = true;
    spur("Eigenes Foto am Artikel");
  } catch (e) {
    toast(e.message);
  }
}

/* `nummern`: bei mehreren Figuren die Nummer des Rahmens im Foto je Treffer.
   Bei 21 Figuren war sonst nicht zu sehen, welche Karte zu welchem Rahmen
   gehört (11.10.2026). Nummern statt Position, weil von Hand gezogene
   Rahmen ohne Treffer wegfallen – die Lücke bleibt dann sichtbar. */
function renderScanResults(items, nummern = null) {
  const box = $("scan-results");
  // Die Reihenfolge kommt schon aufsteigend und muss bleiben: `scanBoxen[i]`
  // gehört zur Karte i (Ausschnitt fürs eigene Foto).
  if (!nummern || nummern.length !== items.length || items.length < 2) {
    nummern = null;
  }
  if (!items.length) {
    box.innerHTML = `<p class="empty">Keine Übereinstimmung gefunden.<br>
      Versucht es mit besserem Licht und neutralem Hintergrund –
      oder legt sie unten als <b>eigene Figur</b> mit diesem Foto an.</p>`;
    return;
  }
  // Unter 60 % ist der Treffer geraten. Beim Regalfoto ist der Grund fast
  // immer derselbe: Die Figur füllt einen Bruchteil des Bildes, und die
  // Erkennung sieht **ein** Objekt je Anfrage – nicht vierzig.
  const unsicher = items.length === 1 && items[0].score < 60 && lastScanFile;
  box.innerHTML = (unsicher
    ? `<p class="search-hint">${esc(tr("Nur mäßig sicher. Die Erkennung "
      + "sucht immer ein einzelnes Objekt im Bild – stehen viele Figuren "
      + "darauf, zieh einen Rahmen um eine davon oder fotografiere ein paar "
      + "wenige aus der Nähe."))}</p>` : "")
    + (lastScanFile ? `<label class="wahl-kasten">
        <input type="checkbox" id="scan-eigenbild"${eigenbildAn ? " checked" : ""}>
        <span>📷 <b>Mein Foto zusätzlich am Artikel.</b> Das Katalogbild
          bleibt – mein Foto kommt in der Galerie daneben, bei mehreren
          Figuren jeweils der Ausschnitt, in dem sie gefunden wurde.</span>
      </label>` : "")
    + items.map((it, i) => {
    const scoreCls = it.score >= 60 ? "badge-score" : "badge badge-low";
    const base = `${nrZeigen(it.item_id)}${it.category ? " · " + it.category : ""}`;
    return `
    <div class="card" data-sug-id="${esc(it.item_id)}" data-sug-base="${esc(base)}">
      <div class="card-head">
        ${nummern ? `<span class="scan-nr" aria-label="${esc(tr("Rahmen {n}", { n: nummern[i] }))}">${nummern[i]}</span>` : ""}
        <img class="card-img" src="${imgSrc(it.img_url, true)}" data-gid="${esc(it.item_id)}" data-gtype="${esc(it.item_type || "minifig")}" alt="" loading="lazy">
        <div class="card-title">
          <strong>${esc(it.name)}</strong>
          <div class="sub" data-sug-sub>${esc(base)}</div>
          <span class="badge ${scoreCls}">${esc(tr("{n} % sicher", { n: it.score }))}</span><span class="badge badge-type">${esc(it.item_type)}</span>
          <span class="badge badge-owned" data-owned hidden></span>
        </div>
      </div>
      <!-- **Eine Hauptsache, der Rest leiser.** Vorher standen hier vier
           gleich große Knöpfe mit demselben kräftigen Rahmen – „Zur
           Sammlung" will man fast immer, „Liste" fast nie, und BrickLink
           führt aus der App heraus. Sie passten nicht nebeneinander, also
           brach jede Beschriftung um: „＋ Zur / Sammlung", „☆ / Merken".

           Jetzt derselbe Aufbau wie in der Katalogliste und im Steckbrief:
           ein breiter Knopf, die Nebensachen als Zeichen, der Weg nach
           draußen als Verweis. -->
      <div class="card-actions scan-tasten">
        <button class="mini-btn add" data-add="${i}">${esc(tr("＋ Zur Sammlung"))}</button>
        <button class="mini-btn zeichen" data-want="${i}"
          title="${esc(tr("Merken"))}" aria-label="${esc(tr("Merken"))}">☆</button>
        ${state.user && state.user.is_dealer ? `<button class="mini-btn zeichen" data-cart="${i}"
          title="${esc(tr("Auf eine Liste"))}" aria-label="${esc(tr("Auf eine Liste"))}">🛒</button>` : ""}
        ${lastScanFile ? `<button class="mini-btn" data-foto="${i}" hidden>${esc(tr("📷 Nur Foto dazu"))}</button>` : ""}
      </div>
      ${it.bricklink_url ? `<div class="karte-weiter"><a href="${esc(it.bricklink_url)}"
        target="_blank" rel="noopener">${esc(tr("Bei BrickLink ansehen"))} ↗</a></div>` : ""}
    </div>`;
  }).join("");

  const schalter = $("scan-eigenbild");
  if (schalter) {
    schalter.addEventListener("change", () => {
      eigenbildAn = schalter.checked;
      localStorage.setItem(EIGENBILD_KEY, eigenbildAn ? "1" : "0");
      toast(eigenbildAn ? tr("Eigene Fotos werden übernommen 📷")
        : tr("Eigene Fotos bleiben aus"));
    });
  }

  // Nur das Foto, sonst nichts – für Artikel, die längst in der Sammlung
  // stehen. Unabhängig vom Kästchen oben: Das gilt fürs Anlegen, hier ist
  // das Foto der ganze Zweck.
  box.querySelectorAll("[data-foto]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const i = Number(btn.dataset.foto);
      const it = items[i];
      btn.disabled = true;
      btn.textContent = tr("Lade …");
      try {
        await eigenbildAnhaengen(it, i, true);
        if (it._eigenbild) {
          btn.textContent = tr("📷 Foto dabei ✔");
          toast(tr("Foto zum Artikel gelegt 📷"));
        } else {
          btn.textContent = tr("📷 Nur Foto dazu");
          btn.disabled = false;
        }
      } catch (e) {
        toast(e.message);
        btn.textContent = tr("📷 Nur Foto dazu");
        btn.disabled = false;
      }
    });
  });

  // **Kein `meta` hier.** Die Scan-Ergebnisse kommen in einem Stück, es gibt
  // keine zweite Seite – anders als bei den Suchvorschlägen, wo `detailVon`
  // sagt, ab welchem Treffer die teuren Abrufe ansetzen. Bis 2.88.33 stand
  // hier trotzdem `meta.detailVon`, kopiert aus `renderSuggestions`
  // (2.86.5). `meta` gibt es in dieser Funktion nicht, und die Ausnahme flog
  // **vor** dem Verdrahten der Knöpfe: Die Karte stand da, „＋ Zur Sammlung"
  // tat nichts, und es gab nicht einmal eine Fehlermeldung.
  enrichSuggestions(items);
  scanDoppelgaenger(box, items);
  wireWantButtons(box, items, eigenbildAnhaengen);
  wireCartButtons(box, items, eigenbildAnhaengen);

  // Tipp auf ein Scan-Ergebnis öffnet die Detailansicht – wie in der Suche.
  // Nicht bei Knopf/Link/Bild/Eingabefeld und nicht, solange ein Formular
  // (Bezahlt/Zustand oder Listen-Ablauf) in der Karte offen ist.
  box.querySelectorAll("[data-sug-id]").forEach((card, i) => {
    card.classList.add("tappable");
    card.addEventListener("click", (ev) => {
      // [data-info]: Der Prüfhinweis öffnet den Steckbrief des Doppelgängers.
      if (ev.target.closest("button, a, input, textarea, select, label, .card-img, [data-info]")) return;
      if (card.querySelector("[data-cond-row], [data-cart-row]")) return;
      openSuggestModal(items[i]);
    });
  });

  box.querySelectorAll("[data-add]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const it = items[Number(btn.dataset.add)];
      const card = btn.closest(".card");
      if (card.querySelector("[data-cond-row]")) return;
      const actions = card.querySelector(".card-actions");
      actions.hidden = true;
      const row = document.createElement("div");
      // **Eine Zeile.** Ein Tipp auf den Zustand nimmt die Figur sofort auf –
      // das ist der schnellste Weg in die Sammlung. Vorher standen hier ein
      // Feld über die volle Breite, ein Satz in Klammern, zwei große grüne
      // Knöpfe und ein „Abbrechen" so groß wie das Hinzufügen selbst. Auch
      // der erste Umbau (2.88.35) war im Betrieb noch „zu mächtig": Auf der
      // breiten Karte zog sich das Feld über 650 Pixel. Jetzt steht alles
      // in einer Reihe, Abbrechen als rotes ✕ dahinter – dieselbe Sprache
      // wie der Löschen-Knopf in der Sammlung. Dass der Tipp sofort
      // speichert, sagt der Hinweis am Knopf.
      row.className = "zust-reihe";
      row.setAttribute("data-cond-row", "");
      row.innerHTML = `
        <input data-add-paid class="paid-input" inputmode="decimal"
          placeholder="${esc(tr("Bezahlt {cur}", { cur: curSymbol() }))}"
          aria-label="${esc(tr("Bezahlt {cur} (optional)", { cur: curSymbol() }))}">
        <button class="mini-btn add" data-c="used"
          title="${esc(tr("Als gebraucht aufnehmen"))}">${esc(tr("Gebraucht"))}</button>
        <button class="mini-btn add" data-c="new"
          title="${esc(tr("Als neu aufnehmen"))}">${esc(tr("Neu"))}</button>
        <button class="mini-btn zust-abbruch" data-cancel
          title="${esc(tr("Abbrechen"))}" aria-label="${esc(tr("Abbrechen"))}">✕</button>`;
      actions.after(row);
      row.querySelector("[data-cancel]").addEventListener("click", () => {
        row.remove();
        actions.hidden = false;
      });
      row.querySelectorAll("[data-c]").forEach((b) => {
        b.addEventListener("click", async () => {
          const paidRaw = row.querySelector("[data-add-paid]").value
            .trim().replace(",", ".");
          let paidPrice = null;
          if (paidRaw) {
            const n = Number(paidRaw);
            if (!Number.isFinite(n) || n < 0) {
              toast("Bezahlt bitte als Zahl, z. B. 4,50");
              return;
            }
            paidPrice = Math.round(n * 100) / 100;
          }
          b.disabled = true;
          try {
            await eigenbildAnhaengen(it, Number(btn.dataset.add));
            const res = await api("/collection", { method: "POST", body: {
              item_id: it.item_id, item_type: it.item_type || "minifig",
              name: it.name, img_url: it.img_url,
              bricklink_url: it.bricklink_url,
              condition: b.dataset.c, paid_price: paidPrice,
            }});
            toast(res.merged
              ? tr("Schon vorhanden – Anzahl erhöht (jetzt {n}×)", { n: res.quantity })
              : tr("Zur Sammlung hinzugefügt ✔ ({zustand})",
                  { zustand: b.dataset.c === "new" ? tr("Neu") : tr("Gebraucht") }));
            row.remove();
            await askSetFigures(it, b.dataset.c);
            actions.hidden = false;
          } catch (e) {
            toast(e.message);
            b.disabled = false;
          }
        });
      });
    });
  });
}

/* ---------------------------------------------------------------- Sammlung */
/* Welcher Ladevorgang der jüngste ist. Ohne diese Nummer gewann schlicht
   der, dessen Antwort zuletzt eintraf – auch wenn er der ältere war und
   nach einer anderen Abfrage suchte. Genau daran scheiterte der Sprung zu
   einem Set: Der Treffer stand kurz da und wurde von der vollständigen
   Sammlung überschrieben (gemeldet am 08.09.2026). */
let sammlungLauf = 0;

async function loadCollection(showSpinner = false) {
  const meinLauf = ++sammlungLauf;
  const q = $("search").value;
  const sort = $("sort").value;
  const typeFilter = $("type-filter").value;
  const list = $("collection-list");
  // Beim Öffnen des Tabs sofort eine Lade-Anzeige zeigen, damit die Sekunde
  // bis zum fertigen Aufbau nicht wie ein Hänger wirkt.
  if (showSpinner) {
    $("collection-empty").hidden = true;
    list.setAttribute("aria-busy", "true");
    list.innerHTML = brickLoading("Sammlung wird geladen …");
    // Dem Browser eine Bildaufbau-Runde geben, damit der Spinner sichtbar ist,
    // bevor der (bei großer Sammlung rechenintensive) Aufbau beginnt.
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  }
  try {
    const data = await api("/collection?q=" + encodeURIComponent(q)
      + "&sort=" + encodeURIComponent(sort)
      + "&item_type=" + encodeURIComponent(typeFilter));
    // Überholt? Dann gehört das Ergebnis zu einer Abfrage, die niemand
    // mehr sehen will – und es darf die neuere nicht überschreiben.
    if (meinLauf !== sammlungLauf) return;
    state.collection = data.items;
    $("stat-total").textContent = data.stats.total;
    $("stat-unique").textContent = data.stats.unique_items;
    $("stat-value").textContent = data.stats.total_value
      ? fmtEur(data.stats.total_value) : "–";
    $("stat-value-sub").textContent = data.stats.unpriced > 0
      ? tr("Wert · {n} ohne Preis", { n: data.stats.unpriced })
      : tr("Wert (BrickLink Ø)");
    renderCollection();
  } catch (e) {
    if (meinLauf === sammlungLauf) toast(e.message);
  } finally {
    // Die Lade-Anzeige gehört dem jüngsten Lauf: Ein überholter darf sie
    // nicht wegnehmen, solange der neuere noch arbeitet.
    if (meinLauf === sammlungLauf) list.removeAttribute("aria-busy");
  }
}

const ICON_LIST = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none"'
  + ' stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">'
  + '<path d="M8 6h13M8 12h13M8 18h13"/>'
  + '<circle cx="3.5" cy="6" r="1.3" fill="currentColor" stroke="none"/>'
  + '<circle cx="3.5" cy="12" r="1.3" fill="currentColor" stroke="none"/>'
  + '<circle cx="3.5" cy="18" r="1.3" fill="currentColor" stroke="none"/></svg>';
/* Vier Kacheln – dichter als das Raster mit seinen zweien. */
const ICON_KOMPAKT = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none"'
  + ' stroke="currentColor" stroke-width="2" stroke-linecap="round">'
  + '<rect x="3" y="3" width="7" height="7" rx="1.5"/>'
  + '<rect x="14" y="3" width="7" height="7" rx="1.5"/>'
  + '<rect x="3" y="14" width="7" height="7" rx="1.5"/>'
  + '<rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>';

const ICON_GRID = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none"'
  + ' stroke="currentColor" stroke-width="2" aria-hidden="true">'
  + '<rect x="3" y="3" width="8" height="8" rx="1.5"/>'
  + '<rect x="13" y="3" width="8" height="8" rx="1.5"/>'
  + '<rect x="3" y="13" width="8" height="8" rx="1.5"/>'
  + '<rect x="13" y="13" width="8" height="8" rx="1.5"/></svg>';

/* Die drei Ansichten der Sammlung, im Kreis geschaltet.

   `kompakt` ist die dichteste: nur Bild und Nummer, vier je Reihe, und ein
   Tipp öffnet den Steckbrief. Wer 600 Figuren hat, sieht damit fünfzig auf
   einmal statt acht – zum Durchblättern und Wiederfinden. Liste und Raster
   bleiben, wie sie waren; die Vorgabe ist unverändert `list`. */
const COLL_ANSICHTEN = ["list", "grid", "kompakt"];
const COLL_NAMEN = { list: "Liste", grid: "Raster", kompakt: "Kompakt" };


function collAnsicht() {
  const w = localStorage.getItem("bf_collview") || "list";
  return COLL_ANSICHTEN.includes(w) ? w : "list";
}


function applyCollView() {
  const list = $("collection-list");
  const btn = $("btn-collview");
  const jetzt = collAnsicht();
  if (list) {
    list.classList.toggle("grid-mode", jetzt === "grid");
    list.classList.toggle("kompakt-mode", jetzt === "kompakt");
  }
  if (btn) {
    // Zeigt Symbol und Namen der Ansicht, in die man wechselt
    const naechste = COLL_ANSICHTEN[
      (COLL_ANSICHTEN.indexOf(jetzt) + 1) % COLL_ANSICHTEN.length];
    const symbol = { list: ICON_LIST, grid: ICON_GRID,
                     kompakt: ICON_KOMPAKT }[naechste];
    btn.innerHTML = symbol
      + `<span class="vt-label">${esc(tr(COLL_NAMEN[naechste]))}</span>`;
    btn.title = tr("Zur Ansicht {name} wechseln",
                   { name: tr(COLL_NAMEN[naechste]) });
    btn.setAttribute("aria-label", btn.title);
  }
}

/* Der Steckbrief einer Sammlungs-Karte.

   **In Abschnitte geteilt (29.08.2026).** Er ist über Monate gewachsen und
   war zuletzt eine flache Liste aus zehn Blöcken – Anzahl, Zustand,
   Bezahlt, Tauschbörse, Thema, Notizen, BrickLink-Nummer, Verweise,
   enthaltene Teile, Marktpreise – ohne erkennbaren Zusammenhang.

   Vier Überschriften, und **alles bleibt sichtbar**: Zuklappen spart
   Scrollweg, kostet aber bei jedem Öffnen einen Tipper, und die Preise
   sieht man beim Bewerten fast immer an. Die Reihenfolge innerhalb der
   Abschnitte ist unverändert.

   Ein Abschnitt, der leer bliebe – „Nachschlagen" ohne BrickLink-Zugang –,
   wird gar nicht erst gezeichnet. Eine Überschrift über nichts ist
   schlechter als keine. */
function steckbriefTeil(titel, inhalt, extra = "") {
  const roh = inhalt.trim();
  if (!roh) return "";
  return `<section class="sb-teil">
          <h4 class="sb-titel">${esc(tr(titel))}${extra}</h4>
          ${roh}
        </section>`;
}

/* Die Kacheln im Kopf des Popups: Kaufpreis, Wert, Gewinn.

   **Warum sie nicht in der Zeilenliste stehen.** Der Steckbrief hatte sie
   als Zeilen unter „Mein Exemplar" – Beschriftung links, Inhalt rechts,
   gleich laut wie „Anzahl" und „Zustand". Wonach man das Fenster öffnet,
   ist aber fast immer eine dieser drei Zahlen, und man musste dafür an
   Bild und Namen vorbeiblättern.

   Nur bei Händlern: Ohne Kaufpreis gibt es weder Gewinn noch etwas zu
   vergleichen, und der Durchschnittspreis steht ohnehin in der Unterzeile
   (`collSubMeta`), die dann auch sichtbar bleibt.

   Wert und Gewinn kommen aus `profitLine()`, weil die Verdrahtung an drei
   Stellen `[data-profit]` neu befüllt, sobald sich Kaufpreis oder Menge
   ändern. Fehlt eine der beiden Angaben, liefert sie "" – dann steht die
   Kaufpreis-Kachel allein, und das Raster rückt nach. */
function steckbriefKopfzahlen(item) {
  if (!(state.user && state.user.is_dealer)) return "";
  return `
        <div class="paid-block sb-kacheln">
          <div class="sb-kachel">
            <span class="sb-kachel-label">${esc(tr("Bezahlt"))}
              <button class="sb-mini" data-paid-edit
                title="${esc(tr("Kaufpreis bearbeiten"))}"
                aria-label="${esc(tr("Kaufpreis bearbeiten"))}">✎</button>
              <button class="sb-mini kauf-plus" data-kauf-neu
                title="Weiterer Kauf" aria-label="Weiterer Kauf">＋</button>
            </span>
            <span class="sb-kachel-zahl sb-geld">
              <input data-paid class="paid-input" inputmode="decimal"
                placeholder="0,00" value="${fmtPaidInput(item.paid_price)}">
              <span class="paid-suffix" data-cur>${esc(curSymbol())}<span data-paid-src>${item.paid_price != null ? paidSrcIcon(item) : ""}</span></span>
            </span>
          </div>
          <span class="sb-profit" data-profit>${profitLine(item)}</span>
        </div>
        <div class="kaufbuch" data-kaufbuch hidden></div>`;
}

function collCardDetails(it) {
  const needsBlNo = /^(fig-|manuell-|custom-)/.test(it.item_id);

  // **Beschriftung links, Inhalt rechts.** Vorher stand jedes Wort –
  // „Zustand", „Thema", „Notizen" – allein auf einer Zeile, mit der
  // ganzen Breite daneben frei. Das kostete bei jedem Steckbrief vier bis
  // fünf Zeilen Höhe (29.08.2026).
  //
  // Nur die Notizen bleiben gestapelt: Ein Textfeld braucht die Breite.
  // **Bezahlt und Wert stehen oben in den Kacheln**, seit das Popup mit
  // dem Bild aufmacht – hier stünden sie doppelt. Anzahl und Zustand
  // bleiben Zeilen: Sie sind Bedienung, keine Kennzahl.
  const meins = `
        <div class="sb-zeile">
          <span class="sb-label">${esc(tr("Anzahl"))}</span>
          <div class="qty">
            <button data-qty="-1" class="${it.quantity <= 1 ? "qty-del" : ""}" aria-label="${esc(it.quantity <= 1 ? tr("Aus der Sammlung löschen") : tr("Anzahl verringern"))}">${it.quantity <= 1 ? TRASH_SVG : "−"}</button>
            <span data-qty-val>${it.quantity}</span>
            <button data-qty="1" aria-label="Anzahl erhöhen">＋</button>
          </div>
        </div>
        <div class="sb-zeile">
          <span class="sb-label">${esc(tr("Zustand"))}</span>
          <div class="sb-zustand" role="group">
            <button class="cond ${it.condition === "used" ? "sel" : ""}" data-cond="used">${esc(tr("Gebraucht"))}</button>
            <button class="cond ${it.condition === "new" ? "sel" : ""}" data-cond="new">${esc(tr("Neu"))}</button>
          </div>
        </div>
        ${state.hubConnected ? `
        <label class="share-toggle">
          <input type="checkbox" data-share ${it.shared ? "checked" : ""}>
          🤝 In der Tauschbörse anbieten
        </label>` : ""}
        <label>Notizen <span class="notes-status" data-notes-status aria-live="polite"></span></label>
        <textarea data-notes placeholder="z. B. Zustand, Herkunft, Set …">${esc(it.notes)}</textarea>`;

  // **Das Thema steht oben im Kopf und wird nicht mehr gesetzt** – es kommt
  // aus dem Katalog. Hier bleibt, was man wirklich einmal richtigstellt:
  // die BrickLink-Nummer bei selbst angelegten Artikeln.
  const einordnung = `
        ${needsBlNo && state.bricklinkLookup ? `
        <label>BrickLink-Nr. setzen (für Preise & exakte Variante)</label>
        <div class="detail-row">
          <input data-fix-no placeholder="z. B. sw0815" autocapitalize="none" class="fix-input">
          <button class="mini-btn add" data-fix-btn>Übernehmen</button>
          ${it.img_url ? `<button class="mini-btn" data-fix-auto>🔍 Automatisch</button>` : ""}
        </div>` : ""}`;

  const nachschlagen = `
        ${priceGuideUrl(it) || it.bricklink_url
          || (it.item_type === "set" && bauanleitungLink(it.item_id)) ? `
        <div class="detail-row btn-grid">
          ${priceGuideUrl(it) ? `<a class="mini-btn link" href="${esc(priceGuideUrl(it))}" target="_blank" rel="noopener">Preisverlauf ↗</a>` : ""}
          ${it.bricklink_url ? `<a class="mini-btn link" href="${esc(it.bricklink_url)}" target="_blank" rel="noopener">BrickLink ↗</a>` : ""}
          ${it.item_type === "set" ? bauanleitungLink(it.item_id) : ""}
        </div>` : ""}
        ${it.item_type === "set" && !/^(manuell-|custom-)/.test(it.item_id) ? `
        <div class="detail-row">
          <button class="mini-btn" data-figs>👥 Enthaltene Figuren anzeigen</button>
        </div>
        <div class="set-figs" data-figs-out></div>` : ""}
        ${it.item_type === "minifig" && state.bricklinkPrices && !needsBlNo ? `
        <div class="detail-row">
          <button class="mini-btn" data-parts>🧩 Enthaltene Teile anzeigen</button>
        </div>
        <div class="set-figs" data-parts-out></div>` : ""}`;

  // **Die Zielfelder stehen immer im Dokument, die Überschrift nicht.**
  // Die Verdrahtung schreibt in `[data-price-out]` und `[data-history]`;
  // ein fehlendes Ziel wäre ein stiller Fehler. Ohne BrickLink-Zugang
  // bleiben sie aber leer, und dann stünde „MARKTPREISE" über nichts.
  const preisfelder = `
        <div class="price-result" data-price-out></div>
        <div class="price-history" data-history></div>`;
  const hatPreise = state.bricklinkPrices && !needsBlNo;
  // **Ohne Überschrift.** „MARKTPREISE" über einem Blatt, dessen Reiter
  // „Preise" heißt, sagt dasselbe zweimal. Der Auffrischen-Knopf, der
  // vorher in dieser Überschrift saß, steht jetzt oben rechts im Blatt.
  // Ohne Zugang bleibt das Blatt leer – dann darf es auch keinen Reiter
  // geben. Die Felder stehen trotzdem im Dokument (siehe unten), sonst
  // schriebe die Verdrahtung ins Leere.
  // Sets bekommen das Blatt immer: UVP und Brickmerge-Preis stehen dort
  // (`setdatenEinsetzen` füllt `[data-set-preise]`), auch ohne Zugang.
  const neupreis = it.item_type === "set"
    && !/^(custom-|manuell-)/.test(it.item_id || "");
  // **↻ nur bei BrickLink.** Mit dem Preisdienst holt die Instanz einmal am
  // Tag den ganzen Abzug; der Knopf läse nur denselben Stand noch einmal
  // und tat sichtbar nichts (10.10.2026).
  const auffrischen = hatPreise && state.preisquelle !== "hub";
  const preise = hatPreise || neupreis
    ? `<div class="sb-preisblatt">
        ${neupreis ? `<div class="sb-neupreis" data-set-preise></div>` : ""}
        ${hatPreise ? `${auffrischen ? `${neupreis ? `<div class="sb-preis-zeile">` : ""}<button class="icon-btn" data-price
          title="${esc(tr("Preise jetzt aktualisieren"))}"
          aria-label="${esc(tr("Preise jetzt aktualisieren"))}">↻</button>${neupreis ? `</div>` : ""}` : ""}
        ${preisfelder}` : ""}
      </div>`
    : "";

  // **Drei Blätter statt einer langen Rolle.**
  //
  // Beim Umbau am 29.08.2026 war Zuklappen bewusst verworfen worden, weil
  // es „bei jedem Öffnen einen Tipper kostet". Das gilt weiter – deshalb
  // liegen die Preise auf dem **ersten** Blatt: Wonach man fast immer
  // sucht, kostet keinen Tipper. Was seltener gebraucht wird, liegt
  // daneben, statt das Fenster auf über tausend Bildpunkte zu strecken.
  //
  // Ein Blatt ohne Inhalt bekommt keinen Reiter – dieselbe Regel wie bei
  // den Abschnitten. Bleibt nur eines übrig, entfällt die Reiterleiste
  // ganz: Ein einzelner Reiter ist keine Wahl, nur eine Überschrift.
  const blaetter = [
    ["exemplar", tr("Exemplar"), steckbriefTeil("Mein Exemplar", meins)],
    ["preise", tr("Preise"), preise],
    ["mehr", tr("Mehr"), steckbriefTeil("Nachschlagen", nachschlagen)
      + steckbriefTeil("Einordnung", einordnung)],
  ].filter(([, , inhalt]) => inhalt.trim());

  const reiter = blaetter.length > 1 ? `
        <div class="sb-reiter" role="tablist">
          ${blaetter.map(([schluessel, name], i) => `
          <button role="tab" data-blatt="${schluessel}"
            aria-selected="${i === 0}">${esc(name)}</button>`).join("")}
        </div>` : "";

  return `
      <div class="card-details" hidden>
        ${reiter}
        ${blaetter.map(([schluessel, , inhalt], i) => `
        <div class="sb-blatt" data-blatt-inhalt="${schluessel}"${i ? " hidden" : ""}>
          ${inhalt}
        </div>`).join("")}
        ${hatPreise ? "" : `<div hidden>${preisfelder}</div>`}
        <div class="meta">${esc(tr("Erfasst von {wer} am {datum}", { wer: it.added_by_name || tr("unbekannt"), datum: new Date(it.added_at * 1000).toLocaleDateString(dateLocale()) }))}</div>
      </div>`;
}

/* Kopf einer Sammlungs-Karte. Der (umfangreiche) Detailblock entsteht erst
   beim Aufklappen – das hält das DOM bei großen Sammlungen schlank. */
function collCardHtml(it) {
  return `
    <div class="card${it.img_url ? " has-bg" : ""}" data-id="${it.id}"${
      it.img_url ? ` data-bg="${imgSrc(it.img_url, true)}"` : ""}>
      <div class="card-head">
        <img class="card-img" src="${imgSrc(it.img_url, true)}" data-gid="${esc(it.item_id)}" data-gtype="${esc(it.item_type || "minifig")}" alt="" loading="lazy">
        <span class="qty-badge" data-qty-val>${it.quantity}</span>
        <div class="card-title">
          <strong>${esc(nameAnzeige(it))}</strong>
          <div class="sub" data-sub-id>${esc(collSubId(it))}</div>
          <div class="sub" data-sub>${esc(collSubMeta(it))}</div>
          ${setFigsText(it) ? `<div class="sub sub-figs">${esc(setFigsText(it))}</div>` : ""}
        </div>
        <div class="qty">
          <button data-qty="-1" class="${it.quantity <= 1 ? "qty-del" : ""}" aria-label="${esc(it.quantity <= 1 ? tr("Aus der Sammlung löschen") : tr("Anzahl verringern"))}">${it.quantity <= 1 ? TRASH_SVG : "−"}</button>
          <span data-qty-val>${it.quantity}</span>
          <button data-qty="1" aria-label="Anzahl erhöhen">＋</button>
        </div>
      </div>
    </div>`;
}

const THEME_NONE = "Ohne Thema";

function themeIcon(name) {
  if (name === THEME_NONE) return "❔";
  if (name === "Custom") return "🎨";       // wie der Schalter beim Erfassen
  return "🗂️";
}

/* Zugeklappte Themen merken, damit die Ansicht nach dem Neuladen bleibt. */
function collapsedThemes() {
  try {
    return new Set(JSON.parse(localStorage.getItem("bf_themes_closed") || "[]"));
  } catch (_) { return new Set(); }
}

function storeCollapsedThemes(set) {
  localStorage.setItem("bf_themes_closed", JSON.stringify([...set]));
}

/* Bei Sortierung „Thema" wird nach Thema gruppiert – jede Gruppe eine
   aufklappbare Karte mit Stückzahl und Wert. */
function renderThemeGroups(list, items) {
  const groups = [];
  const byName = new Map();
  items.forEach((it) => {
    const key = it.theme || THEME_NONE;
    let g = byName.get(key);
    if (!g) { g = { name: key, items: [], pieces: 0, value: 0 }; byName.set(key, g); groups.push(g); }
    g.items.push(it);
    g.pieces += it.quantity;
    // net_value kommt vom Server und folgt derselben Regel wie die Kopfsumme:
    // Figuren, die in eigenen Sets stecken, zählen nicht doppelt.
    if (it.net_value) g.value += it.net_value;
  });

  const closed = collapsedThemes();
  themenGruppen = groups;
  list.innerHTML = groups.map((g, gi) => {
    const isClosed = closed.has(g.name);
    return `
    <section class="theme-group${isClosed ? " closed" : ""}" data-theme="${esc(g.name)}" data-gruppe="${gi}">
      <button class="theme-head" aria-expanded="${!isClosed}">
        <span class="theme-caret" aria-hidden="true">▾</span>
        <span class="theme-name">${themeIcon(g.name)} ${esc(g.name)}</span>
        <span class="theme-count">${esc(g.items.length === 1
          ? tr("1 Eintrag") : tr("{n} Einträge", { n: g.items.length }))}${
          g.pieces !== g.items.length
            ? esc(tr(" · {n} Stück", { n: g.pieces })) : ""}${
          g.value > 0 ? ` · ${fmtEur(g.value)}` : ""}</span>
      </button>
      <div class="theme-body">${g.name === THEME_NONE
        ? `<p class="search-hint">${esc(tr("Für diese Einträge ist noch kein "
          + "Thema bestimmt."))} <button class="mini-btn" data-theme-fix>`
          + `${esc(tr("🔄 Themen nachladen"))}</button><br>`
          + `${esc(tr("Bleibt danach etwas übrig, hat der Katalog dazu "
            + "nichts: Teile führt BrickLink nach Form. Auf der Karte lässt "
            + "sich das Thema von Hand setzen."))}</p>` : ""}</div>
    </section>`;
    // Platzhalterhöhe, solange die Karten fehlen. Ohne sie stehen alle
    // Gruppen übereinander auf einem Fleck, liegen damit alle im
    // Sichtbereich – und füllen sich sofort alle auf einmal.
  }).join("");

  // Die Karten einer Gruppe entstehen erst, wenn die Gruppe zu sehen ist.
  // Zugeklappte Gruppen sind unsichtbar und kosten damit gar nichts – vorher
  // steckten auch sie mit allen Karten im Dokument.
  const koerper = [...list.querySelectorAll(".theme-body")];
  const proKarte = list.classList.contains("grid-mode") ? 65 : 104;
  koerper.forEach((b) => {
    const g = groups[Number(b.closest(".theme-group").dataset.gruppe)];
    if (g) b.style.minHeight = (g.items.length * proKarte) + "px";
  });
  if ("IntersectionObserver" in window) {
    nachschubBeobachter = new IntersectionObserver((eintraege) => {
      eintraege.forEach((e) => { if (e.isIntersecting) gruppeFuellen(e.target); });
    }, { rootMargin: "800px 0px" });
    koerper.forEach((b) => nachschubBeobachter.observe(b));
  } else koerper.forEach(gruppeFuellen);

  // Der Knopf steckte bisher nur unter „Mehr → Sortierung" – also weit weg
  // von der Stelle, an der die Lücke auffällt.
  list.querySelectorAll("[data-theme-fix]").forEach((b) => {
    b.addEventListener("click", (ev) => {
      ev.stopPropagation();
      refreshThemes();
    });
  });

  list.querySelectorAll(".theme-head").forEach((head) => {
    head.addEventListener("click", () => {
      const sec = head.closest(".theme-group");
      const name = sec.dataset.theme;
      const nowClosed = !sec.classList.contains("closed");
      sec.classList.toggle("closed", nowClosed);
      head.setAttribute("aria-expanded", String(!nowClosed));
      const set = collapsedThemes();
      nowClosed ? set.add(name) : set.delete(name);
      storeCollapsedThemes(set);
      if (!nowClosed) gruppeFuellen(sec.querySelector(".theme-body"));
    });
  });
}

/* Karten einer Themengruppe nachreichen – einmal je Gruppe. */
let themenGruppen = [];

function gruppeFuellen(body) {
  if (!body || body.dataset.gefuellt) return;
  const sec = body.closest(".theme-group");
  const g = themenGruppen[Number(sec && sec.dataset.gruppe)];
  if (!g) return;
  body.dataset.gefuellt = "1";
  body.style.minHeight = "";        // ab jetzt tragen die Karten die Höhe
  const huelle = document.createElement("div");
  huelle.innerHTML = g.items.map(collCardHtml).join("");
  [...huelle.children].forEach((c) => {
    body.appendChild(c);
    karteVerdrahten(c, state.collection);
    // Auch hier jede Karte: Der Beobachter gibt das `<img>` frei, und
    // das hat jede.
    if (bgBeobachter) bgBeobachter.observe(c);
  });
}

function renderCollection() {
  closeCardModal();     // ein offenes Popup gehört zu den alten Karten
  const list = $("collection-list");
  const items = state.collection;
  applyCollView();
  const gesucht = $("search").value.trim() !== "" || $("type-filter").value !== "";
  $("collection-empty").hidden = items.length > 0 || gesucht;
  const grouped = $("sort").value === "theme" && items.length > 0;
  list.classList.toggle("by-theme", grouped);
  nachschubBeenden();
  hintergrundBeobachten(list);      // erst der Beobachter, dann die Karten
  if (grouped) renderThemeGroups(list, items);
  else if (!items.length && gesucht) {
    // Vorher blieb hier eine leere Fläche: keine Karten, kein Hinweis –
    // man wusste nicht, ob nichts passt oder noch geladen wird.
    list.innerHTML = `<p class="empty">${esc(tr("Nichts gefunden."))}<br>`
      + `${esc(tr("Andere Schreibweise probieren oder die Filter zurücksetzen."))}`
      + ` <button class="mini-btn" data-filter-reset>${esc(tr("Filter zurücksetzen"))}</button></p>`;
    list.querySelector("[data-filter-reset]").addEventListener("click", () => {
      $("search").value = "";
      $("type-filter").value = "";
      loadCollection();
    });
    kiNachschlagen(list, $("search").value.trim());
  } else {
    list.innerHTML = "";
    kartenNachschub(list, items);
    return;                          // verdrahtet wird blockweise
  }

  list.querySelectorAll(".card").forEach((card) => karteVerdrahten(card, items));
}

/* Zweiter Anlauf, wenn die Suche nichts fand.

   Die Namen in der Sammlung kommen von BrickLink und sind englisch, die
   Oberfläche ist deutsch: „Ritter" fand nichts, obwohl die Figur als
   „Castle Knight" in der Datenbank liegt. Die optionale lokale KI übersetzt
   den Begriff; gefunden wird weiterhin nur in der eigenen Datenbank.

   Läuft bewusst **nach** dem Hinweis „Nichts gefunden": Wer keine KI
   eingerichtet hat oder wessen Dienst schweigt, sieht genau das, was vorher
   auch dastand. */
async function kiNachschlagen(list, q) {
  if (!state.uebersetzt || !q) return;
  const warten = document.createElement("p");
  warten.className = "empty ki-hinweis";
  warten.textContent = tr("Suche nach englischen Begriffen …");
  list.appendChild(warten);
  let daten;
  try {
    daten = await api("/collection/suggest?q=" + encodeURIComponent(q)
      + "&item_type=" + encodeURIComponent($("type-filter").value));
  } catch (e) {
    warten.remove();
    return;                      // stumm: die normale Suche steht schon da
  }
  // Inzwischen weitergetippt? Dann gehört die Antwort zu einer alten Frage
  // und würde eine längst überholte Liste einblenden.
  if ($("search").value.trim() !== q) { warten.remove(); return; }
  warten.remove();
  if (!daten || !daten.items || !daten.items.length) return;
  // Die Karten lesen ihre Daten aus `state.collection` – sonst zeigt ein
  // Klick auf einen Vorschlag die Angaben des alten Suchlaufs.
  state.collection = daten.items;
  nachschubBeenden();
  const begriffe = (daten.begriffe || []).join(", ");
  list.innerHTML = `<p class="empty ki-hinweis">`
    + `${esc(tr("Nichts gefunden – die lokale KI hat übersetzt."))}<br>`
    + `${esc(tr("Auch gesucht nach: {begriffe}", { begriffe }))}</p>`;
  kartenNachschub(list, daten.items);
}

/* Karten kommen blockweise ins Dokument.

   Bis hierher entstanden beim Öffnen der Sammlung alle Karten auf einmal:
   gemessen 14.697 Elemente und 837 Bilder in einem Rutsch, bei 815
   Einträgen. Der JS-Speicher blieb dabei klein – entpackte Bilder liegen
   außerhalb, und genau daran ist der Tab wiederholt gestorben.

   Jetzt steht am Ende der Liste eine Marke. Kommt sie in die Nähe des
   Fensters, wird der nächste Block angehängt. Wer oben bleibt, hat nie mehr
   als einen Block im Dokument; wer durchscrollt, bekommt sie nach und nach
   statt alle gleichzeitig. */
const KARTEN_BLOCK = 60;
let nachschubBeobachter = null;
let nachschubLaden = null;        // hängt den nächsten Block an

function nachschubBeenden() {
  if (nachschubBeobachter) {
    nachschubBeobachter.disconnect();
    nachschubBeobachter = null;
  }
  nachschubLaden = null;
}

function kartenNachschub(list, items) {
  // **Ein voriger Lauf endet hier, nicht irgendwann.** Beide Aufrufer tun
  // das zwar schon – aber wenn es einer vergisst, hängen zwei Läufe an
  // derselben Liste, und der ältere legt beim Aufräumen den jüngeren still.
  nachschubBeenden();

  let gezeigt = 0;
  const marke = document.createElement("div");
  marke.className = "nachschub-marke";
  list.appendChild(marke);
  // **Der Beobachter gehört diesem Lauf**, nicht der Datei. Vorher stand er
  // nur in `nachschubBeobachter`, und `fertig()` beendete über
  // `nachschubBeenden()` immer den *aktuellen* – nach einem Neuzeichnen also
  // den des neuen Laufs. Die Liste hörte dann lautlos auf nachzuladen.
  let beobachter = null;

  const block = () => {
    // **Die Marke kann weg sein, während der Beobachter noch meldet.**
    // `renderCollection` beendet den Nachschub und leert danach die Liste –
    // eine bereits eingereihte Meldung des Beobachters läuft trotzdem noch
    // durch. Dann zeigt `marke` ins Leere, und `insertBefore` wirft
    // `NotFoundError`. Am 24.09.2026 aus der App gemeldet und nachgestellt:
    // Marke entfernen, `nachschubLaden()` rufen – derselbe Fehler.
    //
    // Ohne diese Prüfung kämen obendrein Karten aus dem *alten* Bestand in
    // die neue Liste, denn `items` und `gezeigt` gehören noch zum alten Lauf.
    if (marke.parentNode !== list) { fertig(); return; }
    const teil = items.slice(gezeigt, gezeigt + KARTEN_BLOCK);
    if (!teil.length) { fertig(); return; }
    const huelle = document.createElement("div");
    huelle.innerHTML = teil.map(collCardHtml).join("");
    const neue = [...huelle.children];
    neue.forEach((c) => list.insertBefore(c, marke));
    gezeigt += teil.length;
    neue.forEach((c) => {
      karteVerdrahten(c, items);
      // **Jede Karte anmelden, nicht nur die mit Hintergrund.** Der
      // Beobachter gibt auch das `<img>` frei, und das hat jede Karte.
      // Die Anmeldung in `hintergrundBeobachten` greift hier nicht: Sie
      // läuft, bevor die Karten überhaupt im Dokument stehen.
      if (bgBeobachter) bgBeobachter.observe(c);
    });
    if (gezeigt >= items.length) { fertig(); return; }
    // **Nachfassen, solange die Marke sichtbar bleibt.** Der Beobachter
    // meldet nur den *Übergang* ins Bild. In der Liste schieben 60 Karten
    // die Marke aus dem Blick, und beim Scrollen kommt sie neu – in der
    // kompakten Ansicht sind 60 Karten fünf Reihen, die Marke bleibt
    // stehen, und es kam nie ein zweites Ereignis. Der Bildschirm blieb
    // halb leer und nichts lud nach (29.08.2026).
    //
    // Neu anmelden erzwingt eine frische Meldung; liegt die Marke immer
    // noch im Blick, folgt der nächste Block. Das endet von selbst, sobald
    // sie verdrängt ist oder die Liste zu Ende geht.
    if (beobachter) {
      beobachter.unobserve(marke);
      beobachter.observe(marke);
    }
  };

  const fertig = () => {
    if (beobachter) { beobachter.disconnect(); beobachter = null; }
    // Die Verweise in der Datei nur zurücknehmen, wenn sie noch diesem Lauf
    // gehören – sonst entzieht ein alter Lauf dem neuen den Boden.
    if (nachschubLaden === block) {
      nachschubLaden = null;
      nachschubBeobachter = null;
    }
    marke.remove();
  };

  // `nachschub` gehört zur Liste, nicht zum Fenster: In der Rasteransicht
  // liegt die Marke sonst neben den Karten statt darunter.
  beobachter = new IntersectionObserver((eintraege) => {
    if (eintraege.some((e) => e.isIntersecting)) block();
  }, { rootMargin: "1200px 0px" });
  nachschubBeobachter = beobachter;   // damit `nachschubBeenden` ihn erreicht

  nachschubLaden = block;
  block();                       // der erste Block sofort
  if (beobachter) beobachter.observe(marke);
}

/* Sorgt dafür, dass ein bestimmter Eintrag wirklich im Dokument steht –
   für den Sprung zu einem Set, das weiter hinten liegt. */
function karteSicherstellen(id) {
  const list = $("collection-list");
  const da = () => list.querySelector(`[data-id="${id}"]`);
  let schutz = 500;               // gegen eine Endlosschleife bei Unfug
  while (!da() && nachschubLaden && schutz-- > 0) nachschubLaden();
  // Nach Thema gruppiert gibt es keine Blöcke, sondern Gruppen – dann eben
  // alle aufmachen, bis der Eintrag dabei ist.
  if (!da()) {
    for (const b of list.querySelectorAll(".theme-body")) {
      gruppeFuellen(b);
      if (da()) break;
    }
  }
  return !!da();
}

/* Verdrahtung einer einzelnen Karte. Stand früher als Rumpf einer Schleife
   über *alle* Karten hier – das ging nur, solange alle auf einmal im
   Dokument standen. */
function karteVerdrahten(card, items) {
  {
    const id = Number(card.dataset.id);
    const item = items.find((i) => i.id === id);
    const canPrice = state.bricklinkPrices && !/^(fig-|manuell-|custom-)/.test(item.item_id);

    const deleteEntry = async () => {
      if (!(await frage(tr("„{name}“ wirklich löschen?", { name: item.name }), { gefahr: true }))) return;
      try {
        // Erst fragen (solange das Set noch da ist), dann löschen
        await askRemoveSetFigures(item);
        await api("/collection/" + id, { method: "DELETE" });
        sammlungAuffrischen();
      } catch (e) { toast(e.message); }
    };

    // Mengen-Knöpfe verdrahten (im Kopf sofort, im Detailbereich nach dem
    // Aufklappen). `root` grenzt ein, welche Knöpfe gemeint sind.
    const wireQty = (root) => {
      // Aktualisiert wird die Karte, in der der Knopf sitzt – die Listen-Karte
      // oder (beim Popup) die Karte im Overlay.
      const scope = root.closest(".card") || root;
      root.querySelectorAll("[data-qty]").forEach((btn) => {
        btn.addEventListener("click", async (ev) => {
          ev.stopPropagation();
          const step = Number(btn.dataset.qty);
          // Letztes Exemplar: derselbe Ablauf wie der Löschen-Knopf
          if (step < 0 && item.quantity <= 1) { await deleteEntry(); return; }
          const newQty = item.quantity + step;
          if (newQty < 1) return;
          try {
            await api("/collection/" + id, { method: "PATCH", body: { quantity: newQty } });
            item.quantity = newQty;
            scope.querySelectorAll("[data-qty-val]").forEach((s) => {
              s.textContent = newQty;
            });
            // Minus-Knopf wird zum Papierkorb, sobald nur noch eines übrig ist
            scope.querySelectorAll('[data-qty="-1"]').forEach((b) => {
              b.innerHTML = newQty <= 1 ? TRASH_SVG : "−";
              b.classList.toggle("qty-del", newQty <= 1);
              b.setAttribute("aria-label", newQty <= 1
                ? tr("Aus der Sammlung löschen") : tr("Anzahl verringern"));
            });
            updateStatsOnly();
          } catch (e) { toast(e.message); }
        });
      });
    };

    card.querySelectorAll("[data-jump-set]").forEach((b) => {
      b.addEventListener("click", (ev) => {
        ev.stopPropagation();
        jumpToSet(b.dataset.jumpSet);
      });
    });

    const moreBtn = card.querySelector("[data-more-sets]");
    if (moreBtn) {
      moreBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const span = card.querySelector(".more-sets");
        span.hidden = !span.hidden;
        moreBtn.textContent = span.hidden
          ? `+${span.querySelectorAll(".set-link").length} weitere ▾`
          : "weniger ▴";
      });
    }

    wireQty(card.querySelector(".card-head"));

    card.querySelector(".card-head").addEventListener("click", (ev) => {
      if (ev.target.closest(".qty") || ev.target.closest(".set-link")) return;
      // **In der kompakten Ansicht ist das Bild die Kachel.** Dort muss ein
      // Tipp darauf den Steckbrief öffnen; sonst bliebe die Ansicht stumm,
      // weil es außer Bild und Nummer nichts zum Antippen gibt. In Liste
      // und Raster führt das Bild weiterhin in die Großansicht.
      if (ev.target.closest(".card-img") && collAnsicht() !== "kompakt") return;
      openCardModal(item, id, card, deleteEntry, wireQty, canPrice);
    });
  }
}

/* Der weiche Hintergrund ist der teuerste Teil einer Karte: ein zweites Bild
   pro Eintrag – und für CSS-Hintergründe gibt es kein `loading="lazy"`. Bei
   815 Einträgen wurden dadurch beim Öffnen der Sammlung 815 Bilder auf einmal
   geholt (gemessen), zusätzlich zu den ausgelieferten der Karten. Der
   JS-Speicher blieb dabei unauffällig – das Bildmaterial liegt außerhalb, und
   genau daran ist der Tab gestorben.

   Jetzt bekommt eine Karte ihr Hintergrundbild erst, wenn sie in die Nähe des
   Fensters kommt, und gibt es wieder her, sobald sie weit weg ist. Damit sind
   nie mehr als eine Handvoll gleichzeitig im Speicher. */
let bgBeobachter = null;

function cssUrl(url) {
  return `url("${String(url).replace(/["\\]/g, "\\$&")}")`;
}

/* Das Bild einer Karte loslassen, die weit aus dem Blick ist.

   **Warum das nötig ist.** Die Sammlung lädt beim Scrollen blockweise nach
   und räumte nie auf: Jede Karte blieb mit ihrem Bild im Dokument. Der
   Fehlerbericht vom 28.08.2026 zeigt den Endstand vor dem Absturz –
   **15.033 Elemente und 844 Bilder**, dann war der Renderer tot.

   Der Speicherwert stand dabei bei 11 MB. Entpackte Bilder zählen nicht zu
   `usedJSHeapSize`; bei 844 Stück sind das dreistellig MB, die keine
   Messung in der App je gesehen hat.

   Entfernt wird die Karte **nicht** – das verschöbe die Scrollposition und
   verlöre den aufgeklappten Zustand. Nur die Bildquelle wird getauscht;
   Maße und Platzhalter bleiben, das Bild kommt beim Zurückscrollen aus dem
   Zwischenspeicher des Browsers sofort wieder. */
function bildFreigeben(karte, sichtbar) {
  const img = karte.querySelector("img.card-img");
  if (!img) return;
  if (sichtbar) {
    if (img.dataset.src) {
      img.src = img.dataset.src;
      delete img.dataset.src;
    }
  } else if (!img.dataset.src && img.src && img.src !== IMG_PLACEHOLDER) {
    img.dataset.src = img.src;
    img.src = IMG_PLACEHOLDER;
  }
}


function hintergrundBeobachten(root) {
  if (bgBeobachter) bgBeobachter.disconnect();
  if (!("IntersectionObserver" in window)) {
    // Ohne Beobachter lieber gar kein Hintergrund als alle auf einmal
    return;
  }
  bgBeobachter = new IntersectionObserver((eintraege) => {
    eintraege.forEach((e) => {
      bildFreigeben(e.target, e.isIntersecting);
      const url = e.target.dataset.bg;
      if (!url) return;
      if (e.isIntersecting) e.target.style.setProperty("--bg-img", cssUrl(url));
      else e.target.style.removeProperty("--bg-img");
    });
    // **300 statt 800 Pixel.** Drei Absturzberichte mit dem neuen Messwert
    // zeigen 76 %, 64 % und 89 % der Bilder geladen – bei einer Messung im
    // Browser waren es 15 %. Der Unterschied ist der Rand: Bei 800 px
    // bleibt ein Band von rund 2.500 px Höhe geladen, und in der Sammlung
    // sind das dreistellig viele Kacheln (29.08.2026).
    //
    // 300 px reichen zum Vorausladen beim Scrollen – so weit kommt niemand
    // zwischen zwei Bildaufbauten. Wer zurückscrollt, sieht das Bild
    // ohnehin sofort: Der Browser hält es im eigenen Zwischenspeicher, nur
    // die Karte hielt keine Verbindung mehr dorthin.
  }, { rootMargin: "300px 0px" });
  // **Jede Karte, nicht nur die mit Hintergrund.** Das Bild einer Karte
  // muss auch dann losgelassen werden, wenn sie kein `data-bg` hat.
  root.querySelectorAll(".card").forEach((c) => bgBeobachter.observe(c));
}


/* ── Katalog durchblättern ──────────────────────────────────────────────
   Die Suche beantwortet „wo ist X?". Diese Liste beantwortet die andere
   Frage: „was gibt es überhaupt, und was davon fehlt mir?"

   Sie hat einen eigenen Bildbeobachter. Der gemeinsame `bgBeobachter`
   kennt nur eine Wurzel – wer ihn hier übernähme, würde die Sammlung im
   Rücken abmelden, und deren Bilder blieben unbeaufsichtigt hängen.
   Genau das steckt hinter den Abstürzen (29.08.2026). */

const KAT_BLOCK = 80;          // Zeilen je Nachschub-Schritt
let katBeobachter = null;
let katBildBeobachter = null;
const katStand = {
  thema: "", kopf: "", art: "minifig", q: "", filter: "",
  eintraege: [], gesamt: 0, gezeigt: 0, laeuft: false, letzterBlock: "",
};

function katBildFreigeben(zeile, sichtbar) {
  const img = zeile.querySelector("img.kat-bild");
  if (!img) return;
  if (sichtbar) {
    if (img.dataset.src) { img.src = img.dataset.src; delete img.dataset.src; }
  } else if (!img.dataset.src && img.src && img.src !== IMG_PLACEHOLDER) {
    img.dataset.src = img.src;
    img.src = IMG_PLACEHOLDER;
  }
}

function katBilderBeobachten() {
  if (katBildBeobachter) katBildBeobachter.disconnect();
  if (!("IntersectionObserver" in window)) {
    katBildBeobachter = null;
    return;
  }
  // Derselbe Rand wie in der Sammlung: 300 px halten die Zahl der
  // entpackten Bilder zweistellig, und die zählen nicht zum JS-Speicher.
  katBildBeobachter = new IntersectionObserver((eintraege) => {
    eintraege.forEach((e) => katBildFreigeben(e.target, e.isIntersecting));
  }, { rootMargin: "300px 0px" });
}

/* **Das Merken sitzt am Bild, nicht am Zeilenende.**

   Dort stand ein zweiter 44-px-Knopf. Er kostete den Namen 46 Pixel – und
   der Name ist das, woran man die Figur erkennt; bei BrickLink-Namen
   entscheidet oft das letzte Wort („Short Red Stripes" gegen „Long Red
   Stripes"). Gemerkt wird ohnehin selten, angesehen ständig.

   Also ein kleines Zeichen am Daumennagel, das nur *anzeigt*. Auf die
   Merkliste kommt die Figur über ihr Popup – ein Tipp mehr für den
   seltenen Fall, dafür breiter für den häufigen.

   **Ein Stern, kein Herz.** Der Katalog war die einzige Stelle mit einem
   Herz; die Wunschliste trägt einen Stern im Reiter, und beim Scannen
   heißt es „☆ Merken". Zwei Zeichen für dieselbe Liste sind eins zu viel. */
function katStern(wunsch) {
  return wunsch
    ? `<span class="kat-wunsch" role="img"
         aria-label="${esc(tr("Steht auf der Wunschliste"))}">\u2605</span>`
    : "";
}

function katZeile(e) {
  const bild = imgSrc(e.img_url, true);
  const jahr = e.jahr ? String(e.jahr) : "";
  // **Umgekehrt zur Sammlung: erst der Platzhalter, dann das Bild.** Dort
  // steht die Adresse im HTML und der Beobachter räumt hinterher auf – bei
  // 80 Zeilen je Nachschub-Schritt hieße das 80 Bilder auf einen Schlag,
  // von denen 60 sofort wieder wegkämen. Hier lädt der Beobachter, statt
  // freizugeben; geladen wird nur, was wirklich in die Nähe kommt.
  const ohneNamen = !e.name || e.name === e.item_no;
  return `<div class="kat-zeile" data-nr="${esc(e.item_no)}">
    <span class="kat-bildfeld">
      <img class="kat-bild" src="${IMG_PLACEHOLDER}" data-src="${bild}"
           alt="" decoding="async">
      ${katStern(e.wunsch)}
    </span>
    <div class="kat-text">
      <div class="kat-name${ohneNamen ? " kat-namenlos" : ""}">${
        esc(ohneNamen ? e.item_no : e.name)}</div>
      <div class="kat-nr">${esc(ohneNamen
        ? (jahr || tr("Name folgt"))
        : e.item_no + (jahr ? " · " + jahr : ""))}</div>
    </div>
    ${e.besitz > 1 ? `<span class="kat-anzahl">${e.besitz}×</span>` : ""}
    <div class="kat-marken">
      <button class="kat-marke${e.besitz ? " an" : ""}" data-marke="habe"
        aria-label="${esc(tr(e.besitz ? "Hab ich" : "Als vorhanden merken"))}"
        aria-pressed="${e.besitz ? "true" : "false"}">✔</button>
    </div>
  </div>`;
}

/* Nachschub: Die Liste liegt vollständig im Speicher, im Dokument steht
   aber immer nur, was gebraucht wird. Bei 1.579 Figuren ist der
   Unterschied zwischen 80 und 1.579 Zeilen der zwischen flüssig und
   sekundenlang blockiert. */
function katNachschub() {
  const liste = $("kat-liste");
  const marke = liste.querySelector(".kat-mehr");
  if (marke) marke.remove();
  const bis = Math.min(katStand.gezeigt + KAT_BLOCK, katStand.eintraege.length);
  // **Die Blocknummer steht zwischen den Karten, nicht in einer.** Sie
  // gehört zur Gliederung, nicht zu den Artikeln – auf der grauen Fläche
  // gelesen trennt sie, innerhalb der weißen Karte wäre sie eine Zeile
  // wie jede andere. Also bekommt jeder Block seine eigene Karte.
  let html = "";
  const spuelen = () => {
    if (!html) return;
    let gruppe = liste.lastElementChild;
    if (!gruppe || !gruppe.classList.contains("kat-gruppe")) {
      liste.insertAdjacentHTML("beforeend", '<div class="kat-gruppe"></div>');
      gruppe = liste.lastElementChild;
    }
    gruppe.insertAdjacentHTML("beforeend", html);
    html = "";
  };
  for (let i = katStand.gezeigt; i < bis; i++) {
    const e = katStand.eintraege[i];
    if (e.block && e.block !== katStand.letzterBlock) {
      spuelen();                       // die vorige Karte schließen
      katStand.letzterBlock = e.block;
      liste.insertAdjacentHTML("beforeend",
        `<div class="kat-block" data-block="${esc(e.block)}">`
        + esc(e.block) + `</div><div class="kat-gruppe"></div>`);
    }
    html += katZeile(e);
  }
  katStand.gezeigt = bis;
  spuelen();
  if (bis < katStand.eintraege.length) {
    liste.insertAdjacentHTML("beforeend", '<div class="kat-mehr"></div>');
  }
  liste.querySelectorAll(".kat-zeile").forEach((z) => {
    if (z.dataset.beob) return;
    z.dataset.beob = "1";
    // Ohne Beobachter (sehr alte Browser) lieber alles zeigen als nichts:
    // Eine Liste voller Platzhalter wäre unbrauchbar.
    if (katBildBeobachter) katBildBeobachter.observe(z);
    else katBildFreigeben(z, true);
  });
  const mehr = liste.querySelector(".kat-mehr");
  if (mehr && katBeobachter) katBeobachter.observe(mehr);
}

function katNachschubBeobachten() {
  if (katBeobachter) katBeobachter.disconnect();
  if (!("IntersectionObserver" in window)) return;
  katBeobachter = new IntersectionObserver((eintraege) => {
    if (eintraege.some((e) => e.isIntersecting)) katNachschub();
  }, { rootMargin: "1200px 0px" });
}

/* Der Sprungbalken rechts. Er zeigt die Hunderterblöcke, die es wirklich
   gibt – bei „Fehlt mir" sind das weniger als bei „Alle". */
function katBalkenZeichnen() {
  const bloecke = [];
  katStand.eintraege.forEach((e) => {
    if (e.block && bloecke[bloecke.length - 1] !== e.block) bloecke.push(e.block);
  });
  // Das Kürzel über den Zahlen: „SW" über „12" ist sw12xx. Ohne den Kopf
  // stehen dort nur Zahlen, und die erklären sich nicht von selbst.
  $("kat-balken-kopf").textContent = katStand.kopf;
  $("kat-balken-zahlen").innerHTML = bloecke.map((b) =>
    `<button data-sprung="${esc(b)}">${esc(b)}</button>`).join("");
  $("kat-balken").hidden = bloecke.length < 3;
  katBalkenMitziehen();
}

/* Der Balken zeigt mit, wo man gerade ist.

   Vorher war nur markiert, was man zuletzt angetippt hatte – wer scrollte,
   sah eine Markierung, die nicht mehr stimmte. */
let katBalkenTakt = null;

function katBalkenMitziehen() {
  if (katBalkenTakt) return;
  katBalkenTakt = requestAnimationFrame(() => {
    katBalkenTakt = null;
    const koepfe = $("kat-liste").querySelectorAll(".kat-block");
    if (!koepfe.length) return;
    // Der oberste Blockkopf, der schon durchgelaufen ist – also der Block,
    // in dem die erste sichtbare Zeile steht.
    const grenze = koepfe[0].getBoundingClientRect().height + 70;
    let aktuell = koepfe[0].dataset.block;
    koepfe.forEach((k) => {
      if (k.getBoundingClientRect().top <= grenze) aktuell = k.dataset.block;
    });
    document.querySelectorAll("#kat-balken-zahlen button").forEach((b) =>
      b.classList.toggle("sel", b.dataset.sprung === aktuell));
  });
}

/* Zu einem Block springen. Steht er noch nicht im Dokument, wird so lange
   nachgeschoben, bis er da ist – sonst führt der Balken bei Block 15 ins
   Leere, weil erst 80 Zeilen geladen sind. */
/* Wo steht ein Block wirklich?

   Nicht an der Überschrift messen: Die klebt (`position: sticky`), und
   alle schon durchlaufenen stapeln sich unsichtbar unter der Kopfleiste.
   Für jede von ihnen meldet der Browser dann **diese** Position – und
   zwar sowohl über `getBoundingClientRect().top` als auch über
   `offsetTop`. Gemessen am 29.08.2026: Block 08 und Block 15 lagen
   angeblich zwölf Pixel auseinander, obwohl 7.000 Zeilen dazwischen
   stehen. Ein Sprung nach oben rechnete daraufhin „bin schon da" und
   bewegte sich nicht.

   Die erste Zeile hinter der Überschrift klebt nicht und steht da, wo
   sie steht. */
function blockAnfang(kopf) {
  const zeile = kopf.nextElementSibling || kopf;
  return zeile.getBoundingClientRect().top + window.scrollY;
}

function katSpringen(block) {
  const finden = () =>
    $("kat-liste").querySelector(`[data-block="${CSS.escape(block)}"]`);
  let schutz = 0;
  while (!finden() && katStand.gezeigt < katStand.eintraege.length
         && schutz++ < 100) {
    katNachschub();
  }
  // **Noch etwas darunter nachschieben.** Sonst steht der angesprungene
  // Block ganz am Ende des Geladenen, und der Browser kann nicht weiter
  // scrollen als bis zum Dokumentende: Der Sprung wird abgeschnitten und
  // man landet eine halbe Seite zu früh (gemessen: Ziel 414 px statt 57 px
  // unter der Kopfleiste, 29.08.2026).
  while (finden() && katStand.gezeigt < katStand.eintraege.length
         && schutz++ < 200
         && document.body.scrollHeight - blockAnfang(finden())
            < window.innerHeight * 1.5) {
    katNachschub();
  }
  const ziel = finden();
  if (ziel) {
    // **Hart springen, nicht sanft.** Über einen Block liegen schnell
    // 40.000 Pixel; sanftes Scrollen darüber dauert Sekunden und lädt
    // unterwegs jedes Bild, an dem es vorbeikommt.
    //
    // Und **mit Abstand nach oben**: `scrollIntoView` richtet am oberen
    // Fensterrand aus, dort klebt aber die Kopfleiste. Der angesprungene
    // Blockkopf lag darunter, und sichtbar blieb der Kopf des Blocks
    // davor – man landete gefühlt eine Seite zu früh.
    const leiste = document.querySelector(".topbar");
    // Kopfleiste **plus** die Blocküberschrift selbst: Sonst steht die
    // Überschrift zwar oben, die erste Zeile aber darunter versteckt.
    const abstand = (leiste ? leiste.getBoundingClientRect().height : 55)
      + ziel.getBoundingClientRect().height + 2;
    window.scrollTo({ top: Math.max(0, blockAnfang(ziel) - abstand),
                      behavior: "auto" });
  }
  katBalkenMitziehen();
}

/* Was der Katalog überhaupt enthält – der Abzug bringt bisher nur
   Minifiguren mit. Ein Schalter, der immer in einen leeren Raum führt, ist
   schlechter als gar keiner. */
let katArten = null;

function katArtenSchalter() {
  if (!katArten) return;
  document.querySelectorAll("[data-katart]").forEach((b) => {
    const n = katArten[b.dataset.katart] || 0;
    b.disabled = !n;
    b.title = n ? "" : tr("Dazu liegt im Katalog noch nichts.");
  });
}

async function katThemenLaden() {
  const wahl = $("kat-thema");
  try {
    const d = await api(`/katalog/liste/themen?art=${katStand.art}`);
    katArten = d.arten || null;
    katArtenSchalter();
    if (!d.themen.length) {
      wahl.innerHTML = "";
      return false;
    }
    // Das zuletzt gewählte Thema überlebt den Wechsel Figuren↔Sets, wenn
    // es das dort auch gibt.
    const gemerkt = katStand.thema
      || localStorage.getItem("kat-thema") || "";
    // Der Server schickt Favoriten schon oben; der Stern sagt, warum
    // ein kleines Thema über einem großen steht.
    wahl.innerHTML = d.themen.map((t) =>
      `<option value="${esc(t.thema)}" data-kopf="${esc(t.kopf)}">`
      + `${t.fav ? "★ " : ""}${esc(t.thema)} · ${t.besitz}/${t.anzahl}`
      + `</option>`).join("");
    const treffer = d.themen.find((t) => t.thema === gemerkt) || d.themen[0];
    wahl.value = treffer.thema;
    katStand.thema = treffer.thema;
    katStand.kopf = treffer.kopf;
    return true;
  } catch (err) {
    wahl.innerHTML = "";
    return false;
  }
}

async function katListeLaden() {
  if (katStand.laeuft) return;
  katStand.laeuft = true;
  const liste = $("kat-liste");
  // **Der ganze Block, nicht nur die Steine.** Bis 2.88.20 stand hier
  // `brickWelle("Katalog")`: vier Steine ohne Rahmen, ohne Abstand und
  // ohne sichtbaren Text – sie klebten direkt unter der Filterleiste und
  // sagten niemandem, worauf man wartet. Überall sonst in der App steht
  // dafür `brickLoading`, mit Luft darum und einer Beschriftung.
  liste.innerHTML = brickLoading("Katalog wird geladen …");
  try {
    const p = new URLSearchParams({
      thema: katStand.thema, art: katStand.art,
      q: katStand.q, nur: katStand.filter,
      // Der Nachschub schneidet im Browser zu; der Server schickt das
      // Thema einmal ganz. 1.579 Zeilen JSON sind rund 200 kB – einmal
      // holen ist billiger als zwanzigmal fragen.
      offset: "0", limit: "200",
    });
    const d = await api("/katalog/liste?" + p.toString());
    // `limit` deckelt nur die Antwort; für den Balken brauchen wir alles.
    let alle = d.eintraege;
    while (alle.length < d.gesamt) {
      p.set("offset", String(alle.length));
      const w = await api("/katalog/liste?" + p.toString());
      if (!w.eintraege.length) break;
      alle = alle.concat(w.eintraege);
    }
    katStand.eintraege = alle;
    katStand.gesamt = d.gesamt;
    katStand.gezeigt = 0;
    katStand.letzterBlock = "";
    liste.innerHTML = "";
    $("kat-zahl").textContent = d.gesamt
      ? d.gesamt.toLocaleString("de-DE") : "0";
    $("kat-leer").hidden = d.gesamt > 0;
    if (!d.gesamt) {
      $("kat-leer").textContent = tr(d.hat_katalog
        ? "Hier ist nichts." : "Der Katalog ist noch nicht geladen.");
      $("kat-balken").hidden = true;
    } else {
      katBilderBeobachten();
      katNachschubBeobachten();
      katNachschub();
      katBalkenZeichnen();
    }
  } catch (err) {
    liste.innerHTML = "";
    $("kat-leer").hidden = false;
    $("kat-leer").textContent = tr("Katalog nicht erreichbar.");
  } finally {
    katStand.laeuft = false;
  }
}

/* Eine Marke umlegen. Die Zeile wird sofort umgestellt und bei einem
   Fehlschlag zurückgedreht – wer im Gehen zwanzig Figuren abhakt, wartet
   nicht zwanzigmal auf den Server. */
/* Die Zeile neu beschriften – aus dem Eintrag, nicht aus dem Knopf. */
function katZeileZeichnen(nr) {
  const zeile = $("kat-liste").querySelector(
    `.kat-zeile[data-nr="${CSS.escape(nr)}"]`);
  const e = katStand.eintraege.find((x) => x.item_no === nr);
  if (!zeile || !e) return;
  const habe = zeile.querySelector('.kat-marke[data-marke="habe"]');
  if (habe) {
    habe.classList.toggle("an", !!e.besitz);
    habe.setAttribute("aria-pressed", e.besitz ? "true" : "false");
  }
  const zahl = zeile.querySelector(".kat-anzahl");
  if (e.besitz > 1) {
    if (zahl) zahl.textContent = e.besitz + "\u00D7";
    else zeile.querySelector(".kat-marken").insertAdjacentHTML("beforebegin",
      `<span class="kat-anzahl">${e.besitz}\u00D7</span>`);
  } else if (zahl) { zahl.remove(); }
  const feld = zeile.querySelector(".kat-bildfeld");
  const stern = zeile.querySelector(".kat-wunsch");
  if (e.wunsch && !stern && feld) feld.insertAdjacentHTML("beforeend", katStern(true));
  else if (!e.wunsch && stern) stern.remove();
}

/* **Aus den Daten schalten, nicht über einen Knopf.**

   Bis 2.88.27 nahm diese Funktion den Knopf aus der Zeile entgegen und las
   Marke und Zustand an ihm ab. Das Popup hatte deshalb keinen eigenen Weg:
   Es suchte den passenden Knopf in der Liste und klickte ihn. Als das Herz
   aus der Zeile verschwand, wäre „Merken" im Popup damit **stillschweigend
   wirkungslos** geworden – der Knopf, den es klicken wollte, gab es nicht
   mehr, und `if (knopf)` hätte den Fall kommentarlos verschluckt. */
async function katMarkeUmlegen(nr, marke, an) {
  const eintrag = katStand.eintraege.find((e) => e.item_no === nr);
  if (!eintrag) return false;
  const vorher = { besitz: eintrag.besitz, wunsch: eintrag.wunsch };
  // Erst zeigen, dann fragen: Am Telefon hängt der Abruf sonst sichtbar.
  if (marke === "habe") eintrag.besitz = an ? (eintrag.besitz || 0) + 1 : 0;
  else eintrag.wunsch = an;
  katZeileZeichnen(nr);
  const zurueck = () => {
    Object.assign(eintrag, vorher);
    katZeileZeichnen(nr);
  };
  try {
    // `api` hängt `/api` selbst davor und macht aus dem Rumpf JSON –
    // beides hier noch einmal zu tun ergibt `/api/api/…` und doppelt
    // kodierte Daten.
    const d = await api("/katalog/marke", {
      method: "POST",
      body: { item_no: nr, item_type: katStand.art, marke, an },
    });
    if (d.ok === false) {
      zurueck();
      toast(tr(d.grund === "mehr_dahinter"
        ? "Da hängt mehr dran – bitte in der Sammlung entfernen."
        : "Ging nicht."));
      return false;
    }
    return true;
  } catch (err) {
    zurueck();
    toast(tr("Ging nicht."));
    return false;
  }
}

function katVerdrahten() {
  $("kat-thema").addEventListener("change", (ev) => {
    katStand.thema = ev.target.value;
    katStand.kopf = ev.target.selectedOptions[0]
      ? ev.target.selectedOptions[0].dataset.kopf : "";
    try { localStorage.setItem("kat-thema", katStand.thema); } catch (e) {}
    katListeLaden();
  });
  document.querySelectorAll("[data-katart]").forEach((b) => {
    b.addEventListener("click", async () => {
      if (katStand.art === b.dataset.katart) return;
      katStand.art = b.dataset.katart;
      document.querySelectorAll("[data-katart]").forEach((x) =>
        x.classList.toggle("sel", x === b));
      await katThemenLaden();
      katListeLaden();
    });
  });
  document.querySelectorAll("[data-katfilter]").forEach((b) => {
    b.addEventListener("click", () => {
      katStand.filter = b.dataset.katfilter;
      document.querySelectorAll("[data-katfilter]").forEach((x) =>
        x.classList.toggle("sel", x === b));
      katListeLaden();
    });
  });
  let tippTakt = null;
  $("kat-suche").addEventListener("input", (ev) => {
    clearTimeout(tippTakt);
    const wert = ev.target.value;
    tippTakt = setTimeout(() => {
      katStand.q = wert;
      katListeLaden();
    }, 300);
  });
  $("kat-balken").addEventListener("click", (ev) => {
    const b = ev.target.closest("button[data-sprung]");
    if (b) katSpringen(b.dataset.sprung);
  });
  addEventListener("scroll", () => {
    if (!$("listpane-katalog").hidden) katBalkenMitziehen();
  }, { passive: true });
  $("kat-liste").addEventListener("click", (ev) => {
    const knopf = ev.target.closest(".kat-marke");
    const zeile = ev.target.closest(".kat-zeile");
    if (!zeile) return;
    if (knopf) {
      katMarkeUmlegen(zeile.dataset.nr, knopf.dataset.marke,
                      !knopf.classList.contains("an"));
      return;
    }
    const e = katStand.eintraege.find((x) => x.item_no === zeile.dataset.nr);
    if (e) katDetail(e);
  });
}

/* Antippen der Zeile: großes Bild, Name, Nummer – und dieselben zwei
   Marken noch einmal als beschriftete Knöpfe. `openCardModal` passt hier
   nicht: Die Karte dort ist an einen Sammlungseintrag gebunden (Stückzahl,
   Löschen, Preise) und eine Katalogfigur hat den in der Regel nicht. */
function katDetail(e) {
  const alt = document.getElementById("kat-modal");
  if (alt) alt.remove();
  const bl = "https://www.bricklink.com/v2/catalog/catalogitem.page?"
    + (katStand.art === "set" ? "S=" : "M=") + encodeURIComponent(e.item_no);
  const overlay = document.createElement("div");
  overlay.className = "card-modal-overlay";
  overlay.id = "kat-modal";
  overlay.innerHTML = `
    <div class="card-modal kat-modal">
      <button class="card-modal-close" aria-label="Schließen">✕</button>
      <!-- Derselbe Daumennagel wie in der Zeile, nicht die volle
           Fassung: Bei 180 px Anzeige sieht man keinen Unterschied, aber
           der Browser hat das Bild schon und lädt kein zweites. -->
      <img class="kat-modal-bild" src="${imgSrc(e.img_url, true)}" alt="">
      <strong class="kat-modal-name"><span data-setname>${esc(e.name || e.item_no)}</span>${
        jedipediaLink(e.item_no, e.name)}</strong>
      <div class="sub">${esc(nrZeigen(e.item_no))}${e.jahr ? " · " + e.jahr : ""}</div>
      ${katStand.art === "set" ? `<div class="sb-setdaten" data-setdaten hidden></div>` : ""}
      ${state.bricklinkPrices ? `<div class="price-result kat-modal-preise" data-kat-preise>
        <span class="price-note">${esc(tr("Lade Preise …"))}</span></div>` : ""}
      <div class="kat-modal-tasten">
        <button class="mini-btn${e.besitz ? " sel" : ""}" data-mmarke="habe">
          ${esc(e.besitz ? "✔ " + tr("Hab ich") : tr("Hab ich"))}</button>
        <button class="mini-btn${e.wunsch ? " sel" : ""}" data-mmarke="wunsch">
          ${esc(e.wunsch ? "\u2605 " + tr("Gemerkt") : tr("Merken"))}</button>
      </div>
      <a class="kat-modal-link" href="${bl}" target="_blank" rel="noopener">
        ${esc(tr("Bei BrickLink ansehen"))}</a>
      ${katStand.art === "set" && bauanleitungLink(e.item_no) ? `
      <details class="kat-mehr">
        <summary>${esc(tr("Mehr"))} ▾</summary>
        ${bauanleitungLink(e.item_no, "kat-modal-link")}
      </details>` : ""}
    </div>`;
  const zu = () => { overlay.remove(); document.removeEventListener("keydown", taste); };
  const taste = (ev) => { if (ev.key === "Escape") zu(); };
  overlay.addEventListener("click", (ev) => {
    if (ev.target === overlay || ev.target.closest(".card-modal-close")) zu();
  });
  document.addEventListener("keydown", taste);
  // Preise wie im Steckbrief (seit 2.90.17) – dieselben Bausteine. Kommt
  // nichts, verschwindet der Platzhalter wieder, statt ewig zu „laden“.
  if (katStand.art === "set") {
    setdatenEinsetzen(overlay.querySelector("[data-setdaten]"), e.item_no);
  }
  const katPreise = overlay.querySelector("[data-kat-preise]");
  if (katPreise) {
    preiseVollLaden(katPreise, katStand.art === "set" ? "set" : "minifig",
      e.item_no).then((ok) => {
      if (!ok && katPreise.isConnected) {
        katPreise.innerHTML = `<span class="price-note">${esc(
          tr("Bei BrickLink wurde dazu zuletzt nichts verkauft."))}</span>`;
      }
    });
  }
  overlay.querySelectorAll("[data-mmarke]").forEach((b) => {
    b.addEventListener("click", async () => {
      // **Der einzige Weg auf die Merkliste.** In der Zeile steht dafür
      // kein Knopf mehr, nur noch das Herz am Bild als Anzeige.
      const marke = b.dataset.mmarke;
      const an = !(marke === "habe" ? e.besitz : e.wunsch);
      await katMarkeUmlegen(e.item_no, marke, an);
      zu();
    });
  });
  // Ohne diese Kennzeichnung stünde das Popup in jedem Fehlerbericht als
  // „fremdes Element" – als hätte eine Browser-Erweiterung es eingehängt.
  document.body.appendChild(alsEigenMerken(overlay));
}

/* Teile, Figuren und Jahr eines Sets als Kacheln, darunter die Themenwelt.

   Anlass: Sven wollte bei Sets sehen, was jede Händlerseite zeigt –
   Teileanzahl, Themenwelt, Erscheinungsjahr (10.10.2026). Die Angaben
   kommen aus der Setdatei des Katalogdienstes (Rebrickable), nicht von
   BrickLink; die Instanz braucht dafür keinen Schlüssel.

   **Eine ruhige Zeile, keine Kacheln.** Bis 3.9.7 standen vier Kacheln wie
   Bezahlt/Wert/Gewinn darunter, gleich groß wie die eigenen Zahlen – „die
   eckdaten [sind] irgendwie ganz schön zu präsent“ (10.10.2026).
   Jetzt kleine gedämpfte Schrift, wie die Unterzeile im Kopf; iOS gleich.
   Erscheinungsmonat und EOL stehen in der Setdatei, die der Katalogdienst
   von Brickmerge füllt („erscheinung und eol sind schon sehr wichtig“); sonst bleibt es beim
   Jahr. Was die Quelle selbst nur schätzt, steht mit „≈“ da.

   Kennt die Datei das Set nicht – eigene Sets, eine Instanz ohne Datei –,
   bleibt der Platz leer, ohne Hinweis: Fehlen tut dann nichts, was vorher
   da war. */
function setdatenHtml(d, mitThema = false) {
  // Monat „JJJJ-MM“ → „07/2000“, wie auf den Händlerseiten. Beim EOL
  // kommt oft nur ein Jahr („Ende 2028“) – das bleibt, wie es ist.
  const monat = (m) => m.length > 4 ? `${m.slice(5, 7)}/${m.slice(0, 4)}` : m;
  // **EOL nur, wo die Quelle ein Datum kennt.** Fehlt es, heißt das nicht
  // „noch erhältlich“ – bei Sets vor etwa 2010 weiß es schlicht niemand.
  // Ein Datum in der Zukunft ist das angekündigte Ende, „≈“ ein geschätztes.
  // Nur ein Jahr: Das laufende Jahr gilt noch als „läuft aus“ – „Ende
  // 2026“ ist im Oktober 2026 noch nicht vorbei.
  const nurJahr = !!d.eol && d.eol.length === 4;
  const heute = new Date().toISOString().slice(0, nurJahr ? 4 : 7);
  const kommt = nurJahr ? d.eol >= heute : d.eol > heute;
  const eol = d.eol ? (d.eol_geschaetzt ? "≈ " : "") + monat(d.eol) : "";
  const erschienen = d.erschienen ? monat(d.erschienen)
    : d.jahr > 0 ? String(d.jahr) : "";
  const zahlen = [
    d.teile > 0 ? tr("{n} Teile", { n: d.teile.toLocaleString(dateLocale()) }) : "",
    d.figuren > 0 ? tr("{n} Figuren", { n: d.figuren }) : "",
  ].filter(Boolean);
  const daten = [
    erschienen ? tr("erschienen {datum}", { datum: erschienen }) : "",
    eol ? tr(kommt ? "läuft aus {datum}" : "EOL {datum}", { datum: eol }) : "",
  ].filter(Boolean);
  // Das Thema steht im Steckbrief schon im Kopf; hier nur, wenn ein
  // Unterthema dazukommt – oder im Katalogfenster, das keins zeigt.
  const thema = (mitThema || d.unterthema)
    ? [d.thema, d.unterthema].filter(Boolean).join(" · ") : "";
  const zeilen = [zahlen.join(" · "), daten.join(" · "), thema].filter(Boolean);
  if (!zeilen.length) return "";
  return `<div class="sb-eckdaten">${
    zeilen.map((z) => `<div>${esc(z)}</div>`).join("")}</div>`;
}

/* UVP und Brickmerge-Preis gehören auf das Blatt „Preise“ („die
   PreiseUVP und brickmerge, würde ich in den entsprechenden reiter mit
   rein machen“, 10.10.2026). Im Katalogfenster gibt es keine
   Blätter; dort stehen sie unter den Eckdaten.

   Der Preis gehört Brickmerge, also steht die Quelle dabei, und die Zeile
   ist der Link dorthin. Ohne Preis (ausgelaufen, Abruf fehlgeschlagen)
   fällt die Zeile ganz weg. */
function setpreiseHtml(d) {
  const euro = (v) =>
    v.toLocaleString(dateLocale(), { style: "currency", currency: "EUR" });
  const zeile = (label, wert) => `
      <div class="sb-np-zeile"><span class="sb-label">${esc(tr(label))}</span>
        <span>${wert}</span></div>`;
  return [
    d.uvp_eur > 0 ? zeile("UVP", esc(euro(d.uvp_eur))) : "",
    // Nur mit Zustimmung (Einstellungen → Angebotspreise) **und nur mit
    // Preis**: Ohne Angebot dort steht kein bloßer „ansehen“-Link mehr
    // (13.10.2026: „Brickmerge bitte nur anzeigen, wenn auch ein
    // Preis … vorhanden ist“).
    d.brickmerge_url && state.brickmergePreise && d.ab_eur > 0
      ? zeile("Bei Brickmerge", `<a href="${esc(d.brickmerge_url)}"
        target="_blank" rel="noopener">${esc(tr("ab {preis}", { preis: euro(d.ab_eur) }))} ↗</a>`)
      : "",
  ].join("");
}

/* Alles aus der Setdatei des Katalogdienstes: Teile, Figuren, Erscheinung,
   EOL, UVP und Brickmerges Setbilder. Bis 3.9.11 holte der Server dafür
   beim Öffnen die Brickmerge-Seite; seit 3.9.12 fragt nur noch der
   Katalogdienst („die setdaten ziehen wir uns selber und diese werden im
   katalog hinterlegt“, Sven). Nach draußen geht beim Öffnen nur noch die
   Frage nach Brickmerges Angebotspreis – und die nur, wenn er unter
   „Mehr → Angebotspreise“ eingeschaltet ist. */
async function setdatenEinsetzen(ziel, nr, mitThema = null) {
  if (!ziel || /^(custom-|manuell-)/.test(nr)) return;
  const [sd, bm] = await Promise.all([
    api(`/setdaten/${encodeURIComponent(nr)}`).catch(() => null),
    state.brickmergePreise
      ? api(`/brickmerge/${encodeURIComponent(nr)}`).catch(() => null)
      : null,
  ]);
  if (!ziel.isConnected) return;
  const d = sd && sd.bekannt ? { ...sd } : {};
  if (bm && bm.url) {
    d.brickmerge_url = bm.url;
    d.ab_eur = bm.ab_eur;
  }
  if (state.brickmergeBilder) setbilderEinsetzen(ziel, d.bilder || []);
  const karte = ziel.closest(".card-modal");
  // Deutscher Setname, wo der Katalog einen kennt; der englische bleibt
  // als Hinweis beim Draufzeigen. Auf Englisch bleibt es beim englischen.
  const name = karte && karte.querySelector("[data-setname]");
  if (name && sd && sd.name_de && state.lang !== "en"
      && name.textContent !== sd.name_de) {
    name.title = name.textContent;
    name.textContent = sd.name_de;
  }
  const blatt = karte && karte.querySelector("[data-set-preise]");
  const preise = setpreiseHtml(d);
  if (blatt) blatt.innerHTML = preise;
  const html = setdatenHtml(d, mitThema ?? !blatt)
    + (!blatt && preise ? `<div class="sb-neupreis">${preise}</div>` : "");
  if (!html) return;
  ziel.innerHTML = html;
  ziel.hidden = false;
}

/* Brickmerges weitere Setbilder als Reihe unter dem großen Bild.

   „brickmerge hat auch die Bilder der sets. könnte man diese auch anzeigen
   lassen?“ (10.10.2026). **Rebrickables Bild bleibt das Hauptbild** –
   es steht in der Sammlung und ist frei nutzbar. Die Liste der Bilder kommt
   mit der Setdatei des Katalogdienstes; deren erstes ist dasselbe
   Produktfoto und wird nur genommen, wenn das Set gar keins hat.

   **Direkt von Brickmerge, nur auf Wunsch.** Bis 3.9.12 holte der eigene
   Server die Bilder und behielt eine Kopie. Sven: „Die Bilder bitte nicht
   mit ziehen, diese sollen von dort aus geöffnet werden. Aber auch
   abschaltbar bitte.“ Jetzt lädt der Browser sie bei brickmerge.de –
   ohne Absenderadresse (`no-referrer`), damit Brickmerge die eigene
   Instanz nicht erfährt –, und nur mit „Setbilder von Brickmerge zeigen“
   (voreingestellt aus). Aus heißt: keine Reihe, keine Anfrage dort.

   **Ein Tipp öffnet die Großansicht mit allen Bildern zum Wischen.** Bis
   3.9.7 tauschte er nur das Bild im Steckbrief: Wer Bilder groß sehen
   wollte, musste schließen, das nächste wählen und wieder öffnen („ich
   kann die Bilder nicht durchswipen“, Sven). Das große Bild trägt die
   Reihe ebenfalls (`data-bilder`), damit auch sein Tipp alle zeigt. */
function setbilderEinsetzen(ziel, bilder) {
  const karte = ziel.closest(".card-modal");
  const gross = karte
    && karte.querySelector(".sb-bild, .kat-modal-bild, [data-setbild]");
  // Nur Brickmerges Bildordner: Die Adresse geht ungefiltert an den Browser.
  bilder = bilder.filter((u) => u.startsWith(BRICKMERGE_BILDER));
  if (!gross || !bilder.length) return;
  const ohneBild = gross.getAttribute("src") === IMG_PLACEHOLDER
    || (gross.complete && !gross.naturalWidth);
  if (ohneBild) {
    gross.referrerPolicy = "no-referrer";
    gross.src = bilder[0];
  }
  const reihe = [gross.getAttribute("src"), ...bilder.slice(1)];
  if (reihe.length < 2) return;
  const voll = reihe.map((src) => imgGross(src));
  gross.dataset.bilder = JSON.stringify(voll);
  const leiste = document.createElement("div");
  leiste.className = "sb-galerie";
  leiste.innerHTML = reihe.map((src, i) => `
    <button class="sb-galerie-bild" data-bild="${i}"
      aria-label="${esc(tr("Bild {n}", { n: i + 1 }))}">
      <img src="${esc(src)}" alt="" loading="lazy" referrerpolicy="no-referrer"></button>`).join("");
  leiste._voll = voll;
  leiste.addEventListener("click", (ev) => {
    const b = ev.target.closest("[data-bild]");
    if (!b) return;
    ev.stopPropagation();
    galerieMarkieren(leiste, Number(b.dataset.bild));
    openGallery(voll[Number(b.dataset.bild)], gross.dataset.gid,
      gross.dataset.gtype, voll);
  });
  // Unter die Bühne, im Suchtreffer unter den Kopf (dort sitzt das Bild
  // klein neben dem Namen), im Katalogfenster direkt unters Bild.
  (gross.closest(".sb-buehne") || (gross.matches("[data-setbild]")
    && gross.closest(".card-head")) || gross).after(galerieBlaettern(leiste));
}

/* Die Bilderreihe blätterbar machen: ‹ › an den Enden, Mausrad und
   Trackpad quer. Bei zehn Bildern war die Reihe am Desktop rechts
   abgeschnitten, und nichts zeigte, dass es weitergeht (11.10.2026).
   Wischen geht am Handy ohnehin (`overflow-x: auto`). Die Pfeile stehen nur
   da, wo es in ihre Richtung noch etwas zu sehen gibt. */
function galerieBlaettern(leiste) {
  const huelle = document.createElement("div");
  huelle.className = "sb-galerie-huelle";
  const pfeil = (richtung, zeichen, text) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "sb-galerie-pfeil " + richtung;
    b.textContent = zeichen;
    b.setAttribute("aria-label", text);
    b.hidden = true;
    b.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const schritt = Math.max(60, leiste.clientWidth * 0.8);
      leiste.scrollBy({ left: richtung === "links" ? -schritt : schritt,
                        behavior: "smooth" });
    });
    return b;
  };
  const links = pfeil("links", "‹", tr("Vorherige Bilder"));
  const rechts = pfeil("rechts", "›", tr("Weitere Bilder"));
  const pruefen = () => {
    const rest = leiste.scrollWidth - leiste.clientWidth - leiste.scrollLeft;
    links.hidden = leiste.scrollLeft <= 2;
    rechts.hidden = rest <= 2;
  };
  leiste.addEventListener("scroll", pruefen, { passive: true });
  leiste.addEventListener("wheel", (ev) => {
    if (Math.abs(ev.deltaY) <= Math.abs(ev.deltaX)) return;   // schon quer
    const max = leiste.scrollWidth - leiste.clientWidth;
    if (max <= 0) return;
    const ziel = leiste.scrollLeft + ev.deltaY;
    // Am Ende darf das Rad wieder die Seite bewegen.
    if ((ev.deltaY < 0 && leiste.scrollLeft <= 0)
        || (ev.deltaY > 0 && leiste.scrollLeft >= max)) return;
    ev.preventDefault();
    leiste.scrollLeft = Math.max(0, Math.min(max, ziel));
  }, { passive: false });
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(pruefen).observe(leiste);
  }
  leiste.querySelectorAll("img").forEach((img) =>
    img.addEventListener("load", pruefen, { once: true }));
  huelle.append(links, leiste, rechts);
  requestAnimationFrame(pruefen);
  return huelle;
}

/* Bild `i` der Reihe hervorheben und in den sichtbaren Bereich holen. */
function galerieMarkieren(leiste, i) {
  const knoepfe = leiste.querySelectorAll(".sb-galerie-bild");
  knoepfe.forEach((k, j) => k.classList.toggle("an", j === i));
  const k = knoepfe[i];
  if (!k) return;
  const links = k.offsetLeft - leiste.offsetLeft;
  if (links < leiste.scrollLeft
      || links + k.offsetWidth > leiste.scrollLeft + leiste.clientWidth) {
    leiste.scrollTo({ left: links - (leiste.clientWidth - k.offsetWidth) / 2,
                      behavior: "smooth" });
  }
}

/* Detailansicht als Popup. Enthält Kopf UND Details, damit die bestehende
   Verdrahtung (die sich auf `.card-head .sub`, `[data-price-out]` … stützt)
   unverändert funktioniert – die Popup-Karte ist einfach die „card". */
let cardModalKeyHandler = null;

function closeCardModal() {
  const m = document.getElementById("card-modal");
  if (m) m.remove();
  if (cardModalKeyHandler) {
    document.removeEventListener("keydown", cardModalKeyHandler);
    cardModalKeyHandler = null;
  }
  if (m) { auffrischenNachholen(); neuladenNachholen(); }
}

function openCardModal(item, id, listCard, deleteEntry, wireQty, canPrice) {
  closeCardModal();
  const overlay = document.createElement("div");
  overlay.className = "card-modal-overlay";
  overlay.id = "card-modal";
  overlay.innerHTML = `
    <div class="card-modal steckbrief">
      <button class="card-modal-close" aria-label="Schließen">✕</button>
      <div class="card modal-inner open" role="dialog" aria-modal="true">
        <div class="card-head">
          <div class="sb-buehne">
            <div class="card-img-wrap">
              <img class="card-img sb-bild" src="${imgSrc(item.img_url)}" data-gid="${esc(item.item_id)}" data-gtype="${esc(item.item_type || "minifig")}" alt="">
              ${state.bricklinkLookup && !/^(fig-|manuell-|custom-)/.test(item.item_id) ? `<button class="img-reload-btn" data-img-reload title="${item.img_url ? "Bild erneuern" : "Bild nachladen"}" aria-label="Bild erneuern">↻</button>` : ""}
            </div>
          </div>
          <div class="card-title">
            <strong><span data-setname>${esc(item.name)}</span>${
              jedipediaLink(item.item_id, item.name)}</strong>
            <div class="sub" data-sub-id>${esc(collSubId(item))}</div>
            <div class="sub" data-sub>${esc(collSubMeta(item))}</div>
            ${themaKopfzeile(item)}
            ${setFigsText(item) ? `<div class="sub sub-figs">${esc(setFigsText(item))}</div>` : ""}
            ${(item.in_sets || item.item_type === "minifig") ? `<div class="sub in-sets" data-fig-sets hidden></div>` : ""}
          </div>
          ${item.item_type === "set" ? `<div class="sb-setdaten" data-setdaten hidden></div>` : ""}
          ${steckbriefKopfzahlen(item)}
        </div>
        ${collCardDetails(item)}
      </div>
    </div>`;
  document.body.appendChild(alsEigenMerken(overlay));
  const inner = overlay.querySelector(".modal-inner");
  inner.querySelector(".card-details").hidden = false;

  // Verdrahtung – `inner` ist die „card"
  wireQty(inner.querySelector(".card-head"));
  wireCollectionDetails(inner, item, id, deleteEntry, wireQty);
  // „Kommt vor in"-Sets (eigene sofort, alle von BrickLink nach)
  renderFigSets(inner, item);
  if (item.item_type === "set") {
    setdatenEinsetzen(inner.querySelector("[data-setdaten]"), item.item_id);
  }
  if (canPrice) loadEntryPrice(inner, item, false);

  const done = () => {
    // Noch nicht gespeicherte Notiz vor dem Schließen sichern
    const n = inner.querySelector("[data-notes]");
    if (n && n._flushNotes) n._flushNotes();
    // Die Listen-Karte aus dem (in place geänderten) item nachziehen, damit
    // Zustand/Menge/Preis dort stimmen, ohne die ganze Liste neu zu laden.
    if (listCard && listCard.isConnected) {
      const sub = listCard.querySelector("[data-sub]");
      if (sub) sub.textContent = collSubMeta(item);
      listCard.querySelectorAll("[data-qty-val]").forEach((s) => {
        s.textContent = item.quantity;
      });
      listCard.querySelectorAll('[data-qty="-1"]').forEach((b) => {
        b.innerHTML = item.quantity <= 1 ? TRASH_SVG : "−";
        b.classList.toggle("qty-del", item.quantity <= 1);
      });
    }
    closeCardModal();
  };
  overlay.querySelector(".card-modal-close").addEventListener("click", done);
  overlay.addEventListener("click", (ev) => { if (ev.target === overlay) done(); });
  cardModalKeyHandler = (ev) => { if (ev.key === "Escape") done(); };
  document.addEventListener("keydown", cardModalKeyHandler);
}

/* ------------------------------------------------------- App-Dialog

   `prompt()` des Browsers passt zu nichts: eigene Schrift, eigene Farben,
   in der App vom Startbildschirm ein Fremdkörper – und für zwei Angaben
   braucht es zwei Fenster hintereinander. Dieser Dialog fragt alles auf
   einmal, im Stil der App, und liefert die Werte als Objekt (oder `null`,
   wenn abgebrochen wurde).

   `felder` ist eine Liste: { name, label, typ, wert, platzhalter, pflicht }
*/
/* Darf dieses Konto Dinge ändern, die die ganze Instanz betreffen
   (Nummern umstellen, Zeilen zusammenführen, Themen nachladen)? */
function darfPflegen() {
  return !!(state.user && (state.user.is_admin || state.user.is_dealer));
}

/* Rückfrage und Hinweis im eigenen Fenster statt `confirm()`/`alert()`.
   Die nativen Kästen sahen auf jedem Gerät anders aus, trugen den
   Seitennamen im Titel und passten nicht zum Rest (Gesamttest 26.09.2026).
   Die erste Zeile wird zur Überschrift, der Rest zum Text. */
function dialogTeile(text) {
  const [kopf, ...rest] = String(text).split("\n\n");
  return { titel: kopf, text: rest.join("\n\n") };
}

async function frage(text, { gefahr = false, ok = tr("Ja") } = {}) {
  return !!(await appDialog({ ...dialogTeile(text), ok, gefahr }));
}

async function hinweis(text) {
  await appDialog({ ...dialogTeile(text), ok: "OK", nurOk: true });
}

function appDialog({ titel, text = "", felder = [], ok = "Übernehmen",
  gefahr = false, nurOk = false }) {
  return new Promise((fertig) => {
    const alt = document.getElementById("app-dialog");
    if (alt) alt.remove();
    const overlay = document.createElement("div");
    overlay.className = "card-modal-overlay stacked";
    overlay.id = "app-dialog";
    overlay.innerHTML = `
      <div class="card-modal">
        <button class="card-modal-close" data-abbruch aria-label="${esc(tr("Schließen"))}">✕</button>
        <div class="card modal-inner open" role="dialog" aria-modal="true">
          <h3 style="margin:0 0 6px">${esc(titel)}</h3>
          ${text ? `<p class="search-hint" style="white-space:pre-line">${esc(text)}</p>` : ""}
          ${felder.map((f) => `
            <label for="dlg-${esc(f.name)}">${esc(f.label)}</label>
            ${f.typ === "auswahl" ? `
            <select id="dlg-${esc(f.name)}" data-feld="${esc(f.name)}">
              ${(f.optionen || []).map((o) => `<option value="${esc(o.wert)}"
                ${o.wert === f.wert ? "selected" : ""}>${esc(o.label)}</option>`)
    .join("")}
            </select>` : `
            <input id="dlg-${esc(f.name)}" data-feld="${esc(f.name)}"
              type="${esc(f.typ === "zahl" ? "text" : f.typ || "text")}"
              ${f.typ === "zahl" ? 'inputmode="decimal"' : ""}
              value="${esc(f.wert == null ? "" : f.wert)}"
              placeholder="${esc(f.platzhalter || "")}"
              maxlength="${Number(f.max) || 200}">`}`).join("")}
          <p class="error" data-dlg-fehler hidden></p>
          <div class="detail-row btn-grid">
            <button class="mini-btn ${gefahr ? "danger" : "add"}" data-ok>${esc(ok)}</button>
            ${nurOk ? "" : `<button class="mini-btn" data-abbruch>${esc(tr("Abbrechen"))}</button>`}
          </div>
        </div>
      </div>`;
    document.body.appendChild(alsEigenMerken(overlay));

    const werte = () => {
      const d = {};
      overlay.querySelectorAll("[data-feld]").forEach((e) => {
        d[e.dataset.feld] = e.value.trim();
      });
      return d;
    };
    const schliessen = (ergebnis) => {
      document.removeEventListener("keydown", taste);
      overlay.remove();
      fertig(ergebnis);
    };
    // Prüfen, **bevor** der Dialog zugeht: Vorher schloss er bei „abc“ als
    // Betrag oder einem zu kurzen Passwort, und alles Eingetippte war weg
    // (Gesamttest 26.09.2026). Jetzt bleibt er offen und sagt, was fehlt.
    const grund = (f, v) => {
      if (f.pflicht && !v) return " ";
      if (!v) return "";
      if (f.typ === "zahl" && betragLesen(v) == null) return tr("Das ist kein Betrag.");
      if (f.minLaenge && v.length < f.minLaenge) {
        return tr("Mindestens {n} Zeichen.", { n: f.minLaenge });
      }
      return "";
    };
    const bestaetigen = () => {
      const d = werte();
      const fehlt = felder.find((f) => grund(f, d[f.name]));
      const zeile = overlay.querySelector("[data-dlg-fehler]");
      if (fehlt) {
        const e = overlay.querySelector(`[data-feld="${fehlt.name}"]`);
        const text = grund(fehlt, d[fehlt.name]).trim();
        zeile.textContent = text;
        zeile.hidden = !text;
        e.focus();
        e.classList.add("feld-fehlt");
        setTimeout(() => e.classList.remove("feld-fehlt"), 1200);
        return;
      }
      schliessen(d);
    };
    const taste = (ev) => {
      if (ev.key === "Escape") schliessen(null);
      if (ev.key === "Enter" && ev.target.matches("[data-feld]")) {
        ev.preventDefault();
        bestaetigen();
      }
    };
    overlay.querySelectorAll("[data-abbruch]").forEach((b) =>
      b.addEventListener("click", () => schliessen(null)));
    overlay.querySelector("[data-ok]").addEventListener("click", bestaetigen);
    overlay.addEventListener("click", (ev) => {
      if (ev.target === overlay) schliessen(null);
    });
    document.addEventListener("keydown", taste);
    const erstes = overlay.querySelector("[data-feld]");
    if (erstes) setTimeout(() => erstes.focus(), 50);
  });
}

/* Welche Themen gibt es hier schon? Als Vorschlagsliste, damit niemand
   „Star wars" neben „Star Wars" anlegt. */
function themenVorschlaege() {
  const liste = $("themen-liste");
  if (!liste) return;
  const namen = [...new Set((state.collection || [])
    .map((i) => i.theme).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  liste.innerHTML = namen.map((n) => `<option value="${esc(n)}">`).join("");
}

/* Text in die Zwischenablage – auch ohne HTTPS.

   `navigator.clipboard` gibt es nur im **sicheren Kontext**: über HTTPS oder
   auf localhost. Eine Instanz im Heimnetz läuft aber meist unter
   `http://192.168.…`, und dort fehlt die Schnittstelle schlicht. Sämtliche
   Kopierknöpfe meldeten deshalb „Kopieren nicht möglich" – ausgerechnet die,
   mit denen man einen Fehlerbericht oder den Speicher-Verlauf weitergibt.

   Für diesen Fall der alte Weg über ein unsichtbares Feld und
   `execCommand("copy")`. Veraltet, aber in jedem Browser vorhanden und ohne
   Anforderung an den Kontext. Auf iOS braucht die Auswahl eine Sonderlocke:
   Ein `readonly`-Feld lässt sich dort nicht markieren. */
/* Warum bleibt hier ein Fehlschlag stehen? Weil „geht nicht" als einzige
   Auskunft nichts wert ist – ohne Grund lässt sich nichts nachsehen. */
let kopierGrund = "";

function kopierGrundText() {
  return kopierGrund ? ` (${kopierGrund})` : "";
}

/* Die Reihenfolge ist der Kern der Sache.

   `navigator.clipboard.writeText` liefert ein Versprechen. Wer darauf wartet,
   gibt die **Benutzergeste** des Klicks aus der Hand – und genau die verlangt
   der Rückfallweg `execCommand`. Stand die moderne Schnittstelle also vorn
   und schlug fehl, kam der Rückfall zu spät: Er hätte nur dann funktioniert,
   wenn er gar nicht gebraucht wurde.

   Deshalb erst der alte, **synchrone** Weg, solange die Geste frisch ist.
   Erst wenn der nichts wird, das Versprechen – dann ist ohnehin nichts mehr
   zu verlieren. */
async function inZwischenablage(text) {
  const gruende = [];
  if (!window.isSecureContext) gruende.push("kein sicherer Kontext");
  try {
    const feld = document.createElement("textarea");
    feld.value = text;
    feld.style.cssText = "position:fixed;top:0;left:0;opacity:0;"
      + "pointer-events:none";
    document.body.appendChild(alsEigenMerken(feld));
    if (/iP(hone|ad|od)/.test(navigator.userAgent)) {
      feld.contentEditable = "true";
      const bereich = document.createRange();
      bereich.selectNodeContents(feld);
      const auswahl = getSelection();
      auswahl.removeAllRanges();
      auswahl.addRange(bereich);
      feld.setSelectionRange(0, text.length);
    } else {
      feld.select();
    }
    const ok = document.execCommand("copy");
    feld.remove();
    if (ok) { kopierGrund = ""; return true; }
    gruende.push("execCommand sagt nein");
  } catch (e) {
    gruende.push("execCommand: " + ((e && e.message) || e));
  }
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      kopierGrund = "";
      return true;
    }
    gruende.push("keine Zwischenablage-Schnittstelle");
  } catch (e) {
    gruende.push("clipboard: " + ((e && e.message) || e));
  }
  kopierGrund = gruende.join(" · ");
  spur("Kopieren fehlgeschlagen: " + kopierGrund);
  return false;
}

/* Scheitert das Kopieren, war der Text bisher schlicht weg – und genau ihn
   wollte man ja. Also hinlegen, fertig markiert: Strg/Cmd+C genügt. */
function textZumMarkieren(text) {
  const alt = document.getElementById("kopier-notausgang");
  if (alt) alt.remove();
  const overlay = document.createElement("div");
  overlay.className = "card-modal-overlay stacked";
  overlay.id = "kopier-notausgang";
  overlay.innerHTML = `
    <div class="card-modal">
      <button class="card-modal-close" data-zu aria-label="${esc(tr("Schließen"))}">✕</button>
      <div class="card modal-inner open" role="dialog" aria-modal="true">
        <h3 style="margin:0 0 6px">${esc(tr("Text zum Kopieren"))}</h3>
        <p class="search-hint">${esc(tr("Der Browser gibt die Zwischenablage "
          + "nicht her. Der Text ist markiert – mit Strg/Cmd+C kopieren."))}</p>
        <textarea id="kopier-feld" rows="10" readonly
          style="font-family:ui-monospace,monospace;font-size:12px"></textarea>
        <div class="detail-row btn-grid">
          <button class="mini-btn add" data-zu>${esc(tr("Fertig"))}</button>
        </div>
      </div>
    </div>`;
  document.body.appendChild(alsEigenMerken(overlay));
  const feld = overlay.querySelector("#kopier-feld");
  feld.value = text;                     // nicht ins HTML: Text bleibt Text
  const zu = () => overlay.remove();
  overlay.querySelectorAll("[data-zu]").forEach((b) =>
    b.addEventListener("click", zu));
  overlay.addEventListener("click", (ev) => { if (ev.target === overlay) zu(); });
  setTimeout(() => { feld.focus(); feld.select(); }, 50);
}

/* Ein Weg für alle vier Kopier-Knöpfe: kopieren, und wenn das nichts wird,
   den Text wenigstens hinlegen. */
async function kopieren(text, erfolg) {
  if (await inZwischenablage(text)) { toast(erfolg); return true; }
  toast(tr("Kopieren nicht möglich") + kopierGrundText());
  textZumMarkieren(text);
  return false;
}

/* Betrag aus einem Feld lesen – Komma wie Punkt. */
function betragLesen(text) {
  // Leer heißt „keine Angabe“, nicht „null Euro“: `Number("")` ist 0, und
  // so landete ein leer gelassenes „Bezahlt (optional)“ als 0 € im Kaufbuch
  // – samt falschem Gewinn (gefunden am 25.09.2026 beim Tausch-Übernehmen).
  const roh = String(text == null ? "" : text).replace(",", ".").trim();
  if (!roh) return null;
  const n = Number(roh);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/* Kaufbuch einer Karte: die einzelnen Käufe hinter der Summe.

   Zwei gleiche Sets liegen in einer Zeile – „einmal 39,99 bei LEGO, einmal
   34,99 im Markt" ging dabei verloren. Oben steht weiterhin die Summe, hier
   die Posten dazu. */
async function kaufbuchLaden(card, item, id) {
  const box = card.querySelector("[data-kaufbuch]");
  const knopf = card.querySelector("[data-kauf-neu]");
  if (!box || !knopf) return;
  let kaeufe = [];
  try {
    kaeufe = (await api(`/collection/${id}/purchases`)).purchases || [];
  } catch (_) { return; }

  // Ein einzelner Posten sagt nichts, was nicht schon oben steht.
  box.hidden = kaeufe.length < 2;
  box.innerHTML = kaeufe.map((k) => `
    <div class="kauf-zeile" data-kauf="${k.id}">
      <span class="kauf-menge">${k.quantity}×</span>
      <span class="kauf-preis">${k.unit_price != null
    // Der Betrag des Postens, nicht der gerundete Stückpreis: Aus 9,99 € für
    // zwei stand sonst „2× 5,00 €“ da, und die Posten ergaben nicht die Summe.
    ? fmtEur(Math.round(k.unit_price * k.quantity * 100) / 100) : "–"}</span>
      <span class="kauf-quelle">${esc(kaufQuelle(k))}</span>
      <button class="kauf-weg" aria-label="${esc(tr("Kauf zurücknehmen"))}">✕</button>
    </div>`).join("");

  box.querySelectorAll("[data-kauf]").forEach((zeile) => {
    zeile.querySelector(".kauf-weg").addEventListener("click", async (ev) => {
      ev.stopPropagation();
      if (!(await frage(tr("Diesen Kauf zurücknehmen? Die Stückzahl geht mit zurück."), { gefahr: true }))) return;
      try {
        const r = await api(`/collection/${id}/purchases/${zeile.dataset.kauf}`,
          { method: "DELETE" });
        kaufStandUebernehmen(card, item, r);
        kaufbuchLaden(card, item, id);
      } catch (e) { toast(e.message); }
    });
  });

  if (knopf.dataset.wired) return;
  knopf.dataset.wired = "1";
  knopf.addEventListener("click", async (ev) => {
    ev.stopPropagation();
    const d = await appDialog({
      titel: tr("Weiterer Kauf"),
      text: tr("Dasselbe noch einmal woanders gekauft? Der Betrag gilt für "
        + "diesen Kauf, die Stückzahl wächst mit."),
      felder: [
        { name: "preis", label: tr("Gesamtpreis"), typ: "zahl",
          platzhalter: "34,99", pflicht: true },
        { name: "menge", label: tr("Stückzahl"), typ: "zahl", wert: "1" },
        { name: "quelle", label: tr("Wo gekauft? (frei lassen, wenn egal)"),
          platzhalter: "MediaMarkt", max: 80 },
      ],
      ok: tr("Kauf eintragen"),
    });
    if (!d) return;
    const betrag = betragLesen(d.preis);
    if (betrag == null) { toast(tr("Das ist kein Betrag.")); return; }
    const menge = Math.max(1, Math.round(Number(d.menge) || 1));
    try {
      const r = await api(`/collection/${id}/purchases`, { method: "POST",
        body: { quantity: menge, price: betrag, source: d.quelle.slice(0, 80) } });
      kaufStandUebernehmen(card, item, r);
      kaufbuchLaden(card, item, id);
      toast(tr("Kauf eingetragen ✔"));
    } catch (e) { toast(e.message); }
  });
}

/* Quelle lesbar machen – die internen Kürzel sagen niemandem etwas. */
function kaufQuelle(k) {
  const wann = k.bought_at
    ? new Date(k.bought_at * 1000).toLocaleDateString(dateLocale()) : "";
  const q = { manual: "", auto: tr("geschätzt"), CSV_IMPORT: "" }[k.source]
    ?? k.source;
  return [q, wann].filter(Boolean).join(" · ");
}

/* Stückzahl und Summe nach einem Kauf überall in der Karte nachziehen. */
function kaufStandUebernehmen(card, item, r) {
  if (r.quantity != null) {
    item.quantity = r.quantity;
    card.querySelectorAll("[data-qty-val]").forEach((s) => {
      s.textContent = r.quantity;
    });
    // Der Minus-Knopf wechselt mit: Papierkorb bei einem Stück, sonst „−“.
    // Nach einem Kauf oder seiner Rücknahme behielt er das alte Zeichen.
    card.querySelectorAll('[data-qty="-1"]').forEach((b) => {
      b.innerHTML = r.quantity <= 1 ? TRASH_SVG : "−";
      b.classList.toggle("qty-del", r.quantity <= 1);
      b.setAttribute("aria-label", r.quantity <= 1
        ? tr("Aus der Sammlung löschen") : tr("Anzahl verringern"));
    });
  }
  if ("paid_price" in r) {
    item.paid_price = r.paid_price;
    const feld = card.querySelector("[data-paid]");
    if (feld) feld.value = fmtPaidInput(r.paid_price);
    const gewinn = card.querySelector("[data-profit]");
    if (gewinn) gewinn.innerHTML = profitLine(item);
  }
  updateStatsOnly();
}

function wireCollectionDetails(card, item, id, deleteEntry, wireQty) {
  const details = card.querySelector(".card-details");

  // Die Reiter. Umgeschaltet wird über `hidden` – **und nur darüber**:
  // Eine eigene `display`-Regel auf `.sb-blatt` würde `hidden` überstimmen
  // und die Blätter stumm übereinanderlegen.
  details.querySelectorAll("[data-blatt]").forEach((reiter) => {
    reiter.addEventListener("click", () => {
      details.querySelectorAll("[data-blatt]").forEach((r) =>
        r.setAttribute("aria-selected", String(r === reiter)));
      details.querySelectorAll("[data-blatt-inhalt]").forEach((blatt) => {
        blatt.hidden = blatt.dataset.blattInhalt !== reiter.dataset.blatt;
      });
      // Der Kopf bleibt stehen, der Körper fängt oben an – sonst landet
      // man auf dem neuen Blatt mitten im Text.
      const rolle = card.closest(".modal-inner");
      if (rolle) rolle.scrollTop = Math.min(rolle.scrollTop, details.offsetTop);
    });
  });

  // Über `card`, nicht über `details`: Der Zustandsschalter steht seit dem
  // Umbau im Kopf des Popups.
  card.querySelectorAll("[data-cond]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const cond = btn.dataset.cond;
      if (cond === item.condition) return;
      try {
        const res = await api("/collection/" + id, { method: "PATCH",
          body: { condition: cond } });
        if (res.merged) {
          toast("Mit dem vorhandenen Eintrag in diesem Zustand "
            + "zusammengeführt ✔");
          sammlungAuffrischen();
          return;
        }
        item.condition = cond;
        card.querySelectorAll("[data-cond]").forEach((b) =>
          b.classList.toggle("sel", b.dataset.cond === cond));
        const sub = card.querySelector(".card-head [data-sub]");
        if (sub) sub.textContent = collSubMeta(item);
        // Wert und Gewinn hängen am Zustand (Ø neu oder gebraucht) – sie
        // blieben bis zum nächsten Öffnen auf dem alten Stand.
        const gewinn = card.querySelector("[data-profit]");
        if (gewinn) gewinn.innerHTML = profitLine(item);
        updateStatsOnly();
        toast(cond === "new" ? "Zustand: Neu ✔" : "Zustand: Gebraucht ✔");
      } catch (e) { toast(e.message); }
    });
  });

  // Die Mengensteuerung liegt im Kopf über dem Bild; im Detailblock
  // steht keine mehr. `wireQty` deckt beides ab, es sucht nur.
  wireQty(details);

  // Kaufpreis speichert sich beim Verlassen des Feldes (oder mit Enter),
  // kein eigener Knopf mehr. Nur bei echter Änderung wird gespeichert.
  const paidEl = card.querySelector("[data-paid]");
  if (paidEl) {
    let paidSaved = fmtPaidInput(item.paid_price);
    const savePaid = async () => {
      const raw = paidEl.value.trim();
      if (raw === paidSaved.trim()) return;         // nichts geändert
      const num = raw === "" ? null : Number(raw.replace(",", "."));
      if (raw !== "" && (!isFinite(num) || num < 0)) {
        toast("Bitte einen gültigen Betrag eingeben");
        paidEl.value = paidSaved;                   // ungültig → zurücksetzen
        return;
      }
      try {
        await api("/collection/" + id, { method: "PATCH",
          body: { paid_price: num } });
        item.paid_price = num;
        item.paid_source = num == null ? "auto" : "manual";
        item.paid_at = Math.floor(Date.now() / 1000);
        paidEl.value = fmtPaidInput(num);
        paidSaved = paidEl.value;
        card.querySelector("[data-paid-src]").innerHTML =
          num != null ? paidSrcIcon(item) : "";
        card.querySelector("[data-profit]").innerHTML = profitLine(item);
      } catch (e) { toast(e.message); }
    };
    // Das Symbol an der Kachel ist die sichtbare Einladung – das Feld
    // selbst sieht aus wie Text, damit die Kachel ruhig bleibt.
    const stift = card.querySelector("[data-paid-edit]");
    if (stift) stift.addEventListener("click", () => {
      paidEl.focus();
      paidEl.select();
    });
    paidEl.addEventListener("blur", savePaid);
    paidEl.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") { ev.preventDefault(); paidEl.blur(); }
    });
    kaufbuchLaden(card, item, id);
  }

  const shareBox = card.querySelector("[data-share]");
  if (shareBox) {
    shareBox.addEventListener("change", async () => {
      const want = shareBox.checked;
      shareBox.disabled = true;
      try {
        await api(`/collection/${id}/share`, { method: "POST",
          body: { shared: want } });
        item.shared = want ? 1 : 0;
        toast(want ? "Kommt in die Tauschbörse 🤝"
                   : "Aus der Tauschbörse genommen");
      } catch (e) {
        shareBox.checked = !want;
        toast(e.message);
      } finally { shareBox.disabled = false; }
    });
  }

  const figsBtn = card.querySelector("[data-figs]");
  if (figsBtn) {
    figsBtn.addEventListener("click", () => loadSetFigs(card, item, figsBtn));
  }

  const partsBtn = card.querySelector("[data-parts]");
  if (partsBtn) {
    partsBtn.addEventListener("click", () => loadFigParts(card, item, partsBtn));
  }

  const fixAutoBtn = card.querySelector("[data-fix-auto]");
  if (fixAutoBtn) {
    fixAutoBtn.addEventListener("click", async () => {
      fixAutoBtn.disabled = true;
      fixAutoBtn.textContent = tr("Suche …");
      try {
        const data = await api("/resolve", { method: "POST",
          body: { img_url: item.img_url } });
        const filtered = (data.items || [])
          .filter((c) => !c.item_type || c.item_type === item.item_type);
        const best = filtered[0] || (data.items || [])[0];
        if (!best) {
          toast("Keine BrickLink-Nummer gefunden – bitte manuell eintragen");
          return;
        }
        await api("/collection/" + id, { method: "PATCH", body: {
          item_id: best.item_id, name: best.name,
          img_url: best.img_url || item.img_url,
          bricklink_url: best.bricklink_url || "",
        }});
        toast(tr("Gefunden: {name} ({id}, {score} % sicher) ✔",
      { name: best.name, id: best.item_id, score: best.score }));
        sammlungAuffrischen();
      } catch (e) {
        toast(e.message);
      } finally {
        fixAutoBtn.disabled = false;
        fixAutoBtn.textContent = tr("🔍 Automatisch");
      }
    });
  }

  const fixBtn = card.querySelector("[data-fix-btn]");
  if (fixBtn) {
    fixBtn.addEventListener("click", async () => {
      const no = card.querySelector("[data-fix-no]").value.trim();
      if (!no) return;
      fixBtn.disabled = true;
      try {
        const found = await api(`/lookup/${item.item_type}/${encodeURIComponent(no)}`);
        await api("/collection/" + id, { method: "PATCH", body: {
          item_id: found.item_id, name: found.name,
          img_url: found.img_url, bricklink_url: found.bricklink_url,
          year: found.year || 0,
        }});
        toast(tr("Aktualisiert: {name} ({id}) ✔",
      { name: found.name, id: found.item_id }));
        sammlungAuffrischen();
      } catch (e) {
        toast(e.message);
      } finally {
        fixBtn.disabled = false;
      }
    });
  }

  /* Thema von Hand – aber nur, wenn die Automatik nichts fand.

     Als das Feld kam (1.90.0), standen Teile reihenweise unter „Ohne
     Thema": BrickLink sortiert sie nach **Form** („Brick, Modified"), nicht
     nach Thema. Seit das Thema über die Zweitnummer des Teils gefunden wird,
     ist der Normalfall erledigt – dann standen dort Eingabefeld und Knopf
     für etwas, das längst richtig ausgefüllt war.

     Steht ein Thema, steht jetzt nur das Thema da. Der Stift daneben holt
     das Feld zurück: Falsch zugeordnet wird auch mal etwas, und ohne den
     Weg dahin bliebe es falsch. Ein von Hand gesetztes bleibt stehen, die
     Automatik überschreibt nie ein vorhandenes. */
  const themaEl = card.querySelector("[data-theme]");
  const themaBtn = card.querySelector("[data-theme-save]");
  if (themaEl && themaBtn) {
    const festRow = card.querySelector("[data-thema-fest]");
    const feldRow = card.querySelector("[data-thema-feld]");
    const wertEl = card.querySelector("[data-thema-wert]");
    // Die feste Zeile steht seit 2.72.0 oben im Kopf und zeigt auch ohne
    // Thema etwas an („Thema setzen"). Sie weicht deshalb nur beim
    // Bearbeiten – vorher verschwand sie, sobald kein Thema gesetzt war.
    const zeigen = (bearbeiten) => {
      if (festRow) festRow.hidden = bearbeiten;
      if (feldRow) feldRow.hidden = !bearbeiten;
    };
    const aendern = card.querySelector("[data-thema-aendern]");
    if (aendern) {
      aendern.addEventListener("click", () => {
        zeigen(true);
        themaEl.focus();
        themaEl.select();
      });
    }
    themenVorschlaege();
    const setzen = async () => {
      const wert = themaEl.value.trim();
      if (wert === (item.theme || "")) { zeigen(false); return; }
      themaBtn.disabled = true;
      try {
        await api("/collection/" + id, { method: "PATCH", body: { theme: wert } });
        item.theme = wert;
        const inState = (state.collection || []).find((x) => x.id === id);
        if (inState) inState.theme = wert;
        if (wertEl) wertEl.textContent = wert || tr("Thema setzen");
        if (festRow) festRow.classList.toggle("ohne", !wert);
        zeigen(false);
        toast(wert ? tr("Thema gesetzt: {t}", { t: wert })
          : tr("Thema entfernt – der Eintrag steht jetzt ohne Thema."));
        if ($("sort").value === "theme") auffrischenSpaeter();
      } catch (e) { toast(e.message); }
      themaBtn.disabled = false;
    };
    themaBtn.addEventListener("click", setzen);
    themaEl.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") { ev.preventDefault(); setzen(); }
    });
  }  // Verlassen des Feldes; kein eigener Knopf mehr nötig.
  const notesEl = card.querySelector("[data-notes]");
  if (notesEl) {
    const status = card.querySelector("[data-notes-status]");
    let saved = item.notes || "";
    let timer = null;
    const save = async () => {
      clearTimeout(timer);
      const val = notesEl.value;
      if (val === saved) return;
      try {
        await api("/collection/" + id, { method: "PATCH", body: { notes: val } });
        saved = val; item.notes = val;
        if (status) {
          status.textContent = "✓ gespeichert";
          status.classList.add("show");
          setTimeout(() => status.classList.remove("show"), 1600);
        }
      } catch (e) { toast(e.message); }
    };
    notesEl.addEventListener("input", () => {
      if (status) status.classList.remove("show");
      clearTimeout(timer);
      timer = setTimeout(save, 800);
    });
    notesEl.addEventListener("blur", save);
    notesEl._flushNotes = save;     // beim Schließen des Popups nachziehen
  }

  const delBtn = card.querySelector("[data-delete]");
  if (delBtn) delBtn.addEventListener("click", deleteEntry);

  const priceBtn = card.querySelector("[data-price]");
  if (priceBtn) {
    priceBtn.addEventListener("click", async () => {
      priceBtn.disabled = true;
      priceBtn.classList.add("spin");
      try { await loadEntryPrice(card, item, true); }
      finally { priceBtn.disabled = false; priceBtn.classList.remove("spin"); }
    });
  }

  // Bild fehlt oder ist falsch: frisch von BrickLink holen (↻ am Bild)
  const imgBtn = card.querySelector("[data-img-reload]");
  if (imgBtn) {
    imgBtn.addEventListener("click", async () => {
      imgBtn.disabled = true;
      imgBtn.classList.add("spin");
      try {
        const found = await api(`/lookup/${item.item_type}/`
          + encodeURIComponent(item.item_id) + "?frisch=1");
        if (!found.img_url) {
          toast("BrickLink hat zu dieser Nummer kein Bild");
          return;
        }
        await api("/collection/" + id, { method: "PATCH",
          body: { img_url: found.img_url } });
        item.img_url = found.img_url;
        const img = card.querySelector(".card-img");
        if (img) img.src = found.img_url;
        toast("Bild aktualisiert ✔");
      } catch (e) {
        toast(e.message);
      } finally {
        imgBtn.disabled = false;
        imgBtn.classList.remove("spin");
      }
    });
  }
}

async function loadEntryPrice(card, item, refresh) {
  const out = card.querySelector("[data-price-out]");
  out.textContent = refresh ? "Hole frische Preise von BrickLink …" : "Lade Preise …";
  try {
    const zusatz = [];
    if (refresh) zusatz.push("refresh=1");
    if (state.angebote) zusatz.push("angebote=1");
    // Bei älteren Preisen prüft der Server die Quelle erneut. Im Hub-Modus
    // kann das bei Sets den letzten Stand liefern, bis ein neuerer bereitsteht.
    const p = await api(`/collection/${item.id}/price`
      + (zusatz.length ? "?" + zusatz.join("&") : ""));
    if (!(p.new && p.new.avg != null) && !(p.used && p.used.avg != null)) {
      out.innerHTML = `<div class="price-note">${esc(keinPreisSatz(true))}</div>`
        + preisBeiBrickLink(item);
      return;
    }
    const stand = p.updated_at
      ? new Date(p.updated_at * 1000).toLocaleDateString(dateLocale()) : "";
    // Bedruckte Teile heißen bei BrickLink anders (`2586pr0028` → `2586ps1`).
    // Steht die Nummer nicht dabei, sucht man den Preis dort vergebens.
    const zweit = p.bl_no
      ? `<div class="price-note">`
        + esc(tr("BrickLink-Nr. {nr}", { nr: p.bl_no })) + `</div>`
      : "";
    out.innerHTML = priceLine(tr("Neu"), p.new) + priceLine(tr("Gebraucht"), p.used)
      + `<div class="price-note">`
      + esc(tr("Ø-Verkaufspreise, letzte 6 Monate (BrickLink)"))
      + `${stand ? esc(tr(" · Stand {d}", { d: stand })) : ""}</div>`
      + angebotBlock(p.stock) + zweit;
    // Frische Preise sofort in Karte und Rechnung übernehmen
    if (p.new && p.new.avg != null) item.price_new = p.new.avg;
    if (p.used && p.used.avg != null) item.price_used = p.used.avg;
    if (p.updated_at) item.price_updated_at = p.updated_at;
    const subEl = card.querySelector("[data-sub]");
    if (subEl) subEl.textContent = collSubMeta(item);
    const profitEl = card.querySelector("[data-profit]");
    if (profitEl) profitEl.innerHTML = profitLine(item);
    if (refresh) updateStatsOnly();   // Wert-Widget mitziehen
    loadPriceHistory(card, item);
  } catch (e) {
    out.innerHTML = `<div class="price-note">${esc(e.message)}</div>`
      + preisBeiBrickLink(item);
  }
}

/* Zeitspannen für den Verlauf. 0 heißt „alles, was aufgezeichnet ist".

   **Kostet keine einzige BrickLink-Abfrage.** Die Punkte liegen längst
   vollständig vor – `/history` liefert bis zu 400 Stück mit Zeitstempel –,
   gefiltert wird im Browser. Deshalb gingen die Spannen jetzt rein, wo im
   Entwurf noch stand, sie bräuchten Daten, die es nicht gibt. */
const VERLAUF_SPANNEN = [["1M", 30], ["3M", 90], ["1J", 365], ["Alles", 0]];

async function loadPriceHistory(card, item) {
  const box = card.querySelector("[data-history]");
  if (!box) return;
  try {
    const data = await api(`/history/${encodeURIComponent(item.item_type)}/${encodeURIComponent(item.item_id)}`);
    const pts = (data.points || []).filter((p) => p.price_new || p.price_used);
    if (pts.length >= 2) { zeichneVerlauf(box, pts, 0); return; }
    box.innerHTML = pts.length === 1
      ? `<div class="price-note">Preisverlauf: Aufzeichnung gestartet – Chart erscheint, sobald weitere Datenpunkte vorliegen.</div>`
      : "";
  } catch (_) { box.innerHTML = ""; }
}

/* Zeichnet den Verlauf in der gewählten Spanne und die Leiste darüber.

   **Angeboten wird nur, was auch etwas zeigt.** Die App zeichnet erst seit
   der Erfassung auf; bei einem Stück von letzter Woche hätte „1J" dieselbe
   Kurve wie „1M" und „3M" – drei Knöpfe, die nichts tun. Eine Spanne mit
   weniger als zwei Punkten fällt deshalb weg, und bleibt nur eine übrig,
   entfällt die Leiste ganz.

   Voreinstellung ist „Alles" – das ist genau das Bild, das der Verlauf
   vorher ohne Leiste zeigte. Wer näher hinsehen will, schaltet um. */
function zeichneVerlauf(box, pts, tage) {
  const grenze = (t) => Date.now() / 1000 - t * 86400;
  const inSpanne = (t) => (t ? pts.filter((p) => p.ts >= grenze(t)) : pts);
  const moeglich = VERLAUF_SPANNEN.filter(([, t]) => inSpanne(t).length >= 2);
  const gezeigt = inSpanne(tage);
  const leiste = moeglich.length > 1 ? `<div class="sb-spannen">${
    moeglich.map(([name, t]) => `<button data-spanne="${t}"`
      + ` aria-pressed="${t === tage}">${esc(tr(name))}</button>`).join("")
  }</div>` : "";
  const gezeichnet = gezeigt.length >= 2 ? gezeigt : pts;
  box.innerHTML = leiste + historyChart(gezeichnet);
  box.querySelectorAll("[data-spanne]").forEach((b) => {
    b.addEventListener("click", () =>
      zeichneVerlauf(box, pts, Number(b.dataset.spanne)));
  });
  verlaufAblesen(box, gezeichnet);
}

/* Preis und Datum ablesen, wo der Finger steht.

   **Ein Fadenkreuz, kein Tooltip am Punkt.** Auf dem Telefon liegen die
   Punkte dicht beieinander und der Finger verdeckt sie; getroffen werden
   muss deshalb die *Spalte*, nicht der Punkt. Gesucht wird der nächste
   Zeitpunkt zur Fingerposition – so zeigt auch ein Tippen zwischen zwei
   Punkten etwas an, statt nichts.

   Gezeigt werden beide Kurven zum selben Datum: „Neu 856,60 € ·
   Gebraucht 773,84 €". Nur eine von beiden abzulesen hieße, die
   interessantere Frage offenzulassen.

   Die Umrechnung kommt aus den Attributen, die `historyChart()`
   mitgibt – nicht aus einer zweiten Rechnung über dieselben Punkte. */
function verlaufAblesen(box, pts) {
  const svg = box.querySelector(".history-svg");
  const tip = box.querySelector("[data-hist-tip]");
  const pick = svg && svg.querySelector(".hist-pick");
  if (!svg || !tip || !pick) return;
  const m = svg.dataset;
  const [W, H, padX, padT, padB] = ["w", "h", "padx", "padt", "padb"]
    .map((k) => Number(m[k]));
  const [t0, t1, lo, hi] = ["t0", "t1", "lo", "hi"].map((k) => Number(m[k]));
  const xVon = (ts) => padX + ((ts - t0) / Math.max(1, t1 - t0)) * (W - 2 * padX);
  const yVon = (v) => padT + (1 - (v - lo) / (hi - lo)) * (H - padT - padB);
  const linie = pick.querySelector(".hist-pick-line");
  const punkte = {
    price_new: pick.querySelector('[data-pick="price_new"]'),
    price_used: pick.querySelector('[data-pick="price_used"]'),
  };

  // **`hidden` ist eine Eigenschaft von HTML-Elementen, nicht von SVG.**
  // `kreis.hidden = false` setzt dort nur eine wirkungslose JS-Eigenschaft;
  // das Attribut im Dokument bleibt stehen, und die Regel
  // `.history-svg [hidden]` hält das Fadenkreuz weiter verborgen. Im
  // Quelltext sah alles richtig aus – sichtbar wurde es erst im laufenden
  // Browser. Deshalb hier ausdrücklich über das Attribut.
  const sichtbar = (el, an) => {
    if (an) el.removeAttribute("hidden");
    else el.setAttribute("hidden", "");
  };

  const zeigen = (ev) => {
    const kasten = svg.getBoundingClientRect();
    if (!kasten.width) return;
    // Zeigerposition in die Koordinaten des Diagramms umrechnen.
    const sx = (ev.clientX - kasten.left) / kasten.width * W;
    let naechster = pts[0];
    pts.forEach((p) => {
      if (Math.abs(xVon(p.ts) - sx) < Math.abs(xVon(naechster.ts) - sx)) {
        naechster = p;
      }
    });
    const px = xVon(naechster.ts);
    linie.setAttribute("x1", px.toFixed(1));
    linie.setAttribute("x2", px.toFixed(1));
    ["price_new", "price_used"].forEach((k) => {
      const wert = naechster[k];
      punkte[k].setAttribute("cx", px.toFixed(1));
      punkte[k].setAttribute("cy", wert ? yVon(wert).toFixed(1) : "-99");
      sichtbar(punkte[k], !!wert);
    });
    sichtbar(pick, true);
    const teile = [];
    if (naechster.price_new) {
      teile.push(`<b style="color:var(--chart-new)">${esc(tr("Neu"))}</b> `
        + esc(fmtEur(naechster.price_new)));
    }
    if (naechster.price_used) {
      teile.push(`<b style="color:var(--chart-used)">${esc(tr("Gebraucht"))}</b> `
        + esc(fmtEur(naechster.price_used)));
    }
    tip.innerHTML = `<span class="hist-tip-tag">${esc(
      new Date(naechster.ts * 1000).toLocaleDateString(dateLocale(),
        { day: "2-digit", month: "2-digit", year: "numeric" }))}</span>`
      + teile.join(" · ");
    tip.hidden = false;
  };

  const weg = () => { sichtbar(pick, false); tip.hidden = true; };
  svg.addEventListener("pointerdown", zeigen);
  svg.addEventListener("pointermove", (ev) => {
    // Am Finger nur, solange er aufliegt – sonst spränge das Fadenkreuz
    // beim bloßen Darüberwischen mit.
    if (ev.pointerType === "mouse" || ev.buttons) zeigen(ev);
  });

  // **Der Zeiger nimmt den Wert mit, der Finger lässt ihn stehen.**
  //
  // Eine Maus fährt weiter und der Wert soll nicht kleben bleiben – dafür
  // `pointerleave`. Ein Finger muss zum Ablesen aber **loslassen**: Bis
  // 2.88.13 verschwand der Preis genau in dem Moment, in dem man ihn
  // lesen wollte. Am Finger bleibt er deshalb stehen, bis man die Kurve
  // erneut antippt oder eine andere Zeitspanne wählt (dann wird das
  // Diagramm ohnehin neu gezeichnet).
  svg.addEventListener("pointerleave", (ev) => {
    if (ev.pointerType === "mouse") weg();
  });
  svg.addEventListener("pointercancel", weg);
}

function historyChart(pts) {
  const w = 560, h = 130, padX = 8, padT = 10, padB = 22;
  const values = [];
  pts.forEach((p) => {
    if (p.price_new) values.push(p.price_new);
    if (p.price_used) values.push(p.price_used);
  });
  let lo = Math.min(...values), hi = Math.max(...values);
  if (hi - lo < 0.01) { lo -= 1; hi += 1; }
  const t0 = pts[0].ts, t1 = pts[pts.length - 1].ts || t0 + 1;
  const x = (ts) => padX + ((ts - t0) / Math.max(1, t1 - t0)) * (w - 2 * padX);
  const y = (v) => padT + (1 - (v - lo) / (hi - lo)) * (h - padT - padB);
  const line = (key) => pts.filter((p) => p[key])
    .map((p) => `${x(p.ts).toFixed(1)},${y(p[key]).toFixed(1)}`).join(" ");
  const dots = (key, farbe) => pts.filter((p) => p[key]).map((p) =>
    `<circle cx="${x(p.ts).toFixed(1)}" cy="${y(p[key]).toFixed(1)}" r="3.2"`
    + ` fill="${farbe}" stroke="var(--chart-bg)" stroke-width="1.6"/>`).join("");
  // Fläche unter der Kurve: dieselben Punkte, unten am Achsenrand
  // geschlossen. Macht aus zwei dünnen Strichen zwei lesbare Bänder.
  const flaeche = (key) => {
    const pl = pts.filter((p) => p[key]);
    if (pl.length < 2) return "";
    const boden = (h - padB).toFixed(1);
    return `${x(pl[0].ts).toFixed(1)},${boden} ${line(key)} `
      + `${x(pl[pl.length - 1].ts).toFixed(1)},${boden}`;
  };
  const dFmt = (ts) => new Date(ts * 1000).toLocaleDateString(dateLocale(),
    { day: "2-digit", month: "2-digit", year: "2-digit" });
  // Die Farben kommen aus dem Design, nicht aus dem Code: Im hellen Blau/Grün
  // wie gehabt, in Galaxy und Nova die Akzentfarben des jeweiligen Designs.
  // Die Verlaufs-Kennung enthält eine Zufallszahl, weil mehrere Diagramme
  // gleichzeitig im Dokument stehen können und `id` eindeutig sein muss.
  const uid = "h" + Math.random().toString(36).slice(2, 8);
  const band = (key, farbe) => flaeche(key)
    ? `<polygon points="${flaeche(key)}" fill="url(#${uid}-${key})"/>` : "";
  // Die Maßstäbe reisen als Attribute mit. Die Verdrahtung für das
  // Antippen braucht dieselbe Umrechnung; sie ein zweites Mal aus `pts`
  // herzuleiten hieße, zwei Rechnungen im Gleichschritt zu halten – und
  // `lo`/`hi` sind hier oben bereits angepasst, falls alle Werte gleich
  // sind.
  const masse = `data-w="${w}" data-h="${h}" data-padx="${padX}"`
    + ` data-padt="${padT}" data-padb="${padB}"`
    + ` data-t0="${t0}" data-t1="${t1}" data-lo="${lo}" data-hi="${hi}"`;
  return `
  <svg viewBox="0 0 ${w} ${h}" class="history-svg" ${masse} role="img" aria-label="${esc(tr("Preisverlauf"))}">
    <defs>
      <linearGradient id="${uid}-price_new" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="var(--chart-new)" stop-opacity=".34"/>
        <stop offset="100%" stop-color="var(--chart-new)" stop-opacity="0"/>
      </linearGradient>
      <linearGradient id="${uid}-price_used" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="var(--chart-used)" stop-opacity=".30"/>
        <stop offset="100%" stop-color="var(--chart-used)" stop-opacity="0"/>
      </linearGradient>
    </defs>
    <line x1="${padX}" y1="${(padT + (h - padT - padB) / 2).toFixed(1)}"
          x2="${w - padX}" y2="${(padT + (h - padT - padB) / 2).toFixed(1)}"
          class="hist-grid"/>
    <line x1="${padX}" y1="${h - padB}" x2="${w - padX}" y2="${h - padB}" class="hist-axis"/>
    ${band("price_new")}${band("price_used")}
    <polyline points="${line("price_new")}" fill="none" stroke="var(--chart-new)"
              stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round"/>
    <polyline points="${line("price_used")}" fill="none" stroke="var(--chart-used)"
              stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round"/>
    ${dots("price_new", "var(--chart-new)")}${dots("price_used", "var(--chart-used)")}
    <g class="hist-pick" hidden>
      <line class="hist-pick-line" y1="${padT}" y2="${h - padB}"/>
      <circle class="hist-pick-dot" data-pick="price_new" r="5"
              fill="var(--chart-new)"/>
      <circle class="hist-pick-dot" data-pick="price_used" r="5"
              fill="var(--chart-used)"/>
    </g>
    <text x="${padX}" y="${h - 6}" class="hist-label">${dFmt(t0)}</text>
    <text x="${w - padX}" y="${h - 6}" text-anchor="end" class="hist-label">${dFmt(t1)}</text>
    <text x="${padX}" y="${padT + 2}" class="hist-label">${fmtEur(hi)}</text>
    <text x="${padX}" y="${h - padB - 4}" class="hist-label">${fmtEur(lo)}</text>
  </svg>
  <div class="hist-tip" data-hist-tip hidden></div>
  <div class="price-note"><span class="hist-dot" style="background:var(--chart-new)"></span> ${esc(tr("Neu"))}
    &nbsp;<span class="hist-dot" style="background:var(--chart-used)"></span> ${esc(tr("Gebraucht"))}
    · ${esc(tr("eigene Aufzeichnung seit Erfassung"))}</div>`;
}

async function updateStatsOnly() {
  try {
    const data = await api("/collection?q=");
    $("stat-total").textContent = data.stats.total;
    $("stat-unique").textContent = data.stats.unique_items;
    $("stat-value").textContent = data.stats.total_value
      ? fmtEur(data.stats.total_value) : "–";
    $("stat-value-sub").textContent = data.stats.unpriced > 0
      ? tr("Wert · {n} ohne Preis", { n: data.stats.unpriced })
      : tr("Wert (BrickLink Ø)");
  } catch (_) { /* still */ }
}

/* ---------------------------------------------------------------- Manuell erfassen */
const BL_URL_PREFIX = { minifig: "M", part: "P", set: "S" };
let suggestTimer;
let manualSelection = null;   // übernommener Vorschlag (Bild + BrickLink-Link)
let customImgUrl = "";        // hochgeladenes Bild für eine eigene Figur
let lastScanFile = null;      // zuletzt fotografiertes Bild (für Custom-Figuren)
let originalScanFile = null;  // dasselbe Foto unverkleinert – nur fürs Zuschneiden
let arbeitBild = null;        // Arbeitskopie daraus, einmal entpackt

/* Die beiden „Foto vom Scan"-Knöpfe erscheinen erst, wenn wirklich eines da
   ist – einer unter dem Scan, einer im Custom-Bereich des Formulars. */
function updateScanCustomBtns() {
  const a = $("btn-scan-custom");
  if (a) a.hidden = !lastScanFile;
  const b = $("m-img-from-scan");
  if (b) b.hidden = !lastScanFile;
}

/* Angefangene Eingabe retten.

   Der Tab kann jederzeit weg sein – nicht wegen der App, sondern weil der
   Browser abbricht (siehe Speicher-Verlauf). Verhindern können wir das nicht,
   aber es soll nichts kosten: Was im Formular „Manuell erfassen" steht, liegt
   deshalb im Browser-Speicher und ist nach einem Abbruch wieder da.

   Nur Text, keine Bilder – ein ausgewähltes Foto lässt sich nicht
   wiederherstellen, und ein halb gefülltes Formular ist ohnehin das, was
   wehtut. */
const ENTWURF_KEY = "bf_entwurf";
const ENTWURF_FELDER = ["m-name", "m-id", "m-qty", "m-notes", "m-paid"];
let entwurfTimer = null;

function entwurfSichern() {
  clearTimeout(entwurfTimer);
  entwurfTimer = setTimeout(() => {
    try {
      const d = {};
      ENTWURF_FELDER.forEach((id) => { const e = $(id); if (e) d[id] = e.value; });
      d.typ = $("m-type") ? $("m-type").value : "";
      d.zustand = $("m-cond") ? $("m-cond").value : "";
      d.custom = !!($("m-custom") && $("m-custom").checked);
      // Leeres Formular braucht keinen Entwurf.
      const inhalt = (d["m-name"] || "") + (d["m-id"] || "")
        + (d["m-notes"] || "") + (d["m-paid"] || "");
      if (inhalt.trim()) localStorage.setItem(ENTWURF_KEY, JSON.stringify(d));
      else localStorage.removeItem(ENTWURF_KEY);
    } catch (_) { /* Speicher voll – dann eben nicht */ }
  }, 500);
}

function entwurfLoeschen() {
  clearTimeout(entwurfTimer);
  try { localStorage.removeItem(ENTWURF_KEY); } catch (_) { /* egal */ }
}

function entwurfHolen() {
  let d;
  try { d = JSON.parse(localStorage.getItem(ENTWURF_KEY) || "null"); }
  catch (_) { return; }
  if (!d) return;
  ENTWURF_FELDER.forEach((id) => { const e = $(id); if (e && d[id]) e.value = d[id]; });
  if (d.typ && $("m-type")) $("m-type").value = d.typ;
  if (d.zustand && $("m-cond")) $("m-cond").value = d.zustand;
  erfWahlZeichnen();
  if (d.custom && $("m-custom") && !$("m-custom").checked) {
    $("m-custom").checked = true;
    applyCustomMode();
  }
  $("manual-form").hidden = false;
  updateManualListBtn();
  toast(tr("Angefangene Eingabe wiederhergestellt ✔"));
}

/* Aus dem Scan heraus eine eigene Figur anlegen: Formular öffnen, in den
   Custom-Modus schalten und das Foto gleich als Bild übernehmen. */
async function customFromScan() {
  if (!lastScanFile) return;
  const form = $("manual-form");
  form.hidden = false;
  updateManualListBtn();
  if (!$("m-custom").checked) {
    $("m-custom").checked = true;
    applyCustomMode();
  }
  await uploadCustomImage(lastScanFile);
  $("m-name").focus();
  form.scrollIntoView({ behavior: "smooth", block: "start" });
}

/* „Eigene Figur"-Modus: Beschriftungen umstellen, Bildfeld ein-/ausblenden
   und die Katalogsuche stilllegen (Custom-Figuren gibt es dort nicht). */
function applyCustomMode() {
  const on = $("m-custom").checked;
  $("m-custom-box").hidden = !on;
  $("m-id-label").textContent = on
    ? "Interne Nummer" : "BrickLink-Nr. (optional)";
  $("m-id").placeholder = on ? "wird vergeben …" : "z. B. sw0001a";
  if (on) {
    $("m-suggestions").innerHTML = "";
    $("m-search-hint").hidden = true;
    manualSelection = null;
    suggestCustomId();
    updateScanCustomBtns();
  } else if (/^custom-/.test($("m-id").value)) {
    $("m-id").value = "";        // Vorschlag beim Zurückschalten wegräumen
  }
}

/* Nächste freie Nummer vorschlagen – überschreibbar, falls jemand ein
   eigenes Schema führt. */
async function suggestCustomId() {
  const field = $("m-id");
  if (field.value.trim() && !/^custom-/.test(field.value.trim())) return;
  try {
    const res = await api("/next_custom_id");
    field.value = res.item_id;
    field.placeholder = "z. B. " + res.item_id;
  } catch (_) {
    field.placeholder = "z. B. eigen-001";
  }
}

function resetCustomImage() {
  customImgUrl = "";
  const inp = $("m-img");
  if (inp) inp.value = "";
  const prev = $("m-img-preview");
  if (prev) prev.hidden = true;
}

async function uploadCustomImage(file) {
  const form = new FormData();
  form.append("file", file);
  try {
    const res = await api("/upload_image", { method: "POST", body: form });
    customImgUrl = res.url;
    $("m-img-thumb").src = res.url;
    $("m-img-preview").hidden = false;
    toast("Bild hochgeladen ✔");
  } catch (e) {
    toast(e.message);
    resetCustomImage();
  }
}
let suggestState = null;      // laufende Katalogsuche (für seitenweises Nachladen)
let searchSeq = 0;            // nur die jeweils neueste Suche darf rendern

function setupCatalogSearch() {
  $("m-name").addEventListener("input", () => {
    manualSelection = null;
    clearTimeout(suggestTimer);
    suggestTimer = setTimeout(runCatalogSearch, 450);
  });
  $("m-id").addEventListener("input", () => {
    manualSelection = null;
    clearTimeout(suggestTimer);
    suggestTimer = setTimeout(runBricklinkLookup, 550);
  });
  $("m-type").addEventListener("change", () => {
    if ($("m-id").value.trim().length >= 3) runBricklinkLookup();
    else runCatalogSearch();
  });
}

async function runBricklinkLookup() {
  const seq = ++searchSeq;
  const no = $("m-id").value.trim();
  const box = $("m-suggestions");
  const hint = $("m-search-hint");
  if (!state.bricklinkLookup || no.length < 3) return;
  hint.textContent = tr("Suche bei BrickLink …");
  hint.hidden = false;
  const found = await lookupNumber(no);
  if (seq !== searchSeq) return;   // überholt – nichts rendern
  if (found.length) {
    renderSuggestions(found);
    hint.hidden = true;
  } else {
    box.innerHTML = "";
    hint.textContent = tr("„{no}“ nicht im BrickLink-Katalog gefunden",
      { no });
  }
}

const BL_NO_RE = /^[a-z]{2,4}\d{2,5}[a-z0-9]*$/i;   // sw0815, cty1234, hp123a …
const NUM_NO_RE = /^\d{3,7}(-\d{1,2})?$/;           // 75154, 75154-1, 3001 …

async function lookupNumber(no) {
  // Reine Zahl kann Set ODER Teil sein – gewählten Typ zuerst, dann die anderen
  const primary = $("m-type").value;
  const digits = NUM_NO_RE.test(no);
  const types = digits
    ? [...new Set([primary, "set", "part"])]
    : [primary];
  const found = [];
  for (const t of types) {
    try {
      found.push(await api(`/lookup/${t}/${encodeURIComponent(no)}`));
    } catch (_) { /* dieser Typ kennt die Nummer nicht */ }
    if (!digits) break;
  }
  return found;
}

async function runCatalogSearch() {
  const seq = ++searchSeq;   // ältere, noch laufende Suchen werden verworfen
  // Eigene Figuren stehen in keinem Katalog – dann gar nicht erst suchen.
  if ($("m-custom") && $("m-custom").checked) return;
  const q = $("m-name").value.trim();
  const box = $("m-suggestions");
  const hint = $("m-search-hint");
  if (q.length < 3) {
    box.innerHTML = "";
    if (q.length > 0) {
      hint.textContent = tr("Bitte mindestens 3 Zeichen eingeben …");
      hint.hidden = false;
    } else {
      hint.hidden = true;
    }
    return;
  }
  // Sieht nach BrickLink-Nummer aus? Dann zuerst dort direkt nachschlagen.
  if (state.bricklinkLookup && (BL_NO_RE.test(q) || NUM_NO_RE.test(q))) {
    hint.textContent = tr("Suche bei BrickLink …");
    hint.hidden = false;
    const found = await lookupNumber(q);
    if (seq !== searchSeq) return;   // eine neuere Suche läuft schon
    if (found.length) {
      renderSuggestions(found);
      hint.hidden = true;
      return;
    }
    /* kein Treffer – unten normal bei Rebrickable suchen */
  }
  if (!state.catalogSearch) {
    box.innerHTML = "";
    // Auch das sagen: Vorher tippte man und es passierte sichtbar nichts –
    // ununterscheidbar von „findet nichts" und von „ist kaputt".
    hint.textContent = tr("Katalogsuche ist nicht eingerichtet – Name und "
      + "Nummer lassen sich trotzdem von Hand eintragen.");
    hint.hidden = false;
    return;
  }
  hint.textContent = tr("Suche im Katalog …");
  hint.hidden = false;
  const type = $("m-type").value;
  try {
    const data = await api(`/search?q=${encodeURIComponent(q)}`
      + `&item_type=${type}&page=1`);
    if (seq !== searchSeq) return;   // Ergebnis einer überholten Suche verwerfen
    // Nichts unter dem gewählten Typ, aber unter einem anderen? Dann die
    // zeigen – „Supersternzerstörer" bei Minifigur fand sonst nichts, und
    // dass man erst auf „Set" umstellen muss, sah man nicht (10.10.2026).
    // `takeSuggestion` stellt den Typ beim Übernehmen selbst um.
    const andere = (!(data.items || []).length && data.andere) || [];
    suggestState = { q, type, page: 1,
                     items: andere.length ? andere : (data.items || []),
                     count: andere.length || data.count || (data.items || []).length,
                     // Hat **unser** Abzug etwas gefunden, oder kommt alles
                     // von Rebrickable? Danach entscheidet sich, ob die
                     // KI-Übersetzung noch drankommt.
                     eigeneLeer: !andere.length && !!data.eigene_leer,
                     gezeigt: SEITE,
                     hasMore: !andere.length && !!data.has_more };
    zeigeSuggestSeite();
    if (andere.length) {
      hint.textContent = andereTypenHinweis(andere);
      hint.hidden = false;
      return;
    }
    // **Nur bei Treffern** wegnehmen. `renderSuggestions` setzt bei leerer
    // Liste selbst „Nichts gefunden …" – ein pauschales Ausblenden löschte
    // genau diese Meldung eine Zeile später wieder, und die Suche endete
    // stumm. Wer nichts fand, sah nicht einmal, dass gesucht wurde.
    if (suggestState.items.length) hint.hidden = true;
    // Nichts gefunden? Dann übersetzen lassen und noch einmal fragen.
    // Genau hier hilft es am meisten: In der Sammlung kann man notfalls
    // blättern, im Katalog sucht man Unbekanntes – ohne Treffer hat man
    // gar nichts. „Roter c3po" war der Anlass.
    // **Auch wenn Rebrickable etwas fand.** Es rät unscharf: „ritter"
    // lieferte von dort `Miss Fritter`, und weil das ein Ergebnis ist,
    // wurde `Knight` nie gesucht. Entscheidend ist, ob **unser** Abzug
    // etwas hatte – der kennt die deutschen Begriffe nicht, aber wenn er
    // trifft, ist der Treffer gut (28.08.2026).
    if (!suggestState.items.length || suggestState.eigeneLeer) {
      await katalogKiVersuch(q, type, seq, hint,
                             suggestState.items.length > 0);
    }
  } catch (e) {
    if (seq !== searchSeq) return;
    hint.textContent = e.message;
  }
}

/* Überschrift für Treffer unter einem anderen Typ: „Als Set gefunden:". */
function andereTypenHinweis(items) {
  const typen = [...new Set(items.map((i) => i.item_type))];
  if (typen.length !== 1) {
    return tr("Unter einem anderen Typ gefunden – Übernehmen stellt den Typ um:");
  }
  return { set: tr("Als Set gefunden:"), part: tr("Als Teil gefunden:"),
           minifig: tr("Als Minifigur gefunden:") }[typen[0]]
    || tr("Unter einem anderen Typ gefunden – Übernehmen stellt den Typ um:");
}

/* Die Meldung, mit der eine erfolglose Suche endet.

   Jeder Ausgang muss hier landen. Vorher blendeten die Fehlschläge den
   Hinweis einfach aus – dann stand da gar nichts mehr, und man wusste nicht,
   ob noch gesucht wird, ob die KI dran ist oder ob nichts da war. */
function nichtsGefundenHinweis(hint) {
  hint.textContent =
    tr("Nichts gefunden – einfach weitertippen oder unten manuell speichern.");
  hint.hidden = false;
}

async function katalogKiVersuch(q, type, seq, hint, hatteTreffer) {
  // `hatteTreffer` sagt, ob schon etwas auf dem Schirm steht. Der Versuch
  // läuft nämlich **auch dann**, wenn Rebrickable geliefert hat und nur
  // der eigene Abzug leer blieb (`eigeneLeer`) – und dann darf sein
  // Misserfolg nicht „Nichts gefunden" über zehn sichtbare Treffer
  // schreiben. Genau das tat er: Auf einer frischen Instanz sind die
  // Namen im Abzug noch nicht nachgeschlagen, `eigeneLeer` ist also fast
  // immer wahr (gefunden am 22.09.2026 beim Durchlauf einer
  // Neuinstallation).
  if (!state.uebersetzt) return;
  hint.textContent = hatteTreffer
    ? tr("Suche zusätzlich nach der Übersetzung …")
    : tr("Nichts gefunden – übersetze den Suchbegriff …");
  hint.hidden = false;
  let daten;
  try {
    daten = await api(`/search/suggest?q=${encodeURIComponent(q)}`
      + `&item_type=${type}`);
  } catch (e) {
    // Ein Zusatzversuch, der scheitert, ist kein Fehler der Suche – aber
    // stumm enden darf er auch nicht. Steht schon etwas da, ist er
    // trotzdem kein „Nichts gefunden": dann einfach wieder still werden.
    if (seq === searchSeq) {
      if (hatteTreffer) hint.hidden = true;
      else nichtsGefundenHinweis(hint);
    }
    return;
  }
  // Inzwischen weitergetippt? Dann gehört die Antwort zu einer alten Frage.
  if (seq !== searchSeq) return;
  if (!daten || !daten.items || !daten.items.length) {
    if (hatteTreffer) hint.hidden = true;
    else nichtsGefundenHinweis(hint);
    return;
  }
  suggestState = { q, type, page: 1, items: daten.items,
                   count: daten.items.length, gezeigt: SEITE, hasMore: false };
  zeigeSuggestSeite();
  // Der Begriff gehört dazu: Sonst steht da ein Treffer, den man mit dem
  // Getippten nicht zusammenbringt – und weiß nicht, ob er zufällig kam.
  hint.textContent = tr("Auch gesucht nach: {begriffe}",
    { begriffe: (daten.begriffe || []).join(", ") });
  hint.hidden = false;
}

/* Wie viele Karten eine Seite zeigt. Der Server liefert bei Figuren seit
   2.86.3 alles auf einmal (bis zu 200) – „stormtrooper" sind 69 Stück.
   Die alle gleichzeitig hinzustellen wäre keine Liste mehr, sondern eine
   Wand; geblättert wird deshalb hier, ohne noch einmal zu fragen. */
const SEITE = 10;

function zeigeSuggestSeite(detailVon = 0) {
  if (!suggestState) return;
  const bis = Math.min(suggestState.gezeigt, suggestState.items.length);
  renderSuggestions(suggestState.items.slice(0, bis), {
    count: suggestState.count,
    // Weiter geht es, solange noch Vorrat da ist – oder der Server noch
    // eine Seite hätte.
    hasMore: bis < suggestState.items.length || suggestState.hasMore,
    // Beim Blättern gehören die **neuen** Treffer angereichert, nicht
    // noch einmal die ersten acht.
    detailVon,
  });
}

async function loadMoreSuggestions() {
  if (!suggestState) return;
  // **Erst der Vorrat.** Was schon geholt wurde, braucht keine zweite
  // Anfrage – das ist der Normalfall bei Figuren.
  if (suggestState.gezeigt < suggestState.items.length) {
    const vorher = suggestState.gezeigt;
    suggestState.gezeigt += SEITE;
    zeigeSuggestSeite(vorher);
    return;
  }
  if (!suggestState.hasMore) return;
  const btn = $("m-suggestions").querySelector("[data-more-suggest]");
  if (btn) { btn.disabled = true; btn.textContent = tr("Lade …"); }
  try {
    const next = suggestState.page + 1;
    const data = await api(`/search?q=${encodeURIComponent(suggestState.q)}`
      + `&item_type=${suggestState.type}&page=${next}`);
    suggestState.page = next;
    suggestState.items = suggestState.items.concat(data.items || []);
    suggestState.count = data.count || suggestState.count;
    suggestState.hasMore = !!data.has_more;
    const vorher = suggestState.gezeigt;
    suggestState.gezeigt = suggestState.items.length;
    zeigeSuggestSeite(vorher);
  } catch (e) {
    toast(e.message);
    if (btn) { btn.disabled = false; btn.textContent = tr("Weitere Ergebnisse laden"); }
  }
}

/* `meta` ist freiwillig: Drei der vier Aufrufer haben keines – die
   BrickLink-Nummernsuche, der zweite Nummernweg und die Scan-Kandidaten.
   Bis 2.88.31 stand hier trotzdem `meta.detailVon` ohne Absicherung, und
   jeder dieser drei Wege endete in `Cannot read properties of undefined`.
   Seit 2.86.5 drin, am 24.09.2026 aus der App gemeldet. */
function renderSuggestions(items, meta = {}) {
  const box = $("m-suggestions");
  if (!items.length) {
    box.innerHTML = "";
    const hint = $("m-search-hint");
    hint.textContent = tr("Nichts gefunden – einfach weitertippen oder unten manuell speichern.");
    hint.hidden = false;
    return;
  }
  const cards = items.map((it, i) => {
    const base = `${nrZeigen(it.item_id)}${it.sub ? " · " + it.sub : ""}`;
    return `
    <div class="card" data-sug-id="${esc(it.item_id)}" data-sug-base="${esc(base)}">
      <div class="card-head">
        <img class="card-img" src="${imgSrc(it.img_url, true)}" data-gid="${esc(it.item_id)}" data-gtype="${esc(it.item_type || "minifig")}" alt="" loading="lazy">
        <div class="card-title">
          <strong>${esc(it.name)}</strong>
          <div class="sub" data-sug-sub>${esc(base)}</div>
          <span class="badge badge-owned" data-owned hidden></span>
        </div>
      </div>
      <!-- Derselbe Aufbau wie die Trefferkarte im Scan: eine breite
           Hauptsache, Merken und Liste als Zeichen, BrickLink als Verweis.
           Vorher vier gleich große Knöpfe nebeneinander. -->
      <div class="card-actions scan-tasten">
        <button class="mini-btn add" data-suggest="${i}">${esc(tr("✔ Übernehmen"))}</button>
        <button class="mini-btn zeichen" data-want="${i}"
          title="${esc(tr("Merken"))}" aria-label="${esc(tr("Merken"))}">☆</button>
        ${state.user && state.user.is_dealer ? `<button class="mini-btn zeichen" data-cart="${i}"
          title="${esc(tr("Auf eine Liste"))}" aria-label="${esc(tr("Auf eine Liste"))}">🛒</button>` : ""}
      </div>
      ${it.bricklink_url ? `<div class="karte-weiter"><a href="${esc(it.bricklink_url)}"
        target="_blank" rel="noopener">${esc(tr("Bei BrickLink ansehen"))} ↗</a></div>` : ""}
    </div>`;
  }).join("");

  let footer = "";
  if (meta && meta.count) {
    footer = `<div class="suggest-foot">
      <span class="suggest-count">${esc(tr("{n} von {max} angezeigt", { n: items.length, max: meta.count }))}</span>
      ${meta.hasMore ? `<button class="mini-btn" data-more-suggest>Weitere Ergebnisse laden</button>` : ""}
    </div>`;
  }
  box.innerHTML = cards + footer;

  const moreBtn = box.querySelector("[data-more-suggest]");
  if (moreBtn) moreBtn.addEventListener("click", loadMoreSuggestions);

  enrichSuggestions(items, meta.detailVon || 0);
  // Wie unter dem Scan-Treffer: Sven suchte am 10.10.2026 sw1422 unter
  // „Manuell erfassen" und bekam keinen Hinweis auf sw1423 – den gab es
  // bis dahin nur beim Fotografieren.
  scanDoppelgaenger(box, items);
  wireWantButtons(box, items);
  wireCartButtons(box, items);

  box.querySelectorAll("[data-suggest]").forEach((btn) => {
    btn.addEventListener("click", () => takeSuggestion(items[Number(btn.dataset.suggest)]));
  });

  // Tipp auf die Karte (nicht auf Knopf/Link/Bild/Eingabefeld) öffnet die
  // Detailansicht. Solange ein Formular in der Karte offen ist (z. B. der
  // Listen-Ablauf mit Preisfeld), bleibt das Popup zu.
  box.querySelectorAll("[data-sug-id]").forEach((card, i) => {
    card.classList.add("tappable");
    card.addEventListener("click", (ev) => {
      if (ev.target.closest("button, a, input, textarea, select, label, .card-img, [data-info]")) return;
      if (card.querySelector("[data-cart-row]")) return;
      openSuggestModal(items[i]);
    });
  });
}

/* ── Pillen und Plus/Minus im Formular „Manuell erfassen" ─────────────

   **Die Systemauswahl bleibt die Quelle der Wahrheit.** `m-type` wird an
   elf Stellen gelesen und an zwei gesetzt, `m-cond` an sechs Stellen
   gelesen. Statt alle umzubauen, stehen die beiden `<select>` unsichtbar
   im Formular; die Pillen schreiben hinein und lösen `change` aus, so dass
   der Lauscher an `m-type` (Suche neu starten) weiter greift.

   **Andersherum feuert nichts.** Setzt der Code den Wert direkt – beim
   Wiederherstellen eines Entwurfs, beim Übernehmen eines Vorschlags –,
   kommt kein Ereignis. Darum steht dort jeweils `erfWahlZeichnen()`, und
   ein Test hält fest, dass kein neues Setzen ohne den Aufruf dazukommt. */
function erfWahlZeichnen() {
  document.querySelectorAll(".erf-wahl[data-fuer]").forEach((gruppe) => {
    const quelle = $(gruppe.dataset.fuer);
    if (!quelle) return;
    gruppe.querySelectorAll("[data-wert]").forEach((b) => {
      const an = b.dataset.wert === quelle.value;
      b.classList.toggle("sel", an);
      b.setAttribute("aria-checked", String(an));
    });
  });
}

function erfassenVerdrahten() {
  document.querySelectorAll(".erf-wahl[data-fuer]").forEach((gruppe) => {
    gruppe.addEventListener("click", (ev) => {
      const b = ev.target.closest("[data-wert]");
      const quelle = $(gruppe.dataset.fuer);
      if (!b || !quelle || quelle.value === b.dataset.wert) return;
      quelle.value = b.dataset.wert;
      quelle.dispatchEvent(new Event("change", { bubbles: true }));
      erfWahlZeichnen();
    });
  });
  document.querySelectorAll(".erf-stepper [data-schritt]").forEach((b) => {
    b.addEventListener("click", () => {
      const feld = $("m-qty");
      const n = (parseInt(feld.value, 10) || 1) + Number(b.dataset.schritt);
      feld.value = String(Math.min(999, Math.max(1, n)));
      // Der Entwurf lauscht auf `input` – sonst ginge die Anzahl verloren,
      // wenn der Tab zwischendurch wegfällt.
      feld.dispatchEvent(new Event("input", { bubbles: true }));
    });
  });
  erfWahlZeichnen();
}

/* Vorschlag ins manuelle Formular übernehmen (Karte oder Detail-Popup). */
function takeSuggestion(it) {
  $("m-name").value = it.name;
  $("m-id").value = it.item_id;
  if (it.item_type) $("m-type").value = it.item_type;
  erfWahlZeichnen();
  manualSelection = { item_id: it.item_id, img_url: it.img_url || "",
                      bricklink_url: it.bricklink_url || "",
                      year: it.year || 0 };
  $("m-suggestions").innerHTML = "";
  $("m-search-hint").hidden = true;
  if (/^fig-/.test(it.item_id) && it.img_url) {
    resolveBricklinkNo(it);        // automatisch sw-/dis-Nummer suchen
  } else {
    toast("Übernommen – unten Anzahl & Zustand prüfen und speichern");
    $("btn-manual-add").scrollIntoView({ behavior: "smooth", block: "center" });
  }
}

/* Detail-Popup für einen Suchtreffer: Jahr, vorhanden/Wunschliste,
   Marktpreise, Sets und (bei Minifiguren) die enthaltenen Teile –
   alles bevor man die Figur übernimmt. */
function openSuggestModal(it) {
  closeCardModal();
  // Lokale Kopie – die Nummer kann sich beim Auflösen ändern, das soll die
  // Trefferliste dahinter nicht durcheinanderbringen.
  const pit = { ...it };
  const type = pit.item_type || "minifig";
  const isMini = type === "minifig";
  // Teile lohnen sich, wenn wir eine BrickLink-Nummer haben ODER über das
  // Bild eine finden können (Namenssuche liefert nur Rebrickable-Nummern).
  const resolvable = /^fig-/.test(pit.item_id) && !!pit.img_url;
  const canParts = state.bricklinkPrices && isMini
    && (!/^(fig-|manuell-|custom-)/.test(pit.item_id) || resolvable);
  // Bei Sets andersherum: die enthaltenen Figuren zeigen
  // Ohne Preis-Schalter (3.9.3): Die Figuren kommen aus der Setdatei,
  // dafür braucht es weder BrickLink noch den Preisdienst.
  const canFigs = type === "set"
    && !/^(manuell-|custom-)/.test(pit.item_id);
  const overlay = document.createElement("div");
  overlay.className = "card-modal-overlay";
  overlay.id = "card-modal";
  overlay.innerHTML = `
    <div class="card-modal">
      <button class="card-modal-close" aria-label="Schließen">✕</button>
      <div class="card modal-inner open" role="dialog" aria-modal="true">
        <div class="card-head">
          <div class="card-img-wrap">
            <img class="card-img"${canFigs ? " data-setbild" : ""} src="${imgSrc(pit.img_url, true)}" data-gid="${esc(pit.item_id)}" data-gtype="${esc(type)}" alt="">
          </div>
          <div class="card-title">
            <strong><span data-setname>${esc(pit.name)}</span></strong>
            <div class="sub" data-sug-meta>${esc(nrZeigen(pit.item_id))}${pit.year > 0 ? " · " + pit.year : ""}</div>
            <span class="badge badge-owned" data-sug-owned hidden></span>
            ${canFigs ? `<div class="sb-setdaten sug-setdaten" data-setdaten hidden></div>` : ""}
          </div>
        </div>
        <div class="card-details">
          ${canFigs ? `<div class="sb-neupreis" data-set-preise></div>` : ""}
          ${state.bricklinkPrices ? `<div class="sug-prices" data-sug-prices><span class="price-note">Lade Details …</span></div>` : ""}
          ${isMini ? `<div class="sub in-sets" data-fig-sets hidden></div>` : ""}
          ${canParts ? `
          <div class="detail-row">
            <button class="mini-btn" data-parts>🧩 Enthaltene Teile anzeigen</button>
          </div>
          <div class="set-figs" data-parts-out></div>` : ""}
          ${canFigs ? `
          <div class="detail-row">
            <button class="mini-btn" data-figs>👥 Enthaltene Figuren anzeigen</button>
          </div>
          <div class="set-figs" data-figs-out></div>` : ""}
          <div class="card-actions suggest-actions">
            <button class="mini-btn add" data-sug-take>✔ Übernehmen</button>
            <button class="mini-btn" data-sug-want>☆ Merken</button>
            ${pit.bricklink_url ? `<a class="mini-btn link" data-sug-bl href="${esc(pit.bricklink_url)}" target="_blank" rel="noopener">BrickLink ↗</a>` : ""}
          </div>
        </div>
      </div>
    </div>`;
  document.body.appendChild(alsEigenMerken(overlay));
  const inner = overlay.querySelector(".modal-inner");

  const done = () => closeCardModal();
  overlay.querySelector(".card-modal-close").addEventListener("click", done);
  overlay.addEventListener("click", (ev) => { if (ev.target === overlay) done(); });
  cardModalKeyHandler = (ev) => { if (ev.key === "Escape") done(); };
  document.addEventListener("keydown", cardModalKeyHandler);

  const partsBtn = inner.querySelector("[data-parts]");
  if (partsBtn) {
    // pit.item_id ist beim Klick evtl. schon zur BrickLink-Nummer aufgelöst
    partsBtn.addEventListener("click", () => loadFigParts(inner, pit, partsBtn));
    // Solange die BrickLink-Nummer noch gesucht wird: erst danach klickbar
    if (/^fig-/.test(pit.item_id)) {
      partsBtn.disabled = true;
      partsBtn.textContent = tr("🧩 Teile (suche Nummer …)");
    }
  }
  const figsBtn = inner.querySelector("[data-figs]");
  if (figsBtn) {
    figsBtn.addEventListener("click", () => loadSetFigs(inner, pit, figsBtn));
  }
  inner.querySelector("[data-sug-take]").addEventListener("click", () => {
    done();
    takeSuggestion(pit);
  });
  inner.querySelector("[data-sug-want]").addEventListener("click", async (ev) => {
    const b = ev.currentTarget;
    b.disabled = true;
    try {
      const res = await api("/wanted", { method: "POST", body: {
        item_id: pit.item_id, item_type: type, name: pit.name,
        img_url: pit.img_url || "", bricklink_url: pit.bricklink_url || "",
        year: pit.year || 0,
      }});
      if (res.exists) toast("Steht schon auf der Wunschliste ⭐");
      else if (res.owned > 0) toast(tr("Gemerkt ⭐ (hast du schon {n}×)", { n: res.owned }));
      else toast("Auf die Wunschliste gesetzt ⭐");
      b.textContent = tr("⭐ Gemerkt");
    } catch (e) { toast(e.message); } finally { b.disabled = false; }
  });
  // Sets: dieselben Eckdaten, Bilder und Preiszeilen wie im Steckbrief
  // („bei der suche sollten schon ein bisschen mehr daten im steckbrief
  // stehen“, 10.10.2026) – derselbe Baustein, damit beide nicht
  // auseinanderlaufen. Das Thema mit, der Kopf zeigt hier keins.
  if (canFigs) {
    setdatenEinsetzen(inner.querySelector("[data-setdaten]"), pit.item_id, true);
  }
  loadSuggestDetail(inner, pit, it);
}

/* Details eines Suchtreffers ins Popup laden. Bei Namenssuchen (Rebrickable-
   Nummer fig-…) wird zuerst über das Bild die BrickLink-Nummer gesucht, damit
   Preise, Sets und Teile ohne den Umweg über „Übernehmen" erscheinen.
   `orig` ist das Item aus der Trefferliste – dort werden aufgelöste Nummer und
   Details zwischengespeichert, damit erneutes Öffnen ohne neue Abrufe geht. */
async function loadSuggestDetail(inner, pit, orig) {
  const type = pit.item_type || "minifig";
  const meta = inner.querySelector("[data-sug-meta]");
  const pr = inner.querySelector("[data-sug-prices]");

  // 1) BrickLink-Nummer auflösen, falls nötig und möglich (Ergebnis gemerkt)
  if (state.bricklinkPrices && /^fig-/.test(pit.item_id) && pit.img_url) {
    let best = orig && orig._resolved;
    if (!best) {
      if (pr) pr.innerHTML = `<span class="price-note">🔎 BrickLink-Nummer wird gesucht …</span>`;
      try {
        const data = await api("/resolve", { method: "POST", body: { img_url: pit.img_url } });
        let cands = (data.items || []).filter((c) => !c.item_type || c.item_type === type);
        if (!cands.length) cands = data.items || [];
        best = cands[0];
        if (best && best.item_id && orig) orig._resolved = best;   // merken
      } catch (_) { /* ohne Nummer geht es mit Rebrickable-Daten weiter */ }
    }
    if (best && best.item_id) {
      pit.item_id = best.item_id;
      pit.bricklink_url = best.bricklink_url || pit.bricklink_url;
      if (best.img_url) pit.img_url = best.img_url;
      pit._score = best.score;
      const img = inner.querySelector(".card-img");
      if (img) {
        img.dataset.gid = best.item_id;            // Galerie nutzt BrickLink-Bilder
        if (best.img_url) img.src = imgSrc(best.img_url);
      }
      const bl = inner.querySelector("[data-sug-bl]");
      if (bl && best.bricklink_url) bl.href = best.bricklink_url;
    }
    // Teile-Knopf freigeben – oder entfernen, wenn keine Nummer gefunden wurde
    const pBtn = inner.querySelector("[data-parts]");
    if (pBtn) {
      if (/^fig-/.test(pit.item_id)) {
        pBtn.closest(".detail-row").remove();
        const po = inner.querySelector("[data-parts-out]");
        if (po) po.remove();
      } else {
        pBtn.disabled = false;
        pBtn.textContent = tr("🧩 Enthaltene Teile anzeigen");
      }
    }
  }

  // 2) Angereicherte Infos zur (ggf. aufgelösten) Nummer – aus dem Cache der
  //    Trefferliste, sonst einmal holen und dort ablegen.
  let d = orig && orig._infoById && orig._infoById[pit.item_id];
  if (!d) {
    try {
      const info = await api("/suggest_info?detail=1", { method: "POST",
        body: { items: [{ item_id: pit.item_id, item_type: type }] } });
      d = info[pit.item_id] || {};
      if (orig) (orig._infoById ||= {})[pit.item_id] = d;
    } catch (_) { d = {}; }
  }
  if (d.in_sets) pit.in_sets = d.in_sets;
  if (d.year && !pit.year) pit.year = d.year;

  if (meta) {
    const bits = [pit.item_id];
    if (pit._score) bits.push(tr("{n} % sicher", { n: pit._score }));
    if (pit.year > 0) bits.push(String(pit.year));
    meta.textContent = bits.join(" · ");
  }

  const badge = inner.querySelector("[data-sug-owned]");
  if (badge) {
    if (d.owned > 0) {
      badge.textContent = tr("✔ {n}× in deiner Sammlung", { n: d.owned });
      badge.hidden = false;
    } else if (d.wanted) {
      badge.textContent = tr("⭐ auf deiner Wunschliste");
      badge.classList.replace("badge-owned", "badge-wanted");
      badge.hidden = false;
    }
    if (d.on_lists && d.on_lists.length) {
      const lb = document.createElement("span");
      lb.className = "badge badge-list";
      lb.textContent = d.on_lists.length === 1
        ? `🛒 auf »${d.on_lists[0]}«` : `🛒 auf ${d.on_lists.length} Listen`;
      badge.after(lb);
    }
  }

  if (pr) {
    const parts = [];
    if (d.new != null) parts.push(`${tr("Ø neu")} ${fmtEur(d.new)}`);
    if (d.used != null) parts.push(`${tr("Ø gebr.")} ${fmtEur(d.used)}`);
    pr.innerHTML = parts.length
      ? `<span class="sug-price-label">Marktpreis</span> ${parts.join(" · ")}`
      : `<span class="price-note">${/^fig-/.test(pit.item_id)
          ? "Keine BrickLink-Nummer gefunden – Preise erst nach dem Übernehmen."
          : esc(keinPreisSatz(true))}</span> ${
          /^fig-/.test(pit.item_id) ? "" : preisBeiBrickLink(pit)}`;
    // Die Kurzzeile steht sofort (aus dem Zwischenspeicher der Trefferliste),
    // die vollen Preise kommen gleich hinterher.
    if (parts.length && !/^(fig-|manuell-|custom-)/.test(pit.item_id)) {
      sugPreiseVoll(pr, pit, type);
    }
  }

  if (type === "minifig") renderFigSets(inner, pit);
  const vorAktionen = inner.querySelector(".card-actions");
  if (type === "minifig") {
    teilFuerTeilAnbieten(vorAktionen, pit, null, () => {
      const w = inner.querySelector("[data-sug-want]");
      if (w) w.textContent = tr("⭐ Gemerkt");
    });
  }
  if (type === "part") inFigurenAnbieten(vorAktionen, pit.item_id, pit.color_id);
}

/* Die Preise im Infofenster eines Suchtreffers so wie im Steckbrief: neu
   und gebraucht mit Spanne, Verkaufszahl und Gebietsfahne, darunter die
   Angebotspreise, wenn eingeschaltet. Bis 2.90.14 stand hier nur
   „Ø neu … · Ø gebr. …“ (gemeldet am 26.09.2026). Dieselben Bausteine wie
   im Steckbrief – damit beides gleich aussieht und gleich bleibt. */
async function sugPreiseVoll(pr, pit, type) {
  return preiseVollLaden(pr, type, pit.item_id);
}

/* Gemeinsam für Suchtreffer-Fenster und Info-Fenster: die Kurzzeile durch
   die vollen Preisangaben ersetzen, sobald sie da sind. */
async function preiseVollLaden(pr, type, itemId) {
  if (!state.bricklinkPrices || /^(fig-|manuell-|custom-)/.test(itemId)) return false;
  let p;
  try {
    p = await api(`/price/${encodeURIComponent(type)}/`
      + `${encodeURIComponent(itemId)}${state.angebote ? "?angebote=1" : ""}`);
  } catch (_) {
    return false;         // die Kurzzeile bleibt stehen – besser als nichts
  }
  if (!pr.isConnected) return false;  // Fenster inzwischen zu
  const zweit = p.bl_no
    ? `<div class="price-note">${esc(tr("BrickLink-Nr. {nr}", { nr: p.bl_no }))}</div>`
    : "";
  pr.classList.add("voll");
  // Älter als 48 Stunden: der Server nennt den Stand (3.9.31).
  const stand = (p.new && p.new.stand) || (p.used && p.used.stand) || "";
  pr.innerHTML = priceLine(tr("Neu"), p.new) + priceLine(tr("Gebraucht"), p.used)
    + `<div class="price-note">`
    + esc(tr("Ø-Verkaufspreise, letzte 6 Monate (BrickLink)"))
    + `${stand ? esc(tr(" · Stand {d}", { d: stand })) : ""}</div>`
    + angebotBlock(p.stock) + zweit;
  return true;
}

async function resolveBricklinkNo(it) {
  const hint = $("m-search-hint");
  hint.textContent = tr("Suche die passende BrickLink-Nummer (sw/dis/…) …");
  hint.hidden = false;
  try {
    const data = await api("/resolve", { method: "POST", body: { img_url: it.img_url } });
    let candidates = (data.items || [])
      .filter((c) => !c.item_type || c.item_type === $("m-type").value);
    if (!candidates.length) candidates = data.items || [];
    if (!candidates.length) {
      hint.textContent = tr("Keine BrickLink-Nummer gefunden – der Eintrag behält ")
        + "die Rebrickable-Nummer. Speichern ist trotzdem möglich.";
      return;
    }
    hint.textContent = tr("BrickLink-Treffer – bitte die exakte Variante wählen ")
      + "(Bild antippen für Großansicht):";
    renderSuggestions(candidates.map((c) => ({ ...c, sub: tr("{n} % sicher", { n: c.score }) })));
  } catch (e) {
    // **Nicht jeder Fehler hier ist ein Netzwerkfehler.** Dieser Block hat
    // den `detailVon`-Fehler von 2.86.5 bis 2.88.31 versteckt: Aus einem
    // Programmfehler wurde ein Hinweis an den Benutzer („Cannot read
    // properties of undefined – der Eintrag behält die Rebrickable-Nummer"),
    // und gemeldet wurde nichts. Ein `TypeError` gehört ins Protokoll.
    if (e instanceof TypeError || e instanceof ReferenceError) {
      reportError(e.message, e.stack, "BrickLink-Nummer nachschlagen");
    }
    hint.textContent = e.message + " – der Eintrag behält die Rebrickable-Nummer.";
  }
}


/* Nummer, Bild und BrickLink-Link aus dem manuellen Formular ableiten.
   Bei „Eigene Figur" gibt es keine BrickLink-Identität: die Nummer bekommt
   das Präfix custom-, damit Preis- und Katalogabfragen sie überspringen. */
function manualIdentity(type) {
  const raw = $("m-id").value.trim();
  if ($("m-custom").checked) {
    const own = raw.replace(/^custom-/i, "")
      .replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "");
    return {
      itemId: "custom-" + (own || Date.now()),
      imgUrl: customImgUrl || "",
      blUrl: "",
      year: 0,
    };
  }
  let itemId = raw;
  let imgUrl = "";
  let blUrl = "";
  let year = 0;
  if (manualSelection && manualSelection.item_id === itemId) {
    imgUrl = manualSelection.img_url;
    blUrl = manualSelection.bricklink_url;
    year = manualSelection.year || 0;
  } else if (itemId) {
    blUrl = `https://www.bricklink.com/v2/catalog/catalogitem.page?${BL_URL_PREFIX[type]}=${encodeURIComponent(itemId)}`;
  }
  if (!itemId) itemId = "manuell-" + Date.now();
  return { itemId, imgUrl, blUrl, year };
}

async function addManual() {
  const err = $("manual-error");
  err.hidden = true;
  const name = $("m-name").value.trim();
  if (!name) {
    err.textContent = tr("Bitte mindestens einen Namen angeben.");
    err.hidden = false;
    return;
  }
  const type = $("m-type").value;
  const { itemId, imgUrl, blUrl, year } = manualIdentity(type);
  const paidRaw = $("m-paid").value.trim().replace(",", ".");
  let paidPrice = null;
  if (paidRaw) {
    const n = Number(paidRaw);
    if (!Number.isFinite(n) || n < 0) {
      err.textContent = tr("Bezahlt bitte als Zahl, z. B. 4,50");
      err.hidden = false;
      return;
    }
    paidPrice = Math.round(n * 100) / 100;
  }
  try {
    const res = await api("/collection", { method: "POST", body: {
      item_id: itemId, item_type: type, name, img_url: imgUrl,
      bricklink_url: blUrl, year,
      quantity: Math.max(1, Number($("m-qty").value) || 1),
      condition: $("m-cond").value, notes: $("m-notes").value,
      paid_price: paidPrice,
    }});
    toast(res.merged
      ? tr("Schon vorhanden – Anzahl erhöht (jetzt {n}×)", { n: res.quantity })
      : tr("Zur Sammlung hinzugefügt ✔"));
    entwurfLoeschen();
    $("m-name").value = ""; $("m-id").value = "";
    $("m-qty").value = "1"; $("m-notes").value = ""; $("m-paid").value = "";
    $("m-suggestions").innerHTML = "";
    manualSelection = null;
    resetCustomImage();
    if ($("m-custom").checked) suggestCustomId();   // nächste Nummer bereit
    $("manual-form").hidden = true;
    await askSetFigures({ item_id: itemId, item_type: type, name },
                        $("m-cond").value);
  } catch (e) {
    err.textContent = e.message;
    err.hidden = false;
  }
}

/* ---------------------------------------------------------------- API-Schlüssel */
const KEY_FIELDS = {
  rebrickable_key: "k-rb",
  bl_consumer_key: "k-bck",
  bl_consumer_secret: "k-bcs",
  bl_token: "k-bt",
  bl_token_secret: "k-bts",
};

async function loadApiKeys() {
  try {
    const data = await api("/settings");
    for (const [name, id] of Object.entries(KEY_FIELDS)) {
      const input = $(id);
      input.value = "";
      const info = data[name] || {};
      input.placeholder = info.set
        ? tr("gespeichert: {wert}", { wert: info.masked })
          + (info.from_env ? " " + tr("(aus docker-compose)") : "")
        : tr("nicht gesetzt");
    }
    // Die Kontaktadresse ist kein Geheimnis und wird darum im Klartext
    // gezeigt: Sie steht ohnehin sichtbar unter »Rechtliches«, und ein
    // maskiertes Feld liesse sich nicht mehr leeren.
    $("k-kontakt").value = state.betreiberKontakt || "";
    kontaktZeigen();
  } catch (e) { toast(e.message); }
}

/* Die Kontaktadresse verlangen nur BrickLinks API-Bedingungen. Ohne eigenen
   Zugang bleibt das Feld weg – es sei denn, es steht noch etwas darin, das
   man löschen können muss. */
function kontaktZeigen() {
  const block = $("kontakt-block");
  // `bricklinkLookup`, nicht `bricklinkPrices`: Seit dem Preisdienst gibt es
  // Preise auch ohne Schlüssel, und dann nutzt die Instanz BrickLinks API
  // gar nicht.
  if (block) block.hidden = !state.bricklinkLookup && !state.betreiberKontakt;
}

/** Traegt den Pflichthinweis und den Betreiber unter »Rechtliches« ein. */
function rechtlichesAktualisieren() {
  kontaktZeigen();
  // Der Pflichthinweis sagt „This application uses the BrickLink API“. Mit
  // dem Preisdienst und ohne eigenen Schlüssel stimmt das nicht, also nur
  // mit Schlüssel (3.9.0 zeigte ihn auch im Preisdienst-Betrieb).
  const block = $("bricklink-rechtliches");
  if (block) block.hidden = !state.bricklinkLookup;
  const zeile = $("betreiber-zeile");
  const wert = (state.betreiberKontakt || "").trim();
  if (zeile) {
    zeile.hidden = !wert;
    if (wert) {
      const ziel = $("betreiber-kontakt");
      ziel.textContent = "";
      // Als Verweis nur, wenn es wirklich eine Adresse ist - sonst
      // entstuende ein toter mailto:-Link aus einem Freitext.
      if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(wert)) {
        const a = document.createElement("a");
        a.href = "mailto:" + wert;
        a.textContent = wert;
        ziel.appendChild(a);
      } else {
        ziel.textContent = wert;
      }
    }
  }
}

async function saveApiKeys() {
  const body = {};
  for (const [name, id] of Object.entries(KEY_FIELDS)) {
    const value = $(id).value.trim();
    if (value) body[name] = value;
  }
  // Die Kontaktadresse geht einen eigenen Weg: Sie ist kein Geheimnis und
  // steht deshalb nicht in `/settings`. Ein leeres Feld heisst hier
  // »loeschen« und nicht »unveraendert« - anders als bei den Schluesseln.
  const kontakt = $("k-kontakt").value.trim();
  const kontaktNeu = kontakt !== (state.betreiberKontakt || "");
  if (!Object.keys(body).length && !kontaktNeu) {
    toast("Keine Änderungen eingegeben");
    return;
  }
  try {
    let geaendert = 0;
    if (Object.keys(body).length) {
      const res = await api("/settings", { method: "PUT", body });
      state.bricklinkPrices = res.flags.bricklink_prices;
      state.bricklinkLookup = res.flags.bricklink_lookup;
      state.catalogSearch = res.flags.catalog_search;
      geaendert = res.changed;
    }
    if (kontaktNeu) {
      const res = await api("/settings/betreiber_kontakt",
                            { method: "POST", body: { kontakt } });
      state.betreiberKontakt = res.kontakt;
    }
    rechtlichesAktualisieren();
    toast(tr("Gespeichert ({n} Schlüssel) ✔", { n: geaendert }));
    loadApiKeys();
    // Mit neuem Zugang ändert sich, was die Karte „Preise“ sagt.
    loadPreisquelle();
    loadPriceRegion();
  } catch (e) { toast(e.message); }
}

/* Eine Zeile je Dienst. Den Preisdienst meldet der Server nur, wenn er
   gewählt ist. */
function testZeilen(r) {
  const zeile = (name, t) => `${name}: ${t.ok ? "✅" : "❌"} ${t.anzahl != null
    ? tr("{n} Preise geladen", { n: t.anzahl }) : tr(t.info)}`;
  return [r.preisdienst && zeile(tr("Preisdienst"), r.preisdienst),
    zeile("BrickLink", r.bricklink), zeile("Rebrickable", r.rebrickable)]
    .filter(Boolean);
}

async function testApiKeys(outId = "keys-status") {
  const out = $(typeof outId === "string" ? outId : "keys-status");
  out.textContent = tr("Teste Verbindungen …");
  out.hidden = false;
  try {
    const r = await api("/settings/test", { method: "POST" });
    out.textContent = testZeilen(r).join(" — ");
  } catch (e) {
    out.textContent = e.message;
  }
}

/* ---------------------------------------------------------------- Lokale KI */

async function loadOllama() {
  try {
    const d = await api("/settings/ollama");
    // Anders als die API-Schlüssel im Klartext: Eine Adresse muss man beim
    // Einrichten sehen, sonst tippt man sie bei jeder Korrektur neu.
    $("ollama-url").value = d.url || "";
    $("ollama-model-frei").value = d.model || "";
    $("ollama-model-frei").placeholder = d.default_model || "";
    state.kiSuche = !!d.enabled;
    ollamaFelder();
    if (d.url) modelleLaden();          // ohne Adresse gibt es nichts zu holen
    begriffeBilanz();     // auch ohne KI: die eigenen Zeilen gelten trotzdem
  } catch (e) { /* kein Admin oder alte Fassung: Karte bleibt leer */ }
}

/* Modell und Test erst, wenn eine Adresse dasteht. */
function ollamaFelder() {
  const da = !!$("ollama-url").value.trim();
  $("ollama-mehr").hidden = !da;
  $("btn-test-ollama").hidden = !da;
}

/* Die Modelle vom Server holen und zur Wahl stellen.

   Vorher musste man den Namen exakt so tippen, wie Ollama ihn führt –
   `qwen2.5:14b`, nicht `qwen2.5-14b`. Ein Tippfehler sah dabei aus wie ein
   kaputter Dienst: Die Verbindung stand, nur das Modell gab es nicht.

   Kein `datalist`: Das zeigt iOS bis heute nicht an, und dort wird die App
   am meisten benutzt. Also eine echte Auswahlliste – und daneben bleibt das
   Textfeld für den Fall, dass der Dienst schweigt oder ein Name noch nicht
   geladen ist. */
async function modelleLaden() {
  const wahl = $("ollama-model");
  const frei = $("ollama-model-frei");
  const adresse = $("ollama-url").value.trim();
  // Ohne Adresse passierte beim Knopf gar nichts – jetzt sagt er es.
  if (!adresse) { toast(tr("Erst die Adresse des Ollama-Servers eintragen.")); return; }
  let d;
  try {
    d = await api("/settings/ollama/models?url=" + encodeURIComponent(adresse));
  } catch (e) {
    wahl.hidden = true; frei.hidden = false;
    toast(e.message);
    return;
  }
  const liste = (d && d.models) || [];
  if (!liste.length) toast(tr("Unter dieser Adresse wurden keine Modelle gefunden."));
  // Die zweite Auswahl fürs Bilderansehen ist seit 2.41.0 weg: Bilder sieht
  // sich der Hub an, nicht mehr jede Instanz. Was hier bleibt, übersetzt
  // Suchbegriffe.
  if (!liste.length) { wahl.hidden = true; frei.hidden = false; return; }
  // Das gespeicherte Modell gehört dazu, auch wenn es dort nicht mehr liegt –
  // sonst überschriebe ein Speichern still eine noch gültige Einstellung.
  const jetzt = frei.value.trim() || (d && d.current) || "";
  const fehlt = jetzt && !liste.includes(jetzt);
  wahl.innerHTML =
    liste.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join("")
    + (fehlt ? `<option value="${esc(jetzt)}">`
        + `${esc(tr("{modell} (nicht auf dem Server)", { modell: jetzt }))}`
        + "</option>" : "")
    + `<option value="__frei__">${esc(tr("Anderes Modell eintippen …"))}</option>`;
  wahl.value = jetzt || (d.default_model && liste.includes(d.default_model)
    ? d.default_model : liste[0]);
  wahl.hidden = false;
  frei.hidden = true;
}

function modellwahlGeaendert() {
  const frei = $("ollama-model-frei");
  if ($("ollama-model").value !== "__frei__") { frei.hidden = true; return; }
  frei.hidden = false;
  frei.value = "";
  frei.focus();
}

/* ------------------------------------------------- Gelernte Begriffe

   In den Einstellungen steht nur die Bilanz. Die Liste wächst mit jedem
   Suchlauf – und ein Durchlauf über die BrickLink-Nummern brächte Tausende
   Zeilen auf einen Schlag. Vollständig in die Einstellungskarte gesetzt
   machte sie diese unbenutzbar, deshalb ein eigenes Fenster mit Suche. */

let begriffStand = { q: "", offset: 0 };
/* Laufnummer gegen überholte Antworten.

   Beim Öffnen läuft der Erstaufbau, und wer sofort ins Suchfeld tippt, löst
   eine zweite Abfrage aus. Kommt die erste später zurück, überschreibt sie
   das gefilterte Ergebnis – die Suche sah dann aus, als täte sie nichts.
   Dieselbe Laufnummer schützt schon die Katalogsuche. */
let begriffSeq = 0;

async function begriffeBilanz() {
  const feld = $("begriff-bilanz");
  if (!feld) return;
  try {
    const d = await api("/settings/begriffe?limit=1");
    feld.textContent = d.gesamt
      ? tr("{n} Begriffe gelernt, davon {e} eigene",
           { n: d.gesamt, e: d.eigene })
      : tr("Noch nichts gelernt.");
  } catch (e) { feld.textContent = ""; }
}

async function begriffeFenster() {
  const alt = document.getElementById("begriff-modal");
  if (alt) alt.remove();
  const overlay = document.createElement("div");
  overlay.className = "card-modal-overlay stacked";
  overlay.id = "begriff-modal";
  overlay.innerHTML = `
    <div class="card-modal">
      <button class="card-modal-close" data-zu aria-label="${esc(tr("Schließen"))}">✕</button>
      <div class="card modal-inner open" role="dialog" aria-modal="true">
        <h3 style="margin:0 0 6px">${esc(tr("Gelernte Begriffe"))}</h3>
        <p class="search-hint">${esc(tr("Eigene Zeilen haben Vorrang vor der KI und gelten auch ohne sie."))}</p>
        <label for="begriff-neu">${esc(tr("Gesucht wird nach …"))}</label>
        <input id="begriff-neu" autocapitalize="none" spellcheck="false" maxlength="60">
        <label for="begriffe-neu">${esc(tr("Finden soll er … (mit Komma trennen)"))}</label>
        <input id="begriffe-neu" autocapitalize="none" spellcheck="false" maxlength="300">
        <div class="detail-row">
          <button id="btn-add-begriff" class="mini-btn add">${esc(tr("Eintragen"))}</button>
        </div>
        <p id="begriff-status" class="search-hint" hidden></p>
        <hr>
        <label for="begriff-suche">${esc(tr("In der Liste suchen"))}</label>
        <input id="begriff-suche" autocapitalize="none" spellcheck="false"
               placeholder="${esc(tr("deutsch oder englisch"))}">
        <div id="begriff-liste" class="results"></div>
        <div class="detail-row">
          <button id="btn-begriff-mehr" class="mini-btn" hidden>${esc(tr("Mehr laden"))}</button>
        </div>
      </div>
    </div>`;
  document.body.appendChild(alsEigenMerken(overlay));
  const zu = () => { overlay.remove(); begriffeBilanz(); };
  overlay.querySelectorAll("[data-zu]").forEach((b) =>
    b.addEventListener("click", zu));
  overlay.addEventListener("click", (ev) => { if (ev.target === overlay) zu(); });
  $("btn-add-begriff").addEventListener("click", begriffEintragen);
  $("begriffe-neu").addEventListener("keydown",
    (e) => { if (e.key === "Enter") begriffEintragen(); });
  // Bei jedem Tastendruck zu suchen hieße eine Abfrage je Buchstabe; eine
  // Viertelsekunde Ruhe genügt und ist beim Tippen nicht zu merken.
  let takt = null;
  $("begriff-suche").addEventListener("input", () => {
    clearTimeout(takt);
    takt = setTimeout(() => {
      begriffStand = { q: $("begriff-suche").value.trim(), offset: 0 };
      begriffeLaden();
    }, 250);
  });
  $("btn-begriff-mehr").addEventListener("click", () => {
    begriffStand.offset += 25;
    begriffeLaden(true);
  });
  $("begriff-liste").addEventListener("click", (e) => {
    const b = e.target.closest("[data-begriff-weg]");
    if (b) begriffLoeschen(b.dataset.begriffWeg);
  });
  begriffStand = { q: "", offset: 0 };
  begriffeLaden();
}

async function begriffeLaden(anhaengen = false) {
  const box = $("begriff-liste");
  if (!box) return;
  const seq = ++begriffSeq;
  let d;
  try {
    d = await api("/settings/begriffe?limit=25"
      + "&offset=" + begriffStand.offset
      + "&q=" + encodeURIComponent(begriffStand.q));
  } catch (e) { if (seq === begriffSeq) box.innerHTML = ""; return; }
  if (seq !== begriffSeq) return;      // eine neuere Abfrage läuft schon
  const liste = (d && d.begriffe) || [];
  if (!anhaengen) box.innerHTML = "";
  if (!liste.length && !anhaengen) {
    box.innerHTML = `<p class="empty">${esc(begriffStand.q
      ? tr("Nichts gefunden.") : tr("Noch nichts gelernt."))}</p>`;
  }
  // Herkunft sichtbar machen: Eine eigene Zeile ist eine Entscheidung, eine
  // vom Modell nur eine Vermutung – und die will man anders behandeln.
  box.insertAdjacentHTML("beforeend", liste.map((b) => `
    <div class="row-item">
      <div class="row-main">
        <strong>${esc(b.begriff)}</strong>
        <div class="sub">${esc((b.begriffe || []).join(", "))}</div>
      </div>
      <div class="row-actions">
        <span class="tag">${b.quelle === "hand" ? esc(tr("eigene"))
                                                : esc(tr("von der KI"))}</span>
        <button class="mini-btn" data-begriff-weg="${esc(b.begriff)}"
          >${esc(tr("Löschen"))}</button>
      </div>
    </div>`).join(""));
  const mehr = $("btn-begriff-mehr");
  if (mehr) mehr.hidden = !d.mehr;
  const st = $("begriff-status");
  if (st && begriffStand.q) {
    st.textContent = tr("{n} Treffer", { n: d.gefunden });
    st.hidden = false;
  }
}

async function begriffEintragen() {
  const out = $("begriff-status");
  try {
    await api("/settings/begriffe", { method: "POST", body: {
      begriff: $("begriff-neu").value.trim(),
      begriffe: $("begriffe-neu").value.trim(),
    }});
    $("begriff-neu").value = "";
    $("begriffe-neu").value = "";
    out.textContent = tr("Eingetragen ✔");
    out.hidden = false;
    begriffStand.offset = 0;
    begriffeLaden();
  } catch (e) {
    out.textContent = e.message;
    out.hidden = false;
  }
}

async function begriffLoeschen(begriff) {
  try {
    await api("/settings/begriffe/" + encodeURIComponent(begriff),
              { method: "DELETE" });
    begriffStand.offset = 0;
    begriffeLaden();
  } catch (e) { toast(e.message); }
}

/* ------------------------------------------------- Katalog-Abzug

   Gesteuert wird hier nichts mehr. Bis 2.40.0 klapperte jede Instanz
   BrickLink selbst ab und liess ein eigenes Sehmodell die Bilder
   beschreiben – viermal dieselbe Arbeit fuer dasselbe Ergebnis. Seit
   2.41.0 erzeugt der Hub den Abzug, diese Instanz holt ihn nur.
   Uebrig bleibt eine Zeile, die sagt, ob das ankommt. */

/* BrickLinks eigene Katalogdatei einlesen. Der veröffentlichte Index
   enthält bewusst keine Namen – die sind BrickLinks Inhalt, und dessen
   Weitergabe an Dritte untersagen deren Nutzungsbedingungen. Jeder lädt
   deshalb seine eigene Datei; weitergegeben wird nichts. */
async function katalogDateiWaehlen() {
  $("katalog-datei").click();
}

async function katalogDateiLesen(ev) {
  const datei = ev.target.files && ev.target.files[0];
  if (!datei) return;
  const out = $("katalog-datei-stand");
  out.textContent = tr("Wird eingelesen …");
  try {
    const antwort = await fetch("/api/katalog/datei", {
      method: "POST",
      headers: { authorization: "Bearer " + state.token,
                 "content-type": "application/octet-stream" },
      body: datei,
    });
    const d = await antwort.json().catch(() => ({}));
    if (!antwort.ok) throw new Error(d.detail || "Fehler " + antwort.status);
    /* Figuren und Sets getrennt: Wer die Set-Datei einliest, hatte hier
       sonst „40.878 Figuren" stehen – bei einem Figurenkatalog von gut
       19.000. Die Zahl stimmte, die Beschriftung nicht. */
    out.textContent = tr("{n} neu, {b} berichtigt · {f} Figuren und {s} Sets "
      + "im Abzug", { n: d.neu, b: d.berichtigt,
                      f: d.figuren ?? d.gesamt, s: d.sets ?? 0 })
      + (d.uebersprungen
        ? " " + tr("({u} andere Artikel übersprungen)", { u: d.uebersprungen })
        : "");
    // Auch als Meldung: Sind danach alle Namen da, blendet `katalogStand`
    // den Block samt dieser Zeile aus.
    toast(out.textContent);
    katalogStand();
    // Die Suche kann jetzt auch ohne Rebrickable etwas – das Kennzeichen
    // kommt vom Server und muss neu geholt werden.
    try {
      const c = await api("/config");
      state.catalogSearch = c.catalog_search;
    } catch (e) { /* nicht schlimm */ }
  } catch (e) {
    out.textContent = e.message;
  } finally {
    ev.target.value = "";        // dieselbe Datei erneut wählbar lassen
  }
}

async function katalogStand() {
  const feld = $("katalog-stand");
  if (!feld) return;
  let d;
  try { d = await api("/katalog/stand"); }
  catch (e) { feld.textContent = ""; return; }
  const schalter = $("katalog-aktiv");
  if (schalter) schalter.checked = !!d.aktiv;
  katalogWegeZeigen(d);
  if (!d.aktiv) {
    feld.textContent = d.figuren
      ? tr("Abgeschaltet · {n} Figuren liegen weiterhin bereit",
           { n: d.figuren })
      : tr("Abgeschaltet.");
    return;
  }
  const teile = [];
  teile.push(d.geholt_at
    ? tr("{n} Figuren ({b} beschrieben) und {s} Sets · zuletzt geholt am {d}",
        { n: d.figuren, b: d.beschrieben, s: d.sets ?? 0,
          d: new Date(d.geholt_at * 1000).toLocaleDateString() })
    : tr("{n} Figuren · noch nichts geholt", { n: d.figuren }));
  // Geholt wird nur, was sich geändert hat – nachgesehen aber bei jedem
  // Öffnen der App. Ohne diese Zeile sähe ein unveränderter Abzug nach
  // Stillstand aus.
  if (d.geprueft_at && d.geprueft_at > d.geholt_at) {
    teile.push(tr("Zuletzt nachgesehen: {d}.", { d: new Date(
      d.geprueft_at * 1000).toLocaleString([], { dateStyle: "short",
      timeStyle: "short" }) }));
  }
  if (d.namen_fehler) teile.push(tr("Abgebrochen: {f}", { f: d.namen_fehler }));
  feld.textContent = teile.join(" ");
}


/* Die BrickLink-Wege der Katalogkarte nur, wenn sie etwas nachzuholen haben.

   Bis 3.9.10 standen „Katalogdatei einlesen“ und „Kategorien holen“ für
   alle da, auch ohne Zugang und mit längst vollständigem Katalog. Die
   Datei bringt nur noch Figurennamen, die Kategorien nur das Thema von
   Sets aus BrickLinks Sets.xml – alles andere liefert der Katalog selbst. */
function katalogWegeZeigen(d) {
  // Was ohne BrickLink mitkommt, mit Zahl: So sieht man, ob die Dateien
  // neben dem Abzug angekommen sind, und nicht erst an einem leeren
  // Steckbrief. Was (noch) fehlt, bleibt ungenannt.
  const mit = $("katalog-mitgeliefert");
  if (mit) {
    const liste = [
      d.figurteile && tr("{n} Teilelisten", { n: d.figurteile }),
      d.setdaten && tr("{n} Set-Steckbriefe", { n: d.setdaten }),
      d.setnamen && tr("{n} deutsche Setnamen", { n: d.setnamen }),
    ].filter(Boolean);
    mit.hidden = !d.aktiv || !liste.length;
    mit.textContent = tr("Mitgeliefert: {liste}.", { liste: liste.join(", ") });
  }
  const namen = $("katalog-namen-block");
  if (namen) {
    namen.hidden = !d.aktiv || !d.ohne_namen;
    $("katalog-namen-satz").textContent = tr("{n} Figuren haben noch keinen "
      + "Namen. Die dürfen wir nicht mitliefern, das verbieten BrickLinks "
      + "Bedingungen. Gefunden werden die Figuren trotzdem.",
      { n: d.ohne_namen });
    $("katalog-namen-weg").textContent = d.hat_bricklink
      ? tr("Dein BrickLink-Zugang holt sie nach und nach. Sofort geht es mit "
        + "BrickLinks Katalogdatei (My Account → Downloads → Catalog Items, "
        + "Minifigures, XML).")
      : tr("Mit eigenem BrickLink-Zugang (unter Preise) holt Nupplo sie nach "
        + "und nach. Ohne Zugang geht es mit BrickLinks Katalogdatei: My "
        + "Account → Downloads → Catalog Items, Minifigures, XML.");
  }
  const kat = $("katalog-kategorien-block");
  if (kat) kat.hidden = !d.hat_bricklink || !d.sets_ohne_thema;
}

/* Welcher Name gilt – die Liste oder das Textfeld? */
function ollamaModell() {
  const wahl = $("ollama-model");
  if (wahl.hidden || wahl.value === "__frei__") {
    return $("ollama-model-frei").value.trim();
  }
  return wahl.value;
}

async function saveOllama() {
  const out = $("ollama-status");
  try {
    const r = await api("/settings/ollama", { method: "POST", body: {
      url: $("ollama-url").value.trim(),
      model: ollamaModell(),
    }});
    state.kiSuche = !!r.enabled;
    out.textContent = r.enabled
      ? tr("Gespeichert – die KI-Suche ist aktiv ✔")
      : tr("Gespeichert – die KI-Suche ist aus.");
    out.hidden = false;
  } catch (e) {
    out.textContent = e.message;
    out.hidden = false;
  }
}

async function testOllama() {
  const out = $("ollama-status");
  out.textContent = tr("Teste Verbindung …");
  out.hidden = false;
  try {
    const r = await api("/settings/ollama/test", { method: "POST" });
    out.textContent = (r.ok ? "✅ " : "❌ ") + r.info;
  } catch (e) {
    out.textContent = e.message;
  }
}

/* Aus dem manuellen Formular direkt auf eine Einkaufsliste legen – auch für
   eigene Figuren, die es in keinem Katalog gibt. */
function updateManualListBtn() {
  const b = $("btn-manual-list");
  if (b) b.hidden = !(state.user && state.user.is_dealer);
}

async function pickListForManual() {
  const err = $("manual-error");
  err.hidden = true;
  if (!$("m-name").value.trim()) {
    err.textContent = tr("Bitte mindestens einen Namen angeben.");
    err.hidden = false;
    return;
  }
  const box = $("manual-list-pick");
  if (!box.hidden) { box.hidden = true; return; }   // zweiter Klick schließt
  let lists = [];
  try {
    lists = (await api("/lists")).lists || [];
  } catch (e) { toast(e.message); return; }

  // Wie auf der Trefferkarte: die Listen als ruhige Knöpfe (vorher je Liste
  // ein grüner), unten „＋ Neue Liste" und ein rotes ✕.
  box.hidden = false;
  box.innerHTML = `<span class="liste-titel">${esc(tr("Auf welche Liste?"))}</span>`
    + `<div class="liste-wahl">${lists.map((l) =>
        `<button class="mini-btn" data-ml="${l.id}">${esc(l.name)}</button>`).join("")}</div>`
    + `<div class="liste-aktion">
        <button class="mini-btn" data-ml-new>${esc(tr("＋ Neue Liste"))}</button>
        <button class="mini-btn zust-abbruch" data-ml-cancel
          title="${esc(tr("Abbrechen"))}" aria-label="${esc(tr("Abbrechen"))}">✕</button>
      </div>`;

  box.querySelectorAll("[data-ml]").forEach((btn) => {
    btn.addEventListener("click", () => addManualToList(Number(btn.dataset.ml)));
  });
  box.querySelector("[data-ml-cancel]").addEventListener("click", () => {
    box.hidden = true;
  });
  box.querySelector("[data-ml-new]").addEventListener("click", async () => {
    const today = new Date().toLocaleDateString(dateLocale(),
      { day: "2-digit", month: "2-digit" });
    const d = await appDialog({
      titel: tr("Neue Liste"),
      felder: [{ name: "name", label: tr("Name der neuen Liste"),
                 wert: tr("Flohmarkt {datum}", { datum: today }), pflicht: true, max: 80 }],
      ok: tr("Anlegen"),
    });
    const name = d && d.name;
    if (name == null || !name.trim()) return;
    try {
      const res = await api("/lists", { method: "POST",
        body: { name: name.trim() } });
      addManualToList(res.id);
    } catch (e) { toast(e.message); }
  });
}

async function addManualToList(listId) {
  const err = $("manual-error");
  err.hidden = true;
  const name = $("m-name").value.trim();
  // Vorher ging ein leerer Name an den Server und kam als rohe 422 zurück.
  if (!name) {
    err.textContent = tr("Bitte einen Namen eingeben");
    err.hidden = false;
    return;
  }
  const type = $("m-type").value;
  const { itemId, imgUrl, blUrl, year } = manualIdentity(type);
  try {
    const res = await api(`/lists/${listId}/items`, { method: "POST", body: {
      item_id: itemId, item_type: type, name, img_url: imgUrl,
      bricklink_url: blUrl, year,
      qty: Math.max(1, Number($("m-qty").value) || 1),
      condition: $("m-cond").value,
      // Der Einkaufspreis gehört mit auf die Liste – bisher wurde das Feld
      // still geleert und der Preis war weg (Gesamttest 26.09.2026).
      paid_price: betragLesen($("m-paid").value),
    }});
    toast(res.merged
      ? tr("Schon auf der Liste – Anzahl erhöht (jetzt {n}×)", { n: res.qty })
      : "Auf die Liste gesetzt 🛒");
    $("manual-list-pick").hidden = true;
    entwurfLoeschen();
    $("m-name").value = ""; $("m-id").value = "";
    $("m-qty").value = "1"; $("m-notes").value = ""; $("m-paid").value = "";
    $("m-suggestions").innerHTML = "";
    manualSelection = null;
    resetCustomImage();
    if ($("m-custom").checked) suggestCustomId();
    $("manual-form").hidden = true;
  } catch (e) {
    err.textContent = e.message;
    err.hidden = false;
  }
}

async function addManualWanted() {
  const err = $("manual-error");
  err.hidden = true;
  const name = $("m-name").value.trim();
  if (!name) {
    err.textContent = tr("Bitte mindestens einen Namen angeben.");
    err.hidden = false;
    return;
  }
  const type = $("m-type").value;
  const { itemId, imgUrl, blUrl, year } = manualIdentity(type);
  try {
    const res = await api("/wanted", { method: "POST", body: {
      item_id: itemId, item_type: type, name, img_url: imgUrl,
      bricklink_url: blUrl, year, notes: $("m-notes").value,
    }});
    if (res.exists) toast("Steht schon auf der Wunschliste ⭐");
    else if (res.owned > 0) toast(tr("Gemerkt ⭐ (hast du schon {n}×)", { n: res.owned }));
    else toast("Auf die Wunschliste gesetzt ⭐");
    entwurfLoeschen();
    $("m-name").value = ""; $("m-id").value = "";
    $("m-qty").value = "1"; $("m-notes").value = ""; $("m-paid").value = "";
    $("m-suggestions").innerHTML = "";
    manualSelection = null;
    resetCustomImage();
    if ($("m-custom").checked) suggestCustomId();   // nächste Nummer bereit
    $("manual-form").hidden = true;
  } catch (e) {
    err.textContent = e.message;
    err.hidden = false;
  }
}

async function changeOwnUsername() {
  const err = $("own-name-error");
  err.hidden = true;
  const name = $("own-name").value.trim();
  if (name.length < 2) {
    err.textContent = tr("Bitte mindestens 2 Zeichen.");
    err.hidden = false;
    return;
  }
  try {
    const res = await api("/me/username", { method: "POST",
      body: { username: name } });
    state.token = res.token;
    state.user = { username: res.username, is_admin: res.is_admin,
      is_dealer: state.user && state.user.is_dealer };
    localStorage.setItem("bf_token", res.token);
    localStorage.setItem("bf_user", JSON.stringify(state.user));
    $("whoami").textContent = res.username;
    setzeGruss();
    $("settings-user").textContent = res.username;
    toast(tr("Benutzername geändert: {name} ✔", { name: res.username }));
    loadSettings();
  } catch (e) {
    err.textContent = e.message;
    err.hidden = false;
  }
}

/* ---------------------------------------------------------------- Einkaufslisten */
async function loadLists() {
  const dealer = state.user && state.user.is_dealer;
  $("lists-admin").hidden = !dealer;
  if (!dealer) $("duplicates-box").hidden = true;
  try {
    const data = await api("/lists" + (state.showArchive ? "?archived=1" : ""));
    renderLists(data.lists || []);
  } catch (e) { toast(e.message); }
}

/* Eine eingeklappte Liste baut ihre Zeilen gar nicht erst auf.

   Sie stand zwar auf `display: none`, ihre Zeilen waren aber trotzdem im
   Dokument – bei 310 Artikeln rund 3600 Elemente, die niemand sieht. Zum
   Aufklappen wird die Ansicht neu gezeichnet; das kostet nichts, weil es
   um eine Handvoll Karten geht, und erspart den Umbau der 300 Zeilen
   Verdrahtung, die auf die fertigen Zeilen zugreifen. */
function listeOffen(lid) {
  return localStorage.getItem("bf_listcard_" + lid) === "open";
}

function renderLists(lists) {
  const dealer = state.user && state.user.is_dealer;
  const box = $(state.showArchive ? "archive-container" : "lists-container");
  const leer = $(state.showArchive ? "archive-empty" : "lists-empty");
  leer.hidden = lists.length > 0;
  box.innerHTML = lists.map((l) => `
    <div class="card list-card${state.showArchive ? " list-card-archiv" : ""}" data-lid="${l.id}">
      <div class="card-head">
        <div class="card-title">
          <strong>${state.showArchive ? "📦 " : (l.art === "verkauf" ? "💰 " : "🛒 ")}<span data-l-name>${esc(l.name)}</span>${dealer && !state.showArchive ? ` <button class="set-link rename-btn" data-l-rename title="${esc(tr("Liste bearbeiten"))}">✏️</button>` : ""}</strong>
          <div class="sub">${l.art === "verkauf" ? `<span class="listen-art">${esc(tr("Verkaufsliste"))}</span> · ` : ""}${esc(tr("{n} Artikel · {offen} offen · Marktwert ca. {wert} (je Zustand)",
            { n: l.stats.count, offen: l.stats.open, wert: fmtEur(l.stats.est) }))}${
            l.stats.paid_sum > 0 ? esc(l.art === "verkauf"
              ? tr(" · Erlös {sum}", { sum: fmtEur(l.stats.paid_sum) })
              : tr(" · Einkauf {sum}", { sum: fmtEur(l.stats.paid_sum) })) : ""}</div>
        </div>
      </div>
      <div class="set-figs">
        ${listeOffen(l.id) ? l.items.map((it) => listItemRow(it, dealer, l.art === "verkauf")).join("") : ""}
        ${!l.items.length ? `<div class="price-note">Noch leer – beim Scannen oder Suchen auf 🛒 tippen.</div>` : ""}
      </div>
      ${dealer ? `<div class="liste-fuss">
        ${!state.showArchive && l.stats.open > 0 ? `<button class="mini-btn add" data-l-offer>${esc(l.art === "verkauf" ? tr("💰 Gesamtpreis") : tr("💰 Gesamtangebot"))}</button>` : ""}
        ${l.items.length ? `<button class="mini-btn" data-l-pdf>${esc(tr("📄 PDF"))}</button>` : ""}
        ${l.art === "verkauf" && !state.showArchive && state.hubConnected && l.stats.open > 0
          ? `<button class="mini-btn" data-l-netz="${l.items.some((i) => i.im_netz && !i.done) ? "aus" : "an"}">${esc(
            l.items.some((i) => i.im_netz && !i.done) ? tr("🤝 Aus dem Netz nehmen") : tr("🤝 Im Netz anbieten"))}</button>` : ""}
        ${state.showArchive
          ? `<button class="mini-btn" data-l-restore>${esc(tr("↩︎ Reaktivieren"))}</button>`
          : `<button class="mini-btn" data-l-archive>${esc(tr("📦 Archivieren"))}</button>`}
        <button class="mini-btn zust-abbruch loesch" data-l-del
          title="${esc(tr("Liste löschen"))}" aria-label="${esc(tr("Liste löschen"))}">🗑</button>
      </div>` : ""}
    </div>`).join("");

  box.querySelectorAll(".list-card").forEach((card) => {
    const lid = Number(card.dataset.lid);
    const storeKey = "bf_listcard_" + lid;
    if (!listeOffen(lid)) card.classList.add("collapsed");
    card.querySelector(".card-head").addEventListener("click", (ev) => {
      if (ev.target.closest("[data-l-rename]")) return;
      // Erst merken, dann neu zeichnen: Die Zeilen entstehen (und
      // verschwinden) beim Zeichnen, nicht beim Umschalten der Klasse.
      localStorage.setItem(storeKey,
        card.classList.contains("collapsed") ? "open" : "closed");
      renderLists(lists);
    });
    const renameBtn = card.querySelector("[data-l-rename]");
    if (renameBtn) {
      // **Name und Art an einer Stelle.** Eine Verkaufsliste tut beim
      // Abhaken das Gegenteil einer Einkaufsliste: Die Stücke gehen aus der
      // Sammlung heraus statt hinein.
      renameBtn.addEventListener("click", async (ev) => {
        ev.stopPropagation();
        const l = lists.find((x) => x.id === lid);
        const d = await appDialog({
          titel: tr("Liste bearbeiten"),
          text: tr("Einkaufsliste: Abhaken legt die Artikel in die Sammlung.")
            + "\n" + tr("Verkaufsliste: Abhaken nimmt sie aus der Sammlung heraus."),
          felder: [
            { name: "name", label: tr("Name"), wert: l.name, pflicht: true, max: 120 },
            { name: "art", label: tr("Art der Liste"), typ: "auswahl",
              wert: l.art === "verkauf" ? "verkauf" : "einkauf",
              optionen: [
                { wert: "einkauf", label: tr("🛒 Einkaufsliste") },
                { wert: "verkauf", label: tr("💰 Verkaufsliste") }] }],
          ok: tr("Speichern"),
        });
        if (!d) return;
        try {
          await api(`/lists/${lid}/rename`, { method: "POST",
            body: { name: d.name, art: d.art } });
          toast(d.art !== l.art && d.art === "verkauf"
            ? tr("»{name}« ist jetzt eine Verkaufsliste 💰", { name: d.name })
            : tr("Liste heißt jetzt »{name}« ✔", { name: d.name }));
          loadLists();
        } catch (e) { toast(e.message); }
      });
    }
    const list = lists.find((l) => l.id === lid);
    const lPdf = card.querySelector("[data-l-pdf]");
    if (lPdf) lPdf.addEventListener("click", () => listePdf(list));
    const lNetz = card.querySelector("[data-l-netz]");
    if (lNetz) lNetz.addEventListener("click", () => listeImNetz(list, lNetz.dataset.lNetz === "an"));
    const lOffer = card.querySelector("[data-l-offer]");
    if (lOffer) lOffer.addEventListener("click", () => {
      if (card.querySelector("[data-offer-row]")) return;
      // Die Knöpfe stehen seit 2.88.37 in der Fußzeile `.liste-fuss`; die
      // Suche nach `.card-actions` fand nichts mehr, und der Klick brach
      // ohne Meldung ab.
      const actions = lOffer.closest(".liste-fuss");
      actions.hidden = true;
      const openValue = list.items.filter((i) => !i.done)
        .reduce((s, i) => s + (((i.condition === "new"
          ? (i.price_new || i.price_used)
          : (i.price_used || i.price_new)) || 0) * i.qty), 0);
      // Beim Einkauf schlägt der Angebots-Anteil vor (was man bietet); beim
      // Verkauf der volle Marktwert – 60 % wären dort ein Käuferpreis.
      const verkauf = list.art === "verkauf";
      const pct = verkauf ? 1 : (state.offerPercent || 60) / 100;
      const suggestion = Math.round(openValue * pct * 100) / 100;
      const row = document.createElement("div");
      row.className = "card-actions btn-grid";
      row.setAttribute("data-offer-row", "");
      row.innerHTML = `
        <span class="buy-label">${esc(verkauf
          ? tr("Gesamterlös für alle offenen Artikel – wird anteilig nach Marktwert verteilt.")
          : tr("Gesamtpreis für alle offenen Artikel – wird anteilig nach Marktwert verteilt."))}<br>
          ${esc(tr("Ø-Marktwert gesamt: {wert}", { wert: fmtEur(openValue) }))}</span>
        <span class="paid-row buy-paid">
          <span class="paid-label">${esc(tr("Gesamt"))}</span>
          <input data-offer-total class="paid-input" inputmode="decimal" placeholder="0,00">
          <span class="paid-suffix" data-cur>${esc(curSymbol())}</span>
          ${suggestion > 0 ? `<button class="set-link offer-suggest" data-offer-suggest>${esc(tr("Vorschlag: {wert}", { wert: fmtEur(suggestion) }))}</button>` : ""}
        </span>
        <button class="mini-btn add" data-offer-go>${esc(tr("Verteilen"))}</button>
        <button class="mini-btn" data-offer-cancel>${esc(tr("Abbrechen"))}</button>`;
      actions.after(row);
      row.querySelector("[data-offer-cancel]").addEventListener("click",
        () => { row.remove(); actions.hidden = false; });
      const sugBtn = row.querySelector("[data-offer-suggest]");
      if (sugBtn) sugBtn.addEventListener("click", () => {
        row.querySelector("[data-offer-total]").value = fmtPaidInput(suggestion);
      });
      row.querySelector("[data-offer-go]").addEventListener("click",
        async (ev) => {
          const total = betragLesen(row.querySelector("[data-offer-total]").value);
          if (total == null) {
            toast("Bitte einen gültigen Gesamtpreis eingeben");
            return;
          }
          // Vor dem `await` festhalten – danach ist `currentTarget` null.
          const knopf = ev.currentTarget;
          knopf.disabled = true;
          try {
            const res = await api(`/lists/${lid}/offer`, { method: "POST",
              body: { total } });
            toast(tr("{sum} anteilig auf {n} Artikel verteilt ✔",
      { sum: fmtEur(total), n: res.count }));
            loadLists();
          } catch (e) {
            toast(e.message);
            knopf.disabled = false;
          }
        });
    });

    const lArch = card.querySelector("[data-l-archive]");
    if (lArch) lArch.addEventListener("click", async () => {
      try {
        await api(`/lists/${lid}/archive`, { method: "POST",
          body: { archived: true } });
        toast("Liste archiviert 📦");
        loadLists();
        updateListsTab();
      } catch (e) { toast(e.message); }
    });
    const lRest = card.querySelector("[data-l-restore]");
    if (lRest) lRest.addEventListener("click", async () => {
      try {
        await api(`/lists/${lid}/archive`, { method: "POST",
          body: { archived: false } });
        toast("Liste reaktiviert ✔");
        loadLists();
        updateListsTab();
      } catch (e) { toast(e.message); }
    });
    const lDel = card.querySelector("[data-l-del]");
    if (lDel) lDel.addEventListener("click", async () => {
      if (!(await frage(tr("Liste „{name}“ mitsamt Artikeln löschen?",
        { name: list.name }), { gefahr: true }))) return;
      try {
        await api("/lists/" + lid, { method: "DELETE" });
        loadLists();
        updateListsTab();
      } catch (e) { toast(e.message); }
    });

    card.querySelectorAll("[data-ic]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (btn.classList.contains("sel")) return;
        try {
          await api(`/lists/items/${btn.dataset.icid}`, { method: "PATCH",
            body: { condition: btn.dataset.ic } });
          loadLists();
        } catch (e) { toast(e.message); }
      });
    });

    card.querySelectorAll("[data-ip-save]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const iid = btn.dataset.ipSave;
        // Leer heißt „kein Einkaufspreis“ (dann gilt der BrickLink-Ø, wie
        // der Tooltip sagt) – bisher lehnte der Knopf das als ungültig ab.
        const raw = card.querySelector(`[data-ip="${iid}"]`).value.trim();
        const paid = raw === "" ? null : betragLesen(raw);
        if (raw !== "" && paid == null) {
          toast("Bitte einen gültigen Betrag eingeben");
          return;
        }
        btn.disabled = true;
        try {
          await api(`/lists/items/${iid}`, { method: "PATCH",
            body: { paid_price: paid } });
          toast("Einkaufspreis gespeichert ✔");
          loadLists();
        } catch (e) {
          toast(e.message);
          btn.disabled = false;
        }
      });
    });

    card.querySelectorAll("[data-i-recv]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const iid = Number(btn.dataset.iRecv);
        if (list.art === "verkauf") { await verkaufVerbuchen(list, iid, btn); return; }
        const listItem = list.items.find((x) => x.id === iid);
        const row = btn.closest(".fig-row");
        if (row.querySelector("[data-recv-row]")) return;
        const actions = row.querySelector(".fig-actions");
        const dealer2 = state.user && state.user.is_dealer;
        // Zustand steht am Listeneintrag schon fest – nicht erneut abfragen.
        const cond = listItem && listItem.condition === "new" ? "new" : "used";
        const condLabel = cond === "new" ? tr("Neu") : tr("Gebraucht");

        const send = async (mode, paid, owned = 0) => {
          const res = await api(`/lists/items/${iid}/receive`,
            { method: "POST", body: { condition: cond,
              paid_price: paid, mode } });
          if (res.need_mode) return res;
          const name = (listItem && listItem.name) || "";
          toast(res.list_archived
            ? "In die Sammlung ✔ – Liste abgearbeitet, ab ins Archiv 🎉"
            : (mode === "replace" ? "Eintrag überschrieben ✔"
               : (res.merged
                  ? tr("„{name}“: Anzahl erhöht ✔", { name })
                  : tr("„{name}“ ist in der Sammlung ✔", { name }))));
          // **Die Bestätigung steht dort, wo man hinschaut.** Vorher
          // verschwand die Zeile sofort, und die Meldung erschien unten am
          // Rand – wer auf den Artikel sah, bekam keine Rückmeldung. Jetzt
          // wird die Zeile kurz grün markiert und trägt das Schild, das
          // auch die Wunschliste für „schon in der Sammlung" zeigt; erst
          // danach räumt die Liste auf.
          const menge = (listItem && listItem.qty) || 1;
          const schild = document.createElement("div");
          schild.className = "liste-angekommen";
          schild.innerHTML = `<span class="badge badge-owned">${esc(owned
            ? tr("✔ In der Sammlung · jetzt {n}×",
                 { n: mode === "replace" ? menge : owned + menge })
            : tr("✔ In der Sammlung · {zustand}", { zustand: condLabel }))}</span>`;
          row.querySelectorAll("[data-recv-row]").forEach((x) => x.remove());
          actions.hidden = true;
          actions.after(schild);
          row.classList.add("angekommen");
          const gezeigt = Date.now();
          if (listItem) {
            await askSetFigures(listItem, cond);
          }
          const rest = ANGEKOMMEN_MS - (Date.now() - gezeigt);
          if (rest > 0) await new Promise((r) => setTimeout(r, rest));
          loadLists();
          updateListsTab();
          return res;
        };

        // Rückfrage, falls der Artikel in diesem Zustand schon vorhanden ist
        const askMode = (owned, paid) => {
          actions.hidden = true;
          const mc = document.createElement("div");
          mc.className = "fig-actions";
          mc.setAttribute("data-recv-row", "");
          mc.style.flexWrap = "wrap";
          mc.innerHTML = `
            <span class="liste-titel" style="flex-basis:100%">${esc(tr("Schon {n}× in der Sammlung:", { n: owned }))}</span>
            <button class="mini-btn add" data-rm="add">${esc(tr("＋ Zusätzlich"))}</button>
            <button class="mini-btn" data-rm="replace">${esc(tr("Überschreiben"))}</button>
            <button class="mini-btn zust-abbruch" data-rm-cancel
              title="${esc(tr("Abbrechen"))}" aria-label="${esc(tr("Abbrechen"))}">✕</button>`;
          actions.after(mc);
          mc.querySelector("[data-rm-cancel]").addEventListener(
            "click", () => { mc.remove(); actions.hidden = false; });
          mc.querySelectorAll("[data-rm]").forEach((mb) => {
            mb.addEventListener("click", async () => {
              mb.disabled = true;
              try {
                await send(mb.dataset.rm, paid, owned);
              } catch (e2) {
                toast(e2.message);
                mb.disabled = false;
              }
            });
          });
        };

        const doReceive = async (paid) => {
          btn.disabled = true;
          try {
            const res = await send(null, paid);
            if (res.need_mode) askMode(res.owned, paid);
          } catch (e) {
            toast(e.message);
            btn.disabled = false;
            actions.hidden = false;
          }
        };

        // **Kein zweiter Schritt mehr.** Für Profis öffnete der Knopf hier
        // eine eigene Zeile mit „Preis [..] € – leer = BrickLink-Ø" und
        // „✔ Gebraucht übernehmen" – dabei stehen Einkaufspreis und Zustand
        // direkt darüber in derselben Karte (Rückmeldung am 24.09.2026:
        // „warum doppelt?"). Genommen wird jetzt, was dort steht – auch ein Preis,
        // der noch nicht mit ✓ gespeichert ist, denn den sieht man ja.
        // Leer heißt wie bisher: BrickLink-Durchschnitt.
        let paid = null;
        const feld = dealer2 ? row.querySelector("[data-ip]") : null;
        if (feld && feld.value.trim() !== "") {
          paid = Number(feld.value.trim().replace(",", "."));
          if (!isFinite(paid) || paid < 0) {
            toast("Bitte einen gültigen Preis eingeben");
            return;
          }
        }
        doReceive(paid);
      });
    });
    card.querySelectorAll("[data-i-undo]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          const r = await api(`/lists/items/${btn.dataset.iUndo}/undo`,
            { method: "POST" });
          toast(r && r.reverted
            ? tr("Rückgängig – wieder aus der Sammlung genommen")
            : tr("Rückgängig – Sammlung ggf. manuell anpassen"));
          showListsTab("shop");
        } catch (e) { toast(e.message); }
      });
    });
    card.querySelectorAll("[data-i-del]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          await api("/lists/items/" + btn.dataset.iDel,
            { method: "DELETE" });
          loadLists();
        } catch (e) { toast(e.message); }
      });
    });
  });
  angeboteEintragen(box);
}

/* Unter jedem offenen Posten einer Verkaufsliste: Was davon liegt in der
   Sammlung? Grün, wenn der Zustand des Postens da ist, blau, wenn nur der
   andere, rot, wenn gar nichts (Sven 01.12.2026, wie in der iOS-App). */
function bestandZeile(it) {
  const b = it.bestand || {};
  const hier = it.condition === "new" ? "new" : "used";
  const dort = hier === "new" ? "used" : "new";
  const zust = (z) => (z === "new" ? tr("neu") : tr("gebraucht"));
  if (b[hier] > 0) {
    return `<div class="sub bestand bestand-da">${esc(tr("In der Sammlung: {n}× {zustand}",
      { n: b[hier], zustand: zust(hier) }))}</div>`;
  }
  if (b[dort] > 0) {
    return `<div class="sub bestand bestand-anders">${esc(tr("In der Sammlung: {n}× {zustand}",
      { n: b[dort], zustand: zust(dort) }))}</div>`;
  }
  return `<div class="sub bestand bestand-fehlt">${esc(tr("Nicht in der Sammlung"))}</div>`;
}

function listItemRow(it, dealer, verkauf = false) {
  const condPrice = it.condition === "new"
    ? (it.price_new || it.price_used) : (it.price_used || it.price_new);
  const prices = condPrice
    ? `${it.condition === "new" ? tr("Ø neu") : tr("Ø gebr.")} `
      + fmtEur(condPrice) : "";
  const doneInfo = it.done
    ? `<div class="sub done-note">${esc(it.recv_mode === "netz" ? tr("✔ über das Tausch-Netzwerk verkauft")
      : (verkauf ? tr("✔ verkauft") : tr("✔ in Sammlung")))}${it.done_by_name ? " " + esc(tr("von {wer}", { wer: it.done_by_name })) : ""}${it.done_at ? " " + esc(tr("am {datum}", { datum: new Date(it.done_at * 1000).toLocaleDateString(dateLocale()) })) : ""}</div>`
    : "";
  return `
  <div class="fig-row tappbar ${it.done ? "done" : ""}" data-iid="${it.id}" data-zustand="${it.condition === "new" ? "new" : "used"}" data-info="${esc(it.item_type)}|${esc(it.item_id)}" data-info-name="${esc(it.name)}" data-info-img="${esc(it.img_url || "")}">
    <img class="card-img fig-img" src="${imgSrc(it.img_url, true)}" data-gid="${esc(it.item_id)}" data-gtype="${esc(it.item_type)}" alt="" loading="lazy">
    <div class="fig-info">
      <strong>${esc(nameAnzeige(it))}</strong>
      <div class="sub">${esc(nrZeigen(it.item_id))}${it.qty > 1 ? ` · ${it.qty}×` : ""} · ${it.condition === "new" ? tr("Neu") : tr("Gebraucht")}${prices ? " · " + prices : ""}${it.paid_price != null ? esc(verkauf ? tr(" · Erlös {sum}", { sum: fmtEur(it.paid_price) }) : tr(" · Einkauf {sum}", { sum: fmtEur(it.paid_price) })) : ""}</div>
      ${doneInfo}
      ${verkauf && !it.done && it.bestand ? bestandZeile(it) : ""}
      ${verkauf && it.im_netz && !it.done ? `<span class="badge badge-owned">${esc(tr("🤝 im Netz"))}</span>` : ""}
      ${!it.done && dealer ? `
      <!-- Einkaufspreis mit kleinem ✓ und daneben der Zustand als Pille.
           Vorher: zwei umrandete Zustandsknöpfe, einer gelb, und ein grüner
           ✓-Balken über die volle Breite. -->
      <div class="liste-artikel">
        <input data-ip="${it.id}" class="paid-input" inputmode="decimal"
          placeholder="${esc(verkauf ? tr("Erlös {cur}", { cur: curSymbol() }) : tr("Einkauf {cur}", { cur: curSymbol() }))}"
          title="${esc(tr("leer = BrickLink-Ø"))}"
          aria-label="${esc(tr("Einkauf {cur} – leer = BrickLink-Ø", { cur: curSymbol() }))}"
          value="${it.paid_price != null ? fmtPaidInput(it.paid_price) : ""}">
        <button class="mini-btn add liste-speichern" data-ip-save="${it.id}"
          title="${esc(tr("Einkaufspreis speichern"))}" aria-label="${esc(tr("Einkaufspreis speichern"))}">✓</button>
        <div class="erf-wahl" role="radiogroup" aria-label="${esc(tr("Zustand"))}">
          <button type="button" role="radio" class="${it.condition !== "new" ? "sel" : ""}"
            aria-checked="${it.condition !== "new"}" data-ic="used" data-icid="${it.id}">${esc(tr("Gebraucht"))}</button>
          <button type="button" role="radio" class="${it.condition === "new" ? "sel" : ""}"
            aria-checked="${it.condition === "new"}" data-ic="new" data-icid="${it.id}">${esc(tr("Neu"))}</button>
        </div>
      </div>` : ""}
      <div class="fig-actions">
        ${!it.done ? `<button class="mini-btn add" data-i-recv="${it.id}">${esc(verkauf ? tr("✔ Verkauft – raus aus der Sammlung") : tr("✔ Da! Ab in die Sammlung"))}</button>` : ""}
        ${!it.done && dealer ? `<button class="mini-btn zust-abbruch" data-i-del="${it.id}"
          title="${esc(tr("Von der Liste nehmen"))}" aria-label="${esc(tr("Von der Liste nehmen"))}">✕</button>` : ""}
        ${it.done && dealer ? `<button class="mini-btn" data-i-undo="${it.id}">${esc(tr("↩︎ Rückgängig"))}</button>` : ""}
      </div>
    </div>
  </div>`;
}

/* Eine Verkaufsliste im Tausch-Netzwerk anbieten – oder herausnehmen.
   Angeboten wird je Artikel die passende Zeile der Sammlung, als Verkauf,
   zum Preis aus dem Preisfeld (geteilt durch die Menge) oder sonst zum
   Ø-Marktwert. Verkauft man danach über die Liste, geht das Angebot mit
   herunter; verkauft man übers Netz und trägt aus, hakt die Liste ab. */
async function listeImNetz(list, an) {
  const ok = await frage(an
    ? tr("„{name}“ im Tausch-Netzwerk anbieten?", { name: list.name }) + "\n\n"
      + tr("Die offenen Artikel erscheinen dort als Verkauf – mit dem Preis aus dem Preisfeld je Stück, sonst dem Ø-Marktwert.")
    : tr("„{name}“ aus dem Tausch-Netzwerk nehmen?", { name: list.name }),
    { ok: an ? tr("🤝 Anbieten") : tr("Herausnehmen") });
  if (!ok) return;
  try {
    const r = await api(`/lists/${list.id}/netz`, { method: "POST", body: { an } });
    if (an) {
      toast(tr("{n} Artikel im Netz angeboten 🤝", { n: r.angeboten })
        + (r.fehlt && r.fehlt.length
          ? " · " + tr("nicht in der Sammlung: {namen}", { namen: r.fehlt.slice(0, 3).join(", ") }) : ""));
    } else {
      toast(tr("Aus dem Netz genommen"));
    }
    loadLists();
  } catch (e) { toast(e.message); }
}

/* Abhaken auf einer Verkaufsliste: Die Stücke gehen aus der Sammlung. Im
   Preisfeld steht, was der Käufer gezahlt hat (leer lassen geht auch).
   Fehlt der Artikel in diesem Zustand oder in dieser Menge, sagt der
   Server es – dann bleibt alles, wie es war. */
async function verkaufVerbuchen(list, iid, btn) {
  const it = list.items.find((x) => x.id === iid);
  const row = btn.closest(".fig-row");
  const feld = row.querySelector(`[data-ip="${iid}"]`);
  const roh = feld ? feld.value.trim() : "";
  const erloes = roh ? betragLesen(roh) : null;
  if (roh && erloes == null) { toast(tr("Das ist kein Betrag.")); return; }
  const aktiv = row.querySelector("[data-ic].sel");
  let zustand = aktiv ? aktiv.dataset.ic : ((it && it.condition) || "used");
  // Liegt die Figur nur im anderen Zustand in der Sammlung, nachfragen,
  // statt den Server mit „Nicht in der Sammlung“ abbrechen zu lassen.
  const b = (it && it.bestand) || {};
  const anders = zustand === "new" ? "used" : "new";
  if (!(b[zustand] > 0) && b[anders] > 0) {
    const ok = await frage(anders === "new"
      ? tr("Nur als neu in der Sammlung – als neu verkaufen?")
      : tr("Nur als gebraucht in der Sammlung – als gebraucht verkaufen?"),
      { ok: anders === "new" ? tr("Als neu verkaufen") : tr("Als gebraucht verkaufen") });
    if (!ok) return;
    zustand = anders;
  }
  btn.disabled = true;
  try {
    const res = await api(`/lists/items/${iid}/receive`, { method: "POST",
      body: { condition: zustand, paid_price: erloes } });
    const name = (it && it.name) || "";
    toast(res.list_archived
      ? tr("Verkauft ✔ – Liste abgearbeitet, ab ins Archiv 🎉")
      : (res.rest > 0
        ? tr("„{name}“ verkauft ✔ – noch {n}× in der Sammlung", { name, n: res.rest })
        : tr("„{name}“ verkauft ✔ – nicht mehr in der Sammlung", { name })));
    row.classList.add("angekommen");
    setTimeout(() => { loadLists(); updateListsTab(); }, 900);
  } catch (e) {
    toast(e.message);
    btn.disabled = false;
  }
}

async function addToList(list, it, condition, paidPrice) {
  const cond = condition === "new" ? "new" : "used";
  try {
    const body = { item_id: it.item_id, item_type: it.item_type || "minifig",
      name: it.name, img_url: it.img_url || "",
      bricklink_url: it.bricklink_url || "", year: it.year || 0,
      condition: cond };
    if (paidPrice != null) body.paid_price = paidPrice;
    const res = await api(`/lists/${list.id}/items`, { method: "POST",
      body });
    const suffix = cond === "new" ? " (Neu)" : "";
    toast(res.merged ? tr("Menge erhöht in „{name}“ 🛒", { name: list.name }) + suffix
                     : `Auf "${list.name}" gesetzt 🛒${suffix}`);
  } catch (e) { toast(e.message); }
}

function wireCartButtons(box, items, vorbereiten = null) {
  box.querySelectorAll("[data-cart]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      let lists;
      try {
        lists = (await api("/lists")).lists || [];
      } catch (e) { toast(e.message); return; }
      const it = items[Number(btn.dataset.cart)];
      // Erst unmittelbar vor dem Ablegen, nicht schon beim Öffnen der
      // Auswahl – sonst läge nach jedem Abbrechen ein Bild ungenutzt herum.
      const legen = async (liste, cond, preis) => {
        if (vorbereiten) await vorbereiten(it, Number(btn.dataset.cart));
        await addToList(liste, it, cond, preis);
      };
      const card = btn.closest(".card");
      if (card.querySelector("[data-cart-row]")) return;
      const actions = card.querySelector(".card-actions");
      actions.hidden = true;
      const row = document.createElement("div");
      // **Dieselbe Sprache wie der Zustands-Schritt** (seit 2.88.37): oben
      // Einkaufspreis und Zustand in einer Zeile, der Zustand als Pille wie
      // im Formular – er ist hier eine Wahl, kein Befehl. Darunter die
      // Listen als ruhige Knöpfe, unten die Aktion und ein rotes ✕. Vorher:
      // zwei umrandete Zustandsknöpfe, einer gelb, und ein „Abbrechen" über
      // die volle Breite.
      row.className = "liste-reihe";
      row.setAttribute("data-cart-row", "");
      actions.after(row);

      const close = () => { row.remove(); actions.hidden = false; };
      let cond = "used";
      let priceVal = "";
      const priceField = () => `
        <input data-cl-price inputmode="decimal" value="${esc(priceVal)}"
          placeholder="${esc(tr("Einkauf {cur}", { cur: curSymbol() }))}"
          aria-label="${esc(tr("Einkauf {cur} (optional)", { cur: curSymbol() }))}">`;
      const wirePriceField = () => {
        const inp = row.querySelector("[data-cl-price]");
        if (inp) inp.addEventListener("input", () => {
          priceVal = inp.value;
        });
      };
      const readPrice = () => {
        const raw = priceVal.trim().replace(",", ".");
        if (!raw) return null;
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 0) return undefined;
        return Math.round(n * 100) / 100;
      };
      const condChips = () => `
        <div class="erf-wahl" role="radiogroup" aria-label="${esc(tr("Zustand"))}">
          <button type="button" role="radio" data-cc="used" class="${cond !== "new" ? "sel" : ""}"
            aria-checked="${cond !== "new"}">${esc(tr("Gebraucht"))}</button>
          <button type="button" role="radio" data-cc="new" class="${cond === "new" ? "sel" : ""}"
            aria-checked="${cond === "new"}">${esc(tr("Neu"))}</button>
        </div>`;
      const kopf = () => `<div class="liste-kopf">${priceField()}${condChips()}</div>`;
      const wireCondChips = (rerender) => {
        row.querySelectorAll("[data-cc]").forEach((c) => {
          c.addEventListener("click", () => {
            if (c.dataset.cc === cond) return;
            cond = c.dataset.cc;
            rerender();
          });
        });
      };

      const renderNew = () => {
        const today = new Date().toLocaleDateString(dateLocale(),
          { day: "2-digit", month: "2-digit" });
        // Gibt es schon Listen, führt der Nebenknopf zurück zur Wahl („‹");
        // sonst bricht er ab (rotes ✕).
        const neben = lists.length
          ? `<button class="mini-btn liste-zurueck" data-cl-back
               title="${esc(tr("Zurück"))}" aria-label="${esc(tr("Zurück"))}">‹</button>`
          : `<button class="mini-btn zust-abbruch" data-cl-back
               title="${esc(tr("Abbrechen"))}" aria-label="${esc(tr("Abbrechen"))}">✕</button>`;
        row.innerHTML = `
          ${kopf()}
          <span class="liste-titel">${esc(tr("Neue Einkaufsliste"))}</span>
          <input data-cl-name maxlength="120"
            value="${esc(tr("Flohmarkt {datum}", { datum: today }))}">
          <div class="liste-aktion">
            <button class="mini-btn add" data-cl-create>${esc(tr("Anlegen & drauflegen"))}</button>
            ${neben}
          </div>`;
        const input = row.querySelector("[data-cl-name]");
        input.focus();
        input.select();
        row.querySelector("[data-cl-back]").addEventListener("click",
          () => { lists.length ? renderChooser() : close(); });
        const create = async () => {
          const name = input.value.trim();
          if (!name) { toast("Bitte einen Namen eingeben"); return; }
          const price = readPrice();
          if (price === undefined) {
            toast("Preis bitte als Zahl, z. B. 4,50");
            return;
          }
          const createBtn = row.querySelector("[data-cl-create]");
          createBtn.disabled = true;
          try {
            const res = await api("/lists", { method: "POST",
              body: { name } });
            await legen({ id: res.id, name }, cond, price);
            updateListsTab();
            close();
          } catch (e) {
            toast(e.message);
            createBtn.disabled = false;
          }
        };
        row.querySelector("[data-cl-create]").addEventListener("click",
          create);
        input.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter") create();
        });
        wireCondChips(renderNew);
        wirePriceField();
      };

      const renderChooser = () => {
        row.innerHTML = kopf()
          + `<span class="liste-titel">${esc(tr("Auf welche Liste?"))}</span>`
          + `<div class="liste-wahl">${lists.map((l) =>
              `<button class="mini-btn" data-cl="${l.id}">${esc(l.name)}</button>`).join("")}</div>`
          + `<div class="liste-aktion">
              <button class="mini-btn" data-cl-new>${esc(tr("＋ Neue Liste"))}</button>
              <button class="mini-btn zust-abbruch" data-cl-cancel
                title="${esc(tr("Abbrechen"))}" aria-label="${esc(tr("Abbrechen"))}">✕</button>
            </div>`;
        row.querySelector("[data-cl-cancel]").addEventListener("click",
          close);
        row.querySelector("[data-cl-new]").addEventListener("click",
          renderNew);
        row.querySelectorAll("[data-cl]").forEach((b) => {
          b.addEventListener("click", async () => {
            const price = readPrice();
            if (price === undefined) {
              toast("Preis bitte als Zahl, z. B. 4,50");
              return;
            }
            const l = lists.find((x) => x.id === Number(b.dataset.cl));
            await legen(l, cond, price);
            close();
          });
        });
        wireCondChips(renderChooser);
        wirePriceField();
      };

      if (lists.length) renderChooser(); else renderNew();
    });
  });
}

/* ---------------------------------------------------------------- Statistik */
const TYPE_LABELS = { minifig: "Figuren", set: "Sets", part: "Teile" };

async function loadStats() {
  const box = $("stats-view");
  box.innerHTML = brickLoading("Statistik wird geladen …");
  try {
    const data = await api("/stats/dashboard");
    renderStats(data);
  } catch (e) {
    box.innerHTML = `<p class="empty">${esc(e.message)}</p>`;
  }
}

function renderStats(data) {
  const t = data.totals;
  const dealer = state.user && state.user.is_dealer;
  const profitCls = t.profit >= 0 ? "profit-pos" : "profit-neg";

  const chips = `
  <div class="card">
    <div class="stats-row">
      <div class="stat-chip"><strong>${t.pieces}</strong><span>Stück</span></div>
      <div class="stat-chip"><strong>${t.unique}</strong><span>verschieden</span></div>
      <div class="stat-chip"><strong>${fmtEur(t.avg_piece)}</strong><span>Ø je Stück</span></div>
    </div>
    <div class="stats-row">
      <div class="stat-chip"><strong>${fmtEur(t.value)}</strong><span>Gesamtwert</span></div>
      ${dealer ? `
      <div class="stat-chip"><strong>${fmtEur(t.paid)}</strong><span>bezahlt</span></div>
      <div class="stat-chip"><strong class="${profitCls}">${t.profit >= 0 ? "+" : "−"}${fmtEur(Math.abs(t.profit))}</strong><span>Gewinn</span></div>` : ""}
    </div>
    ${dealer && data.lists_breakdown && data.lists_breakdown.length ? `
    <div class="stats-row">
      <div class="stat-chip tappable" data-lists-modal title="Listen anzeigen und verwalten">
        <strong data-lists-total>${fmtEur(t.lists_paid)}</strong>
        <span><span data-lists-label>${esc(t.lists_count === 1 ? tr("Einkauf auf 1 Liste") : tr("Einkauf auf {n} Listen", { n: t.lists_count }))}</span> ⚙️</span>
      </div>
    </div>` : ""}
    ${t.paid_estimated > 0 ? `<div class="price-note" style="margin-top:6px">${
      esc(tr("Bei Figuren, die in deinen Sets stecken, zählt ein nur ⚙️ "
        + "automatisch ermittelter Kaufpreis nicht extra – der Set-Preis "
        + "deckt sie ab ({sum}). ✏️ Selbst eingetragene Preise zählen immer "
        + "mit, auch bei Set-Figuren.", { sum: fmtEur(t.paid_estimated) }))
    }</div>` : ""}
    ${t.in_sets_value > 0 ? `<div class="price-note" style="margin-top:6px">${
      esc(tr("Figuren, die in deinen Sets stecken, sind im Set-Preis enthalten "
        + "und werden nicht doppelt gezählt ({sum}). Details unter ❓ Hilfe → "
        + "„Wie der Wert berechnet wird“.", { sum: fmtEur(t.in_sets_value) }))
    }</div>` : ""}
  </div>`;

  const chart = `
  <div class="card">
    <h3 style="margin:0 0 4px">Wertentwicklung</h3>
    ${data.timeline.length >= 2 ? totalChart(data.timeline)
      : `<div class="price-note">Der Wertverlauf wächst mit jedem
         Preis-Update – schau in ein paar Tagen wieder rein.</div>`}
  </div>`;

  const typeRows = Object.entries(data.by_type)
    .sort((a, b) => b[1].value - a[1].value)
    .map(([k, v]) => statBarRow(TYPE_LABELS[k] || k, v, t.value)).join("");
  const condRows = Object.entries(data.by_condition)
    .sort((a, b) => b[1].value - a[1].value)
    .map(([k, v]) => statBarRow(k === "new" ? tr("Neu") : tr("Gebraucht"), v,
      t.value)).join("");
  const split = `
  <div class="card">
    <h3 style="margin:0 0 8px">Aufteilung</h3>
    ${typeRows}
    <div style="height:8px"></div>
    ${condRows}
  </div>`;

  const years = data.by_year.length >= 2 ? `
  <div class="card">
    <h3 style="margin:0 0 4px">Wert nach Erscheinungsjahr</h3>
    ${yearChart(data.by_year)}
  </div>` : "";

  const top = data.top.length ? `
  <div class="card">
    <h3 style="margin:0 0 6px">${esc(tr("Top {n} nach Wert", { n: data.top.length }))}</h3>
    <div class="set-figs">
      ${data.top.map((it, i) => `
      <div class="fig-row tappbar" data-info="${esc(it.item_type)}|${esc(it.item_id)}" data-info-name="${esc(it.name)}" data-info-img="${esc(it.img_url || "")}">
        <img class="card-img fig-img" src="${imgSrc(it.img_url, true)}" data-gid="${esc(it.item_id)}" data-gtype="${esc(it.item_type)}" alt="" loading="lazy">
        <div class="fig-info" style="display:flex;align-items:center;justify-content:space-between;gap:8px">
          <strong style="font-size:14px">${i + 1}. ${esc(it.name)}${it.quantity > 1 ? ` (${it.quantity}×)` : ""}</strong>
          <b style="white-space:nowrap">${fmtEur(it.value)}</b>
        </div>
      </div>`).join("")}
    </div>
  </div>` : "";

  /* Gewinne und Verluste in getrennten Blöcken – gleicher Aufbau, damit man
     sie nebeneinander lesen kann. Ein Tipp auf den Namen öffnet den
     Steckbrief, wie überall sonst auch. */
  const wertliste = (titel, eintraege, hinweis) => eintraege.length ? `
  <div class="card">
    <h3 style="margin:0 0 6px">${esc(titel)}</h3>
    ${eintraege.map((it, i) => `
      <div class="sub tappbar" data-info="${esc(it.item_type || "minifig")}|${esc(it.item_id)}" data-info-name="${esc(it.name)}" data-info-img="${esc(it.img_url || "")}" style="display:flex;justify-content:space-between;gap:8px;padding:4px 0;border-bottom:1px dashed var(--line)">
        <span>${i + 1}. ${esc(it.name)}</span>
        <b class="${it.gain >= 0 ? "profit-pos" : "profit-neg"}" style="white-space:nowrap">${it.gain >= 0 ? "+" : "−"}${fmtEur(Math.abs(it.gain))}</b>
      </div>`).join("")}
    <div class="price-note" style="margin-top:6px">${esc(hinweis)}</div>
  </div>` : "";

  const winners = dealer
    ? wertliste(tr("📈 Beste Wertsteigerungen"), data.winners || [],
      tr("Aktueller Wert minus Kaufpreis")) : "";
  const losers = dealer
    ? wertliste(tr("📉 Größte Wertverluste"), data.losers || [],
      tr("Kaufpreis minus aktueller Wert – solange du sie behältst, "
         + "ist das nur auf dem Papier")) : "";

  $("stats-view").innerHTML = chips + chart + split + years + top
    + winners + losers;
  wireYearChart();

  const lm = $("stats-view").querySelector("[data-lists-modal]");
  if (lm) lm.addEventListener("click", () => openListsPaidModal(data.lists_breakdown, lm));
}

/* Popup: Einkauf je Liste, mit „inventarisiert"-Haken. Angehakte Listen
   zählen nicht in die Summe (bereits erfasst). */
function openListsPaidModal(breakdown, chipEl) {
  closeCardModal();
  const rows = breakdown.map((l) => `
    <label class="lists-paid-row">
      <input type="checkbox" data-inv="${l.id}" ${l.inventoried ? "checked" : ""}>
      <span class="lists-paid-name">${esc(l.name)}${l.archived ? ` <span class="badge badge-archived">archiviert</span>` : ""}</span>
      <b class="lists-paid-sum">${fmtEur(l.paid)}</b>
    </label>`).join("");
  const overlay = document.createElement("div");
  overlay.className = "card-modal-overlay";
  overlay.id = "card-modal";
  overlay.innerHTML = `
    <div class="card-modal">
      <button class="card-modal-close" aria-label="${esc(tr("Schließen"))}">✕</button>
      <div class="card modal-inner open" role="dialog" aria-modal="true">
        <h3 style="margin:0 0 2px">${esc(tr("Einkauf auf Listen"))}</h3>
        <div class="price-note" style="margin-bottom:10px">${tr("Häkchen bei <b>inventarisiert</b> nimmt eine Liste aus der Summe – sie ist dann ja schon erfasst.")}</div>
        <div class="lists-paid-list">${rows}</div>
        <div class="lists-paid-total">
          <span>${esc(tr("Zählt zusammen"))}</span>
          <b data-lp-total></b>
        </div>
      </div>
    </div>`;
  document.body.appendChild(alsEigenMerken(overlay));
  const inner = overlay.querySelector(".modal-inner");

  const recalc = () => {
    // Popup zählt alle Listen (offen + archiviert), die nicht inventarisiert sind
    const sum = breakdown.reduce((s, l) => s + (l.inventoried ? 0 : l.paid), 0);
    inner.querySelector("[data-lp-total]").textContent = fmtEur(sum);
    // Übersichts-Feld zählt nur offene, nicht inventarisierte Listen
    if (chipEl) {
      const openSum = breakdown.reduce((s, l) =>
        s + (!l.archived && !l.inventoried ? l.paid : 0), 0);
      const openN = breakdown.filter((l) => !l.archived && !l.inventoried).length;
      chipEl.querySelector("[data-lists-total]").textContent = fmtEur(openSum);
      chipEl.querySelector("[data-lists-label]").textContent = openN === 1
        ? tr("Einkauf auf 1 Liste") : tr("Einkauf auf {n} Listen", { n: openN });
    }
  };
  recalc();

  inner.querySelectorAll("[data-inv]").forEach((cb) => {
    cb.addEventListener("change", async () => {
      const id = Number(cb.dataset.inv);
      const l = breakdown.find((x) => x.id === id);
      const want = cb.checked;
      cb.disabled = true;
      try {
        await api(`/lists/${id}/inventoried`, { method: "POST",
          body: { inventoried: want } });
        l.inventoried = want;
        recalc();
      } catch (e) {
        cb.checked = !want;         // Fehler: zurücksetzen
        toast(e.message);
      } finally { cb.disabled = false; }
    });
  });

  const done = () => closeCardModal();
  overlay.querySelector(".card-modal-close").addEventListener("click", done);
  overlay.addEventListener("click", (ev) => { if (ev.target === overlay) done(); });
  cardModalKeyHandler = (ev) => { if (ev.key === "Escape") done(); };
  document.addEventListener("keydown", cardModalKeyHandler);
}

function wireYearChart() {
  const detail = $("year-detail");
  const bars = document.querySelectorAll(".year-bar");
  if (!detail || !bars.length) return;
  const show = (bar) => {
    document.querySelectorAll(".year-bar").forEach((b) =>
      b.setAttribute("fill", "var(--chart-new)"));
    bar.setAttribute("fill", "var(--chart-pick)");
    detail.innerHTML = `<b>${bar.dataset.year}</b>: `
      + `${bar.dataset.value} · ${bar.dataset.pieces} Stück`;
  };
  bars.forEach((bar) => {
    bar.addEventListener("click", () => show(bar));
  });
}

function statBarRow(label, v, total) {
  const pct = total > 0 ? Math.round((v.value / total) * 100) : 0;
  return `
  <div class="stat-bar-row">
    <div class="sub" style="display:flex;justify-content:space-between">
      <span>${esc(tr("{label} · {n} Stück",
        { label: tr(label), n: v.pieces }))}</span>
      <b>${fmtEur(v.value)} (${pct} %)</b>
    </div>
    <div class="stat-bar"><div class="stat-bar-fill" style="width:${pct}%"></div></div>
  </div>`;
}

function totalChart(pts) {
  const w = 560, h = 150, padX = 8, padT = 12, padB = 22;
  const values = pts.map((p) => p.value);
  let lo = Math.min(...values), hi = Math.max(...values);
  if (hi - lo < 0.01) { lo -= 1; hi += 1; }
  const t0 = pts[0].ts, t1 = pts[pts.length - 1].ts || t0 + 1;
  const x = (ts) => padX + ((ts - t0) / Math.max(1, t1 - t0)) * (w - 2 * padX);
  const y = (v) => padT + (1 - (v - lo) / (hi - lo)) * (h - padT - padB);
  const line = pts.map((p) => `${x(p.ts).toFixed(1)},${y(p.value).toFixed(1)}`)
    .join(" ");
  const dFmt = (ts) => new Date(ts * 1000).toLocaleDateString(dateLocale(),
    { day: "2-digit", month: "2-digit", year: "2-digit" });
  const uid = "v" + Math.random().toString(36).slice(2, 8);
  const boden = (h - padB).toFixed(1);
  const flaeche = pts.length > 1
    ? `${x(pts[0].ts).toFixed(1)},${boden} ${line} ${x(pts[pts.length - 1].ts).toFixed(1)},${boden}`
    : "";
  return `
  <svg viewBox="0 0 ${w} ${h}" class="history-svg" role="img" aria-label="${esc(tr("Wertentwicklung"))}">
    <defs>
      <linearGradient id="${uid}" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="var(--chart-new)" stop-opacity=".34"/>
        <stop offset="100%" stop-color="var(--chart-new)" stop-opacity="0"/>
      </linearGradient>
    </defs>
    <line x1="${padX}" y1="${(padT + (h - padT - padB) / 2).toFixed(1)}"
          x2="${w - padX}" y2="${(padT + (h - padT - padB) / 2).toFixed(1)}"
          class="hist-grid"/>
    <line x1="${padX}" y1="${h - padB}" x2="${w - padX}" y2="${h - padB}" class="hist-axis"/>
    ${flaeche ? `<polygon points="${flaeche}" fill="url(#${uid})"/>` : ""}
    <polyline points="${line}" fill="none" stroke="var(--chart-new)"
              stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round"/>
    ${pts.map((p) => `<circle cx="${x(p.ts).toFixed(1)}" cy="${y(p.value).toFixed(1)}" r="3" fill="var(--chart-new)" stroke="var(--chart-bg)" stroke-width="1.6"/>`).join("")}
    <g class="hist-pick" hidden>
      <line class="hist-pick-line" y1="${padT}" y2="${h - padB}"/>
      <circle class="hist-pick-dot" data-pick="price_new" r="5"
              fill="var(--chart-new)"/>
      <circle class="hist-pick-dot" data-pick="price_used" r="5"
              fill="var(--chart-used)"/>
    </g>
    <text x="${padX}" y="${h - 6}" class="hist-label">${dFmt(t0)}</text>
    <text x="${w - padX}" y="${h - 6}" text-anchor="end" class="hist-label">${dFmt(t1)}</text>
    <text x="${padX}" y="${padT + 2}" class="hist-label">${fmtEur(hi)}</text>
    <text x="${padX}" y="${h - padB - 4}" class="hist-label">${fmtEur(lo)}</text>
  </svg>
  <div class="price-note">Wertentwicklung deiner heutigen Sammlung
    (eigene Preisaufzeichnung)</div>`;
}

function yearChart(list) {
  const w = 560, h = 150, padB = 22, padT = 16;
  const maxV = Math.max(...list.map((e) => e.value)) || 1;
  const gap = 3;
  const bw = Math.max(4, Math.floor((w - 16) / list.length) - gap);
  const bars = list.map((e, i) => {
    const bh = Math.max(2, (e.value / maxV) * (h - padT - padB));
    const bx = 8 + i * (bw + gap);
    const by = h - padB - bh;
    return `<rect class="year-bar" x="${bx}" y="${by.toFixed(1)}" `
      + `width="${bw}" height="${bh.toFixed(1)}" rx="3" fill="var(--chart-new)" `
      + `style="cursor:pointer" data-year="${e.year}" `
      + `data-value="${fmtEur(e.value)}" data-pieces="${e.pieces}">`
      + `<title>${esc(tr("{jahr}: {wert} ({n} Stück)",
        { jahr: e.year, wert: fmtEur(e.value), n: e.pieces }))}</title></rect>`;
  }).join("");
  const first = list[0], last = list[list.length - 1];
  const peak = list.reduce((a, b) => (b.value > a.value ? b : a), list[0]);
  const px = 8 + list.indexOf(peak) * (bw + gap) + bw / 2;
  return `
  <svg viewBox="0 0 ${w} ${h}" class="history-svg" role="img" aria-label="Wert nach Jahr">
    ${bars}
    <text x="8" y="${h - 6}" class="hist-label">${first.year}</text>
    <text x="${w - 8}" y="${h - 6}" text-anchor="end" class="hist-label">${last.year}</text>
    <text x="${Math.min(Math.max(px, 30), w - 30)}" y="${padT - 4}" text-anchor="middle" class="hist-label">${peak.year}: ${fmtEur(peak.value)}</text>
  </svg>
  <div class="year-detail" id="year-detail">Balken antippen für Details je Jahr</div>`;
}

/* ---------------------------------------------------------------- CSV-Import */
function downloadCsvSample() {
  downloadCsv("nupplo-import-beispiel.csv", [
    ["Nummer", "Typ", "Name", "Anzahl", "Zustand", "Bezahlt", "Jahr",
     "Notizen"],
    ["sw0815", "Figur", "Shoretrooper", "2", "Gebraucht", "24,50", "2016",
     "Flohmarkt"],
    ["75154", "Set", "TIE Striker", "1", "Neu", "89,99", "2016", ""],
    ["col424", "Figur", "", "1", "Gebraucht", "", "", "leerer Name: Nummer wird als Name verwendet"],
    ["manuell-01", "Figur", "Eigenbau-Ritter", "1", "Gebraucht", "3,00", "",
     "eigene Nummern bekommen keine BrickLink-Preise"],
  ]);
  toast("Beispiel-CSV heruntergeladen 💾");
}

async function importCsvFile(file) {
  let text;
  try {
    text = await file.text();
  } catch (_) {
    toast("Datei konnte nicht gelesen werden");
    return;
  }
  try {
    const res = await api("/import/csv", { method: "POST",
      body: { csv: text } });
    let msg = tr("Import fertig: {neu} neu, {zus} zusammengeführt",
      { neu: res.created, zus: res.merged });
    if (res.error_count) msg += `, ${res.error_count} Fehler`;
    toast(msg + " ✔");
    if (res.errors && res.errors.length) {
      await hinweis(tr("Nicht importierte Zeilen") + "\n\n" + res.errors
        .map((e) => tr("Zeile {n}: {grund}", { n: e.line, grund: e.error })).join("\n")
        + (res.error_count > res.errors.length ? "\n…" : ""));
    }
  } catch (e) { toast(e.message); }
}

/* BrickLink-XML (Sven 01.12.2026). Export als Datei vom Server, Import in
   zwei Schritten: erst die Vorschau, dann nach Rückfrage schreiben. */
async function exportBricklinkXml(was) {
  const resp = await fetch("/api/export/bricklink.xml?was=" + was,
    { headers: { Authorization: "Bearer " + state.token } });
  if (!resp.ok) throw new Error(tr("Export fehlgeschlagen"));
  const a = document.createElement("a");
  a.href = URL.createObjectURL(await resp.blob());
  a.download = was === "wunschliste" ? "nupplo-wunschliste.xml" : "nupplo-sammlung.xml";
  document.body.appendChild(alsEigenMerken(a));
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  toast(tr("Als BrickLink-XML exportiert ✔"));
}

async function importXmlFile(file) {
  let xml;
  try { xml = await file.text(); } catch (_) { toast(tr("Datei konnte nicht gelesen werden")); return; }
  const wahl = await appDialog({
    titel: tr("BrickLink-XML importieren"),
    text: tr("Preise und Kaufbuch kommen nicht mit. Was nicht in der Datei steht, bleibt, wie es ist."),
    felder: [
      { name: "ziel", label: tr("Wohin?"), typ: "auswahl", wert: "sammlung",
        optionen: [{ wert: "sammlung", label: tr("In die Sammlung") },
                   { wert: "wunschliste", label: tr("Auf die Wunschliste") }] },
      { name: "modus", label: tr("Schon vorhandene Einträge"), typ: "auswahl",
        wert: "zusammenfuehren",
        optionen: [{ wert: "zusammenfuehren", label: tr("Zusammenführen: Mengen addieren") },
                   { wert: "ersetzen", label: tr("Ersetzen: Mengen aus der Datei übernehmen") }] }],
    ok: tr("Vorschau"),
  });
  if (!wahl) return;
  const body = { xml, ziel: wahl.ziel, modus: wahl.modus };
  let v;
  try {
    v = await api("/import/xml/vorschau", { method: "POST", body });
  } catch (e) { toast(e.message); return; }
  const n = v.anzahl || {};
  const zeilen = [];
  if (n.neu) zeilen.push(tr("{n} neu", { n: n.neu }));
  if (n.zusammenfuehren) zeilen.push(tr("{n} zusammengeführt (Menge addiert)", { n: n.zusammenfuehren }));
  if (n.ersetzen) zeilen.push(tr("{n} mit neuer Menge aus der Datei", { n: n.ersetzen }));
  if (n.unveraendert || n.vorhanden) zeilen.push(tr("{n} schon so vorhanden", { n: (n.unveraendert || 0) + (n.vorhanden || 0) }));
  if (v.weniger) zeilen.push(tr("⚠️ Bei {n} Einträgen wird die Menge kleiner.", { n: v.weniger }));
  if (v.fehler_gesamt) {
    zeilen.push(tr("{n} Zeilen werden übersprungen:", { n: v.fehler_gesamt }));
    v.fehler.slice(0, 8).forEach((f) => zeilen.push("  " + (f.item_id || "#" + f.nr) + ": " + tr(f.grund)));
  }
  if (v.ziel === "sammlung" && v.wunschliste_datei) {
    zeilen.push(tr("Hinweis: Die Datei sieht wie eine Wanted List aus."));
  }
  const aendert = (n.neu || 0) + (n.zusammenfuehren || 0) + (n.ersetzen || 0);
  if (!aendert) {
    await hinweis(tr("Nichts zu übernehmen.") + "\n\n" + zeilen.join("\n"));
    return;
  }
  const ok = await frage(tr("So würde der Import aussehen:") + "\n\n" + zeilen.join("\n")
    + "\n\n" + tr("Vorher legt Nupplo eine Sicherheitskopie an (Mehr → Sicherung)."),
    { ok: tr("Importieren"), gefahr: !!v.weniger });
  if (!ok) return;
  try {
    await api("/import/xml", { method: "POST", body });
    toast(tr("Import fertig ✔"));
  } catch (e) { toast(e.message); }
}

/* ---------------------------------------------------------------- Verkaufsliste */
async function toggleDuplicates() {
  const box = $("duplicates-box");
  if (!box.hidden) {
    box.hidden = true;
    $("btn-duplicates").textContent = tr("📋 Verkaufsliste (Doppelte)");
    return;
  }
  try {
    const data = await api("/duplicates");
    state.duplicates = data;
    renderDuplicates(data);
    box.hidden = false;
    $("btn-duplicates").textContent = tr("📋 Verkaufsliste ausblenden");
  } catch (e) { toast(e.message); }
}

function renderDuplicates(data) {
  const box = $("duplicates-box");
  if (!data.items.length) {
    box.innerHTML = `<div class="card"><div class="price-note">
      Keine Doppelten – alles Einzelstücke.</div></div>`;
    return;
  }
  box.innerHTML = `
  <div class="card">
    <div class="card-head"><div class="card-title">
      <strong>📋 Verkaufsliste – Doppelte</strong>
      <div class="sub">${esc(tr("{n} Stück abgebbar · Verkaufswert ca. {wert}",
        { n: data.stats.pieces, wert: fmtEur(data.stats.value) }))}
        <span class="search-hint">(1 Exemplar bleibt immer · für eigene Sets gebrauchte Figuren zusätzlich reserviert)</span></div>
    </div></div>
    <div class="set-figs">
      ${data.items.map((it) => `
      <div class="fig-row tappbar" data-zustand="${it.condition === "new" ? "new" : "used"}" data-info="${esc(it.item_type)}|${esc(it.item_id)}" data-info-name="${esc(it.name)}" data-info-img="${esc(it.img_url || "")}">
        <img class="card-img fig-img" src="${imgSrc(it.img_url, true)}" data-gid="${esc(it.item_id)}" data-gtype="${esc(it.item_type)}" alt="" loading="lazy">
        <div class="fig-info">
          <strong>${esc(it.name)}</strong>
          <div class="sub">${esc(nrZeigen(it.item_id))} · ${it.condition === "new" ? tr("Neu") : tr("Gebraucht")}
            · ${esc(tr("{n}× vorhanden", { n: it.quantity }))}${
              it.set_reserved > 0
                ? " " + tr("({n}× für Sets reserviert)", { n: it.set_reserved })
                : (it.reserved > 0 ? " " + tr("(1 behalten)") : "")
            } → <b>${esc(tr("{n}× abgebbar", { n: it.surplus }))}</b>
            ${it.unit_price ? ` · Ø ${fmtEur(it.unit_price)}${it.surplus > 1 ? " → " + fmtEur(it.value) : ""}` : ""}</div>
        </div>
      </div>`).join("")}
    </div>
    <div class="card-actions btn-grid" style="margin-top:8px">
      <button class="mini-btn" id="btn-dup-csv">Als CSV</button>
      <button class="mini-btn" id="btn-dup-print">Drucken</button>
    </div>
  </div>`;
  $("btn-dup-csv").addEventListener("click", exportDuplicatesCsv);
  $("btn-dup-print").addEventListener("click", printDuplicates);
}

function exportDuplicatesCsv() {
  const data = state.duplicates;
  const rows = [[tr("Nummer"), tr("Name"), tr("Zustand"), tr("Vorhanden"),
    tr("Abgebbar"), geldSpalte("Ø Stück"), geldSpalte("Wert")]];
  data.items.forEach((it) => rows.push([it.item_id, it.name,
    it.condition === "new" ? tr("Neu") : tr("Gebraucht"), it.quantity, it.surplus,
    numLoc(it.unit_price), numLoc(it.value)]));
  downloadCsv(tr("nupplo-verkaufsliste.csv"), rows);
  toast(tr("Verkaufsliste exportiert ✔"));
}

function printDuplicates() {
  const data = state.duplicates;
  const rows = data.items.map((it) => [it.item_id, it.name,
    it.condition === "new" ? tr("Neu") : tr("Gebraucht"),
    it.surplus, it.unit_price ? fmtEur(it.unit_price) : "",
    it.value ? fmtEur(it.value) : ""]);
  printTable(tr("Verkaufsliste – Doppelte"),
    tr("{n} Stück abgebbar · Verkaufswert ca. {wert}",
      { n: data.stats.pieces, wert: fmtEur(data.stats.value) }),
    [tr("Nummer"), tr("Name"), tr("Zustand"), tr("Abgebbar"), tr("Ø Stück"),
     tr("Wert")], rows,
    ["num", "name", "cond", "qty", "price", "price"]);
}

/* ------------------------------------------------- Fehlende Set-Figuren */
function missingSetLinks(sets) {
  const links = sets.map((s) =>
    `<button class="set-link owned" data-jump-set="${esc(s.no)}">`
    + `${esc(s.name)} (${esc(nrZeigen(s.no))}${s.qty > 1 ? `, ${s.qty}×` : ""})</button>`);
  if (links.length <= 1) return links.join("");
  return links[0]
    + `<span class="more-sets" hidden> · ${links.slice(1).join(" · ")}</span> `
    + `<button class="set-link more-toggle" data-more-sets>+${links.length - 1} weitere ▾</button>`;
}

async function toggleMissingFigs() {
  const box = $("missing-figs-box");
  const btn = $("btn-missing-figs");
  if (!box.hidden) {
    box.hidden = true;
    btn.textContent = tr("🧩 Fehlende Set-Figuren");
    return;
  }
  btn.disabled = true;
  try {
    const data = await api("/missing_set_figs");
    state.missingFigs = data;
    renderMissingFigs(data);
    box.hidden = false;
    btn.textContent = tr("🧩 Fehlende ausblenden");
  } catch (e) {
    toast(e.message);
  } finally {
    btn.disabled = false;
  }
}

function renderMissingFigs(data) {
  const box = $("missing-figs-box");
  const s = data.stats;
  if (!data.items.length) {
    box.innerHTML = `<div class="card"><div class="price-note">${
      s.sets_total
        ? "Alle Figuren deiner Sets sind vollständig ✔"
        : "Noch keine Sets in der Sammlung."
    }</div></div>`;
    return;
  }
  box.innerHTML = `
  <div class="card">
    <div class="card-head"><div class="card-title">
      <strong>🧩 Fehlende Set-Figuren</strong>
      <div class="sub">${esc(tr(s.pieces === 1
        ? "1 Figur fehlt in {offen} von {ges} Sets"
        : "{n} Figuren fehlen in {offen} von {ges} Sets",
        { n: s.pieces, offen: s.sets_incomplete, ges: s.sets_total }))}${
          s.est_cost > 0 ? esc(tr(" · Nachkauf ca. {wert}",
            { wert: fmtEur(s.est_cost) })) : ""}</div>
    </div></div>
    ${s.details_pending > 0 ? `
    <div class="mf-pending">
      <span>ℹ️ Bei ${s.details_pending} ${s.details_pending === 1 ? "Set" : "Sets"}
        fehlen noch Figuren-Namen und -Bilder (unten nur die Nummer zu sehen).</span>
      ${s.can_fetch
        ? `<button class="mini-btn" id="btn-mf-details">🔄 Namen &amp; Bilder nachladen</button>`
        : `<span class="search-hint">Dafür brauchst du einen eigenen
            BrickLink-Zugang (Mehr → Preise).</span>`}
    </div>` : ""}
    <div class="set-figs">
      ${data.items.map((it, i) => `
      <!-- **Keine Knopfzeile je Figur** (seit 2.88.38). Dort standen zwei
           gleich große Knöpfe, „☆ Merken" und „BrickLink ↗", bei gemerkten
           Figuren dazu ein gelbes Schild – bei 40 fehlenden Figuren viel
           Höhe für wenig. Jetzt wie im Katalog: der Stern als Zeichen rechts
           (gefüllt, wenn gemerkt), BrickLink als Verweis in der Nummernzeile. -->
      <div class="fig-row tappbar mf-zeile" data-mf-row="${i}" data-info="minifig|${esc(it.item_id)}" data-info-name="${esc(it.name)}" data-info-img="${esc(it.img_url || "")}">
        <img class="card-img fig-img" src="${imgSrc(it.img_url, true)}" data-gid="${esc(it.item_id)}" data-gtype="minifig" alt="" loading="lazy">
        <div class="fig-info">
          <strong>${esc(it.name)}</strong>
          <div class="sub">${esc(nrZeigen(it.item_id))} · <b>${esc(tr("{n}× fehlt", { n: it.missing }))}</b>${
            it.owned > 0 ? " " + esc(tr("({n} von {max} da)",
              { n: it.owned, max: it.needed })) : ""}${
            it.unit_price ? ` · Ø ${fmtEur(it.unit_price)}` : ""}${
            it.bricklink_url ? ` · <a class="mf-verweis" href="${esc(it.bricklink_url)}" target="_blank" rel="noopener">BrickLink ↗</a>` : ""}</div>
          <div class="sub in-sets">${esc(tr("📦 für:"))} ${missingSetLinks(it.sets)}</div>
          ${it.on_lists && it.on_lists.length ? `<span class="badge badge-list">🛒 ${it.on_lists_qty}× auf ${it.on_lists.length === 1 ? `»${esc(it.on_lists[0])}«` : `${it.on_lists.length} Listen`}</span>` : ""}
        </div>
        ${it.wanted
          ? `<span class="mf-stern an" role="img" title="${esc(tr("Steht auf der Wunschliste"))}"
               aria-label="${esc(tr("Steht auf der Wunschliste"))}">★</span>`
          : `<button class="mini-btn mf-stern" data-mf-want="${i}"
               title="${esc(tr("Auf die Wunschliste"))}" aria-label="${esc(tr("Auf die Wunschliste"))}">☆</button>`}
      </div>`).join("")}
    </div>
    <div class="mf-fuss">
      ${data.items.some((x) => !x.wanted) ? `<button class="mini-btn add" id="btn-mf-want-all">${esc(tr("☆ Alle auf die Wunschliste"))}</button>` : ""}
      <button class="mini-btn" id="btn-mf-csv">${esc(tr("Als CSV"))}</button>
      <button class="mini-btn" id="btn-mf-print">${esc(tr("Drucken"))}</button>
    </div>
  </div>`;

  const detailsBtn = $("btn-mf-details");
  if (detailsBtn) detailsBtn.addEventListener("click", fetchMissingFigDetails);

  box.querySelectorAll("[data-jump-set]").forEach((b) => {
    b.addEventListener("click", (ev) => {
      ev.stopPropagation();
      jumpToSet(b.dataset.jumpSet);
    });
  });
  box.querySelectorAll("[data-more-sets]").forEach((mb) => {
    mb.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const span = mb.closest(".in-sets").querySelector(".more-sets");
      span.hidden = !span.hidden;
      mb.textContent = span.hidden
        ? `+${span.querySelectorAll(".set-link").length} weitere ▾`
        : "weniger ▴";
    });
  });
  box.querySelectorAll("[data-mf-want]").forEach((b) => {
    b.addEventListener("click", async () => {
      b.disabled = true;
      try {
        await wantMissingFig(data.items[Number(b.dataset.mfWant)]);
        toast("Auf die Wunschliste ✔");
        loadWanted();
        refreshMissingFigs();
      } catch (e) { toast(e.message); b.disabled = false; }
    });
  });
  // Stehen schon alle auf der Wunschliste, gibt es den Knopf nicht.
  if ($("btn-mf-want-all")) $("btn-mf-want-all").addEventListener("click", async (ev) => {
    const b = ev.currentTarget;
    b.disabled = true;
    const open = data.items.filter((i) => !i.wanted);
    let done = 0;
    for (const it of open) {
      try { await wantMissingFig(it); done += 1; } catch (_) { /* weiter */ }
    }
    toast(done ? tr("{n} auf die Wunschliste ✔", { n: done })
      : tr("Schon alle gemerkt"));
    loadWanted();
    refreshMissingFigs();
  });
  $("btn-mf-csv").addEventListener("click", exportMissingFigsCsv);
  $("btn-mf-print").addEventListener("click", printMissingFigs);
}

/* Holt die fehlenden Figuren-Details in Häppchen und zeigt den Fortschritt. */
async function fetchMissingFigDetails() {
  const btn = $("btn-mf-details");
  if (btn) btn.disabled = true;
  let total = 0;
  try {
    for (let round = 0; round < 20; round += 1) {
      if (btn) btn.textContent = `🔄 Lade Details … (${total} Sets)`;
      const res = await api("/set_contents/refresh?limit=10",
        { method: "POST" });
      total += res.updated;
      if (res.failed && res.failed.length) {
        toast(tr("{n} Set(s) übersprungen: {grund}",
          { n: res.failed.length, grund: res.failed[0].error }));
      }
      if (!res.remaining || !res.updated) break;
    }
    toast(total ? tr("Details für {n} Sets geladen ✔", { n: total })
                : "Keine weiteren Details verfügbar");
  } catch (e) {
    toast(e.message);
  } finally {
    await refreshMissingFigs();
  }
}

async function refreshMissingFigs() {
  try {
    const data = await api("/missing_set_figs");
    state.missingFigs = data;
    renderMissingFigs(data);
  } catch (e) { toast(e.message); }
}

function wantMissingFig(it) {
  return api("/wanted", { method: "POST", body: {
    item_id: it.item_id, item_type: "minifig", name: it.name,
    img_url: it.img_url || "", bricklink_url: it.bricklink_url || "",
  }});
}

function exportMissingFigsCsv() {
  const data = state.missingFigs;
  const rows = [[tr("Nummer"), tr("Name"), tr("Fehlt"), tr("Benötigt"),
    tr("Vorhanden"), geldSpalte("Ø Stück"), tr("Für Sets"), tr("Auf Liste")]];
  data.items.forEach((it) => rows.push([it.item_id, it.name, it.missing,
    it.needed, it.owned, numLoc(it.unit_price),
    it.sets.map((s) => `${s.name} (${s.no})`).join(" / "),
    (it.on_lists || []).join(" / ")]));
  downloadCsv(tr("nupplo-fehlende-set-figuren.csv"), rows);
  toast(tr("Liste exportiert ✔"));
}

function printMissingFigs() {
  const data = state.missingFigs;
  const rows = data.items.map((it) => [it.item_id, it.name, it.missing,
    it.unit_price ? fmtEur(it.unit_price) : "",
    it.sets.map((s) => `${s.name} (${s.no})`).join(", ")]);
  printTable(tr("Fehlende Set-Figuren"),
    // Das „von N Sets" stand hier zweimal – einmal im übersetzten Satz und
    // einmal fest angehängt: „… in 3 von 12 Setsvon 12 Sets".
    tr(data.stats.pieces === 1 ? "1 Figur fehlt in {offen} von {ges} Sets"
      : "{n} Figuren fehlen in {offen} von {ges} Sets",
      { n: data.stats.pieces, offen: data.stats.sets_incomplete,
        ges: data.stats.sets_total })
    + (data.stats.est_cost > 0
        ? tr(" · Nachkauf ca. {wert}", { wert: fmtEur(data.stats.est_cost) })
        : ""),
    [tr("Nummer"), tr("Name"), tr("Fehlt"), tr("Ø Stück"), tr("Für Sets")], rows,
    ["num", "name", "qty", "price", "name"]);
}

/* ---------------------------------------------------------------- Passwörter */
async function changeOwnPassword() {
  const err = $("own-pass-error");
  err.hidden = true;
  try {
    const res = await api("/me/password", { method: "POST", body: {
      current_password: $("own-pass-current").value,
      new_password: $("own-pass-new").value,
    }});
    // Der Wechsel beendet **alle** bisherigen Sitzungen – auch die eigene.
    // Der Server legt deshalb eine frische bei; ohne sie flöge man beim
    // eigenen Passwortwechsel aus der App.
    if (res.token) {
      state.token = res.token;
      localStorage.setItem("bf_token", res.token);
    }
    $("own-pass-current").value = "";
    $("own-pass-new").value = "";
    toast("Passwort geändert ✔ – andere Geräte müssen sich neu anmelden");
  } catch (e) {
    err.textContent = e.message;
    err.hidden = false;
  }
}

/* ---------------------------------------------------------------- Export & Druck */
function csvCell(v) {
  v = String(v ?? "");
  return /[";\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
}

/* Zahl fürs Tabellenblatt. Deutsch trennt mit Komma, Englisch mit Punkt –
   sonst liest das Tabellenprogramm den Preis als Text ein. */
function numLoc(v) {
  if (v == null) return "";
  return lang === "en" ? String(v) : String(v).replace(".", ",");
}

function downloadCsv(filename, rows) {
  const csv = "\ufeff" + rows.map((r) => r.map(csvCell).join(";")).join("\r\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(alsEigenMerken(a));
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

const _dateDe = (ts) => new Date(ts * 1000).toLocaleDateString(dateLocale());

/* Spaltenkopf mit Währung – die stand fest auf EUR, auch wenn jemand in
   Pfund rechnet. */
const geldSpalte = (text) => tr(text) + " (" + (state.currency || "EUR") + ")";

async function exportCollectionCsv() {
  const data = await api("/collection?q=&sort=name");
  // „Bezahlt“ und „Thema“ fehlten: Der Import kennt beide Spalten, und wer
  // die eigene Datei wieder einspielte, verlor Kaufpreise und Themen
  // (Gesamttest 26.09.2026). Die Kopfzeile ohne Währung, damit der Import
  // sie wiedererkennt; Kaufpreise wie überall nur für Sammlerprofis.
  const profi = !!(state.user && state.user.is_dealer);
  const rows = [[tr("Nummer"), tr("Name"), tr("Typ"), tr("Jahr"), tr("Anzahl"),
    tr("Zustand"), tr("Thema"), geldSpalte("Ø Neu"), geldSpalte("Ø Gebraucht"),
    geldSpalte("Wert"), ...(profi ? [tr("Bezahlt")] : []),
    tr("Notizen"), tr("Erfasst von"), tr("Erfasst am")]];
  data.items.forEach((it) => {
    const unit = unitValue(it);
    rows.push([it.item_id, it.name, it.item_type, it.year > 0 ? it.year : "",
      it.quantity, it.condition === "new" ? tr("Neu") : tr("Gebraucht"),
      it.theme || "", numLoc(it.price_new), numLoc(it.price_used),
      unit ? numLoc((unit * it.quantity).toFixed(2)) : "",
      ...(profi ? [it.paid_price != null ? numLoc(it.paid_price) : ""] : []),
      it.notes, it.added_by_name || "", _dateDe(it.added_at)]);
  });
  downloadCsv(tr("nupplo-sammlung.csv"), rows);
  toast(tr("Sammlung exportiert ✔"));
}

async function exportWantedCsv() {
  const data = await api("/wanted");
  const rows = [[tr("Nummer"), tr("Name"), tr("Typ"), tr("Jahr"),
    geldSpalte("Ø Neu"), geldSpalte("Ø Gebraucht"), tr("Notizen"),
    tr("Erfasst von"), tr("Erfasst am")]];
  data.items.forEach((it) => {
    rows.push([it.item_id, it.name, it.item_type, it.year > 0 ? it.year : "",
      numLoc(it.price_new), numLoc(it.price_used), it.notes,
      it.added_by_name || "", _dateDe(it.added_at)]);
  });
  downloadCsv(tr("nupplo-wunschliste.csv"), rows);
  toast(tr("Wunschliste exportiert ✔"));
}

function printTable(title, subtitle, headers, rows, cols) {
  cols = cols || headers.map(() => "");
  const cls = (i) => (cols[i] ? ` class="pc-${cols[i]}"` : "");
  const area = $("print-area");
  area.innerHTML = `<h1>${esc(title)}</h1>`
    + `<p>${esc(subtitle)}${esc(tr(" · Stand {d}",
        { d: new Date().toLocaleDateString(dateLocale()) }))} · ${esc(appTitle())}</p>`
    + `<table><colgroup>${cols.map((c) => `<col${c ? ` class="pc-${c}"` : ""}>`).join("")}</colgroup>`
    + `<thead><tr>${headers.map((h, i) => `<th${cls(i)}>${esc(h)}</th>`).join("")}</tr></thead>`
    + `<tbody>${rows.map((r) =>
        `<tr>${r.map((c, i) => `<td${cls(i)}>${esc(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
  window.print();
}

/* ------------------------------------------------- Liste als PDF

   Eine Einkaufsliste zum Mitnehmen oder Weitergeben, in zwei Fassungen zur
   Auswahl – Einkaufsliste (Ø-Preise, Einkauf, zum Abhaken) oder
   Verkaufsliste (nur Offenes, Preis je Stück, nie Einkaufspreise).

   **Das PDF baut der Server** (`/api/lists/{id}/pdf`). Bis 3.2.0 lief es
   über den Druckdialog – am iPhone ohne „Als PDF sichern“ und mit
   Rändern nach Gutdünken. Jetzt kommt eine fertige Datei: Am Telefon geht
   das Teilen-Menü auf (In Dateien sichern, AirDrop, Mail), am Rechner wird
   sie heruntergeladen.

   **Teilen erst auf einen zweiten Tipp.** Safari lässt `navigator.share`
   nur unmittelbar nach einer Berührung zu; nach dem Warten auf den Server
   ist die vorbei. Deshalb fragt ein kleiner Dialog „PDF ist fertig“, und
   dessen Knopf öffnet das Menü. */
async function listePdf(list) {
  const d = await appDialog({
    titel: tr("„{name}“ als PDF", { name: list.name }),
    text: tr("Einkaufsliste: alle Artikel mit Ø-Preis, zum Abhaken.")
      + "\n" + tr("Verkaufsliste: nur Offenes, Preis für den Käufer, ohne deine Einkaufspreise."),
    felder: [
      { name: "art", label: tr("Fassung"), typ: "auswahl",
        wert: list.art === "verkauf" ? "verkauf" : "einkauf",
        optionen: [
          { wert: "einkauf", label: tr("🛒 Einkaufsliste") },
          { wert: "verkauf", label: tr("💰 Verkaufsliste") }] },
      { name: "prozent", label: tr("Preis in der Verkaufsliste (% vom Marktwert)"),
        typ: "zahl", wert: "100" }],
    ok: tr("📄 PDF erstellen"),
  });
  if (!d) return;
  const prozent = Math.min(1000, Math.max(1, betragLesen(d.prozent) || 100));
  toast(tr("PDF wird erstellt …"));
  let datei;
  try {
    const res = await fetch(`/api/lists/${list.id}/pdf?art=${encodeURIComponent(d.art)}`
      + `&prozent=${prozent}&sprache=${encodeURIComponent(state.lang === "en" ? "en" : "de")}`,
      { headers: { Authorization: `Bearer ${state.token}` } });
    if (!res.ok) throw new Error(tr("PDF konnte nicht erstellt werden."));
    const kopf = res.headers.get("Content-Disposition") || "";
    const m = kopf.match(/filename\*=UTF-8''([^;]+)/);
    const name = m ? decodeURIComponent(m[1]) : `${list.name}.pdf`;
    datei = new File([await res.blob()], name, { type: "application/pdf" });
  } catch (e) {
    toast(e.message || tr("PDF konnte nicht erstellt werden."));
    return;
  }
  const teilbar = navigator.canShare && navigator.canShare({ files: [datei] })
    && window.matchMedia("(pointer: coarse)").matches;
  if (teilbar) {
    const ok = await appDialog({ titel: tr("PDF ist fertig"), text: datei.name,
      ok: tr("📤 Teilen oder sichern") });
    if (!ok) return;
    try {
      await navigator.share({ files: [datei], title: datei.name });
      return;
    } catch (e) {
      if (e && e.name === "AbortError") return;
      // Teilen verweigert – dann eben herunterladen.
    }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(datei);
  a.download = datei.name;
  document.body.appendChild(alsEigenMerken(a));
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

async function printCollection() {
  const data = await api("/collection?q=&sort=name");
  const rows = data.items.map((it) => [it.item_id, it.name,
    it.year > 0 ? it.year : "", it.quantity,
    it.condition === "new" ? tr("Neu") : tr("Gebraucht"),
    unitValue(it) ? fmtEur(unitValue(it)) : ""]);
  const sub = tr("{n} Stück ({v} verschiedene)",
    { n: data.stats.total, v: data.stats.unique_items })
    + (data.stats.total_value
      ? " · " + tr("Gesamtwert ca. {wert}", { wert: fmtEur(data.stats.total_value) })
      : "");
  printTable(tr("Deine LEGO-Sammlung"), sub,
    [tr("Nummer"), tr("Name"), tr("Jahr"), tr("Anz."), tr("Zustand"),
     tr("Ø Preis")], rows,
    ["num", "name", "year", "qty", "cond", "price"]);
}

async function printWanted() {
  const data = await api("/wanted");
  const rows = data.items.map((it) => [it.item_id, it.name,
    it.year > 0 ? it.year : "",
    it.price_used ? fmtEur(it.price_used) : "",
    it.price_new ? fmtEur(it.price_new) : ""]);
  const sub = (data.stats.count === 1 ? tr("1 Wunsch")
                : tr("{n} Wünsche", { n: data.stats.count }))
    + (data.stats.est_cost ? tr(" · geschätzt {wert} (gebraucht)",
      { wert: fmtEur(data.stats.est_cost) }) : "");
  printTable(tr("Deine Wunschliste"), sub,
    [tr("Nummer"), tr("Name"), tr("Jahr"), tr("Ø gebr."), tr("Ø neu")], rows,
    ["num", "name", "year", "price", "price"]);
}

/* Wie viele eigene Bilder liegen hier? Erst wenn es welche gibt, ist die
   Frage überhaupt eine – vorher bleibt das Kästchen weg. */
async function zeigeBilderWahl() {
  const wahl = $("backup-bilder-wahl");
  if (!wahl) return;
  try {
    const b = await api("/uploads_info");
    if (!b.count) { wahl.hidden = true; return; }
    // Unter einem Megabyte stünde dort „0 MB" – das sieht nach nichts aus.
    const mb = b.bytes < 1048576
      ? Math.max(1, Math.round(b.bytes / 1024)) + " KB"
      : (Math.round(b.bytes / 104858) / 10) + " MB";
    const was = b.count === 1 ? tr("1 Bild") : tr("{n} Bilder", { n: b.count });
    const zuGross = b.bytes > b.max_bytes;
    $("backup-bilder-info").textContent = zuGross
      ? tr("{was}, {mb} – zu viel für eine Sicherungsdatei. "
           + "Sichert den Ordner data/uploads/ als Ganzes.", { was, mb })
      : tr("{was}, {mb}. Ohne sie zeigen die Artikel nach einem "
           + "Umzug ins Leere.", { was, mb });
    $("backup-bilder").checked = !zuGross;
    $("backup-bilder").disabled = zuGross;
    wahl.hidden = false;
  } catch (_) { wahl.hidden = true; }
}

async function downloadBackup() {
  try {
    const mitBildern = $("backup-bilder") && $("backup-bilder").checked
      && !$("backup-bilder").disabled;
    const data = await api("/backup" + (mitBildern ? "?images=1" : ""));
    const blob = new Blob([JSON.stringify(data)],
      { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `nupplo-sicherung-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(alsEigenMerken(a));
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    const bilder = data.uploads ? Object.keys(data.uploads).length : 0;
    toast(bilder ? tr("Sicherung heruntergeladen 💾 (mit {n} eigenen Bildern)",
      { n: bilder }) : "Sicherung heruntergeladen 💾");
  } catch (e) { toast(e.message); }
}

async function restoreBackupFile(file) {
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch (_) {
    toast("Datei ist kein gültiges JSON");
    return;
  }
  const when = data.created_at
    ? new Date(data.created_at * 1000).toLocaleString(dateLocale())
    : tr("unbekannt");
  if (!(await frage(tr("Sicherung vom {wann} einspielen?", { wann: when })
    + "\n\n" + tr("ACHTUNG: ALLE aktuellen Daten werden ersetzt!")))) return;
  try {
    const res = await api("/restore", { method: "POST", body: data });
    const n = res.restored && res.restored.collection;
    const bilder = (res.restored && res.restored.uploads) || 0;
    toast(tr("Sicherung eingespielt ✔ ({n} Sammlungseinträge)", { n: n ?? "?" })
      + (bilder ? tr(" · {n} eigene Bilder", { n: bilder }) : ""));
    setTimeout(() => neuLadenMit("Sicherung eingespielt"), 1200);
  } catch (e) { toast(e.message); }
}

/* ---------------------------------------------------------------- Design */
const THEME_COLOR = { classic: "#FFCF00", galaxy: "#0C1322", nova: "#0A0E1A" };

function applyTheme(name) {
  if (!THEME_COLOR[name]) name = "classic";
  if (name === "classic") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = name;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = THEME_COLOR[name];
  document.querySelectorAll("[data-theme-pick]").forEach((b) =>
    b.classList.toggle("sel", b.dataset.themePick === name));
}

/* ----------------------------------------------- Standard-Sortierung (Profil) */
let sortCardWired = false;

/* Sortierungen nach Kaufpreis und Gewinn – nur für Sammlerprofis, die die
   Kaufpreise auch sehen. Eingefügt statt versteckt: `hidden` an einem
   <option> übergeht Safari. */
const PROFI_SORTIERUNGEN = [
  ["paid_desc", "Bezahlt (hoch → niedrig)"],
  ["profit_desc", "Gewinn (hoch → niedrig)"],
  ["profit_asc", "Gewinn (niedrig → hoch)"],
];

function profiSortierungen() {
  const profi = !!(state.user && state.user.is_dealer);
  ["sort", "sort-pref"].forEach((id) => {
    const sel = $(id);
    if (!sel) return;
    sel.querySelectorAll("[data-profi]").forEach((o) => o.remove());
    if (!profi) {
      if (!sel.value) sel.value = "added";
      return;
    }
    PROFI_SORTIERUNGEN.forEach(([wert, text]) => {
      const o = document.createElement("option");
      o.value = wert;
      o.textContent = tr(text);
      o.dataset.profi = "1";
      sel.appendChild(o);
    });
  });
}

/* Gespeicherte Sortierung auf die Sammlungs-Ansicht anwenden. */
function applySortPref() {
  profiSortierungen();
  const pref = state.user && state.user.sortPref;
  const sel = $("sort");
  if (sel && pref && [...sel.options].some((o) => o.value === pref)) {
    sel.value = pref;
  }
  const card = $("sort-pref");
  if (card && pref) card.value = pref;
}

/* Sortierung im Profil merken. Wird sowohl von der Sammlung als auch von
   der Einstellungskarte benutzt – beide zeigen danach dasselbe. */
async function saveSortPref(sort, quiet = true) {
  if (!state.user || state.user.sortPref === sort) return;
  state.user.sortPref = sort;
  localStorage.setItem("bf_user", JSON.stringify(state.user));
  const card = $("sort-pref");
  if (card) card.value = sort;
  const sel = $("sort");
  if (sel) sel.value = sort;
  try {
    await api("/me/sort", { method: "POST", body: { sort } });
    if (!quiet) toast("Standard-Sortierung gespeichert ✔");
  } catch (e) {
    if (!quiet) toast(e.message);
  }
}

async function loadSortCard() {
  const sel = $("sort-pref");
  if (!sel) return;
  sel.value = (state.user && state.user.sortPref) || "added";
  if (!sortCardWired) {
    sortCardWired = true;
    sel.addEventListener("change", async () => {
      await saveSortPref(sel.value, false);
      loadCollection();
    });
    $("btn-themes-refresh").addEventListener("click", refreshThemes);
  }
  loadThemeStatus();
}

/* Wie viele Einträge haben noch kein Thema? Nur dann lohnt der Knopf. */
async function loadThemeStatus() {
  try {
    const s = await api("/themes/status");
    const hint = $("theme-pending-hint");
    // Nachladen dürfen Admins und Sammlerprofis – für alle anderen wäre der
    // Hinweis nur ein Knopf, der mit „nicht erlaubt“ antwortet.
    hint.hidden = s.pending === 0 || !darfPflegen();
    if (s.pending > 0) {
      $("theme-pending-text").textContent =
        (s.pending === 1 ? tr("Bei 1 Eintrag ist das Thema noch unbekannt.")
          : tr("Bei {n} Einträgen ist das Thema noch unbekannt.",
            { n: s.pending })) + " ";
    }
  } catch (_) { /* Hinweis ist nice-to-have */ }
}

async function refreshThemes() {
  const btn = $("btn-themes-refresh");
  const out = $("theme-refresh-status");
  // Der Knopf steht auch in der Sammlung – dort gibt es diese Zeile nicht.
  // Deshalb geht die Rückmeldung zusätzlich als Meldung raus.
  const sagen = (text) => {
    if (out) { out.hidden = false; out.textContent = text; }
  };
  if (btn) btn.disabled = true;
  sagen(tr("Themen werden bestimmt …"));
  try {
    let total = 0;
    let offen = [];
    for (;;) {
      const res = await api("/themes/refresh?limit=25", { method: "POST" });
      total += res.updated;
      offen = res.unresolved || [];
      sagen(tr("{n} zugeordnet, noch {rest} offen …",
        { n: total, rest: res.remaining }));
      if (res.remaining === 0 || res.updated === 0) break;
    }
    // Wenn etwas übrig bleibt: die Nummern nennen. „Lässt sich nicht
    // bestimmen" allein lässt einen raten, welcher Eintrag gemeint ist.
    const fertig = total
      ? tr(total === 1 ? "1 Eintrag hat jetzt ein Thema ✔"
        : "{n} Einträge haben jetzt ein Thema ✔", { n: total })
      : (offen.length
        ? tr("Kein Thema bestimmbar für: {nummern}",
          { nummern: offen.slice(0, 5).join(", ") })
        : tr("Für die übrigen Einträge lässt sich kein Thema bestimmen."));
    sagen(fertig);
    toast(fertig);
    loadThemeStatus();
    sammlungAuffrischen();
  } catch (e) {
    sagen(e.message);
    toast(e.message);
  } finally { if (btn) btn.disabled = false; }
}

/* Tausch-Netzwerk: steht seit 2.88.52 in `community.js`. */

/* ------------------------------------------------- Externer Zugriff (Cloudflare)
   Reiner Generator: baut aus Token und Adresse den docker-compose-Block. Der
   Token bleibt im Browser – die App kann den Tunnel selbst nicht starten (kein
   Docker-Zugriff), deshalb erzeugt sie nur die fertige Konfiguration. */
function cfSnippet() {
  const host = ($("cf-host").value.trim()) || tr("nupplo.deine-domain.de");
  const token = ($("cf-token").value.trim()) || tr("DEIN-CLOUDFLARE-TUNNEL-TOKEN");
  return "  cloudflared:\n"
    + "    image: cloudflare/cloudflared:latest\n"
    + "    container_name: nupplo-tunnel\n"
    + "    restart: unless-stopped\n"
    + "    command: tunnel run\n"
    + "    environment:\n"
    + `      TUNNEL_TOKEN: "${token}"\n`
    + `    # ${tr("Public Hostname im Cloudflare-Dashboard")}: ${host}\n`
    + "    #   -> Service: http://nupplo:8300";
}

function renderCfSnippet() {
  const fertig = $("cf-ergebnis");
  if (fertig) fertig.hidden = !$("cf-host").value.trim()
    || !$("cf-token").value.trim();
  const el = $("cf-snippet");
  if (el) el.textContent = cfSnippet();
  const url = $("cf-url");
  if (url) {
    const host = ($("cf-host").value.trim()) || tr("nupplo.deine-domain.de");
    url.textContent = "https://" + host;
  }
}

function initExternalAccess() {
  ["cf-host", "cf-token"].forEach((id) => {
    const el = $(id);
    if (el) el.addEventListener("input", renderCfSnippet);
  });
  renderCfSnippet();
  const copy = $("cf-copy");
  if (copy) {
    copy.addEventListener("click", async () => {
      await kopieren(cfSnippet(), "Block kopiert ✔");
    });
  }
}

/* ---------------------------------------------------- Abgleich (Windows)
   Nur in Nupplo für Windows: Die Sammlung liegt im Programm und gleicht
   sich wahlweise mit der SE zu Hause ab, wie auf iPhone und Mac
   (`backend/abgleich.py`). */
let abgleichChallenge = "";
let abgleichWired = false;

function abgleichBlockUmziehen(inDenAssistenten) {
  const block = $("abgleich-block");
  if (!block) return;
  const ziel = inDenAssistenten ? $("wiz-abgleich-platz") : $("abgleich-heimat");
  if (block.parentElement !== ziel) ziel.appendChild(block);
  if (inDenAssistenten) ladeAbgleich();
}

function abgleichFehler(text) {
  $("abgleich-fehler").textContent = text || "";
  $("abgleich-fehler").hidden = !text;
}

function abgleichWegZeigen() {
  const weg = (document.querySelector('input[name="abgleich-weg"]:checked') || {}).value;
  const verbunden = !$("abgleich-verbunden").hidden || !$("ordner-verbunden").hidden;
  $("abgleich-se").hidden = weg !== "se" || verbunden;
  $("abgleich-wolke").hidden = weg !== "wolke" || verbunden;
}

/* Ordnerauswahl gibt es nur im Fenster von Nupplo für Windows (pywebview);
   im Browser tippt man den Pfad ein. Die Brücke kommt erst nach dem Laden
   der Seite an, darum auch auf `pywebviewready` hören. */
function ordnerWahlZeigen() {
  const da = !!(window.pywebview && window.pywebview.api && window.pywebview.api.ordner_waehlen);
  $("btn-ordner-waehlen").hidden = !da;
}
window.addEventListener("pywebviewready", () => { if ($("btn-ordner-waehlen")) ordnerWahlZeigen(); });

/* ------------------------------------------- Live-Scanner (Windows)
   Ein Bereich im Tab Scannen statt eines eigenen Programms (0.5.0, Sven
   07.11.2026: „wie in der Mac-App … Komplett integriert.“). Das Beobachten
   macht `backend/bildschirm.py`; löst es aus, holt die App das Bild und
   schickt es durch `handlePhoto` – Erkennung und Treffer wie bei einem
   hineingezogenen Foto. */
let livescanWired = false;
let livescanGesehen = 0;
let livescanUhr = null;
let livescanTonFaellig = false;
// Verlauf der Erkennungen dieser Sitzung (wie `LiveVerlauf` in der
// Mac-App). Nur im Speicher: Die Abzüge sind Bildschirmfotos und gehören
// niemandem sonst.
let livescanVerlauf = [];
let livescanAktiv = null;
const LIVESCAN_VERLAUF_MAX = 40;
const LIVESCAN_NURFIGUREN_KEY = "bf_live_nurfiguren";
const LIVESCAN_TON_KEY = "bf_live_ton";

function livescanSchalter(key, vorgabe) {
  try { const v = localStorage.getItem(key); return v === null ? vorgabe : v === "1"; }
  catch (_) { return vorgabe; }
}

async function livescanLaden() {
  const karte = $("livescan-karte");
  if (!karte || !state.desktop || !state.token) return;
  let s;
  try { s = await api("/bildschirm"); } catch (_) { return; }
  karte.hidden = !s.verfuegbar;
  $("tab-live").hidden = !s.verfuegbar;
  if (!s.verfuegbar) return;
  if (!livescanWired) { livescanVerdrahten(); livescanGesehen = s.nummer; }
  livescanZeigen(s);
  if (s.an && !livescanUhr) livescanUhr = setInterval(livescanAbfragen, 700);
}

function livescanModus() {
  return !$("view-scan").hidden && $("view-scan").classList.contains("live-modus");
}

function livescanZeigen(s) {
  const b = s.bereich;
  $("livescan-bereich").textContent = b
    ? tr("Bereich: {b} × {h} Pixel.", { b: b[2], h: b[3] })
    : tr("Noch kein Bereich gewählt.");
  // Ist ein Bereich gemerkt, reicht die Knopfzeile – die Seite soll ohne
  // Blättern Ergebnis, Preis und Knöpfe zeigen (Mac-App, 15.10.2026).
  $("livescan-erklaerung").hidden = !!b;
  $("btn-livescan-bereich").textContent = b ? tr("🔲 Neu wählen") : tr("🔲 Bereich wählen");
  $("btn-livescan-an").disabled = !b;
  $("btn-livescan-jetzt").disabled = !b;
  $("btn-livescan-an").textContent = s.an ? tr("⏸ Automatik aus") : tr("▶ Automatik an");
  $("livescan-stufe").value = s.stufe || "mittel";
  $("livescan-stand").textContent = !s.an || !s.stand ? ""
    : "⏱ " + tr(s.stand) + (s.grund ? " · " + tr(s.grund) : "");
  $("livescan-fehler").hidden = !s.fehler;
  $("livescan-fehler").textContent = s.fehler ? tr(s.fehler) : "";
}

/* Ausgelöste Bilder nur im Live-Scanner zeigen. Wer gerade in der
   Sammlung ist, soll nicht herausgerissen werden; was er verpasst, ist
   ohnehin vorbei – es zählt die Figur, die jetzt im Stream steht. */
async function livescanAbfragen() {
  let s;
  try { s = await api("/bildschirm"); } catch (_) { return; }
  livescanZeigen(s);
  if (!s.an && livescanUhr) { clearInterval(livescanUhr); livescanUhr = null; }
  if (s.nummer > livescanGesehen) {
    livescanGesehen = s.nummer;
    if (livescanModus()) await livescanBildHolen(s.an);
  }
}

async function livescanBildHolen(automatisch) {
  const r = await fetch("/api/bildschirm/bild", {
    headers: { Authorization: "Bearer " + state.token }, cache: "no-store" });
  if (!r.ok) return;
  await livescanErkennen(await r.blob(), automatisch);
}

/* Erst fragen, dann zeigen. **Ein erfolgloser Abzug der Automatik ersetzt
   den Treffer nicht** – so in der Mac-App: Wer gerade einen Preis
   eintippt, dem nähme sonst das nächste leere Bild die Karte weg. */
async function livescanErkennen(blob, automatisch) {
  const datei = new File([blob], "live-scanner.png", { type: "image/png" });
  const form = new FormData();
  form.append("file", await verkleinern(datei), "scan.jpg");
  // „Nur Figuren“ fragt seit 3.12.0 gleich Brickognizes Figurensuche
  // (/predict/figs/) statt hinterher zu filtern: Unter allem gesucht,
  // drängten sich Teile vor die Figur, und nach dem Filtern blieb oft
  // nichts übrig. Ab Werk an – im Stream ist es fast immer eine Figur.
  if (livescanSchalter(LIVESCAN_NURFIGUREN_KEY, true)) form.append("nur_figuren", "1");
  let daten;
  $("scan-status").hidden = false;
  try { daten = await api("/scan", { method: "POST", body: form }); }
  catch (e) { toast(e.message); return; }
  finally { $("scan-status").hidden = true; }
  const alle = daten.items || [];
  let items = alle;
  if (livescanSchalter(LIVESCAN_NURFIGUREN_KEY, true)) {
    items = alle.filter((it) => (it.item_type || "minifig") === "minifig");
    if (!items.length && alle.length) {
      toast(tr("🧍 Nur Figuren: {n} Vorschläge waren keine Figur.", { n: alle.length }));
    }
  }
  // Wie am Mac: drei Treffer, der beste vorn – im Stream zählt Tempo.
  items = items.slice(0, 3);
  if (!items.length && automatisch && livescanAktiv) return;
  livescanTonFaellig = livescanSchalter(LIVESCAN_TON_KEY, true);
  await handlePhoto(datei, { ...daten, items });
  livescanKatalogZeigen(items[0]);
  if (items.length) livescanFesthalten(blob, items, automatisch);
}

function livescanKatalogZeigen(it) {
  const box = $("live-katalog");
  box.hidden = !it;
  if (!it) return;
  $("live-katalog-bild").src = imgSrc(it.img_url, true);
  $("live-katalog-text").textContent = `${nrZeigen(it.item_id)} · ${tr("{n} % sicher", { n: it.score })}`;
}

/* Dieselbe Figur hintereinander ist eine Zeile, nicht fünf – etwa auf dem
   Drehteller. Behalten wird der deutlichste Abzug. */
function livescanFesthalten(blob, items, automatisch) {
  const oben = items[0];
  const letzte = livescanVerlauf[0];
  if (letzte && letzte.items[0].item_id === oben.item_id) {
    livescanAnsichtDazu(letzte, blob, oben.score);
    if (oben.score > letzte.items[0].score) letzte.items = items;
    livescanAktiv = letzte.id;
  } else {
    const eintrag = { id: Date.now() + Math.random(), items, zeit: new Date(), automatisch,
      ansichten: [], an: new Set(), beste: -1 };
    livescanAnsichtDazu(eintrag, blob, oben.score);
    livescanVerlauf.unshift(eintrag);
    for (const alt of livescanVerlauf.splice(LIVESCAN_VERLAUF_MAX)) {
      alt.ansichten.forEach((a) => URL.revokeObjectURL(a.url));
    }
    livescanAktiv = eintrag.id;
  }
  livescanVerlaufZeigen();
  livescanAnsichtenZeigen();
}

/* Wie `ansicht_dazulegen` im Python-Scanner und `ansichtDazu` in der
   Mac-App: höchstens sechs Ansichten je Figur; ist es voll, fliegt die
   älteste **nicht angehakte**. Angehakt wird die neue nur, wenn die Figur
   darin deutlicher war – auf dem Drehteller ist das meist die Vorderseite. */
const LIVESCAN_ANSICHTEN_MAX = 6;

function livescanAnsichtDazu(e, blob, score) {
  e.ansichten.push({ blob, url: URL.createObjectURL(blob) });
  if (e.ansichten.length > LIVESCAN_ANSICHTEN_MAX) {
    let weg = e.ansichten.findIndex((_, i) => i < e.ansichten.length - 1 && !e.an.has(i));
    if (weg < 0) weg = 0;
    URL.revokeObjectURL(e.ansichten[weg].url);
    e.ansichten.splice(weg, 1);
    e.an = new Set([...e.an].filter((i) => i !== weg).map((i) => (i > weg ? i - 1 : i)));
  }
  if (score > e.beste) { e.an = new Set([e.ansichten.length - 1]); e.beste = score; }
}

function livescanEintrag() {
  return livescanVerlauf.find((v) => v.id === livescanAktiv) || null;
}

/* Die Ansicht, für die ein Eintrag steht: die erste angehakte, sonst die
   neueste. */
function livescanTitelbild(v) {
  const i = v.an.size ? Math.min(...v.an) : v.ansichten.length - 1;
  return v.ansichten[i];
}

function livescanVerlaufZeigen() {
  $("live-verlauf").hidden = !livescanVerlauf.length;
  const uhr = (d) => d.toLocaleTimeString(lang === "en" ? "en-GB" : "de-DE",
    { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  $("live-verlauf-liste").innerHTML = livescanVerlauf.map((v) => {
    const it = v.items[0];
    return `<button class="live-verlauf-zeile${v.id === livescanAktiv ? " aktiv" : ""}" data-live-id="${v.id}">
      <img src="${livescanTitelbild(v).url}" alt="">
      <span class="wer"><b>${esc(it.name)}</b>
        <small>${esc(nrZeigen(it.item_id))} · ${esc(tr("{n} % sicher", { n: it.score }))}${v.ansichten.length > 1
          ? " · " + esc(tr("{n} Ansichten", { n: v.ansichten.length })) : ""}</small></span>
      <small>${v.automatisch ? "⏱ " : ""}${uhr(v.zeit)}</small>
    </button>`;
  }).join("");
  $("live-verlauf-liste").querySelectorAll("[data-live-id]").forEach((b) => {
    b.addEventListener("click", async () => {
      const v = livescanVerlauf.find((x) => String(x.id) === b.dataset.liveId);
      if (!v) return;
      livescanAktiv = v.id;
      await handlePhoto(new File([livescanTitelbild(v).blob], "live-scanner.png", { type: "image/png" }),
        { items: v.items });
      livescanKatalogZeigen(v.items[0]);
      livescanVerlaufZeigen();
      livescanAnsichtenZeigen();
    });
  });
}

/* Die Ansichten der gerade gezeigten Figur, zum Anhaken (Mac-App:
   `AnsichtenWahl`). Was angehakt ist, kommt beim Übernehmen als eigenes
   Foto an den Artikel – mehrere Seiten derselben Figur aus dem Stream. */
function livescanAnsichtenZeigen() {
  const v = livescanEintrag();
  const box = $("live-ansichten");
  box.hidden = !v;
  if (!v) return;
  $("live-ansichten-liste").innerHTML = v.ansichten.map((a, i) => `
    <div class="live-ansicht${v.an.has(i) ? " an" : ""}">
      <button type="button" data-ansicht-zeigen="${i}" title="${esc(tr("Groß zeigen"))}"><img src="${a.url}" alt=""></button>
      <label><input type="checkbox" data-ansicht-an="${i}"${v.an.has(i) ? " checked" : ""}> ${esc(tr("Foto dazu"))}</label>
    </div>`).join("");
  $("live-ansichten-liste").querySelectorAll("[data-ansicht-zeigen]").forEach((b) => {
    b.addEventListener("click", () => {
      const a = v.ansichten[Number(b.dataset.ansichtZeigen)];
      if (a) $("preview-img").src = a.url;
    });
  });
  $("live-ansichten-liste").querySelectorAll("[data-ansicht-an]").forEach((c) => {
    c.addEventListener("change", () => {
      const i = Number(c.dataset.ansichtAn);
      if (c.checked) v.an.add(i); else v.an.delete(i);
      c.closest(".live-ansicht").classList.toggle("an", c.checked);
      livescanVerlaufZeigen();
    });
  });
}

/* Beim Übernehmen im Live-Scanner: die angehakten Ansichten statt des
   einen Fotos – wie `gewaehlteAnsichten` in der Mac-App. Nichts angehakt
   heißt: kein Foto. */
async function livescanAnsichtenAnhaengen(it) {
  const v = livescanEintrag();
  if (!v || it._eigenbild) return;
  for (const i of [...v.an].sort((a, b) => a - b)) {
    const a = v.ansichten[i];
    if (!a) continue;
    const form = new FormData();
    form.append("file", await verkleinern(new File([a.blob], "ansicht.png", { type: "image/png" })));
    try {
      const res = await api("/upload_image", { method: "POST", body: form });
      await api("/item_photos", { method: "POST", body: {
        item_type: it.item_type || "minifig", item_id: it.item_id, url: res.url } });
      it._eigenbild = true;
    } catch (e) {
      toast(e.message);
      return;
    }
  }
}

/* Zwei kurze Töne, wenn ein Treffer auf der Wunschliste steht – wie
   `WunschTon` in der Mac-App. Ohne Audiodatei, damit nichts nachzuladen
   ist. */
function livescanTon() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    [880, 1320].forEach((hz, i) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = hz;
      g.gain.setValueAtTime(0.18, ctx.currentTime + i * 0.16);
      g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + i * 0.16 + 0.15);
      o.connect(g).connect(ctx.destination);
      o.start(ctx.currentTime + i * 0.16);
      o.stop(ctx.currentTime + i * 0.16 + 0.16);
    });
    setTimeout(() => ctx.close(), 600);
  } catch (_) { /* ohne Ton */ }
}

function livescanVerdrahten() {
  livescanWired = true;
  $("btn-livescan-bereich").addEventListener("click", livescanWahlOeffnen);
  $("btn-livescan-an").addEventListener("click", async () => {
    const an = $("btn-livescan-an").textContent === tr("▶ Automatik an");
    try {
      const s = await api("/bildschirm/wachen", { method: "POST",
        body: { an, stufe: $("livescan-stufe").value } });
      livescanZeigen(s);
      if (an && !livescanUhr) livescanUhr = setInterval(livescanAbfragen, 700);
      if (an) toast(tr("Automatik an – erkannt wird, sobald dort etwas still steht"));
    } catch (e) { toast(e.message); }
  });
  $("livescan-stufe").addEventListener("change", async () => {
    const an = $("btn-livescan-an").textContent !== tr("▶ Automatik an");
    try {
      livescanZeigen(await api("/bildschirm/wachen", { method: "POST",
        body: { an, stufe: $("livescan-stufe").value } }));
    } catch (e) { toast(e.message); }
  });
  for (const [id, key, vorgabe] of [["livescan-nurfiguren", LIVESCAN_NURFIGUREN_KEY, true],
    ["livescan-ton", LIVESCAN_TON_KEY, true]]) {
    $(id).checked = livescanSchalter(key, vorgabe);
    $(id).addEventListener("change", () => {
      try { localStorage.setItem(key, $(id).checked ? "1" : "0"); } catch (_) { /* egal */ }
    });
  }
  const jetzt = async () => {
    try {
      const r = await api("/bildschirm/jetzt", { method: "POST" });
      livescanGesehen = r.nummer;
      await livescanBildHolen(false);
    } catch (e) { toast(e.message); }
  };
  $("btn-livescan-jetzt").addEventListener("click", jetzt);
  // Strg+L wie ⌘L in der Mac-App.
  document.addEventListener("keydown", (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && ev.key.toLowerCase() === "l"
        && livescanModus() && !$("btn-livescan-jetzt").disabled) {
      ev.preventDefault();
      jetzt();
    }
  });
  $("livescan-wahl-zu").addEventListener("click", () => { $("livescan-wahl").hidden = true; });
}

/* Bereich aufziehen. Das Foto ist verkleinert; zurückgerechnet wird mit
   dem Maßstab und der linken oberen Ecke des Desktops aus dem Kopf der
   Antwort (ein zweiter Bildschirm links hat negative Koordinaten). */
let livescanWahl = null;

async function livescanWahlOeffnen() {
  const r = await fetch("/api/bildschirm/foto", {
    headers: { Authorization: "Bearer " + state.token }, cache: "no-store" });
  if (!r.ok) { toast(tr("Der Bildschirm lässt sich nicht aufnehmen.")); return; }
  const [ux, uy] = (r.headers.get("X-Ursprung") || "0,0").split(",").map(Number);
  const massstab = Number(r.headers.get("X-Massstab") || 1);
  const foto = $("livescan-foto");
  if (foto.src) URL.revokeObjectURL(foto.src);
  foto.src = URL.createObjectURL(await r.blob());
  livescanWahl = { ux, uy, massstab, rect: null };
  $("livescan-rahmen").hidden = true;
  $("livescan-wahl-ok").disabled = true;
  $("livescan-wahl").hidden = false;
  if (!foto.dataset.wired) livescanZiehenVerdrahten(foto);
}

function livescanZiehenVerdrahten(foto) {
  foto.dataset.wired = "1";
  const flaeche = $("livescan-flaeche");
  const rahmen = $("livescan-rahmen");
  let start = null;
  const punkt = (ev) => {
    const b = foto.getBoundingClientRect();
    return { x: Math.min(Math.max(ev.clientX - b.left, 0), b.width),
             y: Math.min(Math.max(ev.clientY - b.top, 0), b.height) };
  };
  const zeichnen = (a, z) => {
    const x = Math.min(a.x, z.x), y = Math.min(a.y, z.y);
    const w = Math.abs(z.x - a.x), h = Math.abs(z.y - a.y);
    Object.assign(rahmen.style, { left: x + "px", top: y + "px", width: w + "px", height: h + "px" });
    rahmen.hidden = false;
    return { x, y, w, h };
  };
  flaeche.addEventListener("pointerdown", (ev) => {
    start = punkt(ev);
    flaeche.setPointerCapture(ev.pointerId);
  });
  flaeche.addEventListener("pointermove", (ev) => { if (start) zeichnen(start, punkt(ev)); });
  flaeche.addEventListener("pointerup", (ev) => {
    if (!start) return;
    const r = zeichnen(start, punkt(ev));
    start = null;
    livescanWahl.rect = r;
    $("livescan-wahl-ok").disabled = r.w < 8 || r.h < 8;
  });
  $("livescan-wahl-ok").addEventListener("click", async () => {
    const w = livescanWahl, r = w.rect;
    // Angezeigte Größe → Fotogröße → Bildschirmpunkte.
    const f = foto.naturalWidth / foto.getBoundingClientRect().width / w.massstab;
    try {
      await api("/bildschirm/bereich", { method: "POST", body: {
        x: Math.round(w.ux + r.x * f), y: Math.round(w.uy + r.y * f),
        b: Math.round(r.w * f), h: Math.round(r.h * f) } });
      $("livescan-wahl").hidden = true;
      toast(tr("Bereich gemerkt ✔"));
      livescanLaden();
    } catch (e) { toast(e.message); }
  });
}

function ordnerSchritt(was) {
  $("ordner-anlegen").hidden = was !== "anlegen";
  $("ordner-beitreten").hidden = was !== "beitreten";
}

async function ladeAbgleich() {
  if (!state.desktop) return;
  wireAbgleichOnce();
  let s, o;
  try {
    [s, o] = await Promise.all([api("/abgleich"), api("/ordner")]);
  } catch (e) { abgleichFehler(e.message); return; }
  const an = !!s.an;
  // Wer beim ersten Start einen Abgleich gewählt hat, soll hier gleich die
  // Einrichtung sehen, nicht „Nur auf diesem Rechner“.
  const weg = an ? "se" : o.an ? "wolke"
    : ["se", "wolke"].includes(state.abgleichWunsch) ? state.abgleichWunsch : "aus";
  document.querySelector(`input[name="abgleich-weg"][value="${weg}"]`).checked = true;
  $("abgleich-verbunden").hidden = !an;
  $("ordner-verbunden").hidden = !o.an;
  ordnerWahlZeigen();
  if (o.pfad && !o.google && !$("ordner-pfad").value) $("ordner-pfad").value = o.pfad;
  // Vorhandene Cloud-Ordner zum Antippen – iCloud Drive zuerst, darüber
  // gleicht Windows mit iPhone und Mac ab.
  if (!o.an) api("/ordner/vorschlaege").then((v) => {
    const box = $("ordner-vorschlaege");
    box.replaceChildren(...v.ordner.map((x) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "btn btn-outline";
      b.textContent = x.name;
      b.title = x.pfad;
      b.addEventListener("click", () => {
        $("ordner-pfad").value = x.pfad;
        $("ordner-pfad").dispatchEvent(new Event("input"));
      });
      return b;
    }));
    box.hidden = !v.ordner.length;
  }).catch(() => {});
  // Google Drive nur anbieten, wenn diese Fassung eine Kennung bei Google hat.
  // Mit Google-Block erklärt der schon alles; der alte Satz stünde doppelt da.
  api("/ordner/google").then((g) => {
    $("ordner-google").hidden = !g.eingerichtet;
    $("ordner-erklaerung").hidden = g.eingerichtet;
  }).catch(() => {});
  if (o.an) {
    const wann = o.zuletzt ? new Date(o.zuletzt * 1000).toLocaleString() : tr("noch nie");
    $("ordner-wo").textContent = o.google ? tr("Abgleich über Google Drive.")
      : tr("Abgleich über den Ordner {pfad}.", { pfad: o.pfad });
    $("ordner-stand").textContent = tr("Geräte im Ordner: {n}. Zuletzt abgeglichen: {wann}.",
      { n: o.geraete, wann });
  } else {
    $("ordner-code-kasten").hidden = true;
  }
  if (s.adresse) $("abgleich-adresse").value = s.adresse;
  if (s.benutzer) $("abgleich-benutzer").value = s.benutzer;
  if (an) {
    const wann = s.zuletzt ? new Date(s.zuletzt * 1000).toLocaleString() : tr("noch nie");
    // Welche SE und auf welchem Weg – wer zwei hat oder unterwegs ist,
    // soll es auf einen Blick sehen (18.10.2026). Den Namen liefert
    // die SE selbst; ohne Namen bleibt die Adresse.
    const instanz = s.name ? `${s.name} (${s.adresse})` : s.adresse;
    const ueber = !s.zuletzt ? "" : s.weg === "connect" ? tr("über Nupplo Connect") : tr("zu Hause direkt");
    $("abgleich-instanz").querySelector("strong").textContent = ueber
      ? tr("Verbunden mit {instanz}, {weg}.", { instanz, weg: ueber })
      : tr("Verbunden mit {instanz}.", { instanz });
    $("abgleich-stand").textContent = tr("Angemeldet als {benutzer}. Zuletzt abgeglichen: {wann}.",
      { benutzer: s.benutzer, wann });
    // Unterwegs geht es nur, wenn beim Verbinden auch für Connect gekoppelt
    // wurde – sonst soll man es vor der Reise wissen, nicht erst danach.
    $("abgleich-unterwegs").textContent = s.unterwegs
      ? tr("Unterwegs geht es über Nupplo Connect.")
      : tr("Unterwegs geht es nicht: {grund}", { grund: tr(s.unterwegs_grund || "nicht gekoppelt") });
  }
  abgleichFehler(an ? s.fehler : o.an ? o.fehler : "");
  abgleichWegZeigen();
}

function wireAbgleichOnce() {
  if (abgleichWired) return;
  abgleichWired = true;
  document.querySelectorAll('input[name="abgleich-weg"]').forEach((r) => {
    r.addEventListener("change", async () => {
      if (r.value === "aus" && r.checked
          && (!$("abgleich-verbunden").hidden || !$("ordner-verbunden").hidden)) {
        await api("/abgleich/trennen", { method: "POST" }).catch(() => {});
        await api("/ordner/trennen", { method: "POST" }).catch(() => {});
        await ladeAbgleich();
        return;
      }
      abgleichWegZeigen();
    });
  });
  $("btn-abgleich-verbinden").addEventListener("click", async () => {
    const btn = $("btn-abgleich-verbinden");
    abgleichFehler("");
    btn.disabled = true;
    btn.textContent = tr("Verbinde …");
    try {
      const r = await api("/abgleich/verbinden", { method: "POST", body: {
        adresse: $("abgleich-adresse").value.trim(),
        benutzer: $("abgleich-benutzer").value.trim(),
        passwort: $("abgleich-passwort").value,
        code: $("abgleich-code").value.trim(),
        challenge: abgleichChallenge } });
      if (r.totp_required) {
        abgleichChallenge = r.challenge;
        $("abgleich-code-zeile").hidden = false;
        $("abgleich-code").focus();
        return;
      }
      abgleichChallenge = "";
      $("abgleich-passwort").value = "";
      $("abgleich-code").value = "";
      $("abgleich-code-zeile").hidden = true;
      toast(tr("Abgeglichen ✔"));
      await ladeAbgleich();
      assistentWeiter();
    } catch (e) {
      abgleichFehler(e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = tr("Verbinden");
    }
  });
  $("btn-abgleich-jetzt").addEventListener("click", async () => {
    abgleichFehler("");
    try {
      await api("/abgleich/jetzt", { method: "POST" });
      toast(tr("Abgeglichen ✔"));
    } catch (e) { abgleichFehler(e.message); }
    await ladeAbgleich();
  });
  $("btn-abgleich-trennen").addEventListener("click", async () => {
    await api("/abgleich/trennen", { method: "POST" }).catch(() => {});
    await ladeAbgleich();
  });

  // --- Cloud-Ordner (`backend/ordner.py`)
  // Wohin eingerichtet wird: der Ordner aus dem Feld oder „google:“.
  let ordnerOrt = () => $("ordner-pfad").value.trim();
  $("ordner-pfad").addEventListener("input", () => {
    ordnerOrt = () => $("ordner-pfad").value.trim();
    ordnerSchritt("");
  });
  $("btn-ordner-waehlen").addEventListener("click", async () => {
    const pfad = await window.pywebview.api.ordner_waehlen();
    if (pfad) { $("ordner-pfad").value = pfad; ordnerSchritt(""); }
  });
  const ordnerPruefen = async (pfad) => {
    abgleichFehler("");
    if (!pfad) { abgleichFehler(tr("Bitte einen Ordner wählen.")); return; }
    try {
      const r = await api("/ordner/pruefen?pfad=" + encodeURIComponent(pfad));
      if (!r.vorhanden) { ordnerSchritt("anlegen"); return; }
      $("ordner-gefunden").textContent = tr("Hier gibt es schon einen Abgleich. Geräte darin: {n}.",
        { n: r.geraete });
      // Nur fragen, wenn hier schon etwas liegt – sonst gibt es nichts zu entscheiden.
      $("ordner-ersetzen-wahl").hidden = r.hier_leer;
      ordnerSchritt("beitreten");
      $("ordner-code").focus();
    } catch (e) { abgleichFehler(e.message); }
  };
  $("btn-ordner-pruefen").addEventListener("click", () => {
    ordnerOrt = () => $("ordner-pfad").value.trim();
    ordnerPruefen(ordnerOrt());
  });
  // Google Drive: Anmeldung im Browser des PCs (Google lässt sie im
  // Fenster der App nicht zu), dann nachfragen, bis der Zugang da ist.
  $("btn-google-verbinden").addEventListener("click", async () => {
    abgleichFehler("");
    const btn = $("btn-google-verbinden");
    btn.disabled = true;
    try {
      const g = await api("/ordner/google");
      if (!g.verbunden) {
        const r = await api("/ordner/google/anmelden", { method: "POST" });
        $("google-link").href = r.adresse;
        $("google-warten").hidden = false;
        const bis = Date.now() + 10 * 60 * 1000;
        while (Date.now() < bis) {
          await new Promise((fertig) => setTimeout(fertig, 2000));
          if ((await api("/ordner/google")).verbunden) break;
        }
        $("google-warten").hidden = true;
        if (!(await api("/ordner/google")).verbunden) {
          abgleichFehler(tr("Keine Anmeldung bei Google angekommen. Bitte noch einmal."));
          return;
        }
      }
      ordnerOrt = () => "google:";
      await ordnerPruefen("google:");
    } catch (e) { abgleichFehler(e.message); }
    finally { btn.disabled = false; }
  });
  const einrichten = async (btn, body) => {
    abgleichFehler("");
    btn.disabled = true;
    try {
      await api("/ordner/einrichten", { method: "POST", body });
      toast(tr("Abgeglichen ✔"));
      $("ordner-code").value = "";
      ordnerSchritt("");
      await ladeAbgleich();
      return true;
    } catch (e) { abgleichFehler(e.message); return false; }
    finally { btn.disabled = false; }
  };
  $("btn-ordner-anlegen").addEventListener("click", async () => {
    // Nach dem Anlegen gleich den Code zeigen: Ohne ihn kommt kein zweites
    // Gerät hinein.
    if (await einrichten($("btn-ordner-anlegen"), { pfad: ordnerOrt() })) {
      await ordnerCodeZeigen();
    }
  });
  $("btn-ordner-beitreten").addEventListener("click", () => {
    const ersetzen = !$("ordner-ersetzen-wahl").hidden
      && (document.querySelector('input[name="ordner-ersetzen"]:checked') || {}).value === "1";
    if (ersetzen && !confirm(tr("Die Sammlung auf diesem Rechner wird durch die im Ordner ersetzt. Fortfahren?"))) return;
    einrichten($("btn-ordner-beitreten"), {
      pfad: ordnerOrt(), code: $("ordner-code").value.trim(), ersetzen })
      .then((ok) => { if (ok) assistentWeiter(); });
  });
  $("btn-ordner-code").addEventListener("click", () => {
    if ($("ordner-code-kasten").hidden) ordnerCodeZeigen();
    else $("ordner-code-kasten").hidden = true;
  });
  $("btn-ordner-code-kopieren").addEventListener("click", async () => {
    await kopieren($("ordner-code-text").textContent, "Code kopiert ✔");
  });
  $("btn-ordner-jetzt").addEventListener("click", async () => {
    abgleichFehler("");
    try {
      await api("/ordner/jetzt", { method: "POST" });
      toast(tr("Abgeglichen ✔"));
    } catch (e) { abgleichFehler(e.message); }
    await ladeAbgleich();
  });
  $("btn-ordner-trennen").addEventListener("click", async () => {
    await api("/ordner/trennen", { method: "POST" }).catch(() => {});
    await ladeAbgleich();
  });
}

/* Verbindung verloren: ein Hinweis unten im Fenster, ohne erst in die
   Einstellungen zu müssen (wie in Nupplo für Mac, 23.11.2026, Sven: „wenn
   er sie doch mal verliert, sollte ein Hinweis zu sehen sein“). Solange er
   steht, alle 20 Sekunden nachsehen; „Jetzt versuchen“ gleicht sofort ab. */
let verbindungTakt = null;
async function verbindungPruefen() {
  let s = {}, o = {};
  try {
    [s, o] = await Promise.all([api("/abgleich"), api("/ordner")]);
  } catch (_) { return verbindungHinweis(""); }   // nicht angemeldet o. Ä.
  const fehler = s.an ? s.fehler : o.an ? o.fehler : "";
  verbindungHinweis(fehler || "", s.an ? "se" : "ordner");
}
function verbindungHinweis(fehler, weg) {
  const el = $("verbindung-hinweis");
  if (!el) return;
  el.hidden = !fehler;
  if (fehler) {
    $("verbindung-titel").textContent = weg === "se"
      ? tr("Keine Verbindung zu deiner Nupplo SE")
      : tr("Der Cloud-Ordner ist gerade nicht erreichbar");
    $("verbindung-text").textContent = tr("Änderungen bleiben hier und gleichen sich ab, sobald es wieder geht.");
    el.dataset.weg = weg;
  }
  clearTimeout(verbindungTakt);
  verbindungTakt = setTimeout(verbindungPruefen, fehler ? 20000 : 60000);
}
function verbindungWache() {
  const knopf = $("btn-verbindung-jetzt");
  if (!knopf || knopf.dataset.wired) return;
  knopf.dataset.wired = "1";
  knopf.addEventListener("click", async () => {
    knopf.disabled = true;
    knopf.textContent = tr("Versuche …");
    try {
      const weg = $("verbindung-hinweis").dataset.weg === "se" ? "/abgleich/jetzt" : "/ordner/jetzt";
      await api(weg, { method: "POST" });
      toast(tr("Wieder verbunden ✔"));
    } catch (_) { /* der Hinweis bleibt stehen */ }
    knopf.disabled = false;
    knopf.textContent = tr("Jetzt versuchen");
    verbindungPruefen();
  });
  verbindungPruefen();
}

/* Ist der Abgleich im Assistenten eingerichtet, geht es von selbst weiter
   – wie nach „Zwei-Faktor ist aktiv“. Sonst blieb die Karte nach
   „Beitreten“ stehen, und man suchte, wie es weitergeht (06.11.2026).
   Nach „Hier anlegen“ nicht: Dann steht der Code da, und den braucht das
   zweite Gerät. */
function assistentWeiter() {
  if (!$("view-wizard").hidden && wizStep === WIZ_TFA) $("wiz-next").click();
}

async function ordnerCodeZeigen() {
  try {
    const r = await api("/ordner/code");
    $("ordner-code-text").textContent = r.code;
    const svg = await fetch("/api/ordner/qr", {
      headers: { Authorization: "Bearer " + state.token } });
    $("ordner-qr").innerHTML = svg.ok ? await svg.text() : "";
    $("ordner-code-kasten").hidden = false;
  } catch (e) { abgleichFehler(e.message); }
}

/* Stern-Bubble: ⭐ am aktuellen Instanz-Standard, ☆ an den übrigen. */
function markDefaultTheme() {
  const def = state.defaultTheme || "classic";
  document.querySelectorAll("[data-default-theme-pick]").forEach((b) => {
    const on = b.dataset.defaultThemePick === def;
    b.classList.toggle("on", on);
    b.textContent = on ? "⭐" : "☆";
    b.title = on ? tr("Aktuelles Standard-Design der Instanz")
                 : tr("Als Standard-Design festlegen");
    b.setAttribute("aria-label", b.title);
  });
}

/* Design nach Login/Refresh setzen: eigene Wahl hat Vorrang, sonst der
   Instanz-Standard, sonst Klassisch. Wird lokal gemerkt (schnelles Zeichnen
   beim nächsten Start ohne Aufblitzen). */
function applyServerTheme(data) {
  state.defaultTheme = data.default_theme || "classic";
  const eff = data.theme || state.defaultTheme;
  applyTheme(eff);
  try { localStorage.setItem("bf_theme", eff); } catch (_) { /* egal */ }
  markDefaultTheme();
}

/* Sprachwahl. Ein Wechsel lädt die Seite neu – das ist ehrlicher als der
   Versuch, jede schon gezeichnete Liste nachträglich umzuschreiben. */
function markLangButtons() {
  document.querySelectorAll("[data-lang-pick]").forEach((b) => {
    b.classList.toggle("sel", b.dataset.langPick === lang);
  });
}

function initLangPicker() {
  markLangButtons();
  document.querySelectorAll("[data-lang-pick]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const pick = btn.dataset.langPick;
      if (pick === lang) return;
      localStorage.setItem("bf_lang", pick);
      await switchLang(pick);           // ohne Neuladen, Eingaben bleiben
      markLangButtons();
      // Hinweise sind mit `tr()` gezeichnet, nicht aus der Vorlage – das
      // Zurücksetzen der Übersetzung kennt ihren deutschen Text nicht, und
      // nach EN → DE blieb der Titel englisch. Also neu zeichnen.
      if (state.token) loadNotifications().catch(() => {});
      if (state.user) {
        state.user.lang = pick;
        localStorage.setItem("bf_user", JSON.stringify(state.user));
      }
      if (state.token) {
        try {
          await api("/me/lang", { method: "POST", body: { lang: pick } });
        } catch (_) { /* lokal gilt sie trotzdem */ }
      }
    });
  });
}

function initThemePicker() {
  document.querySelectorAll("[data-theme-pick]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pick = btn.dataset.themePick;
      applyTheme(pick);
      try { localStorage.setItem("bf_theme", pick); } catch (_) { /* egal */ }
      // Im Profil merken, damit es auf allen Geräten gilt
      if (state.token) {
        api("/me/theme", { method: "POST", body: { theme: pick } }).catch(() => {});
      }
    });
  });
  // Admin: Standard-Design der Instanz
  document.querySelectorAll("[data-default-theme-pick]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const pick = btn.dataset.defaultThemePick;
      try {
        await api("/settings/default_theme", { method: "POST",
          body: { theme: pick } });
        state.defaultTheme = pick;
        markDefaultTheme();
        toast("Standard-Design gespeichert ✔");
      } catch (e) { toast(e.message); }
    });
  });
  let stored = "classic";
  try { stored = localStorage.getItem("bf_theme") || "classic"; } catch (_) { /* egal */ }
  applyTheme(stored);
  markDefaultTheme();
}

/* ------------------------------------------------------------ Fehlerberichte
   Aufgetretene Fehler landen beim Server, damit der Admin sie sieht – auch
   die vom Handy der Kinder. Doppelte werden dort zusammengefasst. */
const errorSeen = new Set();      // pro Sitzung nur einmal senden

/* Schleifen sind hier nicht möglich: Der Aufruf fängt seine eigenen Fehler
   ab und wirft nie weiter. Ein „gerade beschäftigt"-Riegel würde dagegen
   echte, gleichzeitig auftretende Fehler verschlucken. */
async function reportError(message, detail, context) {
  if (!state.token) return;
  const key = (message || "") + "|" + (context || "");
  if (!message || errorSeen.has(key)) return;
  errorSeen.add(key);
  try {
    await api("/errors", { method: "POST", body: {
      message: String(message).slice(0, 500),
      detail: detail ? String(detail).slice(0, 4000) : null,
      context: context ? String(context).slice(0, 500) : null,
      app_version: state.appVersion || null,
    }});
  } catch (_) {
    /* Melden darf nie selbst stören */
  }
}

let errorsState = null;

function errorWhen(ts) {
  const d = new Date(ts * 1000);
  return d.toLocaleDateString(dateLocale(), { day: "2-digit", month: "2-digit" })
    + " " + d.toLocaleTimeString(dateLocale(), { hour: "2-digit", minute: "2-digit" });
}

/* Ein Eintrag ohne Datei und Zeile kommt nicht aus der App (siehe
   `istFremdfehler`). Ohne diesen Satz steht er zwischen echten Fehlern und
   sieht aus wie einer – „?:0" ist die alte Schreibweise vor 2.4.3. */
function fremdfehlerZeile(e) {
  const fremd = istFremdfehler(e.message, "", 0)
    && ["fremdes Skript", "?:0"].includes(e.context || "");
  if (!fremd) return "";
  return `<p class="search-hint" style="margin:6px 0 0">🧩 <b>Kein Fehler der
    App.</b> Den meldet der Browser ohne Datei und Zeile – das tut er nur bei
    Skripten fremder Herkunft, etwa aus einer Erweiterung oder einem
    Inhaltsblocker. Näheres verschweigt er aus Sicherheitsgründen.</p>`;
}

function renderErrors() {
  const box = $("errors-list");
  const data = errorsState;
  if (!data) return;
  // Ob ein Token liegt, war bisher nur daran zu erkennen, dass der
  // Melden-Knopf erschien – und der erscheint erst, wenn es einen Fehler
  // gibt. Also hier direkt sagen, was Sache ist.
  zeigeGithubToken(data.token_masked || "");
  loadPushCard();
  renderDiag();
  if (!data.items.length) {
    box.innerHTML = `<div class="price-note">Keine Fehler aufgezeichnet ✔</div>`;
    return;
  }
  box.innerHTML = data.items.map((e) => `
    <div class="fig-row" data-err-row="${e.id}">
      <div class="fig-info">
        <strong>${esc(e.message)}</strong>
        <div class="sub">${e.count}× · zuletzt ${errorWhen(e.last_at)}
          · v${esc(e.app_version || "?")}${
            e.last_version && e.last_version !== e.app_version
              ? " → v" + esc(e.last_version) : ""}${
            e.context ? " · " + esc(e.context) : ""}</div>
        ${fremdfehlerZeile(e)}
        ${e.detail ? `<details class="help" style="margin-top:6px">
          <summary>Details</summary>
          ${e.last_detail && e.last_detail !== e.detail ? `
          <div class="sub">Zuletzt (v${esc(e.last_version || "?")}):</div>
          <pre class="update-cmd" style="white-space:pre-wrap">${esc(e.last_detail)}</pre>
          <div class="sub" style="margin-top:6px">Beim ersten Mal (v${esc(e.app_version || "?")}):</div>` : ""}
          <pre class="update-cmd" style="white-space:pre-wrap">${esc(e.detail)}</pre>
        </details>` : ""}
        ${e.issue_url || data.can_report ? `<div class="fig-actions">
          ${e.issue_url
            ? `<a class="mini-btn link" href="${esc(e.issue_url)}" target="_blank" rel="noopener">Issue ansehen ↗</a>`
            : `<button class="mini-btn add" data-err-issue="${e.id}">🐙 Issue anlegen</button>`}
        </div>` : ""}
      </div>
    </div>`).join("")
    // Hinweis einmal für die ganze Karte, nicht je Eintrag
    + (data.can_report ? "" : `<p class="search-hint">Zum Anlegen von Issues
        fehlt der GitHub-Token – siehe unten.</p>`);

  box.querySelectorAll("[data-err-issue]").forEach((b) => {
    b.addEventListener("click", async () => {
      b.disabled = true;
      b.textContent = tr("Lege an …");
      try {
        const res = await api(`/errors/${b.dataset.errIssue}/issue`,
          { method: "POST" });
        toast(res.existed ? "War schon gemeldet" : "Issue angelegt ✔");
        loadErrors();
      } catch (e) {
        toast(e.message);
        b.disabled = false;
        b.textContent = tr("🐙 Issue anlegen");
      }
    });
  });
}

async function loadErrors() {
  try {
    errorsState = await api("/errors");
    renderErrors();
  } catch (_) { /* Karte bleibt leer */ }
}

function errorsAsText() {
  const data = errorsState;
  if (!data || !data.items.length) return "Keine Fehler aufgezeichnet.";
  return data.items.map((e) =>
    `## ${e.message}\n`
    + `- ${e.count}×, zuletzt ${errorWhen(e.last_at)}\n`
    + `- Version: ${e.app_version || "?"}${
      e.last_version && e.last_version !== e.app_version
        ? ` → ${e.last_version} (zuerst → zuletzt)` : ""}\n`
    + (e.context ? `- Stelle: ${e.context}\n` : "")
    + (e.user_agent ? `- Browser: ${e.user_agent}\n` : "")
    + (e.detail ? `\n\`\`\`\n${e.detail}\n\`\`\`\n` : "")
  ).join("\n");
}

/* „Script error." ohne Datei und Zeile – das schreibt der Browser hin, wenn
   ein Skript **fremder Herkunft** geworfen hat. Die Seite lädt nur zwei
   eigene Dateien und kennt keine Rahmen, also kann es keine der unseren
   sein: In Frage kommen Erweiterungen, Inhaltsblocker und was der Browser
   selbst einspritzt (Passwort-Ausfüllhilfe etwa). Aus Sicherheitsgründen
   verschweigt er dabei alles Nähere.

   Ändern lässt sich das nicht. Aber statt einer nackten Zeile, die wie ein
   Defekt der App aussieht, hängen wir wenigstens an, was gerade lief. */
function istFremdfehler(message, filename, lineno) {
  return /^Script error\.?$/i.test(String(message || "").trim())
    && !filename && !lineno;
}

/* Wer sitzt sonst noch in dieser Seite?

   „Script error." sagt: Es lief fremder Code. Es sagt nicht, **welcher** –
   und ohne das kommt man nicht weiter. Genau daran hängt aber die Frage,
   die seit Wochen offen ist: Der Tab stirbt bei 970 Elementen genauso wie
   bei 14.585, im Hintergrund wie im Vordergrund. Was jedes Mal dabei ist,
   ist fremder Code im selben Renderer – und stürzt der ab, nimmt er die
   Seite mit, ganz gleich wie klein sie ist.

   Sichtbar ist davon der Teil, der im Dokument landet: eingehängte
   Skripte, Stilblätter und Rahmen mit einer Erweiterungs-Adresse, dazu
   Elemente, die jemand nachträglich an `<body>` gehängt hat. Inhaltsskripte
   laufen in einer eigenen Welt und bleiben unsichtbar – aber die wenigsten
   Erweiterungen kommen ohne Spuren im Dokument aus.

   Nur gemeldet, nie geblockt: Es ist der Browser des Anwenders, und eine
   Passwort-Ausfüllhilfe hat dort gute Gründe zu sein. */
let eigeneKinder = null;

function eigeneKinderMerken() {
  // Direkt nach dem Laden gehört alles unter <body> zu uns – es steht so im
  // Dokument. Was später dazukommt und nicht von uns ist, fällt danach auf.
  eigeneKinder = new Set([...document.body.children]);
}

/* Was wir selbst nachträglich anhängen, als eigen kennzeichnen.

   Der Schnappschuss oben kann nur kennen, was beim Laden schon dasteht.
   Overlays, Dialoge und die Zieh-Anzeige entstehen später – und wurden
   deshalb als fremd gemeldet. Aufgefallen an `<div.ptr>`: Die Zieh-Anzeige
   für iOS-als-App entsteht nach dem Schnappschuss und bleibt stehen, stand
   also in **jeder** Zeile der Berichte einer Instanz. Ein Feld, das immer dasselbe
   sagt, beantwortet die Frage nach fremdem Code nicht – es sieht nur aus
   wie eine Antwort.

   Merkmal am Element statt Ausnahmeliste nach id: Die Liste müsste mit
   jedem neuen Overlay wachsen, und vergisst man eines, ist der nächste
   Fehlalarm da. Das Merkmal überlebt außerdem Entfernen und erneutes
   Anhängen und hält keine Verweise auf längst entfernte Knoten fest. */
function alsEigenMerken(el) {
  try { el.dataset.eigen = "1"; } catch (_) { /* Melden darf nie stören */ }
  return el;
}

const FREMD_SCHEMA = /^(chrome|moz|safari|edge|opera)-extension:/i;

function fremdeSpuren(hoechstens = 6) {
  const gefunden = new Set();
  try {
    document.querySelectorAll("script[src], link[href], iframe[src]")
      .forEach((el) => {
        const adresse = el.src || el.href || "";
        if (FREMD_SCHEMA.test(adresse)) {
          // Nur Herkunft und Dateiname – der Rest ist Rauschen.
          gefunden.add(adresse.split("/").slice(0, 3).join("/") + "/…/"
            + adresse.split("/").pop().slice(0, 40));
        }
      });
    if (eigeneKinder) {
      [...document.body.children].forEach((el) => {
        if (eigeneKinder.has(el) || el.dataset.eigen) return;
        gefunden.add("<" + el.tagName.toLowerCase()
          + (el.id ? "#" + el.id : "")
          + (el.className && typeof el.className === "string"
             ? "." + el.className.trim().split(/\s+/)[0] : "") + ">");
      });
    }
  } catch (_) { /* Melden darf nie selbst stören */ }
  const liste = [...gefunden].slice(0, hoechstens);
  return liste.length ? liste.join("\n") : "";
}

function spurAlsText(anzahl = 8) {
  return spurLesen().slice(-anzahl)
    .map((e) => new Date(e.t).toLocaleTimeString(dateLocale()) + "  ·  " + e.w)
    .join("\n");
}

function initErrorReporting() {
  window.addEventListener("error", (ev) => {
    if (istFremdfehler(ev.message, ev.filename, ev.lineno)) {
      // Übersetzt schon beim Melden: Der Text landet als Ganzes in der
      // Datenbank, dort greift der Katalog später nicht mehr.
      const fremd = fremdeSpuren();
      reportError(ev.message,
        tr("Der Browser nennt weder Datei noch Zeile – das tut er nur bei "
           + "Skripten fremder Herkunft (Erweiterung, Inhaltsblocker, "
           + "Einspritzung des Browsers). Keins davon gehört zur App. Was "
           + "zuletzt lief:") + "\n\n" + spurAlsText()
        + (fremd ? "\n\n" + tr("Fremdes in dieser Seite:") + "\n" + fremd : ""),
        "fremdes Skript");
      return;
    }
    reportError(ev.message, ev.error && ev.error.stack,
      `${ev.filename || "?"}:${ev.lineno || 0}`);
  });
  window.addEventListener("unhandledrejection", (ev) => {
    const r = ev.reason;
    reportError(r && r.message ? r.message : String(r),
      r && r.stack, "unhandledrejection");
  });

  // Blockiert der Browser etwas wegen der Sicherheits-Regeln, ist das kein
  // Programmfehler – `window.onerror` sieht davon nichts. Genau deshalb
  // konnten die Bilder gescannter Artikel wochenlang fehlen, während das
  // Protokoll „keine Fehler" meldete. Gemeldet wird je Regel und Host
  // einmal, nicht je Bild: Sonst stünden hundert gleiche Zeilen darin.
  document.addEventListener("securitypolicyviolation", (ev) => {
    let host = ev.blockedURI || "?";
    let ziel = ev.blockedURI || "?";
    try {
      const u = new URL(ev.blockedURI);
      host = u.host || host;
      // **Ohne den Abfrageteil.** Steht eine Instanz hinter Cloudflare
      // Access und ist die Sitzung abgelaufen, antwortet Access auf jede
      // Anfrage mit einer Umleitung auf seine Anmeldeseite – mitsamt einem
      // JWT von rund 1,5 kB in der Adresse. Das landete bisher wortwörtlich
      // im Fehlerprotokoll, ginge beim Absenden eines Berichts an den Hub
      // mit raus und sieht aus wie ein Zugangsschlüssel. (Es ist keiner: ein
      // `meta`-Token mit `auth_status: NONE`, fünf Minuten gültig.) Für die
      // Einordnung zählt, **wohin** es ging, nicht womit.
      ziel = u.origin + u.pathname + (u.search ? "?…" : "");
    } catch (_) { /* inline-Verstoß: hat keine Adresse, bleibt wie er ist */ }
    // Diese eine Umleitung ist kein Defekt, sondern eine abgelaufene
    // Anmeldung. Ohne den Hinweis sucht man den Fehler in der App.
    const anmeldung = /\/cdn-cgi\/access\/login\//.test(ev.blockedURI || "");
    reportError(`Vom Browser blockiert: ${ev.violatedDirective} → ${host}`
      + (anmeldung ? " (Access-Anmeldung abgelaufen)" : ""), ziel, "csp");
  });

  // Ein Bild, das nicht lädt, wird **nicht** gemeldet.
  //
  // Es war einmal richtig: Damals holte der Browser die Katalogbilder direkt,
  // und ein blockiertes Bild war ein Hinweis auf ein echtes Problem. Seit die
  // Bilder über die eigene Instanz laufen, heißt ein Fehlschlag nur noch: Das
  // CDN hat gerade nicht geantwortet. Das ist kein Fehler der App, der Server
  // fasst von sich aus nach, und der Platzhalter sagt es dem Auge ohnehin.
  // Gemeldet hat es dagegen sehr wohl – bis hin zu einem GitHub-Issue und
  // einer Meldung aufs Handy, für ein einziges hakeliges Vorschaubild.
}

/* ------------------------------------------------- Speicher beobachten

   Ein abgestürzter Tab hinterlässt nichts: keine Konsole, keinen
   Fehlerbericht, kein Netzwerkprotokoll. Genau deshalb schreibt diese
   Messung in den **Browser-Speicher** – der überlebt das Ende des Tabs. Nach
   dem nächsten Start steht also da, was in den Minuten davor passiert ist.

   Gemessen wird, was ohne Sonderrechte messbar ist: der JavaScript-Speicher
   (nur Chromium/Edge), die Zahl der Elemente im Dokument und der Bilder. Das
   entpackte Bild selbst steckt **nicht** im JS-Speicher – bleibt die Kurve
   flach, während der Tab trotzdem stirbt, liegt es also nicht am
   JavaScript, und dann lohnt der Blick auf die anderen Tabs. Auch das ist
   ein Ergebnis. */

/* Die Spur: was ist gerade passiert?

   Zwei ausgewertete Abstürze fielen beide in die Scan-Ansicht, bei rund 980
   Elementen und 6 MB – der JS-Speicher war also unschuldig, und die Messung
   alle 30 Sekunden sagt nicht, was in den Sekunden davor lief. Genau das
   fehlt: ob ein Foto kam und wie groß es war, ob die Erkennung lief, ob die
   Seite in den Hintergrund ging (Kamera-App im Vordergrund – dann räumt das
   Betriebssystem den Tab weg, ganz gleich wie klein er ist).

   Geschrieben wird sofort, nicht im Takt: Ein Absturz wartet nicht auf die
   nächste Messung. */
const DIAG_SPUR_KEY = "bf_spur";
const DIAG_SPUR_MAX = 20;

function spurLesen() {
  try { return JSON.parse(localStorage.getItem(DIAG_SPUR_KEY) || "[]"); }
  catch (_) { return []; }
}

function spur(was) {
  try {
    const liste = spurLesen();
    liste.push({ t: Date.now(), w: String(was).slice(0, 60) });
    while (liste.length > DIAG_SPUR_MAX) liste.shift();
    localStorage.setItem(DIAG_SPUR_KEY, JSON.stringify(liste));
  } catch (_) { /* Speicher voll – dann eben nicht */ }
}

let absturzZuvor = false;   // vorige Sitzung endete ohne Abschied

const DIAG_KEY = "bf_mem";
const DIAG_MAX = 240;                 // 240 × 30 s = zwei Stunden
const DIAG_TAKT = 30000;
const DIAG_WEG_KEY = "bf_weg";        // Zeitpunkt des ordentlichen Abschieds
/* Lag die Seite im Hintergrund, als sie verschwand?

   Das Betriebssystem wirft Apps im Hintergrund aus dem Speicher – auf iOS
   ist das der Normalfall, kein Fehler. `pagehide` läuft dabei nicht, also
   sah das für die Erkennung genauso aus wie ein Absturz.

   Was das angerichtet hat: Von 23 Abbrüchen im Archiv lagen am 19.08.2026
   **15** nach einer Pause von einer bis achtunddreißig Stunden. Sie haben
   zwei Wochen lang eine Spur erzeugt, die es nicht gab – bis hin zu der
   These, die Sammlung sei zu groß. Der eine Messwert, der sie trug, hatte
   danach eine Lücke von 8,7 Stunden.

   Der Vermerk wird beim Wechsel in den Hintergrund gesetzt und beim
   Zurückkommen gelöscht. Liegt er beim Neustart noch da und fehlt der
   Abschied, war die App im Hintergrund. */
const DIAG_BG_KEY = "bf_bg";
const DIAG_TAB_KEY = "bf_tab";        // Kennung dieses Tabs (sessionStorage)
const DIAG_TABS_KEY = "bf_tabs";      // Lebenszeichen aller Tabs (localStorage)
const TAB_FRIST = DIAG_TAKT * 3;      // 90 s ohne Lebenszeichen = Tab ist weg

function diagLesen() {
  try { return JSON.parse(localStorage.getItem(DIAG_KEY) || "[]"); }
  catch (_) { return []; }
}

/* ------------------------------------------------- Wer ist sonst noch offen?

   Der Abschiedszettel liegt im localStorage, und der gehört **allen** Tabs
   derselben Adresse gemeinsam. Ein frisch geöffneter zweiter Tab fand darin
   deshalb keinen frischen Abschied – während der erste Tab munter weiterlief
   – und trug sich selbst als Absturz ein.

   Aus dem Betrieb: Am 06.08. um 23:31:40 stand „OHNE ABSCHIED", und drei
   Sekunden später maßen **zwei** Reihen im Abstand von 30 Sekunden weiter.
   Da war nichts abgestürzt, da war ein Tab dazugekommen.

   Ein Zeitfenster half nicht: Der bisherige Notbehelf ließ einen zweiten Tab
   nur durchgehen, wenn er 90 Sekunden nach dem letzten Messwert aufging.
   Hier waren es 27. Deshalb jetzt ein echtes Signal – jeder Tab meldet sich
   unter eigener Kennung, und beim Start wird nachgesehen, ob ein *anderer*
   gerade lebt.                                                              */

function tabKennung() {
  try {
    let id = sessionStorage.getItem(DIAG_TAB_KEY);
    if (!id) {
      id = Math.random().toString(36).slice(2, 10);
      sessionStorage.setItem(DIAG_TAB_KEY, id);
    }
    return id;
  } catch (_) { return null; }
}

const DIAG_ANSICHTEN = ["scan", "collection", "lists", "stats", "hub",
  "settings"];

/** Welche Ansicht ist gerade offen? Direkt aus dem Dokument gelesen und
 *  nicht aus `localStorage`: Der Zettel dort gehört allen Tabs gemeinsam und
 *  nennt die zuletzt *irgendwo* gewählte Ansicht, nicht die dieses Fensters. */
function sichtbareAnsicht() {
  for (const n of DIAG_ANSICHTEN) {
    const el = document.getElementById("view-" + n);
    if (el && !el.hidden) return n;
  }
  return null;                        // z. B. Anmeldung oder Einrichtung
}

function tabsLesen() {
  try { return JSON.parse(localStorage.getItem(DIAG_TABS_KEY) || "{}"); }
  catch (_) { return {}; }
}

/** Lebenszeichen setzen und abgelaufene entfernen. Gibt zurück, wie viele
 *  Tabs gerade offen sind – diesen mitgezählt. */
function tabsMelden(eigene) {
  try {
    const jetzt = Date.now();
    const alle = tabsLesen();
    for (const id of Object.keys(alle)) {
      if (jetzt - alle[id] > TAB_FRIST) delete alle[id];
    }
    if (eigene) alle[eigene] = jetzt;
    localStorage.setItem(DIAG_TABS_KEY, JSON.stringify(alle));
    return Object.keys(alle).length;
  } catch (_) { return 1; }
}

/** Läuft gerade ein anderer Tab? Muss **vor** dem eigenen Lebenszeichen
 *  gefragt werden, sonst zählt man sich selbst mit. */
function andererTabLebt(eigene) {
  const jetzt = Date.now();
  const alle = tabsLesen();
  return Object.keys(alle).some(
    (id) => id !== eigene && jetzt - alle[id] <= TAB_FRIST);
}

function diagMessen(grund = "", geplant = null) {
  const m = performance.memory;
  const punkt = {
    t: Date.now(),
    // MB, gerundet – Nachkommastellen wären hier Scheingenauigkeit
    heap: m ? Math.round(m.usedJSHeapSize / 1048576) : null,
    limit: m ? Math.round(m.jsHeapSizeLimit / 1048576) : null,
    knoten: document.getElementsByTagName("*").length,
    bilder: document.getElementsByTagName("img").length,
    // **Wie viele davon halten wirklich ein Bild?** Die reine Elementzahl
    // sagt es nicht: Eine freigegebene Kachel behält ihr `<img>` mit dem
    // Platzhalter. Im Bericht vom 29.08.2026 standen 304 Elemente – ob
    // davon 36 oder 304 geladen waren, war daraus nicht zu erkennen, und
    // genau davon hängt ab, ob die Freigabe reicht.
    geladen: [...document.getElementsByTagName("img")]
      .filter((i) => i.src && !i.src.startsWith("data:")).length,
    // Entpackte Bildfläche in Megapixeln – die Zahl, die „12 von 95
    // geladen" erst deutbar macht. Ein Megapixel sind rund 4 MB entpackt.
    mpx: Math.round((bildMegapixel() + reihumMegapixel()) / 100000) / 10,
    v: (state.appVersion || "").slice(0, 12),
    // Welches Design lief? Nova zeichnet Flächen mit Echtzeit-Weichzeichner
    // („Glas"), und das kostet Grafikspeicher, den keine Messung hier sieht.
    // Ohne diese Angabe ließe sich nie feststellen, ob Abstürze daran hängen.
    d: (document.documentElement.getAttribute("data-theme") || "klassisch"),
    // Startzeit des Servers. Ändert sie sich, ist der Container neu
    // gestartet – und die App lädt sich daraufhin selbst neu. Ohne diese
    // Zahl sah genau das im Verlauf aus wie ein Absturz.
    s: state.serverStartedAt || null,
  };
  // Lief der schonende Bildmodus? Ohne diese Angabe ließe sich hinterher
  // nicht sagen, welcher der beiden Wege in einer Sitzung aktiv war – und
  // damit wäre der ganze Vergleich wertlos.
  if (schonendAn) punkt.sch = 1;
  if (grund) punkt.g = grund;
  // Fremdes im Dokument gehört an **jeden** Messpunkt, nicht nur an den
  // Start.
  //
  // In 2.19.0 stand es nur in der Startzeile – und blieb dort leer. Das war
  // kein Ergebnis, sondern ein Messfehler: Die Startzeile entsteht beim
  // Laden der Seite, also **bevor** eine Erweiterung ihre Sachen einhängt.
  // Wer erst nach zwei Sekunden kommt, tauchte nie auf.
  //
  // Jetzt wird bei jeder Messung nachgesehen. Die Zeile bleibt kurz, weil
  // nur geschrieben wird, wenn wirklich etwas da ist – und der letzte
  // Messpunkt vor einem Absturz sagt dann, wer zu dem Zeitpunkt mit im Raum
  // war. Der Blick kostet drei `querySelectorAll` auf wenige Elemente.
  const fremd = fremdeSpuren(3);
  if (fremd) punkt.fremd = fremd.replace(/\n/g, " · ");
  // Wie viele Tabs teilen sich diesen Verlauf? Alle schreiben in dieselbe
  // Liste, und ihre Messwerte wechseln sich dann ab – ohne diese Zahl sähe
  // das nach wilden Sprüngen bei Speicher und Elementen aus.
  punkt.tab = tabKennung();
  // Welche Ansicht war offen? Steht bisher nur in der Spur – und die behält
  // zwanzig Einträge und ist nach einem Neustart weg. Über mehrere Abstürze
  // hinweg ließ sich damit nichts vergleichen. Am Messpunkt bleibt sie
  // erhalten, und der letzte Messwert vor einem Abbruch sagt dann, wo die
  // App stand, als sie starb.
  const ansicht = sichtbareAnsicht();
  if (ansicht) punkt.a = ansicht;
  if (grund === "start") {
    // Woher kam dieser Start? `p` ist der Grund, falls die App selbst neu
    // geladen hat. `nav` unterscheidet Neuladen von normalem Aufruf, und
    // `disc` sagt, ob der Browser den Tab wegen Speichermangel weggeräumt
    // hat – das ist der einzige Hinweis auf Speicher, den er herausrückt.
    if (geplant) punkt.p = geplant;
    // Welches Gerät? Handy und Rechner sterben aus ganz verschiedenen
    // Gründen – in den bisherigen Verläufen stand nie, welches es war.
    try {
      const ua = navigator.userAgent;
      punkt.ger = [/Android/.test(ua) ? "Android"
        : /iPhone|iPad/.test(ua) ? "iOS"
          : /Windows/.test(ua) ? "Windows"
            : /Mac/.test(ua) ? "Mac" : "?",
      /Edg\//.test(ua) ? "Edge" : /Chrome/.test(ua) ? "Chrome"
        : /Safari/.test(ua) ? "Safari" : "?",
      matchMedia("(display-mode: standalone)").matches ? "als App" : "im Browser",
      navigator.deviceMemory ? navigator.deviceMemory + " GB" : "",
      `${screen.width}×${screen.height}`].filter(Boolean).join(" · ");
    } catch (_) { /* egal */ }
    const nav = performance.getEntriesByType("navigation")[0];
    if (nav && nav.type) punkt.nav = nav.type;
    if (document.wasDiscarded) punkt.disc = 1;
    // Hat sich die vorige Seite ordentlich verabschiedet? `pagehide` läuft
    // bei jedem gewollten Ende – Neuladen, Weiterklicken, Schließen. Bei
    // einem Absturz läuft es nicht.
    //
    // Verglichen wird der Abschied mit dem *letzten Messwert*, nicht mit der
    // Uhr: Wer die App zumacht und drei Stunden später wieder aufmacht, hat
    // sich trotzdem ordentlich verabschiedet. Mit einer Frist von Sekunden
    // wäre genau das als Absturz durchgegangen. Und der Zettel liegt im
    // localStorage – sessionStorage verschwindet ausgerechnet dann, wenn die
    // App geschlossen wird, also im häufigsten sauberen Fall.
    try {
      // Zuerst fragen, ob nebenan schon einer läuft – danach meldet sich
      // dieser Tab selbst an und wäre nicht mehr von den anderen zu trennen.
      if (andererTabLebt(punkt.tab)) punkt.mehr = 1;
      const weg = Number(localStorage.getItem(DIAG_WEG_KEY) || 0);
      localStorage.removeItem(DIAG_WEG_KEY);
      const vorher = diagLesen();
      const letzte = vorher.length ? vorher[vorher.length - 1].t : 0;
      if (weg && weg + 2000 >= letzte) punkt.sauber = 1;
      // Lag die Seite im Hintergrund? Dann war es das Betriebssystem, nicht
      // die App. **Ohne Zeitvergleich**, anders als beim Abschied oben: Der
      // Vermerk verschwindet beim Zurückkommen, liegt er also noch da, war
      // der Hintergrund das Letzte, was passiert ist. Auf dem Schreibtisch
      // misst ein verborgener Tab gedrosselt weiter – ein Vergleich mit dem
      // letzten Messwert ginge dort schief.
      const hintergrund = Number(localStorage.getItem(DIAG_BG_KEY) || 0);
      localStorage.removeItem(DIAG_BG_KEY);
      if (!punkt.sauber && hintergrund) {
        punkt.bg = 1;
        // Wie lange lag sie dort? Fünf Minuten sind etwas anderes als
        // achtunddreißig Stunden, auch wenn beides kein Absturz ist.
        punkt.bgm = Math.max(0, Math.round((punkt.t - hintergrund) / 60000));
      }
      // Kein Abschied, kein gewolltes Neuladen, nicht vom Browser weggeräumt,
      // nicht im Hintergrund, und daneben lief auch kein zweiter Tab: Dann ist
      // die Sitzung abgebrochen. Danach holt die App zurück, was vorher offen
      // war – der Absturz soll nichts mehr kosten.
      absturzZuvor = !punkt.sauber && !punkt.bg && !punkt.mehr && !geplant
        && !document.wasDiscarded && vorher.length > 0;
    } catch (_) { /* egal */ }
  }
  // Erst hier anmelden – im Startfall hat `andererTabLebt` oben schon
  // gefragt, und vorher anzumelden hieße, sich selbst zu finden.
  punkt.tabs = tabsMelden(punkt.tab);
  const liste = diagLesen();
  liste.push(punkt);
  while (liste.length > DIAG_MAX) liste.shift();
  try { localStorage.setItem(DIAG_KEY, JSON.stringify(liste)); }
  catch (_) { /* Speicher voll – dann eben nicht */ }
  return punkt;
}

let diagTimer = null;

/* Die App lädt sich an einigen Stellen selbst neu – nach einem Server-Neustart
   etwa, oder nach dem Einspielen einer Sicherung. Im Verlauf sah das bisher
   aus wie ein Absturz: ein „start" wenige Sekunden nach dem letzten Messwert.
   Deshalb hinterlässt jedes gewollte Neuladen hier seinen Grund. */
const DIAG_GRUND_KEY = "bf_reload_grund";

/* Steckt der Anwender gerade in einer Arbeit, die ein Neuladen zerstört?

   Am 29.08.2026 im LEGO-Museum: Beim Scannen lud sich die App mehrmals
   von selbst neu. Ursache waren elf Update-Läufe an diesem Tag – jeder
   Neustart des Servers lässt jede offene Seite neu laden, und das ist auch
   richtig so. Falsch war der Zeitpunkt: Ein Foto, die erkannten Figuren und
   die gezogenen Rahmen sind danach weg, und die Arbeit fängt von vorn an.

   Ein Update kann warten. Die Arbeit von jemandem, der vor einer Vitrine
   steht, kann es nicht. */
function arbeitLaeuft() {
  // Eine Reihum-Suche mitten im Lauf – die abzubrechen kostet auch Anfragen
  // an einen kostenlos bereitgestellten Dienst.
  if (reihumLaeuft) return true;
  // Ein Foto liegt mit Ergebnissen auf dem Tisch.
  const vorschau = document.getElementById("scan-preview");
  const treffer = document.getElementById("scan-results");
  if (vorschau && !vorschau.hidden && treffer && treffer.children.length) {
    return true;
  }
  // Ein Fenster ist offen: Steckbrief, Katalogeintrag, Großansicht.
  if (document.getElementById("card-modal")
      || document.getElementById("kat-modal")) return true;
  const lb = document.getElementById("lightbox");
  if (lb && !lb.hidden) return true;
  return false;
}

let neuladenAusstehend = null;

function neuLadenMit(grund) {
  if (arbeitLaeuft()) {
    if (!neuladenAusstehend) {
      neuladenAusstehend = grund;
      spur("Neuladen verschoben: " + grund);
      showUpdateBar(true, tr("Neue Fassung bereit – wird geladen, sobald du "
        + "hier fertig bist."));
    }
    return;
  }
  try { sessionStorage.setItem(DIAG_GRUND_KEY, grund); } catch (_) { /* egal */ }
  location.reload();
}

/* Nach jedem Schritt nachsehen, ob der Weg jetzt frei ist. */
function neuladenNachholen() {
  if (!neuladenAusstehend || arbeitLaeuft()) return;
  const grund = neuladenAusstehend;
  neuladenAusstehend = null;
  neuLadenMit(grund);
}

function diagStarten() {
  if (diagTimer) return;
  // „start" markiert den Beginn einer Sitzung. Steht davor ein Messwert von
  // vor wenigen Sekunden, ist die Seite dazwischen weggewesen. Ob sie
  // abgestürzt ist oder ordentlich neu geladen wurde, steht daneben.
  let geplant = null;
  try {
    geplant = sessionStorage.getItem(DIAG_GRUND_KEY);
    sessionStorage.removeItem(DIAG_GRUND_KEY);
  } catch (_) { /* egal */ }
  diagMessen("start", geplant);
  diagTimer = setInterval(diagMessen, DIAG_TAKT);
  // Der Abschiedszettel. Läuft bei Neuladen, Weiterklicken und Schließen –
  // und ausgerechnet dann nicht, wenn der Browser die Seite abwürgt.
  addEventListener("pagehide", () => {
    try { localStorage.setItem(DIAG_WEG_KEY, String(Date.now())); }
    catch (_) { /* egal */ }
    // Lebenszeichen zurücknehmen, sonst gilt dieser Tab noch 90 Sekunden
    // als offen – und ein danach geöffneter zweiter Tab hielte ihn für
    // lebendig, obwohl er längst zu ist.
    try {
      const alle = tabsLesen();
      delete alle[tabKennung()];
      localStorage.setItem(DIAG_TABS_KEY, JSON.stringify(alle));
    } catch (_) { /* egal */ }
  });
  document.addEventListener("visibilitychange", () => {
    // Beide Richtungen: „im Hintergrund" ist der Zustand, in dem das
    // Betriebssystem einen Tab wegräumt – wenn der letzte Eintrag vor einem
    // Absturz „weg" heißt, war es nicht die App, die zu groß war.
    spur(document.hidden ? "in den Hintergrund" : "wieder da");
    try {
      if (document.hidden) localStorage.setItem(DIAG_BG_KEY, String(Date.now()));
      else localStorage.removeItem(DIAG_BG_KEY);
    } catch (_) { /* Speicher voll – dann eben ohne */ }
    if (!document.hidden) diagMessen("zurück");
  });
}

function diagZeitraum(ms) {
  const min = Math.round(ms / 60000);
  return min < 60 ? `${min} min` : `${Math.round(min / 60 * 10) / 10} h`;
}

/* Der Verlauf als Text – **eine** Quelle für Kopieren und Senden.
   Zwei getrennte Fassungen hätten früher oder später auseinandergelebt,
   und dann stimmte die Zusage „du siehst vorher, was rausgeht" nicht
   mehr. */
function diagText() {
  const liste = diagLesen();
  let bekannt = null;
  const zeilen = liste.map((p, i) => {
    const sprung = p.s && bekannt && p.s !== bekannt;
    if (p.s) bekannt = p.s;
    return [
      new Date(p.t).toLocaleString(dateLocale()),
      p.heap != null ? p.heap + " MB" : "–",
      p.knoten + " Elemente",
      // Geladene und Elemente zusammen: „304 Bilder" allein verriet nicht,
      // ob davon 36 oder alle im Speicher lagen.
      (p.geladen != null ? p.geladen + "/" + p.bilder + " Bilder geladen"
        : p.bilder + " Bilder"),
      // Erst die Fläche macht die Zahl deutbar: 12 Daumennägel oder 12
      // Plakate sind derselbe Zähler und ein Faktor 100 im Speicher.
      p.mpx ? p.mpx + " MPx entpackt" : "",
      // Was in dieser Sitzung abgeschaltet war – der Schlüssel zur
      // Halbiererei.
      p.aus ? "OHNE: " + p.aus : "",
      p.v ? "v" + p.v : "", p.d && p.d !== "klassisch" ? p.d : "",
      p.sch ? "🐢 schonend" : "",
      p.g || "",
      // Nur beim Start belegt: Woher kam er?
      p.disc ? "vom Browser weggeräumt" : "", p.p ? "geplant: " + p.p : "",
      // Der allererste Eintrag hat keinen Vorgänger, über dessen Ende sich
      // etwas sagen ließe. Er stand trotzdem als „OHNE ABSCHIED" da – die
      // Zählung überspringt ihn längst, die Anzeige tat es nicht.
      i > 0 && p.g === "start" && !p.p && !p.disc
        ? (p.sauber ? "ordentlich beendet"
          : p.mehr ? "weiterer Tab"
          // Im Hintergrund geholt sieht im Verlauf genauso aus wie ein
          // Absturz – bis auf diese Zeile. Sie ist der Unterschied zwischen
          // „da stimmt etwas nicht" und „so arbeitet das Betriebssystem".
          : p.bg ? "im Hintergrund weggeräumt"
            + (p.bgm ? " (nach " + diagZeitraum(p.bgm * 60000) + ")" : "")
          : "OHNE ABSCHIED") : "",
      // Teilen sich mehrere Tabs den Verlauf, wechseln sich ihre Messwerte
      // ab – dann gehören Speicher und Elemente nicht zu einer Sitzung.
      p.tabs > 1 ? p.tabs + " Tabs offen" : "",
      p.a ? "▸ " + p.a : "",
      p.nav && p.g === "start" ? "nav=" + p.nav : "",
      p.ger || "",
      p.fremd ? "FREMD: " + p.fremd : "",
      // Server-Neustart dort, wo seine Startzeit springt
      sprung ? "SERVER NEU GESTARTET" : "",
    ].filter(Boolean).join("  ·  ");
  });
  // Die Spur kommt mit: Sie sagt, was zwischen zwei Messwerten passiert
  // ist – und das ist bei einem Absturz die eigentliche Frage.
  const spuren = spurLesen().map((e) =>
    new Date(e.t).toLocaleString(dateLocale()) + "  ·  " + e.w);
  const text = "Nupplo – Speicher-Verlauf\n" + zeilen.join("\n")
    + (spuren.length ? "\n\nSpur (was zuletzt passierte)\n"
      + spuren.join("\n") : "");
  return text;
}

/* ---------------------------------------------------- Fehlerbericht senden

   Der Knopf erscheint **nur nach einem erkannten Absturz** – ohne Absturz
   gibt es nichts zu melden. Vor dem Senden bekommt man wortwörtlich zu
   sehen, was rausgeht: derselbe Text, den auch „Verlauf kopieren" liefert,
   aus derselben Funktion. Danach wird der Verlauf hier gelöscht, damit
   derselbe Absturz nicht dreimal ankommt.                                  */

let diagAbsturzZahl = 0;        // was der letzte Bericht gezählt hat
let diagAbsturzOrte = "";       // „scan (2×), collection"
let diagKannSenden = null;      // null = noch nicht gefragt

async function diagSendenMoeglich() {
  if (diagKannSenden !== null) return diagKannSenden;
  try {
    const d = await api("/diag/report");
    diagKannSenden = !!d.can_send;
  } catch (_) {
    // Ältere Instanz oder Endpunkt nicht erreichbar: dann eben kopieren.
    diagKannSenden = false;
  }
  return diagKannSenden;
}

async function diagBerichtSenden() {
  const text = diagText();
  const senden = await diagSendenMoeglich();
  const ov = $("figinfo-overlay");        // dasselbe Fenster wie der Steckbrief
  const body = $("figinfo-body");
  $("figinfo-head").textContent = senden
    ? tr("🐞 Das geht an den Hub") : tr("🐞 Das ist dein Bericht");
  body.innerHTML = `
    <p class="search-hint">${esc(senden
      ? tr("Genau dieser Text wird übertragen – nichts darüber hinaus. "
           + "Keine Artikel, keine Namen, keine Preise.")
      : tr("Diese Instanz hat keinen Berichts-Token hinterlegt. Kopier den "
           + "Text und schick ihn dem, der die Instanz betreut."))}</p>
    <pre class="code-block" style="max-height:40vh;overflow:auto;white-space:pre-wrap">${esc(text)}</pre>
    <div class="fi-actions btn-grid">
      <button class="mini-btn add" data-diag-ok>${esc(senden
        ? tr("Senden") : tr("📋 Kopieren"))}</button>
      <button class="mini-btn" data-diag-ab>${esc(tr("Abbrechen"))}</button>
    </div>`;
  ov.hidden = false;
  document.body.style.overflow = "hidden";

  body.querySelector("[data-diag-ab]").addEventListener(
    "click", steckbriefSchliessen);
  const ok = body.querySelector("[data-diag-ok]");
  ok.addEventListener("click", async () => {
    ok.disabled = true;
    if (!senden) {
      await kopieren(text, tr("Bericht kopiert ✔"));
      steckbriefSchliessen();
      return;
    }
    try {
      await api("/diag/report", { method: "POST", body: {
        payload: text, crashes: diagAbsturzZahl, views: diagAbsturzOrte } });
      // Erst nach dem Ja des Hubs löschen. Umgekehrt wäre der Bericht weg
      // und nirgends angekommen.
      localStorage.removeItem(DIAG_KEY);
      localStorage.removeItem(DIAG_SPUR_KEY);
      steckbriefSchliessen();
      renderDiag();
      toast(tr("Bericht gesendet – danke! 🐞"));
    } catch (e) {
      toast(e.message);
      ok.disabled = false;
    }
  });
}

function renderDiag() {
  const box = $("diag-box");
  if (!box) return;
  const liste = diagLesen();
  const zus = $("diag-summary");
  const chart = $("diag-chart");
  const sendeBox = $("diag-send-box");
  if (liste.length < 2) {
    zus.textContent = tr("Noch keine Messwerte – die erste Messung kommt "
      + "innerhalb einer Minute.");
    chart.innerHTML = "";
    // Auch hier ausblenden, nicht nur weiter unten: Nach dem Senden ist der
    // Verlauf leer, und der Weg führt genau durch diesen frühen Ausstieg.
    // Der Knopf blieb sonst stehen und lud zum zweiten Senden desselben,
    // nicht mehr vorhandenen Absturzes ein.
    if (sendeBox) sendeBox.hidden = true;
    diagAbsturzZahl = 0;
    diagAbsturzOrte = "";
    return;
  }
  const heaps = liste.map((p) => p.heap).filter((x) => x != null);
  const letzte = liste[liste.length - 1];
  // Ein Neustart kurz nach dem letzten Messwert heißt: Die Seite war weg.
  // Warum, steht am Eintrag – gewolltes Neuladen der App zählt nicht als
  // Absturz, sonst hätte jeder Server-Neustart wie einer ausgesehen.
  let abbruch = 0, geplant = 0, weggeraeumt = 0, serverNeu = 0, sauber = 0;
  let imHintergrund = 0, bgDauern = [];
  // Auf welcher Ansicht stand die App, als sie starb? Gezählt wird die des
  // *letzten Messwerts davor* – der Starteintrag selbst nennt die Ansicht
  // nach dem Neustart und damit die falsche.
  const absturzAnsichten = {};
  // Verglichen wird mit der zuletzt *bekannten* Startzeit: Direkt nach einem
  // Neuladen steht sie noch nicht fest, der Eintrag hat dort kein `s`.
  let letzterServer = null;
  for (let i = 0; i < liste.length; i++) {
    const p = liste[i], vor = liste[i - 1];
    if (p.s) {
      if (letzterServer && p.s !== letzterServer) serverNeu++;
      letzterServer = p.s;
    }
    if (!i || p.g !== "start") continue;
    // Die Frist von 90 Sekunden ist weg: Sie war nur der Notbehelf, solange
    // es den Abschiedszettel nicht gab. Ein Absturz um 21:08, bemerkt beim
    // Wiederöffnen um 21:16, fiel damit durchs Raster.
    if (p.disc) weggeraeumt++;
    else if (p.p) geplant++;
    else if (p.sauber) sauber++;       // von Hand neu geladen o. Ä.
    // Im Hintergrund vom Betriebssystem geholt. Zählt getrennt, nicht als
    // Absturz – sonst steht hier wieder eine Spur, die es nicht gibt.
    else if (p.bg) { imHintergrund++; if (p.bgm) bgDauern.push(p.bgm); }
    // Ein zweiter Tab neben einem laufenden ersten ist kein Absturz. Er hat
    // keinen eigenen Abschiedszettel, weil der allen Tabs gemeinsam gehört –
    // früher zählte er deshalb als Abbruch und blähte die Statistik auf.
    else if (p.mehr) continue;
    // Fallschirm für Verläufe aus einer Zeit ohne Tab-Kennung: ein Aufruf
    // lange nach dem letzten Messwert war schon immer verdächtig harmlos.
    else if (p.nav === "navigate" && !p.tab && p.t - vor.t >= 90000) continue;
    // Abgestürzt heißt: die Seite war weg, ohne sich zu verabschieden.
    else {
      abbruch++;
      const wo = vor && vor.a;
      if (wo) absturzAnsichten[wo] = (absturzAnsichten[wo] || 0) + 1;
    }
  }
  const teile = [
    tr("{n} Messwerte über {zeit}", { n: liste.length,
      zeit: diagZeitraum(letzte.t - liste[0].t) }),
  ];
  if (heaps.length) {
    teile.push(tr("JS-Speicher jetzt {jetzt} MB (von {min} bis {max}, "
      + "Grenze {limit} MB)", { jetzt: letzte.heap, min: Math.min(...heaps),
      max: Math.max(...heaps), limit: letzte.limit || "?" }));
  } else {
    teile.push(tr("Dieser Browser gibt den Speicherstand nicht preis – "
      + "gemessen werden nur Elemente und Bilder."));
  }
  teile.push(tr("{n} Elemente, {b} Bilder", { n: letzte.knoten, b: letzte.bilder }));
  // Gerät aus dem jüngsten Sitzungsbeginn – steht nur dort.
  for (let i = liste.length - 1; i >= 0; i--) {
    if (liste[i].ger) { teile.push("📱 " + liste[i].ger); break; }
  }
  // Wie lange lief eine Sitzung, bevor sie abbrach? Bei zwei Abstürzen
  // hintereinander mit derselben Dauer wäre das ein Muster, kein Zufall.
  const dauern = [];
  for (let i = 1; i < liste.length; i++) {
    const p2 = liste[i];
    // `bg` gehört hier genauso ausgenommen wie der Rest: Eine Sitzung, die
    // achtunddreißig Stunden im Hintergrund lag, verzerrt jede Aussage über
    // die Laufzeit vor einem Absturz.
    if (p2.g !== "start" || p2.p || p2.disc || p2.sauber || p2.bg) continue;
    for (let j = i - 1; j >= 0; j--) {
      if (liste[j].g === "start") {
        dauern.push(Math.round((p2.t - liste[j].t) / 60000));
        break;
      }
    }
  }
  if (dauern.length) {
    teile.push(tr("⏱ Abgestürzt nach {liste} Minuten Laufzeit.",
      { liste: dauern.join(", ") }));
  }
  // Der Sende-Knopf hängt daran: ohne Absturz gibt es nichts zu melden.
  diagAbsturzZahl = abbruch;
  if (sendeBox) sendeBox.hidden = !abbruch;
  if (abbruch) {
    teile.push(tr("⚠️ {n}× brach die Seite ab, ohne sich zu verabschieden – "
      + "das ist ein echter Absturz.", { n: abbruch }));
    // Häufen sie sich auf einer Ansicht? Genau die Frage ließ sich vorher
    // nicht beantworten, weil die Ansicht nur in der Spur stand – und die
    // ist nach einem Neustart weg.
    const wo = Object.entries(absturzAnsichten)
      .sort((a, b) => b[1] - a[1])
      .map(([name, n]) => n > 1 ? `${name} (${n}×)` : name);
    diagAbsturzOrte = wo.join(", ");
    if (wo.length) {
      teile.push(tr("↳ zuletzt offen war dabei: {liste}",
        { liste: diagAbsturzOrte }));
    }
  }
  if (sauber) {
    teile.push(tr("🔄 {n}× wurde die Seite von Hand neu geladen – kein "
      + "Absturz.", { n: sauber }));
  }
  if (weggeraeumt) {
    teile.push(tr("🧹 {n}× hat der Browser den Tab weggeräumt – das tut er "
      + "bei Speichermangel.", { n: weggeraeumt }));
  }
  if (imHintergrund) {
    // Die längste Liegezeit statt eines Durchschnitts: Sie sagt, ob es um
    // Minuten oder um Tage ging, und ein Mittelwert aus beidem sagt nichts.
    const laengste = bgDauern.length ? Math.max(...bgDauern) : 0;
    teile.push(tr("💤 {n}× lag die App im Hintergrund, als sie verschwand – "
      + "das holt sich das Betriebssystem zurück, kein Absturz.",
      { n: imHintergrund })
      + (laengste ? " " + tr("Am längsten: {zeit}.",
        { zeit: diagZeitraum(laengste * 60000) }) : ""));
  }
  if (geplant) {
    teile.push(tr("↻ {n}× hat die App selbst neu geladen (z. B. nach einem "
      + "Server-Neustart) – das ist kein Absturz.", { n: geplant }));
  }
  if (serverNeu) {
    teile.push(tr("🖥 {n}× ist der Server in dieser Zeit neu gestartet.",
      { n: serverNeu }));
  }
  zus.innerHTML = teile.map(esc).join("<br>");

  // Verlauf zeichnen – dieselbe Sprache wie die Preiskurven
  const werte = liste.map((p) => p.heap != null ? p.heap : p.knoten / 100);
  const w = 560, h = 90, padX = 8, padT = 8, padB = 16;
  const hi = Math.max(...werte, 1), lo = Math.min(...werte, 0);
  const x = (i) => padX + (i / Math.max(1, werte.length - 1)) * (w - 2 * padX);
  const y = (v) => padT + (1 - (v - lo) / Math.max(0.001, hi - lo)) * (h - padT - padB);
  const linie = werte.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  const marken = liste.map((p, i) => p.g === "start" && i
    ? `<line x1="${x(i).toFixed(1)}" y1="${padT}" x2="${x(i).toFixed(1)}"`
      + ` y2="${h - padB}" class="hist-grid"/>` : "").join("");
  chart.innerHTML = `
  <svg viewBox="0 0 ${w} ${h}" class="diag-svg" role="img"
       aria-label="${esc(tr("Speicher-Verlauf"))}">
    ${marken}
    <polyline points="${linie}" fill="none" stroke="var(--chart-new)"
              stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
    <text x="${padX}" y="${padT + 8}" class="hist-label">${esc(String(Math.round(hi)))}</text>
    <text x="${padX}" y="${h - padB - 2}" class="hist-label">${esc(String(Math.round(lo)))}</text>
  </svg>
  <div class="price-note">${esc(tr("Senkrechte Linien: hier begann eine neue "
    + "Sitzung. Steht darüber kein Grund, kam sie ohne Zutun – dann ist der "
    + "Tab abgestürzt."))}</div>`;

  // Die letzten Ereignisse. Zwischen zwei Messwerten liegen 30 Sekunden –
  // ein Absturz wartet darauf nicht. Hier steht, was zuletzt lief.
  const spuren = spurLesen();
  if (spuren.length) {
    chart.innerHTML += `<div class="diag-spur">
      <b>${esc(tr("Zuletzt passiert"))}</b><br>
      ${spuren.slice(-10).reverse().map((e) =>
    `${esc(new Date(e.t).toLocaleTimeString(dateLocale()))} · ${esc(e.w)}`)
    .join("<br>")}</div>`;
  }
}

/* ------------------------------------------- Benachrichtigung aufs Gerät

   Web-Push von der eigenen Instanz. Zustellen muss der Push-Dienst des
   Browser-Herstellers – anders geht es nicht –, deshalb steht in der Meldung
   nur, *dass* etwas passiert ist. Der Weg führt ausdrücklich **nicht** über
   den Tausch-Hub: Fehler sind Sache dieser Instanz. */

/* base64url → Bytes, wie `applicationServerKey` es verlangt. */
function b64Bytes(b64) {
  const voll = (b64 + "=".repeat((4 - b64.length % 4) % 4))
    .replace(/-/g, "+").replace(/_/g, "/");
  const roh = atob(voll);
  return Uint8Array.from(roh, (c) => c.charCodeAt(0));
}

let pushState = null;

async function eigenesAbo() {
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) return null;
  const reg = await navigator.serviceWorker.ready;
  return reg.pushManager.getSubscription();
}

async function loadPushCard() {
  const box = $("push-box");
  if (!box) return;
  // Ohne HTTPS gibt es keine Push-Berechtigung – dann die Karte gar nicht
  // erst zeigen, statt einen Knopf anzubieten, der nur scheitern kann.
  const geht = window.isSecureContext && "serviceWorker" in navigator
    && "PushManager" in window && "Notification" in window;
  try {
    pushState = await api("/push");
  } catch (_) { pushState = null; }
  box.hidden = !(geht && pushState && pushState.available);
  if (box.hidden) return;
  const abo = await eigenesAbo();
  const an = !!abo;
  $("push-state").textContent = an
    ? tr("Auf diesem Gerät eingeschaltet · {n} Gerät(e) insgesamt",
      { n: pushState.devices.length })
    : (Notification.permission === "denied"
      ? tr("Der Browser hat Benachrichtigungen für diese Seite blockiert – "
        + "das lässt sich nur in seinen Einstellungen zurücknehmen.")
      : tr("Auf diesem Gerät aus."));
  $("btn-push-on").hidden = an || Notification.permission === "denied";
  $("btn-push-off").hidden = !an;
  $("btn-push-test").hidden = !pushState.devices.length;
}

async function pushEinschalten() {
  const out = $("push-out");
  out.hidden = false;
  out.textContent = tr("Wird eingerichtet …");
  try {
    const erlaubt = await Notification.requestPermission();
    if (erlaubt !== "granted") {
      out.textContent = tr("Ohne Erlaubnis des Browsers geht es nicht.");
      loadPushCard();
      return;
    }
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: b64Bytes(pushState.key),
    });
    await api("/push/subscribe", { method: "POST",
      body: { subscription: sub.toJSON() } });
    out.textContent = tr("Eingeschaltet ✔");
  } catch (e) {
    out.textContent = e.message;
  }
  loadPushCard();
}

async function pushAusschalten() {
  const out = $("push-out");
  out.hidden = false;
  try {
    const abo = await eigenesAbo();
    if (abo) {
      // Erst beim Server abmelden, dann im Browser: Andersherum wäre die
      // Adresse weg, bevor der Server sie löschen konnte – der Eintrag
      // bliebe als Leiche stehen.
      await api("/push/unsubscribe", { method: "POST",
        body: { endpoint: abo.endpoint } });
      await abo.unsubscribe();
    }
    out.textContent = tr("Ausgeschaltet.");
  } catch (e) { out.textContent = e.message; }
  loadPushCard();
}

/* Liegt ein Token, hat das Eingabefeld nichts mehr zu suchen: Es stünde
   leer da und lüde dazu ein, versehentlich zu überschreiben. Stattdessen der
   maskierte Stand und die beiden Wege weiter – ersetzen oder entfernen. */
let githubFeldOffen = false;

function zeigeGithubToken(maskiert) {
  const stand = $("github-token-state");
  if (!stand) return;
  const hat = !!maskiert;
  const feldZeigen = !hat || githubFeldOffen;
  stand.textContent = hat
    ? tr("Gespeichert: {wert}", { wert: maskiert })
    : tr("Kein Token hinterlegt – die App kann keine Issues anlegen.");
  $("github-token-input").hidden = !feldZeigen;
  $("btn-github-token").hidden = !feldZeigen;
  $("btn-github-replace").hidden = !hat || githubFeldOffen;
  $("btn-github-del").hidden = !hat;
  // Ohne Token gibt es nichts zu prüfen.
  $("btn-github-test").hidden = !hat;
}

/* ------------------------------------------------------- Benachrichtigungen */
/* Hinweise auf dem Startbildschirm, die stehen bleiben, bis sie jemand
   wegklickt – etwa wenn BrickLink eine Nummer der Sammlung ändert. */

async function loadNotifications() {
  try {
    const data = await api("/notifications");
    renderNotifications(data.items || []);
  } catch (_) { /* Hinweise dürfen den Start nie blockieren */ }
}

function renderNotifications(items) {
  const box = $("notifications");
  if (!box) return;
  box.innerHTML = "";
  items.forEach((n) => {
    const card = document.createElement("div");
    card.className = "notice-card";
    card.innerHTML = `
      <button class="notice-close" data-close="${n.id}"
              title="Hinweis entfernen" aria-label="Hinweis entfernen">✕</button>
      <div class="notice-title">🔔 ${esc(tr(n.title))}</div>
      ${n.body ? `<p class="notice-body">${esc(tr(n.body))}</p>` : ""}
      ${n.kind === "error"
        ? `<button class="btn btn-primary" data-goto-errors>Fehlerbericht öffnen</button>`
        : n.kind === "sicherheit"
        ? `<button class="btn btn-primary" data-goto-2fa>${esc(tr("Zwei-Faktor einschalten"))}</button>`
        // Zusammenführen und Nummern umstellen ändern die ganze Instanz –
        // das bleibt Admins und Sammlerprofis vorbehalten.
        : (n.kind === "dublette" || n.new_item_id) && !darfPflegen()
        ? `<p class="notice-hint">${esc(tr("Das kann ein Admin oder Sammlerprofi übernehmen."))}</p>`
        : n.kind === "dublette" ? `
          <p class="notice-body">${esc(tr("Zusammenführen?"))}</p>
          <div class="notice-wahl">
            <button class="btn btn-primary" data-merge="${n.id}" data-modus="ersetzen">
              ${esc(tr("Ein Exemplar"))}</button>
            <button class="btn" data-merge="${n.id}" data-modus="zusammen">
              ${esc(tr("Zwei Exemplare"))}</button>
          </div>
          <p class="notice-hint">${esc(tr("„Ein Exemplar“ heißt: derselbe "
            + "Kasten, zweimal erfasst. „Zwei Exemplare“ addiert die "
            + "Stückzahlen."))}</p>`
        : n.new_item_id ? `<button class="btn btn-primary notice-apply"
          data-apply="${n.id}">Nummer übernehmen</button>` : ""}`;
    box.appendChild(card);
  });

  box.querySelectorAll("[data-merge]").forEach((b) => {
    b.addEventListener("click", async () => {
      box.querySelectorAll("[data-merge]").forEach((x) => { x.disabled = true; });
      try {
        const r = await api(`/notifications/${b.dataset.merge}/merge`,
          { method: "POST", body: { modus: b.dataset.modus } });
        toast(r.modus === "zusammen"
          ? tr("Zusammengeführt – Stückzahlen addiert ✔")
          : tr("Zusammengeführt ✔"));
        loadNotifications();
        sammlungAuffrischen();
      } catch (e) {
        toast(e.message);
        box.querySelectorAll("[data-merge]").forEach((x) => { x.disabled = false; });
      }
    });
  });

  // Direkt zur Stelle springen, statt den Weg zu beschreiben.
  box.querySelectorAll("[data-goto-2fa]").forEach((b) => {
    b.addEventListener("click", () => $("whoami").click());
  });
  box.querySelectorAll("[data-goto-errors]").forEach((b) => {
    b.addEventListener("click", async () => {
      showTab("settings");
      await new Promise((r) => setTimeout(r, 300));
      const karte = $("errors-card");
      if (!karte) return;
      karte.classList.remove("collapsed");
      karte.scrollIntoView({ block: "start", behavior: "smooth" });   // Die Karte ist rund 2000 px hoch – mittig lag die Fehlerliste über dem Bildschirm.
    });
  });

  box.querySelectorAll("[data-close]").forEach((b) => {
    b.onclick = async () => {
      await api(`/notifications/${b.dataset.close}`, { method: "DELETE" });
      loadNotifications();
    };
  });
  box.querySelectorAll("[data-apply]").forEach((b) => {
    b.onclick = async () => {
      b.disabled = true;
      b.textContent = tr("Wird übernommen …");
      try {
        const res = await api(`/notifications/${b.dataset.apply}/apply`,
          { method: "POST" });
        toast(tr("Neue Nummer {id} übernommen", { id: res.new_item_id }));
        loadNotifications();
        sammlungAuffrischen();
      } catch (e) {
        toast(e.message || "Hat nicht geklappt");
        b.disabled = false;
        b.textContent = tr("Nummer übernehmen");
      }
    };
  });
}

/* ---------------------------------------------------------------- Preisgebiet */
let priceRegionState = null;

function renderPriceRegion() {
  const s = priceRegionState;
  if (!s) return;
  const status = $("price-region-status");
  const run = $("price-region-run");
  if (!s.can_fetch) {
    // Was fehlt, sagt schon die Zeile unter „Preise holen von“. Zweimal
    // dasselbe auf einer Karte liest sich wie zwei Probleme.
    status.textContent = "";
    run.hidden = true;
    return;
  }
  if (s.pending > 0) {
    status.innerHTML = "⚠️ <b>" + esc(tr("{n} Artikel", { n: s.pending }))
      + "</b> " + esc(tr("haben noch Preise aus einem anderen Gebiet. "
        + "Umrechnen holt sie neu, bei vielen Artikeln in mehreren Durchgängen."));
    run.hidden = false;
  } else {
    status.textContent = tr("✅ Alle Preise stammen aus dem eingestellten Gebiet.");
    run.hidden = true;
  }

  // Getrennt davon: Artikel, die (noch) gar keinen Preis haben.
  const mStatus = $("price-missing-status");
  const mRun = $("price-missing-run");
  if (s.missing > 0) {
    mStatus.hidden = false;
    mStatus.innerHTML = "⚠️ <b>" + esc(s.missing === 1 ? tr("1 Artikel")
      : tr("{n} Artikel", { n: s.missing })) + "</b> "
      + esc(tr("hat/haben noch keinen Preis, oft weil dort nichts verkauft "
        + "wurde. Ein neuer Abruf versucht es noch einmal."));
    mRun.hidden = false;
  } else {
    mStatus.hidden = true;
    mRun.hidden = true;
  }
}

/* Auswahlliste füllen. Die Namen der Gebiete und Währungen kommen vom
   Server auf Deutsch – also durch denselben Katalog wie alles andere. */
function fuelleAuswahl(sel, optionen, gewaehlt) {
  sel.innerHTML = optionen.map((o) =>
    `<option value="${esc(o.value)}"${o.value === gewaehlt ? " selected" : ""}>`
    + `${esc(tr(o.label))}</option>`).join("");
}

async function loadPriceRegion() {
  try {
    const s = await api("/settings/price_region");
    priceRegionState = s;
    fuelleAuswahl($("price-region"), s.options, s.region);
    fuelleAuswahl($("price-currency"), s.currencies, s.currency);
    setCurrency(s.currency);
    renderPriceRegion();
  } catch (e) { /* Karte bleibt leer */ }
}

async function savePriceRegion(region, waehrung) {
  const sel = $("price-region");
  const wsel = $("price-currency");
  sel.disabled = wsel.disabled = true;
  try {
    const body = { region };
    if (waehrung) body.currency = waehrung;
    const res = await api("/settings/price_region", { method: "POST", body });
    priceRegionState.region = res.region;
    priceRegionState.currency = res.currency;
    priceRegionState.pending = res.pending;
    sel.value = res.region;          // Anzeige an den Server angleichen
    wsel.value = res.currency;
    setCurrency(res.currency);
    renderPriceRegion();
    toast(res.pending > 0
      ? tr("Gespeichert – {n} Artikel neu zu berechnen", { n: res.pending })
      : tr("Gespeichert ✔"));
    if (!$("view-collection").hidden) sammlungAuffrischen();
  } catch (e) {
    toast(e.message);
    loadPriceRegion();               // Auswahl zurück auf den echten Stand
  } finally {
    sel.disabled = wsel.disabled = false;
  }
}

/* Preisquelle: eigener BrickLink-Schlüssel oder der Tagesabzug des Hubs.
   Seit 3.9.17 entscheidet allein der Schlüssel (entweder – oder). Beim Hub
   verlässt keine Nummer die Instanz – geholt wird der ganze Abzug des
   Gebiets, nachgeschlagen wird hier. */
function renderPreisquelle(s) {
  state.preisquelle = s.quelle;
  angeboteHinweis();
  const mitSchluessel = s.quelle !== "hub";
  $("preisabruf-wahl").hidden = !mitSchluessel;
  $("geraet-limit-wahl").hidden = $("preisabruf-status").hidden = !(mitSchluessel && state.desktop);
  if (mitSchluessel && state.desktop) preisabrufStatus();
  $("preisabruf-stunden").value = s.abruf_stunden || 24;
  // Ohne Schlüssel sagen, wozu er gut wäre und wie man ihn bekommt.
  $("bl-zugang-hub").hidden = mitSchluessel;
  const hilfe = $("preisquelle-hilfe");
  const st = $("preisquelle-status");
  if (mitSchluessel) {
    hilfe.textContent = tr("Nupplo holt alle Preise mit deinem eigenen "
      + "Schlüssel bei BrickLink. Wie oft, legst du hier fest.");
    st.textContent = "";
    return;
  }
  hilfe.textContent = tr("Ohne eigenen Schlüssel kommen die Preise vom "
    + "Nupplo-Preisdienst, nur für Star Wars und Herr der Ringe. Bei allem "
    + "anderen steht ein Link zu BrickLink.");
  const g = Object.values(s.gebiete || {})[0];
  st.textContent = s.saetze > 0
    ? tr("{n} Preise vom Preisdienst, Stand {datum}.", { n: s.saetze,
      datum: g && g.geholt_am
        ? new Date(g.geholt_am * 1000).toLocaleDateString() : "–" })
    : tr("Noch keine Preise vom Preisdienst geladen.");
}

async function loadPreisquelle() {
  try { renderPreisquelle(await api("/settings/preisquelle")); }
  catch (_) { /* Karte bleibt ohne Status */ }
}

/* Statuszeile in Nupplo für Windows: „412 von 430 Preisen aktuell · heute
   860 Abrufe · zuletzt …“, dazu das Tageslimit des Geräts. */
function preisabrufStatusZeigen(s) {
  $("geraet-limit").value = s.limit;
  const teile = [tr("{a} von {g} Preisen aktuell", { a: s.aktuell, g: s.gesamt }),
    tr("heute {n} von {limit} Abrufen", { n: s.heute, limit: s.limit })];
  // Geteilt über die SE (25.11.2026): was die anderen Geräte mit demselben
  // Schlüssel heute abgerufen haben.
  if (s.geteilt && s.geteilt.geraete) {
    teile.push(tr("andere Geräte heute {n}", { n: s.geteilt.andere }));
  }
  if (s.zuletzt) teile.push(tr("zuletzt {wann}", { wann: new Date(s.zuletzt * 1000).toLocaleString() }));
  let text = teile.join(" · ");
  if (s.bricklink_limit) text += " · " + tr("BrickLink meldet das Tageslimit, morgen geht es weiter.");
  else if (!s.frei && s.geteilt && s.heute < s.limit) text += " · " + tr("Deine Geräte haben heute zusammen genug abgerufen, morgen geht es weiter.");
  else if (!s.frei) text += " · " + tr("Tageslimit erreicht, morgen geht es weiter.");
  $("preisabruf-status").textContent = text;
}

async function preisabrufStatus() {
  try { preisabrufStatusZeigen(await api("/preisabruf")); }
  catch (_) { $("preisabruf-status").hidden = true; }
}

async function saveGeraetLimit() {
  const n = parseInt($("geraet-limit").value, 10);
  if (!(n >= 100 && n <= 5000)) {
    toast(tr("Bitte 100 bis 5000 Abrufe."));
    return;
  }
  const btn = $("btn-geraet-limit");
  btn.disabled = true;
  try {
    preisabrufStatusZeigen(await api("/preisabruf/limit", { method: "POST", body: { n } }));
    toast(tr("Gespeichert ✔"));
  } catch (e) {
    toast(e.message);
  } finally {
    btn.disabled = false;
  }
}

async function savePreisabruf() {
  const sel = $("btn-preisabruf");
  const stunden = parseInt($("preisabruf-stunden").value, 10);
  if (!(stunden >= 1 && stunden <= 720)) {
    toast(tr("Bitte 1 bis 720 Stunden."));
    return;
  }
  sel.disabled = true;
  try {
    renderPreisquelle(await api("/settings/preisabruf", { method: "POST",
      body: { stunden } }));
    toast(tr("Gespeichert ✔"));
  } catch (e) {
    toast(e.message);
    loadPreisquelle();
  } finally {
    sel.disabled = false;
  }
}

/* ------------------------------------------------- Bilder auf der Instanz */

async function loadImagesStatus() {
  const status = $("images-status");
  const btn = $("btn-images-fetch");
  if (!status) return;
  try {
    const s = await api("/images/status");
    const da = s.total - s.pending;
    status.textContent = s.pending > 0
      ? tr("{n} von {max} Bildern liegen hier – {rest} fehlen noch.",
        { n: da, max: s.total, rest: s.pending })
      : (s.total > 0
        ? tr("Alle {n} Bilder liegen auf der Instanz ✔", { n: s.total })
        : tr("Noch keine Artikel mit Bild."));
    btn.hidden = s.pending === 0;
  } catch (_) { status.textContent = ""; btn.hidden = true; }
}

/* „Nichts zu tun“ stimmte nicht, wenn noch etwas offen war, sich aber gerade
   nichts holen ließ (Dienst weg, kein Treffer) – die Statuszeile daneben
   nannte die offenen Artikel (Gesamttest 26.09.2026). */
function nichtsGeholt(offen) {
  return tr("Gerade ließ sich nichts holen – {n} bleiben offen. Später noch "
    + "einmal versuchen.", { n: offen });
}

/* Holt in Häppchen und zeigt den Fortschritt – jedes Bild ist ein Abruf beim
   CDN, alles auf einmal wäre bei einer großen Sammlung unhöflich. */
async function fetchImages() {
  const btn = $("btn-images-fetch");
  btn.disabled = true;
  let total = 0, offen = 0;
  try {
    for (let runde = 0; runde < 200; runde += 1) {
      const res = await api("/images/fetch?limit=25", { method: "POST" });
      total += res.fetched;
      offen = res.remaining || 0;
      btn.textContent = tr("🖼 {n} geholt, {rest} offen …",
        { n: total, rest: res.remaining });
      // Nichts mehr offen – oder eine ganze Runde ohne einen einzigen
      // Treffer: Dann helfen weitere Versuche auch nicht.
      if (!res.remaining || !res.fetched) break;
    }
    toast(total ? tr("{n} Bilder geholt ✔", { n: total })
      : offen ? nichtsGeholt(offen) : tr("Nichts zu tun"));
  } catch (e) {
    toast(e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = tr("🖼 Bilder jetzt holen");
    loadImagesStatus();
    if (!$("view-collection").hidden) sammlungAuffrischen();
  }
}

/* Rechnet in Häppchen um und zeigt den Fortschritt. */
async function recalcPrices() {
  const btn = $("btn-price-recalc");
  btn.disabled = true;
  let total = 0, offen = 0;
  try {
    for (let round = 0; round < 40; round += 1) {
      const res = await api("/prices/refresh_region?limit=20",
        { method: "POST" });
      total += res.updated;
      offen = res.remaining || 0;
      priceRegionState.pending = res.remaining;
      btn.textContent = tr("🔄 {n} umgerechnet, {rest} offen …",
        { n: total, rest: res.remaining });
      if (res.failed && res.failed.length) {
        toast(tr("{n} übersprungen: {grund}",
      { n: res.failed.length, grund: res.failed[0].error }));
      }
      if (!res.remaining || !res.updated) break;
    }
    toast(total ? tr("{n} Artikel umgerechnet ✔", { n: total })
      : offen ? nichtsGeholt(offen) : tr("Nichts zu tun"));
  } catch (e) {
    toast(e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = tr("🔄 Preise jetzt umrechnen");
    renderPriceRegion();
    if (!$("view-collection").hidden) sammlungAuffrischen();
  }
}

/* Ruft preislose Artikel erneut ab – jetzt mit Rückfall Europa → weltweit. */
async function fillMissingPrices() {
  const btn = $("btn-price-fill");
  btn.disabled = true;
  let total = 0, filled = 0, offen = 0;
  try {
    for (let round = 0; round < 40; round += 1) {
      const res = await api("/prices/refresh_missing?limit=20",
        { method: "POST" });
      total += res.updated;
      filled += res.filled;
      offen = res.remaining || 0;
      priceRegionState.missing = res.remaining;
      btn.textContent = tr("🔄 {n} gefunden, {rest} offen …",
        { n: filled, rest: res.remaining });
      if (res.failed && res.failed.length) {
        toast(tr("{n} übersprungen: {grund}",
      { n: res.failed.length, grund: res.failed[0].error }));
      }
      if (!res.remaining || !res.updated) break;
    }
    toast(total
      ? tr("{n} von {max} geprüften Artikeln haben jetzt einen Preis",
        { n: filled, max: total })
      : offen ? nichtsGeholt(offen) : tr("Nichts zu tun"));
  } catch (e) {
    toast(e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = tr("🔄 Preislose erneut abrufen");
    loadPriceRegion();     // echten Reststand zeigen (nirgends verkauft bleibt)
    if (!$("view-collection").hidden) sammlungAuffrischen();
  }
}

/* ---------------------------------------------------------------- Einstellungen */
function initCollapsibleCards() {
  document.querySelectorAll("#view-settings .settings-card > h3")
    .forEach((h3) => {
      const card = h3.parentElement;
      const key = "bf_card_" + h3.textContent.replace(/\W+/g, "");
      const stored = localStorage.getItem(key);
      if (stored === "open") card.classList.remove("collapsed");
      else card.classList.add("collapsed");
      h3.addEventListener("click", () => {
        card.classList.toggle("collapsed");
        localStorage.setItem(key,
          card.classList.contains("collapsed") ? "closed" : "open");
      });
    });
}

/* Wohin ging der Preis? Ein Pfeil je Wert, gemessen am vorherigen Punkt
   desselben Artikels (`vorher_new`/`vorher_used` aus dem Endpunkt).

   **Kein Pfeil ist auch eine Aussage.** Fehlt der Vorgänger – erster
   Eintrag eines Artikels –, gibt es nichts zu vergleichen; blieb der Preis
   gleich, gibt es nichts zu zeigen. Ein dritter Zustand „unverändert" mit
   eigenem Zeichen machte die Zeile nur unruhig, und das Protokoll ist eine
   lange Liste.

   **Verglichen wird auf Cent, nicht auf die Rohzahl.** BrickLink liefert
   vier Nachkommastellen, angezeigt werden zwei: 4,3760 und 4,3820 stehen
   beide als „4,38 €" da. Ein Pfeil daneben behauptete eine Bewegung, die
   in der Zeile nicht zu sehen ist – der Pfeil muss zum Betrag passen. */
function preisPfeil(jetzt, vorher) {
  if (jetzt == null || vorher == null) return "";
  const a = Math.round(Number(vorher) * 100);
  const b = Math.round(Number(jetzt) * 100);
  if (a === b) return "";
  const hoch = b > a;
  const titel = tr("vorher {alt} · {diff}", {
    alt: fmtEur(vorher),
    diff: (hoch ? "+" : "−") + fmtEur(Math.abs(b - a) / 100),
  });
  return `<span class="pl-trend ${hoch ? "pl-up" : "pl-down"}" `
    + `title="${esc(titel)}" aria-label="${esc(titel)}">`
    + `${hoch ? "↑" : "↓"}</span>`;
}

async function loadPriceLog(limit) {
  const box = $("pricelog-list");
  if (!box) return;
  box.innerHTML = brickLoading("Protokoll wird geladen …");
  try {
    const res = await api(`/price_log?limit=${limit}`);
    const staleEl = $("pricelog-stale");
    if (staleEl) {
      const n = res.stale_count || 0;
      staleEl.textContent = n > 0
        ? (n === 1
          ? tr("🕒 Ein Artikel hat gerade keinen aktuellen Preis.")
          : tr("🕒 {n} Artikel haben gerade keinen aktuellen Preis.", { n }))
        : tr("✔ Alle Sammlungs-Preise sind aktuell.");
      staleEl.hidden = false;
    }
    if (!res.entries.length) {
      box.textContent = tr("Noch keine Aufzeichnungen.");
      $("btn-pricelog-more").hidden = true;
      return;
    }
    box.innerHTML = res.entries.map((e) => {
      const d = new Date(e.ts * 1000);
      const when = d.toLocaleDateString(dateLocale(),
        { day: "2-digit", month: "2-digit" }) + " "
        + d.toLocaleTimeString(dateLocale(),
          { hour: "2-digit", minute: "2-digit" });
      const prices = [
        e.price_new != null
          ? tr("neu") + " " + fmtEur(e.price_new)
            + preisPfeil(e.price_new, e.vorher_new)
          : null,
        e.price_used != null
          ? tr("gebr.") + " " + fmtEur(e.price_used)
            + preisPfeil(e.price_used, e.vorher_used)
          : null,
      ].filter(Boolean).join(" · ");
      const src = e.source === "manuell"
        ? `<span class="pl-src manual">${esc(tr("manuell"))}</span>`
        : e.source === "auto"
          ? `<span class="pl-src">auto</span>` : "";
      return `<div class="pl-row">
        <span class="pl-when">${when}</span>
        <span class="pl-name">${esc(e.name)}</span>
        <span class="pl-prices">${prices || "–"}</span>${src}
      </div>`;
    }).join("");
    $("btn-pricelog-more").hidden = limit >= 200
      || res.entries.length < limit;
  } catch (e) {
    box.textContent = e.message;
  }
}

/* ------------------------------------------------- Update-Ankündigung
   Der Server ist während des Updates weg – die Sperre muss deshalb hier im
   Browser laufen. Wir fragen kurz nach, zeigen Countdown bzw. Sperre und
   laden neu, sobald der Server wieder da ist. */
const UPDATE_POLL_MS = 20000;     // normale Nachfrage
const UPDATE_WAIT_MS = 5000;      // während der Sperre häufiger
const UPDATE_GIVEUP_MS = 3 * 60 * 1000;   // ein Update dauert 1–3 min
let updateTimer = null;
let updateLockedSince = 0;
let serverStartedKnown = null;   // Startzeit des Servers, von dem diese Seite stammt
// Nur einmal notieren, wenn der Server wegbleibt – sonst füllt ein Update die
// ganze Spur mit derselben Zeile.
let serverWeg = false;

function fmtCountdown(sec) {
  const m = Math.floor(sec / 60);
  return m > 0 ? `${m}:${String(sec % 60).padStart(2, "0")} Minuten`
               : `${sec} Sekunden`;
}

/* Balken ein-/ausblenden und den Inhalt entsprechend nach unten rücken */
function showUpdateBar(on, text) {
  const bar = $("update-bar");
  if (!bar) return;
  if (on) $("update-bar-text").textContent = text;
  bar.hidden = !on;
  document.body.classList.toggle("update-pending", on);
  if (on) {
    // Erst im nächsten Frame messen – vorher steht die Höhe (Umbruch!)
    // noch nicht fest und der Inhalt würde zu wenig verschoben.
    requestAnimationFrame(() => {
      document.documentElement.style.setProperty(
        "--update-bar-h", bar.offsetHeight + "px");
    });
  }
}

function showUpdateLock(on) {
  const lock = $("update-lock");
  if (!lock) return;
  if (on && lock.hidden) updateLockedSince = Date.now();
  lock.hidden = !on;
  document.body.style.overflow = on ? "hidden" : "";
}

/* Hat der Server seit dem Laden dieser Seite neu gestartet?

   Läuft über den **öffentlichen** Endpunkt, nicht über `/update/status`:
   Ging während des Updates die Anmeldung verloren, erfuhr die Seite sonst
   nie, dass der Server zurück ist – die Sperre blieb stehen, bis jemand von
   Hand neu lud. Nachgebaut am 29.08.2026: Token weggenommen, Server
   getauscht, Sperre stand auch nach Minuten noch. */
function neustartPruefen(startedAt) {
  if (!startedAt) return false;
  if (serverStartedKnown === null) {
    serverStartedKnown = startedAt;
    return false;
  }
  if (startedAt !== serverStartedKnown) {
    spur("Server neu gestartet – App lädt neu");
    neuLadenMit("Server neu gestartet");
    return true;
  }
  return false;
}

async function pollUpdateStatus() {
  const bar = $("update-bar");
  const lock = $("update-lock");
  if (!bar || !lock) return;
  let next = UPDATE_POLL_MS;
  // Abgemeldet fragt niemand – vorher lief die Abfrage weiter und bekam
  // jedes Mal 401 (Gesamttest 26.09.2026). Der Takt bleibt, damit es nach
  // der nächsten Anmeldung von selbst weitergeht.
  if (!state.token) { updateTimer = setTimeout(pollUpdateStatus, next); return; }
  try {
    const s = await api("/update/status");
    if (serverWeg) { serverWeg = false; spur("Server wieder da"); }
    state.appVersion = s.version;
    state.serverStartedAt = s.started_at;

    // Veralteter Programmcode im Browser – unabhängig davon, ob die Sperre
    // sichtbar war. Wichtig für Tabs, die während des Updates im Hintergrund
    // lagen: dort stehen die Timer still, die Sperre erscheint gar nicht.
    if (neustartPruefen(s.started_at)) return;

    const helperBefore = state.helperActive;
    state.helperActive = !!s.helper_active;
    state.helperSeenAt = s.helper_seen_at || null;
    // Helfer erst später eingerichtet? Dann Karte nachziehen.
    if (helperBefore !== state.helperActive && !$("update-card").hidden) {
      checkForUpdate(false).then(renderUpdateInfo);
    }
    if (!s.pending) {
      showUpdateBar(false);
      // Die Sperre bleibt bewusst stehen: Der Helfer löscht die Markierung,
      // BEVOR er das Update ausführt – der Server geht also erst danach weg.
      // Aufgehoben wird sie durch das Neuladen nach dem Neustart (siehe oben)
      // oder nach Zeitablauf durch den Hinweis samt Knopf.
    } else if (s.seconds_left > 0) {
      showUpdateBar(true, tr("⬆️ Update in {zeit}",
        { zeit: fmtCountdown(s.seconds_left) })
        + " – bitte Eingaben abschließen");
      $("btn-update-abort").hidden = !(state.user && state.user.is_admin);
      next = s.seconds_left <= 30 ? 3000 : UPDATE_POLL_MS;
    } else {
      showUpdateBar(false);
      if (lock.hidden) spur("Update-Sperre sichtbar");
      showUpdateLock(true);
      next = UPDATE_WAIT_MS;
    }
  } catch (_) {
    // Server nicht erreichbar: läuft das Update gerade, ist das erwartet.
    if (!serverWeg) { serverWeg = true; spur("Server nicht erreichbar"); }
    if (!lock.hidden) next = UPDATE_WAIT_MS;
    // **Zweiter Anlauf ohne Anmeldung.** Genau hier landete die Seite, wenn
    // die Sitzung während des Updates ablief: Der angemeldete Aufruf schlug
    // fortan immer fehl, und der Neustart wurde nie bemerkt.
    try {
      const roh = await fetch("/api/laufzeit", { cache: "no-store" });
      if (roh.ok) {
        const l = await roh.json();
        if (neustartPruefen(l.started_at)) return;
      }
    } catch (__) { /* dann eben beim nächsten Takt */ }
  }
  if (!lock.hidden) {
    const waited = Date.now() - updateLockedSince;
    if (waited > UPDATE_GIVEUP_MS) {
      $("update-lock-text").textContent = tr(
        "Das dauert länger als erwartet. Läuft der Update-Helfer auf dem "
        + "Server? Du kannst es auch von Hand prüfen.");
      $("btn-update-reload").hidden = false;
    } else if (waited > 20000) {
      // Ein Kasten, in dem sich nichts rührt, sieht nach zwei Minuten aus
      // wie abgestürzt – auch wenn die Wache im Hintergrund arbeitet.
      // Die geschützten Leerzeichen halten „gleich neu –" zusammen, sonst
      // bricht `text-wrap: balance` durchs trennbare Verb oder setzt den
      // Gedankenstrich an den Zeilenanfang – dieselbe Stelle steht in
      // index.html. Im Englischen läuft der Austausch ins Leere, dort
      // steht der Satz anders.
      $("update-lock-text").textContent = tr("Die App startet gleich neu – "
        + "bitte kurz warten.").replace("gleich neu – ", "gleich\u00A0neu\u00A0– ")
        + " (" + Math.round(waited / 1000) + " s)";
    }
    next = UPDATE_WAIT_MS;
  }
  clearTimeout(updateTimer);
  updateTimer = setTimeout(pollUpdateStatus, next);
}

function startUpdateWatch() {
  clearTimeout(updateTimer);
  pollUpdateStatus();
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) pollUpdateStatus();     // beim Zurückkommen sofort
  });
}

async function checkForUpdate(force) {
  if (!(state.user && state.user.is_admin)) return null;
  try {
    return await api("/update_check" + (force ? "?force=1" : ""));
  } catch (_) {
    return null;
  }
}

function renderUpdateInfo(info) {
  if (!info) return;
  $("ver-current").textContent = "v" + info.current;
  const hasUpdate = info.update_available;
  $("update-hint").hidden = !hasUpdate;
  $("ver-latest-ok").hidden = hasUpdate || !info.latest;
  if (hasUpdate) {
    $("ver-latest").textContent = "v" + info.latest;
    $("ver-url").href = info.url || "https://github.com/Melle79/nupplo/releases";
  }
  // Direkt einspielen nur anbieten, wenn der Helfer auf dem Server läuft –
  // sonst würde die App auf ein Update warten, das nie kommt.
  const admin = !!(state.user && state.user.is_admin);
  const helper = !!state.helperActive;
  const run = $("update-run");
  if (run) run.hidden = !(admin && helper);
  // Status des Update-Helfers – auch ohne anstehendes Update sichtbar,
  // damit sich die Einrichtung jederzeit prüfen lässt.
  const hint = $("update-helper-hint");
  const diag = $("update-helper-diag");
  if (hint) hint.hidden = !admin;
  if (diag && admin) {
    const seen = state.helperSeenAt;
    const anleitung = tr("Einrichtung (eine Aufgabe je Instanz, die jede "
      + "Minute läuft) steht im <a href=\"https://github.com/Melle79/nupplo"
      + "#update-aus-der-app-heraus-optional\" target=\"_blank\""
      + " rel=\"noopener\">README</a>.");
    if (helper) {
      diag.innerHTML = tr("✅ <b>Update-Helfer läuft.</b> Sobald eine neue "
        + "Version bereitsteht, kannst du sie hier direkt einspielen – ohne "
        + "SSH.");
    } else if (!seen) {
      diag.innerHTML = tr("💡 <b>Optional:</b> Mit dem Helfer "
        + "<code>update-watch.sh</code> auf dem Server lässt sich ein Update "
        + "direkt hier auslösen – ohne SSH. ") + anleitung
        + tr("<br><b>Stand:</b> Die Aufgabe hat sich hier noch <b>nie</b> "
          + "gemeldet – meist stimmt der Pfad im Skriptfeld nicht oder sie "
          + "läuft nicht als <code>root</code>.");
    } else {
      const min = Math.floor((Date.now() / 1000 - seen) / 60);
      const wann = min < 120 ? tr("vor {n} Minuten", { n: min })
        : tr("vor {n} Stunden", { n: Math.floor(min / 60) });
      diag.innerHTML = tr("⚠️ <b>Update-Helfer meldet sich nicht.</b> Die "
        + "Aufgabe lief zuletzt <b>{wann}</b> – sie ist also eingerichtet, "
        + "läuft aber nicht jede Minute. Häufigster Grund: „Letzte "
        + "Ausführungszeit“ steht auf <code>00:59</code> statt "
        + "<code>23:59</code>.", { wann });
    }
  }
  const status = $("update-status");
  if (info.error) {
    status.textContent = tr(info.error);
    status.hidden = false;
  } else {
    status.hidden = true;
  }
}

/* Eine Gruppe, deren Karten alle ausgeblendet sind, hat nichts zu sagen –
   dann verschwindet auch ihre Überschrift. Sonst stünde bei einem normalen
   Benutzer dreimal eine leere Zwischenzeile. */
function gruppenAufraeumen() {
  document.querySelectorAll(".settings-group").forEach((g) => {
    const sichtbar = [...g.querySelectorAll(".settings-card")]
      .some((c) => !c.hidden);
    g.hidden = !sichtbar;
  });
}

async function loadSettings() {
  const dealerUi = state.user && state.user.is_dealer;
  if ($("dealer-card")) {
    $("dealer-card").hidden = !dealerUi;
    if (dealerUi) $("offer-percent").value = state.offerPercent || 60;
  }
  if ($("pricelog-card")) {
    // Ohne Preisquelle kommt nichts ins Protokoll.
    $("pricelog-card").hidden = !dealerUi || !state.bricklinkPrices;
    if (dealerUi) loadPriceLog(50);
  }
  $("settings-user").textContent = state.user ? state.user.username : "";
  $("own-name").value = state.user ? state.user.username : "";
  const isAdmin = !!(state.user && state.user.is_admin);
  $("api-panel").hidden = !isAdmin;
  $("ollama-panel").hidden = !isAdmin;
  $("katalog-card").hidden = !isAdmin;
  if (isAdmin) { loadOllama(); katalogStand(); }
  $("name-card").hidden = !isAdmin;
  document.querySelectorAll(".theme-default-star").forEach((s) => {
    s.hidden = !isAdmin;
  });
  $("default-theme-hint").hidden = !isAdmin;
  if (isAdmin) markDefaultTheme();
  if (isAdmin && $("owner-name")) {
    $("owner-name").value = state.ownerName || "";
    $("owner-name").placeholder = "ohne Namen";
  }
  $("backup-card").hidden = !isAdmin;
  if (isAdmin) zeigeBilderWahl();
  if (isAdmin) {
    api("/backup_info").then((b) => {
      if (!b || b.keep <= 0) return;
      const el = $("backup-auto-info");
      el.textContent = b.latest
        ? tr("Automatische Sicherung: täglich nach data/backups/ · {n} von "
          + "{max} Tagesständen", { n: b.count, max: b.keep })
        : tr("Automatische Sicherung: täglich nach data/backups/ (die erste "
          + "entsteht kurz nach dem Start).");
      const block = $("backup-restore-block");
      if (b.files && b.files.length) {
        block.hidden = false;
        $("backup-select").innerHTML = b.files.map((f) => {
          const time = f.mtime
            ? " · " + new Date(f.mtime * 1000).toLocaleTimeString(dateLocale(),
                { hour: "2-digit", minute: "2-digit" }) + " Uhr"
            : "";
          const label = f.name.replace("brickfolio-", "").replace(".db", "")
            + time + ` (${(f.size / 1024).toFixed(0)} KB)`;
          return `<option value="${esc(f.name)}">${esc(label)}</option>`;
        }).join("");
      }
    }).catch(() => {});
  }
  $("errors-card").hidden = !isAdmin;
  if (isAdmin) loadErrors();
  $("price-region-card").hidden = !isAdmin;
  if (isAdmin) { loadPriceRegion(); loadPreisquelle(); }
  $("images-card").hidden = !isAdmin;
  if (isAdmin) loadImagesStatus();
  $("external-access-card").hidden = !isAdmin;
  $("connect-card").hidden = !isAdmin;
  if (isAdmin) ladeConnect();
  loadSortCard();               // Sortierung darf jeder für sich einstellen
  $("hub-card").hidden = !isAdmin;
  if (isAdmin) loadHubCard();
  $("update-card").hidden = !isAdmin;
  if (isAdmin) checkForUpdate(false).then(renderUpdateInfo);
  const panel = $("admin-panel");
  panel.hidden = !isAdmin;
  gruppenAufraeumen();
  if (!isAdmin) return;
  loadApiKeys();
  try {
    const users = await api("/users");
    $("user-list").innerHTML = users.map((u) => `
      <li>${esc(u.username)}${u.is_admin ? " 👑" : ""}
        <span class="user-actions">
          <button class="pw ${u.is_admin ? "dealer-on" : ""}" data-admin-user="${u.id}" data-admin-state="${u.is_admin ? 1 : 0}" title="Admin-Rechte">${u.is_admin ? "Admin ✔" : "Admin"}</button>
          <button class="pw ${u.is_dealer ? "dealer-on" : ""}" data-dealer-user="${u.id}" data-dealer-state="${u.is_dealer ? 1 : 0}" title="Sammlerprofi-Modus">${u.is_dealer ? "Profi ✔" : "Profi"}</button>
          <button class="pw" data-pass-user="${u.id}" data-pass-name="${esc(u.username)}">Passwort</button>
          ${u.username !== state.user.username
            ? `<button class="del" data-del-user="${u.id}">Entfernen</button>` : ""}
        </span>
      </li>`).join("");
    $("user-list").querySelectorAll("[data-admin-user]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const makeAdmin = btn.dataset.adminState !== "1";
        if (!makeAdmin && !(await frage(tr("Admin-Rechte wirklich entziehen?"), { gefahr: true }))) return;
        try {
          await api(`/users/${btn.dataset.adminUser}/admin`,
            { method: "POST", body: { is_admin: makeAdmin } });
          toast(makeAdmin ? "Zum Admin gemacht ✔" : "Admin-Rechte entzogen");
          refreshMe().then(loadSettings);
        } catch (e) { toast(e.message); }
      });
    });
    $("user-list").querySelectorAll("[data-dealer-user]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const makeDealer = btn.dataset.dealerState !== "1";
        try {
          await api(`/users/${btn.dataset.dealerUser}/dealer`,
            { method: "POST", body: { is_dealer: makeDealer } });
          toast(makeDealer ? "Sammlerprofi aktiviert ✔"
                           : "Sammlerprofi deaktiviert");
          refreshMe().then(loadSettings);
        } catch (e) { toast(e.message); }
      });
    });
    $("user-list").querySelectorAll("[data-pass-user]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const d = await appDialog({
          titel: tr("Passwort setzen"),
          text: tr("Neues Passwort für {name} (mind. 8 Zeichen):",
                   { name: btn.dataset.passName }),
          felder: [{ name: "pw", label: tr("Neues Passwort"),
                     typ: "password", pflicht: true, max: 200, minLaenge: 8 }],
          ok: tr("Setzen"),
        });
        if (!d) return;
        const pw = d.pw;
        if (pw.length < 8) { toast(tr("Bitte mindestens 8 Zeichen")); return; }
        try {
          await api(`/users/${btn.dataset.passUser}/password`,
            { method: "POST", body: { password: pw } });
          toast(tr("Passwort für {name} gesetzt ✔", { name: btn.dataset.passName }));
        } catch (e) { toast(e.message); }
      });
    });
    $("user-list").querySelectorAll("[data-del-user]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (!(await frage(tr("Benutzer wirklich entfernen?"), { gefahr: true }))) return;
        try { await api("/users/" + btn.dataset.delUser, { method: "DELETE" }); loadSettings(); }
        catch (e) { toast(e.message); }
      });
    });
  } catch (e) { toast(e.message); }
}

async function addUser() {
  const err = $("user-error");
  err.hidden = true;
  try {
    await api("/users", { method: "POST", body: {
      username: $("new-user").value.trim(), password: $("new-pass").value,
    }});
    $("new-user").value = ""; $("new-pass").value = "";
    toast("Benutzer angelegt ✔");
    loadSettings();
  } catch (e) {
    err.textContent = e.message;
    err.hidden = false;
  }
}

/* ---------------------------------------------------------------- Start */
/* Den Startbildschirm wegnehmen, sobald die erste Ansicht steht.

   **Mit einer Mindestdauer.** Aus dem Zwischenspeicher ist die App in
   150 ms da; ohne Untergrenze wäre der Schirm ein Zucken, das man eher
   als Fehler liest denn als Gruß. Die Animation läuft 1,1 s, danach darf
   er gehen.

   **Und nur einmal.** Aufgerufen wird sie am Ende des Starts; findet sie
   nichts mehr vor, ist der Notausgang in `index.html` schon gelaufen –
   dann gibt es nichts zu tun.

   Wer Bewegung abgestellt hat, wartet nicht: Ohne Animation gibt es auch
   nichts abzuwarten. */
/* Wie lange der Schirm mindestens steht – **abgelesen vom Element**,
   nicht hier festgelegt. Die Zahl steht in `style.css` als `--halt` am
   `#splash`, und der Ladebalken hängt an derselben. Zwei Zahlen wären
   zwei Gelegenheiten, sie auseinanderlaufen zu lassen.

   Gebraucht wird sie überhaupt nur, weil die App aus dem
   Zwischenspeicher in 150 ms dasteht: Ohne Untergrenze wäre der Schirm
   ein Zucken, das man eher als Fehler liest denn als Gruß. */
const SPLASH_RUECKFALL = 3000;

function splashHaltedauer(el) {
  const roh = getComputedStyle(el).getPropertyValue("--halt").trim();
  const zahl = parseFloat(roh);
  if (!isFinite(zahl) || zahl <= 0) return SPLASH_RUECKFALL;
  return roh.endsWith("ms") ? zahl : zahl * 1000;
}

function startbildschirmSchliessen() {
  const el = document.getElementById("splash");
  const frei = () => document.body.classList.remove("splash-laeuft");
  if (!el) { frei(); return; }
  const ruhig = window.matchMedia
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  // Ohne Animation gibt es nichts abzuwarten – dann nur kurz halten,
  // damit der Wechsel nicht ruckt.
  const halten = ruhig ? 300 : splashHaltedauer(el);
  const wartet = Math.max(0, halten - performance.now());
  setTimeout(() => {
    el.classList.add("weg");
    // **Erst weg, dann der Inhalt.** Der Aufbau des Inhalts startet, wenn
    // der Schirm zu Ende ausgeblendet ist – nicht währenddessen, sonst
    // wäre es eine Überblendung statt eines Auftritts.
    const fertig = () => { el.remove(); frei(); };
    el.addEventListener("transitionend", fertig, { once: true });
    // Fällt der Übergang aus (reduzierte Bewegung, alter Browser), bliebe
    // der Schirm sonst unsichtbar über der App liegen und schluckte Tipps.
    setTimeout(fertig, 600);
  }, wartet);
}

document.addEventListener("DOMContentLoaded", async () => {
  // Läuft die SE im Programm (Nupplo für Windows)? Dann blendet das CSS
  // aus, was nur auf einem Server Sinn hat. Nebenher, nicht abwarten.
  const desktopAbfrage = fetch("/api/desktop").then((r) => r.json())
    .then((d) => {
      state.desktop = !!d.desktop;
      document.body.classList.toggle("desktop", state.desktop);
      livescanLaden();
      if (state.desktop) verbindungWache();
    }).catch(() => { /* eine NAS-SE ohne die Abfrage: wie bisher */ });
  // Sprache zuerst: Danach steht das Dokument fertig übersetzt da, ohne dass
  // deutscher Text kurz aufblitzt. Bei Deutsch kostet das nichts.
  await loadLang();
  translateTree(document.body);
  watchForTranslation();
  // Der Gruß im Startbild – mit dem Namen, der hier zuletzt angemeldet
  // war. Er erscheint erst nach dem Turm, bis dahin ist er gesetzt.
  const splashGruss = $("splash-gruss");
  if (splashGruss) splashGruss.textContent = grussFuer(state.user && state.user.username);

  $("btn-login").addEventListener("click", doLogin);
  $("btn-totp").addEventListener("click", doTotpLogin);
  $("btn-totp-cancel").addEventListener("click", abbrechenTotp);
  $("totp-code").addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") { ev.preventDefault(); doTotpLogin(); }
  });
  // Rettungscodes haben Buchstaben; der Ziffernblock des Handys kennt keine.
  $("btn-totp-rettung").addEventListener("click", () => totpFeldAls(true));
  $("topbar-unread").addEventListener("click", () => {
    showTab("hub");
    showHubTab("trades");
  });

  $("btn-help").addEventListener("click", () => {
    $("help-overlay").hidden = false;
    document.body.style.overflow = "hidden";
  });
  const closeHelp = () => {
    $("help-overlay").hidden = true;
    document.body.style.overflow = "";
  };
  initCollapsibleCards();
  initLangPicker();
  initThemePicker();
  initExternalAccess();
  const ownerBtn = $("btn-owner-name");
  if (ownerBtn) {
    ownerBtn.addEventListener("click", async () => {
      try {
        const res = await api("/settings/owner_name", { method: "POST",
          body: { name: $("owner-name").value.trim() } });
        state.ownerName = res.owner_name;
        applyOwnerName(res.owner_name);
        toast("Anzeigename gespeichert ✔");
      } catch (e) { toast(e.message); }
    });
  }
  $("btn-help-close").addEventListener("click", closeHelp);
  $("help-overlay").addEventListener("click", (ev) => {
    if (ev.target === $("help-overlay")) closeHelp();
  });
  const closeProfile = () => {
    $("profile-overlay").hidden = true;
    document.body.style.overflow = "";
  };
  $("whoami").addEventListener("click", () => {
    if (!state.user) return;
    $("settings-user").textContent = state.user.username;
    $("own-name").value = state.user.username;
    $("own-name-error").hidden = true;
    $("own-pass-error").hidden = true;
    $("own-pass-current").value = "";
    $("own-pass-new").value = "";
    $("profile-overlay").hidden = false;
    document.body.style.overflow = "hidden";
    wireTfaOnce();
    ladeTfaStatus();
    ladeKoppeln();
  });
  $("btn-profile-close").addEventListener("click", () => {
    koppelnBeenden();
    closeProfile();
  });
  $("profile-overlay").addEventListener("click", (ev) => {
    if (ev.target === $("profile-overlay")) closeProfile();
  });
  $("btn-figinfo-close").addEventListener("click", steckbriefSchliessen);
  $("figinfo-overlay").addEventListener("click", (ev) => {
    if (ev.target === $("figinfo-overlay")) steckbriefSchliessen();
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && !$("help-overlay").hidden) closeHelp();
    if (ev.key === "Escape" && !$("profile-overlay").hidden) closeProfile();
    // Escape schließt immer nur das *oberste* Fenster. Der Steckbrief liegt
    // über der Detail-Karte, aus der er meist aufgeht – ohne den Abbruch
    // hier schlösse ein Druck beide auf einmal, weil die Karte ihren eigenen
    // Escape-Empfänger mitbringt. Steht die Galerie darüber, hält sich der
    // Steckbrief heraus und ist erst beim zweiten Druck dran.
    if (ev.key === "Escape" && $("lightbox").hidden
        && !$("figinfo-overlay").hidden) {
      steckbriefSchliessen();
      ev.stopImmediatePropagation();
    }
  });

  /* Ein Klick auf Name oder Zeile öffnet den Steckbrief. Knöpfe, Verweise
     und das Bild behalten ihre eigene Aufgabe – das Bild die Galerie. */
  document.addEventListener("click", (ev) => {
    const ziel = ev.target.closest("[data-info]");
    if (!ziel) return;
    if (ev.target.closest("button, a, input, select, label, .card-img")) return;
    const [typ, id] = (ziel.dataset.info || "").split("|");
    if (!id) return;
    ev.stopPropagation();
    // Die Nachbarn in derselben Liste – zum Durchblättern.
    const reihe = [...(ziel.parentElement ? ziel.parentElement.children : [])]
      .filter((e) => e.matches("[data-info]"));
    const liste = reihe.map((e) => {
      const [t, i] = (e.dataset.info || "").split("|");
      return { typ: t, id: i, name: e.dataset.infoName || "", img: e.dataset.infoImg || "" };
    }).filter((e) => e.id);
    const index = reihe.indexOf(ziel);
    steckbriefOeffnen(id, typ, {
      name: ziel.dataset.infoName || "",
      img_url: ziel.dataset.infoImg || "",
    }, liste.length > 1 && index >= 0 ? { liste, index } : null);
  });
  $("btn-figinfo-zurueck").addEventListener("click", () => steckbriefBlaettern(-1));
  $("btn-figinfo-vor").addEventListener("click", () => steckbriefBlaettern(1));
  document.addEventListener("keydown", (ev) => {
    if (ev.target.closest && ev.target.closest("input, textarea, select")) return;
    if (!$("lightbox").hidden) return;
    if (ev.key === "ArrowLeft" && steckbriefBlaettern(-1)) ev.preventDefault();
    if (ev.key === "ArrowRight" && steckbriefBlaettern(1)) ev.preventDefault();
  });
  // Wischen auf Touch-Bildschirmen: waagerecht, deutlich und nicht zu schräg.
  let wischStart = null;
  const fiBody = $("figinfo-body");
  fiBody.addEventListener("touchstart", (ev) => {
    const t = ev.touches[0];
    wischStart = ev.touches.length === 1 ? { x: t.clientX, y: t.clientY } : null;
  }, { passive: true });
  fiBody.addEventListener("touchend", (ev) => {
    if (!wischStart) return;
    const t = ev.changedTouches[0];
    const dx = t.clientX - wischStart.x, dy = t.clientY - wischStart.y;
    wischStart = null;
    if (Math.abs(dx) > 60 && Math.abs(dx) > 2 * Math.abs(dy)) steckbriefBlaettern(dx < 0 ? 1 : -1);
  }, { passive: true });
  $("btn-setup").addEventListener("click", doSetup);
  $("setup-pass2").addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") doSetup();
  });
  $("btn-setup-restore").addEventListener("click",
    () => $("setup-restore-file").click());
  $("setup-restore-file").addEventListener("change", (ev) => {
    const file = ev.target.files && ev.target.files[0];
    ev.target.value = "";
    if (file) setupSicherungEinspielen(file);
  });
  $("login-pass").addEventListener("keydown", (e) => { if (e.key === "Enter") doLogin(); });
  $("btn-logout").addEventListener("click", logout);
  $("btn-add-user").addEventListener("click", addUser);
  $("btn-own-pass").addEventListener("click", changeOwnPassword);
  $("btn-backup").addEventListener("click", downloadBackup);
  $("btn-new-list").addEventListener("click", async () => {
    const name = $("new-list-name").value.trim();
    if (!name) { toast("Bitte einen Namen eingeben"); return; }
    try {
      await api("/lists", { method: "POST", body: { name } });
      $("new-list-name").value = "";
      toast(tr('Liste "{name}" angelegt 🛒', { name }));
      await updateListsTab();
      showListsTab("shop");
    } catch (e) { toast(e.message); }
  });
  $("btn-duplicates").addEventListener("click", toggleDuplicates);
  $("btn-missing-figs").addEventListener("click", toggleMissingFigs);
  // Beide Felder schicken immer beides mit: Wer nur die Währung ändert,
  // soll das Gebiet nicht zurücksetzen (und umgekehrt).
  $("price-region").addEventListener("change", (ev) =>
    savePriceRegion(ev.currentTarget.value, $("price-currency").value));
  $("price-currency").addEventListener("change", (ev) =>
    savePriceRegion($("price-region").value, ev.currentTarget.value));
  $("btn-price-recalc").addEventListener("click", recalcPrices);
  $("btn-preisabruf").addEventListener("click", savePreisabruf);
  $("btn-geraet-limit").addEventListener("click", saveGeraetLimit);
  $("btn-images-fetch").addEventListener("click", fetchImages);
  $("btn-price-fill").addEventListener("click", fillMissingPrices);

  $("btn-errors-copy").addEventListener("click", async () => {
    await kopieren(errorsAsText(), "Bericht kopiert ✔");
  });
  $("btn-errors-clear").addEventListener("click", async () => {
    if (!(await frage(tr("Alle aufgezeichneten Fehler löschen?"), { gefahr: true }))) return;
    try {
      await api("/errors", { method: "DELETE" });
      loadErrors();
    } catch (e) { toast(e.message); }
  });
  $("btn-github-token").addEventListener("click", async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    try {
      const res = await api("/settings/github_token", { method: "POST",
        body: { token: $("github-token").value } });
      $("github-token").value = "";
      githubFeldOffen = false;
      toast(res.set ? tr("Token gespeichert ✔") : tr("Token entfernt"));
      $("github-test-out").hidden = true;
      loadErrors();
    } catch (e) { toast(e.message); }
    btn.disabled = false;
  });
  $("btn-diag-copy").addEventListener("click", async () => {
    await kopieren(diagText(), tr("Verlauf kopiert ✔"));
  });
  $("btn-diag-send").addEventListener("click", diagBerichtSenden);
  $("btn-diag-clear").addEventListener("click", () => {
    localStorage.removeItem(DIAG_KEY);
    localStorage.removeItem(DIAG_SPUR_KEY);
    renderDiag();
    toast(tr("Verlauf geleert"));
  });
  const schonend = $("diag-schonend");
  if (schonend) {
    schonend.checked = schonendAn;
    schonend.addEventListener("change", () => {
      schonendAn = schonend.checked;
      // Beides: Der Server, damit die Wahl beiden Adressen folgt – und der
      // lokale Speicher, damit sie schon beim nächsten Bildaufbau gilt,
      // bevor die Einstellungen geladen sind.
      localStorage.setItem(SCHONEND_KEY, schonendAn ? "1" : "0");
      api("/settings/schonend", { method: "POST",
        body: { schonend: schonendAn } }).catch(() => {
        // Nicht schlimm: Lokal gilt er ohnehin, und beim nächsten Umlegen
        // versucht er es wieder.
      });
      // Was schon entpackt ist, wurde auf dem alten Weg gemacht.
      arbeitBildFreigeben();
      spur("Schonender Bildmodus: " + (schonendAn ? "an" : "aus"));
      toast(schonendAn ? tr("Schonender Bildmodus an 🐢")
        : tr("Schonender Bildmodus aus"));
    });
  }
  $("btn-push-on").addEventListener("click", pushEinschalten);
  $("btn-push-off").addEventListener("click", pushAusschalten);
  $("btn-push-test").addEventListener("click", async () => {
    const out = $("push-out");
    out.hidden = false;
    out.textContent = tr("Wird gesendet …");
    try {
      const res = await api("/push/test", { method: "POST" });
      out.textContent = res.sent
        ? tr("An {n} Gerät(e) geschickt – gleich müsste sie ankommen.",
          { n: res.sent })
        : tr("Kein Gerät erreicht. Ist die Benachrichtigung eingeschaltet?");
    } catch (e) { out.textContent = e.message; }
  });
  $("btn-github-replace").addEventListener("click", () => {
    githubFeldOffen = true;
    zeigeGithubToken(errorsState ? errorsState.token_masked : "");
    $("github-token").focus();
  });
  $("btn-github-del").addEventListener("click", async () => {
    // Rückfrage, weil GitHub einen Token nur einmal zeigt: Wer ihn hier
    // löscht und nicht anderswo notiert hat, muss einen neuen erzeugen.
    if (!(await frage(tr("Token entfernen? GitHub zeigt ihn kein zweites Mal – "
      + "zum Wiederherstellen bräuchtest du einen neuen."), { gefahr: true }))) return;
    try {
      await api("/settings/github_token", { method: "POST", body: { token: "" } });
      githubFeldOffen = false;
      $("github-test-out").hidden = true;
      toast(tr("Token entfernt"));
      loadErrors();
    } catch (e) { toast(e.message); }
  });
  $("btn-github-test").addEventListener("click", async (ev) => {
    const btn = ev.currentTarget;
    const out = $("github-test-out");
    btn.disabled = true;
    out.hidden = false;
    out.textContent = tr("Wird geprüft …");
    try {
      const res = await api("/settings/github_token/test", { method: "POST" });
      out.textContent = (res.ok ? "✅ " : "❌ ")
        + tr(res.info, { repo: res.repo, code: res.code });
    } catch (e) { out.textContent = "❌ " + e.message; }
    btn.disabled = false;
  });
  $("btn-csv-sample").addEventListener("click", downloadCsvSample);
  $("btn-pricelog-more").addEventListener("click",
    () => loadPriceLog(200));
  document.querySelectorAll("[data-update-go]").forEach((b) => {
    b.addEventListener("click", async () => {
      const delay = Number(b.dataset.updateGo);
      const wann = delay ? tr("in {n} Minute(n)", { n: delay / 60 })
        : tr("sofort");
      if (!(await frage(tr("Update {wann} einspielen?", { wann }) + "\n\n"
        + tr("Die App sperrt sich für alle Benutzer und lädt danach neu.")))) return;
      b.disabled = true;
      spur("Update angefordert (" + (delay ? delay + " s" : "sofort") + ")");
      try {
        await api("/update/request", { method: "POST", body: { delay } });
        toast(delay ? "Update angekündigt ✔" : "Update angefordert ✔");
        pollUpdateStatus();
      } catch (e) {
        toast(e.message);
      } finally {
        b.disabled = false;
      }
    });
  });
  $("btn-update-abort").addEventListener("click", async (ev) => {
    // Den Knopf **vor** dem `await` festhalten: Sobald der Handler das
    // erste Mal zurückkehrt, setzt der Browser `currentTarget` auf `null`.
    // Danach wirft jeder Zugriff darauf – gemeldet als „Cannot set
    // properties of null (setting 'disabled')".
    const knopf = ev.currentTarget;
    knopf.disabled = true;
    try {
      await api("/update/cancel", { method: "POST" });
      toast("Update abgebrochen");
      showUpdateBar(false);
    } catch (e) { toast(e.message); }
    knopf.disabled = false;
    pollUpdateStatus();
  });
  $("btn-update-reload").addEventListener("click",
    () => neuLadenMit("Knopf „Neu laden“"));

  $("btn-update-check").addEventListener("click", async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    spur("nach Update gesucht");
    const info = await checkForUpdate(true);
    renderUpdateInfo(info);
    if (info && !info.update_available && !info.error) {
      toast("Nupplo ist aktuell ✔");
    }
    btn.disabled = false;
  });
  $("btn-offer-percent").addEventListener("click", async () => {
    const pct = Number($("offer-percent").value.trim());
    if (!Number.isInteger(pct) || pct < 1 || pct > 100) {
      toast("Bitte eine ganze Zahl zwischen 1 und 100 eingeben");
      return;
    }
    try {
      await api("/settings/offer_percent", { method: "POST",
        body: { percent: pct } });
      state.offerPercent = pct;
      toast(tr("Vorschlag steht jetzt auf {pct} % ✔", { pct }));
    } catch (e) { toast(e.message); }
  });
  $("btn-xml-import").addEventListener("click", () => $("xml-file").click());
  $("xml-file").addEventListener("change", (ev) => {
    const file = ev.target.files[0];
    ev.target.value = "";
    if (file) importXmlFile(file);
  });
  $("btn-xml-col").addEventListener("click", () => exportBricklinkXml("sammlung").catch((e) => toast(e.message)));
  $("btn-xml-want").addEventListener("click", () => exportBricklinkXml("wunschliste").catch((e) => toast(e.message)));
  $("btn-csv-import").addEventListener("click", () => $("csv-file").click());
  $("csv-file").addEventListener("change", (ev) => {
    const file = ev.target.files[0];
    ev.target.value = "";
    if (file) importCsvFile(file);
  });
  document.querySelectorAll("[data-listtab]").forEach((b) => {
    b.addEventListener("click", () => showListsTab(b.dataset.listtab));
  });
  katVerdrahten();
  katThemenVerdrahten();
  katKategorienVerdrahten();
  jedipediaVerdrahten();
  bauanleitungVerdrahten();
  angeboteVerdrahten();
  nachObenVerdrahten();
  $("btn-restore").addEventListener("click", () => $("restore-file").click());
  $("btn-backup-dl").addEventListener("click", async () => {
    const name = $("backup-select").value;
    if (!name) return;
    try {
      const res = await fetch(`/api/backup_file/${encodeURIComponent(name)}`,
        { headers: { Authorization: `Bearer ${state.token}` } });
      if (!res.ok) throw new Error("Download fehlgeschlagen");
      const blob = await res.blob();
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = name;
      document.body.appendChild(alsEigenMerken(a));
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      toast("Tagesstand heruntergeladen 💾");
    } catch (e) { toast(e.message); }
  });
  $("btn-restore-snap").addEventListener("click", async () => {
    const name = $("backup-select").value;
    if (!name) return;
    const label = name.replace("brickfolio-", "").replace(".db", "");
    if (!(await frage(tr("Wirklich den Stand vom {wann} wiederherstellen?",
      { wann: label }) + "\n\n"
      + tr("Alle aktuellen Daten werden durch diesen Tagesstand ersetzt. "
        + "Der jetzige Stand wird vorher automatisch als zusätzliche "
        + "Sicherung weggeschrieben.")))) return;
    try {
      const res = await api("/backup_restore_file", { method: "POST",
        body: { name } });
      await hinweis(tr("Stand {wann} wiederhergestellt.", { wann: label })
        + "\n\n" + tr("Sicherheitskopie: {name}", { name: res.safety })
        + "\n" + tr("Die App lädt jetzt neu."));
      neuLadenMit("Sicherung wiederhergestellt");
    } catch (e) { toast(e.message); }
  });
  $("restore-file").addEventListener("change", (ev) => {
    const file = ev.target.files[0];
    ev.target.value = "";
    if (file) restoreBackupFile(file);
  });
  $("btn-own-name").addEventListener("click", changeOwnUsername);
  $("btn-csv-col").addEventListener("click", () => exportCollectionCsv().catch((e) => toast(e.message)));
  $("btn-csv-want").addEventListener("click", () => exportWantedCsv().catch((e) => toast(e.message)));
  $("btn-print-col").addEventListener("click", () => printCollection().catch((e) => toast(e.message)));
  $("btn-print-want").addEventListener("click", () => printWanted().catch((e) => toast(e.message)));
  $("btn-save-keys").addEventListener("click", saveApiKeys);
  $("btn-test-keys").addEventListener("click", () => testApiKeys("keys-status"));
  $("btn-save-bl").addEventListener("click", saveApiKeys);
  $("btn-test-bl").addEventListener("click", () => testApiKeys("bl-status"));
  $("btn-save-ollama").addEventListener("click", saveOllama);
  $("btn-test-ollama").addEventListener("click", testOllama);
  $("btn-reload-models").addEventListener("click", modelleLaden);
  $("btn-begriffe").addEventListener("click", begriffeFenster);
  $("btn-katalog-datei").addEventListener("click", katalogDateiWaehlen);
  $("katalog-datei").addEventListener("change", katalogDateiLesen);
  $("katalog-aktiv").addEventListener("change", async (ev) => {
    // Vor dem Warten festhalten: Danach ist `currentTarget` null.
    // (Das Wort a-w-a-i-t steht hier bewusst nicht – der Wächter in
    // `test_currenttarget.py` sucht es zeilenweise und hielte den
    // Kommentar für die Sache selbst.)
    const an = ev.currentTarget.checked;
    try {
      await api("/katalog/aktiv", { method: "POST", body: { aktiv: an } });
      katalogStand();
    } catch (e) { toast(e.message); }
  });
  $("ollama-model").addEventListener("change", modellwahlGeaendert);
  // Nach dem Tippen einer neuen Adresse gleich nachsehen, was dort liegt –
  // sonst zeigt die Liste die Modelle des alten Servers.
  $("ollama-url").addEventListener("change", modelleLaden);
  $("ollama-url").addEventListener("input", ollamaFelder);
  $("btn-camera").addEventListener("click", kameraOeffnen);
  $("kamera-ausloeser").addEventListener("click", kameraAusloesen);
  $("kamera-abbrechen").addEventListener("click", kameraSchliessen);
  // Escape am Rechner – dort kann die Kamera ebenfalls aufgehen.
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && !$("kamera").hidden) kameraSchliessen();
  });
  $("kamera-licht").addEventListener("click", kameraLicht);
  // Aus der Kamera heraus in die Mediathek: derselbe Dateidialog wie am
  // Rechner. Die Kamera geht dabei zu – sonst liefe sie hinter dem
  // Systemdialog weiter und zöge Strom.
  $("kamera-galerie").addEventListener("click", () => {
    kameraSchliessen(true);
    $("file-input").click();
  });
  $("kamera-zoom").addEventListener("click", (e) => {
    const knopf = e.target.closest("[data-zoom]");
    if (knopf) kameraZoomSetzen(Number(knopf.dataset.zoom));
  });
  const kamerasicht = $("kamera");
  kamerasicht.addEventListener("pointerdown", kameraZeigerAn);
  kamerasicht.addEventListener("pointermove", kameraZeigerBewegt);
  kamerasicht.addEventListener("pointerup", kameraZeigerAb);
  kamerasicht.addEventListener("pointercancel", kameraZeigerAb);
  // Im Hintergrund hat niemand etwas von einer laufenden Kamera – nur die
  // Anzeige am Gerät leuchtet weiter. Also sofort aus, nicht erst nach der
  // halben Minute Nachlauf.
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) kameraStromBeenden();
  });
  $("btn-manual-toggle").addEventListener("click", () => {
    const f = $("manual-form");
    f.hidden = !f.hidden;
    if (!f.hidden) { updateManualListBtn(); $("m-name").focus(); }
  });
  ["m-name", "m-id", "m-qty", "m-notes", "m-paid"].forEach((id) => {
    const e = $(id);
    if (e) e.addEventListener("input", entwurfSichern);
  });
  ["m-type", "m-cond"].forEach((id) => {
    const e = $(id);
    if (e) e.addEventListener("change", entwurfSichern);
  });
  $("btn-manual-list").addEventListener("click", pickListForManual);
  erfassenVerdrahten();
  $("btn-manual-add").addEventListener("click", addManual);
  $("btn-manual-want").addEventListener("click", addManualWanted);
  $("m-custom").addEventListener("change", applyCustomMode);
  $("m-img").addEventListener("change", (e) => {
    const f = e.target.files && e.target.files[0];
    if (f) uploadCustomImage(f);
  });
  $("m-img-clear").addEventListener("click", resetCustomImage);
  $("btn-scan-custom").addEventListener("click", customFromScan);
  $("m-img-from-scan").addEventListener("click", () => {
    if (lastScanFile) uploadCustomImage(lastScanFile);
  });
  setupCatalogSearch();
  $("file-input").addEventListener("change", (e) => {
    handlePhoto(e.target.files[0]);
    e.target.value = "";
  });

  // Bild per Drag & Drop auf die Scan-Fläche ziehen (Desktop)
  const dropZone = document.querySelector("[data-scan-drop]");
  if (dropZone) {
    ["dragenter", "dragover"].forEach((ev) =>
      dropZone.addEventListener(ev, (e) => {
        e.preventDefault();
        dropZone.classList.add("drag-over");
      }));
    ["dragleave", "dragend"].forEach((ev) =>
      dropZone.addEventListener(ev, (e) => {
        e.preventDefault();
        dropZone.classList.remove("drag-over");
      }));
    dropZone.addEventListener("drop", (e) => {
      e.preventDefault();
      dropZone.classList.remove("drag-over");
      const file = [...(e.dataTransfer.files || [])]
        .find((f) => f.type.startsWith("image/"));
      if (file) handlePhoto(file);
      else toast("Bitte eine Bilddatei ablegen");
    });
  }

  // Screenshot/Bild aus der Zwischenablage einfügen (nur im Scan-Tab)
  document.addEventListener("paste", (e) => {
    const scanView = $("view-scan");
    if (!scanView || scanView.hidden) return;
    const item = [...(e.clipboardData?.items || [])]
      .find((i) => i.type.startsWith("image/"));
    if (item) {
      const file = item.getAsFile();
      if (file) { handlePhoto(file); toast("Bild eingefügt 📋"); }
    }
  });
  document.querySelectorAll(".tab").forEach((b) =>
    b.addEventListener("click", () => showTab(b.dataset.tab)));
  // Die zuletzt gewählte Sortierung gilt als persönliche Einstellung und
  // wird im Profil gespeichert – auf dem nächsten Gerät steht sie genauso.
  $("sort").addEventListener("change", () => {
    loadCollection();
    saveSortPref($("sort").value);
  });
  $("type-filter").addEventListener("change", loadCollection);
  const collViewBtn = $("btn-collview");
  if (collViewBtn) {
    collViewBtn.addEventListener("click", () => {
      const i = COLL_ANSICHTEN.indexOf(collAnsicht());
      localStorage.setItem("bf_collview",
        COLL_ANSICHTEN[(i + 1) % COLL_ANSICHTEN.length]);
      applyCollView();
    });
  }
  let searchTimer;
  $("search").addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(loadCollection, 300);
  });

  // X in Suchfeldern: leert das Feld und stößt die zugehörige Suche neu an
  document.querySelectorAll(".search-clear").forEach((btn) => {
    const input = $(btn.dataset.clear);
    if (!input) return;
    const sync = () => btn.classList.toggle("show", input.value !== "");
    input.addEventListener("input", sync);
    // Auch wenn das Programm den Wert setzt („Filter zurücksetzen“, Sprung
    // zu einem Set, Formular leeren): Das löst kein `input` aus, und das ×
    // blieb stehen oder fehlte (Gesamttest 26.09.2026). Deshalb hängt sich
    // der Abgleich an den Setter dieses einen Felds.
    const wert = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
    Object.defineProperty(input, "value", {
      configurable: true,
      get() { return wert.get.call(this); },
      set(v) { wert.set.call(this, v); sync(); },
    });
    const leeren = () => {
      input.value = "";
      sync();
      input.focus();
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    btn.addEventListener("click", leeren);
    // Esc leert ebenso – aber nur, wenn etwas drinsteht; sonst gehört die
    // Taste dem Fenster (Schließen).
    input.addEventListener("keydown", (ev) => {
      if (ev.key !== "Escape" || input.value === "") return;
      ev.preventDefault();
      ev.stopPropagation();
      leeren();
    });
    sync();
  });

  if (state.token) { refreshMe(); showApp(); } else showLogin();
  startbildschirmSchliessen();
  // Erstes Fenster von Nupplo für Windows: Den Assistenten zeigt auf dem
  // NAS das Anlegen des Kontos – hier legt das Programm es selbst an, und
  // `/desktop/start` schickt einmalig `?willkommen=1` mit.
  // Mit `abgleich=se` oder `=wolke` (beim ersten Start gewählt)
  // geht es gleich zum Schritt Abgleich – der Rest des Assistenten bleibt
  // über „Zurück“ erreichbar.
  const startFrage = new URLSearchParams(location.search);
  if (state.token && (startFrage.has("willkommen")
      || ["se", "wolke"].includes(startFrage.get("abgleich")))) {
    history.replaceState(null, "", "/");
    await desktopAbfrage;
    if (state.desktop) {
      state.abgleichWunsch = startFrage.get("abgleich") || "";
      startWizard();
      if (["se", "wolke"].includes(state.abgleichWunsch)) { wizStep = WIZ_TFA; showWizStep(); }
    }
  }

  // Galerie: Tipp auf ein Kartenbild öffnet alle Katalogbilder der Figur.
  //
  // **Nicht in der kompakten Ansicht.** Dort ist die Kachel das Bild, und
  // ein Tipp soll den Steckbrief öffnen. Beides zusammen ergab zwei
  // Fenster übereinander: erst der Steckbrief, darüber die Großansicht
  // (29.08.2026). Größer machen kann man das Bild weiterhin – durch einen
  // Tipp auf das Bild **im** Steckbrief.
  document.addEventListener("click", (ev) => {
    const img = ev.target.closest(".card-img");
    if (!img || !img.src || img.src.startsWith("data:")) return;
    if (collAnsicht() === "kompakt"
        && img.closest("#collection-list")) return;
    let dazu = [];
    try { dazu = JSON.parse(img.dataset.bilder || "[]"); } catch (_) { /* egal */ }
    openGallery(imgGross(img.src), img.dataset.gid, img.dataset.gtype, dazu);
  });
  $("lightbox").addEventListener("click", (ev) => {
    if (ev.target.closest(".lb-nav, .lb-del")) return;
    closeGallery();
  });
  $("lb-del").addEventListener("click", eigenesFotoEntfernen);
  $("lb-prev").addEventListener("click", () => stepGallery(-1));
  $("lb-next").addEventListener("click", () => stepGallery(1));
  document.addEventListener("keydown", (ev) => {
    if ($("lightbox").hidden) return;
    if (ev.key === "Escape") closeGallery();
    if (ev.key === "ArrowLeft") stepGallery(-1);
    if (ev.key === "ArrowRight") stepGallery(1);
  });
  let touchX = null;
  $("lightbox").addEventListener("touchstart",
    (ev) => { touchX = ev.touches[0].clientX; }, { passive: true });
  $("lightbox").addEventListener("touchend", (ev) => {
    if (touchX == null) return;
    const dx = ev.changedTouches[0].clientX - touchX;
    touchX = null;
    if (Math.abs(dx) > 40) stepGallery(dx < 0 ? 1 : -1);
  }, { passive: true });
  $("lightbox-img").addEventListener("error", () => {
    // **Erst prüfen, ob überhaupt etwas geladen werden sollte.**
    //
    // `closeGallery` leert die Bildquelle – und eine geleerte Quelle löst
    // selbst ein `error`-Ereignis aus. Ohne diese Zeile meldete die App
    // bei **jedem** Schließen „Zu diesem Artikel gibt es kein Bild"
    // (29.08.2026, sofort nach dem Einbau der Meldung).
    if ($("lightbox").hidden || !gallery.urls.length) return;
    // Nicht existierende Bildvarianten still aussortieren.
    const kaputt = gallery.urls[gallery.idx];
    if (gallery.urls.length > 1) {
      gallery.urls.splice(gallery.idx, 1);
      gallery.idx = gallery.idx % gallery.urls.length;
      renderGallery();
      return;
    }
    // **Das letzte Bild ist tot – erst den Rückfall versuchen.**
    //
    // Bei Teilen baute der Server bis 2.71.0 eine Adresse, die es nie gab
    // (`ItemImage/PN/0/…` – dort gehört die Farbnummer hin). Die Galerie
    // ging daraufhin sofort wieder zu: „öffnet kurz und schließt sich
    // wieder". Die Adresse von der Karte lag die ganze Zeit daneben.
    if (gallery.ersatz && kaputt !== gallery.ersatz) {
      gallery.urls = [gallery.ersatz];
      gallery.idx = 0;
      renderGallery();
      return;
    }
    // Auch der Rückfall trägt nicht. Zuklappen – aber nicht wortlos, sonst
    // sieht es aus wie ein Fehler der App.
    closeGallery();
    toast(tr("Zu diesem Artikel gibt es kein Bild."));
  });

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }
  wireInstallCard();
  zugZumNeuladen();
  scanAuswahlEinrichten();
});

/* --------------------------------------- „Auf den Startbildschirm"

   Ob die App aus dem Browser oder vom Startbildschirm läuft, verrät der
   Anzeigemodus – auf iOS über ein eigenes Merkmal, das Apple nie ersetzt hat.
   Anbieten lässt sich das Hinzufügen aber nur dort, wo der Browser es
   erlaubt: Chromium meldet sich vorher mit `beforeinstallprompt`, Safari
   kennt keinen solchen Weg – dort bleibt nur die Anleitung. */

function isStandalone() {
  return window.matchMedia("(display-mode: standalone)").matches
    || window.navigator.standalone === true;
}

function isIOS() {
  const ua = navigator.userAgent;
  // iPad meldet sich seit iPadOS 13 als Macintosh – am Touch erkennbar.
  return /iPhone|iPod|iPad/.test(ua)
    || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

/* --------------------------------------- Nach unten ziehen = neu laden

   Vom Startbildschirm gestartet fehlt die Adressleiste – und damit der
   Knopf zum Neuladen. Auf iOS gibt es dort auch keine Geste dafür. Deshalb
   hier eine eigene, und nur dort: Im Browser macht der das schon selbst,
   zwei Anzeigen übereinander will niemand sehen. */

const PTR_SCHWELLE = 70;      // ab hier löst das Loslassen aus
const PTR_MAX = 110;          // weiter zieht es nicht mit

function zugZumNeuladen() {
  if (!isStandalone() || !("ontouchstart" in window)) return;
  // Der eigene Zug ersetzt den des Browsers, falls es ihn gibt
  document.body.style.overscrollBehaviorY = "contain";

  const anzeige = document.createElement("div");
  anzeige.className = "ptr";
  anzeige.setAttribute("aria-hidden", "true");
  anzeige.innerHTML = brickWelle(tr("Neu laden"), true);
  document.body.appendChild(alsEigenMerken(anzeige));

  let startY = null, startX = 0, zug = 0, laeuft = false;

  const zurueck = () => {
    startY = null;
    zug = 0;
    anzeige.classList.remove("ptr-an", "ptr-bereit");
    anzeige.style.transform = "";
  };

  // Nur ganz oben und nur, wenn nichts darüber liegt: Ein offenes Popup
  // scrollt selbst, da wäre der Zug ein Griff ins Leere.
  const freieBahn = () => window.scrollY <= 0
    && !document.getElementById("card-modal")
    && $("lightbox").hidden
    && $("update-lock").hidden;

  document.addEventListener("touchstart", (ev) => {
    if (laeuft || ev.touches.length !== 1 || !freieBahn()) return;
    startY = ev.touches[0].clientY;
    startX = ev.touches[0].clientX;
  }, { passive: true });

  document.addEventListener("touchmove", (ev) => {
    if (startY == null || laeuft) return;
    const dy = ev.touches[0].clientY - startY;
    const dx = Math.abs(ev.touches[0].clientX - startX);
    // Nach oben, quer oder inzwischen weggescrollt: kein Zug
    if (dy <= 0 || dx > dy || !freieBahn()) { zurueck(); return; }
    ev.preventDefault();                 // sonst wandert die Seite mit
    zug = Math.min(PTR_MAX, dy * 0.5);   // Widerstand, wie man ihn erwartet
    anzeige.classList.add("ptr-an");
    anzeige.classList.toggle("ptr-bereit", zug >= PTR_SCHWELLE);
    anzeige.style.transform = `translate(-50%, ${zug.toFixed(1)}px)`;
  }, { passive: false });

  document.addEventListener("touchend", () => {
    if (startY == null) return;
    if (zug >= PTR_SCHWELLE) {
      // Das Neuladen braucht einen Moment. Bis dahin muss der Zug beendet
      // sein, sonst hinge das Scrollen an einem Startpunkt von eben.
      laeuft = true;
      startY = null;
      zug = 0;
      anzeige.classList.add("ptr-laeuft");
      // Über `neuLadenMit`, damit der Speicher-Verlauf das nicht für einen
      // Absturz hält – dieselbe Falle wie beim Neustart des Servers.
      neuLadenMit("Nach unten gezogen");
      return;
    }
    zurueck();
  }, { passive: true });

  document.addEventListener("touchcancel", zurueck, { passive: true });
}

let installPrompt = null;

window.addEventListener("beforeinstallprompt", (ev) => {
  ev.preventDefault();            // eigenen Zeitpunkt wählen
  installPrompt = ev;
  updateInstallCard();
});

window.addEventListener("appinstalled", () => {
  installPrompt = null;
  updateInstallCard();
  toast("Nupplo liegt jetzt auf dem Startbildschirm 📲");
});

function updateInstallCard() {
  const card = $("install-card");
  if (!card) return;
  const touch = window.matchMedia("(pointer: coarse)").matches;
  // Nichts anbieten, wenn es schon liegt, weggeklickt wurde, oder am Rechner:
  // dort bietet der Browser das Installieren ohnehin in der Adresszeile an.
  if (isStandalone() || localStorage.getItem("bf_install_hidden") || !touch) {
    card.hidden = true;
    return;
  }

  const go = $("install-go");
  const text = $("install-text");
  if (installPrompt) {
    text.textContent = tr("Ein Tipp, und Nupplo startet künftig wie eine "
      + "eigene App – ohne Adresszeile, mit eigenem Symbol.");
    go.hidden = false;
    card.hidden = false;
  } else if (isIOS()) {
    // Safari kennt keinen Knopf dafür – hier hilft nur der Weg über „Teilen".
    text.innerHTML = tr("In Safari unten auf <b>Teilen</b> tippen (das "
      + "Quadrat mit dem Pfeil nach oben), dann <b>„Zum Home-Bildschirm“</b>. "
      + "Danach startet Nupplo wie eine eigene App.");
    go.hidden = true;
    card.hidden = false;
  } else if (!window.isSecureContext) {
    // Ohne HTTPS lässt kein Browser das Hinzufügen zu – das ist der Grund,
    // nicht ein fehlendes Feature. Also sagen, woran es liegt.
    text.innerHTML = tr("Dafür muss die App über <b>https</b> erreichbar "
      + "sein – über eine reine <b>http</b>-Adresse im Heimnetz erlauben die "
      + "Browser das Hinzufügen nicht. Einen verschlüsselten Zugang richtet "
      + "der Assistent unter <b>Mehr → Eigener Cloudflare-Tunnel</b> ein.");
    go.hidden = true;
    card.hidden = false;
  } else {
    card.hidden = true;           // Browser meldet sich vielleicht noch
  }
}

function wireInstallCard() {
  const go = $("install-go");
  if (!go) return;
  go.addEventListener("click", async () => {
    if (!installPrompt) return;
    go.disabled = true;
    try {
      installPrompt.prompt();
      await installPrompt.userChoice;
    } catch (_) { /* abgebrochen – dann bleibt die Karte stehen */ }
    installPrompt = null;         // gilt nur einmal
    go.disabled = false;
    updateInstallCard();
  });
  $("install-hide").addEventListener("click", () => {
    localStorage.setItem("bf_install_hidden", "1");
    updateInstallCard();
  });
}

/* Erster Aufschlag des Katalogreiters. Die Themenliste ändert sich nur,
   wenn ein neuer Abzug kommt – sie einmal je Sitzung zu holen reicht,
   die Liste darunter wird bei jedem Öffnen frisch gelesen (der
   Besitzstand kann sich anderswo geändert haben). */
let katThemenGeholt = false;

async function katalogReiterOeffnen() {
  if (!katThemenGeholt) {
    katThemenGeholt = await katThemenLaden();
    if (!katThemenGeholt) {
      $("kat-liste").innerHTML = "";
      $("kat-leer").hidden = false;
      // Zwei sehr verschiedene Gründe für dieselbe leere Seite: Entweder
      // liegt kein Katalog vor, oder man hat sich alle Themen selbst
      // ausgeblendet. Ohne den Unterschied sucht man am falschen Ende.
      // Drei Gründe für dieselbe leere Seite, und sie führen an ganz
      // verschiedene Enden.
      $("kat-leer").textContent =
        // „Nur Figuren“ nur, wenn es überhaupt Figuren gibt – ohne jeden
        // Katalog stand hier sonst dieser Satz statt „nicht geladen“.
        (katArten && !katArten[katStand.art] && katStand.art === "set"
         && katArten.minifig)
          ? tr("Der Katalog enthält bisher nur Figuren, keine Sets.")
          : (katThemenAlle.length
             ? tr("Alle Themen sind ausgeblendet. Unter Mehr → Katalog-Themen "
                  + "wieder einschalten.")
             : tr("Der Katalog ist auf dieser Instanz noch nicht geladen."));
      $("kat-balken").hidden = true;
      $("kat-zahl").textContent = "0";
      return;
    }
  }
  katListeLaden();
}

/* ── Zurück zum Anfang ──────────────────────────────────────────────────
   Gilt für jede lange Liste, nicht nur den Katalog: Sammlung, Wünsche,
   Katalog – überall scrollt das Fenster, überall ist der Weg zurück nach
   oben sonst ein langes Wischen.

   Der Knopf erscheint erst nach zwei Bildschirmhöhen. Früher wäre er im
   Weg, ohne je gebraucht zu werden. */
const NACH_OBEN_AB = 2;          // Bildschirmhöhen

function nachObenPruefen() {
  const knopf = $("btn-nach-oben");
  if (!knopf) return;
  // In Popups und während der Update-Sperre hat er nichts zu suchen.
  const gestoert = !$("update-lock").hidden
    || document.getElementById("card-modal")
    || document.getElementById("kat-modal");
  knopf.hidden = gestoert
    || window.scrollY < window.innerHeight * NACH_OBEN_AB;
}

function nachObenVerdrahten() {
  const knopf = $("btn-nach-oben");
  if (!knopf) return;
  knopf.addEventListener("click", () => {
    // Hart, nicht sanft: Aus 90.000 Pixeln sanft heraufzufahren dauert
    // Sekunden und lädt unterwegs jedes Bild, an dem es vorbeikommt.
    window.scrollTo({ top: 0, behavior: "auto" });
    knopf.hidden = true;
  });
  let takt = null;
  addEventListener("scroll", () => {
    if (takt) return;
    takt = requestAnimationFrame(() => { takt = null; nachObenPruefen(); });
  }, { passive: true });
}

/* ── Katalog-Themen verwalten ───────────────────────────────────────────
   Bei 199 Themen ist die Auswahl im Katalog-Reiter ohne Vorsortierung
   unbrauchbar. Hier bekommt jedes einen Stern (steht dann oben) und ein
   Auge (steht sonst gar nicht mehr da).

   Beides getrennt: Wer ein Thema wieder einblendet, will seinen Stern
   wiederfinden. */
let katThemenAlle = [];

function katThemenZeile(t) {
  return `<div class="kat-themen-zeile${t.aus ? " ist-aus" : ""}"
       data-thema="${esc(t.thema)}">
    <span class="kat-themen-name">${esc(t.thema)}</span>
    <span class="kat-themen-zahl">${t.besitz}/${t.anzahl}</span>
    <!-- Gefülltes und leeres Zeichen statt bloßer Deckkraft: Ein
         farbiges Emoji sieht ausgegraut fast aus wie eingeschaltet, und
         wer die Liste durchgeht, muss den Zustand auf einen Blick sehen. -->
    <button class="kat-themen-schalter${t.fav ? " an" : ""}" data-schalter="fav"
      aria-pressed="${t.fav ? "true" : "false"}"
      aria-label="${esc(tr("Als Favorit oben zeigen"))}"
      >${t.fav ? "★" : "☆"}</button>
    <button class="kat-themen-schalter${t.aus ? "" : " an"}" data-schalter="sicht"
      aria-pressed="${t.aus ? "false" : "true"}"
      aria-label="${esc(tr("In der Auswahl zeigen"))}"
      >${t.aus ? "☐" : "☑"}</button>
  </div>`;
}

function katThemenStand() {
  const an = katThemenAlle.filter((t) => !t.aus).length;
  const fav = katThemenAlle.filter((t) => t.fav).length;
  $("kat-themen-stand").textContent =
    `${an}/${katThemenAlle.length}` + (fav ? ` · ★ ${fav}` : "");
}

function katThemenZeichnen() {
  const suche = _such_klein($("kat-themen-suche").value);
  const sichtbar = katThemenAlle.filter((t) =>
    !suche || _such_klein(t.thema).includes(suche));
  $("kat-themen-liste").innerHTML = sichtbar.length
    ? sichtbar.map(katThemenZeile).join("")
    : `<p class="empty">${esc(tr("Kein Thema gefunden."))}</p>`;
  katThemenStand();
}

/* Nur die eine Zeile umstellen, nicht die ganze Liste.

   Neu zu zeichnen wäre einfacher, hängt aber die angeklickte Zeile ab –
   der nächste Tipper auf dieselbe oder eine benachbarte Zeile geht dann
   ins Leere, weil der Knoten nicht mehr im Dokument steht. Beim
   Durchgehen von 199 Themen tippt man schnell, und jeder zweite Tipper
   wäre verloren gewesen (29.08.2026). */
function katThemenZeileAuffrischen(zeile, t) {
  zeile.classList.toggle("ist-aus", !!t.aus);
  const stern = zeile.querySelector('[data-schalter="fav"]');
  stern.textContent = t.fav ? "★" : "☆";
  stern.classList.toggle("an", !!t.fav);
  stern.setAttribute("aria-pressed", t.fav ? "true" : "false");
  const auge = zeile.querySelector('[data-schalter="sicht"]');
  auge.textContent = t.aus ? "☐" : "☑";
  auge.classList.toggle("an", !t.aus);
  auge.setAttribute("aria-pressed", t.aus ? "false" : "true");
  katThemenStand();
}

/* Kleinschreibung ohne Sonderzeichen – „Herr der Ringe" soll auch auf
   „herr" anspringen, und „Coca-Cola" auf „cocacola". */
function _such_klein(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9äöüß]/g, "");
}

async function katThemenLadenAlle() {
  try {
    const d = await api(`/katalog/liste/themen?alle=1&art=${katStand.art}`);
    katArten = d.arten || null;
    katThemenAlle = d.themen;
    $("kat-themen-card").hidden = !d.themen.length;
    katThemenZeichnen();
  } catch (err) {
    $("kat-themen-card").hidden = true;
  }
}

async function katThemenSchalten(zeile, knopf) {
  const thema = zeile.dataset.thema;
  const eintrag = katThemenAlle.find((t) => t.thema === thema);
  if (!eintrag) return;
  const feld = knopf.dataset.schalter === "fav" ? "fav" : "sicht";
  const an = !knopf.classList.contains("an");
  const rumpf = { thema };
  if (feld === "fav") rumpf.fav = an;
  else rumpf.sichtbar = an;
  // Sofort umstellen, bei Fehlschlag zurückdrehen – wer zwanzig Themen
  // durchgeht, wartet nicht zwanzigmal auf den Server.
  if (feld === "fav") eintrag.fav = an;
  else eintrag.aus = !an;
  katThemenZeileAuffrischen(zeile, eintrag);
  try {
    await api("/katalog/themen/wahl", { method: "POST", body: rumpf });
    katThemenGeholt = false;      // die Auswahl im Katalog neu holen
  } catch (err) {
    if (feld === "fav") eintrag.fav = !an;
    else eintrag.aus = an;
    katThemenZeileAuffrischen(zeile, eintrag);
    toast(tr("Ging nicht."));
  }
}

function katThemenVerdrahten() {
  const liste = $("kat-themen-liste");
  if (!liste) return;
  liste.addEventListener("click", (ev) => {
    const knopf = ev.target.closest(".kat-themen-schalter");
    const zeile = ev.target.closest(".kat-themen-zeile");
    if (knopf && zeile) katThemenSchalten(zeile, knopf);
  });
  let takt = null;
  $("kat-themen-suche").addEventListener("input", () => {
    clearTimeout(takt);
    takt = setTimeout(katThemenZeichnen, 150);
  });
  document.querySelectorAll("[data-themenalle]").forEach((b) => {
    b.addEventListener("click", async () => {
      try {
        await api(`/katalog/themen/wahl/alle?art=${katStand.art}`,
          { method: "POST", body: { was: b.dataset.themenalle } });
        katThemenGeholt = false;
        await katThemenLadenAlle();
      } catch (err) { toast(tr("Ging nicht.")); }
    });
  });
}

/* BrickLinks Kategoriebaum holen – für die Themen der Sets.

   Ein einziger Abruf der offiziellen API. Figuren tragen ihr Thema im
   Kürzel, Sets nur in der Kategorie, und die kommt als Nummer. */
function katKategorienVerdrahten() {
  const knopf = $("btn-katalog-kategorien");
  if (!knopf) return;
  knopf.addEventListener("click", async () => {
    const stand = $("katalog-kategorien-stand");
    knopf.disabled = true;
    stand.textContent = tr("Wird geholt …");
    try {
      const d = await api("/katalog/kategorien", { method: "POST" });
      stand.textContent = tr("{n} Kategorien geholt.", { n: d.kategorien });
      toast(stand.textContent);   // der Block verschwindet gleich, s. o.
      katThemenGeholt = false;
      katalogStand();
    } catch (e) {
      stand.textContent = e.message;
    } finally {
      knopf.disabled = false;
    }
  });
}

/* ── Jedipedia-Verweis ──────────────────────────────────────────────────
   Ein kleines ⓘ bei Star-Wars-Figuren, das die Figur im deutschen
   Star-Wars-Wiki nachschlägt.

   **Gesucht wird, nicht direkt verlinkt.** Der Katalog ist englisch, die
   Jedipedia deutsch: „Battle Droid" heißt dort „B1-Kampfdroide", und
   `/wiki/Battle_Droid` wäre eine tote Adresse. Die Suche des Wikis springt
   von selbst in den Artikel, sobald der Begriff der Titel ist – und genau
   darauf zielt die Begriffsbildung unten.

   **Und wo das nicht reicht, steht es in `jedipedia-titel.js`.** „Bespin
   Guard" heißt dort „Bespin-Sicherheitskräfte" – das lässt sich nicht
   ableiten. Die Zuordnung hat `tools/jedipedia_titel.py` einmal gegen das
   Wiki geprüft; im Betrieb wird nichts abgerufen.

   **Schlüssel sind Namen, nie BrickLinks Beschreibungen.** In 2.77.0 lag
   hier eine Tabelle, deren Schlüssel ganze Katalognamen waren, samt
   „Light Bluish Gray Head" – das ist BrickLinks Inhalt und wurde wieder
   entfernt. Was `jedipediaBegriff` übrig lässt, ist der Name der Figur
   und – wenn eine dabeisteht – ihre Einheit.

   Und **nur bei Star Wars**: Das Wiki kennt nichts anderes. Bei einer
   City-Figur wäre der Verweis eine leere Trefferliste. */
const JEDIPEDIA_SUCHE =
  "https://www.jedipedia.net/wiki/Spezial:Suche?search=";
const JEDIPEDIA_ARTIKEL = "https://www.jedipedia.net/wiki/";

/* Eine Kennung wie IG-88, R2-D2, C1-10P, U-3PO. */
const JEDIPEDIA_KENNZEICHEN = /^[A-Z0-9]{1,4}[-–][A-Z0-9]{1,5}$/;

/* Was hinter einem Komma eine **Einheit** ist und keine Beschreibung.
   Erlaubt statt verboten: Eine Verbotsliste müsste jede Bemalung kennen,
   die BrickLink sich je ausdenkt. Eine Einheit sieht immer gleich aus. */
const JEDIPEDIA_EINHEIT =
  /(\b\d+(st|nd|rd|th)\b|\b(Legion|Battalion|Corps|Company|Squadron|Squad|Guard|Force|Unit|Division|Regiment|Brigade)\b)/i;

function istStarWars(itemId) {
  return /^sw(tv)?\d/i.test(String(itemId || ""));
}

/* Der Katalogname trägt die Variante mit: „Boba Fett - Classic Grays".
   Gesucht wird nach der Figur, nicht nach ihrer Bemalung.

   **Steht in der Klammer eine Kennung, ist sie der Name.** „Assassin Droid
   (IG-88)" wurde vorher zu „Assassin Droid" – Trefferliste, obwohl „IG-88"
   ein Artikel ist. Die Klammer wegzuwerfen war genau falsch herum.

   Muss Zeichen für Zeichen dasselbe liefern wie `begriff()` in
   `tools/jedipedia_titel.py`: Die Tabelle ist damit beschriftet. Ein Test
   vergleicht beide Fassungen an echten Katalognamen. */
function jedipediaBegriff(name) {
  /* **Klammern zuerst weg, dann am Bindestrich trennen.** Andersherum
     zerschneidet „AT-DP Pilot (Imperial Combat Driver - White Uniform)"
     mitten in der Klammer, und übrig bleibt eine offene Klammer. */
  const ganz = String(name || "");
  const ohne = ganz.replace(/\([^)]*\)/g, " ").split(" - ")[0];
  /* Eine Kennung gewinnt, wo immer sie steht – in der Klammer wie hinter
     einem Komma. Sie ist im Wiki **selbst** der Artikeltitel, damit
     springt die Suche von allein hinein. */
  const stuecke = (ganz.match(/\(([^)]*)\)/g) || [])
    .map((s) => s.slice(1, -1))
    .concat(ohne.split(","));
  for (const stueck of stuecke) {
    if (JEDIPEDIA_KENNZEICHEN.test(stueck.trim())) return stueck.trim();
  }
  /* Hinter dem Komma steht zweierlei: BrickLinks **Beschreibung** (Farbe,
     Bedruckung, „Young") – die fliegt raus – und die **Einheit**, die im
     Wiki einen eigenen Artikel hat. Bei „Clone Trooper Commander, 187th
     Legion" ist die 187. Legion der interessantere Verweis. */
  const teile = ohne.split(",").map((x) => x.trim());
  const behalten = [teile[0]].concat(
    teile.slice(1).filter((x) => JEDIPEDIA_EINHEIT.test(x)));
  return behalten.join(", ")
    .replace(/\s+/g, " ")
    .replace(/^[\s,;-]+|[\s,;-]+$/g, "");
}

/* Für die Suche taugt nur einer der Namen: „The Mandalorian / Din Djarin /
   'Mando'" als Ganzes findet nichts. */
function jedipediaSuchbegriff(begriff) {
  return String(begriff || "").split("/")[0].trim().replace(/^['"]|['"]$/g, "")
    || String(begriff || "");
}

function jedipediaZiel(begriff) {
  /* `typeof`, nicht `window.…`: Fehlt die Tabellendatei (alter
     Zwischenspeicher, blockiertes Skript), ist der Name schlicht nicht
     vergeben – und dann bleibt es bei der Suche, statt dass hier alles
     stehenbleibt. */
  const titel = (typeof JEDIPEDIA_TITEL === "object" && JEDIPEDIA_TITEL)
    ? JEDIPEDIA_TITEL[begriff] : "";
  if (titel) {
    return JEDIPEDIA_ARTIKEL + encodeURIComponent(titel.replace(/ /g, "_"));
  }
  return JEDIPEDIA_SUCHE + encodeURIComponent(jedipediaSuchbegriff(begriff));
}

function jedipediaLink(itemId, name) {
  if (!state.jedipedia || !istStarWars(itemId)) return "";
  const begriff = jedipediaBegriff(name);
  if (!begriff) return "";
  return `<a class="jedi-link" target="_blank" rel="noopener noreferrer"
     href="${esc(jedipediaZiel(begriff))}"
     title="${esc(tr("In der Jedipedia nachschlagen"))}"
     aria-label="${esc(tr("In der Jedipedia nachschlagen"))}">ⓘ</a>`;
}

/* Was Angebotspreise kosten, hängt an der Quelle: Mit eigenem Schlüssel
   sind es zusätzliche Abrufe, beim Preisdienst gibt es sie bisher nur für
   die Nummern, nach denen im Tauschnetz gefragt wird. */
function angeboteHinweis() {
  const el = $("angebote-quelle-hint");
  if (!el) return;
  // Ohne Preisquelle gibt es auch keine Angebote. Der Schalter tat dann
  // nichts und sah trotzdem aus, als ginge es.
  // Angebote („ab“) gibt es seit 3.9.17 nur mit eigenem Schlüssel; der
  // Preisdienst führt nur Verkäufe. Ohne Schlüssel kein Schalter, der
  // nichts täte.
  // Seit 25.11.2026 immer zu sehen, ohne Schlüssel ausgegraut – sonst
  // suchte man den Schalter, statt zu lesen, warum er nicht geht.
  const ohne = !state.bricklinkPrices || state.preisquelle === "hub";
  $("angebote-wahl").hidden = false;
  $("angebote-wahl").classList.toggle("ausgegraut", ohne);
  $("opt-angebote").disabled = ohne;
  if (ohne) {
    el.textContent = tr("Nur mit eigenem BrickLink-Schlüssel (Mehr → Preise). "
      + "Der Nupplo-Preisdienst kennt nur Verkäufe.");
    return;
  }
  el.textContent = state.desktop
    ? tr("Kostet zusätzliche BrickLink-Abrufe, deshalb nur im Steckbrief und "
      + "nicht für ganze Listen. Angebote werden nicht gespeichert.")
    : tr("Kostet zusätzliche BrickLink-Abrufe. Angebote werden "
      + "nicht gespeichert.");
}

function angeboteVerdrahten() {
  // Brickmerges Angebotspreis gleich daneben und genauso: aus, bis man ihn
  // will („genauso wie die ab-Preise von Bricklink optional“, Sven). Die
  // Setbilder ebenso („Aber auch abschaltbar bitte“, 10.10.2026).
  for (const [id, feld, pfad] of [
    ["opt-brickmerge-preise", "brickmergePreise", "brickmerge_preise"],
    ["opt-brickmerge-bilder", "brickmergeBilder", "brickmerge_bilder"],
  ]) {
    const bm = $(id);
    if (!bm) continue;
    bm.addEventListener("change", async () => {
      const an = bm.checked;
      state[feld] = an;
      try {
        await api(`/settings/${pfad}`, { method: "POST", body: { an } });
      } catch (e) {
        bm.checked = !an;
        state[feld] = !an;
        toast(tr("Ging nicht."));
      }
    });
  }
  const schalter = $("opt-angebote");
  if (!schalter) return;
  schalter.addEventListener("change", async () => {
    const an = schalter.checked;
    state.angebote = an;
    try {
      await api("/settings/angebotspreise", { method: "POST", body: { an } });
    } catch (e) {
      schalter.checked = !an;
      state.angebote = !an;
      toast(tr("Ging nicht."));
    }
  });
}

/* ── Bauanleitung bei LEGO ─────────────────────────────────────────
   Ein Verweis auf LEGOs Seite mit den Bauanleitungen zu einer Setnummer
   (08.10.2026 gewünscht). Die Adresse gibt es für jede Nummer; ob LEGO
   dort eine Anleitung hat, zeigt erst die Seite – bei Sets ab etwa 1999
   fast immer (stichprobenartig geprüft), bei ganz alten oft nicht.
   Artikelseiten verlinken wir bewusst nicht: Die gibt es nur für Sets,
   die gerade verkauft werden.

   Wahl je Benutzer: aus (Vorgabe), nur Browseransicht, nur Handyansicht
   oder beides. „Handy" heißt die schmale Darstellung – dieselbe Grenze
   wie im Stil (560 px). */
const BAUANLEITUNG_SCHMAL = "(max-width: 560px)";

function bauanleitungSichtbar() {
  const wo = state.bauanleitung || "aus";
  if (wo === "beide") return true;
  if (wo === "aus") return false;
  const schmal = window.matchMedia(BAUANLEITUNG_SCHMAL).matches;
  return wo === "handy" ? schmal : !schmal;
}

function bauanleitungUrl(setNr) {
  const nr = String(setNr || "").replace(/-\d+$/, "");
  if (!/^\d{3,7}$/.test(nr)) return "";
  return `https://www.lego.com/${lang === "en" ? "en-gb" : "de-de"}`
    + `/service/building-instructions/${encodeURIComponent(nr)}`;
}

function bauanleitungLink(setNr, klasse = "mini-btn link") {
  if (!bauanleitungSichtbar()) return "";
  const url = bauanleitungUrl(setNr);
  return url ? `<a class="${klasse}" href="${esc(url)}" target="_blank"
    rel="noopener noreferrer">${esc(tr("Bauanleitung"))} ↗</a>` : "";
}

function bauanleitungVerdrahten() {
  const wahl = $("opt-bauanleitung");
  if (!wahl) return;
  wahl.addEventListener("change", async () => {
    const vorher = state.bauanleitung;
    state.bauanleitung = wahl.value;
    try {
      await api("/settings/bauanleitung", { method: "POST", body: { wo: wahl.value } });
    } catch (e) {
      wahl.value = vorher;
      state.bauanleitung = vorher;
      toast(tr("Ging nicht."));
    }
  });
}

function jedipediaVerdrahten() {
  const schalter = $("opt-jedipedia");
  if (!schalter) return;
  schalter.addEventListener("change", async () => {
    const an = schalter.checked;
    state.jedipedia = an;
    try {
      await api("/settings/jedipedia", { method: "POST", body: { an } });
    } catch (e) {
      schalter.checked = !an;
      state.jedipedia = !an;
      toast(tr("Ging nicht."));
    }
  });
}
