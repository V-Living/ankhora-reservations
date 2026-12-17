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

/** Courriel d'ambassadeur, mis en page comme les confirmations (signé L'équipe Ankhora) */
function bouton(lien, texte) {
  return `<p style="margin:22px 0"><a href="${lien}" style="display:inline-block;background:#1A1714;color:#ECE4D7;text-decoration:none;padding:13px 26px;border-radius:10px;font-weight:600;letter-spacing:.04em">${texte}</a></p>`;
}
// V6.2 : la base, pour prendre les textes modifiés dans l'onglet Courriels
let DB = null;
function utiliserDb(db) { DB = db; }
const texteModifie = (cle, v) => { try { return DB ? require('./courriels').special(DB, cle, v) : null; } catch (e) { console.error('Courriel :', e.message); return null; } };
function courrielBienvenue(a, lienPortail, lienAffiliation) {
  const C = require('./courriels');
  const t = texteModifie('amb_bienvenue', { prenom: a.prenom || '', code: a.code || '', lien_partage: lienAffiliation, lien_portail: lienPortail });
  if (t) return t;
  const e = (x) => String(x == null ? '' : x).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const sujet = 'Bienvenue parmi les ambassadeurs d’Ankhora';
  const corps = `<p style="margin:0 0 12px">Bonjour ${e(a.prenom)},</p>
<p style="margin:0 0 12px">Merci de faire rayonner Ankhora. Ton espace ambassadeur est prêt.</p>
<p style="margin:26px 0 8px;font-size:12px;letter-spacing:.16em;text-transform:uppercase;color:#C57B4E;font-weight:600">Ton lien à partager</p>
<p style="margin:0 0 12px;font-size:18px"><a href="${e(lienAffiliation)}" style="color:#1A1714">${e(lienAffiliation)}</a></p>
<p style="margin:0 0 12px">Ton code : <b>${e(a.code)}</b></p>
<p style="margin:0 0 12px">Chaque fois qu’une personne achète par ton lien, 10 % de son achat devient des points pour ton prochain reset. Un point vaut un dollar. Dès 10 points, tu les échanges contre un rabais dans ton espace.</p>
${bouton(e(lienPortail), 'Ouvrir mon espace')}
<p style="margin:0 0 12px">Pour y entrer, utilise ton courriel et le mot de passe choisi à l’inscription. Tu l’as oublié ? Sur la page de connexion, clique sur « Mot de passe oublié ».</p>
<p style="margin:0 0 12px">Tes points sont valables sur nos parcours, nos soins nocturnes et Momentum. Les soins de bio-optimisation, offerts en supplément, ne sont pas inclus.</p>
<p style="margin:22px 0 12px">À très bientôt,<br>L’équipe Ankhora</p>`;
  return { sujet, html: C.page(sujet, corps) };
}
function courrielOubli(a, lien) {
  const C = require('./courriels');
  const t = texteModifie('amb_oubli', { prenom: a.prenom || '', lien });
  if (t) return t;
  const e = (x) => String(x == null ? '' : x).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const sujet = 'Ton nouveau mot de passe ambassadeur';
  const corps = `<p style="margin:0 0 12px">Bonjour ${e(a.prenom)},</p>
<p style="margin:0 0 12px">Tu as demandé à choisir un nouveau mot de passe pour ton espace ambassadeur. Ce lien est valable 24 heures.</p>
${bouton(e(lien), 'Choisir mon mot de passe')}
<p style="margin:0 0 12px">Ce n’est pas toi ? Ignore ce courriel : ton mot de passe actuel reste le même.</p>
<p style="margin:22px 0 12px">L’équipe Ankhora</p>`;
  return { sujet, html: C.page(sujet, corps) };
}
/** Envoi par le même canal Klaviyo que les confirmations de réservation */
async function envoyer(courriel, cle, c) {
  await evenement('Ankhora · Confirmation de réservation', courriel, { reservation_id: cle, sujet: c.sujet, corps_html: c.html });
}
async function oubliAmbassadeur(a, lien) {
  if (!configure()) return;
  try { await envoyer(a.courriel, 'amb-mdp-' + a.id, courrielOubli(a, lien)); } catch (e) { console.error('Avis Klaviyo :', e.message); }
}

/** V6.1 : mot de passe oublié de l'équipe (administratrice ou membre) */
function courrielOubliEquipe(nom, lien, duree = 'une heure') {
  const C = require('./courriels');
  const e = (x) => String(x == null ? '' : x).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const sujet = 'Ton nouveau mot de passe · Espace équipe Ankhora';
  const corps = `<p style="margin:0 0 12px">Bonjour ${e(nom)},</p>
<p style="margin:0 0 12px">Tu as demandé à choisir un nouveau mot de passe pour l’espace équipe du tableau de réservation. Ce lien est valable ${e(duree)}.</p>
${bouton(e(lien), 'Choisir mon mot de passe')}
<p style="margin:0 0 12px">Ce n’est pas toi ? Ignore ce courriel : ton mot de passe actuel reste le même.</p>
<p style="margin:22px 0 12px">L’équipe Ankhora</p>`;
  return { sujet, html: C.page(sujet, corps) };
}
async function oubliEquipe(courriel, nom, lien, duree) {
  if (!configure()) return false;
  try { await envoyer(courriel, 'equipe-mdp-' + Date.now(), courrielOubliEquipe(nom, lien, duree)); return true; } catch (e) { console.error('Avis Klaviyo :', e.message); return false; }
}

/** V6.2 : lien pour créer son compte Mon espace ou choisir un nouveau mot de passe (vouvoiement, comme le site) */
function courrielAccesClient(lien) {
  const C = require('./courriels');
  const t = texteModifie('client_acces', { lien });
  if (t) return t;
  const e = (x) => String(x == null ? '' : x).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const sujet = 'Votre espace Ankhora';
  const corps = `<p style="margin:0 0 12px">Bonjour,</p>
<p style="margin:0 0 12px">Voici votre lien pour choisir votre mot de passe et entrer dans votre espace Ankhora. Vous y verrez vos forfaits, ce qu’il vous reste à vivre et vos prochaines visites. Ce lien est valable 24 heures.</p>
${bouton(e(lien), 'Choisir mon mot de passe')}
<p style="margin:0 0 12px">Vous n’avez rien demandé ? Ignorez ce courriel : rien ne change.</p>
<p style="margin:22px 0 12px">L’équipe Ankhora</p>`;
  return { sujet, html: C.page(sujet, corps) };
}
async function accesClient(courriel, lien) {
  if (!configure()) return false;
  try { await envoyer(courriel, 'client-acces-' + Date.now(), courrielAccesClient(lien)); return true; } catch (e) { console.error('Avis Klaviyo :', e.message); return false; }
}

/** Ambassadeurs : avis à l'équipe, événement de bienvenue (pour les listes Klaviyo) et courriel de bienvenue */
async function nouvelAmbassadeur(a, lienPortail, lienAffiliation) {
  if (!configure()) return;
  const props = { reservation_id: 'amb' + a.id, prenom: a.prenom, nom: a.nom, nom_complet: `${a.prenom} ${a.nom}`, courriel: a.courriel,
    telephone: a.telephone || '', code: a.code, lien_portail: lienPortail, lien_affiliation: lienAffiliation, lien: `${BASE}/equipe/ambassadeurs` };
  try { await evenement('Ankhora · Nouvel ambassadeur', EQUIPE, props); } catch (e) { console.error('Avis Klaviyo :', e.message); }
  try { await evenement('Ankhora · Bienvenue ambassadeur', a.courriel, props); } catch (e) { console.error('Avis Klaviyo :', e.message); }
  try { await envoyer(a.courriel, 'amb-bienvenue-' + a.id, courrielBienvenue(a, lienPortail, lienAffiliation)); } catch (e) { console.error('Avis Klaviyo :', e.message); }
}

/** V6.6 : un courriel à une cliente (Après l'achat ou envoyé à la main). Retourne true s'il est parti. */
async function envoyerClient(courriel, cle, c) {
  if (!configure() || !courriel) return false;
  try { await envoyer(courriel, cle, c); return true; } catch (e) { console.error('Avis Klaviyo :', e.message); return false; }
}

module.exports = { envoyerClient, utiliserDb, accesClient, courrielAccesClient, oubliEquipe, courrielOubliEquipe, nouvelAmbassadeur, oubliAmbassadeur, courrielBienvenue, courrielOubli, confirmationClient, essaiModele, details, nouvelleReservation, configure, essai, EQUIPE };
