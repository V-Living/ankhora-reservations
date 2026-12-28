// Tests : node test/run.js
'use strict';
const esc7 = (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
// Les tests ne doivent JAMAIS parler aux vrais services : Render lance `npm test`
// à chaque mise en ligne avec les vraies clés, et les réservations fictives
// (AK1001 « Anne Test », AK1002 « Béa Ajouts ») partaient en vrais courriels.
for (const k of Object.keys(process.env)) if (/^(KLAVIYO|SHOPIFY|AVIS_|SMTP|RESEND|SENDGRID)/.test(k)) delete process.env[k];
process.env.NODE_ENV = 'test';
process.env.CLE_RAPPORT_SHA256 = require('crypto').createHash('sha256').update('cle-test').digest('hex');
const assert = require('node:assert');
const http = require('node:http');
const { open, settings, setSetting } = require('../src/db');
const L = require('../src/logic');
const shopify = require('../src/shopify');

const db = open(':memory:');
const s = settings(db);
// Trouver le prochain jour ouvert
let d = L.addDays(L.today(), 1);
while (!s.jours_ouverts.includes(L.weekday(d))) d = L.addDays(d, 1);

// 12 places
for (let i = 0; i < 12; i++) assert.ok(L.reserver(db, { date: d, produit: 'ankhora-signature', nom: 'C' + i, source: 'client' }).ok);
assert.strictEqual(L.reserver(db, { date: d, produit: 'ankhora-signature', nom: 'X', source: 'client' }).ok, false, '13e refusée');
// Soin seul ne compte pas
assert.ok(L.reserver(db, { date: d, produit: 'soin-seul', nom: 'Soin', source: 'equipe' }).ok);
// Ajout manuel hors capacité
assert.ok(L.reserver(db, { date: d, produit: 'ankhora-signature', nom: 'Bypass', source: 'equipe', horsCapacite: true }).ok);
assert.strictEqual(L.occupation(db, d), 13);
const enc = L.encadrement(db, 13);
assert.deepStrictEqual([enc.accueil, enc.plancher], [2, 1]);
assert.deepStrictEqual([L.encadrement(db, 6).accueil, L.encadrement(db, 7).accueil], [1, 2]);

// Espaces de nuit
let d2 = L.addDays(d, 1);
while (!s.jours_ouverts.includes(L.weekday(d2))) d2 = L.addDays(d2, 1);
assert.ok(L.reserver(db, { date: d2, produit: 'ankhora-immersion', espaceNom: 'La Vibrante', nom: 'N1', source: 'client' }).ok);
assert.strictEqual(L.reserver(db, { date: d2, produit: 'ankhora-immersion', espaceNom: 'La Vibrante', nom: 'N2', source: 'client' }).ok, false);
assert.ok(L.reserver(db, { date: d2, produit: 'ankhora-immersion', espaceNom: 'La Connectée', nom: 'N3', source: 'client' }).ok);
assert.ok(L.reserver(db, { date: d2, produit: 'parcours-alta-vip', nom: 'N4', source: 'client' }).ok, 'VIP prend le dernier espace');
assert.strictEqual(L.reserver(db, { date: d2, produit: 'parcours-alta-vip', nom: 'N5', source: 'client' }).ok, false);
assert.strictEqual(L.journee(db, L.addDays(d2, 1)).departs.length, 3);

// Ligne de commande déjà réservée
assert.ok(L.reserver(db, { date: d2, produit: 'ankhora-decouverte', nom: 'L', ligne_id: 'gid://1', quantite: 1, source: 'client' }).ok);
assert.strictEqual(L.reserver(db, { date: d2, produit: 'ankhora-decouverte', nom: 'L', ligne_id: 'gid://1', quantite: 1, source: 'client' }).ok, false);

// Jour fermé
let ferme = L.addDays(L.today(), 1);
while (s.jours_ouverts.includes(L.weekday(ferme))) ferme = L.addDays(ferme, 1);
assert.strictEqual(L.reserver(db, { date: ferme, produit: 'ankhora-signature', nom: 'F', source: 'client' }).ok, false);

// Journée bloquée
let d3 = L.addDays(d2, 1);
while (!s.jours_ouverts.includes(L.weekday(d3))) d3 = L.addDays(d3, 1);
L.setJour(db, d3, true, 'Formation');
assert.strictEqual(L.reserver(db, { date: d3, produit: 'ankhora-signature', nom: 'B', source: 'client' }).ok, false);
assert.ok(L.reserver(db, { date: d3, produit: 'ankhora-signature', nom: 'B', source: 'equipe', horsCapacite: true }).ok);
assert.strictEqual(L.calendrier(db, 'ankhora-signature').find((c) => c.date === d3).ok, false);
assert.ok(!s.jours_ouverts.includes(4), 'fermé le jeudi');

// Import sans doublons
const imp = { produits: [{ handle: 'ancien-ae', nom: 'A&E (ALTA)', compte_place: 1, nuit: 0 }],
  reservations: [{ cle: 'x1', date: '2020-12-22', produit: 'ancien-ae', nom: 'Ancienne' }, { cle: 'x2', date: '2020-12-22', produit: 'nuit-seule', nom: 'Nuit', espace: 'La Vibrante' }],
  jours: [{ date: '2026-12-03', note: 'fermer', bloque: 1 }, { date: '2026-12-03', note: 'marché', bloque: 0 }] };
assert.deepStrictEqual(L.importer(db, imp), { ajoutees: 2, deja: 0, erreurs: [] });
assert.deepStrictEqual(L.importer(db, imp).deja, 2);
assert.strictEqual(L.jour(db, '2026-12-03').bloque, 1);
assert.strictEqual(L.jour(db, '2026-12-03').note, 'fermer · marché');

// Modifier
const idM = L.reserver(db, { date: d2, produit: 'nuit-seule', nom: 'Mod', source: 'equipe', horsCapacite: true }).id;
assert.ok(L.modifier(db, idM, { produit: 'ankhora-exploration', etat: 'Calme & Régulation' }, true).ok);
const rm = db.prepare('SELECT * FROM reservations WHERE id = ?').get(idM);
assert.strictEqual(rm.produit, 'ankhora-exploration'); assert.strictEqual(rm.etat, 'Calme & Régulation');

// Repas
const R = require('../src/repas'); R.init(db);
const idR = L.reserver(db, { date: d2, produit: 'ankhora-signature', nom: 'Repas', source: 'equipe', horsCapacite: true }).id;
R.remplacer(db, idR, R.depuisFormulaire({ repas_diner_0: 'Poké saumon', repas_diner_0_q: '2', repas_souper_0: 'Tofu bourguignon', repas_dejeuner_0: 'Petit-déjeuner' }));
const rc = R.recap(db, d2, L.addDays(d2, 1));
assert.strictEqual(rc[d2].diner['Poké saumon'].total, 2);
assert.strictEqual(rc[d2].souper['Tofu bourguignon'].total, 1);
assert.strictEqual(rc[L.addDays(d2, 1)].dejeuner['Petit-déjeuner'].total, 1, 'déjeuner le lendemain');
assert.strictEqual(R.commandesPoke(db, L.today()).length, 2);
assert.ok(L.importer(db, { reservations: [{ cle: 'x1', repas: [{ moment: 'diner', choix: 'Poké tofu' }] }] }).deja === 1);

// Réglage modifiable
setSetting(db, 'places_par_jour', 14);
assert.ok(L.reserver(db, { date: d, produit: 'ankhora-signature', nom: 'Après réglage', source: 'client' }).ok);

assert.strictEqual(shopify.normaliserNumero(' #ak1001 '), 'AK1001');
assert.strictEqual(shopify.normaliserNumero('drop table'), null);

// Parcours web complet avec une commande simulée
(async () => {
  process.env.SHOPIFY_SHOP = 'x'; process.env.SHOPIFY_ADMIN_TOKEN = 'x'; process.env.STAFF_PASSWORD = 'secret';
  shopify.trouverCommande = async (n, c) => (n === 'AK1001' && c === 'a@b.c' ? {
    name: 'AK1001', email: 'a@b.c', nom: 'Anne Test', telephone: '',
    lignes: [{ id: 'gid://L9', handle: 'ankhora-immersion', titre: 'Parcours Immersion', variante: 'Calme & Régulation / L’Expansive', quantite: 1 }],
  } : null);
  delete require.cache[require.resolve('../src/server')];
  const { createApp } = require('../src/server');
  const db2 = open(':memory:');
  const app2 = createApp(db2);
  const srv = http.createServer(app2).listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  const post = (p, data, h = {}) => fetch(base + p, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...h }, body: new URLSearchParams(data) });

  let r = await post('/reserver', { commande: 'AK1001', courriel: 'nope@x.y' });
  assert.strictEqual(r.status, 404);
  r = await post('/reserver', { commande: 'AK1001', courriel: 'a@b.c' });
  assert.strictEqual(r.status, 303);
  const loc = r.headers.get('location');
  const t = new URL(loc, base).searchParams.get('t');
  let html = await (await fetch(base + loc)).text();
  assert.ok(html.includes('Choisir ma date'));
  html = await (await fetch(`${base}/reserver/date?t=${t}&l=0`)).text();
  const m = html.match(/name="date" value="(\d{4}-\d{2}-\d{2})"/);
  assert.ok(m, 'au moins une date libre');
  r = await post('/reserver/confirmer', { t, l: '0', date: m[1] });
  html = await r.text();
  assert.ok(html.includes('Votre repas'), 'Immersion : choix du repas');
  r = await post('/reserver/confirmer', { t, l: '0', date: m[1], repas_ok: '1', repas_diner_0: 'Inventé' });
  assert.strictEqual(r.status, 400, 'choix hors menu refusé');
  r = await post('/reserver/confirmer', { t, l: '0', date: m[1], repas_ok: '1', repas_diner_0: 'Poké tofu', repas_souper_0: 'Tofu bourguignon' });
  html = await r.text();
  assert.strictEqual(r.status, 200);
  assert.ok(html.includes('C’est réservé'));
  const rp = db2.prepare('SELECT moment, choix, date FROM repas ORDER BY moment').all();
  assert.deepStrictEqual(rp.map((x) => x.moment + ':' + x.choix), ['dejeuner:Petit-déjeuner', 'diner:Poké tofu', 'souper:Tofu bourguignon']);
  const row = db2.prepare('SELECT r.*, e.nom espace FROM reservations r JOIN espaces e ON e.id = r.espace_id').get();
  assert.strictEqual(row.espace, 'L’Expansive');
  assert.strictEqual(row.etat, 'Calme & Régulation');
  r = await post('/reserver/confirmer', { t, l: '0', date: m[1] });
  assert.strictEqual(r.status, 303, 'plus rien à réserver');

  // Commande avec ajouts : Signature + nuit L'Expansive + crânio 45
  shopify.trouverCommande = async () => ({ name: 'AK1002', email: 'b@b.c', nom: 'Béa Ajouts', telephone: '', lignes: [
    { id: 'gid://P', handle: 'ankhora-signature', titre: 'Parcours Signature', variante: 'Clarté mentale', quantite: 1 },
    { id: 'gid://N', handle: 'ankhora-nuit', titre: 'Nuit à Ankhora', variante: 'La Vibrante', quantite: 1 },
    { id: 'gid://S', handle: 'ankhora-soin', titre: 'Soin', variante: 'Crânio-sensoriel / 45 min', quantite: 1 }] });
  r = await post('/reserver', { commande: 'AK1002', courriel: 'b@b.c' });
  const t2 = new URL(r.headers.get('location'), base).searchParams.get('t');
  html = await (await fetch(`${base}/reserver/commande?t=${t2}`)).text();
  assert.ok(html.includes('Crânio-sensoriel · 45 min') && html.includes('La Vibrante'), 'ajouts affichés');
  assert.strictEqual((html.match(/Choisir ma date/g) || []).length, 1, 'un seul parcours à réserver');
  r = await post('/reserver/confirmer', { t: t2, l: '0', date: m[1], repas_ok: '1', repas_diner_0: 'Poké saumon' });
  assert.strictEqual(r.status, 200);
  const rb = db2.prepare("SELECT r.id, e.nom espace FROM reservations r LEFT JOIN espaces e ON e.id = r.espace_id WHERE r.commande = 'AK1002'").get();
  assert.strictEqual(rb.espace, 'La Vibrante');
  const so = db2.prepare('SELECT * FROM soins WHERE reservation_id = ?').get(rb.id);
  assert.strictEqual(so.type + so.duree, 'Crânio-sensoriel45');

  // Lien signé du courriel
  const crypto2 = require('node:crypto');
  const { settings: st } = require('../src/db');
  shopify.trouverCommande = async (n, c, sans) => (sans && n === 'AK1003' ? { name: 'AK1003', email: 'x@y.z', nom: 'Lien Direct', telephone: '', lignes: [{ id: 'gid://D', handle: 'ankhora-decouverte', titre: 'Parcours Découverte', variante: 'Clarté mentale', quantite: 1 }] } : null);
  await fetch(base + '/reserver');
  r = await fetch(`${base}/r?c=AK1003&s=${'0'.repeat(64)}`, { redirect: 'manual' });
  assert.ok((await r.text()).includes('plus valide'), 'mauvaise signature refusée');
  // la clé est créée à la première visite des réglages ou du lien
  const cle = st(db2).cle_lien || (await (await fetch(base + '/equipe/reglages', { headers: { cookie: '' } })).text(), st(db2).cle_lien);
  const sig = crypto2.createHmac('sha256', st(db2).cle_lien).update('AK1003').digest('hex');
  r = await fetch(`${base}/r?c=AK1003&s=${sig}`, { redirect: 'manual' });
  assert.strictEqual(r.status, 303, 'lien signé accepté');
  const stat = 'https://ankhora.care/94617370794/orders/abc123def/authenticate?key=zz99';
  shopify.trouverCommande = async (n, c, sans) => (sans && n === 'AK1003' ? { name: 'AK1003', email: 'x@y.z', nom: 'Lien Direct', telephone: '', statusPageUrl: stat, lignes: [{ id: 'gid://D', handle: 'ankhora-decouverte', titre: 'Parcours Découverte', variante: 'Clarté mentale', quantite: 1 }] } : null);
  r = await fetch(`${base}/r?c=AK1003&u=${encodeURIComponent(stat.replace('zz99', 'bad1'))}`, { redirect: 'manual' });
  assert.ok((await r.text()).includes('retrouver'), 'mauvaise clé de commande refusée');
  r = await fetch(`${base}/r?c=AK1003&u=${encodeURIComponent(stat)}`, { redirect: 'manual' });
  assert.strictEqual(r.status, 303, 'lien avec la page de commande accepté');
  html = await (await fetch(base + r.headers.get('location'))).text();
  assert.ok(html.includes('Bonjour Lien') && html.includes('Choisir ma date'));

  // Équipe
  html = await (await fetch(base + '/equipe')).text();
  assert.ok(html.includes('Mot de passe'));
  r = await post('/equipe/connexion', { motdepasse: 'mauvais' });
  assert.strictEqual(r.status, 401);
  r = await post('/equipe/connexion', { motdepasse: 'secret' });
  const cookie = r.headers.get('set-cookie').split(';')[0];
  let nv = await (await fetch(base + '/equipe/nouveautes?depuis=1', { headers: { cookie } })).json();
  assert.ok(nv.max >= 2 && nv.nouvelles.length >= 1 && nv.nouvelles[0].commande, 'nouveautés');
  assert.ok(nv.nouvelles.some((n) => n.soins.includes('Crânio') && n.repas.includes('Dîner')), 'détails complets');
  // V6.7 : avis « Nouvel achat » pour les commandes ankhora.care
  nv = await (await fetch(base + '/equipe/nouveautes?depuis=1&achat=0', { headers: { cookie } })).json();
  const ma = nv.max_achat;
  db2.prepare("INSERT INTO achats (cle, source, numero, nom, libelle, produit, quantite, date_achat, statut, ligne_id) VALUES ('test-avis-1', 'ankhora', 'AK9101', 'Avis Exemple', 'Parcours Exploration', 'exploration', 1, '2026-12-17', 'actif', 'test-avis-1')").run();
  nv = await (await fetch(base + '/equipe/nouveautes?depuis=1&achat=' + ma, { headers: { cookie } })).json();
  assert.ok(nv.achats.length === 1 && nv.achats[0].numero === 'AK9101' && nv.achats[0].achat.includes('Exploration') && nv.max_achat > ma, 'avis nouvel achat');
  nv = await (await fetch(base + '/equipe/nouveautes?depuis=1&achat=' + nv.max_achat, { headers: { cookie } })).json();
  assert.strictEqual(nv.achats.length, 0, 'un achat déjà vu ne revient pas');
  db2.prepare("DELETE FROM achats WHERE cle = 'test-avis-1'").run();
  r = await fetch(base + '/equipe/apercu', { headers: { cookie }, redirect: 'manual' });
  const ta = new URL(r.headers.get('location'), base).searchParams.get('t');
  const avant = db2.prepare('SELECT COUNT(*) n FROM reservations').get().n;
  r = await post('/reserver/confirmer', { t: ta, l: '0', date: m[1], repas_ok: '1', repas_diner_0: 'Poké saumon' });
  assert.ok((await r.text()).includes('Aperçu'));
  assert.strictEqual(db2.prepare('SELECT COUNT(*) n FROM reservations').get().n, avant, 'aperçu sans enregistrement');
  html = await (await fetch(`${base}/equipe?date=${m[1]}`, { headers: { cookie } })).text();
  assert.ok(html.includes('Anne Test') && html.includes('L’Expansive'));
  r = await post('/equipe/reserver', { date: m[1], produit: 'ankhora-signature', nom: 'Sans état', personnes: '1' }, { cookie });
  assert.strictEqual(r.status, 400, 'profondeur sans état refusée');
  html = await (await fetch(`${base}/equipe?date=${m[1]}`, { headers: { cookie } })).text();
  assert.ok(html.includes('Profondeur du parcours') && html.includes('optgroup label="Parcours (profondeur)"'), 'profondeur et état côte à côte');
  r = await post('/equipe/reserver', { date: m[1], produit: 'ankhora-signature', etat: 'Calme & Régulation', nom: 'Walk-in', personnes: '2' }, { cookie });
  assert.strictEqual(r.status, 303);
  const rid = db2.prepare("SELECT id FROM reservations WHERE nom = 'Walk-in'").get().id;
  html = await (await fetch(`${base}/equipe/modifier?id=${rid}`, { headers: { cookie } })).text();
  assert.ok(html.includes('Modifier la réservation'));
  r = await post('/equipe/modifier', { id: String(rid), date: m[1], produit: 'ankhora-exploration', etat: 'Clarté mentale', nom: 'Walk-in modifié', personnes: '2', hors: '1', repas_diner_0: 'Poké saumon', repas_diner_0_q: '2' }, { cookie });
  html = await (await fetch(`${base}/equipe/cuisine?du=${m[1]}&au=${m[1]}`, { headers: { cookie } })).text();
  assert.ok(html.includes('3 × Poké saumon'), 'cuisine');
  html = await (await fetch(`${base}/equipe?date=${m[1]}`, { headers: { cookie } })).text();
  assert.ok(html.includes('Repas du jour'));
  assert.strictEqual(r.status, 303);
  assert.strictEqual(db2.prepare('SELECT nom FROM reservations WHERE id = ?').get(rid).nom, 'Walk-in modifié');
  // Soins : thérapeute, ajout, assignation
  r = await post('/equipe/reglages', { places: '12', horizon: '90', depart: '11h', jour3: '1', th_nouveau: 'Julie', th_jn_3: '1', th_jn_5: '1', th_maxn: '3' }, { cookie });
  const julie = db2.prepare("SELECT id FROM therapeutes WHERE nom = 'Julie'").get().id;
  {
    // Équipe ajoutée d'office, sans disponibilités ; jours entiers convertis en AM + PM
    const noms = db2.prepare('SELECT nom FROM therapeutes').all().map((t) => t.nom);
    for (const n of ['Nicole', 'Joelle McGuire', 'Mélanie Guay', 'Karine Labrecque', 'Sylvie Roy']) assert.ok(noms.includes(n), 'thérapeute ' + n);
    const S2 = require('../src/soins');
    const j = S2.therapeutes(db2).find((t) => t.nom === 'Julie');
    assert.deepStrictEqual(j.creneaux, ['3am', '3pm', '5am', '5pm']);
    const nic = S2.therapeutes(db2).find((t) => t.nom === 'Nicole');
    assert.deepStrictEqual(nic.creneaux, []);
    html = await (await fetch(`${base}/equipe/reglages`, { headers: { cookie } })).text();
    assert.ok(html.includes(`name="th_c${nic.id}_2_am"`), 'cases AM/PM');
    // Nicole : mardi PM seulement
    r = await post('/equipe/reglages', { places: '12', horizon: '90', depart: '11h', jour3: '1', [`th_nom${nic.id}`]: 'Nicole', [`th_c${nic.id}_2_pm`]: '1', [`th_max${nic.id}`]: '3', [`th_actif${nic.id}`]: '1',
      [`th_nom${j.id}`]: 'Julie', [`th_c${j.id}_3_am`]: '1', [`th_c${j.id}_3_pm`]: '1', [`th_c${j.id}_5_am`]: '1', [`th_max${j.id}`]: '3', [`th_actif${j.id}`]: '1' }, { cookie });
    const n2 = S2.therapeutes(db2).find((t) => t.nom === 'Nicole');
    assert.deepStrictEqual(n2.creneaux, ['2pm']); assert.deepStrictEqual(n2.jours, [2]);
    let mardi = L.today(); while (L.weekday(mardi) !== 2) mardi = L.addDays(mardi, 1);
    const dp = S2.dispo(db2, mardi).find((t) => t.nom === 'Nicole');
    assert.strictEqual(dp.moment, 'PM');
    let ven = L.today(); while (L.weekday(ven) !== 5) ven = L.addDays(ven, 1);
    assert.strictEqual(S2.dispo(db2, ven).find((t) => t.nom === 'Julie').moment, 'AM');
    // Sur appel + fins de semaine 1 sur 3 (Sylvie : dimanche, à compter d'un dimanche donné)
    const syl = S2.therapeutes(db2).find((t) => t.nom === 'Sylvie Roy');
    let dim = L.addDays(L.today(), 1); while (L.weekday(dim) !== 0) dim = L.addDays(dim, 1);
    r = await post('/equipe/reglages', { places: '12', horizon: '90', depart: '11h', jour3: '1', [`th_nom${syl.id}`]: 'Sylvie Roy', [`th_c${syl.id}_0_am`]: '1', [`th_c${syl.id}_0_pm`]: '1', [`th_c${syl.id}_2_am`]: 'a',
      [`th_freq${syl.id}`]: '3', [`th_fdeb${syl.id}`]: dim, [`th_max${syl.id}`]: '4', [`th_actif${syl.id}`]: '1' }, { cookie });
    const sy = S2.therapeutes(db2).find((t) => t.nom === 'Sylvie Roy');
    assert.deepStrictEqual(sy.creneaux, ['0am', '0pm']); assert.deepStrictEqual(sy.appel, ['2am']); assert.strictEqual(sy.rythme[0].freq, 3);
    const present = (d) => !!S2.dispo(db2, d).find((t) => t.nom === 'Sylvie Roy');
    assert.ok(present(dim)); assert.ok(!present(L.addDays(dim, 7))); assert.ok(!present(L.addDays(dim, 14))); assert.ok(present(L.addDays(dim, 21)));
    let mar = L.addDays(L.today(), 1); while (L.weekday(mar) !== 2) mar = L.addDays(mar, 1);
    const dpS = S2.dispo(db2, mar).find((t) => t.nom === 'Sylvie Roy');
    assert.strictEqual(dpS.moment, 'AM sur appel'); assert.ok(dpS.surAppel);
    html = await (await fetch(`${base}/equipe/reglages`, { headers: { cookie } })).text();
    assert.ok(html.includes(`name="th_c${syl.id}_2_am"`) && html.includes('>Appel<') && html.includes('1 sur 3'));
    // Samedis 1 sur 2 et dimanches 1 sur 3, chacun avec sa date
    let sam = L.addDays(L.today(), 1); while (L.weekday(sam) !== 6) sam = L.addDays(sam, 1);
    const dim2 = L.addDays(sam, 8);
    r = await post('/equipe/reglages', { places: '12', horizon: '90', depart: '11h', jour3: '1', [`th_nom${syl.id}`]: 'Sylvie Roy', [`th_c${syl.id}_0_am`]: '1', [`th_c${syl.id}_6_pm`]: '1',
      [`th_r${syl.id}_6_freq`]: '2', [`th_r${syl.id}_6_deb`]: sam, [`th_r${syl.id}_0_freq`]: '3', [`th_r${syl.id}_0_deb`]: dim2, [`th_max${syl.id}`]: '4', [`th_actif${syl.id}`]: '1' }, { cookie });
    assert.ok(present(sam) && !present(L.addDays(sam, 7)) && present(L.addDays(sam, 14)), 'samedi 1 sur 2');
    assert.ok(!present(L.addDays(sam, 1)), 'pas le dimanche de la même fin de semaine');
    assert.ok(present(dim2) && !present(L.addDays(dim2, 7)) && !present(L.addDays(dim2, 14)) && present(L.addDays(dim2, 21)), 'dimanche 1 sur 3');
    html = await (await fetch(`${base}/equipe/reglages`, { headers: { cookie } })).text();
    assert.ok(html.includes(`name="th_r${syl.id}_6_freq"`) && html.includes('Samedis') && html.includes('Dimanches'));
    // plusieurs nouvelles thérapeutes et espaces d'un coup
    assert.ok(html.includes('+ Ajouter une thérapeute') && html.includes('+ Ajouter un espace'));
    assert.ok(html.includes('i.name.replace(/_\\d+'), 'regex du bouton +');
    r = await post('/equipe/reglages', { places: '12', horizon: '90', depart: '11h', jour3: '1', th_nouveau_0: 'Test Un', thn_0_1am: '1', th_maxn_0: '2', th_nouveau_1: 'Test Deux', thn_1_4pm: '1', th_maxn_1: '3', esp_nouveau_0: 'Espace A', esp_nouveau_1: 'Espace B' }, { cookie });
    const t1 = S2.therapeutes(db2).find((t) => t.nom === 'Test Un'), t2 = S2.therapeutes(db2).find((t) => t.nom === 'Test Deux');
    assert.deepStrictEqual(t1.creneaux, ['1am']); assert.strictEqual(t2.max_par_jour, 3); assert.deepStrictEqual(t2.creneaux, ['4pm']);
    const enoms = db2.prepare('SELECT nom FROM espaces').all().map((e) => e.nom);
    assert.ok(enoms.includes('Espace A') && enoms.includes('Espace B'));
    db2.prepare("DELETE FROM therapeutes WHERE nom LIKE 'Test %'").run();
    db2.prepare("DELETE FROM espaces WHERE nom LIKE 'Espace _'").run();
    // remettre Julie mercredi + vendredi entiers pour la suite
    r = await post('/equipe/reglages', { places: '12', horizon: '90', depart: '11h', jour3: '1', [`th_nom${j.id}`]: 'Julie', [`th_j${j.id}_3`]: '1', [`th_j${j.id}_5`]: '1', [`th_max${j.id}`]: '3', [`th_actif${j.id}`]: '1' }, { cookie });
  }
  html = await (await fetch(`${base}/equipe/soins?du=${m[1]}&jours=62`, { headers: { cookie } })).text();
  assert.ok(html.includes('Crânio-sensoriel') && html.includes('Béa Ajouts'), 'soin acheté visible');
  r = await post('/equipe/soins/ajouter', { date: m[1], type: 'Neurosensoriel Régulation', duree: '90', client: 'Walk-in soin', therapeute: String(julie) }, { cookie });
  assert.strictEqual(r.status, 303);
  const sid = db2.prepare("SELECT id FROM soins WHERE client = 'Béa Ajouts'").get().id;
  r = await post('/equipe/soins/assigner', { id: String(sid), therapeute: String(julie) }, { cookie });
  assert.strictEqual(db2.prepare('SELECT therapeute_id FROM soins WHERE id = ?').get(sid).therapeute_id, julie);
  html = await (await fetch(`${base}/equipe?date=${m[1]}`, { headers: { cookie } })).text();
  assert.ok(html.includes('Soins du jour'));
  // Ajouter un soin directement depuis la journée
  assert.ok(html.includes('+ Ajouter un soin'));
  r = await post('/equipe/soins/ajouter', { date: m[1], retour: 'journee', type: 'Crânio-sensoriel', duree: '45', client: 'Sur place Test', therapeute: String(julie), commande: '#ak1003' }, { cookie });
  assert.strictEqual(r.status, 303); assert.ok(r.headers.get('location').startsWith(`/equipe?date=${m[1]}`));
  assert.strictEqual(db2.prepare("SELECT therapeute_id FROM soins WHERE client = 'Sur place Test'").get().therapeute_id, julie);
  // Tableau de gestion : 6 mois à faire défiler
  html = await (await fetch(`${base}/equipe?date=${L.today()}`, { headers: { cookie } })).text();
  assert.ok(html.includes(`/equipe?date=${L.addDays(L.today(), 180)}`), 'bande de 6 mois');
  r = await post('/equipe/jour', { date: m[1], bloque: '1', note: 'Formation massage' }, { cookie });
  assert.strictEqual(r.status, 303);
  html = await (await fetch(`${base}/equipe?date=${m[1]}`, { headers: { cookie } })).text();
  assert.ok(html.includes('Journée bloquée') && html.includes('Formation massage'));
  r = await post('/equipe/importer', { donnees: JSON.stringify({ reservations: [{ cle: 'z', date: m[1], produit: 'soin-seul', nom: 'Importée' }] }) }, { cookie });
  assert.strictEqual((await r.json()).ajoutees, 1);
  r = await post('/equipe/reglages', { places: '10', horizon: '90', depart: '11h', jour3: '1', esp_nouveau: 'La Lumineuse', p_h0: 'ankhora-decouverte', p_nom0: 'Découverte', p_place0: '1' }, { cookie });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(settings(db2).places_par_jour, 10);
  assert.ok(L.espaces(db2).some((e) => e.nom === 'La Lumineuse'));
  // Recherche équipe
  r = await post('/equipe/reserver', { date: m[1], produit: 'ankhora-signature', etat: 'Calme & Régulation', nom: 'Élodie Bélanger', courriel: 'Elo.B@Exemple.ca', telephone: '(450) 555-0199', commande: 'ak1077', hors: '1' }, { cookie });
  assert.strictEqual(r.status, 303, 'réservation équipe enregistrée');
  shopify.chercherCommandes = async () => [
    { name: 'AK1077', nom: 'Élodie Bélanger', email: 'elo.b@exemple.ca', telephone: '', creee: m[1] + 'T10:00:00Z', annulee: false, lignes: ['Parcours Signature'] },
    { name: 'AK1088', nom: 'Élodie Bélanger', email: 'elo.b@exemple.ca', telephone: '', creee: m[1] + 'T10:00:00Z', annulee: false, lignes: ['Parcours Découverte · Calme'] }];
  for (const q of ['AK1077', '#ak1077', 'elodie', 'BELANGER elodie', 'elo.b@exemple.ca', '555 0199', '4505550199']) {
    html = await (await fetch(`${base}/equipe/recherche?q=${encodeURIComponent(q)}`, { headers: { cookie } })).text();
    assert.ok(html.includes('Élodie Bélanger') && html.includes('AK1077'), 'recherche : ' + q);
  }
  assert.ok(html.includes('AK1088') && html.includes('pas encore réservée'), 'commande Shopify non réservée affichée');
  assert.ok(html.split('pas encore réservées')[0].includes('AK1077'), 'trouvée dans les réservations');
  assert.ok(!(html.split('pas encore réservées')[1] || '').includes('AK1077'), 'commande déjà réservée pas répétée');
  html = await (await fetch(`${base}/equipe/recherche?q=zzzz`, { headers: { cookie } })).text();
  assert.ok(html.includes('Aucune réservation trouvée'));
  html = await (await fetch(`${base}/equipe/recherche?q=elodie`)).text();
  assert.ok(!html.includes('Bélanger'), 'recherche protégée par le mot de passe');
  html = await (await fetch(`${base}/equipe`, { headers: { cookie } })).text();
  assert.ok(html.includes('action="/equipe/recherche"'), 'loupe dans la barre');
  // ---------- Base de données des achats ----------
  const AC = require('../src/achats');
  // Import Excel : aperçu puis confirmation
  const XB = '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';
  r = await post('/equipe/achats/importer', { nom: 'vieux-stock.xlsx', donnees: XB }, { cookie });
  html = await r.text();
  assert.ok(html.includes('Aperçu de l’import') && html.includes('Essentiel 4') && html.includes('CL2545'), 'aperçu de l’import');
  assert.ok(!db2.prepare("SELECT 1 FROM produits WHERE handle = 'ancien-essentiel-4'").get(), 'rien de créé avant la confirmation');
  const tok = html.match(/name="t" value="([0-9a-f]+)"/)[1];
  const sel = (k) => ((html.split(`name="m_${k}">`)[1] || '').split('</select>')[0].match(/value="(\d+)" selected/) || [])[1] ?? '';
  const mapF = Object.fromEntries(AC.CHAMPS.map(([k]) => ['m_' + k, sel(k)]));
  assert.strictEqual(mapF.m_numero, '2'); assert.strictEqual(mapF.m_courriel, '3'); assert.strictEqual(mapF.m_libelle, '5'); assert.strictEqual(mapF.m_prenom, '0');
  r = await post('/equipe/achats/importer/confirmer', { t: tok, ...mapF, echeance: '2027-01-31' }, { cookie });
  assert.strictEqual(r.status, 303, 'import confirmé');
  assert.strictEqual(db2.prepare("SELECT COUNT(*) n FROM achats WHERE source = 'ancien'").get().n, 3);
  const a1 = db2.prepare("SELECT * FROM achats WHERE numero = 'CL2545'").get();
  assert.strictEqual(a1.nom, 'Josée Côté'); assert.strictEqual(a1.produit, 'ancien-essentiel-4'); assert.strictEqual(a1.date_achat, '2026-03-14'); assert.strictEqual(a1.echeance, '2027-01-31', 'règle : anciens forfaits');
  const a2 = db2.prepare("SELECT * FROM achats WHERE numero = 'AK0003'").get();
  assert.strictEqual(a2.echeance, '2027-01-31', 'sans règle : date du formulaire'); assert.strictEqual(a2.produit, 'ankhora-signature'); assert.strictEqual(a2.etat, 'Calme & Régulation'); assert.strictEqual(a2.quantite, 2);
  assert.ok(db2.prepare("SELECT 1 FROM achats WHERE numero = 'IDO-ESSENTIEL4' AND quantite = 12").get(), 'code corporatif');
  // Réimport : pas de doublons
  r = await post('/equipe/achats/importer', { nom: 'vieux-stock.xlsx', donnees: XB }, { cookie });
  const tok2 = (await r.text()).match(/name="t" value="([0-9a-f]+)"/)[1];
  await post('/equipe/achats/importer/confirmer', { t: tok2, ...mapF }, { cookie });
  assert.strictEqual(db2.prepare("SELECT COUNT(*) n FROM achats WHERE source = 'ancien'").get().n, 3, 'pas de doublons');
  assert.strictEqual(db2.prepare("SELECT echeance FROM achats WHERE numero = 'CL2545'").get().echeance, '2027-01-31', 'échéance gardée');
  {
    // Réservation faite par l'équipe avec le numéro de commande → l'achat passe à « Tout réservé »
    db2.prepare("INSERT INTO achats (cle, source, numero, nom, libelle, produit, quantite, utilise, statut, ligne_id) VALUES ('t-88', 'ancien', 'CL8888', 'Test Huit', 'Parcours', 'ancien-essentiel', 2, 0, 'actif', 'L-88')").run();
    r = await post('/equipe/reserver', { date: m[1], produit: 'ankhora-signature', etat: 'Calme & Régulation', nom: 'Autre nom', personnes: '1', commande: 'cl8888', hors: '1' }, { cookie });
    assert.strictEqual(r.status, 303);
    const apres = AC.lister(db2, { q: 'CL8888' }).rows[0];
    assert.strictEqual(apres.reste, 1, 'réservation équipe reliée à l\'achat par le numéro');
    // Sans numéro : relié par le nom exact
    db2.prepare("INSERT INTO achats (cle, source, numero, nom, libelle, produit, quantite, utilise, statut, ligne_id) VALUES ('t-nc', 'ancien', 'CL9999', 'Nancy Caron', 'Parcours', 'ancien-essentiel', 1, 0, 'actif', 'L-NC')").run();
    r = await post('/equipe/reserver', { date: m[1], produit: 'ankhora-signature', etat: 'Calme & Régulation', nom: 'nancy caron', personnes: '1', hors: '1' }, { cookie });
    const nc = AC.lister(db2, { q: 'CL9999' }).rows[0];
    assert.strictEqual(nc.etape, 'reserve', 'Nancy Caron : tout réservé');
  }

  // Le client réserve avec un numéro CL et son courriel
  r = await post('/reserver', { commande: 'cl 2545', courriel: 'Josee@Exemple.ca' });
  assert.strictEqual(r.status, 303, 'CL + courriel');
  const tcl = new URL(r.headers.get('location'), base).searchParams.get('t');
  html = await (await fetch(`${base}/reserver/commande?t=${tcl}`)).text();
  assert.ok(html.includes('Essentiel 4') && html.includes('Choisir ma date'), 'parcours CL affiché');
  html = await (await fetch(`${base}/reserver/date?t=${tcl}&l=0`)).text();
  const dcl = html.match(/name="date" value="(\d{4}-\d{2}-\d{2})"/)[1];
  r = await post('/reserver/confirmer', { t: tcl, l: '0', date: dcl, repas_ok: '1' });
  assert.ok((await r.text()).includes('C’est réservé'), 'réservation CL');
  let ac = AC.lister(db2, { q: 'CL2545' }).rows[0];
  assert.strictEqual(ac.etape, 'reserve'); assert.strictEqual(ac.reservations.length, 1);
  {
    // Achat de 2 parcours : on choisit 1 ou 2 personnes pour la date ; une seule réservation pour le couple
    const base0 = db2.prepare("SELECT * FROM achats WHERE numero = 'CL2545'").get();
    db2.prepare("INSERT INTO achats (cle, source, numero, nom, courriel, libelle, produit, handle, variante, quantite, utilise, statut, ligne_id) VALUES ('t-77', 'ancien', 'CL7777', 'Duo Test', 'duo@ex.ca', ?, ?, ?, ?, 2, 0, 'actif', 'L-77')")
      .run(base0.libelle, base0.produit, base0.handle, base0.variante);
    r = await post('/reserver', { commande: 'CL7777', courriel: 'duo@ex.ca' }, { 'x-forwarded-for': '10.7.7.7' });
    const t7 = new URL(r.headers.get('location'), base).searchParams.get('t');
    html = await (await fetch(`${base}/reserver/date?t=${t7}&l=0`)).text();
    assert.ok(html.includes('Pour combien de personnes') && html.includes('2 personnes, la même journée'), 'choix du nombre de personnes');
    const d7 = html.match(/name="date" value="(\d{4}-\d{2}-\d{2})"/)[1];
    r = await post('/reserver/confirmer', { t: t7, l: '0', date: d7 });
    assert.ok((await r.text()).includes('Indiquez pour combien'), 'nombre obligatoire');
    r = await post('/reserver/confirmer', { t: t7, l: '0', date: d7, personnes: '2' });
    assert.ok((await r.text()).includes('2 personnes'), 'page des repas pour 2');
    r = await post('/reserver/confirmer', { t: t7, l: '0', date: d7, personnes: '2', repas_ok: '1' });
    assert.ok((await r.text()).includes('pour <b>2 personnes</b>'), 'réservé pour 2');
    assert.strictEqual(db2.prepare("SELECT personnes FROM reservations WHERE commande = 'CL7777'").get().personnes, 2);
    assert.strictEqual(AC.lister(db2, { q: 'CL7777' }).rows[0].etape, 'reserve', 'les 2 parcours sont réservés');
  }
  // Avec le téléphone (AK0003, sans courriel), formats différents
  r = await post('/reserver', { commande: 'AK0003', courriel: '514.555.2222' });
  assert.strictEqual(r.status, 303, 'AK0003 + téléphone');
  r = await post('/reserver', { commande: 'AK0003', courriel: 'autre@x.ca' });
  assert.strictEqual(r.status, 404, 'mauvais courriel refusé');
  // Converti en rabais : plus réservable en ligne
  const idAk = db2.prepare("SELECT id FROM achats WHERE numero = 'AK0003'").get().id;
  r = await post('/equipe/achats/modifier', { id: String(idAk), statut: 'rabais', echeance: '', note: 'Rabais 125 $', retour: '/equipe/achats' }, { cookie });
  assert.strictEqual(r.status, 303);
  r = await post('/reserver', { commande: 'AK0003', courriel: '5145552222' });
  html = await r.text();
  assert.ok(html.includes('date limite') && html.includes('250,00 $') && html.includes('prix régulier'), 'rabais : montant et appel');
  // Échu
  assert.strictEqual(db2.prepare("SELECT echeance FROM achats WHERE numero = 'IDO-ESSENTIEL4'").get().echeance, '2026-12-31', 'IDO : 31 décembre');
  db2.prepare("UPDATE achats SET echeance = '2020-01-01' WHERE numero = 'IDO-ESSENTIEL4'").run();
  assert.strictEqual(AC.lister(db2, { q: 'ido essentiel4' }).rows[0].etape, 'expire', 'échu');

  // Code partagé (IDO) : chacun ne voit que son achat
  r = await post('/equipe/achats/importer', { nom: 'ido.xlsx', donnees: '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' }, { cookie });
  html = await r.text();
  const tokI = html.match(/name="t" value="([0-9a-f]+)"/)[1];
  const mapI = Object.fromEntries(AC.CHAMPS.map(([k]) => ['m_' + k, sel(k)]));
  r = await post('/equipe/achats/importer/confirmer', { t: tokI, ...mapI }, { cookie });
  assert.strictEqual(r.status, 303);
  const ido = db2.prepare("SELECT * FROM achats WHERE numero = 'IDO-ESSENTIEL50' ORDER BY nom").all();
  assert.strictEqual(ido.length, 2, 'deux personnes, même code');
  assert.ok(ido.every((x) => x.echeance === '2026-12-31' && x.groupe === 'IDO (Idolem)'), 'IDO : 31 déc. et groupe');
  assert.strictEqual(db2.prepare("SELECT echeance FROM achats WHERE numero = 'CL2333'").get().echeance, '2027-01-31', '50 % semaine sans IDO : 28 févr.');
  const mca = db2.prepare("SELECT * FROM achats WHERE numero = 'CL2100'").get();
  assert.strictEqual(mca.echeance, '2026-12-31'); assert.strictEqual(mca.groupe, 'Mouvement C’est assez');
  const annie = AC.trouver(db2, 'Ido-Essentiel 50', 'annie@ido.ca');
  assert.strictEqual(annie.lignes.length, 1); assert.strictEqual(annie.nom, 'Annie Gagnon');
  assert.strictEqual(AC.trouver(db2, 'IDO-ESSENTIEL 50', 'bruno@ido.ca').nom, 'Bruno Roy');
  assert.strictEqual(AC.trouver(db2, 'IDO-ESSENTIEL50', 'zzz@ido.ca'), null);
  assert.strictEqual(AC.trouver(db2, 'IDO-ESSENTIEL50', null, true, { achatId: ido[1].id }).nom, 'Bruno Roy', 'lien équipe : la bonne personne');
  assert.strictEqual(AC.trouver(db2, 'IDO-ESSENTIEL50', null, true, { achatId: ido[1].id }).lignes.length, 1);
  // Carte cadeau : jamais réservable en ligne
  AC.enregistrer(db2, { cle: 'ancien:CARTE-014', source: 'ancien', numero: 'CARTE-014', nom: 'Gagnant pickleball', courriel: 'pb@x.ca', libelle: 'Carte cadeau 100 $', produit: 'carte-cadeau', montant: 100 });
  r = await post('/reserver', { commande: 'CARTE-014', courriel: 'pb@x.ca' });
  assert.ok((await r.text()).includes('carte cadeau'), 'carte : message');
  // Règles d'échéance appliquées après coup
  db2.prepare("INSERT INTO achats (cle, source, numero, libelle, quantite, ligne_id) VALUES ('t1', 'ancien', 'CL1999', 'Provision 150 $', 1, 'achat:t1')").run();
  r = await post('/equipe/achats/regles', {}, { cookie });
  assert.strictEqual(db2.prepare("SELECT echeance FROM achats WHERE numero = 'CL1999'").get().echeance, '2027-02-28', 'provision');
  // Page base de données, filtres et recherche
  html = await (await fetch(`${base}/equipe/achats`, { headers: { cookie } })).text();
  assert.ok(html.includes('Tout ce qui a été acheté') && html.includes('CL2545') && html.includes('IDO-ESSENTIEL4'));
  html = await (await fetch(`${base}/equipe/achats?etape=rabais`, { headers: { cookie } })).text();
  assert.ok(html.includes('AK0003') && !html.includes('CL2545'), 'filtre rabais');
  html = await (await fetch(`${base}/equipe/achats?q=ido`, { headers: { cookie } })).text();
  assert.ok(html.includes('IDO-ESSENTIEL4') && !html.includes('CL2545'), 'recherche code corpo');
  html = await (await fetch(`${base}/equipe/recherche?q=josee`, { headers: { cookie } })).text();
  assert.ok(html.includes('Base de données des achats') && html.includes('CL2545'), 'recherche générale inclut la base');
  html = await (await fetch(`${base}/equipe/achats`)).text();
  assert.ok(!html.includes('CL2545'), 'base protégée');

  // Synchro Carbon Living : seulement les produits Ankhora
  const faux = { gql: async () => ({ orders: { pageInfo: { hasNextPage: false }, nodes: [
    { name: '#CL2602', email: 'Lea@x.ca', phone: null, createdAt: '2026-12-03T15:00:00Z', cancelledAt: null, billingAddress: { firstName: 'Léa', lastName: 'Roy', phone: '819 555-3333' }, shippingAddress: null,
      lineItems: { nodes: [
        { id: 'gid://shopify/LineItem/1', title: 'Coffret des fêtes Ankhora — Parcours Exploration', variantTitle: 'Clarté mentale', quantity: 1, vendor: 'Ankhora', product: { handle: 'coffret-exploration' }, originalTotalSet: { shopMoney: { amount: '195.00' } } },
        { id: 'gid://shopify/LineItem/2', title: 'Huile C60 30 ml', variantTitle: null, quantity: 1, vendor: 'Carbon Living', product: { handle: 'huile-c60' }, originalTotalSet: { shopMoney: { amount: '89.00' } } }] } }] } }) };
  assert.strictEqual(await AC.synchroniser(db2, faux, 'carbon', '2026-11-01'), 1, 'seule la ligne Ankhora');
  await AC.synchroniser(db2, faux, 'carbon', '2026-11-01');
  const c1 = db2.prepare("SELECT * FROM achats WHERE source = 'carbon'").all();
  assert.strictEqual(c1.length, 1, 'synchro sans doublon');
  assert.strictEqual(c1[0].numero, 'CL2602'); assert.strictEqual(c1[0].nom, 'Léa Roy'); assert.strictEqual(c1[0].produit, 'ankhora-exploration'); assert.strictEqual(c1[0].variante, 'Clarté mentale');
  r = await post('/reserver', { commande: 'CL2602', courriel: 'lea@x.ca' });
  assert.strictEqual(r.status, 303, 'commande Carbon Living réservable');
  // Coffret « Je choisirai en réservant » : le client choisit son état
  await AC.synchroniser(db2, { gql: async () => ({ orders: { pageInfo: { hasNextPage: false }, nodes: [{ name: '#CL2663', email: 'simon@x.ca', phone: null, createdAt: '2026-12-05T10:00:00Z', cancelledAt: null,
    billingAddress: { firstName: 'Simon', lastName: 'C', phone: '' }, shippingAddress: null,
    lineItems: { nodes: [{ id: 'gid://shopify/LineItem/9', title: 'Coffret Exploration', variantTitle: 'Offrir un état / Je choisirai en réservant', quantity: 1, vendor: 'Ankhora', originalTotalSet: { shopMoney: { amount: '299.00' } } }] } }] } }) }, 'carbon', '2026-11-01');
  r = await post('/reserver', { commande: 'CL2663', courriel: 'simon@x.ca' });
  const ts = new URL(r.headers.get('location'), base).searchParams.get('t');
  html = await (await fetch(`${base}/reserver/date?t=${ts}&l=0`)).text();
  assert.ok(html.includes('Comment voulez-vous vous sentir') && html.includes('value="Calme &amp; Régulation"'), 'choix de l’état offert');
  const ds = html.match(/name="date" value="(\d{4}-\d{2}-\d{2})"/)[1];
  r = await post('/reserver/confirmer', { t: ts, l: '0', date: ds });
  assert.strictEqual(r.status, 400, 'état obligatoire');
  r = await post('/reserver/confirmer', { t: ts, l: '0', date: ds, etat: 'Calme & Régulation' });
  html = await r.text();
  if (!html.includes('C’est réservé')) { const m2 = html.match(/name="repas_(\w+)_0"/g) || []; assert.ok(html.includes('Le matin ou l’après-midi'), 'bloc AM/PM demandé'); r = await post('/reserver/confirmer', { t: ts, l: '0', date: ds, etat: 'Calme & Régulation', repas_ok: '1', plage: 'AM · 9 h à 12 h', ...Object.fromEntries(m2.map((x) => { const k = x.match(/repas_\w+_0/)[0]; return [k, (html.split(`name="${k}"`)[1].match(/<option>([^<]+)<\/option>/) || [])[1]]; })) }); html = await r.text(); }
  assert.ok(html.includes('C’est réservé'), 'réservé avec état');
  assert.strictEqual(db2.prepare("SELECT etat FROM reservations WHERE commande = 'CL2663'").get().etat, 'Calme & Régulation');
  assert.strictEqual(db2.prepare("SELECT plage FROM reservations WHERE commande = 'CL2663'").get().plage, 'AM · 9 h à 12 h', 'bloc enregistré');
  AC.enregistrer(db2, { cle: 'ancien:CL2121', source: 'ancien', numero: 'CL2121', nom: 'Cathy R', libelle: 'Essentiel', produit: 'ankhora-signature', quantite: 1 });
  const cc = await AC.completerCoordonnees(db2, { gql: async (q, v) => ({ orders: { nodes: v.q === 'name:#CL2121' ? [{ name: '#CL2121', email: 'Cathy@X.ca', phone: null, billingAddress: { phone: '5817220585' } }] : [] } }) });
  assert.deepStrictEqual(cc.trouves, ['CL2121'], 'courriel trouvé dans Carbon Living');
  assert.strictEqual(db2.prepare("SELECT courriel FROM achats WHERE numero = 'CL2121'").get().courriel, 'cathy@x.ca');
  const idC = db2.prepare("SELECT id FROM achats WHERE numero = 'CL2121'").get().id;
  await post('/equipe/achats/modifier', { id: String(idC), statut: 'actif', echeance: '', note: '', courriel: ' Cathy.R@X.ca ', telephone: '581 722-0585' }, { cookie });
  assert.strictEqual(db2.prepare('SELECT courriel FROM achats WHERE id = ?').get(idC).courriel, 'cathy.r@x.ca', 'courriel modifiable par l’équipe');
  // Échéance : pas de date après la date limite ; export des destinataires avec lien signé
  const ech = new Date(Date.now() + 20 * 86400e3).toISOString().slice(0, 10);
  AC.enregistrer(db2, { cle: 'ancien:AK0901', source: 'ancien', numero: 'AK0901', nom: 'Marie Échéance', courriel: 'marie@x.ca', libelle: 'Essentiel', produit: 'ankhora-signature', quantite: 1, echeance: ech });
  const ex = await (await fetch(`${base}/equipe/achats/export?echeance=${ech}`, { headers: { cookie } })).json();
  const me = ex.find((e) => e.numero === 'AK0901');
  assert.ok(me && me.lien.includes('/r?c=AK0901&a='), 'export avec lien');
  r = await fetch(base + new URL(me.lien).pathname + new URL(me.lien).search, { redirect: 'manual' });
  const te = new URL(r.headers.get('location'), base).searchParams.get('t');
  html = await (await fetch(`${base}/reserver/date?t=${te}&l=0`)).text();
  assert.ok(html.includes('au plus tard'), 'date limite affichée');
  assert.ok(!(html.match(/name="date" value="(\d{4}-\d{2}-\d{2})"/g) || []).some((v) => v.slice(-11, -1) > ech), 'aucune date après l’échéance');
  r = await fetch(`${base}/reserver?commande=AK0901&courriel=MARIE@x.ca`, { redirect: 'manual' });
  assert.strictEqual(r.status, 303, 'lien du courriel : ouvre le parcours');
  r = await fetch(`${base}/reserver?commande=AK0901&courriel=autre@x.ca`, { redirect: 'manual' });
  assert.strictEqual(r.status, 200, 'mauvais courriel : formulaire');
  r = await fetch(`${base}/reserver`, { redirect: 'manual' });
  assert.strictEqual(r.status, 200, 'V6.7 : la page « Réserver ma journée » reste (Val, 17 déc.)');
  r = await post('/reserver/confirmer', { t: te, l: '0', date: '2099-01-01', etat: 'Calme & Régulation' });
  assert.strictEqual(r.status, 400, 'date après l’échéance refusée');

  // Anciens forfaits : repas en sus (Essentiel) ou inclus (Ancrage), soin et soin nocturne en option, à régler sur place
  db2.prepare('UPDATE espaces SET actif = 1').run();
  const pe = AC.produitPour(db2, 'Essentiel 50%', true, true).produit;
  AC.enregistrer(db2, { cle: 'ancien:CL2113', source: 'ancien', numero: 'CL2113', nom: 'Suzanne F', courriel: 'suz@x.ca', libelle: 'Essentiel 50%', produit: pe, quantite: 1 });
  r = await fetch(`${base}/reserver?commande=CL2113&courriel=suz@x.ca`, { redirect: 'manual' });
  const tz = new URL(r.headers.get('location'), base).searchParams.get('t');
  html = await (await fetch(`${base}/reserver/date?t=${tz}&l=0`)).text();
  const dz = [...html.matchAll(/name="date" value="(\d{4}-\d{2}-\d{2})"/g)].pop()[1];
  html = await (await post('/reserver/confirmer', { t: tz, l: '0', date: dz })).text();
  assert.ok(html.includes('Voici vos choix, en sus') && html.includes('Dîner · 25\u00a0$'), 'repas en sus offert');
  assert.ok(html.includes('Neurosensoriel Régulation') && html.includes('Crânio-sensoriel · 90 min · 245\u00a0$') && html.includes('La Vibrante · 265\u00a0$'), 'soins et soin nocturne offerts');
  assert.ok(html.includes('La Vibrante · 265\u00a0$</label>') && !html.includes('petit-déjeuner inclus') && html.includes('Le petit-déjeuner du lendemain ?') && html.includes('17\u00a0$ par personne, si vous ajoutez un soin nocturne'), 'V8.5 : le soin nocturne ne promet pas le petit-déjeuner, offert à 17 $');
  html = await (await post('/reserver/confirmer', { t: tz, l: '0', date: dz, repas_ok: '1', sus_diner: 'Poké saumon', sus_souper: 'Tofu bourguignon', soin: 'Crânio-sensoriel|45', soin2: 'Neurosensoriel Performance|45', nuit_ajout: 'La Vibrante', sus_dejeuner: 'oui' })).text();
  assert.ok(html.includes('C’est réservé') && html.includes('total 602\u00a0$') && html.includes('Petit-déjeuner du lendemain 17\u00a0$'), 'ajouts confirmés (souper et petit-déjeuner avec la nuit)');
  assert.ok(html.includes('Votre réservation') && html.includes('Soin nocturne d’intégration · La Vibrante') && html.includes('Petit-déjeuner du lendemain, entre 8 h et 9 h</li>') && html.includes('Crânio-sensoriel · 45 min'), 'V8.4 : la page de confirmation montre tout ce qui est réservé (V8.5 : le petit-déjeuner payé, sans « inclus »)');
  const rz = db2.prepare("SELECT r.note, e.nom espace FROM reservations r LEFT JOIN espaces e ON e.id = r.espace_id WHERE commande = 'CL2113'").get();
  assert.strictEqual(rz.espace, 'La Vibrante'); assert.ok(rz.note.includes('À régler sur place'));
  assert.strictEqual(db2.prepare("SELECT COUNT(*) n FROM soins WHERE commande = 'CL2113'").get().n, 2, 'deux soins');
  const pa = AC.produitPour(db2, 'Ancrage & Équilibre', true, true).produit;
  AC.enregistrer(db2, { cle: 'ancien:CL2475', source: 'ancien', numero: 'CL2475', nom: 'Sabrina C', courriel: 'sab@x.ca', libelle: 'Ancrage & Équilibre', produit: pa, quantite: 1 });
  r = await fetch(`${base}/reserver?commande=CL2475&courriel=sab@x.ca`, { redirect: 'manual' });
  const tAn = new URL(r.headers.get('location'), base).searchParams.get('t');
  html = await (await post('/reserver/confirmer', { t: tAn, l: '0', date: dz })).text();
  assert.ok(html.includes('Inclus dans votre parcours') && !html.includes('Repas · en sus'), 'Ancrage : dîner inclus');
  // V8.5 (Val, 25 déc. 2026) : un soin nocturne ajouté sans le petit-déjeuner n'en compte aucun pour la cuisine
  const repasAn = (html.match(/name="repas_diner_0"[\s\S]*?<option>([^<]+)<\/option>/) || [])[1];
  html = await (await post('/reserver/confirmer', { t: tAn, l: '0', date: dz, repas_ok: '1', repas_diner_0: repasAn, nuit_ajout: 'La Connectée' })).text();
  assert.ok(html.includes('C’est réservé'), 'Ancrage + soin nocturne réservé');
  const idAn = db2.prepare("SELECT id FROM reservations WHERE commande = 'CL2475'").get().id;
  assert.ok(!db2.prepare('SELECT moment FROM repas WHERE reservation_id = ?').all(idAn).some((x) => x.moment === 'dejeuner'), 'pas de petit-déjeuner d’office avec un soin nocturne ajouté');
  const pd = AC.produitPour(db2, 'Essentiel 1 dodo', true, true).produit;
  assert.strictEqual(L.produit(db2, pd).nuit, 1, '1 dodo = soin nocturne');

  // Rapport : export CSV protégé par une clé
  r = await fetch(`${base}/api/rapport/soins.csv?cle=mauvaise`);
  assert.strictEqual(r.status, 403);
  const csvS = await (await fetch(`${base}/api/rapport/soins.csv?cle=cle-test&du=2020-01-01&au=2099-12-31`)).text();
  assert.ok(csvS.startsWith('date,heure,code') && /,C45,Crânio-sensoriel,45,/.test(csvS) && csvS.includes('CL2113'), 'soins exportés');
  const csvJ = await (await fetch(`${base}/api/rapport/jours.csv?cle=cle-test&du=${dz}&au=${dz}`)).text();
  assert.ok(csvJ.split('\n')[1].startsWith(dz), 'jours exportés');

  // Accès : invitation, rôles, journal
  const AU = require('../src/acces');
  r = await fetch(base + '/equipe/acces/ajouter', { method: 'POST', redirect: 'manual', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: 'nom=M%C3%A9lanie+Guay&courriel=mel%40ankhora.care&role=soutien' });
  const lienInv = decodeURIComponent(new URL(r.headers.get('location'), base).searchParams.get('lien'));
  const tInv = new URL(lienInv).searchParams.get('t');
  r = await fetch(base + '/equipe/invitation?t=' + tInv, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'mdp=unbonmotdepasse&mdp2=unbonmotdepasse' });
  assert.strictEqual(r.status, 303, 'mot de passe choisi');
  r = await fetch(base + '/equipe/connexion', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'courriel=MEL%40ankhora.care&motdepasse=unbonmotdepasse' });
  const ckMel = r.headers.get('set-cookie').split(';')[0];
  // V6.1 : connexion de l'équipe et mot de passe oublié
  {
    const form = (o) => ({ method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o).toString() });
    let h = await (await fetch(base + '/equipe')).text();
    assert.ok(h.includes('class="logo" src="') && !h.includes('<b>Ankhora</b>'), 'le logo, jamais le mot Ankhora écrit (Valérie, 16 déc.)');
    assert.ok(h.includes('name="identifiant"') && h.includes('autocomplete="off"') && h.includes('href="/equipe/oubli"'), 'connexion : case non remplie par Chrome et lien oublié');
    r = await fetch(base + '/equipe/connexion', form({ identifiant: '150, Chemin Foster', motdepasse: 'secret' }));
    assert.strictEqual(r.status, 303, 'une adresse remplie par Chrome est ignorée');
    r = await fetch(base + '/equipe/connexion', form({ identifiant: 'val@carbonliving.care', motdepasse: 'secret' }));
    assert.strictEqual(r.status, 303, 'courriel de l’administratrice accepté');
    h = await (await fetch(base + '/equipe/oubli')).text();
    assert.ok(h.includes('Recevoir un lien'), 'page mot de passe oublié');
    r = await fetch(base + '/equipe/oubli', form({ courriel: 'VAL@carbonliving.care' }));
    h = await r.text();
    assert.ok(r.status === 200 && h.includes('un lien part'), 'demande admin');
    const { settings: st, setSetting: ss } = require('../src/db');
    const ar = st(db2).admin_reinit;
    assert.ok(ar && ar.exp > Date.now() + 50 * 60e3 && ar.exp < Date.now() + 70 * 60e3, 'lien admin valable une heure');
    h = await (await fetch(base + '/equipe/oubli', form({ courriel: 'inconnu@ex.com' }))).text();
    assert.ok(h.includes('un lien part'), 'même réponse pour un inconnu');
    const crypto = require('crypto');
    const tk = 'jetontestadmin';
    ss(db2, 'admin_reinit', { h: crypto.createHash('sha256').update(tk).digest('hex'), exp: Date.now() + 3600e3 });
    r = await fetch(base + '/equipe/reinit?t=mauvais');
    assert.strictEqual(r.status, 410, 'mauvais lien refusé');
    h = await (await fetch(base + '/equipe/reinit?t=' + tk)).text();
    assert.ok(h.includes('Nouveau mot de passe'), 'page nouveau mot de passe');
    r = await fetch(base + '/equipe/reinit', form({ t: tk, mdp: 'court', mdp2: 'court' }));
    assert.strictEqual(r.status, 400, '10 caractères minimum');
    r = await fetch(base + '/equipe/reinit', form({ t: tk, mdp: 'nouveaumotdepasse', mdp2: 'nouveaumotdepasse' }));
    assert.ok(r.status === 303 && r.headers.get('set-cookie'), 'nouveau mot de passe enregistré, connectée');
    r = await fetch(base + '/equipe/reinit', form({ t: tk, mdp: 'autremotdepasse', mdp2: 'autremotdepasse' }));
    assert.strictEqual(r.status, 410, 'lien utilisable une seule fois');
    r = await fetch(base + '/equipe/connexion', form({ identifiant: '', motdepasse: 'nouveaumotdepasse' }));
    assert.strictEqual(r.status, 303, 'entre avec le nouveau mot de passe');
    r = await fetch(base + '/equipe/connexion', form({ identifiant: 'val@carbonliving.care', motdepasse: 'nouveaumotdepasse' }));
    assert.strictEqual(r.status, 303, 'entre avec son courriel et le nouveau mot de passe');
    r = await fetch(base + '/equipe/connexion', form({ motdepasse: 'secret' }));
    assert.strictEqual(r.status, 303, 'le mot de passe de Render marche encore');
    r = await fetch(base + '/equipe/connexion', form({ motdepasse: 'autremotdepasse' }));
    assert.strictEqual(r.status, 401, 'mauvais mot de passe refusé');
    // Membre de l'équipe : le lien d'invitation est renvoyé, son accès et son rôle restent
    r = await fetch(base + '/equipe/oubli', form({ courriel: 'mel@ankhora.care' }));
    const mel = db2.prepare("SELECT role, actif, invitation, hash FROM utilisateurs WHERE courriel = 'mel@ankhora.care'").get();
    assert.ok(mel.invitation && mel.hash && mel.role === 'soutien' && mel.actif === 1, 'membre : lien envoyé, rôle gardé');
    r = await fetch(base + '/equipe/connexion', form({ identifiant: 'mel@ankhora.care', motdepasse: 'unbonmotdepasse' }));
    assert.strictEqual(r.status, 303, 'son mot de passe actuel marche encore');
    h = await (await fetch(base + '/equipe/prospects', { headers: { cookie } })).text();
    assert.ok(h.includes('tr.reprow:hover>td{background:#F6F1EA;color:#1A1714') && h.includes('.reprow .a{margin-top:4px;font-size:15px;line-height:1.55;color:#1A1714'), 'notes des prospects en texte foncé');
    // V6.2 : opérations du jour (Mélanie)
    const dOp = L.addDays(L.today(), 7);
    r = await post('/equipe/operations/ajouter', { date: dOp, heure: '09:30', titre: 'Ramonage de la cheminée', note: 'Entrée arrière' }, { cookie });
    assert.strictEqual(r.status, 303, 'opération ajoutée');
    await post('/equipe/jour', { date: dOp, note: 'Grand ménage du printemps' }, { cookie });
    h = await (await fetch(`${base}/equipe?date=${dOp}`, { headers: { cookie } })).text();
    assert.ok(h.includes('À savoir aujourd’hui') && h.includes('Ramonage de la cheminée') && h.includes('>9 h 30<') && h.includes('Entrée arrière') && h.includes('Grand ménage du printemps'), 'opération et note en haut de la journée');
    assert.ok(h.indexOf('Ramonage de la cheminée') < h.indexOf('Qui vient aujourd’hui'), 'avant les réservations');
    assert.ok(h.includes('class="opdot"'), 'repère dans la bande des jours');
    h = await (await fetch(`${base}/equipe/calendrier?du=${dOp}`, { headers: { cookie } })).text();
    assert.ok(h.includes('class="cal-op">9 h 30 · Ramonage de la cheminée'), 'opération au calendrier');
    r = await fetch(base + '/equipe/operations/ajouter', { method: 'POST', redirect: 'manual', headers: { cookie: ckMel, 'content-type': 'application/x-www-form-urlencoded' }, body: 'date=' + dOp + '&titre=Test' });
    assert.strictEqual(r.status, 403, 'accès soutien : lecture seulement');
    const idOp = db2.prepare("SELECT id FROM operations WHERE titre = 'Ramonage de la cheminée'").get().id;
    await post('/equipe/operations/retirer', { id: String(idOp), date: dOp }, { cookie });
    h = await (await fetch(`${base}/equipe?date=${dOp}`, { headers: { cookie } })).text();
    assert.ok(!h.includes('<div class="op">'), 'opération retirée');
    await post('/equipe/jour', { date: dOp, note: '' }, { cookie });
    const AV = require('../src/avis');
    const co = AV.courrielOubliEquipe('Valérie', 'https://reservations.ankhora.care/equipe/reinit?t=x');
    assert.ok(co.html.includes('/equipe/reinit?t=x') && co.html.includes('L’équipe Ankhora') && co.html.includes('une heure'), 'courriel mot de passe oublié équipe');
  }
  html = await (await fetch(base + '/equipe/calendrier', { headers: { cookie: ckMel } })).text();
  assert.ok(html.includes('Accès soutien') && html.includes('cal-d') && !html.includes('/equipe/reglages"'), 'soutien voit le calendrier');
  r = await fetch(base + '/equipe/annuler', { method: 'POST', redirect: 'manual', headers: { cookie: ckMel, 'content-type': 'application/x-www-form-urlencoded' }, body: 'id=1' });
  assert.strictEqual(r.status, 403, 'soutien ne change rien');
  r = await fetch(base + '/equipe/acces', { headers: { cookie: ckMel } });
  assert.strictEqual(r.status, 403, 'soutien sans accès admin');
  html = await (await fetch(base + '/equipe/nocturnes', { headers: { cookie } })).text();
  assert.ok(html.includes('Taux d’occupation'), 'soins nocturnes');
  html = await (await fetch(base + '/equipe/journal', { headers: { cookie } })).text();
  assert.ok(html.includes('Accès ajouté') && html.includes('Mélanie Guay') && html.includes('Connexion'), 'journal');

  // Inventaire des plats : compte, réception, sorties par les repas réservés
  const INV = require('../src/inventaire');
  const plats = INV.plats(db2);
  const iS = plats.findIndex((x) => x.nom === 'Soupe repas végé');
  assert.ok(iS >= 0 && plats[iS].suivi === 1 && plats.find((x) => /^Poké/.test(x.nom)).suivi === 0, 'plats suivis par défaut');
  r = await fetch(base + '/equipe/inventaire/compte', { method: 'POST', redirect: 'manual', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: `date=2020-01-01&q${iS}=20` });
  r = await fetch(base + '/equipe/inventaire/reception', { method: 'POST', redirect: 'manual', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: `q${iS}=10&note=Livraison` });
  const apres = INV.etat(db2, 'Soupe repas végé');
  const servisDepuis = db2.prepare("SELECT COALESCE(SUM(x.quantite),0) n FROM repas x JOIN reservations r ON r.id = x.reservation_id WHERE r.statut='confirmee' AND x.choix = 'Soupe repas végé' AND x.date >= '2020-01-01'").get().n;
  assert.strictEqual(apres.enStock + apres.aVenir, 30 - servisDepuis + apres.aVenir - (servisDepuis - (servisDepuis)), 'stock = compte + réception − repas');
  assert.strictEqual(apres.enStock, 30 - (servisDepuis - apres.aVenir), 'stock du jour');
  assert.strictEqual(apres.prevu, apres.enStock - apres.aVenir);
  html = await (await fetch(base + '/equipe/inventaire', { headers: { cookie } })).text();
  assert.ok(html.includes('Inventaire des plats') && html.includes('Soupe repas végé'), 'page inventaire');

  // Stations : compte par état et profondeur, NOVA de l'Immersion, fenêtre bloquante, tableau de bord
  {
    const ST = require('../src/stations');
    const hier = L.addDays(L.today(), -1);
    const ins = db2.prepare("INSERT INTO reservations (date, produit, etat, nom, personnes, source, statut) VALUES (?, ?, ?, ?, ?, 'equipe', 'confirmee')");
    ins.run(hier, 'ankhora-decouverte', 'Calme & Régulation', 'Stat Calme', 2);
    ins.run(hier, 'ankhora-signature', 'Calme & Régulation', 'Stat Sig', 1);
    const imm = Number(ins.run(hier, 'ankhora-immersion', 'Calme & Régulation', 'Stat Imm', 1).lastInsertRowid);
    const sept = ST.compter(db2, '2026-09-01', '2026-09-30');
    assert.ok(sept.anciens['A&E'] === 24 && sept.anciens.MULTI === 12, 'anciens forfaits de septembre');
    assert.ok(Math.abs(sept.stations.hyperbare - (12 * 0.6 + 8 + 4 + 4)) < 1e-9 && sept.stations.shungite === 24 + 8, 'carte multi 60/25/15, A&E, R&V et Détox');
    assert.ok(sept.nonPrecise.anciens.ES4 === 4 && !sept.nonPrecise.anciens['DÉTOX'], 'Essentiel non suivi, Détox compté');
    const c0 = ST.compter(db2, hier, hier);
    assert.strictEqual(c0.stations.nuage, 2 + 1 + 1, 'Nuage C60 : 2 Découverte + Signature + Immersion');
    assert.strictEqual(c0.stations.beaute, 2, 'beauté sensorielle : Signature + Immersion');
    assert.strictEqual(c0.nonPrecise.nova, 1, 'NOVA manquantes signalées');
    assert.deepStrictEqual(ST.novaPossibles('Calme & Régulation'), ['ionisant', 'sauna', 'shungite', 'bali', 'marche'], 'NOVA sans doublon avec la Signature');
    html = await (await fetch(`${base}/equipe?date=${L.today()}`, { headers: { cookie } })).text();
    assert.ok(html.includes('nova-pop') && html.includes('Stat Imm'), 'fenêtre bloquante pour une Immersion passée sans NOVA');
    r = await post('/equipe/stations', { id: String(imm), retour: '/equipe', nova_0_a: 'sauna', nova_0_b: 'sauna' }, { cookie });
    assert.strictEqual(r.status, 400, 'deux fois la même station refusée');
    r = await post('/equipe/stations', { id: String(imm), retour: '/equipe', nova_0_a: 'beaute', nova_0_b: 'sauna' }, { cookie });
    assert.strictEqual(r.status, 400, 'station déjà dans la Signature refusée');
    r = await post('/equipe/stations', { id: String(imm), retour: '/equipe', nova_0_a: 'sauna', nova_0_b: 'bali' }, { cookie });
    assert.strictEqual(r.status, 303);
    r = await post('/equipe/soins/ajouter', { date: hier, retour: 'soins', type: 'Crânio-sensoriel', duree: '45', vente: 'echange', station_remplacee: 'nuage', supplement: '120', client: 'Stat Sig' }, { cookie });
    assert.strictEqual(r.status, 303);
    const echg = db2.prepare("SELECT * FROM soins WHERE client = 'Stat Sig'").get();
    assert.ok(echg.vente === 'echange' && echg.supplement === 120 && echg.reservation_id, 'soin échangé contre une station, relié à la réservation');
    {
      const sid = ST && db2.prepare("SELECT id FROM soins WHERE client = 'Stat Sig'").get().id;
      r = await post('/equipe/soins/assigner-tout', { du: hier, jours: '7', ['vente_' + sid]: 'ajout', ['station_' + sid]: 'nuage', ['supp_' + sid]: '140' }, { cookie });
      const x = db2.prepare('SELECT vente, station_remplacee, supplement FROM soins WHERE id = ?').get(sid);
      assert.ok(x.vente === 'ajout' && x.station_remplacee === null && x.supplement === 140, 'vente sur place modifiable après coup');
      r = await post('/equipe/soins/assigner-tout', { du: hier, jours: '7', ['vente_' + sid]: 'echange', ['station_' + sid]: 'nuage', ['supp_' + sid]: '120' }, { cookie });
    }
    const c1 = ST.compter(db2, hier, hier);
    assert.ok(c1.stations.sauna === 1 && c1.stations.bali === 1 && c1.nonPrecise.nova === 0, 'NOVA comptées');
    assert.strictEqual(c1.stations.nuage, c0.stations.nuage - 1, 'station échangée retirée du compte');
    html = await (await fetch(`${base}/equipe?date=${L.today()}`, { headers: { cookie } })).text();
    assert.ok(!html.includes('Stat Imm') || !html.includes('nova-pop'), 'fenêtre fermée une fois saisies');
    // Grilles d'occupation et capacités modifiables
    html = await (await fetch(`${base}/equipe/parcours`, { headers: { cookie } })).text();
    assert.ok(html.includes('Parcours · journées réservées') && html.includes('Taux d’occupation'), 'grille des parcours');
    r = await post('/equipe/capacites', { retour: '/equipe/soins', c90: '3', c45: '5' }, { cookie });
    assert.strictEqual(r.status, 303);
    html = await (await fetch(`${base}/equipe/soins`, { headers: { cookie } })).text();
    assert.ok(html.includes('Occupation des soins') && html.includes('value="3"') && html.includes('value="5"'), 'capacité des soins modifiée');
    r = await post('/equipe/capacites', { retour: '/equipe/soins', c90: '4', c45: '6' }, { cookie });
    {
      const so = db2.prepare("SELECT id FROM soins WHERE statut = 'confirme' ORDER BY id DESC LIMIT 1").get();
      const th1 = db2.prepare('SELECT id FROM therapeutes LIMIT 1').get();
      if (so && th1) {
        r = await post('/equipe/soins/assigner-tout', { du: L.today(), jours: '31', ['th_' + so.id]: String(th1.id) }, { cookie });
        assert.ok(r.status === 303 && /jours=31/.test(r.headers.get('location')), 'enregistrement groupé des thérapeutes, période gardée');
        assert.strictEqual(db2.prepare('SELECT therapeute_id FROM soins WHERE id = ?').get(so.id).therapeute_id, th1.id);
      }
      html = await (await fetch(`${base}/equipe/soins?jours=31`, { headers: { cookie } })).text();
      assert.ok(!html.includes('onchange="this.form.submit()"') && html.includes('Enregistrer les ventes') && html.includes('class="th-vif"'), 'thérapeute enregistrée sans recharger, ventes en un coup');
    }
    // V7 (Val, 21 déc. 2026) : soins dans la fiche client, liste du jour, « Donner à… », bilan, et le soin suit Annulé / Absent / Remettre
    {
      const S7 = require('../src/soins');
      let j7 = L.addDays(L.today(), 40); while (!s.jours_ouverts.includes(L.weekday(j7))) j7 = L.addDays(j7, 1);
      let j8 = L.addDays(j7, 1); while (!s.jours_ouverts.includes(L.weekday(j8))) j8 = L.addDays(j8, 1);
      const thA = db2.prepare('SELECT id, nom FROM therapeutes WHERE actif = 1 ORDER BY id LIMIT 1').get();
      const thB = db2.prepare('SELECT id, nom FROM therapeutes WHERE actif = 1 ORDER BY id LIMIT 1 OFFSET 1').get();
      r = await post('/equipe/reserver', { date: j7, nom: 'Vera Septième', produit: 'ankhora-decouverte', etat: 'Calme & Régulation', plage: '10 h', commande: 'AK7007', personnes: '1', hors: '1' }, { cookie });
      assert.strictEqual(r.status, 303, 'réservation V7');
      const res7 = db2.prepare("SELECT id FROM reservations WHERE nom = 'Vera Septième'").get().id;
      // Fiche client : bouton d'ajout pour la personne ; le soin se rattache à sa réservation
      let h7 = await (await fetch(`${base}/equipe?date=${j7}`, { headers: { cookie } })).text();
      assert.ok(h7.includes(`id="soins-${res7}"`) && h7.includes('+ Ajouter un soin pour Vera') && h7.includes('Soins du jour · qui fait quoi'), 'fiche client avec ses soins');
      for (const [ty, du] of [['Neurosensoriel Régulation', '90'], ['Crânio-sensoriel', '45'], ['Crânio-sensoriel', '45']]) {
        r = await post('/equipe/soins/ajouter', { date: j7, retour: 'journee', reservation_id: String(res7), client: 'Vera Septième', type: ty, duree: du, vente: 'ajout', commande: 'AK7007' }, { cookie });
        assert.ok(r.status === 303 && r.headers.get('location').includes('#soins-' + res7), 'retour à la fiche');
      }
      const s7 = db2.prepare('SELECT * FROM soins WHERE reservation_id = ? ORDER BY id').all(res7);
      assert.strictEqual(s7.length, 3, 'trois soins rattachés à la réservation');
      h7 = await (await fetch(`${base}/equipe?date=${j7}`, { headers: { cookie } })).text();
      assert.ok(h7.includes(`data-soin="${s7[0].id}"`) && h7.includes('Crânio 45 min · 2 soins') && h7.includes('2 à assigner'), 'liste du jour groupée');
      // Menu thérapeute : enregistré tout de suite (sans recharger)
      if (thA && thB) {
        r = await post('/equipe/soins/assigner', { ajax: '1', id: String(s7[0].id), therapeute: String(thA.id) }, { cookie, Accept: 'application/json' });
        assert.deepStrictEqual([r.status, (await r.json()).ok], [200, true], 'assignation instantanée');
        assert.strictEqual(db2.prepare('SELECT therapeute_id FROM soins WHERE id = ?').get(s7[0].id).therapeute_id, thA.id);
        r = await post('/equipe/soins/assigner', { ajax: '1', id: String(s7[0].id), therapeute: '999999' }, { cookie });
        assert.strictEqual(r.status, 400, 'thérapeute inconnue refusée');
        // Donner 1 des 2 crâniaux, puis les autres
        r = await post('/equipe/soins/groupe', { date: j7, retour: 'journee', groupe: 'Crânio 45', combien: '1', therapeute: String(thB.id) }, { cookie });
        assert.ok(decodeURIComponent(r.headers.get('location')).includes('1 soin Crânio 45 min donné à'), 'donner un soin');
        assert.strictEqual(db2.prepare('SELECT COUNT(*) n FROM soins WHERE reservation_id = ? AND therapeute_id = ?').get(res7, thB.id).n, 1);
        r = await post('/equipe/soins/groupe', { date: j7, retour: 'soins', du: j7, jours: '7', groupe: 'Crânio 45', combien: '0', therapeute: String(thA.id) }, { cookie });
        assert.strictEqual(db2.prepare('SELECT COUNT(*) n FROM soins WHERE reservation_id = ? AND therapeute_id IS NULL').get(res7).n, 0, 'tous donnés');
        // Le même changement se voit partout : onglet Soins et bilan du mois
        const sp = await (await fetch(`${base}/equipe/soins?du=${j7}&jours=1&mois=${j7.slice(0, 7)}`, { headers: { cookie } })).text();
        assert.ok(sp.includes('Bilan par thérapeute') && sp.includes(esc7(thA.nom)) && sp.includes('Crânio 45 min × 1'), 'bilan du mois');
        const b7 = S7.bilan(db2, j7, j7, L.today());
        assert.strictEqual(b7.lignes.find((l) => l.nom === thA.nom).total, 2, 'bilan : 2 soins pour la première');
      }
      // Annulé : les soins attendent sur la commande ; l'équipe reprend une date avec AK7007 : ils reviennent
      r = await post('/equipe/annuler', { id: String(res7), date: j7, motif: 'annulee' }, { cookie });
      assert.strictEqual(db2.prepare("SELECT COUNT(*) n FROM soins WHERE reservation_id = ? AND statut = 'attente'").get(res7).n, 3, 'soins en attente');
      h7 = await (await fetch(`${base}/equipe?date=${j7}`, { headers: { cookie } })).text();
      assert.ok(h7.includes('gardé en attente'), 'annulée : le soin est montré en attente');
      assert.ok((await (await fetch(`${base}/equipe/soins`, { headers: { cookie } })).text()).includes('Soins en attente d’une nouvelle date'));
      r = await post('/equipe/reserver', { date: j8, nom: 'Vera Septième', produit: 'ankhora-decouverte', etat: 'Calme & Régulation', plage: '10 h', commande: 'ak7007', personnes: '1', hors: '1' }, { cookie });
      assert.ok(decodeURIComponent(r.headers.get('location')).includes('3 soins en attente'), 'soins repris');
      const res8 = db2.prepare("SELECT id FROM reservations WHERE nom = 'Vera Septième' AND date = ?").get(j8).id;
      assert.deepStrictEqual({ ...db2.prepare("SELECT COUNT(*) n, MIN(date) d, MIN(statut) st FROM soins WHERE reservation_id = ?").get(res8) }, { n: 3, d: j8, st: 'confirme' }, 'soins à la nouvelle date');
      if (thA) assert.strictEqual(db2.prepare('SELECT COUNT(*) n FROM soins WHERE reservation_id = ? AND therapeute_id IS NOT NULL').get(res8).n, 3, 'thérapeutes gardées');
      // Absent : le soin n'a pas été donné ; il attend sur la commande et ne compte pas pour la thérapeute ; Remettre le ramène
      r = await post('/equipe/annuler', { id: String(res8), date: j8, motif: 'absent' }, { cookie });
      assert.strictEqual(db2.prepare("SELECT COUNT(*) n FROM soins WHERE reservation_id = ? AND statut = 'attente'").get(res8).n, 3, 'absente : soins en attente');
      const b8 = S7.bilan(db2, j8, j8, L.today());
      assert.strictEqual(b8.total, 0, 'absences hors du total');
      r = await post('/equipe/retablir', { id: String(res8), date: j8, passer: '1' }, { cookie });
      assert.strictEqual(db2.prepare("SELECT COUNT(*) n FROM soins WHERE reservation_id = ? AND statut = 'confirme'").get(res8).n, 3, 'Remettre ramène les soins');
      // Un soin seul, ajouté au nom de la personne sans lien, suit aussi l'annulation
      const lie = S7.ajouter(db2, { date: j8, type: 'Crânio-sensoriel', duree: 90, client: 'vera septieme' });
      await post('/equipe/annuler', { id: String(res8), date: j8, motif: 'annulee' }, { cookie });
      assert.deepStrictEqual({ ...db2.prepare("SELECT reservation_id, statut FROM soins WHERE id = ?").get(lie) }, { reservation_id: res8, statut: 'attente' }, 'soin au même nom rattaché');
    }
    // Le Sheet envoie Mensuel, Paie et Journal
    r = await fetch(base + '/api/rapport/feuille?cle=mauvaise', { method: 'POST', body: '{}' });
    assert.strictEqual(r.status, 403);
    const mk = L.today().slice(0, 7).replace('-', '');
    r = await fetch(base + '/api/rapport/feuille?cle=cle-test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      maj: 'test', mensuel: [{ mois: Number(mk), libelle: 'ce mois', clients: 10, soins: 4, ventes_nettes: 5000, salaires_soins: 1500, commissions: 200, pourboires_verses: 50, total_paye: 1750 }],
      paie: [{ mois: mk, personne: 'Mélanie', jours: 5, salaire: 2000, soins: 0, ajustement: 0, commission: 200, pourboires: 25, total: 2225 }],
      jours: [{ date: L.today(), clients: 3, soins: 1, carbon: 200, ankhora: 900, ventes_nettes: 1234.5 }], historique: [{ mois: 202508, libelle: 'août 2025', ventes: 34, ventes_nettes: 9377.26 }, { mois: 202608, libelle: 'août 2026', ventes: 74, ventes_nettes: 12706.69 }], en_ligne: [{ mois: 202508, libelle: 'août 2025', montant: 1000, detail: 'Promo test' }, { mois: 202608, libelle: 'août 2026', montant: 2000, detail: 'Promo test' }] }) });
    assert.strictEqual((await r.json()).ok, true, 'rapport reçu');
    html = await (await fetch(`${base}/equipe/indicateurs`, { headers: { cookie } })).text();
    assert.ok(html.includes('class="ak"') && html.includes('Nuage C60') && html.includes('Rentabilité et paie') && html.includes('Qui a gagné quoi') && html.includes('34 %') && html.includes('Occupation moyenne') && html.includes('Produits Carbon Living') && !html.includes('août 2025') && html.includes('août 2026') && html.includes('<th>En ligne</th>') && html.includes('La progression'), 'tableau de bord admin');
    // V8 (Val, 22 déc. 2026) : les mois s'écrivent en lettres, même si le Sheet envoie le libellé comme un nombre de date (46266)
    {
      r = await fetch(base + '/api/rapport/feuille?cle=cle-test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
        maj: 'test', mensuel: [{ mois: Number(mk), libelle: 46357, clients: 10, soins: 4, ventes_nettes: 5000, salaires_soins: 1500, commissions: 200, pourboires_verses: 50, total_paye: 1750 }],
        paie: [], jours: [], historique: [{ mois: 202608, libelle: 46235, ventes: 74, ventes_nettes: 12706.69 }], en_ligne: [] }) });
      const hi = await (await fetch(`${base}/equipe/indicateurs`, { headers: { cookie } })).text();
      const nomMois = new Date(L.today().slice(0, 7) + '-15T12:00:00Z').toLocaleDateString('fr-CA', { month: 'long', year: 'numeric', timeZone: 'UTC' });
      assert.ok(!hi.includes('46357') && !hi.includes('46235'), 'aucun numéro de date à la place du mois');
      assert.ok(hi.includes(nomMois) && hi.includes('août 2026'), 'mois en lettres dans Mois par mois');
      r = await fetch(base + '/api/rapport/feuille?cle=cle-test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
        maj: 'test', mensuel: [{ mois: Number(mk), libelle: 'ce mois', clients: 10, soins: 4, ventes_nettes: 5000, salaires_soins: 1500, commissions: 200, pourboires_verses: 50, total_paye: 1750 }],
        paie: [{ mois: mk, personne: 'Mélanie', jours: 5, salaire: 2000, soins: 0, ajustement: 0, commission: 200, pourboires: 25, total: 2225 }],
        jours: [{ date: L.today(), clients: 3, soins: 1, carbon: 200, ankhora: 900, ventes_nettes: 1234.5 }], historique: [{ mois: 202508, libelle: 'août 2025', ventes: 34, ventes_nettes: 9377.26 }, { mois: 202608, libelle: 'août 2026', ventes: 74, ventes_nettes: 12706.69 }], en_ligne: [{ mois: 202508, libelle: 'août 2025', montant: 1000, detail: 'Promo test' }, { mois: 202608, libelle: 'août 2026', montant: 2000, detail: 'Promo test' }] }) });
    }
    // V8 : Mois par mois avec les parts des ventes totales, sans « (Square) », et la paie sur les ventes totales
    {
      const hm = await (await fetch(`${base}/equipe/indicateurs`, { headers: { cookie } })).text();
      const t = hm.slice(hm.indexOf('Mois par mois'));
      assert.ok(t.includes('<th>Soins / clients</th>') && t.includes('<th>Repas, bistro, autres</th>') && t.includes('<th>Salaires, commissions et pourboires</th>') && t.includes('<th>Paie / ventes totales</th>'), 'nouvelles colonnes');
      assert.ok(!hm.includes('(Square)'), 'plus de « (Square) »');
      assert.ok(/<span class="cmp">\d+ %<\/span>/.test(t), 'parts en pourcentage sous les montants');
    }
    // V8 : dans le carré, le soin dit comment il a été vendu (acheté en plus ou échangé contre une station), enregistré tout de suite
    {
      const S8 = require('../src/soins');
      const jv = L.addDays(L.today(), -1);
      const ids = S8.ajouter(db2, { date: jv, type: 'Crânio-sensoriel', duree: 45, client: 'Vente Test' });
      r = await post('/equipe/soins/vente', { ajax: '1', id: String(ids), vente: 'ajout' }, { cookie });
      assert.strictEqual(r.status, 200);
      let so8 = db2.prepare('SELECT vente, supplement FROM soins WHERE id = ?').get(ids);
      assert.strictEqual(so8.vente, 'ajout'); assert.strictEqual(Number(so8.supplement), S8.prixVente('Crânio-sensoriel', 45, 'ajout'), 'prix de la carte');
      await post('/equipe/soins/vente', { ajax: '1', id: String(ids), vente: 'echange' }, { cookie });
      so8 = db2.prepare('SELECT vente, supplement FROM soins WHERE id = ?').get(ids);
      assert.strictEqual(so8.vente, 'echange'); assert.strictEqual(Number(so8.supplement), S8.prixVente('Crânio-sensoriel', 45, 'echange'), 'prix de l’échange');
      const hj = await (await fetch(`${base}/equipe?date=${jv}`, { headers: { cookie } })).text();
      assert.ok(hj.includes('class="vente-vif"') && hj.includes('Échangé contre une station'), 'choix de vente dans le carré');
      const hi8 = await (await fetch(`${base}/equipe/indicateurs?du=${jv}&au=${jv}`, { headers: { cookie } })).text();
      assert.ok(hi8.includes('Soins échangés contre une station') && hi8.includes('Soins achetés en plus') && /supplément payé/.test(hi8), 'les Indicateurs montrent les soins achetés et échangés, avec leur valeur');
      const hs8 = await (await fetch(`${base}/equipe/soins?du=${jv}`, { headers: { cookie } })).text();
      assert.ok(hs8.includes('Achetés en plus') && hs8.includes('Échangés contre une station') && /valeur [\d\s\u00a0]+ \$ avant taxes \(supplément\)/.test(hs8), 'onglet Soins : nombres et valeurs');
      await post('/equipe/soins/vente', { ajax: '1', id: String(ids), vente: '' }, { cookie });
      assert.strictEqual(db2.prepare('SELECT vente FROM soins WHERE id = ?').get(ids).vente, null, 'retour à prépayé');
      db2.prepare("UPDATE soins SET statut = 'annule' WHERE id = ?").run(ids);
    }
    // V8 : la fiche de chaque cliente se modifie dans son carré (Journée) ; changer les repas n'est jamais bloqué par « complète » ou « passée »
    {
      const passe = L.addDays(L.today(), -2);
      const rp = L.reserver(db2, { date: passe, produit: 'ankhora-signature', etat: 'Calme & Régulation', nom: 'Hier Repas', source: 'equipe', horsCapacite: true });
      assert.ok(rp.ok);
      const idp = db2.prepare("SELECT id FROM reservations WHERE nom = 'Hier Repas'").get().id;
      let jh = await (await fetch(`${base}/equipe?date=${passe}`, { headers: { cookie } })).text();
      assert.ok(jh.includes(`id="mod-${idp}"`) && jh.includes('Modifier la fiche de Hier') && jh.includes('Journée passée'), 'formulaire dans le carré, journée passée signalée');
      r = await post('/equipe/modifier', { id: String(idp), date: passe, produit: 'ankhora-signature', etat: 'Calme & Régulation', nom: 'Hier Repas', personnes: '1', repas_diner_0: 'Poké saumon', repas_diner_0_q: '1' }, { cookie });
      assert.strictEqual(r.status, 303, 'repas d’une journée passée corrigés sans cocher « même si »');
      assert.strictEqual(db2.prepare('SELECT COUNT(*) n FROM repas WHERE reservation_id = ?').get(idp).n, 1);
      assert.ok(/^le .+ par /.test(db2.prepare('SELECT corrige FROM reservations WHERE id = ?').get(idp).corrige || ''), 'correction notée sur la fiche');
      jh = await (await fetch(`${base}/equipe?date=${passe}`, { headers: { cookie } })).text();
      assert.ok(jh.includes('<dt>Corrigée</dt>'), 'la fiche montre la correction');
      // Changer de date vers le passé reste vérifié
      r = await post('/equipe/modifier', { id: String(idp), date: L.addDays(passe, -1), produit: 'ankhora-signature', etat: 'Calme & Régulation', nom: 'Hier Repas', personnes: '1' }, { cookie });
      assert.strictEqual(r.status, 409, 'changer la date vers le passé demande encore « même si »');
      // Plus de 7 jours : seule une administratrice (ici, l'accès Soutien ne voit pas le bouton)
      const vieux = L.addDays(L.today(), -10);
      L.reserver(db2, { date: vieux, produit: 'ankhora-signature', etat: 'Calme & Régulation', nom: 'Vieux Jour', source: 'equipe', horsCapacite: true });
      const jv = await (await fetch(`${base}/equipe?date=${vieux}`, { headers: { cookie } })).text();
      assert.ok(jv.includes('Modifier la fiche de Vieux'), 'administratrice : peut corriger après 7 jours');
      const jvs = await (await fetch(`${base}/equipe?date=${vieux}`, { headers: { cookie: ckMel } })).text();
      assert.ok(!jvs.includes('Modifier la fiche de Vieux') && jvs.includes('Journée fermée'), 'après 7 jours : fermé pour l’équipe');
    }
    // V8 : le plan du stationnement (hiver ou été selon la date) est dans chaque confirmation, en image
    {
      const C8 = require('../src/courriels');
      for (const k of Object.keys(C8.DEFAUTS)) assert.strictEqual((C8.modele(db2, k).corps.match(/\{\{stationnement\}\}/g) || []).length, 1, 'stationnement une seule fois dans ' + k);
      const hiv = L.reserver(db2, { date: '2027-01-14', produit: 'ankhora-signature', etat: 'Calme & Régulation', nom: 'Neige Test', source: 'equipe', horsCapacite: true });
      const idh = db2.prepare("SELECT id FROM reservations WHERE nom = 'Neige Test'").get().id;
      const ch = C8.composer(db2, idh);
      assert.ok(ch.html.includes('/img/stationnement-hiver.jpg') && ch.html.includes('<img') && ch.html.includes('borne-fontaine'), 'plan d’hiver en janvier');
      db2.prepare("UPDATE reservations SET date = '2027-07-15' WHERE id = ?").run(idh);
      assert.ok(C8.composer(db2, idh).html.includes('/img/stationnement-ete.jpg'), 'plan d’été en juillet');
      // V8.1 (Val, 22 déc. 2026) : été du 1er mai au 14 novembre, hiver du 15 novembre au 30 avril, tout seul selon la date de la visite
      assert.deepStrictEqual(['2027-04-30', '2027-05-01', '2027-11-14', '2027-11-15', '2027-12-31', '2027-01-01'].map(C8.saison), ['hiver', 'ete', 'ete', 'hiver', 'hiver', 'hiver']);
      r = await fetch(base + '/img/stationnement-hiver.jpg');
      assert.strictEqual(r.status, 200, 'image du plan servie');
      db2.prepare('UPDATE reservations SET statut = ? WHERE id = ?').run('annulee', idh);
    }
    // V8.4 (Val, 25 déc. 2026) : le courriel dit tout ce que la cliente a ajouté, le petit-déjeuner va avec la nuit, « Envie de bonifier » disparaît
    {
      const C = require('../src/courriels'); const R4 = require('../src/repas'); const S4 = require('../src/soins');
      const menu0 = settings(db2).menu;
      setSetting(db2, 'menu', { ...menu0, dejeuner: ['Petit-déjeuner Ankhora incluant :', 'Gruau aux petits fruits', 'Œufs brouillés', 'Café ou tisane'] });
      assert.strictEqual(R4.texteDejeuner(db2), 'Petit-déjeuner Ankhora incluant : Gruau aux petits fruits, Œufs brouillés, Café ou tisane');
      const d4 = '2027-02-15';
      const r4 = L.reserver(db2, { date: d4, produit: 'ankhora-signature', etat: 'Clarté mentale', espaceNom: 'La Connectée', nuit: true, nom: 'Noël Essai', courriel: 'val@carbonliving.care', commande: 'KDO-ESSAI', source: 'client', horsCapacite: true,
        note: 'À régler sur place : Soin Crânio-sensoriel 45 min 140\u00a0$ · Soin nocturne La Connectée 215\u00a0$ (total 355\u00a0$ avant taxes)' });
      assert.ok(r4.ok, 'réservation Signature avec nuit');
      R4.remplacer(db2, r4.id, [{ moment: 'diner', choix: 'Soupe thaï au poulet' }, { moment: 'dejeuner', choix: 'Petit-déjeuner' }]);
      S4.ajouter(db2, { reservation_id: r4.id, date: d4, type: 'Crânio-sensoriel', duree: 45, client: 'Noël Essai', commande: 'KDO-ESSAI' });
      const c4 = C.composer(db2, r4.id, 'signature');
      const texte = c4.html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
      assert.ok(texte.includes('Dîner : Soupe thaï au poulet'), 'le dîner');
      assert.ok(!/Petit-déjeuner : Petit-déjeuner/.test(texte) && !texte.includes('Petit-déjeuner Ankhora incluant : </'), 'plus de « Petit-déjeuner : » vide sous le dîner');
      assert.ok(!/\bnuit(ée)?s?\b|hébergement/i.test(texte.split('Envie')[0].split('Ton soin nocturne d’intégration')[1] || 'x') && texte.includes('Ton soin nocturne se vit') && texte.includes('La Connectée') && texte.includes('Petit-déjeuner : le lendemain') && !texte.includes('Petit-déjeuner inclus') && texte.includes('Gruau aux petits fruits') && texte.includes('au plus tard à 11 h'), 'le soin nocturne, le petit-déjeuner pris en sus (jamais « inclus ») et le départ');
      R4.remplacer(db2, r4.id, [{ moment: 'diner', choix: 'Soupe thaï au poulet' }]);
      const sansDej = C.composer(db2, r4.id, 'signature').html.replace(/<[^>]+>/g, ' ');
      assert.ok(!/Petit-déjeuner/.test(sansDej), 'V8.5 : sans petit-déjeuner pris, le courriel n’en parle pas');
      assert.ok(texte.includes('Crânio-sensoriel · 45 min'), 'le soin de bio-optimisation');
      assert.ok(texte.includes('À régler sur place') && texte.includes('total 355'), 'le montant à régler sur place');
      assert.ok(!texte.includes('Envie de bonifier') && !c4.html.includes('{{'), 'pas d’« Envie de bonifier » quand c’est déjà bonifié, aucun {{…}} oublié');
      // Sans ajout : « Envie de bonifier » reste, et rien d'autre ne paraît
      const r5 = L.reserver(db2, { date: d4, produit: 'ankhora-signature', etat: 'Clarté mentale', nom: 'Simple Essai', source: 'equipe', horsCapacite: true });
      const c5 = C.composer(db2, r5.id, 'signature');
      assert.ok(c5.html.includes('Envie de bonifier') && !c5.html.includes('Ton soin nocturne') && !c5.html.includes('{{'), 'sans ajout : on invite à bonifier');
      // Immersion : le petit-déjeuner est dans « Tes repas », avec sa description, et le jour 2 le dit inclus
      const r6 = L.reserver(db2, { date: '2027-02-16', produit: 'ankhora-immersion', etat: 'Clarté mentale', nom: 'Nuit Essai', source: 'equipe', horsCapacite: true });
      R4.remplacer(db2, r6.id, [{ moment: 'dejeuner', choix: 'Petit-déjeuner' }]);
      const t6 = C.composer(db2, r6.id).html.replace(/<[^>]+>/g, ' ');
      assert.ok(t6.includes('Petit-déjeuner du lendemain, inclus') && t6.includes('petit-déjeuner inclus entre 8 h et 9 h') && !C.modele(db2, 'nuit').corps.includes('petit-déjeuner inclus') && !t6.includes('Ton soin nocturne se vit'), 'Immersion : petit-déjeuner inclus, pas de doublon de la nuit');
      // Les modèles déjà enregistrés : le texte de Val est gardé, seulement entouré de ses repères
      const ancien = '## Ta réservation\n- x\n\n## À apporter\n- y\n\n## Envie de bonifier ton expérience ?\nMon texte à moi.\n\n## Pour venir\nz\n\nJour 2 : petit-déjeuner entre 8 h et 9 h';
      const m1 = C.migrerV84(ancien);
      assert.ok(m1.includes('{{bonifier:debut}}\n## Envie de bonifier ton expérience ?\nMon texte à moi.\n{{bonifier:fin}}') && m1.indexOf('{{ajouts}}') < m1.indexOf('## À apporter') && m1.includes('petit-déjeuner inclus entre'), 'migration');
      assert.strictEqual(C.migrerV84(m1), m1, 'migration sans effet la deuxième fois');
      for (const k of Object.keys(C.DEFAUTS)) { const b = C.modele(db2, k).corps; assert.ok(b.includes('{{ajouts}}') && b.includes('{{bonifier:debut}}'), 'modèle enregistré à jour : ' + k); }
      // Le formulaire de l'équipe : le petit-déjeuner n'est pas un choix
      const j4 = await (await fetch(`${base}/equipe/modifier?id=${r4.id}`, { headers: { cookie } })).text();
      assert.ok(!j4.includes('<option >Gruau aux petits fruits</option>') && j4.includes('Il est inclus dans l’Immersion'), 'formulaire : petit-déjeuner sans faux choix');
      for (const id of [r4.id, r5.id, r6.id]) db2.prepare("UPDATE reservations SET statut = 'annulee' WHERE id = ?").run(id);
      setSetting(db2, 'menu', menu0);
    }
    // V8.6 (Boxing Day 2026) : les promos se réservent ; un parcours vendu hors Shopify reçoit un numéro SP
    {
      let h6; const SH = require('../src/shopify'); const C = require('../src/courriels'); const E6 = require('../src/envois');
      assert.strictEqual(SH.handleDuTitre('Ta journée Cocooning & biohacking à Ankhora'), 'ankhora-signature');
      assert.strictEqual(SH.handleDuTitre('Tes 4 saisons bien-être chez Ankhora'), 'ankhora-signature');
      assert.strictEqual(SH.promoDuTitre('Ta journée Cocooning & biohacking à Ankhora', '2 personnes').parAchat, 2, '2 personnes = 2 places');
      assert.strictEqual(SH.promoDuTitre('Tes 4 saisons bien-être chez Ankhora', 'Default Title').parAchat, 4, '4 journées');
      // Achats déjà synchronisés avant la V8.6 (produit vide) : corrigés au démarrage
      AC.enregistrer(db2, { cle: 'ankhora:gid-4s', ligne_id: 'gid-4s', source: 'ankhora', numero: 'AK1099', nom: 'Quatre Saisons', courriel: 'saisons@exemple.com', libelle: 'Tes 4 saisons bien-être chez Ankhora', produit: null, handle: null, variante: 'Default Title', quantite: 1, montant: 1700, date_achat: '2026-12-26' });
      AC.enregistrer(db2, { cle: 'ankhora:gid-coc', ligne_id: 'gid-coc', source: 'ankhora', numero: 'AK1098', nom: 'Duo Cocon', courriel: 'duo@exemple.com', libelle: 'Ta journée Cocooning & biohacking à Ankhora · 2 personnes', produit: null, handle: null, variante: '2 personnes', quantite: 1, montant: 687, date_achat: '2026-12-26' });
      assert.strictEqual(AC.corrigerPromos(db2), 2);
      const a4 = db2.prepare("SELECT * FROM achats WHERE numero = 'AK1099'").get();
      assert.deepStrictEqual([a4.produit, a4.quantite, a4.echeance], ['ankhora-signature', 4, '2027-12-31'], '4 saisons : 4 journées jusqu’au 31 déc. 2027');
      const ac = db2.prepare("SELECT * FROM achats WHERE numero = 'AK1098'").get();
      assert.deepStrictEqual([ac.quantite, ac.echeance], [2, '2027-03-31'], 'Cocooning duo : 2 places jusqu’au 31 mars 2027');
      assert.strictEqual(AC.corrigerPromos(db2), 0, 'une seule fois');
      assert.ok(!/× 4/.test(E6.valeurs(db2, 'AK1099').v.achat), 'Après l’achat : pas de « × 4 »');
      // La cliente des 4 saisons réserve : aucun état à choisir, une personne, son soin nocturne offert, petit-déjeuner seulement en option
      const ip = { 'x-forwarded-for': '10.8.6.1' };
      r = await post('/reserver', { commande: 'AK1099', courriel: 'saisons@exemple.com' }, ip);
      assert.strictEqual(r.status, 303);
      const t4 = new URL(r.headers.get('location'), base).searchParams.get('t');
      h6 = await (await fetch(`${base}/reserver/date?t=${t4}&l=0`)).text();
      assert.ok(!h6.includes('Comment voulez-vous vous sentir') && !h6.includes('Pour combien de personnes') && h6.includes('soin nocturne'), 'date : ni état ni nombre de personnes, le soin nocturne est annoncé');
      const d4 = [...h6.matchAll(/name="date" value="(\d{4}-\d{2}-\d{2})"/g)][2][1];
      h6 = await (await post('/reserver/confirmer', { t: t4, l: '0', date: d4 })).text();
      assert.ok(h6.includes('Le petit-déjeuner du lendemain ?') && h6.includes('17\u00a0$') && !h6.includes('Prolonger l’expérience'), 'options : petit-déjeuner en option, pas d’ajout de soin nocturne (déjà offert)');
      const diner = (h6.match(/name="repas_diner_0"[\s\S]*?<option>([^<]+)<\/option>/) || [])[1];
      h6 = await (await post('/reserver/confirmer', { t: t4, l: '0', date: d4, repas_ok: '1', repas_diner_0: diner })).text();
      assert.ok(h6.includes('C’est réservé') && h6.includes('Soin nocturne d’intégration'), 'réservé avec son soin nocturne');
      const r4 = db2.prepare("SELECT * FROM reservations WHERE ligne_id = 'gid-4s'").get();
      assert.ok(r4.espace_id && !r4.etat && r4.personnes === 1, 'un espace, pas d’état, une personne');
      assert.ok(!db2.prepare('SELECT 1 FROM repas WHERE reservation_id = ? AND moment = ?').get(r4.id, 'dejeuner'), 'pas de petit-déjeuner d’office');
      const c4 = C.composer(db2, r4.id);
      const t4c = c4.html.replace(/<[^>]+>/g, ' ');
      assert.strictEqual(c4.cle, 'journee');
      assert.ok(t4c.includes('Tes 4 saisons') && t4c.includes('Ta journée est déjà composée par l’équipe Ankhora') && !/État\s*:/.test(t4c) && t4c.includes('Ton soin nocturne se vit') && !t4c.includes('Petit-déjeuner') && t4c.includes('Envie de bonifier') && !c4.html.includes('{{'), 'courriel de la promo');
      assert.ok(!t4c.includes('Signature'), 'le courriel dit le nom de la promo, pas Signature');
      const j4 = await (await fetch(`${base}/equipe?date=${d4}`, { headers: { cookie } })).text();
      assert.ok(j4.includes('4 stations déjà choisies par Ankhora'), 'Journée : stations préchoisies');
      h6 = await (await fetch(`${base}/reserver/commande?t=${t4}`)).text();
      assert.ok(/Choisir ma date \(3 à réserver\)/.test(h6), 'il reste 3 journées');
      // Le duo Cocooning : jusqu'à 2 personnes la même journée
      r = await post('/reserver', { commande: 'AK1098', courriel: 'duo@exemple.com' }, ip);
      const tc = new URL(r.headers.get('location'), base).searchParams.get('t');
      h6 = await (await fetch(`${base}/reserver/date?t=${tc}&l=0`)).text();
      assert.ok(h6.includes('2 personnes, la même journée') && !h6.includes('Comment voulez-vous vous sentir'), 'duo : 2 places, sans état');
      // Parcours vendu hors Shopify (onglet Parcours)
      h6 = await (await fetch(`${base}/equipe/parcours`, { headers: { cookie } })).text();
      assert.ok(h6.includes('Ajouter un parcours') && h6.includes('Tes 4 saisons bien-être chez Ankhora'), 'formulaire au bas de Parcours');
      const ventes0 = db2.prepare('SELECT COUNT(*) n FROM ventes').get().n;
      r = await post('/equipe/parcours/ajouter', { nom: 'Carole Essai', courriel: 'val@carbonliving.care', telephone: '', parcours: 'saisons', quantite: '1', date_achat: '2026-12-23', montant: '1700', paiement: 'Square' }, { cookie });
      assert.strictEqual(r.status, 303);
      const num = new URL(r.headers.get('location'), base).searchParams.get('num');
      assert.ok(/^SP\d{4}$/.test(num), 'numéro SP : ' + num);
      const asp = db2.prepare('SELECT * FROM achats WHERE numero = ?').get(num);
      assert.deepStrictEqual([asp.source, asp.produit, asp.quantite, asp.montant, asp.echeance], ['equipe', 'ankhora-signature', 4, 1700, '2027-12-31']);
      assert.strictEqual(db2.prepare('SELECT COUNT(*) n FROM ventes').get().n, ventes0, 'aucune vente ajoutée : Square la compte déjà');
      h6 = await (await fetch(base + r.headers.get('location'), { headers: { cookie } })).text();
      assert.ok(h6.includes(num) && h6.includes('Préparer son courriel « Après l’achat »'), 'le numéro et le lien vers le courriel');
      const bro = E6.brouillon(db2, C, 'apres_achat', num, 'Carole Essai');
      assert.ok(bro.corps.includes(num) && bro.corps.includes('Tes 4 saisons'), 'le courriel Après l’achat donne le numéro SP');
      r = await post('/reserver', { commande: num, courriel: 'val@carbonliving.care' }, { 'x-forwarded-for': '10.8.6.2' });
      assert.strictEqual(r.status, 303, 'la cliente réserve avec son numéro SP et son courriel');
      r = await post('/equipe/parcours/ajouter', { nom: 'Sans Courriel', parcours: 'signature' }, { cookie });
      assert.strictEqual(r.status, 400, 'le courriel est demandé');
      const num2 = new URL((await post('/equipe/parcours/ajouter', { nom: 'Deux Essai', courriel: 'deux@exemple.com', parcours: 'signature' }, { cookie })).headers.get('location'), base).searchParams.get('num');
      assert.strictEqual(Number(num2.slice(2)), Number(num.slice(2)) + 1, 'numéros qui se suivent');
      db2.prepare("UPDATE reservations SET statut = 'annulee' WHERE ligne_id = 'gid-4s'").run();
    }
    // V8.7 : le courriel « Après l'achat » donne aussi le bouton « Réserver ma journée » (numéro + courriel, sans compte)
    {
      const C = require('../src/courriels'); const E7 = require('../src/envois');
      const m = C.modele(db2, 'apres_achat').corps;
      assert.strictEqual((m.match(/\{\{lien_reserver\}\}/g) || []).length, 1, 'bouton Réserver ma journée, une seule fois');
      assert.ok(m.indexOf('lien_reserver') < m.indexOf('Vous préférez'), 'placé avant « Vous préférez qu’on s’en occupe »');
      const texteVal = 'Bonjour {{prenom}},\n\nMon texte à moi.\n\n[bouton: Ouvrir Mon espace]({{lien_espace}})\n\nMerci !';
      const m7 = C.migrerV87(texteVal);
      assert.ok(m7.includes('Mon texte à moi.') && m7.includes('Merci !') && m7.includes('{{lien_reserver}}') && C.migrerV87(m7) === m7, 'texte de Val gardé, ajout une seule fois');
      const sp = db2.prepare("SELECT numero FROM achats WHERE numero LIKE 'SP%' ORDER BY id LIMIT 1").get().numero;
      const b7 = E7.brouillon(db2, C, 'apres_achat', sp, 'Essai');
      assert.ok(b7.corps.includes(sp) && /\[bouton: Réserver ma journée\]\(https?:\/\/[^)]+\/reserver\)/.test(b7.corps), 'le brouillon donne le numéro SP et le lien Réserver ma journée');
      const valDeja = 'Bonjour {{prenom}},\n\n[bouton: Réserver ma journée]({{lien_reserver}})\n\nVous préférez qu’on s’en occupe ?';
      assert.strictEqual(C.migrerV87(valDeja), valDeja, 'bouton déjà ajouté par Val : rien n’est ajouté');
      const ec = await (await fetch(`${base}/equipe/courriels/modifier?cle=apres_achat`, { headers: { cookie } })).text();
      assert.ok(ec.includes('{{lien_reserver}}'), 'la variable est dans la liste de l’onglet Courriels');
    }
    // V8.8 (Val, 26 déc. 2026) : une carte Momentum réserve seulement des Découvertes, 1 station par personne,
    // ou 2 Découvertes collées, une après l'autre (2 stations). Les cartes achetées avant gardent l'ancienne règle.
    {
      const CL8 = require('../src/clients');
      const auj8 = L.today();
      assert.strictEqual(JSON.parse(db2.prepare("SELECT valeur FROM reglages WHERE cle = 'momentum_decouverte_depuis'").get().valeur), auj8, 'date de la nouvelle règle écrite au démarrage');
      AC.enregistrer(db2, { cle: 'ankhora:mom8', ligne_id: 'gid-mom8', source: 'ankhora', numero: 'AK9101', nom: 'Momentum Neuve', courriel: 'val@carbonliving.care', libelle: 'Ankhora Momentum · Carte partageable · 10 stations', produit: 'ankhora-momentum', handle: 'ankhora-momentum', variante: '10 stations', quantite: 1, montant: 1200, date_achat: auj8 });
      AC.enregistrer(db2, { cle: 'ankhora:mom7', ligne_id: 'gid-mom7', source: 'ankhora', numero: 'AK9102', nom: 'Momentum Ancienne', courriel: 'ancienne@exemple.com', libelle: 'Ankhora Momentum · Carte partageable · 10 stations', produit: 'ankhora-momentum', handle: 'ankhora-momentum', variante: '10 stations', quantite: 1, montant: 1200, date_achat: '2026-12-01' });
      const m8 = db2.prepare("SELECT * FROM achats WHERE numero = 'AK9101'").get();
      const m7 = db2.prepare("SELECT * FROM achats WHERE numero = 'AK9102'").get();
      const lg8 = CL8.lignes(db2, m8);
      assert.deepStrictEqual(lg8.map((x) => [x.handle, x.quantite, x.droit.cout, x.droit.collees]), [['ankhora-decouverte', 10, 1, true]], 'nouvelle carte : Découvertes seulement');
      assert.deepStrictEqual(CL8.lignes(db2, m7).map((x) => x.handle), ['ankhora-decouverte', 'ankhora-exploration', 'ankhora-signature'], 'carte achetée avant : ancienne règle');
      assert.deepStrictEqual(L.pairesDecouverte(db2), ['10 h et 11 h', '13 h et 14 h', '14 h et 15 h'], 'deux heures qui se suivent');
      // En ligne : la cliente choisit 2 Découvertes collées
      let r8 = await post('/reserver', { commande: 'AK9101', courriel: 'val@carbonliving.care' }, { 'x-forwarded-for': '10.8.8.1' });
      assert.strictEqual(r8.status, 303);
      const t8 = new URL(r8.headers.get('location'), base).searchParams.get('t');
      let h8 = await (await fetch(`${base}/reserver/commande?t=${t8}`)).text();
      assert.ok(h8.includes('Momentum · Découverte') && !/Momentum · [^<]*Exploration/.test(h8) && !/Momentum · [^<]*Signature/.test(h8), 'ni Exploration ni Signature');
      h8 = await (await fetch(`${base}/reserver/date?t=${t8}&l=0`)).text();
      assert.ok(h8.includes('2 si elle colle deux Découvertes'), 'le nombre de stations est expliqué');
      const d8 = [...h8.matchAll(/name="date" value="(\d{4}-\d{2}-\d{2})"/g)][3][1];
      const base8 = { t: t8, l: '0', date: d8, personnes: '1', etat: 'Calme & Régulation' };
      h8 = await (await post('/reserver/confirmer', base8)).text();
      assert.ok(h8.includes('Ou deux Découvertes collées') && h8.includes('value="10 h et 11 h"') && h8.includes('value="14 h et 15 h"'), 'heures collées offertes');
      h8 = await (await post('/reserver/confirmer', { ...base8, repas_ok: '1', plage: '11 h et 13 h' })).text();
      assert.ok(h8.includes('n’est plus libre'), 'pas deux heures qui ne se suivent pas');
      h8 = await (await post('/reserver/confirmer', { ...base8, repas_ok: '1', plage: '10 h et 11 h' })).text();
      assert.ok(h8.includes('C’est réservé') && h8.includes('10 h et 11 h (2 Découvertes collées)'), 'réservé, avec le récapitulatif');
      const rv8 = db2.prepare("SELECT * FROM reservations WHERE ligne_id = 'gid-mom8:m:ankhora-decouverte' AND statut = 'confirmee'").get();
      assert.deepStrictEqual([rv8.produit, rv8.plage, rv8.stations], ['ankhora-decouverte', '10 h et 11 h', 2], 'une seule réservation, 2 stations');
      assert.strictEqual(CL8.solde(db2, m8).reste, 8, '10 − 2 = 8 stations');
      const pl8 = L.plages(db2, 'ankhora-decouverte', d8);
      assert.ok(pl8.find((q) => q.nom === '10 h').pris >= 1 && pl8.find((q) => q.nom === '11 h').pris >= 1, 'une place à 10 h et une à 11 h');
      // Une Découverte simple : 1 station
      h8 = await (await post('/reserver/confirmer', { ...base8, repas_ok: '1', plage: '15 h' })).text();
      assert.ok(h8.includes('C’est réservé'));
      assert.strictEqual(CL8.solde(db2, m8).reste, 7, 'une Découverte simple = 1 station');
      // Plus assez de stations pour 2 collées : la paire n'est pas offerte
      db2.prepare("INSERT INTO consommations (achat_id, type, quantite, date, note) VALUES (?, 'stations', 6, ?, 'Test')").run(m8.id, auj8);
      r8 = await post('/reserver', { commande: 'AK9101', courriel: 'val@carbonliving.care' }, { 'x-forwarded-for': '10.8.8.2' });
      const t8b = new URL(r8.headers.get('location'), base).searchParams.get('t');
      h8 = await (await post('/reserver/confirmer', { ...base8, t: t8b })).text();
      assert.ok(h8.includes('À quelle heure') && !h8.includes('Ou deux Découvertes collées'), 'une seule station : pas de Découvertes collées');
      // Équipe : les heures collées dans le menu, et la réservation de l'équipe compte 2 stations
      const rq = L.reserver(db2, { date: d8, produit: 'ankhora-decouverte', plage: '13 h et 14 h', nom: 'Essai Équipe', source: 'equipe', horsCapacite: true });
      assert.strictEqual(db2.prepare('SELECT stations FROM reservations WHERE id = ?').get(rq.id).stations, 2, 'équipe : 2 Découvertes collées');
      h8 = await (await fetch(`${base}/equipe/modifier?id=${rq.id}`, { headers: { cookie } })).text();
      assert.ok(h8.includes('<option selected>13 h et 14 h</option>'), 'équipe : heures collées dans le menu');
      db2.prepare("UPDATE reservations SET statut = 'annulee' WHERE ligne_id LIKE 'gid-mom8%' OR id = ?").run(rq.id);
      db2.prepare('DELETE FROM consommations WHERE achat_id = ?').run(m8.id);
    }
    // V8.9 (26 déc. 2026) : paiement en versements (Appstle) : chaque versement est une commande Shopify qui s'ajoute à l'achat de départ.
    // Momentum : les stations se débloquent au fil des paiements ; Living et Elevation : ouverts dès le premier ; un versement en retard met les réservations en pause.
    {
      const CL9 = require('../src/clients'); const SH9 = require('../src/shopify');
      const auj9 = L.today();
      assert.strictEqual(SH9.handleDuTitre('Ankhora Elevation · 24 Explorations par année'), 'ankhora-elevation', 'Elevation n’est pas une Exploration');
      assert.deepStrictEqual(CL9.intervallePlan("2 versements de 700 $ (aujourd'hui, puis dans 45 jours)"), { n: 45, unite: 'jours' });
      assert.deepStrictEqual(CL9.intervallePlan("3 versements de 1 200 $ (aujourd'hui, 45 et 90 jours)"), { n: 45, unite: 'jours' });
      assert.deepStrictEqual(CL9.intervallePlan('12 versements de 895 $ par mois'), { n: 1, unite: 'mois' });
      assert.deepStrictEqual(CL9.intervallePlan("4 versements de 2 550 $ (aujourd'hui, 2, 4 et 6 mois)"), { n: 2, unite: 'mois' });
      const PLAN = { name: "2 versements de 700 $ (aujourd'hui, puis dans 45 jours)", sellingPlanId: 'gid://shopify/SellingPlan/9001' };
      const ligne = (id, titre, variante, montant, plan) => ({ id, title: titre, variantTitle: variante, quantity: 1, vendor: 'Ankhora', originalTotalSet: { shopMoney: { amount: String(montant) } }, sellingPlan: plan || null });
      const cmdeS = (name, date, email, lignes, extra = {}) => ({ name, email, phone: null, createdAt: date + 'T15:00:00Z', cancelledAt: null, tags: [], sourceName: 'web', billingAddress: { firstName: 'Versement', lastName: 'Essai' }, shippingAddress: null, lineItems: { nodes: lignes }, ...extra });
      let commandes = [];
      const fauxClient = { gql: async () => ({ orders: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: commandes } }) };
      const sync = () => AC.synchroniser(db2, fauxClient, 'ankhora', '2026-01-01');
      const d1 = L.addDays(auj9, -70); const d2 = L.addDays(auj9, -25);
      commandes = [cmdeS('#AK2001', d1, 'versements@exemple.com', [ligne('gid-v1', 'Ankhora Momentum · Carte partageable', '10 stations', 700, PLAN)])];
      await sync(); await sync();
      let am = db2.prepare("SELECT * FROM achats WHERE numero = 'AK2001'").get();
      assert.deepStrictEqual([am.produit, am.versements, am.montant], ['ankhora-momentum', 2, 700], 'achat de départ : 2 versements, 700 $ payés');
      let so = CL9.solde(db2, am);
      assert.deepStrictEqual([so.total, so.debloque, so.reste, so.versements.recus, so.versements.attendu], [10, 5, 5, 1, L.addDays(d1, 45)], '5 stations sur 10 au premier versement');
      assert.ok(so.versements.retard && CL9.lignes(db2, am).length === 0, 'deuxième versement attendu depuis plus de 10 jours : réservations en pause');
      let cmd9 = AC.trouver(db2, 'AK2001', 'versements@exemple.com');
      assert.ok(cmd9.enAttente, 'la réservation en ligne dit que c’est en pause');
      let r9 = await post('/reserver', { commande: 'AK2001', courriel: 'versements@exemple.com' }, { 'x-forwarded-for': '10.8.9.1' });
      let h9 = await (await fetch(new URL(r9.headers.get('location'), base))).text();
      assert.ok(h9.includes('Un versement de votre forfait est en attente'), 'message à la cliente');
      h9 = await (await fetch(`${base}/equipe/achats?q=AK2001`, { headers: { cookie } })).text();
      assert.ok(h9.includes('Versements 1 sur 2 · en retard : réservations en pause'), 'Base de données : versement en retard');
      // Le deuxième versement arrive : il s'ajoute, sans deuxième carte
      commandes.push(cmdeS('#AK2002', d2, 'versements@exemple.com', [ligne('gid-v2', 'Ankhora Momentum · Carte partageable', '10 stations', 700, PLAN)], { sourceName: 'subscription_contract' }));
      await sync(); await sync();
      assert.strictEqual(db2.prepare("SELECT COUNT(*) n FROM achats WHERE numero = 'AK2002'").get().n, 0, 'le versement ne crée pas de deuxième carte');
      am = db2.prepare("SELECT * FROM achats WHERE numero = 'AK2001'").get();
      so = CL9.solde(db2, am);
      assert.deepStrictEqual([am.montant, so.debloque, so.reste, so.versements.complet, so.versements.retard], [1400, 10, 10, true, false], 'les 10 stations débloquées, 1 400 $ payés');
      assert.strictEqual(CL9.lignes(db2, am)[0].quantite, 10);
      // Une deuxième carte achetée le même jour reste un deuxième achat
      commandes.push(cmdeS('#AK2003', d1, 'versements@exemple.com', [ligne('gid-v3', 'Ankhora Momentum · Carte partageable', '10 stations', 700, PLAN)]));
      await sync();
      assert.strictEqual(db2.prepare("SELECT COUNT(*) n FROM achats WHERE numero = 'AK2003'").get().n, 1, 'deuxième carte le même jour : un deuxième achat');
      // Living en 12 versements : toute l'année ouverte dès le premier
      commandes.push(cmdeS('#AK2010', auj9, 'living9@exemple.com', [ligne('gid-v10', 'Ankhora Living · L’abonnement annuel', 'En une fois', 895, { name: '12 versements de 895 $ par mois', sellingPlanId: 'gid://shopify/SellingPlan/9002' })]));
      // Elevation en 2 versements de 3 000 $ : le deuxième ne donne pas 24 autres Explorations
      const PLAN_E = { name: "2 versements de 3 000 $ (aujourd'hui, puis dans 60 jours)", sellingPlanId: 'gid://shopify/SellingPlan/9003' };
      commandes.push(cmdeS('#AK2020', L.addDays(auj9, -61), 'val@carbonliving.care', [ligne('gid-v20', 'Ankhora Elevation · 24 Explorations par année', 'En une fois', 3000, PLAN_E)]));
      commandes.push(cmdeS('#AK2021', L.addDays(auj9, -1), 'val@carbonliving.care', [ligne('gid-v21', 'Ankhora Elevation · 24 Explorations par année', 'En une fois', 3000, PLAN_E)], { tags: ['Subscription Recurring Order'] }));
      await sync();
      const al = db2.prepare("SELECT * FROM achats WHERE numero = 'AK2010'").get();
      const sl9 = CL9.solde(db2, al);
      assert.deepStrictEqual([sl9.compteurs.signature.reste, sl9.compteurs.exploration.reste, sl9.versements.recus, sl9.versements.total, sl9.versements.retard], [4, 4, 1, 12, false], 'Living : tout ouvert au premier versement');
      const ae = db2.prepare("SELECT * FROM achats WHERE numero = 'AK2020'").get();
      assert.strictEqual(db2.prepare("SELECT COUNT(*) n FROM achats WHERE numero = 'AK2021'").get().n, 0, 'Elevation : le deuxième versement ne crée rien');
      const se = CL9.solde(db2, ae);
      assert.deepStrictEqual([CL9.genre(ae), se.compteurs.exploration.total, se.compteurs.signature, se.versements.recus, ae.montant], ['elevation', 24, undefined, 2, 6000], 'Elevation : 24 Explorations, payé au complet');
      const le = CL9.lignes(db2, ae);
      assert.deepStrictEqual(le.map((x) => [x.handle, x.quantite, x.perso, x.titre]), [['ankhora-exploration', 24, true, 'Elevation · Exploration']], 'Elevation : Explorations seulement, personnel');
      assert.strictEqual(CL9.echeance(ae), L.addDays(ae.date_achat, 365), 'Elevation : 12 mois');
      // Elevation : limite par mois, seulement si Val en met une (0 = rythme suggéré)
      const ligneE = le[0].id;
      const moisCible = L.addDays(auj9, 40);
      for (const k of [0, 1]) db2.prepare("INSERT INTO reservations (date, produit, nom, ligne_id, personnes, source, statut) VALUES (?, 'ankhora-exploration', 'Elevation Essai', ?, 1, 'client', 'confirmee')").run(moisCible.slice(0, 8) + String(1 + k).padStart(2, '0'), ligneE);
      r9 = await post('/reserver', { commande: 'AK2020', courriel: 'val@carbonliving.care' }, { 'x-forwarded-for': '10.8.9.2' });
      const t9 = new URL(r9.headers.get('location'), base).searchParams.get('t');
      h9 = await (await fetch(`${base}/reserver/date?t=${t9}&l=0`)).text();
      const jours9 = [...h9.matchAll(/name="date" value="(\d{4}-\d{2}-\d{2})"/g)].map((m) => m[1]);
      const dE = jours9.find((x) => x.slice(0, 7) === moisCible.slice(0, 7) && x.slice(8) > '02');
      const f9 = { t: t9, l: '0', date: dE, etat: 'Calme & Régulation' };
      h9 = await (await post('/reserver/confirmer', f9)).text();
      const champs9 = Object.fromEntries([...h9.matchAll(/<select name="(repas_[a-z]+_0)" required>[\s\S]*?<option(?: selected)?>([^<]+)<\/option>/g)].map((m) => [m[1], m[2]]));
      const plage9 = (h9.match(/name="plage" value="([^"]+)"/) || [])[1];
      setSetting(db2, 'elevation_max_par_mois', 2);
      h9 = await (await post('/reserver/confirmer', { ...f9, ...champs9, repas_ok: '1', plage: plage9 })).text();
      assert.ok(h9.includes('ce mois-ci est complet'), 'limite de 2 par mois quand Val la met');
      setSetting(db2, 'elevation_max_par_mois', 0);
      h9 = await (await post('/reserver/confirmer', { ...f9, ...champs9, repas_ok: '1', plage: plage9 })).text();
      assert.ok(h9.includes('C’est réservé'), 'sans limite : la troisième du mois passe');
      db2.prepare("UPDATE reservations SET statut = 'annulee' WHERE ligne_id LIKE ?").run(ae.ligne_id + '%');
    }
    // V9.1 (Val, 28 déc. 2026) : ressenti de 0 à 10 à l'arrivée, à la fin, puis 3 jours après par courriel ; dans la fiche, et sans nom dans les Indicateurs
    {
      const RS0 = require('../src/ressentis');
      const ins = db2.prepare("INSERT INTO reservations (date, produit, nom, courriel, personnes, source) VALUES (?, ?, ?, ?, 1, 'equipe')");
      const jV = L.addDays(L.today(), -3);
      const idV = Number(ins.run(jV, 'ankhora-exploration', 'Val Essai', 'val@carbonliving.care').lastInsertRowid);
      let h1 = await (await fetch(`${base}/equipe?date=${jV}`, { headers: { cookie } })).text();
      assert.ok(h1.includes(`id="ressenti-${idV}"`) && h1.includes('Voir la phrase à dire à Val') && h1.includes('changer d’idée en tout temps') && h1.includes('vous montrer vos notes'), 'la phrase à dire est derrière un clic');
      // Elle accepte et Elle refuse : deux boutons égaux, côte à côte, du même style que les autres ; « Elle accepte » ouvre la fenêtre des 4 notes
      const bloc1 = h1.slice(h1.indexOf(`id="ressenti-${idV}"`), h1.indexOf('</li>', h1.indexOf(`id="ressenti-${idV}"`)));
      assert.ok(/<div class="jact rs-2"><button type="button" class="btn btn--sm" onclick="document.getElementById\('rs-arrivee-\d+'\).showModal\(\)">Elle accepte<\/button><form[^>]*>.*?<button class="btn btn--sm">Elle refuse<\/button>/.test(bloc1), 'boutons côte à côte, pleins orange comme + Ajouter un soin');
      assert.ok(bloc1.includes('<dialog class="rs-dlg" id="rs-arrivee-') && bloc1.includes('name="accord" value="oui"') && bloc1.includes('name="n3" value="10"'), 'fenêtre des 4 notes');
      // Sans accord, rien ne s'enregistre
      let r1 = await post('/equipe/ressenti', { reservation_id: String(idV), moment: 'arrivee', n0: '4' }, { cookie });
      assert.strictEqual(r1.status, 400, 'pas de note sans accord');
      assert.strictEqual(db2.prepare('SELECT COUNT(*) n FROM ressentis').get().n, 0);
      // « Elle accepte » : l'accord et les notes d'avant partent ensemble de la fenêtre
      r1 = await post('/equipe/ressenti', { reservation_id: String(idV), moment: 'arrivee', accord: 'oui', n0: '4', n1: '5', n2: '7', n3: '3', retour: `/equipe?date=${jV}` }, { cookie });
      assert.strictEqual(r1.status, 303);
      assert.strictEqual(RS0.consentement(db2, 'val@carbonliving.care').statut, 'oui');
      h1 = await (await fetch(`${base}/equipe?date=${jV}`, { headers: { cookie } })).text();
      assert.ok(h1.includes('Noter après') && h1.includes('Changer avant') && h1.includes('id="rs-fin-') && h1.includes('Énergie') && h1.includes('0 = aucune') && h1.includes('prévu le'), 'mini tableau, et la fenêtre se rouvre pour la fin');
      r1 = await post('/equipe/ressenti', { reservation_id: String(idV), moment: 'fin', n0: '7', n1: '6', n2: '3', n3: '6' }, { cookie });
      assert.strictEqual(r1.status, 303);
      let x1 = RS0.deReservation(db2, idV);
      assert.deepStrictEqual([RS0.valeursDe(x1.arrivee), RS0.valeursDe(x1.fin)], [[4, 5, 7, 3], [7, 6, 3, 6]], 'notes enregistrées');
      r1 = await post('/equipe/ressenti', { reservation_id: String(idV), moment: 'arrivee', n0: '11' }, { cookie });
      assert.strictEqual(r1.status, 400, 'une note va de 0 à 10');
      // Le courriel du 3e jour arrive désactivé : rien ne part avant le oui de Val
      const C0 = require('../src/courriels');
      assert.strictEqual(C0.modele(db2, 'sondage_ressenti').actif, 0, 'désactivé au départ');
      const partis = [];
      const faux = async (courriel, cle, c) => { partis.push({ courriel, cle, ...c }); return true; };
      assert.strictEqual(await app2.envoyerSondages(faux, { forcer: true }), 0, 'rien ne part tant que le modèle est désactivé');
      db2.prepare("UPDATE courriels SET actif = 1 WHERE cle = 'sondage_ressenti'").run();
      assert.strictEqual(await app2.envoyerSondages(faux, { forcer: true }), 1);
      assert.strictEqual(await app2.envoyerSondages(faux, { forcer: true }), 0, 'une seule fois par visite');
      const m1 = partis[0];
      assert.ok(m1.courriel === 'val@carbonliving.care' && m1.sujet === 'Comment allez-vous depuis votre visite ?' && m1.html.includes('Donner mes notes d’aujourd’hui') && m1.html.includes('Merci pour votre visite chez Ankhora le ') && m1.html.includes('L’équipe Ankhora'), 'courriel du 3e jour');
      // Le courriel montre son avant et son après, avec le même habillage que les autres (logo, couleurs)
      assert.ok(m1.html.includes('Votre journée en chiffres') && m1.html.includes('<b>Énergie :</b> 4 avant, 7 après') && m1.html.includes('<b>Tension :</b> 7 avant, 3 après'), 'avant et après dans le courriel');
      assert.ok(m1.html.includes('cdn.klaviyomail.com/company/RSwqpA/images/') && m1.html.includes('S’ancrer pour s’élever') && m1.html.includes('bgcolor="#F6F1EA"'), 'même gabarit que les autres courriels');
      const jeton1 = (m1.html.match(/\/ressenti\/([A-Za-z0-9_-]+)/) || [])[1];
      assert.ok(jeton1, 'lien personnel du sondage');
      h1 = await (await fetch(`${base}/equipe?date=${jV}`, { headers: { cookie } })).text();
      assert.ok(h1.includes('Courriel du 3e jour : envoyé le') && h1.includes('pas encore de réponse'), 'état du courriel dans la carte');
      // La cliente répond
      h1 = await (await fetch(`${base}/ressenti/${jeton1}`)).text();
      assert.ok(h1.includes('Bonjour Val') && h1.includes('name="n0"') && h1.includes('Envoyer mes notes') && h1.includes('Lors de votre visite : 4 avant, 7 après'), 'page du sondage, avec ses notes de la journée');
      r1 = await post(`/ressenti/${jeton1}`, { n0: '8', n1: '8', n2: '2', n3: '8', commentaire: 'Merci, je dors mieux.' });
      h1 = await r1.text();
      assert.ok(r1.status === 200 && h1.includes('Merci Val') && h1.includes('Aujourd’hui') && h1.includes('Choisir ma prochaine visite'), 'page de merci avec avant et après');
      assert.ok(!h1.includes('Laisser un avis Google'), 'pas de bouton Google sans lien dans Réglages');
      x1 = RS0.deReservation(db2, idV);
      assert.deepStrictEqual(RS0.valeursDe(x1.apres), [8, 8, 2, 8]);
      assert.ok(x1.sondage.repondu_le && x1.apres.commentaire === 'Merci, je dors mieux.' && x1.apres.source === 'sondage');
      setSetting(db2, 'lien_avis_google', 'https://g.page/r/exemple/review');
      h1 = await (await post(`/ressenti/${jeton1}`, { n0: '8', n1: '8', n2: '2', n3: '8', commentaire: 'Merci, je dors mieux.' })).text();
      assert.ok(h1.includes('Laisser un avis Google'), 'avis Google offert à tout le monde, quelles que soient les notes');
      setSetting(db2, 'lien_avis_google', '');
      // Dans la fiche de la cliente : chaque visite avec sa date, son parcours, avant, après, 3 jours, l'état du courriel et le commentaire
      h1 = await (await fetch(`${base}/equipe/clients/fiche?k=val%40carbonliving.care`, { headers: { cookie } })).text();
      assert.ok(h1.includes('Ressenti de 0 à 10') && h1.includes('3 jours après') && h1.includes('Progrès') && h1.includes('répondu le') && h1.includes('Merci, je dors mieux.') && h1.includes('Retirer son accord'), 'fiche de la cliente : mini tableau avant, après, 3 jours');
      // Indicateurs : sans nom, et rien sous 5 personnes
      let hi = await (await fetch(`${base}/equipe/indicateurs?du=${L.addDays(jV, -1)}&au=${L.today()}`, { headers: { cookie } })).text();
      assert.ok(hi.includes('Ressenti des clientes, sans nom') && hi.includes('au moins 5 personnes'), 'pas de moyenne sous 5 personnes');
      for (let i = 0; i < 4; i++) {
        const id = Number(ins.run(jV, 'ankhora-signature', 'Personne ' + i, `p${i}@test.invalid`).lastInsertRowid);
        RS0.consentir(db2, `p${i}@test.invalid`, 'oui', { qui: 'Test' });
        RS0.enregistrer(db2, { reservation_id: id, cle: `p${i}@test.invalid`, moment: 'arrivee', valeurs: [4, 4, 8, 4] });
        RS0.enregistrer(db2, { reservation_id: id, cle: `p${i}@test.invalid`, moment: 'fin', valeurs: [8, 7, 3, 7] });
      }
      hi = await (await fetch(`${base}/equipe/indicateurs?du=${L.addDays(jV, -1)}&au=${L.today()}`, { headers: { cookie } })).text();
      assert.ok(hi.includes('Fin − arrivée') && hi.includes('5 personnes') && !hi.includes('Personne 0') && !hi.includes('p0@test.invalid'), 'moyennes sans aucun nom');
      const sy = RS0.synthese(db2, L.addDays(jV, -1), L.today());
      assert.strictEqual(Math.round(sy.moyennes[0].arrivee.moyenne * 10) / 10, 4, 'moyenne de l’énergie à l’arrivée');
      // La phrase sur la prochaine visite : rien de commercial pour quelqu'un venu avec un cadeau
      const C1 = require('../src/clients'); const AC1 = require('../src/achats');
      const pv = RS0.prochaineVisite(db2, { id: -1, courriel: 'cadeau@test.invalid' }, { CL: C1, AC: AC1, lienEspace: 'x', lienSite: 'y' });
      assert.strictEqual(pv, 'Au plaisir de vous accueillir à nouveau.');
      // Retirer son accord efface ses notes et éteint son lien
      r1 = await post('/equipe/ressenti/accord', { k: 'val@carbonliving.care', statut: 'non', retour: '/equipe/clients/fiche?k=val%40carbonliving.care' }, { cookie });
      assert.strictEqual(RS0.consentement(db2, 'val@carbonliving.care').statut, 'oui', 'sans la case cochée, rien ne change');
      await post('/equipe/ressenti/accord', { k: 'val@carbonliving.care', statut: 'non', confirme: '1', retour: '/equipe/clients/fiche?k=val%40carbonliving.care' }, { cookie });
      assert.strictEqual(db2.prepare("SELECT COUNT(*) n FROM ressentis WHERE cle = 'val@carbonliving.care'").get().n, 0, 'notes effacées');
      assert.strictEqual((await fetch(`${base}/ressenti/${jeton1}`)).status, 410, 'lien éteint');
      // V9.1 (Val, 28 déc. 2026) : une réservation faite par l'équipe montre le prénom de la personne connectée, pas « l'équipe »
      {
        let dP = L.addDays(L.today(), 40); while (!settings(db2).jours_ouverts.includes(L.weekday(dP))) dP = L.addDays(dP, 1);
        const rP = await post('/equipe/reserver', { date: dP, produit: 'ankhora-signature', etat: 'Calme & Régulation', nom: 'Val Essai Par', courriel: 'val@carbonliving.care', personnes: '1', hors: '1' }, { cookie });
        assert.strictEqual(rP.status, 303, 'réservation par l’équipe');
        assert.strictEqual(db2.prepare("SELECT par FROM reservations WHERE nom = 'Val Essai Par'").get().par, 'Valérie');
        const hP = await (await fetch(`${base}/equipe?date=${dP}`, { headers: { cookie } })).text();
        assert.ok(hP.includes('<dt>Réservée</dt><dd>par Valérie</dd>') && !hP.includes('<dd>par l’équipe</dd>'), 'Réservée par Valérie');
        db2.prepare("INSERT INTO utilisateurs (nom, courriel, role) VALUES ('Karine Essai', 'val+karine@carbonliving.care', 'equipe')").run();
        const idPr = { id: Number(db2.prepare("INSERT INTO prospects (cle, source, prenom) VALUES ('test:karine', 'equipe', 'Prospect Essai')").run().lastInsertRowid) };
        { const hA = await (await fetch(`${base}/equipe/prospects/fiche?id=${idPr.id}`, { headers: { cookie } })).text(); assert.ok(hA.includes('<option value="Karine">Karine</option>'), 'Karine dans « Assigné à » dès qu’elle a son accès'); db2.prepare('DELETE FROM prospects WHERE id = ?').run(idPr.id); db2.prepare("DELETE FROM utilisateurs WHERE courriel = 'val+karine@carbonliving.care'").run(); }
      }
      // Les noms des notes se changent dans Réglages, sans perdre les notes déjà prises
      assert.deepStrictEqual(RS0.notes({ ressenti_notes: [{ nom: 'Énergie' }, { nom: 'Sommeil' }, { nom: 'Détente' }, { nom: 'Concentration' }] }).map((n) => n.nom)[2], 'Détente');
      h1 = await (await fetch(`${base}/equipe/reglages`, { headers: { cookie } })).text();
      assert.ok(h1.includes('name="ressenti_nom_2"') && h1.includes('plus bas, c’est mieux') && h1.includes('name="lien_avis_google"'), 'Réglages du ressenti');
      db2.prepare("UPDATE courriels SET actif = 0 WHERE cle = 'sondage_ressenti'").run();
    }
    // V9.0 (Val, 26 déc. 2026) : offre fidélité de 24 heures : un lien personnel à 15 %, bon une seule fois, qui s'éteint seul
    {
      const SH0 = require('../src/shopify'); const AC0 = require('../src/achats');
      const recus = [];
      SH0.prixPublics.test = (h) => (h === 'ankhora-momentum' ? [{ id: 111, titre: '10 stations', prix: 1200 }, { id: 112, titre: '20 stations', prix: 2200 }, { id: 114, titre: '40 stations', prix: 4000 }] : h === 'ankhora-living' ? [{ id: 120, titre: 'En une fois', prix: 9000 }] : null);
      SH0.creerCodeFidelite.test = (x) => { recus.push(x); return 'gid://shopify/DiscountCodeNode/77'; };
      const retires = []; SH0.creerCodeFidelite.retrait = (id) => { retires.push(id); return true; };
      let h0 = await (await fetch(`${base}/equipe/clients`, { headers: { cookie } })).text();
      assert.ok(h0.includes('href="/equipe/offre-fidelite"') && h0.includes('Offre fidélité 24 h'), 'bouton dans Clients');
      const f0 = { nom: 'Val Essai', courriel: 'val@carbonliving.care', offre: 'momentum20' };
      h0 = await (await post('/equipe/offre-fidelite', f0, { cookie })).text();
      assert.ok(h0.includes('Votre offre fidélité Ankhora, valable 24 heures') && h0.includes('1\u00a0870\u00a0$ au lieu de 2\u00a0200\u00a0$') && h0.includes('450 324-0369') && h0.includes('L’équipe Ankhora'), 'aperçu du courriel : prix, téléphone, signature');
      assert.ok(h0.includes('Envoyer l’offre à val@carbonliving.care') && recus.length === 0, 'rien n’est créé à l’aperçu');
      // V9.0.1 (Val : le logo et des textes disparaissaient au survol) : l'aperçu est isolé du style du tableau, et le courriel garde ses couleurs en mode sombre
      assert.ok(/<iframe sandbox="" class="of-apercu" srcdoc="[^"]*Profiter de mon offre/.test(h0), 'aperçu dans un cadre à part');
      assert.ok(!/<div[^>]*>\s*<meta name="color-scheme"/.test(h0) && !h0.replace(/srcdoc="[^"]*"/g, '').includes('Profiter de mon offre'), 'le courriel n’est plus collé dans la page du tableau');
      const pg = require('../src/courriels').page('Sujet', '<p>x</p>');
      assert.ok(pg.includes('content="light only"') && pg.includes('bgcolor="#F6F1EA"') && pg.includes('padding:30px 32px 10px;background:#F6F1EA;color:#2C2724') && pg.includes('cdn.klaviyomail.com/company/RSwqpA/images/'), 'couleurs sur chaque cellule, mode clair déclaré, logo');
      let r0 = await post('/equipe/offre-fidelite', { ...f0, etape: 'envoyer' }, { cookie });
      assert.strictEqual(r0.status, 303);
      const of = db2.prepare('SELECT * FROM offres_fidelite ORDER BY id DESC').get();
      assert.ok(recus.length === 1 && recus[0].variantId === 112 && recus[0].pourcentage === 0.15 && recus[0].code === of.code, 'code Shopify : 15 % sur la variante 20 stations');
      const heures = (Date.parse(recus[0].fin) - Date.parse(recus[0].debut)) / 3600e3;
      assert.ok(heures > 23.9 && heures <= 24.01, 'le code finit 24 heures plus tard');
      assert.deepStrictEqual([of.prix, of.prix_regulier, of.courriel, of.offre], [1870, 2200, 'val@carbonliving.care', 'momentum20']);
      // Le lien mène au paiement avec le code, pour cette variante seulement
      r0 = await fetch(`${base}/offre/${of.jeton}`, { redirect: 'manual' });
      const loc0 = r0.headers.get('location');
      assert.ok(r0.status === 302 || r0.status === 303, 'redirection');
      assert.ok(loc0.startsWith('https://ankhora.care/cart/112:1?') && loc0.includes('discount=' + of.code), 'paiement avec le code : ' + loc0);
      h0 = await (await fetch(`${base}/equipe/offre-fidelite`, { headers: { cookie } })).text();
      assert.ok(h0.includes('Active jusqu’au') && h0.includes('Momentum · 20 stations'), 'liste des offres');
      // Après 24 heures, le lien s'éteint
      db2.prepare("UPDATE offres_fidelite SET expire_le = ? WHERE id = ?").run(new Date(Date.now() - 60e3).toISOString(), of.id);
      r0 = await fetch(`${base}/offre/${of.jeton}`, { redirect: 'manual' });
      h0 = await r0.text();
      assert.ok(r0.status === 410 && h0.includes('Cette offre a pris fin') && h0.includes('450 324-0369'), 'lien éteint après 24 heures');
      // Une offre utilisée (le code est sur une commande) ne sert plus
      db2.prepare("UPDATE offres_fidelite SET expire_le = ? WHERE id = ?").run(new Date(Date.now() + 3600e3).toISOString(), of.id);
      await AC0.synchroniser(db2, { gql: async () => ({ orders: { pageInfo: { hasNextPage: false }, nodes: [{ name: '#AK3001', email: 'val@carbonliving.care', createdAt: new Date().toISOString(), cancelledAt: null, tags: [], sourceName: 'web', discountCodes: [of.code], billingAddress: { firstName: 'Val', lastName: 'Essai' }, lineItems: { nodes: [{ id: 'gid-fid1', title: 'Ankhora Momentum · Carte partageable', variantTitle: '20 stations', quantity: 1, originalTotalSet: { shopMoney: { amount: '1870' } }, sellingPlan: null }] } }] } }) }, 'ankhora', '2026-01-01');
      assert.strictEqual(db2.prepare('SELECT numero FROM offres_fidelite WHERE id = ?').get(of.id).numero, 'AK3001', 'offre marquée utilisée');
      h0 = await (await fetch(`${base}/offre/${of.jeton}`, { redirect: 'manual' })).text();
      assert.ok(h0.includes('déjà été utilisée'), 'lien utilisé');
      // Retirer une offre : le code est retiré de Shopify et le lien s'éteint
      await post('/equipe/offre-fidelite', { nom: 'Val Essai', courriel: 'val@carbonliving.care', offre: 'living', etape: 'envoyer' }, { cookie });
      const of2 = db2.prepare('SELECT * FROM offres_fidelite ORDER BY id DESC').get();
      assert.deepStrictEqual([of2.prix, of2.variant_id], [7650, '120'], 'Living à 7 650 $');
      await post('/equipe/offre-fidelite/retirer', { id: String(of2.id) }, { cookie });
      assert.ok(retires.includes('gid://shopify/DiscountCodeNode/77') && db2.prepare('SELECT retiree_le FROM offres_fidelite WHERE id = ?').get(of2.id).retiree_le, 'offre retirée');
      // Un produit qui n'est pas en vente en ligne (Elevation en brouillon) : le tableau le dit au lieu d'envoyer un lien qui ne marcherait pas
      h0 = await (await post('/equipe/offre-fidelite', { nom: 'Val Essai', courriel: 'val@carbonliving.care', offre: 'elevation' }, { cookie })).text();
      assert.ok(h0.includes('n’est pas en vente sur ankhora.care'), 'Elevation pas encore en ligne');
      // Les offres sur place du POS sont reconnues
      assert.deepStrictEqual(['Ankhora Momentum · Offre sur place', 'Ankhora Elevation · Offre sur place', 'Ankhora Living · Offre sur place'].map((t) => SH0.handleDuTitre(t)), ['ankhora-momentum', 'ankhora-elevation', 'ankhora-living-sur-place']);
      const CL0 = require('../src/clients');
      assert.deepStrictEqual([CL0.genre({ handle: 'ankhora-living-sur-place' }), CL0.stationsCarte({ variante: '40 stations', quantite: 1 })], ['living', 40]);
      SH0.prixPublics.test = null; SH0.creerCodeFidelite.test = null; SH0.creerCodeFidelite.retrait = null;
    }
    // V8.7 (Val, 25 déc. 2026) : après la date limite, les journées ni vécues ni réservées deviennent un rabais au prorata (4 saisons : 25 % par journée),
    // sur un parcours à prix régulier seulement ; le surplus est gardé pour un autre parcours
    {
      const SH = require('../src/shopify');
      const res = (ligne, date, personnes = 1) => db2.prepare("INSERT INTO reservations (date, produit, nom, ligne_id, personnes, source, statut) VALUES (?, 'ankhora-signature', 'Essai Rabais', ?, ?, 'equipe', 'confirmee')").run(date, ligne, personnes);
      AC.enregistrer(db2, { cle: 'ankhora:gid-ech', ligne_id: 'gid-ech', source: 'ankhora', numero: 'AK1097', nom: 'Rabais Essai', courriel: 'val@carbonliving.care', libelle: 'Tes 4 saisons bien-être chez Ankhora', produit: 'ankhora-signature', handle: 'ankhora-signature', quantite: 4, montant: 1700, date_achat: '2025-12-26', echeance: '2026-12-01' });
      res('gid-ech', '2026-03-15'); // vécue
      res('gid-ech', L.addDays(L.today(), 40)); // réservée mais pas encore vécue : compte comme utilisée
      let cmd = AC.trouver(db2, 'AK1097', 'val@carbonliving.care');
      assert.ok(cmd.echu && cmd.credit === 850, '2 journées sur 4 qui restent = 850 $ : ' + cmd.credit);
      AC.enregistrer(db2, { cle: 'ankhora:gid-duo', ligne_id: 'gid-duo', source: 'ankhora', numero: 'AK1096', nom: 'Duo Rabais', courriel: 'duorabais@exemple.com', libelle: 'Ta journée Cocooning & biohacking à Ankhora · 2 personnes', produit: 'ankhora-signature', handle: 'ankhora-signature', quantite: 2, montant: 687, date_achat: '2025-12-26', echeance: '2026-03-31' });
      res('gid-duo', '2026-02-10', 1);
      assert.strictEqual(AC.trouver(db2, 'AK1096', 'duorabais@exemple.com').credit, 343.5, 'duo dont une seule personne est venue : la moitié');
      let rr = await post('/reserver', { commande: 'AK1096', courriel: 'duorabais@exemple.com' }, { 'x-forwarded-for': '10.8.7.1' });
      assert.ok((await rr.text()).includes('343,50 $'), 'la cliente voit le montant de son rabais');
      let h = await (await fetch(`${base}/equipe/achats?q=AK1097`, { headers: { cookie } })).text();
      assert.ok(h.includes('Rabais disponible : <b>850,00 $</b> (2 journées sur 4)'), 'Base de données : rabais disponible');
      h = await (await fetch(`${base}/equipe/parcours`, { headers: { cookie } })).text();
      assert.ok(h.includes('Appliquer un rabais') && h.includes('action="/equipe/parcours/rabais"'), 'formulaire dans Parcours');
      SH.prixPublics.test = (hd) => (hd === 'ankhora-signature' ? [{ titre: 'Optimisation & Performance', prix: 567 }] : null);
      h = await (await fetch(`${base}/equipe/parcours/rabais?numero=AK1097&ident=val@carbonliving.care&parcours=signature`, { headers: { cookie } })).text();
      assert.ok(h.includes('rabais disponible : 850 $') && h.includes('Optimisation &amp; Performance · 567 $ → <b>0 $ à payer</b> (il lui restera 283 $ de rabais)'), 'calcul affiché');
      h = await (await fetch(`${base}/equipe/parcours/rabais?numero=AK1097&ident=val@carbonliving.care&parcours=saisons`, { headers: { cookie } })).text();
      assert.ok(h.includes('Choisissez un parcours à prix régulier'), 'jamais sur une promo');
      h = await (await fetch(`${base}/equipe/parcours/rabais?numero=AK1099&ident=saisons@exemple.com&parcours=signature`, { headers: { cookie } })).text();
      assert.ok(h.includes('encore valide'), 'un achat encore valide se réserve, pas de rabais');
      rr = await post('/equipe/parcours/rabais', { numero: 'AK1097', ident: 'val@carbonliving.care', parcours: 'signature', choix: '0', prix_site: JSON.stringify([{ titre: 'Optimisation & Performance', prix: 567 }]) }, { cookie });
      assert.strictEqual(rr.status, 303);
      const loc = new URL(rr.headers.get('location'), base);
      assert.ok(/Rabais de 567 \$ appliqué/.test(loc.searchParams.get('ok')) && /Rien à payer/.test(loc.searchParams.get('ok')) && /Il lui reste 283 \$/.test(loc.searchParams.get('ok')), loc.searchParams.get('ok'));
      const sp7 = db2.prepare('SELECT * FROM achats WHERE numero = ?').get(loc.searchParams.get('num'));
      assert.deepStrictEqual([sp7.produit, sp7.variante, sp7.etat, sp7.quantite, sp7.montant, sp7.courriel], ['ankhora-signature', 'Optimisation & Performance', 'Optimisation & Performance', 1, 567, 'val@carbonliving.care'], 'parcours SP créé');
      assert.strictEqual(db2.prepare("SELECT statut FROM achats WHERE numero = 'AK1097'").get().statut, 'rabais', 'achat d’origine converti en rabais');
      cmd = AC.trouver(db2, 'AK1097', 'val@carbonliving.care');
      assert.strictEqual(cmd.credit, 283, 'le surplus est gardé');
      // Prix du site introuvable : l'équipe écrit le prix ; il reste à payer la différence
      h = await (await fetch(`${base}/equipe/parcours/rabais?numero=AK1097&ident=val@carbonliving.care&parcours=exploration`, { headers: { cookie } })).text();
      assert.ok(h.includes('Le prix du site n’a pas pu être lu') && h.includes('Déjà appliqué'), 'prix à écrire');
      rr = await post('/equipe/parcours/rabais', { numero: 'AK1097', ident: 'val@carbonliving.care', parcours: 'exploration', prix: '300', etat: 'Calme & Régulation' }, { cookie });
      assert.ok(/Encaissez 17 \$ à la caisse/.test(new URL(rr.headers.get('location'), base).searchParams.get('ok')), 'à payer : 300 − 283 = 17 $');
      assert.strictEqual(AC.trouver(db2, 'AK1097', 'val@carbonliving.care').credit, 0, 'rabais utilisé au complet');
      rr = await post('/equipe/parcours/rabais', { numero: 'AK1097', ident: 'val@carbonliving.care', parcours: 'exploration', prix: '300' }, { cookie });
      assert.strictEqual(rr.status, 400, 'plus de rabais');
      SH.prixPublics.test = null;
      db2.prepare("UPDATE reservations SET statut = 'annulee' WHERE ligne_id IN ('gid-ech', 'gid-duo')").run();
    }
    // V7.1 (Val, 21 déc. 2026 : « pas capable de faire printer le PDF de tout le rapport ») : un style d'impression pour toutes les pages de l'équipe
    {
      const PR = require('../src/views').CSS_IMPRESSION;
      assert.ok(PR.includes('@media print') && PR.includes('@page{size:letter'), 'impression : format lettre');
      assert.ok(/header\.top[^{]*\.btn[^{]*\{display:none!important\}/.test(PR), 'impression : sans le menu ni les boutons');
      assert.ok(PR.includes('--linen:#1A1714') && PR.includes('background:#fff!important'), 'impression : fond blanc, texte foncé');
      assert.ok(PR.includes('.ak .tw') && PR.includes('overflow:visible!important') && PR.includes('min-width:0!important') && PR.includes('position:static!important'), 'impression : tableaux en entier, sans défilement ni colonne collante');
      assert.ok(PR.includes('break-inside:avoid') && PR.includes('display:table-header-group'), 'impression : une ligne ou un graphique jamais coupé');
      assert.ok(PR.includes('.ak header .logo{filter:invert(1)'), 'impression : logo noir sur fond clair');
      assert.ok(html.includes(PR) && (html.match(/onclick="window\.print\(\)"/g) || []).length === 1, 'Indicateurs : le style d’impression et un seul bouton PDF');
      const rp = await (await fetch(`${base}/equipe/rapport?plage=courant`, { headers: { cookie } })).text();
      assert.ok(rp.includes(PR) && (rp.match(/onclick="window\.print\(\)"/g) || []).length === 1 && !rp.includes('@media print{header.top'), 'Rapport : le même style d’impression, sans doublon');
      const jr = await (await fetch(`${base}/equipe`, { headers: { cookie } })).text();
      assert.ok(jr.includes(PR), 'toutes les pages de l’équipe ont le style d’impression');
    }
    html = await (await fetch(`${base}/equipe/indicateurs?du=${L.addDays(hier, -14)}&au=${hier}`, { headers: { cookie } })).text();
    assert.ok(html.includes('Nuage C60') && html.includes('Stations par client'), 'période au choix');
    html = await (await fetch(`${base}/equipe/indicateurs?mois=${hier.slice(0, 7)}`, { headers: { cookie: ckMel } })).text();
    assert.ok(html.includes('Les technologies') && !html.includes('Qui a gagné quoi') && !html.includes('nova-pop'), 'soutien : sans la paie ni la fenêtre');

    // V7.2 (Val, 21 déc. 2026) : les commandes en ligne d'ankhora.care se voient dans Ventes, sans la caisse (déjà dans le Sheet)
    {
      const lg = JSON.stringify([{ titre: 'Parcours Immersion', variante: 'Recharge & Vitalité / La Connectée', quantite: 1, montant: 1089, categorie: 'Parcours' }]);
      db2.prepare("INSERT INTO ventes (numero, cree_le, date, canal, sous_total, total, lignes) VALUES ('AK7001', ?, ?, 'en ligne', 1089, 1252.08, ?)").run(L.today() + 'T12:00:00Z', L.today(), lg);
      db2.prepare("INSERT INTO ventes (numero, cree_le, date, canal, sous_total, total, lignes) VALUES ('AK7002', ?, ?, 'caisse', 50, 50, '[]')").run(L.today() + 'T12:00:00Z', L.today());
      for (const ck of [cookie, ckMel]) {
        const h = await (await fetch(`${base}/equipe/indicateurs?mois=${L.today().slice(0, 7)}`, { headers: { cookie: ck } })).text();
        // V8 (Val, 22 déc. 2026) : en haut, seulement le total ; le détail des deux boutiques est en bas, fermé
        const i = h.indexOf('<h3 class="serif">Ventes en ligne</h3>'); const bloc = i < 0 ? '' : h.slice(i, h.indexOf('</div></div>', i));
        assert.ok(bloc.includes('ankhora.care 1\u00a0089\u00a0$') && !bloc.includes('AK7001') && !bloc.includes('AK7002'), 'Indicateurs : total des ventes en ligne en haut, sans le détail');
        const j = h.indexOf('Détail des ventes Shopify de la période'); const bas = j < 0 ? '' : h.slice(j);
        assert.ok(bas.includes('AK7001') && bas.includes('Parcours Immersion') && bas.includes('Carbon Living'), 'Indicateurs : détail ankhora.care et Carbon Living en bas');
      }
      const h = await (await fetch(`${base}/equipe/indicateurs?mois=${L.today().slice(0, 7)}`, { headers: { cookie } })).text();
      assert.ok(h.includes('ankhora.care 1\u00a0089\u00a0$'), 'Indicateurs : la carte Ventes en ligne compte ankhora.care');
      db2.prepare("DELETE FROM ventes WHERE numero IN ('AK7001', 'AK7002')").run();
    }

    // V6.9 (Val, 18 déc. 2026) : rapport financier par période et PDF du mois
    {
      const mm = L.today().slice(0, 7);
      db2.prepare("INSERT INTO ventes (numero, cree_le, date, canal, sous_total, total, lignes) VALUES ('AK9001', ?, ?, 'en ligne', 300, 345, '[]')").run(L.today() + 'T12:00:00Z', L.today());
      db2.prepare("INSERT INTO ventes (numero, cree_le, date, canal, sous_total, total, lignes) VALUES ('AK9002', ?, ?, 'caisse', 999, 999, '[]')").run(L.today() + 'T12:00:00Z', L.today());
      html = await (await fetch(`${base}/equipe/rapport?plage=courant`, { headers: { cookie } })).text();
      assert.ok(html.includes('Télécharger en PDF') && html.includes('Mélanie') && html.includes('5\u00a0300,00\u00a0$') && !html.includes('<h2>Dépenses</h2>') && html.includes('M’envoyer ce rapport en PDF') && html.includes('Qui peut voir le rapport'), 'rapport : revenus sur place + en ligne (sans la caisse en double), paie par personne, pas de dépenses inventées');
      assert.ok(html.includes('L’année dernière') && html.includes('3 derniers mois') && html.includes('Dernier mois'), 'plages proposées');
      html = await (await fetch(`${base}/equipe/rapport?de=${mm}&a=${mm}`, { headers: { cookie } })).text();
      assert.ok(html.includes('5\u00a0300,00\u00a0$'), 'plage choisie');
      r = await fetch(`${base}/equipe/rapport`, { headers: { cookie: ckMel } });
      assert.strictEqual(r.status, 403, 'rapport financier : personne d’autre tant que Val ne l’a pas ajoutée');
      const formR = (o, ck) => ({ method: 'POST', redirect: 'manual', headers: { cookie: ck, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o).toString() });
      r = await fetch(`${base}/equipe/rapport/envoyer`, formR({ de: mm, a: mm }, ckMel));
      assert.strictEqual(r.status, 403, 'pas dans la liste : ne peut pas s’envoyer le rapport');
      r = await fetch(`${base}/equipe/rapport/destinataires`, formR({ ajouter: 'mel@ankhora.care' }, ckMel));
      assert.strictEqual(r.status, 403, 'seule l’administratrice ajoute une adresse');
      let dem = await (await fetch(`${base}/api/rapport/demandes?cle=cle-test`)).json();
      assert.strictEqual(dem.demandes.length, 0, 'aucune demande au départ');
      r = await fetch(`${base}/api/rapport/demandes?cle=mauvaise`);
      assert.strictEqual(r.status, 403);
      r = await fetch(`${base}/equipe/rapport/envoyer`, formR({ de: mm, a: mm }, cookie));
      assert.strictEqual(r.status, 303, 'Val s’envoie le rapport');
      r = await fetch(`${base}/equipe/rapport/destinataires`, formR({ ajouter: 'pas-un-courriel' }, cookie));
      assert.ok(decodeURIComponent(r.headers.get('location')).includes('bonne forme'), 'courriel mal formé refusé');
      r = await fetch(`${base}/equipe/rapport/destinataires`, formR({ ajouter: 'MEL@ankhora.care' }, cookie));
      assert.strictEqual(r.status, 303);
      html = await (await fetch(`${base}/equipe/rapport?plage=courant`, { headers: { cookie: ckMel } })).text();
      assert.ok(html.includes('M’envoyer ce rapport en PDF') && !html.includes('Qui peut voir le rapport') && html.includes('href="/equipe/rapport"'), 'ajoutée par Val : voit le rapport, sans régler la liste');
      r = await fetch(`${base}/equipe/rapport/envoyer`, formR({ de: mm, a: mm }, ckMel));
      assert.strictEqual(r.status, 303, 'une personne ajoutée s’envoie le rapport');
      dem = await (await fetch(`${base}/api/rapport/demandes?cle=cle-test`)).json();
      assert.deepStrictEqual(dem.demandes.map((x) => x.courriel).sort(), ['mel@ankhora.care', 'val@carbonliving.care'], 'le Sheet reçoit les deux demandes, chacune à sa propre adresse');
      const idVal = dem.demandes.find((x) => x.courriel === 'val@carbonliving.care').id;
      await fetch(`${base}/api/rapport/demandes/fait?cle=cle-test&id=${idVal}`, { method: 'POST' });
      r = await fetch(`${base}/equipe/rapport/destinataires`, formR({ retirer: 'mel@ankhora.care' }, cookie));
      dem = await (await fetch(`${base}/api/rapport/demandes?cle=cle-test`)).json();
      assert.strictEqual(dem.demandes.length, 0, 'envoyée marquée faite ; adresse retirée : plus rien ne part');
      r = await fetch(`${base}/equipe/rapport`, { headers: { cookie: ckMel } });
      assert.strictEqual(r.status, 403, 'retirée : plus d’accès');
      r = await fetch(`${base}/api/rapport/mensuel.html?cle=mauvaise&mois=${mm}`);
      assert.strictEqual(r.status, 403, 'PDF : clé obligatoire');
      html = await (await fetch(`${base}/api/rapport/mensuel.html?cle=cle-test&mois=${mm}`)).text();
      assert.ok(html.startsWith('<!doctype html>') && html.includes('Rapport financier') && html.includes('cdn.shopify.com') && html.includes('alt="Ankhora"') && html.includes('Mélanie'), 'page du PDF, avec le logo');
      db2.prepare("DELETE FROM ventes WHERE numero IN ('AK9001', 'AK9002')").run();
    }
  }

  // Ambassadeurs : inscription, lien, attribution par attribut de panier, points, portail, admin
  const AM = require('../src/ambassadeurs');
  const V2 = require('../src/ventes');
  assert.strictEqual(V2.codeAmbassadeur([{ key: 'ambassadeur', value: 'marie7k2' }]), 'MARIE7K2', 'code lu dans le panier');
  assert.strictEqual(V2.codeAmbassadeur([{ key: 'autre', value: 'x' }]), '', 'pas de code');
  html = await (await fetch(base + '/ambassadeur')).text();
  assert.ok(html.includes('Deviens ambassadeur Ankhora') && html.includes('10 %'), 'page d’inscription');
  r = await fetch(base + '/ambassadeur', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'prenom=Am%C3%A9lie&nom=Test&courriel=amelie%40ex.com&telephone=450+555-1234&mdp=motdepasse1' });
  assert.strictEqual(r.status, 400, 'case à cocher obligatoire');
  r = await fetch(base + '/ambassadeur', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'prenom=Am%C3%A9lie&nom=Test&courriel=amelie%40ex.com&telephone=450+555-1234&mdp=motdepasse1&accord=1' });
  assert.strictEqual(r.status, 303, 'inscription');
  const ckA = r.headers.get('set-cookie').split(';')[0];
  const amb = db2.prepare("SELECT * FROM ambassadeurs WHERE courriel = 'amelie@ex.com'").get();
  assert.ok(/^AMELIE[A-Z0-9]{3}$/.test(amb.code), 'code ' + amb.code);
  r = await fetch(base + '/a/' + amb.code.toLowerCase(), { redirect: 'manual' });
  assert.strictEqual(r.headers.get('location'), 'https://ankhora.care/?amb=' + amb.code, 'lien d’affiliation');
  assert.strictEqual(AM.parId(db2, amb.id).clics, 1, 'clic compté');
  const vIns = db2.prepare("INSERT INTO ventes (numero, cree_le, date, canal, client, sous_total, total, statut, courriel, ambassadeur) VALUES (?, '2026-12-08T15:00:00Z', '2026-12-08', 'en ligne', ?, ?, ?, ?, ?, ?)");
  vIns.run('AK1101', 'Julie Tremblay', 499, 573.73, 'PAID', 'julie@ex.com', amb.code);
  vIns.run('AK1102', 'Amélie Test', 299, 343.78, 'PAID', 'amelie@ex.com', amb.code);
  vIns.run('AK1103', 'Paul Roy', 149.95, 172.4, 'PENDING', 'paul@ex.com', amb.code);
  vIns.run('AK1104', 'Lise Roy', 199, 228.8, 'PAID', 'lise@ex.com', null);
  let bl = AM.bilan(db2, AM.parId(db2, amb.id));
  assert.strictEqual(bl.gagnes, 49.9, '10 % de 499 seulement (pas soi-même, pas en attente)');
  html = await (await fetch(base + '/ambassadeur/portail', { headers: { cookie: ckA } })).text();
  assert.ok(html.includes('49,9') && html.includes('Julie T.') && html.includes('Votre propre achat') && html.includes('AK1102') && html.includes('/a/' + amb.code), 'portail');
  r = await fetch(base + '/equipe/ambassadeurs/attribuer', { method: 'POST', redirect: 'manual', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: `commande=ak1104&code=${amb.code}` });
  assert.strictEqual(r.status, 303);
  r = await fetch(base + '/equipe/ambassadeurs/ajuster', { method: 'POST', redirect: 'manual', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: `code=${amb.code}&points=-5&note=Correction` });
  bl = AM.bilan(db2, AM.parId(db2, amb.id));
  assert.strictEqual(bl.solde, 64.8, 'attribution manuelle et ajustement : ' + bl.solde);
  r = await fetch(base + '/ambassadeur/echanger', { method: 'POST', redirect: 'manual', headers: { cookie: ckA, 'content-type': 'application/x-www-form-urlencoded' }, body: 'points=5' });
  html = await r.text();
  assert.ok(r.status >= 400 && (html.includes('10 points') || html.includes('pas encore ouvert')), 'minimum d’échange ou Shopify absent');
  html = await (await fetch(base + '/equipe/ambassadeurs', { headers: { cookie } })).text();
  assert.ok(html.includes('Le lien d’inscription') && html.includes('Amélie') && html.includes('64,8'), 'onglet ambassadeurs');
  r = await fetch(base + '/equipe/ambassadeurs/ajuster', { method: 'POST', redirect: 'manual', headers: { cookie: ckMel, 'content-type': 'application/x-www-form-urlencoded' }, body: `code=${amb.code}&points=100&note=x` });
  assert.strictEqual(r.status, 403, 'soutien ne touche pas aux points');
  r = await fetch(base + '/equipe/ambassadeurs/modifier', { method: 'POST', redirect: 'manual', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: `id=${amb.id}&faire=mdp` });
  const tR = (await r.text()).match(/ambassadeur\/mdp\?t=([\w-]+)/)[1];
  r = await fetch(base + '/ambassadeur/mdp', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `t=${tR}&mdp=nouveaumdp9` });
  assert.strictEqual(r.status, 303, 'nouveau mot de passe');
  r = await fetch(base + '/ambassadeur/connexion', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'courriel=AMELIE%40ex.com&mdp=nouveaumdp9' });
  assert.strictEqual(r.status, 303, 'connexion ambassadeur');
  // V6 : mot de passe oublié en libre-service et courriel de bienvenue
  html = await (await fetch(base + '/equipe/ambassadeurs', { headers: { cookie } })).text();
  assert.ok(html.includes('/equipe/ambassadeurs/voir?id=' + amb.id) && html.includes('Voir ce que l’ambassadeur voit'), 'bouton aperçu');
  html = await (await fetch(base + '/equipe/ambassadeurs/voir?id=' + amb.id, { headers: { cookie } })).text();
  assert.ok(html.includes('Lecture seule') && html.includes('Bonjour Amélie') && html.includes('Mes points') && !html.includes('method="post" action="/ambassadeur/'), 'aperçu du portail en lecture seule');
  r = await fetch(base + '/equipe/ambassadeurs/voir?id=' + amb.id, { redirect: 'manual' });
  { const t = await r.text(); assert.ok(!t.includes('Mes points') && !t.includes('Lecture seule'), 'aperçu réservé à l’équipe'); }
  html = await (await fetch(base + '/ambassadeur/connexion')).text();
  assert.ok(html.includes('href="/ambassadeur/oubli"'), 'lien mot de passe oublié');
  r = await fetch(base + '/ambassadeur/oubli', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'courriel=AMELIE%40ex.com' });
  html = await r.text();
  assert.ok(r.status === 200 && html.includes('Si ce courriel est inscrit'), 'demande de lien');
  const aR = db2.prepare("SELECT reinit_exp FROM ambassadeurs WHERE courriel = 'amelie@ex.com'").get();
  assert.ok(aR.reinit_exp > Date.now() + 23 * 3600e3 && aR.reinit_exp < Date.now() + 25 * 3600e3, 'lien valable 24 h');
  html = await (await fetch(base + '/ambassadeur/oubli', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'courriel=inconnu%40ex.com' })).text();
  assert.ok(html.includes('Si ce courriel est inscrit'), 'même réponse pour un courriel inconnu');
  {
    const AV = require('../src/avis');
    const cb = AV.courrielBienvenue({ prenom: 'Amélie', code: 'AMELIEX7K', courriel: 'amelie@ex.com' }, 'https://reservations.ankhora.care/ambassadeur/portail', 'https://reservations.ankhora.care/a/AMELIEX7K');
    assert.ok(cb.sujet.includes('Bienvenue') && cb.html.includes('/a/AMELIEX7K') && cb.html.includes('L’équipe Ankhora') && cb.html.includes('Mot de passe oublié') && !/Val\b/.test(cb.html), 'courriel de bienvenue');
    const co = AV.courrielOubli({ prenom: 'Amélie' }, 'https://x/ambassadeur/mdp?t=abc');
    assert.ok(co.html.includes('24 heures') && co.html.includes('mdp?t=abc'), 'courriel mot de passe oublié');
  }

  // ---------- V5 : prospects (Meta et GoHighLevel), annulations et absences, 30 jours passés ----------
  {
    const PR = require('../src/prospects');
    const X = require('../src/xlsx');
    // Export Meta : UTF-16 avec tabulations, comme le fichier de la liste VIP
    const meta = 'id\tcreated_time\tad_id\tad_name\tcampaign_name\tform_name\tis_organic\tplatform\tfirst_name\temail\tnuméro_de_téléphone\tlead_status\tQuel état te parle?\n'
      + 'l:111\t2026-11-22T07:57:04-05:00\tag:1\t"03 · Votre fréquence"\t"LISTE VIP"\t"FORM VIP"\tfalse\tfb\tTestA\ta@ex.com\tp:+15145550001\tcomplete\tCalme\n'
      + 'l:222\t2026-11-21T13:38:53-05:00\tag:1\t"04 · Présence"\t"LISTE VIP"\t"FORM VIP"\tfalse\tig\tTestB\tb@ex.com\tp:+15145550002\tcomplete\t\n';
    const buf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(meta, 'utf16le')]);
    let rows = X.lire(buf, 'leads.csv');
    assert.strictEqual(rows[0].length, 13, 'Meta : tabulations et UTF-16 lus');
    let map = PR.deviner(rows[0]);
    let { prospects } = PR.preparer(rows.slice(1), rows[0], map, { source: 'meta' });
    assert.strictEqual(prospects[0].telephone, '+15145550001', 'préfixe p: retiré');
    assert.strictEqual(prospects[0].externe_id, '111', 'préfixe l: retiré');
    assert.strictEqual(prospects[0].date_source, '2026-11-22');
    assert.deepStrictEqual(prospects[0].reponses, { 'Quel état te parle?': 'Calme' }, 'question du formulaire gardée, colonnes techniques ignorées');
    assert.strictEqual(PR.apercu(db2, prospects).nouveaux, 2);
    for (const x of prospects) PR.enregistrer(db2, x);
    // Export GHL : même personne retrouvée par son téléphone, notes du setter et du closer ajoutées
    const ghl = 'Contact Id,Full Name,Phone,Email,Pipeline Stage,Assigned To,Commentaire setter,Commentaire closer,Notes,Date Created\n'
      + 'ghl9,TestA Tremblay,(514) 555-0001,,En contact,Juliette,"Rappeler mardi, intéressée par Calme",RDV avec Valérie le 3,Appel 2 min,2026-11-23\n';
    rows = X.lire(Buffer.from(ghl), 'ghl.csv');
    map = PR.deviner(rows[0]);
    ({ prospects } = PR.preparer(rows.slice(1), rows[0], map, { source: 'ghl' }));
    assert.strictEqual(PR.apercu(db2, prospects).maj, 1, 'GHL : retrouvée par téléphone');
    PR.enregistrer(db2, prospects[0]); PR.enregistrer(db2, prospects[0]);
    const tous = PR.lister(db2).rows;
    assert.strictEqual(tous.length, 2, 'aucun doublon');
    const fa = PR.fiche(db2, tous.find((x) => x.prenom === 'TestA').id);
    assert.strictEqual(fa.courriel, 'a@ex.com', 'une case vide n’efface rien');
    assert.strictEqual(fa.etape, 'En contact');
    assert.strictEqual(fa.nom, 'Tremblay');
    assert.deepStrictEqual(fa.historique.map((h) => h.type).sort(), ['closer', 'note', 'setter'], 'notes ajoutées une seule fois');
    html = await (await fetch(base + '/equipe/prospects', { headers: { cookie } })).text();
    assert.ok(html.includes('TestA') && html.includes('En contact (1)'), 'onglet Prospects');
    html = await (await fetch(base + '/equipe/prospects/fiche?id=' + fa.id, { headers: { cookie } })).text();
    assert.ok(html.includes('Rappeler mardi') && html.includes('Quel état te parle?'), 'fiche du prospect');
    r = await post('/equipe/prospects/note', { id: String(fa.id), type: 'appel', texte: 'Laissé un message' }, { cookie });
    assert.strictEqual(fa.note_setter, 'Rappeler mardi, intéressée par Calme', 'note du setter dans son champ');
    r = await post('/equipe/prospects/suivi', { id: String(fa.id), etape: 'Intéressé', assigne: 'Juliette', note_setter: 'Rappeler mardi', note_closer: 'Hésite sur le prix', achat: 'Signature', prochaine_etape: 'Envoyer le lien', suivi: '1', suivi_date: '2026-12-20' }, { cookie });
    const fs2 = PR.fiche(db2, fa.id);
    assert.deepStrictEqual([fs2.etape, fs2.note_closer, fs2.achat, fs2.prochaine_etape, fs2.suivi, fs2.suivi_date], ['Intéressé', 'Hésite sur le prix', 'Signature', 'Envoyer le lien', 1, '2026-12-20'], 'fiche de suivi');
    assert.strictEqual(PR.lister(db2, { suivi: true }).rows.length, 1, 'suivis à faire');
    html = await (await fetch(base + '/equipe/prospects?suivi=1', { headers: { cookie } })).text();
    assert.ok(html.includes('Suivis à faire (1)') && html.includes('Envoyer le lien'), 'liste des suivis');
    // V5.2 : réponses en pleine largeur sous chaque prospect, et regroupement par réponse
    html = await (await fetch(base + '/equipe/prospects', { headers: { cookie } })).text();
    assert.ok(html.includes('class="reprow"') && html.includes('class="note"') && html.includes('Afficher aussi les réponses au questionnaire') && !html.includes('<div class="q">Quel état te parle?</div>'), 'notes en pleine largeur, questionnaire caché');
    html = await (await fetch(base + '/equipe/prospects?rep=1', { headers: { cookie } })).text();
    assert.ok(html.includes('<div class="q">Quel état te parle?</div>') && html.includes('Masquer les réponses au questionnaire'), 'questionnaire sur demande');
    {
      const pid = PR.lister(db2, {}).rows[0].id;
      const longue = 'Elle veut un team building pour 12 personnes en mars, budget à confirmer avec sa directrice. ' + 'x'.repeat(300) + ' fin-de-note';
      PR.ajouterNote(db2, pid, { type: 'setter', texte: longue, auteur: 'Setter', date: '2026-12-13' });
      html = await (await fetch(base + '/equipe/prospects', { headers: { cookie } })).text();
      assert.ok(html.includes('fin-de-note'), 'note complète, jamais coupée');
      assert.strictEqual(PR.lister(db2, { q: 'directrice' }).rows.length, 1, 'recherche dans les notes');
      db2.prepare('DELETE FROM prospect_historique WHERE texte = ?').run(longue);
    }
    html = await (await fetch(base + '/equipe/prospects?question=' + encodeURIComponent('Quel état te parle?'), { headers: { cookie } })).text();
    assert.ok(html.includes('Regrouper selon la réponse à') && html.includes('Calme (1)'), 'regroupement par réponse');
    html = await (await fetch(base + '/equipe/prospects?question=' + encodeURIComponent('Quel état te parle?') + '&reponse=Calme', { headers: { cookie } })).text();
    assert.ok(html.includes('TestA') && !html.includes('TestB'), 'filtre par réponse');
    assert.strictEqual(PR.lister(db2, { question: 'Quel état te parle?', reponse: 'Sans réponse' }).rows.length, 1, 'sans réponse');
    // Une question du formulaire reste une réponse même si un mot ressemble à un champ
    const mq = PR.deviner(['Nom', 'Téléphone', 'As-tu déjà acheté un parcours?', 'Quand veux-tu qu’on t’appelle?', 'Suivi']);
    assert.deepStrictEqual([mq.achat, mq.appels, mq.suivi_date], [undefined, undefined, 4], 'questions gardées comme réponses');
    // « Prochaine étape » ne doit pas être prise pour l'étape du pipeline
    const mp = PR.deviner(['Name', 'Prochaine étape', 'Pipeline Stage', 'Note setter', 'Note closer']);
    assert.deepStrictEqual([mp.prochaine_etape, mp.etape, mp.setter, mp.closer], [1, 2, 3, 4], 'colonnes de suivi reconnues');
    assert.strictEqual(PR.fiche(db2, fa.id).historique.length, 4, 'note ajoutée par l’équipe');
    r = await fetch(base + '/equipe/prospects/importer', { headers: { cookie: ckMel } });
    assert.strictEqual(r.status, 200, 'la page s’affiche');
    r = await post('/equipe/prospects/importer', { nom: 'x.csv', donnees: '' }, { cookie: ckMel });
    assert.strictEqual(r.status, 403, 'seul un administrateur importe');

    // Annulé, Absent, Remettre
    let dV = L.addDays(L.today(), 1);
    while (!s.jours_ouverts.includes(L.weekday(dV))) dV = L.addDays(dV, 1);
    dV = L.addDays(dV, 14);
    while (!s.jours_ouverts.includes(L.weekday(dV))) dV = L.addDays(dV, 1);
    const ra = L.reserver(db2, { date: dV, produit: 'ankhora-signature', nom: 'Va Annuler', source: 'equipe', horsCapacite: true });
    const rb = L.reserver(db2, { date: dV, produit: 'ankhora-signature', nom: 'Ne Vient Pas', source: 'equipe', horsCapacite: true });
    const avant = L.occupation(db2, dV);
    html = await (await fetch(`${base}/equipe?date=${dV}`, { headers: { cookie } })).text();
    assert.ok(html.includes('<summary class="jb">Annuler</summary>') && html.includes('Elle a prévenu ?') && !html.includes('>Absent</button>'), 'un seul bouton Annuler qui demande si elle a prévenu (V7, tableau lean)');
    await post('/equipe/annuler', { id: String(ra.id), date: dV, motif: 'annulee' }, { cookie });
    await post('/equipe/annuler', { id: String(rb.id), date: dV, motif: 'absent' }, { cookie });
    assert.strictEqual(L.occupation(db2, dV), avant - 2, 'les places se libèrent');
    html = await (await fetch(`${base}/equipe?date=${dV}`, { headers: { cookie } })).text();
    assert.ok(html.includes('Annulées et absences') && html.includes('Ne Vient Pas'), 'visibles en bas de la journée');
    const an = L.annulations(db2, dV, dV);
    assert.deepStrictEqual([an.annulees, an.absents], [1, 1], 'statistiques');
    html = await (await fetch(`${base}/equipe/annulations?du=${dV}&au=${dV}`, { headers: { cookie } })).text();
    assert.ok(html.includes('Annulations et absences') && html.includes('Va Annuler'), 'onglet Annulations');
    await post('/equipe/retablir', { id: String(ra.id), date: dV, passer: '1' }, { cookie });
    assert.strictEqual(L.occupation(db2, dV), avant - 1, 'remise');

    // 30 jours passés dans la bande des jours
    html = await (await fetch(`${base}/equipe`, { headers: { cookie } })).text();
    assert.ok(html.includes(`/equipe?date=${L.addDays(L.today(), -30)}"`), '30 jours passés visibles');
    assert.ok(!html.includes(`/equipe?date=${L.addDays(L.today(), -31)}"`), 'pas plus de 30 jours');
  }

  // V6.2 : personne assignée choisie dans un menu (Mélanie, Valérie, Juliette, Autre)
  {
    const pr = db2.prepare('SELECT id FROM prospects ORDER BY id LIMIT 1').get();
    assert.ok(pr, 'un prospect pour le test');
    let h = await (await fetch(`${base}/equipe/prospects/fiche?id=${pr.id}`, { headers: { cookie } })).text();
    assert.ok(h.includes('name="assigne_choix"') && h.includes('>Juliette</option>') && h.includes('value="__autre"'), 'menu des noms');
    await post('/equipe/prospects/suivi', { id: String(pr.id), assigne_choix: 'Juliette' }, { cookie });
    assert.strictEqual(db2.prepare('SELECT assigne FROM prospects WHERE id = ?').get(pr.id).assigne, 'Juliette');
    await post('/equipe/prospects/suivi', { id: String(pr.id), assigne_choix: '__autre', assigne_autre: 'Ariane' }, { cookie });
    assert.strictEqual(db2.prepare('SELECT assigne FROM prospects WHERE id = ?').get(pr.id).assigne, 'Ariane', 'Autre : nom écrit');
    h = await (await fetch(`${base}/equipe/prospects/fiche?id=${pr.id}`, { headers: { cookie } })).text();
    assert.ok(h.includes('<option value="Ariane" selected>Ariane</option>'), 'un autre nom reste choisi');
  }

  // V6.2 : Mon espace des clientes, Momentum (stations) et Living (4 + 4 + 8 coachings)
  {
    const AC2 = require('../src/achats'); const CL = require('../src/clients');
    const moi = 'cliente.test@carbonliving.care';
    const auj = L.today();
    // V8.8 : cette carte suit l'ancienne règle (achetée avant la nouvelle règle Momentum)
    db2.prepare("UPDATE reglages SET valeur = ? WHERE cle = 'momentum_decouverte_depuis'").run(JSON.stringify(L.addDays(auj, 1)));
    AC2.enregistrer(db2, { cle: 'ankhora:mom1', ligne_id: 'gid://shopify/LineItem/mom1', source: 'ankhora', numero: 'AK9001', nom: 'Val Test', courriel: moi, libelle: 'Ankhora Momentum · Carte partageable · 10 stations', produit: 'ankhora-momentum', handle: 'ankhora-momentum', variante: '10 stations', quantite: 1, montant: 1200, date_achat: auj });
    AC2.enregistrer(db2, { cle: 'ankhora:liv1', ligne_id: 'gid://shopify/LineItem/liv1', source: 'ankhora', numero: 'AK9002', nom: 'Val Test', courriel: moi, libelle: 'Ankhora Living · L’abonnement annuel', produit: 'ankhora-living', handle: 'ankhora-living', variante: 'En une fois', quantite: 1, montant: 9000, date_achat: auj });
    const mom = db2.prepare("SELECT * FROM achats WHERE numero = 'AK9001'").get();
    const liv = db2.prepare("SELECT * FROM achats WHERE numero = 'AK9002'").get();
    assert.strictEqual(CL.solde(db2, mom).total, 10, 'carte de 10 stations');
    assert.strictEqual(CL.echeance(mom), L.addDays(auj, 365), 'valide 12 mois');
    let lg = CL.lignes(db2, mom);
    assert.deepStrictEqual(lg.map((x) => [x.handle, x.quantite]), [['ankhora-decouverte', 10], ['ankhora-exploration', 5], ['ankhora-signature', 2]], 'momentum : visites possibles par profondeur');
    // Une Signature pour 2 personnes avec la carte = 8 stations
    const dV = L.addDays(auj, 10);
    db2.prepare("INSERT INTO reservations (date, produit, nom, courriel, commande, ligne_id, personnes, source) VALUES (?, 'ankhora-signature', 'Val Test', ?, 'AK9001', ?, 2, 'client')").run(dV, moi, mom.ligne_id + ':m:ankhora-signature');
    assert.strictEqual(CL.solde(db2, mom).reste, 2, '10 - 8 = 2 stations');
    assert.ok(CL.peutReserver(db2, { achat: mom.id, genre: 'momentum', cout: 2 }, 1) && !CL.peutReserver(db2, { achat: mom.id, genre: 'momentum', cout: 4 }, 1), 'contrôle juste avant de réserver');
    lg = CL.lignes(db2, mom);
    assert.strictEqual(lg.find((x) => x.handle === 'ankhora-signature').quantite, 2, 'déjà réservée (2) + aucune autre possible');
    // Living : 4 Signatures, 4 Explorations, 8 coachings, une personne à la fois
    let sl = CL.solde(db2, liv);
    assert.deepStrictEqual([sl.compteurs.signature.total, sl.compteurs.exploration.total, sl.compteurs.coaching.total], [4, 4, 8], 'Living 4 + 4 + 8');
    db2.prepare("INSERT INTO reservations (date, produit, nom, courriel, commande, ligne_id, personnes, source) VALUES (?, 'ankhora-exploration', 'Val Test', ?, 'AK9002', ?, 1, 'client')").run(L.addDays(auj, 1), moi, liv.ligne_id + ':l:exploration');
    sl = CL.solde(db2, liv);
    assert.strictEqual(sl.compteurs.exploration.reste, 3, 'une Exploration réservée');
    assert.ok(CL.lignes(db2, liv).every((x) => x.perso), 'Living : personnel');
    assert.ok(!CL.peutReserver(db2, { achat: liv.id, genre: 'living', type: 'signature' }, 2), 'Living : pas pour 2 personnes');
    // La réservation en ligne montre les lignes Momentum
    const cmd = AC2.trouver(db2, 'AK9001', moi);
    assert.ok(cmd.lignes.some((l) => /Momentum · .*Découverte/.test(l.titre)), 'lignes Momentum à la réservation');
    // Compte : lien par courriel seulement si le courriel a des achats
    assert.strictEqual(CL.lienAcces(db2, 'personne@ex.com'), null, 'pas de compte sans achat');
    let r2 = await fetch(base + '/mon-espace/acces', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'courriel=' + encodeURIComponent(moi) });
    let h = await r2.text();
    assert.ok(h.includes('un lien part'), 'demande du lien');
    const tk = CL.lienAcces(db2, moi);
    h = await (await fetch(base + '/mon-espace/mdp?t=' + tk)).text();
    assert.ok(h.includes('Choisir mon mot de passe'), 'page mot de passe');
    r2 = await fetch(base + '/mon-espace/mdp', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ t: tk, mdp: 'motdepasse1', mdp2: 'motdepasse1' }).toString() });
    assert.strictEqual(r2.status, 303, 'compte créé');
    const ckC = r2.headers.get('set-cookie').split(';')[0];
    h = await (await fetch(base + '/mon-espace', { headers: { cookie: ckC } })).text();
    assert.ok(h.includes('Bonjour Val') && h.includes('2 stations restantes') && h.includes('Signatures') && h.includes('Coachings 45 min') && h.includes('AK9002'), 'Mon espace : soldes');
    assert.ok(h.includes('Mes commandes') && h.includes('Mes reçus d’achat') && h.includes('https://shopify.com/70548947114/account/orders'), 'Mon espace : commandes et lien vers les reçus');
    assert.ok(h.includes('Mes prochaines visites') && h.includes('>Reporter<'), 'visites à venir et report');
    // Connexion avec courriel et mot de passe
    r2 = await fetch(base + '/mon-espace/connexion', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ courriel: moi, mdp: 'motdepasse1' }).toString() });
    assert.strictEqual(r2.status, 303, 'connexion');
    r2 = await fetch(base + '/mon-espace/connexion', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ courriel: moi, mdp: 'mauvais' }).toString() });
    assert.strictEqual(r2.status, 401, 'mauvais mot de passe');
    // Réserver depuis Mon espace : ouvre la réservation sans numéro de commande
    r2 = await fetch(`${base}/mon-espace/reserver?a=${mom.id}`, { headers: { cookie: ckC }, redirect: 'manual' });
    assert.ok(/\/reserver\/commande\?t=/.test(r2.headers.get('location')), 'réserver sans numéro de commande');
    r2 = await fetch(`${base}/mon-espace/reserver?a=${mom.id}`, { redirect: 'manual' });
    assert.strictEqual(r2.headers.get('location'), '/mon-espace', 'réserver demande la connexion');
    // Reporter : à 3 jours ou plus seulement
    const loin = db2.prepare("SELECT id FROM reservations WHERE commande = 'AK9001'").get().id;
    const pres = db2.prepare("SELECT id FROM reservations WHERE commande = 'AK9002'").get().id;
    await fetch(base + '/mon-espace/reporter', { method: 'POST', redirect: 'manual', headers: { cookie: ckC, 'content-type': 'application/x-www-form-urlencoded' }, body: 'id=' + pres });
    assert.strictEqual(db2.prepare('SELECT statut FROM reservations WHERE id = ?').get(pres).statut, 'confirmee', 'à moins de 72 h : pas en ligne');
    await fetch(base + '/mon-espace/reporter', { method: 'POST', redirect: 'manual', headers: { cookie: ckC, 'content-type': 'application/x-www-form-urlencoded' }, body: 'id=' + loin });
    assert.strictEqual(db2.prepare('SELECT statut FROM reservations WHERE id = ?').get(loin).statut, 'annulee', 'reportée');
    assert.strictEqual(CL.solde(db2, mom).reste, 10, 'stations redonnées');
    // Équipe : onglet Clients, fiche, poinçon, aperçu
    h = await (await fetch(`${base}/equipe/clients?q=cliente.test`, { headers: { cookie } })).text();
    assert.ok(h.includes('Val Test') && h.includes('Compte créé'), 'recherche de cliente');
    h = await (await fetch(`${base}/equipe/clients/fiche?k=${encodeURIComponent(moi)}`, { headers: { cookie } })).text();
    assert.ok(h.includes('10 stations sur 10') && h.includes('Signatures 4/4') && h.includes('Voir ce que la cliente voit'), 'fiche cliente');
    await post('/equipe/clients/ajuster', { k: moi, achat: String(mom.id), type: 'stations', quantite: '3', note: 'Visite sur place' }, { cookie });
    assert.strictEqual(CL.solde(db2, mom).reste, 7, 'poinçon de 3 stations');
    await post('/equipe/clients/ajuster', { k: moi, achat: String(liv.id), type: 'coaching', quantite: '1' }, { cookie });
    assert.strictEqual(CL.solde(db2, liv).compteurs.coaching.reste, 7, 'un coaching donné');
    r2 = await post('/equipe/clients/ajuster', { k: moi, achat: String(mom.id), type: 'stations', quantite: '1' }, { cookie: ckMel });
    assert.strictEqual(r2.status, 403, 'accès soutien : lecture seulement');
    // V6.6 : courriel préparé depuis la fiche, modifiable, avec l'achat rempli
    h = await (await fetch(`${base}/equipe/clients/fiche?k=${encodeURIComponent(moi)}`, { headers: { cookie } })).text();
    assert.ok(h.includes('Préparer le courriel') && h.includes('Après l’achat · Comment réserver'), 'fiche : envoyer un courriel');
    h = await (await fetch(`${base}/equipe/clients/courriel?k=${encodeURIComponent(moi)}&modele=apres_achat&numero=AK9001`, { headers: { cookie } })).text();
    assert.ok(h.includes('AK9001') && h.includes('Momentum') && h.includes('/mon-espace') && h.includes('Envoyer le courriel') && h.includes(moi), 'courriel Après l’achat prérempli');
    h = await (await post('/equipe/clients/courriel', { k: moi, modele: 'libre', courriel: moi, sujet: 'Un petit mot', corps: 'Bonjour Val,\n\nMot changé à la main.', faire: 'apercu' }, { cookie })).text();
    assert.ok(h.includes('Mot changé à la main') && h.includes('Un petit mot'), 'aperçu du courriel modifié');
    r2 = await post('/equipe/clients/courriel', { k: moi, modele: 'libre', courriel: moi, sujet: 'Un petit mot', corps: 'Bonjour', faire: 'envoyer' }, { cookie });
    assert.strictEqual(r2.status, 502, 'sans Klaviyo (tests) : le courriel ne part pas et on le dit');
    h = await (await fetch(`${base}/equipe/clients/voir?k=${encodeURIComponent(moi)}`, { headers: { cookie } })).text();
    assert.ok(h.includes('Lecture seule') && h.includes('7 stations restantes') && !h.includes('method="post" action="/mon-espace/'), 'ce que voit la cliente, en lecture seule');
    r2 = await fetch(`${base}/equipe/clients/voir?k=${encodeURIComponent(moi)}`, { redirect: 'manual' });
    assert.ok(!(await r2.text()).includes('stations restantes'), 'aperçu réservé à l’équipe');
    // Contenu Living
    await post('/equipe/clients/living', { enseignement_titre: 'Le système nerveux', live_quand: 'mardi 12 janvier, 19 h', live_lien: 'https://zoom.us/j/123', meditations: 'Respiration du matin | https://exemple.com/m1' }, { cookie });
    h = await (await fetch(base + '/mon-espace', { headers: { cookie: ckC } })).text();
    assert.ok(h.includes('Le système nerveux') && h.includes('https://zoom.us/j/123') && h.includes('Respiration du matin'), 'contenu Living dans Mon espace');
    // Courriels des ambassadrices et de Mon espace, modifiables dans l'onglet Courriels
    h = await (await fetch(base + '/equipe/courriels', { headers: { cookie } })).text();
    assert.ok(h.includes('Ambassadrice · Bienvenue') && h.includes('Ambassadrice · Mot de passe oublié') && h.includes('Mon espace · Créer son compte') && h.includes('Part toujours'), 'modèles dans l’onglet Courriels');
    h = await (await fetch(base + '/equipe/courriels/modifier?cle=amb_bienvenue', { headers: { cookie } })).text();
    assert.ok(h.includes('{{lien_partage}}') && !h.includes('name="actif"'), 'modèle bienvenue modifiable, sans case Activé');
    await post('/equipe/courriels/modifier', { cle: 'amb_bienvenue', sujet: 'Bienvenue {{prenom}} !', corps: 'Allo {{prenom}}, ton code : {{code}}\n\nL’équipe Ankhora', faire: 'enregistrer' }, { cookie });
    {
      const AVb = require('../src/avis');
      const cb2 = AVb.courrielBienvenue({ prenom: 'Amélie', code: 'AMEX' }, 'https://x/portail', 'https://x/a/AMEX');
      assert.ok(cb2.sujet === 'Bienvenue Amélie !' && cb2.html.includes('ton code : AMEX'), 'le texte modifié part');
      const co2 = AVb.courrielOubli({ prenom: 'Amélie' }, 'https://x/mdp?t=1');
      assert.ok(co2.html.includes('https://x/mdp?t=1') && co2.html.includes('24 heures'), 'mot de passe oublié par le modèle');
    }
    const AV = require('../src/avis');
    const ca = AV.courrielAccesClient('https://reservations.ankhora.care/mon-espace/mdp?t=x');
    assert.ok(ca.html.includes('L’équipe Ankhora') && ca.html.includes('/mon-espace/mdp?t=x'), 'courriel d’accès');
  }

  // V6.5 : les achats les plus récents en haut, l'ancien stock sans date à la fin
  {
    const AC = require('../src/achats');
    const dbo = open(':memory:');
    AC.enregistrer(dbo, { cle: 'ancien:X1', source: 'ancien', numero: 'CL0001', nom: 'Sans date', libelle: 'Essentiel', produit: 'ankhora-signature' });
    AC.enregistrer(dbo, { cle: 'ankhora:1', source: 'ankhora', numero: '#AK1001', nom: 'Une', libelle: 'Parcours Exploration', produit: 'ankhora-exploration', date_achat: '2026-12-16' });
    AC.enregistrer(dbo, { cle: 'ankhora:2', source: 'ankhora', numero: '#AK1002', nom: 'Deux', libelle: 'Parcours Immersion', produit: 'ankhora-immersion', date_achat: '2026-12-17' });
    const ordre = AC.lister(dbo, {}).rows.map((r) => r.numero);
    assert.deepStrictEqual(ordre, ['AK1002', 'AK1001', 'CL0001'], 'achats : plus récents en haut, sans date à la fin');
  }

  // V6.6 : « Après l'achat » envoyé par le tableau, une seule fois par commande, jamais pour les commandes d'avant
  {
    const AC = require('../src/achats'); const E = require('../src/envois'); const C = require('../src/courriels');
    const dbe = open(':memory:'); C.init(dbe);
    AC.enregistrer(dbe, { cle: 'ankhora:a1', source: 'ankhora', numero: '#AK1001', nom: 'Sam Avant', courriel: 'avant@x.ca', libelle: 'Parcours Exploration · Recharge & Vitalité', produit: 'ankhora-exploration', date_achat: '2026-12-16' });
    const partis = [];
    const facteur = async (courriel, cle, c) => { partis.push({ courriel, cle, c }); return true; };
    let r = await E.apresAchat(dbe, C, facteur);
    assert.strictEqual(partis.length, 0, 'première fois : les commandes déjà là ne reçoivent rien');
    AC.enregistrer(dbe, { cle: 'ankhora:a3', source: 'ankhora', numero: '#AK1003', nom: 'Nora Nouvelle', courriel: 'nora@x.ca', libelle: 'Parcours Signature · Calme', produit: 'ankhora-signature', date_achat: '2026-12-18' });
    AC.enregistrer(dbe, { cle: 'ankhora:a4', source: 'ankhora', numero: '#AK1004', nom: 'Cadeau Seul', courriel: 'cadeau@x.ca', libelle: 'Carte cadeau 200 $', produit: 'carte-cadeau', date_achat: '2026-12-18' });
    r = await E.apresAchat(dbe, C, facteur);
    assert.deepStrictEqual(partis.map((x) => x.courriel), ['nora@x.ca'], 'nouvelle commande : un courriel, pas pour la carte cadeau seule');
    assert.ok(partis[0].c.html.includes('AK1003') && partis[0].c.html.includes('Parcours Signature') && partis[0].c.html.includes('Bonjour Nora') && partis[0].c.html.includes('Ouvrir Mon espace') && partis[0].c.html.includes('L’équipe Ankhora'), 'courriel rempli avec l’achat');
    await E.apresAchat(dbe, C, facteur);
    assert.strictEqual(partis.length, 1, 'jamais deux fois la même commande');
    C.enregistrer(dbe, 'apres_achat', { ...C.modele(dbe, 'apres_achat'), corps: 'Bonjour {{prenom}}, texte changé. {{commande}}', actif: false }, 'Val');
    AC.enregistrer(dbe, { cle: 'ankhora:a5', source: 'ankhora', numero: '#AK1005', nom: 'Eve', courriel: 'eve@x.ca', libelle: 'Parcours Découverte', produit: 'ankhora-decouverte', date_achat: '2026-12-19' });
    await E.apresAchat(dbe, C, facteur);
    assert.strictEqual(partis.length, 1, 'modèle désactivé : rien ne part');
    C.enregistrer(dbe, 'apres_achat', { ...C.modele(dbe, 'apres_achat'), actif: true }, 'Val');
    await E.apresAchat(dbe, C, facteur);
    assert.ok(partis.length === 2 && partis[1].c.html.includes('texte changé') && partis[1].c.html.includes('AK1005'), 'le texte modifié dans l’onglet Courriels est celui qui part');
    assert.ok(E.historique(dbe, 'nora@x.ca').length === 1, 'historique de la cliente');
  }

  // V6.9 : calcul du rapport financier
  {
    const RP = require('../src/rapport');
    const ps = RP.plages('2026-12-18');
    const pl = (k) => ps.find((x) => x.cle === k);
    assert.deepStrictEqual([pl('courant').de, pl('dernier').de, pl('trois').de, pl('trois').a, pl('annee').de, pl('annee').a], ['2026-12', '2026-11', '2026-09', '2026-11', '2025-01', '2025-12']);
    assert.deepStrictEqual(RP.periode({ de: '2026-12', a: '2026-10' }, '2026-12-18').de, '2026-10', 'plage à l’envers remise dans l’ordre');
    assert.strictEqual(RP.periode({}, '2026-12-18').de, '2026-11', 'par défaut : le dernier mois');
    const F = {
      mensuel: [{ mois: 202610, ventes_nettes: '10 000,00 $' }, { mois: 202611, ventes_nettes: 8000 }],
      historique: [{ mois: 202610, ventes_nettes: 9000, remplace: 'oui' }],
      en_ligne: [{ mois: 202611, montant: 1000 }],
      paie: [
        { mois: 202610, personne: 'Mélanie', jours: 20, salaire: 2000, soins: 0, ajustement: 0, commission: 600, pourboires: 100 },
        { mois: 202611, personne: 'Mélanie', jours: 21, salaire: 2000, soins: 0, ajustement: '-', commission: 400, pourboires: 50 },
        { mois: 202611, personne: 'Julie', jours: 6, salaire: 135, soins: 1640, ajustement: 25, commission: '-', pourboires: 30 },
        { mois: 202612, personne: 'Julie', jours: 1, salaire: 999, commission: 0, pourboires: 0 },
      ],
    };
    const r = RP.calculer(F, { '2026-11': 1000 }, '2026-10', '2026-11', '2026-12-18');
    assert.strictEqual(r.revenus.surPlace, 17000, 'octobre pris du calcul Square quand le Sheet le demande');
    assert.strictEqual(r.revenus.total, 19000, 'sur place + ankhora.care + Carbon Living');
    const mel = r.personnes.find((x) => x.personne === 'Mélanie'); const jul = r.personnes.find((x) => x.personne === 'Julie');
    assert.deepStrictEqual([mel.salaire, mel.commission, mel.pourboires, mel.total], [4000, 1000, 150, 5150]);
    assert.deepStrictEqual([jul.salaire, jul.pourboires], [1800, 30], 'salaire = accueil + soins + ajustement ; décembre exclu');
    assert.strictEqual(Math.round(r.pct.salaires * 1000), Math.round(5800 / 19000 * 1000));
    assert.strictEqual(Math.round(r.pct.commissions * 1000), Math.round(1000 / 19000 * 1000));
    assert.strictEqual(r.depenses, null, 'sans onglet Dépenses : pas branché');
    assert.ok(!RP.corps(r).includes('Dépenses</h2>') && !RP.corps(r).includes('Dépenses / revenus'), 'section Dépenses masquée, aucun chiffre inventé');
    assert.strictEqual(r.reste, null);
    const r2 = RP.calculer({ ...F, depenses: [{ mois: 202611, categorie: 'Loyer', montant: 3000 }, { mois: 202611, categorie: 'Nourriture', montant: 500 }, { mois: 202612, categorie: 'Loyer', montant: 3000 }] }, {}, '2026-11', '2026-11', '2026-12-18');
    assert.strictEqual(r2.depenses.total, 3500);
    assert.strictEqual(r2.reste, 9000 - (2000 + 1800) - 400 - 3500, 'ce qui reste : revenus moins salaires, commissions et dépenses (pas les pourboires)');
    const r3 = RP.calculer(F, {}, '2025-01', '2025-12', '2026-12-18');
    assert.ok(r3.parMois.every((x) => x.sansDonnees) && r3.revenus.total === 0, 'avant août 2026 : aucune donnée');
    const doc = RP.document(r);
    assert.ok(doc.includes('Mélanie') && doc.includes('Pourboires / revenus') && doc.includes('Octobre 2026 à novembre 2026'.toLowerCase().replace(/^./, (c) => c.toUpperCase())));
    // Le tableau n'envoie jamais ce rapport lui-même : c'est le script du Sheet qui l'envoie, le 1er du mois
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'rapport.js'), 'utf8');
    assert.ok(!/require\('\.\/(courriels|avis|envois)'\)/.test(src) && !/fetch\(/.test(src), 'le rapport n’envoie rien');
    // Liste des personnes qui reçoivent le rapport : au départ, seulement l'administratrice
    const dbx = open(':memory:'); RP.init(dbx);
    assert.deepStrictEqual(RP.destinataires(dbx, 'val@x.ca'), ['val@x.ca']);
    assert.strictEqual(RP.demander(dbx, 'val@x.ca', 'autre@x.ca', '2026-11', '2026-11').ok, false, 'une adresse hors liste ne reçoit rien');
    assert.strictEqual(RP.demander(dbx, 'val@x.ca', 'val@x.ca', '2026-11', 'x').ok, false);
    assert.ok(RP.demander(dbx, 'val@x.ca', 'val@x.ca', '2026-11', '2026-11').ok);
    assert.strictEqual(RP.enAttente(dbx, 'val@x.ca').length, 1);
  }

  // V8.3 (Val, 25 déc. 2026) : cadeaux des kits Carbon Living
  {
    const CD = require('../src/cadeaux');
    const cleC = 'cle-de-test-cadeaux-carbon-living';
    const api = (corps, k = cleC) => fetch(base + '/api/carbon/cadeaux', { method: corps ? 'POST' : 'GET', headers: { ...(k ? { Authorization: 'Bearer ' + k } : {}), 'Content-Type': 'application/json' }, body: corps ? JSON.stringify(corps) : undefined });
    const lireA = (id) => db2.prepare('SELECT * FROM achats WHERE cle = ?').get('cadeau-carbon:' + id);
    delete process.env.CLE_CADEAUX;
    assert.strictEqual((await api({ id: '7', kit: 'Metatron', nom: 'X', courriel: 'x@y.z' }, '')).status, 403, 'sans clé dans Render : tout est refusé');
    assert.ok((await (await fetch(base + '/equipe/achats', { headers: { cookie } })).text()).includes('CLE_CADEAUX'), 'la page dit ce qui manque');
    process.env.CLE_CADEAUX = cleC;
    assert.strictEqual((await api(null, 'mauvaise')).status, 403); assert.strictEqual((await api(null, null)).status, 403);
    const max0 = (await (await fetch(base + '/equipe/nouveautes?depuis=1&achat=0', { headers: { cookie } })).json()).max_achat;
    const g = await (await api({ id: '7', kit: 'Metatron', nom: 'Rose Cadeau', courriel: 'Rose@Exemple.com' })).json();
    assert.ok(/^KDO-[2-9A-Z]{8}$/.test(g.code) && g.etat === 'a_reserver', 'code créé');
    const g2 = await (await api({ id: '7', kit: 'Metatron', nom: 'Rose Cadeau', courriel: 'rose2@exemple.com' })).json();
    assert.strictEqual(g2.code, g.code, 'la même demande redonne le même code');
    const ga = lireA('7');
    assert.deepStrictEqual([ga.courriel, ga.produit, ga.montant, ga.quantite, ga.echeance], ['rose2@exemple.com', 'ankhora-signature', 0, 1, CD.dansMois(L.today(), 12)]);
    assert.strictEqual(CD.dansMois('2027-02-28', 12), '2028-02-28'); assert.strictEqual(CD.dansMois('2028-02-29', 12), '2029-02-28');
    assert.strictEqual((await api({ id: '8', kit: 'Seed of Life', nom: 'S', courriel: 's@e.ca' })).status, 400, 'Seed of Life : aucun cadeau');
    assert.strictEqual((await (await api({ id: '9', kit: 'Ankh', nom: 'Lise', courriel: 'lise@e.ca' })).json()).etat, 'a_reserver');
    assert.strictEqual(lireA('9').produit, 'ankhora-exploration');
    // Ce que l'équipe voit : l'avis et la Base de données
    const avis = await (await fetch(base + '/equipe/nouveautes?depuis=1&achat=' + max0, { headers: { cookie } })).json();
    assert.ok(avis.achats.length === 2 && avis.achats.every((x) => x.cadeau && /nouvelle ambassadrice Carbon Living/.test(x.achat)), 'avis du cadeau');
    html = await (await fetch(base + '/equipe/achats?q=' + g.code, { headers: { cookie } })).text();
    assert.ok(html.includes('Signature offerte · cadeau du kit Metatron') && html.includes('Cadeau Carbon Living') && html.includes('Rose Cadeau') && /Cadeaux des kits Carbon Living : branché/.test(html), 'Base de données');
    // La cliente réserve avec son code et son courriel
    assert.ok((await (await fetch(base + '/reserver?commande=' + g.code)).text()).includes(`value="${g.code}"`), 'code déjà rempli dans la page');
    const depuisIp = { 'x-forwarded-for': '10.8.3.1' };
    assert.strictEqual((await post('/reserver', { commande: g.code, courriel: 'autre@e.ca' }, depuisIp)).status, 404, 'le code seul ne suffit pas');
    r = await post('/reserver', { commande: g.code.toLowerCase(), courriel: 'rose2@exemple.com' }, depuisIp);
    assert.strictEqual(r.status, 303);
    const tg = new URL(r.headers.get('location'), base).searchParams.get('t');
    html = await (await fetch(`${base}/reserver/date?t=${tg}&l=0`)).text();
    const dg = html.match(/name="date" value="(\d{4}-\d{2}-\d{2})"/)[1];
    r = await post('/reserver/confirmer', { t: tg, l: '0', date: dg, etat: 'Clarté mentale', repas_ok: '1', repas_diner_0: 'Poké saumon' });
    assert.strictEqual(r.status, 200); assert.ok((await r.text()).includes('C’est réservé'));
    const etatDe = async (id) => (await (await api()).json()).cadeaux.find((x) => x.id === id);
    assert.deepStrictEqual([(await etatDe('7')).etat, (await etatDe('7')).date], ['reserve', dg]);
    assert.ok((await (await fetch(`${base}/equipe?date=${dg}`, { headers: { cookie } })).text()).includes('cadeau du kit Metatron'), 'Journée');
    r = await post('/reserver', { commande: g.code, courriel: 'rose2@exemple.com' }, depuisIp);
    html = await (await fetch(base + r.headers.get('location'))).text();
    assert.ok(!html.includes('Choisir ma date'), 'le code sert une seule fois');
    // Kit remboursé : une date déjà réservée reste, avec une note ; un code pas encore utilisé s'éteint et ne se rallume pas
    let x = await (await api({ action: 'annuler', id: '7' })).json();
    assert.strictEqual(x.annule, false); assert.strictEqual(x.etat, 'reserve'); assert.ok(/remboursé/.test(lireA('7').note)); await api({ action: 'annuler', id: '7' }); assert.strictEqual(lireA('7').note.match(/remboursé/g).length, 1);
    x = await (await api({ action: 'annuler', id: '9' })).json();
    assert.strictEqual(x.annule, true); assert.strictEqual((await (await api({ id: '9', kit: 'Ankh', nom: 'Lise', courriel: 'lise@e.ca' })).json()).etat, 'annule');
    assert.strictEqual((await post('/reserver', { commande: x.code, courriel: 'lise@e.ca' }, depuisIp)).status, 404);
    // Venue, absente, annulée en prévenant
    const rg = db2.prepare('SELECT id FROM reservations WHERE ligne_id = ?').get(ga.ligne_id).id;
    db2.prepare('UPDATE reservations SET date = ? WHERE id = ?').run(L.addDays(L.today(), -1), rg); assert.strictEqual((await etatDe('7')).etat, 'venue');
    db2.prepare("UPDATE reservations SET statut = 'absent' WHERE id = ?").run(rg); assert.strictEqual((await etatDe('7')).etat, 'absente');
    db2.prepare("UPDATE reservations SET statut = 'annulee' WHERE id = ?").run(rg); assert.strictEqual((await etatDe('7')).etat, 'a_reserver', 'elle a prévenu : son code redevient bon');
    // Réservée par l'équipe avec le code, sans passer par la page
    db2.prepare("INSERT INTO reservations (date, produit, nom, commande, source) VALUES (?, 'ankhora-signature', 'Rose Cadeau', ?, 'equipe')").run(L.addDays(L.today(), 40), g.code); assert.strictEqual((await etatDe('7')).etat, 'reserve');
    // Un essai remplace l'essai d'avant et n'est jamais dans la liste
    const e1 = await (await api({ id: 'essai-1', kit: 'Metatron', nom: 'Essai', courriel: 'e@e.ca' })).json(); await api({ id: 'essai-2', kit: 'Metatron', nom: 'Essai', courriel: 'e@e.ca' });
    assert.ok(e1.code && lireA('essai-1').statut === 'annule' && lireA('essai-2').libelle.startsWith('ESSAI')); assert.ok(!(await etatDe('essai-2')));
    // Jamais une vente, jamais le courriel « Après l'achat »
    assert.strictEqual(db2.prepare("SELECT COUNT(*) n FROM ventes WHERE numero LIKE 'KDO%'").get().n, 0);
    assert.strictEqual(db2.prepare("SELECT COUNT(*) n FROM envois WHERE numero LIKE 'KDO%'").get().n, 0);
    delete process.env.CLE_CADEAUX;
  }

  srv.close();
  
  // 17 déc. 2026 : l'app Shopify n'a que « lire les commandes ». Aucune requête ne doit demander product{…} ni customer{…}.
  {
    const fsx = require('fs'), px = require('path');
    for (const f of ['shopify.js', 'achats.js', 'ventes.js', 'server.js']) {
      const src = fsx.readFileSync(px.join(__dirname, '..', 'src', f), 'utf8');
      assert.ok(!/product\s*\{/.test(src), f + ' : pas de product{…} dans les requêtes Shopify (read_products manquant)');
      assert.ok(!/customer\s*\{/.test(src), f + ' : pas de customer{…} dans les requêtes Shopify (read_customers manquant)');
    }
    const H = require('../src/shopify').handleDuTitre;
    // V7.2 : un champ refusé par Shopify (données clients protégées) ne bloque plus la synchro ; une réponse sans commandes, oui
    {
      const vrai = global.fetch; const sh = require('../src/shopify');
      let rep = { data: { orders: { nodes: [{ name: '#AK1001', email: null }] } }, errors: [{ message: 'Access denied for email field.' }] };
      global.fetch = async (u) => ({ ok: true, json: async () => (String(u).includes('oauth') ? { access_token: 't', expires_in: 3600 } : rep), text: async () => '' });
      try {
        sh.ankhora.etat.avertissement = null;
        const d = await sh.ankhora.gql('query{ orders(first:1){ nodes{ name email } } }');
        assert.strictEqual(d.orders.nodes[0].name, '#AK1001', 'commandes gardées malgré un champ refusé');
        assert.ok(/email/.test(sh.ankhora.etat.avertissement || ''), 'avertissement noté');
        rep = { data: { orders: null }, errors: [{ message: 'Access denied for orders field.' }] };
        await assert.rejects(() => sh.ankhora.gql('query{ orders(first:1){ nodes{ name } } }'), /orders/, 'sans commandes : erreur');
      } finally { global.fetch = vrai; sh.ankhora.etat.avertissement = null; }
    }
    assert.strictEqual(H('Parcours Immersion'), 'ankhora-immersion');
    assert.strictEqual(H('Parcours Exploration'), 'ankhora-exploration');
    assert.strictEqual(H('Parcours Découverte'), 'ankhora-decouverte');
    assert.strictEqual(H('Parcours Signature'), 'ankhora-signature');
    assert.strictEqual(H("Soin nocturne d'intégration · ajout à un parcours"), 'ankhora-nuit');
    assert.strictEqual(H('Soin nocturne d’intégration · ajout à un parcours'), 'ankhora-nuit');
    assert.strictEqual(H('Soin de bio-optimisation'), 'ankhora-soin');
    assert.strictEqual(H('Ankhora Momentum · Carte partageable'), 'ankhora-momentum');
    assert.strictEqual(H("Ankhora Living · L'abonnement annuel"), 'ankhora-living');
    assert.strictEqual(H('Coffret Signature · Offrir un état'), 'ankhora-coffret-signature');
    assert.strictEqual(H('Carte cadeau Ankhora'), null);
  }
console.log('Tous les tests passent.');
})().catch((e) => { console.error(e); process.exit(1); });
