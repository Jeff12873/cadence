// Données de Cadence partagées entre plusieurs ordinateurs, SANS conflit possible.
//
// Règle unique : un fichier n'a qu'un seul auteur. Chaque ordinateur écrit seulement le sien
// (« Cadence.<id>.json », à côté de l'ancien Cadence.json) et lit ceux de tous les autres.
// Syncthing ne crée une copie en conflit que si deux appareils modifient le même fichier : cela n'arrive plus.
//
// Un fichier contient des entrées { clé: [date, valeur] } : un bloc, un ami, un réglage… (valeur null = supprimé).
// À la lecture, pour chaque clé, l'entrée la plus récente gagne. À l'écriture, seules les clés réellement
// changées par l'utilisateur depuis sa dernière lecture sont datées : un Cadence resté ouvert n'écrase donc rien.
//
// L'ancien Cadence.json (versions ≤ 1.0.65) est lu comme point de départ (date 0) et n'est plus jamais écrit.
// Ce qui ne concerne que l'affichage (zoom, semaine affichée, filtres…) reste sur l'ordinateur.

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');

const LOCAL = ['semaineAffichee', 'zoom', 'sansWE', 'retro', 'choixRdv', 'entourageAlerte', 'entourageSaut', 'reports', 'agendaFournisseur'];
const OUBLIE = ['events', 'rows', 'rowsV3', 'v'];   // recalculé, ou ancien format
const PAR_CLE = ['liensRdv', 'rdvMasques', 'rdvConcerne', 'rdvSupprimes', 'gBlocs'];   // une entrée par élément

const estObjet = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const canon = (v) => JSON.stringify(v, (k, x) => estObjet(x) ? Object.keys(x).sort().reduce((o, c) => (o[c] = x[c], o), {}) : x);

// {semaine, plan} → Map clé → valeur
function decomposer(d) {
  d = d ? JSON.parse(JSON.stringify(d)) : d;   // copie : l'état comparé plus tard ne doit pas bouger entre-temps
  const m = new Map(), s = (d && d.semaine) || {}, mettre = (k, v) => { if (v !== undefined && v !== null) m.set(k, v); };
  for (const [k, v] of Object.entries(s)) {
    if (LOCAL.includes(k) || OUBLIE.includes(k)) continue;
    if (k === 'semaines' && estObjet(v)) {
      for (const [lundi, sem] of Object.entries(v)) {
        mettre(`semaines|${lundi}`, { ...(sem.modele ? { modele: sem.modele } : {}), ...(sem.events ? { retouchee: true } : {}) });
        for (const e of sem.events || []) mettre(`blocs|${lundi}|${e.id}`, e);
      }
    } else if (k === 'entourage' && Array.isArray(v)) v.forEach(p => mettre(`entourage|${p.nom}`, p));
    else if (k === 'xp' && estObjet(v)) {   // total = socle + gains : deux gains simultanés s'additionnent
      const gains = v.gains || {}; let somme = 0;
      for (const [c, pts] of Object.entries(gains)) { somme += +pts || 0; mettre(`xp|${c}`, pts); }
      mettre('xpSocle', (+v.total || 0) - somme);
    } else if (PAR_CLE.includes(k) && estObjet(v)) { for (const [c, x] of Object.entries(v)) mettre(`${k}|${c}`, x); }
    else mettre(k, v);
  }
  for (const [c, x] of Object.entries((d && d.plan) || {})) if (!Array.isArray(x) || x.length) mettre(`plan|${c}`, x);
  return m;
}

// Map clé → valeur, et préférences de cet ordinateur → {semaine, plan, masquer}
function recomposer(m, local) {
  const s = { ...((local && local.semaine) || {}), v: 4 }, plan = {}, semaines = {}, blocs = {}, entourage = [], gains = {}; let socle = 0;
  for (const [cle, brut] of m) {
    const v = JSON.parse(JSON.stringify(brut)), i = cle.indexOf('|'), type = i < 0 ? '' : cle.slice(0, i), reste = cle.slice(i + 1);
    if (type === 'semaines') semaines[reste] = v;
    else if (type === 'blocs') { const l = reste.slice(0, 10); (blocs[l] = blocs[l] || []).push(v); }
    else if (type === 'entourage') entourage.push(v);
    else if (type === 'xp') gains[reste] = v;
    else if (type === 'plan') plan[reste] = v;
    else if (type) (s[type] = s[type] || {})[reste] = v;
    else if (cle === 'xpSocle') socle = v;
    else s[cle] = v;
  }
  for (const [l, sem] of Object.entries(semaines)) {
    const { retouchee, ...x } = sem;
    if (retouchee) x.events = (blocs[l] || []).sort((a, b) => a.d - b.d || a.start - b.start || (a.id < b.id ? -1 : 1));
    if (Object.keys(x).length) semaines[l] = x; else delete semaines[l];
  }
  s.semaines = semaines;
  if (entourage.length) s.entourage = entourage.sort((a, b) => a.nom.localeCompare(b.nom, 'fr'));
  s.xp = { total: Math.max(0, Object.values(gains).reduce((t, p) => t + (+p || 0), 0) + socle), gains };
  const mod = s.modeles || [], sem = semaines[s.semaineAffichee] || {}, parId = (id) => mod.find(x => x.id === id);
  s.events = JSON.parse(JSON.stringify(sem.events || (parId(sem.modele) || parId(s.modeleDefaut) || mod[0] || {}).events || []));
  return { format: 'cadence/2', semaine: s, plan, masquer: (local && local.masquer) || {} };
}

const lireJson = async (f) => { try { return JSON.parse(await fsp.readFile(f, 'utf8')); } catch { return undefined; } };
// Pour une même clé : la plus récente gagne ; à date égale, le contenu départage (même résultat sur tous les ordinateurs)
const plusRecent = (a, b) => !a || b[0] > a[0] || (b[0] === a[0] && canon(b[1]) > canon(a[1]));

class Donnees {
  // ancien : chemin de Cadence.json ; dossierLocal : dossier de l'appli sur cet ordinateur
  constructor(ancien, dossierLocal, ecrireAtomique) {
    Object.assign(this, { ancien, dossierLocal, ecrireAtomique, bases: new Map(), jeton: 0, file: Promise.resolve(), actifs: {}, vuMax: 0 });
    this.id = this.lireId();
    this.sien = this.fichierDe(this.id);
    // copie locale du sien : s'il disparaît du coffre ou revient en arrière, rien n'est perdu
    this.copie = path.join(dossierLocal, `copie-${crypto.createHash('sha1').update(ancien).digest('hex').slice(0, 8)}.json`);
    this.prefs = path.join(dossierLocal, 'affichage.json');
  }
  lireId() {
    const f = path.join(this.dossierLocal, 'identifiant');
    try { const x = fs.readFileSync(f, 'utf8').trim(); if (/^[a-f0-9]{6}$/.test(x)) return x; } catch { /* premier lancement */ }
    const id = crypto.randomBytes(3).toString('hex');
    fs.mkdirSync(this.dossierLocal, { recursive: true }); fs.writeFileSync(f, id); return id;
  }
  fichierDe(id) { return this.ancien.replace(/\.json$/, `.${id}.json`); }
  idDe(nom) { const b = path.basename(this.ancien, '.json'), m = nom.match(/^(.*)\.([a-f0-9]{6})\.json$/); return m && m[1] === b ? m[2] : null; }
  // Changement venu d'ailleurs ? (nom de fichier vu par la surveillance du dossier)
  concerne(nom) { const id = this.idDe(nom || ''); return nom === path.basename(this.ancien) || (!!id && id !== this.id); }
  enFile(fn) { const p = this.file.then(fn); this.file = p.catch(() => {}); return p; }   // une opération à la fois

  async tout() {
    let noms = []; try { noms = await fsp.readdir(path.dirname(this.ancien)); } catch { /* dossier absent */ }
    const sien = { entrees: {}, actif: 0 }, autres = {}; let existe = false;
    this.actifs = {};
    for (const src of [await lireJson(this.sien), await lireJson(this.copie)]) {
      if (!src || !estObjet(src.entrees)) continue; existe = true;
      sien.actif = Math.max(sien.actif, +src.actif || 0);
      for (const [k, e] of Object.entries(src.entrees)) if (plusRecent(sien.entrees[k], e)) sien.entrees[k] = e;
    }
    for (const nom of noms.sort()) {
      const id = this.idDe(nom); if (!id || id === this.id) continue;
      const d = await lireJson(path.join(path.dirname(this.ancien), nom)); if (!d || !estObjet(d.entrees)) continue;
      existe = true; this.actifs[id] = +d.actif || 0;
      for (const [k, e] of Object.entries(d.entrees)) if (plusRecent(autres[k], e)) autres[k] = e;
    }
    const vieux = await lireJson(this.ancien);
    if (vieux && vieux.semaine) { existe = true; for (const [k, v] of decomposer(vieux)) if (!autres[k]) autres[k] = [0, v]; }
    const m = {}; for (const x of [autres, sien.entrees]) for (const [k, e] of Object.entries(x)) if (plusRecent(m[k], e)) m[k] = e;
    this.vuMax = Object.values(m).reduce((t, e) => Math.max(t, e[0]), 0);
    return { existe, sien, autres, fusion: m, vieux };
  }

  lire() {
    return this.enFile(async () => {
      const t = await this.tout(); if (!t.existe) return null;
      let local = await lireJson(this.prefs);
      if (!local) {   // première fois : l'affichage part de l'ancien fichier commun
        const s = (t.vieux && t.vieux.semaine) || {}; local = { semaine: {}, masquer: (t.vieux && t.vieux.masquer) || {} };
        for (const k of LOCAL) if (s[k] !== undefined) local.semaine[k] = s[k];
      }
      const d = recomposer(new Map(Object.entries(t.fusion).filter(([, e]) => e[1] !== null).map(([k, e]) => [k, e[1]])), local);
      d.jeton = ++this.jeton; this.bases.set(d.jeton, decomposer(d));
      for (const j of this.bases.keys()) if (j < this.jeton - 5) this.bases.delete(j);
      return d;
    });
  }
  // d.jeton : la lecture dont vient cet état. Seul ce qui a changé depuis est écrit. initial : valeurs par défaut, jamais prioritaires.
  ecrire(d, initial = false) {
    return this.enFile(async () => {
      const nouv = decomposer(d), base = this.bases.get(d.jeton) || new Map();
      const cles = [...new Set([...nouv.keys(), ...base.keys()])].filter(k => canon(nouv.get(k)) !== canon(base.get(k)));
      const local = { semaine: {}, masquer: d.masquer || {} }; for (const k of LOCAL) if (d.semaine && d.semaine[k] !== undefined) local.semaine[k] = d.semaine[k];
      if (canon(await lireJson(this.prefs)) !== canon(local)) await this.ecrireAtomique(this.prefs, JSON.stringify(local));
      if (!cles.length) return false;
      const t = await this.tout(), date = initial ? 1 : Math.max(Date.now(), this.vuMax + 1);
      for (const k of cles) t.sien.entrees[k] = [date, nouv.has(k) ? nouv.get(k) : null];
      if (!initial) t.sien.actif = Math.max(date, ...Object.values(this.actifs).map(x => x + 1));
      await this.enregistrer(t);
      if (this.bases.has(d.jeton)) this.bases.set(d.jeton, nouv);
      return true;
    });
  }
  async enregistrer(t) {
    const limite = Date.now() - 90 * 86400000;
    for (const [k, e] of Object.entries(t.sien.entrees)) {
      const a = t.autres[k];
      if (a && a[0] > e[0]) delete t.sien.entrees[k];                          // remplacée par plus récent ailleurs
      else if (e[1] === null && !a && e[0] < limite) delete t.sien.entrees[k];  // vieille suppression, plus rien à cacher
    }
    const texte = JSON.stringify({ format: 'cadence/2', actif: t.sien.actif, entrees: t.sien.entrees }, null, 1) + '\n';
    await this.ecrireAtomique(this.copie, texte);
    await fsp.mkdir(path.dirname(this.sien), { recursive: true });
    await this.ecrireAtomique(this.sien, texte);
  }
  // « Avoir la main » : l'ordinateur utilisé en dernier est le seul à tenir la note du programme du jour.
  aLaMain() { return this.enFile(async () => { const t = await this.tout(); return Object.values(this.actifs).every(x => t.sien.actif > x); }); }
  prendreMain() {
    return this.enFile(async () => {
      const t = await this.tout(); if (t.sien.actif && Object.values(this.actifs).every(x => t.sien.actif > x)) return false;
      t.sien.actif = Math.max(Date.now(), ...Object.values(this.actifs).map(x => x + 1)); await this.enregistrer(t); return true;
    });
  }
}

module.exports = { Donnees, decomposer, recomposer, canon };
