// Règles de réservation : places du jour, espaces de nuit, encadrement.
'use strict';
const { settings } = require('./db');

const TZ = 'America/Toronto';

function today() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function addDays(iso, n) {
  const d = new Date(iso + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function weekday(iso) {
  return new Date(iso + 'T12:00:00Z').getUTCDay();
}

const JOURS = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
const MOIS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
function longDate(iso) {
  const d = new Date(iso + 'T12:00:00Z');
  return `${JOURS[d.getUTCDay()]} ${d.getUTCDate()} ${MOIS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

function jour(db, date) {
  return db.prepare('SELECT * FROM jours WHERE date = ?').get(date) || { date, bloque: 0, note: '' };
}

function setJour(db, date, bloque, note) {
  db.prepare('INSERT INTO jours (date, bloque, note) VALUES (?, ?, ?) ON CONFLICT(date) DO UPDATE SET bloque = excluded.bloque, note = excluded.note')
    .run(date, bloque ? 1 : 0, note || null);
}

function produit(db, handle) {
  return db.prepare('SELECT * FROM produits WHERE handle = ?').get(handle);
}

function espaces(db, tous = false) {
  return db.prepare(`SELECT * FROM espaces ${tous ? '' : 'WHERE actif = 1'} ORDER BY ordre, id`).all();
}

// Personnes qui comptent dans les places du jour
function occupation(db, date) {
  const r = db.prepare(`
    SELECT COALESCE(SUM(r.personnes), 0) n FROM reservations r
    JOIN produits p ON p.handle = r.produit
    WHERE r.date = ? AND r.statut = 'confirmee' AND p.compte_place = 1`).get(date);
  return r.n;
}

// Espaces de nuit occupés la nuit du `date` (départ le lendemain à 11h)
function espacesOccupes(db, date) {
  return db.prepare(`SELECT DISTINCT espace_id FROM reservations
    WHERE date = ? AND statut = 'confirmee' AND espace_id IS NOT NULL`).all(date).map((r) => r.espace_id);
}

function encadrement(db, n) {
  const s = settings(db);
  const regles = [...s.encadrement].sort((a, b) => a.max - b.max);
  for (const r of regles) if (n <= r.max) return { ...r, depasse: false };
  const last = regles[regles.length - 1];
  return { ...last, depasse: true };
}

/**
 * Peut-on réserver ce produit ce jour-là ?
 * opts: { personnes, espaceNom, horsCapacite }
 * Retourne { ok, raison, espace_id }
 */
function verifier(db, date, handle, opts = {}) {
  const s = settings(db);
  const p = produit(db, handle);
  if (!p) return { ok: false, raison: 'Ce parcours ne se réserve pas en ligne.' };
  const personnes = opts.personnes || 1;
  if (!opts.horsCapacite) {
    if (date < today()) return { ok: false, raison: 'Cette date est passée.' };
    if (!s.jours_ouverts.includes(weekday(date)) || jour(db, date).bloque) return { ok: false, raison: 'Ankhora est fermé ce jour-là.' };
    if (p.compte_place && occupation(db, date) + personnes > s.places_par_jour)
      return { ok: false, raison: 'Cette journée est complète.' };
  }
  let espace_id = null;
  if (p.nuit || opts.nuit) {
    const libres = espaces(db).filter((e) => !espacesOccupes(db, date).includes(e.id));
    let choix;
    if (opts.espaceNom) {
      choix = espaces(db).find((e) => e.nom === opts.espaceNom);
      if (!choix) return { ok: false, raison: `L’espace « ${opts.espaceNom} » n’existe pas.` };
      if (!opts.horsCapacite && !libres.some((e) => e.id === choix.id))
        return { ok: false, raison: `${choix.nom} est déjà réservé cette nuit-là.` };
    } else {
      choix = libres[0];
      if (!choix && !opts.horsCapacite) return { ok: false, raison: 'Aucun espace de nuit libre cette nuit-là.' };
    }
    espace_id = choix ? choix.id : null;
  }
  return { ok: true, espace_id };
}

// Jours ouverts des prochaines semaines, avec ce qui reste
function calendrier(db, handle, espaceNom, nuit) {
  const s = settings(db);
  const out = [];
  const start = today();
  for (let i = 0; i <= s.horizon_jours; i++) {
    const date = addDays(start, i);
    const ouvert = s.jours_ouverts.includes(weekday(date)) && !jour(db, date).bloque;
    const v = ouvert ? verifier(db, date, handle, { espaceNom, nuit }) : { ok: false };
    out.push({ date, ouvert, ok: v.ok, restant: Math.max(0, s.places_par_jour - occupation(db, date)) });
  }
  return out;
}

function reserver(db, r) {
  const v = verifier(db, r.date, r.produit, { personnes: r.personnes, espaceNom: r.espaceNom, horsCapacite: r.horsCapacite, nuit: r.nuit });
  if (!v.ok) return v;
  if (r.ligne_id) {
    const deja = db.prepare(`SELECT COALESCE(SUM(MAX(personnes, 1)), 0) n FROM reservations WHERE ligne_id = ? AND statut IN ('confirmee', 'absent')`).get(r.ligne_id).n;
    if (deja + (r.personnes || 1) > (r.quantite || 1)) return { ok: false, raison: deja ? 'Ce parcours est déjà réservé.' : 'Il n’y a pas assez de parcours dans cette commande pour ce nombre de personnes.' };
  }
  const info = db.prepare(`INSERT INTO reservations
    (date, produit, etat, espace_id, nom, courriel, telephone, commande, ligne_id, personnes, source, hors_capacite, note, cle_import, plage)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    r.date, r.produit, r.etat || null, v.espace_id, r.nom, r.courriel || null, r.telephone || null,
    r.commande || null, r.ligne_id || null, r.personnes || 1, r.source, r.horsCapacite ? 1 : 0, r.note || null, r.cle_import || null, r.plage || null);
  stationsCollees(db, Number(info.lastInsertRowid));
  return { ok: true, id: Number(info.lastInsertRowid) };
}

/** V8.8 : une Découverte à deux heures (« 10 h et 11 h ») = 2 Découvertes collées, 2 stations d'une carte Momentum par personne */
function stationsCollees(db, id) {
  db.prepare("UPDATE reservations SET stations = CASE WHEN produit = 'ankhora-decouverte' AND plage LIKE '% et %' THEN 2 ELSE NULL END WHERE id = ?").run(id);
}

function journee(db, date) {
  const rows = db.prepare(`
    SELECT r.*, p.nom produit_nom, p.compte_place, e.nom espace_nom FROM reservations r
    JOIN produits p ON p.handle = r.produit LEFT JOIN espaces e ON e.id = r.espace_id
    WHERE r.date = ? AND r.statut = 'confirmee' ORDER BY r.cree_le`).all(date);
  // Départs du matin : nuits de la veille
  const departs = db.prepare(`
    SELECT r.nom, e.nom espace_nom FROM reservations r JOIN espaces e ON e.id = r.espace_id
    WHERE r.date = ? AND r.statut = 'confirmee'`).all(addDays(date, -1));
  // Annulées et absences du jour (V5) : visibles en bas de la journée, hors des places
  const annulees = db.prepare(`
    SELECT r.*, p.nom produit_nom FROM reservations r JOIN produits p ON p.handle = r.produit
    WHERE r.date = ? AND r.statut IN ('annulee', 'absent') ORDER BY r.annule_le`).all(date);
  const n = occupation(db, date);
  return { date, rows, annulees, departs, n, places: settings(db).places_par_jour, encadrement: encadrement(db, n), jour: jour(db, date) };
}

// Import de l'ancien tableau : { produits:[], reservations:[], jours:[] }. Sans doublons (clé cle).
function importer(db, data) {
  const out = { ajoutees: 0, deja: 0, erreurs: [] };
  for (const p of data.produits || [])
    db.prepare('INSERT OR IGNORE INTO produits (handle, nom, compte_place, nuit) VALUES (?, ?, ?, ?)').run(p.handle, p.nom, p.compte_place ? 1 : 0, p.nuit ? 1 : 0);
  const notes = {};
  for (const j of data.jours || []) {
    const n = notes[j.date] || { bloque: 0, note: [] };
    n.bloque = n.bloque || j.bloque; if (j.note) n.note.push(j.note); notes[j.date] = n;
  }
  for (const [d, n] of Object.entries(notes)) {
    const cur = jour(db, d);
    const texte = [...String(cur.note || '').split(' · '), ...n.note].filter(Boolean);
    setJour(db, d, cur.bloque || n.bloque, [...new Set(texte)].join(' · '));
  }
  for (const r of data.reservations || []) {
    const ex = r.cle && db.prepare('SELECT id FROM reservations WHERE cle_import = ?').get(r.cle);
    if (ex) { out.deja++; if (r.repas) require('./repas').remplacer(db, ex.id, r.repas); continue; }
    const v = reserver(db, { ...r, espaceNom: r.espace || null, cle_import: r.cle, source: 'equipe', horsCapacite: true, personnes: r.personnes || 1 });
    if (v.ok && r.repas) require('./repas').remplacer(db, v.id, r.repas);
    if (v.ok) out.ajoutees++; else out.erreurs.push(`${r.date} ${r.nom} : ${v.raison}`);
  }
  const S = require('./soins'); S.init(db);
  for (const so of data.soins || []) {
    if (so.cle && db.prepare('SELECT 1 FROM soins WHERE cle_import = ?').get(so.cle)) { out.deja++; continue; }
    const res = so.reservation && db.prepare('SELECT id, date, nom FROM reservations WHERE cle_import = ?').get(so.reservation);
    S.ajouter(db, { ...so, reservation_id: res ? res.id : null, date: so.date || (res && res.date), client: so.client || (res && res.nom) });
    out.ajoutees++;
  }
  return out;
}

// Modifier une réservation (date, parcours, état, espace, coordonnées, note)
function modifier(db, id, c, horsCapacite) {
  const cur = db.prepare(`SELECT * FROM reservations WHERE id = ? AND statut = 'confirmee'`).get(id);
  if (!cur) return { ok: false, raison: 'Réservation introuvable.' };
  const n = { ...cur, ...Object.fromEntries(Object.entries(c).filter(([, v]) => v !== undefined)) };
  db.prepare(`UPDATE reservations SET statut = 'modif' WHERE id = ?`).run(id);
  const retirer = c.espaceNom === '__aucun';
  const espaceNom = retirer ? null : c.espaceNom || null;
  // Un soin nocturne peut s'ajouter à n'importe quel parcours (ex. ancien forfait avec une nuit)
  const garderNuit = !retirer && !espaceNom && cur.espace_id;
  // V8 (Val, 22 déc. 2026) : changer les repas, l'état, les contacts ou la note d'une réservation ne doit jamais être bloqué
  // par « journée complète » ou « date passée » : seul un changement de date, de parcours, de personnes en plus ou d'espace de nuit se vérifie.
  const curEsp = cur.espace_id ? (espaces(db, true).find((e) => e.id === cur.espace_id) || {}).nom : null;
  const leger = n.date === cur.date && n.produit === cur.produit && (Number(n.personnes) || 1) <= (Number(cur.personnes) || 1) && (!espaceNom || espaceNom === curEsp);
  const v = verifier(db, n.date, n.produit, { personnes: Number(n.personnes) || 1, espaceNom, horsCapacite: horsCapacite || leger, nuit: Boolean(espaceNom) || (garderNuit && cur.date !== n.date) });
  db.prepare(`UPDATE reservations SET statut = 'confirmee' WHERE id = ?`).run(id);
  if (!v.ok) return v;
  let espace_id = retirer ? null : v.espace_id;
  if (garderNuit && cur.date === n.date) espace_id = cur.espace_id;
  db.prepare(`UPDATE reservations SET date = ?, produit = ?, etat = ?, espace_id = ?, nom = ?, courriel = ?, telephone = ?,
    commande = ?, personnes = ?, note = ?, hors_capacite = ?, plage = ? WHERE id = ?`).run(
    n.date, n.produit, n.etat || null, espace_id, n.nom, n.courriel || null, n.telephone || null, n.commande || null,
    Number(n.personnes) || 1, n.note || null, horsCapacite ? 1 : cur.hors_capacite, n.plage || null, id);
  stationsCollees(db, id);
  return { ok: true };
}

const plat = (x) => String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
const chiffres = (x) => String(x || '').replace(/\D/g, '');
/** Recherche équipe : numéro de commande, nom, prénom, courriel ou téléphone */
function rechercher(db, texte) {
  const q = plat(texte).replace(/^#/, '');
  if (q.length < 2) return [];
  const mots = q.split(/\s+/).filter(Boolean);
  const tel = chiffres(texte);
  const rows = db.prepare(`SELECT r.*, p.nom produit_nom, e.nom espace_nom FROM reservations r
    JOIN produits p ON p.handle = r.produit LEFT JOIN espaces e ON e.id = r.espace_id ORDER BY r.date DESC, r.id DESC`).all();
  return rows.filter((r) => {
    const t = plat([r.commande, r.nom, r.courriel].join(' '));
    if (mots.every((m) => t.includes(m))) return true;
    if (tel.length >= 4 && chiffres(r.telephone).includes(tel)) return true;
    return false;
  }).slice(0, 100);
}

/**
 * V8.8 (Val, 26 déc. 2026) : deux Découvertes collées, une après l'autre (ex. 10 h et 11 h). Seulement deux heures qui se suivent dans la liste.
 * Une réservation « 10 h et 11 h » prend une place à 10 h et une à 11 h.
 */
function pairesDecouverte(db) {
  const liste = ((settings(db).plages || {})['ankhora-decouverte'] || []);
  const h = (x) => { const m = String(x).match(/^(\d{1,2})\s*h/); return m ? Number(m[1]) : null; };
  const out = [];
  for (let i = 0; i + 1 < liste.length; i++) if (h(liste[i]) != null && h(liste[i + 1]) === h(liste[i]) + 1) out.push(`${liste[i]} et ${liste[i + 1]}`);
  return out;
}
/** Heures ou blocs offerts pour un produit, avec les places qui restent (Infinity = pas de limite par plage) */
function plages(db, handle, date) {
  const s = settings(db);
  const liste = (s.plages || {})[handle] || [];
  return liste.map((nom) => {
    const pris = date ? db.prepare(`SELECT COALESCE(SUM(personnes), 0) n FROM reservations WHERE date = ? AND produit = ? AND (plage = ? OR plage LIKE ? OR plage LIKE ?) AND statut = 'confirmee'`).get(date, handle, nom, nom + ' et %', '% et ' + nom).n : 0;
    const max = Number(s.max_par_plage) || 0;
    return { nom, pris, reste: max ? Math.max(0, max - pris) : Infinity };
  });
}

/** Annule une réservation ou la marque absente (V5). motif : 'annulee' ou 'absent'. */
function annuler(db, id, motif, qui) {
  const statut = motif === 'absent' ? 'absent' : 'annulee';
  db.prepare(`UPDATE reservations SET statut = ?, annule_le = datetime('now'), annule_par = ? WHERE id = ? AND statut IN ('confirmee', 'annulee', 'absent')`).run(statut, qui || null, id);
  return statut;
}
/** Remet une réservation annulée par erreur, si la journée a encore la place (ou si on passe outre) */
function retablir(db, id, horsCapacite) {
  const r = db.prepare(`SELECT * FROM reservations WHERE id = ? AND statut IN ('annulee', 'absent')`).get(id);
  if (!r) return { ok: false, raison: 'Réservation introuvable.' };
  const v = verifier(db, r.date, r.produit, { personnes: r.personnes || 1, horsCapacite, nuit: Boolean(r.espace_id) });
  if (!v.ok) return v;
  db.prepare(`UPDATE reservations SET statut = 'confirmee', annule_le = NULL, annule_par = NULL WHERE id = ?`).run(id);
  return { ok: true };
}
/** Annulations et absences sur une période, pour l'onglet Annulations (V5) */
function annulations(db, du, au) {
  const rows = db.prepare(`SELECT r.*, p.nom produit_nom, p.compte_place FROM reservations r JOIN produits p ON p.handle = r.produit
    WHERE r.date BETWEEN ? AND ? AND r.statut IN ('annulee', 'absent') ORDER BY r.date DESC, r.id DESC`).all(du, au);
  const prevues = db.prepare(`SELECT COALESCE(SUM(MAX(r.personnes, 1)), 0) n FROM reservations r JOIN produits p ON p.handle = r.produit
    WHERE r.date BETWEEN ? AND ? AND r.statut IN ('confirmee', 'annulee', 'absent') AND p.compte_place = 1`).get(du, au).n;
  const pers = (st) => rows.filter((r) => r.statut === st && r.compte_place).reduce((t, r) => t + Math.max(r.personnes || 1, 1), 0);
  return { rows, prevues, annulees: pers('annulee'), absents: pers('absent') };
}

module.exports = { pairesDecouverte, annuler, retablir, annulations, plages, rechercher, modifier, jour, setJour, importer, today, addDays, weekday, longDate, JOURS, produit, espaces, occupation, espacesOccupes, encadrement, verifier, calendrier, reserver, journee, TZ };
