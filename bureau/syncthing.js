// Syncthing : savoir si le coffre est « à jour » avant d'y écrire.
//
// Quand un ordinateur démarre (ou sort de veille), Syncthing met quelques secondes à recevoir les
// changements des autres appareils (souvent via le NAS). Si Cadence écrit pendant ce temps, il écrit sur
// une version périmée et Syncthing crée une copie « sync-conflict ». On lit donc l'état de Syncthing
// sur cet ordinateur (son interface locale, avec la clé de sa configuration) et les écritures attendent.
//
// États : absent (Syncthing ne synchronise pas ce coffre : on ne bloque rien), arrete (ne répond pas),
// horsligne (aucun appareil relié), attente (contact ou fichiers à recevoir), ajour.
//
// Au lancement et au réveil, « rien à recevoir » ne prouve rien : les autres appareils n'ont pas encore annoncé
// leurs changements. On ne déclare « à jour » qu'une fois les appareils reliés depuis assez longtemps.
// Rien ne se débloque tout seul : seul l'utilisateur peut choisir de continuer sans attendre.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

let faireFetch = (...a) => fetch(...a);
const setFetch = (f) => { faireFetch = f; };

const FICHIERS = () => [
  path.join(os.homedir(), '.local', 'state', 'syncthing', 'config.xml'),
  path.join(os.homedir(), '.config', 'syncthing', 'config.xml'),
];
const xml = (s) => String(s || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const attr = (a, nom) => { const m = String(a).match(new RegExp(`\\b${nom}="([^"]*)"`)); return m ? xml(m[1]) : null; };
const developper = (p) => p && p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p;

// {base, cle, dossier, appareils} pour le dossier Syncthing qui contient le coffre, ou null
function lireConfig(coffre) {
  for (const f of FICHIERS()) {
    let t; try { t = fs.readFileSync(f, 'utf8'); } catch { continue; }
    const gui = t.match(/<gui\b([^>]*)>([\s\S]*?)<\/gui>/); if (!gui) continue;
    const cle = (gui[2].match(/<apikey>([^<]+)<\/apikey>/) || [])[1], adresse = (gui[2].match(/<address>([^<]+)<\/address>/) || [])[1];
    if (!cle || !adresse) continue;
    const tls = attr(gui[1], 'tls') === 'true', hote = adresse.replace(/^0\.0\.0\.0/, '127.0.0.1').replace(/^\[::\]/, '[::1]');
    const c = path.resolve(coffre);
    for (const m of t.matchAll(/<folder\b([^>]*)>([\s\S]*?)<\/folder>/g)) {
      const p = developper(attr(m[1], 'path')); if (!p) continue;
      const r = path.resolve(p);
      if (c === r || c.startsWith(r + path.sep)) {
        return { base: `${tls ? 'https' : 'http'}://${hote}`, cle: xml(cle), dossier: attr(m[1], 'id'), appareils: [...m[2].matchAll(/<device\b[^>]*\bid="([^"]+)"/g)].map(x => x[1]) };
      }
    }
    return null;
  }
  return null;
}

// etat : état brut ; phase + texte : ce qu'on affiche ; bloquant : tout attend ; peutPasser : proposer « continuer sans attendre »
let etat = { etat: 'inconnu', detail: '', phase: 'contact', texte: 'Contact de Syncthing…', bloquant: true, peutPasser: false };
let ecouteur = () => {}, aVerifier = true, depuis = Date.now(), repriseDepuis = 0, derniereMesure = 0, passe = false, bloqueDepuis = 0, enCours = null, dernier = 0, cfg = null, cfgLu = 0, cfgCoffre = null;
const surChangement = (fn) => { ecouteur = fn; };
const lireEtat = () => etat;
// Sortie de veille : juste après, Syncthing croit encore reliée l'ancienne connexion au NAS et annonce « rien à recevoir ».
// On attend donc une connexion NOUVELLE (ouverte après le réveil) et stable, avant de déclarer le coffre à jour.
const apresVeille = () => { repriseDepuis = depuis = Date.now(); aVerifier = true; passe = false; };
// Choix de l'utilisateur : continuer sans attendre, jusqu'au prochain « à jour »
const passer = () => { passe = true; return poser(etat.etat, etat.detail, etat.phase, etat.n); };
const TEXTES = { contact: 'Contact de Syncthing…', connexion: 'Connexion au serveur (NAS)…', reprise: 'Reprise après la veille…',
  synchro: 'Synchronisation…', horsligne: 'Hors ligne : aucun appareil relié', arrete: 'Syncthing ne répond pas', ajour: 'À jour', absent: '' };
function poser(e, detail = '', phase = e, n = 0) {
  const maintenant = Date.now();
  if (e === 'ajour') passe = false;
  const bloquant = !['ajour', 'absent'].includes(e) && !passe;
  if (!bloquant) bloqueDepuis = 0; else if (!bloqueDepuis) bloqueDepuis = maintenant;
  const peutPasser = bloquant && maintenant - bloqueDepuis > (e === 'attente' ? 60000 : 20000);
  const texte = phase === 'recuperation' ? `Récupération de ${n} fichier${n > 1 ? 's' : ''}…` : (TEXTES[phase] || '');
  const nouveau = { etat: e, detail, phase, texte, bloquant, peutPasser, n };
  const change = Object.keys(nouveau).some(k => nouveau[k] !== etat[k]);
  etat = nouveau;
  if (change) ecouteur(etat);
  return etat;
}

async function api(c, chemin) {
  const r = await faireFetch(c.base + chemin, { headers: { 'X-API-Key': c.cle }, signal: AbortSignal.timeout(3000) });
  if (!r.ok) throw new Error('Syncthing : erreur ' + r.status);
  return r.json();
}

async function mesurer(coffre) {
  // un trou de plus de 20 s entre deux mesures (relevées toutes les 2 s) = l'ordinateur sortait de veille,
  // même si l'annonce du réveil n'est pas encore arrivée : c'était la faille du 17/12 (écriture 25 s après le réveil)
  const t = Date.now(); if (derniereMesure && t - derniereMesure > 20000) apresVeille(); derniereMesure = t;
  if (!coffre) return poser('absent');
  if (!cfg || cfgCoffre !== coffre || Date.now() - cfgLu > 60000) { cfg = lireConfig(coffre); cfgLu = Date.now(); cfgCoffre = coffre; }
  if (!cfg) return poser('absent');
  let statut, liens, db;
  try { [statut, liens, db] = await Promise.all([api(cfg, '/rest/system/status'), api(cfg, '/rest/system/connections'), api(cfg, `/rest/db/status?folder=${encodeURIComponent(cfg.dossier)}`)]); }
  catch { return poser('arrete', 'Syncthing ne répond pas sur cet ordinateur'); }
  const autres = cfg.appareils.filter(id => id !== statut.myID), maintenant = Date.now();
  if (!autres.length) return poser('ajour');
  const age = (id) => { const x = (liens.connections || {})[id]; return x && x.connected ? maintenant - (Date.parse(x.startedAt) || 0) : -1; };
  let relies = autres.filter(id => age(id) >= 0);
  // au réveil, une connexion ouverte avant la veille est sans doute morte ; si elle tient encore après 25 s, elle est bonne
  if (repriseDepuis && maintenant - repriseDepuis < 25000) { relies = relies.filter(id => maintenant - age(id) > repriseDepuis); if (!relies.length) return poser('attente', 'reprise après la veille', 'reprise'); }
  if (!relies.length) { aVerifier = true; return poser('horsligne', 'aucun appareil relié (NAS éteint ou hors de chez toi ?)', maintenant - depuis < 60000 ? 'connexion' : 'horsligne'); }
  const n = +db.needTotalItems || 0;
  if (n > 0) return poser('attente', `${n} fichier${n > 1 ? 's' : ''} à recevoir`, 'recuperation', n);
  if (/^sync/.test(db.state || '')) return poser('attente', 'synchronisation en cours', 'synchro');
  if (aVerifier) {
    // tous reliés depuis 8 s, ou au moins un depuis 20 s (les autres sont éteints) : ils ont annoncé leurs changements
    const ages = relies.map(age), pret = relies.length === autres.length ? Math.min(...ages) > 8000 : Math.max(...ages) > 20000;
    if (!pret || /^scan/.test(db.state || '')) return poser('attente', 'échange avec les autres appareils', 'connexion');
  }
  aVerifier = false; repriseDepuis = 0;
  return poser('ajour');
}
// Une seule mesure à la fois, et pas plus d'une par seconde
function verifier(coffre) {
  if (enCours) return enCours;
  if (Date.now() - dernier < 1000) return Promise.resolve(etat);
  enCours = mesurer(coffre).finally(() => { enCours = null; dernier = Date.now(); });
  return enCours;
}

const pause = (ms) => new Promise(r => setTimeout(r, ms));
// Attend que le coffre soit à jour (mêmes règles que le voile de l'interface : voir « bloquant »)
async function attendre(coffre) {
  await verifier(coffre);
  while (etat.bloquant) { await pause(1000); await verifier(coffre); }
}

module.exports = { setFetch, lireConfig, verifier, attendre, lireEtat, surChangement, apresVeille, passer };
