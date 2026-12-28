// Accès de l'équipe : utilisateurs, rôles, invitations et journal (qui fait quoi).
'use strict';
const crypto = require('node:crypto');

const ROLES = {
  admin: { nom: 'Administrateur', desc: 'Tout, y compris les réglages et les accès' },
  equipe: { nom: 'Équipe', desc: 'Réserve, modifie et annule ; pas de réglages ni d’accès' },
  soutien: { nom: 'Soutien', desc: 'Voit tout, ne change rien' },
};

function init(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS utilisateurs (
      id INTEGER PRIMARY KEY, nom TEXT NOT NULL, courriel TEXT NOT NULL UNIQUE, role TEXT NOT NULL,
      hash TEXT, actif INTEGER NOT NULL DEFAULT 1,
      invitation TEXT, invitation_exp INTEGER,
      cree_le TEXT NOT NULL DEFAULT (datetime('now')), derniere_connexion TEXT);
    CREATE TABLE IF NOT EXISTS journal (
      id INTEGER PRIMARY KEY, quand TEXT NOT NULL DEFAULT (datetime('now')),
      qui TEXT NOT NULL, role TEXT, action TEXT NOT NULL, detail TEXT);
    CREATE INDEX IF NOT EXISTS idx_journal_quand ON journal(quand);
  `);
}

const norm = (c) => String(c || '').trim().toLowerCase();
const sha = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

function hacher(mdp) {
  const sel = crypto.randomBytes(16);
  const h = crypto.scryptSync(String(mdp), sel, 32);
  return sel.toString('hex') + ':' + h.toString('hex');
}
function verifierMdp(mdp, stocke) {
  if (!stocke || !stocke.includes(':')) return false;
  const [sel, h] = stocke.split(':');
  const a = crypto.scryptSync(String(mdp), Buffer.from(sel, 'hex'), 32);
  const b = Buffer.from(h, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function liste(db) { return db.prepare('SELECT * FROM utilisateurs ORDER BY actif DESC, nom').all(); }
function parId(db, id) { return db.prepare('SELECT * FROM utilisateurs WHERE id = ?').get(id); }

/** Crée un accès (ou relance l'invitation) ; retourne le jeton d'invitation en clair, à mettre dans le lien */
function inviter(db, { nom, courriel, role }) {
  if (!ROLES[role]) throw new Error('Rôle inconnu.');
  const c = norm(courriel);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(c)) throw new Error('Courriel invalide.');
  const jeton = crypto.randomBytes(24).toString('base64url');
  const exp = Date.now() + 7 * 24 * 3600e3;
  const ex = db.prepare('SELECT id FROM utilisateurs WHERE courriel = ?').get(c);
  if (ex) db.prepare('UPDATE utilisateurs SET nom = ?, role = ?, actif = 1, invitation = ?, invitation_exp = ? WHERE id = ?').run(String(nom).trim(), role, sha(jeton), exp, ex.id);
  else db.prepare('INSERT INTO utilisateurs (nom, courriel, role, invitation, invitation_exp) VALUES (?, ?, ?, ?, ?)').run(String(nom).trim(), c, role, sha(jeton), exp);
  return jeton;
}
function parInvitation(db, jeton) {
  if (!jeton) return null;
  const u = db.prepare('SELECT * FROM utilisateurs WHERE invitation = ? AND actif = 1').get(sha(jeton));
  return u && u.invitation_exp > Date.now() ? u : null;
}
function definirMdp(db, id, mdp) {
  db.prepare('UPDATE utilisateurs SET hash = ?, invitation = NULL, invitation_exp = NULL WHERE id = ?').run(hacher(mdp), id);
}
function connecter(db, courriel, mdp) {
  const u = db.prepare('SELECT * FROM utilisateurs WHERE courriel = ? AND actif = 1').get(norm(courriel));
  if (!u || !verifierMdp(mdp, u.hash)) return null;
  db.prepare("UPDATE utilisateurs SET derniere_connexion = datetime('now') WHERE id = ?").run(u.id);
  return u;
}
function changerRole(db, id, role) { if (ROLES[role]) db.prepare('UPDATE utilisateurs SET role = ? WHERE id = ?').run(role, id); }
function activer(db, id, actif) { db.prepare('UPDATE utilisateurs SET actif = ?, invitation = NULL WHERE id = ?').run(actif ? 1 : 0, id); }

function noter(db, qui, action, detail) {
  db.prepare('INSERT INTO journal (qui, role, action, detail) VALUES (?, ?, ?, ?)').run(qui.nom, qui.role, action, detail ? String(detail).slice(0, 1000) : null);
}
function lireJournal(db, { qui = '', limite = 300 } = {}) {
  return qui ? db.prepare('SELECT * FROM journal WHERE qui = ? ORDER BY id DESC LIMIT ?').all(qui, limite)
    : db.prepare('SELECT * FROM journal ORDER BY id DESC LIMIT ?').all(limite);
}

// Noms lisibles des actions, par adresse
const ACTIONS = {
  '/equipe/soins/vente': 'Soin : comment il a été vendu',
  '/equipe/parcours/ajouter': 'Parcours vendu hors Shopify (numéro SP)',
  '/equipe/parcours/rabais': 'Rabais d’un achat échu appliqué (numéro SP)',
  '/equipe/offre-fidelite': 'Offre fidélité de 24 heures envoyée', '/equipe/offre-fidelite/retirer': 'Offre fidélité retirée',
  '/equipe/ressenti': 'Ressenti noté (0 à 10)', '/equipe/ressenti/accord': 'Accord pour le ressenti noté ou retiré',
  '/equipe/reserver': 'Réservation ajoutée', '/equipe/modifier': 'Réservation modifiée', '/equipe/annuler': 'Réservation annulée ou absence', '/equipe/retablir': 'Réservation remise', '/equipe/prospects/note': 'Note sur un prospect', '/equipe/prospects/suivi': 'Suivi d’un prospect', '/equipe/prospects/importer/confirmer': 'Import de prospects',
  '/equipe/jour': 'Journée bloquée ou note', '/equipe/clients/ajuster': 'Forfait d’une cliente poinçonné ou corrigé', '/equipe/clients/courriel': 'Courriel envoyé à une cliente', '/equipe/clients/living': 'Contenu Living modifié', '/equipe/operations/ajouter': 'Opération ajoutée à une journée', '/equipe/operations/retirer': 'Opération retirée d’une journée', '/equipe/reglages': 'Réglages modifiés', '/equipe/importer': 'Import',
  '/equipe/soins/ajouter': 'Soin ajouté', '/equipe/soins/assigner': 'Thérapeute assignée', '/equipe/soins/annuler': 'Soin annulé', '/equipe/soins/groupe': 'Soins donnés à une thérapeute',
  '/equipe/achats/modifier': 'Achat modifié', '/equipe/achats/regles': 'Règles des achats modifiées', '/equipe/achats/completer': 'Achat complété',
  '/equipe/achats/synchro': 'Synchronisation des achats', '/equipe/achats/importer': 'Import des achats', '/equipe/avis-test': 'Courriel d’essai',
  '/equipe/inventaire/reception': 'Inventaire : réception', '/equipe/inventaire/compte': 'Inventaire : compte', '/equipe/inventaire/plats': 'Inventaire : réglages des plats',
  '/equipe/acces/ajouter': 'Accès ajouté', '/equipe/confirmation': 'Confirmation envoyée au client', '/equipe/courriels/modifier': 'Modèle de courriel modifié', '/equipe/indicateurs/maj': 'Indicateurs mis à jour', '/equipe/stations': 'Stations NOVA saisies', '/equipe/capacites': 'Capacité modifiée', '/equipe/acces/modifier': 'Accès modifié', '/equipe/ambassadeurs/modifier': 'Ambassadeur modifié', '/equipe/ambassadeurs/attribuer': 'Commande reliée à un ambassadeur', '/equipe/ambassadeurs/ajuster': 'Points d’ambassadeur ajustés', '/equipe/ambassadeurs/reglages': 'Réglages des ambassadeurs', '/equipe/courriels': 'Courriel modifié',
};
// Champs résumés dans le journal (jamais de mot de passe)
const CHAMPS = ['sujet', 'modele', 'numero', 'achat', 'quantite', 'titre', 'heure', 'points', 'code', 'faire', 'taux', 'id', 'date', 'nom', 'commande', 'produit', 'etat', 'espace', 'personnes', 'type', 'duree', 'client', 'courriel', 'role', 'statut', 'bloque', 'note'];
function resume(f) {
  return CHAMPS.filter((k) => f[k] !== undefined && f[k] !== '').map((k) => `${k} : ${String(f[k]).slice(0, 80)}`).join(' · ');
}

/** Ce rôle peut-il faire cette action ? (GET = voir ; POST = changer) */
function permis(role, methode, p) {
  const adminSeul = /^\/equipe\/(reglages|acces|journal|importer|achats\/importer|achats\/regles|prospects\/importer|courriels|ambassadeurs\/|clients\/living)/.test(p);
  if (adminSeul && (methode !== 'GET' || /^\/equipe\/(acces|journal)/.test(p))) return role === 'admin';
  // V6.9 : rapport financier. Seule l'administratrice règle qui le reçoit ; le serveur vérifie la liste pour voir et s'envoyer le rapport.
  if (/^\/equipe\/rapport\/destinataires/.test(p)) return role === 'admin';
  if (/^\/equipe\/rapport(\/envoyer)?$/.test(p)) return true;
  if (methode === 'GET') return true;
  return role === 'admin' || role === 'equipe';
}

module.exports = { hacher, verifierMdp, ROLES, init, liste, parId, inviter, parInvitation, definirMdp, connecter, changerRole, activer, noter, lireJournal, ACTIONS, resume, permis };
