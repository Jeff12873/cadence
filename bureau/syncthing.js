// Syncthing : savoir si le coffre est « à jour » avant d'y écrire.
//
// Quand un ordinateur démarre (ou sort de veille), Syncthing met quelques secondes à recevoir les
// changements des autres appareils (souvent via le NAS). Si Cadence écrit pendant ce temps, il écrit sur
// une version périmée et Syncthing crée une copie « sync-conflict ». On lit donc l'état de Syncthing
// sur cet ordinateur (son interface locale, avec la clé de sa configuration) et les écritures attendent.
//
// États : absent (Syncthing ne synchronise pas ce coffre : on ne bloque rien), arrete (ne répond pas),
// horsligne (aucun appareil relié), attente (fichiers à recevoir), ajour.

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

// etat : état brut ; phase + texte : ce qu'on affiche ; bloquant : l'interface attend (voile) et les écritures aussi.
// Le blocage s'arrête de lui-même : 2 min au plus de synchro, 15 s hors ligne (une fois, jusqu'au retour à « à jour »).
let etat = { etat: 'inconnu', detail: '', phase: 'contact', texte: 'Contact de Syncthing…', bloquant: true };
let ecouteur = () => {}, repriseDepuis = 0, derniereMesure = 0, horsLigneAccepte = false, horsLigneDepuis = 0, attenteDepuis = 0, enCours = null, dernier = 0, cfg = null, cfgLu = 0, cfgCoffre = null;
const surChangement = (fn) => { ecouteur = fn; };
const lireEtat = () => etat;
// Sortie de veille : juste après, Syncthing croit encore reliée l'ancienne connexion au NAS et annonce « rien à recevoir ».
// On attend donc une connexion NOUVELLE (ouverte après le réveil) et stable, avant de déclarer le coffre à jour.
const apresVeille = () => { repriseDepuis = Date.now(); };
const TEXTES = { contact: 'Contact de Syncthing…', connexion: 'Connexion au serveur (NAS)…', reprise: 'Reprise après la veille…',
  synchro: 'Synchronisation…', horsligne: 'Hors ligne : aucun appareil relié', arrete: 'Syncthing ne répond pas', ajour: 'À jour', absent: '' };
function poser(e, detail = '', phase = e, n = 0) {
  const maintenant = Date.now();
  if (e === 'ajour') horsLigneAccepte = false;
  if (e === 'horsligne') { if (!horsLigneDepuis) horsLigneDepuis = maintenant; if (maintenant - horsLigneDepuis >= 15000) horsLigneAccepte = true; } else horsLigneDepuis = 0;
  if (e === 'attente') { if (!attenteDepuis) attenteDepuis = maintenant; } else attenteDepuis = 0;
  const bloquant = (e === 'attente' && maintenant - attenteDepuis < 120000) || (e === 'horsligne' && !horsLigneAccepte);
  if (e === 'horsligne' && bloquant) phase = 'connexion';
  const texte = phase === 'recuperation' ? `Récupération de ${n} fichier${n > 1 ? 's' : ''}…` : (TEXTES[phase] || '');
  const nouveau = { etat: e, detail, phase, texte, bloquant };
  const change = ['etat', 'detail', 'phase', 'texte', 'bloquant'].some(k => nouveau[k] !== etat[k]);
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
  const relies = autres.filter(id => { const x = (liens.connections || {})[id]; return x && x.connected && (!x.startedAt || maintenant - Date.parse(x.startedAt) > 5000); });
  if (!relies.length) return poser('horsligne', 'aucun appareil relié (NAS éteint ou hors de chez toi ?)');
  if (repriseDepuis){
    // une connexion ouverte après le réveil, depuis plus de 8 s (le temps d'échanger les listes de fichiers) ;
    // si l'ancienne connexion a vraiment survécu à la veille, on l'accepte au bout de 25 s
    const neuve = relies.some(id => { const t = Date.parse((liens.connections[id] || {}).startedAt || 0); return t > repriseDepuis && maintenant - t > 8000; });
    if (!neuve && maintenant - repriseDepuis < 25000) return poser('attente', 'reprise après la veille', 'reprise');
  }
  const n = +db.needTotalItems || 0;
  if (n > 0) return poser('attente', `${n} fichier${n > 1 ? 's' : ''} à recevoir`, 'recuperation', n);
  if (/^sync/.test(db.state || '')) return poser('attente', 'synchronisation en cours', 'synchro');
  repriseDepuis = 0;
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

module.exports = { setFetch, lireConfig, verifier, attendre, lireEtat, surChangement, apresVeille };
