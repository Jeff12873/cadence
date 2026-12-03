// Agendas Nextcloud (CalDAV) : liste des agendas, lecture de la semaine, rendez-vous et blocs Cadence.
//
// Connexion : adresse du Nextcloud + identifiant + mot de passe d'application (créé dans Nextcloud →
// Paramètres → Sécurité). Rien n'est stocké dans le coffre ni dans le dépôt : tout reste dans la
// configuration locale de l'application, le mot de passe y est chiffré par le système.
//
// Les identifiants des rendez-vous et des blocs sont les adresses (href) de leurs fichiers .ics.

const crypto = require('node:crypto');

let faireFetch = (...a) => fetch(...a);   // remplacé par net.fetch d'Electron (setFetch)
const setFetch = (f) => { faireFetch = f; };

/* ------------------------------------------------------------ adresses */

// Accepte « https://cloud.exemple.fr », « …/index.php », ou une adresse DAV complète
function racine(url) {
  let u = String(url || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\//i.test(u) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(u)) throw new Error("L'adresse du Nextcloud doit commencer par https://");
  const i = u.indexOf('/remote.php/dav'); if (i >= 0) u = u.slice(0, i);
  return u.replace(/\/index\.php$/, '');
}
const origine = (cfg) => new URL(racine(cfg.url)).origin;
const maison = (cfg) => `${racine(cfg.url)}/remote.php/dav/calendars/${encodeURIComponent(cfg.user)}/`;
const absolu = (cfg, href) => /^https?:\/\//.test(href) ? href : origine(cfg) + href;

/* ------------------------------------------------------------ requêtes */

async function requete(cfg, methode, url, { corps, entetes = {}, ok = [] } = {}) {
  if (!cfg || !cfg.url || !cfg.user || !cfg.pass) throw new Error("Nextcloud n'est pas connecté (⚙️ Réglages).");
  let r;
  try {
    r = await faireFetch(url, { method: methode, body: corps, headers: {
      Authorization: 'Basic ' + Buffer.from(`${cfg.user}:${cfg.pass}`).toString('base64'),
      'X-NC-CalDAV-Webcal-Caching': 'On',   // Nextcloud montre alors aussi les abonnements (ex. agenda Google abonné), en lecture seule
      ...(corps ? { 'Content-Type': /^BEGIN:VCALENDAR/.test(corps) ? 'text/calendar; charset=utf-8' : 'application/xml; charset=utf-8' } : {}),
      ...entetes,
    } });
  } catch (e) {
    const m = String(e && (e.message || e));
    if (/CERT|certificate|SSL/i.test(m)) throw new Error("Nextcloud : certificat HTTPS non reconnu (auto-signé, ou il a changé). Reconnecte-toi dans ⚙️ Réglages pour l'accepter.");
    throw new Error(`Nextcloud injoignable (${m}).`);
  }
  if (r.status === 401) throw new Error('Nextcloud : identifiant ou mot de passe d\'application refusé.');
  if (!r.ok && !ok.includes(r.status)) throw new Error(`Nextcloud : erreur ${r.status}${r.status === 412 ? ' (le rendez-vous a changé ailleurs : recharge)' : ''}.`);
  return r;
}

/* ------------------------------------------------------------ XML (réponses multistatus) */

const decoder = (s) => String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#13;/g, '\r').replace(/&#10;/g, '\n').replace(/&#(\d+);/g, (m, n) => String.fromCharCode(+n)).replace(/&amp;/g, '&');
const balise = (xml, nom) => { const m = String(xml).match(new RegExp(`<(?:[\\w-]+:)?${nom}\\b[^>]*?(?:/>|>([\\s\\S]*?)</(?:[\\w-]+:)?${nom}>)`)); return m ? (m[1] === undefined ? '' : m[1]) : null; };
const reponses = (xml) => String(xml).match(/<(?:[\w-]+:)?response\b[\s\S]*?<\/(?:[\w-]+:)?response>/g) || [];

/* ------------------------------------------------------------ iCalendar */

const deplier = (t) => String(t).replace(/\r?\n[ \t]/g, '');
const echapper = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;');
const desechapper = (s) => String(s || '').replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1');
function plier(ligne) {   // lignes de 75 caractères au plus (RFC 5545)
  if (ligne.length <= 74) return ligne;
  const out = [ligne.slice(0, 74)]; for (let i = 74; i < ligne.length; i += 73) out.push(' ' + ligne.slice(i, i + 73));
  return out.join('\r\n');
}
function prop(ligne) {
  const i = ligne.search(/:(?=(?:[^"]*"[^"]*")*[^"]*$)/); if (i < 0) return null;
  const [nom, ...params] = ligne.slice(0, i).split(';');
  const p = {}; params.forEach(x => { const k = x.indexOf('='); if (k > 0) p[x.slice(0, k).toUpperCase()] = x.slice(k + 1).replace(/^"|"$/g, ''); });
  return { nom: nom.toUpperCase(), params: p, valeur: ligne.slice(i + 1) };
}
// Date iCal → {d: Date, allDay}. UTC (Z) exact ; avec TZID ou flottante : prise comme heure locale.
function lireDate(p) {
  const v = String(p.valeur || '').trim();
  if (/^\d{8}$/.test(v)) return { d: new Date(+v.slice(0, 4), +v.slice(4, 6) - 1, +v.slice(6, 8)), allDay: true };
  const m = v.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/); if (!m) return null;
  if (m[7]) return { d: new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])), allDay: false };
  return { d: new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]), allDay: false };
}
function duree(v) {   // DURATION ISO (P1D, PT1H30M…) → ms
  const m = String(v || '').match(/^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/); if (!m) return null;
  return (m[1] === '-' ? -1 : 1) * ((+(m[2] || 0) * 7 + +(m[3] || 0)) * 864e5 + +(m[4] || 0) * 36e5 + +(m[5] || 0) * 6e4 + +(m[6] || 0) * 1e3);
}
const pad = (n) => String(n).padStart(2, '0');
const enUtc = (d) => `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
const enJour = (iso) => String(iso).slice(0, 10).replace(/-/g, '');
const jourIso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
// Une description HTML (blocs Cadence) devient du texte simple
const texteSimple = (h) => String(h || '').replace(/<li>/gi, '\n• ').replace(/<\/(ul|li|p|div)>|<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\n{2,}/g, '\n').trim();

// Évènements d'un fichier .ics (après dépliage des récurrences par le serveur)
function vevents(ics) {
  const out = []; let cur = null, prof = 0;
  for (const l of deplier(ics).split(/\r?\n/)) {
    if (l === 'BEGIN:VEVENT') { cur = { attendees: [] }; prof = 0; continue; }
    if (l === 'END:VEVENT') { if (cur) out.push(cur); cur = null; continue; }
    if (!cur) continue;
    if (/^BEGIN:/.test(l)) { prof++; continue; } if (/^END:/.test(l)) { prof--; continue; }
    if (prof) continue;   // VALARM…
    const p = prop(l); if (!p) continue;
    if (p.nom === 'SUMMARY') cur.titre = desechapper(p.valeur);
    else if (p.nom === 'LOCATION') cur.lieu = desechapper(p.valeur);
    else if (p.nom === 'DESCRIPTION') cur.description = desechapper(p.valeur);
    else if (p.nom === 'DTSTART') cur.debut = lireDate(p);
    else if (p.nom === 'DTEND') cur.fin = lireDate(p);
    else if (p.nom === 'DURATION') cur.duree = duree(p.valeur);
    else if (p.nom === 'UID') cur.uid = p.valeur;
    else if (p.nom === 'RECURRENCE-ID') cur.recId = p.valeur;
    else if (p.nom === 'RRULE') cur.rrule = p.valeur;
    else if (p.nom === 'STATUS') cur.statut = p.valeur.toUpperCase();
    else if (p.nom === 'X-CADENCE') cur.cadence = true;
    else if (p.nom === 'ATTENDEE') cur.attendees.push({ mail: p.valeur.replace(/^mailto:/i, '').toLowerCase(), partstat: (p.params.PARTSTAT || '').toUpperCase() });
  }
  return out;
}

/* ------------------------------------------------------------ agendas */

let adressesMoi = null;   // mes adresses (calendar-user-address-set), pour reconnaître une invitation
async function mesAdresses(cfg) {
  if (adressesMoi) return adressesMoi;
  try {
    const r = await requete(cfg, 'PROPFIND', `${racine(cfg.url)}/remote.php/dav/principals/users/${encodeURIComponent(cfg.user)}/`, { entetes: { Depth: '0' },
      corps: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><c:calendar-user-address-set/></d:prop></d:propfind>' });
    adressesMoi = (await r.text()).match(/mailto:[^<\s]+/gi)?.map(x => x.slice(7).toLowerCase()) || [];
  } catch { adressesMoi = []; }
  return adressesMoi;
}

// [{id (href), nom, couleur, principal, ecriture}]
async function listerAgendas(cfg) {
  const r = await requete(cfg, 'PROPFIND', maison(cfg), { entetes: { Depth: '1' }, corps: `<?xml version="1.0"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="http://apple.com/ns/ical/">
 <d:prop><d:displayname/><d:resourcetype/><a:calendar-color/><c:supported-calendar-component-set/><d:current-user-privilege-set/></d:prop>
</d:propfind>` });
  const out = [];
  for (const rep of reponses(await r.text())) {
    const rt = balise(rep, 'resourcetype') || '';
    const abonnement = /<(?:[\w-]+:)?subscribed\b/.test(rt);
    if (!abonnement && !/<(?:[\w-]+:)?calendar\b/.test(rt)) continue;
    const comps = balise(rep, 'supported-calendar-component-set');
    if (comps && !/VEVENT/.test(comps)) continue;   // listes de tâches seules
    const href = decoder(balise(rep, 'href')).trim();
    const priv = balise(rep, 'current-user-privilege-set');
    const coul = (decoder(balise(rep, 'calendar-color') || '').trim().match(/^#[0-9a-f]{6}/i) || [''])[0];
    const nom = decoder(balise(rep, 'displayname') || '').trim() || decodeURIComponent(href.split('/').filter(Boolean).pop());
    out.push({ id: href, nom, couleur: coul, principal: /\/personal\/$/.test(href), ecriture: !abonnement && (priv == null ? true : /<(?:[\w-]+:)?(write|write-content|all)\b/.test(priv)) });
  }
  if (!out.length) throw new Error('Nextcloud : aucun agenda trouvé pour cet identifiant.');
  return out.sort((a, b) => (b.principal - a.principal) || a.nom.localeCompare(b.nom, 'fr'));
}
// Vérifie la connexion (sert au bouton « Se connecter »)
const tester = async (cfg) => { adressesMoi = null; return (await listerAgendas(cfg)).length; };

/* ------------------------------------------------------------ lecture */

function versCadence(e, href, cal, moi) {
  const allDay = e.debut.allDay;
  const fin = e.fin ? e.fin.d : new Date(+e.debut.d + (e.duree != null ? e.duree : allDay ? 864e5 : 36e5));
  const recurrent = !!(e.recId || e.rrule);
  return {
    id: href + (e.recId ? '#' + e.recId : ''), href, uid: e.uid || '', titre: e.titre || '(sans titre)', lieu: e.lieu || '', description: e.description || '',
    debut: allDay ? jourIso(e.debut.d) : e.debut.d.toISOString(), fin: allDay ? jourIso(fin) : fin.toISOString(), allDay,
    recurrent, lien: '', modifiable: !recurrent, cal,
    invite: e.attendees.some(a => moi.includes(a.mail) && a.partstat !== 'DECLINED'),
  };
}
// Rendez-vous des agendas choisis (cals = [{id, nom, couleur, ecriture}]) entre de et a (ISO) ; un agenda injoignable → {erreur, cal}
async function lire(cfg, de, a, cals) {
  const moi = await mesAdresses(cfg), out = [];
  const plage = `start="${enUtc(new Date(de))}" end="${enUtc(new Date(a))}"`;
  for (const c of cals || []) {
    try {
      const r = await requete(cfg, 'REPORT', absolu(cfg, c.id), { entetes: { Depth: '1' }, corps: `<?xml version="1.0"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
 <d:prop><d:getetag/><c:calendar-data><c:expand ${plage}/></c:calendar-data></d:prop>
 <c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range ${plage}/></c:comp-filter></c:comp-filter></c:filter>
</c:calendar-query>` });
      for (const rep of reponses(await r.text())) {
        const href = decoder(balise(rep, 'href')).trim(), ics = decoder(balise(rep, 'calendar-data') || '');
        for (const e of vevents(ics)) {
          if (!e.debut || e.statut === 'CANCELLED' || e.cadence) continue;   // les blocs Cadence ne reviennent pas comme rendez-vous
          const x = versCadence(e, href, c.id, moi);
          if (x.fin <= de.slice(0, x.allDay ? 10 : 99) || x.debut >= a.slice(0, x.allDay ? 10 : 99)) continue;
          out.push({ ...x, agenda: c.nom, couleur: c.couleur, modifiable: x.modifiable && c.ecriture !== false });
        }
      }
    } catch (err) { out.push({ erreur: `${c.nom} : ${err.message}`, cal: c.id }); }
  }
  return out;
}

/* ------------------------------------------------------------ écriture */

const lignesDates = (c) => c.allDay
  ? [`DTSTART;VALUE=DATE:${enJour(c.debut)}`, `DTEND;VALUE=DATE:${enJour(c.fin)}`]
  : [`DTSTART:${enUtc(new Date(c.debut))}`, `DTEND:${enUtc(new Date(c.fin))}`];
function nouveauIcs(uid, c, bloc) {
  const l = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Cadence//FR', 'CALSCALE:GREGORIAN', 'BEGIN:VEVENT',
    `UID:${uid}`, `DTSTAMP:${enUtc(new Date())}`, ...lignesDates(c), `SUMMARY:${echapper(c.titre || '(sans titre)')}`];
  if (c.lieu) l.push(`LOCATION:${echapper(c.lieu)}`);
  if (c.description) l.push(`DESCRIPTION:${echapper(texteSimple(c.description))}`);
  if (bloc) l.push('X-CADENCE:1', 'TRANSP:OPAQUE');
  l.push('END:VEVENT', 'END:VCALENDAR');
  return l.map(plier).join('\r\n') + '\r\n';
}
// Modifie les propriétés d'un VEVENT existant en gardant le reste (participants, rappels…)
function retoucherIcs(ics, c) {
  const lignes = deplier(ics).split(/\r?\n/).filter(x => x !== ''), out = [];
  let dans = false, prof = 0;
  const remplace = {};
  if (c.titre !== undefined) remplace.SUMMARY = [`SUMMARY:${echapper(c.titre)}`];
  if (c.lieu !== undefined) remplace.LOCATION = c.lieu ? [`LOCATION:${echapper(c.lieu)}`] : [];
  if (c.description !== undefined) remplace.DESCRIPTION = c.description ? [`DESCRIPTION:${echapper(texteSimple(c.description))}`] : [];
  if (c.debut && c.fin) { const [d, f] = lignesDates(c); remplace.DTSTART = [d]; remplace.DTEND = [f]; remplace.DURATION = []; }
  remplace.DTSTAMP = [`DTSTAMP:${enUtc(new Date())}`];
  for (const l of lignes) {
    if (l === 'BEGIN:VEVENT') { dans = true; prof = 0; out.push(l); continue; }
    if (dans && l === 'END:VEVENT' && prof === 0) {
      Object.entries(remplace).forEach(([k, v]) => { if (v && v.length) out.push(...v); });
      dans = false; out.push(l); continue;
    }
    if (dans) {
      if (/^BEGIN:/.test(l)) prof++; else if (/^END:/.test(l)) prof--;
      const p = prof === 0 ? prop(l) : null;
      if (p && p.nom in remplace) { out.push(...remplace[p.nom]); remplace[p.nom] = null; continue; }
      if (p && p.nom === 'SEQUENCE') { out.push(`SEQUENCE:${(+p.valeur || 0) + 1}`); continue; }
    }
    out.push(l);
  }
  return out.map(plier).join('\r\n') + '\r\n';
}
const lireRessource = async (cfg, href) => { const r = await requete(cfg, 'GET', absolu(cfg, href)); return { ics: await r.text(), etag: r.headers.get('etag') }; };

async function creerRdv(cfg, c, cal) {
  const uid = crypto.randomUUID(), href = cal.replace(/\/?$/, '/') + uid + '.ics';
  await requete(cfg, 'PUT', absolu(cfg, href), { corps: nouveauIcs(uid, c, false), entetes: { 'If-None-Match': '*' } });
  return { id: href, href, uid, titre: c.titre || '(sans titre)', lieu: c.lieu || '', description: c.description || '', debut: c.debut, fin: c.fin, allDay: !!c.allDay, recurrent: false, lien: '', modifiable: true, cal, invite: false };
}
async function modifierRdv(cfg, id, c) {
  const href = String(id).split('#')[0];
  const { ics, etag } = await lireRessource(cfg, href);
  if (/^RRULE:/m.test(deplier(ics))) throw new Error('Rendez-vous récurrent : modifie-le dans Nextcloud.');
  const nouv = retoucherIcs(ics, c);
  await requete(cfg, 'PUT', absolu(cfg, href), { corps: nouv, entetes: etag ? { 'If-Match': etag } : {} });
  const e = vevents(nouv)[0];
  return { ...versCadence(e, href, c.cal, await mesAdresses(cfg)) };
}
async function supprimerRdv(cfg, id) {
  if (!id) return;
  await requete(cfg, 'DELETE', absolu(cfg, String(id).split('#')[0]), { ok: [404, 410] });
}
// Bloc Cadence synchronisé : crée ou réécrit son fichier ; renvoie son href. ev = {id?, titre, debut, fin, allDay, description, cal}
async function envoyerBloc(cfg, ev) {
  const cal = ev.cal.replace(/\/?$/, '/');
  const href = ev.id && String(ev.id).startsWith(cal) ? ev.id : cal + crypto.randomUUID() + '.ics';
  const uid = decodeURIComponent(href.split('/').pop().replace(/\.ics$/, ''));
  await requete(cfg, 'PUT', absolu(cfg, href), { corps: nouveauIcs(uid, ev, true) });
  if (ev.id && ev.id !== href && String(ev.id).startsWith('/')) await supprimerRdv(cfg, ev.id).catch(() => {});   // l'agenda des blocs a changé
  return href;
}

module.exports = { setFetch, racine, tester, listerAgendas, lire, creerRdv, modifierRdv, supprimerRdv, envoyerBloc, _test: { vevents, retoucherIcs, nouveauIcs } };
