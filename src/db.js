// Base de données Ankhora Réservations (SQLite intégré à Node, aucun module externe).
'use strict';
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_SETTINGS = {
  places_par_jour: 12,
  // Échéances de l'ancien stock (décidées le 5 décembre 2026). La première règle qui correspond l'emporte.
  // Après l'échéance : le montant payé devient un rabais sur un parcours à prix régulier, non cumulable.
  regles_echeance: [
    { nom: 'Provision', mots: ['provision'], date: '2027-02-28' }, // ramené du 30 avril au 28 février (Valérie, 5 déc. 2026)
    { nom: 'Corporatifs : Mouvement C’est assez, IDO', mots: ['mouvement', 'c\'est assez', 'c’est assez', 'cetace', 'ido', 'idolem'], date: '2026-12-31' },
    { nom: 'Anciens forfaits et promos', mots: ['essentiel', 'sensoriel', 'vitalite', 'recharge', 'detox', 'ancrage', 'porte ouverte', 'portes ouvertes', 'po ', '50%', '50 %', 'semaine', 'alta', 'dodo', 'nuit'], date: '2027-01-31' },
  ],
  jours_ouverts: [0, 1, 2, 3, 5, 6], // 0 = dimanche … 6 = samedi (fermé le jeudi)
  horizon_jours: 90,
  heure_depart_immersion: '11h',
  // Heures d'arrivée au choix (Découverte : à l'heure ; Exploration : bloc du matin ou de l'après-midi)
  plages: {
    'ankhora-decouverte': ['10 h', '11 h', '13 h', '14 h', '15 h'],
    'ankhora-exploration': ['AM · 9 h à 12 h', 'PM · 13 h à 16 h'],
  },
  max_par_plage: 0, // 0 = pas de limite par plage (seulement les places du jour)
  elevation_max_par_mois: 0, // V8.9 : Elevation, réservations max par mois (0 = sans limite : « 2 par mois » est alors un rythme suggéré)
  // Repas inclus par parcours (le client les choisit en réservant ; le petit-déjeuner est toujours le même)
  repas_inclus: {
    'ankhora-signature': ['diner'],
    'ankhora-immersion': ['diner', 'souper', 'dejeuner'],
    'parcours-alta-vip': ['diner', 'souper', 'dejeuner'],
  },
  // Menu proposé (modifiable dans les réglages)
  menu: {
    diner: ['Poké saumon', 'Poké crevettes', 'Poké tofu', 'Poké poulet', 'Poké Général Tao', 'Soupe repas au poulet', 'Soupe repas végé'],
    souper: ['Tofu bourguignon', 'Soupe repas au poulet', 'Soupe repas végé'],
    dejeuner: ['Petit-déjeuner'],
  },
  // Encadrement selon le nombre de personnes (cahier des charges)
  encadrement: [
    { max: 6, accueil: 1, plancher: 0 },
    { max: 12, accueil: 2, plancher: 0 },
    { max: 20, accueil: 2, plancher: 1 },
  ],
};

// Règles par produit Shopify (modifiables dans les réglages)
const DEFAULT_PRODUITS = [
  { handle: 'ankhora-decouverte', nom: 'Découverte', compte_place: 1, nuit: 0 },
  { handle: 'ankhora-exploration', nom: 'Exploration', compte_place: 1, nuit: 0 },
  { handle: 'ankhora-signature', nom: 'Signature', compte_place: 1, nuit: 0 },
  { handle: 'ankhora-immersion', nom: 'Immersion', compte_place: 1, nuit: 1 },
  { handle: 'parcours-alta-vip', nom: 'VIP · Une journée et demie', compte_place: 1, nuit: 1 },
  { handle: 'ankhora-momentum', nom: 'Momentum (visite)', compte_place: 1, nuit: 0 },
  { handle: 'ankhora-living', nom: 'Living (visite)', compte_place: 1, nuit: 0 },
  { handle: 'ankhora-elevation', nom: 'Elevation (visite)', compte_place: 1, nuit: 0 },
  { handle: 'soin-seul', nom: 'Soin seul', compte_place: 0, nuit: 0 },
  { handle: 'nuit-seule', nom: 'Nuit seulement', compte_place: 0, nuit: 1 },
  { handle: 'ankhora-soin', nom: 'Soin seul (acheté en ligne)', compte_place: 0, nuit: 0 },
];

const DEFAULT_ESPACES = ['La Connectée', 'L’Expansive', 'La Vibrante'];

function open(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS reglages (cle TEXT PRIMARY KEY, valeur TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS espaces (
      id INTEGER PRIMARY KEY, nom TEXT NOT NULL UNIQUE, actif INTEGER NOT NULL DEFAULT 1, ordre INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS produits (
      handle TEXT PRIMARY KEY, nom TEXT NOT NULL, compte_place INTEGER NOT NULL, nuit INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS reservations (
      id INTEGER PRIMARY KEY,
      date TEXT NOT NULL,              -- AAAA-MM-JJ (jour de la visite)
      produit TEXT NOT NULL,           -- handle
      etat TEXT,                       -- état choisi (Clarté mentale, …)
      espace_id INTEGER REFERENCES espaces(id),
      nom TEXT NOT NULL, courriel TEXT, telephone TEXT,
      commande TEXT,                   -- AK1001
      ligne_id TEXT,                   -- id de la ligne de commande Shopify
      personnes INTEGER NOT NULL DEFAULT 1,
      source TEXT NOT NULL,            -- 'client' ou 'equipe'
      hors_capacite INTEGER NOT NULL DEFAULT 0,
      note TEXT,
      statut TEXT NOT NULL DEFAULT 'confirmee', -- confirmee | annulee | absent
      cle_import TEXT UNIQUE,          -- évite les doublons lors d'un import
      cree_le TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE IF NOT EXISTS jours (
      date TEXT PRIMARY KEY, bloque INTEGER NOT NULL DEFAULT 0, note TEXT);
    CREATE TABLE IF NOT EXISTS achats (
      id INTEGER PRIMARY KEY,
      cle TEXT NOT NULL UNIQUE,        -- identifiant stable (évite les doublons à chaque import ou synchro)
      source TEXT NOT NULL,            -- ancien | carbon | ankhora | equipe
      numero TEXT NOT NULL,            -- CL2545, AK0003, AK1001, IDO-ESSENTIEL4…
      groupe TEXT,                     -- corporatif, promo…
      nom TEXT, courriel TEXT, telephone TEXT,
      libelle TEXT,                    -- ce qui a été acheté, tel quel
      produit TEXT,                    -- produit du tableau (compte des places)
      handle TEXT, variante TEXT, etat TEXT,
      quantite INTEGER NOT NULL DEFAULT 1,
      utilise INTEGER NOT NULL DEFAULT 0, -- visites déjà faites avant le système
      montant REAL, date_achat TEXT, echeance TEXT,
      statut TEXT NOT NULL DEFAULT 'actif', -- actif | rabais | expire | annule
      ligne_id TEXT NOT NULL,          -- lien avec reservations.ligne_id
      note TEXT,
      maj_le TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE INDEX IF NOT EXISTS idx_achats_num ON achats(numero);
    CREATE INDEX IF NOT EXISTS idx_res_date ON reservations(date, statut);
    CREATE INDEX IF NOT EXISTS idx_res_ligne ON reservations(ligne_id, statut);
  `);
  const has = db.prepare('SELECT COUNT(*) n FROM reglages').get().n;
  if (!has) {
    const ins = db.prepare('INSERT INTO reglages (cle, valeur) VALUES (?, ?)');
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) ins.run(k, JSON.stringify(v));
    const ie = db.prepare('INSERT INTO espaces (nom, ordre) VALUES (?, ?)');
    DEFAULT_ESPACES.forEach((n, i) => ie.run(n, i));
    const ip = db.prepare('INSERT INTO produits (handle, nom, compte_place, nuit) VALUES (?, ?, ?, ?)');
    for (const p of DEFAULT_PRODUITS) ip.run(p.handle, p.nom, p.compte_place, p.nuit);
  }
  const ip2 = db.prepare('INSERT OR IGNORE INTO produits (handle, nom, compte_place, nuit) VALUES (?, ?, ?, ?)');
  for (const p of DEFAULT_PRODUITS) ip2.run(p.handle, p.nom, p.compte_place, p.nuit);
  // Heure ou bloc choisi (Découverte, Exploration)
  if (!db.prepare("SELECT 1 FROM pragma_table_info('reservations') WHERE name = 'plage'").get()) db.exec('ALTER TABLE reservations ADD COLUMN plage TEXT');
  require('./clients').init(db);
  require('./envois').init(db);
  // V6.2 (Mélanie, 14 déc. 2026) : opérations du jour qui ne sont ni des soins ni des parcours (ex. ramonage), avec une heure et une note
  db.exec(`CREATE TABLE IF NOT EXISTS operations (id INTEGER PRIMARY KEY AUTOINCREMENT, date TEXT NOT NULL, heure TEXT, titre TEXT NOT NULL, note TEXT, qui TEXT, cree_le TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE INDEX IF NOT EXISTS idx_ops_date ON operations(date);`);
  // V8.9 (26 déc. 2026) : paiement en versements (Appstle) : le plan de l'achat de départ et chaque versement reçu
  for (const [c, t] of [['plan_id', 'TEXT'], ['plan_nom', 'TEXT'], ['versements', 'INTEGER']]) if (!db.prepare("SELECT 1 FROM pragma_table_info('achats') WHERE name = ?").get(c)) db.exec(`ALTER TABLE achats ADD COLUMN ${c} ${t}`);
  db.exec(`CREATE TABLE IF NOT EXISTS versements (id INTEGER PRIMARY KEY AUTOINCREMENT, achat_id INTEGER NOT NULL, ligne_id TEXT NOT NULL UNIQUE, numero TEXT, montant REAL, date TEXT NOT NULL,
    cree_le TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE INDEX IF NOT EXISTS idx_versements_achat ON versements(achat_id);`);
  // V9.0 (Val, 26 déc. 2026) : offres fidélité de 24 heures (un lien personnel, un code Shopify à usage unique)
  db.exec(`CREATE TABLE IF NOT EXISTS offres_fidelite (id INTEGER PRIMARY KEY AUTOINCREMENT, jeton TEXT NOT NULL UNIQUE, nom TEXT, courriel TEXT NOT NULL,
    offre TEXT NOT NULL, libelle TEXT, variant_id TEXT, code TEXT NOT NULL, discount_id TEXT, prix REAL, prix_regulier REAL, cree_le TEXT NOT NULL, expire_le TEXT NOT NULL,
    envoye INTEGER NOT NULL DEFAULT 0, cree_par TEXT, utilisee_le TEXT, numero TEXT, retiree_le TEXT)`);
  // V8.7 (Val, 25 déc. 2026) : rabais d'un achat échu appliqué sur un parcours à prix régulier (le surplus reste sur l'achat d'origine)
  db.exec(`CREATE TABLE IF NOT EXISTS rabais_appliques (id INTEGER PRIMARY KEY AUTOINCREMENT, achat_id INTEGER NOT NULL, numero TEXT NOT NULL, montant REAL NOT NULL,
    vers_numero TEXT, parcours TEXT, prix REAL, a_payer REAL, date TEXT NOT NULL, par TEXT, cree_le TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE INDEX IF NOT EXISTS idx_rabais_achat ON rabais_appliques(achat_id);`);
  // V5 (Valérie, 13 déc. 2026) : on garde la trace des annulations et des absences pour les statistiques
  if (!db.prepare("SELECT 1 FROM pragma_table_info('reservations') WHERE name = 'annule_le'").get()) db.exec('ALTER TABLE reservations ADD COLUMN annule_le TEXT');
  if (!db.prepare("SELECT 1 FROM pragma_table_info('reservations') WHERE name = 'annule_par'").get()) db.exec('ALTER TABLE reservations ADD COLUMN annule_par TEXT');
  // V8 (Val, 22 déc. 2026) : une réservation corrigée après sa journée garde la trace de qui l'a corrigée et quand
  if (!db.prepare("SELECT 1 FROM pragma_table_info('reservations') WHERE name = 'corrige'").get()) db.exec('ALTER TABLE reservations ADD COLUMN corrige TEXT');
  // Promo portes ouvertes des 3 et 4 janvier : elle comprend un soin nocturne (Valérie, 7 déc. 2026)
  db.exec("UPDATE produits SET nuit = 1 WHERE handle LIKE 'ancien-%' AND (handle LIKE '%po-3-4%' OR handle LIKE '%po-34%' OR lower(nom) LIKE 'po 3%4%') AND nuit = 0");
  // Anciens forfaits « 1 dodo » ou « + nuit » : ils comprennent un soin nocturne
  db.exec("UPDATE produits SET nuit = 1 WHERE handle LIKE 'ancien-%' AND (handle LIKE '%dodo%' OR handle LIKE '%nuit%') AND nuit = 0");
  // « Faire ses provisions » : échéance ramenée du 30 avril au 28 février 2027 (Valérie, 5 déc. 2026), une seule fois
  if (!db.prepare("SELECT 1 FROM reglages WHERE cle = 'provision_2027_02'").get()) {
    db.exec("UPDATE achats SET echeance = '2027-02-28' WHERE echeance = '2027-04-30' AND lower(COALESCE(libelle, '') || ' ' || COALESCE(groupe, '') || ' ' || COALESCE(produit, '')) LIKE '%provision%'");
    const r = db.prepare("SELECT valeur FROM reglages WHERE cle = 'regles_echeance'").get();
    if (r) {
      const regles = JSON.parse(r.valeur).map((x) => (x.nom === 'Provision' && x.date === '2027-04-30' ? { ...x, date: '2027-02-28' } : x));
      db.prepare("UPDATE reglages SET valeur = ? WHERE cle = 'regles_echeance'").run(JSON.stringify(regles));
    }
    db.prepare("INSERT INTO reglages (cle, valeur) VALUES ('provision_2027_02', '1')").run();
  }
  return db;
}

function settings(db) {
  const out = { ...DEFAULT_SETTINGS };
  for (const r of db.prepare('SELECT cle, valeur FROM reglages').all()) out[r.cle] = JSON.parse(r.valeur);
  return out;
}

function setSetting(db, cle, valeur) {
  db.prepare('INSERT INTO reglages (cle, valeur) VALUES (?, ?) ON CONFLICT(cle) DO UPDATE SET valeur = excluded.valeur')
    .run(cle, JSON.stringify(valeur));
}

module.exports = { open, settings, setSetting, DEFAULT_SETTINGS };
