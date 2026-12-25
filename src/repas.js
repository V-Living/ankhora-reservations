// Repas : choix par réservation et récapitulatif pour la cuisine.
'use strict';
const { settings } = require('./db');
const L = require('./logic');

const MOMENTS = [
  { k: 'diner', nom: 'Dîner' },
  { k: 'souper', nom: 'Souper' },
  { k: 'dejeuner', nom: 'Petit-déjeuner' },
];
const A_CHOISIR = 'À choisir';

function init(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS repas (
    id INTEGER PRIMARY KEY,
    reservation_id INTEGER NOT NULL REFERENCES reservations(id),
    date TEXT NOT NULL,      -- jour où le repas est servi
    moment TEXT NOT NULL,    -- diner | souper | dejeuner
    choix TEXT NOT NULL,
    quantite INTEGER NOT NULL DEFAULT 1);
    CREATE INDEX IF NOT EXISTS idx_repas_date ON repas(date);`);
}

function menu(db) {
  return settings(db).menu;
}
// V8.4 (Val, 25 déc. 2026) : le petit-déjeuner n'est pas un choix. Les lignes de Réglages › Menu › Petit-déjeuner forment sa description.
// Une ligne qui finit par « : » se joint à la suivante par une espace, les autres par une virgule.
function texteDejeuner(db) {
  const l = ((menu(db) || {}).dejeuner || []).map((x) => String(x).trim()).filter(Boolean);
  let t = '';
  l.forEach((x, i) => { t += i === 0 ? x : (/:\s*$/.test(t) ? ' ' : ', ') + x; });
  return t === 'Petit-déjeuner' ? '' : t;
}

// Le petit-déjeuner est servi le lendemain matin (après la nuit)
function dateService(date, moment) {
  return moment === 'dejeuner' ? L.addDays(date, 1) : date;
}

function deReservation(db, id) {
  return db.prepare('SELECT * FROM repas WHERE reservation_id = ? ORDER BY id').all(id);
}

/** items: [{ moment, choix, quantite }] — remplace les repas de la réservation */
function remplacer(db, resId, items) {
  const r = db.prepare('SELECT date FROM reservations WHERE id = ?').get(resId);
  if (!r) return;
  db.prepare('DELETE FROM repas WHERE reservation_id = ?').run(resId);
  const ins = db.prepare('INSERT INTO repas (reservation_id, date, moment, choix, quantite) VALUES (?, ?, ?, ?, ?)');
  for (const it of items) {
    if (!it.choix || !MOMENTS.some((m) => m.k === it.moment)) continue;
    ins.run(resId, dateService(r.date, it.moment), it.moment, String(it.choix).slice(0, 80), Math.max(1, Number(it.quantite) || 1));
  }
}

// Champs de formulaire : repas_<moment>_<n> (choix) et repas_<moment>_<n>_q (quantité)
function depuisFormulaire(f) {
  const items = [];
  for (const m of MOMENTS) {
    for (let n = 0; n < 6; n++) {
      const choix = (f[`repas_${m.k}_${n}`] || '').trim();
      if (choix) items.push({ moment: m.k, choix, quantite: f[`repas_${m.k}_${n}_q`] || 1 });
    }
  }
  return items;
}

/** Récapitulatif cuisine : jour → moment → choix → { total, noms[] } (réservations confirmées seulement) */
function recap(db, du, au) {
  const rows = db.prepare(`
    SELECT rp.date, rp.moment, rp.choix, rp.quantite, r.nom FROM repas rp
    JOIN reservations r ON r.id = rp.reservation_id
    WHERE rp.date BETWEEN ? AND ? AND r.statut = 'confirmee'
    ORDER BY rp.date, rp.moment, rp.choix`).all(du, au);
  const jours = {};
  for (const x of rows) {
    const j = (jours[x.date] = jours[x.date] || {});
    const m = (j[x.moment] = j[x.moment] || {});
    const c = (m[x.choix] = m[x.choix] || { total: 0, noms: [] });
    c.total += x.quantite;
    c.noms.push(x.quantite > 1 ? `${x.nom} ×${x.quantite}` : x.nom);
  }
  return jours;
}

/** Totaux par choix sur une période (pour passer une commande) */
function totaux(db, du, au, filtre) {
  return db.prepare(`
    SELECT rp.choix, SUM(rp.quantite) total FROM repas rp JOIN reservations r ON r.id = rp.reservation_id
    WHERE rp.date BETWEEN ? AND ? AND r.statut = 'confirmee' ${filtre ? 'AND rp.choix LIKE ?' : ''}
    GROUP BY rp.choix ORDER BY rp.choix`).all(...[du, au].concat(filtre ? [filtre] : []));
}

/**
 * Commandes de poké bowls : commande le mercredi (cueillette vendredi, couvre vendredi → dimanche)
 * et le dimanche (cueillette lundi, couvre lundi → jeudi). Retourne les deux prochaines commandes.
 */
function commandesPoke(db, depuis) {
  const out = [];
  let d = depuis;
  for (let i = 0; i < 14 && out.length < 2; i++, d = L.addDays(d, 1)) {
    const wd = L.weekday(d);
    if (wd === 3) out.push({ commande: d, cueillette: L.addDays(d, 2), du: L.addDays(d, 2), au: L.addDays(d, 4) });
    if (wd === 0) out.push({ commande: d, cueillette: L.addDays(d, 1), du: L.addDays(d, 1), au: L.addDays(d, 4) });
  }
  return out.map((c) => ({ ...c, lignes: totaux(db, c.du, c.au, 'Poké%') }));
}

module.exports = { MOMENTS, A_CHOISIR, init, menu, texteDejeuner, deReservation, remplacer, depuisFormulaire, recap, totaux, commandesPoke, dateService };
