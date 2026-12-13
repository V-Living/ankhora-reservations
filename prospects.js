// Prospects Ankhora : listes des pubs Meta (formulaires) et de GoHighLevel (setters et closers).
// Une fiche par personne, son historique (commentaires du setter et du closer, appels, notes)
// et ses réponses au formulaire. Un import ne crée jamais de doublon : on retrouve la personne
// par son identifiant d'origine, puis par son téléphone, puis par son courriel.
'use strict';
const crypto = require('node:crypto');

const plat = (x) => String(x || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const chiffres = (t) => String(t || '').replace(/\D/g, '').slice(-10);
const sha = (t) => crypto.createHash('sha256').update(String(t)).digest('hex').slice(0, 24);

const SOURCES = { meta: 'Pub Meta', ghl: 'GoHighLevel', equipe: 'Équipe' };
const TYPES = { setter: 'Setter', closer: 'Closer', appel: 'Appel', note: 'Note', formulaire: 'Formulaire' };

function init(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS prospects (
      id INTEGER PRIMARY KEY,
      cle TEXT NOT NULL UNIQUE,          -- source:identifiant, sinon tel:…, sinon courriel:…
      source TEXT NOT NULL,              -- meta | ghl | equipe
      externe_id TEXT,                   -- identifiant Meta (l:…) ou GoHighLevel
      prenom TEXT, nom TEXT, courriel TEXT, telephone TEXT,
      etape TEXT,                        -- étape du pipeline (Nouveau lead, En contact, …)
      statut TEXT,                       -- statut de l'opportunité (open, won, lost…)
      assigne TEXT,                      -- setter ou closer responsable
      campagne TEXT, publicite TEXT, formulaire TEXT, plateforme TEXT, tags TEXT,
      reponses TEXT,                     -- réponses au formulaire (JSON)
      date_source TEXT,                  -- date d'entrée du prospect (AAAA-MM-JJ)
      derniere_activite TEXT,
      cree_le TEXT NOT NULL DEFAULT (datetime('now')),
      maj_le TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE INDEX IF NOT EXISTS idx_prospects_tel ON prospects(telephone);
    CREATE INDEX IF NOT EXISTS idx_prospects_courriel ON prospects(courriel);
    CREATE TABLE IF NOT EXISTS prospect_historique (
      id INTEGER PRIMARY KEY,
      prospect_id INTEGER NOT NULL REFERENCES prospects(id),
      cle TEXT NOT NULL UNIQUE,          -- évite de doubler une note à chaque import
      type TEXT NOT NULL,                -- setter | closer | appel | note | formulaire
      date TEXT, auteur TEXT, texte TEXT NOT NULL,
      cree_le TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE INDEX IF NOT EXISTS idx_phisto ON prospect_historique(prospect_id);
  `);
  // Champs de suivi que l'équipe remplit (Valérie, 13 déc. 2026) : pour avoir des données sur chaque prospect
  for (const [c, t] of [['note_setter', 'TEXT'], ['note_closer', 'TEXT'], ['achat', 'TEXT'], ['prochaine_etape', 'TEXT'], ['suivi', 'INTEGER NOT NULL DEFAULT 0'], ['suivi_date', 'TEXT']]) {
    if (!db.prepare('SELECT 1 FROM pragma_table_info(\'prospects\') WHERE name = ?').get(c)) db.exec(`ALTER TABLE prospects ADD COLUMN ${c} ${t}`);
  }
}

// Champs reconnus. Les colonnes qui ne sont pas reconnues ni ignorées deviennent des « réponses au formulaire ».
const CHAMPS = [
  ['externe_id', 'Identifiant (Meta ou GHL)', /^id$|contact ?id|lead ?id|^identifiant/],
  ['prenom', 'Prénom', /^prenom|first[ _]?name/],
  ['nom', 'Nom de famille', /^nom( de famille)?$|last[ _]?name/],
  ['nom_complet', 'Nom complet', /full[ _]?name|nom complet|contact name|^name$/],
  ['courriel', 'Courriel', /courriel|e-?mail/],
  ['telephone', 'Téléphone', /telephone|phone|cell/],
  ['date_source', 'Date d’entrée', /created[ _]?(time|on|at)?$|date (created|d.?ajout|de creation)|^cree/],
  ['prochaine_etape', 'Prochaine étape', /prochaine|next ?step/],
  ['etape', 'Étape du pipeline', /stage|etape|pipeline/],
  ['statut', 'Statut', /^(opportunity )?status$|^statut$/],
  ['assigne', 'Assigné à', /assigned|owner|assigne|responsable/],
  ['setter', 'Note du setter', /setter/],
  ['closer', 'Note du closer', /closer/],
  ['achat', 'Ce qu’elle a acheté', /achat|achete|purchase|bought|produit|forfait/],
  ['suivi_date', 'Date du suivi', /suivi|follow/],
  ['appels', 'Historique d’appels', /appel|call/],
  ['notes', 'Notes', /^notes?$|last note|derniere note|commentaire/],
  ['derniere_activite', 'Dernière activité', /last activity|derniere activite|last contacted/],
  ['campagne', 'Campagne', /campaign[ _]?name|^campagne|^source$/],
  ['publicite', 'Publicité', /ad[ _]?name|publicite/],
  ['formulaire', 'Formulaire', /form[ _]?name|formulaire/],
  ['plateforme', 'Plateforme', /^platform|plateforme/],
  ['tags', 'Étiquettes (tags)', /^tags?$|etiquette/],
];
// Colonnes techniques de Meta, gardées hors des réponses
const IGNORER = /^(ad|adset|campaign|form)_id$|^adset_name$|^is_organic$|^lead_status$/;

// Une colonne qui est une question du formulaire (point d'interrogation ou titre long) reste une réponse,
// même si un mot ressemble à un champ (« achat », « appel », « suivi »…). V5.1, 13 déc. 2026.
const estQuestion = (h) => /\?/.test(String(h || '')) || String(h || '').trim().length > 45;

function deviner(entetes) {
  const pris = new Set(); const map = {};
  for (const [k, , re] of CHAMPS) {
    const i = entetes.findIndex((h, j) => !pris.has(j) && !estQuestion(h) && re.test(plat(h)));
    if (i >= 0) { map[k] = i; pris.add(i); }
  }
  return map;
}

function dateIso(v) {
  const t = String(v || '').trim();
  if (!t) return '';
  const m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  const d = new Date(t);
  return isNaN(d) ? '' : d.toISOString().slice(0, 10);
}
const sansPrefixe = (t) => String(t || '').trim().replace(/^[a-z]{1,3}:/, ''); // Meta écrit l:123, p:+1514…

/** Transforme les lignes du fichier en prospects (sans rien enregistrer) */
function preparer(rows, entetes, map, { source = 'ghl', campagne = '' } = {}) {
  const get = (r, k) => (map[k] === undefined || map[k] === '' ? '' : String(r[Number(map[k])] || '').trim());
  const utilisees = new Set(Object.values(map).map(Number));
  const out = []; const erreurs = [];
  rows.forEach((r, i) => {
    if (!r.some((c) => String(c || '').trim())) return;
    let prenom = get(r, 'prenom'); let nom = get(r, 'nom');
    const complet = get(r, 'nom_complet');
    if (!prenom && !nom && complet) { const p = complet.split(/\s+/); prenom = p.shift(); nom = p.join(' '); }
    const telephone = sansPrefixe(get(r, 'telephone'));
    const courriel = get(r, 'courriel').toLowerCase();
    const externe = sansPrefixe(get(r, 'externe_id'));
    if (!telephone && !courriel && !externe) { erreurs.push(`Ligne ${i + 2} : ni téléphone, ni courriel, ni identifiant`); return; }
    const reponses = {};
    entetes.forEach((h, j) => {
      if (utilisees.has(j) || IGNORER.test(plat(h))) return;
      const v = String(r[j] || '').trim();
      if (v) reponses[h] = v;
    });
    const date = dateIso(get(r, 'date_source'));
    const histo = [];
    for (const [k, type] of [['setter', 'setter'], ['closer', 'closer'], ['appels', 'appel'], ['notes', 'note']]) {
      const t = get(r, k);
      if (t) histo.push({ type, texte: t, date: date || null });
    }
    out.push({
      source, externe_id: externe || null, prenom, nom, courriel, telephone,
      etape: get(r, 'etape'), statut: get(r, 'statut'), assigne: get(r, 'assigne'),
      campagne: get(r, 'campagne') || campagne, publicite: get(r, 'publicite'), formulaire: get(r, 'formulaire'),
      plateforme: get(r, 'plateforme'), tags: get(r, 'tags'), reponses, date_source: date,
      derniere_activite: get(r, 'derniere_activite'), histo,
      note_setter: get(r, 'setter'), note_closer: get(r, 'closer'), achat: get(r, 'achat'), prochaine_etape: get(r, 'prochaine_etape'),
      suivi_date: dateIso(get(r, 'suivi_date')),
    });
  });
  return { prospects: out, erreurs };
}

/** Retrouve la fiche existante : identifiant d'origine, puis téléphone, puis courriel */
function trouver(db, p) {
  if (p.externe_id) { const x = db.prepare('SELECT * FROM prospects WHERE source = ? AND externe_id = ?').get(p.source, p.externe_id); if (x) return x; }
  const tel = chiffres(p.telephone);
  if (tel.length === 10) {
    const x = db.prepare('SELECT * FROM prospects WHERE telephone IS NOT NULL').all().find((y) => chiffres(y.telephone) === tel);
    if (x) return x;
  }
  if (p.courriel) { const x = db.prepare('SELECT * FROM prospects WHERE lower(courriel) = ?').get(p.courriel.toLowerCase()); if (x) return x; }
  return null;
}

const CHAMPS_FICHE = ['prenom', 'nom', 'courriel', 'telephone', 'etape', 'statut', 'assigne', 'campagne', 'publicite', 'formulaire', 'plateforme', 'tags', 'date_source', 'derniere_activite', 'note_setter', 'note_closer', 'achat', 'prochaine_etape', 'suivi_date'];

/** Enregistre un prospect préparé. Une case vide dans le fichier n'efface jamais ce qui est déjà dans la fiche. */
function enregistrer(db, p) {
  const deja = trouver(db, p);
  let id;
  if (deja) {
    id = deja.id;
    const sets = []; const vals = [];
    for (const k of CHAMPS_FICHE) if (p[k] && p[k] !== deja[k]) { sets.push(`${k} = ?`); vals.push(p[k]); }
    if (!deja.externe_id && p.externe_id && deja.source === p.source) { sets.push('externe_id = ?'); vals.push(p.externe_id); }
    const rep = { ...(deja.reponses ? JSON.parse(deja.reponses) : {}), ...p.reponses };
    if (JSON.stringify(rep) !== (deja.reponses || '{}')) { sets.push('reponses = ?'); vals.push(JSON.stringify(rep)); }
    if (p.suivi_date && !deja.suivi) { sets.push('suivi = 1'); }
    if (sets.length) db.prepare(`UPDATE prospects SET ${sets.join(', ')}, maj_le = datetime('now') WHERE id = ?`).run(...vals, id);
  } else {
    const cle = p.externe_id ? `${p.source}:${p.externe_id}` : chiffres(p.telephone).length === 10 ? `tel:${chiffres(p.telephone)}` : `courriel:${p.courriel}`;
    id = Number(db.prepare(`INSERT INTO prospects (cle, source, externe_id, ${CHAMPS_FICHE.join(', ')}, reponses)
      VALUES (?, ?, ?, ${CHAMPS_FICHE.map(() => '?').join(', ')}, ?)`)
      .run(cle, p.source, p.externe_id, ...CHAMPS_FICHE.map((k) => p[k] || null), JSON.stringify(p.reponses || {})).lastInsertRowid);
    if (p.suivi_date) db.prepare('UPDATE prospects SET suivi = 1 WHERE id = ?').run(id);
  }
  const ih = db.prepare('INSERT OR IGNORE INTO prospect_historique (prospect_id, cle, type, date, auteur, texte) VALUES (?, ?, ?, ?, ?, ?)');
  for (const h of p.histo || []) ih.run(id, sha(`${id}|${h.type}|${h.texte}`), h.type, h.date || null, h.auteur || null, h.texte);
  return { id, nouveau: !deja };
}

/** Aperçu : combien de fiches seraient créées ou mises à jour, sans rien écrire */
function apercu(db, prospects) {
  let nouveaux = 0, maj = 0; const vus = new Set(); let doublons = 0;
  for (const p of prospects) {
    const k = p.externe_id ? `${p.source}:${p.externe_id}` : chiffres(p.telephone) || p.courriel;
    if (vus.has(k)) { doublons++; continue; }
    vus.add(k);
    if (trouver(db, p)) maj++; else nouveaux++;
  }
  return { nouveaux, maj, doublons, notes: prospects.reduce((t, p) => t + p.histo.length, 0) };
}

function lister(db, { q = '', etape = '', suivi = false, question = '', reponse = '' } = {}) {
  let rows = db.prepare(`SELECT p.*, (SELECT texte FROM prospect_historique h WHERE h.prospect_id = p.id ORDER BY COALESCE(h.date, h.cree_le) DESC, h.id DESC LIMIT 1) AS derniere_note,
    (SELECT COUNT(*) FROM prospect_historique h WHERE h.prospect_id = p.id) AS n_notes
    FROM prospects p ORDER BY COALESCE(p.date_source, p.cree_le) DESC, p.id DESC`).all();
  const etapes = {};
  for (const r of rows) { const e = r.etape || 'Sans étape'; etapes[e] = (etapes[e] || 0) + 1; }
  const aSuivre = rows.filter((r) => r.suivi).length;
  // Réponses au formulaire de chaque prospect, et la liste des questions (pour regrouper et prioriser les appels)
  const questions = {};
  // V5.2 : toutes les notes (setter, closer, appels, notes importées), la plus récente en premier
  const parP = {};
  for (const h of db.prepare('SELECT prospect_id, type, date, auteur, texte FROM prospect_historique ORDER BY COALESCE(date, cree_le) DESC, id DESC').all()) (parP[h.prospect_id] = parP[h.prospect_id] || []).push(h);
  for (const r of rows) {
    r.notes = parP[r.id] || [];
    r.rep = r.reponses ? JSON.parse(r.reponses) : {};
    for (const k of Object.keys(r.rep)) questions[k] = (questions[k] || 0) + 1;
  }
  if (etape) rows = rows.filter((r) => (r.etape || 'Sans étape') === etape);
  if (suivi) rows = rows.filter((r) => r.suivi).sort((a, b) => String(a.suivi_date || '9999').localeCompare(String(b.suivi_date || '9999')));
  if (q) {
    const t = plat(q); const tel = chiffres(q);
    rows = rows.filter((r) => plat(`${r.prenom} ${r.nom} ${r.courriel} ${r.campagne} ${r.assigne} ${r.notes.map((h) => h.texte).join(' ')} ${Object.values(r.rep).join(' ')}`).includes(t) || (tel.length >= 4 && chiffres(r.telephone).includes(tel)));
  }
  let groupes = null;
  if (question && questions[question]) {
    groupes = {};
    for (const r of rows) { const v = String(r.rep[question] || 'Sans réponse'); groupes[v] = (groupes[v] || 0) + 1; }
    // Filtrer : seulement ceux qui ont donné cette réponse (ex. team building ou perso, l'offre voulue)
    if (reponse) rows = rows.filter((r) => String(r.rep[question] || 'Sans réponse') === reponse);
    rows = rows.slice().sort((a, b) => String(a.rep[question] || '\uffff').localeCompare(String(b.rep[question] || '\uffff'), 'fr'));
  }
  return { rows, etapes, aSuivre, questions, groupes, total: Object.values(etapes).reduce((a, b) => a + b, 0) };
}

function fiche(db, id) {
  const p = db.prepare('SELECT * FROM prospects WHERE id = ?').get(id);
  if (!p) return null;
  p.reponses = p.reponses ? JSON.parse(p.reponses) : {};
  p.historique = db.prepare('SELECT * FROM prospect_historique WHERE prospect_id = ? ORDER BY COALESCE(date, cree_le) DESC, id DESC').all(id);
  return p;
}

function ajouterNote(db, id, { type, texte, auteur, date }) {
  if (!TYPES[type] || !String(texte || '').trim()) return false;
  const quand = date || new Date().toISOString().slice(0, 10);
  db.prepare('INSERT INTO prospect_historique (prospect_id, cle, type, date, auteur, texte) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, sha(`${id}|${type}|${texte}|${Date.now()}|${Math.random()}`), type, quand, auteur || null, String(texte).trim());
  db.prepare("UPDATE prospects SET derniere_activite = ?, maj_le = datetime('now') WHERE id = ?").run(quand, id);
  return true;
}

/** Fiche de suivi remplie par l'équipe : étape, assignée, notes du setter et du closer, achat, prochaine étape, suivi */
function changerSuivi(db, id, f) {
  const v = (k) => (String(f[k] || '').trim() || null);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(f.suivi_date || '') ? f.suivi_date : null;
  db.prepare(`UPDATE prospects SET etape = ?, assigne = ?, note_setter = ?, note_closer = ?, achat = ?, prochaine_etape = ?, suivi = ?, suivi_date = ?, maj_le = datetime('now') WHERE id = ?`)
    .run(v('etape'), v('assigne'), v('note_setter'), v('note_closer'), v('achat'), v('prochaine_etape'), f.suivi === '1' ? 1 : 0, f.suivi === '1' ? date : null, id);
}

module.exports = { init, CHAMPS, SOURCES, TYPES, deviner, preparer, apercu, enregistrer, trouver, lister, fiche, ajouterNote, changerSuivi };
