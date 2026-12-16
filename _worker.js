// KNIPSKOPF – Serverteil für Cloudflare Pages (Advanced Mode): Kontaktformular, Login und "Organisation".
// Braucht:  D1-Datenbank mit dem Bindungsnamen DB
//           Geheimnis SETUP_CODE (mind. 12 Zeichen) zum Anlegen des ersten Admins
//           Geheimnis BREVO_KEY für den Mailversand
// In dieser Datei steht bewusst kein Passwort und kein Schlüssel.

// Anfragenannahme: false = gesperrt (immer auch in index.html ändern)
const ANNAHME = true;
const POSTFACH = 'info@knipskopf.de';

const SITZUNG_STUNDEN = 12;
const RUNDEN = 100000;                       // mehr erlaubt Cloudflare bei PBKDF2 nicht
const STATUS = { offen: 'Offen', zurueckgemeldet: 'Zurückgemeldet', angenommen: 'Angenommen', abgelehnt: 'Abgelehnt', abgeschlossen: 'Abgeschlossen' };
// Auftrag: entsteht, sobald eine Anfrage angenommen ist
const AUFTRAG = { angenommen: 'Auftrag angenommen (offen)', stattgefunden: 'Shooting beendet', fertig: 'Abgeschlossen', abgebrochen: 'Abgebrochen' };
// Zahlungsstand eines abgeschlossenen Auftrags; erst "bezahlt" legt ihn ins Archiv
const ZAHLUNG = { '': 'Noch keine Rechnung ausgestellt', rechnung: 'Rechnung ausgestellt', bezahlt: 'Bezahlt' };
// Rollen und was sie dürfen (geprüft wird immer hier auf dem Server)
const ROLLEN = ['admin', 'orga', 'mitarbeiter', 'leser'];
const BEARBEITEN = ['admin', 'orga', 'mitarbeiter'];   // Anfragen bearbeiten
const VERWALTEN = ['admin', 'orga'];                   // Konten anlegen, Kundenkartei pflegen, Anfragen löschen
const KATEGORIEN = { event: 'Event / Veranstaltung', werbung: 'Unternehmen & Werbung', reel: 'Reel / Kurzfilm',
  firma: 'Sonstige Firmenfotografie', immobilien: 'Immobilienfotografie', sonstiges: 'Sonstiges' };
const ARTEN = { mail: 'E-Mail', telefon: 'Telefonisch', whatsapp: 'WhatsApp' };
const ZEITEN = { '3-6': 'Frühaufsteher (3-6 Uhr)', '6-12': 'Vormittag (6-12 Uhr)', '12-14': 'Mittagspause (12-14 Uhr)',
  '14-17': 'Nachmittag (14-17 Uhr)', '17-23': 'Späteule (17-23 Uhr)' };

class Fehler extends Error { constructor(text, code = 400) { super(text); this.code = code; } }
const json = (daten, code = 200, kopf = {}) => new Response(JSON.stringify(daten), { status: code,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...kopf } });

const enc = new TextEncoder();
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const zufall = n => hex(crypto.getRandomValues(new Uint8Array(n)));
const sha = async text => hex(await crypto.subtle.digest('SHA-256', enc.encode(text)));
async function passwortHash(passwort, salz) {
  const schluessel = await crypto.subtle.importKey('raw', enc.encode(passwort), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salz), iterations: RUNDEN }, schluessel, 256));
}
function gleich(a, b) {                      // Vergleich ohne verräterische Laufzeit
  if (a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}

// ---------- Aktivitätenprotokoll ----------
const PROTOKOLL_MONATE = 12;
const KENNUNGEN = 'INSERT OR IGNORE INTO kennung (name, uid) SELECT name, lower(hex(randomblob(6))) FROM benutzer';
const NOCH_NICHT = "NOT EXISTS (SELECT 1 FROM einstellungen WHERE name = 'protokoll_import')";
const ALS_AUFTRAG = "(json_extract(daten, '$.manuell') = 1 OR json_extract(daten, '$.status') IN ('angenommen', 'abgeschlossen'))";
const nummerieren = (tabelle, art, feld, wo) => `INSERT OR IGNORE INTO nummern (id, art, n) SELECT id, '${art}', ROW_NUMBER() OVER (ORDER BY json_extract(daten, '$.${feld}'), id) FROM ${tabelle} WHERE ${wo} AND ${NOCH_NICHT}`;
const hat = (muster, wort) => `CASE WHEN instr(was, '${muster}') > 0 THEN ', ${wort}' ELSE '' END`;
// Einmalig: Nummern für vorhandene Datensätze und bisherige Verläufe ins Protokoll (nur Feldnamen, keine Inhalte)
const UEBERNAHME = [
  nummerieren('anfragen', 'AN', 'eingang', "json_extract(daten, '$.manuell') IS NOT 1"),
  nummerieren('anfragen', 'A', 'eingang', ALS_AUFTRAG),
  nummerieren('kunden', 'KD', 'angelegt_am', '1'),
  `INSERT INTO protokoll (zeit, uid, konto, name, art, typ, ziel, zid, text)
   SELECT wann, COALESCE(k.uid, ''), wer, COALESCE(NULLIF(k.anzeige, ''), wer),
     CASE WHEN instr(was, '→ Zurückgemeldet') > 0 THEN 'anfrage'
          WHEN instr(was, '→ Abgeschlossen') > 0 AND instr(was, 'Status: ') > 0 THEN 'abgeschlossen'
          WHEN was IN ('Auftrag selbst angelegt', 'In die Kundenkartei aufgenommen') THEN 'erstellt'
          WHEN instr(was, 'Termin: ') > 0 THEN 'geplant' ELSE 'bearbeitet' END,
     CASE WHEN ist_auftrag THEN 'auftrag' ELSE 'anfrage' END,
     COALESCE((SELECT printf('%s-%04d', art, n) FROM nummern WHERE id = v.zid AND art = CASE WHEN ist_auftrag THEN 'A' ELSE 'AN' END), ''), v.zid,
     'Aus dem früheren Verlauf: ' || CASE WHEN was IN ('Auftrag selbst angelegt', 'In die Kundenkartei aufgenommen') THEN was
       ELSE COALESCE(NULLIF(substr(${hat('Status: ', 'Status')} || ${hat('Termin: ', 'Termin')} || ${hat('Auftrag: ', 'Auftragsstatus')} || ${hat('Auftragsnummer: ', 'Auftragsnummer')}
         || ${hat('Rechnungsnummer: ', 'Rechnungsnummer')} || ${hat('Rechnungsdatum: ', 'Rechnungsdatum')} || ${hat('Zahlung: ', 'Zahlung')} || ${hat('Notiz geändert', 'Notiz')}, 3), ''), 'Änderung') END
   FROM (SELECT a.id AS zid, json_extract(j.value, '$.wann') AS wann, json_extract(j.value, '$.wer') AS wer, json_extract(j.value, '$.was') AS was,
           ${ALS_AUFTRAG.replaceAll('daten', 'a.daten')} AS ist_auftrag
         FROM anfragen a, json_each(a.daten, '$.verlauf') j WHERE ${NOCH_NICHT}) v
   LEFT JOIN kennung k ON k.name = v.wer
   WHERE wann IS NOT NULL AND wer IS NOT NULL AND was IS NOT NULL ORDER BY wann`,
  "INSERT OR IGNORE INTO einstellungen (name, wert) VALUES ('protokoll_import', '1')",
];
const grenze = () => { const d = new Date(); d.setUTCMonth(d.getUTCMonth() - PROTOKOLL_MONATE); return d.toISOString(); };
const altesWeg = db => db.prepare('DELETE FROM protokoll WHERE zeit < ?').bind(grenze()).run();
// Feste Nummer eines Datensatzes; wird beim ersten Mal vergeben (in EINEM Befehl, damit keine doppelt entsteht)
async function nummer(db, art, id) {
  await db.prepare('INSERT OR IGNORE INTO nummern (id, art, n) SELECT ?, ?, COALESCE(MAX(n), 0) + 1 FROM nummern WHERE art = ?').bind(id, art, art).run();
  const z = await db.prepare('SELECT n FROM nummern WHERE id = ? AND art = ?').bind(id, art).first();
  return art + '-' + String(z.n).padStart(4, '0');
}
const anzahlWort = n => n === 1 ? '1 Preis' : n + ' Preise';
const KUERZEL = { anfrage: 'AN', auftrag: 'A', kunde: 'KD', termin: 'T' };
// Datensätze ohne Nummer bekommen eine, in der Reihenfolge ihres Anlegens (ein Befehl je Art)
const nachnummerieren = (db, tabelle, art, feld, wo = '1') => db.prepare(`INSERT OR IGNORE INTO nummern (id, art, n)
  SELECT id, '${art}', (SELECT COALESCE(MAX(n), 0) FROM nummern WHERE art = '${art}') + ROW_NUMBER() OVER (ORDER BY json_extract(daten, '$.${feld}'), id)
  FROM ${tabelle} WHERE ${wo} AND id NOT IN (SELECT id FROM nummern WHERE art = '${art}')`).run();
const mitNummern = async (db, tabelle, art) => (await db.prepare(`SELECT t.daten, n.n FROM ${tabelle} t LEFT JOIN nummern n ON n.id = t.id AND n.art = '${art}'`).all()).results
  .map(z => ({ ...JSON.parse(z.daten), nr: z.n ? art + '-' + String(z.n).padStart(4, '0') : '' }));
const KUNDENSTATUS = ['aktiv', 'inaktiv'];
const KUNDENFELDER = { art: ['Kundenart', 10], firma: ['Firma', 120], name: ['Ansprechpartner', 120], vorname: ['Vorname', 80], nachname: ['Nachname', 80], email: ['E-Mail', 160], telefon: ['Telefon', 60],
  strasse: ['Straße', 120], plz: ['PLZ', 12], ort: ['Ort', 120], adresse: ['alte Adresse', 300], status: ['Status', 20], notiz: ['Notiz', 4000] };
// art: erstellt | bearbeitet | geloescht | geplant | abgeschlossen | anfrage (= Anfrage beantwortet)
async function protokolliere(db, wer, art, typ, zid, text, ziel) {
  try {
    const k = await db.prepare('SELECT uid, anzeige FROM kennung WHERE name = ?').bind(wer).first();
    await db.prepare('INSERT INTO protokoll (zeit, uid, konto, name, art, typ, ziel, zid, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(new Date().toISOString(), k?.uid || '', wer, k?.anzeige || wer, art, typ, ziel ?? await nummer(db, KUERZEL[typ], zid), zid, text).run();
    await altesWeg(db);
  } catch (e) { console.log('Protokoll fehlgeschlagen', e.message); }   // die Änderung selbst ist schon gespeichert
}
const anzeigeVon = async (db, name) => (await db.prepare('SELECT anzeige FROM kennung WHERE name = ?').bind(name).first())?.anzeige || '';
const sauber = text => text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 60);

// ---------- Datenbank (Tabellen entstehen von selbst) ----------
const bereit = new WeakSet();               // je Datenbank nur einmal anlegen
async function datenbank(env) {
  if (!env.DB) throw new Fehler('Die Datenbank ist noch nicht verbunden (Bindung "DB").', 500);
  if (!bereit.has(env.DB)) {
    await env.DB.batch([
      'CREATE TABLE IF NOT EXISTS benutzer (name TEXT PRIMARY KEY, hash TEXT NOT NULL, salz TEXT NOT NULL, rolle TEXT NOT NULL)',
      'CREATE TABLE IF NOT EXISTS sitzungen (id TEXT PRIMARY KEY, name TEXT NOT NULL, csrf TEXT NOT NULL, bis INTEGER NOT NULL)',
      'CREATE TABLE IF NOT EXISTS anfragen (id TEXT PRIMARY KEY, daten TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0)',
      'CREATE TABLE IF NOT EXISTS zaehler (art TEXT NOT NULL, wer TEXT NOT NULL, t INTEGER NOT NULL)',
      'CREATE INDEX IF NOT EXISTS zaehler_suche ON zaehler (art, wer, t)',
      'CREATE TABLE IF NOT EXISTS einstellungen (name TEXT PRIMARY KEY, wert TEXT NOT NULL)',
      'CREATE TABLE IF NOT EXISTS kunden (id TEXT PRIMARY KEY, email TEXT UNIQUE, daten TEXT NOT NULL)',
      // Hauptadmin = das zuerst angelegte Admin-Konto; wird einmal festgehalten und nie überschrieben
      "INSERT OR IGNORE INTO einstellungen (name, wert) SELECT 'hauptadmin', name FROM benutzer WHERE rolle = 'admin' ORDER BY rowid LIMIT 1",
      // Feste Benutzer-ID und Anzeigename je Konto
      "CREATE TABLE IF NOT EXISTS kennung (name TEXT PRIMARY KEY, uid TEXT NOT NULL, anzeige TEXT NOT NULL DEFAULT '')",
      KENNUNGEN,
      // Vorgangsnummern (AN-, A-, KD-); Zeilen bleiben beim Löschen stehen, damit keine Nummer doppelt vergeben wird
      'CREATE TABLE IF NOT EXISTS nummern (id TEXT NOT NULL, art TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (id, art), UNIQUE (art, n))',
      // Aktivitätenprotokoll: wird nur ergänzt. Es gibt bewusst keine Aktion zum Ändern oder Löschen.
      'CREATE TABLE IF NOT EXISTS protokoll (nr INTEGER PRIMARY KEY AUTOINCREMENT, zeit TEXT NOT NULL, uid TEXT NOT NULL, konto TEXT NOT NULL, name TEXT NOT NULL, art TEXT NOT NULL, typ TEXT NOT NULL, ziel TEXT NOT NULL, zid TEXT NOT NULL, text TEXT NOT NULL)',
      ...UEBERNAHME,
      'CREATE TABLE IF NOT EXISTS termine (id TEXT PRIMARY KEY, daten TEXT NOT NULL)',
    ].map(s => env.DB.prepare(s)));
    bereit.add(env.DB);
  }
  return env.DB;
}
const jetztSek = () => Math.floor(Date.now() / 1000);
// Prüft die Grenze und zählt in EINEM Schritt, damit gleichzeitige Anfragen sie nicht umgehen
async function reserviere(db, art, wer, max, sekunden) {
  const r = await db.prepare('INSERT INTO zaehler (art, wer, t) SELECT ?, ?, ? WHERE (SELECT COUNT(*) FROM zaehler WHERE art = ? AND wer = ? AND t > ?) < ?')
    .bind(art, wer, jetztSek(), art, wer, jetztSek() - sekunden, max).run();
  return r.meta.changes === 1;
}
const vergiss = (db, art, wer) => db.prepare('DELETE FROM zaehler WHERE art = ? AND wer = ?').bind(art, wer).run();
const aufraeumen = db => db.prepare('DELETE FROM zaehler WHERE t <= ?').bind(jetztSek() - 86400).run();

// Bei IPv6 zählt das ganze /64-Netz, sonst könnte man die Adresse einfach wechseln
function netz(ip) {
  if (!ip.includes(':')) return ip;
  const [vorn, hinten = ''] = ip.split('::');
  const a = vorn ? vorn.split(':') : [], b = hinten ? hinten.split(':') : [];
  return [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b].slice(0, 4).map(x => parseInt(x, 16) || 0).join(':');
}
// IP-Adressen werden nur als Prüfwert mit einem zufälligen Zusatz gespeichert
async function anschluss(db, request) {
  await db.prepare("INSERT OR IGNORE INTO einstellungen (name, wert) VALUES ('zusatz', ?)").bind(zufall(32)).run();
  const z = await db.prepare("SELECT wert FROM einstellungen WHERE name = 'zusatz'").first();
  return sha(z.wert + netz(request.headers.get('CF-Connecting-IP') || ''));
}
// Liest höchstens "max" Bytes, auch wenn keine Länge angegeben ist
async function koerper(request, max) {
  if (!request.body) return new Uint8Array();
  const leser = request.body.getReader(), teile = [];
  let laenge = 0;
  for (;;) {
    const { done, value } = await leser.read();
    if (done) break;
    laenge += value.length;
    if (laenge > max) { await leser.cancel(); throw new Fehler('Die Anfrage ist zu groß.', 413); }
    teile.push(value);
  }
  return new Uint8Array(await new Blob(teile).arrayBuffer());
}

// ---------- Mails über Brevo ----------
async function mail(env, { an, betreff, text, antwortAn, absender, automatisch }) {
  if (!env.BREVO_KEY) return false;
  const senden = async mitAntwort => {
    const res = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': env.BREVO_KEY, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ sender: { name: absender, email: POSTFACH }, to: [{ email: an }], subject: betreff, textContent: text,
        ...(mitAntwort ? { replyTo: { email: antwortAn } } : {}), ...(automatisch ? { headers: { 'Auto-Submitted': 'auto-replied' } } : {}) }),
    });
    if (!res.ok) console.log('Mail abgelehnt', res.status, await res.text());
    return res;
  };
  try {
    let res = await senden(true);
    if (res.status === 400) res = await senden(false);   // z. B. unbrauchbare Antwortadresse: trotzdem zustellen
    return res.ok;
  } catch (e) { console.log('Mail fehlgeschlagen', e.message); return false; }
}
let notfall = [];                                          // Mail-Bremse, falls die Datenbank ausfällt

// ---------- Bestätigung an den Kunden ----------
// Die Adresse im Formular kann jeder eintippen. Deshalb wird nur Unverdächtiges wiederholt,
// damit niemand über die Bestätigung fremden Leuten Links oder Werbung schicken kann.
const NAME_OK = /^\p{L}[\p{L} '\-]{0,29}$/u;
const TELEFON_OK = /^[+0-9 ()\/\-]{5,30}$/;
const LINK = /(https?:|www\.|@|[\p{L}0-9\-]+\.\p{L}{2,})/iu;
function bestaetigung(a, wann, akte) {
  const nachricht = a.nachricht.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim();
  const zeilen = [
    ['Gesendet am', wann + ' Uhr'],
    ['Name', [a.vorname, a.name].filter(n => NAME_OK.test(n)).join(' ')],
    ['Telefon', TELEFON_OK.test(a.telefon) ? a.telefon : ''],
    ['Kategorie', a.kategorie],
    ['Kontakt per', a.kontaktart],
    ['Rückrufzeit', a.rueckruf],
    ['Kundenakte', akte ? 'Du hast eingewilligt (widerrufbar per E-Mail an ' + POSTFACH + ')' : 'Keine Einwilligung'],
  ].filter(z => z[1]).map(([k, v]) => `${k}: ${v}`);
  const wortlaut = !nachricht ? '' : LINK.test(nachricht)
    ? '\n\nDeine Nachricht ist ebenfalls angekommen. Weil sie einen Link oder eine Adresse enthält, wiederholen wir sie hier aus Sicherheitsgründen nicht.'
    : '\n\nDeine Nachricht:\n' + (nachricht.length > 600 ? nachricht.slice(0, 600) + ' …' : nachricht);
  const anrede = NAME_OK.test(a.vorname) ? `Hallo ${a.vorname},` : 'Hallo,';
  return `${anrede}\n\nvielen Dank für deine Anfrage – schön, dass du an KNIPSKOPF gedacht hast!\n\n`
    + 'Deine Nachricht ist gut bei mir angekommen. Ich schaue sie mir in Ruhe an und melde mich so schnell wie möglich bei dir, '
    + 'damit wir gemeinsam planen können, wie wir deinen Moment festhalten. Ich freue mich darauf!\n\n'
    + 'Deine Anfrage im Überblick\n--------------------------\n' + zeilen.join('\n') + wortlaut
    + '\n\nStimmt etwas nicht oder fällt dir noch etwas ein? Antworte einfach auf diese E-Mail.\n\n'
    + `Bis bald und viele Grüße\nTim Wiener\nKNIPSKOPF – by Tim Wiener\n${POSTFACH}\nInstagram: https://www.instagram.com/einfach_nur_knipskopf\n\n`
    + '--\nDiese Bestätigung wurde automatisch verschickt. Falls du keine Anfrage gestellt hast, kannst du sie einfach ignorieren.\n';
}

// ---------- Kontaktformular ----------
async function kontakt(request, env) {
  const nein = code => json({ ok: false, bestaetigt: false }, code);
  if (request.method !== 'POST') return nein(405);
  if (!ANNAHME) return nein(503);              // noch im Aufbau: nichts speichern, nichts senden
  const herkunft = request.headers.get('Origin');
  if (herkunft && herkunft !== new URL(request.url).origin) return nein(403);
  let f;
  try {
    const roh = await koerper(request, 30000);
    f = await new Response(roh, { headers: { 'Content-Type': request.headers.get('Content-Type') || '' } }).formData();
  } catch (e) { return nein(e instanceof Fehler ? e.code : 400); }
  const feld = (n, max) => { const v = f.get(n); return typeof v === 'string' ? v.trim().slice(0, max) : ''; };
  const zeile = v => v.replace(/[\r\n\t]+/g, ' ').trim();
  if (feld('website', 200)) return nein(400);  // Spam-Falle

  const vorname = zeile(feld('vorname', 80)), name = zeile(feld('name', 80)), email = zeile(feld('email', 160)),
    telefon = zeile(feld('telefon', 60)), kat = feld('kategorie', 20), art = feld('kontaktart', 20),
    zeit = feld('rueckruf', 10), text = feld('nachricht', 3000);
  if (!vorname || !name || !/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]{2,}$/.test(email)) return nein(422);
  if (!Object.hasOwn(KATEGORIEN, kat) || !Object.hasOwn(ARTEN, art)) return nein(422);
  if (art !== 'mail' && telefon.replace(/\D/g, '').length < 5) return nein(422);
  if (art === 'telefon' && !Object.hasOwn(ZEITEN, zeit)) return nein(422);
  if (feld('datenschutz', 20) !== 'gelesen') return nein(422);   // Haken bei der Datenschutzerklärung

  const akte = feld('kundenakte', 5) === 'ja';  // freiwillige Einwilligung zur Kundenakte
  const anfrage = { id: zufall(8), eingang: new Date().toISOString(), status: 'offen', vorname, name, email, telefon,
    kategorie: KATEGORIEN[kat], kontaktart: ARTEN[art], rueckruf: art === 'telefon' ? ZEITEN[zeit] : '', nachricht: text,
    datum: '', von: '', bis: '', ort: '', notiz: '', status_von: '', status_am: '', verlauf: [] };
  // Nachweis: ob, wann und mit welchem Wortlaut eingewilligt wurde
  anfrage.kundenakte = akte;
  if (akte) Object.assign(anfrage, { kundenakte_am: anfrage.eingang, kundenakte_text: 'Ich willige ein, dass meine Angaben für zukünftige Aufträge als Kundenakte gespeichert werden.' });

  let db = null, von = '', gespeichert = false;
  try {
    db = await datenbank(env);
    von = await anschluss(db, request);
    await aufraeumen(db);
    // Schutz vor Spam-Fluten
    if (!await reserviere(db, 'anfrage', von, 10, 3600) || !await reserviere(db, 'anfrage_gesamt', '*', 300, 86400)) return nein(429);
    await db.prepare('INSERT INTO anfragen (id, daten) VALUES (?, ?)').bind(anfrage.id, JSON.stringify(anfrage)).run();
    gespeichert = true;
  } catch (e) { console.log('Speichern fehlgeschlagen', e.message); }
  if (!gespeichert) {
    notfall = notfall.filter(t => t > Date.now() - 3600000);
    if (notfall.length >= 10) return nein(429);
    notfall.push(Date.now());
  }

  const wann = new Date().toLocaleString('de-DE', { timeZone: 'Europe/Berlin', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  // An dich: alles, was auch in der Organisation steht
  const gemailt = await mail(env, {
    an: POSTFACH, absender: 'KNIPSKOPF Website', antwortAn: email, betreff: `Neue Anfrage ${vorname} ${name}`,
    text: `Neue Anfrage über die Website\n\nEingang: ${wann} Uhr\nVorname: ${vorname}\nName: ${name}\nE-Mail: ${email}\nTelefon: ${telefon || 'nicht angegeben'}\n`
      + `Kategorie: ${anfrage.kategorie}\nKontakt per: ${anfrage.kontaktart}\n` + (anfrage.rueckruf ? `Rückrufzeit: ${anfrage.rueckruf}\n` : '')
      + `\nNachricht:\n${text || 'keine'}\n\n`
      + `Datenschutzerklärung: zur Kenntnis genommen\n`
      + `Einwilligung Kundenakte: ${akte ? `Ja (am ${wann} Uhr)` : 'Nein'}\n\n`
      + 'Anfragestatus: Offen\nAuftragsstatus: Noch kein Auftrag\nTermin: Noch kein Termin festgelegt\nInterne Notiz: Keine Notiz\n'
      + (gespeichert ? '' : '\nACHTUNG: Die Anfrage konnte nicht in der Organisation gespeichert werden. Diese E-Mail ist die einzige Kopie.\n'),
  });
  if (!gespeichert && !gemailt) return nein(500);

  // Eingangsbestätigung an den Kunden, gedeckelt gegen Missbrauch
  let bestaetigt = false;
  if (db && von) {
    try {
      const an = await sha(email.toLowerCase());
      if (await reserviere(db, 'best_an', an, 3, 86400) && await reserviere(db, 'best_von', von, 5, 86400) && await reserviere(db, 'best_gesamt', '*', 100, 86400)) {
        bestaetigt = await mail(env, {
          an: email, absender: 'KNIPSKOPF', antwortAn: POSTFACH, automatisch: true, betreff: 'Vielen Dank für deine Anfrage bei KNIPSKOPF',
          text: bestaetigung(anfrage, wann, akte),
        });
      }
    } catch (e) { console.log('Bestätigung fehlgeschlagen', e.message); }
  }
  return json({ ok: true, bestaetigt });
}

// ---------- Login und Organisation ----------
const auftragVon = a => a.status === 'abgeschlossen' ? 'fertig' : a.status === 'angenommen' ? (a.auftrag && a.auftrag !== 'fertig' ? a.auftrag : 'angenommen') : '';
// Anfragestatus und Auftragsstatus passen immer zusammen
function auftragsstand(alt, status, wunsch) {
  const war = auftragVon(alt);
  if (status === 'angenommen') {
    if (wunsch === 'fertig' && alt.status !== 'abgeschlossen') return { status: 'abgeschlossen', auftrag: 'fertig' };
    return { status, auftrag: wunsch && wunsch !== 'fertig' ? wunsch : (war && war !== 'fertig' ? war : 'angenommen') };
  }
  if (status === 'abgeschlossen') {
    // war schon abgeschlossen und der Auftrag wird zurückgesetzt: wieder offen
    if (alt.status === 'abgeschlossen' && wunsch && wunsch !== 'fertig') return { status: 'angenommen', auftrag: wunsch };
    return { status, auftrag: 'fertig' };
  }
  return { status, auftrag: '' };
}
async function sitzung(db, request) {
  const token = /(?:^|;\s*)(?:__Host-)?knipskopf=([a-f0-9]{64})/.exec(request.headers.get('Cookie') || '')?.[1];
  if (!token) return null;
  const id = await sha(token);
  const z = await db.prepare('SELECT s.id, s.csrf, b.name, b.rolle, b.hash FROM sitzungen s JOIN benutzer b ON b.name = s.name WHERE s.id = ? AND s.bis > ?')
    .bind(id, jetztSek()).first();
  return z || null;
}
const keks = (wert, sicher, extra = '') => `${sicher ? '__Host-' : ''}knipskopf=${wert}; Path=/; HttpOnly; SameSite=Strict${sicher ? '; Secure' : ''}${extra}`;
async function neueSitzung(db, name, rolle, sicher) {
  const token = zufall(32), csrf = zufall(24);
  await db.batch([
    db.prepare('DELETE FROM sitzungen WHERE bis <= ?').bind(jetztSek()),
    db.prepare('INSERT INTO sitzungen (id, name, csrf, bis) VALUES (?, ?, ?, ?)').bind(await sha(token), name, csrf, jetztSek() + SITZUNG_STUNDEN * 3600),
  ]);
  return json({ ok: true, user: { name, rolle, anzeige: await anzeigeVon(db, name) }, csrf }, 200,
    { 'Set-Cookie': keks(token, sicher) });
}
function pruefeKonto(name, pw) {
  if (!/^[a-z0-9._-]{3,30}$/.test(name)) throw new Fehler('Benutzername: 3 bis 30 Zeichen (a-z, 0-9, Punkt, Strich).');
  if (pw.length < 10) throw new Fehler('Das Passwort braucht mindestens 10 Zeichen.');
}

async function api(request, env) {
  const url = new URL(request.url);
  const lokal = ['127.0.0.1', 'localhost'].includes(url.hostname);
  if (url.protocol !== 'https:' && !lokal) throw new Fehler('Anmeldung nur über HTTPS möglich.', 403);
  const aktion = url.searchParams.get('aktion') || '';
  const post = request.method === 'POST';
  let ein = {};
  if (post) {
    if (!(request.headers.get('Content-Type') || '').startsWith('application/json')) throw new Fehler('Ungültige Anfrage.', 405);
    const herkunft = request.headers.get('Origin');
    if (herkunft && herkunft !== url.origin) throw new Fehler('Ungültige Anfrage.', 403);
    const roh = await koerper(request, 20000);
    try { ein = JSON.parse(new TextDecoder().decode(roh)) || {}; } catch (e) { ein = {}; }
  } else if (!['status', 'daten', 'protokoll', 'preise'].includes(aktion)) throw new Fehler('Ungültige Anfrage.', 405);
  const wert = (n, max = 200) => ['string', 'number'].includes(typeof ein[n]) ? String(ein[n]).trim().slice(0, max) : '';

  const db = await datenbank(env);
  const ich = await sitzung(db, request);
  const ohneKonten = async () => !(await db.prepare('SELECT 1 AS x FROM benutzer LIMIT 1').first());

  if (aktion === 'status') return json({ ok: true, user: ich ? { name: ich.name, rolle: ich.rolle, anzeige: await anzeigeVon(db, ich.name) } : null, csrf: ich ? ich.csrf : '', einrichtung: await ohneKonten() });

  // Preise sind öffentlich lesbar (stehen ja auf der Website); geändert werden sie nur von Admin und Orga
  if (aktion === 'preise') {
    const z = await db.prepare("SELECT wert FROM einstellungen WHERE name = 'preise'").first();
    return json({ ok: true, preise: z ? JSON.parse(z.wert) : {} });
  }

  if (aktion === 'einrichten' || aktion === 'login') {
    const von = await anschluss(db, request);
    const name = wert('name', 60).toLowerCase(), pw = wert('passwort');
    const paar = await sha(von + '|' + name);
    await aufraeumen(db);
    // Grenzen je 15 Minuten: 20 je Anschluss, 5 je Anschluss und Name, 30 je Name über alle Anschlüsse
    if (!await reserviere(db, 'login_ip', von, 20, 900) || !await reserviere(db, 'login_paar', paar, 5, 900)
      || !await reserviere(db, 'login_name', name, 30, 900)) throw new Fehler('Zu viele Versuche. Bitte warte 15 Minuten.', 429);
    // Nach Erfolg: nur die Zähler dieses Kontos leeren, beim Anschluss nur diesen einen Versuch zurücknehmen
    const erfolg = async () => {
      await vergiss(db, 'login_paar', paar);
      await vergiss(db, 'login_name', name);
      await db.prepare("DELETE FROM zaehler WHERE rowid IN (SELECT rowid FROM zaehler WHERE art = 'login_ip' AND wer = ? ORDER BY t DESC LIMIT 1)").bind(von).run();
    };
    if (aktion === 'einrichten') {
      if (!(await ohneKonten())) throw new Fehler('Es gibt bereits ein Konto.', 403);
      const code = String(env.SETUP_CODE || '').trim();
      if (code.length < 12) throw new Fehler('Bitte lege in Cloudflare das Geheimnis SETUP_CODE an (mindestens 12 Zeichen) und lade die Seite neu hoch.', 500);
      if (!gleich(await sha(wert('code').toUpperCase()), await sha(code.toUpperCase()))) throw new Fehler('Einrichtungscode ist falsch.', 403);
      pruefeKonto(name, pw);
      const salz = zufall(16);
      const r = await db.prepare('INSERT INTO benutzer (name, hash, salz, rolle) SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM benutzer)')
        .bind(name, await passwortHash(pw, salz), salz, 'admin').run();
      if (!r.meta.changes) throw new Fehler('Es gibt bereits ein Konto.', 403);
      await db.prepare("INSERT OR REPLACE INTO einstellungen (name, wert) VALUES ('hauptadmin', ?)").bind(name).run();
      await db.prepare(KENNUNGEN).run();
      await protokolliere(db, name, 'erstellt', 'konto', name, 'Erstes Admin-Konto angelegt', name);
      await erfolg();
      return neueSitzung(db, name, 'admin', !lokal);
    }
    const konto = await db.prepare('SELECT hash, salz, rolle FROM benutzer WHERE name = ?').bind(name).first();
    const hash = await passwortHash(pw, konto ? konto.salz : 'kein-konto');   // auch ohne Konto rechnen
    if (!konto || !gleich(hash, konto.hash)) throw new Fehler('Benutzername oder Passwort ist falsch.', 401);
    await erfolg();
    return neueSitzung(db, name, konto.rolle, !lokal);
  }

  // ---- Ab hier nur angemeldet ----
  if (!ich) throw new Fehler('Bitte melde dich an.', 401);
  if (post && !gleich(request.headers.get('X-CSRF') || '', ich.csrf)) throw new Fehler('Sitzung abgelaufen. Bitte lade die Seite neu.', 403);
  const darf = rollen => { if (!rollen.includes(ich.rolle)) throw new Fehler('Dafür fehlt dir die Berechtigung.', 403); };

  if (aktion === 'logout') {
    await db.prepare('DELETE FROM sitzungen WHERE id = ?').bind(ich.id).run();
    return json({ ok: true }, 200, { 'Set-Cookie': keks('', !lokal, '; Max-Age=0') });
  }
  if (aktion === 'daten') {
    const anfragen = (await db.prepare('SELECT daten FROM anfragen').all()).results.map(z => JSON.parse(z.daten));
    await nachnummerieren(db, 'kunden', 'KD', 'angelegt_am');
    const kunden = await mitNummern(db, 'kunden', 'KD');
    const termine = (await db.prepare('SELECT daten FROM termine').all()).results.map(z => JSON.parse(z.daten));
    let benutzer = [];
    if (VERWALTEN.includes(ich.rolle)) {
      const haupt = (await db.prepare("SELECT wert FROM einstellungen WHERE name = 'hauptadmin'").first())?.wert;
      benutzer = (await db.prepare('SELECT b.name, b.rolle, k.anzeige FROM benutzer b LEFT JOIN kennung k ON k.name = b.name ORDER BY b.name').all()).results.map(b => ({ ...b, anzeige: b.anzeige || '', haupt: b.name === haupt }));
    }
    await altesWeg(db);
    const namen = Object.fromEntries((await db.prepare("SELECT name, anzeige FROM kennung WHERE anzeige <> ''").all()).results.map(z => [z.name, z.anzeige]));
    return json({ ok: true, user: { name: ich.name, rolle: ich.rolle, anzeige: await anzeigeVon(db, ich.name) }, anfragen, kunden, termine, benutzer, namen });
  }
  if (aktion === 'protokoll') {                // nur lesen, nur Admin und Orga
    darf(VERWALTEN);
    await altesWeg(db);
    const eintraege = (await db.prepare('SELECT nr, zeit, uid, konto, name, art, typ, ziel, zid, text FROM protokoll ORDER BY zeit DESC, nr DESC LIMIT 2000').all()).results;
    return json({ ok: true, eintraege });
  }
  if (!post) throw new Fehler('Ungültige Anfrage.', 405);

  // Gelesen-Merker je Konto (auch für Leser): keine inhaltliche Änderung, deshalb kein Verlaufseintrag
  if (aktion === 'gelesen') {
    const id = wert('id', 40);
    for (let anlauf = 0; anlauf < 4; anlauf++) {
      const zeile = await db.prepare('SELECT daten, version FROM anfragen WHERE id = ?').bind(id).first();
      if (!zeile) break;
      const x = JSON.parse(zeile.daten);
      if ((x.gelesen || []).includes(ich.name)) break;
      x.gelesen = [...(x.gelesen || []), ich.name].slice(-100);
      const r = await db.prepare('UPDATE anfragen SET daten = ?, version = version + 1 WHERE id = ? AND version = ?').bind(JSON.stringify(x), id, zeile.version).run();
      if (r.meta.changes) break;
    }
    return json({ ok: true });
  }
  if (aktion === 'speichern') {
    darf(BEARBEITEN);
    const id = wert('id', 40);
    const neu = { status: wert('status', 20), datum: wert('datum', 10), von: wert('von', 5), bis: wert('bis', 5), ort: wert('ort', 200), notiz: wert('notiz', 2000) };
    const wunsch = wert('auftrag', 20);
    if (wunsch && !Object.hasOwn(AUFTRAG, wunsch)) throw new Fehler('Unbekannter Auftragsstatus.');
    if (!Object.hasOwn(STATUS, neu.status)) throw new Fehler('Unbekannter Status.');
    if (neu.datum && !/^\d{4}-\d{2}-\d{2}$/.test(neu.datum)) throw new Fehler('Datum ist ungültig.');
    for (const z of [neu.von, neu.bis]) if (z && !/^\d{2}:\d{2}$/.test(z)) throw new Fehler('Uhrzeit ist ungültig.');
    // Mehrere Anläufe, falls jemand gleichzeitig dieselbe Anfrage speichert
    const wunschStatus = neu.status;
    for (let anlauf = 0; anlauf < 4; anlauf++) {
      const zeile = await db.prepare('SELECT daten, version FROM anfragen WHERE id = ?').bind(id).first();
      if (!zeile) throw new Fehler('Anfrage nicht gefunden.', 404);
      const alt = JSON.parse(zeile.daten);
      // Nicht mitgeschickte Felder bleiben, wie sie sind (z. B. wenn nur der Status geändert wird)
      for (const f of ['datum', 'von', 'bis', 'ort', 'notiz']) if (!Object.hasOwn(ein, f)) neu[f] = alt[f] || '';
      Object.assign(neu, auftragsstand(alt, wunschStatus, wunsch));
      neu.zahlung = neu.status !== 'abgeschlossen' ? '' : (Object.hasOwn(ein, 'zahlung') ? wert('zahlung', 20) : (alt.zahlung || ''));
      if (!Object.hasOwn(ZAHLUNG, neu.zahlung)) throw new Fehler('Unbekannter Zahlungsstand.');
      // Nummern für die Buchhaltung: nur ändern, wenn sie mitgeschickt wurden
      for (const f of ['auftragsnr', 'rechnungsnr', 'rechnungsdatum']) neu[f] = Object.hasOwn(ein, f) ? wert(f, 40) : (alt[f] || '');
      if (neu.rechnungsdatum && !/^\d{4}-\d{2}-\d{2}$/.test(neu.rechnungsdatum)) throw new Fehler('Rechnungsdatum ist ungültig.');
      const anders = f => (alt[f] || '') !== neu[f];
      const was = [];
      if (anders('status')) was.push(`Status: ${STATUS[alt.status]} → ${STATUS[neu.status]}`);
      if (['datum', 'von', 'bis', 'ort'].some(anders)) {
        const termin = [neu.datum.split('-').reverse().join('.'), neu.von + (neu.bis ? '–' + neu.bis : ''), neu.ort].filter(Boolean);
        was.push('Termin: ' + (termin.join(', ') || 'entfernt'));
      }
      const vorher = auftragVon(alt);
      if (vorher !== neu.auftrag) was.push('Auftrag: ' + (vorher ? AUFTRAG[vorher] + ' → ' : '') + (AUFTRAG[neu.auftrag] || 'entfernt'));
      if (anders('auftragsnr')) was.push('Auftragsnummer: ' + (neu.auftragsnr || 'entfernt'));
      if (anders('rechnungsnr')) was.push('Rechnungsnummer: ' + (neu.rechnungsnr || 'entfernt'));
      if (anders('rechnungsdatum')) was.push('Rechnungsdatum: ' + (neu.rechnungsdatum.split('-').reverse().join('.') || 'entfernt'));
      if (anders('zahlung')) was.push('Zahlung: ' + ZAHLUNG[neu.zahlung]);
      if (anders('notiz')) was.push('Notiz geändert');
      if (!was.length) return json({ ok: true });
      const jetzt = new Date().toISOString();
      const satz = { ...alt, ...neu, verlauf: [...(alt.verlauf || []), { wer: ich.name, wann: jetzt, was: was.join(' · ') }].slice(-200) };
      if (anders('status')) { satz.status_von = ich.name; satz.status_am = jetzt; }
      const r = await db.prepare('UPDATE anfragen SET daten = ?, version = version + 1 WHERE id = ? AND version = ?')
        .bind(JSON.stringify(satz), id, zeile.version).run();
      if (r.meta.changes) {
        const termin = ['datum', 'von', 'bis', 'ort'].some(anders);
        const wirdAuftrag = !vorher && !!neu.auftrag;
        const art = anders('status') && neu.status === 'zurueckgemeldet' ? 'anfrage'
          : anders('status') && neu.status === 'abgeschlossen' ? 'abgeschlossen'
          : wirdAuftrag ? 'erstellt'
          : termin && neu.datum ? 'geplant'
          : termin && alt.datum && !neu.datum ? 'geloescht' : 'bearbeitet';
        const felder = [anders('status') && `Status auf „${STATUS[neu.status]}“`, termin && 'Termin', vorher !== neu.auftrag && neu.auftrag && `Auftragsstatus auf „${AUFTRAG[neu.auftrag]}“`,
          anders('auftragsnr') && 'Auftragsnummer', anders('rechnungsnr') && 'Rechnungsnummer', anders('rechnungsdatum') && 'Rechnungsdatum',
          anders('zahlung') && 'Zahlung', anders('notiz') && 'Notiz'].filter(Boolean).join(', ');
        const typ = neu.auftrag ? 'auftrag' : 'anfrage';
        const herkunft = wirdAuftrag && !alt.manuell ? ` (aus ${await nummer(db, 'AN', id)})` : '';
        await protokolliere(db, ich.name, art, typ, id, 'Geändert: ' + felder + herkunft);
        return json({ ok: true });
      }
    }
    throw new Fehler('Gleichzeitige Änderung. Bitte aktualisiere und versuche es noch einmal.', 409);
  }
  if (aktion === 'anzeigename') {
    const anzeige = sauber(wert('anzeige', 80));
    if (anzeige === await anzeigeVon(db, ich.name)) return json({ ok: true });
    await db.prepare('UPDATE kennung SET anzeige = ? WHERE name = ?').bind(anzeige, ich.name).run();
    await protokolliere(db, ich.name, 'bearbeitet', 'konto', ich.name, 'Eigenen Anzeigenamen geändert', ich.name);
    return json({ ok: true });
  }
  if (aktion === 'passwort') {
    const alt = wert('alt'), neu = wert('neu');
    if (!await reserviere(db, 'pw', ich.name, 5, 900)) throw new Fehler('Zu viele Versuche. Bitte warte 15 Minuten.', 429);
    const konto = await db.prepare('SELECT salz FROM benutzer WHERE name = ?').bind(ich.name).first();
    if (!gleich(await passwortHash(alt, konto.salz), ich.hash)) throw new Fehler('Das alte Passwort ist falsch.');
    pruefeKonto(ich.name, neu);
    await vergiss(db, 'pw', ich.name);
    const salz = zufall(16);
    await db.batch([
      db.prepare('UPDATE benutzer SET hash = ?, salz = ? WHERE name = ?').bind(await passwortHash(neu, salz), salz, ich.name),
      db.prepare('DELETE FROM sitzungen WHERE name = ? AND id <> ?').bind(ich.name, ich.id),
    ]);
    await protokolliere(db, ich.name, 'bearbeitet', 'konto', ich.name, 'Eigenes Passwort geändert', ich.name);
    return json({ ok: true });
  }

  // ---- Eigene Termine (neben den Terminen aus Aufträgen) ----
  if (aktion === 'termin-speichern') {
    darf(BEARBEITEN);
    const id = wert('id', 40);
    const zeile = id ? await db.prepare('SELECT daten FROM termine WHERE id = ?').bind(id).first() : null;
    if (id && !zeile) throw new Fehler('Termin nicht gefunden.', 404);
    const alt = zeile ? JSON.parse(zeile.daten) : {};
    const FELDER = { titel: ['Titel', 120], kunde: ['Kunde', 40], datum: ['Datum', 10], von: ['Beginn', 5], bis: ['Ende', 5], ort: ['Ort', 200], notiz: ['Notiz', 2000] };
    const t = {};
    for (const [f, [, max]] of Object.entries(FELDER)) t[f] = Object.hasOwn(ein, f) ? wert(f, max) : (alt[f] || '');
    if (!t.titel) throw new Fehler('Bitte einen Titel eintragen.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(t.datum)) throw new Fehler('Bitte ein gültiges Datum wählen.');
    for (const z of [t.von, t.bis]) if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(z)) throw new Fehler('Bitte Beginn und Ende eintragen.');
    if (t.bis <= t.von) throw new Fehler('Das Ende muss nach dem Beginn liegen.');
    if (t.kunde && t.kunde !== alt.kunde && !await db.prepare('SELECT 1 AS x FROM kunden WHERE id = ?').bind(t.kunde).first()) throw new Fehler('Kunde nicht gefunden.', 404);
    const geaendert = Object.keys(FELDER).filter(f => (alt[f] || '') !== t[f]);
    if (id && !geaendert.length) return json({ ok: true, id });
    const jetzt = new Date().toISOString();
    const satz = id ? { ...alt, ...t, geaendert_von: ich.name, geaendert_am: jetzt } : { id: zufall(8), ...t, angelegt_von: ich.name, angelegt_am: jetzt };
    await db.prepare('INSERT OR REPLACE INTO termine (id, daten) VALUES (?, ?)').bind(satz.id, JSON.stringify(satz)).run();
    const verschoben = id && geaendert.some(f => ['datum', 'von', 'bis'].includes(f));
    await protokolliere(db, ich.name, !id ? 'erstellt' : verschoben ? 'geplant' : 'bearbeitet', 'termin', satz.id,
      !id ? 'Termin angelegt' : (verschoben ? 'Termin verschoben: ' : 'Geändert: ') + geaendert.map(f => FELDER[f][0]).join(', '));
    return json({ ok: true, id: satz.id });
  }
  if (aktion === 'termin-weg') {
    darf(BEARBEITEN);
    const id = wert('id', 40);
    const r = await db.prepare('DELETE FROM termine WHERE id = ?').bind(id).run();
    if (r.meta.changes) await protokolliere(db, ich.name, 'geloescht', 'termin', id, 'Termin gelöscht');
    return json({ ok: true });
  }

  // ---- Nur Admin und Orga ----
  darf(VERWALTEN);
  if (aktion === 'preise-speichern') {
    const roh = ein.preise;
    if (!roh || typeof roh !== 'object' || Array.isArray(roh) || Object.keys(roh).length > 60) throw new Fehler('Ungültige Preise.');
    const neu = {};
    for (const [id, p] of Object.entries(roh)) {
      if (!/^[a-z0-9-]{1,40}$/.test(id) || !p || typeof p !== 'object') throw new Fehler('Ungültige Preise.');
      if (p.anfrage === true) { neu[id] = { anfrage: true }; continue; }
      const betrag = typeof p.betrag === 'number' ? p.betrag : NaN;
      if (!Number.isFinite(betrag) || betrag <= 0 || betrag > 99999) throw new Fehler('Bitte bei jedem Preis einen Betrag zwischen 0,01 und 99.999 € eintragen oder „Auf Anfrage“ ankreuzen.');
      neu[id] = { betrag: Math.round(betrag * 100) / 100 };
    }
    const z = await db.prepare("SELECT wert FROM einstellungen WHERE name = 'preise'").first();
    const alt = z ? JSON.parse(z.wert) : {};
    const geaendert = Object.keys(neu).filter(id => JSON.stringify(alt[id] ?? null) !== JSON.stringify(neu[id])).length;
    await db.prepare("INSERT OR REPLACE INTO einstellungen (name, wert) VALUES ('preise', ?)").bind(JSON.stringify(neu)).run();
    if (geaendert) await protokolliere(db, ich.name, 'bearbeitet', 'preis', 'preise', 'Geändert: ' + anzahlWort(geaendert), 'Preise');
    return json({ ok: true });
  }
  const name = wert('name', 60).toLowerCase();
  if (aktion === 'benutzer-neu') {
    const pw = wert('passwort'), rolle = wert('rolle', 20);
    if (!ROLLEN.includes(rolle)) throw new Fehler('Unbekannte Rolle.');
    if (rolle === 'admin') darf(['admin']);              // Orga darf niemanden zum Admin machen
    pruefeKonto(name, pw);
    const salz = zufall(16);
    const r = await db.prepare('INSERT OR IGNORE INTO benutzer (name, hash, salz, rolle) VALUES (?, ?, ?, ?)')
      .bind(name, await passwortHash(pw, salz), salz, rolle).run();
    if (!r.meta.changes) throw new Fehler('Diesen Benutzernamen gibt es schon.');
    // neue ID, auch wenn es den Benutzernamen früher schon einmal gab
    await db.prepare("INSERT OR REPLACE INTO kennung (name, uid, anzeige) VALUES (?, ?, ?)").bind(name, zufall(6), sauber(wert('anzeige', 80))).run();
    await protokolliere(db, ich.name, 'erstellt', 'konto', name, 'Konto angelegt, Rolle ' + rolle, name);
    return json({ ok: true });
  }
  if (aktion === 'benutzer-rolle') {
    darf(['admin']);
    const rolle = wert('rolle', 20);
    if (!ROLLEN.includes(rolle)) throw new Fehler('Unbekannte Rolle.');
    // Gleiche Schutzregeln wie beim Löschen, alle in EINEM Befehl: Hauptadmin nie, die eigene Rolle nie,
    // andere Admins nur durch den Hauptadmin
    const haupt = "(SELECT wert FROM einstellungen WHERE name = 'hauptadmin')";
    const r = await db.prepare(`UPDATE benutzer SET rolle = ? WHERE name = ? AND name <> ${haupt} AND name <> ? AND (rolle <> 'admin' OR ? = ${haupt}) AND EXISTS (SELECT 1 FROM benutzer WHERE name = ? AND rolle = 'admin')`)
      .bind(rolle, name, ich.name, ich.name, ich.name).run();
    if (!r.meta.changes) throw new Fehler('Die Rolle dieses Kontos darfst du nicht ändern.', 403);
    await protokolliere(db, ich.name, 'bearbeitet', 'konto', name, 'Rolle geändert auf ' + rolle, name);
    return json({ ok: true });
  }
  if (aktion === 'benutzer-weg') {
    darf(['admin']);
    if (name === ich.name) throw new Fehler('Du kannst dich nicht selbst löschen.');
    // Alle Regeln stehen in EINEM Befehl: Hauptadmin nie, andere Admins nur durch den Hauptadmin,
    // und nur, wenn der Handelnde in diesem Moment noch Admin ist
    const haupt = "(SELECT wert FROM einstellungen WHERE name = 'hauptadmin')";
    const [weg] = await db.batch([
      db.prepare(`DELETE FROM benutzer WHERE name = ? AND name <> ${haupt} AND (rolle <> 'admin' OR ? = ${haupt}) AND EXISTS (SELECT 1 FROM benutzer WHERE name = ? AND rolle = 'admin')`)
        .bind(name, ich.name, ich.name),
      db.prepare('DELETE FROM sitzungen WHERE name NOT IN (SELECT name FROM benutzer)'),
    ]);
    if (!weg.meta.changes) throw new Fehler('Dieses Konto darfst du nicht löschen.', 403);
    await db.prepare('DELETE FROM kennung WHERE name = ?').bind(name).run();
    await protokolliere(db, ich.name, 'geloescht', 'konto', name, 'Konto gelöscht', name);
    return json({ ok: true });
  }
  if (aktion === 'anfrage-weg') {
    const id = wert('id', 40);
    const zeile = await db.prepare('SELECT daten FROM anfragen WHERE id = ?').bind(id).first();
    const r = await db.prepare('DELETE FROM anfragen WHERE id = ?').bind(id).run();
    if (zeile && r.meta.changes) {
      const typ = auftragVon(JSON.parse(zeile.daten)) ? 'auftrag' : 'anfrage';
      await protokolliere(db, ich.name, 'geloescht', typ, id, typ === 'auftrag' ? 'Auftrag gelöscht' : 'Anfrage gelöscht');
    }
    return json({ ok: true });
  }

  // ---- Auftrag selbst anlegen (z. B. Termin am Telefon vereinbart) ----
  if (aktion === 'auftrag-neu') {
    const zeile1 = (n, max) => wert(n, max).replace(/[\r\n\t]+/g, ' ');
    const a = { vorname: zeile1('vorname', 80), name: zeile1('nachname', 80), email: zeile1('email', 160), telefon: zeile1('telefon', 60),
      datum: wert('datum', 10), von: wert('von', 5), bis: wert('bis', 5), ort: wert('ort', 200), notiz: wert('notiz', 2000),
      auftragsnr: wert('auftragsnr', 40), rechnungsnr: wert('rechnungsnr', 40) };
    const kat = wert('kategorie', 20), art = wert('kontaktart', 20);
    const WEGE = { ...ARTEN, persoenlich: 'Persönlich' };
    if (!a.name) throw new Fehler('Bitte mindestens den Namen eintragen.');
    if (!Object.hasOwn(KATEGORIEN, kat)) throw new Fehler('Bitte eine Kategorie wählen.');
    if (!Object.hasOwn(WEGE, art)) throw new Fehler('Bitte wähle, wie der Auftrag zustande kam.');
    if (a.email && !/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]{2,}$/.test(a.email)) throw new Fehler('Die E-Mail-Adresse ist ungültig.');
    if (a.datum && !/^\d{4}-\d{2}-\d{2}$/.test(a.datum)) throw new Fehler('Datum ist ungültig.');
    for (const z of [a.von, a.bis]) if (z && !/^\d{2}:\d{2}$/.test(z)) throw new Fehler('Uhrzeit ist ungültig.');
    const jetzt = new Date().toISOString(), id = zufall(8);
    const satz = { id, eingang: jetzt, manuell: true, status: 'angenommen', auftrag: 'angenommen', ...a, kategorie: KATEGORIEN[kat], kontaktart: WEGE[art],
      rueckruf: '', nachricht: '', status_von: ich.name, status_am: jetzt, verlauf: [{ wer: ich.name, wann: jetzt, was: 'Auftrag selbst angelegt' }] };
    await db.prepare('INSERT INTO anfragen (id, daten) VALUES (?, ?)').bind(id, JSON.stringify(satz)).run();
    await protokolliere(db, ich.name, 'erstellt', 'auftrag', id, 'Auftrag selbst angelegt' + (a.datum ? ' mit Termin' : ''));
    return json({ ok: true, id });
  }

  // ---- Kundenkartei ----
  if (aktion === 'kunde-speichern') {
    const id = wert('id', 40), anfrage = wert('anfrage', 40);
    const zeile = id ? await db.prepare('SELECT daten FROM kunden WHERE id = ?').bind(id).first() : null;
    if (id && !zeile) throw new Fehler('Kunde nicht gefunden.', 404);
    const vorher = zeile ? JSON.parse(zeile.daten) : {};
    const k = {};                                // nicht mitgeschickte Felder bleiben, wie sie sind
    for (const [f, [, max]] of Object.entries(KUNDENFELDER)) k[f] = Object.hasOwn(ein, f) ? wert(f, max) : (vorher[f] || '');
    if (k.art !== 'firma' && k.art !== 'privat') k.art = k.firma ? 'firma' : 'privat';
    if (!KUNDENSTATUS.includes(k.status)) k.status = 'aktiv';
    if (k.art === 'privat') {
      if (!k.vorname && !k.nachname && k.name) { const teile = k.name.split(/\s+/); k.nachname = teile.pop(); k.vorname = teile.join(' '); }
      k.firma = '';
      k.name = [k.vorname, k.nachname].filter(Boolean).join(' ');
      if (!k.nachname) throw new Fehler('Bitte mindestens den Nachnamen eintragen.');
    } else {
      k.vorname = k.nachname = '';
      if (!k.firma) throw new Fehler('Bitte den Firmennamen eintragen.');
    }
    if (k.strasse || k.plz || k.ort) k.adresse = '';       // alte freie Adresse ist damit übertragen
    if (k.email && !/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]{2,}$/.test(k.email)) throw new Fehler('Die E-Mail-Adresse ist ungültig.');
    const mailKlein = k.email.toLowerCase() || null, jetzt = new Date().toISOString();
    let satz;
    try {
      if (id) {
        satz = { ...vorher, ...k, geaendert_von: ich.name, geaendert_am: jetzt };
        const felder = Object.keys(KUNDENFELDER).filter(f => (vorher[f] || '') !== k[f] && !(f === 'art' && !vorher.art) && !(f === 'status' && !vorher.status)).map(f => KUNDENFELDER[f][0]);
        if (felder.length) {
          await db.prepare('UPDATE kunden SET email = ?, daten = ? WHERE id = ?').bind(mailKlein, JSON.stringify(satz), id).run();
          await protokolliere(db, ich.name, 'bearbeitet', 'kunde', id, 'Kunde geändert: ' + felder.join(', '));
        }
      } else {
        satz = { id: zufall(8), ...k, angelegt_von: ich.name, angelegt_am: jetzt, geaendert_von: '', geaendert_am: '' };
        await db.prepare('INSERT INTO kunden (id, email, daten) VALUES (?, ?, ?)').bind(satz.id, mailKlein, JSON.stringify(satz)).run();
        await nummer(db, 'KD', satz.id);
        await protokolliere(db, ich.name, 'erstellt', 'kunde', satz.id, 'Kunde angelegt');
      }
    } catch (e) {
      if (/UNIQUE constraint failed: kunden/i.test(e.message)) throw new Fehler('Diese E-Mail-Adresse steht schon in der Kartei.', 409);
      throw e;
    }
    // Aus einer Anfrage angelegt: Anfrage mit dem Kunden verknüpfen und im Verlauf festhalten
    for (let anlauf = 0; anfrage && anlauf < 4; anlauf++) {
      const zeile = await db.prepare('SELECT daten, version FROM anfragen WHERE id = ?').bind(anfrage).first();
      if (!zeile) break;
      const a = JSON.parse(zeile.daten);
      a.kunde = satz.id;
      a.verlauf = [...(a.verlauf || []), { wer: ich.name, wann: jetzt, was: 'In die Kundenkartei aufgenommen' }].slice(-200);
      const r = await db.prepare('UPDATE anfragen SET daten = ?, version = version + 1 WHERE id = ? AND version = ?').bind(JSON.stringify(a), anfrage, zeile.version).run();
      if (r.meta.changes) break;
    }
    return json({ ok: true, id: satz.id });
  }
  if (aktion === 'kunde-archiv') {
    const id = wert('id', 40), an = wert('archiviert', 1) === '1';
    const zeile = await db.prepare('SELECT daten FROM kunden WHERE id = ?').bind(id).first();
    if (!zeile) throw new Fehler('Kunde nicht gefunden.', 404);
    const satz = JSON.parse(zeile.daten);
    if (!!satz.archiviert !== an) {
      await db.prepare('UPDATE kunden SET daten = ? WHERE id = ?').bind(JSON.stringify({ ...satz, archiviert: an, geaendert_von: ich.name, geaendert_am: new Date().toISOString() }), id).run();
      await protokolliere(db, ich.name, 'bearbeitet', 'kunde', id, an ? 'Kunde archiviert' : 'Kunde aus dem Archiv geholt');
    }
    return json({ ok: true });
  }
  if (aktion === 'kunde-weg') {
    const id = wert('id', 40);
    const r = await db.prepare('DELETE FROM kunden WHERE id = ?').bind(id).run();
    if (r.meta.changes) await protokolliere(db, ich.name, 'geloescht', 'kunde', id, 'Kunde gelöscht');
    return json({ ok: true });
  }
  throw new Fehler('Unbekannte Aktion.', 404);
}

const SCHUTZ = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'",
};
function geschuetzt(antwort, https) {
  const neu = new Response(antwort.body, antwort);
  for (const [k, v] of Object.entries(SCHUTZ)) neu.headers.set(k, v);
  if (https) neu.headers.set('Strict-Transport-Security', 'max-age=15552000');
  return neu;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url), pfad = url.pathname;
    const lokal = ['127.0.0.1', 'localhost'].includes(url.hostname);
    if (url.protocol === 'http:' && !lokal) { url.protocol = 'https:'; return Response.redirect(url.toString(), 308); }
    const https = url.protocol === 'https:';
    try {
      // Die Website fragt wie bisher kontakt.php und api.php an – beantwortet wird das hier, PHP ist nicht nötig
      if (pfad === '/kontakt.php' || pfad === '/kontakt') return geschuetzt(await kontakt(request, env), https);
      if (pfad === '/api.php' || pfad === '/api') return geschuetzt(await api(request, env), https);
    } catch (e) {
      if (e instanceof Fehler) return geschuetzt(json({ ok: false, fehler: e.message }, e.code), https);
      console.log('Serverfehler', e.stack || e.message);
      return geschuetzt(json({ ok: false, fehler: 'Serverfehler. Bitte später noch einmal versuchen.' }, 500), https);
    }
    // Versehentlich hochgeladene PHP- oder interne Dateien niemals ausliefern
    if (/\.php$/i.test(pfad) || pfad.startsWith('/_')) return geschuetzt(new Response('Nicht gefunden', { status: 404 }), https);
    // Alles andere ist die statische Website
    return geschuetzt(await env.ASSETS.fetch(request), https);
  },
};
