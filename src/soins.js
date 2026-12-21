// Soins de bio-optimisation : soins réservés, thérapeutes, disponibilités.
'use strict';
const L = require('./logic');

const TYPES = ['Crânio-sensoriel', 'Neurosensoriel Régulation', 'Neurosensoriel Performance'];
const DUREES = [45, 90];

function init(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS therapeutes (
      id INTEGER PRIMARY KEY, nom TEXT NOT NULL, actif INTEGER NOT NULL DEFAULT 1,
      jours TEXT NOT NULL DEFAULT '[]',          -- jours de la semaine où elle travaille (0 = dimanche)
      max_par_jour INTEGER NOT NULL DEFAULT 4);
    CREATE TABLE IF NOT EXISTS soins (
      id INTEGER PRIMARY KEY,
      reservation_id INTEGER REFERENCES reservations(id),
      date TEXT NOT NULL, heure TEXT,
      type TEXT NOT NULL, duree INTEGER NOT NULL,
      client TEXT NOT NULL,
      therapeute_id INTEGER REFERENCES therapeutes(id),
      note TEXT, commande TEXT, ligne_id TEXT, cle_import TEXT UNIQUE,
      statut TEXT NOT NULL DEFAULT 'confirme');
    CREATE INDEX IF NOT EXISTS idx_soins_date ON soins(date, statut);`);
  // Vente du soin (Valérie, 9 déc. 2026) : 'ajout' = ajouté sur place, 'echange' = échangé contre une station du parcours (avec supplément)
  try { db.exec('ALTER TABLE soins ADD COLUMN vente TEXT'); } catch (_) { /* existe déjà */ }
  try { db.exec('ALTER TABLE soins ADD COLUMN supplement REAL'); } catch (_) { /* existe déjà */ }
  try { db.exec('ALTER TABLE soins ADD COLUMN station_remplacee TEXT'); } catch (_) { /* existe déjà */ }
  // Disponibilités par demi-journée : ["2am", "4pm", ...] (0 = dimanche). Vide = on garde les jours entiers.
  try { db.exec('ALTER TABLE therapeutes ADD COLUMN creneaux TEXT'); } catch (_) { /* existe déjà */ }
  // Demi-journées « sur appel » (on l'appelle au besoin) et fréquence des fins de semaine (1 sur 2, 1 sur 3…)
  try { db.exec("ALTER TABLE therapeutes ADD COLUMN appel TEXT NOT NULL DEFAULT '[]'"); } catch (_) { /* existe déjà */ }
  try { db.exec('ALTER TABLE therapeutes ADD COLUMN fds_freq INTEGER NOT NULL DEFAULT 1'); } catch (_) { /* existe déjà */ }
  try { db.exec('ALTER TABLE therapeutes ADD COLUMN fds_debut TEXT'); } catch (_) { /* existe déjà */ }
  // Rythme par jour de fin de semaine : {"6": {"freq": 3, "debut": "2026-12-12"}, "0": {...}} (6 = samedi, 0 = dimanche)
  try { db.exec('ALTER TABLE therapeutes ADD COLUMN rythme TEXT'); } catch (_) { /* existe déjà */ }
  // Équipe d'Ankhora (Valérie, 5 déc. 2026) : ajoutées une seule fois, sans disponibilités (à cocher dans Réglages)
  const existe = db.prepare('SELECT COUNT(*) n FROM therapeutes WHERE lower(nom) LIKE ?');
  const ajout = db.prepare("INSERT INTO therapeutes (nom, jours, max_par_jour, creneaux) VALUES (?, '[]', 4, '[]')");
  if (!db.prepare("SELECT valeur FROM reglages WHERE cle = 'equipe_2026_12'").get()) {
    for (const [prenom, nom] of [['nicole', 'Nicole'], ['joelle', 'Joelle McGuire'], ['m_lanie', 'Mélanie Guay'], ['karine', 'Karine Labrecque'], ['sylvie', 'Sylvie Roy']])
      if (!existe.get(prenom + '%').n) ajout.run(nom);
    db.prepare("INSERT OR REPLACE INTO reglages (cle, valeur) VALUES ('equipe_2026_12', '1')").run();
  }
}

const MOMENTS = ['am', 'pm'];
function creneauxDe(t) {
  let c = null;
  try { c = t.creneaux ? JSON.parse(t.creneaux) : null; } catch (_) { c = null; }
  if (!Array.isArray(c)) c = JSON.parse(t.jours || '[]').flatMap((i) => [i + 'am', i + 'pm']);
  return c;
}

function therapeutes(db, tous = false) {
  return db.prepare(`SELECT * FROM therapeutes ${tous ? '' : 'WHERE actif = 1'} ORDER BY nom`).all()
    .map((t) => {
      const creneaux = creneauxDe(t);
      let appel = [];
      try { appel = JSON.parse(t.appel || '[]'); } catch (_) { appel = []; }
      let rythme = null;
      try { rythme = t.rythme ? JSON.parse(t.rythme) : null; } catch (_) { rythme = null; }
      if (!rythme) { const r1 = { freq: Math.max(1, Number(t.fds_freq) || 1), debut: t.fds_debut || null }; rythme = { 6: r1, 0: r1 }; }
      for (const d of [6, 0]) rythme[d] = { freq: Math.max(1, Number((rythme[d] || {}).freq) || 1), debut: (rythme[d] || {}).debut || null };
      return { ...t, creneaux, appel, rythme, fds_freq: Math.max(1, Number(t.fds_freq) || 1), jours: [0, 1, 2, 3, 4, 5, 6].filter((i) => [...creneaux, ...appel].some((c) => c === i + 'am' || c === i + 'pm')) };
    });
}

function ajouter(db, s) {
  const info = db.prepare(`INSERT INTO soins (reservation_id, date, heure, type, duree, client, therapeute_id, note, commande, ligne_id, cle_import, vente, supplement, station_remplacee)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    s.reservation_id || null, s.date, s.heure || null, s.type, Number(s.duree) || 45, s.client,
    s.therapeute_id || null, s.note || null, s.commande || null, s.ligne_id || null, s.cle || null,
    ['ajout', 'echange'].includes(s.vente) ? s.vente : null, s.supplement != null && s.supplement !== '' && isFinite(Number(s.supplement)) ? Number(s.supplement) : null, s.station_remplacee || null);
  return Number(info.lastInsertRowid);
}

function duJour(db, date) {
  return db.prepare(`SELECT s.*, t.nom therapeute FROM soins s LEFT JOIN therapeutes t ON t.id = s.therapeute_id
    WHERE s.date = ? AND s.statut = 'confirme' ORDER BY COALESCE(s.heure, '99'), s.id`).all(date);
}

/** Pour un jour : thérapeutes qui travaillent, soins déjà assignés, places restantes */
function dispo(db, date) {
  const wd = L.weekday(date);
  const soins = duJour(db, date);
  return therapeutes(db).filter((t) => t.jours.includes(wd) && finDeSemaineOk(t, date)).map((t) => {
    const n = soins.filter((s) => s.therapeute_id === t.id).length;
    const etat = (m) => (t.creneaux.includes(wd + m) ? 'dispo' : t.appel.includes(wd + m) ? 'appel' : null);
    const am = etat('am'), pm = etat('pm');
    const parts = [am && 'AM' + (am === 'appel' ? ' sur appel' : ''), pm && 'PM' + (pm === 'appel' ? ' sur appel' : '')].filter(Boolean);
    const moment = am === 'dispo' && pm === 'dispo' ? 'journée' : am === 'appel' && pm === 'appel' ? 'journée sur appel' : parts.join(', ');
    return { ...t, am, pm, surAppel: am !== 'dispo' && pm !== 'dispo', moment, assignes: n, restant: Math.max(0, t.max_par_jour - n) };
  });
}

/** Samedi et dimanche, chacun à son rythme : 1 sur freq, à compter de sa date de début */
function finDeSemaineOk(t, date) {
  const wd = L.weekday(date);
  if (wd !== 0 && wd !== 6) return true;
  const r = (t.rythme || {})[wd] || { freq: t.fds_freq || 1, debut: t.fds_debut };
  if (!r.freq || r.freq <= 1 || !r.debut) return true;
  const semaines = Math.round((Date.parse(date) - Date.parse(r.debut)) / (7 * 864e5));
  return ((semaines % r.freq) + r.freq) % r.freq === 0;
}

function capaciteJour(db, date) {
  return dispo(db, date).reduce((a, t) => a + t.max_par_jour, 0);
}

function assigner(db, id, therapeuteId) {
  db.prepare('UPDATE soins SET therapeute_id = ? WHERE id = ?').run(therapeuteId || null, id);
}

function annuler(db, id) {
  db.prepare(`UPDATE soins SET statut = 'annule' WHERE id = ?`).run(id);
}

// V7 (Val, 21 déc. 2026) : un soin suit sa réservation.
// Annulé ou Absent : le soin n'a pas été donné ni payé à la thérapeute. Il reste « en attente » sur la commande
// et revient seul à la nouvelle date ; il ne compte pas dans le bilan de la thérapeute (Val, 21 déc. 2026 :
// « il n'y a aucun argent qui est sorti, elle n'a pas opéré son soin, ça va être plus tard »). « Remettre » le ramène.
const plat = (x) => String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
function statutDepuisReservation() { return 'attente'; }

function suivreReservation(db, resId) {
  const r = db.prepare('SELECT date, statut, nom FROM reservations WHERE id = ?').get(resId);
  if (!r) return;
  if (r.statut === 'confirmee') {
    db.prepare("UPDATE soins SET date = ?, statut = 'confirme' WHERE reservation_id = ? AND statut IN ('confirme', 'attente', 'absent')").run(r.date, resId);
    return;
  }
  const st = statutDepuisReservation(r.statut);
  // Les soins ajoutés au nom de la personne, sans lien, ce jour-là, suivent aussi
  for (const so of db.prepare("SELECT id, client FROM soins WHERE reservation_id IS NULL AND date = ? AND statut = 'confirme'").all(r.date))
    if (plat(so.client) === plat(r.nom)) db.prepare('UPDATE soins SET reservation_id = ? WHERE id = ?').run(resId, so.id);
  db.prepare("UPDATE soins SET statut = ? WHERE reservation_id = ? AND statut IN ('confirme', 'attente', 'absent')").run(st, resId);
  // Un ajout choisi en ligne et à régler sur place n'est pas payé : il ne reste pas en attente (la personne le rechoisira)
  if (st === 'attente') db.prepare("UPDATE soins SET statut = 'annule' WHERE reservation_id = ? AND statut = 'attente' AND note LIKE 'Ajouté en ligne%'").run(resId);
}

/** Nouvelle réservation : on y rattache les soins en attente de la même commande (ou de la même ligne). Retourne le nombre repris. */
function reprendreEnAttente(db, resId, { commande, ligne_id } = {}) {
  const r = db.prepare('SELECT date FROM reservations WHERE id = ?').get(resId);
  if (!r || (!commande && !ligne_id)) return 0;
  const rows = ligne_id
    ? db.prepare("SELECT id FROM soins WHERE statut = 'attente' AND ligne_id = ?").all(ligne_id)
    : db.prepare("SELECT id FROM soins WHERE statut = 'attente' AND upper(commande) = upper(?)").all(String(commande).replace(/^#/, ''));
  for (const so of rows) db.prepare("UPDATE soins SET reservation_id = ?, date = ?, statut = 'confirme' WHERE id = ?").run(resId, r.date, so.id);
  return rows.length;
}

/** Soins en attente d'une nouvelle date (réservation annulée), pour les montrer */
function enAttente(db) {
  return db.prepare(`SELECT s.*, t.nom therapeute FROM soins s LEFT JOIN therapeutes t ON t.id = s.therapeute_id WHERE s.statut = 'attente' ORDER BY s.date, s.id`).all();
}

// Sortes de soins, pour regrouper la liste du jour et le bilan : 6 groupes
function court(type) { return /cr[aâ]nio/i.test(type) ? 'Crânio' : /perf/i.test(type) ? 'Neuro Performance' : /neuro/i.test(type) ? 'Neuro Régulation' : String(type || 'Autre'); }
function groupe(so) { return court(so.type) + ' ' + (Number(so.duree) >= 90 ? 90 : 45); }
const GROUPES = ['Crânio', 'Neuro Régulation', 'Neuro Performance'].flatMap((t) => [t + ' 45', t + ' 90']);

/** Donner à une thérapeute tous les soins « à assigner » d'un groupe, ce jour-là. Retourne le nombre. */
function assignerGroupe(db, date, grp, therapeuteId, combien) {
  const n = Math.max(0, Number(combien) || 0);
  const libres = duJour(db, date).filter((so) => !so.therapeute_id && groupe(so) === grp);
  const pris = n ? libres.slice(0, n) : libres;
  for (const so of pris) assigner(db, so.id, therapeuteId);
  return pris.length;
}

/** Bilan d'une période par thérapeute : soins faits par groupe, minutes ; à assigner ; absences à part. */
function bilan(db, du, au, aujourdhui) {
  const rows = db.prepare(`SELECT s.*, t.nom therapeute FROM soins s LEFT JOIN therapeutes t ON t.id = s.therapeute_id
    WHERE s.date >= ? AND s.date <= ? AND s.statut IN ('confirme', 'absent') ORDER BY s.date, COALESCE(s.heure, '99'), s.id`).all(du, au);
  const par = {};
  const ligne = (cle, nom) => (par[cle] = par[cle] || { nom, groupes: {}, total: 0, minutes: 0, aVenir: 0, absents: 0, soins: [] });
  for (const so of rows) {
    const l = so.therapeute_id ? ligne('t' + so.therapeute_id, so.therapeute || 'Thérapeute') : ligne('aucune', 'À assigner');
    l.soins.push(so);
    if (so.statut === 'absent') { l.absents++; continue; }
    const g = groupe(so);
    l.groupes[g] = (l.groupes[g] || 0) + 1; l.total++; l.minutes += Number(so.duree) || 0;
    if (aujourdhui && so.date > aujourdhui) l.aVenir++;
  }
  const lignes = Object.entries(par).sort(([a, x], [b, y]) => (a === 'aucune') - (b === 'aucune') || x.nom.localeCompare(y.nom, 'fr'));
  return { lignes: lignes.map(([cle, l]) => ({ cle, ...l })), total: rows.filter((r) => r.statut === 'confirme').length };
}

/** "Crânio-sensoriel / 45 min" → { type, duree } */
function depuisVariante(v) {
  const [type, d] = String(v || '').split(' / ');
  const duree = parseInt(d, 10);
  return TYPES.includes(type) && DUREES.includes(duree) ? { type, duree } : null;
}

// Prix des soins (décembre 2026) et rabais quand le soin remplace une station du parcours
const PRIX = { cranio: { 45: 140, 90: 245 }, neuro: { 45: 125, 90: 210 } };
const RABAIS_ECHANGE = { cranio: { 45: 20, 90: 50 }, neuro: { 45: 15, 90: 25 } };
function prixVente(type, duree, vente) {
  const k = /cr[aâ]nio/i.test(type) ? 'cranio' : 'neuro'; const d = Number(duree) >= 90 ? 90 : 45;
  return PRIX[k][d] - (vente === 'echange' ? RABAIS_ECHANGE[k][d] : 0);
}
module.exports = { reprendreEnAttente, enAttente, court, groupe, GROUPES, assignerGroupe, bilan, PRIX, RABAIS_ECHANGE, prixVente, finDeSemaineOk, MOMENTS, TYPES, DUREES, init, therapeutes, ajouter, duJour, dispo, capaciteJour, assigner, annuler, suivreReservation, depuisVariante };
