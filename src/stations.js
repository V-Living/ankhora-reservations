// Stations (technologies) vécues par les clients, selon l'état et la profondeur du parcours.
// Source : « Ankhora · L'offre complète », avec les changements de décembre 2026 :
//  - Immersion = Signature + 2 stations NOVA au choix (plus de sauna ni d'immersion froide ajoutés) ;
//  - Calme & Régulation : la beauté sensorielle remplace le spa à l'eau de shungite ;
//  - Recharge & Vitalité : la beauté sensorielle remplace le bain ionisant.
// Le VIP (4 stations) prend les stations de la Signature de l'état choisi.
// Les anciens forfaits (ALTA, Essentiel…) ne sont pas suivis.
'use strict';

const ST = {
  hyperbare: 'Chambre hyperbare C60',
  nuage: 'Nuage C60',
  dome: 'Dôme C60',
  sauna: 'Sauna C60',
  chaise: 'Chaise ancrage C60',
  beaute: 'Beauté sensorielle',
  ionisant: 'Bain ionisant',
  shungite: 'Spa à l’eau de shungite',
  bali: 'Nid de Bali',
  marche: 'Marche méditative guidée',
};
const ORDRE = Object.keys(ST);

// Les 7 stations NOVA au choix de l'Immersion
const NOVA = ['ionisant', 'sauna', 'shungite', 'beaute', 'chaise', 'bali', 'marche'];

const PARCOURS = {
  'Clarté mentale': { decouverte: ['hyperbare'], exploration: ['hyperbare', 'chaise'], signature: ['hyperbare', 'nuage', 'chaise', 'bali'] },
  'Recharge & Vitalité': { decouverte: ['hyperbare'], exploration: ['hyperbare', 'dome'], signature: ['hyperbare', 'dome', 'sauna', 'beaute'] },
  'Ancrage & Équilibre': { decouverte: ['chaise'], exploration: ['dome', 'chaise'], signature: ['dome', 'nuage', 'chaise', 'shungite'] },
  'Calme & Régulation': { decouverte: ['nuage'], exploration: ['nuage', 'beaute'], signature: ['nuage', 'dome', 'chaise', 'beaute'] },
  'Optimisation & Performance': { decouverte: ['dome'], exploration: ['dome', 'ionisant'], signature: ['dome', 'hyperbare', 'ionisant', 'sauna'] },
};
const ETATS = Object.keys(PARCOURS);

const PROFONDEUR = {
  'ankhora-decouverte': 'decouverte', 'ankhora-exploration': 'exploration', 'ankhora-signature': 'signature',
  'ankhora-immersion': 'immersion', 'parcours-alta-vip': 'vip',
};
const NOM_PROF = { decouverte: 'Découverte', exploration: 'Exploration', signature: 'Signature', immersion: 'Immersion', vip: 'VIP' };

// Anciens forfaits (avant le nouveau système). Stations par visite ; une fraction = répartition moyenne.
// null = stations pas encore connues (Valérie revient avec l'info).
const ANCIENS = {
  // Stations confirmées par Valérie le 9 décembre 2026
  'A&E': { nom: 'Ancrage & Équilibre (promo Signature)', st: { dome: 1, nuage: 1, chaise: 1, shungite: 1 } },
  'R&V': { nom: 'Recharge & Vitalité (promo)', st: { dome: 1, chaise: 1, shungite: 1, hyperbare: 1 } },
  'DÉTOX': { nom: 'Détox', st: { sauna: 1, dome: 1, ionisant: 1, hyperbare: 1 } },
  'DÉ2': { nom: 'Détox (DÉ2)', st: { sauna: 1, dome: 1, ionisant: 1, hyperbare: 1 } },
  'PROVISION': { nom: 'Faire ses provisions', st: { hyperbare: 1, nuage: 1, beaute: 1, sauna: 1 } },
  'MULTI': { nom: 'Carte multi', st: { hyperbare: 0.6, dome: 0.25, nuage: 0.15 } }, // répartition de Valérie, à valider avec Mélanie
  // Stations choisies sur place : impossible à savoir, non suivies
  'ES4': { nom: 'Essentiel 4', st: null, surPlace: true }, 'ES5': { nom: 'Essentiel 5', st: null, surPlace: true },
  'SENS4': { nom: 'Sensoriel', st: null, surPlace: true }, 'VIP': { nom: 'Ancien VIP', st: null, surPlace: true },
  'EX1': { nom: 'Exploration (EX1)', st: null, surPlace: true },
};
// Produit « ancien-… » du système → code de l'ancien tableau
function codeAncien(handle, nom) {
  const t = (String(handle || '') + ' ' + String(nom || '')).toLowerCase();
  if (!/^ancien-/.test(String(handle || ''))) return null;
  if (/ancrage/.test(t)) return 'A&E';
  if (/multi/.test(t)) return 'MULTI';
  if (/provision/.test(t)) return 'PROVISION';
  if (/d[eé]tox/.test(t)) return 'DÉTOX';
  if (/sensoriel/.test(t)) return 'SENS4';
  if (/essentiel/.test(t)) return /5/.test(t) ? 'ES5' : 'ES4';
  if (/recharge|vitalit/.test(t)) return 'R&V';
  if (/vip/.test(t)) return 'VIP';
  return 'AUTRE';
}
// Visites de septembre à novembre 2026 relevées dans l'ancien tableau RÉSERVATION (avant le système)
let HISTO = [];
try { HISTO = require('./anciens-forfaits.json'); } catch { HISTO = []; }

const estImmersion = (handle) => PROFONDEUR[handle] === 'immersion';

/** Stations fixes du parcours (sans les NOVA), ou null si inconnu (pas d'état, ancien forfait…) */
function fixes(handle, etat) {
  const prof = PROFONDEUR[handle];
  const p = PARCOURS[etat];
  if (!prof || !p) return null;
  if (prof === 'immersion' || prof === 'vip') return p.signature.slice();
  return p[prof].slice();
}

/** NOVA proposées pour un état : les 7, sans celles déjà dans la Signature */
function novaPossibles(etat) {
  const sig = (PARCOURS[etat] || {}).signature || [];
  return NOVA.filter((k) => !sig.includes(k));
}

/** Lit les NOVA d'une réservation : tableau par personne, ex. [["sauna","bali"],["beaute","marche"]] */
function lireNova(r) {
  try { const v = JSON.parse(r.stations_nova || '[]'); return Array.isArray(v) ? v.map((x) => (Array.isArray(x) ? x.filter((k) => ST[k]) : [])) : []; } catch { return []; }
}
/** Les NOVA sont-elles toutes saisies (2 par personne) ? */
function novaCompletes(r) {
  const n = Math.max(1, r.personnes || 1);
  const v = lireNova(r);
  for (let i = 0; i < n; i++) if (!v[i] || v[i].length < 2) return false;
  return true;
}

/** Valide et normalise les NOVA envoyées par le formulaire (nova_0_a, nova_0_b, …) */
function novaDepuisFormulaire(f, personnes, etat) {
  const ok = new Set(etat && PARCOURS[etat] ? novaPossibles(etat) : NOVA);
  const out = [];
  for (let i = 0; i < Math.max(1, personnes || 1); i++) {
    const a = String(f[`nova_${i}_a`] || ''); const b = String(f[`nova_${i}_b`] || '');
    if (!ok.has(a) || !ok.has(b)) return { err: `Choisissez 2 stations NOVA pour la personne ${i + 1}.` };
    if (a === b) return { err: `Les 2 stations NOVA de la personne ${i + 1} doivent être différentes.` };
    out.push([a, b]);
  }
  return { nova: out };
}

/**
 * Compte des stations sur une période (réservations confirmées, une par personne).
 * Retourne { stations: {cle: n}, total, nonPrecise: {etat, nova, autres}, matrice: {etat: {prof: personnes}} }
 */
function compter(db, du, au) {
  const rows = db.prepare(`SELECT r.produit, r.etat, r.personnes, r.stations_nova, p.nom produit_nom FROM reservations r LEFT JOIN produits p ON p.handle = r.produit
    WHERE r.statut = 'confirmee' AND r.date >= ? AND r.date <= ?`).all(du, au);
  const stations = Object.fromEntries(ORDRE.map((k) => [k, 0]));
  const nonPrecise = { etat: 0, nova: 0, autres: 0, anciens: {} };
  const matrice = {}; const anciens = {};
  let total = 0; let visites = 0;
  const ancien = (code, n) => {
    anciens[code] = (anciens[code] || 0) + n;
    const a = ANCIENS[code];
    if (!a || !a.st) { nonPrecise.anciens[code] = (nonPrecise.anciens[code] || 0) + n; return; }
    visites += n;
    for (const [k, f] of Object.entries(a.st)) { stations[k] += f * n; total += f * n; }
  };
  for (const h of HISTO) if (h.date >= du && h.date <= au) ancien(h.code, h.n);
  for (const r of rows) {
    const n = Math.max(1, r.personnes || 1);
    const prof = PROFONDEUR[r.produit];
    if (!prof) { const c = codeAncien(r.produit, r.produit_nom); if (c) ancien(c, n); else if (!/soin|nuit/.test(r.produit)) nonPrecise.autres += n; continue; }
    if (!PARCOURS[r.etat]) { nonPrecise.etat += n; continue; }
    matrice[r.etat] = matrice[r.etat] || {};
    matrice[r.etat][prof] = (matrice[r.etat][prof] || 0) + n;
    visites += n;
    const f = fixes(r.produit, r.etat);
    for (const k of f) { stations[k] += n; total += n; }
    if (prof === 'immersion') {
      const v = lireNova(r);
      for (let i = 0; i < n; i++) {
        if (v[i] && v[i].length >= 2) for (const k of v[i]) { stations[k] += 1; total += 1; } else nonPrecise.nova += 1;
      }
    }
  }
  // Soins échangés contre une station : cette station n'a pas été vécue
  let echanges = 0;
  try {
    for (const x of db.prepare(`SELECT station_remplacee k FROM soins WHERE statut = 'confirme' AND vente = 'echange' AND station_remplacee IS NOT NULL AND date >= ? AND date <= ?`).all(du, au))
      if (ST[x.k] && stations[x.k] > 0) { stations[x.k] -= 1; total -= 1; echanges++; }
  } catch (_) { /* table des soins absente (tests) */ }
  return { stations, total, visites, nonPrecise, matrice, anciens, echanges };
}

/** Immersions dont les NOVA manquent, du jour donné (et des 14 jours d'avant) */
function novaManquantes(db, jusquA) {
  const du = new Date(Date.parse(jusquA + 'T12:00:00Z') - 14 * 864e5).toISOString().slice(0, 10);
  return db.prepare(`SELECT r.*, p.nom produit_nom FROM reservations r JOIN produits p ON p.handle = r.produit
    WHERE r.statut = 'confirmee' AND r.produit = 'ankhora-immersion' AND r.date >= ? AND r.date <= ? ORDER BY r.date, r.nom`).all(du, jusquA)
    .filter((r) => !novaCompletes(r));
}

function init(db) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('reservations') WHERE name = 'stations_nova'").get()) db.exec('ALTER TABLE reservations ADD COLUMN stations_nova TEXT');
}

/** Clients de l'ancien tableau (sept. à nov. 2026) dans une période */
function clientsHisto(du, au) { return HISTO.filter((h) => h.date >= du && h.date <= au).reduce((t, h) => t + h.n, 0); }

module.exports = { ANCIENS, codeAncien, clientsHisto, ST, ORDRE, NOVA, PARCOURS, ETATS, PROFONDEUR, NOM_PROF, estImmersion, fixes, novaPossibles, lireNova, novaCompletes, novaDepuisFormulaire, compter, novaManquantes, init };
