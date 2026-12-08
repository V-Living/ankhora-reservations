// Inventaire des plats (soupes-repas, soupers congelés…) : inventaire de départ, réceptions, sorties automatiques par les repas réservés.
'use strict';
const L = require('./logic');
const R = require('./repas');

function init(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS plats (nom TEXT PRIMARY KEY, suivi INTEGER NOT NULL DEFAULT 1, seuil INTEGER NOT NULL DEFAULT 6);
    CREATE TABLE IF NOT EXISTS mouvements (
      id INTEGER PRIMARY KEY, quand TEXT NOT NULL DEFAULT (datetime('now')), date TEXT NOT NULL,
      plat TEXT NOT NULL, quantite INTEGER NOT NULL, type TEXT NOT NULL, qui TEXT, note TEXT);
    CREATE INDEX IF NOT EXISTS idx_mvt_plat ON mouvements(plat, date);`);
}

/** Les plats du menu ; les poké bowls (commandés frais) et le petit-déjeuner ne sont pas suivis par défaut */
function plats(db) {
  const menu = R.menu(db);
  const noms = [...new Set(Object.values(menu).flat())];
  const ins = db.prepare('INSERT OR IGNORE INTO plats (nom, suivi) VALUES (?, ?)');
  for (const n of noms) ins.run(n, /^pok[ée]|d[ée]jeuner/i.test(n) ? 0 : 1);
  const rows = db.prepare('SELECT * FROM plats').all();
  return rows.filter((p) => noms.includes(p.nom)).sort((a, b) => noms.indexOf(a.nom) - noms.indexOf(b.nom));
}

/** Point de départ du calcul : le dernier compte (inventaire) du plat, sinon rien */
function etat(db, plat, aujourdhui = L.today()) {
  const compte = db.prepare(`SELECT * FROM mouvements WHERE plat = ? AND type = 'compte' ORDER BY date DESC, id DESC LIMIT 1`).get(plat);
  const depuis = compte ? compte.date : '0000-00-00';
  const base = compte ? compte.quantite : 0;
  const ajouts = db.prepare(`SELECT COALESCE(SUM(quantite), 0) n FROM mouvements WHERE plat = ? AND type IN ('reception', 'ajustement')
    AND (date > ? OR (date = ? AND id > ?))`).get(plat, depuis, depuis, compte ? compte.id : 0).n;
  // Repas réservés (réservations confirmées) : servis jusqu'à aujourd'hui, à venir ensuite
  const q = (op) => db.prepare(`SELECT COALESCE(SUM(x.quantite), 0) n FROM repas x JOIN reservations r ON r.id = x.reservation_id
    WHERE r.statut = 'confirmee' AND x.choix = ? AND x.date ${op}`);
  const servis = q('>= ? AND x.date <= ?').get(plat, compte ? depuis : '0000-00-00', aujourdhui).n;
  const aVenir = q('> ?').get(plat, aujourdhui).n;
  const enStock = base + ajouts - servis;
  return { plat, compte, enStock, aVenir, prevu: enStock - aVenir };
}

function noter(db, { date, plat, quantite, type, qui, note }) {
  db.prepare('INSERT INTO mouvements (date, plat, quantite, type, qui, note) VALUES (?, ?, ?, ?, ?, ?)').run(date || L.today(), plat, Math.round(Number(quantite) || 0), type, qui || null, note || null);
}
function historique(db, limite = 150) {
  return db.prepare('SELECT * FROM mouvements ORDER BY id DESC LIMIT ?').all(limite);
}
/** Sorties par jour (repas des réservations) pour l'historique */
function sorties(db, du, au) {
  return db.prepare(`SELECT x.date, x.choix plat, SUM(x.quantite) n FROM repas x JOIN reservations r ON r.id = x.reservation_id
    WHERE r.statut = 'confirmee' AND x.date >= ? AND x.date <= ? GROUP BY x.date, x.choix ORDER BY x.date DESC`).all(du, au);
}
function reglerPlat(db, nom, suivi, seuil) {
  db.prepare('UPDATE plats SET suivi = ?, seuil = ? WHERE nom = ?').run(suivi ? 1 : 0, Math.max(0, Math.round(Number(seuil) || 0)), nom);
}

module.exports = { init, plats, etat, noter, historique, sorties, reglerPlat };
