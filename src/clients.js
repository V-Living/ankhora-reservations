// V6.2 (Valérie, 16 déc. 2026) : « Mon espace » des clientes et onglet Clients de l'équipe.
// - Une cliente crée son compte avec le courriel de ses achats : on lui envoie un lien pour choisir son mot de passe
//   (le lien prouve que le courriel est à elle). Tous ses achats s'y rattachent par ce courriel.
// - Momentum = carte partageable de 10, 20 ou 40 stations, poinçonnée à chaque visite
//   (Découverte 1 station, Exploration 2, Signature 4, par personne).
// - Living = abonnement annuel personnel : 4 Signatures + 4 Explorations + 8 coachings de 45 min par année
//   (Valérie, 16 déc. 2026 : « Living, c'est 4 Signatures, 4 Explorations »).
// - Momentum et Living valent 12 mois après l'achat, sauf si l'équipe a mis une autre échéance.
'use strict';
const crypto = require('crypto');
const L = require('./logic');

const plat = (x) => String(x || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const chiffres = (x) => String(x || '').replace(/\D/g, '');
const norm = (c) => String(c || '').trim().toLowerCase();
const sha = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

function init(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS clients (
      id INTEGER PRIMARY KEY AUTOINCREMENT, courriel TEXT NOT NULL UNIQUE, hash TEXT,
      reinit TEXT, reinit_exp INTEGER, cree_le TEXT NOT NULL DEFAULT (datetime('now')), derniere_connexion TEXT);
    CREATE TABLE IF NOT EXISTS consommations (
      id INTEGER PRIMARY KEY AUTOINCREMENT, achat_id INTEGER NOT NULL, type TEXT NOT NULL, -- stations | signature | exploration | coaching
      quantite INTEGER NOT NULL, date TEXT NOT NULL, note TEXT, qui TEXT, cree_le TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE INDEX IF NOT EXISTS idx_conso_achat ON consommations(achat_id);`);
}

// ---------- Ce que contient chaque achat ----------
const COUT = { 'ankhora-decouverte': 1, 'ankhora-exploration': 2, 'ankhora-signature': 4 };
const LIVING = { signature: 4, exploration: 4, coaching: 8 };
const NOMS = { stations: 'stations', signature: 'Signatures', exploration: 'Explorations', coaching: 'coachings' };

function genre(a) {
  const h = String(a.handle || a.produit || '');
  if (a.produit === 'carte-cadeau') return 'carte';
  if (h.startsWith('ankhora-momentum') || a.produit === 'ankhora-momentum') return 'momentum';
  if (h.startsWith('ankhora-living') || a.produit === 'ankhora-living') return 'living';
  return 'parcours';
}
function stationsCarte(a) {
  const m = String(`${a.variante || ''} ${a.libelle || ''}`).match(/(\d+)\s*stations?/i);
  return (m ? Number(m[1]) : 10) * Math.max(1, Number(a.quantite) || 1);
}
/** Échéance réelle : celle de l'équipe, sinon 12 mois après l'achat pour Momentum et Living */
function echeance(a) {
  if (a.echeance) return a.echeance;
  if (['momentum', 'living'].includes(genre(a)) && a.date_achat) return L.addDays(a.date_achat.slice(0, 10), 365);
  return null;
}
/** Réservations rattachées à un achat Momentum ou Living (ligne de l'achat ou ses lignes Découverte, Exploration, Signature) */
function reservationsDe(db, a) {
  if (!a.ligne_id) return [];
  return db.prepare(`SELECT * FROM reservations WHERE (ligne_id = ? OR ligne_id LIKE ?) AND statut IN ('confirmee', 'absent') ORDER BY date`).all(a.ligne_id, a.ligne_id + ':%');
}
const consos = (db, a) => db.prepare('SELECT * FROM consommations WHERE achat_id = ? ORDER BY date, id').all(a.id);

/** Soldes d'un achat Momentum ou Living. Une absence compte comme une visite faite (V5). */
function solde(db, a) {
  const g = genre(a);
  const res = reservationsDe(db, a);
  const aj = consos(db, a);
  const q = Math.max(1, Number(a.quantite) || 1);
  if (g === 'momentum') {
    const total = stationsCarte(a);
    const parRes = res.reduce((t, r) => t + (COUT[r.produit] || 0) * Math.max(1, Number(r.personnes) || 1), 0);
    const ajust = aj.filter((c) => c.type === 'stations').reduce((t, c) => t + c.quantite, 0);
    const utilise = parRes + ajust + (Number(a.utilise) || 0);
    return { genre: g, total, utilise, reste: Math.max(0, total - utilise), reservations: res, ajustements: aj };
  }
  if (g === 'living') {
    const out = { genre: g, reservations: res, ajustements: aj, compteurs: {} };
    for (const k of Object.keys(LIVING)) {
      const total = LIVING[k] * q;
      const parRes = k === 'coaching' ? 0 : res.filter((r) => r.produit === 'ankhora-' + k).length;
      const ajust = aj.filter((c) => c.type === k).reduce((t, c) => t + c.quantite, 0);
      out.compteurs[k] = { total, utilise: parRes + ajust, reste: Math.max(0, total - parRes - ajust) };
    }
    out.reste = out.compteurs.signature.reste + out.compteurs.exploration.reste;
    return out;
  }
  return null;
}

/**
 * Lignes réservables d'un achat Momentum ou Living, pour la réservation en ligne (même forme que Shopify).
 * Momentum : une ligne par profondeur, selon les stations qui restent. Living : Signature et Exploration, une personne à la fois.
 * La quantité compte aussi ce qui est déjà réservé sur la ligne, parce que la réservation en ligne soustrait ce qui y est réservé.
 */
function lignes(db, a) {
  const s = solde(db, a);
  if (!s) return null;
  const ech = echeance(a);
  const deja = (id) => db.prepare(`SELECT COALESCE(SUM(MAX(personnes, 1)), 0) n FROM reservations WHERE ligne_id = ? AND statut IN ('confirmee', 'absent')`).get(id).n;
  if (s.genre === 'momentum') {
    return Object.entries(COUT).filter(([h]) => L.produit(db, h)).map(([h, c]) => {
      const id = `${a.ligne_id}:m:${h}`;
      return { id, handle: h, titre: `Momentum · ${L.produit(db, h).nom} (${c} station${c > 1 ? 's' : ''} par personne)`, variante: 'Default Title',
        quantite: deja(id) + Math.floor(s.reste / c), echeance: ech, droit: { achat: a.id, genre: 'momentum', cout: c } };
    });
  }
  return ['signature', 'exploration'].filter((k) => L.produit(db, 'ankhora-' + k)).map((k) => {
    const id = `${a.ligne_id}:l:${k}`;
    return { id, handle: 'ankhora-' + k, titre: `Living · ${L.produit(db, 'ankhora-' + k).nom}`, variante: 'Default Title',
      quantite: deja(id) + s.compteurs[k].reste, echeance: ech, perso: true, droit: { achat: a.id, genre: 'living', type: k } };
  });
}
/** Juste avant d'enregistrer : reste-t-il assez de stations ou de visites ? (le solde a pu changer depuis l'ouverture de la page) */
function peutReserver(db, droit, personnes) {
  const a = db.prepare('SELECT * FROM achats WHERE id = ?').get(droit.achat);
  const s = a && solde(db, a);
  if (!s) return false;
  if (droit.genre === 'momentum') return s.reste >= droit.cout * Math.max(1, personnes);
  return s.compteurs[droit.type].reste >= 1 && personnes === 1;
}

// ---------- Comptes des clientes ----------
function parCourriel(db, c) { return db.prepare('SELECT * FROM clients WHERE courriel = ?').get(norm(c)); }
function parId(db, id) { return db.prepare('SELECT * FROM clients WHERE id = ?').get(id); }
const aDesAchats = (db, c) => Boolean(norm(c) && db.prepare("SELECT 1 FROM achats WHERE lower(courriel) = ? AND statut <> 'annule' LIMIT 1").get(norm(c)));

/** Lien pour créer ou changer son mot de passe (24 h). Retourne le jeton en clair, ou null si ce courriel n'a aucun achat. */
function lienAcces(db, courriel) {
  const c = norm(courriel);
  if (!aDesAchats(db, c)) return null;
  if (!parCourriel(db, c)) db.prepare('INSERT INTO clients (courriel) VALUES (?)').run(c);
  const t = crypto.randomBytes(24).toString('base64url');
  db.prepare('UPDATE clients SET reinit = ?, reinit_exp = ? WHERE courriel = ?').run(sha(t), Date.now() + 24 * 3600e3, c);
  return t;
}
function parJeton(db, t) {
  if (!t) return null;
  const c = db.prepare('SELECT * FROM clients WHERE reinit = ?').get(sha(t));
  return c && c.reinit_exp > Date.now() ? c : null;
}
function definirMdp(db, id, mdp, hacher) {
  db.prepare("UPDATE clients SET hash = ?, reinit = NULL, reinit_exp = NULL, derniere_connexion = datetime('now') WHERE id = ?").run(hacher(mdp), id);
}
function connecter(db, courriel, mdp, verifier) {
  const c = parCourriel(db, courriel);
  if (!c || !c.hash || !verifier(String(mdp || ''), c.hash)) return null;
  db.prepare("UPDATE clients SET derniere_connexion = datetime('now') WHERE id = ?").run(c.id);
  return c;
}

// ---------- Dossier d'une cliente (Mon espace et onglet Clients) ----------
/** Clé d'une cliente : son courriel, sinon son téléphone, sinon son nom */
function cle(x) {
  if (x.courriel) return norm(x.courriel);
  if (chiffres(x.telephone).length >= 7) return 'tel:' + chiffres(x.telephone).slice(-10);
  return 'nom:' + plat(x.nom);
}
function correspond(k, x) {
  if (k.startsWith('tel:')) return chiffres(x.telephone).slice(-10) === k.slice(4);
  if (k.startsWith('nom:')) return !x.courriel && plat(x.nom) === k.slice(4);
  return norm(x.courriel) === k;
}

/** Tout ce qu'on sait d'une cliente : achats avec ce qui reste, visites passées et à venir */
function dossier(db, k, AC) {
  const tous = db.prepare("SELECT a.*, p.nom produit_nom FROM achats a LEFT JOIN produits p ON p.handle = a.produit ORDER BY (a.date_achat IS NULL), a.date_achat DESC, a.id DESC").all();
  const achats = AC.avecReservations(db, tous.filter((a) => correspond(k, a))).map((a) => {
    const s = solde(db, a);
    const ech = echeance(a);
    const echu = a.statut === 'actif' && ech && ech < L.today();
    return { ...a, genre: genre(a), solde: s, echeanceReelle: ech, echu, reste: s ? s.reste : a.reste };
  });
  const lignesIds = new Set(achats.map((a) => a.ligne_id).filter(Boolean));
  const visites = db.prepare(`SELECT r.*, p.nom produit_nom FROM reservations r LEFT JOIN produits p ON p.handle = r.produit ORDER BY r.date DESC, r.id DESC`).all()
    .filter((r) => correspond(k, r) || (r.ligne_id && lignesIds.has(String(r.ligne_id).split(':')[0])));
  const soins = db.prepare(`SELECT s.*, t.nom therapeute FROM soins s LEFT JOIN therapeutes t ON t.id = s.therapeute_id WHERE s.statut IN ('confirme', 'attente', 'absent') ORDER BY s.date DESC`).all()
    .filter((s) => (s.commande && achats.some((a) => a.numero === String(s.commande).toUpperCase())) || (s.reservation_id && visites.some((v) => v.id === s.reservation_id)));
  const ref = achats.find((a) => a.nom) || visites.find((v) => v.nom) || {};
  const auj = L.today();
  return {
    cle: k, nom: ref.nom || '', courriel: (achats.find((a) => a.courriel) || visites.find((v) => v.courriel) || {}).courriel || '',
    telephone: (achats.find((a) => a.telephone) || visites.find((v) => v.telephone) || {}).telephone || '',
    achats, soins,
    aVenir: visites.filter((v) => v.statut === 'confirmee' && v.date >= auj).sort((a, b) => a.date.localeCompare(b.date)),
    passees: visites.filter((v) => v.date < auj || v.statut !== 'confirmee'),
    living: achats.find((a) => a.genre === 'living' && a.statut === 'actif' && !a.echu) || null,
    total: achats.filter((a) => a.statut !== 'annule').reduce((t, a) => t + (Number(a.montant) || 0), 0),
  };
}

/** Recherche de clientes pour l'onglet Clients : par nom, courriel ou téléphone, dans les achats et les réservations */
function chercher(db, q) {
  const t = plat(q); const tel = chiffres(q);
  const groupes = new Map();
  const ajouter = (x, quoi) => {
    const k = cle(x);
    if (!groupes.has(k)) groupes.set(k, { cle: k, nom: x.nom || '', courriel: x.courriel || '', telephone: x.telephone || '', achats: 0, visites: 0, derniere: '' });
    const g = groupes.get(k);
    if (!g.nom && x.nom) g.nom = x.nom;
    if (!g.telephone && x.telephone) g.telephone = x.telephone;
    g[quoi]++;
    const d = quoi === 'visites' ? x.date : (x.date_achat || '');
    if (d > g.derniere) g.derniere = d;
  };
  for (const a of db.prepare("SELECT nom, courriel, telephone, date_achat FROM achats WHERE statut <> 'annule' AND produit IS NOT 'carte-cadeau'").all()) ajouter(a, 'achats');
  for (const r of db.prepare("SELECT nom, courriel, telephone, date FROM reservations WHERE statut <> 'annulee'").all()) ajouter(r, 'visites');
  let out = [...groupes.values()];
  if (t.length >= 2 || tel.length >= 4) {
    const mots = t.split(/\s+/).filter(Boolean);
    out = out.filter((g) => (mots.length && mots.every((m) => plat(`${g.nom} ${g.courriel}`).includes(m))) || (tel.length >= 4 && chiffres(g.telephone).includes(tel)));
  }
  const comptes = new Set(db.prepare('SELECT courriel FROM clients WHERE hash IS NOT NULL').all().map((c) => c.courriel));
  return out.map((g) => ({ ...g, compte: comptes.has(g.cle) })).sort((a, b) => b.derniere.localeCompare(a.derniere));
}

function ajuster(db, achatId, type, quantite, note, qui) {
  if (!['stations', 'signature', 'exploration', 'coaching'].includes(type)) throw new Error('Type inconnu.');
  const n = Math.trunc(Number(quantite));
  if (!n || Math.abs(n) > 100) throw new Error('Indiquez un nombre, par exemple 1, ou -1 pour corriger.');
  db.prepare('INSERT INTO consommations (achat_id, type, quantite, date, note, qui) VALUES (?, ?, ?, ?, ?, ?)').run(achatId, type, n, L.today(), String(note || '').trim().slice(0, 300) || null, qui || null);
}

module.exports = { init, genre, solde, lignes, peutReserver, echeance, stationsCarte, parCourriel, parId, aDesAchats, lienAcces, parJeton, definirMdp, connecter, cle, dossier, chercher, ajuster, COUT, LIVING, NOMS };
