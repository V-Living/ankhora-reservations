// Base des achats : ancien stock (Excel), commandes Carbon Living et commandes Ankhora, au même endroit.
'use strict';
const L = require('./logic');

const plat = (x) => String(x || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const chiffres = (x) => String(x || '').replace(/\D/g, '');
const numero = (x) => String(x || '').toUpperCase().replace(/^#/, '').replace(/\s+/g, '').trim();
const slug = (x) => plat(x).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

const SOURCES = { ancien: 'Ancien stock', carbon: 'Carbon Living', ankhora: 'ankhora.care', equipe: 'Ajout équipe', 'cadeau-carbon': 'Cadeau Carbon Living' };
const STATUTS = { actif: 'Actif', rabais: 'Converti en rabais', expire: 'Échu', annule: 'Annulé' };

const PARCOURS = [[/immersion/, 'ankhora-immersion'], [/\bvip\b/, 'parcours-alta-vip'], [/signature/, 'ankhora-signature'],
  [/elevation/, 'ankhora-elevation'], [/exploration/, 'ankhora-exploration'], [/decouverte/, 'ankhora-decouverte'], [/momentum/, 'ankhora-momentum'], [/\bliving\b/, 'ankhora-living']];
const ETATS = [[/clarte/, 'Clarté mentale'], [/calme|regulation/, 'Calme & Régulation'], [/ancrage|equilibre|recuperation/, 'Ancrage & Équilibre'],
  [/performance|optimisation/, 'Optimisation & Performance'], [/recharge|vitalite|energie/, 'Recharge & Vitalité']];

/** Produit du tableau pour un libellé. Les anciens forfaits (Essentiel 4, Détox…) sont créés au besoin et comptent dans les places. */
function produitPour(db, libelle, creer = true, ancienStock = false) {
  const t = plat(libelle);
  // Ancien stock : seules les ALTA Découverte et Exploration (2 stations) deviennent les nouveaux parcours ; les soins et cartes cadeaux ne prennent pas de place
  if (ancienStock) {
    if (/neuro|cranio|\bsoin\b/.test(t)) return { produit: 'soin-seul', ancien: false };
    if (/carte cadeau|certificat/.test(t)) {
      if (creer) db.prepare('INSERT OR IGNORE INTO produits (handle, nom, compte_place, nuit) VALUES (?, ?, 0, 0)').run('carte-cadeau', 'Carte cadeau');
      return { produit: 'carte-cadeau', ancien: true };
    }
    if (/exploration|exploratoire/.test(t)) return { produit: 'ankhora-exploration', ancien: false };
    if (/decouverte/.test(t)) return { produit: 'ankhora-decouverte', ancien: false };
    if (/signature/.test(t)) return { produit: 'ankhora-signature', ancien: false };
  } else for (const [re, h] of PARCOURS) if (re.test(t) && L.produit(db, h)) return { produit: h, ancien: false };
  const h = 'ancien-' + (slug(libelle) || 'forfait');
  if (creer) db.prepare('INSERT OR IGNORE INTO produits (handle, nom, compte_place, nuit) VALUES (?, ?, 1, ?)').run(h, String(libelle || 'Ancien forfait').trim(), /dodo|nuit/.test(t) ? 1 : 0);
  return { produit: h, ancien: true };
}
function etatPour(texte) { const t = plat(texte); for (const [re, e] of ETATS) if (re.test(t)) return e; return null; }

/** Ajoute ou met à jour un achat (même clé = même achat). Le statut et la note choisis par l'équipe sont conservés. */
function enregistrer(db, a) {
  const cle = a.cle;
  const ligne = a.ligne_id || 'achat:' + cle;
  db.prepare(`INSERT INTO achats (cle, source, numero, groupe, nom, courriel, telephone, libelle, produit, handle, variante, etat, quantite, utilise, montant, date_achat, echeance, statut, ligne_id, note)
    VALUES (@cle, @source, @numero, @groupe, @nom, @courriel, @telephone, @libelle, @produit, @handle, @variante, @etat, @quantite, @utilise, @montant, @date_achat, @echeance, @statut, @ligne_id, @note)
    ON CONFLICT(cle) DO UPDATE SET numero=excluded.numero, groupe=COALESCE(excluded.groupe, groupe), nom=excluded.nom, courriel=excluded.courriel, telephone=excluded.telephone,
      libelle=excluded.libelle, produit=excluded.produit, handle=excluded.handle, variante=excluded.variante, etat=excluded.etat, quantite=excluded.quantite,
      utilise=MAX(utilise, excluded.utilise), montant=excluded.montant, date_achat=excluded.date_achat, echeance=COALESCE(echeance, excluded.echeance),
      statut=CASE WHEN excluded.statut = 'annule' THEN 'annule' ELSE statut END, maj_le=datetime('now')`).run({
    cle, source: a.source, numero: numero(a.numero), groupe: a.groupe || null, nom: (a.nom || '').trim() || null, courriel: (a.courriel || '').trim().toLowerCase() || null,
    telephone: (a.telephone || '').trim() || null, libelle: a.libelle || null, produit: a.produit || null, handle: a.handle || a.produit || null,
    variante: a.variante || null, etat: a.etat || null, quantite: Math.max(1, Number(a.quantite) || 1), utilise: Math.max(0, Number(a.utilise) || 0),
    montant: a.montant === '' || a.montant == null || isNaN(Number(String(a.montant).replace(/[^\d.,-]/g, '').replace(',', '.'))) ? null : Number(String(a.montant).replace(/[^\d.,-]/g, '').replace(',', '.')),
    date_achat: a.date_achat || null, echeance: a.echeance || null, statut: a.statut || 'actif', ligne_id: ligne, note: a.note || null,
  });
}

/**
 * V8.7 : ce qu'un achat échu vaut encore en rabais sur un parcours à prix régulier.
 * Journées qui restent = achetées − déjà faites − réservées (une réservation à venir compte comme utilisée, une absence aussi).
 * Valeur = montant payé × journées qui restent ÷ journées achetées. On déduit ce qui a déjà été appliqué (table rabais_appliques).
 */
function valeurRestante(db, r) {
  const vide = { valeur: 0, applique: 0, reste: 0, restant: 0, total: 0 };
  const m = Number(r.montant) || 0;
  if (!m || r.statut === 'annule' || r.produit === 'carte-cadeau') return vide;
  const CL = require('./clients'); const g = CL.genre(r);
  const so = ['momentum', 'living', 'elevation'].includes(g) ? CL.solde(db, r) : null;
  let restant, total;
  if (so && g === 'momentum') { restant = Math.max(0, so.total - so.utilise); total = so.total; }
  else if (so) { const c = so.compteurs; const ks = ['signature', 'exploration'].filter((k) => c[k]); total = ks.reduce((t, k) => t + c[k].total, 0); restant = ks.reduce((t, k) => t + c[k].reste, 0); }
  else {
    const pris = db.prepare(`SELECT COALESCE(SUM(MAX(personnes, 1)), 0) n FROM reservations WHERE ligne_id = ? AND statut IN ('confirmee', 'absent')`).get(r.ligne_id).n;
    total = Math.max(1, Number(r.quantite) || 1); restant = Math.max(0, total - (Number(r.utilise) || 0) - pris);
  }
  const valeur = Math.round(m * restant / Math.max(1, total) * 100) / 100;
  const applique = db.prepare('SELECT COALESCE(SUM(montant), 0) n FROM rabais_appliques WHERE achat_id = ?').get(r.id).n;
  return { valeur, applique, reste: Math.max(0, Math.round((valeur - applique) * 100) / 100), restant, total };
}

/** Commande pour la réservation en ligne (même forme que Shopify). Le client prouve qui il est avec son courriel ou son téléphone. */
function trouver(db, num, ident, sansIdent, { achatId = null } = {}) {
  const n = numero(num);
  if (!n) return null;
  let rows = db.prepare(`SELECT * FROM achats WHERE numero = ? AND statut <> 'annule' ORDER BY id`).all(n);
  if (!rows.length) return null;
  // Un même code peut être partagé par plusieurs personnes (corporatifs, promos) : chacun ne voit que ses propres achats
  const memePersonne = (a, b) => (a.courriel && a.courriel === b.courriel) || (a.telephone && b.telephone && chiffres(a.telephone).slice(-7) === chiffres(b.telephone).slice(-7)) || (!a.courriel && !a.telephone && a.nom && plat(a.nom) === plat(b.nom));
  if (achatId) {
    const ref = rows.find((r) => r.id === Number(achatId));
    if (!ref) return null;
    rows = rows.filter((r) => r.id === ref.id || memePersonne(ref, r));
  } else if (!sansIdent) {
    const id = String(ident || '').trim().toLowerCase();
    const tel = chiffres(id);
    rows = rows.filter((r) => (r.courriel && id && r.courriel.trim().toLowerCase() === id) || (tel.length >= 7 && r.telephone && chiffres(r.telephone).endsWith(tel.slice(-7))));
    if (!rows.length) return null;
  }
  const auj = L.today();
  // Une carte cadeau ne se réserve pas : c'est un paiement, appliqué à la caisse sur un parcours
  const cartes = rows.filter((r) => r.produit === 'carte-cadeau');
  rows = rows.filter((r) => r.produit !== 'carte-cadeau');
  if (!rows.length) return { name: n, source: 'achats', carte: true, nom: (cartes[0] || {}).nom || 'Client', email: '', telephone: '', lignes: [], credit: cartes.reduce((t, r) => t + (r.montant || 0), 0) };
  const CL = require('./clients');
  const valides = rows.filter((r) => r.statut === 'actif' && !(CL.echeance(r) && CL.echeance(r) < auj));
  const r0 = rows.find((r) => r.nom) || rows[0];
  return {
    name: n, source: 'achats', email: (rows.find((r) => r.courriel) || {}).courriel || '', nom: r0.nom || 'Client', telephone: (rows.find((r) => r.telephone) || {}).telephone || '',
    statusPageUrl: '', echu: rows.length > 0 && !valides.length,
    // V8.7 (Val, 25 déc. 2026) : après la date limite, seules les journées ni vécues ni réservées deviennent un rabais, au prorata du prix payé
    // (4 saisons : 25 % par journée qui reste ; duo dont une seule personne est venue : la moitié). Le rabais déjà appliqué est déduit, et le reste est gardé.
    echus: rows.filter((r) => !valides.includes(r) && r.statut !== 'annule').map((r) => ({ id: r.id, numero: r.numero, libelle: r.libelle, montant: r.montant, ...valeurRestante(db, r) })),
    // V8.9 : un versement en retard met les nouvelles réservations en attente
    enAttente: valides.some((r) => { const s = ['momentum', 'living', 'elevation'].includes(CL.genre(r)) ? CL.solde(db, r) : null; return Boolean(s && s.versements && s.versements.retard); }),
    get credit() { return Math.round(this.echus.reduce((t, x) => t + x.reste, 0) * 100) / 100; },
    // V6.2 : Momentum (stations) et Living (Signatures et Explorations) deviennent des lignes par profondeur
    lignes: valides.flatMap((r) => CL.lignes(db, r) || [{ id: r.ligne_id, handle: r.handle || r.produit, titre: r.libelle || 'Parcours', variante: r.variante || r.etat || 'Default Title', quantite: Math.max(0, r.quantite - r.utilise), echeance: r.echeance || null }]),
  };
}

/**
 * Réservations faites par l'équipe (menu Journée > Réserver) : elles n'ont pas de lien avec l'achat.
 * On les relie à l'achat du client pour que la ligne passe de « À réserver » à « Tout réservé » :
 * d'abord par le numéro de commande inscrit, sinon (aucun numéro) par le nom exact du client.
 */
function lier(db) {
  const libres = db.prepare(`SELECT id, nom, commande, date FROM reservations WHERE statut = 'confirmee' AND ligne_id IS NULL`).all();
  if (!libres.length) return 0;
  // V6.2 : Momentum et Living ne se relient pas ici (stations et visites se poinçonnent dans l'onglet Clients)
  const achats = db.prepare(`SELECT * FROM achats WHERE statut = 'actif' AND produit <> 'carte-cadeau' AND ligne_id IS NOT NULL ORDER BY id`).all().filter((a) => !['momentum', 'living', 'elevation'].includes(require('./clients').genre(a)));
  const pris = db.prepare(`SELECT COALESCE(SUM(MAX(personnes, 1)), 0) n FROM reservations WHERE ligne_id = ? AND statut IN ('confirmee', 'absent')`); // une absence compte comme une visite faite (V5)
  const maj = db.prepare('UPDATE reservations SET ligne_id = ? WHERE id = ? AND ligne_id IS NULL');
  const num = (x) => String(x || '').replace(/^#/, '').trim().toUpperCase();
  let n = 0;
  for (const r of libres) {
    const c = num(r.commande);
    let cand = c ? achats.filter((a) => num(a.numero) === c) : achats.filter((a) => a.nom && plat(a.nom) === plat(r.nom) && (!a.date_achat || a.date_achat <= r.date));
    if (!c && new Set(cand.map((a) => a.numero)).size > 1) continue; // même nom sur deux commandes : on laisse l'équipe choisir
    const a = cand.find((x) => x.quantite - x.utilise - pris.get(x.ligne_id).n > 0);
    if (a) { maj.run(a.ligne_id, r.id); n++; }
  }
  return n;
}

/** Lignes avec ce qui est réservé et ce qui reste */
function avecReservations(db, rows) {
  const q = db.prepare(`SELECT id, date, personnes FROM reservations WHERE ligne_id = ? AND statut IN ('confirmee', 'absent') ORDER BY date`);
  const auj = L.today();
  const CL = require('./clients');
  return rows.map((r) => {
    // V6.2 : Momentum et Living se comptent en stations ou en visites restantes
    const so = ['momentum', 'living', 'elevation'].includes(CL.genre(r)) ? CL.solde(db, r) : null;
    if (so) {
      const ech = CL.echeance(r);
      const echu = r.statut === 'actif' && ech && ech < auj;
      return { ...r, echeance: ech, reservations: so.reservations.map((x) => ({ id: x.id, date: x.date, personnes: x.personnes })), reste: so.reste, solde: so,
        etape: r.statut !== 'actif' ? r.statut : echu ? 'expire' : so.reste > 0 ? 'a_reserver' : 'reserve',
        rabais: r.statut === 'rabais' || (r.statut === 'actif' && echu) ? valeurRestante(db, r) : null };
    }
    const res = q.all(r.ligne_id);
    // Une réservation pour 2 personnes utilise 2 parcours d'un achat « 2x »
    const places = res.reduce((t, x) => t + Math.max(1, Number(x.personnes) || 1), 0);
    const reste = Math.max(0, r.quantite - r.utilise - places);
    const echu = r.statut === 'actif' && r.echeance && r.echeance < auj;
    const etape = r.statut !== 'actif' ? r.statut : echu ? 'expire' : r.produit === 'carte-cadeau' ? (reste > 0 ? 'a_reserver' : 'reserve') : reste > 0 ? 'a_reserver' : 'reserve';
    return { ...r, reservations: res, reste, etape, rabais: ['expire', 'rabais'].includes(etape) ? valeurRestante(db, r) : null };
  });
}

const ETAPES = { a_reserver: 'À réserver', reserve: 'Réservé', rabais: 'Converti en rabais', expire: 'Échu → rabais', annule: 'Annulé' };

/** Échéance selon les règles (mots trouvés dans ce qui a été acheté, le groupe ou le numéro) */
function echeancePour(regles, ...textes) {
  const t = ' ' + plat(textes.join(' ')).replace(/\s+/g, ' ') + ' ';
  for (const r of regles || []) if ((r.mots || []).some((m) => { const k = plat(m); return k.endsWith(' ') ? t.includes(' ' + k) : new RegExp(`(^|[^a-z0-9])${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z]|$)`).test(t); })) return r.date;
  return null;
}
function appliquerRegles(db, regles) {
  const rows = db.prepare("SELECT id, libelle, groupe, numero FROM achats WHERE source = 'ancien' AND echeance IS NULL").all();
  const u = db.prepare("UPDATE achats SET echeance = ?, maj_le = datetime('now') WHERE id = ?");
  let n = 0;
  for (const r of rows) { const d = echeancePour(regles, r.libelle, r.groupe, r.numero); if (d) { u.run(d, r.id); n++; } }
  return n;
}

function lister(db, { q = '', etape = '', source = '' } = {}) {
  lier(db);
  let rows = db.prepare('SELECT a.*, p.nom produit_nom FROM achats a LEFT JOIN produits p ON p.handle = a.produit ORDER BY (a.date_achat IS NULL), a.date_achat DESC, a.id DESC').all();
  if (source) rows = rows.filter((r) => r.source === source);
  const t = plat(q).replace(/^#/, '');
  if (t.length >= 2) {
    const mots = t.split(/\s+/); const tel = chiffres(q);
    rows = rows.filter((r) => {
      const txt = plat([r.numero, r.nom, r.courriel, r.groupe, r.libelle, r.note].join(' ')).replace(/\s+/g, ' ');
      const compact = txt.replace(/[\s-]/g, '');
      return mots.every((m) => txt.includes(m) || compact.includes(m.replace(/[\s-]/g, ''))) || (tel.length >= 4 && chiffres(r.telephone).includes(tel));
    });
  }
  let out = avecReservations(db, rows);
  const compte = { a_reserver: 0, reserve: 0, rabais: 0, expire: 0, annule: 0 };
  for (const r of out) compte[r.etape]++;
  if (etape) out = out.filter((r) => r.etape === etape);
  return { rows: out, compte, total: rows.length };
}

function changer(db, id, { statut, echeance, note, courriel, telephone }) {
  const a = db.prepare('SELECT * FROM achats WHERE id = ?').get(id);
  if (!a) return false;
  if (courriel !== undefined || telephone !== undefined) {
    db.prepare("UPDATE achats SET courriel = ?, telephone = ? WHERE id = ?").run(
      courriel === undefined ? a.courriel : (String(courriel).trim().toLowerCase() || null),
      telephone === undefined ? a.telephone : (String(telephone).trim() || null), id);
  }
  db.prepare(`UPDATE achats SET statut = ?, echeance = ?, note = ?, maj_le = datetime('now') WHERE id = ?`)
    .run(STATUTS[statut] ? statut : a.statut, /^\d{4}-\d{2}-\d{2}$/.test(echeance || '') ? echeance : null, (note || '').trim() || null, id);
  return true;
}

// ---------- Import de l'Excel ----------
const CHAMPS = [
  ['numero', 'Numéro de commande', /commande|numero|n[o°]\b|^#|order|facture|code/],
  ['prenom', 'Prénom', /prenom|first/],
  ['nom', 'Nom', /^nom\b|^nom$|last|client|^name/],
  ['courriel', 'Courriel', /courriel|e-?mail|mail/],
  ['telephone', 'Téléphone', /tel|phone|cell/],
  ['libelle', 'Ce qui a été acheté', /forfait|produit|parcours|achat|article|item|description|service|sku/],
  ['etat', 'État', /^etat|^état/],
  ['quantite', 'Quantité', /quantite|qte|qty|nombre|nb\b|visites/],
  ['utilise', 'Déjà utilisé', /utilise|faites|consomme|deja/],
  ['montant', 'Montant payé', /montant|prix|total|paye|\$/],
  ['date_achat', 'Date d’achat', /date/],
  ['groupe', 'Groupe / corporatif', /groupe|entreprise|corpo|compagnie|organisation/],
  ['echeance', 'Échéance', /echeance|expir|valide/],
  ['note', 'Note', /note|commentaire|remarque/],
];

/** Devine quelle colonne va où à partir des titres */
function deviner(entetes) {
  const pris = new Set(); const map = {};
  for (const [k, , re] of CHAMPS) {
    const i = entetes.findIndex((h, j) => !pris.has(j) && re.test(plat(h)));
    if (i >= 0) { map[k] = i; pris.add(i); }
  }
  return map;
}

/** Transforme les lignes de l'Excel en achats (sans encore les enregistrer) */
function preparer(db, rows, map, { echeance = null, creer = true, regles = null } = {}) {
  const get = (r, k) => (map[k] === undefined || map[k] === '' ? '' : String(r[Number(map[k])] || '').trim());
  const X = require('./xlsx');
  const out = []; const erreurs = [];
  rows.forEach((r, i) => {
    if (!r.some((c) => String(c || '').trim())) return;
    const num = numero(get(r, 'numero'));
    const libelle = get(r, 'libelle');
    if (!num) { erreurs.push(`Ligne ${i + 2} : pas de numéro de commande`); return; }
    const nom = [get(r, 'prenom'), get(r, 'nom')].filter(Boolean).join(' ');
    const { produit } = produitPour(db, libelle || 'Ancien forfait', creer, true);
    const tout = plat([num, libelle, get(r, 'groupe')].join(' '));
    const groupe = get(r, 'groupe') || (/(^|[^a-z])ido([^a-z]|$)|idolem/.test(tout) ? 'IDO (Idolem)' : /mouvement|c.est assez|cetace/.test(tout) ? 'Mouvement C’est assez' : null);
    out.push({
      cle: `ancien:${num}:${slug(libelle) || 'x'}:${slug(nom || get(r, 'courriel') || get(r, 'telephone')) || i}`, source: 'ancien', numero: num, groupe,
      nom, courriel: get(r, 'courriel'), telephone: get(r, 'telephone'), libelle: libelle || 'Ancien forfait', produit, handle: produit,
      etat: get(r, 'etat') || etatPour(libelle), quantite: get(r, 'quantite') || 1, utilise: get(r, 'utilise') || 0, montant: get(r, 'montant'),
      date_achat: X.dateIso(get(r, 'date_achat')) || null, echeance: /^(aucune|sans|non)$/i.test(get(r, 'echeance')) ? null : X.dateIso(get(r, 'echeance')) || echeancePour(regles, libelle, get(r, 'groupe'), num) || echeance, note: get(r, 'note') || null,
    });
  });
  return { achats: out, erreurs };
}

// ---------- Synchronisation Shopify (Carbon Living et Ankhora) ----------
// « Carbon Living » contient « living » : on ne regarde pas le vendeur, seulement le titre, la variante et le handle
const ESTANKHORA = /ankhora|parcours|decouverte|exploration|signature|immersion|momentum|\bvip\b|soin nocturne/;

/** Ancien stock sans courriel : on va le chercher dans la commande Carbon Living (CL####) */
async function completerCoordonnees(db, client) {
  const rows = db.prepare("SELECT id, numero, courriel, telephone FROM achats WHERE (courriel IS NULL OR courriel = '') AND numero LIKE 'CL%'").all();
  const res = { trouves: [], introuvables: [] };
  const u = db.prepare("UPDATE achats SET courriel = COALESCE(NULLIF(courriel, ''), ?), telephone = COALESCE(NULLIF(telephone, ''), ?), maj_le = datetime('now') WHERE id = ?");
  for (const r of rows) {
    const n = String(r.numero).replace(/^#/, '');
    let o = null;
    for (const q of [`name:${n}`, `name:#${n}`]) {
      const d = await client.gql('query($q:String!){ orders(first:5, query:$q){ nodes{ name email phone billingAddress{ phone } } } }', { q });
      o = d.orders.nodes.find((x) => x.name.replace(/^#/, '').toUpperCase() === n.toUpperCase());
      if (o) break;
    }
    if (o && o.email) { u.run(o.email.trim().toLowerCase(), o.phone || (o.billingAddress || {}).phone || null, r.id); res.trouves.push(n); } else res.introuvables.push(n);
  }
  return res;
}

/**
 * V8.9 : la commande est-elle le versement suivant d'un achat déjà reçu ? Même plan, même courriel, même produit et même variante,
 * un achat dont tous les versements ne sont pas encore arrivés, et une commande marquée comme renouvellement par Shopify ou Appstle,
 * ou arrivée au moins 20 jours après le versement précédent (une deuxième carte achetée le même jour reste un deuxième achat).
 * Renvoie true si la ligne est un versement (déjà compté ou ajouté maintenant).
 */
function versementSuivant(db, o, l, plan, handle) {
  if (db.prepare('SELECT 1 FROM versements WHERE ligne_id = ?').get(l.id)) {
    return !db.prepare('SELECT 1 FROM achats WHERE ligne_id = ?').get(l.id); // la ligne de départ elle-même n'est pas « un versement suivant »
  }
  const courriel = String(o.email || '').trim().toLowerCase();
  if (!courriel) return false;
  const date = o.createdAt.slice(0, 10);
  const renouv = /recurr|r[eé]curr|renouvel/i.test((o.tags || []).join(' ')) || /subscription/i.test(o.sourceName || '');
  const cands = db.prepare(`SELECT a.*, (SELECT COUNT(*) FROM versements v WHERE v.achat_id = a.id) recus, (SELECT MAX(date) FROM versements v WHERE v.achat_id = a.id) dernier
    FROM achats a WHERE a.source = 'ankhora' AND a.plan_id = ? AND lower(a.courriel) = ? AND a.statut <> 'annule' AND COALESCE(a.handle, '') = ? AND COALESCE(a.variante, '') = ? ORDER BY a.id`)
    .all(plan.sellingPlanId, courriel, handle || '', l.variantTitle || 'Default Title')
    .filter((a) => a.recus < (Number(a.versements) || 0) && (a.dernier || '') <= date);
  const a = cands.find((x) => renouv || (x.dernier && L.addDays(x.dernier, 20) <= date));
  if (!a) return false;
  db.prepare('INSERT INTO versements (achat_id, ligne_id, numero, montant, date) VALUES (?, ?, ?, ?, ?)').run(a.id, l.id, numero(o.name), Number(l.originalTotalSet && l.originalTotalSet.shopMoney.amount) || 0, date);
  majMontantVersements(db, a.id);
  return true;
}
function premierVersement(db, cle, o, l, plan) {
  const a = db.prepare('SELECT id FROM achats WHERE cle = ?').get(cle);
  if (!a) return;
  db.prepare('UPDATE achats SET plan_id = ?, plan_nom = ?, versements = ? WHERE id = ?').run(plan.sellingPlanId, plan.name, require('./clients').nbVersements(plan.name), a.id);
  db.prepare('INSERT OR IGNORE INTO versements (achat_id, ligne_id, numero, montant, date) VALUES (?, ?, ?, ?, ?)').run(a.id, l.id, numero(o.name), Number(l.originalTotalSet && l.originalTotalSet.shopMoney.amount) || 0, o.createdAt.slice(0, 10));
  majMontantVersements(db, a.id);
}
/** Le montant d'un achat en versements = ce qui a été payé jusqu'ici (sert au rabais d'un achat échu) */
function majMontantVersements(db, id) {
  db.prepare('UPDATE achats SET montant = (SELECT SUM(montant) FROM versements WHERE achat_id = ?) WHERE id = ?').run(id, id);
}

async function synchroniser(db, client, source, depuis) {
  let after = null; let n = 0;
  do {
    const d = await client.gql(`query($q:String!,$a:String){ orders(first:50, after:$a, sortKey:CREATED_AT, query:$q){ pageInfo{ hasNextPage endCursor } nodes{
        name email phone createdAt cancelledAt tags sourceName discountCodes billingAddress{ firstName lastName phone } shippingAddress{ firstName lastName phone }
        lineItems(first:50){ nodes{ id title variantTitle quantity vendor originalTotalSet{ shopMoney{ amount } } sellingPlan{ name sellingPlanId } } } } } }`,
    { q: `created_at:>=${depuis}`, a: after });
    for (const o of d.orders.nodes) {
      // V9.0 : une offre fidélité utilisée (son code est sur la commande)
      for (const code of o.discountCodes || []) db.prepare("UPDATE offres_fidelite SET utilisee_le = COALESCE(utilisee_le, ?), numero = COALESCE(numero, ?) WHERE upper(code) = upper(?)").run(o.createdAt, numero(o.name), code);
      // Seulement la permission « lire les commandes » : le nom vient de l'adresse de la commande, pas de la fiche client
      const c = o.billingAddress || o.shippingAddress || {};
      for (const l of o.lineItems.nodes) {
        const handle = source === 'carbon' ? null : require('./shopify').handleDuTitre(l.title);
        const promo = source === 'carbon' ? null : require('./shopify').promoDuTitre(l.title, l.variantTitle); // V8.6
        let produit = handle && L.produit(db, handle) ? handle : null;
        if (source === 'carbon') {
          if (!ESTANKHORA.test(plat([/ankhora/i.test(l.vendor || '') ? 'ankhora' : '', l.title, l.variantTitle, handle].join(' ')))) continue;
          produit = produitPour(db, `${l.title} ${l.variantTitle || ''}`).produit;
        }
        const variante = source === 'ankhora' ? l.variantTitle || 'Default Title' : etatPour(`${l.title} ${l.variantTitle || ''}`) || 'Default Title';
        // V8.9 : un versement (Appstle) s'ajoute à l'achat de départ, jamais comme un deuxième forfait
        const plan = source === 'ankhora' && l.sellingPlan && require('./clients').nbVersements(l.sellingPlan.name) > 1 ? l.sellingPlan : null;
        if (plan && !o.cancelledAt && versementSuivant(db, o, l, plan, handle || produit)) { n++; continue; }
        enregistrer(db, {
          cle: `${source}:${l.id}`, ligne_id: l.id, source, numero: o.name, nom: [c.firstName, c.lastName].filter(Boolean).join(' ') || o.email,
          courriel: o.email, telephone: o.phone || c.phone || (o.shippingAddress || {}).phone, libelle: l.title + (l.variantTitle && l.variantTitle !== 'Default Title' ? ' · ' + l.variantTitle : ''),
          produit, handle: source === 'ankhora' ? handle : produit, variante, etat: etatPour(l.variantTitle || l.title), quantite: l.quantity * (promo ? promo.parAchat : 1), echeance: promo ? promo.echeance : null,
          montant: l.originalTotalSet && l.originalTotalSet.shopMoney.amount, date_achat: o.createdAt.slice(0, 10), statut: o.cancelledAt ? 'annule' : 'actif',
        });
        if (plan) premierVersement(db, `${source}:${l.id}`, o, l, plan);
        n++;
      }
    }
    after = d.orders.pageInfo.hasNextPage ? d.orders.pageInfo.endCursor : null;
  } while (after);
  return n;
}

/**
 * V8.6 : achats des promos ankhora.care déjà synchronisés avant que le tableau les reconnaisse (produit vide) :
 * on leur donne leur parcours, leur nombre de journées et leur date limite. Une seule fois par achat (ensuite le produit n'est plus vide).
 */
function corrigerPromos(db) {
  const S = require('./shopify');
  const rows = db.prepare("SELECT * FROM achats WHERE source = 'ankhora' AND (produit IS NULL OR produit = '' OR handle = 'quatre-saisons-ankhora')").all();
  const u = db.prepare("UPDATE achats SET produit = ?, handle = ?, quantite = ?, echeance = COALESCE(echeance, ?), maj_le = datetime('now') WHERE id = ?");
  let n = 0;
  for (const r of rows) {
    const promo = S.promoDuTitre(r.libelle, r.variante);
    if (!promo || !L.produit(db, promo.handle)) continue;
    u.run(promo.handle, promo.handle, Math.max(1, Number(r.quantite) || 1) * promo.parAchat, promo.echeance, r.id); n++;
  }
  return n;
}

module.exports = { valeurRestante, corrigerPromos, lier, completerCoordonnees, echeancePour, appliquerRegles, enregistrer, trouver, lister, changer, deviner, preparer, synchroniser, avecReservations, produitPour, etatPour, numero, CHAMPS, SOURCES, STATUTS, ETAPES };
