// V8.3 (Val, 25 déc. 2026) : les cadeaux des kits de départ Carbon Living.
// Quand une nouvelle ambassadrice a son kit Ankh ou Metatron, la plateforme des ambassadrices demande un code ici.
// Le cadeau devient un achat à 0 $ : la cliente réserve avec son code et son courriel dans « Réserver ma journée »,
// et l'équipe le voit dans la Base de données, la fiche Clients et la Journée.
'use strict';
const crypto = require('node:crypto');
const L = require('./logic');

const SOURCE = 'cadeau-carbon';
const MOIS_VALIDE = 12; // comme Momentum et Living
const KITS = {
  Ankh: { produit: 'ankhora-exploration', cadeau: 'Exploration' },
  Metatron: { produit: 'ankhora-signature', cadeau: 'Signature' },
};
const GROUPE = 'Nouvelle ambassadrice Carbon Living';
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'; // sans 0, O, 1, I, L : facile à recopier

const cleDe = (id) => `${SOURCE}:${id}`;
const lire = (db, id) => db.prepare('SELECT * FROM achats WHERE cle = ?').get(cleDe(id));

/** Clé partagée avec la plateforme des ambassadrices (Render, CLE_CADEAUX). Sans clé, personne n'entre. */
const branche = () => String(process.env.CLE_CADEAUX || '').trim().length >= 24;
function autorise(entete) {
  if (!branche()) return false;
  const h = (x) => crypto.createHash('sha256').update(String(x)).digest();
  return crypto.timingSafeEqual(h(String(entete || '').replace(/^Bearer\s+/i, '').trim()), h(process.env.CLE_CADEAUX.trim()));
}

function nouveauCode(db) {
  for (;;) {
    const code = 'KDO-' + Array.from({ length: 8 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('');
    if (!db.prepare('SELECT 1 FROM achats WHERE numero = ?').get(code)) return code;
  }
}
function dansMois(date, n) {
  const [a, m, j] = date.split('-').map(Number);
  const dernier = new Date(Date.UTC(a, m - 1 + n + 1, 0)).getUTCDate();
  return new Date(Date.UTC(a, m - 1 + n, Math.min(j, dernier))).toISOString().slice(0, 10);
}

/** Où en est le cadeau : a_reserver, reserve, venue, absente, expire ou annule */
function etat(db, a) {
  const r = db.prepare("SELECT date, statut FROM reservations WHERE ligne_id = ? AND statut IN ('confirmee', 'absent') ORDER BY date DESC LIMIT 1").get(a.ligne_id);
  const auj = L.today();
  const x = r ? (r.statut === 'absent' ? 'absente' : r.date < auj ? 'venue' : 'reserve')
    : a.statut === 'annule' ? 'annule' : a.utilise >= a.quantite ? 'venue' : a.statut !== 'actif' || (a.echeance && a.echeance < auj) ? 'expire' : 'a_reserver';
  return { id: a.cle.slice(SOURCE.length + 1), code: a.numero, etat: x, date: r ? r.date : null, echeance: a.echeance };
}

/** Crée le cadeau. La même demande répétée redonne toujours le même code ; un courriel ou un nom corrigé est mis à jour. */
function creer(db, d) {
  const id = String(d.id || ''); const k = KITS[d.kit];
  const courriel = String(d.courriel || '').trim().toLowerCase(); const nom = String(d.nom || '').trim().slice(0, 120);
  if (!/^[a-z0-9-]{1,40}$/.test(id)) throw new Error('Numéro d’inscription invalide.');
  if (!k) throw new Error('Ce kit ne comprend pas de cadeau.');
  if (!nom || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(courriel)) throw new Error('Il manque le nom ou le courriel.');
  const deja = lire(db, id);
  if (deja) {
    db.prepare("UPDATE achats SET nom = ?, courriel = ?, maj_le = datetime('now') WHERE id = ?").run(nom, courriel, deja.id);
    return etat(db, lire(db, id));
  }
  const essai = id.startsWith('essai-');
  if (essai) for (const v of db.prepare("SELECT * FROM achats WHERE cle LIKE ? AND statut = 'actif'").all(cleDe('essai-%'))) annuler(db, v.cle.slice(SOURCE.length + 1));
  const auj = L.today();
  require('./achats').enregistrer(db, {
    cle: cleDe(id), source: SOURCE, numero: nouveauCode(db), groupe: GROUPE, nom, courriel,
    libelle: `${essai ? 'ESSAI · ' : ''}${k.cadeau} offerte · cadeau du kit ${d.kit} · nouvelle ambassadrice Carbon Living`,
    produit: k.produit, quantite: 1, montant: 0, date_achat: auj, echeance: dansMois(auj, MOIS_VALIDE),
  });
  return etat(db, lire(db, id));
}

/** Kit annulé ou remboursé : le code s'éteint s'il n'a pas servi. Une date déjà réservée reste, l'équipe tranche. */
function annuler(db, id) {
  const a = lire(db, id);
  if (!a) return null;
  require('./achats').lier(db);
  const libre = ['a_reserver', 'expire', 'annule'].includes(etat(db, a).etat);
  const note = 'Kit annulé ou remboursé chez Carbon Living';
  if (libre) db.prepare("UPDATE achats SET statut = 'annule', maj_le = datetime('now') WHERE id = ?").run(a.id);
  else if (!String(a.note || '').includes(note)) db.prepare("UPDATE achats SET note = ?, maj_le = datetime('now') WHERE id = ?").run([a.note, `${note} : à voir avec Val`].filter(Boolean).join(' · '), a.id);
  return { ...etat(db, lire(db, id)), annule: libre };
}

function etats(db) {
  require('./achats').lier(db); // une réservation faite par l'équipe avec le code compte aussi
  return db.prepare('SELECT * FROM achats WHERE source = ? AND cle NOT LIKE ? ORDER BY id').all(SOURCE, cleDe('essai-%')).map((a) => etat(db, a));
}

module.exports = { SOURCE, KITS, MOIS_VALIDE, branche, autorise, creer, annuler, etats, etat, dansMois };
