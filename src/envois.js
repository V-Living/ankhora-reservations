// V6.6 : courriels aux clientes envoyés par le tableau (après l'achat, et à la main depuis la fiche), avec leur historique.
'use strict';

const BASE = () => process.env.BASE_URL || 'https://reservations.ankhora.care';
const DEBUT = 'apres_achat:__debut';

function init(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS envois (
    id INTEGER PRIMARY KEY AUTOINCREMENT, cle TEXT NOT NULL UNIQUE, type TEXT NOT NULL, numero TEXT, courriel TEXT,
    sujet TEXT, statut TEXT NOT NULL DEFAULT 'envoye', qui TEXT, quand TEXT NOT NULL DEFAULT (datetime('now')))`);
}

/** Les articles d'une commande, regroupés */
function commande(db, numero) {
  const rows = db.prepare("SELECT * FROM achats WHERE numero = ? AND statut <> 'annule' ORDER BY id").all(numero);
  if (!rows.length) return null;
  const r0 = rows.find((r) => r.nom) || rows[0];
  return {
    numero, rows, courriel: (rows.find((r) => r.courriel) || {}).courriel || '', nom: r0.nom || '',
    cartesSeulement: rows.every((r) => r.produit === 'carte-cadeau'),
  };
}

/** Valeurs du modèle « Après l'achat » pour une commande */
function valeurs(db, numero) {
  const c = commande(db, numero);
  if (!c) return null;
  const prenom = String(c.nom || '').split(' ')[0];
  return {
    c,
    v: {
      prenom: prenom && !prenom.includes('@') ? prenom : '', commande: numero,
      // V8.6 : une promo (4 saisons, 2 personnes) compte déjà ses journées dans son nom : pas de « × 4 »
      achat: c.rows.map((r) => `- ${r.libelle || r.produit || 'Achat'}${r.quantite > 1 && !require('./shopify').promoDuTitre(r.libelle, r.variante) ? ' × ' + r.quantite : ''}`).join('\n'),
      lien_espace: `${BASE()}/mon-espace`, lien_reserver: `${BASE()}/reserver`,
    },
  };
}

/** { sujet, corps } du modèle, rempli pour cette commande (texte modifiable avant l'envoi) */
function brouillon(db, C, cle, numero, nom) {
  const prenom = String(nom || '').split(' ')[0];
  if (cle === 'libre') return { sujet: 'Un mot de l’équipe Ankhora', corps: `Bonjour ${prenom},\n\n\n\nAu plaisir de vous recevoir,\nL’équipe Ankhora` };
  const m = C.modele(db, cle);
  const x = numero ? valeurs(db, numero) : null;
  if (!m || !x) return null;
  return { sujet: C.remplir(m.sujet, x.v), corps: C.remplir(m.corps, x.v).replace(/^Bonjour ,/, 'Bonjour,') };
}

function noter(db, e) {
  db.prepare('INSERT OR IGNORE INTO envois (cle, type, numero, courriel, sujet, statut, qui) VALUES (@cle, @type, @numero, @courriel, @sujet, @statut, @qui)')
    .run({ numero: null, courriel: null, sujet: null, statut: 'envoye', qui: null, ...e });
}

/**
 * Après chaque synchro : courriel « Après l'achat » à chaque nouvelle commande ankhora.care.
 * La toute première fois, les commandes déjà là sont seulement notées (aucun courriel ne part pour elles).
 * envoyer(courriel, cle, { sujet, html }) doit retourner true si le courriel est parti.
 */
async function apresAchat(db, C, envoyer) {
  const numeros = db.prepare("SELECT DISTINCT numero FROM achats WHERE source = 'ankhora' AND statut <> 'annule' AND numero IS NOT NULL").all().map((r) => r.numero);
  if (!db.prepare('SELECT 1 FROM envois WHERE cle = ?').get(DEBUT)) {
    for (const n of numeros) noter(db, { cle: 'apres_achat:' + n, type: 'apres_achat', numero: n, statut: 'avant_v66' });
    noter(db, { cle: DEBUT, type: 'apres_achat', statut: 'debut' });
    return { envoyes: 0, notes: numeros.length };
  }
  const m = C.modele(db, 'apres_achat');
  if (!m || !m.actif) return { envoyes: 0, inactif: true };
  let envoyes = 0;
  for (const n of numeros) {
    if (db.prepare('SELECT 1 FROM envois WHERE cle = ?').get('apres_achat:' + n)) continue;
    const x = valeurs(db, n);
    if (!x || !x.c.courriel) continue;
    if (x.c.cartesSeulement) { noter(db, { cle: 'apres_achat:' + n, type: 'apres_achat', numero: n, courriel: x.c.courriel, statut: 'carte_cadeau' }); continue; }
    const b = brouillon(db, C, 'apres_achat', n);
    const html = C.page(b.sujet, C.enHtml(b.corps));
    if (await envoyer(x.c.courriel, 'apres-achat-' + n, { sujet: b.sujet, html })) {
      noter(db, { cle: 'apres_achat:' + n, type: 'apres_achat', numero: n, courriel: x.c.courriel, sujet: b.sujet, qui: 'automatique' });
      envoyes++;
    }
  }
  return { envoyes };
}

/** Historique des courriels d'une cliente (par courriel) */
function historique(db, courriel) {
  if (!courriel) return [];
  return db.prepare("SELECT * FROM envois WHERE lower(courriel) = lower(?) AND statut NOT IN ('debut') ORDER BY quand DESC, id DESC LIMIT 50").all(courriel);
}

module.exports = { init, commande, valeurs, brouillon, noter, apresAchat, historique };
