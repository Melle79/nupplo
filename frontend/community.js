/* Tausch-Netzwerk (Community) – der Teil der Oberfläche.

   Verbindung per Einladung (Karte unter Mehr), der Tausch-Tab mit Angeboten
   und Mitgliedern, Vorgänge mit Ende-zu-Ende-verschlüsselten Nachrichten,
   Melden. Der Gegenpart auf dem Server ist `backend/community.py`.

   **Warum eine eigene Datei.** Bis 2.88.51 stand das mitten in `app.js`.
   Das Netzwerk soll zu einer Community wachsen (Profile, Entdecken); dafür
   braucht es einen eigenen Platz. Verhalten hat sich beim Umzug nicht
   geändert.

   **Geladen vor `app.js`**, als gewöhnliches Skript: Beide teilen sich die
   globalen Namen (`state`, `api`, `tr`, `$` …). Hier steht auf oberster
   Ebene nichts, das beim Laden schon etwas aus `app.js` bräuchte – nur
   Funktionen und Variablen mit festem Anfangswert. Ein Test hält das fest.

   **Bleibt optional.** Ohne Einladung ist nichts davon sichtbar: Der Tab
   erscheint erst, wenn die Instanz beigetreten ist (`updateHubTab`). */

/* ---------------------------------------- Tausch-Hub: Verbindung (Einstellungen)
   Adresse ist fest hinterlegt; hier nur Token (Admin) bzw. Einladungscode. */
let hubWired = false;

async function loadHubCard() {
  wireHubConnectOnce();
  try {
    renderHubStatus(await api("/hub?refresh=1"));
  } catch (_) { /* Karte bleibt leer, wenn der Status nicht kommt */ }
}

function renderHubStatus(s) {
  const on = s && s.connected;
  $("hub-connect-box").hidden = on;
  $("hub-connected-box").hidden = !on;
  if (s && s.url) $("hub-url-line").textContent = s.url;
  // Schon der Beitritt abgelehnt, weil die Installation gesperrt ist?
  const ig = !on && s && s.installation_gesperrt;
  $("hub-inst-gesperrt").hidden = !ig;
  if (ig) {
    $("hub-inst-gesperrt-grund").textContent = [
      ig.grund ? tr("Grund: {grund}", { grund: ig.grund }) : "",
      ig.bis ? tr("Die Sperre endet am {datum}.", { datum: datumText(ig.bis) }) : "",
    ].filter(Boolean).join(" ");
    zeigeSperrStellungnahme("hub-inst-stellung");
  }
  if (!on) return;
  $("hub-member-name").textContent = s.display_name || "(unbenannt)";
  $("hub-admin-badge").hidden = !s.is_admin;
  uebKarte();
}

function wireHubConnectOnce() {
  if (hubWired) return;
  hubWired = true;
  const err = $("hub-connect-error");

  const afterConnect = (s, msg) => {
    renderHubStatus(s);
    state.hubConnected = true;
    updateHubTab();
    toast(msg);
  };

  $("hub-connect-invite").addEventListener("click", async () => {
    err.hidden = true;
    const invite_code = $("hub-invite-in").value.trim();
    const display_name = $("hub-name-in").value.trim();
    if (!invite_code || !display_name) {
      err.textContent = tr("Einladungscode und Anzeigename angeben.");
      err.hidden = false; return;
    }
    try {
      afterConnect(await api("/hub/connect", { method: "POST",
        body: { invite_code, display_name } }), "Dem Netzwerk beigetreten 🤝");
      // Direkt danach durch die Einstellungen führen – überspringbar.
      communityPlanerStarten();
    } catch (e) {
      err.textContent = e.message; err.hidden = false;
      // Abgelehnt, weil die Installation gesperrt ist? Dann zeigt der
      // Status das samt „Stellung nehmen“.
      api("/hub").then(renderHubStatus).catch(() => {});
    }
  });

  $("hub-disconnect").addEventListener("click", async () => {
    if (!(await frage(tr("Aus dem Tausch-Netzwerk abmelden? Deine Angebote und "
      + "Wünsche werden dort herausgenommen. Zum Wiederkommen brauchst du "
      + "eine neue Einladung."), { gefahr: true }))) return;
    try {
      const r = await api("/hub/disconnect", { method: "POST" });
      renderHubStatus({ connected: false });
      state.hubConnected = false;
      updateHubTab();
      toast(r.hub_informiert === false
        ? tr("Getrennt – der Hub war nicht erreichbar. Deine Angebote "
          + "verschwinden dort erst mit der Pause wegen Inaktivität.")
        : tr("Abgemeldet – deine Angebote sind aus dem Netzwerk genommen."));
    } catch (e) { toast(e.message); }
  });
}

function massnahmeText(kind) {
  const namen = { hinweis: "Hinweis", verwarnung: "Verwarnung",
    sperre_zeit: "Befristete Sperre", sperre: "Sperre" };
  return tr(namen[kind] || kind);
}

/* Grund und Ende einer Sperre – seit Hub 1.20.0 schickt der Hub beides mit. */
function zeigeSperrgrund(b) {
  const el = $("hub-blocked-grund");
  // Steht ein Ende fest, ist es nicht „bis auf Weiteres“ – beides zugleich
  // stand bis 2.90.20 im selben Kasten.
  $("hub-blocked-dauer").hidden = !!(b && b.bis);
  if (!b || (!b.grund && !b.bis)) { el.textContent = ""; return; }
  const teile = [];
  if (b.grund) teile.push(tr("Grund: {grund}", { grund: b.grund }));
  if (b.bis) {
    teile.push(tr("Die Sperre endet am {datum}.", { datum:
      new Date(b.bis * 1000).toLocaleDateString(dateLocale()) }));
  }
  el.textContent = teile.join(" ");
}

/* Mitteilungen des Hub-Admins (Hinweis, Verwarnung, Sperre) – sie stehen
   oben im Tausch-Tab, bis man „Verstanden“ drückt. Wer gemeldet hat,
   steht bewusst nicht dabei. Seit Hub 1.25.0 kann man dazu Stellung
   nehmen; bis dahin blieb eine Verwarnung ohne Gegenrede im Verlauf
   stehen (04.10.2026). */
function zeigeHinweise(liste) {
  const box = $("hub-hinweise");
  box.innerHTML = liste.map((h) => `
    <div class="warn-line${h.kind === "hinweis" ? " info" : ""}" data-hinweis="${h.id}">
      <b>📣 ${esc(massnahmeText(h.kind))}</b>
      <span class="sub">· ${esc(datumText(h.created_at))}</span><br>
      ${h.text ? esc(h.text) + "<br>" : ""}
      ${h.until ? esc(tr("Gesperrt bis {datum}.", { datum: datumText(h.until) })) + "<br>" : ""}
      ${stellungnahmeText(h)}
      <div class="hinweis-knoepfe">
        <button class="mini-btn" data-verstanden="${h.id}">${esc(tr("Verstanden"))}</button>
        ${h.ruecknahme_von ? "" : stellungnahmeKnopf(h)}
      </div>
      <div class="stellungnahme-form" hidden></div>
    </div>`).join("");
  box.querySelectorAll("[data-verstanden]").forEach((b) => {
    b.addEventListener("click", async () => {
      try {
        const r = await api(`/hub/hinweise/${b.dataset.verstanden}/gelesen`,
          { method: "POST" });
        zeigeHinweise(r.hinweise || []);
      } catch (e) { toast(e.message); }
    });
  });
  verdrahteStellungnahme(box, liste, (r) => zeigeHinweise(r.hinweise || []));
}

function datumText(ts) {
  return new Date(ts * 1000).toLocaleDateString(dateLocale());
}

function stellungnahmeText(h) {
  if (!h.reply_text) return "";
  return `<span class="sub">${esc(tr("Deine Stellungnahme vom {datum}:",
    { datum: datumText(h.reply_at) }))}</span> ${esc(h.reply_text)}<br>`;
}

function stellungnahmeKnopf(h) {
  return `<button class="mini-btn" data-stellung="${h.id}">${esc(tr(
    h.reply_text ? "Stellungnahme ändern" : "Stellung nehmen"))}</button>`;
}

/* Das Feld klappt unter der Mitteilung auf. Erneutes Senden ersetzt die
   alte Stellungnahme – der Hub-Admin sieht immer nur die letzte. */
function verdrahteStellungnahme(box, liste, danach,
  ziel = (h) => `/hub/hinweise/${h.id}/stellungnahme`) {
  box.querySelectorAll("[data-stellung]").forEach((b) => {
    b.addEventListener("click", () => {
      const zeile = b.closest("[data-hinweis]");
      const form = zeile.querySelector(".stellungnahme-form");
      const h = liste.find((x) => String(x.id) === b.dataset.stellung) || {};
      if (!form.hidden) { form.hidden = true; return; }
      form.innerHTML = `
        <textarea rows="4" maxlength="2000">${esc(h.reply_text || "")}</textarea>
        <span class="sub" data-zaehler></span><br>
        <div class="hinweis-knoepfe">
          <button class="mini-btn" data-senden>${esc(tr("Stellungnahme senden"))}</button>
          <button class="mini-btn" data-abbrechen>${esc(tr("Abbrechen"))}</button>
        </div>
        <span class="sub">${esc(tr("Das liest nur der Hub-Admin. Senden "
          + "ersetzt eine frühere Stellungnahme."))}</span>`;
      form.hidden = false;
      const feld = form.querySelector("textarea");
      const zaehler = () => {
        form.querySelector("[data-zaehler]").textContent =
          tr("{n} von 2000 Zeichen", { n: feld.value.length });
      };
      feld.addEventListener("input", zaehler);
      zaehler();
      feld.focus();
      form.querySelector("[data-abbrechen]").addEventListener("click", () => {
        form.hidden = true;
      });
      form.querySelector("[data-senden]").addEventListener("click", async (ev) => {
        const text = feld.value.trim();
        if (!text) { toast(tr("Bitte schreib, was du dazu sagen möchtest.")); return; }
        ev.target.disabled = true;
        try {
          const r = await api(ziel(h), { method: "POST", body: { text } });
          toast(tr("Stellungnahme gesendet"));
          danach(r);
          ladeMitteilungen();
        } catch (e) {
          toast(e.message);
          ev.target.disabled = false;
        }
      });
    });
  });
}

/* Stellung nehmen zur Sperre selbst (ab Hub 1.26.0). Mit Konto fragt die
   Instanz den Hub nach der Sperre; ohne Konto – wenn schon der Beitritt
   abgelehnt wurde – spricht der Server als Installation. Erneutes Senden
   ersetzt die frühere Stellungnahme. */
async function zeigeSperrStellungnahme(boxId) {
  const box = $(boxId);
  let d;
  try { d = await api("/hub/sperre"); } catch (_) { box.innerHTML = ""; return; }
  const moeglich = d.sperre || d.stellungnahme_moeglich;
  if (!moeglich) { box.innerHTML = ""; return; }
  const h = Object.assign({ id: "sperre" }, d.sperre || {});
  box.innerHTML = `<div data-hinweis="sperre">
      ${stellungnahmeText(h)}
      <div class="hinweis-knoepfe">${stellungnahmeKnopf(h)}</div>
      <div class="stellungnahme-form" hidden></div>
    </div>`;
  verdrahteStellungnahme(box, [h], () => zeigeSperrStellungnahme(boxId),
    () => "/hub/sperre/stellungnahme");
}

/* Der eigene Verlauf: alle Mitteilungen, auch bestätigte und
   zurückgenommene. Geht auch während einer Sperre – dann ist er gleich
   aufgeklappt, denn oben steht sonst nur „gesperrt“. */
/* Der Kasten steht nur da, wenn er etwas enthält: Den Hub-Admin
   anschreiben kann man von hier nicht, ein leerer Kasten führt also
   nirgendwohin (07.10.2026). Sind alle gelöscht, verschwindet er. */
let hubVerwaist = false;
async function ladeMitteilungen() {
  const box = $("hub-mitteilungen");
  const liste = $("hub-mitteilungen-liste");
  if (hubVerwaist) { box.hidden = true; return; }
  let m;
  try {
    m = (await api("/hub/mitteilungen")).mitteilungen || [];
  } catch (_) {
    m = [];                     // Hub zu alt oder nicht erreichbar
  }
  box.hidden = !m.length;
  if (!m.length || !box.open) return;
  liste.innerHTML = m.map((h) => {
    const weg = !!h.revoked_at;
    return `
    <div class="warn-line${h.kind === "hinweis" ? " info" : ""}" data-hinweis="${h.id}">
      <span${weg ? ' class="zurueckgenommen"' : ""}>
        <b>${esc(massnahmeText(h.kind))}</b>
        <span class="sub">· ${esc(datumText(h.created_at))}</span><br>
        ${h.text ? esc(h.text) + "<br>" : ""}
      </span>
      ${weg ? `<span class="sub">${esc(tr("Zurückgenommen am {datum}.",
        { datum: datumText(h.revoked_at) }))}${h.revoke_reason
        ? " " + esc(h.revoke_reason) : ""}</span><br>` : ""}
      ${stellungnahmeText(h)}
      <div class="hinweis-knoepfe">
        ${weg || h.ruecknahme_von ? "" : stellungnahmeKnopf(h)}
        <button class="mini-btn" data-loeschen="${h.id}">${esc(tr("Löschen"))}</button>
      </div>
      <div class="stellungnahme-form" hidden></div>
    </div>`;
  }).join("");
  verdrahteStellungnahme(liste, m, (r) => zeigeHinweise(r.hinweise || []));
  // Löschen blendet die Mitteilung nur hier aus; der Hub-Admin behält sie
  // in seinem Verlauf (05.10.2026 gewünscht).
  liste.querySelectorAll("[data-loeschen]").forEach((b) => {
    b.addEventListener("click", async () => {
      if (!(await frage(tr("Diese Mitteilung löschen? Sie verschwindet nur "
        + "bei dir, der Hub-Admin behält sie."), { gefahr: true, ok: tr("Löschen") }))) return;
      try {
        const r = await api(`/hub/hinweise/${b.dataset.loeschen}`, { method: "DELETE" });
        zeigeHinweise(r.hinweise || []);
        ladeMitteilungen();
      } catch (e) { toast(e.message); }
    });
  });
}

/* Waren die eigenen Angebote pausiert, weil man länger nicht da war? Das
   sagt der Hub erst beim Zurückkommen – hier steht es dann zwei Wochen. */
function zeigePause(s) {
  const el = $("hub-pause");
  const p = s && s.pause;
  el.hidden = !p;
  if (!p) return;
  const datum = (ts) => new Date(ts * 1000).toLocaleDateString(dateLocale());
  el.textContent = tr("⏸ Deine Angebote waren vom {von} bis {bis} pausiert, "
    + "weil du länger als {tage} Tage nicht im Netzwerk warst. Jetzt sind "
    + "sie wieder sichtbar – schau am besten, ob noch alles stimmt.",
  { von: datum(p.von), bis: datum(p.bis), tage: s.inaktiv_tage || 30 });
}

/* ------------------------------------------------ Tausch-Hub: Nutzung (Tab) */
let hubViewWired = false;

async function loadHubView() {
  wireHubViewOnce();
  showHubTab(hubTab);
  // Veröffentlichen nur für Admins (steuert, was die Instanz preisgibt)
  $("hub-publish").hidden = !(state.user && state.user.is_admin);
  syncTrades().then(() => api("/hub/trades")
    .then((d) => markUnread((d.trades || [])
      .reduce((s, t) => s + (t.unread || 0), 0)))
    .catch(() => {}));
  try {
    const s = await api("/hub?refresh=1");
    $("hub-ich-name").textContent = s.display_name || "";
    $("hub-view-who").textContent = s.display_name
      ? tr("Dein Name im Tausch-Netzwerk") : "";
    hubIch = { member_id: s.member_id, display_name: s.display_name };
    $("hub-ich-avatar").textContent = avatarText(s.display_name);
    $("hub-blocked").hidden = !s.blocked;
    $("hub-verwaist").hidden = !s.verwaist;
    // Einladen geht weder gesperrt noch ohne Mitgliedschaft.
    $("hub-make-invite").hidden = !!(s.blocked || s.verwaist);
    zeigeSperrgrund(s.block);
    if (s.blocked) zeigeSperrStellungnahme("hub-sperre-stellung");
    else $("hub-sperre-stellung").innerHTML = "";
    zeigeHinweise(s.hinweise || []);
    hubVerwaist = !!s.verwaist;
    if (s.blocked) $("hub-mitteilungen").open = true;
    ladeMitteilungen();
    zeigePause(s);
    const lp = s.last_publish;
    const lpEl = $("hub-last-publish");
    lpEl.hidden = !lp;
    if (lp) {
      lpEl.textContent = tr("Zuletzt veröffentlicht: {n} Angebote am {wann}",
        { n: lp.count, wann: new Date(lp.ts * 1000).toLocaleString(dateLocale()) });
    }
  } catch (_) { /* egal */ }
  loadInviteQuota();
  ladeEinladungen();
  // Die Liste lädt showHubTab() weiter oben – hier nicht doppelt anstoßen.
}

/* ------------------------------------------- Vorgänge, Chat, Melden (E2E) */
let hubTab = "entdecken";
let openTradeId = null;

function showHubTab(name) {
  hubTab = name;
  ["entdecken", "offers", "trades", "share"].forEach((t) => {
    $("hubpane-" + t).hidden = t !== name;
  });
  document.querySelectorAll("[data-hubtab]").forEach((b) =>
    b.classList.toggle("sel", b.dataset.hubtab === name));
  // Angebote beim Zurückwechseln neu laden – sonst stünde dort noch der
  // Stand von vorhin, ohne die inzwischen gestarteten Gespräche.
  if (name === "entdecken") loadEntdecken();
  if (name === "offers") loadHubOffers();
  if (name === "trades") loadTrades();
  if (name === "share") loadShareView();
  updatePolling();
}

/* Die Sicherheitsnummer – zwei kurze Zahlenreihen zum Vergleichen.

   Sie ist nicht der Schlüssel, sondern sein Fingerabdruck. Wer sie einmal am
   Telefon abgleicht, weiß: Es wird wirklich für das Gegenüber verschlüsselt
   und nicht für jemanden, der sich dazwischengeschoben hat. Die Instanz merkt
   sich einen Schlüssel ohnehin beim ersten Mal und bricht ab, wenn er sich
   ändert – das hier ist die Möglichkeit, es selbst nachzusehen. */
async function zeigeSicherheitsnummer(memberId) {
  const box = $("trade-fp-box");
  if (!box) return;
  box.hidden = true;
  if (!memberId) return;
  try {
    const d = await api(`/hub/key/${encodeURIComponent(memberId)}`);
    if (!d.known) return;
    $("trade-fp-mine").textContent = d.mine;
    $("trade-fp-theirs").textContent = d.theirs;
    box.hidden = false;
  } catch (_) { /* ohne Nummer bleibt der Abschnitt einfach zu */ }
}

/* Ungelesene Nachrichten anzeigen – am Unter-Tab und oben in der Kopfzeile.

   Den Unter-Tab sieht nur, wer schon im Tausch-Bereich ist. Damit blieb eine
   neue Nachricht unbemerkt, solange man woanders war oder die App gerade erst
   geöffnet hat. Das Zeichen in der Kopfzeile ist von überall zu sehen – und
   verschwindet wieder, sobald nichts mehr offen ist. */
function markUnread(n) {
  const b = $("hub-unread");
  if (b) {
    b.hidden = !n;
    b.textContent = n;
  }
  const oben = $("topbar-unread");
  if (oben) {
    oben.hidden = !n;
    oben.querySelector("[data-unread-count]").textContent = n > 99 ? "99+" : n;
    oben.title = n === 1 ? tr("1 ungelesene Nachricht")
      : tr("{n} ungelesene Nachrichten", { n });
  }
}

async function syncTrades(quiet = true, focus = "") {
  try {
    const q = focus ? `?focus=${encodeURIComponent(focus)}` : "";
    const res = await api("/hub/trades/sync" + q, { method: "POST" });
    if (!quiet) {
      toast(res.new_messages
        ? `${res.new_messages} neue Nachricht(en) 📬` : "Nichts Neues");
    }
    return res;
  } catch (e) {
    if (!quiet) toast(e.message);
    return null;
  }
}

/* Automatisches Nachladen. Drei Takte, je nachdem wo man gerade ist:
   im offenen Gespräch schnell, in der Vorgangsliste gemächlich, sonst nur
   ab und zu für den Zähler am Tab. Bei verborgenem Fenster pausiert alles. */
let pollTimer = null;
let pollEvery = 0;

function setPolling(seconds) {
  if (pollEvery === seconds) return;
  pollEvery = seconds;
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  if (!seconds) return;
  pollTimer = setInterval(pollTrades, seconds * 1000);
}

async function pollTrades() {
  if (document.hidden || !state.hubConnected) return;
  zuletztGeschaut = Date.now();
  const res = await syncTrades(true, openTradeId || "");
  if (!res) return;
  if (openTradeId) renderTrade(true);
  else if (hubTab === "trades" && !$("view-hub").hidden) loadTrades(true);
  else refreshUnread();
  if (res.new_messages && !openTradeId) {
    toast(tr("{n} neue Nachricht(en) 📬", { n: res.new_messages }));
  }
}

async function refreshUnread() {
  try {
    const d = await api("/hub/trades");
    markUnread((d.trades || []).reduce((s, t) => s + (t.unread || 0), 0));
  } catch (_) { /* Zähler ist nice-to-have */ }
}

/* Takt an die Ansicht anpassen.

   Außerhalb der Gespräche waren es bis 2.90.3 volle 60 Sekunden: Eine neue
   Nachricht tauchte erst nach bis zu einer Minute am Zähler auf, und wer
   vorher neu lud, hielt das Nachladen für kaputt (gemeldet am 25.09.2026).
   Jetzt 20 Sekunden – jede Abfrage ist ein einziger Aufruf beim Hub – und
   dazu sofort, wenn man ins Fenster zurückkommt. */
let pollHaken = false;
let zuletztGeschaut = 0;

function sofortNachsehen() {
  // Fokus und Sichtbarkeit feuern oft beide zugleich – einmal genügt.
  if (Date.now() - zuletztGeschaut < 5000) return;
  zuletztGeschaut = Date.now();
  pollTrades();
}

function updatePolling() {
  if (!state.hubConnected) { setPolling(0); return; }
  if (!pollHaken) {
    pollHaken = true;
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && state.hubConnected) sofortNachsehen();
    });
    window.addEventListener("focus", () => {
      if (state.hubConnected) sofortNachsehen();
    });
  }
  if (openTradeId) setPolling(8);                       // Gespräch offen
  else if (hubTab === "trades" && !$("view-hub").hidden) setPolling(15);
  else setPolling(20);                                  // nur der Zähler
}

let tradesSig = "";

async function loadTrades(quiet = false) {
  const box = $("hub-trades");
  if (!quiet) {
    box.innerHTML = brickLoading("Nachrichten werden geladen …");
    await syncTrades();
  }
  try {
    const { trades } = await api("/hub/trades");
    markUnread(trades.reduce((s, t) => s + (t.unread || 0), 0));
    // Beim Hintergrund-Nachladen nur zeichnen, wenn sich wirklich etwas
    // geändert hat – sonst flackert die Liste im Takt.
    const sig = JSON.stringify(trades.map((t) =>
      [t.id, t.status, t.unread, t.updated_at, t.last_body, t.taken_at,
        t.shipped_at, t.arrived_at, t.other_status, t.report_status,
        t.report_frage]));
    if (quiet && sig === tradesSig) return;
    tradesSig = sig;
    if (!trades.length) {
      box.innerHTML = `<p class="search-hint">${esc(tr("Noch keine Nachrichten. "
        + "Melde bei einem Angebot „Interesse“ an – daraus wird ein "
        + "Gespräch."))}</p>`;
      return;
    }
    box.innerHTML = trades.map((t) => `
      <div class="card trade-row-item" data-trade="${esc(t.id)}">
        <div class="card-head">
          <div class="card-title">
            <strong>${esc(t.item_name || t.item_id)}</strong>
            <div class="sub">${t.direction === "out" ? "→ an" : "← von"}
              ${esc(t.other_name || "?")} · ${t.ehemalig
    ? esc(tr("frühere Mitgliedschaft"))
    : ["left", "gone"].includes(t.other_status)
      ? esc(tr("hat das Netzwerk verlassen")) : tradeStatusText(t.status)}
              ${t.item_gone && !["accepted", "closed"].includes(t.status)
    && !t.ehemalig && !["left", "gone"].includes(t.other_status)
    ? " · " + esc(tr("nicht mehr angeboten")) : ""}</div>
            ${t.last_body ? `<div class="sub">${esc(t.last_body.slice(0, 70))}${t.last_body.length > 70 ? "…" : ""}</div>` : ""}
            ${t.unread ? `<span class="badge badge-wanted">${t.unread} neu</span>` : ""}
            ${t.report_status ? `<span class="badge ${t.report_frage ? "badge-wanted" : "badge-low"}">${esc(
    t.report_frage ? tr("💬 Rückfrage zur Meldung")
      : t.report_status === "handled" ? tr("⚑ Meldung erledigt") : tr("⚑ gemeldet"))}</span>` : ""}
            ${["accepted", "closed"].includes(t.status) && !t.taken_at
    ? `<span class="badge badge-wanted">${esc(tauschStand(t))}</span>` : ""}
          </div>
        </div>
      </div>`).join("");
    box.querySelectorAll("[data-trade]").forEach((el) => {
      el.addEventListener("click", () => openTrade(el.dataset.trade));
    });
  } catch (e) {
    box.innerHTML = `<p class="error">${esc(e.message)}</p>`;
  }
}

/* Was als Nächstes ansteht – als Kennzeichen in der Gesprächsliste. */
function tauschStand(t) {
  if (tauschKommt(t)) {
    if (t.arrived_at) return tr("noch nicht verbucht");
    return t.shipped_at ? tr("📦 unterwegs") : tr("wartet auf Versand");
  }
  return t.shipped_at ? tr("noch nicht ausgetragen")
    : tr("noch nicht verschickt");
}

function tradeStatusText(s) {
  return tr({ open: "offen", accepted: "angenommen ✔",
           declined: "abgelehnt", closed: "abgeschlossen",
           removed: "vom Gegenüber gelöscht" }[s] || s);
}

async function openTrade(id) {
  openTradeId = id;
  tradeSig = "";
  const ov = $("trade-overlay");
  ov.hidden = false;
  document.body.style.overflow = "hidden";
  await syncTrades(true, id);       // gleich den neuesten Stand holen
  await renderTrade();
  updatePolling();
}

let tradeSig = "";
let offenerTausch = null;

/* Angenommener Tausch → Sammlung oder Liste.

   „Annehmen" war bisher eine reine Zusage im Gespräch: Der Artikel blieb, wo
   er war, und musste von Hand nachgetragen werden. Gebucht wird trotzdem
   nicht automatisch – zwischen Zusage und Karton in der Hand liegen beim
   Tauschen gern ein paar Tage, und der Preis steht oft erst dann fest. */
/* Gegenstück: ein zugesagtes Stück geht weg.

   Hier verschwindet etwas aus der Sammlung, deshalb passiert es nur nach
   ausdrücklicher Bestätigung im App-Fenster – und nie von allein. */
async function tauschAbgeben() {
  const t = offenerTausch;
  if (!t) return;
  let kandidaten = [];
  try {
    kandidaten = (await api(`/hub/trades/${openTradeId}/candidates`))
      .candidates || [];
  } catch (e) { toast(e.message); return; }
  if (!kandidaten.length) {
    toast(tr("Der Artikel steht nicht in deiner Sammlung."));
    return;
  }
  const vorhanden = kandidaten.reduce((s, k) => s + k.quantity, 0);
  const felder = [];
  // Dieselbe Nummer kann neu und gebraucht dastehen – dann muss die Wahl
  // getroffen werden, bevor etwas verschwindet.
  if (kandidaten.length > 1) {
    felder.push({ name: "zustand", label: tr("Welches Stück?"),
      typ: "auswahl",
      wert: (kandidaten.find((k) => k.condition === t.condition)
        || kandidaten[0]).condition,
      optionen: kandidaten.map((k) => ({ wert: k.condition,
        label: `${k.condition === "new" ? tr("Neu") : tr("Gebraucht")} · `
          + tr("{n}× vorhanden", { n: k.quantity }) })) });
  }
  felder.push({ name: "anzahl", label: tr("Anzahl"), typ: "zahl", wert: "1" });
  const d = await appDialog({
    titel: tr("Aus der Sammlung austragen"),
    text: tr("{was} geht an {wer}. In der Sammlung: {n}×.",
      { was: t.item_name || t.item_id, wer: t.other_name || "?",
        n: vorhanden }),
    felder, ok: tr("Austragen"), gefahr: true,
  });
  if (!d) return;
  try {
    const res = await api(`/hub/trades/${openTradeId}/give`, {
      method: "POST", body: {
        quantity: Math.min(999, Math.max(1, Number(d.anzahl) || 1)),
        condition: d.zustand || (kandidaten.length === 1
          ? kandidaten[0].condition : null),
      } });
    toast((res.geloescht
      ? tr("Ausgetragen – der Eintrag ist weg 📤")
      : tr("Ausgetragen – noch {n}× in der Sammlung", { n: res.rest }))
      + (res.status === "closed" ? " · " + tr("Tausch abgeschlossen 🏁") : ""));
    renderTrade();
  } catch (e) { toast(e.message); }
}

async function tauschUebernehmen() {
  const t = offenerTausch;
  if (!t) return;
  let listen = [];
  if (state.user && state.user.is_dealer) {
    try { listen = (await api("/lists")).lists || []; } catch (e) { listen = []; }
  }
  const ziele = [{ wert: "sammlung", label: tr("Sammlung") }].concat(
    listen.map((l) => ({ wert: `l${l.id}`, label: `🛒 ${l.name}` })));
  const d = await appDialog({
    titel: tr("Tausch übernehmen"),
    text: t.taken_at
      ? tr("Dieser Vorgang wurde schon einmal verbucht – noch einmal buchen "
        + "erhöht die Anzahl.")
      : tr("{was} von {wer} eintragen.",
        { was: t.item_name || t.item_id, wer: t.other_name || "?" }),
    felder: [
      { name: "ziel", label: tr("Wohin?"), typ: "auswahl", optionen: ziele,
        wert: "sammlung" },
      { name: "anzahl", label: tr("Anzahl"), typ: "zahl", wert: "1" },
      { name: "zustand", label: tr("Zustand"), typ: "auswahl", optionen: [
        { wert: "used", label: tr("Gebraucht") },
        { wert: "new", label: tr("Neu") }], wert: t.condition || "used" },
      { name: "preis", label: tr("Bezahlt (optional)"), typ: "zahl",
        platzhalter: "0,00" },
    ],
    ok: tr("Übernehmen"),
  });
  if (!d) return;
  const aufListe = d.ziel !== "sammlung";
  try {
    const res = await api(`/hub/trades/${openTradeId}/take`, {
      method: "POST", body: {
        ziel: aufListe ? "liste" : "sammlung",
        list_id: aufListe ? Number(d.ziel.slice(1)) : null,
        quantity: Math.min(999, Math.max(1, Number(d.anzahl) || 1)),
        condition: d.zustand,
        paid_price: betragLesen(d.preis),
      } });
    const e = res.ergebnis || {};
    toast((aufListe
      ? (e.merged ? tr("Schon auf der Liste – Anzahl erhöht (jetzt {n}×)",
        { n: e.qty }) : tr("Auf die Liste gesetzt 🛒"))
      : (e.merged ? tr("Schon vorhanden – Anzahl erhöht (jetzt {n}×)",
        { n: e.quantity }) : tr("Zur Sammlung hinzugefügt ✔")))
      + (res.wunsch_erledigt ? " · " + tr("von der Wunschliste genommen") : "")
      + (res.status === "closed" ? " · " + tr("Tausch abgeschlossen 🏁") : ""));
    renderTrade();
  } catch (e) { toast(e.message); }
}

/* Kommt der Artikel zu mir? Bei einer Anfrage zum Anfragenden, bei einem
   Angebot (das Gegenüber sucht, ich gebe ab) zum Empfänger. */
function tauschKommt(t) {
  return (t.direction === "out") !== (t.kind === "angebot");
}

async function renderTrade(quiet = false) {
  try {
    uebWire();
    if (!uebStand) await uebStandLaden();
    const { trade, messages, report } = await api(
      `/hub/trades/${openTradeId}?lang=${encodeURIComponent(lang)}`);
    // Nur neu zeichnen, wenn sich etwas geändert hat: sonst springt beim
    // automatischen Nachladen die Bildlaufleiste und Getipptes ginge unter.
    const sig = JSON.stringify([trade.status, trade.item_gone, trade.taken_at,
      trade.shipped_at, trade.arrived_at, trade.other_status,
      report && [report.status, report.handled_at, report.messages.length],
      messages.map((m) => [m.id, m.delivered, m.sprache || "",
        !!m.uebersetzung, uebOriginal.has(m.id)])]);
    if (quiet && sig === tradeSig) return;
    const box = $("trade-msgs");
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    tradeSig = sig;
    $("trade-title").textContent = trade.item_name || trade.item_id;
    // Der Artikel des Gesprächs hat seinen Steckbrief am Titel.
    Object.assign($("trade-title").dataset, {
      info: `${trade.item_type || "minifig"}|${trade.item_id}`,
      infoName: trade.item_name || "", infoImg: trade.img_url || "" });
    $("trade-sub").textContent =
      `${trade.direction === "out" ? "an" : "von"} ${trade.other_name || "?"}`
      + ` · ${tradeStatusText(trade.status)}`;
    // Abgemeldet oder ganz gelöscht: Dort holt nie wieder jemand etwas ab.
    const weg = ["left", "gone"].includes(trade.other_status);
    const geloescht = trade.status === "removed" || !!trade.entfernt;
    const ehemalig = !!trade.ehemalig;
    const entfernt = geloescht || weg || ehemalig;
    // „Nicht mehr angeboten“ zählt nur, solange noch nichts zugesagt ist –
    // nach einem Tausch ist das Angebot natürlich weg, das ist kein Alarm.
    $("trade-gone").hidden = !trade.item_gone || entfernt
      || ["accepted", "closed"].includes(trade.status);
    $("trade-removed").hidden = !geloescht || ehemalig;
    $("trade-ehemalig").hidden = !ehemalig;
    $("trade-left").hidden = !weg || geloescht || ehemalig;
    $("trade-gesperrt").hidden = trade.other_status !== "disabled" || ehemalig;
    zeigeMeldung(report);
    $("trade-write-row").hidden = entfernt;
    // Annehmen oder ablehnen kann nur, wer gefragt wurde – und nur, solange
    // noch nichts entschieden ist. Bis 2.88.55 standen beide Knöpfe auch
    // beim Fragenden, der so seine eigene Anfrage „annehmen“ konnte.
    const entscheiden = trade.direction === "in" && trade.status === "open"
      && !entfernt;
    $("trade-accept").hidden = !entscheiden;
    $("trade-decline").hidden = !entscheiden;
    // Zugesagt heißt noch nicht da: Zwischen Annehmen und Buchen stehen
    // „verschickt“ (wer abgibt) und „angekommen“ (wer bekommt). Der Knopf
    // zeigt immer den nächsten eigenen Schritt.
    offenerTausch = trade;
    // Auch ein abgeschlossener Tausch zeigt seine Schritte – und den Knopf,
    // falls hier noch gebucht werden soll („noch einmal buchen“).
    const zugesagt = trade.status === "accepted" || trade.status === "closed";
    $("trade-schritte").hidden = !zugesagt;
    $("trade-take-row").hidden = !zugesagt;
    if (zugesagt) {
      $("trade-schritte").innerHTML = tauschSchritte(trade);
      const kommt = tauschKommt(trade);
      const knopf = $("trade-take");
      const wann = datumKurz(trade.taken_at);
      let text;
      let farbe = "add";
      if (trade.taken_at) {
        text = kommt
          ? tr("✔ Verbucht am {datum} · noch einmal buchen", { datum: wann })
          : tr("✔ Ausgetragen am {datum} · noch einmal austragen",
            { datum: wann });
        farbe = "";
      } else if (kommt) {
        text = trade.arrived_at ? tr("📥 In die Sammlung übernehmen")
          : tr("📬 Ist angekommen");
      } else if (!trade.shipped_at) {
        text = tr("📦 Verschickt / übergeben");
      } else {
        text = tr("📤 Aus der Sammlung austragen");
        farbe = "danger";
      }
      knopf.textContent = text;
      knopf.classList.toggle("add", farbe === "add");
      knopf.classList.toggle("danger", farbe === "danger");
    }
  zeigeSicherheitsnummer(trade.other_id);
    box.innerHTML = messages.map((m) => {
      const ueb = uebZeile(m);
      return `
      <div class="trade-msg${m.mine ? " mine" : ""}">
        ${esc(ueb.text)}${ueb.html}
        <span class="when">${new Date(m.created_at * 1000)
          .toLocaleString(dateLocale())}${m.mine ? (m.delivered ? " · zugestellt ✓"
          : (entfernt ? "" : " · unterwegs …")) : ""}</span>
      </div>`;
    }).join("");
    if (!quiet || atBottom) box.scrollTop = box.scrollHeight;
    uebNachZeichnen(messages);
    refreshUnread();
  } catch (e) { if (!quiet) toast(e.message); }
}

/* ------------------------------------------- Übersetzen (3.12.0, 11.12.2026)

   Nur eingehende Nachrichten, in die Sprache der Oberfläche. Übersetzt die
   Instanz selbst (Argos); der Text geht nirgendwohin. Die Nachricht bleibt
   im Original gespeichert – „Melden“ schickt immer das Original. */
let uebStand = null;               // { verfuegbar, an, auto, laden }
let uebOriginal = new Map();       // Nachrichten, bei denen das Original gezeigt wird
let uebVersucht = new Map();       // schon automatisch versucht (nicht endlos neu)
let uebWired = false;
let uebLaeuft = false;

async function uebStandLaden() {
  try { uebStand = await api("/hub/uebersetzung"); } catch (_) { uebStand = null; }
  return uebStand;
}

function sprachName(code) {
  try {
    return new Intl.DisplayNames([lang], { type: "language" }).of(code) || code;
  } catch (_) { return code; }
}

function uebAdmin() { return !!(state.user && state.user.is_admin); }

/* Was in der Blase steht und was darunter: Übersetzung mit Rückweg zum
   Original, oder der Knopf „Übersetzen“. Ausgeschaltet: nur das Original. */
function uebZeile(m) {
  if (m.mine || !m.sprache || !uebStand || !uebStand.an) {
    return { text: m.body, html: "" };
  }
  const zeig = m.uebersetzung && !uebOriginal.has(m.id);
  let knopf;
  if (zeig) {
    knopf = `${esc(tr("Maschinell übersetzt"))} · <button class="link-btn"
      data-ueb-orig="${m.id}">${esc(tr("Original zeigen"))}</button>`;
  } else if (m.uebersetzung) {
    knopf = `<button class="link-btn" data-ueb-zeig="${m.id}">${
      esc(tr("Übersetzung zeigen"))}</button>`;
  } else {
    knopf = `<button class="link-btn" data-ueb="${m.id}">${
      esc(tr("Übersetzen ({sprache})", { sprache: sprachName(m.sprache) }))}</button>`;
  }
  return { text: zeig ? m.uebersetzung : m.body,
    html: `<span class="ueb-zeile">${knopf}</span>` };
}

function uebWire() {
  if (uebWired) return;
  uebWired = true;
  $("trade-msgs").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.uebOrig) {
      uebOriginal.set(Number(b.dataset.uebOrig), 1);
    } else if (b.dataset.uebZeig) {
      uebOriginal.delete(Number(b.dataset.uebZeig));
    } else if (b.dataset.ueb) {
      uebersetzeNachricht(Number(b.dataset.ueb));
      return;
    } else {
      return;
    }
    tradeSig = "";
    renderTrade(true);
  });
  $("trade-ueb-auto").addEventListener("change", async (e) => {
    try {
      uebStand = await api("/hub/uebersetzung", { method: "POST",
        body: { auto: e.target.checked } });
      $("trade-ueb-auto-zeile").hidden = true;
      toast(tr("Neue Nachrichten werden jetzt automatisch übersetzt."));
      tradeSig = "";
      renderTrade(true);
    } catch (err) { e.target.checked = false; toast(err.message); }
  });
}

/* Eine Nachricht übersetzen. Fehlen Sprachpakete, fragt der Admin-Browser
   mit Größe nach – ohne Zustimmung lädt die Instanz nichts. `stumm` ist der
   Automatik-Weg: dort wird nie gefragt und nie geladen. */
async function uebersetzeNachricht(id, stumm = false) {
  const tid = openTradeId;
  let res;
  try {
    res = await api(`/hub/trades/${tid}/messages/${id}/uebersetzen`,
      { method: "POST", body: { nach: lang } });
  } catch (e) {
    if (!stumm) toast(e.message);
    return false;
  }
  if (res.fehlt) {
    if (stumm || !(await uebPaketeLaden(res))) return false;
    return uebersetzeNachricht(id, stumm);
  }
  uebOriginal.delete(id);
  if (!stumm && uebAdmin() && uebStand && !uebStand.auto) {
    // Erst der Knopf, danach das Angebot „immer automatisch“ (11.12.2026).
    $("trade-ueb-auto").checked = false;
    $("trade-ueb-auto-zeile").hidden = false;
  }
  if (tid === openTradeId) { tradeSig = ""; renderTrade(true); }
  return true;
}

async function uebPaketeLaden(res) {
  const name = sprachName(res.von);
  if (!uebAdmin()) {
    toast(tr("Für {sprache} fehlt das Sprachpaket. Laden kann es nur ein Admin "
      + "in den Einstellungen dieser Instanz.", { sprache: name }));
    return false;
  }
  const mb = Math.max(1, Math.round(res.fehlt.reduce((n, f) => n + f.bytes, 0) / 1e6));
  const ueberEn = res.fehlt.length > 1 || res.fehlt.some((f) => f.nach === "en"
    && res.nach !== "en");
  const frage = tr("{sprache} laden? Dafür kommen etwa {mb} MB auf diese "
    + "Instanz. Danach übersetzt sie ohne Internet.", { sprache: name, mb })
    + (ueberEn ? "\n\n" + tr("Übersetzt wird über Englisch, deshalb sind es "
      + "zwei Pakete.") : "");
  if (!confirm(frage)) return false;
  try {
    await api("/hub/uebersetzung/laden", { method: "POST",
      body: { von: res.von, nach: res.nach } });
  } catch (e) { toast(e.message); return false; }
  toast(tr("{sprache} wird geladen …", { sprache: name }));
  for (;;) {
    await new Promise((r) => setTimeout(r, 2000));
    const st = await uebStandLaden();
    if (!st || !st.laden) return false;
    if (!st.laden.laeuft) {
      if (st.laden.fehler) {
        toast(tr("Sprachpaket konnte nicht geladen werden: {fehler}",
          { fehler: st.laden.fehler }));
        return false;
      }
      return true;
    }
  }
}

/* Nach dem Zeichnen: Automatik für Nachrichten, deren Pakete schon da
   sind – nacheinander, damit die Instanz nicht mehrere Sätze zugleich
   rechnet. Und das Angebot „immer automatisch“ im Gespräch zeigen, wenn
   hier schon übersetzt wurde. */
function uebNachZeichnen(messages) {
  const zeile = $("trade-ueb-auto-zeile");
  if (!uebStand || !uebStand.an) { zeile.hidden = true; return; }
  if (uebStand.auto || !uebAdmin()) zeile.hidden = true;
  else if (messages.some((m) => m.uebersetzung)) zeile.hidden = false;
  if (!uebStand.auto || uebLaeuft) return;
  const offen = messages.filter((m) => !m.mine && m.sprache && m.bereit
    && !m.uebersetzung && !uebVersucht.has(m.id));
  if (!offen.length) return;
  uebLaeuft = true;
  (async () => {
    for (const m of offen) {
      uebVersucht.set(m.id, 1);
      await uebersetzeNachricht(m.id, true);
    }
    uebLaeuft = false;
  })();
}

/* Schalter in den Einstellungen (Tausch-Karte, nur Admins). Ohne Argos im
   Image bleibt die Zeile ganz weg. */
async function uebKarte() {
  const st = await uebStandLaden();
  $("hub-ueb-box").hidden = !(st && st.verfuegbar);
  if (!st || !st.verfuegbar) return;
  $("hub-ueb-an").checked = st.an;
  $("hub-ueb-auto").checked = st.auto;
  $("hub-ueb-auto-zeile").hidden = !st.an;
  if ($("hub-ueb-box").dataset.wired) return;
  $("hub-ueb-box").dataset.wired = "1";
  const schalte = async (body) => {
    try {
      uebStand = await api("/hub/uebersetzung", { method: "POST", body });
      $("hub-ueb-an").checked = uebStand.an;
      $("hub-ueb-auto").checked = uebStand.auto;
      $("hub-ueb-auto-zeile").hidden = !uebStand.an;
      tradeSig = "";
    } catch (e) { toast(e.message); uebKarte(); }
  };
  $("hub-ueb-an").addEventListener("change", (e) => schalte({ an: e.target.checked }));
  $("hub-ueb-auto").addEventListener("change", (e) => schalte({ auto: e.target.checked }));
}

/* Hat man dieses Gespräch gemeldet? Das steht dauerhaft da – bis 2.90.9
   gab es nach dem Absenden nur einen kurzen Hinweis und danach nichts. */
function zeigeMeldung(r) {
  const box = $("trade-report-box");
  box.hidden = !r;
  if (!r) return;
  const el = $("trade-report-state");
  // Austausch mit dem Hub-Admin: Rückfragen und eigene Antworten.
  $("trade-report-msgs").innerHTML = (r.messages || []).map((m) => `
    <div class="meldung-msg"><span class="wer">${esc(m.from_admin
      ? tr("Hub-Admin") : tr("Du"))}:</span> ${esc(m.text)}
      <span class="wann">· ${esc(new Date(m.created_at * 1000)
        .toLocaleString(dateLocale()))}</span></div>`).join("");
  const frage = (r.messages || []).length
    && r.messages[r.messages.length - 1].from_admin;
  $("trade-report-reply").placeholder = frage
    ? tr("Antwort an den Hub-Admin …") : tr("Nachricht an den Hub-Admin …");
  const datum = (ts) => new Date(ts * 1000).toLocaleDateString(dateLocale());
  el.textContent = r.status === "handled"
    ? tr("✔ Deine Meldung vom {am} ist erledigt – ein Hub-Admin hat sie am "
      + "{erledigt} bearbeitet.", { am: datum(r.created_at),
      erledigt: datum(r.handled_at || r.created_at) })
      // Die Maßnahme nur, wenn der Admin sie freigegeben hat.
      + (r.ergebnis && r.ergebnis !== "keine"
        ? " " + tr("Ergebnis: {was}.", { was: massnahmeText(r.ergebnis) })
        : r.ergebnis === "keine" ? " " + tr("Ergebnis: keine Maßnahme.") : "")
    : tr("⚑ Du hast dieses Gespräch am {am} gemeldet{verlauf}. Ein Hub-Admin "
      + "schaut es sich an; wenn er fertig ist, steht es hier.",
    { am: datum(r.created_at),
      verlauf: r.with_history ? tr(" (mit Verlauf)") : "" });
}

function datumKurz(ts) {
  return ts ? new Date(ts * 1000).toLocaleDateString(dateLocale(),
    { day: "numeric", month: "numeric" }) : "";
}

/* Die Schritte als Leiste – in der Reihenfolge, in der sie für mich
   kommen: Wer bekommt, bucht nach der Ankunft; wer abgibt, trägt nach dem
   Verschicken aus und erfährt danach, dass es angekommen ist. */
function tauschSchritte(t) {
  const kommt = tauschKommt(t);
  const gebucht = { an: !!t.taken_at, wann: t.taken_at,
    text: kommt ? tr("📥 Übernommen") : tr("📤 Ausgetragen") };
  const angekommen = { an: !!t.arrived_at, wann: t.arrived_at,
    text: tr("📬 Angekommen") };
  const schritte = [
    { an: true, text: tr("✔ Angenommen") },
    { an: !!t.shipped_at, wann: t.shipped_at, text: tr("📦 Verschickt") },
  ].concat(kommt ? [angekommen, gebucht] : [gebucht, angekommen]);
  schritte.push({ an: t.status === "closed", text: tr("🏁 Abgeschlossen") });
  return schritte.map((s) => `<span class="trade-schritt${s.an ? " an" : ""}">`
    + `${esc(s.text)}${s.wann ? ` <small>${esc(datumKurz(s.wann))}</small>` : ""}`
    + "</span>").join('<span class="trade-pfeil">→</span>');
}

/* Verschickt oder angekommen melden. Dazu geht eine Nachricht ins
   Gespräch – vorbelegt, aber änderbar, etwa für eine Sendungsnummer. So
   erfährt das Gegenüber davon wie von jeder anderen Nachricht. */
async function tauschSchrittMelden(step) {
  const t = offenerTausch;
  if (!t) return false;
  const verschickt = step === "shipped";
  const d = await appDialog({
    titel: verschickt ? tr("Verschickt oder übergeben?")
      : tr("Ist es angekommen?"),
    text: verschickt
      ? tr("{wer} bekommt dazu eine Nachricht – gern mit Sendungsnummer.",
        { wer: t.other_name || "?" })
      : tr("{was} ist bei dir? {wer} bekommt dazu eine Nachricht.",
        { was: t.item_name || t.item_id, wer: t.other_name || "?" }),
    felder: [{ name: "nachricht", label: tr("Nachricht"), typ: "text",
      wert: verschickt ? tr("📦 Ist verschickt!")
        : tr("📬 Ist angekommen – danke!") }],
    ok: verschickt ? tr("Verschickt") : tr("Angekommen"),
  });
  if (!d) return false;
  try {
    await api(`/hub/trades/${openTradeId}/progress`, { method: "POST",
      body: { step, text: (d.nachricht || "").trim() } });
  } catch (e) { toast(e.message); return false; }
  await renderTrade();
  return true;
}

/* Der Knopf unter dem Verlauf: immer der nächste eigene Schritt. */
async function tauschWeiter() {
  const t = offenerTausch;
  if (!t || !["accepted", "closed"].includes(t.status)) return;
  if (tauschKommt(t)) {
    if (!t.arrived_at && !(await tauschSchrittMelden("arrived"))) return;
    tauschUebernehmen();
  } else {
    if (!t.shipped_at && !(await tauschSchrittMelden("shipped"))) return;
    tauschAbgeben();
  }
}

function closeTrade() {
  $("trade-overlay").hidden = true;
  $("report-overlay").hidden = true;   // hing es noch daran, geht es mit
  document.body.style.overflow = "";
  openTradeId = null;
  offenerTausch = null;
  updatePolling();
  if (hubTab === "trades" && !$("view-hub").hidden) loadTrades(true);
}

/* Auswahl: was biete ich an? */
async function loadShareView() {
  $("hub-publish").hidden = !(state.user && state.user.is_admin);
  const box = $("hub-share-list");
  box.innerHTML = brickLoading("Auswahl wird geladen …");
  try {
    const s = await api("/share/status");
    const wartet = s.known_state ? s.items.filter((i) => !i.published).length : 0;
    $("hub-share-info").textContent = s.shared
      ? tr("{n} Artikel ausgewählt (Vorschlag aus der Abgabeliste: {v})",
        { n: s.shared, v: s.suggested })
        + (s.known_state
          ? tr(" · {n} veröffentlicht, {wartet} wartet auf das Veröffentlichen.",
            { n: s.published, wartet })
          : ".")
      : tr("Noch nichts ausgewählt. Vorschlag aus der Abgabeliste: {n} Artikel.",
        { n: s.suggested });

    // Was noch im Hub steht, aber nicht mehr ausgewählt ist, verschwindet
    // beim nächsten Veröffentlichen – das gehört gesagt, nicht verschwiegen.
    const stale = (s.stale || []).length ? `
      <p class="warn-line">Im Netzwerk stehen noch
        ${s.stale.length} Artikel, die hier nicht mehr ausgewählt sind
        (${s.stale.map((o) => esc(o.name || o.item_id)).slice(0, 3).join(", ")}${s.stale.length > 3 ? " …" : ""}).
        Sie verschwinden beim nächsten Veröffentlichen.</p>` : "";

    box.innerHTML = s.items.length ? stale + s.items.map((it) => `
      <div class="card">
        <div class="card-head">
          <img class="card-img" src="${imgSrc(it.img_url, true)}" alt="" loading="lazy">
          <div class="card-title tappbar" ${infoAttr(it)}>
            <strong>${esc(it.name)}</strong>
            <div class="sub">${esc(nrZeigen(it.item_id))} · ${it.quantity}× vorhanden ·
              ${it.condition === "new" ? tr("Neu") : tr("Gebraucht")}${esc(cmPreis(it))}</div>
            ${s.known_state ? `<span class="badge ${it.published ? "badge-owned" : "badge-wanted"}">${
              it.published ? tr("veröffentlicht ({n}×)", { n: it.published_qty })
                : tr("noch nicht veröffentlicht")}</span>` : ""}
          </div>
        </div>
        <div class="cm-art-zeile">
          <div class="erf-wahl cm-art" data-art="${it.id}" role="radiogroup" aria-label="${esc(tr("Angeboten zum"))}">
            ${["tausch", "verkauf", "beides"].map((w) =>
              `<button type="button" role="radio" data-wert="${w}" class="${(it.deal || "tausch") === w ? "sel" : ""}"
                aria-checked="${(it.deal || "tausch") === w}">${esc(cmArtName(w))}</button>`).join("")}
          </div>
        </div>
        <div class="share-fuss">
        ${it.quantity > 1 ? `
          <label class="share-qty">${esc(tr("Menge:"))}
            <select data-shareqty="${it.id}">
              ${Array.from({ length: it.quantity }, (_, n) => n + 1).map((n) =>
                `<option value="${n}"${n === it.share_qty ? " selected" : ""}>${n}×</option>`).join("")}
            </select>
          </label>` : ""}
          <button class="mini-btn danger" data-unshare="${it.id}">Entfernen</button>
        </div>
      </div>`).join("")
      : stale + `<p class="search-hint">Nichts ausgewählt – veröffentlicht wird dann nichts.</p>`;
    box.querySelectorAll("[data-unshare]").forEach((b) => {
      b.addEventListener("click", async () => {
        try {
          await api(`/collection/${b.dataset.unshare}/share`, { method: "POST",
            body: { shared: false } });
          loadShareView();
        } catch (e) { toast(e.message); }
      });
    });
    box.querySelectorAll("[data-art]").forEach((gruppe) => {
      gruppe.querySelectorAll("button").forEach((b) => {
        b.addEventListener("click", async () => {
          if (b.classList.contains("sel")) return;
          try {
            await api(`/collection/${gruppe.dataset.art}/share`, { method: "POST",
              body: { shared: true, deal: b.dataset.wert } });
            gruppe.querySelectorAll("button").forEach((x) => {
              x.classList.toggle("sel", x === b);
              x.setAttribute("aria-checked", String(x === b));
            });
            toast(tr("Gemerkt – gilt ab dem nächsten „Im Netzwerk anbieten“"));
          } catch (e) { toast(e.message); }
        });
      });
    });
    box.querySelectorAll("[data-shareqty]").forEach((sel) => {
      sel.addEventListener("change", async () => {
        try {
          await api(`/collection/${sel.dataset.shareqty}/share`, {
            method: "POST",
            body: { shared: true, qty: Number(sel.value) } });
          toast("Menge gemerkt – beim Veröffentlichen wird sie übernommen");
        } catch (e) { toast(e.message); loadShareView(); }
      });
    });
  } catch (e) {
    box.innerHTML = `<p class="error">${esc(e.message)}</p>`;
  }
}

function wireHubViewOnce() {
  if (hubViewWired) return;
  hubViewWired = true;
  $("hub-mitteilungen").addEventListener("toggle", ladeMitteilungen);

  document.querySelectorAll("[data-hubtab]").forEach((b) => {
    b.addEventListener("click", () => showHubTab(b.dataset.hubtab));
  });
  $("hub-mein-profil").addEventListener("click", openMeinProfil);
  $("profil-close").addEventListener("click", closeProfil);
  $("profil-overlay").addEventListener("click", (ev) => {
    if (ev.target === $("profil-overlay")) closeProfil();
  });
  $("meinprofil-close").addEventListener("click", closeMeinProfil);
  $("meinprofil-overlay").addEventListener("click", (ev) => {
    if (ev.target === $("meinprofil-overlay")) closeMeinProfil();
  });
  $("meinprofil-speichern").addEventListener("click", meinProfilSpeichern);
  $("hub-sync").addEventListener("click", async () => {
    await syncTrades(false);
    loadTrades();
  });
  $("hub-share-dupes").addEventListener("click", async () => {
    try {
      const r = await api("/share/from_duplicates", { method: "POST" });
      toast(tr("{n} Artikel übernommen", { n: r.added }));
      loadShareView();
    } catch (e) { toast(e.message); }
  });
  $("hub-share-clear").addEventListener("click", async () => {
    if (!(await frage(tr("Die ganze Auswahl leeren?"), { gefahr: true }))) return;
    try {
      await api("/share/clear", { method: "POST" });
      loadShareView();
    } catch (e) { toast(e.message); }
  });

  // Chat
  $("trade-close").addEventListener("click", closeTrade);
  $("trade-overlay").addEventListener("click", (ev) => {
    if (ev.target === $("trade-overlay")) closeTrade();
  });
  const send = async () => {
    const inp = $("trade-input");
    const text = inp.value.trim();
    if (!text || !openTradeId) return;
    inp.value = "";
    try {
      await api(`/hub/trades/${openTradeId}/messages`, { method: "POST",
        body: { text } });
      renderTrade();
    } catch (e) { toast(e.message); inp.value = text; }
  };
  $("trade-send").addEventListener("click", send);
  $("trade-input").addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") { ev.preventDefault(); send(); }
  });
  const setStatus = async (status) => {
    try {
      await api(`/hub/trades/${openTradeId}/status`, { method: "POST",
        body: { status } });
      // Ablehnen beendet das Gespräch – dann soll das Fenster auch zugehen,
      // sonst steht man vor einem Chat, in dem es nichts mehr zu sagen gibt.
      if (status === "declined") { toast("Abgelehnt"); closeTrade(); }
      else {
        // Gebucht wird erst nach „verschickt“ bzw. „angekommen“ – beim
        // Annehmen ist das Stück ja noch nicht unterwegs.
        toast(offenerTausch && !tauschKommt(offenerTausch)
          ? tr("Angenommen ✔ – als Nächstes verschicken")
          : tr("Angenommen ✔"));
        await renderTrade();
      }
    } catch (e) { toast(e.message); }
  };
  $("trade-accept").addEventListener("click", () => setStatus("accepted"));
  $("trade-take").addEventListener("click", tauschWeiter);
  $("trade-decline").addEventListener("click", () => setStatus("declined"));
  $("trade-report").addEventListener("click", openReport);
  $("trade-delete").addEventListener("click", async () => {
    if (!openTradeId) return;
    if (!(await frage(tr("Diese Unterhaltung endgültig löschen? Auch beim "
      + "Gegenüber verschwindet sie aus dem Hub."), { gefahr: true }))) return;
    try {
      await api(`/hub/trades/${openTradeId}`, { method: "DELETE" });
      closeTrade();
      tradesSig = "";
      loadTrades();
    } catch (e) { toast(e.message); }
  });

  // Anfrage-Fenster
  $("interest-close").addEventListener("click", closeInterest);
  $("interest-cancel").addEventListener("click", closeInterest);
  $("interest-overlay").addEventListener("click", (ev) => {
    if (ev.target === $("interest-overlay")) closeInterest();
  });
  $("interest-send").addEventListener("click", sendInterest);

  // Melde-Fenster
  $("report-close").addEventListener("click", closeReport);
  $("report-cancel").addEventListener("click", closeReport);
  $("report-overlay").addEventListener("click", (ev) => {
    if (ev.target === $("report-overlay")) closeReport();
  });
  $("report-send").addEventListener("click", sendReport);
  const meldungAntworten = async () => {
    const inp = $("trade-report-reply");
    const text = inp.value.trim();
    if (!text || !openTradeId) return;
    try {
      await api(`/hub/trades/${openTradeId}/report/reply`, { method: "POST",
        body: { text } });
      inp.value = "";
      toast(tr("An den Hub-Admin geschickt ✔"));
      renderTrade();
    } catch (e) { toast(e.message); }
  };
  $("trade-report-send").addEventListener("click", meldungAntworten);
  $("trade-report-reply").addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") { ev.preventDefault(); meldungAntworten(); }
  });

  $("hub-publish").addEventListener("click", async (ev) => {
    const b = ev.currentTarget; b.disabled = true;
    try {
      const res = await api("/hub/publish", { method: "POST" });
      toast(tr("{n} Angebote veröffentlicht 📤", { n: res.count }));
      loadHubView();
    } catch (e) { toast(e.message); } finally { b.disabled = false; }
  });

  $("hub-refresh-offers").addEventListener("click", () => loadHubOffers());
  document.querySelectorAll("[data-art-filter]").forEach((b) => {
    b.addEventListener("click", () => {
      hubArtFilter = b.dataset.artFilter;
      document.querySelectorAll("[data-art-filter]").forEach((x) =>
        x.classList.toggle("an", x === b));
      loadHubOffers();
    });
  });
  if ($("hub-land-filter")) {
    $("hub-land-filter").addEventListener("change", (ev) => {
      hubLandFilter = ev.target.value;
      loadHubOffers();
    });
  }
  // Suche im Netzwerk – kurz abwarten, damit nicht jeder Tastendruck fragt
  let hubSearchTimer;
  $("hub-search").addEventListener("input", () => {
    clearTimeout(hubSearchTimer);
    hubSearchTimer = setTimeout(loadHubOffers, 350);
  });
  $("hub-search").addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") { clearTimeout(hubSearchTimer); loadHubOffers(); }
  });

  $("hub-make-invite").addEventListener("click", async (ev) => {
    const b = ev.currentTarget; b.disabled = true;
    try {
      const res = await api("/hub/invite", { method: "POST", body: {} });
      zeigeEinladung(res.invite_code);
      loadInviteQuota();
      ladeEinladungen();
    } catch (e) {
      // Kontingent aufgebraucht: statt bloßer Fehlermeldung den Weg anbieten
      if (/Kontingent/.test(e.message)) offerInviteRequest(e.message);
      else toast(e.message);
    } finally { b.disabled = false; }
  });
  $("invite-close").addEventListener("click", schliesseEinladung);
  $("invite-overlay").addEventListener("click", (ev) => {
    if (ev.target === ev.currentTarget) schliesseEinladung();
  });
  $("invite-copy").addEventListener("click", async () => {
    const code = $("invite-code").textContent;
    if (await inZwischenablage(code)) toast(tr("Code kopiert 📋"));
    else textZumMarkieren(code);
  });
  $("invite-share").addEventListener("click", async () => {
    try {
      await navigator.share({ title: tr("Einladung ins Nupplo-Tausch-Netzwerk"),
        text: einladungsText($("invite-code").textContent) });
    } catch (_) { /* abgebrochen – nichts zu tun */ }
  });
}

/* Meine Einladungen: offene mit Code (noch einmal weitergeben oder
   zurückziehen), eingelöste mit Name und Datum. Bis 2.90.13 war ein Code
   nach dem Schließen des Fensters weg, und ob er eingelöst wurde, sah man
   nirgends. */
async function ladeEinladungen() {
  const box = $("hub-invites");
  let liste = [];
  try { liste = (await api("/hub/invites")).invites || []; } catch (_) { liste = []; }
  box.hidden = !liste.length;
  if (!liste.length) return;
  const offen = liste.filter((i) => i.status === "offen").length;
  $("hub-invites-sum").textContent = offen
    ? tr("Meine Einladungen · {n} offen", { n: offen })
    : tr("Meine Einladungen");
  const datum = (ts) => ts ? new Date(ts * 1000).toLocaleDateString(dateLocale()) : "";
  const kurz = (c) => c.length > 18 ? c.slice(0, 10) + "…" + c.slice(-6) : c;
  $("hub-invites-list").innerHTML = liste.map((i) => {
    if (i.status === "eingeloest") {
      return `<div class="einladung-zeile">✔ ${esc(tr("eingelöst von {wer} am {am}",
        { wer: i.redeemed_by || "?", am: datum(i.redeemed_at) }))}</div>`;
    }
    const knoepfe = i.code ? `
      <button class="mini-btn" data-inv-kopieren="${esc(i.code)}">📋</button>
      ${navigator.share ? `<button class="mini-btn" data-inv-teilen="${esc(i.code)}">📤</button>` : ""}` : "";
    return `<div class="einladung-zeile" data-inv="${esc(i.id)}">
      <span>${i.status === "abgelaufen" ? esc(tr("abgelaufen")) + " · " : ""}${
        i.code ? `<code>${esc(kurz(i.code))}</code>`
          : esc(tr("offen – der Code ist hier nicht mehr gespeichert"))}
        <span class="sub">· ${esc(tr("seit {am}", { am: datum(i.created_at) }))}</span></span>
      <span class="einladung-knoepfe">${knoepfe}
        <button class="mini-btn" data-inv-weg>${esc(tr("Zurückziehen"))}</button></span>
    </div>`;
  }).join("");
  const liste_ = $("hub-invites-list");
  liste_.querySelectorAll("[data-inv-kopieren]").forEach((b) => {
    b.addEventListener("click", async () => {
      if (await inZwischenablage(b.dataset.invKopieren)) toast(tr("Code kopiert 📋"));
      else textZumMarkieren(b.dataset.invKopieren);
    });
  });
  liste_.querySelectorAll("[data-inv-teilen]").forEach((b) => {
    b.addEventListener("click", async () => {
      try {
        await navigator.share({ title: tr("Einladung ins Nupplo-Tausch-Netzwerk"),
          text: einladungsText(b.dataset.invTeilen) });
      } catch (_) { /* abgebrochen */ }
    });
  });
  liste_.querySelectorAll("[data-inv-weg]").forEach((b) => {
    b.addEventListener("click", async () => {
      if (!(await frage(tr("Diese Einladung zurückziehen? Der Code gilt dann nicht "
        + "mehr, und die Einladung ist wieder frei."), { gefahr: true }))) return;
      try {
        await api(`/hub/invites/${b.closest("[data-inv]").dataset.inv}`,
          { method: "DELETE" });
        toast(tr("Zurückgezogen – die Einladung ist wieder frei"));
        ladeEinladungen();
        loadInviteQuota();
      } catch (e) { toast(e.message); }
    });
  });
}

/* Was mit dem Code geteilt wird – so, dass der Freund ohne Rückfrage weiß,
   wohin damit. */
function einladungsText(code) {
  return tr("Hallo! Hier ist deine Einladung ins Nupplo-Tausch-Netzwerk: "
    + "{code} – in deinem Nupplo unter Mehr → Tausch-Netzwerk eintragen. "
    + "Der Code gilt genau einmal.", { code });
}

function zeigeEinladung(code) {
  $("invite-code").textContent = code;
  // Teilen gibt es nur, wo das Gerät es anbietet (Handy, Safari, Edge …).
  $("invite-share").hidden = !navigator.share;
  $("invite-rest").textContent = "";
  $("invite-overlay").hidden = false;
  document.body.style.overflow = "hidden";
}

function schliesseEinladung() {
  $("invite-overlay").hidden = true;
  document.body.style.overflow = "";
}

/* Einladungs-Kontingent anzeigen – und ab null den Weg zur Anfrage. */
async function loadInviteQuota() {
  const el = $("hub-quota");
  const marke = $("hub-invite-left");
  if (!el) return;
  try {
    const q = await api("/hub/invite_quota");
    marke.hidden = !(q.quota && q.left > 0);
    marke.textContent = String(q.left);
    marke.title = tr("Noch {n} von {max} Einladungen frei",
      { n: q.left, max: q.quota });
    if (!$("invite-overlay").hidden && q.quota) {
      $("invite-rest").textContent = q.left > 0
        ? tr("Du kannst noch {n} weitere einladen.", { n: q.left })
        : tr("Das war deine letzte freie Einladung – beim Hub-Admin kannst du "
          + "mehr anfragen.");
    }
    // Der Absatz darunter nur noch, wenn es etwas zu tun oder zu wissen gibt.
    if (!q.quota || (q.left > 0 && !q.pending_request)) { el.hidden = true; return; }
    el.hidden = false;
    if (q.pending_request) {
      el.textContent = tr("✉️ Einladungen: {n} von {max} vergeben · Anfrage "
        + "über {want} weitere läuft.",
        { n: q.used, max: q.quota, want: q.pending_request.want });
    } else {
      el.innerHTML = esc(tr("✉️ Alle {max} Einladungen vergeben.",
        { max: q.quota })) + " "
        + `<button class="mini-btn" data-req-invites>${esc(tr("Mehr anfragen"))}</button>`;
      el.querySelector("[data-req-invites]")
        .addEventListener("click", () => offerInviteRequest());
    }
  } catch (_) { el.hidden = true; marke.hidden = true; }
}

/* Anfrage nach mehr Einladungen stellen. */
async function offerInviteRequest(hint) {
  const d = await appDialog({
    titel: tr("Mehr Einladungen anfragen"),
    text: hint || "",
    felder: [
      { name: "want", label: tr("Wie viele zusätzliche Einladungen brauchst du?"),
        typ: "zahl", wert: "3" },
      { name: "reason", label: tr("Kurz begründen (optional)"), max: 300 },
    ],
    ok: tr("Anfragen"),
  });
  if (!d) return;
  const n = Math.max(1, Math.min(Number(d.want) || 3, 50));
  const reason = d.reason || "";
  try {
    await api("/hub/invite_request", { method: "POST",
      body: { want: n, reason } });
    toast("Anfrage gestellt – ein Hub-Admin entscheidet darüber ✉️");
    loadInviteQuota();
  } catch (e) { toast(e.message); }
}

/* Tipp auf ein Angebot: Läuft schon ein Gespräch dazu, geht es direkt auf –
   sonst das Fenster für die Anfrage. */
let interestOffer = null;

async function openOffer(o) {
  // Beim Laden der Angebote schon ermittelt – kein zweiter Abruf nötig
  const known = tradeByOffer.get(offerKey(o.m, o.i, o.zustand));
  if (known) { showHubTab("trades"); openTrade(known.id); return; }
  openInterest(o);
}

function openInterest(o, text = "") {
  interestOffer = o;
  $("interest-name").textContent = o.n;
  Object.assign($("interest-name").dataset, {
    info: `${o.typ || "minifig"}|${o.i}`, infoName: o.n || "",
    infoImg: o.bild || "" });
  $("interest-sub").textContent = o.id_ + " · " + (o.kind === "angebot"
    ? tr("für {name}", { name: o.who }) : tr("von {name}", { name: o.who }));
  $("interest-img").src = o.img || IMG_PLACEHOLDER;
  // Vorschlag steht im Feld – anpassbar, nicht in einem Systemfenster
  $("interest-text").value = text || (o.art === "verkauf"
    ? tr("Hallo {name}, ich würde dir den {was} gern abkaufen – was stellst du dir vor?",
      { name: o.who, was: o.n })
    : tr("Hallo {name}, hättest du Interesse, den {was} zu tauschen?",
      { name: o.who, was: o.n }));
  $("interest-overlay").hidden = false;
  document.body.style.overflow = "hidden";
  const ta = $("interest-text");
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
}

function closeInterest() {
  $("interest-overlay").hidden = true;
  document.body.style.overflow = "";
  interestOffer = null;
}

async function sendInterest() {
  const o = interestOffer;
  const text = $("interest-text").value.trim();
  if (!o || !text) { toast("Bitte eine Nachricht schreiben"); return; }
  const btn = $("interest-send");
  btn.disabled = true;
  try {
    const res = await api("/hub/trades", { method: "POST", body: {
      to: o.m, item_id: o.i, item_name: o.n, text,
      // Aus dem Angebot mitgeben: Wird der Tausch angenommen, lässt sich der
      // Artikel damit ohne Nachfragen in die Sammlung buchen.
      item_type: o.typ || "", img_url: o.bild || "",
      bricklink_url: o.bl || "", condition: o.zustand || "",
      kind: o.kind || "anfrage", other_name: o.who || "" } });
    closeInterest();
    toast(o.kind === "angebot"
      ? "Angeboten – das Gespräch steht unter Nachrichten 💬"
      : "Angefragt – das Gespräch steht unter Nachrichten 💬");
    showHubTab("trades");
    openTrade(res.trade_id);
  } catch (e) { toast(e.message); } finally { btn.disabled = false; }
}

/* Melden. Der Verlauf geht nur mit, wenn man ausdrücklich zustimmt – sonst
   sieht der Hub-Admin nur die Begründung. */
function openReport() {
  if (!openTradeId) return;
  $("report-reason").value = "";
  $("report-history").checked = true;
  // Das Gespräch tritt zur Seite, bleibt aber der offene Vorgang – nach dem
  // Melden (oder Abbrechen) kommt es wieder. Sonst stünden zwei Fenster
  // übereinander, samt zweier Schließen-Knöpfe.
  $("trade-overlay").hidden = true;
  $("report-overlay").hidden = false;
  $("report-reason").focus();
}

function closeReport() {
  $("report-overlay").hidden = true;
  if (openTradeId) $("trade-overlay").hidden = false;
}

async function sendReport() {
  if (!openTradeId) { closeReport(); return; }
  const reason = $("report-reason").value.trim();
  if (reason.length < 3) { toast("Bitte kurz beschreiben, was war"); return; }
  const btn = $("report-send");
  btn.disabled = true;
  try {
    await api(`/hub/trades/${openTradeId}/report`, { method: "POST", body: {
      reason, include_history: $("report-history").checked } });
    closeReport();
    toast("Gemeldet – ein Hub-Admin schaut sich das an ⚑");
    renderTrade();
  } catch (e) { toast(e.message); } finally { btn.disabled = false; }
}

let hubSearchSeq = 0;
let tradeByOffer = new Map();      // "mitglied|artikel|zustand" -> laufender Vorgang

function offerKey(memberId, itemId, zustand) {
  return memberId + "|" + itemId + "|" + (zustand || "");
}

/* Nur **laufende** Gespräche gehören an ein Angebot, und nur zum selben
   Zustand. Bis 2.90.20 öffnete die Karte eines gebrauchten sw0188 das
   längst abgeschlossene Gespräch über das neue – ein zweites Mal anfragen
   ging nicht mehr (Tausch-Gesamttest 26.09.2026). */
function laufendeGespraeche(trades) {
  return new Map((trades || [])
    .filter((t) => ["open", "accepted"].includes(t.status) && !t.entfernt
      && !t.ehemalig && !["left", "gone"].includes(t.other_status))
    .map((t) => [offerKey(t.other_id, t.item_id, t.condition), t]));
}

function cmAngebotsAbfrage(q) {
  const teile = [];
  if (q) teile.push("q=" + encodeURIComponent(q));
  if (hubLandFilter) {
    const [art, wert] = hubLandFilter.split(":");
    teile.push((art === "land" ? "land=" : "kontinent=") + encodeURIComponent(wert));
  }
  return teile.length ? "?" + teile.join("&") : "";
}

async function loadHubOffers() {
  const seq = ++hubSearchSeq;      // ältere Suchen dürfen nicht überholen
  const box = $("hub-offers");
  const q = ($("hub-search") ? $("hub-search").value : "").trim();
  box.innerHTML = brickLoading("Angebote werden geladen …");
  try {
    // Angebote und eigene Vorgänge zusammen holen, damit an der Karte gleich
    // steht, wo schon ein Gespräch läuft.
    const [offerRes, tradeRes] = await Promise.all([
      api("/hub/offers" + cmAngebotsAbfrage(q)),
      api("/hub/trades").catch(() => ({ trades: [] })),
    ]);
    const offers = offerRes.offers.filter((o) => cmArtPasst(o.deal));
    tradeByOffer = laufendeGespraeche(tradeRes.trades);
    if (seq !== hubSearchSeq) return;
    cmLandFilterZeichnen(offerRes.laender);
    if (!offers.length) {
      box.innerHTML = `<p class="search-hint">${q
        ? `Nichts gefunden zu „${esc(q)}".`
        : hubArtFilter ? esc(tr("Keine Angebote dieser Art."))
        : hubLandFilter ? esc(tr("Keine Angebote aus dieser Gegend."))
        : "Noch keine Angebote von anderen im Netzwerk."}</p>`;
      return;
    }
    box.innerHTML = offers.map((o) => {
      const t = tradeByOffer.get(offerKey(o.member_id, o.item_id, o.condition));
      return `
      <div class="card tappable" data-offer-card>
        <div class="card-head">
          <img class="card-img" src="${o.img_data ? esc(o.img_data) : imgSrc(o.img_url, true)}" data-gid="${esc(o.item_id)}" data-gtype="${esc(o.item_type || "minifig")}" alt="" loading="lazy">
          <div class="card-title">
            <div class="tappbar" ${infoAttr(o)}>
            <strong>${esc(o.name)}</strong>
            <div class="sub">${esc(nrZeigen(o.item_id))}${o.condition ? " · " + (o.condition === "new" ? tr("Neu") : tr("Gebraucht")) : ""}${o.qty > 1 ? " · " + o.qty + "×" : ""}</div>
            </div>
            <span class="badge badge-owned">von <button type="button" class="cm-name" data-profil="${esc(o.member_id)}">${esc(o.display_name)}</button></span>
            ${o.country ? `<span class="badge cm-land-schild">${esc(cmLand(o.country))}</span>` : ""}
            <span class="badge cm-art-schild">${esc(cmArtName(o.deal) + cmPreis(o))}</span>
            ${t ? `<span class="badge badge-wanted">💬 angefragt · ${tradeStatusText(t.status)}${t.unread ? ` · ${t.unread} neu` : ""}</span>` : ""}
          </div>
        </div>
        <div class="card-actions">
          <button class="mini-btn add" data-interest>${t ? "💬 Gespräch öffnen" : "💬 Interesse"}</button>
          ${o.bricklink_url ? `<a class="mini-btn link" href="${esc(o.bricklink_url)}" target="_blank" rel="noopener">BrickLink ↗</a>` : ""}
        </div>
      </div>`;
    }).join("");

    // Ganze Karte antippbar – nicht nur der Knopf
    box.querySelectorAll("[data-offer-card]").forEach((card, i) => {
      const o = offers[i];
      const data = { m: o.member_id, i: o.item_id, n: o.name,
                     who: o.display_name, img: o.img_data || o.img_url,
                     id_: o.item_id, typ: o.item_type || "",
                     bild: o.img_url || "", bl: o.bricklink_url || "",
                     zustand: o.condition || "", art: o.deal || "tausch" };
      card.addEventListener("click", (ev) => {
        // Name und Nummer öffnen den Steckbrief (wie in den Listen) –
        // das erledigt der gemeinsame Empfänger für `[data-info]`.
        if (ev.target.closest("a, .card-img")) return;
        if (ev.target.closest("[data-info]") && !ev.target.closest("[data-profil]")) return;
        const wer = ev.target.closest("[data-profil]");
        if (wer) { openProfil(wer.dataset.profil); return; }
        openOffer(data);
      });
    });
  } catch (e) {
    box.innerHTML = `<p class="error">${esc(e.message)}</p>`;
  }
}


/* ----------------------------------------- Community: Entdecken und Profile

   **Ausgerechnet wird auf dieser Instanz.** `/api/hub/entdecken` vergleicht
   die eigene Wunschliste mit den Angeboten im Hub und das eigene Abgebbare
   mit den gezeigten Wunschlisten der anderen. Die eigene Wunschliste geht
   dafür nicht hinaus – erst, wenn jemand „Wunschliste zeigen" einschaltet.

   Alles hier ist optional: Ohne Beitritt per Einladung ist der Tab gar
   nicht da, und jedes Profilfeld darf leer bleiben. */

const THEMEN_ERSATZ = ["Star Wars", "City", "Super Heroes", "Ninjago",
  "Harry Potter", "Castle", "Collectible Minifigures", "Friends", "Town",
  "Space", "Pirates", "Jurassic World", "Disney", "Creator"];
let communityThemen = null;          // aus dem Katalog, einmal je Sitzung
let hubIch = null;                   // { member_id, display_name }
let meinProfil = null;               // zuletzt geladenes eigenes Profil

function avatarText(name) {
  return ((name || "").trim().charAt(0) || "?").toUpperCase();
}

function cmBild(x) { return x.img_data ? x.img_data : imgSrc(x.img_url, true); }

/* Steckbrief am Artikel – dieselben Attribute wie in den Listen, der
   gemeinsame Empfänger in app.js öffnet ihn beim Tippen auf Name oder
   Nummer. Knöpfe darin (etwa der Name des Mitglieds) behalten ihre
   eigene Aufgabe. */
function infoAttr(x) {
  return `data-info="${esc(x.item_type || "minifig")}|${esc(x.item_id)}" `
    + `data-info-name="${esc(x.name || "")}" data-info-img="${esc(x.img_url || "")}"`;
}

/* So rundet auch der Hub – die Vorschau zeigt, was andere sehen werden. */
function cmGerundet(n) {
  const z = Math.max(0, Math.floor(Number(n) || 0));
  if (z < 10) return z;
  if (z < 100) return Math.round(z / 10) * 10;
  if (z < 1000) return Math.round(z / 50) * 50;
  return Math.round(z / 100) * 100;
}

async function communityThemenLaden() {
  if (communityThemen) return communityThemen;
  try {
    const d = await api("/katalog/liste/themen");
    const liste = (d.themen || []).map((t) =>
      ({ name: t.thema, besitz: t.besitz || 0, anzahl: t.anzahl || 0 }));
    communityThemen = liste.length ? liste
      : THEMEN_ERSATZ.map((n) => ({ name: n, besitz: 0, anzahl: 0 }));
  } catch (_) {
    communityThemen = THEMEN_ERSATZ.map((n) => ({ name: n, besitz: 0, anzahl: 0 }));
  }
  // Was man selbst am meisten hat, zuerst – das sind die naheliegenden.
  communityThemen.sort((a, b) => (b.besitz - a.besitz) || (b.anzahl - a.anzahl));
  return communityThemen;
}

/* Tausch, Verkauf oder beides. Fehlt die Angabe (ältere Instanzen), ist es
   ein Tausch – so war jedes Angebot gemeint, bevor es die Wahl gab. */
/* Der Preis eines Angebots je Stück (Hub 1.24.0) – „ · 7,50 €“ oder leer. */
function cmPreis(o) {
  if (!o || o.price == null || o.price === "") return "";
  const w = o.currency || state.currency || "EUR";
  try {
    return " · " + Number(o.price).toLocaleString(dateLocale(),
      { style: "currency", currency: w });
  } catch (_) {
    return " · " + Number(o.price).toFixed(2) + " " + w;
  }
}

function cmArtName(art) {
  if (art === "verkauf") return tr("💶 Verkauf");
  if (art === "beides") return tr("🔄 Tausch · 💶 Verkauf");
  return tr("🔄 Tausch");
}

let hubArtFilter = "";               // "" | "tausch" | "verkauf"
let hubLandFilter = "";              // "" | "land:DE" | "kontinent:europe"

/* Länder und Kontinente (Hub 1.30.0). Gespeichert wird das ISO-Kürzel; den
   Namen liefert der Browser in der Sprache der Oberfläche – so braucht kein
   Land einen Eintrag in den Übersetzungen. Die Liste ist die des Hubs: Was
   er nicht kennt, würde er verwerfen. Den Kontinent leitet der Hub ab. */
const CM_LAENDER = [
  "AD", "AE", "AF", "AG", "AI", "AL", "AM", "AO", "AR", "AS", "AT", "AU", "AW",
  "AX", "AZ", "BA", "BB", "BD", "BE", "BF", "BG", "BH", "BI", "BJ", "BL", "BM",
  "BN", "BO", "BQ", "BR", "BS", "BT", "BW", "BY", "BZ", "CA", "CD", "CF", "CG",
  "CH", "CI", "CK", "CL", "CM", "CN", "CO", "CR", "CU", "CV", "CW", "CY", "CZ",
  "DE", "DJ", "DK", "DM", "DO", "DZ", "EC", "EE", "EG", "EH", "ER", "ES", "ET",
  "FI", "FJ", "FK", "FM", "FO", "FR", "GA", "GB", "GD", "GE", "GF", "GG", "GH",
  "GI", "GL", "GM", "GN", "GP", "GQ", "GR", "GT", "GU", "GW", "GY", "HK", "HN",
  "HR", "HT", "HU", "ID", "IE", "IL", "IM", "IN", "IQ", "IR", "IS", "IT", "JE",
  "JM", "JO", "JP", "KE", "KG", "KH", "KI", "KM", "KN", "KP", "KR", "KW", "KY",
  "KZ", "LA", "LB", "LC", "LI", "LK", "LR", "LS", "LT", "LU", "LV", "LY", "MA",
  "MC", "MD", "ME", "MF", "MG", "MH", "MK", "ML", "MM", "MN", "MO", "MP", "MQ",
  "MR", "MS", "MT", "MU", "MV", "MW", "MX", "MY", "MZ", "NA", "NC", "NE", "NF",
  "NG", "NI", "NL", "NO", "NP", "NR", "NU", "NZ", "OM", "PA", "PE", "PF", "PG",
  "PH", "PK", "PL", "PM", "PN", "PR", "PS", "PT", "PW", "PY", "QA", "RE", "RO",
  "RS", "RU", "RW", "SA", "SB", "SC", "SD", "SE", "SG", "SH", "SI", "SJ", "SK",
  "SL", "SM", "SN", "SO", "SR", "SS", "ST", "SV", "SX", "SY", "SZ", "TC", "TD",
  "TG", "TH", "TJ", "TK", "TL", "TM", "TN", "TO", "TR", "TT", "TV", "TW", "TZ",
  "UA", "UG", "UM", "US", "UY", "UZ", "VA", "VC", "VE", "VG", "VI", "VN", "VU",
  "WF", "WS", "XK", "YE", "YT", "ZA", "ZM", "ZW"
];
const CM_KONTINENTE = [
  ["europe", "Europa"], ["north_america", "Nordamerika"],
  ["south_america", "Südamerika"], ["asia", "Asien"], ["africa", "Afrika"],
  ["oceania", "Ozeanien"],
];

function cmKontinentName(k) {
  const x = CM_KONTINENTE.find((e) => e[0] === k);
  return x ? tr(x[1]) : k;
}

function cmLandName(code) {
  if (!code) return "";
  try {
    return new Intl.DisplayNames([dateLocale()], { type: "region" }).of(code) || code;
  } catch (e) { return code; }
}

/* Fahne aus den zwei Buchstaben. Windows zeigt statt der Fahne die
   Buchstaben – deshalb steht der Name immer daneben. */
function cmFahne(code) {
  if (!/^[A-Z]{2}$/.test(code || "")) return "";
  return String.fromCodePoint(...[...code].map((c) => 0x1F1A5 + c.charCodeAt(0)));
}

function cmLand(code) {
  return code ? cmFahne(code) + " " + cmLandName(code) : "";
}

/* Auswahl für den Filter: nur Kontinente und Länder, aus denen es gerade
   Angebote gibt. Steht der Filter auf etwas, das es nicht mehr gibt, bleibt
   es trotzdem wählbar – sonst sprang die Auswahl stumm auf „Alle“, während
   die Liste noch gefiltert war. */
function cmLandFilterZeichnen(laender) {
  const sel = $("hub-land-filter");
  if (!sel) return;
  const kontinente = {};
  (laender || []).forEach((l) => {
    if (l.continent) kontinente[l.continent] = (kontinente[l.continent] || 0) + l.offers;
  });
  const opt = (wert, text) =>
    `<option value="${esc(wert)}"${wert === hubLandFilter ? " selected" : ""}>${esc(text)}</option>`;
  const k = Object.keys(kontinente)
    .sort((a, b) => cmKontinentName(a).localeCompare(cmKontinentName(b)));
  const l = (laender || []).map((x) => x.country)
    .sort((a, b) => cmLandName(a).localeCompare(cmLandName(b)));
  const html = [opt("", tr("Alle Länder"))];
  if (k.length) {
    html.push(`<optgroup label="${esc(tr("Kontinent"))}">${k.map((x) =>
      opt("kontinent:" + x, cmKontinentName(x))).join("")}</optgroup>`);
  }
  if (l.length) {
    html.push(`<optgroup label="${esc(tr("Land"))}">${l.map((x) =>
      opt("land:" + x, cmLand(x))).join("")}</optgroup>`);
  }
  const bekannt = !hubLandFilter || k.some((x) => "kontinent:" + x === hubLandFilter)
    || l.some((x) => "land:" + x === hubLandFilter);
  if (!bekannt) {
    const [art, wert] = hubLandFilter.split(":");
    html.push(opt(hubLandFilter, art === "land" ? cmLand(wert) : cmKontinentName(wert)));
  }
  sel.innerHTML = html.join("");
  // Gibt es (noch) kein Land im Netzwerk, ist die Auswahl nur Ballast.
  sel.hidden = !l.length && !hubLandFilter;
}

function cmArtPasst(art) {
  const a = art || "tausch";
  return !hubArtFilter || a === hubArtFilter || a === "beides";
}

function cmName(id, name) {
  return `<button type="button" class="cm-name" data-profil="${esc(id)}">${esc(name || "?")}</button>`;
}

function cmZustand(c) {
  return c ? " · " + (c === "new" ? tr("Neu") : tr("Gebraucht")) : "";
}

async function loadEntdecken() {
  const box = $("hub-entdecken");
  box.innerHTML = brickLoading(tr("Suche Passendes im Netzwerk …"));
  let d, laufend = new Map();
  try {
    const [e, t] = await Promise.all([
      api("/hub/entdecken"),
      api("/hub/trades").catch(() => ({ trades: [] })),
    ]);
    d = e;
    laufend = laufendeGespraeche(t.trades);
  } catch (e) {
    box.innerHTML = `<p class="error">${esc(e.message)}</p>`;
    return;
  }
  const teile = [];

  teile.push(`<div class="cm-abschnitt">⭐ ${esc(tr("Hat, was du suchst"))}
    <small>${d.hat.length ? esc(tr("{n} Treffer", { n: d.hat.length })) : ""}</small></div>`);
  if (!d.wuensche_anzahl) {
    teile.push(`<div class="cm-leer">${esc(tr("Deine Wunschliste ist leer. Merk dir Figuren mit ☆ – dann sucht Entdecken im Netzwerk danach."))}</div>`);
  } else if (!d.hat.length) {
    teile.push(`<div class="cm-leer">${esc(tr("Gerade bietet niemand etwas von deiner Wunschliste an."))}</div>`);
  } else {
    d.hat.forEach((h, i) => {
      const lauf = laufend.get(offerKey(h.member_id, h.item_id, h.condition));
      teile.push(`<div class="cm-karte">
        <img src="${cmBild(h)}" alt="" loading="lazy">
        <div class="cm-mitte tappbar" ${infoAttr(h)}><strong>${esc(h.name)}</strong>
          <div class="sub">${esc(nrZeigen(h.item_id))}${cmZustand(h.condition)} · ${esc(cmArtName(h.deal) + cmPreis(h))} · ${esc(tr("von"))} ${cmName(h.member_id, h.display_name)}</div></div>
        <button class="mini-btn add" data-cm-hat="${i}">${lauf ? "💬 " + esc(tr("Gespräch")) : "💬 " + esc(tr("Anfragen"))}</button>
      </div>`);
    });
  }

  teile.push(`<div class="cm-abschnitt">🔄 ${esc(tr("Sucht, was du übrig hast"))}
    <small>${d.sucht.length ? esc(tr("{n} Treffer", { n: d.sucht.length })) : ""}</small></div>`);
  d.sucht.forEach((w, i) => {
    teile.push(`<div class="cm-karte">
      <img src="${cmBild(w)}" alt="" loading="lazy">
      <div class="cm-mitte tappbar" ${infoAttr(w)}><strong>${esc(w.name)}</strong>
        <div class="sub">${esc(nrZeigen(w.item_id))} · ${esc(tr("du hast {n}× übrig", { n: w.hier_abgebbar }))} · ${esc(tr("sucht"))} ${cmName(w.member_id, w.display_name)}</div></div>
      <button class="mini-btn" data-cm-sucht="${i}">🤝 ${esc(tr("Anbieten"))}</button>
    </div>`);
  });
  if (!d.sucht.length) {
    teile.push(`<div class="cm-leer">${esc(tr("Niemand, der seine Wunschliste zeigt, sucht gerade etwas, das du übrig hast."))}</div>`);
  }
  if (!d.wuensche_zeigen) {
    teile.push(`<div class="cm-leer">${esc(tr("Nur wer seine Wunschliste zeigt, taucht hier auf. Deine ist nicht sichtbar."))}
      <button type="button" class="link-btn" data-cm-profil-bearbeiten>${esc(tr("Mein Profil"))}</button></div>`);
  }

  teile.push(`<div class="cm-abschnitt">🧩 ${esc(tr("Passt zu dir"))} <small>${esc(tr("gleiche Lieblingsthemen"))}</small></div>`);
  if (!d.meine_themen.length) {
    teile.push(`<div class="cm-leer">${esc(tr("Trag Lieblingsthemen ein, dann zeigt Entdecken, wer zu dir passt."))}
      <button type="button" class="link-btn" data-cm-profil-bearbeiten>${esc(tr("Mein Profil"))}</button></div>`);
  } else if (!d.passt.length) {
    teile.push(`<div class="cm-leer">${esc(tr("Noch niemand mit denselben Lieblingsthemen."))}</div>`);
  } else {
    d.passt.forEach((p) => {
      const zeile = [p.gemeinsam.join(" · ")];
      if (p.country) zeile.push(cmLand(p.country));
      if (p.region) zeile.push(p.region);
      zeile.push(tr("{n} Angebote", { n: p.offers || 0 }));
      teile.push(`<div class="cm-karte">
        <span class="cm-avatar klein">${esc(avatarText(p.display_name))}</span>
        <div class="cm-mitte">${cmName(p.member_id, p.display_name)}
          <div class="sub">${esc(zeile.join(" · "))}</div></div>
        <button class="mini-btn" data-profil="${esc(p.member_id)}">${esc(tr("Profil"))}</button>
      </div>`);
    });
  }
  box.innerHTML = teile.join("");

  box.querySelectorAll("[data-cm-hat]").forEach((b) => {
    b.addEventListener("click", () => {
      const h = d.hat[Number(b.dataset.cmHat)];
      openOffer({ m: h.member_id, i: h.item_id, n: h.name, who: h.display_name,
        img: h.img_data || h.img_url, id_: h.item_id, typ: h.item_type || "",
        bild: h.img_url || "", bl: "", zustand: h.condition || "", art: h.deal || "tausch" });
    });
  });
  box.querySelectorAll("[data-cm-sucht]").forEach((b) => {
    b.addEventListener("click", () => cmAnbieten(d.sucht[Number(b.dataset.cmSucht)]));
  });
  box.querySelectorAll("[data-profil]").forEach((b) => {
    b.addEventListener("click", () => openProfil(b.dataset.profil));
  });
  box.querySelectorAll("[data-cm-profil-bearbeiten]").forEach((b) => {
    b.addEventListener("click", openMeinProfil);
  });
}

/* Jemandem etwas anbieten, das er sucht: dasselbe Gespräch wie bei einer
   Anfrage, nur mit passendem Vorschlag im Feld. */
function cmAnbieten(w) {
  openInterest({ m: w.member_id, i: w.item_id, n: w.name, who: w.display_name,
    img: w.img_url, id_: w.item_id, typ: w.item_type || "", bild: w.img_url || "",
    bl: "", zustand: "", kind: "angebot" },
  tr("Hallo {name}, du suchst den {was} – ich hätte einen abzugeben. Interesse?",
    { name: w.display_name, was: w.name }));
}

/* ------------------------------------------------------------ Profil ansehen */

function closeProfil() {
  $("profil-overlay").hidden = true;
  document.body.style.overflow = "";
}

async function openProfil(memberId) {
  const box = $("profil-inhalt");
  box.innerHTML = brickLoading(tr("Profil wird geladen …"));
  $("profil-overlay").hidden = false;
  document.body.style.overflow = "hidden";
  let p;
  try { p = await api("/hub/profil/" + encodeURIComponent(memberId)); }
  catch (e) { box.innerHTML = `<p class="error">${esc(e.message)}</p>`; return; }
  const eigen = hubIch && p.member_id === hubIch.member_id;
  const seit = p.created_at ? new Date(p.created_at * 1000)
    .toLocaleDateString(dateLocale(), { month: "long", year: "numeric" }) : "";
  const unterzeile = [seit ? tr("Mitglied seit {wann}", { wann: seit }) : ""];
  const wo = [cmLand(p.country), p.region].filter(Boolean).join(" · ");
  if (wo) unterzeile.push((p.country ? "" : "📍 ") + wo);
  const zahlen = [
    `<div class="cm-zahl"><b>${p.stats ? p.stats.offers : 0}</b><span>${esc(tr("Angebote"))}</span></div>`,
    `<div class="cm-zahl"><b>${p.stats ? p.stats.trades : 0}</b><span>${esc(tr("Tausche"))}</span></div>`,
  ];
  if (p.collection_count != null) {
    zahlen.push(`<div class="cm-zahl"><b>≈ ${p.collection_count}</b><span>${esc(tr("Figuren"))}</span></div>`);
  }
  const bilder = (liste, markiere) => `<div class="cm-bilder">${liste.map((x, i) =>
    `<button type="button" class="cm-bild${markiere(x) ? " an" : ""}" data-i="${i}" title="${esc(x.name)} (${esc(nrZeigen(x.item_id))})${x.deal ? " · " + esc(cmArtName(x.deal) + cmPreis(x)) : ""}">
      <img src="${cmBild(x)}" alt="" loading="lazy"></button>`).join("")}</div>`;
  const angebote = p.offers || [];
  const wuensche = p.wants || [];
  const passend = wuensche.filter((w) => w.hier_abgebbar > 0);
  box.innerHTML = `
    <div class="cm-kopf"><span class="cm-avatar">${esc(avatarText(p.display_name))}</span>
      <div><h3>${esc(p.display_name)}</h3>
        <div class="sub">${esc(unterzeile.filter(Boolean).join(" · "))}</div></div></div>
    ${p.about ? `<p class="cm-ueber">${esc(p.about)}</p>` : ""}
    ${p.themes && p.themes.length ? `<div class="cm-chips">${p.themes.map((t) =>
      `<span class="cm-chip an">${esc(t)}</span>`).join("")}</div>` : ""}
    <div class="cm-zahlen">${zahlen.join("")}</div>
    ${angebote.length ? `<div class="cm-abschnitt">📤 ${esc(tr("Bietet an"))}</div>
      ${bilder(angebote, (o) => o.auf_wunschliste)}
      ${angebote.some((o) => o.auf_wunschliste) ? `<p class="search-hint">⭐ ${esc(tr("gelb umrandet: steht auf deiner Wunschliste"))}</p>` : ""}` : ""}
    ${wuensche.length ? `<div class="cm-abschnitt">⭐ ${esc(tr("Sucht"))}</div>
      ${bilder(wuensche, (w) => w.hier_abgebbar > 0)}
      ${passend.length ? `<p class="search-hint">🔄 ${esc(tr("{n} davon hast du übrig", { n: passend.length }))}</p>
        <div class="card-actions scan-tasten cm-anbieten">${passend.slice(0, 3).map((w, i) =>
          `<button class="mini-btn add" data-cm-biete="${i}">🤝 ${esc(tr("{nr} anbieten", { nr: w.item_id }))}</button>`).join("")}</div>` : ""}` : ""}
    ${eigen ? `<div class="card-actions scan-tasten" style="margin-top:12px">
      <button class="mini-btn" data-cm-profil-bearbeiten>✏️ ${esc(tr("Bearbeiten"))}</button></div>` : ""}`;

  box.querySelectorAll(".cm-bilder").forEach((reihe, r) => {
    const liste = r === 0 && angebote.length ? angebote : wuensche;
    reihe.querySelectorAll(".cm-bild").forEach((b) => {
      const x = liste[Number(b.dataset.i)];
      b.addEventListener("click", () => {
        // Ohne eigene Aufgabe (eigenes Profil, gesuchte Figur, die man nicht
        // übrig hat) zeigt das Bild den Steckbrief – vorher passierte nichts.
        const steckbrief = () => steckbriefOeffnen(x.item_id,
          x.item_type || "minifig", { name: x.name, img_url: x.img_url || "" });
        if (eigen) { steckbrief(); return; }
        if (liste === angebote) {
          closeProfil();
          openOffer({ m: p.member_id, i: x.item_id, n: x.name, who: p.display_name,
            img: x.img_data || x.img_url, id_: x.item_id, typ: x.item_type || "",
            bild: x.img_url || "", bl: "", zustand: x.condition || "", art: x.deal || "tausch" });
        } else if (x.hier_abgebbar > 0) {
          closeProfil();
          cmAnbieten({ ...x, member_id: p.member_id, display_name: p.display_name });
        } else {
          steckbrief();
        }
      });
    });
  });
  box.querySelectorAll("[data-cm-biete]").forEach((b) => {
    b.addEventListener("click", () => {
      const w = passend[Number(b.dataset.cmBiete)];
      closeProfil();
      cmAnbieten({ ...w, member_id: p.member_id, display_name: p.display_name });
    });
  });
  box.querySelectorAll("[data-cm-profil-bearbeiten]").forEach((b) => {
    b.addEventListener("click", () => { closeProfil(); openMeinProfil(); });
  });
}

/* ------------------------------------------------------------- Mein Profil */

/* Die Felder, aus denen Profil-Fenster und Planer ihre Schritte bauen.
   `teile` wählt aus: about, region, themen, sichtbar. */
function cmFelder(p, themen, teile, alleThemen = false) {
  const gewaehlt = new Set((p.themes || []).map((t) => t.toLowerCase()));
  const html = [];
  if (teile.includes("about")) {
    html.push(`<label for="cm-about">${esc(tr("Über mich"))}</label>
      <textarea id="cm-about" maxlength="280" rows="3"
        placeholder="${esc(tr("z. B. was du sammelst und wie du am liebsten tauschst"))}">${esc(p.about || "")}</textarea>`);
  }
  if (teile.includes("region")) {
    // Vorbelegt aus dem Preisgebiet, falls dort ein Land steht. Zum Hub geht
    // es trotzdem erst mit „Speichern“ – vorher verlässt nichts die Instanz.
    const land = p.country || p.land_vorschlag || "";
    const laender = CM_LAENDER.map((c) => [c, cmLandName(c)])
      .sort((a, b) => a[1].localeCompare(b[1]));
    html.push(`<label for="cm-land">${esc(tr("Land"))}</label>
      <select id="cm-land">
        <option value="">${esc(tr("keine Angabe"))}</option>
        ${laender.map(([c, n]) => `<option value="${c}"${c === land ? " selected" : ""}>${esc(cmFahne(c) + " " + n)}</option>`).join("")}
      </select>
      <small class="search-hint">${esc(tr("Steht an deinen Angeboten. Andere können danach filtern."))}</small>`);
    html.push(`<label for="cm-region">${esc(tr("Gegend"))}</label>
      <input id="cm-region" maxlength="60" value="${esc(p.region || "")}"
        placeholder="${esc(tr("z. B. Raum München – keine Adresse"))}">`);
  }
  if (teile.includes("themen")) {
    // Erst die eigenen Hauptthemen und alles schon Gewählte, der Rest auf Tipp.
    const vorn = themen.filter((t, i) => i < 12 || gewaehlt.has(t.name.toLowerCase()));
    const zeigen = alleThemen ? themen : vorn;
    html.push(`<label>${esc(tr("Lieblingsthemen"))}</label>
      <div class="cm-chips" id="cm-themen">${zeigen.map((t) =>
        `<button type="button" class="cm-chip${gewaehlt.has(t.name.toLowerCase()) ? " an" : ""}"
          data-thema="${esc(t.name)}">${esc(t.name)}</button>`).join("")}
        ${!alleThemen && themen.length > zeigen.length
          ? `<button type="button" class="cm-chip mehr" id="cm-themen-mehr">＋ ${esc(tr("weitere"))}</button>` : ""}</div>`);
  }
  if (teile.includes("sichtbar")) {
    const fig = p.figuren_hier || 0;
    html.push(`<div class="cm-abschnitt">🔒 ${esc(tr("Was andere sehen"))}</div>
      <label class="cm-schalter-zeile"><input type="checkbox" class="cm-schalter" id="cm-wuensche"${p.wants_public ? " checked" : ""}>
        <span><b>${esc(tr("Meine Wunschliste im Netzwerk zeigen"))}</b>
        <small>${esc(tr("Dann sehen andere, was du suchst – und dir wird angezeigt, wer deine Doppelten sucht. Nur Nummer, Name und Bild."))}</small></span></label>
      <label class="cm-schalter-zeile"><input type="checkbox" class="cm-schalter" id="cm-sammlung"${p.show_collection ? " checked" : ""}>
        <span><b>${esc(tr("Sammlungsgröße zeigen"))}</b>
        <small>${esc(tr("Gerundet – bei dir wären das „≈ {n} Figuren“.", { n: cmGerundet(fig) }))}</small></span></label>`);
  }
  return html.join("");
}

/* Liest aus, was gerade in den Feldern steht – und lässt weg, was es im
   aktuellen Schritt nicht gibt (dann gilt der bisherige Stand). */
function cmFelderLesen(p) {
  const neu = { about: p.about || "", region: p.region || "",
    themes: p.themes || [], wants_public: !!p.wants_public,
    show_collection: !!p.show_collection };
  if ($("cm-about")) neu.about = $("cm-about").value.trim();
  if ($("cm-region")) neu.region = $("cm-region").value.trim();
  // Ohne Feld kein `country` – dann lässt der Hub das gespeicherte stehen.
  if ($("cm-land")) neu.country = $("cm-land").value;
  if ($("cm-themen")) {
    neu.themes = [...document.querySelectorAll("#cm-themen .cm-chip.an")]
      .map((b) => b.dataset.thema);
  }
  if ($("cm-wuensche")) neu.wants_public = $("cm-wuensche").checked;
  if ($("cm-sammlung")) neu.show_collection = $("cm-sammlung").checked;
  return neu;
}

function cmThemenVerdrahten(wurzel, p, themen, neuZeichnen) {
  wurzel.querySelectorAll("#cm-themen .cm-chip[data-thema]").forEach((b) => {
    b.addEventListener("click", () => b.classList.toggle("an"));
  });
  const mehr = wurzel.querySelector("#cm-themen-mehr");
  if (mehr) {
    mehr.addEventListener("click", () => {
      // Gewähltes behalten, dann mit allen Themen neu zeichnen.
      p.themes = [...wurzel.querySelectorAll("#cm-themen .cm-chip.an")]
        .map((x) => x.dataset.thema);
      neuZeichnen(true);
    });
  }
}

function closeMeinProfil() {
  $("meinprofil-overlay").hidden = true;
  document.body.style.overflow = "";
}

async function openMeinProfil() {
  const box = $("meinprofil-felder");
  $("meinprofil-fehler").hidden = true;
  box.innerHTML = brickLoading(tr("Profil wird geladen …"));
  $("meinprofil-overlay").hidden = false;
  document.body.style.overflow = "hidden";
  try {
    const [p, themen] = await Promise.all([api("/hub/profil"), communityThemenLaden()]);
    meinProfil = p;
    const zeichnen = (alle = false) => {
      box.innerHTML = cmFelder(meinProfil, themen,
        ["about", "region", "themen", "sichtbar"], alle);
      cmThemenVerdrahten(box, meinProfil, themen, zeichnen);
    };
    zeichnen();
  } catch (e) {
    box.innerHTML = `<p class="error">${esc(e.message)}</p>`;
  }
}

async function meinProfilSpeichern() {
  if (!meinProfil) return;
  const b = $("meinprofil-speichern");
  b.disabled = true;
  try {
    meinProfil = await api("/hub/profil", { method: "PUT",
      body: cmFelderLesen(meinProfil) });
    closeMeinProfil();
    toast(tr("Profil gespeichert ✔"));
    if (hubTab === "entdecken" && !$("view-hub").hidden) loadEntdecken();
  } catch (e) {
    $("meinprofil-fehler").textContent = e.message;
    $("meinprofil-fehler").hidden = false;
  } finally { b.disabled = false; }
}

/* ------------------------------------------- Einrichtungsplaner (Beitritt)

   Startet direkt nach dem Beitritt per Einladung. „Beitreten" ist dann
   schon erledigt; die übrigen fünf Schritte sind alle überspringbar und
   später unter „Mein Profil" änderbar. Gespeichert wird nach jedem Schritt –
   wer mittendrin aufhört, verliert nichts. */
const PLANER_SCHRITTE = [
  { key: "beitreten", titel: "Beitreten" },
  { key: "ueber", titel: "Über dich" },
  { key: "themen", titel: "Themen" },
  { key: "sichtbar", titel: "Sichtbarkeit" },
  { key: "angebote", titel: "Angebote" },
  { key: "los", titel: "Los" },
];
let planerSchritt = 1;
let planerProfil = null;
let planerThemen = [];
let planerWired = false;

async function communityPlanerStarten() {
  planerSchritt = 1;
  $("planer-overlay").hidden = false;
  document.body.style.overflow = "hidden";
  if (!planerWired) {
    planerWired = true;
    $("planer-weiter").addEventListener("click", () => planerWeiter(true));
    $("planer-ueberspringen").addEventListener("click", () => planerWeiter(false));
    $("planer-zurueck").addEventListener("click", () => {
      if (planerSchritt > 1) { planerSchritt -= 1; planerZeigen(); }
    });
    $("planer-spaeter").addEventListener("click", planerSchliessen);
  }
  $("planer-inhalt").innerHTML = brickLoading(tr("Einen Moment …"));
  try {
    [planerProfil, planerThemen] = await Promise.all([
      api("/hub/profil"), communityThemenLaden()]);
  } catch (e) {
    // Ein Hub ohne Profile (vor 1.12.0): dann gibt es hier nichts einzurichten.
    planerSchliessen();
    toast(e.message);
    return;
  }
  planerZeigen();
}

function planerSchliessen() {
  $("planer-overlay").hidden = true;
  document.body.style.overflow = "";
}

function planerZeigen() {
  const s = PLANER_SCHRITTE[planerSchritt];
  $("planer-schritt").textContent = tr("Schritt {n} von {max}",
    { n: planerSchritt + 1, max: PLANER_SCHRITTE.length });
  $("planer-leiste").innerHTML = PLANER_SCHRITTE.map((x, i) =>
    `<span class="cm-chip${i < planerSchritt ? " an" : ""}${i === planerSchritt ? " jetzt" : ""}">${i < planerSchritt ? "✔ " : ""}${esc(tr(x.titel))}</span>`).join("");
  $("planer-fehler").hidden = true;
  $("planer-zurueck").hidden = planerSchritt <= 1;
  const letzter = s.key === "los";
  $("planer-ueberspringen").hidden = letzter;
  $("planer-weiter").textContent = letzter ? tr("Zum Entdecken") : tr("Weiter");
  const box = $("planer-inhalt");
  if (s.key === "ueber") {
    box.innerHTML = `<h3>👤 ${esc(tr("Über dich"))}</h3>
      <p class="search-hint">${esc(tr("Ein paar Worte für die anderen im Netzwerk – beides darf leer bleiben."))}</p>
      ${cmFelder(planerProfil, planerThemen, ["about", "region"])}`;
  } else if (s.key === "themen") {
    const zeichnen = (alle = false) => {
      box.innerHTML = `<h3>🧩 ${esc(tr("Lieblingsthemen"))}</h3>
        <p class="search-hint">${esc(tr("Vorne stehen die Themen, von denen du am meisten hast. Damit findet Entdecken, wer zu dir passt."))}</p>
        ${cmFelder(planerProfil, planerThemen, ["themen"], alle)}`;
      cmThemenVerdrahten(box, planerProfil, planerThemen, zeichnen);
    };
    zeichnen();
  } else if (s.key === "sichtbar") {
    box.innerHTML = `<h3>🔒 ${esc(tr("Was andere sehen"))}</h3>
      <p class="search-hint">${esc(tr("Beides ist aus, solange du es nicht einschaltest. Deine Sammlung selbst sieht niemand – nur, was du ausdrücklich teilst."))}</p>
      ${cmFelder(planerProfil, planerThemen, ["sichtbar"]).replace(/<div class="cm-abschnitt">.*?<\/div>/, "")}`;
  } else if (s.key === "angebote") {
    const admin = state.user && state.user.is_admin;
    box.innerHTML = `<h3>📤 ${esc(tr("Was du anbietest"))}</h3>
      <p class="search-hint">${esc(tr("Andere sehen nur, was du ausdrücklich anbietest. Am schnellsten geht das mit deinen Doppelten."))}</p>
      ${admin ? `<div class="card-actions scan-tasten"><button class="mini-btn add" id="planer-doppelte">➕ ${esc(tr("Doppelte übernehmen und veröffentlichen"))}</button></div>
        <p class="search-hint" id="planer-doppelte-out" hidden></p>`
        : `<p class="search-hint">${esc(tr("Veröffentlichen darf auf dieser Instanz nur ein Admin."))}</p>`}
      <p class="search-hint">${esc(tr("Einzelne Artikel wählst du später in der Sammlung aus: Karte öffnen → „🤝 In der Tauschbörse anbieten“."))}</p>`;
    const k = $("planer-doppelte");
    if (k) {
      k.addEventListener("click", async () => {
        k.disabled = true;
        const out = $("planer-doppelte-out");
        try {
          const r = await api("/share/from_duplicates", { method: "POST" });
          const v = await api("/hub/publish", { method: "POST" });
          out.textContent = tr("Übernommen: {n} · im Netzwerk angeboten: {m} 📤",
            { n: r.added, m: v.count });
        } catch (e) { out.textContent = e.message; k.disabled = false; }
        out.hidden = false;
      });
    }
  } else {
    box.innerHTML = `<h3>🎉 ${esc(tr("Fertig"))}</h3>
      <p class="search-hint">${esc(tr("Unter 🧭 Entdecken siehst du jetzt, wer hat, was du suchst – und wer zu dir passt. Ändern kannst du alles unter „Mein Profil“."))}</p>`;
  }
}

async function planerWeiter(uebernehmen) {
  const s = PLANER_SCHRITTE[planerSchritt];
  if (s.key === "los") {
    planerSchliessen();
    showTab("hub");
    showHubTab("entdecken");
    return;
  }
  if (uebernehmen && ["ueber", "themen", "sichtbar"].includes(s.key)) {
    const b = $("planer-weiter");
    b.disabled = true;
    try {
      planerProfil = await api("/hub/profil", { method: "PUT",
        body: cmFelderLesen(planerProfil) });
    } catch (e) {
      $("planer-fehler").textContent = e.message;
      $("planer-fehler").hidden = false;
      b.disabled = false;
      return;
    }
    b.disabled = false;
  }
  planerSchritt += 1;
  planerZeigen();
}

