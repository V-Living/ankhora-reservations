// Ambassadeurs Ankhora : lien d'affiliation unique, 10 % des ventes en points (1 point = 1 $ de services),
// portail personnel, échange des points contre un code à usage unique sur ankhora.care.
// Pas de niveaux, pas d'équipe : seulement les ventes faites grâce au lien de l'ambassadeur.
'use strict';
const crypto = require('node:crypto');

const TAUX_DEFAUT = 0.10;
const MIN_ECHANGE = 10;
// Commandes payées qui donnent des points (une commande en attente ou remboursée au complet n'en donne pas)
const PAYEES = ['PAID', 'PARTIALLY_PAID', 'PARTIALLY_REFUNDED'];

function init(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ambassadeurs (
      id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE, prenom TEXT NOT NULL, nom TEXT NOT NULL,
      courriel TEXT NOT NULL UNIQUE, telephone TEXT, adresse TEXT, hash TEXT,
      reinit TEXT, reinit_exp INTEGER, actif INTEGER NOT NULL DEFAULT 1, clics INTEGER NOT NULL DEFAULT 0,
      cree_le TEXT NOT NULL DEFAULT (datetime('now')), derniere_connexion TEXT, note TEXT);
    CREATE TABLE IF NOT EXISTS amb_echanges (
      id INTEGER PRIMARY KEY, amb_id INTEGER NOT NULL, points REAL NOT NULL, code TEXT,
      type TEXT NOT NULL DEFAULT 'echange', note TEXT, qui TEXT, cree_le TEXT NOT NULL DEFAULT (datetime('now')));
  `);
}

const norm = (c) => String(c || '').trim().toLowerCase();
const sha = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const arrondi = (x) => Math.round(x * 100) / 100;

function hacher(mdp) {
  const sel = crypto.randomBytes(16);
  return sel.toString('hex') + ':' + crypto.scryptSync(String(mdp), sel, 32).toString('hex');
}
function verifier(mdp, stocke) {
  if (!stocke || !stocke.includes(':')) return false;
  const [sel, h] = stocke.split(':');
  const a = crypto.scryptSync(String(mdp), Buffer.from(sel, 'hex'), 32); const b = Buffer.from(h, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Code lisible : prénom en majuscules sans accents + 3 caractères (ex. MARIE7K2) */
function nouveauCode(db, prenom) {
  const base = String(prenom || 'AMB').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 8) || 'AMB';
  const alpha = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  for (let i = 0; i < 50; i++) {
    let s = ''; for (let k = 0; k < 3; k++) s += alpha[crypto.randomInt(alpha.length)];
    const code = base + s;
    if (!db.prepare('SELECT 1 FROM ambassadeurs WHERE code = ?').get(code)) return code;
  }
  throw new Error('Code impossible à créer.');
}

function inscrire(db, f) {
  const prenom = String(f.prenom || '').trim(); const nom = String(f.nom || '').trim();
  const courriel = norm(f.courriel); const telephone = String(f.telephone || '').trim();
  if (!prenom || !nom) throw new Error('Votre prénom et votre nom, s’il vous plaît.');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(courriel)) throw new Error('Ce courriel ne semble pas valide.');
  if (telephone.replace(/\D/g, '').length < 10) throw new Error('Votre numéro de téléphone, avec l’indicatif régional.');
  if (String(f.mdp || '').length < 8) throw new Error('Choisissez un mot de passe d’au moins 8 caractères.');
  if (db.prepare('SELECT 1 FROM ambassadeurs WHERE courriel = ?').get(courriel)) throw new Error('Ce courriel est déjà inscrit. Connectez-vous à votre portail.');
  const code = nouveauCode(db, prenom);
  const r = db.prepare('INSERT INTO ambassadeurs (code, prenom, nom, courriel, telephone, adresse, hash) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(code, prenom, nom, courriel, telephone, String(f.adresse || '').trim() || null, hacher(f.mdp));
  return parId(db, Number(r.lastInsertRowid));
}

function parId(db, id) { return db.prepare('SELECT * FROM ambassadeurs WHERE id = ?').get(id); }
function parCode(db, code) { return db.prepare('SELECT * FROM ambassadeurs WHERE code = ? COLLATE NOCASE').get(String(code || '').trim()); }
function parCourriel(db, courriel) { return db.prepare('SELECT * FROM ambassadeurs WHERE courriel = ? AND actif = 1').get(norm(courriel)); }
function connecter(db, courriel, mdp) {
  const a = db.prepare('SELECT * FROM ambassadeurs WHERE courriel = ? AND actif = 1').get(norm(courriel));
  if (!a || !verifier(mdp, a.hash)) return null;
  db.prepare("UPDATE ambassadeurs SET derniere_connexion = datetime('now') WHERE id = ?").run(a.id);
  return a;
}
/** Lien pour choisir un nouveau mot de passe : 7 jours quand l'équipe le donne, 24 h quand l'ambassadeur le demande lui-même */
function lienReinit(db, id, heures = 168) {
  const t = crypto.randomBytes(24).toString('base64url');
  db.prepare('UPDATE ambassadeurs SET reinit = ?, reinit_exp = ? WHERE id = ?').run(sha(t), Date.now() + heures * 3600e3, id);
  return t;
}
function parReinit(db, t) {
  if (!t) return null;
  const a = db.prepare('SELECT * FROM ambassadeurs WHERE reinit = ? AND actif = 1').get(sha(t));
  return a && a.reinit_exp > Date.now() ? a : null;
}
function definirMdp(db, id, mdp) { db.prepare('UPDATE ambassadeurs SET hash = ?, reinit = NULL, reinit_exp = NULL WHERE id = ?').run(hacher(mdp), id); }
function activer(db, id, actif) { db.prepare('UPDATE ambassadeurs SET actif = ? WHERE id = ?').run(actif ? 1 : 0, id); }
function clic(db, code) { db.prepare('UPDATE ambassadeurs SET clics = clics + 1 WHERE code = ? COLLATE NOCASE').run(code); }

/** Commandes attribuées à un ambassadeur (lien ou attribution manuelle), avec les points de chacune */
function ventes(db, a, taux = TAUX_DEFAUT) {
  const rows = db.prepare(`SELECT numero, cree_le, date, canal, client, courriel, sous_total, rembourse, annule, statut, ambassadeur, ambassadeur_manuel
    FROM ventes WHERE COALESCE(NULLIF(ambassadeur_manuel, ''), ambassadeur) = ? COLLATE NOCASE ORDER BY cree_le DESC`).all(a.code);
  return rows.map((v) => {
    const soiMeme = norm(v.courriel) && norm(v.courriel) === norm(a.courriel);
    const compte = !v.annule && PAYEES.includes(String(v.statut || '').toUpperCase()) && !soiMeme;
    const raison = v.annule ? 'Commande annulée' : soiMeme ? 'Votre propre achat' : !PAYEES.includes(String(v.statut || '').toUpperCase()) ? (String(v.statut).toUpperCase() === 'REFUNDED' ? 'Remboursée' : 'Paiement en attente') : '';
    return { ...v, montant: v.sous_total, points: compte ? arrondi(v.sous_total * taux) : 0, raison };
  });
}
/** Les achats de l'ambassadeur lui-même (par son courriel) */
function mesCommandes(db, a) {
  return db.prepare('SELECT numero, date, sous_total, annule, statut, lignes FROM ventes WHERE courriel = ? ORDER BY cree_le DESC LIMIT 50').all(norm(a.courriel))
    .map((v) => ({ ...v, lignes: JSON.parse(v.lignes || '[]') }));
}
function echanges(db, id) { return db.prepare('SELECT * FROM amb_echanges WHERE amb_id = ? ORDER BY id DESC').all(id); }
function bilan(db, a, taux = TAUX_DEFAUT) {
  const vs = ventes(db, a, taux);
  const gagnes = arrondi(vs.reduce((s, v) => s + v.points, 0));
  const ex = echanges(db, a.id);
  const utilises = arrondi(ex.filter((e) => e.type === 'echange').reduce((s, e) => s + e.points, 0));
  const ajustes = arrondi(ex.filter((e) => e.type === 'ajustement').reduce((s, e) => s + e.points, 0));
  const ventesTotal = arrondi(vs.filter((v) => v.points > 0).reduce((s, v) => s + v.montant, 0));
  return { ventes: vs, echanges: ex, gagnes, utilises, ajustes, solde: arrondi(gagnes + ajustes - utilises), ventesTotal, n: vs.filter((v) => v.points > 0).length };
}

/** Ajout ou retrait de points par l'équipe (ex. vente à la caisse, geste commercial) */
function ajuster(db, id, points, note, qui) {
  const p = arrondi(Number(String(points).replace(',', '.')));
  if (!p) throw new Error('Indiquez un nombre de points (négatif pour en retirer).');
  db.prepare("INSERT INTO amb_echanges (amb_id, points, type, note, qui) VALUES (?, ?, 'ajustement', ?, ?)").run(id, p, String(note || '').slice(0, 200), qui || '');
}
/** Relier une commande à un ambassadeur à la main (ou la détacher avec un code vide) */
function attribuer(db, numero, code) {
  const n = String(numero || '').trim().toUpperCase().replace(/^#/, '');
  const v = db.prepare('SELECT numero FROM ventes WHERE UPPER(numero) = ?').get(n);
  if (!v) throw new Error(`Commande ${n} introuvable. Elle apparaît ici après la synchronisation Shopify (aux 15 minutes).`);
  if (code && !parCode(db, code)) throw new Error('Ambassadeur introuvable.');
  db.prepare('UPDATE ventes SET ambassadeur_manuel = ? WHERE numero = ?').run(code ? parCode(db, code).code : '', v.numero);
  return v.numero;
}

/** Échange : crée un code Shopify à usage unique (montant fixe) et retire les points du solde */
async function echanger(db, a, points, gql, { taux = TAUX_DEFAUT, mois = 12, collection = '' } = {}) {
  const b = bilan(db, a, taux);
  const p = Math.floor(Number(String(points || '').replace(',', '.')) || 0);
  if (p < MIN_ECHANGE) throw new Error(`L’échange se fait à partir de ${MIN_ECHANGE} points.`);
  if (p > Math.floor(b.solde)) throw new Error(`Votre solde est de ${Math.floor(b.solde)} points.`);
  const alpha = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let s = ''; for (let k = 0; k < 6; k++) s += alpha[crypto.randomInt(alpha.length)];
  const code = `AMB-${a.code}-${s}`;
  const fin = new Date(Date.now() + mois * 30.5 * 24 * 3600e3).toISOString();
  const d = await gql(`mutation($d: DiscountCodeBasicInput!){ discountCodeBasicCreate(basicCodeDiscount: $d){ codeDiscountNode{ id } userErrors{ field message } } }`, { d: {
    title: `Points ambassadeur · ${a.prenom} ${a.nom} · ${p} $`, code, startsAt: new Date().toISOString(), endsAt: fin,
    customerSelection: { all: true }, usageLimit: 1, appliesOncePerCustomer: true,
    combinesWith: { orderDiscounts: false, productDiscounts: false, shippingDiscounts: true },
    customerGets: { value: { discountAmount: { amount: String(p), appliesOnEachItem: false } }, items: /^gid:\/\/shopify\/Collection\/\d+$/.test(collection) ? { collections: { add: [collection] } } : { all: true } },
  } });
  const err = d.discountCodeBasicCreate.userErrors;
  if (err && err.length) throw new Error('Shopify : ' + err.map((e) => e.message).join(' · '));
  db.prepare("INSERT INTO amb_echanges (amb_id, points, code, type, note) VALUES (?, ?, ?, 'echange', ?)").run(a.id, p, code, `Valable jusqu’au ${fin.slice(0, 10)}`);
  return { code, points: p, fin: fin.slice(0, 10) };
}

function liste(db, taux = TAUX_DEFAUT) {
  return db.prepare('SELECT * FROM ambassadeurs ORDER BY actif DESC, cree_le DESC').all().map((a) => ({ ...a, b: bilan(db, a, taux) }));
}

module.exports = { init, inscrire, parId, parCode, parCourriel, connecter, lienReinit, parReinit, definirMdp, activer, clic, ventes, mesCommandes, echanges, bilan, ajuster, attribuer, echanger, liste, TAUX_DEFAUT, MIN_ECHANGE };
