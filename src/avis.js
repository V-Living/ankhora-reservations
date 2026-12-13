// Avis de réservation : événements Klaviyo (courriel à l'équipe, et plus tard au client).
'use strict';
const L = require('./logic');
const R = require('./repas');

const EQUIPE = process.env.AVIS_EQUIPE || 'hello@ankhora.care';
const BASE = process.env.BASE_URL || 'https://reservations.ankhora.care';

function configure() { return process.env.NODE_ENV !== 'test' && Boolean(process.env.KLAVIYO_API_KEY); }

/** Détails complets d'une réservation, prêts pour un courriel */
function details(db, id) {
  const r = db.prepare(`SELECT r.*, p.nom produit_nom, e.nom espace_nom FROM reservations r
    JOIN produits p ON p.handle = r.produit LEFT JOIN espaces e ON e.id = r.espace_id WHERE r.id = ?`).get(id);
  if (!r) return null;
  const repas = R.deReservation(db, id).map((x) => `${R.MOMENTS.find((m) => m.k === x.moment).nom} : ${x.choix}${x.quantite > 1 ? ' ×' + x.quantite : ''}`);
  const soins = db.prepare(`SELECT type, duree FROM soins WHERE reservation_id = ? AND statut = 'confirme'`).all(id).map((s) => `${s.type} ${s.duree} min`);
  const [prenom, ...reste] = String(r.nom).split(' ');
  return {
    reservation_id: r.id, commande: r.commande || '', prenom, nom: reste.join(' '), nom_complet: r.nom,
    courriel: r.courriel || '', telephone: r.telephone || '', date: r.date, date_texte: L.longDate(r.date),
    parcours: r.produit_nom, etat: r.etat || '', espace: r.espace_nom || '', personnes: r.personnes,
    soins: soins.join(', '), repas: repas.join(' · '), note: r.note || '', plage: r.plage || '',
    source: r.source === 'client' ? 'en ligne' : 'équipe', lien: `${BASE}/equipe?date=${r.date}`,
  };
}

async function evenement(metrique, courriel, proprietes) {
  const res = await fetch('https://a.klaviyo.com/api/events', {
    method: 'POST',
    headers: { Authorization: `Klaviyo-API-Key ${process.env.KLAVIYO_API_KEY}`, revision: '2025-10-15', 'Content-Type': 'application/vnd.api+json', Accept: 'application/vnd.api+json' },
    body: JSON.stringify({ data: { type: 'event', attributes: {
      metric: { data: { type: 'metric', attributes: { name: metrique } } },
      profile: { data: { type: 'profile', attributes: { email: courriel } } },
      properties: proprietes, unique_id: `${metrique}-${proprietes.reservation_id}-${Date.now()}`,
    } } }),
  });
  if (!res.ok) throw new Error(`Klaviyo ${res.status} ${(await res.text()).slice(0, 200)}`);
}

/** Après une réservation en ligne : avis à l'équipe (+ événement client pour le futur courriel de confirmation) */
async function nouvelleReservation(db, id) {
  if (!configure()) return;
  const d = details(db, id);
  if (!d) return;
  try {
    await evenement('Ankhora · Nouvelle réservation', EQUIPE, d);
  } catch (e) { console.error('Avis Klaviyo :', e.message); }
}

/** Courriel d'essai à l'équipe, avec une réservation fictive */
async function essai() {
  if (!configure()) throw new Error('La variable KLAVIYO_API_KEY est vide dans Render.');
  const d = {
    reservation_id: 0, commande: 'AK-ESSAI', prenom: 'Réservation', nom: 'test', nom_complet: 'Réservation test',
    courriel: EQUIPE, telephone: '', date: L.today(), date_texte: L.longDate(L.today()), parcours: 'Ankhora Signature',
    etat: 'Clarté mentale', espace: 'L’Expansive', personnes: 1, soins: 'Crânio-sensoriel 45 min', repas: 'Dîner : Poké saumon',
    note: 'Ceci est un essai, rien n’a été réservé.', source: 'essai', lien: `${BASE}/equipe`,
  };
  await evenement('Ankhora · Nouvelle réservation', EQUIPE, d);
}

/** Courriel de confirmation au client (modèle de l'onglet Courriels). Retourne { ok, raison }. */
async function confirmationClient(db, id) {
  const C = require('./courriels');
  const c = C.composer(db, id);
  if (!c) return { ok: false, raison: 'Réservation introuvable.' };
  if (!c.actif) return { ok: false, raison: `Le modèle « ${C.modele(db, c.cle).nom} » n’est pas encore activé.` };
  if (!c.courriel) return { ok: false, raison: 'Pas de courriel pour ce client.' };
  if (!configure()) return { ok: false, raison: 'Klaviyo n’est pas branché.' };
  try {
    await evenement('Ankhora · Confirmation de réservation', c.courriel, { reservation_id: id, sujet: c.sujet, corps_html: c.html, prenom: String(c.nom).split(' ')[0] });
    db.prepare("UPDATE reservations SET confirmation_le = datetime('now') WHERE id = ?").run(id);
    return { ok: true };
  } catch (e) { return { ok: false, raison: e.message }; }
}
/** Essai d'un modèle à l'adresse de l'équipe */
async function essaiModele(sujet, html) {
  if (!configure()) throw new Error('La variable KLAVIYO_API_KEY est vide dans Render.');
  await evenement('Ankhora · Confirmation de réservation', EQUIPE, { reservation_id: 0, sujet: '[Essai] ' + sujet, corps_html: html, prenom: 'Essai' });
}

/** Ambassadeurs : avis à l'équipe et événement de bienvenue (pour un flow Klaviyo, si on en crée un) */
async function nouvelAmbassadeur(a, lienPortail, lienAffiliation) {
  if (!configure()) return;
  const props = { reservation_id: 'amb' + a.id, prenom: a.prenom, nom: a.nom, nom_complet: `${a.prenom} ${a.nom}`, courriel: a.courriel,
    telephone: a.telephone || '', code: a.code, lien_portail: lienPortail, lien_affiliation: lienAffiliation, lien: `${BASE}/equipe/ambassadeurs` };
  try { await evenement('Ankhora · Nouvel ambassadeur', EQUIPE, props); } catch (e) { console.error('Avis Klaviyo :', e.message); }
  try { await evenement('Ankhora · Bienvenue ambassadeur', a.courriel, props); } catch (e) { console.error('Avis Klaviyo :', e.message); }
}

module.exports = { nouvelAmbassadeur, confirmationClient, essaiModele, details, nouvelleReservation, configure, essai, EQUIPE };
