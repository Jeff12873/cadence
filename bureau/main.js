// Cadence — application de bureau (Electron).
// Une fenêtre qui affiche index.html, plus un pont vers le coffre Obsidian choisi par l'utilisateur :
// lecture des tâches TaskNotes, suivi en direct, et quelques écritures précises
// (cocher une ligne de checklist, fixer le jour planifié, créer une tâche, enregistrer la semaine type).
//
// Rien de personnel n'est stocké dans l'application : le chemin du coffre vit dans le dossier
// de configuration de l'utilisateur, la semaine type dans un fichier du coffre.

const { app, BrowserWindow, protocol, net, ipcMain, dialog, shell, clipboard, safeStorage, session, powerMonitor } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { pathToFileURL } = require('node:url');
const caldav = require('./caldav');
const fusion = require('./fusion');
const syncthing = require('./syncthing');
syncthing.setFetch((...a) => net.fetch(...a));
// Toute écriture dans le coffre attend d'abord que Syncthing soit à jour (voir syncthing.js) :
// on n'écrit jamais sur une version périmée, ce qui évite les copies « sync-conflict ».
const ECRITURES = new Set(['regler-donnees', 'ecrire-donnees', 'cocher', 'planifier', 'fixer-echeance', 'fixer-duree', 'planifier-recurrente',
  'remplacer-ligne', 'modifier-tache', 'ajouter-bloquant', 'ajouter-parent', 'terminer', 'valider-occurrence', 'annuler-occurrence', 'rouvrir',
  'creer-tache', 'ecrire-section', 'lier-note', 'ecrire-note', 'renommer-note', 'supprimer-tache', 'renommer-tache', 'google-retirer']);
{
  const enregistrer = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (canal, fn) => enregistrer(canal, ECRITURES.has(canal) ? async (...a) => { await syncthing.attendre(config.coffre); return fn(...a); } : fn);
}
caldav.setFetch((...a) => net.fetch(...a));

const RACINE = path.join(__dirname, '..');
const FICHIER_CONFIG = () => path.join(app.getPath('userData'), 'config.json');

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
  { scheme: 'coffre', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

// --- Configuration (chemin du coffre, fichier de données) ---------------------

let config = { coffre: null, donnees: 'Cadence.json' };

function chargerConfig() {
  try { config = { ...config, ...JSON.parse(fs.readFileSync(FICHIER_CONFIG(), 'utf8')) }; } catch { /* premier lancement */ }
}
async function enregistrerConfig() {
  await fsp.mkdir(path.dirname(FICHIER_CONFIG()), { recursive: true });
  await ecrireAtomique(FICHIER_CONFIG(), JSON.stringify(config, null, 2));
}

// Réglages du plugin TaskNotes du coffre : dossier des tâches, identification, champs, priorités.
function reglagesTaskNotes() {
  const defaut = {
    dossier: 'TaskNotes/Tasks', methode: 'tag', tag: 'task', propriete: '', valeur: '',
    statutParDefaut: 'open', prioriteParDefaut: 'normal', priorites: [], statuts: [], champs: {},
  };
  if (!config.coffre) return defaut;
  try {
    const d = JSON.parse(fs.readFileSync(path.join(config.coffre, '.obsidian/plugins/tasknotes/data.json'), 'utf8'));
    return {
      dossier: d.tasksFolder || defaut.dossier,
      methode: d.taskIdentificationMethod || 'tag',
      tag: d.taskTag || 'task',
      propriete: d.taskPropertyName || '',
      valeur: d.taskPropertyValue || '',
      statutParDefaut: d.defaultTaskStatus || 'open',
      prioriteParDefaut: d.defaultTaskPriority || 'normal',
      priorites: (d.customPriorities || []).map(p => ({ valeur: p.value, libelle: p.label || p.value, couleur: p.color })),
      statuts: (d.customStatuses || []).map(s => ({ valeur: s.value, libelle: s.label || s.value, termine: !!s.isCompleted })),
      champs: d.fieldMapping || {},
    };
  } catch {
    return defaut;
  }
}
const champ = (tn, nom) => (tn.champs && tn.champs[nom]) || nom;

// --- Chemins autorisés --------------------------------------------------------

function dossierTaches() {
  if (!config.coffre) throw new Error('Aucun coffre Obsidian choisi.');
  return path.join(config.coffre, reglagesTaskNotes().dossier);
}
function fichierTache(nom) {
  if (typeof nom !== 'string' || !nom || /[\\/]/.test(nom) || nom.startsWith('.')) throw new Error('Nom de tâche invalide.');
  return path.join(dossierTaches(), nom.endsWith('.md') ? nom : nom + '.md');
}
// Le choix du fichier de la semaine est partagé par tous les ordinateurs : il est noté dans le coffre
// (.obsidian/cadence.json), et prime sur le réglage local.
const fichierPartage = () => path.join(config.coffre, '.obsidian', 'cadence.json');
function donneesPartagees() {
  if (!config.coffre) return null;
  try { const d = JSON.parse(fs.readFileSync(fichierPartage(), 'utf8')).donnees; return typeof d === 'string' && d.endsWith('.json') && !d.includes('..') ? d : null; } catch { return null; }
}
function noterDonneesPartagees(relatif) {
  if (!config.coffre || !fs.existsSync(path.join(config.coffre, '.obsidian'))) return;
  try { fs.writeFileSync(fichierPartage(), JSON.stringify({ donnees: relatif }, null, 2) + '\n'); } catch { /* coffre en lecture seule */ }
}
const donneesEffectives = () => donneesPartagees() || config.donnees || 'Cadence.json';
function fichierDonnees() {
  if (!config.coffre) throw new Error('Aucun coffre Obsidian choisi.');
  const f = path.normalize(path.join(config.coffre, donneesEffectives()));
  if (!f.startsWith(path.normalize(config.coffre) + path.sep) || !f.endsWith('.json')) throw new Error('Fichier de données invalide.');
  return f;
}

// Écriture « atomique » : fichier temporaire puis renommage, pour ne jamais laisser
// un fichier à moitié écrit dans un dossier synchronisé (Syncthing, Nextcloud…).
async function ecrireAtomique(chemin, contenu) {
  const temporaire = path.join(path.dirname(chemin), `.${path.basename(chemin)}.cadence-tmp`);
  await fsp.writeFile(temporaire, contenu);
  await fsp.rename(temporaire, chemin);
}

// --- Frontmatter YAML : modifications ligne à ligne, sans réécrire le reste ----

const RE_FM = /^---\r?\n([\s\S]*?)\r?\n---/;

function changerCle(texte, cle, valeur) {
  const m = texte.match(RE_FM);
  if (!m) throw new Error('Tâche sans frontmatter.');
  const lignes = m[1].split(/\r?\n/);
  const i = lignes.findIndex(l => l.startsWith(cle + ':'));
  if (i >= 0) {
    let j = i + 1;
    while (j < lignes.length && /^\s+\S/.test(lignes[j])) j++;   // valeurs en liste ou indentées
    lignes.splice(i, j - i, ...(valeur == null ? [] : [`${cle}: ${valeur}`]));
  } else if (valeur != null) {
    lignes.push(`${cle}: ${valeur}`);
  }
  return texte.replace(m[0], '---\n' + lignes.join('\n') + '\n---');
}

// Rappels TaskNotes : on garde ceux qui ne dépendent pas de la date prévue, et on (re)met « 30 min avant » si elle a une heure
const RAPPEL_AVANT = '-PT30M';
function regleRappel(texte, tn, valeur) {
  const m = texte.match(RE_FM); if (!m) return texte;
  const cle = champ(tn, 'reminders'), lignes = m[1].split(/\r?\n/);
  const i = lignes.findIndex(l => l.startsWith(cle + ':'));
  const items = [];
  if (i >= 0) {
    let j = i + 1, cur = null;
    while (j < lignes.length && /^\s+\S/.test(lignes[j])) {
      if (/^\s+-\s/.test(lignes[j])) { cur = [lignes[j]]; items.push(cur); } else if (cur) cur.push(lignes[j]);
      j++;
    }
    lignes.splice(i, j - i);
  }
  const autres = items.filter(it => !it.some(l => /relatedTo:\s*scheduled/.test(l)));
  if (valeur && /T\d{2}:\d{2}$/.test(valeur)) {
    autres.push([`  - id: rem_${Date.now()}`, '    type: relative', '    relatedTo: scheduled', `    offset: ${RAPPEL_AVANT}`, '    description: Cadence']);
  }
  if (autres.length) lignes.push(`${cle}:`, ...autres.flat());
  return texte.replace(m[0], '---\n' + lignes.join('\n') + '\n---');
}

function maintenant() {
  const d = new Date(), z = -d.getTimezoneOffset(), s = z >= 0 ? '+' : '-', p = n => String(Math.abs(n)).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.000${s}${p(Math.trunc(z / 60))}:${p(z % 60)}`;
}
const yamlTexte = (v) => /^[\w\- .àâäéèêëîïôöùûüç'/]+$/i.test(v) && !/^\d/.test(v) ? v : JSON.stringify(v);

async function lireVerifie(nom, mtimeAttendu) {
  const chemin = fichierTache(nom);
  const info = await fsp.stat(chemin);
  if (mtimeAttendu && Math.abs(info.mtimeMs - mtimeAttendu) > 1) {
    const e = new Error('La tâche a été modifiée ailleurs entre-temps : la liste est rechargée, réessaie.');
    e.modifie = true; throw e;
  }
  return { chemin, texte: await fsp.readFile(chemin, 'utf8') };
}

// --- IPC ----------------------------------------------------------------------

ipcMain.handle('config', () => {
  const tn = reglagesTaskNotes();
  return {
    coffre: config.coffre, nomCoffre: config.coffre ? path.basename(config.coffre) : null,
    donnees: donneesEffectives(), tasknotes: tn,
  };
});

ipcMain.handle('choisir-coffre', async (evenement) => {
  const fenetre = BrowserWindow.fromWebContents(evenement.sender);
  const { canceled, filePaths } = await dialog.showOpenDialog(fenetre, {
    title: 'Choisir le dossier du coffre Obsidian', properties: ['openDirectory'],
    defaultPath: config.coffre || app.getPath('home'),
  });
  if (canceled || !filePaths[0]) return null;
  if (!fs.existsSync(path.join(filePaths[0], '.obsidian'))) {
    throw new Error("Ce dossier n'est pas un coffre Obsidian (pas de dossier .obsidian).");
  }
  config.coffre = filePaths[0];
  await enregistrerConfig();
  surveiller();
  return config.coffre;
});

ipcMain.handle('regler-donnees', async (evenement, relatif) => {
  if (typeof relatif !== 'string' || !relatif.endsWith('.json') || relatif.includes('..')) throw new Error('Chemin invalide (un fichier .json dans le coffre).');
  config.donnees = relatif.replace(/^\/+/, '');
  noterDonneesPartagees(config.donnees);
  await enregistrerConfig();
  surveiller();
  return config.donnees;
});

// Plusieurs ordinateurs partagent Cadence.json (Syncthing, Nextcloud…). Chaque ordinateur retient
// localement la dernière version qu'il a lue ou écrite (l'« ancêtre ») : avant d'enregistrer, si le
// fichier a changé entre-temps (arrivé d'un autre ordinateur), on fusionne au lieu d'écraser.
const FICHIER_ANCETRE = () => path.join(app.getPath('userData'), 'ancetre-donnees.json');
let ancetre;   // {fichier, donnees}
function lireAncetre(f) {
  if (ancetre === undefined) { try { ancetre = JSON.parse(fs.readFileSync(FICHIER_ANCETRE(), 'utf8')); } catch { ancetre = null; } }
  return ancetre && ancetre.fichier === f ? ancetre.donnees : undefined;
}
async function noterAncetre(f, donnees) {
  ancetre = { fichier: f, donnees };
  try { await ecrireAtomique(FICHIER_ANCETRE(), JSON.stringify(ancetre)); } catch { /* sans gravité */ }
}
const lireJson = async (f) => { try { return JSON.parse(await fsp.readFile(f, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return undefined; throw e; } };

ipcMain.handle('lire-donnees', async () => {
  if (!config.coffre) return null;
  const f = fichierDonnees(), d = await lireJson(f);
  if (d === undefined) return null;
  await noterAncetre(f, d);
  return d;
});

ipcMain.handle('ecrire-donnees', async (evenement, donnees) => {
  const f = fichierDonnees();
  await fsp.mkdir(path.dirname(f), { recursive: true });
  let disque; try { disque = await lireJson(f); } catch { disque = undefined; }   // illisible : on réécrit
  const base = lireAncetre(f);
  let resultat = donnees;
  if (disque !== undefined && base !== undefined && !fusion.egal(disque, base)) resultat = fusion.fusion3(base, donnees, disque);
  if (disque !== undefined && fusion.egal(resultat, disque)) { await noterAncetre(f, disque); return; }   // rien de neuf : on n'écrit pas
  dernierEcritDonnees = Date.now();
  await ecrireAtomique(f, JSON.stringify(resultat, null, 2) + '\n');
  // Fusion faite : l'interface recharge. D'ici là, l'ancêtre reste sa version à elle, pour qu'un
  // enregistrement qui partirait avant le rechargement fusionne encore au lieu d'effacer.
  const fusionne = !fusion.egal(resultat, donnees);
  await noterAncetre(f, fusionne ? donnees : resultat);
  if (fusionne) prevenir('donnees-changees');
});

// Copies en conflit de Syncthing (« Cadence.sync-conflict-…json ») : proposées à la fusion. Rien n'est perdu :
// ce qui manque est ajouté, l'ancienne version et les copies sont rangées dans le dossier local « sauvegardes ».
let conflitsRefuses = false, cheminProgramme = null, enFusion = false;
const DOSSIER_SAUVEGARDES = () => path.join(app.getPath('userData'), 'sauvegardes');
async function ranger(fichier) {
  await fsp.mkdir(DOSSIER_SAUVEGARDES(), { recursive: true });
  const dest = path.join(DOSSIER_SAUVEGARDES(), path.basename(fichier));
  await fsp.copyFile(fichier, dest); await fsp.unlink(fichier);
}
const horsSection = (t) => { const i = t.indexOf(DEBUT), j = t.indexOf(FIN); return (i >= 0 && j > i ? t.slice(0, i) + t.slice(j + FIN.length) : t).trim(); };
async function chercherConflits() {
  if (!config.coffre) return { donnees: [], programme: [] };
  const f = fichierDonnees(), lister = async (fich) => { try { return (await fsp.readdir(path.dirname(fich))).filter(n => fusion.estConflitDe(path.basename(fich), n)).sort().map(n => path.join(path.dirname(fich), n)); } catch { return []; } };
  const donnees = await lister(f);
  let programme = [];
  if (cheminProgramme) {   // copies de la note du programme du jour : rangées si elles ne diffèrent que par la partie écrite par Cadence
    let actuel = ''; try { actuel = await fsp.readFile(cheminProgramme, 'utf8'); } catch { /* absente */ }
    for (const c of await lister(cheminProgramme)) { try { if (horsSection(await fsp.readFile(c, 'utf8')) === horsSection(actuel)) programme.push(c); } catch { /* illisible */ } }
  }
  return { donnees, programme };
}
async function absorberConflits() {
  if (conflitsRefuses || enFusion || !config.coffre) return;
  enFusion = true;
  try {
    await syncthing.attendre(config.coffre);
    const tout = await chercherConflits(), programme = tout.programme;
    // Seules les copies récentes sont fusionnées ; les plus anciennes ramèneraient des blocs périmés : elles sont seulement rangées.
    const dateCopie = (c) => { const m = path.basename(c).match(/sync-conflict-(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)-/); return m ? new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : 0; };
    const limite = Date.now() - 3 * 86400000;
    const donnees = tout.donnees.filter(c => dateCopie(c) >= limite), vieilles = tout.donnees.filter(c => dateCopie(c) < limite);
    if (!tout.donnees.length && !programme.length) return;
    const fenetre = BrowserWindow.getAllWindows()[0];
    if (tout.donnees.length) {
      const r = await dialog.showMessageBox(fenetre, {
        type: 'question', buttons: [donnees.length ? 'Fusionner' : 'Ranger les copies', 'Plus tard'], defaultId: 0, cancelId: 1, title: 'Versions en conflit',
        message: `${tout.donnees.length} version${tout.donnees.length > 1 ? 's' : ''} en conflit de ta semaine ${tout.donnees.length > 1 ? 'ont été trouvées' : 'a été trouvée'}.`,
        detail: `La synchronisation en crée quand deux ordinateurs enregistrent avant d'avoir reçu la version de l'autre.\n\n${donnees.length ? `Fusionner ajoute à ta semaine ce qui manque dans ${donnees.length > 1 ? `les ${donnees.length} copies récentes` : 'la copie récente'} (blocs, XP, reports…). Rien n'est perdu ; un élément supprimé d'un seul côté peut réapparaître.` : ''}${vieilles.length ? `${donnees.length ? '\n' : ''}${vieilles.length > 1 ? `Les ${vieilles.length} copies de plus de 3 jours sont` : 'La copie de plus de 3 jours est'} seulement rangée${vieilles.length > 1 ? 's' : ''}, sans fusion.` : ''}\n\nL'ancienne version et les copies sont rangées dans le dossier « sauvegardes » de Cadence sur cet ordinateur.`,
      });
      if (r.response !== 0) { conflitsRefuses = true; return; }
      const f = fichierDonnees();
      let courant = await lireJson(f);
      await fsp.mkdir(DOSSIER_SAUVEGARDES(), { recursive: true });
      if (courant !== undefined) await fsp.copyFile(f, path.join(DOSSIER_SAUVEGARDES(), `${path.basename(f, '.json')}.avant-fusion-${Date.now()}.json`));
      for (const c of donnees) { try { const autre = JSON.parse(await fsp.readFile(c, 'utf8')); courant = courant === undefined ? autre : fusion.union(courant, autre); } catch { /* copie illisible : rangée telle quelle */ } }
      if (donnees.length && courant !== undefined) {
        dernierEcritDonnees = Date.now();
        await ecrireAtomique(f, JSON.stringify(courant, null, 2) + '\n');
        await noterAncetre(f, courant);
      }
      for (const c of tout.donnees) await ranger(c);
      prevenir('donnees-changees');
      if (fenetre) fenetre.webContents.send('conflits-fusionnes', donnees.length, vieilles.length);
    }
    for (const c of programme) await ranger(c);
  } catch (e) { console.warn('fusion des conflits', e); }
  finally { enFusion = false; }
}

ipcMain.handle('lire-taches', async () => {
  if (!config.coffre) return [];
  const dossier = dossierTaches();
  let noms = [];
  try { noms = await fsp.readdir(dossier); } catch { return []; }
  const fichiers = [];
  for (const nom of noms) {
    if (!nom.endsWith('.md') || nom.includes('sync-conflict') || nom.startsWith('.')) continue;
    try {
      const chemin = path.join(dossier, nom);
      const [texte, info] = await Promise.all([fsp.readFile(chemin, 'utf8'), fsp.stat(chemin)]);
      fichiers.push({ name: nom, text: texte, mtime: info.mtimeMs });
    } catch { /* fichier en cours de synchronisation : il reviendra au prochain changement */ }
  }
  return fichiers;
});

// Cocher / décocher la n-ième case « - [ ] » du corps de la tâche
ipcMain.handle('cocher', async (evenement, nom, index, fait, mtime) => {
  const { chemin, texte } = await lireVerifie(nom, mtime);
  const m = texte.match(RE_FM);
  const debut = m ? m[0].length : 0;
  const lignes = texte.slice(debut).split('\n');
  let n = -1;
  for (let i = 0; i < lignes.length; i++) {
    if (/^\s*- \[( |x|X)\]/.test(lignes[i]) && ++n === index) {
      lignes[i] = lignes[i].replace(/- \[( |x|X)\]/, fait ? '- [x]' : '- [ ]');
      let nouveau = texte.slice(0, debut) + lignes.join('\n');
      nouveau = changerCle(nouveau, champ(reglagesTaskNotes(), 'dateModified'), maintenant());
      await ecrireAtomique(chemin, nouveau);
      return true;
    }
  }
  throw new Error('Ligne de checklist introuvable : la liste est rechargée.');
});

// Fixer (ou retirer) le jour planifié : AAAA-MM-JJ ou AAAA-MM-JJTHH:MM
ipcMain.handle('planifier', async (evenement, nom, valeur, mtime) => {
  if (valeur != null && !/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/.test(valeur)) throw new Error('Date invalide.');
  const tn = reglagesTaskNotes();
  const { chemin, texte } = await lireVerifie(nom, mtime);
  let nouveau = changerCle(texte, champ(tn, 'scheduled'), valeur);
  nouveau = regleRappel(nouveau, tn, valeur);
  nouveau = changerCle(nouveau, champ(tn, 'dateModified'), maintenant());
  await ecrireAtomique(chemin, nouveau);
  return true;
});

// Échéance (due) d'une tâche, glissée sur l'agenda
ipcMain.handle('fixer-echeance', async (evenement, nom, valeur, mtime) => {
  if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/.test(valeur || '')) throw new Error('Date invalide.');
  const tn = reglagesTaskNotes();
  const { chemin, texte } = await lireVerifie(nom, mtime);
  let nouveau = changerCle(texte, champ(tn, 'due'), valeur);
  nouveau = changerCle(nouveau, champ(tn, 'dateModified'), maintenant());
  await ecrireAtomique(chemin, nouveau);
  return true;
});
// Durée d'une tâche (estimation TaskNotes, en minutes), réglée en étirant son mini-bloc
ipcMain.handle('fixer-duree', async (evenement, nom, minutes, mtime) => {
  const n = Math.round(Number(minutes));
  if (!(n > 0 && n <= 24 * 60)) throw new Error('Durée invalide.');
  const tn = reglagesTaskNotes();
  const { chemin, texte } = await lireVerifie(nom, mtime);
  let nouveau = changerCle(texte, champ(tn, 'timeEstimate'), String(n));
  nouveau = changerCle(nouveau, champ(tn, 'dateModified'), maintenant());
  await ecrireAtomique(chemin, nouveau);
  return true;
});

// Déplacer une tâche récurrente : nouvelle date prévue + règle décalée (toutes les prochaines échéances suivent)
ipcMain.handle('planifier-recurrente', async (evenement, nom, valeur, regle, mtime) => {
  if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/.test(valeur || '')) throw new Error('Date invalide.');
  if (!/^[A-Z0-9=;:,+-]+$/.test(regle || '')) throw new Error('Règle de récurrence invalide.');
  const tn = reglagesTaskNotes();
  const { chemin, texte } = await lireVerifie(nom, mtime);
  const fm = (texte.match(RE_FM) || [, ''])[1];
  const lire = (cle) => { const m = fm.match(new RegExp(`^${cle}:\\s*["']?([^"'\\n]*)`, 'm')); return m ? m[1].trim() : ''; };
  let nouveau = changerCle(texte, champ(tn, 'scheduled'), valeur);
  nouveau = changerCle(nouveau, champ(tn, 'recurrence'), regle);
  // fin prévue (scheduledEnd) : on garde la même durée
  const ancien = lire(champ(tn, 'scheduled')), fin = lire('scheduledEnd');
  if (fin && ancien.length > 10 && fin.length > 10 && valeur.length > 10) {
    const dur = new Date(fin) - new Date(ancien), d = new Date(new Date(valeur).getTime() + dur), p = (v) => String(v).padStart(2, '0');
    if (dur > 0) nouveau = changerCle(nouveau, 'scheduledEnd', `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`);
  }
  nouveau = regleRappel(nouveau, tn, valeur);
  nouveau = changerCle(nouveau, champ(tn, 'dateModified'), maintenant());
  await ecrireAtomique(chemin, nouveau);
  return true;
});

// Remplacer la n-ième case « - [ ] » du corps par un simple lien (ligne extraite en tâche)
ipcMain.handle('remplacer-ligne', async (evenement, nom, index, lien, mtime) => {
  if (typeof lien !== 'string' || /[\n\r]/.test(lien)) throw new Error('Lien invalide.');
  const { chemin, texte } = await lireVerifie(nom, mtime);
  const m = texte.match(RE_FM), debut = m ? m[0].length : 0;
  const lignes = texte.slice(debut).split('\n');
  let n = -1;
  for (let i = 0; i < lignes.length; i++) {
    const c = lignes[i].match(/^(\s*)- \[( |x|X)\]/);
    if (c && ++n === index) {
      lignes[i] = `${c[1]}- → ${lien}`;
      let nouveau = texte.slice(0, debut) + lignes.join('\n');
      nouveau = changerCle(nouveau, champ(reglagesTaskNotes(), 'dateModified'), maintenant());
      await ecrireAtomique(chemin, nouveau);
      return true;
    }
  }
  throw new Error('Ligne de checklist introuvable.');
});

// Remplace une clé de liste du frontmatter (ou la retire si la liste est vide)
function changerListe(texte, cle, valeurs) {
  const m = texte.match(RE_FM); if (!m) throw new Error('Tâche sans frontmatter.');
  const lignes = m[1].split(/\r?\n/);
  const i = lignes.findIndex(l => l.startsWith(cle + ':'));
  const bloc = valeurs.length ? [`${cle}:`, ...valeurs.map(v => `  - ${v}`)] : [];
  if (i >= 0) { let j = i + 1; while (j < lignes.length && /^\s+\S/.test(lignes[j])) j++; lignes.splice(i, j - i, ...bloc); }
  else lignes.push(...bloc);
  return texte.replace(m[0], '---\n' + lignes.join('\n') + '\n---');
}
function lireListe(texte, cle) {
  const m = texte.match(RE_FM); if (!m) return [];
  const lignes = m[1].split(/\r?\n/), i = lignes.findIndex(l => l.startsWith(cle + ':'));
  if (i < 0) return [];
  const enLigne = lignes[i].slice(cle.length + 1).trim();
  if (enLigne.startsWith('[')) return enLigne.slice(1, -1).split(',').map(x => x.trim()).filter(Boolean);
  const out = []; for (let j = i + 1; j < lignes.length && /^\s+\S/.test(lignes[j]); j++) { const v = lignes[j].match(/^\s+-\s+(.*)$/); if (v) out.push(v[1].trim()); }
  return out;
}

// Modifier une tâche depuis Cadence : catégorie, projet, lieu, priorité, date prévue, puis titre (avec les liens)
ipcMain.handle('modifier-tache', async (evenement, nom, c, mtime) => {
  const tn = reglagesTaskNotes();
  const { chemin, texte } = await lireVerifie(nom, mtime);
  let t = texte;
  // tags : le tag d'identification TaskNotes et « archived » sont conservés
  const garder = lireListe(t, 'tags').filter(x => { const v = x.replace(/^["']|["']$/g, ''); return v === 'archived' || (tn.methode === 'tag' && v === tn.tag); });
  t = changerListe(t, 'tags', [...garder, ...(c.tags || []).filter(Boolean).map(yamlTexte)]);
  // projets : les liens vers des tâches (sous-tâches) sont conservés, le projet choisi remplace les autres
  const cleP = champ(tn, 'projects'), dossier = path.dirname(chemin);
  const parents = lireListe(t, cleP).filter(x => { const n = x.replace(/^["']|["']$/g, '').replace(/^\[\[|\]\]$/g, '').split('|')[0]; return fs.existsSync(path.join(dossier, n + '.md')); });
  t = changerListe(t, cleP, [...parents, ...(c.projets || []).filter(Boolean).map(p => `"[[${p}]]"`)]);
  t = changerListe(t, champ(tn, 'contexts'), (c.contextes || []).map(x => String(x).replace(/^@/, '').trim()).filter(Boolean).map(yamlTexte));
  if (c.priorite) t = changerCle(t, champ(tn, 'priority'), yamlTexte(c.priorite));
  if (c.google === true && !/^cadenceGoogle:/m.test((t.match(RE_FM) || ['', ''])[1])) t = changerCle(t, 'cadenceGoogle', 'oui');
  if (c.google === false) t = changerCle(t, 'cadenceGoogle', null);
  if (c.recurrence) {
    if (!/^[A-Z0-9=;:,+-]+$/.test(c.recurrence)) throw new Error('Règle de récurrence invalide.');
    t = changerCle(t, champ(tn, 'recurrence'), c.recurrence);
    t = changerCle(t, champ(tn, 'recurrenceAnchor'), 'scheduled');
  }
  if (c.echeance !== undefined) {   // tâche qui n'a qu'une échéance (due) : on modifie l'échéance, pas la date prévue
    if (c.echeance != null && !/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/.test(c.echeance)) throw new Error('Date invalide.');
    t = changerCle(t, champ(tn, 'due'), c.echeance);
  } else if (c.planifie !== undefined) {
    if (c.planifie != null && !/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/.test(c.planifie)) throw new Error('Date invalide.');
    t = changerCle(t, champ(tn, 'scheduled'), c.planifie);
    t = regleRappel(t, tn, c.planifie);
  }
  t = changerCle(t, champ(tn, 'dateModified'), maintenant());
  await ecrireAtomique(chemin, t);
  // renommage en dernier
  const titre = String(c.titre || '').replace(/[\\/:*?"<>|#^[\]]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  const ancien = path.basename(chemin, '.md');
  if (titre && titre !== ancien) {
    const dest = fichierTache(titre);
    if (fs.existsSync(dest)) throw new Error('Les informations sont enregistrées, mais une tâche porte déjà ce nom : titre inchangé.');
    let t2 = await fsp.readFile(chemin, 'utf8');
    t2 = changerCle(t2, champ(tn, 'title'), yamlTexte(titre));
    await ecrireAtomique(chemin, t2);
    await fsp.rename(chemin, dest);
    return { nom: titre, liens: await majLiens(ancien, titre) };
  }
  return { nom: ancien, liens: 0 };
});

// Faire attendre une tâche : ajoute une tâche dans son blockedBy (format TaskNotes)
ipcMain.handle('ajouter-bloquant', async (evenement, nom, bloqueur, mtime) => {
  if (typeof bloqueur !== 'string' || !bloqueur || /[\]\[\n\r"|]/.test(bloqueur)) throw new Error('Tâche invalide.');
  const tn = reglagesTaskNotes(), cle = champ(tn, 'blockedBy');
  const { chemin, texte } = await lireVerifie(nom, mtime);
  const m = texte.match(RE_FM); if (!m) throw new Error('Tâche sans frontmatter.');
  const lignes = m[1].split(/\r?\n/), i = lignes.findIndex(l => l.startsWith(cle + ':'));
  const bloc = [`  - uid: "[[${bloqueur}]]"`, '    reltype: FINISHTOSTART'];
  if (i >= 0) {
    let j = i + 1; while (j < lignes.length && /^\s+\S/.test(lignes[j])) j++;
    if (lignes.slice(i + 1, j).some(l => l.includes(`[[${bloqueur}]]`))) return true;
    lignes.splice(j, 0, ...bloc);
  } else lignes.push(`${cle}:`, ...bloc);
  let t = texte.replace(m[0], '---\n' + lignes.join('\n') + '\n---');
  t = changerCle(t, champ(tn, 'dateModified'), maintenant());
  await ecrireAtomique(chemin, t);
  return true;
});

// Rattacher une tâche à une tâche parente (lien dans ses projets, comme les sous-tâches TaskNotes)
ipcMain.handle('ajouter-parent', async (evenement, nom, parent, mtime) => {
  if (typeof parent !== 'string' || !parent || /[\]\[\n\r"|]/.test(parent)) throw new Error('Tâche parente invalide.');
  const tn = reglagesTaskNotes(), cleP = champ(tn, 'projects');
  const { chemin, texte } = await lireVerifie(nom, mtime);
  const liste = lireListe(texte, cleP);
  if (liste.some(x => x.replace(/^["']|["']$/g, '').replace(/^\[\[|\]\]$/g, '').split('|')[0] === parent)) return true;
  let t = changerListe(texte, cleP, [...liste, `"[[${parent}]]"`]);
  t = changerCle(t, champ(tn, 'dateModified'), maintenant());
  await ecrireAtomique(chemin, t);
  return true;
});

// Recherche dans les notes du coffre (titre puis contenu), hors dossiers cachés et dossier des tâches
ipcMain.handle('chercher-notes', async (evenement, q) => {
  if (!config.coffre || typeof q !== 'string') return [];
  const mots = q.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/\s+/).filter(Boolean);
  if (!mots.length) return [];
  const sans = (x) => x.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const racine = path.normalize(config.coffre), taches = path.normalize(dossierTaches());
  const out = []; let vus = 0;
  async function parcourir(d) {
    if (out.length >= 40 || vus > 6000) return;
    let ents = []; try { ents = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const f = path.join(d, e.name);
      if (e.isDirectory()) { if (path.normalize(f) !== taches) await parcourir(f); continue; }
      if (!e.name.endsWith('.md') || e.name.includes('sync-conflict')) continue;
      vus++;
      const nom = e.name.slice(0, -3), rel = path.relative(racine, d).split(path.sep).join('/');
      const titreOk = mots.every(m => sans(nom).includes(m));
      let extrait = '', score = titreOk ? 2 : 0;
      if (!titreOk) {
        try {
          const st = await fsp.stat(f); if (st.size > 300000) continue;
          const txt = await fsp.readFile(f, 'utf8'), bas = sans(txt);
          if (!mots.every(m => bas.includes(m))) continue;
          const i = bas.indexOf(mots[0]); extrait = txt.slice(Math.max(0, i - 40), i + 80).replace(/\s+/g, ' ').trim(); score = 1;
        } catch { continue; }
      }
      if (score) out.push({ nom, dossier: rel, extrait, score });
      if (out.length >= 40) return;
    }
  }
  await parcourir(racine);
  return out.sort((a, b) => b.score - a.score || a.nom.localeCompare(b.nom, 'fr'));
});

// Valider une tâche (statut « terminé » de TaskNotes + date de fin). Les tâches récurrentes restent
// à valider dans TaskNotes ou TaskForge, qui gèrent les occurrences et l'archivage.
ipcMain.handle('terminer', async (evenement, nom, mtime) => {
  const tn = reglagesTaskNotes();
  const { chemin, texte } = await lireVerifie(nom, mtime);
  const m = texte.match(RE_FM);
  if (m && new RegExp(`^${champ(tn, 'recurrence')}:\\s*\\S`, 'm').test(m[1])) {
    throw new Error('Tâche récurrente : valide cette occurrence dans TaskForge ou Obsidian.');
  }
  const cle = champ(tn, 'status');
  const ancien = m && (m[1].match(new RegExp(`^${cle}:\\s*(.*)$`, 'm')) || [])[1];
  const fini = (tn.statuts.find(x => x.termine) || { valeur: 'done' }).valeur;
  const d = new Date(), p = n => String(n).padStart(2, '0');
  let nouveau = changerCle(texte, cle, yamlTexte(fini));
  nouveau = changerCle(nouveau, champ(tn, 'completedDate'), `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`);
  nouveau = changerCle(nouveau, champ(tn, 'dateModified'), maintenant());
  await ecrireAtomique(chemin, nouveau);
  return { ancien: ancien ? ancien.trim() : yamlTexte(tn.statutParDefaut) };
});

// Tâche récurrente : cocher l'occurrence du jour (comme TaskNotes) — la date rejoint complete_instances
// et la date prévue passe à l'échéance suivante (calculée par l'interface, qui connaît la règle).
const RE_JOUR = /^\d{4}-\d{2}-\d{2}$/;
// jours : une date ou une liste (occurrences faites) ; sautes : occurrences en retard passées (skipped_instances)
const listeJours = (x) => (Array.isArray(x) ? x : x == null ? [] : [x]);
ipcMain.handle('valider-occurrence', async (evenement, nom, jours, prochaine, mtime, sautes) => {
  const faitsN = listeJours(jours), sautesN = listeJours(sautes);
  if (!(faitsN.length || sautesN.length) || ![...faitsN, ...sautesN].every(j => RE_JOUR.test(j || '')) || (prochaine != null && !/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/.test(prochaine))) throw new Error('Date invalide.');
  const tn = reglagesTaskNotes(), cleI = champ(tn, 'completeInstances'), cleK = champ(tn, 'skippedInstances'), cleS = champ(tn, 'scheduled');
  const { chemin, texte } = await lireVerifie(nom, mtime);
  const ancien = ((texte.match(RE_FM) || ['', ''])[1].match(new RegExp(`^${cleS}:\\s*["']?([^"'\\n]*)`, 'm')) || [])[1] || null;
  const net = (l) => l.map(x => x.replace(/^["']|["']$/g, ''));
  let t = changerListe(texte, cleI, [...new Set([...net(lireListe(texte, cleI)), ...faitsN])].sort());
  if (sautesN.length) t = changerListe(t, cleK, [...new Set([...net(lireListe(t, cleK)), ...sautesN])].sort());
  if (prochaine) { t = changerCle(t, cleS, prochaine); t = regleRappel(t, tn, prochaine); }
  t = changerCle(t, champ(tn, 'dateModified'), maintenant());
  await ecrireAtomique(chemin, t);
  return { ancien: ancien ? ancien.trim() : null };
});
ipcMain.handle('annuler-occurrence', async (evenement, nom, jours, ancien, sautes) => {
  const faitsN = listeJours(jours), sautesN = listeJours(sautes);
  if (![...faitsN, ...sautesN].every(j => RE_JOUR.test(j || '')) || (ancien != null && !/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/.test(ancien))) throw new Error('Date invalide.');
  const tn = reglagesTaskNotes(), cleI = champ(tn, 'completeInstances'), cleK = champ(tn, 'skippedInstances');
  const { chemin, texte } = await lireVerifie(nom);
  const sans = (l, x) => l.filter(v => !x.includes(v.replace(/^["']|["']$/g, '')));
  let t = changerListe(texte, cleI, sans(lireListe(texte, cleI), faitsN));
  if (sautesN.length) t = changerListe(t, cleK, sans(lireListe(t, cleK), sautesN));
  if (ancien) { t = changerCle(t, champ(tn, 'scheduled'), ancien); t = regleRappel(t, tn, ancien); }
  t = changerCle(t, champ(tn, 'dateModified'), maintenant());
  await ecrireAtomique(chemin, t);
  return true;
});

// Annuler une validation : remet l'ancien statut et retire la date de fin
ipcMain.handle('rouvrir', async (evenement, nom, ancien) => {
  const tn = reglagesTaskNotes();
  const { chemin, texte } = await lireVerifie(nom);
  if (typeof ancien !== 'string' || /[\n\r]/.test(ancien)) throw new Error('Statut invalide.');
  let nouveau = changerCle(texte, champ(tn, 'status'), ancien);
  nouveau = changerCle(nouveau, champ(tn, 'completedDate'), null);
  nouveau = changerCle(nouveau, champ(tn, 'dateModified'), maintenant());
  await ecrireAtomique(chemin, nouveau);
  return true;
});

// Créer une tâche TaskNotes
ipcMain.handle('creer-tache', async (evenement, t) => {
  const tn = reglagesTaskNotes();
  const titre = String(t.titre || '').replace(/[\\/:*?"<>|#^[\]]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!titre) throw new Error('Il faut un titre.');
  const chemin = fichierTache(titre);
  if (fs.existsSync(chemin)) throw new Error('Une tâche porte déjà ce nom.');
  const tags = [...(t.tags || [])].filter(Boolean);
  if (tn.methode === 'tag' && tn.tag && !tags.includes(tn.tag)) tags.unshift(tn.tag);
  const l = [
    `${champ(tn, 'status')}: ${yamlTexte(tn.statutParDefaut)}`,
    `${champ(tn, 'priority')}: ${yamlTexte(t.priorite || tn.prioriteParDefaut)}`,
  ];
  if (t.planifie) l.push(`${champ(tn, 'scheduled')}: ${t.planifie}`);
  if (t.planifie && /T\d{2}:\d{2}$/.test(t.planifie)) l.push(`${champ(tn, 'reminders')}:`, `  - id: rem_${Date.now()}`, '    type: relative', '    relatedTo: scheduled', `    offset: ${RAPPEL_AVANT}`, '    description: Cadence');
  if (t.recurrence && /^[A-Z0-9=;:,+-]+$/.test(t.recurrence)) l.push(`${champ(tn, 'recurrence')}: ${t.recurrence}`, `${champ(tn, 'recurrenceAnchor')}: scheduled`);
  l.push(`${champ(tn, 'dateCreated')}: ${maintenant()}`);
  if (tn.methode === 'property' && tn.propriete) l.push(`${tn.propriete}: ${JSON.stringify(tn.valeur)}`);
  if (tags.length) l.push('tags:', ...tags.map(x => `  - ${yamlTexte(x)}`));
  if ((t.projets || []).length) l.push(`${champ(tn, 'projects')}:`, ...t.projets.map(p => `  - "[[${p}]]"`));
  const bloque = (t.bloquePar || []).filter(x => typeof x === 'string' && x && !/[\]\[\n\r"]/.test(x));
  if (bloque.length) l.push(`${champ(tn, 'blockedBy')}:`, ...bloque.flatMap(b => [`  - uid: "[[${b}]]"`, '    reltype: FINISHTOSTART']));
  const ctx = (t.contextes || []).map(c => String(c).replace(/^@/, '').trim()).filter(Boolean);
  if (ctx.length) l.push(`${champ(tn, 'contexts')}:`, ...ctx.map(c => `  - ${yamlTexte(c)}`));
  if (t.google) l.push('cadenceGoogle: oui');
  l.push(`${champ(tn, 'title')}: ${yamlTexte(titre)}`);
  const corps = t.note ? `\n${String(t.note).trim()}\n` : '';
  await fsp.mkdir(path.dirname(chemin), { recursive: true });
  await fsp.writeFile(chemin, `---\n${l.join('\n')}\n---\n${corps}`, { flag: 'wx' });
  return path.basename(chemin, '.md');
});

// --- Notes (daily) ------------------------------------------------------------

function dossierNotes(relatif) {
  if (!config.coffre) throw new Error('Aucun coffre Obsidian choisi.');
  const rel = String(relatif || '').replace(/^\/+|\/+$/g, '');
  if (rel.includes('..')) throw new Error('Dossier invalide.');
  const d = path.normalize(path.join(config.coffre, rel));
  if (d !== path.normalize(config.coffre) && !d.startsWith(path.normalize(config.coffre) + path.sep)) throw new Error('Dossier invalide.');
  return d;
}
function fichierNote(relatif, nom) {
  if (typeof nom !== 'string' || !nom || /[\\/]/.test(nom) || nom.startsWith('.')) throw new Error('Nom de note invalide.');
  return path.join(dossierNotes(relatif), nom.endsWith('.md') ? nom : nom + '.md');
}

// Réglages du plugin « Notes quotidiennes » d'Obsidian (dossier, format), s'il est configuré
ipcMain.handle('reglages-daily', () => {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(config.coffre, '.obsidian/daily-notes.json'), 'utf8'));
    return { dossier: d.folder || '', format: d.format || 'YYYY-MM-DD' };
  } catch { return { dossier: '', format: 'YYYY-MM-DD' }; }
});

ipcMain.handle('lister-notes', async (evenement, relatif) => {
  const dossier = dossierNotes(relatif);
  let noms = [];
  try { noms = await fsp.readdir(dossier); } catch { return []; }
  const out = [];
  for (const nom of noms) {
    if (!nom.endsWith('.md') || nom.startsWith('.') || nom.includes('sync-conflict')) continue;
    try {
      const f = path.join(dossier, nom), i = await fsp.stat(f);
      if (i.isFile()) out.push({ name: nom.slice(0, -3), mtime: i.mtimeMs, cadence: (await fsp.readFile(f, 'utf8')).includes('%% cadence:debut %%') });
    } catch { /* fichier en cours de synchro */ }
  }
  return out;
});

// Écrit (ou remplace) la section Cadence d'une note, entre deux balises de commentaire Obsidian
const DEBUT = '%% cadence:debut %%', FIN = '%% cadence:fin %%';
ipcMain.handle('ecrire-section', async (evenement, relatif, nom, section, siChange) => {
  const chemin = fichierNote(relatif, nom);
  cheminProgramme = chemin;
  const bloc = `${DEBUT}\n${String(section).trim()}\n${FIN}`;
  let texte = '';
  try { texte = await fsp.readFile(chemin, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const i = texte.indexOf(DEBUT), j = texte.indexOf(FIN);
  // mise à jour automatique : rien n'est écrit si seul l'horodatage changerait (évite les conflits de synchro)
  const sansDate = (x) => String(x).split('\n').filter(l => !l.includes('Mis à jour par Cadence')).join('\n').trim();
  if (siChange && i >= 0 && j > i && sansDate(texte.slice(i + DEBUT.length, j)) === sansDate(section)) return { cree: false, inchange: true };
  let nouveau;
  if (i >= 0 && j > i) nouveau = texte.slice(0, i) + bloc + texte.slice(j + FIN.length);
  else nouveau = (texte.trim() ? texte.replace(/\s*$/, '\n\n') : '') + bloc + '\n';
  await fsp.mkdir(path.dirname(chemin), { recursive: true });
  await ecrireAtomique(chemin, nouveau);
  return { cree: !texte };
});

// Associer une note à une tâche : ligne « 📝 [[note]] » ajoutée au corps de la tâche
ipcMain.handle('lier-note', async (evenement, tache, note, mtime) => {
  if (typeof note !== 'string' || !note || /[\[\]|\n]/.test(note)) throw new Error('Nom de note invalide.');
  const tn = reglagesTaskNotes();
  const { chemin, texte } = await lireVerifie(tache, mtime);
  if (texte.includes(`📝 [[${note}]]`)) return false;
  let nouveau = texte.replace(/\s*$/, '\n') + `\n📝 [[${note}]]\n`;
  nouveau = changerCle(nouveau, champ(tn, 'dateModified'), maintenant());
  await ecrireAtomique(chemin, nouveau);
  return true;
});

let veilleurNotes = null;
ipcMain.handle('suivre-notes', (evenement, relatif) => {
  if (veilleurNotes) { veilleurNotes.close(); veilleurNotes = null; }
  try { veilleurNotes = fs.watch(dossierNotes(relatif), () => prevenir('notes-changees')); } catch { /* dossier absent */ }
  return true;
});

ipcMain.handle('lire-note', async (evenement, relatif, nom) => {
  const f = fichierNote(relatif, nom);
  const [texte, info] = await Promise.all([fsp.readFile(f, 'utf8'), fsp.stat(f)]);
  return { texte, mtime: info.mtimeMs };
});

ipcMain.handle('ecrire-note', async (evenement, relatif, nom, texte, mtime) => {
  const f = fichierNote(relatif, nom);
  try {
    const info = await fsp.stat(f);
    if (mtime && Math.abs(info.mtimeMs - mtime) > 1) { const e = new Error('La note a été modifiée ailleurs (Obsidian, synchronisation) : recharge-la avant d\'enregistrer.'); throw e; }
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  await ecrireAtomique(f, String(texte));
  return (await fsp.stat(f)).mtimeMs;
});

ipcMain.handle('renommer-note', async (evenement, relatif, nom, nouveau) => {
  const n = String(nouveau || '').replace(/[\\/:*?"<>|#^[\]]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 150);
  if (!n) throw new Error('Il faut un titre.');
  const src = fichierNote(relatif, nom), dest = fichierNote(relatif, n);
  if (n === nom) return { nom: n, liens: 0 };
  if (fs.existsSync(dest)) throw new Error('Une note porte déjà ce nom.');
  await fsp.rename(src, dest);
  return { nom: n, liens: await majLiens(nom, n) };
});

// Images et pièces jointes du coffre, servies à l'interface par coffre://f/<nom>
let indexFichiers = null;
async function trouverFichier(nom) {
  const cherche = async () => {
    indexFichiers = new Map();
    const parcourir = async (d) => {
      for (const e of await fsp.readdir(d, { withFileTypes: true })) {
        if (e.name.startsWith('.') || e.name === 'node_modules') continue;
        const p = path.join(d, e.name);
        if (e.isDirectory()) await parcourir(p); else if (!indexFichiers.has(e.name)) indexFichiers.set(e.name, p);
      }
    };
    await parcourir(config.coffre);
  };
  if (!indexFichiers || !indexFichiers.has(nom)) await cherche();
  return indexFichiers.get(nom);
}
function servirCoffre() {
  protocol.handle('coffre', async requete => {
    const nom = path.basename(decodeURIComponent(new URL(requete.url).pathname));
    if (!config.coffre || !/\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i.test(nom)) return new Response('Interdit', { status: 403 });
    const f = await trouverFichier(nom);
    if (!f) return new Response('Introuvable', { status: 404 });
    return net.fetch(pathToFileURL(f).toString());
  });
}

// --- Tâches : supprimer (vers la corbeille du coffre) et renommer (avec mise à jour des liens) ----

ipcMain.handle('supprimer-tache', async (evenement, nom, mtime) => {
  const { chemin } = await lireVerifie(nom, mtime);
  const corbeille = path.join(config.coffre, '.trash');
  await fsp.mkdir(corbeille, { recursive: true });
  let dest = path.join(corbeille, path.basename(chemin)), n = 1;
  while (fs.existsSync(dest)) dest = path.join(corbeille, `${path.basename(chemin, '.md')} ${++n}.md`);
  await fsp.rename(chemin, dest);
  return true;
});

async function fichiersMd(dossier, out = []) {
  for (const e of await fsp.readdir(dossier, { withFileTypes: true })) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const p = path.join(dossier, e.name);
    if (e.isDirectory()) await fichiersMd(p, out);
    else if (e.name.endsWith('.md')) out.push(p);
  }
  return out;
}

ipcMain.handle('renommer-tache', async (evenement, nom, titre, mtime) => {
  const tn = reglagesTaskNotes();
  const nouveauTitre = String(titre || '').replace(/[\\/:*?"<>|#^[\]]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!nouveauTitre) throw new Error('Il faut un titre.');
  const { chemin, texte } = await lireVerifie(nom, mtime);
  const ancien = path.basename(chemin, '.md');
  if (nouveauTitre === ancien) return { liens: 0 };
  const dest = fichierTache(nouveauTitre);
  if (fs.existsSync(dest)) throw new Error('Une tâche porte déjà ce nom.');
  let nouveau = changerCle(texte, champ(tn, 'title'), yamlTexte(nouveauTitre));
  nouveau = changerCle(nouveau, champ(tn, 'dateModified'), maintenant());
  await ecrireAtomique(chemin, nouveau);
  await fsp.rename(chemin, dest);
  return { liens: await majLiens(ancien, nouveauTitre), nom: nouveauTitre };
});

// Liens [[ancien]], [[ancien|…]], [[ancien#…]] remplacés partout dans le coffre
async function majLiens(ancien, nouveau) {
  const echap = ancien.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`\\[\\[${echap}(?=[\\]|#])`, 'g');
  let liens = 0;
  for (const f of await fichiersMd(config.coffre)) {
    let t; try { t = await fsp.readFile(f, 'utf8'); } catch { continue; }
    if (!re.test(t)) continue; re.lastIndex = 0;
    await ecrireAtomique(f, t.replace(re, `[[${nouveau}`)); liens++;
  }
  return liens;
}

// --- Météo (Open-Meteo : gratuit, sans compte). Seul accès réseau de Cadence. ---------------------
const nombre = (v, min, max) => { const n = Number(v); if (!Number.isFinite(n) || n < min || n > max) throw new Error('Coordonnées invalides.'); return n; };
ipcMain.handle('meteo', async (evenement, lat, lon) => {
  const la = nombre(lat, -90, 90).toFixed(3), lo = nombre(lon, -180, 180).toFixed(3);
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${la}&longitude=${lo}&hourly=precipitation,precipitation_probability,wind_speed_10m,wind_gusts_10m,weather_code&timezone=auto&forecast_days=16`;
  const r = await net.fetch(url);
  if (!r.ok) throw new Error(`Météo indisponible (${r.status}).`);
  const d = await r.json();
  return d.hourly;
});
ipcMain.handle('meteo-lieu', async (evenement, nom) => {
  const q = String(nom || '').trim().slice(0, 80); if (!q) return [];
  const r = await net.fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=8&language=fr`);
  if (!r.ok) throw new Error(`Recherche indisponible (${r.status}).`);
  const d = await r.json();
  return (d.results || []).map(x => ({ nom: x.name, region: [x.admin2, x.admin1, x.country].filter(Boolean).join(', '), lat: x.latitude, lon: x.longitude }));
});

// --- Agendas Nextcloud (CalDAV) ---------------------------------------------------------------
// Les noms internes « google-* » des messages sont gardés pour l'interface ; tout passe par Nextcloud.
// config.nc = {url, user, mdp (chiffré par le système), lus: [href], info: [href], cible: href, infos: {href: {nom, couleur, ecriture}}}
const chiffrer = (t) => safeStorage.isEncryptionAvailable() ? { c: safeStorage.encryptString(t).toString('base64') } : { b: Buffer.from(t).toString('base64') };
const dechiffrer = (m) => { try { return m && m.c ? safeStorage.decryptString(Buffer.from(m.c, 'base64')) : m && m.b ? Buffer.from(m.b, 'base64').toString() : ''; } catch { return ''; } };
const ncCfg = () => { const n = config.nc || {}; return { url: n.url || '', user: n.user || '', pass: dechiffrer(n.mdp) }; };
const simule = () => process.env.CADENCE_FAUX_AGENDA === '1';
const etatGoogle = () => { const n = config.nc || {}, sim = simule(), ok = sim || !!(n.url && n.user && n.mdp);
  const cible = n.cible || (FAUX_AGENDAS[0] && sim ? FAUX_AGENDAS[0].id : '');
  return { configure: true, connecte: ok, simule: sim, url: n.url || '', user: n.user || '', cible, info: n.info || [], lus: n.lus || (cible ? [cible] : []) }; };
ipcMain.handle('agendas-get', () => ({ agendas: [], google: etatGoogle() }));
ipcMain.handle('agenda-afficher', async (evenement, type, cle, afficher) => {
  config.nc = config.nc || {};
  const lus = new Set(etatGoogle().lus); if (afficher) lus.add(String(cle)); else lus.delete(String(cle));
  config.nc.lus = [...lus]; await enregistrerConfig(); return true;
});
// Agenda « pour info » : ses rendez-vous s'affichent sans bloquer le temps
ipcMain.handle('agenda-info', async (evenement, id, info) => {
  config.nc = config.nc || {};
  const l = new Set(config.nc.info || []); if (info) l.add(String(id)); else l.delete(String(id));
  config.nc.info = [...l]; await enregistrerConfig(); return etatGoogle();
});
ipcMain.handle('google-cible', async (evenement, id) => { config.nc = config.nc || {}; config.nc.cible = String(id || ''); await enregistrerConfig(); return etatGoogle(); });
const FAUX_AGENDAS = [{ id: '/faux/perso/', nom: 'Perso', couleur: '#0082C9', principal: true, ecriture: true }, { id: '/faux/famille/', nom: 'Famille', couleur: '#E67C73', principal: false, ecriture: true }, { id: '/faux/feries/', nom: 'Jours fériés', couleur: '#33B679', principal: false, ecriture: false }];
ipcMain.handle('google-agendas', async () => {
  if (simule()) return FAUX_AGENDAS;
  if (!etatGoogle().connecte) return [];
  const l = await caldav.listerAgendas(ncCfg());
  config.nc.infos = Object.fromEntries(l.map(x => [x.id, { nom: x.nom, couleur: x.couleur, ecriture: x.ecriture }]));
  if (!config.nc.cible || !config.nc.infos[config.nc.cible]) config.nc.cible = (l.find(x => x.principal && x.ecriture) || l.find(x => x.ecriture) || l[0]).id;
  await enregistrerConfig();
  return l;
});
// Certificat épinglé : un certificat non reconnu n'est accepté que s'il correspond exactement
// à celui que l'utilisateur a approuvé pour ce serveur (config.nc.certificat = {hote, empreinte}).
const verifCertificat = (req, rappel) => {
  if (req.verificationResult === 'net::OK') return rappel(-3);
  const pin = (config.nc || {}).certificat;
  rappel(pin && pin.hote === req.hostname && pin.empreinte === (req.certificate || {}).fingerprint ? 0 : -3);
};
// Lit le certificat présenté par le serveur (empreinte au même format que Chromium : sha256/base64)
const lireCertificat = (hote, port) => new Promise((ok, ko) => {
  const tls = require('node:tls'), crypto = require('node:crypto');
  const so = tls.connect({ host: hote, port, servername: require('node:net').isIP(hote) ? undefined : hote, rejectUnauthorized: false, timeout: 8000 }, () => {
    const c = so.getPeerCertificate(), nom = (x) => (x && (x.CN || x.O)) || '?';
    ok({ autorise: so.authorized, empreinte: 'sha256/' + crypto.createHash('sha256').update(c.raw).digest('base64'), sujet: nom(c.subject), emetteur: nom(c.issuer), fin: c.valid_to ? new Date(c.valid_to).toLocaleDateString('fr-FR') : '?' });
    so.end();
  });
  so.on('timeout', () => { so.destroy(); ko(new Error(`Nextcloud injoignable (${hote}:${port}).`)); });
  so.on('error', (e) => ko(new Error(`Nextcloud injoignable (${e.code || e.message}).`)));
});
const activerVerifCertificat = () => session.defaultSession.setCertificateVerifyProc(verifCertificat);
// Connexion : vérifie l'accès puis retient l'adresse, l'identifiant et le mot de passe d'application (chiffré)
ipcMain.handle('nc-connecter', async (evenement, url, user, pass) => {
  const cfg = { url: caldav.racine(url), user: String(user || '').trim(), pass: String(pass || '') };
  if (!cfg.user || !cfg.pass) throw new Error('Indique ton identifiant et ton mot de passe d\'application.');
  const adresse = new URL(cfg.url), hote = adresse.hostname, ancienCert = (config.nc || {}).certificat;
  let certificat = ancienCert && ancienCert.hote === hote ? ancienCert : null;
  if (adresse.protocol === 'https:') {
    // Avant la première requête : un certificat non reconnu (Nextcloud local, auto-signé) ne sera
    // accepté que si l'utilisateur fait confiance à CE certificat précis. (Chromium garde un refus en
    // mémoire jusqu'au redémarrage : il faut donc décider avant d'interroger le serveur.)
    const vu = await lireCertificat(hote, +adresse.port || 443);
    if (!vu.autorise && !(certificat && certificat.empreinte === vu.empreinte)) {
      const r = await dialog.showMessageBox(BrowserWindow.fromWebContents(evenement.sender), {
        type: 'warning', buttons: ['Faire confiance à ce certificat', 'Annuler'], defaultId: 1, cancelId: 1,
        title: 'Certificat non reconnu',
        message: `Le certificat de ${hote} n'est pas signé par une autorité reconnue.`,
        detail: `C'est normal pour un Nextcloud installé chez soi (certificat auto-signé). Ne fais confiance que si c'est bien ton serveur.\n\nÉmis pour : ${vu.sujet}\nÉmis par : ${vu.emetteur}\nValable jusqu'au : ${vu.fin}\nEmpreinte : ${vu.empreinte}\n\nSeul ce certificat sera accepté, et seulement pour ${hote}. S'il change, Cadence redemandera.`,
      });
      if (r.response !== 0) throw new Error('Connexion annulée : certificat non accepté.');
      certificat = { hote, empreinte: vu.empreinte };
    }
    if (vu.autorise) certificat = null;
  }
  config.nc = { ...(config.nc || {}), certificat };   // la vérification lit config.nc.certificat
  try { await caldav.tester(cfg); }
  catch (e) {
    if (certificat && /certificat/i.test(e.message)) throw new Error('Certificat accepté : redémarre Cadence puis reconnecte-toi pour terminer.');
    throw e;
  }
  const ancien = config.nc || {}, memeCompte = ancien.url === cfg.url && ancien.user === cfg.user;
  config.nc = { ...(memeCompte ? ancien : {}), url: cfg.url, user: cfg.user, mdp: chiffrer(cfg.pass) };
  if (certificat) config.nc.certificat = certificat; else delete config.nc.certificat;
  delete config.google; delete config.googleSync; delete config.agendas;   // l'ancien accès Google n'est plus utilisé
  await enregistrerConfig(); return etatGoogle();
});
ipcMain.handle('google-deconnecter', async () => { if (config.nc) delete config.nc.mdp; await enregistrerConfig(); return etatGoogle(); });
// Ancien envoi tâche par tâche vers Google : on retire seulement la clé de la tâche
ipcMain.handle('google-retirer', async (evenement, nom) => {
  if (nom) { try { const { chemin, texte } = await lireVerifie(nom, null); await ecrireAtomique(chemin, changerCle(texte, 'cadenceGoogle', null)); } catch { /* tâche supprimée */ } }
  return true;
});
// Rendez-vous simulés pour les tests (CADENCE_FAUX_AGENDA=1)
let faux = null;
function fauxAgenda() {
  if (faux) return faux;
  const j = new Date(); j.setHours(0, 0, 0, 0); const lundi = new Date(j); lundi.setDate(j.getDate() - ((j.getDay() + 6) % 7));
  const at = (d, h, m = 0) => { const x = new Date(lundi); x.setDate(x.getDate() + d); x.setHours(h, m, 0, 0); return x.toISOString(); };
  const p = FAUX_AGENDAS[0].id, f = FAUX_AGENDAS[1].id;
  faux = [
    { id: p + 'f1.ics', cal: p, uid: 'f1', titre: 'RDV conseillère bilan', lieu: 'Troyes', description: '', debut: at(2, 10), fin: at(2, 11, 30), allDay: false, recurrent: false, modifiable: true },
    { id: f + 'f2.ics', cal: f, uid: 'f2', titre: 'Dentiste', lieu: '', description: '', debut: at(3, 16), fin: at(3, 17), allDay: false, recurrent: false, modifiable: true },
    { id: f + 'f3.ics', cal: f, uid: 'f3', titre: 'Repas de famille', lieu: '', description: '', debut: at(3, 12), fin: at(3, 14), allDay: false, recurrent: false, modifiable: true, invite: true },
    { id: p + 'f4.ics', cal: p, uid: 'f4', titre: 'Kiné', lieu: '', description: '', debut: at(2, 10, 30), fin: at(2, 11, 15), allDay: false, recurrent: false, modifiable: true },
  ];
  return faux;
}
const calsLus = () => { const g = etatGoogle(), infos = (config.nc || {}).infos || {};
  return g.lus.map(id => ({ id, nom: (infos[id] && infos[id].nom) || decodeURIComponent(id.split('/').filter(Boolean).pop() || 'Agenda'), couleur: (infos[id] && infos[id].couleur) || '', ecriture: !infos[id] || infos[id].ecriture !== false })); };
ipcMain.handle('google-lire', async (evenement, de, a) => {
  const lus = etatGoogle().lus;
  if (simule()) { const inf = Object.fromEntries(FAUX_AGENDAS.map(x => [x.id, x])); return fauxAgenda().filter(x => lus.includes(x.cal) && x.fin > de && x.debut < a).map(x => ({ ...x, agenda: inf[x.cal].nom, couleur: inf[x.cal].couleur, modifiable: inf[x.cal].ecriture })); }
  if (!etatGoogle().connecte) return [];
  return caldav.lire(ncCfg(), de, a, calsLus());
});
ipcMain.handle('google-modifier', async (evenement, id, c, cal) => {
  if (simule()) { const x = fauxAgenda().find(y => y.id === id); Object.assign(x, Object.fromEntries(Object.entries(c).filter(([, v]) => v !== undefined))); return x; }
  return caldav.modifierRdv(ncCfg(), id, { ...c, cal });
});
ipcMain.handle('google-creer', async (evenement, c, cal) => {
  const dest = cal || etatGoogle().cible;
  if (!dest) throw new Error('Choisis l\'agenda des blocs dans ⚙️ Réglages.');
  if (simule()) { const x = { id: dest + 'f' + Date.now() + '.ics', uid: '', description: '', lieu: '', recurrent: false, modifiable: true, ...c, cal: dest }; fauxAgenda().push(x); return x; }
  return caldav.creerRdv(ncCfg(), c, dest);
});
// Blocs Cadence synchronisés : crée / réécrit (ev.id) l'évènement, renvoie son identifiant
let fauxBlocs = {};
ipcMain.handle('google-bloc', async (evenement, ev) => {
  const cal = ev.cal && ((config.nc || {}).infos || {})[ev.cal] ? ev.cal : etatGoogle().cible;
  if (simule()) { const id = ev.id && fauxBlocs[ev.id] ? ev.id : (cal || '/faux/perso/') + 'b' + Date.now() + Math.random().toString(36).slice(2, 5) + '.ics'; fauxBlocs[id] = { ...ev, id }; return id; }
  if (!cal) throw new Error('Choisis l\'agenda des blocs dans ⚙️ Réglages.');
  return caldav.envoyerBloc(ncCfg(), { ...ev, cal });
});
ipcMain.handle('google-bloc-retirer', async (evenement, id) => {
  if (simule()) { delete fauxBlocs[id]; return true; }
  await caldav.supprimerRdv(ncCfg(), id); return true;
});
ipcMain.handle('google-blocs-simules', () => simule() ? fauxBlocs : null);
ipcMain.handle('google-supprimer', async (evenement, id) => {
  if (simule()) { faux = fauxAgenda().filter(y => y.id !== id); return true; }
  await caldav.supprimerRdv(ncCfg(), id); return true;
});

ipcMain.handle('copier', (evenement, texte) => { if (typeof texte === 'string' && texte.length < 500) clipboard.writeText(texte); return true; });
// Mise à jour : compare la version installée à la dernière publiée dans le dépôt FlatKein
const versionNums = (v) => String(v || '').replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
const plusRecente = (a, b) => { const x = versionNums(a), y = versionNums(b); for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d > 0; } return false; };
ipcMain.handle('verifier-maj', async () => {
  const actuelle = app.getVersion();
  if (!app.isPackaged && !process.env.CADENCE_FAUSSE_MAJ) return { actuelle, derniere: actuelle, nouvelle: false };
  try {
    const r = await net.fetch('https://jeff12873.github.io/FlatKein/versions.txt', { cache: 'no-store' });
    if (!r.ok) return { actuelle, erreur: `HTTP ${r.status}` };
    const l = (await r.text()).split('\n').find(x => x.startsWith('Jeff12873/cadence '));
    const derniere = process.env.CADENCE_FAUSSE_MAJ || (l ? l.split(' ')[1].replace(/^v/, '') : actuelle);
    return { actuelle, derniere, nouvelle: plusRecente(derniere, actuelle) };
  } catch (e) { return { actuelle, erreur: e.message }; }
});

ipcMain.handle('ouvrir-lien', (evenement, url) => {
  if (typeof url === 'string' && url.startsWith('obsidian://')) shell.openExternal(url);
});

// --- Suivi en direct du dossier des tâches et du fichier de données -------------

let veilleurs = [], minuteries = {}, dernierEcritDonnees = 0;

function prevenir(canal) {
  clearTimeout(minuteries[canal]);
  minuteries[canal] = setTimeout(() => BrowserWindow.getAllWindows().forEach(f => f.webContents.send(canal)), 250);
}

function surveiller() {
  veilleurs.forEach(v => v.close()); veilleurs = [];
  if (!config.coffre) return;
  try { veilleurs.push(fs.watch(dossierTaches(), () => prevenir('taches-changees'))); } catch { /* dossier absent */ }
  try {
    const f = fichierDonnees();
    veilleurs.push(fs.watch(path.dirname(f), (type, nom) => {
      if (nom === path.basename(f) && Date.now() - dernierEcritDonnees > 1500) prevenir('donnees-changees');
      if (nom && fusion.estConflitDe(path.basename(f), nom)) { clearTimeout(minuteries.conflits); minuteries.conflits = setTimeout(absorberConflits, 3000); }
    }));
  } catch { /* dossier absent */ }
}

// --- Fenêtre ------------------------------------------------------------------

function servirFichiers() {
  protocol.handle('app', requete => {
    const chemin = decodeURIComponent(new URL(requete.url).pathname);
    const fichier = path.normalize(path.join(RACINE, chemin));
    if (!fichier.startsWith(RACINE + path.sep)) return new Response('Interdit', { status: 403 });
    return net.fetch(pathToFileURL(fichier).toString());
  });
}

function creerFenetre() {
  const fenetre = new BrowserWindow({
    width: 1440, height: 900, minWidth: 900, minHeight: 560,
    title: 'Cadence',
    icon: path.join(__dirname, 'icone.png'),
    backgroundColor: '#FAFAF7',
    autoHideMenuBar: true,
    show: !process.env.CADENCE_CAPTURE,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true },
  });
  fenetre.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('obsidian://')) shell.openExternal(url);
    return { action: 'deny' };
  });
  fenetre.webContents.on('will-navigate', (evenement, url) => {
    if (url.startsWith('obsidian://')) shell.openExternal(url);
    if (!url.startsWith('app://cadence/')) evenement.preventDefault();
  });
  fenetre.loadURL('app://cadence/index.html');
  fenetre.webContents.once('did-finish-load', () => setTimeout(absorberConflits, 6000));
  if (process.env.CADENCE_CAPTURE) capturer(fenetre, process.env.CADENCE_CAPTURE);
}

// Capture pour les tests : CADENCE_CAPTURE=/chemin/ecran.png
function capturer(fenetre, sortie) {
  fenetre.webContents.on('console-message', ({ level, message }) => console.log(`[console:${level}] ${message}`));
  fenetre.webContents.on('did-finish-load', () => setTimeout(async () => {
    if (process.env.CADENCE_SCRIPT) {   // tests : script exécuté dans la page avant la capture
      try { console.log('[script]', JSON.stringify(await fenetre.webContents.executeJavaScript(fs.readFileSync(process.env.CADENCE_SCRIPT, 'utf8')))); }
      catch (e) { console.log('[script] erreur', e.message); }
      await new Promise(r => setTimeout(r, 1200));
    }
    const image = await fenetre.webContents.capturePage();
    await fsp.writeFile(sortie, image.toPNG());
    console.log(`Capture : ${sortie}`);
    app.quit();
  }, 3000));
}

ipcMain.handle('synchro-etat', () => syncthing.lireEtat());
syncthing.surChangement((e) => {
  BrowserWindow.getAllWindows().forEach(f => f.webContents.send('synchro-etat', e));
  if (e.etat === 'ajour') { prevenir('taches-changees'); prevenir('donnees-changees'); }   // relire ce qui vient d'arriver
});
app.setName('Cadence');
app.whenReady().then(() => {
  chargerConfig();
  activerVerifCertificat();
  setInterval(() => syncthing.verifier(config.coffre), 5000); syncthing.verifier(config.coffre);
  powerMonitor.on('resume', () => { syncthing.apresVeille(); syncthing.verifier(config.coffre); });
  // premier ordinateur mis à jour : il note dans le coffre le fichier de la semaine qu'il utilise
  if (config.coffre && !donneesPartagees() && fs.existsSync(path.join(config.coffre, config.donnees || 'Cadence.json'))) noterDonneesPartagees(config.donnees || 'Cadence.json');
  servirFichiers();
  servirCoffre();
  creerFenetre();
  surveiller();
});
app.on('window-all-closed', () => app.quit());
