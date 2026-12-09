// Fusion des données de la semaine (Cadence.json) entre plusieurs ordinateurs synchronisés.
//
// fusion3(ancetre, local, disque) : fusion « à trois » comme git. Pour chaque valeur, on garde
//   celle qui a changé depuis l'ancêtre ; si les deux ont changé, la version locale gagne.
//   Les listes d'objets identifiés (id, name, nom) sont fusionnées élément par élément.
// union(courant, autre) : fusion sans ancêtre, pour une copie en conflit de Syncthing.
//   Rien n'est perdu : on ajoute ce qui manque ; en cas de différence, la version courante gagne.
//   (Un élément supprimé d'un côté peut donc réapparaître.)
// Cas particulier : semaine.xp.total est un compteur, recalculé à partir des deux côtés.

const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x)) ? Object.keys(x).sort().reduce((o, c) => (o[c] = x[c], o), {}) : x);
const egal = (a, b) => canon(a) === canon(b);
const estObjet = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const CLES = ['id', 'name', 'nom'];
// Clé commune à tous les éléments de toutes les listes données (sinon null : liste traitée d'un bloc)
function cleDe(...listes) {
  const l = listes.filter(Array.isArray), tous = l.flat();
  if (!tous.length || !tous.every(estObjet)) return null;
  return CLES.find(c => tous.every(x => x[c] != null && x[c] !== '')) || null;
}
const parCle = (l, c) => new Map((l || []).map(x => [String(x[c]), x]));

function fusion3(base, a, b, chemin = '') {
  if (egal(a, b)) return a;
  if (egal(a, base)) return b;
  if (egal(b, base)) return a;
  if (estObjet(a) && estObjet(b)) {
    const o = {}, bs = estObjet(base) ? base : {};
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const v = fusion3(bs[k], a[k], b[k], chemin + '.' + k);
      if (v !== undefined) o[k] = v;
    }
    if (chemin === '.semaine.xp' && typeof a.total === 'number' && typeof b.total === 'number') {
      const t0 = estObjet(base) && typeof base.total === 'number' ? base.total : 0;
      o.total = Math.max(0, a.total + b.total - t0);
    }
    return o;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    const c = cleDe(a, b, Array.isArray(base) ? base : []);
    if (c) {
      const ma = parCle(a, c), mb = parCle(b, c), m0 = parCle(Array.isArray(base) ? base : [], c), out = [];
      const ordre = [...ma.keys(), ...[...mb.keys()].filter(k => !ma.has(k))];
      for (const k of ordre) { const v = fusion3(m0.get(k), ma.get(k), mb.get(k), chemin + '[]'); if (v !== undefined) out.push(v); }
      return out;
    }
  }
  return a;   // les deux ont changé différemment : la version locale gagne
}

function union(a, b, chemin = '') {
  if (a === undefined) return b;
  if (b === undefined || egal(a, b)) return a;
  if (estObjet(a) && estObjet(b)) {
    const o = { ...a };
    for (const k of Object.keys(b)) o[k] = union(a[k], b[k], chemin + '.' + k);
    if (chemin === '.semaine.xp' && estObjet(a.gains) && estObjet(b.gains) && typeof a.total === 'number') {
      o.total = a.total + Object.keys(b.gains).filter(k => !(k in a.gains)).reduce((s, k) => s + (+b.gains[k] || 0), 0);
    }
    return o;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    const c = cleDe(a, b);
    if (c) {
      const ma = parCle(a, c), out = a.map(x => { const y = b.find(z => String(z[c]) === String(x[c])); return y ? union(x, y, chemin + '[]') : x; });
      for (const y of b) if (!ma.has(String(y[c]))) out.push(y);
      return out;
    }
  }
  return a;
}

// Nom d'une copie en conflit Syncthing d'un fichier donné : « Cadence.sync-conflict-20261209-192104-EP2HEQB.json »
const estConflitDe = (fichier, nom) => {
  const p = fichier.lastIndexOf('.'), base = p > 0 ? fichier.slice(0, p) : fichier, ext = p > 0 ? fichier.slice(p) : '';
  const e = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${e(base)}\\.sync-conflict-\\d{8}-\\d{6}-[A-Z0-9]+${e(ext)}$`).test(nom);
};

module.exports = { fusion3, union, egal, estConflitDe };
