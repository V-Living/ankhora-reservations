// V9.1 (Val, 28 déc. 2026) : le ressenti de chaque personne, noté de 0 à 10, à l'arrivée, à la fin, puis 3 jours plus tard par courriel.
// Pourquoi : montrer l'effet d'Ankhora (programme Escale), pour une personne et pour tout le monde ensemble, sans nom.
// Une seule place pour chaque chose : l'équipe note dans la carte de la Journée ; la fiche Clients et les Indicateurs lisent la même table.
'use strict';
const crypto = require('node:crypto');
const L = require('./logic');

// Les 4 notes : le nom se change dans Réglages ; « bas » = plus bas, c'est mieux (la tension). Les colonnes n1 à n4 ne bougent jamais.
const NOTES_DEFAUT = [
  { nom: 'Énergie', bas: false }, { nom: 'Sommeil', bas: false }, { nom: 'Tension', bas: true }, { nom: 'Concentration', bas: false },
];
const MOMENTS = { arrivee: 'Avant', fin: 'Après', apres: '3 jours après' };
const DELAI = 3; // jours après la visite (après le départ, pour un soin nocturne)
const RATTRAPAGE = 7; // un sondage en retard part encore jusqu'à 7 jours plus tard, jamais après
const VALIDE_JOURS = 14; // le lien du sondage marche 14 jours
const MIN_GROUPE = 5; // sous 5 personnes, aucune moyenne : on pourrait reconnaître quelqu'un
const sha = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const norm = (c) => String(c || '').trim().toLowerCase();

function init(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ressenti_consentements (
      cle TEXT PRIMARY KEY, statut TEXT NOT NULL, -- oui | non
      comment TEXT, qui TEXT, quand TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE IF NOT EXISTS ressentis (
      id INTEGER PRIMARY KEY, reservation_id INTEGER NOT NULL, cle TEXT NOT NULL,
      moment TEXT NOT NULL, -- arrivee | fin | apres
      n1 INTEGER, n2 INTEGER, n3 INTEGER, n4 INTEGER, commentaire TEXT,
      source TEXT NOT NULL DEFAULT 'equipe', qui TEXT, quand TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (reservation_id, moment));
    CREATE INDEX IF NOT EXISTS idx_ressentis_cle ON ressentis(cle);
    CREATE TABLE IF NOT EXISTS ressenti_sondages (
      reservation_id INTEGER PRIMARY KEY, cle TEXT NOT NULL, jeton TEXT UNIQUE,
      statut TEXT NOT NULL DEFAULT 'envoye', -- envoye | non_envoye
      envoye_le TEXT NOT NULL DEFAULT (datetime('now')), expire INTEGER, repondu_le TEXT);
  `);
}

function notes(s) {
  const n = Array.isArray(s && s.ressenti_notes) && s.ressenti_notes.length === 4 ? s.ressenti_notes : NOTES_DEFAUT;
  return n.map((x, i) => ({ nom: String((x && x.nom) || NOTES_DEFAUT[i].nom), bas: Boolean(x && x.bas) }));
}

// ---------- Consentement (Loi 25 : renseignement sensible, consentement exprès, retrait en tout temps) ----------
function consentement(db, cle) { return cle ? db.prepare('SELECT * FROM ressenti_consentements WHERE cle = ?').get(cle) || null : null; }
function consentir(db, cle, statut, { comment = 'verbal', qui = null } = {}) {
  if (!cle || !['oui', 'non'].includes(statut)) throw new Error('Choix inconnu.');
  db.prepare(`INSERT INTO ressenti_consentements (cle, statut, comment, qui, quand) VALUES (?, ?, ?, ?, datetime('now'))
    ON CONFLICT(cle) DO UPDATE SET statut = excluded.statut, comment = excluded.comment, qui = excluded.qui, quand = excluded.quand`).run(cle, statut, comment, qui);
  // Retirer son accord efface ses notes et éteint ses sondages : on ne garde rien qu'elle n'a pas accepté
  if (statut === 'non') {
    db.prepare('DELETE FROM ressentis WHERE cle = ?').run(cle);
    db.prepare("UPDATE ressenti_sondages SET jeton = NULL WHERE cle = ?").run(cle);
  }
}

// ---------- Notes ----------
function note(v) {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 10) throw new Error('Chaque note va de 0 à 10.');
  return n;
}
function enregistrer(db, { reservation_id, cle, moment, valeurs, commentaire = null, source = 'equipe', qui = null }) {
  if (!MOMENTS[moment]) throw new Error('Moment inconnu.');
  const c = consentement(db, cle);
  if (!c || c.statut !== 'oui') throw new Error('La personne n’a pas encore donné son accord.');
  const n = [0, 1, 2, 3].map((i) => note(valeurs[i]));
  const com = String(commentaire || '').trim().slice(0, 2000) || null;
  if (n.every((x) => x === null) && !com) {
    db.prepare('DELETE FROM ressentis WHERE reservation_id = ? AND moment = ?').run(reservation_id, moment);
    return;
  }
  db.prepare(`INSERT INTO ressentis (reservation_id, cle, moment, n1, n2, n3, n4, commentaire, source, qui, quand)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(reservation_id, moment) DO UPDATE SET n1 = excluded.n1, n2 = excluded.n2, n3 = excluded.n3, n4 = excluded.n4,
      commentaire = excluded.commentaire, source = excluded.source, qui = excluded.qui, quand = excluded.quand`)
    .run(reservation_id, cle, moment, ...n, com, source, qui);
}
const valeursDe = (r) => (r ? [r.n1, r.n2, r.n3, r.n4] : [null, null, null, null]);
function deReservation(db, id) {
  const out = {};
  for (const r of db.prepare('SELECT * FROM ressentis WHERE reservation_id = ?').all(id)) out[r.moment] = r;
  out.sondage = db.prepare('SELECT * FROM ressenti_sondages WHERE reservation_id = ?').get(id) || null;
  return out;
}
/** Toutes les visites notées d'une personne, la plus récente en haut, avec la date et le parcours */
function deCliente(db, cle) {
  const ids = db.prepare(`SELECT DISTINCT reservation_id FROM ressentis WHERE cle = ? UNION SELECT reservation_id FROM ressenti_sondages WHERE cle = ?`).all(cle, cle).map((x) => x.reservation_id);
  return ids.map((id) => {
    const r = db.prepare('SELECT r.id, r.date, r.etat, r.statut, p.nom produit_nom FROM reservations r LEFT JOIN produits p ON p.handle = r.produit WHERE r.id = ?').get(id);
    return r ? { ...r, ...deReservation(db, id) } : null;
  }).filter(Boolean).sort((a, b) => b.date.localeCompare(a.date));
}

// ---------- Pour tout le monde, sans nom ----------
/** Moyennes par note et par moment sur les visites de la période. null si moins de MIN_GROUPE personnes. */
function synthese(db, du, au) {
  const rows = db.prepare(`SELECT x.* FROM ressentis x JOIN reservations r ON r.id = x.reservation_id
    JOIN ressenti_consentements c ON c.cle = x.cle AND c.statut = 'oui' WHERE r.date BETWEEN ? AND ?`).all(du, au);
  const personnes = new Set(rows.map((r) => r.cle)).size;
  const visites = new Set(rows.map((r) => r.reservation_id)).size;
  if (personnes < MIN_GROUPE) return { personnes, visites, moyennes: null };
  const moyennes = [0, 1, 2, 3].map((i) => {
    const o = {};
    for (const m of Object.keys(MOMENTS)) {
      const v = rows.filter((r) => r.moment === m && r['n' + (i + 1)] !== null).map((r) => r['n' + (i + 1)]);
      o[m] = v.length ? { moyenne: v.reduce((t, x) => t + x, 0) / v.length, n: v.length } : null;
    }
    return o;
  });
  return { personnes, visites, moyennes };
}

// ---------- Sondage 3 jours après ----------
/** Les visites dont le sondage doit partir aujourd'hui : venue, avec courriel, accord donné, jamais envoyé */
function aEnvoyer(db, auj = L.today()) {
  const rows = db.prepare(`SELECT * FROM reservations WHERE statut = 'confirmee' AND courriel IS NOT NULL AND courriel <> ''
    AND date BETWEEN ? AND ? AND id NOT IN (SELECT reservation_id FROM ressenti_sondages)`).all(L.addDays(auj, -(DELAI + 1 + RATTRAPAGE)), L.addDays(auj, -DELAI));
  return rows.filter((r) => {
    const fin = r.espace_id ? L.addDays(r.date, 1) : r.date; // soin nocturne : on compte depuis le départ
    if (L.addDays(fin, DELAI) > auj || L.addDays(fin, DELAI + RATTRAPAGE) < auj) return false;
    const c = consentement(db, norm(r.courriel));
    return c && c.statut === 'oui';
  });
}
function creerJeton(db, r) {
  const t = crypto.randomBytes(24).toString('base64url');
  db.prepare("INSERT INTO ressenti_sondages (reservation_id, cle, jeton, statut, expire) VALUES (?, ?, ?, 'envoye', ?)")
    .run(r.id, norm(r.courriel), sha(t), Date.now() + VALIDE_JOURS * 864e5);
  return t;
}
function parJeton(db, t) {
  if (!t) return null;
  const s = db.prepare('SELECT * FROM ressenti_sondages WHERE jeton = ?').get(sha(t));
  if (!s || !s.expire || s.expire < Date.now()) return null;
  const c = consentement(db, s.cle);
  return c && c.statut === 'oui' ? s : null;
}
function repondre(db, s, valeurs, commentaire) {
  enregistrer(db, { reservation_id: s.reservation_id, cle: s.cle, moment: 'apres', valeurs, commentaire, source: 'sondage' });
  db.prepare("UPDATE ressenti_sondages SET repondu_le = datetime('now') WHERE reservation_id = ?").run(s.reservation_id);
}

/** Ses notes de la journée pour le courriel du 3e jour : « - **Énergie :** 4 avant, 7 après » ; rien si aucune note */
function mesNotes(db, reservationId, N) {
  const x = deReservation(db, reservationId);
  const a = valeursDe(x.arrivee); const f = valeursDe(x.fin);
  const lignes = N.map((n, i) => {
    const p = [a[i] != null ? `${a[i]} avant` : '', f[i] != null ? `${f[i]} après` : ''].filter(Boolean);
    return p.length ? `- **${n.nom} :** ${p.join(', ')}` : '';
  }).filter(Boolean);
  return lignes.length ? `## Votre journée en chiffres\nVos notes de 0 à 10, à votre arrivée et à la fin du parcours :\n${lignes.join('\n')}` : '';
}

/**
 * La phrase sur la prochaine visite, selon la personne (Loi canadienne anti-pourriel) :
 * - elle a déjà une visite à venir : on dit qu'on a hâte ;
 * - il lui reste des visites sur un forfait : combien, et le bouton Mon espace ;
 * - elle a acheté chez Ankhora (relation d'affaires) : l'invitation à planifier la prochaine ;
 * - elle est venue avec un cadeau, sans rien acheter elle-même : aucune invitation commerciale, seulement « au plaisir ».
 */
function prochaineVisite(db, r, { CL, AC, lienEspace, lienSite }) {
  const cle = norm(r.courriel);
  const d = CL.dossier(db, cle, AC);
  const venir = d.aVenir.find((v) => v.id !== r.id);
  if (venir) return `## Votre prochaine visite\nOn a hâte de vous revoir le ${L.longDate(venir.date)}.`;
  const actif = d.achats.find((a) => a.statut === 'actif' && !a.echu && a.solde && a.solde.reste > 0 && a.courriel && norm(a.courriel) === cle);
  if (actif) {
    const reste = actif.solde.genre === 'momentum' ? `${actif.solde.reste} station${actif.solde.reste > 1 ? 's' : ''} sur votre carte Momentum`
      : `${actif.solde.reste} visite${actif.solde.reste > 1 ? 's' : ''} sur votre forfait ${CL.NOM_FORFAIT[actif.solde.genre] || ''}`.trim();
    return `## Votre prochaine visite\nIl vous reste ${reste}. Avez-vous déjà choisi votre prochaine date ?\n\n[bouton: Choisir ma prochaine visite](${lienEspace})`;
  }
  const deuxAns = L.addDays(L.today(), -730);
  const aAchete = db.prepare("SELECT 1 FROM achats WHERE lower(courriel) = ? AND statut <> 'annule' AND (date_achat IS NULL OR date_achat >= ?) LIMIT 1").get(cle, deuxAns);
  if (aAchete) return `## Votre prochaine visite\nAvez-vous déjà planifié votre prochaine visite ? Vous pouvez choisir votre journée sur ankhora.care, ou nous appeler au 450 324-0369.\n\n[bouton: Planifier ma prochaine visite](${lienSite})`;
  return 'Au plaisir de vous accueillir à nouveau.';
}

module.exports = { init, NOTES_DEFAUT, MOMENTS, MIN_GROUPE, DELAI, VALIDE_JOURS, notes, consentement, consentir, enregistrer, valeursDe, deReservation, deCliente, synthese, aEnvoyer, creerJeton, parJeton, repondre, prochaineVisite, mesNotes, norm };
