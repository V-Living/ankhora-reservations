// V6.9 (Val, 18 déc. 2026) : rapport financier d'une période (mois entiers) et résumé PDF du mois.
// Revenus de tout (sur place : Square puis caisse Shopify ; en ligne : ankhora.care et, jusqu'à fin décembre, le Shopify de Carbon Living),
// salaires, commissions et pourboires par personne, dépenses, et ce que chacun représente sur les revenus.
// Les chiffres de paie viennent du Google Sheet « Ankhora · Rapport ventes, paie et comparatifs », reçu chaque nuit.
// Aucun nom de client ici : seulement l'équipe.
'use strict';
const { esc, LOGO } = require('./views');

const DEBUT = '202608'; // août 2026 : avant, les ventes Square mêlent Carbon Living et Ankhora

const nombre = (v) => { if (v == null || v === '' || v === '-') return 0; if (typeof v === 'number') return v; const t = String(v).replace(/[\s$  ]/g, '').replace(',', '.'); const x = parseFloat(t); return isNaN(x) ? 0 : x; };
const moisCle = (v) => { const t = String(v == null ? '' : v).replace(/\D/g, ''); return t.length >= 6 ? t.slice(0, 6) : ''; };
const moisSuivant = (m) => (Number(m.slice(5)) === 12 ? `${Number(m.slice(0, 4)) + 1}-01` : `${m.slice(0, 4)}-${String(Number(m.slice(5)) + 1).padStart(2, '0')}`);
const moisAvant = (m, n = 1) => { let y = Number(m.slice(0, 4)); let mo = Number(m.slice(5)) - n; while (mo < 1) { mo += 12; y--; } return `${y}-${String(mo).padStart(2, '0')}`; };
const MOIS = /^\d{4}-(0[1-9]|1[0-2])$/;
const nomMois = (m) => new Date(m + '-15T12:00:00Z').toLocaleDateString('fr-CA', { month: 'long', year: 'numeric', timeZone: 'UTC' });

/** Les mois AAAA-MM de « de » à « a », inclus (au plus 36). */
function moisListe(de, a) {
  const out = [];
  for (let m = de; m <= a && out.length < 36; m = moisSuivant(m)) out.push(m);
  return out;
}

/** Plages proposées, toujours en mois entiers (la paie se calcule par mois). */
function plages(auj) {
  const m = auj.slice(0, 7); const p = moisAvant(m); const an = Number(auj.slice(0, 4)) - 1;
  return [
    { cle: 'courant', nom: 'Mois en cours', de: m, a: m },
    { cle: 'dernier', nom: 'Dernier mois', de: p, a: p },
    { cle: 'trois', nom: '3 derniers mois', de: moisAvant(m, 3), a: p },
    { cle: 'annee', nom: 'L’année dernière', de: `${an}-01`, a: `${an}-12` },
  ];
}

/** Période demandée : ?plage=…, ou ?de=AAAA-MM&a=AAAA-MM ; par défaut le dernier mois. */
function periode(q, auj) {
  const ps = plages(auj);
  const pr = ps.find((x) => x.cle === q.plage);
  if (pr) return { ...pr };
  if (MOIS.test(q.de || '') && MOIS.test(q.a || '')) {
    const [de, a] = q.de <= q.a ? [q.de, q.a] : [q.a, q.de];
    const liste = moisListe(de, a);
    return { cle: 'choix', nom: 'Plage choisie', de, a: liste[liste.length - 1] };
  }
  return { ...ps[1] };
}

/**
 * Calcule le rapport. F = données du Sheet (feuille_rapport), enLigne = { 'AAAA-MM': montant avant taxes } des ventes ankhora.care en ligne.
 */
function calculer(F, enLigne, de, a, auj) {
  F = F && typeof F === 'object' ? F : {};
  const mois = moisListe(de, a);
  const cles = mois.map((m) => m.replace('-', ''));
  const dans = (k) => cles.includes(k);
  // Sur place : Mensuel du Sheet (Square et caisse Shopify), avec le calcul Square quand le Sheet le demande (ex. septembre)
  const remplace = {};
  for (const h of Array.isArray(F.historique) ? F.historique : []) { const k = moisCle(h.mois); if (k && /^o/i.test(String(h.remplace || ''))) remplace[k] = nombre(h.ventes_nettes); }
  const surPlace = {};
  for (const r of Array.isArray(F.mensuel) ? F.mensuel : []) { const k = moisCle(r.mois); if (dans(k) && k >= DEBUT) { const v = nombre(r.ventes_nettes); surPlace[k] = remplace[k] != null && v ? remplace[k] : v; } }
  const enLigneCL = {};
  for (const r of Array.isArray(F.en_ligne) ? F.en_ligne : []) { const k = moisCle(r.mois); if (dans(k) && k >= DEBUT) enLigneCL[k] = (enLigneCL[k] || 0) + nombre(r.montant); }
  const parMois = cles.map((k, i) => {
    const ak = Math.max(0, Number((enLigne || {})[mois[i]]) || 0);
    const o = { mois: mois[i], surPlace: surPlace[k] || 0, enLigneAk: ak, enLigneCL: enLigneCL[k] || 0 };
    o.total = o.surPlace + o.enLigneAk + o.enLigneCL;
    o.sansDonnees = k < DEBUT;
    o.aDate = mois[i] === auj.slice(0, 7);
    return o;
  });
  const somme = (k) => parMois.reduce((t, x) => t + x[k], 0);
  const revenus = { surPlace: somme('surPlace'), enLigneAk: somme('enLigneAk'), enLigneCL: somme('enLigneCL'), total: somme('total') };

  // Paie par personne (onglet Paie du Sheet) : salaire = accueil + soins + ajustement
  const P = {};
  for (const r of Array.isArray(F.paie) ? F.paie : []) {
    const k = moisCle(r.mois); const nom = String(r.personne || '').trim();
    if (!dans(k) || !nom) continue;
    const x = P[nom] || (P[nom] = { personne: nom, jours: 0, salaire: 0, commission: 0, pourboires: 0 });
    x.jours += nombre(r.jours); x.salaire += nombre(r.salaire) + nombre(r.soins) + nombre(r.ajustement);
    x.commission += nombre(r.commission); x.pourboires += nombre(r.pourboires);
  }
  const personnes = Object.values(P).filter((x) => x.salaire || x.commission || x.pourboires)
    .map((x) => ({ ...x, total: x.salaire + x.commission + x.pourboires })).sort((x, y) => y.total - x.total);
  const tot = (k) => personnes.reduce((t, x) => t + x[k], 0);
  const paie = { salaires: tot('salaire'), commissions: tot('commission'), pourboires: tot('pourboires') };

  // Dépenses : seulement si le Sheet en envoie (source à confirmer avec Val)
  let depenses = null;
  if (Array.isArray(F.depenses)) {
    const c = {};
    for (const r of F.depenses) { const k = moisCle(r.mois); if (!dans(k)) continue; const cat = String(r.categorie || 'Autres').trim() || 'Autres'; c[cat] = (c[cat] || 0) + nombre(r.montant); }
    const lignes = Object.entries(c).map(([categorie, montant]) => ({ categorie, montant })).filter((x) => x.montant).sort((x, y) => y.montant - x.montant);
    depenses = { lignes, total: lignes.reduce((t, x) => t + x.montant, 0) };
  }
  const part = (x) => (revenus.total ? x / revenus.total : null);
  const pct = { salaires: part(paie.salaires), commissions: part(paie.commissions), pourboires: part(paie.pourboires), depenses: depenses ? part(depenses.total) : null };
  const reste = depenses ? revenus.total - paie.salaires - paie.commissions - depenses.total : null;
  const titre = mois.length === 1 ? nomMois(mois[0]) : `${nomMois(mois[0])} à ${nomMois(mois[mois.length - 1])}`;
  return { de, a: mois[mois.length - 1], mois, titre: titre.replace(/^./, (x) => x.toUpperCase()), parMois, revenus, personnes, paie, depenses, pct, reste, recuLe: F.recu_le || null };
}

/** Ventes ankhora.care en ligne (pas la caisse : elle est déjà dans le Sheet), avant taxes, par mois. */
function enLigneParMois(db, de, a) {
  const out = {};
  const rows = db.prepare("SELECT substr(date, 1, 7) m, SUM(sous_total) t FROM ventes WHERE canal = 'en ligne' AND annule = 0 AND date >= ? AND date <= ? GROUP BY m")
    .all(de + '-01', a + '-31');
  for (const r of rows) out[r.m] = r.t || 0;
  return out;
}

const argent = (n) => new Intl.NumberFormat('fr-CA', { style: 'currency', currency: 'CAD' }).format(Number(n) || 0);
const pourcent = (x) => (x == null || !isFinite(x) ? '—' : `${(Math.round(x * 1000) / 10).toLocaleString('fr-CA')} %`);

const CSS = `.rp{color:#1A1714;font-family:"Source Sans 3",Helvetica,Arial,sans-serif;font-size:14px;line-height:1.45}
.rp h2{font-family:"Source Serif 4",Georgia,serif;font-weight:400;font-size:22px;margin:28px 0 8px}
.rp .sub{color:#7A716A;margin:0 0 10px}
.rp .cartes{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin:14px 0}
.rp .carte{border:1px solid #E2D9CC;border-radius:10px;padding:12px 14px;background:#FBF8F3}
.rp .carte .l{font-size:12px;color:#7A716A;text-transform:uppercase;letter-spacing:.06em}
.rp .carte .g{font-family:"Source Serif 4",Georgia,serif;font-size:24px;margin-top:4px}
.rp table{width:100%;border-collapse:collapse;margin:6px 0 4px}
.rp th,.rp td{text-align:right;padding:7px 8px;border-bottom:1px solid #E2D9CC;white-space:nowrap}
.rp th:first-child,.rp td:first-child{text-align:left;white-space:normal}
.rp th{font-size:12px;color:#7A716A;font-weight:600}
.rp tr.tot td{font-weight:700;border-top:2px solid #1A1714}
.rp .note{color:#7A716A;font-size:12px}
.rp .manque{border:1px dashed #C57B4E;border-radius:10px;padding:10px 14px;color:#7a4a2c;background:#fdf6f0}`;

/** Le contenu du rapport (sans en-tête de page) */
function corps(r) {
  const ligneMois = r.parMois.map((x) => `<tr><td>${esc(nomMois(x.mois))}${x.aDate ? ' (à date)' : ''}${x.sansDonnees ? ' (aucune donnée)' : ''}</td><td>${argent(x.surPlace)}</td><td>${argent(x.enLigneAk)}</td><td>${argent(x.enLigneCL)}</td><td><b>${argent(x.total)}</b></td></tr>`).join('');
  const lignesP = r.personnes.map((x) => `<tr><td>${esc(x.personne)}</td><td>${Math.round(x.jours) || '—'}</td><td>${argent(x.salaire)}</td><td>${argent(x.commission)}</td><td>${argent(x.pourboires)}</td><td><b>${argent(x.total)}</b></td></tr>`).join('');
  const dep = r.depenses
    ? `<table><thead><tr><th>Catégorie</th><th>Montant</th><th>Sur les revenus</th></tr></thead><tbody>
      ${r.depenses.lignes.map((x) => `<tr><td>${esc(x.categorie)}</td><td>${argent(x.montant)}</td><td>${pourcent(r.revenus.total ? x.montant / r.revenus.total : null)}</td></tr>`).join('')}
      <tr class="tot"><td>Total des dépenses</td><td>${argent(r.depenses.total)}</td><td>${pourcent(r.pct.depenses)}</td></tr></tbody></table>`
    : '';
  return `<div class="rp">
  <div class="cartes">
    <div class="carte"><div class="l">Revenus</div><div class="g">${argent(r.revenus.total)}</div></div>
    <div class="carte"><div class="l">Salaires / revenus</div><div class="g">${pourcent(r.pct.salaires)}</div></div>
    <div class="carte"><div class="l">Commissions / revenus</div><div class="g">${pourcent(r.pct.commissions)}</div></div>
    <div class="carte"><div class="l">Pourboires / revenus</div><div class="g">${pourcent(r.pct.pourboires)}</div></div>
    ${r.depenses ? `<div class="carte"><div class="l">Dépenses / revenus</div><div class="g">${pourcent(r.pct.depenses)}</div></div>` : ''}
  </div>
  <h2>Revenus</h2>
  <p class="sub">Avant taxes. Sur place : Square, puis la caisse Shopify d’ankhora.care. En ligne : le site ankhora.care, et les parcours Ankhora vendus sur le Shopify de Carbon Living.</p>
  <table><thead><tr><th>Mois</th><th>Sur place</th><th>En ligne ankhora.care</th><th>En ligne Carbon Living</th><th>Total</th></tr></thead>
  <tbody>${ligneMois}<tr class="tot"><td>Total</td><td>${argent(r.revenus.surPlace)}</td><td>${argent(r.revenus.enLigneAk)}</td><td>${argent(r.revenus.enLigneCL)}</td><td>${argent(r.revenus.total)}</td></tr></tbody></table>
  <h2>Salaires, commissions et pourboires par personne</h2>
  <p class="sub">Salaire : accueil, soins et ajustements. Pourboires : partagés à parts égales entre les personnes présentes chaque jour.</p>
  ${r.personnes.length ? `<table><thead><tr><th>Personne</th><th>Jours</th><th>Salaire</th><th>Commission</th><th>Pourboires</th><th>Total</th></tr></thead>
  <tbody>${lignesP}<tr class="tot"><td>Total</td><td></td><td>${argent(r.paie.salaires)}</td><td>${argent(r.paie.commissions)}</td><td>${argent(r.paie.pourboires)}</td><td>${argent(r.paie.salaires + r.paie.commissions + r.paie.pourboires)}</td></tr>
  <tr><td>Sur les revenus</td><td></td><td>${pourcent(r.pct.salaires)}</td><td>${pourcent(r.pct.commissions)}</td><td>${pourcent(r.pct.pourboires)}</td><td></td></tr></tbody></table>` : '<p class="manque">Aucune paie reçue du rapport de nuit pour cette période.</p>'}
  ${dep ? `<h2>Dépenses</h2>${dep}` : ''}
  ${r.reste != null ? `<h2>Ce qui reste</h2><p>Revenus moins salaires, commissions et dépenses : <b>${argent(r.reste)}</b>. Les pourboires ne sont pas comptés : ils viennent des clients et retournent à l’équipe.</p>` : ''}
  <p class="note">Les pourboires ne font pas partie des revenus. Paie et ventes sur place : rapport de nuit du Google Sheet${r.recuLe ? `, reçu le ${esc(r.recuLe)}` : ''}. Aucune donnée fiable avant août 2026.</p>
</div>`;
}

/** Document complet, pour le PDF du mois (fond clair, bande foncée avec le logo blanc). */
function document(r) {
  return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>Rapport financier · ${esc(r.titre)}</title>
<style>body{margin:0;background:#fff}.bande{background:#1A1714;color:#ECE4D7;padding:22px 32px}.bande img{height:46px;display:block}
.bande p{margin:10px 0 0;font-family:"Source Serif 4",Georgia,serif;font-size:22px}.bande span{display:block;font-size:13px;color:#C9BBA8;margin-top:2px}
.contenu{padding:8px 32px 28px}${CSS}</style></head><body>
<div class="bande"><img src="${LOGO}" alt="Ankhora"><p>Rapport financier · ${esc(r.titre)}<span>S’ancrer pour s’élever</span></p></div>
<div class="contenu">${corps(r)}</div></body></html>`;
}

// ---------- Qui peut recevoir le rapport (Val, 20 déc. 2026) ----------
// Seule l'administratrice ajoute une adresse. Au départ, il n'y a que la sienne.
const COURRIEL = /^[^\s@<>"]+@[^\s@<>"]+\.[a-z]{2,}$/i;
function init(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS rapport_demandes (id INTEGER PRIMARY KEY AUTOINCREMENT, courriel TEXT NOT NULL, de TEXT NOT NULL, a TEXT NOT NULL,
    demande_le TEXT NOT NULL DEFAULT (datetime('now')), envoye_le TEXT)`);
}
function destinataires(db, admin) {
  const r = db.prepare("SELECT valeur FROM reglages WHERE cle = 'rapport_destinataires'").get();
  const l = r ? JSON.parse(r.valeur) : [admin];
  return [...new Set(l.map((x) => String(x).trim().toLowerCase()).filter(Boolean))];
}
function regler(db, liste) {
  db.prepare("INSERT INTO reglages (cle, valeur) VALUES ('rapport_destinataires', ?) ON CONFLICT(cle) DO UPDATE SET valeur = excluded.valeur").run(JSON.stringify(liste));
}
function ajouter(db, admin, courriel) {
  const c = String(courriel || '').trim().toLowerCase();
  if (!COURRIEL.test(c)) return { ok: false, err: 'Ce courriel n’a pas la bonne forme.' };
  const l = destinataires(db, admin); if (!l.includes(c)) l.push(c); regler(db, l);
  return { ok: true };
}
function retirer(db, admin, courriel) {
  const c = String(courriel || '').trim().toLowerCase();
  regler(db, destinataires(db, admin).filter((x) => x !== c));
  db.prepare('DELETE FROM rapport_demandes WHERE courriel = ? AND envoye_le IS NULL').run(c); // plus rien ne part à cette adresse
}
const peut = (db, admin, courriel) => destinataires(db, admin).includes(String(courriel || '').trim().toLowerCase());
/** Une personne de la liste demande le PDF d'une période : le script du Sheet l'envoie à son adresse. */
function demander(db, admin, courriel, de, a) {
  if (!peut(db, admin, courriel)) return { ok: false };
  if (!MOIS.test(de) || !MOIS.test(a)) return { ok: false };
  db.prepare('INSERT INTO rapport_demandes (courriel, de, a) VALUES (?, ?, ?)').run(String(courriel).trim().toLowerCase(), de, a);
  return { ok: true };
}
/** Demandes à envoyer, seulement pour les adresses encore dans la liste */
function enAttente(db, admin) {
  return db.prepare('SELECT id, courriel, de, a FROM rapport_demandes WHERE envoye_le IS NULL ORDER BY id LIMIT 20').all().filter((d) => peut(db, admin, d.courriel));
}
function envoye(db, id) { db.prepare("UPDATE rapport_demandes SET envoye_le = datetime('now') WHERE id = ? AND envoye_le IS NULL").run(Number(id)); }

module.exports = { init, destinataires, ajouter, retirer, peut, demander, enAttente, envoye, plages, periode, calculer, enLigneParMois, corps, document, moisListe, CSS, nomMois, moisAvant };
