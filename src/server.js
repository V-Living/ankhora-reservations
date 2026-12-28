// Ankhora Réservations : serveur web (Node 22, aucun module externe).
'use strict';
const fs = require('fs');
const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const { open, settings, setSetting } = require('./db');
const L = require('./logic');
const shopify = require('./shopify');
const R = require('./repas');
const S = require('./soins');
const A = require('./avis');
const AU = require('./acces');
const V = require('./ventes');
const C = require('./courriels');
const INV = require('./inventaire');
const AM = require('./ambassadeurs');
const AC = require('./achats');
const CL = require('./clients');
const E = require('./envois');
const RP = require('./rapport');
const X = require('./xlsx');
const ST = require('./stations');
const PR = require('./prospects');
const CD = require('./cadeaux');
const RS = require('./ressentis');
const ADDONS = { soin: 'ankhora-soin', nuit: 'ankhora-nuit' };
// Empreinte de la clé du rapport (la clé elle-même n'est que dans la formule IMPORTDATA du Google Sheet)
const CLE_RAPPORT_SHA256 = process.env.CLE_RAPPORT_SHA256 || '13cbd8309a3369b821a03621f32a9a7e396879feb52b4295b902f77b7527756a';
const { esc, page, photo, photoEtat } = require('./views');

const DB_FILE = process.env.DB_FILE || path.join(__dirname, '..', 'data', 'ankhora.db');
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const STAFF_PASSWORD = process.env.STAFF_PASSWORD || '';
const PHONE = '450 324-0369';

const ETATS_CLIENT = ['Clarté mentale', 'Recharge & Vitalité', 'Calme & Régulation', 'Ancrage & Équilibre', 'Optimisation & Performance'];
const PARCOURS_AVEC_ETAT = ['ankhora-decouverte', 'ankhora-exploration', 'ankhora-signature', 'ankhora-immersion', 'parcours-alta-vip'];

function createApp(db) {
  R.init(db);
  S.init(db);
  AU.init(db);
  V.init(db);
  RP.init(db);
  C.init(db);
  RS.init(db);
  // V9.1 (Val, 28 déc. 2026) : chaque réservation faite par l'équipe garde le prénom de la personne connectée
  if (!db.prepare("SELECT 1 FROM pragma_table_info('reservations') WHERE name = 'par'").get()) db.exec('ALTER TABLE reservations ADD COLUMN par TEXT');
  try { AC.corrigerPromos(db); } catch (e) { console.error('Promos :', e.message); } // V8.6
  A.utiliserDb(db);
  INV.init(db);
  ST.init(db);
  AM.init(db);
  PR.init(db);
  // Commandes retrouvées, gardées 30 minutes le temps de réserver
  const sessions = new Map();
  const tries = new Map();

  function newToken(data) {
    const t = crypto.randomBytes(18).toString('base64url');
    sessions.set(t, { data, exp: Date.now() + 30 * 60e3 });
    return t;
  }
  function getToken(t) {
    const s = t && sessions.get(t);
    if (!s || s.exp < Date.now()) { if (t) sessions.delete(t); return null; }
    return s.data;
  }

  function sign(v) { return v + '.' + crypto.createHmac('sha256', SECRET).update(v).digest('base64url'); }
  function unsign(s) {
    if (!s) return null;
    const i = s.lastIndexOf('.');
    const v = s.slice(0, i);
    const a = Buffer.from(sign(v)); const b = Buffer.from(s);
    return a.length === b.length && crypto.timingSafeEqual(a, b) ? v : null;
  }
  function cookies(req) {
    return Object.fromEntries((req.headers.cookie || '').split(';').map((c) => c.trim().split('=').map(decodeURIComponent)).filter((x) => x[0]));
  }
  // Qui est connecté : { id, nom, role }. id 0 = l'administratrice principale (mot de passe de Render).
  function qui(req) {
    const v = unsign(cookies(req).ak_equipe);
    if (!v) return null;
    const [uid, exp] = v.includes('|') ? v.split('|') : ['0', v];
    if (!(Number(exp) > Date.now())) return null;
    if (uid === '0') return { id: 0, nom: 'Valérie (administratrice)', role: 'admin', courriel: ADMIN_COURRIEL() };
    const u = AU.parId(db, Number(uid));
    return u && u.actif ? { id: u.id, nom: u.nom, role: u.role, courriel: String(u.courriel || '').toLowerCase() } : null;
  }
  function isStaff(req) { return Boolean(qui(req)); }
  function cookieSession(uid) {
    const v = sign(`${uid}|${Date.now() + 12 * 3600e3}`);
    return { 'Set-Cookie': `ak_equipe=${encodeURIComponent(v)}; Path=/equipe; HttpOnly; Secure; SameSite=Strict; Max-Age=43200` };
  }

  function send(res, status, html, headers = {}) {
    if (res._moi && typeof html === 'string') html = habiller(html, res._moi);
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin', ...headers });
    res.end(html);
  }
  function redirect(res, to, headers = {}) { res.writeHead(303, { Location: to, ...headers }); res.end(); }
  async function body(req, max = 1e5) {
    if (req._f) return req._f;
    let s = '';
    for await (const c of req) { s += c; if (s.length > max) throw new Error('trop long'); }
    return Object.fromEntries(new URLSearchParams(s));
  }

  // ---------- Base de données des achats ----------
  const synchro = { carbon: null, ankhora: null };
  let cadeauxVus = null; // V8.3 : dernier contact de la plateforme des ambassadrices
  const imports = new Map();

  const pillSource = (src) => `<span class="pill">${esc(AC.SOURCES[src] || src)}</span>`;
  function ligneAchat(r, retour) {
    const resv = r.reservations.map((x) => `<a href="/equipe?date=${x.date}">${esc(L.longDate(x.date))}</a>`).join('<br>');
    const lien = `/r?c=${encodeURIComponent(r.numero)}&a=${r.id}&s=${signatureLien(r.numero)}`;
    return `<tr>
      <td><b>${esc(r.numero)}</b><br>${pillSource(r.source)}${r.groupe ? `<br><span class="pill pill--e">${esc(r.groupe)}</span>` : ''}</td>
      <td><b>${esc(r.nom || '—')}</b><br><span class="muted">${esc(r.telephone || '')} ${esc(r.courriel || '')}</span></td>
      <td>${esc(r.libelle || r.produit_nom || '')}${r.etat ? `<br><span class="muted">${esc(r.etat)}</span>` : ''}${r.montant != null ? `<br><span class="muted">${r.montant.toFixed(2).replace('.', ',')} $${r.date_achat ? ' · ' + esc(r.date_achat) : ''}</span>` : r.date_achat ? `<br><span class="muted">${esc(r.date_achat)}</span>` : ''}</td>
      <td>${r.quantite - r.reste} / ${r.quantite}${r.utilise ? `<br><span class="muted">${r.utilise} déjà fait${r.utilise > 1 ? 's' : ''}</span>` : ''}${resv ? '<br>' + resv : ''}</td>
      <td>${r.etape === 'a_reserver' && r.reservations.length ? `<span class="st st--reserve">Réservé</span><br><span class="st st--a_reserver" style="margin-top:4px">${r.reste} à réserver</span>` : `<span class="st st--${r.etape}">${esc(AC.ETAPES[r.etape])}</span>`}${r.echeance ? `<br><span class="muted">jusqu’au ${esc(r.echeance)}</span>` : ''}${r.solde && r.solde.versements ? `<br><span class="${r.solde.versements.retard ? 'err' : 'muted'}">Versements ${r.solde.versements.recus} sur ${r.solde.versements.total}${r.solde.versements.retard ? ' · en retard : réservations en pause' : r.solde.versements.attendu ? ' · prochain vers le ' + esc(r.solde.versements.attendu) : ''}</span>` : ''}${r.rabais ? `<br><span class="muted">Rabais disponible : <b>${(r.rabais.reste).toFixed(2).replace('.', ',')} $</b> (${r.rabais.restant} journée${r.rabais.restant > 1 ? 's' : ''} sur ${r.rabais.total}${r.rabais.applique ? ', déjà appliqué ' + r.rabais.applique.toFixed(2).replace('.', ',') + ' $' : ''})</span>` : ''}${r.note ? `<br><span class="muted">${esc(r.note)}</span>` : ''}</td>
      <td>${r.etape === 'a_reserver' && r.produit !== 'carte-cadeau' ? `<a class="btn btn--line btn--sm" href="${lien}" target="_blank">Réserver</a>` : r.produit === 'carte-cadeau' && r.etape === 'a_reserver' ? '<span class="pill pill--e">Carte à utiliser à la caisse</span>' : ''}
        <details class="gerer"><summary>Gérer</summary><form method="post" action="/equipe/achats/modifier">
          <input type="hidden" name="id" value="${r.id}"><input type="hidden" name="retour" value="${esc(retour)}">
          <label>Statut<select name="statut">${Object.entries(AC.STATUTS).map(([k, v]) => `<option value="${k}"${k === r.statut ? ' selected' : ''}>${v}</option>`).join('')}</select></label>
          <label>Échéance<input type="date" name="echeance" value="${esc(r.echeance || '')}"></label>
          <label>Courriel<input type="email" name="courriel" value="${esc(r.courriel || '')}"></label>
          <label>Téléphone<input name="telephone" value="${esc(r.telephone || '')}"></label>
          <label>Note<input name="note" value="${esc(r.note || '')}"></label>
          <button class="btn btn--sm">Enregistrer</button></form></details></td></tr>`;
  }
  function tableAchats(rows, retour) {
    return `<div class="tscroll"><table><thead><tr><th>Commande</th><th>Client</th><th>Achat</th><th>Réservé</th><th>Statut</th><th></th></tr></thead><tbody>${rows.map((r) => ligneAchat(r, retour)).join('')}</tbody></table></div>`;
  }
  function pageAchats(q, etape, source, ok) {
    const { rows, compte, total } = AC.lister(db, { q, etape, source });
    const lienF = (e) => `/equipe/achats?${new URLSearchParams({ ...(q ? { q } : {}), ...(source ? { source } : {}), ...(e ? { etape: e } : {}) })}`;
    const sync = (k, label, cl) => cl.configured()
      ? `<li>${label} : ${etatSynchro(k)}</li>`
      : `<li>${label} : <span class="err">pas branché</span> <span class="muted">(variables vides dans Render : ${['SHOP', 'CLIENT_ID', 'CLIENT_SECRET'].filter((x) => !(process.env[`${cl.prefix}_${x}`] || '').trim()).map((x) => `${cl.prefix}_${x}`).join(', ')})</span></li>`;
    const retour = lienF(etape);
    return page('Base de données', `
      <p class="lbl">Base de données</p><h1>Tout ce qui a été acheté</h1>
      <p class="muted">L’ancien stock, la promo des fêtes sur Carbon Living et les commandes ankhora.care, au même endroit.</p>
      ${ok ? `<p class="ok">${esc(ok)}</p>` : ''}
      <div class="card"><p class="lbl">Synchronisation Shopify · toute seule aux 15 minutes</p><ul class="muted" style="margin:0">${sync('ankhora', 'ankhora.care', shopify.ankhora)}${sync('carbon', 'Carbon Living', shopify.carbon)}
          <li>Cadeaux des kits Carbon Living : ${!CD.branche() ? '<span class="err">pas branché</span> <span class="muted">(variable vide dans Render : CLE_CADEAUX)</span>' : cadeauxVus ? `branché (${esc(cadeauxVus)})` : 'en attente du premier contact avec la plateforme des ambassadrices'}</li></ul>
        <p class="muted" style="margin-top:8px">Les achats les plus récents sont en haut. Les achats sans date (ancien stock importé) viennent à la fin.</p></div>
      <form method="get" action="/equipe/achats" class="card" style="display:flex;gap:10px;flex-wrap:wrap">
        <input name="q" type="search" value="${esc(q)}" placeholder="Commande (CL, AK, IDO…), nom, courriel, téléphone, groupe" style="flex:1;min-width:220px">
        <select name="source"><option value="">Toutes les sources</option>${Object.entries(AC.SOURCES).map(([k, v]) => `<option value="${k}"${k === source ? ' selected' : ''}>${v}</option>`).join('')}</select>
        ${etape ? `<input type="hidden" name="etape" value="${esc(etape)}">` : ''}<button class="btn">Rechercher</button></form>
      <div class="filtres"><a href="${lienF('')}" class="${etape ? '' : 'on'}">Tous<b>${total}</b></a>${Object.entries(AC.ETAPES).map(([k, v]) => `<a href="${lienF(k)}" class="${etape === k ? 'on' : ''}">${v}<b>${compte[k]}</b></a>`).join('')}</div>
      ${rows.length ? tableAchats(rows.slice(0, 400), retour) + (rows.length > 400 ? `<p class="muted">${rows.length - 400} autres : précisez la recherche.</p>` : '') : '<p class="muted">Rien à afficher.</p>'}
      <div class="card res-sec"><p class="lbl">Alimenter la base</p>
        <p><a class="btn" href="/equipe/achats/importer">Importer un fichier Excel</a></p>
        <form method="post" action="/equipe/achats/synchro"><button class="btn btn--line">Synchroniser Shopify maintenant</button></form>
        <ul class="muted">${sync('carbon', 'Carbon Living', shopify.carbon)}${sync('ankhora', 'ankhora.care', shopify.ankhora)}</ul>
        <p class="muted">La synchronisation se fait aussi toute seule aux 15 minutes.</p></div>
      <div class="card"><p class="lbl">Règles d’échéance de l’ancien stock</p>
        <ul>${(settings(db).regles_echeance || []).map((r) => `<li><b>${esc(r.nom)}</b> : jusqu’au ${esc(L.longDate(r.date))} <span class="muted">(${r.mots.map(esc).join(', ')})</span></li>`).join('')}</ul>
        <p class="muted">Après l’échéance, la réservation en ligne est bloquée : le client doit appeler. Le montant payé devient un rabais sur un parcours à prix régulier, non cumulable avec une autre promotion. Les lignes sans règle n’ont pas de date.</p>
        <form method="post" action="/equipe/achats/regles"><button class="btn btn--line btn--sm">Appliquer aux achats sans échéance</button></form></div>`, { equipe: true });
  }
  // V7.2 : état de la synchro en mots simples (Base de données et Indicateurs)
  function etatSynchro(k) {
    const x = synchro[k];
    if (!x) return 'en attente de la première synchro';
    if (x.err) return `<span class="err">erreur — ${esc(x.err)}</span>`;
    return `à jour (${esc(x.quand)}, ${x.n} lignes lues)${x.avert ? ` <span class="err">· un renseignement refusé par Shopify, les commandes entrent quand même : ${esc(x.avert)}</span>` : ''}`;
  }
  async function synchroniser() {
    const quand = new Date().toLocaleString('fr-CA', { timeZone: L.TZ, dateStyle: 'short', timeStyle: 'short' });
    for (const [k, cl] of [['carbon', shopify.carbon], ['ankhora', shopify.ankhora]]) {
      if (!cl.configured()) continue;
      cl.etat.avertissement = null;
      try { synchro[k] = { quand, n: await AC.synchroniser(db, cl, k, process.env.SYNCHRO_DEPUIS || '2026-11-01'), avert: cl.etat.avertissement ? cl.etat.avertissement.slice(0, 160) : null }; }
      catch (e) { console.error('synchro', k, e.message); synchro[k] = { quand, err: e.message.slice(0, 160) }; }
    }
    // V6.6 : courriel « Après l'achat » (onglet Courriels) à chaque nouvelle commande ankhora.care
    if (synchro.ankhora && !synchro.ankhora.err) {
      try { const r = await E.apresAchat(db, C, A.envoyerClient); if (r.envoyes) synchro.ankhora.courriels = r.envoyes; } catch (e) { console.error('Après l’achat :', e.message); }
    }
    // V9.1 : sondage du 3e jour (désactivé tant que Val ne l'a pas activé dans l'onglet Courriels)
    try { const n = await envoyerSondages(); if (n) synchro.sondages = { quand, n }; } catch (e) { console.error('Sondage ressenti :', e.message); }
    // Ventes d'Ankhora (site et caisse) pour les indicateurs : le mois en cours et le précédent
    if (shopify.ankhora.configured()) {
      const debut = L.addDays(L.today(), -70).slice(0, 7) + '-01';
      shopify.ankhora.etat.avertissement = null;
      try { synchro.ventes = { quand, n: await V.synchroniser(db, shopify.ankhora.gql, debut, L.TZ), avert: shopify.ankhora.etat.avertissement ? shopify.ankhora.etat.avertissement.slice(0, 160) : null }; }
      catch (e) { console.error('ventes', e.message); synchro.ventes = { quand, err: e.message.slice(0, 160) }; }
    }
  }
  function pageImport(tok, err) {
    const im = tok && imports.get(tok);
    if (!im) {
      return page('Importer', `<p class="lbl">Base de données</p><h1>Importer un fichier Excel</h1>
        ${err ? `<p class="err">${esc(err)}</p>` : ''}
        <form method="post" action="/equipe/achats/importer" class="card" id="fimp">
          <p>Choisissez le fichier (.xlsx ou .csv). La première ligne doit contenir les titres des colonnes. Rien n’est enregistré avant votre confirmation.</p>
          <input type="file" id="fichier" accept=".xlsx,.csv" required><input type="hidden" name="nom"><input type="hidden" name="donnees">
          <button class="btn">Voir l’aperçu</button></form>
        <script>document.getElementById('fimp').addEventListener('submit',function(e){e.preventDefault();var f=document.getElementById('fichier').files[0];if(!f)return;var r=new FileReader();r.onload=function(){var b=new Uint8Array(r.result),s='';for(var i=0;i<b.length;i+=8192)s+=String.fromCharCode.apply(null,b.subarray(i,i+8192));var fm=e.target;fm.nom.value=f.name;fm.donnees.value=btoa(s);fm.submit();};r.readAsArrayBuffer(f);});</script>`, { equipe: true });
    }
    const { achats, erreurs } = AC.preparer(db, im.rows, im.map, { echeance: im.echeance, creer: false, regles: settings(db).regles_echeance });
    const opts = (k) => `<option value="">— aucune —</option>` + im.entetes.map((h, i) => `<option value="${i}"${String(im.map[k]) === String(i) ? ' selected' : ''}>${esc(h || 'Colonne ' + (i + 1))}</option>`).join('');
    const deja = new Set(db.prepare('SELECT cle FROM achats').all().map((x) => x.cle));
    const nouveaux = achats.filter((a) => !deja.has(a.cle)).length;
    const prod = {}; for (const a of achats) { const k = a.libelle; prod[k] = prod[k] || { n: 0, e: a.echeance }; prod[k].n++; }
    return page('Importer', `<p class="lbl">Base de données · ${esc(im.nom)}</p><h1>Aperçu de l’import</h1>
      ${err ? `<p class="err">${esc(err)}</p>` : ''}
      <form method="post" action="/equipe/achats/importer/confirmer" class="card"><input type="hidden" name="t" value="${tok}">
        <p class="lbl">Quelle colonne correspond à quoi</p>
        <div class="map">${AC.CHAMPS.map(([k, label]) => `<label>${label}<select name="m_${k}">${opts(k)}</select></label>`).join('')}
          <label>Échéance si aucune règle ne s’applique<input type="date" name="echeance" value="${esc(im.echeance || '')}"></label></div>
        <p><button class="btn btn--line" formaction="/equipe/achats/importer/apercu">Mettre à jour l’aperçu</button></p>
        <p><b>${achats.length}</b> lignes d’achat (${nouveaux} nouvelles, ${achats.length - nouveaux} déjà dans la base, mises à jour)${erreurs.length ? `, <b>${erreurs.length}</b> ignorées` : ''}.</p>
        ${erreurs.length ? `<details><summary>Lignes ignorées</summary><ul class="muted">${erreurs.slice(0, 50).map((x) => `<li>${esc(x)}</li>`).join('')}</ul></details>` : ''}
        <p class="lbl">Ce qui a été acheté et son échéance</p><ul class="muted">${Object.entries(prod).sort((a, b) => b[1].n - a[1].n).map(([k, v]) => `<li>${esc(k)} : ${v.n} · ${v.e ? 'jusqu’au ' + esc(v.e) : '<b>pas de date</b>'}</li>`).join('')}</ul>
        <div class="tscroll"><table><thead><tr><th>Commande</th><th>Client</th><th>Achat</th><th>Qté</th><th>Payé</th><th>Date</th><th>Échéance</th></tr></thead><tbody>
        ${achats.slice(0, 25).map((a) => `<tr><td>${esc(a.numero)}${a.groupe ? `<br><span class="pill pill--e">${esc(a.groupe)}</span>` : ''}</td><td>${esc(a.nom)}<br><span class="muted">${esc(a.telephone)} ${esc(a.courriel)}</span></td><td>${esc(a.libelle)}${a.etat ? `<br><span class="muted">${esc(a.etat)}</span>` : ''}</td><td>${esc(a.quantite)}${Number(a.utilise) ? ` (${esc(a.utilise)} fait)` : ''}</td><td>${esc(a.montant)}</td><td>${esc(a.date_achat || '')}</td><td>${esc(a.echeance || '—')}</td></tr>`).join('')}
        </tbody></table></div>${achats.length > 25 ? `<p class="muted">… et ${achats.length - 25} autres.</p>` : ''}
        <p><button class="btn">Importer ${achats.length} achats</button> <a class="btn btn--line" href="/equipe/achats/importer">Choisir un autre fichier</a></p>
      </form>`, { equipe: true });
  }


  // ---------- Prospects (listes Meta et GoHighLevel) ----------
  const importsP = new Map();
  const pillP = (src) => `<span class="pill">${esc(PR.SOURCES[src] || src)}</span>`;
  function pageProspects(q, etape, ok, suivi, question, reponse, rep) {
    const { rows, etapes, aSuivre, total, questions, groupes } = PR.lister(db, { q, etape, suivi, question, reponse });
    const lienR = (v) => `/equipe/prospects?${new URLSearchParams({ ...(q ? { q } : {}), ...(etape ? { etape } : {}), question, ...(v ? { reponse: v } : {}) })}`;
    const lienE = (e) => `/equipe/prospects?${new URLSearchParams({ ...(q ? { q } : {}), ...(e ? { etape: e } : {}), ...(question ? { question } : {}) })}`;
    const qs = Object.keys(questions);
    // V5.2 : sous chaque prospect, une bande pleine largeur avec toutes ses notes au complet (c'est là que sont ses vraies réponses);
    // les réponses au questionnaire Meta s'affichent seulement sur demande
    const voirRep = rep === '1';
    const lienRep = (v) => `/equipe/prospects?${new URLSearchParams({ ...(q ? { q } : {}), ...(etape ? { etape } : {}), ...(suivi ? { suivi: '1' } : {}), ...(question ? { question } : {}), ...(reponse ? { reponse } : {}), ...(v ? { rep: v } : {}) })}`;
    const ncol = groupes ? 6 : 5;
    const ligneNotes = (r) => {
      const ks = Object.keys(r.rep);
      const notes = r.notes.length ? r.notes.map((h) => `<div class="note"><div class="q">${esc(PR.TYPES[h.type] || 'Note')}${h.date ? ' · ' + esc(String(h.date).slice(0, 10)) : ''}${h.auteur ? ' · ' + esc(h.auteur) : ''}</div><div class="a">${esc(h.texte)}</div></div>`).join('') : '<p class="muted" style="margin:0">Aucune note pour l’instant.</p>';
      const reps = voirRep && ks.length ? `<div class="repgrid">${ks.map((k) => `<div class="repq"><div class="q">${esc(k)}</div><div class="a">${esc(r.rep[k]) || '—'}</div></div>`).join('')}</div>` : '';
      return `<tr class="reprow"><td colspan="${ncol}">${notes}${reps}</td></tr>`;
    };
    const auj = L.today();
    return page('Prospects', `<p class="lbl">Ventes</p><h1>Prospects</h1>
      ${ok ? `<p class="ok">${esc(ok)}</p>` : ''}
      <p class="muted">Les personnes inscrites par les pubs Meta et suivies par les setters et les closers. ${total} au total.</p>
      <form method="get" class="card" style="display:flex;gap:12px;align-items:flex-end;flex-wrap:wrap"><div style="flex:1;min-width:220px"><label>Chercher</label><input name="q" value="${esc(q)}" placeholder="Nom, téléphone, courriel, ou un mot dans les notes"></div>${etape ? `<input type="hidden" name="etape" value="${esc(etape)}">` : ''}<button class="btn btn--line">Chercher</button> <a class="btn btn--line" href="/equipe/prospects/importer">Importer un fichier</a></form>
      <style>.eq tbody tr.reprow>td,.eq tbody tr.reprow:hover>td{background:#F6F1EA;color:#1A1714;border-top:0;padding:6px 16px 20px}.reprow .note{background:#fff;border:1px solid #E4DACB;border-radius:10px;padding:12px 14px;margin:0 0 8px}.reprow .q{font-size:12px;color:#5E554E;line-height:1.4}.reprow .a{margin-top:4px;font-size:15px;line-height:1.55;color:#1A1714;white-space:pre-wrap;word-break:break-word}.eq .reprow .muted{color:#5E554E}.repgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:8px 16px;margin-top:4px}.repq{border:1px dashed #C9BBA8;border-radius:10px;padding:8px 12px;background:#fff}.repq .a{font-size:14px;font-weight:600;color:#1A1714}</style>
      ${qs.length ? `<form method="get" class="card" style="display:flex;gap:12px;align-items:flex-end;flex-wrap:wrap">${q ? `<input type="hidden" name="q" value="${esc(q)}">` : ''}${etape ? `<input type="hidden" name="etape" value="${esc(etape)}">` : ''}<div style="flex:1;min-width:260px"><label>Regrouper selon la réponse à</label><select name="question" onchange="this.form.submit()"><option value="">— aucune question —</option>${qs.map((k) => `<option value="${esc(k)}"${k === question ? ' selected' : ''}>${esc(k)} (${questions[k]})</option>`).join('')}</select></div><noscript><button class="btn btn--line">Regrouper</button></noscript></form>` : ''}
      ${groupes ? `<p><span class="muted">Réponses à « ${esc(question)} » :</span> <a class="pill ${reponse ? '' : 'pill--e'}" href="${lienR('')}">Toutes</a> ${Object.entries(groupes).sort((a, b) => b[1] - a[1]).map(([v, n]) => `<a class="pill ${v === reponse ? 'pill--e' : ''}" href="${lienR(v)}">${esc(v)} (${n})</a>`).join(' ')}</p>` : ''}
      ${qs.length ? `<p><a class="pill" href="${lienRep(voirRep ? '' : '1')}">${voirRep ? 'Masquer les réponses au questionnaire' : 'Afficher aussi les réponses au questionnaire'}</a></p>` : ''}
      <p><a class="pill ${suivi ? 'pill--e' : ''}" href="/equipe/prospects?suivi=1"><b>Suivis à faire (${aSuivre})</b></a> <a class="pill ${etape || suivi ? '' : 'pill--e'}" href="${lienE('')}">Toutes (${total})</a> ${Object.entries(etapes).map(([e, n]) => `<a class="pill ${e === etape ? 'pill--e' : ''}" href="${lienE(e)}">${esc(e)} (${n})</a>`).join(' ')}</p>
      ${rows.length ? `<div class="tscroll"><table><thead><tr><th>Personne</th>${groupes ? `<th>${esc(question)}</th>` : ''}<th>Étape</th><th>Prochaine étape</th><th>Source</th><th>Entrée</th></tr></thead><tbody>
        ${rows.map((r) => `<tr><td><a href="/equipe/prospects/fiche?id=${r.id}"><b>${esc([r.prenom, r.nom].filter(Boolean).join(' ') || '—')}</b></a><br><span class="muted">${esc(r.telephone || '')} ${esc(r.courriel || '')}</span></td>
          ${groupes ? `<td><b>${esc(r.rep[question] || '—')}</b></td>` : ''}
          <td>${esc(r.etape || '—')}${r.assigne ? `<br><span class="muted">${esc(r.assigne)}</span>` : ''}</td>
          <td>${esc(r.prochaine_etape || '—')}${r.suivi ? `<br><span class="pill ${r.suivi_date && r.suivi_date <= auj ? 'pill--e' : ''}">Suivi ${r.suivi_date ? esc(r.suivi_date) : 'à faire'}</span>` : ''}${r.achat ? `<br><span class="muted">Achat : ${esc(r.achat)}</span>` : ''}</td>
          <td>${pillP(r.source)}${r.campagne ? `<br><span class="muted">${esc(r.campagne)}</span>` : ''}</td>
          <td>${esc(r.date_source || r.cree_le.slice(0, 10))}</td>
          </tr>${ligneNotes(r)}`).join('')}
      </tbody></table></div>` : '<p class="muted">Aucun prospect pour l’instant. Importez la liste de GoHighLevel ou d’une pub Meta.</p>'}`, { equipe: true });
  }
  // V6.2 (Valérie, 14 déc. 2026) : la personne assignée se choisit dans un menu, avec « Autre » pour écrire un autre nom
  // V9.1 (Val, 28 déc. 2026) : les prénoms viennent des accès de l'équipe ; une nouvelle personne (ex. Karine) paraît dès qu'elle a son accès
  const prenomDe = (u) => String((u && u.nom) || '').trim().split(/[\s(]+/)[0] || 'l’équipe';
  const assignes = () => [...new Set(['Mélanie', 'Valérie', 'Juliette', ...AU.liste(db).filter((u) => u.actif).map((u) => prenomDe(u))].filter((n) => n && n !== 'l’équipe'))];
  function choixAssigne(actuel) {
    const ASSIGNES = assignes();
    const v = String(actuel || '').trim();
    const ancien = v && !ASSIGNES.includes(v);
    return `<select name="assigne_choix" id="assigne_choix" onchange="var o=document.getElementById('assigne_autre_b');o.style.display=this.value==='__autre'?'':'none';if(this.value==='__autre')document.getElementById('assigne_autre').focus()">
      <option value="">— Personne —</option>${ASSIGNES.map((n) => `<option value="${esc(n)}"${n === v ? ' selected' : ''}>${esc(n)}</option>`).join('')}${ancien ? `<option value="${esc(v)}" selected>${esc(v)}</option>` : ''}<option value="__autre">Autre…</option></select>
      <div id="assigne_autre_b" style="display:none;margin-top:8px"><input name="assigne_autre" id="assigne_autre" maxlength="60" placeholder="Écrire le nom"></div>`;
  }
  function pageFicheProspect(id, ok) {
    const p = PR.fiche(db, id);
    if (!p) return page('Prospect', '<h1>Prospect introuvable</h1><p><a href="/equipe/prospects">← Prospects</a></p>', { equipe: true });
    const champ = (l, v) => (v ? `<div><dt>${l}</dt><dd>${esc(v)}</dd></div>` : '');
    return page('Prospect', `<p><a href="/equipe/prospects">← Prospects</a></p><p class="lbl">Prospect · ${esc(PR.SOURCES[p.source] || p.source)}</p><h1>${esc([p.prenom, p.nom].filter(Boolean).join(' ') || 'Sans nom')}</h1>
      ${ok ? `<p class="ok">${esc(ok)}</p>` : ''}
      <div class="card"><dl class="dl">${champ('Téléphone', p.telephone)}${champ('Courriel', p.courriel)}${champ('Étape', p.etape)}${champ('Statut', p.statut)}${champ('Assigné à', p.assigne)}${champ('Entrée le', p.date_source)}${champ('Dernière activité', p.derniere_activite)}${champ('Campagne', p.campagne)}${champ('Publicité', p.publicite)}${champ('Formulaire', p.formulaire)}${champ('Plateforme', p.plateforme)}${champ('Étiquettes', p.tags)}</dl></div>
      <h2>Suivi</h2>
      <form method="post" action="/equipe/prospects/suivi" class="card"><input type="hidden" name="id" value="${p.id}">
        <div class="row2"><div><label>Étape</label><input name="etape" value="${esc(p.etape || '')}" placeholder="Ex. : En contact"></div><div><label>Assigné à</label>${choixAssigne(p.assigne)}</div></div>
        <label>Note du setter</label><textarea name="note_setter" rows="3">${esc(p.note_setter || '')}</textarea>
        <label>Note du closer</label><textarea name="note_closer" rows="3">${esc(p.note_closer || '')}</textarea>
        <label>Ce qu’elle a acheté</label><input name="achat" value="${esc(p.achat || '')}" placeholder="Ex. : Signature, Quatre saisons, rien encore">
        <label>Prochaine étape</label><input name="prochaine_etape" value="${esc(p.prochaine_etape || '')}" placeholder="Ex. : la rappeler après les fêtes">
        <div class="row2"><div><label><input type="checkbox" name="suivi" value="1" ${p.suivi ? 'checked' : ''}>Suivi à faire</label></div><div><label>Date du suivi</label><input type="date" name="suivi_date" value="${esc(p.suivi_date || '')}"></div></div>
        <button class="btn">Enregistrer le suivi</button></form>
      ${Object.keys(p.reponses).length ? `<h2>Réponses au formulaire</h2><div class="card"><dl class="dl">${Object.entries(p.reponses).map(([k, v]) => champ(k, v)).join('')}</dl></div>` : ''}
      <h2>Historique</h2>
      ${p.historique.length ? `<ul class="card">${p.historique.map((h) => `<li><b>${esc(PR.TYPES[h.type] || h.type)}</b> <span class="muted">${esc(h.date || h.cree_le.slice(0, 10))}${h.auteur ? ' · ' + esc(h.auteur) : ''}</span><br>${esc(h.texte).replace(/\n/g, '<br>')}</li>`).join('')}</ul>` : '<p class="muted">Aucune note pour l’instant.</p>'}
      <form method="post" action="/equipe/prospects/note" class="card"><input type="hidden" name="id" value="${p.id}">
        <label>Ajouter</label><select name="type">${Object.entries(PR.TYPES).filter(([k]) => k !== 'formulaire').map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select>
        <textarea name="texte" rows="3" required placeholder="Ce que la personne a répondu, la suite prévue…"></textarea><button class="btn">Ajouter à l’historique</button></form>
`, { equipe: true });
  }
  function pageImportProspects(tok, err) {
    const im = tok && importsP.get(tok);
    if (!im) {
      return page('Importer des prospects', `<p class="lbl">Prospects</p><h1>Importer une liste</h1>
        ${err ? `<p class="err">${esc(err)}</p>` : ''}
        <form method="post" action="/equipe/prospects/importer" class="card" id="fimp">
          <p>Un export de GoHighLevel (contacts ou opportunités) ou d’une pub Meta (.csv ou .xlsx). La première ligne doit contenir les titres des colonnes. Rien n’est enregistré avant votre confirmation, et un import ne crée jamais de doublon.</p>
          <label>D’où vient la liste</label><select name="source"><option value="ghl">GoHighLevel</option><option value="meta">Pub Meta</option></select>
          <input type="file" id="fichier" accept=".xlsx,.csv" required><input type="hidden" name="nom"><input type="hidden" name="donnees">
          <button class="btn">Voir l’aperçu</button></form>
        <script>document.getElementById('fimp').addEventListener('submit',function(e){e.preventDefault();var f=document.getElementById('fichier').files[0];if(!f)return;var r=new FileReader();r.onload=function(){var b=new Uint8Array(r.result),s='';for(var i=0;i<b.length;i+=8192)s+=String.fromCharCode.apply(null,b.subarray(i,i+8192));var fm=e.target;fm.nom.value=f.name;fm.donnees.value=btoa(s);fm.submit();};r.readAsArrayBuffer(f);});</script>`, { equipe: true });
    }
    const { prospects, erreurs } = PR.preparer(im.rows, im.entetes, im.map, { source: im.source });
    const ap = PR.apercu(db, prospects);
    const opts = (k) => `<option value="">— aucune —</option>` + im.entetes.map((h, i) => `<option value="${i}"${String(im.map[k]) === String(i) ? ' selected' : ''}>${esc(h || 'Colonne ' + (i + 1))}</option>`).join('');
    const libres = im.entetes.filter((h, i) => !Object.values(im.map).map(Number).includes(i) && !/^(ad|adset|campaign|form)_id$|^adset_name$|^is_organic$|^lead_status$/.test(h));
    return page('Importer des prospects', `<p class="lbl">Prospects · ${esc(im.nom)}</p><h1>Aperçu de l’import</h1>
      ${err ? `<p class="err">${esc(err)}</p>` : ''}
      <form method="post" action="/equipe/prospects/importer/confirmer" class="card"><input type="hidden" name="t" value="${tok}">
        <p class="lbl">Quelle colonne correspond à quoi</p>
        <div class="map">${PR.CHAMPS.map(([k, label]) => `<label>${label}<select name="m_${k}">${opts(k)}</select></label>`).join('')}</div>
        <p><button class="btn btn--line" formaction="/equipe/prospects/importer/apercu">Mettre à jour l’aperçu</button></p>
        <p><b>${prospects.length}</b> personnes : <b>${ap.nouveaux}</b> nouvelles fiches, <b>${ap.maj}</b> fiches déjà là, complétées${ap.doublons ? `, ${ap.doublons} en double dans le fichier` : ''}${erreurs.length ? `, <b>${erreurs.length}</b> lignes ignorées` : ''}. ${ap.notes} notes ajoutées à l’historique.</p>
        ${libres.length ? `<p class="muted">Gardées comme réponses au formulaire : ${libres.map(esc).join(' · ')}</p>` : ''}
        ${erreurs.length ? `<details><summary>Lignes ignorées</summary><ul class="muted">${erreurs.slice(0, 50).map((x) => `<li>${esc(x)}</li>`).join('')}</ul></details>` : ''}
        <div class="tscroll"><table><thead><tr><th>Personne</th><th>Étape</th><th>Campagne</th><th>Entrée</th><th>Notes</th></tr></thead><tbody>
        ${prospects.slice(0, 25).map((x) => `<tr><td>${esc([x.prenom, x.nom].filter(Boolean).join(' '))}<br><span class="muted">${esc(x.telephone)} ${esc(x.courriel)}</span></td><td>${esc(x.etape || '—')}</td><td>${esc(x.campagne || '')}</td><td>${esc(x.date_source || '')}</td><td>${x.histo.length}</td></tr>`).join('')}
        </tbody></table></div>${prospects.length > 25 ? `<p class="muted">… et ${prospects.length - 25} autres.</p>` : ''}
        <p><button class="btn">Importer ${prospects.length} prospects</button> <a class="btn btn--line" href="/equipe/prospects/importer">Choisir un autre fichier</a></p>
      </form>`, { equipe: true });
  }

  // ---------- Pages client ----------

  function formCommande(err, v = {}) {
    return page('Réserver ma journée', `
      ${err ? `<p class="err">${esc(err)}</p>` : ''}
      <form method="post" action="/reserver" class="card">
        <p class="lbl">Votre commande</p><h3>Retrouvons votre parcours</h3>
        <p class="muted">Entrez le numéro de votre commande (il commence par AK ou CL) ou votre code cadeau (il commence par KDO), et le courriel ou le téléphone donné lors de l’achat. Vous les trouverez dans votre courriel de confirmation.</p>
        <label for="c">Numéro de commande ou code cadeau</label><input id="c" name="commande" placeholder="AK1001" value="${esc(v.commande)}" required autocomplete="off">
        <label for="m">Courriel ou téléphone</label><input id="m" name="courriel" type="text" value="${esc(v.courriel)}" required autocomplete="email">
        <button class="btn">Voir mon parcours</button>
      </form>
      <p class="muted">Vous préférez parler à quelqu’un ? Appelez-nous au <a href="tel:+14503240369">${PHONE}</a>.</p>`,
    { hero: { img: photo('pyramide'), eyebrow: 'Réserver ma journée', title: 'Votre journée vous attend', sub: 'Choisissez le moment où vous viendrez vous déposer à Ankhora.' }, etape: 1 });
  }

  // Lignes de la commande à réserver. Les ajouts (soins, nuit) se rattachent au parcours de la même commande.
  function lignesReservables(cmd) {
    const soins = [];
    let nuit = null;
    for (const l of cmd.lignes) {
      if (l.handle === ADDONS.soin) { const v = S.depuisVariante(l.variante); if (v) for (let k = 0; k < l.quantite; k++) soins.push(v); }
      if (l.handle === ADDONS.nuit) nuit = l.variante && l.variante !== 'Default Title' ? l.variante : 'Le premier libre';
    }
    const parcours = cmd.lignes.map((l, i) => ({ l, i, p: l.handle && L.produit(db, l.handle) }))
      .filter((x) => x.p && x.l.handle !== ADDONS.soin && x.l.handle !== ADDONS.nuit);
    const lignes = parcours.length ? parcours
      : cmd.lignes.map((l, i) => ({ l, i, p: l.handle === ADDONS.soin ? L.produit(db, ADDONS.soin) : null })).filter((x) => x.p);
    return lignes.map(({ l, i, p }, n) => {
      const resv = db.prepare(`SELECT date, personnes FROM reservations WHERE ligne_id = ? AND statut IN ('confirmee', 'absent') ORDER BY date`).all(l.id);
      const faites = resv.map((r) => r.date);
      const places = resv.reduce((t, r) => t + Math.max(1, Number(r.personnes) || 1), 0);
      const faitesTxt = resv.map((r) => (r.personnes > 1 ? `${L.longDate(r.date)} · ${r.personnes} personnes` : L.longDate(r.date)));
      const parts = l.variante === 'Default Title' ? [] : l.variante.split(' / ');
      const seul = l.handle === ADDONS.soin;
      // V8.6 : promos du Boxing Day. 4 saisons : 4 journées pour une seule personne, chacune avec son soin nocturne offert.
      const promo = shopify.promoDuTitre(l.titre, l.variante);
      if (promo && promo.fois > 1) l.perso = true;
      if (promo && !l.echeance) l.echeance = promo.echeance;
      const nuitPromo = Boolean(promo && promo.nuit && !p.nuit);
      const ajoutNuit = (n === 0 && nuit && !p.nuit) || nuitPromo;
      const espace = p.nuit ? parts[1] || null : ajoutNuit && !nuitPromo && nuit !== 'Le premier libre' ? nuit : null;
      return {
        i, l, p, etat: seul ? null : ETATS_CLIENT.includes(parts[0]) ? parts[0] : null, aChoisir: !seul && !promo && PARCOURS_AVEC_ETAT.includes(p.handle) && !ETATS_CLIENT.includes(parts[0]), promo, espace, nuit: Boolean(ajoutNuit), faites, faitesTxt, reste: Math.max(0, l.quantite - places),
        soins: seul ? [S.depuisVariante(l.variante)].filter(Boolean) : n === 0 ? soins : [],
      };
    });
  }

  function momentsInclus(x) {
    return (settings(db).repas_inclus || {})[x.p.handle] || [];
  }

  // Anciens forfaits : dans les Essentiel, Sensoriel, Détox, Mouvement C'est assez… le repas est en sus ; dans les autres, il est inclus
  const REPAS_EN_SUS = /essentiel|sensoriel|detox|mouvement|c.?est assez|alta|vip|dodo|nuit|vitalit|recharge|50/;
  const plat = (v) => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  function repasPour(x) {
    const nuit = Boolean(x.p.nuit || x.nuit);
    if (String(x.p.handle).startsWith('ancien-')) {
      if (REPAS_EN_SUS.test(plat(`${x.l.titre} ${x.p.nom}`))) return { inclus: [], sus: ['diner', 'souper'], nuit };
      return { inclus: nuit ? ['diner', 'souper', 'dejeuner'] : ['diner'], sus: [] };
    }
    return { inclus: momentsInclus(x), sus: [] };
  }
  const nomMoment = (m) => (R.MOMENTS.find((y) => y.k === m) || { nom: m }).nom;
  // V8.5 (Val, 25 déc. 2026) : le petit-déjeuner est inclus dans l'Immersion seulement ; avec un soin nocturne seul ou ajouté, il est en sus, 17 $
  const prixRepas = () => ({ dejeuner: 17, ...(settings(db).prix_repas_sus || { diner: 25, souper: 30 }) });
  const SOINS_OFFRE = [
    { type: 'Crânio-sensoriel', texte: 'Pour la tête pleine. On dépose le système nerveux par le haut du corps.', prix: { 45: 140, 90: 245 } },
    { type: 'Neurosensoriel Régulation', texte: 'Pour le corps tendu. Le soin pour se déposer en douceur.', prix: { 45: 125, 90: 210 } },
    { type: 'Neurosensoriel Performance', texte: 'Pour les profils exigeants qui ont du mal à lâcher prise.', prix: { 45: 125, 90: 210 } },
  ];
  const NUITS_PRIX = { 'La Connectée': 215, 'L’Expansive': 195, 'La Vibrante': 265 };
  const argent = (n) => `${n}\u00a0$`;

  /** Ce que le client a ajouté (à régler sur place) ; null si un choix n'est pas valable */
  function extrasDepuis(x, f, date) {
    const menu = R.menu(db); const rp = repasPour(x); const pr = prixRepas();
    const out = { repas: [], soin: null, nuit: null, lignes: [], total: 0 };
    const restePourLaNuit = Boolean(x.p.nuit || x.nuit || (f.nuit_ajout && NUITS_PRIX[f.nuit_ajout]));
    const np = nbPers(x, f.personnes);
    for (const m of rp.sus) for (let k = 0; k < np; k++) {
      const c = f[k ? `sus_${m}_${k}` : `sus_${m}`];
      if (!c || (m === 'souper' && !restePourLaNuit)) continue;
      if (!(menu[m] || []).includes(c)) return null;
      out.repas.push({ moment: m, choix: c }); out.lignes.push(`${nomMoment(m)} (${c}) ${argent(pr[m])}`); out.total += pr[m];
    }
    if (restePourLaNuit && !rp.inclus.includes('dejeuner')) for (let k = 0; k < np; k++) {
      if (f[k ? `sus_dejeuner_${k}` : 'sus_dejeuner'] !== 'oui') continue;
      out.repas.push({ moment: 'dejeuner', choix: 'Petit-déjeuner' }); out.lignes.push(`Petit-déjeuner du lendemain ${argent(pr.dejeuner)}`); out.total += pr.dejeuner;
    }
    out.soins = [];
    for (const v of [f.soin, f.soin2]) {
      if (!v) continue;
      const [type, duree] = String(v).split('|');
      const so = SOINS_OFFRE.find((y) => y.type === type);
      if (!so || !so.prix[duree]) return null;
      out.soins.push({ type, duree: Number(duree), prix: so.prix[duree] }); out.lignes.push(`Soin ${type} ${duree} min ${argent(so.prix[duree])}`); out.total += so.prix[duree];
    }
    if (f.nuit_ajout && !x.p.nuit && !x.nuit) {
      if (!NUITS_PRIX[f.nuit_ajout]) return null;
      out.nuit = f.nuit_ajout; out.lignes.push(`Soin nocturne ${f.nuit_ajout} ${argent(NUITS_PRIX[f.nuit_ajout])}`); out.total += NUITS_PRIX[f.nuit_ajout];
    }
    return out;
  }

  function pageCommande(t, cmd, msg, confirme, recap) {
    const lignes = lignesReservables(cmd);
    const items = lignes.map((x) => `
      <div class="card cl-item"><div class="cl-item__img" style="background-image:url('${photoEtat(x.etat, x.p.nuit || x.nuit ? 'terrasse' : 'bienetre')}')"></div><div>
        <p class="lbl">${esc(x.p.nom)}</p><h3>${esc(x.l.titre)}</h3>
        <ul class="cl-tags">
          ${x.etat ? `<li>${esc(x.etat)}</li>` : ''}
          ${x.p.nuit && x.espace ? `<li class="e">Soin nocturne · ${esc(x.espace)}</li>` : ''}
          ${x.nuit ? `<li class="e">Soin nocturne d’intégration${x.espace ? ' · ' + esc(x.espace) : ''}</li>` : ''}
          ${x.soins.map((so) => `<li class="e">${esc(`${so.type} · ${so.duree} min`)}</li>`).join('')}
        </ul>
        ${x.faitesTxt.map((d) => `<p class="ok">Réservé : <b>${esc(d)}</b></p>`).join('')}
        ${x.reste > 0 && x.l.echeance ? `<p class="muted">À vivre au plus tard le ${esc(L.longDate(x.l.echeance))}</p>` : ''}
        ${x.reste > 0 ? `<a class="btn" href="/reserver/date?t=${t}&l=${x.i}">Choisir ma date${x.reste > 1 ? ` (${x.reste} à réserver)` : ''}</a>` : ''}
      </div></div>`).join('');
    const prenom = esc(cmd.nom.split(' ')[0]);
    const hero = confirme
      ? { img: photoEtat((lignes[0] || {}).etat), eyebrow: `Commande ${esc(cmd.name)}`, title: `C’est confirmé, ${prenom}`, sub: 'Nous avons hâte de vous recevoir.' }
      : { img: photoEtat((lignes[0] || {}).etat), eyebrow: `Commande ${esc(cmd.name)}`, title: `Bonjour ${prenom}`, sub: 'Voici votre parcours. Il ne reste qu’à choisir votre journée.' };
    return page(confirme ? 'C’est confirmé' : 'Votre parcours', `
      ${msg ? `<p class="ok">${msg}</p>` : ''}
      ${recap || ''}
      ${cmd.enAttente ? `<p class="err">Un versement de votre forfait est en attente : les nouvelles réservations sont en pause jusqu’à ce qu’il passe. Appelez-nous au <a href="tel:+14503240369">${PHONE}</a>.</p>` : ''}
      ${items || (cmd.enAttente ? '' : `<p class="card">Cette commande ne contient pas de parcours à réserver en ligne. Appelez-nous au <a href="tel:+14503240369">${PHONE}</a>.</p>`)}
      ${confirme ? `<div class="card"><p class="lbl">Avant votre visite</p><p>Vous recevrez un rappel quelques jours avant votre venue. Pour déplacer votre date, écrivez-nous à <a href="mailto:hello@ankhora.care">hello@ankhora.care</a> ou appelez-nous au <a href="tel:+14503240369">${PHONE}</a>, au moins 72 heures à l’avance.</p></div>` : ''}
      <p class="muted" style="margin-top:18px">Tous vos forfaits et vos visites, au même endroit : <a href="/mon-espace">Mon espace</a>.</p>`,
    { hero, etape: confirme ? 4 : 1 });
  }

  // Combien de personnes pour cette date (quand l'achat compte plusieurs parcours) : 1 par défaut
  const nbPers = (x, v) => (x.l.perso ? 1 : Math.min(Math.max(1, x.reste), Math.max(1, Number(v) || 1)));
  function choixPersonnes(x, val) {
    if (x.reste < 2 || x.l.perso) return '';
    return `<p class="lbl" id="lbl-pers">Pour combien de personnes, à cette date ?</p><fieldset class="card cl-etats" aria-labelledby="lbl-pers">
      ${Array.from({ length: x.reste }, (_, k) => k + 1).map((n) => `<label class="cl-etat"><input type="radio" name="personnes" value="${n}" required${Number(val) === n ? ' checked' : ''}> ${n === 1 ? '1 personne' : `${n} personnes, la même journée`}</label>`).join('')}
      <p class="muted">${x.l.droit && x.l.droit.collees ? `Il reste ${x.reste} station${x.reste > 1 ? 's' : ''} sur votre carte Momentum. Chaque personne utilise 1 station par Découverte, ou 2 si elle colle deux Découvertes.` : x.l.droit && x.l.droit.genre === 'momentum' ? `Votre carte Momentum permet ${x.reste} visite${x.reste > 1 ? 's' : ''} de ce type. Chaque personne utilise ${x.l.droit.cout} station${x.l.droit.cout > 1 ? 's' : ''}.` : `Votre achat compte ${x.reste} parcours à réserver. Les parcours non utilisés ici pourront être réservés à une autre date.`}</p></fieldset>`;
  }
  function pageDate(t, x, err, etatChoisi, persChoisi) {
    const cal = L.calendrier(db, x.p.handle, x.espace, x.nuit);
    const months = [];
    for (const d of cal) {
      const key = d.date.slice(0, 7);
      if (!months.length || months[months.length - 1].key !== key) months.push({ key, days: [] });
      months[months.length - 1].days.push(d);
    }
    const MOIS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
    const html = months.map((m) => {
      const pad = L.weekday(m.days[0].date);
      const cells = Array(pad).fill('<div></div>').concat(m.days.map((d) => {
        const n = Number(d.date.slice(8));
        if (!d.ouvert) return `<div class="day off">${n}</div>`;
        if (x.l.echeance && d.date > x.l.echeance) return `<div class="day off">${n}</div>`;
        if (!d.ok) return `<div class="day full">${n}<small>complet</small></div>`;
        const peu = x.p.compte_place && d.restant <= 5;
        return `<button class="day" name="date" value="${d.date}" aria-label="${esc(L.longDate(d.date))}">${n}<small class="${peu ? 'peu' : ''}">${peu ? `reste ${d.restant} place${d.restant > 1 ? 's' : ''}` : 'disponible'}</small></button>`;
      }));
      return `<div class="month"><h3>${MOIS[Number(m.key.slice(5)) - 1]} ${m.key.slice(0, 4)}</h3><div class="grid">
        ${['dim', 'lun', 'mar', 'mer', 'jeu', 'ven', 'sam'].map((j) => `<div class="h">${j}</div>`).join('')}${cells.join('')}</div></div>`;
    }).join('');
    const sous = [x.etat, x.espace ? 'Soin nocturne · ' + x.espace : null].filter(Boolean).map(esc).join(' · ');
    return page('Choisir ma date', `
      <p class="muted">Touchez une journée disponible. Les journées grisées sont fermées ou complètes.</p>
      ${x.l.echeance ? `<p>Votre parcours se réserve pour une visite au plus tard le <b>${esc(L.longDate(x.l.echeance))}</b>.</p>` : ''}
      ${x.p.nuit || x.nuit ? `<p>Votre soin nocturne d’intégration commence le soir du jour choisi.${repasPour(x).inclus.includes('dejeuner') ? ' Le petit-déjeuner du lendemain est inclus dans votre Immersion.' : ''} Le départ se fait le lendemain à ${esc(settings(db).heure_depart_immersion)}.</p>` : ''}
      ${err ? `<p class="err">${esc(err)}</p>` : ''}
      <form method="post" action="/reserver/confirmer"><input type="hidden" name="t" value="${t}"><input type="hidden" name="l" value="${x.i}">
      ${choixPersonnes(x, persChoisi)}
      ${x.aChoisir ? `<p class="lbl" id="lbl-etat">1. Comment voulez-vous vous sentir en repartant ?</p><fieldset class="card cl-etats" aria-labelledby="lbl-etat">
        ${ETATS_CLIENT.map((e, k) => `<label class="cl-etat"><input type="radio" name="etat" value="${esc(e)}" required${etatChoisi === e ? ' checked' : ''}> ${esc(e)}</label>`).join('')}
        <p class="muted">Votre parcours sera composé pour cet état. Vous hésitez ? Choisissez celui qui vous attire le plus : l’équipe pourra l’ajuster à votre arrivée.</p></fieldset>
      <p class="lbl">2. Votre date</p>` : ''}${html}</form>
      <p><a href="/reserver/commande?t=${t}">← Retour à mon parcours</a></p>`,
    { hero: { img: photoEtat(x.etat), eyebrow: esc(x.p.nom) + (sous ? ' · ' + sous : ''), title: 'Choisissez votre date', sub: 'Les journées marquées d’un point sont disponibles.' }, etape: 2 });
  }

  function plagesHtml(x, date, f, np) {
    const pl = L.plages(db, x.p.handle, date);
    if (!pl.length) return '';
    const bloc = x.p.handle === 'ankhora-exploration';
    return `<div class="card"><p class="lbl">${bloc ? 'Votre bloc' : 'Votre heure d’arrivée'}</p><h3>${bloc ? 'Le matin ou l’après-midi ?' : 'À quelle heure venez-vous ?'}</h3>
      <div class="cl-etats" style="margin-top:10px">${pl.map((q) => q.reste >= np
        ? `<label class="cl-etat"><input type="radio" name="plage" value="${esc(q.nom)}" required${f.plage === q.nom ? ' checked' : ''}> ${esc(q.nom)}</label>`
        : `<label class="cl-etat" style="opacity:.45"><input type="radio" disabled> ${esc(q.nom)} · complet</label>`).join('')}</div>
      ${x.l.droit && x.l.droit.collees ? (() => {
        const paires = pairesLibres(date, np).filter(() => x.reste >= 2 * np);
        return paires.length ? `<p class="lbl" style="margin-top:14px">Ou deux Découvertes collées, une après l’autre</p><div class="cl-etats">${paires.map((n) => `<label class="cl-etat"><input type="radio" name="plage" value="${esc(n)}" required${f.plage === n ? ' checked' : ''}> ${esc(n)}</label>`).join('')}</div>
          <p class="muted">Deux Découvertes collées utilisent 2 stations de votre carte par personne.</p>` : '';
      })() : ''}</div>`;
  }
  /** V8.8 : paires d'heures qui se suivent, avec assez de places aux deux heures */
  function pairesLibres(date, np) {
    const pl = L.plages(db, 'ankhora-decouverte', date);
    return L.pairesDecouverte(db).filter((n) => n.split(' et ').every((h) => { const q = pl.find((y) => y.nom === h); return q && q.reste >= np; }));
  }
  // V8.5 (Val, 25 déc. 2026) : le petit-déjeuner est inclus dans l'Immersion seulement. Avec un soin nocturne seul ou ajouté, il se prend en sus.
  function dejInclus() {
    const t = R.texteDejeuner(db);
    return `Le petit-déjeuner du lendemain est inclus, servi entre 8 h et 9 h${t ? ` : ${esc(t)}` : ''}.`;
  }
  const dejInclusPour = (produit) => ((settings(db).repas_inclus || {})[produit] || []).includes('dejeuner');
  /** V8.4 : tout ce que la cliente a réservé, sur la page de confirmation */
  function recapReservation(id) {
    const r = db.prepare('SELECT r.*, e.nom espace_nom FROM reservations r LEFT JOIN espaces e ON e.id = r.espace_id WHERE r.id = ?').get(id);
    if (!r) return '';
    const li = [];
    if (r.plage) li.push(`Arrivée : ${esc(r.plage)}${Number(r.stations) === 2 ? ' (2 Découvertes collées)' : ''}`);
    for (const x of R.deReservation(db, id).filter((y) => y.moment !== 'dejeuner')) li.push(`${esc(nomMoment(x.moment))} : ${esc(x.choix)}${x.quantite > 1 ? ' × ' + x.quantite : ''}`);
    if (r.espace_nom) li.push(`Soin nocturne d’intégration · ${esc(r.espace_nom)}, le soir de votre visite. Départ le lendemain au plus tard à ${esc(settings(db).heure_depart_immersion)}.`);
    const dej = R.deReservation(db, id).find((y) => y.moment === 'dejeuner');
    if (dej) li.push(`Petit-déjeuner du lendemain, entre 8 h et 9 h${dejInclusPour(r.produit) ? ', inclus dans votre Immersion' : ''}${dej.quantite > 1 ? ' × ' + dej.quantite : ''}`);
    for (const so of db.prepare("SELECT type, duree FROM soins WHERE reservation_id = ? AND statut = 'confirme'").all(id)) li.push(`Soin de bio-optimisation · ${esc(so.type)} · ${so.duree} min`);
    if (/^À régler sur place/.test(r.note || '')) li.push(`<b>${esc(r.note)}</b>`);
    return li.length ? `<div class="card"><p class="lbl">Votre réservation</p><ul style="margin:6px 0 0;padding-left:20px">${li.map((x) => `<li style="margin:4px 0">${x}</li>`).join('')}</ul></div>` : '';
  }
  function pageRepasClient(t, x, date, err, etat, f = {}) {
    const menu = R.menu(db); const rp = repasPour(x); const pr = prixRepas();
    const np = nbPers(x, f.personnes);
    const qui = (k) => (np > 1 ? ` · personne ${k + 1}` : '');
    const sel = (name, m, aucun) => `<select name="${name}"${aucun ? '' : ' required'}><option value="">${aucun || 'Choisissez…'}</option>${(menu[m] || []).map((c) => `<option${f[name] === c ? ' selected' : ''}>${esc(c)}</option>`).join('')}</select>`;
    const inclus = rp.inclus.filter((m) => m !== 'dejeuner').map((m) => Array.from({ length: np }, (_, k) => `<label>${nomMoment(m)}${qui(k)}</label>${sel(`repas_${m}_${k}`, m)}`).join('')).join('');
    const sus = rp.sus.map((m) => Array.from({ length: np }, (_, k) => `<label>${nomMoment(m)}${qui(k)} · ${argent(pr[m])}${m === 'souper' && !rp.nuit ? ' <span class="muted">(si vous ajoutez un soin nocturne)</span>' : ''}</label>${sel(k ? `sus_${m}_${k}` : `sus_${m}`, m, 'Non merci')}`).join('')).join('');
    const radio = (name, val, txt, checked) => `<label class="cl-etat"><input type="radio" name="${name}" value="${esc(val)}"${checked ? ' checked' : ''}> ${txt}</label>`;
    const soins = SOINS_OFFRE.map((so) => `<p style="margin-top:12px"><b>${esc(so.type)}</b> · ${argent(so.prix[45])} (45 min) ou ${argent(so.prix[90])} (90 min)<br><span class="muted">${esc(so.texte)}</span></p>`).join('');
    const choixSoin = (name, lbl) => `<label>${lbl}</label><select name="${name}"><option value="">Non merci</option>${SOINS_OFFRE.map((so) => [45, 90].map((d) => {
      const v = `${so.type}|${d}`; return `<option value="${esc(v)}"${f[name] === v ? ' selected' : ''}>${esc(so.type)} · ${d} min · ${argent(so.prix[d])}</option>`;
    }).join('')).join('')}</select>`;
    const peutNuit = !x.p.nuit && !x.nuit;
    const occupes = peutNuit ? L.espacesOccupes(db, date) : [];
    const libres = peutNuit ? L.espaces(db).filter((e) => !occupes.includes(e.id) && NUITS_PRIX[e.nom]) : [];
    return page('Votre repas et vos options', `
      ${err ? `<p class="err">${esc(err)}</p>` : ''}
      <form method="post" action="/reserver/confirmer"><input type="hidden" name="t" value="${t}"><input type="hidden" name="l" value="${x.i}">
      <input type="hidden" name="date" value="${date}"><input type="hidden" name="repas_ok" value="1"><input type="hidden" name="personnes" value="${np}">${etat ? `<input type="hidden" name="etat" value="${esc(etat)}">` : ''}
      ${np > 1 ? `<p class="ok">Réservation pour <b>${np} personnes</b>.</p>` : ''}
      ${plagesHtml(x, date, f, np)}
      ${inclus ? `<div class="card"><p class="lbl">Inclus dans votre parcours</p><h3>Que souhaitez-vous manger ?</h3>${inclus}
        ${rp.inclus.includes('dejeuner') ? `<p class="muted" style="margin-top:14px">${dejInclus()}</p>` : ''}</div>` : ''}
      ${sus ? `<div class="card"><p class="lbl">Repas · en sus</p><h3>Voulez-vous manger sur place ?</h3>
        <p class="muted">Le repas n’est pas inclus dans votre forfait. Voici vos choix, en sus.</p>${sus}</div>` : ''}
      <div class="card"><p class="lbl">En option · soin de bio-optimisation</p><h3>Ajouter un soin à votre journée ?</h3>
        <p>Bien plus qu’un massage : un soin qui parle au système nerveux. Le toucher, un recalibrage énergétique, et des pierres et des huiles harmonisées à votre état, réunis dans un même moment. Le corps ne fait pas que se relâcher, il change de mode, et l’effet se prolonge bien après votre départ.</p>
        ${soins}${choixSoin('soin', 'Premier soin')}${choixSoin('soin2', 'Deuxième soin (facultatif)')}</div>
      ${peutNuit ? `<div class="card"><p class="lbl">En option · soin nocturne d’intégration</p><h3>Prolonger l’expérience jusqu’au lendemain ?</h3>
        <p>Le repos d’intégration fait partie du soin : vous restez le soir de votre visite, et le départ se fait le lendemain à ${esc(settings(db).heure_depart_immersion)}.</p>
        <div class="cl-etats" style="margin-top:10px">${radio('nuit_ajout', '', 'Non merci', !f.nuit_ajout)}${libres.map((e) => radio('nuit_ajout', e.nom, `${esc(e.nom)} · ${argent(NUITS_PRIX[e.nom])}`, f.nuit_ajout === e.nom)).join('')}</div>
        ${libres.length ? '' : '<p class="muted">Tous les espaces sont déjà réservés cette nuit-là.</p>'}</div>` : ''}
      ${(peutNuit || x.p.nuit || x.nuit) && !rp.inclus.includes('dejeuner') ? `<div class="card"><p class="lbl">En option · petit-déjeuner</p><h3>Le petit-déjeuner du lendemain ?</h3>
        <p>Servi entre 8 h et 9 h${R.texteDejeuner(db) ? ` : ${esc(R.texteDejeuner(db))}` : ''}. ${argent(pr.dejeuner)} par personne${peutNuit ? ', si vous ajoutez un soin nocturne' : ''}.</p>
        ${Array.from({ length: np }, (_, k) => { const n = k ? `sus_dejeuner_${k}` : 'sus_dejeuner'; return `<label>Petit-déjeuner${qui(k)} · ${argent(pr.dejeuner)}</label><select name="${n}"><option value="">Non merci</option><option value="oui"${f[n] === 'oui' ? ' selected' : ''}>Oui, je le prends</option></select>`; }).join('')}</div>` : ''}
      <p class="muted">Les ajouts se règlent sur place, à votre arrivée.</p>
      <button class="btn">Confirmer ma réservation</button></form>
      <p><a href="/reserver/date?t=${t}&l=${x.i}">← Changer de date</a></p>`,
    { hero: { img: photo('terrasse'), eyebrow: esc(L.longDate(date)), title: 'Votre repas et vos options', sub: 'Pour que votre journée soit prête à votre arrivée.' }, etape: 3 });
  }

  // Lien signé du courriel de confirmation : /r?c=AK1001&s=<hmac>
  // Dans Shopify : {{ order.name | remove: '#' | hmac_sha256: CLE }} (la clé est affichée dans Réglages)
  function cleLien() {
    let k = settings(db).cle_lien;
    if (!k) { k = crypto.randomBytes(24).toString('hex'); setSetting(db, 'cle_lien', k); }
    return k;
  }
  function signatureLien(nom) {
    return crypto.createHmac('sha256', cleLien()).update(nom).digest('hex');
  }

  // ---------- Pages équipe ----------

  function pageConnexion(err) {
    return page('Équipe', `<h1>Espace équipe</h1>${err ? `<p class="err">${esc(err)}</p>` : ''}
      <form method="post" action="/equipe/connexion" class="card" autocomplete="off"><label for="c">Courriel</label>
      <input id="c" type="text" inputmode="email" name="identifiant" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="votre@courriel.com">
      <label for="p">Mot de passe</label>
      <input id="p" type="password" name="motdepasse" required autocomplete="current-password"><button class="btn">Entrer</button>
      <p class="muted">Administratrice principale : laissez le courriel vide.</p>
      <p class="muted"><a href="/equipe/oubli">Mot de passe oublié ?</a></p></form>`, { equipe: false });
  }
  /** V6.1 : mot de passe oublié de l'équipe */
  function pageOubliEquipe(ok, err) {
    return page('Équipe', `<h1>Mot de passe oublié</h1>${err ? `<p class="err">${esc(err)}</p>` : ''}${ok ? `<p class="ok">${esc(ok)}</p>` : ''}
      <form method="post" action="/equipe/oubli" class="card"><label for="c">Votre courriel</label>
      <input id="c" type="email" name="courriel" required autocomplete="email" placeholder="votre@courriel.com">
      <button class="btn">Recevoir un lien</button>
      <p class="muted">Vous recevrez un lien pour choisir un nouveau mot de passe. Regardez aussi dans les onglets Promotions et Indésirables.</p>
      <p class="muted"><a href="/equipe">Retour à la connexion</a></p></form>`, { equipe: false });
  }
  function pageReinitEquipe(t, err) {
    return page('Équipe', `<h1>Nouveau mot de passe</h1><p>Administratrice principale de l’espace équipe.</p>${err ? `<p class="err">${esc(err)}</p>` : ''}
      <form method="post" action="/equipe/reinit" class="card"><input type="hidden" name="t" value="${esc(t)}">
      <label for="m1">Nouveau mot de passe (10 caractères ou plus)</label><input id="m1" type="password" name="mdp" required minlength="10" autocomplete="new-password">
      <label for="m2">Encore une fois</label><input id="m2" type="password" name="mdp2" required minlength="10" autocomplete="new-password">
      <button class="btn">Enregistrer et entrer</button></form>`, { equipe: false });
  }
  const ADMIN_COURRIEL = () => String(process.env.ADMIN_COURRIEL || 'val@carbonliving.care').trim().toLowerCase();
  const shaT = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
  /** Mot de passe de l'administratrice : celui de Render (STAFF_PASSWORD) ou celui choisi avec « Mot de passe oublié » */
  function mdpAdminOk(m) {
    const a = Buffer.from(String(m || '')); const b = Buffer.from(STAFF_PASSWORD);
    if (STAFF_PASSWORD && a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
    const h = settings(db).admin_hash;
    return !!(h && AU.verifierMdp(String(m || ''), h));
  }
  function pageInvitation(u, t, err) {
    return page('Bienvenue', `<h1>Bienvenue, ${esc(u.nom)}</h1><p>Choisissez votre mot de passe pour l’espace équipe d’Ankhora (accès : ${esc(AU.ROLES[u.role].nom)}).</p>${err ? `<p class="err">${esc(err)}</p>` : ''}
      <form method="post" action="/equipe/invitation?t=${encodeURIComponent(t)}" class="card">
      <input type="hidden" name="courriel" value="${esc(u.courriel)}" autocomplete="username">
      <label for="m1">Mot de passe (10 caractères ou plus)</label><input id="m1" type="password" name="mdp" required minlength="10" autocomplete="new-password">
      <label for="m2">Encore une fois</label><input id="m2" type="password" name="mdp2" required minlength="10" autocomplete="new-password">
      <button class="btn">Entrer</button></form>`, { equipe: false });
  }
  function lienInvitation(t) { return `${process.env.BASE_URL || 'https://reservations.ankhora.care'}/equipe/invitation?t=${t}`; }

  // Menu selon le rôle, et formulaires cachés pour le soutien
  function habiller(html, moi) {
    const admin = moi.role === 'admin';
    const liens = `<a href="/equipe/indicateurs">Indicateurs</a><a href="/equipe/calendrier">Calendrier</a><a href="/equipe/inventaire">Inventaire</a><a href="/equipe/parcours">Parcours</a><a href="/equipe/nocturnes">Soins nocturnes</a><a href="/equipe/ambassadeurs">Ambassadeurs</a><a href="/equipe/prospects">Prospects</a><a href="/equipe/annulations">Annulations</a>` +
      (admin ? '' : '') ;
    html = html.replace('<nav><a href="/equipe">Journée</a>', `<nav>${liens}<a href="/equipe">Journée</a>`);
    if (!admin) html = html.replace('<a href="/equipe/reglages">Réglages</a>', RP.peut(db, ADMIN_COURRIEL(), moi.courriel) ? '<a href="/equipe/rapport">Rapport</a>' : '');
    else html = html.replace('<a href="/equipe/reglages">Réglages</a>', '<a href="/equipe/reglages">Réglages</a><a href="/equipe/rapport">Rapport</a><a href="/equipe/courriels">Courriels</a><a href="/equipe/acces">Accès</a><a href="/equipe/journal">Journal</a>');
    html = html.replace('<a href="/equipe/deconnexion">Quitter</a>', `<span class="moi">${esc(moi.nom.split(' ')[0])} · ${esc(AU.ROLES[moi.role].nom)}</span><a href="/equipe/deconnexion">Quitter</a>`);
    if (moi.role !== 'soutien') html = html.replace('</main>', '</main>' + popupNova());
    if (moi.role === 'soutien') html = html.replace('</head>', '<style>main form[method="post"],main form[method=post],.btn-action{display:none!important}</style></head>').replace('<main class="wrap">', '<main class="wrap"><p class="soutien">Accès soutien : vous voyez tout, sans pouvoir rien changer.</p>');
    return html;
  }

  function pageAcces(ok, lien, err) {
    const us = AU.liste(db);
    const role = (u) => `<form method="post" action="/equipe/acces/modifier" class="inline"><input type="hidden" name="id" value="${u.id}"><input type="hidden" name="faire" value="role">
      <select name="role" onchange="this.form.submit()">${Object.entries(AU.ROLES).map(([k, r]) => `<option value="${k}" ${u.role === k ? 'selected' : ''}>${esc(r.nom)}</option>`).join('')}</select></form>`;
    const bouton = (u, faire, txt) => `<form method="post" action="/equipe/acces/modifier" class="inline"><input type="hidden" name="id" value="${u.id}"><input type="hidden" name="faire" value="${faire}"><button class="btn btn--line btn--sm">${txt}</button></form>`;
    return page('Accès', `<p class="lbl">Administration</p><h1>Accès de l’équipe</h1>
      ${ok ? `<p class="ok">${esc(ok)}</p>` : ''}${lien ? `<p class="card"><input readonly value="${esc(lien)}" onclick="this.select()" style="width:100%"><br><span class="muted">Valable 7 jours. La personne choisit elle-même son mot de passe. Envoyez-le par courriel ou par texto.</span></p>` : ''}${err ? `<p class="err">${esc(err)}</p>` : ''}
      <div class="card"><p><b>Les trois niveaux</b></p><ul>${Object.values(AU.ROLES).map((r) => `<li><b>${esc(r.nom)}</b> : ${esc(r.desc)}</li>`).join('')}</ul></div>
      <table class="tbl"><thead><tr><th>Nom</th><th>Courriel</th><th>Accès</th><th>État</th><th>Dernière connexion</th><th></th></tr></thead><tbody>
      <tr><td>Valérie</td><td class="muted">mot de passe principal</td><td>Administrateur</td><td>Actif</td><td></td><td></td></tr>
      ${us.map((u) => `<tr><td>${esc(u.nom)}</td><td>${esc(u.courriel)}</td><td>${role(u)}</td><td>${!u.actif ? 'Désactivé' : u.hash ? 'Actif' : 'Invitation envoyée'}</td><td>${esc(u.derniere_connexion || '—')}</td>
        <td>${bouton(u, 'lien', u.hash ? 'Nouveau mot de passe' : 'Nouveau lien')} ${u.actif ? bouton(u, 'desactiver', 'Retirer l’accès') : bouton(u, 'activer', 'Réactiver')} <a href="/equipe/journal?qui=${encodeURIComponent(u.nom)}">Journal</a></td></tr>`).join('')}
      </tbody></table>
      <h2>+ Ajouter un accès</h2>
      <form method="post" action="/equipe/acces/ajouter" class="card grid">
        <div><label>Nom</label><input name="nom" required placeholder="Prénom Nom"></div>
        <div><label>Courriel</label><input name="courriel" type="email" required></div>
        <div><label>Accès</label><select name="role">${Object.entries(AU.ROLES).map(([k, r]) => `<option value="${k}" ${k === 'equipe' ? 'selected' : ''}>${esc(r.nom)}</option>`).join('')}</select></div>
        <div><button class="btn">Créer l’accès</button></div></form>`, { equipe: true });
  }

  function pageJournal(quiF) {
    const rows = AU.lireJournal(db, { qui: quiF });
    const gens = db.prepare('SELECT DISTINCT qui FROM journal ORDER BY qui').all().map((x) => x.qui);
    return page('Journal', `<p class="lbl">Administration</p><h1>Journal : qui fait quoi</h1>
      <form method="get" class="inline"><select name="qui" onchange="this.form.submit()"><option value="">Tout le monde</option>${gens.map((g) => `<option ${g === quiF ? 'selected' : ''}>${esc(g)}</option>`).join('')}</select></form>
      <table class="tbl"><thead><tr><th>Quand</th><th>Qui</th><th>Action</th><th>Détail</th></tr></thead><tbody>
      ${rows.map((r) => `<tr><td>${esc(heureLocale(r.quand))}</td><td>${esc(r.qui)}<br><span class="muted">${esc((AU.ROLES[r.role] || {}).nom || '')}</span></td><td>${esc(r.action)}</td><td class="muted">${esc(r.detail || '')}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">Rien encore.</td></tr>'}
      </tbody></table><p class="muted">Les 300 dernières actions.</p>`, { equipe: true });
  }
  function toutesPlages() { return [...new Set([...Object.values(settings(db).plages || {}).flat(), ...L.pairesDecouverte(db)])]; }
  const selPlage = (val) => `<div><label>Heure ou bloc</label><select name="plage"><option value="">—</option>${toutesPlages().map((x) => `<option${x === val ? ' selected' : ''}>${esc(x)}</option>`).join('')}</select></div>`;
  // ---------- Inventaire des plats ----------
  function pageInventaire(ok) {
    const ps = INV.plats(db);
    const suivis = ps.map((x, i) => ({ ...x, i })).filter((x) => x.suivi);
    const et = suivis.map((x) => ({ ...x, ...INV.etat(db, x.nom) }));
    const alerte = et.filter((x) => x.prevu <= x.seuil);
    const champ = (i) => `<input type="number" name="q${i}" min="0" max="999" inputmode="numeric" style="width:90px">`;
    const hist = INV.historique(db, 60);
    const sor = INV.sorties(db, L.addDays(L.today(), -14), L.today());
    const typeNom = { reception: 'Réception', compte: 'Compte', ajustement: 'Ajustement' };
    return page('Inventaire', `<p class="lbl">Cuisine</p><h1>Inventaire des plats</h1>${ok ? `<p class="ok">${esc(ok)}</p>` : ''}
      ${alerte.length ? `<p class="err"><b>À recommander :</b> ${alerte.map((x) => `${esc(x.nom)} (${x.prevu} après les réservations, seuil ${x.seuil})`).join(' · ')}</p>` : ''}
      <p class="muted">Chaque repas réservé enlève un plat du stock le jour de la visite. Une réception (livraison d’Hélène) en ajoute. Un compte remet le stock au nombre compté, le matin avant le service.</p>
      <table class="tbl"><thead><tr><th>Plat</th><th>En stock aujourd’hui</th><th>Réservés à venir</th><th>Après les réservations</th><th>Seuil</th><th></th></tr></thead><tbody>
      ${et.map((x) => `<tr><td><b>${esc(x.nom)}</b>${x.compte ? `<br><span class="muted">dernier compte : ${x.compte.quantite} le ${esc(L.longDate(x.compte.date))}</span>` : '<br><span class="muted">pas encore compté</span>'}</td>
        <td><b>${x.enStock}</b></td><td>${x.aVenir}</td><td><b>${x.prevu}</b></td><td>${x.seuil}</td><td>${x.prevu <= x.seuil ? '<span class="pill pill--e">À recommander</span>' : '<span class="pill">OK</span>'}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">Aucun plat suivi. Choisissez-les plus bas.</td></tr>'}
      </tbody></table>
      <div class="ind-g" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:16px;margin:18px 0">
        <form method="post" action="/equipe/inventaire/reception" class="card"><p class="lbl">+ Réception</p><h3>Livraison reçue</h3>
          <label>Date</label><input type="date" name="date" value="${L.today()}">
          ${suivis.map((x) => `<label>${esc(x.nom)} <span class="muted">(+ quantité)</span></label>${champ(x.i)}`).join('')}
          <label>Note</label><input name="note" placeholder="Livraison d’Hélène">
          <button class="btn">Ajouter au stock</button></form>
        <form method="post" action="/equipe/inventaire/compte" class="card"><p class="lbl">Compte</p><h3>Inventaire de départ ou recompte</h3>
          <label>Date du compte</label><input type="date" name="date" value="${L.today()}">
          ${suivis.map((x) => `<label>${esc(x.nom)} <span class="muted">(nombre compté)</span></label>${champ(x.i)}`).join('')}
          <p class="muted">Laissez vide un plat non compté.</p>
          <button class="btn">Enregistrer le compte</button></form>
        <form method="post" action="/equipe/inventaire/plats" class="card"><p class="lbl">Réglages</p><h3>Plats suivis et seuils</h3>
          ${ps.map((x, i) => `<label><input type="checkbox" name="suivi${i}" value="1" ${x.suivi ? 'checked' : ''}> ${esc(x.nom)}</label>
            <div style="margin:0 0 8px 24px"><span class="muted">Seuil de commande</span> <input type="number" name="seuil${i}" min="0" max="999" value="${x.seuil}" style="width:80px"></div>`).join('')}
          <p class="muted">Les plats viennent du menu (Réglages). Les poké bowls, commandés frais, ne sont pas suivis par défaut.</p>
          <button class="btn btn--line">Enregistrer</button></form>
      </div>
      <h2>Historique</h2>
      <div class="ind-g" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:16px">
        <div class="card"><p class="lbl">Réceptions et comptes</p><table class="tbl"><tbody>${hist.map((h) => `<tr><td>${esc(L.longDate(h.date))}</td><td>${esc(typeNom[h.type] || h.type)}</td><td>${esc(h.plat)}</td><td><b>${h.type === 'compte' ? '= ' : '+ '}${h.quantite}</b></td><td class="muted">${esc(h.qui || '')}${h.note ? ' · ' + esc(h.note) : ''}</td></tr>`).join('') || '<tr><td class="muted">Rien encore.</td></tr>'}</tbody></table></div>
        <div class="card"><p class="lbl">Sorties des 14 derniers jours (repas réservés)</p><table class="tbl"><tbody>${sor.filter((x) => suivis.some((y) => y.nom === x.plat)).map((x) => `<tr><td>${esc(L.longDate(x.date))}</td><td>${esc(x.plat)}</td><td><b>− ${x.n}</b></td></tr>`).join('') || '<tr><td class="muted">Aucune sortie.</td></tr>'}</tbody></table></div>
      </div>`, { equipe: true });
  }
  // ---------- Courriels de confirmation ----------
  function pageCourriels(ok) {
    return page('Courriels', `<p class="lbl">Administration</p><h1>Courriels de confirmation</h1>${ok ? `<p class="ok">${esc(ok)}</p>` : ''}
      <p>Le client reçoit ce courriel dès que sa date est réservée, en ligne ou par l’équipe (case « Envoyer la confirmation »). Chaque parcours a son modèle. Un modèle part seulement quand il est <b>activé</b>.</p>
      <p class="muted">En bas de la liste : les courriels des ambassadrices et de Mon espace. Ils partent toujours, avec le texte enregistré.</p>
      <table class="tbl"><thead><tr><th>Modèle</th><th>Objet</th><th>État</th><th>Modifié</th><th></th></tr></thead><tbody>
      ${C.liste(db).map((m) => `<tr><td><b>${esc(m.nom)}</b></td><td>${esc(m.sujet)}</td><td>${C.fixe(m.cle) ? '<span class="pill pill--e">Part toujours</span>' : m.actif ? '<span class="pill pill--e">Activé</span>' : '<span class="pill">Brouillon</span>'}</td><td class="muted">${esc(heureLocale(m.maj_le))}${m.maj_par ? ' · ' + esc(m.maj_par) : ''}</td><td><a class="btn btn--line btn--sm" href="/equipe/courriels/modifier?cle=${m.cle}">Ouvrir</a></td></tr>`).join('')}
      </tbody></table>`, { equipe: true });
  }
  function pageCourriel(m, ok, err) {
    const html = C.apercu(m.cle, m);
    return page('Courriel', `<p class="lbl"><a href="/equipe/courriels">Courriels</a></p><h1>${esc(m.nom)}</h1>${ok ? `<p class="ok">${esc(ok)}</p>` : ''}${err ? `<p class="err">${esc(err)}</p>` : ''}
      <style>.cr-g{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:18px;align-items:start}.cr-g textarea{width:100%;min-height:560px;font:14px/1.5 ui-monospace,Menlo,monospace}.cr-g iframe{width:100%;height:760px;border:1px solid #D9CDBB;border-radius:12px;background:#ECE4D7}@media (max-width:900px){.cr-g{grid-template-columns:1fr}}</style>
      <form method="post" action="/equipe/courriels/modifier"><input type="hidden" name="cle" value="${esc(m.cle)}">
      <div class="cr-g"><div>
        <label>Objet</label><input name="sujet" value="${esc(m.sujet)}" style="width:100%">
        <label>Texte</label><textarea name="corps">${esc(m.corps)}</textarea>
        <p class="muted"><b>Mise en forme :</b> une ligne vide sépare les paragraphes · <code>## Titre</code> · <code>- puce</code> · <code>**gras**</code> · <code>[texte](https://lien)</code> · <code>[bouton: texte](https://lien)</code></p>
        <p class="muted"><b>Champs remplis automatiquement :</b> ${Object.entries(C.variablesPour(m.cle)).map(([k, d]) => `<code>{{${k}}}</code> ${esc(d)}`).join(' · ')}</p>
        ${C.fixe(m.cle) ? '<p class="muted">Ce courriel part toujours, avec le texte enregistré ici.</p>' : `<label><input type="checkbox" name="actif" value="1" ${m.actif ? 'checked' : ''}> <b>Activé</b> : envoyer ce courriel aux clients</label>`}${m.cle === 'sondage_ressenti' ? '<p class="muted">Part tout seul 3 jours après la visite (après le départ, pour un soin nocturne), entre 9 h et 20 h, une seule fois, et seulement aux personnes qui ont accepté qu’on note leur ressenti à l’accueil. {{prochaine_visite}} s’écrit selon la personne : ce qui lui reste sur son forfait, une invitation à revenir si elle a déjà acheté chez Ankhora, ou seulement « Au plaisir de vous accueillir à nouveau » si elle est venue avec un cadeau.</p>' : ''}${m.cle === 'apres_achat' ? '<p class="muted">Part tout seul à chaque nouvelle commande ankhora.care, dans les 15 minutes, au courriel de la commande. Une commande de cartes cadeaux seulement ne le reçoit pas.</p>' : ''}
        <p><button class="btn" name="faire" value="enregistrer">Enregistrer</button> <button class="btn btn--line" name="faire" value="apercu">Voir l’aperçu</button>
        <button class="btn btn--line" name="faire" value="essai">M’envoyer un essai</button> <button class="btn btn--line" name="faire" value="origine" onclick="return confirm('Remettre le texte d’origine ?')">Texte d’origine</button></p>
      </div><div><p class="lbl">Aperçu (exemple)</p><iframe sandbox="" srcdoc="${esc(html)}" title="Aperçu du courriel"></iframe></div></div></form>`, { equipe: true });
  }
  // ---------- Stations NOVA de l'Immersion (2 au choix par personne, saisies par l'accueil) ----------
  function heureLocaleNum() {
    return Number(new Intl.DateTimeFormat('en-CA', { timeZone: L.TZ, hour: '2-digit', hour12: false }).format(new Date())) % 24;
  }
  function formNova(r, retour) {
    const n = Math.max(1, r.personnes || 1);
    const deja = ST.lireNova(r);
    const opts = ST.PARCOURS[r.etat] ? ST.novaPossibles(r.etat) : ST.NOVA;
    const sel = (nm, v) => `<select name="${nm}" required><option value="">Choisir…</option>${opts.map((k) => `<option value="${k}" ${v === k ? 'selected' : ''}>${esc(ST.ST[k])}</option>`).join('')}</select>`;
    return `<form method="post" action="/equipe/stations" class="nova-f"><input type="hidden" name="id" value="${r.id}"><input type="hidden" name="retour" value="${esc(retour)}">
      ${Array.from({ length: n }, (_, i) => `<div class="nova-l">${n > 1 ? `<span class="muted">Personne ${i + 1}</span>` : ''}${sel(`nova_${i}_a`, (deja[i] || [])[0])}${sel(`nova_${i}_b`, (deja[i] || [])[1])}</div>`).join('')}
      <button class="btn btn--sm">Enregistrer les stations</button></form>`;
  }
  function blocNova(r, retour) {
    if (!ST.estImmersion(r.produit)) return '';
    if (ST.novaCompletes(r)) {
      const v = ST.lireNova(r);
      return `<br><span class="pill">NOVA : ${v.map((x) => x.map((k) => esc(ST.ST[k])).join(' + ')).join(' · ')}</span> <details style="display:inline"><summary class="muted" style="display:inline;cursor:pointer">changer</summary>${formNova(r, retour)}</details>`;
    }
    return `<div class="nova-a"><b>Stations NOVA à saisir</b> <span class="muted">(2 au choix${(r.personnes || 1) > 1 ? ' par personne' : ''})</span>${formNova(r, retour)}</div>`;
  }
  // Fenêtre qui bloque l'écran à partir de 14 h le jour même (et les jours passés) tant que les NOVA ne sont pas saisies
  function popupNova() {
    const auj = L.today();
    const tard = heureLocaleNum() >= 14;
    const manque = ST.novaManquantes(db, auj).filter((r) => r.date < auj || tard);
    if (!manque.length) return '';
    return `<style>.nova-pop{position:fixed;inset:0;background:rgba(26,23,20,.82);z-index:9999;display:flex;align-items:flex-start;justify-content:center;overflow:auto;padding:5vh 16px}
      .nova-pop__in{background:#2C2724;color:#ECE4D7;border:1px solid #3A332E;border-radius:14px;max-width:640px;width:100%;padding:26px 24px;border-top:4px solid #C57B4E}
      .nova-pop h2{margin:0 0 6px}.nova-pop .cli{border-top:1px solid #3A332E;padding:14px 0}</style>
      <div class="nova-pop" role="dialog" aria-modal="true" aria-labelledby="nova-t"><div class="nova-pop__in">
      <p class="lbl">Immersion</p><h2 id="nova-t">Les stations NOVA ne sont pas saisies</h2>
      <p>Avant de continuer, inscrivez les 2 stations NOVA choisies par ${manque.length > 1 ? 'ces clients' : 'ce client'}. Elles servent au compte des technologies du mois.</p>
      ${manque.map((r) => `<div class="cli"><b>${esc(r.nom)}</b>${(r.personnes || 1) > 1 ? ` · ${r.personnes} pers.` : ''} <span class="muted">· ${esc(L.longDate(r.date))}${r.etat ? ' · ' + esc(r.etat) : ''}</span>${formNova(r, '/equipe')}</div>`).join('')}
      </div></div>`;
  }

  // ---------- Indicateurs : tableau de bord (période au choix) ----------
  const money = (n) => new Intl.NumberFormat('fr-CA', { style: 'currency', currency: 'CAD', maximumFractionDigits: 0 }).format(Number(n) || 0);
  const money2 = (n) => new Intl.NumberFormat('fr-CA', { style: 'currency', currency: 'CAD' }).format(Number(n) || 0);
  const pct = (x) => (x == null || !isFinite(x) ? '—' : `${Math.round(x * 100)} %`);
  const ISO = /^\d{4}-\d{2}-\d{2}$/;
  const finMois = (m) => L.addDays((Number(m.slice(5)) === 12 ? `${Number(m.slice(0, 4)) + 1}-01` : `${m.slice(0, 4)}-${String(Number(m.slice(5)) + 1).padStart(2, '0')}`) + '-01', -1);
  const nbJours = (du, au) => Math.round((Date.parse(au) - Date.parse(du)) / 864e5) + 1;
  const memeJourMoisAvant = (iso) => { const pm = L.addDays(iso.slice(0, 7) + '-01', -1); return pm.slice(0, 8) + String(Math.min(Number(iso.slice(8)), Number(pm.slice(8)))).padStart(2, '0'); };
  /**
   * Période choisie : ?mois=AAAA-MM, ?du=…&au=…, ou par défaut le mois en cours jusqu'à aujourd'hui.
   * Comparaison : même période un mois plus tôt (mêmes dates) ; sinon la période précédente de même durée.
   */
  function periodeChoisie(q) {
    const auj = L.today();
    let du; let au; let titre;
    if (ISO.test(q.du || '') && ISO.test(q.au || '') && q.du <= q.au) { du = q.du; au = q.au; }
    else { const m = /^\d{4}-\d{2}$/.test(q.mois || '') ? q.mois : auj.slice(0, 7); du = m + '-01'; au = finMois(m); }
    const auAffiche = au;
    if (au > auj && du <= auj) au = auj; // le passé et aujourd'hui ; l'avenir a sa propre section
    const moisEntier = du.endsWith('-01') && au.slice(0, 7) === du.slice(0, 7) && (au === finMois(du.slice(0, 7)) || au === auj);
    let pdu; let pau; let compare;
    if (du.slice(8) === au.slice(8) || moisEntier || nbJours(du, au) >= 28) { pdu = memeJourMoisAvant(du); pau = memeJourMoisAvant(au); compare = 'le mois d’avant, mêmes dates'; }
    else { const n = nbJours(du, au); pau = L.addDays(du, -1); pdu = L.addDays(pau, -(n - 1)); compare = 'la période précédente de même durée'; }
    if (moisEntier) titre = moisNom(du.slice(0, 7)).replace(/^./, (c) => c.toUpperCase());
    else titre = `Du ${L.longDate(du).replace(/^\S+ /, '')} au ${L.longDate(auAffiche).replace(/^\S+ /, '')}`;
    return { du, au, auAffiche, pdu, pau, compare, titre, moisEntier, auj };
  }
  // Occupation : places (12 par jour), soins (une massothérapeute : 4 de 90 min ou 6 de 45 min par jour), espaces de nuit (3 par nuit)
  function activite(du, au) {
    const s = settings(db);
    const r = db.prepare(`SELECT r.personnes, r.espace_id, p.compte_place FROM reservations r JOIN produits p ON p.handle = r.produit
      WHERE r.statut = 'confirmee' AND r.date >= ? AND r.date <= ?`).all(du, au);
    const so = db.prepare(`SELECT duree, vente, supplement FROM soins WHERE statut = 'confirme' AND date >= ? AND date <= ?`).all(du, au);
    let joursOuverts = 0;
    for (let d = du; d <= au; d = L.addDays(d, 1)) if (s.jours_ouverts.includes(L.weekday(d)) && !L.jour(db, d).bloque) joursOuverts++;
    const histo = ST.clientsHisto(du, au);
    const clients = r.filter((x) => x.compte_place).reduce((t, x) => t + (x.personnes || 1), 0) + histo;
    const nuits = r.filter((x) => x.espace_id).length;
    const capS = capacites();
    const charge = so.reduce((t, x) => t + chargeSoin(x.duree, capS), 0);
    const nEsp = L.espaces(db).length || 3;
    const o = joursOuverts ? { places: clients / (joursOuverts * s.places_par_jour), soins: charge / joursOuverts, nuits: nuits / (joursOuverts * nEsp) } : { places: null, soins: null, nuits: null };
    o.moyenne = joursOuverts ? (o.places + o.soins + o.nuits) / 3 : null;
    const ventes = so.filter((x) => x.vente);
    const val = (k) => ventes.filter((x) => x.vente === k).reduce((t, x) => t + (Number(x.supplement) || 0), 0);
    return { valAjouts: val('ajout'), valEchanges: val('echange'), ajouts: ventes.filter((x) => x.vente === 'ajout').length, echanges: ventes.filter((x) => x.vente === 'echange').length, montantVentes: ventes.reduce((t, x) => t + (Number(x.supplement) || 0), 0), clients, histo, soins: so.length, soins90: so.filter((x) => Number(x.duree) >= 90).length, nuits, joursOuverts, occ: o, places: s.places_par_jour, nEsp };
  }
  const moisNom = (m) => new Date(m + '-15T12:00:00Z').toLocaleDateString('fr-CA', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  // V8 (Val, 22 déc. 2026) : le Sheet envoie le libellé « septembre 2026 » comme un nombre de date (46266) ; on écrit toujours le mois en lettres à partir de AAAAMM.
  const libelleMois = (mois, libelle) => { const k = String(mois == null ? '' : mois).replace(/\D/g, '').slice(0, 6); if (k.length === 6) return moisNom(k.slice(0, 4) + '-' + k.slice(4)); return /[a-zà-ÿ]/i.test(String(libelle || '')) ? String(libelle) : String(mois || ''); };
  function ecartAk(a, b, fmt = String) {
    if (!a && !b) return '<span class="cmp">—</span>';
    if (!b) return '<span class="up">nouveau</span>';
    const d = (a - b) / b;
    return `<span class="${d >= 0 ? 'up' : 'down'}">${d >= 0 ? '+' : '−'}${Math.abs(Math.round(d * 100))} %</span> vs ${esc(fmt(b))}`;
  }
  // Données du Google Sheet « Ankhora · Rapport ventes, paie et comparatifs », envoyées chaque nuit par le script du Sheet
  function feuille() { const f = settings(db).feuille_rapport; return f && typeof f === 'object' ? f : null; }
  const nombre = (v) => { if (v == null || v === '' || v === '-') return 0; if (typeof v === 'number') return v; const t = String(v).replace(/[\s$  ]/g, '').replace(',', '.'); const x = parseFloat(t); return isNaN(x) ? 0 : (t.includes('%') ? x / 100 : x); };
  const moisCle = (v) => { const t = String(v == null ? '' : v).replace(/\D/g, ''); return t.length >= 6 ? t.slice(0, 6) : ''; };
  const CATS_J = [['carbon', 'Produits Carbon Living'], ['ankhora', 'Parcours et soins nocturnes'], ['soins_bio', 'Soins de bio-optimisation'], ['repas', 'Repas'], ['bistro', 'Bistro'], ['autres', 'Autres (Mujo, cacao)']];

  function svgCumul(cur, prev, nb) {
    const W = 760; const H = 240; const m = { t: 12, r: 12, b: 26, l: 64 };
    const max = Math.max(1, ...cur.map((p) => p.v), ...prev.map((p) => p.v));
    const pas = Math.pow(10, Math.floor(Math.log10(max))); const top = Math.ceil(max / pas) * pas;
    const x = (j) => m.l + (j - 1) / Math.max(1, nb - 1) * (W - m.l - m.r); const y = (v) => H - m.b - v / top * (H - m.t - m.b);
    const ligne = (pts) => pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.jour).toFixed(1)},${y(p.v).toFixed(1)}`).join('');
    const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => top * f);
    const der = cur[cur.length - 1];
    const lab = [...new Set([1, Math.round(nb / 4), Math.round(nb / 2), Math.round(3 * nb / 4), nb])].filter((j) => j >= 1);
    return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Ventes cumulées, période choisie et période de comparaison">
      ${ticks.map((t) => `<line x1="${m.l}" x2="${W - m.r}" y1="${y(t)}" y2="${y(t)}" stroke="#2f2925"/><text x="${m.l - 8}" y="${y(t) + 4}" text-anchor="end" fill="#7A716A" font-size="11">${esc(money(t))}</text>`).join('')}
      ${lab.map((j) => `<text x="${x(j)}" y="${H - 8}" text-anchor="middle" fill="#7A716A" font-size="11">jour ${j}</text>`).join('')}
      ${prev.length ? `<path d="${ligne(prev)}" fill="none" stroke="#7A716A" stroke-width="2" stroke-dasharray="5 4"/>` : ''}
      ${cur.length ? `<path d="${ligne(cur)}" fill="none" stroke="#C57B4E" stroke-width="2.5"/>` : ''}
      ${der ? `<circle cx="${x(der.jour)}" cy="${y(der.v)}" r="4" fill="#C57B4E"><title>Jour ${der.jour} : ${esc(money(der.v))}</title></circle>` : ''}</svg>`;
  }
  const barres = (lignes, fmt) => {
    const max = Math.max(1, ...lignes.map((l) => Math.max(l.v, l.p || 0)));
    return `<div class="bars">${lignes.map((l) => `<div class="bar"><span class="bl">${esc(l.nom)}</span>
      <span class="bt"><i style="width:${(l.v / max * 100).toFixed(1)}%"></i>${l.p != null ? `<em style="left:${(l.p / max * 100).toFixed(1)}%" title="Comparaison : ${esc(fmt(l.p))}"></em>` : ''}</span>
      <b>${esc(fmt(l.v))}</b><span class="bc">${l.p != null ? ecartAk(l.v, l.p, fmt) : ''}</span></div>`).join('')}</div>`;
  };

  function svgMois(serie) {
    const W = 760; const H = 270; const m = { t: 30, r: 8, b: 30, l: 8 };
    const max = Math.max(1, ...serie.map((r) => r.ventes + Math.max(0, r.enLigne || 0)));
    const bw = (W - m.l - m.r) / serie.length;
    const y = (v) => H - m.b - v / max * (H - m.t - m.b);
    const COURT = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
    return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Ventes nettes par mois">
      <line x1="${m.l}" x2="${W - m.r}" y1="${H - m.b}" y2="${H - m.b}" stroke="#3a332e"/>
      ${serie.map((r, i) => { const w = Math.min(90, bw * 0.56); const x = m.l + i * bw + (bw - w) / 2; const mo = Number(r.mois.slice(4)); const lab = COURT[mo - 1] + (mo === 1 ? ' ' + r.mois.slice(0, 4) : '');
        const el = Math.max(0, r.enLigne || 0); const tot = r.ventes + el;
        return `<rect x="${x.toFixed(1)}" y="${y(r.ventes).toFixed(1)}" width="${w.toFixed(1)}" height="${(H - m.b - y(r.ventes)).toFixed(1)}" rx="3" fill="#C57B4E"><title>${esc(r.libelle || r.mois)} · sur place : ${esc(money(r.ventes))}</title></rect>
        ${el ? `<rect x="${x.toFixed(1)}" y="${y(tot).toFixed(1)}" width="${w.toFixed(1)}" height="${(y(r.ventes) - y(tot)).toFixed(1)}" rx="3" fill="#C9BBA8"><title>${esc(r.libelle || r.mois)} · en ligne : ${esc(money(el))}</title></rect>` : ''}
        <text x="${(x + w / 2).toFixed(1)}" y="${(y(tot) - 9).toFixed(1)}" text-anchor="middle" fill="#ECE4D7" font-size="13" font-family="Source Serif 4, Georgia, serif">${esc(money(tot))}</text>
        <text x="${(x + w / 2).toFixed(1)}" y="${H - m.b + 18}" text-anchor="middle" fill="#9C9187" font-size="12">${esc(lab)}</text>`; }).join('')}</svg>`;
  }

  // V6.9 (Val, 18 déc. 2026) : rapport financier, période au choix en mois entiers, à télécharger en PDF
  function pageRapport(q, moi) {
    const auj = L.today();
    const P = RP.periode(q, auj);
    const r = RP.calculer(feuille(), RP.enLigneParMois(db, P.de, P.a), P.de, P.a, auj);
    const choix = [];
    for (let m = P.de < '2026-08' ? P.de : '2026-08'; m <= auj.slice(0, 7); m = L.addDays(m + '-28', 5).slice(0, 7)) choix.push(m);
    const opts = (val) => choix.slice().reverse().map((m) => `<option value="${m}"${m === val ? ' selected' : ''}>${esc(RP.nomMois(m))}</option>`).join('');
    return page('Rapport financier', `<style>${RP.CSS}
      .rp-plages{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0}.rp-plages a{padding:6px 12px;border:1px solid #C9BBA8;border-radius:999px;text-decoration:none}
      .rp-plages a.on{background:#1A1714;color:#ECE4D7;border-color:#1A1714}.rp-choix{display:flex;flex-wrap:wrap;gap:8px;align-items:end;margin:6px 0 4px}
      main form.rp-envoi[method="post"]{display:flex!important}
      .rp-feuille{background:#fff;border-radius:12px;padding:20px 24px;margin-top:14px}</style>
      <p class="lbl">Rapport financier</p><h1>${esc(r.titre)}</h1>
      <div class="rp-outils">
        <div class="rp-plages">${RP.plages(auj).map((x) => `<a href="/equipe/rapport?plage=${x.cle}"${x.cle === P.cle ? ' class="on"' : ''}>${esc(x.nom)}</a>`).join('')}</div>
        <form class="rp-choix" method="get" action="/equipe/rapport"><label>De <select name="de">${opts(P.de)}</select></label><label>À <select name="a">${opts(P.a)}</select></label><button class="btn btn--line">Voir cette plage</button>
          <button type="button" class="btn" onclick="window.print()">Télécharger en PDF</button></form>
        <form method="post" action="/equipe/rapport/envoyer" class="rp-choix rp-envoi"><input type="hidden" name="de" value="${esc(P.de)}"><input type="hidden" name="a" value="${esc(P.a)}"><button class="btn btn--line">M’envoyer ce rapport en PDF</button></form>
        ${q.ok ? `<p class="ok">${esc(q.ok)}</p>` : ''}
        <p class="muted">Le rapport compte des mois entiers, parce que la paie se calcule par mois.</p>
      </div>
      <div class="rp-feuille">${RP.corps(r)}</div>
      ${moi && moi.role === 'admin' ? `<details class="rp-outils" style="margin-top:22px"><summary>Qui peut voir le rapport et se l’envoyer</summary>
        <p class="muted">Le rapport montre la paie de toute l’équipe. Seules ces adresses le voient et peuvent se l’envoyer, une fois connectées au tableau avec ce courriel. Le PDF du 1er de chaque mois part seulement à toi.</p>
        <ul>${RP.destinataires(db, ADMIN_COURRIEL()).map((c) => `<li>${esc(c)}${c === ADMIN_COURRIEL() ? ' (toi)' : ` <form method="post" action="/equipe/rapport/destinataires" style="display:inline"><input type="hidden" name="retirer" value="${esc(c)}"><button class="btn btn--line">Retirer</button></form>`}</li>`).join('')}</ul>
        <form method="post" action="/equipe/rapport/destinataires" class="rp-choix"><label>Ajouter un courriel <input type="email" name="ajouter" required></label><button class="btn">Ajouter</button></form></details>` : ''}`, { equipe: true });
  }

  function pageIndicateurs(q, moi) {
    const admin = moi && moi.role === 'admin';
    const P = periodeChoisie(q);
    const ac = activite(P.du, P.au); const ap = activite(P.pdu, P.pau);
    const av = activite(L.addDays(P.auj, 1), L.addDays(P.auj, 30));
    const st = ST.compter(db, P.du, P.au); const sp = ST.compter(db, P.pdu, P.pau);
    const F = feuille();
    // Journal du rapport (Square + caisse Shopify) : ventes nettes par jour et par catégorie
    const jours = F && Array.isArray(F.jours) ? F.jours.map((r) => { const o = { date: String(r.date || ''), ventes: nombre(r.ventes_nettes), clients: nombre(r.clients), soins: nombre(r.soins) }; CATS_J.forEach(([k]) => { o[k] = nombre(r[k]); }); return o; }).filter((r) => ISO.test(r.date)) : [];
    const dans = (du, au) => jours.filter((r) => r.date >= du && r.date <= au);
    // Dernier jour saisi dans le rapport (le Journal se remplit chaque nuit) : la comparaison s'arrête au même jour
    const saisis = dans(P.du, P.au).filter((r) => r.ventes || r.clients);
    const dernier = saisis.length ? saisis.map((r) => r.date).sort().pop() : null;
    const decal = dernier ? nbJours(P.du, dernier) : 0;
    const pDernier = dernier ? (P.compare.startsWith('le mois') ? memeJourMoisAvant(dernier) : L.addDays(P.pdu, decal - 1)) : null;
    const somme = (rows, k) => rows.reduce((t, r) => t + r[k], 0);
    const jc = dernier ? dans(P.du, dernier) : []; const jp = pDernier ? dans(P.pdu, pDernier) : [];
    const vC = somme(jc, 'ventes'); const vP = somme(jp, 'ventes');
    const cliC = somme(jc, 'clients'); const cliP = somme(jp, 'clients');
    const cumul = (rows, du) => { let s = 0; return rows.slice().sort((a, b) => (a.date < b.date ? -1 : 1)).map((r) => { s += r.ventes; return { jour: nbJours(du, r.date), v: s }; }); };
    const nbJ = Math.max(nbJours(P.du, P.auAffiche), nbJours(P.pdu, P.pau));
    const DEBUT = '202608'; // août 2026 : avant, les ventes Square mêlent Carbon Living et Ankhora
    const hist = F && Array.isArray(F.historique) ? F.historique.map((r) => ({ mois: moisCle(r.mois), libelle: libelleMois(r.mois, r.libelle), ventes: nombre(r.ventes_nettes), nbVentes: nombre(r.ventes), remplace: /^o/i.test(String(r.remplace || '')) })).filter((r) => r.mois && r.ventes && r.mois >= DEBUT) : [];
    const enLigne = {}; const enLigneDetail = {};
    const enLigneCL = {}; const detailCL = {};
    if (F && Array.isArray(F.en_ligne)) for (const r of F.en_ligne) { const k = moisCle(r.mois); if (k && k >= DEBUT) { enLigne[k] = (enLigne[k] || 0) + nombre(r.montant); enLigneDetail[k] = String(r.detail || ''); enLigneCL[k] = (enLigneCL[k] || 0) + nombre(r.montant); detailCL[k] = String(r.detail || ''); } }
    // V7.2 (Val, 21 déc. 2026) : les ventes en ligne d'ankhora.care (synchro Shopify, sans la caisse déjà dans le Sheet) s'ajoutent au Shopify de Carbon Living
    for (const [m, t] of Object.entries(RP.enLigneParMois(db, '2026-08', P.auj.slice(0, 7)))) {
      const k = m.replace('-', ''); if (!t || k < DEBUT) continue;
      enLigne[k] = (enLigne[k] || 0) + t;
      enLigneDetail[k] = [`ankhora.care ${money(t)}`, enLigneDetail[k] ? `Carbon Living : ${enLigneDetail[k]}` : ''].filter(Boolean).join(' · ');
    }
    const remplace = Object.fromEntries(hist.filter((h) => h.remplace).map((h) => [h.mois, h.ventes]));
    const mens = F && Array.isArray(F.mensuel) ? F.mensuel.map((r) => ({ mois: moisCle(r.mois), libelle: libelleMois(r.mois, r.libelle), clients: nombre(r.clients), soins: nombre(r.soins), ventes: nombre(r.ventes_nettes), carbon: nombre(r.carbon), ankhora: nombre(r.ankhora), soins_bio: nombre(r.soins_bio), salaires: nombre(r.salaires_soins), commissions: nombre(r.commissions), pourboires: nombre(r.pourboires_verses), total: nombre(r.total_paye) })).filter((r) => r.mois).map((r) => (remplace[r.mois] != null && r.ventes ? { ...r, ventesRapport: r.ventes, ventes: remplace[r.mois], square: true } : r)) : [];
    const moisDe = (du, au) => { const out = []; for (let m = du.slice(0, 7); m <= au.slice(0, 7); m = L.addDays(m + '-28', 5).slice(0, 7)) out.push(m.replace('-', '')); return out; };
    const mC = moisDe(P.du, P.au);
    // Historique Square (avant le rapport de gestion) + rapport : ventes nettes par mois, pour montrer la progression
    const serie = [...hist.filter((h) => !mens.some((r) => r.mois === h.mois && r.ventes)).map((h) => ({ mois: h.mois, libelle: h.libelle, ventes: h.ventes, source: 'square' })),
      ...mens.filter((r) => r.ventes).map((r) => ({ mois: r.mois, libelle: r.libelle, ventes: r.ventes, source: r.square ? 'square' : 'rapport' }))]
      .map((r) => ({ ...r, enLigne: Math.max(0, enLigne[r.mois] || 0) })).sort((a, b) => (a.mois < b.mois ? -1 : 1));
    const mensC = mens.filter((r) => mC.includes(r.mois));
    const tot = (rows, k) => rows.reduce((t, r) => t + (r[k] || 0), 0);
    const masse = (rows) => { const v = tot(rows, 'ventes'); return v ? (tot(rows, 'salaires') + tot(rows, 'commissions')) / v : null; };
    // V8 (Val, 22 déc. 2026) : la paie se compare aux ventes totales (sur place + en ligne), et chaque catégorie montre sa part des ventes totales
    const masseT = (rows) => { const v = rows.reduce((t, r) => t + (r.ventes || 0) + (enLigne[r.mois] || 0), 0); return v ? (tot(rows, 'salaires') + tot(rows, 'commissions')) / v : null; };
    const partDe = (x, T) => (T && x ? `<br><span class="cmp">${Math.round((x / T) * 100)} %</span>` : '');
    const paieBrut = F && Array.isArray(F.paie) ? F.paie.map((r) => ({ mois: moisCle(r.mois), personne: String(r.personne || ''), jours: nombre(r.jours), salaire: nombre(r.salaire), soins: nombre(r.soins), ajustement: nombre(r.ajustement), commission: nombre(r.commission), pourboires: nombre(r.pourboires), total: nombre(r.total) })).filter((r) => mC.includes(r.mois)) : [];
    const paieP = {};
    for (const r of paieBrut) { const x = paieP[r.personne] || (paieP[r.personne] = { personne: r.personne, jours: 0, salaire: 0, soins: 0, ajustement: 0, commission: 0, pourboires: 0, total: 0 }); for (const k of ['jours', 'salaire', 'soins', 'ajustement', 'commission', 'pourboires', 'total']) x[k] += r[k]; }
    const paie = Object.values(paieP).filter((r) => r.total > 0).sort((a, b) => b.total - a.total);
    const libMois = mC.length === 1 ? moisNom(mC[0].slice(0, 4) + '-' + mC[0].slice(4)) : `${moisNom(mC[0].slice(0, 4) + '-' + mC[0].slice(4))} à ${moisNom(mC[mC.length - 1].slice(0, 4) + '-' + mC[mC.length - 1].slice(4))}`;

    const card = (lbl, big, cmp) => `<div class="card"><div class="lbl">${lbl}</div><div class="big serif">${big}</div><div class="cmp">${cmp}</div></div>`;
    const nb = (x) => String(Math.round(x || 0));
    const un = (x) => (Math.round((x || 0) * 10) / 10).toLocaleString('fr-CA');
    const courte = (d) => L.longDate(d).replace(/^\S+ /, '');
    const auj = P.auj; const mAuj = auj.slice(0, 7); const mPrec = L.addDays(mAuj + '-01', -1).slice(0, 7);
    const lien = (du, au) => `/equipe/indicateurs?du=${du}&au=${au}`;
    const presets = [
      ['Ce mois-ci', `/equipe/indicateurs?mois=${mAuj}`, P.moisEntier && P.du.slice(0, 7) === mAuj],
      ['Mois précédent', `/equipe/indicateurs?mois=${mPrec}`, P.moisEntier && P.du.slice(0, 7) === mPrec],
      ['30 derniers jours', lien(L.addDays(auj, -29), auj), false],
      ['3 derniers mois', lien(memeJourMoisAvant(memeJourMoisAvant(memeJourMoisAvant(auj))), auj), false],
      ['Depuis septembre 2026', lien('2026-09-01', auj), false],
    ];
    const lead = dernier
      ? `Du <b>${esc(courte(P.du))}</b> au <b>${esc(courte(dernier))}</b>, les ventes nettes sont de <b>${esc(money(vC))}</b>${vP ? `, soit ${vC >= vP ? `<b>${Math.round((vC / vP - 1) * 100)} %</b> de plus que` : `<b>${Math.round((1 - vC / vP) * 100)} %</b> de moins que`} ${P.compare.startsWith('le mois') ? 'le mois d’avant à la même date' : 'la période précédente'} (<b>${esc(money(vP))}</b> du ${esc(courte(P.pdu))} au ${esc(courte(pDernier))})` : ''}.`
      : `Du <b>${esc(courte(P.du))}</b> au <b>${esc(courte(P.au))}</b>, comparé à ${esc(P.compare)} (${esc(courte(P.pdu))} au ${esc(courte(P.pau))}).`;
    const occCard = (lbl, a, b, detail) => card(lbl, pct(a), `${detail}${b != null ? ` · avant ${pct(b)}` : ''}`);
    const stLignes = ST.ORDRE.map((k) => ({ nom: ST.ST[k], v: st.stations[k], p: sp.stations[k] })).filter((l) => l.v || l.p).sort((x, y) => y.v - x.v);
    const catsJ = CATS_J.map(([k, nom]) => ({ nom, v: somme(jc, k), p: somme(jp, k) })).filter((l) => l.v || l.p);
    const profs = ['decouverte', 'exploration', 'signature', 'immersion', 'vip'];
    const sv = synchro.ventes;
    const cmd = V.periode(db, P.du, P.au);
    // V7.2 : commandes en ligne d'ankhora.care de la période, montrées dans Ventes (elles ne sont pas dans le Sheet)
    const akC = cmd.filter((v) => v.canal === 'en ligne'); const akP = V.periode(db, P.pdu, P.pau).filter((v) => v.canal === 'en ligne');
    const akT = akC.reduce((t, v) => t + v.sous_total, 0); const akTP = akP.reduce((t, v) => t + v.sous_total, 0);
    const akEtat = shopify.ankhora.configured() ? etatSynchro('ankhora') + (sv && sv.err ? ` · <span class="err">ventes : erreur — ${esc(sv.err)}</span>` : '')
      : `<span class="err">pas branché</span> (variables vides dans Render : ${['SHOPIFY_SHOP', 'SHOPIFY_CLIENT_ID', 'SHOPIFY_CLIENT_SECRET'].filter((x) => !(process.env[x] || '').trim()).join(', ')})`;
    // V8 (Val, 22 déc. 2026) : en haut, seulement le total des ventes en ligne (ankhora.care + parcours Ankhora vendus sur le Shopify de Carbon Living) ;
    // le détail des deux boutiques est dans « Détail des ventes Shopify », fermé en bas de la page.
    const mCL = moisDe(P.du, P.au).filter((k) => enLigneCL[k]);
    const clT = mCL.reduce((t, k) => t + enLigneCL[k], 0);
    const akBloc = `<h3 class="serif">Ventes en ligne</h3>
        <div class="cards">${card('Ventes en ligne', esc(money(akT + clT)), `ankhora.care ${esc(money(akT))} (${akC.length} commande${akC.length > 1 ? 's' : ''}) · Shopify Carbon Living ${esc(money(clT))}${mCL.length > 1 || (mCL.length && !P.moisEntier) ? ' (mois entiers)' : ''}<br>${ecartAk(akT, akTP, money)} sur ankhora.care · détail en bas de la page`)}</div>`;
    const clDetail = mCL.length ? `<h4 style="margin:14px 0 6px">Shopify Carbon Living · parcours Ankhora</h4><ul>${mCL.map((k) => `<li>${esc(moisNom(k.slice(0, 4) + '-' + k.slice(4)))} : <b>${money2(enLigneCL[k])}</b>${detailCL[k] ? ' · ' + esc(detailCL[k]) : ''}</li>`).join('')}</ul><p class="note">Totaux du mois, avant taxes, mis à jour chaque soir par le rapport de gestion.</p>` : '';
    const CMD_VISIBLES = 6;
    const ligneCmd = (v) => `<details class="cmd"><summary><span><b>${esc(v.numero)}</b> · ${esc(v.client || 'Client')} <span class="pill">${v.canal === 'caisse' ? 'Caisse' : 'En ligne'}</span></span><span>${esc(heureLocale(v.cree_le.replace('T', ' ').replace('Z', '')))} · <b>${money2(v.sous_total)}</b>${v.rembourse ? ` <span class="down">remboursé ${money2(v.rembourse)}</span>` : ''}</span></summary>
          <ul>${v.lignes.map((l) => `<li>${l.quantite} × ${esc(l.titre)}${l.variante ? ' · ' + esc(l.variante) : ''} (${esc(l.categorie)}) · ${money2(l.montant)}</li>`).join('')}</ul></details>`;

    return page('Indicateurs', `<style>
      .ak{--carbon:#1A1714;--basalt:#2C2724;--linen:#ECE4D7;--ember:#C57B4E;--copper:#B07A55;--stone:#7A716A;--sand:#C9BBA8;background:var(--carbon);color:var(--linen);border-radius:14px;padding:clamp(18px,4vw,44px);display:flex;flex-direction:column;gap:44px;margin:0 calc(-1 * clamp(0px,2vw,24px))}
      .ak .serif{font-family:"Source Serif 4",Georgia,serif;font-weight:400}
      .ak header{display:flex;flex-direction:column;gap:14px}
      .ak .logo{height:40px;width:auto;align-self:flex-start}
      .ak .kicker{font-size:11px;letter-spacing:.28em;text-transform:uppercase;color:var(--sand);margin:0}
      .ak h1{font-size:clamp(30px,5vw,46px);line-height:1.05;margin:0;color:var(--linen);text-transform:none}
      .ak .lead{font-size:16px;line-height:1.55;max-width:46em;margin:0;color:var(--sand)}.ak .lead b{color:var(--linen);font-weight:600}
      .ak .rule{height:1px;background:linear-gradient(90deg,var(--copper),transparent);border:0;margin:0}
      .ak h2{font-size:26px;margin:0 0 6px;color:var(--linen)}.ak h3{font-size:20px;margin:28px 0 10px;color:var(--linen)}
      .ak .sub{font-size:13px;color:var(--stone);margin:0 0 16px;line-height:1.5}
      .ak .cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:14px}
      .ak .card{background:var(--basalt);border:1px solid #3a332e;border-radius:12px;padding:18px 20px;margin:0;box-shadow:none}
      .ak .card .lbl{font-size:11px;letter-spacing:.16em;text-transform:uppercase;color:var(--sand)}
      .ak .card .big{font-size:36px;line-height:1.1;margin:10px 0 6px;font-variant-numeric:tabular-nums;color:var(--linen)}
      .ak .card .cmp,.ak .cmp{font-size:13px;color:var(--stone);font-variant-numeric:tabular-nums;line-height:1.45}
      .ak .card.fort{border-color:var(--copper)}
      .ak .up{color:#D9A27C;font-weight:600}.ak .down{color:#9E8A80;font-weight:600}
      .ak .tw{overflow-x:auto}
      .ak table{border:0;border-radius:0;box-shadow:none;overflow:visible;border-collapse:collapse;width:100%;font-size:14px;font-variant-numeric:tabular-nums;background:transparent;margin:0}
      .ak th{text-align:right;font-weight:500;color:var(--sand);font-size:11px;letter-spacing:.1em;text-transform:uppercase;padding:8px 10px;border-bottom:1px solid var(--copper);white-space:nowrap;background:transparent}
      .ak td{text-align:right;padding:8px 10px;border-bottom:1px solid #332c27;white-space:nowrap;color:var(--linen);background:transparent}
      .ak th:first-child,.ak td:first-child{text-align:left}
      .ak tr.tot td{color:var(--ember);font-weight:600;border-top:1px solid var(--copper)}
      .ak td.zero{color:#4a413b}
      .ak .legend{display:flex;flex-wrap:wrap;gap:16px;font-size:12px;color:var(--sand);margin-bottom:10px}
      .ak .legend i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:6px;vertical-align:-1px}
      .ak .bars{display:flex;flex-direction:column;gap:10px}
      .ak .bar{display:grid;grid-template-columns:minmax(150px,220px) 1fr 90px minmax(120px,190px);gap:12px;align-items:center;font-size:14px}
      .ak .bl{color:var(--linen)}.ak .bar b{text-align:right;font-variant-numeric:tabular-nums;font-weight:500}
      .ak .bt{position:relative;height:12px;background:#241f1c;border-radius:6px}
      .ak .bt i{position:absolute;inset:0 auto 0 0;background:linear-gradient(90deg,var(--copper),var(--ember));border-radius:6px}
      .ak .bt em{position:absolute;top:-3px;bottom:-3px;width:2px;background:var(--sand);opacity:.7}
      .ak .bc{font-size:12px;color:var(--stone)}
      @media (max-width:640px){.ak .bar{grid-template-columns:1fr 70px}.ak .bt{grid-column:1 / -1;order:3}.ak .bc{grid-column:1 / -1;order:4}}
      .ak .note,.ak .msg{font-size:12px;color:var(--stone);margin:10px 0 0;line-height:1.5}
      .ak .nav{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
      .ak .nav a,.ak .nav button{border:1px solid var(--copper);color:var(--linen);background:transparent;border-radius:999px;padding:6px 14px;text-decoration:none;cursor:pointer;font:inherit;font-size:13px;margin:0}
      .ak .nav a.on{background:var(--copper);color:var(--carbon)}
      .ak .nav button{background:var(--ember);border-color:var(--ember);color:var(--carbon)}
      .ak .plage{display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end;margin:0}
      .ak .plage label{display:flex;flex-direction:column;gap:4px;font-size:11px;letter-spacing:.12em;text-transform:uppercase;color:var(--sand);margin:0;font-weight:400}
      .ak .plage input{background:var(--basalt);color:var(--linen);border:1px solid #4a413b;border-radius:8px;padding:7px 10px;font:inherit;font-size:14px;margin:0;width:auto;color-scheme:dark}
      .ak details.cmd{border-top:1px solid #332c27;padding:8px 0}.ak details.cmd summary{cursor:pointer;display:flex;gap:10px;flex-wrap:wrap;justify-content:space-between;color:var(--linen)}
      .ak details.cmd ul{margin:6px 0 0 16px;font-size:14px;color:var(--sand)}.ak .pill{background:#3a332e;color:var(--sand)}
      .ak details.plus>summary{cursor:pointer;color:var(--sand);font-size:14px}
      .ak footer{font-size:12px;color:var(--stone);display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px;border-top:1px solid #332c27;padding-top:16px}
      .ak footer .sig{letter-spacing:.2em;text-transform:uppercase;color:var(--copper)}
      .ak .verrou{border:1px dashed #4a413b;border-radius:12px;padding:16px 18px;color:var(--sand);font-size:14px;line-height:1.55;margin:0}
    </style>
    <div class="ak">
      <header>
        <img class="logo" src="https://cdn.shopify.com/s/files/1/0705/4894/7114/files/Logo-Ankhora-blanc.png?v=1778054146&width=440" alt="Ankhora" onerror="this.remove()">
        <p class="kicker">Indicateurs · Lac-Brome</p>
        <h1 class="serif">${esc(P.titre)}</h1>
        <p class="lead">${lead}</p>
        <div class="nav">${presets.map(([t, h, on]) => `<a href="${h}" class="${on ? 'on' : ''}">${t}</a>`).join('')}<button type="button" onclick="window.print()">Télécharger en PDF</button></div>
        <form class="plage" method="get" action="/equipe/indicateurs">
          <label>Du<input type="date" name="du" value="${P.du}" required></label>
          <label>Au<input type="date" name="au" value="${P.auAffiche}" required></label>
          <div class="nav"><button>Voir cette période</button></div>
        </form>
        <hr class="rule">
      </header>

      <section>
        <h2 class="serif">Ventes</h2>
        <p class="sub">Ventes nettes du rapport de gestion : Square et caisse Shopify ensemble pendant décembre, puis Shopify seulement. Le rapport se remplit chaque nuit : les ventes d’aujourd’hui arrivent demain matin. Comparé à ${esc(P.compare)}, jusqu’au même jour.</p>
        ${dernier ? `<div class="cards">
          ${card('Ventes nettes à date', esc(money(vC)), ecartAk(vC, vP, money))}
          ${card('Clients (rapport)', nb(cliC), ecartAk(cliC, cliP, nb))}
          ${card('Ventes par client', cliC ? esc(money(vC / cliC)) : '—', cliP ? `avant ${esc(money(vP / cliP))}` : '')}
          ${card('Ventes par jour ouvert', ac.joursOuverts ? esc(money(vC / Math.max(1, activite(P.du, dernier).joursOuverts))) : '—', `${activite(P.du, dernier).joursOuverts} jours ouverts`)}
        </div>
        <h3 class="serif">Ventes cumulées, jour après jour</h3>
        <div class="legend"><span><i style="background:#C57B4E"></i>Période choisie</span><span><i style="background:#7A716A"></i>Comparaison</span></div>
        ${svgCumul(cumul(jc, P.du), cumul(dans(P.pdu, P.pau), P.pdu), nbJ)}
        ${catsJ.length ? `<h3 class="serif">Par catégorie</h3>${barres(catsJ, money)}` : ''}`
        : `<p class="verrou">Aucune vente reçue du rapport de gestion pour cette période. Les ventes arrivent chaque nuit depuis le Google Sheet, une fois son petit script installé.</p>`}
        ${akBloc}
      </section>

      <section>
        <h2 class="serif">Occupation</h2>
        <p class="sub">Calculée sur les jours ouverts (journées bloquées exclues) : ${ac.places} places par jour, ${ac.nEsp} espaces de soin nocturne par nuit, et pour les soins ${capacites().c90} soins de 90 min ou ${capacites().c45} de 45 min par jour (capacités modifiables dans Parcours et Soins). La moyenne est celle des trois taux.${P.du < '2026-12-01' ? ' <b>Avant décembre 2026</b>, les clients viennent de l’ancien tableau RÉSERVATION, mais les soins et les nuits ne sont pas dans le système : leurs taux sont sous-estimés.' : ''}</p>
        <div class="cards">
          ${card('Clients en parcours', nb(ac.clients), ecartAk(ac.clients, ap.clients, nb) + (ac.histo ? `<br>dont ${ac.histo} de l’ancien tableau` : ''))}
          ${occCard('Places occupées', ac.occ.places, ap.occ.places, `${ac.clients} sur ${ac.joursOuverts * ac.places} places · ${ac.joursOuverts} jours`)}
          ${occCard('Soins de bio-optimisation', ac.occ.soins, ap.occ.soins, `${ac.soins} soins dont ${ac.soins90} de 90 min`)}
          ${occCard('Soins nocturnes', ac.occ.nuits, ap.occ.nuits, `${ac.nuits} nuit${ac.nuits > 1 ? 's' : ''} sur ${ac.joursOuverts * ac.nEsp}`)}
          <div class="card fort"><div class="lbl">Occupation moyenne</div><div class="big serif">${pct(ac.occ.moyenne)}</div><div class="cmp">avant ${pct(ap.occ.moyenne)}</div></div>
          ${card('Soins achetés en plus', nb(ac.ajouts), `valeur ${esc(money(ac.valAjouts))} avant taxes<br>${ecartAk(ac.ajouts, ap.ajouts, nb)}`)}
          ${card('Soins échangés contre une station', nb(ac.echanges), `valeur ${esc(money(ac.valEchanges))} avant taxes (supplément payé)<br>${ecartAk(ac.echanges, ap.echanges, nb)}`)}
        </div>
        <h3 class="serif">Déjà réservé · 30 prochains jours</h3>
        <p class="sub">Du ${esc(courte(L.addDays(auj, 1)))} au ${esc(courte(L.addDays(auj, 30)))} : réservations en ligne, au téléphone et sur place.</p>
        <div class="cards">
          ${card('Clients réservés', nb(av.clients), `${av.joursOuverts} jours ouverts`)}
          ${occCard('Places', av.occ.places, null, `${av.clients} sur ${av.joursOuverts * av.places}`)}
          ${occCard('Soins', av.occ.soins, null, `${av.soins} soins dont ${av.soins90} de 90 min`)}
          ${occCard('Soins nocturnes', av.occ.nuits, null, `${av.nuits} sur ${av.joursOuverts * av.nEsp}`)}
          <div class="card fort"><div class="lbl">Occupation moyenne</div><div class="big serif">${pct(av.occ.moyenne)}</div><div class="cmp">des trois taux</div></div>
        </div>
      </section>

      <section>
        <h2 class="serif">Les technologies, station par station</h2>
        <div class="cards" style="margin-bottom:22px">
          ${card('Passages en station', nb(st.total), ecartAk(st.total, sp.total, nb))}
          ${card('Clients comptés', nb(st.visites), 'dont les stations sont connues')}
          ${card('Stations par client', st.visites ? un(st.total / st.visites) : '—', sp.visites ? `avant ${un(sp.total / sp.visites)}` : '')}
        </div>
        <p class="sub">Chaque parcours compte ses stations selon l’état et la profondeur ; l’Immersion ajoute les 2 stations NOVA saisies par l’accueil. Le trait clair marque la période de comparaison.</p>
        ${stLignes.length ? barres(stLignes, nb) : '<p class="msg">Aucun passage en station pour cette période.</p>'}
        ${(() => { const np = st.nonPrecise; const anc = Object.entries(np.anciens).map(([c, n]) => `${n} ${esc((ST.ANCIENS[c] || { nom: c }).nom)}`); const l = [np.nova ? `${np.nova} Immersion${np.nova > 1 ? 's' : ''} sans stations NOVA saisies` : '', np.etat ? `${np.etat} parcours sans état choisi` : '', np.autres ? `${np.autres} visite${np.autres > 1 ? 's' : ''} Momentum, Living ou autre` : '', anc.length ? `anciens forfaits aux stations choisies sur place : ${anc.join(', ')}` : ''].filter(Boolean); return l.length ? `<p class="note">Pas compté dans les stations : ${l.join(' · ')}.</p>` : ''; })()}
        ${Object.keys(st.anciens).length ? `<h3 class="serif">Anciens forfaits</h3>
        <div class="tw"><table><thead><tr><th>Forfait</th><th>Visites</th><th>Stations comptées</th></tr></thead><tbody>
          ${Object.entries(st.anciens).sort((a, b) => b[1] - a[1]).map(([c, n]) => { const a = ST.ANCIENS[c]; return `<tr><td>${esc(a ? a.nom : c)}</td><td>${n}</td><td>${a && a.st ? esc(Object.entries(a.st).map(([k, f]) => (f < 1 ? Math.round(f * 100) + ' % ' : '') + ST.ST[k]).join(' + ')) + (a.aConfirmer ? ' <span class="cmp">(à confirmer)</span>' : '') : '<span class="cmp">choisies sur place, non suivies</span>'}</td></tr>`; }).join('')}
        </tbody></table></div><p class="note">Septembre à novembre 2026 : visites relevées dans l’ancien tableau RÉSERVATION. Depuis décembre : réservations du système.</p>` : ''}
        <h3 class="serif">Parcours par état et profondeur</h3>
        <div class="tw"><table><thead><tr><th>État</th>${profs.map((p) => `<th>${ST.NOM_PROF[p]}</th>`).join('')}<th>Total</th></tr></thead><tbody>
          ${ST.ETATS.map((e) => { const r = st.matrice[e] || {}; const t = profs.reduce((s, p) => s + (r[p] || 0), 0); return `<tr><td>${esc(e)}</td>${profs.map((p) => `<td class="${r[p] ? '' : 'zero'}">${r[p] || 0}</td>`).join('')}<td><b>${t}</b></td></tr>`; }).join('')}
          <tr class="tot"><td>Total</td>${profs.map((p) => `<td>${ST.ETATS.reduce((s, e) => s + ((st.matrice[e] || {})[p] || 0), 0)}</td>`).join('')}<td>${ST.ETATS.reduce((s, e) => s + profs.reduce((t, p) => t + ((st.matrice[e] || {})[p] || 0), 0), 0)}</td></tr>
        </tbody></table></div>
      </section>

      ${blocRessentiIndicateurs(P.du, P.au)}

      ${admin ? `<section>
        <h2 class="serif">Rentabilité et paie · ${esc(libMois)}</h2>
        <p class="sub">Tiré du rapport de gestion (Google Sheet), reçu chaque nuit${F && F.recu_le ? ` · dernière réception : ${esc(heureLocale(F.recu_le))}` : ''}. La paie se calcule par mois : la période choisie couvre ${mC.length > 1 ? 'ces mois' : 'ce mois'}. Visible seulement par l’administratrice.</p>
        ${mensC.length ? `<div class="cards">
          ${card('Ventes nettes sur place', esc(money(tot(mensC, 'ventes'))), mC.includes(auj.slice(0, 7).replace('-', '')) ? 'mois en cours : à date' : '')}
          ${card('Ventes en ligne', esc(money(mC.reduce((t, k) => t + (enLigne[k] || 0), 0))), esc(mC.map((k) => enLigneDetail[k]).filter(Boolean).join(' · ') || 'ankhora.care et Shopify Carbon Living, prépayé'))}
          ${card('Total à payer', esc(money(tot(mensC, 'total'))), 'salaires, soins, commissions et pourboires')}
          ${card('Paie / ventes totales', pct(masseT(mensC)), 'salaires, soins et commissions (sans les pourboires) sur les ventes sur place et en ligne')}
          ${card('Ventes par client', tot(mensC, 'clients') ? esc(money(tot(mensC, 'ventes') / tot(mensC, 'clients'))) : '—', `${nb(tot(mensC, 'clients'))} clients`)}
        </div>` : '<p class="verrou">Rien reçu du Google Sheet pour ces mois. Une fois le script installé, ces chiffres arrivent chaque nuit.</p>'}
        ${paie.length ? `<h3 class="serif">Qui a gagné quoi</h3>
        <div class="tw"><table><thead><tr><th>Personne</th><th>Jours</th><th>Salaire accueil</th><th>Soins</th><th>Ajustement</th><th>Commission</th><th>Pourboires</th><th>Total</th></tr></thead><tbody>
          ${paie.map((r) => `<tr><td>${esc(r.personne)}</td><td>${nb(r.jours)}</td><td>${money2(r.salaire)}</td><td>${money2(r.soins)}</td><td>${money2(r.ajustement)}</td><td>${money2(r.commission)}</td><td>${money2(r.pourboires)}</td><td><b>${money2(r.total)}</b></td></tr>`).join('')}
          <tr class="tot"><td>Total</td><td></td>${['salaire', 'soins', 'ajustement', 'commission', 'pourboires', 'total'].map((k) => `<td>${money2(paie.reduce((s, r) => s + r[k], 0))}</td>`).join('')}</tr></tbody></table></div>
          <p class="note">Mélanie : salaire fixe de 2 000 $ par mois (ses soins sont inclus) et 15 % des ventes Carbon. 2e à l’accueil : 18 $/h, max 125 $ par jour. Soins payés à la massothérapeute : 55 $ (45 min), 110 $ crânio 90, 100 $ neuro 90.</p>` : ''}
        ${serie.length > 1 ? `<h3 class="serif">La progression, mois après mois</h3>
        <div class="legend"><span><i style="background:#C57B4E"></i>Ventes sur place</span><span><i style="background:#C9BBA8"></i>Ventes en ligne · promos et parcours prépayés</span></div>
        ${svgMois(serie)}` : ''}
        ${mens.some((r) => r.ventes) ? `<h3 class="serif">Mois par mois</h3>
        <div class="tw"><table><thead><tr><th>Mois</th><th>Clients</th><th>Soins</th><th>Soins / clients</th><th>Ventes sur place</th><th>En ligne</th><th>Total</th><th>Carbon</th><th>Ankhora</th><th>Soins bio</th><th>Repas, bistro, autres</th><th>Ventes / client</th><th>Salaires, commissions et pourboires</th><th>Paie / ventes totales</th></tr></thead><tbody>
          ${hist.filter((h) => !mens.some((r) => r.mois === h.mois && r.ventes)).sort((a, b) => (a.mois < b.mois ? -1 : 1)).map((h) => { const T = h.ventes + (enLigne[h.mois] || 0); return `<tr><td>${esc(h.libelle || h.mois)}</td><td class="zero">—</td><td class="zero">—</td><td class="zero">—</td><td>${money(h.ventes)}</td><td>${enLigne[h.mois] ? money(enLigne[h.mois]) + partDe(enLigne[h.mois], T) : '—'}</td><td><b>${money(T)}</b></td><td class="zero">—</td><td class="zero">—</td><td class="zero">—</td><td class="zero">—</td><td class="zero">—</td><td class="zero">—</td><td class="zero">—</td></tr>`; }).join('')}
          ${mens.filter((r) => r.ventes).map((r) => { const T = r.ventes + (enLigne[r.mois] || 0); const autres = r.ventes - r.carbon - r.ankhora - r.soins_bio; return `<tr><td>${esc(r.libelle || r.mois)}${r.mois === auj.slice(0, 7).replace('-', '') ? ' <span class="cmp">(à date)</span>' : ''}</td><td>${nb(r.clients)}</td><td>${nb(r.soins)}</td><td>${r.clients ? pct(r.soins / r.clients) : '—'}</td><td>${money(r.ventes)}</td><td>${enLigne[r.mois] ? money(enLigne[r.mois]) + partDe(enLigne[r.mois], T) : '—'}</td><td><b>${money(T)}</b></td><td>${money(r.carbon)}${partDe(r.carbon, T)}</td><td>${money(r.ankhora)}${partDe(r.ankhora, T)}</td><td>${money(r.soins_bio)}${partDe(r.soins_bio, T)}</td><td>${money(Math.max(0, autres))}${partDe(Math.max(0, autres), T)}</td><td>${r.clients ? money(r.ventes / r.clients) : '—'}</td><td>${money(r.total)}</td><td>${pct(masseT([r]))}</td></tr>`; }).join('')}
        </tbody></table></div><p class="note">Depuis août 2026. Le pourcentage sous chaque montant est sa part des ventes totales (sur place + en ligne). Soins / clients : la part des clients qui ont pris un soin de bio-optimisation. Repas, bistro, autres : repas, bistro et petits achats, moins les remises. Salaires, commissions et pourboires : tout ce qui est payé à l’équipe dans le mois (salaires d’accueil, soins payés aux thérapeutes, commissions, pourboires). Paie / ventes totales : salaires, soins et commissions (sans les pourboires, payés par les clients) divisés par les ventes totales ; c’est la part de chaque dollar vendu qui sert à payer l’équipe. Août vient de Square, sans les produits Carbon ni les montants libres sans nom ; il n’a pas de clients ni de paie. « En ligne » : commandes en ligne d’ankhora.care, plus les promos et parcours Ankhora vendus sur le Shopify de Carbon Living, comptés dans le mois de la vente. Les 7 et 8 novembre (bootcamp) appartiennent à Carbon Living et ne sont pas comptés.</p>` : ''}
      </section>` : ''}

      <section>
        <details class="plus"><summary>Détail des ventes Shopify de la période : ankhora.care (${cmd.length}) et Carbon Living${sv ? ` · mise à jour ${esc(sv.quand)}` : ''}</summary>
        <h4 style="margin:14px 0 6px">ankhora.care</h4>
        ${cmd.slice(0, CMD_VISIBLES).map(ligneCmd).join('') || '<p class="msg">Aucune commande Shopify pour cette période.</p>'}
        ${cmd.length > CMD_VISIBLES ? `<details class="plus"><summary>Voir les ${cmd.length - CMD_VISIBLES} autres commandes</summary>${cmd.slice(CMD_VISIBLES).map(ligneCmd).join('')}</details>` : ''}
        ${clDetail}
          <form method="post" action="/equipe/indicateurs/maj" class="nav" style="margin-top:12px"><button>Relire les commandes Shopify</button></form></details>
      </section>

      <footer><span class="sig">Rien à prouver</span><span>Réservations, soins et stations : en direct · ventes et paie : rapport de gestion, chaque nuit</span></footer>
    </div>`, { equipe: true });
  }
  // ---------- Calendrier des opérations et soins nocturnes ----------
  const ETAT_COURT = { 'Clarté mentale': 'Clarté', 'Recharge & Vitalité': 'Recharge', 'Calme & Régulation': 'Calme', 'Ancrage & Équilibre': 'Ancrage', 'Optimisation & Performance': 'Performance' };
  const PROD_COURT = (n) => String(n || '').replace(/^Parcours\s+/i, '').replace(/^VIP.*$/, 'VIP').replace(/\s*\(.*\)$/, '');
  function lundi(iso) { const w = L.weekday(iso); return L.addDays(iso, -((w + 6) % 7)); }
  function donneesJour(date) {
    const rows = db.prepare(`SELECT r.*, p.nom produit_nom, p.compte_place, p.nuit, e.nom espace_nom FROM reservations r JOIN produits p ON p.handle = r.produit
      LEFT JOIN espaces e ON e.id = r.espace_id WHERE r.date = ? AND r.statut = 'confirmee' ORDER BY r.cree_le`).all(date);
    const soins = db.prepare(`SELECT type, duree FROM soins WHERE date = ? AND statut = 'confirme'`).all(date);
    const departs = db.prepare(`SELECT r.nom, e.nom espace_nom, p.nom produit_nom FROM reservations r JOIN espaces e ON e.id = r.espace_id JOIN produits p ON p.handle = r.produit WHERE r.date = ? AND r.statut = 'confirmee'`).all(L.addDays(date, -1));
    return { rows, soins, departs };
  }
  const CSS_CAL = `<style>
    .cal-nav{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin:10px 0 18px}
    .cal{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:8px}
    .cal-h{font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:#7A716A;padding:0 4px}
    .cal-d{display:block;text-decoration:none;color:#1A1714;background:#fff;border:1px solid #D9CDBB;border-radius:12px;padding:8px 9px;min-height:118px;font-size:12.5px;line-height:1.35}
    .cal-d:hover{border-color:#1A1714}
    .cal-d.today{box-shadow:inset 0 0 0 2px #C57B4E}
    .cal-d.ferme{background:#F2EEE8;color:#7A716A}
    .cal-d.passe{opacity:.55}
    .cal-n{display:flex;justify-content:space-between;align-items:baseline;margin-bottom:4px}
    .cal-n b{font-family:'Source Serif 4',Georgia,serif;font-weight:400;font-size:19px}
    .cal-c{font-weight:600;font-size:11px;padding:1px 7px;border-radius:999px;background:#ECE4D7}
    .cal-c.plein{background:#1A1714;color:#fff}
    .cal-l{margin:1px 0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .cal-nuit{margin-top:4px;display:flex;gap:3px;align-items:center;flex-wrap:wrap;font-size:11px;color:#2C2724}
    .dot{width:9px;height:9px;border-radius:50%;border:1px solid #2C2724;display:inline-block}
    .dot.on{background:#C57B4E;border-color:#C57B4E}
    .cal-s{font-size:11px;color:#7A716A}
    .cal-dep{font-size:11px;color:#7A716A}
    .cal-op{margin-top:4px;font-size:11.5px;line-height:1.3;padding:3px 7px;border-radius:7px;background:#1F2B27;border-left:3px solid #7FB3A0;color:#E6F0EC}
    .cal-op--n{font-style:italic}
    .noc{overflow-x:auto;border:1px solid #D9CDBB;border-radius:12px;background:#fff}
    .noc table{border-collapse:collapse;font-size:12px;min-width:100%}
    .noc th,.noc td{border-bottom:1px solid #ECE4D7;border-right:1px solid #ECE4D7;padding:6px 5px;text-align:center;white-space:nowrap}
    .noc th:first-child,.noc td:first-child{position:sticky;left:0;background:#fff;text-align:left;font-weight:600;z-index:1}
    .noc td.pris{background:#F6E7DC}
    .noc td.pris a{color:#1A1714;text-decoration:none}
    .noc td.ferme{background:#F2EEE8}
    .noc .taux{font-weight:600}
    .kpis{display:flex;gap:10px;flex-wrap:wrap;margin:8px 0 16px}
    .kpi{background:#fff;border:1px solid #D9CDBB;border-radius:12px;padding:10px 14px;min-width:140px}
    .kpi b{display:block;font-family:'Source Serif 4',Georgia,serif;font-weight:400;font-size:26px}
    @media (max-width:760px){.cal{grid-template-columns:1fr 1fr}.cal-h{display:none}.cal-d{min-height:0}}
  </style>`;
  // ---------- V6.2 : opérations du jour (ramonage, grand ménage, livraison…) ----------
  const opsJour = (d) => db.prepare("SELECT * FROM operations WHERE date = ? ORDER BY COALESCE(NULLIF(heure, ''), '99'), id").all(d);
  const opsDates = (du, au) => { const m = {}; for (const r of db.prepare('SELECT date, COUNT(*) n FROM operations WHERE date >= ? AND date <= ? GROUP BY date').all(du, au)) m[r.date] = r.n; return m; };
  const heureOp = (h) => (h ? esc(String(h).replace(/^0(\d)/, '$1').replace(':', ' h ').replace(/ h 00$/, ' h')) : '');
  function blocOperations(date, note) {
    const ops = opsJour(date);
    const cartes = ops.map((o) => `<div class="op"><div class="op-h">${o.heure ? heureOp(o.heure) : 'Toute la journée'}</div><div class="op-t"><b>${esc(o.titre)}</b>${o.note ? `<div class="op-n">${esc(o.note)}</div>` : ''}${o.qui ? `<div class="op-q">Ajouté par ${esc(o.qui)}</div>` : ''}</div>
      <form method="post" action="/equipe/operations/retirer" onsubmit="return confirm('Retirer cette opération ?')"><input type="hidden" name="id" value="${o.id}"><input type="hidden" name="date" value="${date}"><button class="op-x" title="Retirer">Retirer</button></form></div>`).join('');
    return `<style>
      .ops{margin:22px 0 4px}.ops h2{margin:0 0 10px!important}
      .op-note{background:#24302B;border:1px solid #4F7A6A;border-left:4px solid #7FB3A0;border-radius:12px;padding:14px 18px;margin:0 0 10px;color:#E6F0EC;font-size:16px;line-height:1.5;white-space:pre-wrap}
      .op-note b{display:block;font-size:11px;letter-spacing:.2em;text-transform:uppercase;color:#9CC9B8;margin:0 0 4px;font-weight:600}
      .op{display:grid;grid-template-columns:130px 1fr auto;gap:16px;align-items:start;background:#1F2B27;border:1px solid #4F7A6A;border-left:4px solid #7FB3A0;border-radius:12px;padding:14px 18px;margin:0 0 10px;color:#E6F0EC}
      .op-h{font-family:'Source Serif 4',Georgia,serif;font-size:20px;color:#9CC9B8}
      .op-t b{font-size:17px;color:#F2F7F5;font-weight:600}.op-n{margin-top:4px;font-size:15px;line-height:1.5;white-space:pre-wrap;color:#D5E4DE}.op-q{margin-top:4px;font-size:12px;color:#8FB0A4}
      .op form{margin:0}.op-x{background:transparent;border:1px solid #4F7A6A;color:#BFD9CF;border-radius:999px;padding:6px 12px;font-size:12px;cursor:pointer}.op-x:hover{background:#7FB3A0;color:#1A1714}
      .op-aj summary{cursor:pointer;color:#9CC9B8;font-size:14px;letter-spacing:.06em;margin:4px 0 10px}
      .op-aj .card{border-color:#4F7A6A!important}
      @media (max-width:640px){.op{grid-template-columns:1fr}}
    </style>
    <section class="ops">
      ${note || ops.length ? '<h2>À savoir aujourd’hui</h2>' : ''}
      ${note ? `<div class="op-note"><b>Note du jour</b>${esc(note)}</div>` : ''}
      ${cartes}
      <details class="op-aj"${ops.length || note ? '' : ''}><summary>+ Ajouter une opération à une journée (ramonage, grand ménage, livraison…)</summary>
        <form method="post" action="/equipe/operations/ajouter" class="card">
          <div class="row2"><div><label>Date</label><input type="date" name="date" value="${date}" required></div><div><label>Heure du rendez-vous (facultatif)</label><input type="time" name="heure"></div></div>
          <label>Quoi</label><input name="titre" required maxlength="120" placeholder="Ex. : Ramonage de la cheminée">
          <label>Note (facultatif)</label><textarea name="note" rows="2" maxlength="1000" placeholder="Ex. : le ramoneur passe par l’entrée arrière, garder le salon libre"></textarea>
          <button class="btn">Ajouter à cette journée</button>
        </form></details>
    </section>`;
  }
  function pageCalendrier(duParam) {
    const s = settings(db);
    const base = /^\d{4}-\d{2}-\d{2}$/.test(duParam || '') ? duParam : L.today();
    const debut = lundi(base);
    const jours = Array.from({ length: 35 }, (_, i) => L.addDays(debut, i));
    const nbEsp = L.espaces(db).length;
    const cartes = jours.map((d) => {
      const ouvert = s.jours_ouverts.includes(L.weekday(d)) && !L.jour(db, d).bloque;
      const { rows, soins, departs } = donneesJour(d);
      const n = rows.filter((r) => r.compte_place).reduce((t, r) => t + (r.personnes || 1), 0);
      const groupes = {};
      for (const r of rows) {
        const k = `${PROD_COURT(r.produit_nom)}${r.etat ? ' · ' + (ETAT_COURT[r.etat] || r.etat) : ''}${r.plage ? ' · ' + r.plage.split(' ·')[0] : ''}`;
        groupes[k] = (groupes[k] || 0) + (r.personnes || 1);
      }
      const nuits = rows.filter((r) => r.espace_id).map((r) => r.espace_nom);
      const lignes = Object.entries(groupes).map(([k, v]) => `<div class="cal-l">${v > 1 ? v + ' × ' : ''}${esc(k)}</div>`).join('');
      const dots = L.espaces(db).map((e) => `<span class="dot ${nuits.includes(e.nom) ? 'on' : ''}" title="${esc(e.nom)}"></span>`).join('');
      const jn = new Date(d + 'T12:00:00Z');
      return `<a class="cal-d ${d === L.today() ? 'today' : ''} ${!ouvert ? 'ferme' : ''} ${d < L.today() ? 'passe' : ''}" href="/equipe?date=${d}">
        <div class="cal-n"><b>${jn.getUTCDate()}</b>${ouvert || n ? `<span class="cal-c ${n >= s.places_par_jour ? 'plein' : ''}">${n}/${s.places_par_jour}</span>` : '<span class="cal-s">Fermé</span>'}</div>
        ${lignes}
        ${nuits.length || ouvert ? `<div class="cal-nuit">${dots} <span>${nuits.length}/${nbEsp} nocturne${nuits.length > 1 ? 's' : ''}</span></div>` : ''}
        ${soins.length ? `<div class="cal-s">${soins.length} soin${soins.length > 1 ? 's' : ''} bio</div>` : ''}
        ${departs.map((x) => `<div class="cal-dep">↳ Jour 2 ${esc(PROD_COURT(x.produit_nom))} · ${esc(String(x.nom).split(' ')[0])}, départ 11 h</div>`).join('')}
        ${opsJour(d).map((o) => `<div class="cal-op">${o.heure ? heureOp(o.heure) + ' · ' : ''}${esc(o.titre)}</div>`).join('')}${L.jour(db, d).note ? `<div class="cal-op cal-op--n">${esc(String(L.jour(db, d).note).slice(0, 60))}</div>` : ''}</a>`;
    }).join('');
    const mois = (d) => new Date(d + 'T12:00:00Z').toLocaleDateString('fr-CA', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    return page('Calendrier', `${CSS_CAL}<p class="lbl">Opérations</p><h1>Calendrier</h1>
      <div class="cal-nav"><a class="btn btn--line btn--sm" href="/equipe/calendrier?du=${L.addDays(debut, -28)}">← 4 semaines</a>
      <a class="btn btn--line btn--sm" href="/equipe/calendrier">Aujourd’hui</a>
      <a class="btn btn--line btn--sm" href="/equipe/calendrier?du=${L.addDays(debut, 28)}">4 semaines →</a>
      <b>${esc(mois(jours[0]))}${mois(jours[0]) !== mois(jours[34]) ? ' – ' + esc(mois(jours[34])) : ''}</b></div>
      <p class="muted">Chaque case : clients du jour sur ${s.places_par_jour} places, parcours et états, soins nocturnes (un rond par espace, plein = pris), soins de bio-optimisation et départs du matin. En vert : les opérations et les notes du jour (ramonage, grand ménage…). Cliquez une journée pour tout le détail.</p>
      <div class="cal">${['Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam', 'Dim'].map((x) => `<div class="cal-h">${x}</div>`).join('')}${cartes}</div>`, { equipe: true });
  }
  // ---------- Grilles d'occupation (parcours et soins), même modèle que les soins nocturnes ----------
  // Capacités modifiables : places par jour (parcours) et soins par jour (90 min et 45 min)
  function capacites() {
    const s = settings(db);
    const c = s.capacite_soins && typeof s.capacite_soins === 'object' ? s.capacite_soins : {};
    return { places: Number(s.places_par_jour) || 12, c90: Number(c.c90) > 0 ? Number(c.c90) : 4, c45: Number(c.c45) > 0 ? Number(c.c45) : 6 };
  }
  // Part de la journée de soins prise par un soin : 90 min = 1/capacité 90 ; 45 min = 1/capacité 45
  const chargeSoin = (duree, cap) => (Number(duree) >= 90 ? 1 / cap.c90 : 1 / cap.c45);
  const pctTxt = (x) => `${Math.round(x * 100)} %`;
  function grille({ jours, ouverts, lignes, pied, piedLabel = 'Occupation' }) {
    const tete = jours.map((d) => { const x = new Date(d + 'T12:00:00Z'); return `<th>${['D', 'L', 'M', 'M', 'J', 'V', 'S'][x.getUTCDay()]}<br>${x.getUTCDate()}</th>`; }).join('');
    const corps = lignes.map((l) => `<tr><td>${esc(l.nom)}</td>${jours.map((d) => { const n = l.n(d); const ferme = !ouverts.includes(d);
      return n ? `<td class="pris"><a href="/equipe?date=${d}" title="${esc(l.nom)} : ${n}">${n}</a></td>` : `<td class="${ferme ? 'ferme' : ''}"></td>`; }).join('')}<td><b>${jours.reduce((t, d) => t + l.n(d), 0)}</b></td></tr>`).join('');
    const bas = `<tr><td>${piedLabel}</td>${jours.map((d) => `<td class="taux">${ouverts.includes(d) ? pied(d) : '<span class="muted">fermé</span>'}</td>`).join('')}<td></td></tr>`;
    return `<div class="noc"><table><thead><tr><th>Type</th>${tete}<th>Total</th></tr></thead><tbody>${corps}${bas}</tbody></table></div>`;
  }
  const navPeriode = (base, debut) => `<div class="cal-nav"><a class="btn btn--line btn--sm" href="${base}?du=${L.addDays(debut, -30)}">← 30 jours</a>
      <a class="btn btn--line btn--sm" href="${base}">Aujourd’hui</a>
      <a class="btn btn--line btn--sm" href="${base}?du=${L.addDays(debut, 30)}">30 jours →</a></div>`;
  function joursOuvertsDe(jours) { const s = settings(db); return jours.filter((d) => s.jours_ouverts.includes(L.weekday(d)) && !L.jour(db, d).bloque); }

  // V8.6 (Val, 25 déc. 2026) : un parcours vendu hors Shopify (Square, comptant…) reçoit un numéro SP#### qui se réserve en ligne avec le courriel,
  // comme une commande ankhora.care. La série SP n'existe pas dans Shopify : aucune collision avec les numéros AK.
  // Le montant reste une note : la vente est déjà comptée par Square dans les Indicateurs.
  const VENTES_SUR_PLACE = [
    { k: 'decouverte', nom: 'Parcours Découverte', handle: 'ankhora-decouverte' },
    { k: 'exploration', nom: 'Parcours Exploration', handle: 'ankhora-exploration' },
    { k: 'signature', nom: 'Parcours Signature', handle: 'ankhora-signature' },
    { k: 'immersion', nom: 'Parcours Immersion', handle: 'ankhora-immersion' },
    { k: 'cocooning1', nom: 'Ta journée Cocooning & biohacking à Ankhora · 1 personne', handle: 'ankhora-signature' },
    { k: 'cocooning2', nom: 'Ta journée Cocooning & biohacking à Ankhora · 2 personnes', handle: 'ankhora-signature' },
    { k: 'saisons', nom: 'Tes 4 saisons bien-être chez Ankhora', handle: 'ankhora-signature' },
  ];
  function prochainNumeroSurPlace() {
    const n = db.prepare("SELECT numero FROM achats WHERE numero LIKE 'SP%'").all().map((r) => Number(String(r.numero).slice(2)) || 0);
    return 'SP' + (Math.max(1000, ...n) + 1);
  }
  function ajouterVenteSurPlace(f, qui) {
    const v = VENTES_SUR_PLACE.find((x) => x.k === f.parcours);
    const nom = String(f.nom || '').trim(); const courriel = String(f.courriel || '').trim().toLowerCase(); const tel = String(f.telephone || '').trim();
    if (!v) throw new Error('Choisissez le parcours acheté.');
    if (!nom) throw new Error('Écrivez le nom de la cliente.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(courriel)) throw new Error('Écrivez le courriel de la cliente : c’est avec lui qu’elle réserve en ligne.');
    const qte = Math.min(20, Math.max(1, Math.round(Number(f.quantite) || 1)));
    const promo = shopify.promoDuTitre(v.nom);
    const numero = prochainNumeroSurPlace();
    const date = /^\d{4}-\d{2}-\d{2}$/.test(f.date_achat || '') ? f.date_achat : L.today();
    AC.enregistrer(db, {
      cle: `equipe:${numero}`, source: 'equipe', numero, nom, courriel, telephone: tel, libelle: v.nom, produit: v.handle, handle: v.handle, variante: 'Default Title',
      quantite: qte * (promo ? promo.parAchat : 1), montant: f.montant, date_achat: date, echeance: (promo && promo.echeance) || (/^\d{4}-\d{2}-\d{2}$/.test(f.echeance || '') ? f.echeance : null),
      note: [`Vendu hors Shopify${f.paiement ? ' (' + String(f.paiement).slice(0, 40) + ')' : ''}${qui ? ', ajouté par ' + qui : ''}`, String(f.note || '').trim()].filter(Boolean).join(' · ').slice(0, 300),
    });
    return { numero, k: CL.cle({ courriel, telephone: tel, nom }) };
  }
  function formVenteSurPlace(f = {}, err) {
    return `<form method="post" action="/equipe/parcours/ajouter" class="card" id="ajouter-parcours"><p class="lbl">Vente hors Shopify</p><h2 style="margin-top:4px">Ajouter un parcours</h2>
      <p class="muted">Pour un parcours payé à la caisse (Square, comptant…). Le tableau lui donne un numéro SP. La cliente réserve ensuite en ligne avec ce numéro et son courriel, ou dans Mon espace.</p>
      ${err ? `<p class="err">${esc(err)}</p>` : ''}
      <div class="row2"><div><label>Nom de la cliente</label><input name="nom" required value="${esc(f.nom || '')}"></div>
        <div><label>Courriel</label><input name="courriel" type="email" required value="${esc(f.courriel || '')}"></div>
        <div><label>Téléphone</label><input name="telephone" value="${esc(f.telephone || '')}"></div>
        <div><label>Parcours acheté</label><select name="parcours" required><option value="">Choisissez…</option>${VENTES_SUR_PLACE.map((v) => `<option value="${v.k}"${f.parcours === v.k ? ' selected' : ''}>${esc(v.nom)}</option>`).join('')}</select></div>
        <div><label>Combien</label><input name="quantite" type="number" min="1" max="20" value="${esc(f.quantite || 1)}"></div>
        <div><label>Date de l’achat</label><input name="date_achat" type="date" value="${esc(f.date_achat || L.today())}"></div>
        <div><label>Montant payé avant taxes</label><input name="montant" inputmode="decimal" value="${esc(f.montant || '')}"></div>
        <div><label>Payé par</label><input name="paiement" placeholder="Square, comptant…" value="${esc(f.paiement || '')}"></div>
        <div><label>Date limite (facultatif)</label><input name="echeance" type="date" value="${esc(f.echeance || '')}"></div>
        <div><label>Note</label><input name="note" value="${esc(f.note || '')}"></div></div>
      <p class="muted">Le montant reste une note : la vente est déjà comptée par Square dans les Indicateurs. Les promos du Boxing Day gardent leur date limite (Cocooning : 31 mars 2027 ; 4 saisons : 31 décembre 2027).</p>
      <button class="btn">Ajouter le parcours</button></form>`;
  }
  // V8.7 (Val, 25 déc. 2026) : après sa date limite, un achat (promo, ancien forfait) devient un rabais sur un parcours à prix régulier, jamais sur une autre promo.
  // Rabais = prix payé × journées ni vécues ni réservées ÷ journées achetées. Si le rabais dépasse le prix choisi, le reste est gardé pour un autre parcours.
  const REGULIERS = VENTES_SUR_PLACE.slice(0, 4);
  const mtRabais = (n) => (Math.round(Number(n) * 100) / 100).toFixed(2).replace('.', ',').replace(',00', '') + ' $';
  function formRabais(f = {}, err) {
    return `<form method="get" action="/equipe/parcours/rabais" class="card" id="rabais"><p class="lbl">Achat échu</p><h2 style="margin-top:4px">Appliquer un rabais</h2>
      <p class="muted">Après la date limite d’une promo ou d’un ancien forfait, les journées qui restent deviennent un rabais sur un parcours à prix régulier (jamais sur une autre promo). Une journée déjà réservée compte comme utilisée.</p>
      ${err ? `<p class="err">${esc(err)}</p>` : ''}
      <div class="row2"><div><label>Numéro de l’achat échu</label><input name="numero" required placeholder="AK1234, SP1001…" value="${esc(f.numero || '')}"></div>
        <div><label>Courriel ou téléphone de la cliente</label><input name="ident" required value="${esc(f.ident || '')}"></div>
        <div><label>Parcours à prix régulier qu’elle choisit</label><select name="parcours" required><option value="">Choisissez…</option>${REGULIERS.map((v) => `<option value="${v.k}"${f.parcours === v.k ? ' selected' : ''}>${esc(v.nom)}</option>`).join('')}</select></div></div>
      <button class="btn">Voir le calcul</button></form>`;
  }
  function rabaisPour(f) {
    const cmd = AC.trouver(db, f.numero, f.ident);
    if (!cmd || cmd.carte) throw new Error('Aucun achat avec ce numéro et ce courriel ou téléphone.');
    if (!cmd.echus.length) throw new Error('Cet achat est encore valide : la cliente peut réserver ses journées.');
    const v = REGULIERS.find((x) => x.k === f.parcours);
    if (!v) throw new Error('Choisissez un parcours à prix régulier.');
    return { cmd, v, credit: cmd.credit };
  }
  async function pageRabais(f, err) {
    let x;
    try { x = rabaisPour(f); } catch (e) { return page('Parcours', `<p class="lbl">Opérations</p><h1>Appliquer un rabais</h1>${formRabais(f, e.message)}`, { equipe: true }); }
    const { cmd, v, credit } = x;
    const prix = await shopify.prixPublics(v.handle);
    const lignes = cmd.echus.map((e) => `<tr><td><b>${esc(e.numero)}</b><br>${esc(e.libelle || '')}</td><td>${e.montant != null ? mtRabais(e.montant) : '—'}</td><td>${e.restant} sur ${e.total}</td><td>${mtRabais(e.valeur)}</td><td>${e.applique ? mtRabais(e.applique) : '—'}</td><td><b>${mtRabais(e.reste)}</b></td></tr>`).join('');
    const choix = (prix || []).map((p, i) => `<label class="cl-etat"><input type="radio" name="choix" value="${i}"${i === 0 ? ' checked' : ''} required> ${esc(p.titre || v.nom)} · ${mtRabais(p.prix)} → <b>${mtRabais(Math.max(0, p.prix - credit))} à payer</b>${credit > p.prix ? ` (il lui restera ${mtRabais(credit - p.prix)} de rabais)` : ''}</label>`).join('');
    return page('Parcours', `<p class="lbl">Opérations</p><h1>Appliquer un rabais</h1>
      <div class="card"><h2 style="margin-top:0">${esc(cmd.nom)} · rabais disponible : ${mtRabais(credit)}</h2>
      <table><thead><tr><th>Achat</th><th>Payé</th><th>Journées qui restent</th><th>Valeur</th><th>Déjà appliqué</th><th>Disponible</th></tr></thead><tbody>${lignes}</tbody></table></div>
      ${credit <= 0 ? `<p class="err">Il ne reste aucun rabais sur cet achat : toutes ses journées ont été vécues, réservées ou déjà appliquées.</p><p><a href="/equipe/parcours#rabais">Retour</a></p>` : `
      <form method="post" action="/equipe/parcours/rabais" class="card">${err ? `<p class="err">${esc(err)}</p>` : ''}
        <input type="hidden" name="numero" value="${esc(f.numero)}"><input type="hidden" name="ident" value="${esc(f.ident)}"><input type="hidden" name="parcours" value="${esc(v.k)}">
        ${prix ? `<input type="hidden" name="prix_site" value="${esc(JSON.stringify(prix))}"><p class="lbl">${esc(v.nom)}, prix du site ankhora.care avant taxes</p>${choix}` : `<p class="muted">Le prix du site n’a pas pu être lu. Écrivez le prix régulier avant taxes.</p>`}
        <div class="row2"><div><label>${prix ? 'Ou un autre prix régulier avant taxes (facultatif)' : 'Prix régulier avant taxes'}</label><input name="prix" inputmode="decimal"${prix ? '' : ' required'}></div>
          ${prix ? '' : `<div><label>État (facultatif)</label><select name="etat"><option value="">La cliente le choisit en réservant</option>${ETATS_CLIENT.map((e) => `<option>${esc(e)}</option>`).join('')}</select></div>`}</div>
        <p class="muted">Le tableau crée un parcours SP pour la cliente, note le rabais sur l’achat ${esc(cmd.name)} et vous dit combien encaisser (Square).</p>
        <button class="btn">Appliquer le rabais et créer le parcours</button> <a href="/equipe/parcours#rabais" class="btn btn--line">Annuler</a></form>`}`, { equipe: true });
  }
  function appliquerRabais(f, qui) {
    const { cmd, v, credit } = rabaisPour(f);
    if (credit <= 0) throw new Error('Il ne reste aucun rabais sur cet achat.');
    let prixSite = null; try { prixSite = f.prix_site ? JSON.parse(f.prix_site) : null; } catch { prixSite = null; }
    const libre = Number(String(f.prix || '').replace(/[^\d.,]/g, '').replace(',', '.'));
    const pick = prixSite && prixSite[Number(f.choix)];
    const prix = libre > 0 ? libre : pick ? Number(pick.prix) : 0;
    if (!(prix > 0)) throw new Error('Choisissez le prix du parcours.');
    const titre = !(libre > 0) && pick ? String(pick.titre || '') : (f.etat && ETATS_CLIENT.includes(f.etat) ? f.etat : '');
    const applique = Math.round(Math.min(credit, prix) * 100) / 100;
    const aPayer = Math.round((prix - applique) * 100) / 100;
    const numero = prochainNumeroSurPlace();
    const nom = cmd.nom; const courriel = (cmd.email || '').toLowerCase(); const tel = cmd.telephone || '';
    const auj = L.today();
    const ins = db.prepare('INSERT INTO rabais_appliques (achat_id, numero, montant, vers_numero, parcours, prix, a_payer, date, par) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    db.exec('BEGIN');
    try {
      let r = applique;
      for (const e of cmd.echus) {
        if (r <= 0) break;
        const part = Math.round(Math.min(r, e.reste) * 100) / 100; if (part <= 0) continue;
        ins.run(e.id, e.numero, part, numero, `${v.nom}${titre ? ' · ' + titre : ''}`, prix, aPayer, auj, qui || null);
        db.prepare("UPDATE achats SET statut = 'rabais', maj_le = datetime('now') WHERE id = ? AND statut = 'actif'").run(e.id);
        r = Math.round((r - part) * 100) / 100;
      }
      AC.enregistrer(db, {
        cle: `equipe:${numero}`, source: 'equipe', numero, nom, courriel, telephone: tel, libelle: v.nom, produit: v.handle, handle: v.handle,
        variante: titre || 'Default Title', etat: AC.etatPour ? AC.etatPour(titre) : null, quantite: 1, montant: prix, date_achat: auj, echeance: null,
        note: `Rabais de ${mtRabais(applique)} de l’achat ${cmd.name}, ${mtRabais(aPayer)} à payer${qui ? ', ajouté par ' + qui : ''}`.slice(0, 300),
      });
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    return { numero, k: CL.cle({ courriel, telephone: tel, nom }), applique, aPayer, garde: Math.round((credit - applique) * 100) / 100, nom };
  }
  function pageParcours(duParam, msg, extra) {
    const cap = capacites();
    const debut = ISO.test(duParam || '') ? duParam : L.today();
    const jours = Array.from({ length: 30 }, (_, i) => L.addDays(debut, i));
    const ouverts = joursOuvertsDe(jours);
    const rows = db.prepare(`SELECT r.date, r.produit, r.personnes, p.nom produit_nom, p.compte_place FROM reservations r JOIN produits p ON p.handle = r.produit
      WHERE r.statut = 'confirmee' AND p.compte_place = 1 AND r.date >= ? AND r.date <= ?`).all(jours[0], jours[29]);
    const groupe = (r) => { const pr = ST.PROFONDEUR[r.produit]; if (pr) return ST.NOM_PROF[pr]; if (/momentum|living|elevation/.test(r.produit)) return 'Momentum et Living'; if (/^ancien-/.test(r.produit)) return 'Anciens forfaits'; return 'Autres'; };
    const ordre = ['Découverte', 'Exploration', 'Signature', 'Immersion', 'VIP', 'Momentum et Living', 'Anciens forfaits', 'Autres'];
    const t = {}; for (const r of rows) { const g = groupe(r); t[g] = t[g] || {}; t[g][r.date] = (t[g][r.date] || 0) + (r.personnes || 1); }
    const parJour = (d) => ordre.reduce((s, g) => s + ((t[g] || {})[d] || 0), 0);
    const lignes = ordre.filter((g) => t[g]).map((g) => ({ nom: g, n: (d) => (t[g] || {})[d] || 0 }));
    const clients = rows.reduce((s, r) => s + (r.personnes || 1), 0);
    const offertes = ouverts.length * cap.places;
    return page('Parcours', `${CSS_CAL}<p class="lbl">Opérations</p><h1>Parcours · journées réservées</h1>${msg ? `<p class="ok">${esc(msg)}</p>` : ''}
      ${navPeriode('/equipe/parcours', debut)}
      <div class="kpis"><div class="kpi"><span class="lbl">Clients réservés</span><b>${clients}</b></div><div class="kpi"><span class="lbl">Places offertes</span><b>${offertes}</b><span class="kpi-e">${ouverts.length} jours ouverts × ${cap.places}</span></div><div class="kpi"><span class="lbl">Taux d’occupation</span><b>${offertes ? pctTxt(clients / offertes) : '—'}</b></div></div>
      ${grille({ jours, ouverts, lignes: lignes.length ? lignes : [{ nom: 'Aucune réservation', n: () => 0 }], pied: (d) => { const n = parJour(d); return `${n}/${cap.places}<br><span class="muted">${pctTxt(n / cap.places)}</span>`; } })}
      <p class="muted">Du ${esc(L.longDate(jours[0]))} au ${esc(L.longDate(jours[29]))}. Chaque case = nombre de personnes ; cliquez pour ouvrir la journée. Les soins seuls et les nuits seules ne prennent pas de place.</p>
      <form method="post" action="/equipe/capacites" class="card" style="display:flex;gap:12px;align-items:flex-end;flex-wrap:wrap"><input type="hidden" name="retour" value="/equipe/parcours?du=${debut}">
        <div><label style="margin-top:0">Capacité : places par jour</label><input type="number" name="places" min="1" max="60" value="${cap.places}" style="width:110px"></div>
        <button class="btn btn--line" style="margin:0">Enregistrer la capacité</button>
        <span class="muted">Sert au maximum de réservations en ligne et au taux d’occupation (aussi dans les Indicateurs).</span></form>
      ${extra && extra.numero ? `<p class="ok">Numéro de la cliente : <b>${esc(extra.numero)}</b>. <a href="/equipe/clients/courriel?k=${encodeURIComponent(extra.k)}&numero=${encodeURIComponent(extra.numero)}&modele=apres_achat">Préparer son courriel « Après l’achat »</a> pour lui envoyer son numéro et le lien pour réserver.</p>` : ''}
      ${formVenteSurPlace((extra && extra.f) || {}, extra && extra.err)}
      ${formRabais()}`, { equipe: true });
  }

  function grilleSoins(debut) {
    const cap = capacites();
    const jours = Array.from({ length: 30 }, (_, i) => L.addDays(debut, i));
    const ouverts = joursOuvertsDe(jours);
    const so = db.prepare(`SELECT date, type, duree, vente, supplement FROM soins WHERE statut = 'confirme' AND date >= ? AND date <= ?`).all(jours[0], jours[29]);
    const court = (ty) => (/cr[aâ]nio/i.test(ty) ? 'Crânio' : /perf/i.test(ty) ? 'Neuro Performance' : /neuro/i.test(ty) ? 'Neuro Régulation' : ty);
    const noms = []; for (const ty of ['Crânio', 'Neuro Régulation', 'Neuro Performance']) for (const du of [45, 90]) noms.push([ty, du]);
    const t = {}; const charge = {};
    for (const x of so) { const k = court(x.type) + ' ' + (Number(x.duree) >= 90 ? 90 : 45); t[k] = t[k] || {}; t[k][x.date] = (t[k][x.date] || 0) + 1; charge[x.date] = (charge[x.date] || 0) + chargeSoin(x.duree, cap); }
    const lignes = noms.map(([ty, du]) => ty + ' ' + du).map((k) => ({ nom: k + ' min', n: (d) => (t[k] || {})[d] || 0 }));
    const n90 = so.filter((x) => Number(x.duree) >= 90).length; const n45 = so.length - n90;
    const totalCharge = so.reduce((s, x) => s + chargeSoin(x.duree, cap), 0);
    return `<h2>Occupation des soins · 30 jours</h2>
      <div class="cal-nav"><a class="btn btn--line btn--sm" href="/equipe/soins?du=${L.addDays(debut, -30)}">← 30 jours</a><a class="btn btn--line btn--sm" href="/equipe/soins">Aujourd’hui</a><a class="btn btn--line btn--sm" href="/equipe/soins?du=${L.addDays(debut, 30)}">30 jours →</a></div>
      <div class="kpis"><div class="kpi"><span class="lbl">Soins réservés</span><b>${so.length}</b><span class="kpi-e">${n90} de 90 min · ${n45} de 45 min</span></div>
        <div class="kpi"><span class="lbl">Capacité</span><b>${ouverts.length} jours</b><span class="kpi-e">${cap.c90} soins de 90 min ou ${cap.c45} de 45 min par jour</span></div>
        <div class="kpi"><span class="lbl">Taux d’occupation</span><b>${ouverts.length ? pctTxt(totalCharge / ouverts.length) : '—'}</b></div>
        ${(() => { const v = (k) => so.filter((x) => x.vente === k); const $ = (l) => Math.round(l.reduce((t, x) => t + (Number(x.supplement) || 0), 0)).toLocaleString('fr-CA') + ' $'; return `<div class="kpi"><span class="lbl">Achetés en plus</span><b>${v('ajout').length}</b><span class="kpi-e">valeur ${$(v('ajout'))} avant taxes</span></div>
        <div class="kpi"><span class="lbl">Échangés contre une station</span><b>${v('echange').length}</b><span class="kpi-e">valeur ${$(v('echange'))} avant taxes (supplément)</span></div>`; })()}</div>
      ${grille({ jours, ouverts, lignes, piedLabel: 'Occupation', pied: (d) => { const c = charge[d] || 0; const n = Object.values(t).reduce((s, x) => s + (x[d] || 0), 0); return `${n}<br><span class="muted">${pctTxt(c)}</span>`; } })}
      <form method="post" action="/equipe/capacites" class="card" style="display:flex;gap:12px;align-items:flex-end;flex-wrap:wrap"><input type="hidden" name="retour" value="/equipe/soins?du=${debut}">
        <div><label style="margin-top:0">Capacité : soins de 90 min par jour</label><input type="number" name="c90" min="1" max="30" value="${cap.c90}" style="width:110px"></div>
        <div><label style="margin-top:0">Capacité : soins de 45 min par jour</label><input type="number" name="c45" min="1" max="40" value="${cap.c45}" style="width:110px"></div>
        <button class="btn btn--line" style="margin:0">Enregistrer la capacité</button>
        <span class="muted">Un soin de 90 min prend 1/${cap.c90} de la journée, un soin de 45 min 1/${cap.c45}. Sert aussi aux Indicateurs.</span></form>`;
  }

  function pageNocturnes(duParam) {
    const s = settings(db);
    const debut = /^\d{4}-\d{2}-\d{2}$/.test(duParam || '') ? duParam : L.today();
    const jours = Array.from({ length: 30 }, (_, i) => L.addDays(debut, i));
    const esp = L.espaces(db);
    const prises = db.prepare(`SELECT r.id, r.date, r.nom, r.personnes, r.espace_id, p.nom produit_nom FROM reservations r JOIN produits p ON p.handle = r.produit
      WHERE r.statut = 'confirmee' AND r.espace_id IS NOT NULL AND r.date >= ? AND r.date <= ?`).all(jours[0], jours[29]);
    const cle = (d, e) => d + '|' + e;
    const idx = new Map(prises.map((x) => [cle(x.date, x.espace_id), x]));
    const ouverts = jours.filter((d) => s.jours_ouverts.includes(L.weekday(d)) && !L.jour(db, d).bloque);
    const total = ouverts.length * esp.length;
    const taux = total ? Math.round(prises.length / total * 100) : 0;
    const tete = jours.map((d) => { const x = new Date(d + 'T12:00:00Z'); return `<th>${['D', 'L', 'M', 'M', 'J', 'V', 'S'][x.getUTCDay()]}<br>${x.getUTCDate()}</th>`; }).join('');
    const lignes = esp.map((e) => `<tr><td>${esc(e.nom)}</td>${jours.map((d) => {
      const x = idx.get(cle(d, e.id));
      const ferme = !ouverts.includes(d);
      return x ? `<td class="pris"><a href="/equipe?date=${d}" title="${esc(x.nom)} · ${esc(x.produit_nom)}">${esc(String(x.nom).split(' ')[0])}</a></td>` : `<td class="${ferme ? 'ferme' : ''}"></td>`;
    }).join('')}</tr>`).join('');
    const pied = `<tr><td>Occupation</td>${jours.map((d) => { const n = esp.filter((e) => idx.has(cle(d, e.id))).length; return `<td class="taux">${n}/${esp.length}</td>`; }).join('')}</tr>`;
    return page('Soins nocturnes', `${CSS_CAL}<p class="lbl">Opérations</p><h1>Soins nocturnes</h1>
      <div class="cal-nav"><a class="btn btn--line btn--sm" href="/equipe/nocturnes?du=${L.addDays(debut, -30)}">← 30 jours</a>
      <a class="btn btn--line btn--sm" href="/equipe/nocturnes">Aujourd’hui</a>
      <a class="btn btn--line btn--sm" href="/equipe/nocturnes?du=${L.addDays(debut, 30)}">30 jours →</a></div>
      <div class="kpis"><div class="kpi"><span class="lbl">Nuits réservées</span><b>${prises.length}</b></div><div class="kpi"><span class="lbl">Nuits offertes</span><b>${total}</b></div><div class="kpi"><span class="lbl">Taux d’occupation</span><b>${taux} %</b></div></div>
      <div class="noc"><table><thead><tr><th>Espace</th>${tete}</tr></thead><tbody>${lignes}${pied}</tbody></table></div>
      <p class="muted">Du ${esc(L.longDate(jours[0]))} au ${esc(L.longDate(jours[29]))}. Une case colorée = soin nocturne réservé ; cliquez pour ouvrir la journée. Le départ se fait le lendemain à ${esc(s.heure_depart_immersion)}.</p>`, { equipe: true });
  }
  function heureLocale(utc) {
    try { return new Date(utc.replace(' ', 'T') + 'Z').toLocaleString('fr-CA', { timeZone: L.TZ, dateStyle: 'medium', timeStyle: 'short' }); } catch { return utc; }
  }

  // Profondeur + état côte à côte (Valérie, 9 déc. 2026) : la profondeur d'abord, groupée ; l'état obligatoire pour un parcours
  const ETATS_LISTE = ['Clarté mentale', 'Recharge & Vitalité', 'Calme & Régulation', 'Ancrage & Équilibre', 'Optimisation & Performance'];
  function champsProfondeurEtat(produits, produitChoisi, etatChoisi) {
    const nouv = ['ankhora-decouverte', 'ankhora-exploration', 'ankhora-signature', 'ankhora-immersion', 'parcours-alta-vip'];
    const visites = ['ankhora-momentum', 'ankhora-living', 'ankhora-elevation', 'soin-seul', 'ankhora-soin', 'nuit-seule'];
    const o = (p) => `<option value="${esc(p.handle)}" ${p.handle === produitChoisi ? 'selected' : ''}>${esc(p.nom)}</option>`;
    const par = (hs) => hs.map((h) => produits.find((p) => p.handle === h)).filter(Boolean);
    const anciens = produits.filter((p) => !nouv.includes(p.handle) && !visites.includes(p.handle));
    const id = 'pe' + Math.random().toString(36).slice(2, 8);
    return `<div><label>Profondeur du parcours</label><select name="produit" id="${id}-p" required>
        ${produitChoisi ? '' : '<option value="" selected disabled>Choisir : Découverte, Exploration, Signature…</option>'}
        <optgroup label="Parcours (profondeur)">${par(nouv).map(o).join('')}</optgroup>
        <optgroup label="Visites, soins et nuits">${par(visites).map(o).join('')}</optgroup>
        ${anciens.length ? `<optgroup label="Anciens forfaits (ALTA, promos)">${anciens.map((p) => `<option value="${esc(p.handle)}" ${p.handle === produitChoisi ? 'selected' : ''}>${esc(p.nom)} · ancien forfait</option>`).join('')}</optgroup>` : ''}</select></div>
      <div><label>État <span class="muted" id="${id}-r"></span></label><select name="etat" id="${id}-e"><option value=""></option>${ETATS_LISTE.map((e) => `<option ${e === etatChoisi ? 'selected' : ''}>${esc(e)}</option>`).join('')}</select></div>
      <script>(function(){var p=document.getElementById('${id}-p'),e=document.getElementById('${id}-e'),r=document.getElementById('${id}-r'),A=${JSON.stringify(nouv)};function m(){var oblig=A.indexOf(p.value)>=0;e.required=oblig;r.textContent=oblig?'(obligatoire)':'';}p.addEventListener('change',m);m();})();</script>`;
  }

  // ---------- Journée : fiche du jour (fond noir, marque Ankhora) ----------
  // Ce que la personne vient vivre, écrit en toutes lettres
  const VISITE = {
    decouverte: 'Une station', exploration: 'Deux stations', signature: 'Journée complète · 4 stations',
    immersion: 'Journée complète et soin nocturne · 4 stations + 2 NOVA', vip: 'Une journée et demie · soin nocturne',
  };
  function visite(r, achat) {
    const h = r.produit;
    // V8.6 (Val, 25 déc. 2026) : journées des promos (Cocooning, 4 saisons) : Ankhora a déjà choisi les 4 stations, la cliente n'en choisit aucune
    const promo = achat && shopify.promoDuTitre(achat);
    if (promo) return { type: VISITE.signature, titre: promo.nom, stations: null, promo: true };
    let prof = ST.PROFONDEUR[h] || null;
    // Ancien forfait ou achat mal reconnu : on cherche la profondeur dans le nom du produit et dans l'achat
    if (!prof) {
      const t = `${r.produit_nom || ''} ${achat || ''}`.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
      for (const [re, p] of [[/immersion/, 'immersion'], [/\bvip\b/, 'vip'], [/signature/, 'signature'], [/exploration/, 'exploration'], [/decouverte/, 'decouverte']]) if (re.test(t)) { prof = p; break; }
    }
    if (prof) {
      const st = ST.fixes(ST.PROFONDEUR[h] ? h : Object.keys(ST.PROFONDEUR).find((k) => ST.PROFONDEUR[k] === prof), r.etat);
      return { type: VISITE[prof], titre: ST.NOM_PROF[prof], stations: st ? st.map((k) => ST.ST[k]) : null, ancien: !ST.PROFONDEUR[h] ? r.produit_nom : null };
    }
    if (h === 'soin-seul' || h === 'ankhora-soin') return { type: 'Soin seulement', titre: 'Soin', stations: null };
    if (h === 'nuit-seule') return { type: 'Soin nocturne seulement', titre: 'Soin nocturne', stations: null };
    if (h === 'carte-cadeau') return { type: 'Carte cadeau', titre: 'Carte cadeau', stations: null };
    if (h === 'ankhora-momentum') return { type: 'Visite', titre: 'Momentum', stations: null };
    if (h === 'ankhora-living') return { type: 'Visite', titre: 'Living', stations: null };
    if (h === 'ankhora-elevation') return { type: 'Visite', titre: 'Elevation', stations: null };
    const code = ST.codeAncien(h, r.produit_nom);
    const a = code && ST.ANCIENS[code];
    const st = a && a.st ? Object.keys(a.st).map((k) => ST.ST[k]) : null;
    return { type: 'Ancien forfait', titre: r.produit_nom, stations: st, surPlace: !!(a && a.surPlace) };
  }

  // V5 : onglet des annulations et des absences, pour des statistiques justes
  function pageAnnulations(du, au) {
    const ISO = /^\d{4}-\d{2}-\d{2}$/;
    au = ISO.test(au || '') ? au : L.today();
    du = ISO.test(du || '') ? du : L.addDays(au, -30);
    const a = L.annulations(db, du, au);
    const taux = (n) => (a.prevues ? `${Math.round((n / a.prevues) * 1000) / 10} %` : '—');
    return page('Annulations', `<p class="lbl">Statistiques</p><h1>Annulations et absences</h1>
      <form method="get" class="card" style="display:flex;gap:12px;align-items:flex-end;flex-wrap:wrap"><div><label>Du</label><input type="date" name="du" value="${du}"></div><div><label>Au</label><input type="date" name="au" value="${au}"></div><button class="btn btn--line">Voir</button></form>
      <div class="kpis"><div class="kpi"><span class="lbl">Personnes prévues</span><b>${a.prevues}</b></div>
        <div class="kpi"><span class="lbl">Annulées</span><b>${a.annulees}</b><span class="kpi-e">${taux(a.annulees)} des prévues</span></div>
        <div class="kpi"><span class="lbl">Absentes</span><b>${a.absents}</b><span class="kpi-e">${taux(a.absents)} des prévues</span></div>
        <div class="kpi"><span class="lbl">Venues</span><b>${a.prevues - a.annulees - a.absents}</b></div></div>
      ${a.rows.length ? `<div class="tscroll"><table><thead><tr><th>Date</th><th>Nom</th><th>Parcours</th><th>Statut</th><th>Noté par</th></tr></thead><tbody>
        ${a.rows.map((r) => `<tr><td><a href="/equipe?date=${r.date}">${esc(L.longDate(r.date))}</a></td><td>${esc(r.nom)}${r.personnes > 1 ? ` (${r.personnes})` : ''}</td><td>${esc(r.produit_nom)}</td><td>${r.statut === 'absent' ? 'Absent' : 'Annulé'}</td><td>${esc(r.annule_par || '—')}</td></tr>`).join('')}
      </tbody></table></div>` : '<p class="muted">Aucune annulation ni absence sur cette période.</p>'}
      <p class="muted">Les annulations faites avant la version 5 n’ont ni date ni auteur.</p>`, { equipe: true });
  }


  // ---------- V9.1 (Val, 28 déc. 2026) : ressenti de 0 à 10, à l'arrivée, à la fin, puis 3 jours après ----------
  // L'équipe note dans la carte de la Journée (même plus tard : la Journée garde 30 jours). La fiche Clients et les Indicateurs lisent la même table.
  const ACCORD_TEXTE = 'On aimerait noter votre ressenti de 0 à 10 : votre énergie, votre sommeil, votre tension et votre concentration, à votre arrivée et à la fin. Trois jours plus tard, on vous écrit pour vous montrer vos notes et vous demander comment vous allez. Ça nous aide à suivre vos progrès, et à montrer l’effet d’Ankhora, toujours sans votre nom. Seule l’équipe d’Ankhora voit vos notes. Vous pouvez refuser, et changer d’idée en tout temps. Êtes-vous d’accord ?';
  function etatSondage(x, r) {
    const sd = x.sondage;
    if (sd && sd.repondu_le) return `répondu le ${esc(heureLocale(sd.repondu_le))}`;
    if (sd) return `envoyé le ${esc(heureLocale(sd.envoye_le))}, pas encore de réponse`;
    if (!r.courriel) return 'pas de courriel au dossier';
    const fin = r.espace_id ? L.addDays(r.date, 1) : r.date;
    const m = C.modele(db, 'sondage_ressenti');
    return `prévu le ${esc(L.longDate(L.addDays(fin, RS.DELAI)))}${m && m.actif ? '' : ' (désactivé dans Courriels)'}`;
  }
  // Mini tableau : une ligne par note, colonnes Avant, Après, 3 jours après (lecture seule)
  function miniRessenti(x, N, cols = ['arrivee', 'fin', 'apres'], progres = false) {
    const v = (m, i) => RS.valeursDe(x[m])[i];
    const ecart = (a, b, bas) => { if (a == null || b == null) return '–'; const d = b - a; const bien = bas ? d < 0 : d > 0; return `<b class="${d === 0 ? '' : bien ? 'rs-mieux' : 'rs-moins'}">${d > 0 ? '+' : ''}${d}</b>`; };
    return `<table class="rs-t"><thead><tr><th></th>${cols.map((m) => `<th>${esc(RS.MOMENTS[m])}</th>`).join('')}${progres ? '<th>Progrès</th>' : ''}</tr></thead><tbody>${N.map((n, i) => `<tr><th>${esc(n.nom)}</th>${cols.map((m) => `<td>${v(m, i) ?? '–'}</td>`).join('')}${progres ? `<td>${ecart(v('arrivee', i), v('apres', i) ?? v('fin', i), n.bas)}</td>` : ''}</tr>`).join('')}</tbody></table>`;
  }
  // Fenêtre des 4 notes (même habillage que la fenêtre NOVA) : une rangée de 0 à 10 par note
  function fenetreRessenti(r, date, moment, { accord = false } = {}) {
    const N = RS.notes(settings(db));
    const v = RS.valeursDe(RS.deReservation(db, r.id)[moment]);
    const id = `rs-${moment}-${r.id}`;
    const rangee = (n, i) => `<fieldset class="rs-q"><legend>${esc(n.nom)} <small>${n.bas ? '0 = aucune, 10 = beaucoup' : '0 = très bas, 10 = excellent'}</small></legend><div class="rs-ch">${Array.from({ length: 11 }, (_, k) => `<label><input type="radio" name="n${i}" value="${k}"${v[i] === k ? ' checked' : ''}><span>${k}</span></label>`).join('')}</div></fieldset>`;
    return `<dialog class="rs-dlg" id="${id}" aria-labelledby="${id}-t"><form method="post" action="/equipe/ressenti">
      <input type="hidden" name="reservation_id" value="${r.id}"><input type="hidden" name="moment" value="${moment}">${accord ? '<input type="hidden" name="accord" value="oui">' : ''}<input type="hidden" name="retour" value="/equipe?date=${date}#ressenti-${r.id}">
      <p class="lbl">Ressenti · ${esc(RS.MOMENTS[moment].toLowerCase())} le parcours</p><h2 id="${id}-t">${esc(String(r.nom).split(' ')[0])}</h2>
      ${N.map(rangee).join('')}
      <div class="jact rs-2"><button class="btn btn--sm">Enregistrer</button><button type="button" class="btn btn--sm" onclick="this.closest('dialog').close()">Fermer</button></div></form></dialog>`;
  }
  const ouvrir = (id) => `document.getElementById('${id}').showModal()`;
  function blocRessenti(r, date) {
    const k = CL.cle(r);
    const c = RS.consentement(db, k);
    const N = RS.notes(settings(db));
    const prenom = esc(String(r.nom).split(' ')[0]);
    const phrase = `<details class="rs-dit"><summary>Voir la phrase à dire à ${prenom}</summary><p>« ${esc(ACCORD_TEXTE)} »</p></details>`;
    const refuser = `<form method="post" action="/equipe/ressenti/accord"><input type="hidden" name="reservation_id" value="${r.id}"><input type="hidden" name="statut" value="non"><input type="hidden" name="retour" value="/equipe?date=${date}#ressenti-${r.id}"><button class="btn btn--sm">Elle refuse</button></form>`;
    if (!c) return `<li id="ressenti-${r.id}"><span>Ressenti</span><div>${phrase}<div class="jact rs-2"><button type="button" class="btn btn--sm" onclick="${ouvrir(`rs-arrivee-${r.id}`)}">Elle accepte</button>${refuser}</div>${fenetreRessenti(r, date, 'arrivee', { accord: true })}</div></li>`;
    if (c.statut === 'non') return `<li id="ressenti-${r.id}"><span>Ressenti</span><div><p class="rs-txt">A refusé le ${esc(heureLocale(c.quand))}. Rien n’est noté.</p>${phrase}<div class="jact jact--1"><button type="button" class="btn btn--sm" onclick="${ouvrir(`rs-arrivee-${r.id}`)}">Elle accepte maintenant</button></div>${fenetreRessenti(r, date, 'arrivee', { accord: true })}</div></li>`;
    const x = RS.deReservation(db, r.id);
    const btn = (m, a, b) => `<button type="button" class="btn btn--sm" onclick="${ouvrir(`rs-${m}-${r.id}`)}">${x[m] ? b : a}</button>`;
    return `<li id="ressenti-${r.id}"><span>Ressenti</span><div>${miniRessenti(x, N)}
      <p class="rs-txt">Courriel du 3e jour : ${etatSondage(x, r)}.${x.apres && x.apres.commentaire ? ` « ${esc(x.apres.commentaire)} »` : ''}</p>
      <div class="jact rs-2">${btn('arrivee', 'Noter avant', 'Changer avant')}${btn('fin', 'Noter après', 'Changer après')}</div>
      ${fenetreRessenti(r, date, 'arrivee')}${fenetreRessenti(r, date, 'fin')}</div></li>`;
  }
  // Courriel du 3e jour : part dans la synchro aux 15 minutes, entre 9 h et 20 h, seulement si le modèle est activé dans l'onglet Courriels
  async function envoyerSondages(envoyer = A.envoyerClient, { forcer = false } = {}) {
    const m = C.modele(db, 'sondage_ressenti');
    if (!m || !m.actif) return 0;
    const h = Number(new Date().toLocaleString('en-CA', { timeZone: L.TZ, hour: '2-digit', hour12: false }));
    if (!forcer && (h < 9 || h >= 20)) return 0;
    let n = 0;
    for (const r of RS.aEnvoyer(db)) {
      const jeton = RS.creerJeton(db, r);
      const prenom = String(r.nom || '').split(' ')[0];
      const prod = L.produit(db, r.produit);
      const v = { prenom, date_visite: 'le ' + L.longDate(r.date), parcours: prod ? prod.nom : '', mes_notes: RS.mesNotes(db, r.id, RS.notes(settings(db))), lien_sondage: `${BASE_URL()}/ressenti/${jeton}`,
        prochaine_visite: RS.prochaineVisite(db, r, { CL, AC, lienEspace: `${BASE_URL()}/mon-espace`, lienSite: 'https://ankhora.care' }) };
      const c = C.special(db, 'sondage_ressenti', v);
      const ok = c && await envoyer(r.courriel, 'sondage_ressenti', c);
      if (ok) n++;
      else db.prepare('DELETE FROM ressenti_sondages WHERE reservation_id = ?').run(r.id); // on réessaie au prochain tour
    }
    return n;
  }
  function pageSondage(s, { err, merci } = {}) {
    const r = db.prepare('SELECT * FROM reservations WHERE id = ?').get(s.reservation_id) || {};
    const N = RS.notes(settings(db));
    const prenom = String(r.nom || '').split(' ')[0];
    const x = RS.deReservation(db, s.reservation_id);
    if (merci) {
      const st = settings(db);
      const cols = ['arrivee', 'fin', 'apres'].filter((m) => x[m]);
      const tab = cols.length > 1 ? `<table class="rs-t rs-pub"><thead><tr><th></th>${cols.map((m) => `<th>${esc(m === 'apres' ? 'Aujourd’hui' : RS.MOMENTS[m])}</th>`).join('')}</tr></thead><tbody>${N.map((n, i) => `<tr><th>${esc(n.nom)}</th>${cols.map((m) => `<td>${RS.valeursDe(x[m])[i] ?? '–'}</td>`).join('')}</tr>`).join('')}</tbody></table>` : '';
      const google = /^https:\/\//.test(st.lien_avis_google || '') ? `<p>Votre avis peut aider d’autres personnes à faire le pas. Si vous en avez envie, laissez-nous un mot sur Google.</p><p><a class="btn btn--line" href="${esc(st.lien_avis_google)}" target="_blank" rel="noopener">Laisser un avis Google</a></p>` : '';
      return page('Merci', `<div class="card"><h2>Merci${prenom ? ' ' + esc(prenom) : ''} !</h2><p>Vos notes sont bien reçues.${tab ? ' Voici votre ressenti depuis votre visite :' : ''}</p>${tab}
        ${google}<p><a class="btn" href="/mon-espace">Choisir ma prochaine visite</a></p><p class="muted">Une question ? Appelez-nous au <a href="tel:+14503240369">${PHONE}</a>.</p></div>`, { hero: { img: photoEtat(null), titre: 'Merci' } });
    }
    const v = RS.valeursDe(x.apres);
    const av = RS.valeursDe(x.arrivee); const fi = RS.valeursDe(x.fin);
    const rangee = (n, i) => `<fieldset class="rs-q"><legend>${esc(n.nom)}${n.bas ? ' <small>(0 = aucune, 10 = beaucoup)</small>' : ' <small>(0 = très bas, 10 = excellent)</small>'}</legend>${av[i] != null || fi[i] != null ? `<p class="rs-avant">Lors de votre visite : ${[av[i] != null ? av[i] + ' avant' : '', fi[i] != null ? fi[i] + ' après' : ''].filter(Boolean).join(', ')}</p>` : ''}<div class="rs-ch">${Array.from({ length: 11 }, (_, k) => `<label><input type="radio" name="n${i}" value="${k}"${v[i] === k ? ' checked' : ''} required><span>${k}</span></label>`).join('')}</div></fieldset>`;
    return page('Votre ressenti', `<style>.rs-q{border:0;margin:0 0 18px;padding:0}.rs-q legend{font-weight:600;margin-bottom:8px}.rs-ch{display:flex;flex-wrap:wrap;gap:6px}.rs-ch label{cursor:pointer}.rs-ch input{position:absolute;opacity:0}.rs-ch span{display:inline-block;min-width:38px;text-align:center;padding:9px 0;border:1px solid #D9CDBB;border-radius:10px;background:#fff}.rs-ch input:checked+span{background:#1A1714;color:#fff;border-color:#1A1714}.rs-ch input:focus-visible+span{outline:2px solid #C57B4E}.rs-avant{margin:0 0 8px;color:#7A716A;font-size:14px}</style>
      <form method="post" class="card"><h2>Bonjour${prenom ? ' ' + esc(prenom) : ''},</h2><p>Comment vous sentez-vous aujourd’hui, 3 jours après votre visite${r.date ? ' du ' + esc(L.longDate(r.date)) : ''} ? Une note de 0 à 10 pour chacune, à comparer avec celles de votre journée.</p>
      ${err ? `<p class="err">${esc(err)}</p>` : ''}${N.map(rangee).join('')}
      <label>Un mot sur votre journée ? (facultatif)</label><textarea name="commentaire" rows="4" maxlength="2000">${esc((x.apres && x.apres.commentaire) || '')}</textarea>
      <p><button class="btn">Envoyer mes notes</button></p><p class="muted">Seule l’équipe d’Ankhora voit vos notes. Pour ne plus être sondée et effacer vos notes, écrivez à <a href="mailto:hello@ankhora.care">hello@ankhora.care</a>.</p></form>`, { hero: { img: photoEtat(null), titre: 'Votre ressenti' } });
  }
  function blocRessentiFiche(k, moi) {
    if (!moi || moi.role === 'soutien') return '';
    const c = RS.consentement(db, k);
    const N = RS.notes(settings(db));
    const vis = RS.deCliente(db, k);
    const etat = !c ? 'Pas encore demandé : on le demande à l’accueil, dans sa carte de la Journée.' : c.statut === 'oui' ? `A accepté le ${esc(heureLocale(c.quand))}${c.qui ? ' (noté par ' + esc(c.qui) + ')' : ''}.` : `A refusé ou retiré son accord le ${esc(heureLocale(c.quand))}.`;
    // Ses moyennes, toutes visites confondues
    const moy = {};
    for (const m of ['arrivee', 'fin', 'apres']) moy[m] = N.map((n, i) => { const v = vis.map((x) => RS.valeursDe(x[m])[i]).filter((y) => y != null); return v.length ? Math.round((v.reduce((t, y) => t + y, 0) / v.length) * 10) / 10 : null; });
    const fx = { arrivee: { n1: moy.arrivee[0], n2: moy.arrivee[1], n3: moy.arrivee[2], n4: moy.arrivee[3] }, fin: { n1: moy.fin[0], n2: moy.fin[1], n3: moy.fin[2], n4: moy.fin[3] }, apres: { n1: moy.apres[0], n2: moy.apres[1], n3: moy.apres[2], n4: moy.apres[3] } };
    const fmt = (h) => h.replace(/>(\d+)\.(\d)</g, '>$1,$2<').replace(/>([+-]?\d+)\.(\d)\d*</g, '>$1,$2<');
    const ligneEtat = (x) => (x.sondage ? (x.sondage.repondu_le ? `courriel du 3e jour envoyé le ${esc(heureLocale(x.sondage.envoye_le))}, répondu le ${esc(heureLocale(x.sondage.repondu_le))}` : `courriel du 3e jour envoyé le ${esc(heureLocale(x.sondage.envoye_le))}, pas encore de réponse`) : 'courriel du 3e jour pas envoyé');
    const visite = (x) => `<div class="rsf-v"><p class="lbl"><a href="/equipe?date=${esc(x.date)}#ressenti-${x.id}">${esc(L.longDate(x.date))}</a> · ${esc(x.produit_nom || 'Visite')}${x.etat ? ' · ' + esc(x.etat) : ''}</p>${miniRessenti(x, N, undefined, true)}<p class="muted">${ligneEtat(x)}.</p>${x.apres && x.apres.commentaire ? `<p>« ${esc(x.apres.commentaire)} »</p>` : ''}</div>`;
    return `<style>.rsf .rs-t{border-collapse:collapse;font-size:14px;margin:4px 0 6px;width:auto;min-width:0}.rsf .rs-t th,.rsf .rs-t td{padding:5px 12px;text-align:center;border-bottom:1px solid #ECE4D7;background:transparent}.rsf .rs-t tbody th{text-align:left;font-weight:400}.rsf .rs-t thead th{font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#7A716A;font-weight:600}.rs-mieux{color:#3F7D63}.rs-moins{color:#A5532E}.rsf{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:14px}.rsf-v{background:#fff;border:1px solid #D9CDBB;border-radius:12px;padding:12px 14px}.rsf-v .lbl{margin:0 0 4px}.rsf-v p{margin:4px 0}</style>
      <h2>Ressenti de 0 à 10</h2><p class="muted">${etat} Les notes se prennent dans sa carte de la Journée.</p>
      ${vis.length ? `<div class="rsf">${vis.length > 1 ? `<div class="rsf-v"><p class="lbl">Ses moyennes · ${vis.length} visites</p>${fmt(miniRessenti(fx, N, undefined, true))}</div>` : ''}${vis.map(visite).join('')}</div>` : ''}
      ${c && c.statut === 'oui' ? `<details style="margin-top:10px"><summary class="muted" style="cursor:pointer">Elle retire son accord</summary><form method="post" action="/equipe/ressenti/accord" style="margin-top:8px"><input type="hidden" name="k" value="${esc(k)}"><input type="hidden" name="statut" value="non"><input type="hidden" name="retour" value="/equipe/clients/fiche?k=${encodeURIComponent(k)}">
        <label><input type="checkbox" name="confirme" value="1" required> Ses notes seront effacées et elle ne recevra plus le sondage.</label> <button class="btn btn--line btn--sm">Retirer son accord</button></form></details>` : ''}`;
  }
  function blocRessentiIndicateurs(du, au) {
    const N = RS.notes(settings(db));
    const x = RS.synthese(db, du, au);
    const f = (o) => (o ? (Math.round(o.moyenne * 10) / 10).toLocaleString('fr-CA') : '–');
    const ecart = (a, b, bas) => {
      if (!a || !b) return '–';
      const d = Math.round((b.moyenne - a.moyenne) * 10) / 10;
      const mieux = bas ? d < 0 : d > 0;
      return `<b style="color:${d === 0 ? 'inherit' : mieux ? '#7FB3A0' : '#E0A58A'}">${d > 0 ? '+' : ''}${d.toLocaleString('fr-CA')}</b>`;
    };
    return `<section>
        <h2 class="serif">Ressenti des clientes, sans nom</h2>
        <p class="sub">Moyenne des notes de 0 à 10 des visites de la période, seulement pour les personnes qui ont accepté. ${x.personnes} personne${x.personnes > 1 ? 's' : ''}, ${x.visites} visite${x.visites > 1 ? 's' : ''}. Pour la tension, une baisse est une bonne nouvelle.</p>
        ${!x.moyennes ? `<p class="msg">Il faut au moins ${RS.MIN_GROUPE} personnes pour montrer une moyenne, pour que personne ne puisse être reconnu.</p>` : `<div class="tw"><table><thead><tr><th>Note</th><th>À l’arrivée</th><th>À la fin</th><th>3 jours après</th><th>Fin − arrivée</th><th>3 jours − arrivée</th></tr></thead><tbody>
          ${N.map((n, i) => { const o = x.moyennes[i]; return `<tr><td>${esc(n.nom)}</td><td>${f(o.arrivee)}</td><td>${f(o.fin)}</td><td>${f(o.apres)}</td><td>${ecart(o.arrivee, o.fin, n.bas)}</td><td>${ecart(o.arrivee, o.apres, n.bas)}</td></tr>`; }).join('')}
        </tbody></table></div>`}
      </section>`;
  }
  function pageJournee(date, msg, err, moi) {
    const j = L.journee(db, date);
    const s = settings(db);
    // 6 mois de journées à faire défiler sur le côté (au moins jusqu'à la date choisie)
    // V5 (Valérie, 13 déc. 2026) : on garde aussi les 30 derniers jours, pour revoir qui est venu et ce qui a été pris
    const PASSE = 30;
    const debut = date < L.addDays(L.today(), -PASSE) ? date : L.addDays(L.today(), -PASSE);
    const nbJ = Math.max(184 + PASSE, s.horizon_jours + 1 + PASSE, Math.round((Date.parse(date) - Date.parse(debut)) / 864e5) + 8);
    const opsM = opsDates(debut, L.addDays(debut, nbJ));
    const strip = Array.from({ length: nbJ }, (_, i) => L.addDays(debut, i)).map((d) => {
      const n = L.occupation(db, d);
      const bloque = L.jour(db, d).bloque;
      const ouvert = s.jours_ouverts.includes(L.weekday(d)) && !bloque;
      const mois = d.endsWith('-01') || d === L.today() ? `<span class="mois">${esc(L.longDate(d).split(' ').slice(2, 3).join(''))}</span>` : '';
      return `<a href="/equipe?date=${d}" class="${d === date ? 'cur' : ''} ${d < L.today() ? 'passe' : ''} ${n > s.places_par_jour ? 'warn' : ''} ${d.endsWith('-01') ? 'debut' : ''} ${opsM[d] ? 'aops' : ''}"${opsM[d] ? ` title="${opsM[d]} opération${opsM[d] > 1 ? 's' : ''} à savoir"` : ''}>${mois}${L.JOURS[L.weekday(d)].slice(0, 3)} ${Number(d.slice(8))}<br>${ouvert ? `${n}/${s.places_par_jour}` : bloque ? 'bloqué' : 'fermé'}${n && !ouvert ? ` · ${n}` : ''}${opsM[d] ? '<i class="opdot"></i>' : ''}</a>`;
    }).join('');
    const enc = j.encadrement;
    const soins = S.duJour(db, date);
    const plat = (x) => String(x || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
    const achatDe = db.prepare('SELECT libelle FROM achats WHERE ligne_id = ? ORDER BY id LIMIT 1');
    const utilises = new Set();
    const soinsDe = (r) => soins.filter((so) => {
      const ok = so.reservation_id === r.id || (!so.reservation_id && plat(so.client) === plat(r.nom));
      if (ok) utilises.add(so.id);
      return ok;
    });
    const thJ = S.therapeutes(db);
    const btnConf = (r) => (r.courriel
      ? `<form method="post" action="/equipe/confirmation"><input type="hidden" name="id" value="${r.id}"><input type="hidden" name="date" value="${date}"><button class="jb" title="${r.confirmation_le ? 'Déjà envoyée le ' + esc(heureLocale(r.confirmation_le)) : 'Pas encore envoyée'}">${r.confirmation_le ? 'Renvoyer la confirmation' : 'Envoyer la confirmation'}</button></form>`
      : '<span class="jb jb--off" title="Aucun courriel au dossier">Pas de courriel</span>');
    const fiches = j.rows.map((r) => {
      const achat = r.ligne_id ? (achatDe.get(r.ligne_id) || {}).libelle : null;
      const v = visite(r, achat);
      const sos = soinsDe(r);
      const repas = R.deReservation(db, r.id);
      const etatManque = ST.PROFONDEUR[r.produit] && !r.etat;
      const details = [
        v.stations ? `<li><span>Stations</span><div class="jst">${v.stations.map((x) => `<i>${esc(x)}</i>`).join('')}</div></li>` : v.surPlace ? '<li><span>Stations</span><div>choisies sur place</div></li>' : v.promo ? '<li><span>Stations</span><div>4 stations déjà choisies par Ankhora pour la promo</div></li>' : '',
        r.espace_nom ? `<li><span>Soin nocturne</span><div>${esc(r.espace_nom)} · départ le lendemain à ${esc(s.heure_depart_immersion)}</div></li>` : '',
        r.plage ? `<li><span>Moment</span><div>${esc(r.plage)}</div></li>` : '',
        repas.length ? `<li><span>Repas</span><div>${repas.map((x) => (x.moment === 'dejeuner' ? `Petit-déjeuner du lendemain${dejInclusPour(r.produit) ? ', inclus' : ', en sus'}${x.quantite > 1 ? ' ×' + x.quantite : ''}` : `${esc(R.MOMENTS.find((m) => m.k === x.moment).nom)} : ${esc(x.choix)}${x.quantite > 1 ? ' ×' + x.quantite : ''}`)).join('<br>')}</div></li>` : '',
        `<li id="soins-${r.id}"><span>Soins</span><div>${sos.length ? sos.map((so) => ligneSoinFiche(so, thJ, date)).join('') : '<span class="muted">Aucun soin réservé.</span>'}
          ${formAjoutSoin(date, 'journee', [], thJ, `<input type="hidden" name="reservation_id" value="${r.id}">`, { client: r.nom, cle: 'f' + r.id, bouton: '+ Ajouter un soin pour ' + String(r.nom).split(' ')[0] })}</div></li>`,
        achat ? `<li><span>Achat</span><div>${esc(achat)}</div></li>` : '',
        moi && moi.role !== 'soutien' ? blocRessenti(r, date) : '',
      ].filter(Boolean).join('');
      return `<article class="jc">
        <div class="jc-qui">
          <h3>${esc(r.nom)}</h3>
          ${r.personnes > 1 ? `<p class="jn">${r.personnes} personnes</p>` : ''}
          ${r.courriel ? `<p class="jco"><a href="mailto:${esc(r.courriel)}">${esc(r.courriel)}</a></p>` : ''}
          ${r.telephone ? `<p class="jco"><a href="tel:${esc(String(r.telephone).replace(/[^\d+]/g, ''))}">${esc(r.telephone)}</a></p>` : ''}
          ${!r.courriel && !r.telephone ? '<p class="jco jw">Aucun courriel ni téléphone</p>' : ''}
        </div>
        <div class="jc-quoi">
          <p class="jtype">${esc(v.type)}${r.compte_place ? '' : ' · ne prend pas de place'}${r.hors_capacite ? ' · ajout manuel' : ''}</p>
          <p class="jparc"><b>${esc(v.titre)}</b>${r.etat ? `<span class="jsep">·</span>${esc(r.etat)}` : etatManque ? '<span class="jsep">·</span><em class="jw">état à choisir</em>' : ''}</p>
          ${v.ancien ? `<p class="jco">Ancien forfait : ${esc(v.ancien)}</p>` : ''}
          ${details ? `<ul class="jd">${details}</ul>` : ''}
          ${blocNova(r, '/equipe?date=' + date)}
        </div>
        <div class="jc-res">
          <dl>
            <div><dt>Commande</dt><dd>${esc(r.commande || '—')}</dd></div>
            <div><dt>Réservée</dt><dd>${r.source === 'client' ? 'en ligne, par le client' : 'par ' + esc(r.par || 'l’équipe')}</dd></div>
            <div><dt>Confirmation</dt><dd>${!r.courriel ? 'aucun courriel' : r.confirmation_le ? `envoyée le ${esc(heureLocale(r.confirmation_le))}` : '<em class="jw">pas encore envoyée</em>'}</dd></div>
            ${r.note ? `<div><dt>Note</dt><dd>${esc(r.note)}</dd></div>` : ''}
            ${r.corrige ? `<div><dt>Corrigée</dt><dd>${esc(r.corrige)}</dd></div>` : ''}
          </dl>
          <div class="jact">
            ${corrigeable(date, moi) ? `<a class="jb" href="#mod-${r.id}" onclick="var d=document.getElementById('mod-${r.id}');d.open=!d.open;if(d.open)d.scrollIntoView({block:'nearest'});return false">Modifier</a>` : '<span class="jb jb--off" title="Plus de 7 jours : seule une administratrice peut corriger">Journée fermée</span>'}
            ${btnConf(r)}
            <details class="jan"><summary class="jb">Annuler</summary>
              <p>Elle a prévenu ?</p>
              <form method="post" action="/equipe/annuler"><input type="hidden" name="id" value="${r.id}"><input type="hidden" name="date" value="${date}"><input type="hidden" name="motif" value="annulee"><button class="jb">Oui · sa visite lui revient</button></form>
              <form method="post" action="/equipe/annuler"><input type="hidden" name="id" value="${r.id}"><input type="hidden" name="date" value="${date}"><input type="hidden" name="motif" value="absent"><button class="jb">Non · visite comptée comme faite</button></form>
            </details>
          </div>
        </div>
        ${corrigeable(date, moi) ? `<details class="jmod" id="mod-${r.id}"><summary>Modifier la fiche de ${esc(String(r.nom).split(' ')[0])} : repas, état, parcours, contacts, note</summary><div class="jmodp">${date < L.today() ? '<p class="jw">Journée passée : la correction sera notée avec ton nom et l’heure.</p>' : ''}${formModifier(r, true)}</div></details>` : ''}
      </article>`;
    }).join('');
    // Soins de personnes qui n'ont pas de réservation ce jour-là (ajoutés sur place)
    const seuls = soins.filter((so) => !utilises.has(so.id));
    const parClient = {};
    for (const so of seuls) (parClient[plat(so.client)] = parClient[plat(so.client)] || { nom: so.client, soins: [] }).soins.push(so);
    const sansResa = Object.values(parClient);
    const fichesSoins = sansResa.map((c) => `<article class="jc jc--soin">
        <div class="jc-qui"><h3>${esc(c.nom)}</h3><p class="jco">Pas de réservation à son nom ce jour-là</p></div>
        <div class="jc-quoi"><p class="jtype">Soin seulement · ne prend pas de place</p>
          <ul class="jd"><li><span>Soin${c.soins.length > 1 ? 's' : ''}</span><div>${c.soins.map((so) => ligneSoinFiche(so, thJ, date)).join('')}</div></li></ul></div>
        <div class="jc-res"><div class="jact jact--1"><a class="jb" href="/equipe/soins?du=${date}">Voir dans Soins</a></div></div>
      </article>`).join('');
    const gardes = db.prepare("SELECT type, duree, statut FROM soins WHERE reservation_id = ? AND statut IN ('attente', 'absent')");
    const soinsGardes = (r) => { const g = gardes.all(r.id); return g.length ? ` · ${g.map((so) => `soin ${esc(S.groupe(so))} min gardé en attente : il revient à sa nouvelle date`).join(', ')}` : ''; };
    const produits = db.prepare('SELECT * FROM produits ORDER BY rowid').all();
    const esp = L.espaces(db);
    const horsPlaces = j.rows.filter((r) => !r.compte_place).reduce((t, r) => t + (r.personnes || 1), 0) + sansResa.length;
    const nuits = j.rows.filter((r) => r.espace_nom).length;
    return page('Journée', `<style>
      main.wrap{max-width:1200px}
      .jr{--carbon:#1A1714;--basalt:#2C2724;--linen:#ECE4D7;--ember:#C57B4E;--copper:#B07A55;--stone:#8E847C;--sand:#C9BBA8;--ligne:#3A332E;background:var(--carbon);color:var(--linen);border-radius:16px;padding:clamp(18px,3.5vw,40px);margin:0 calc(-1 * clamp(0px,2vw,24px))}
      .jr a{color:var(--linen)}
      .jr h1,.jr h2,.jr h3{color:var(--linen);font-family:'Source Serif 4',Georgia,serif;font-weight:400}
      .jr h1{font-size:clamp(32px,5vw,48px);margin:0 0 6px}
      .jr h2{font-size:26px;margin:40px 0 4px}
      .jr .lbl{color:var(--sand);letter-spacing:.24em}
      .jr .muted{color:var(--stone)}
      .jr .card{background:var(--basalt);border:1px solid var(--ligne);border-radius:14px;padding:20px 22px}
      .jr label{color:var(--sand);font-weight:400;font-size:12px;letter-spacing:.12em;text-transform:uppercase}
      .jr input,.jr select,.jr textarea{background:#221D1A;border:1px solid #4A413B;color:var(--linen);border-radius:10px;color-scheme:dark}
      .jr input:focus,.jr select:focus{outline:none;border-color:var(--ember)}
      .jr input[type=checkbox]{width:18px;height:18px;accent-color:var(--ember);vertical-align:-3px;margin-right:8px}
      .jr label:has(input[type=checkbox]){text-transform:none;letter-spacing:0;font-size:15px;color:var(--linen)}
      .jr .btn{background:var(--ember);border-color:var(--ember);color:var(--carbon);border-radius:999px}
      .jr .btn--line{background:transparent;color:var(--linen);border-color:var(--copper)}
      .jr .btn--sm{padding:9px 14px}
      .jr .pill{background:#241F1C;border:1px solid #4A413B;color:var(--sand);border-radius:999px;padding:4px 12px}
      .jr .pill--e{border-color:var(--ember);color:#E0A47F}
      .jr .ok{background:var(--basalt);border-left-color:var(--ember);border-radius:10px}
      .jr .err{background:#2E1F1C;border-left-color:#D9725F;color:#F2D6CF;border-radius:10px}
      .jr .strip a{background:var(--basalt);border:1px solid var(--ligne);color:var(--sand);border-radius:10px}
      .jr .strip a.cur{background:var(--ember);color:var(--carbon);border-color:var(--ember)}
      .jr .strip a.warn{border-color:var(--ember)}
      .jr .strip a.debut{border-left:3px solid var(--copper)}
      .jr .strip a.passe:not(.cur){opacity:.55}
      .jr .strip a{position:relative}.jr .strip a.aops{border-bottom:3px solid #7FB3A0}.opdot{position:absolute;top:6px;right:6px;width:8px;height:8px;border-radius:50%;background:#7FB3A0}
      .jann{margin-top:10px}.jann li{display:flex;gap:12px;align-items:center;flex-wrap:wrap;padding:10px 0;border-top:1px solid var(--ligne)}
      .jann .pill{background:#3A332E;color:var(--sand)}
      .jr .stats{gap:14px}
      .jr .stat{background:var(--basalt);border:1px solid var(--ligne);border-radius:14px;padding:18px 20px}
      .jr .stat .lbl{font-size:11px}
      .jr .stat b{color:var(--linen);font-size:36px;line-height:1.1;margin:6px 0 4px}
      .jr .stat .muted{font-size:13px}
      .jr .stat--fort{border-color:var(--copper)}
      .jr .nova-a{background:#241F1C;border-left-color:var(--ember);border-radius:8px;color:var(--linen);margin-top:12px}
      .jr details summary{color:var(--sand)}
      .jr .rule{height:1px;background:linear-gradient(90deg,var(--copper),transparent);border:0;margin:22px 0}
      .jl{display:flex;flex-direction:column;gap:14px;margin-top:16px}
      .jc{display:grid;grid-template-columns:minmax(190px,1fr) minmax(280px,1.7fr) minmax(250px,1.2fr);gap:28px;background:var(--basalt);border:1px solid var(--ligne);border-left:3px solid var(--ember);border-radius:14px;padding:22px 24px}
      .jc--soin{border-left-color:var(--stone)}
      .jc h3{font-size:24px;margin:0 0 6px;line-height:1.15}
      .jn{display:inline-block;font-size:12px;letter-spacing:.12em;text-transform:uppercase;color:var(--ember);margin:0 0 8px}
      .jco{margin:2px 0;font-size:14px;color:var(--sand);word-break:break-word}
      .jco a{color:var(--sand);text-decoration:none}.jco a:hover{color:var(--linen);text-decoration:underline}
      .jtype{font-size:11px;letter-spacing:.2em;text-transform:uppercase;color:var(--copper);margin:2px 0 8px;font-weight:600}
      .jparc{font-family:'Source Serif 4',Georgia,serif;font-size:22px;line-height:1.25;margin:0 0 12px;color:var(--linen)}
      .jparc b{font-weight:400;color:var(--ember)}
      .jsep{color:var(--stone);margin:0 10px}
      .jw{font-style:normal;color:#E0A47F}
      .jd{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}
      .jd li{display:grid;grid-template-columns:104px 1fr;gap:12px;font-size:15px;line-height:1.45;color:var(--linen)}
      .jd li>span{font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:var(--stone);padding-top:3px}
      .jst{display:flex;flex-wrap:wrap;gap:6px}
      .jst i{font-style:normal;font-size:13px;padding:3px 11px;border-radius:999px;border:1px solid #4A413B;background:#241F1C;color:var(--linen)}
      .jc-res{display:flex;flex-direction:column;justify-content:space-between;gap:16px}
      .jc-res dl{margin:0;display:flex;flex-direction:column;gap:8px}
      .jc-res dl div{display:grid;grid-template-columns:104px 1fr;gap:12px;font-size:15px;line-height:1.45}
      .jc-res dt{font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:var(--stone);padding-top:3px}
      .jc-res dd{margin:0;color:var(--linen);word-break:break-word}
      .jact{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
      .jact--1{grid-template-columns:1fr}
      .jact form{margin:0;display:flex}
      .jan{grid-column:1 / -1}.jan summary{list-style:none}.jan summary::-webkit-details-marker{display:none}.jan[open] summary{background:#3A332E}
      .jan p{margin:10px 0 6px;color:var(--sand);font-size:14px}.jan form{margin-top:6px}
      .jmod{grid-column:1 / -1;margin-top:4px}.jmod>summary{cursor:pointer;color:var(--sand);font-size:13px;letter-spacing:.04em}
      .jmodp{background:#F6F1EA;color:#1A1714;border-radius:12px;padding:16px;margin-top:10px}.jr .jmodp h3,.jr .jmodp label{color:#1A1714}.jr .jmodp a{color:#1A1714}.jmodp .card{margin:0;box-shadow:none;background:transparent;padding:0}
      @media print{.jmod{display:none!important}}
      .jb{display:flex;align-items:center;justify-content:center;text-align:center;width:100%;min-height:48px;padding:6px 10px;margin:0;border:1px solid var(--copper);border-radius:999px;background:transparent;color:var(--linen);font:600 11px/1.25 'Source Sans 3',Arial,sans-serif;letter-spacing:.1em;text-transform:uppercase;text-decoration:none;cursor:pointer;transition:background .15s,color .15s}
      .jr a.jb{color:var(--linen)}
      .rs-t{border-collapse:collapse;font-size:13px;margin:0 0 8px}.rs-t th,.rs-t td{padding:4px 10px;text-align:center;border-bottom:1px solid var(--ligne);background:transparent}.rs-t thead th{font-size:10.5px;letter-spacing:.12em;text-transform:uppercase;color:var(--stone);font-weight:600}.rs-t tbody th{text-align:left;font-weight:400;white-space:nowrap;color:var(--sand)}.rs-mieux{color:#7FB3A0}.rs-moins{color:#E0A58A}
      .rs-txt{font-size:13px;line-height:1.45;margin:0 0 8px;color:var(--sand)}.rs-dit{margin:0 0 8px;font-size:13px}.rs-dit summary{cursor:pointer;color:var(--ember);list-style:none}.rs-dit summary::-webkit-details-marker{display:none}.rs-dit p{margin:6px 0 0;color:var(--sand);line-height:1.5}
      .rs-dlg{background:var(--basalt);color:var(--linen);border:1px solid var(--ligne);border-top:4px solid var(--ember);border-radius:14px;max-width:560px;width:calc(100% - 32px);padding:22px 22px 18px}.rs-dlg::backdrop{background:rgba(26,23,20,.82)}.jact.rs-2{grid-template-columns:repeat(2,minmax(0,1fr))}.jact.rs-2 .btn{margin:0;width:100%;min-height:40px;display:flex;align-items:center;justify-content:center;text-align:center}.rs-dlg h2{margin:0 0 12px}
      .rs-q{border:0;margin:0 0 14px;padding:0}.rs-q legend{font-weight:600;margin-bottom:6px}.rs-q small{font-weight:400;color:var(--stone)}.rs-ch{display:grid;grid-template-columns:repeat(11,minmax(0,1fr));gap:4px}.rs-ch input{position:absolute;opacity:0;width:1px;height:1px}.rs-ch span{display:block;text-align:center;padding:9px 0;border:1px solid var(--copper);border-radius:999px;font-size:13px;cursor:pointer}.rs-ch input:checked+span{background:var(--ember);border-color:var(--ember);color:var(--carbon);font-weight:600}.rs-ch input:focus-visible+span{outline:2px solid var(--linen)}
      .jb:hover{background:var(--ember);border-color:var(--ember);color:var(--carbon)}.jr a.jb:hover{color:var(--carbon)}
      .jb--off{border-color:#4A413B;color:var(--stone);cursor:default}.jb--off:hover{background:transparent;color:var(--stone);border-color:#4A413B}
      .jvide{background:var(--basalt);border:1px dashed #4A413B;border-radius:14px;padding:22px;color:var(--sand);margin-top:16px}
      @media (max-width:980px){.jc{grid-template-columns:1fr 1fr}.jc-res{grid-column:1 / -1}}
      @media (max-width:640px){.jr .stats{grid-template-columns:1fr 1fr;gap:10px}.jr .stat{padding:14px}.jr .stat b{font-size:28px}.jc{grid-template-columns:1fr;gap:18px;padding:18px}.jd li,.jc-res dl div{grid-template-columns:92px 1fr}.jact{grid-template-columns:1fr}}
    </style>
    <div class="jr">
      <p class="lbl">Fiche de la journée</p><h1>${esc(L.longDate(date))}</h1>
      ${msg ? `<p class="ok">${esc(msg)}</p>` : ''}${err ? `<p class="err">${esc(err)}</p>` : ''}
      <div class="strip" id="strip">${strip}</div>
      <script>(function(){var s=document.getElementById('strip'),c=s&&s.querySelector('.cur');if(c)s.scrollLeft=c.offsetLeft-s.offsetLeft-40;})();</script>
      ${j.jour.bloque ? '<p class="err">Journée bloquée : les clients ne peuvent pas la choisir en ligne.</p>' : ''}
      <div class="stats">
        <div class="stat stat--fort"><span class="lbl">Places prises</span><b>${j.n} / ${j.places}</b><span class="muted">${horsPlaces ? `+ ${horsPlaces} pour un soin ou une nuit seulement` : 'clients en parcours'}</span></div>
        <div class="stat"><span class="lbl">Encadrement</span><b>${enc.accueil} + ${enc.plancher}</b><span class="muted">accueil + plancher</span></div>
        <div class="stat"><span class="lbl">Soins</span><b>${soins.length}</b><span class="muted">${soins.filter((x) => !x.therapeute_id).length ? `${soins.filter((x) => !x.therapeute_id).length} à assigner` : 'bio-optimisation'}</span></div>
        <div class="stat"><span class="lbl">Soins nocturnes</span><b>${nuits} / ${esp.length}</b><span class="muted">espaces pris ce soir</span></div>
        <div class="stat"><span class="lbl">Départs à ${esc(s.heure_depart_immersion)}</span><b>${j.departs.length}</b><span class="muted">${j.departs.map((d) => esc(d.nom)).join(', ') || 'aucun'}</span></div>
      </div>
      ${j.n > j.places ? `<p class="err">Plus de ${j.places} personnes : prévoir ${enc.accueil} à l’accueil et ${enc.plancher} au plancher${enc.depasse ? ' (au-delà de la grille)' : ''}.</p>` : ''}

      ${blocOperations(date, j.jour.note)}
      <h2>Qui vient aujourd’hui</h2>
      <p class="muted">${j.rows.length ? `${j.rows.length} réservation${j.rows.length > 1 ? 's' : ''}${sansResa.length ? ` et ${sansResa.length} personne${sansResa.length > 1 ? 's' : ''} pour un soin seulement` : ''}, dans l’ordre où elles ont été prises.` : sansResa.length ? 'Aucune réservation de parcours, seulement des soins.' : ''}</p>
      ${j.rows.length || sansResa.length ? `<div class="jl">${fiches}${fichesSoins}</div>` : '<p class="jvide">Aucune réservation ce jour-là.</p>'}
      ${j.annulees.length ? `<h2>Annulées et absences</h2><p class="muted">Elles ne prennent plus de place et ne comptent pas comme venues. Une absence compte comme une visite utilisée sur l’achat. Leur soin n’a pas été donné : il reste en attente sur la commande et revient quand l’équipe ou la cliente reprend une date avec le même numéro.</p>
        <ul class="jann">${j.annulees.map((r) => `<li><b>${esc(r.nom)}</b><span class="pill">${r.statut === 'absent' ? 'Absente sans prévenir · visite comptée' : 'Annulé, a prévenu · visite à réserver'}</span><span class="muted">${esc(r.produit_nom)}${r.personnes > 1 ? ` · ${r.personnes} personnes` : ''}${r.annule_par ? ` · par ${esc(r.annule_par)}` : ''}${r.annule_le ? ` · ${esc(heureLocale(r.annule_le))}` : ''}${soinsGardes(r)}</span>
          <form method="post" action="/equipe/retablir" onsubmit="return confirm('Remettre cette réservation ?')"><input type="hidden" name="id" value="${r.id}"><input type="hidden" name="date" value="${date}"><button class="jb">Remettre</button></form></li>`).join('')}</ul>` : ''}

      <hr class="rule">
      ${blocSoins(date)}${SCRIPT_TH_VIF}
      ${blocRepas(date)}
      <form method="post" action="/equipe/jour" class="card" style="display:flex;gap:16px;align-items:flex-end;flex-wrap:wrap">
        <input type="hidden" name="date" value="${date}">
        <div style="flex:1;min-width:220px"><label style="margin-top:0">Note du jour</label><input name="note" value="${esc(j.jour.note || '')}" placeholder="Ex. : formation, marché de Noël 15h"></div>
        <label style="margin:0 0 12px"><input type="checkbox" name="bloque" value="1" ${j.jour.bloque ? 'checked' : ''}>Bloquer cette journée (aucune réservation en ligne)</label>
        <button class="btn btn--line" style="margin:0">Enregistrer</button>
      </form>

      <h2>Ajouter une réservation</h2>
      <form method="post" action="/equipe/reserver" class="card" style="margin-top:14px">
        <div class="row2">
          <div><label>Date</label><input type="date" name="date" value="${date}" required></div>
          <div><label>Nom</label><input name="nom" required></div>
          ${champsProfondeurEtat(produits, '', '')}
          <div><label>Téléphone</label><input name="telephone"></div>
          <div><label>Courriel</label><input name="courriel" type="email"></div>
          <div><label>Nombre de personnes</label><input name="personnes" type="number" min="1" max="20" value="1"></div>
${selPlage('')}
          <div><label>Espace de nuit (Immersion, VIP)</label><select name="espace"><option value="">Le premier libre</option>${esp.map((e) => `<option>${esc(e.nom)}</option>`).join('')}</select></div>
          <div><label>Numéro de commande</label><input name="commande" placeholder="AK1001"></div>
          <div><label>Note</label><input name="note"></div>
        </div>
        ${champsRepas()}
        <label><input type="checkbox" name="hors" value="1">Réserver même si la journée est complète ou fermée</label>
        <label><input type="checkbox" name="envoyer" value="1" checked>Envoyer la confirmation au client par courriel</label>
        <button class="btn">Ajouter</button>
      </form>
    </div>`, { equipe: true });
  }

  // ---------- Soins ----------
  // Formulaire « Ajouter un soin » (journée et onglet Soins) : vendu d'avance, ajouté sur place ou échangé contre une station
  function formAjoutSoin(date, retour, clients, th, extra = '', o = {}) {
    const id = 'as-' + date + '-' + retour + (o.cle ? '-' + o.cle : '');
    return `<details style="margin-top:12px" ${o.cle ? '' : `id="${retour === 'journee' ? 'ajout-soin' : 'ajout-' + date}"`}><summary class="btn btn--sm" style="display:inline-block;cursor:pointer">${esc(o.bouton || '+ Ajouter un soin')}</summary>
      <form method="post" action="/equipe/soins/ajouter" style="margin-top:10px" class="f-soin" id="${id}"><input type="hidden" name="date" value="${date}"><input type="hidden" name="retour" value="${retour}">${extra}
        <div class="row2">
          <div><label>Soin</label><select name="type">${S.TYPES.map((t) => `<option>${esc(t)}</option>`).join('')}</select></div>
          <div><label>Durée</label><select name="duree">${S.DUREES.map((d) => `<option value="${d}">${d} min</option>`).join('')}</select></div>
          <div><label>Comment il a été vendu</label><select name="vente"><option value="ajout">Ajouté sur place (vente additionnelle)</option><option value="echange">Échangé contre une station du parcours</option><option value="">Réservé d’avance ou prépayé</option></select></div>
          <div class="si-echange"><label>Station remplacée</label><select name="station_remplacee"><option value="">Je ne sais pas</option>${ST.ORDRE.map((k) => `<option value="${k}">${esc(ST.ST[k])}</option>`).join('')}</select></div>
          <div><label>Montant payé (supplément), avant taxes</label><input name="supplement" inputmode="decimal" placeholder="ex. 120"></div>
          ${o.client ? `<input type="hidden" name="client" value="${esc(o.client)}">` : `<div><label>Client</label><input name="client" list="clients-${id}" required placeholder="Nom du client"><datalist id="clients-${id}">${clients.map((c) => `<option value="${esc(c)}">`).join('')}</datalist></div>`}
          <div><label>Thérapeute qui l’a fait</label><select name="therapeute"><option value="">À assigner</option>${th.map((t) => `<option value="${t.id}">${esc(t.nom)}</option>`).join('')}</select></div>
          <div><label>Numéro de commande (facultatif)</label><input name="commande" placeholder="#AK1003"></div>
          <div><label>Heure (facultatif)</label><input name="heure" placeholder="13h00"></div>
        </div>
        <button class="btn">Ajouter ce soin</button> <span class="muted">Un soin par envoi.</span>
      </form></details>
      <script>(function(){var f=document.getElementById(${JSON.stringify(id)});if(!f)return;var P=${JSON.stringify({ c: S.PRIX.cranio, n: S.PRIX.neuro, rc: S.RABAIS_ECHANGE.cranio, rn: S.RABAIS_ECHANGE.neuro })};
        function maj(){var cr=/cr[aâ]nio/i.test(f.type.value),d=f.duree.value,v=f.vente.value;f.querySelector('.si-echange').style.display=v==='echange'?'':'none';
          var prix=(cr?P.c:P.n)[d]-(v==='echange'?(cr?P.rc:P.rn)[d]:0);if(!f.supplement.dataset.touche)f.supplement.value=v?prix:'';}
        f.supplement.addEventListener('input',function(){f.supplement.dataset.touche=1;});['type','duree','vente'].forEach(function(n){f[n].addEventListener('change',maj);});maj();})();</script>`;
  }

  // V7 (Val, 21 déc. 2026) : une seule liste des soins, lue partout. Le menu de thérapeute enregistre tout de suite,
  // et le même soin change dans la fiche client, la liste du jour, l'onglet Soins et le bilan.
  function selTherapeute(so, th) {
    const liste = th.some((t) => t.id === so.therapeute_id) || !so.therapeute_id ? th : [...th, { id: so.therapeute_id, nom: so.therapeute || 'Thérapeute' }];
    return `<select class="th-vif" data-soin="${so.id}" data-avant="${so.therapeute_id || ''}" aria-label="Thérapeute"><option value="">À assigner</option>${liste.map((t) => `<option value="${t.id}" ${t.id === so.therapeute_id ? 'selected' : ''}>${esc(t.nom)}</option>`).join('')}</select>`;
  }
  // V8 (Val, 22 déc. 2026) : dans le carré de la cliente, on dit tout de suite comment le soin a été vendu (acheté en plus ou échangé contre une station),
  // sinon « Soins vendus sur place » reste à 0 dans les Indicateurs. Le choix s'enregistre tout de suite, avec le prix de la carte.
  function selVente(so) {
    return `<select class="vente-vif" data-soin="${so.id}" data-avant="${so.vente || ''}" aria-label="Comment il a été vendu">
      <option value="">Prépayé ou réservé d’avance</option><option value="ajout" ${so.vente === 'ajout' ? 'selected' : ''}>Acheté en plus, sur place</option><option value="echange" ${so.vente === 'echange' ? 'selected' : ''}>Échangé contre une station</option></select><span class="th-ok" data-vente="${so.id}"></span>`;
  }
  function ligneSoinFiche(so, th, date) {
    return `<div class="sf"><b>${esc(so.type)} ${so.duree} min</b>${so.heure ? ` · ${esc(so.heure)}` : ''}${so.commande ? ` <span class="muted">· ${esc(so.commande)}</span>` : ''}
      <span class="sf-th">${selTherapeute(so, th)}<span class="th-ok" data-soin="${so.id}"></span></span>
      ${selVente(so)}
      <form method="post" action="/equipe/soins/annuler" class="sf-x" onsubmit="return confirm('Retirer ce soin ?')"><input type="hidden" name="id" value="${so.id}"><input type="hidden" name="date" value="${date}"><input type="hidden" name="retour" value="journee"><button title="Retirer ce soin">Retirer</button></form></div>`;
  }
  const SCRIPT_TH_VIF = `<style>.sf{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center;margin:0 0 8px}.sf-th select,.sj select,.sf select.vente-vif{width:auto;min-width:150px;margin:0;padding:6px 10px;font-size:14px}.th-ok{font-size:13px;color:#7FB3A0;margin-left:6px}.th-ok.err{color:#D9725F}
    .sf-x{margin:0}.sf-x button{background:none;border:0;color:inherit;opacity:.6;text-decoration:underline;cursor:pointer;font-size:12px;padding:0}
    .sj-g{margin:18px 0 6px;display:flex;flex-wrap:wrap;gap:8px 14px;align-items:center}.sj-g h4{margin:0;font-size:17px}.sj-g form{display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin:0}.sj-g form select{min-width:0}.sj-g form .btn{margin:0}
    .sj table{width:100%;border-collapse:collapse;background:transparent}.sj td,.sj th{padding:8px 6px;border-top:1px solid rgba(142,132,124,.35);text-align:left;vertical-align:top;font-size:14px;background:transparent;color:inherit}.sj th{font-size:11px;letter-spacing:.12em;text-transform:uppercase;opacity:.7}
    .sj tr.libre select.th-vif{border-color:#C57B4E}.sj-a{color:#C57B4E;font-weight:600}</style>
    <script>(function(){document.querySelectorAll('select.th-vif').forEach(function(s){s.addEventListener('change',function(){var id=s.getAttribute('data-soin'),v=s.value,ok=document.querySelectorAll('.th-ok[data-soin="'+id+'"]');
      ok.forEach(function(o){o.className='th-ok';o.textContent='…';});
      fetch('/equipe/soins/assigner',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded','Accept':'application/json'},body:'ajax=1&id='+encodeURIComponent(id)+'&therapeute='+encodeURIComponent(v)})
        .then(function(r){if(!r.ok)throw new Error(r.status===403?'Votre accès ne permet pas ce changement.':'Pas enregistré, réessayez.');return r.json();})
        .then(function(){document.querySelectorAll('select.th-vif[data-soin="'+id+'"]').forEach(function(x){x.value=v;x.setAttribute('data-avant',v);var tr=x.closest('tr');if(tr)tr.classList.toggle('libre',!v);});ok.forEach(function(o){o.textContent='✓ Enregistré';});})
        .catch(function(e){s.value=s.getAttribute('data-avant');ok.forEach(function(o){o.className='th-ok err';o.textContent=e.message;});});});});
      document.querySelectorAll('select.vente-vif').forEach(function(s){s.addEventListener('change',function(){var id=s.getAttribute('data-soin'),v=s.value,ok=document.querySelector('.th-ok[data-vente="'+id+'"]');if(ok){ok.className='th-ok';ok.textContent='…';}
        fetch('/equipe/soins/vente',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded','Accept':'application/json'},body:'ajax=1&id='+encodeURIComponent(id)+'&vente='+encodeURIComponent(v)})
          .then(function(r){if(!r.ok)throw new Error(r.status===403?'Votre accès ne permet pas ce changement.':'Pas enregistré, réessayez.');return r.json();})
          .then(function(j){s.setAttribute('data-avant',v);if(ok)ok.textContent='✓ Enregistré'+(j.supplement?' · '+j.supplement+' $':'');})
          .catch(function(e){s.value=s.getAttribute('data-avant');if(ok){ok.className='th-ok err';ok.textContent=e.message;}});});});})();</script>`;

  function listeSoinsJour(date, o = {}) {
    const soins = S.duJour(db, date);
    const dispo = S.dispo(db, date);
    const th = S.therapeutes(db);
    const retour = o.retour || 'journee';
    const caches = `<input type="hidden" name="date" value="${date}"><input type="hidden" name="retour" value="${retour}">${o.du ? `<input type="hidden" name="du" value="${o.du}"><input type="hidden" name="jours" value="${o.jours || 14}">` : ''}`;
    const qui = dispo.length ? `<p class="muted">Thérapeutes à l’horaire : ${dispo.map((t) => `${esc(t.nom)} (${t.moment}) ${t.assignes}/${t.max_par_jour}`).join(' · ')}</p>` : '<p class="muted">Aucune thérapeute à l’horaire ce jour-là (Réglages › Thérapeutes).</p>';
    if (!soins.length) return `${qui}<p class="muted">Aucun soin ce jour-là.</p>`;
    const choix = dispo.length ? [...dispo, ...th.filter((t) => !dispo.some((x) => x.id === t.id))] : th;
    const grps = [...new Set([...S.GROUPES, ...soins.map(S.groupe)])].filter((g) => soins.some((so) => S.groupe(so) === g));
    return `${qui}<div class="sj">${grps.map((g) => {
      const liste = soins.filter((so) => S.groupe(so) === g);
      const libres = liste.filter((so) => !so.therapeute_id).length;
      return `<div class="sj-g"><h4>${esc(g)} min · ${liste.length} soin${liste.length > 1 ? 's' : ''}${libres ? ` · <span class="sj-a">${libres} à assigner</span>` : ''}</h4>
        ${libres && th.length ? `<form method="post" action="/equipe/soins/groupe">${caches}<input type="hidden" name="groupe" value="${esc(g)}">
          Donner <select name="combien" aria-label="Combien">${libres > 1 ? `<option value="0">les ${libres}</option>` : ''}${Array.from({ length: libres }, (_, i) => i + 1).map((n) => `<option value="${n}">${n}</option>`).join('')}</select>
          à <select name="therapeute" aria-label="Thérapeute" required><option value="">choisir…</option>${choix.map((t) => `<option value="${t.id}">${esc(t.nom)}</option>`).join('')}</select>
          <button class="btn btn--sm">Donner</button></form>` : ''}</div>
        <table><tr><th>Heure</th><th>Client</th><th>Thérapeute</th>${o.vente ? '<th>Vente</th>' : ''}<th></th></tr>
        ${liste.map((so) => `<tr class="${so.therapeute_id ? '' : 'libre'}"><td>${esc(so.heure || '—')}</td>
          <td>${so.reservation_id ? `<a href="${retour === 'journee' ? '' : `/equipe?date=${date}`}#soins-${so.reservation_id}">${esc(so.client)}</a>` : esc(so.client)}${so.commande ? `<br><span class="muted">${esc(so.commande)}</span>` : ''}${so.note ? `<br><span class="muted">${esc(so.note)}</span>` : ''}</td>
          <td>${selTherapeute(so, th)}<span class="th-ok" data-soin="${so.id}"></span></td>
          ${o.vente ? `<td>${champsVente(so)}</td>` : ''}
          <td><form method="post" action="/equipe/soins/annuler" class="sf-x" onsubmit="return confirm('Annuler ce soin ?')"><input type="hidden" name="id" value="${so.id}">${caches}<button>Annuler</button></form></td></tr>`).join('')}</table>`;
    }).join('')}</div>`;
  }

  function blocSoins(date) {
    const th = S.therapeutes(db);
    const clients = [...new Set(L.journee(db, date).rows.map((r) => r.nom))];
    return `<h2 id="soins-du-jour">Soins du jour · qui fait quoi</h2>
      <p class="muted">Choisissez la thérapeute dans le menu : c’est enregistré tout de suite, et la fiche du client, l’onglet <a href="/equipe/soins?du=${date}">Soins</a> et le bilan du mois changent aussi.</p>
      <div class="card">${listeSoinsJour(date)}
      ${formAjoutSoin(date, 'journee', clients, th)}</div>`;
  }

  function champsVente(so) {
    return `<div class="vente-l"><select name="vente_${so.id}" form="assigner-tout" class="th-sel" data-avant="${so.vente || ''}" aria-label="Comment il a été vendu"><option value="">Réservé d’avance / prépayé</option><option value="ajout" ${so.vente === 'ajout' ? 'selected' : ''}>Ajouté sur place</option><option value="echange" ${so.vente === 'echange' ? 'selected' : ''}>Échangé contre une station</option></select>
          <select name="station_${so.id}" form="assigner-tout" class="th-sel" data-avant="${so.station_remplacee || ''}" aria-label="Station remplacée"><option value="">Station remplacée ?</option>${ST.ORDRE.map((k) => `<option value="${k}" ${so.station_remplacee === k ? 'selected' : ''}>${esc(ST.ST[k])}</option>`).join('')}</select>
          <input name="supp_${so.id}" form="assigner-tout" class="th-sel" data-avant="${so.supplement != null ? so.supplement : ''}" value="${so.supplement != null ? so.supplement : ''}" inputmode="decimal" placeholder="Montant $" aria-label="Montant payé avant taxes" data-prix="${S.prixVente(so.type, so.duree, 'ajout')}" data-prixe="${S.prixVente(so.type, so.duree, 'echange')}"></div>`;
  }

  /** Bilan du mois par thérapeute (V7) */
  function blocBilan(mois) {
    const suivant = (m) => (Number(m.slice(5)) === 12 ? `${Number(m.slice(0, 4)) + 1}-01` : `${m.slice(0, 4)}-${String(Number(m.slice(5)) + 1).padStart(2, '0')}`);
    const du = mois + '-01'; const au = L.addDays(suivant(mois) + '-01', -1);
    const b = S.bilan(db, du, au, L.today());
    const avant = L.addDays(du, -1).slice(0, 7); const apres = suivant(mois);
    const nomM = (m) => new Date(m + '-15T12:00:00Z').toLocaleDateString('fr-CA', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    const heures = (min) => { const h = Math.floor(min / 60), m = min % 60; return h + ' h' + (m ? ' ' + String(m).padStart(2, '0') : ''); };
    return `<h2 id="bilan" style="margin-top:36px">Bilan par thérapeute · ${esc(nomM(mois))}</h2>
      <div class="cal-nav"><a class="btn btn--line btn--sm" href="/equipe/soins?mois=${avant}#bilan">← ${esc(nomM(avant))}</a><a class="btn btn--line btn--sm" href="/equipe/soins#bilan">Ce mois-ci</a><a class="btn btn--line btn--sm" href="/equipe/soins?mois=${apres}#bilan">${esc(nomM(apres))} →</a></div>
      ${b.lignes.length ? `<div class="card"><table><tr><th>Thérapeute</th><th>Soins</th><th>Détail</th><th>Temps de soin</th></tr>
        ${b.lignes.map((l) => `<tr${l.cle === 'aucune' ? ' style="color:#A4532F"' : ''}><td><b>${esc(l.nom)}</b></td><td><b>${l.total}</b>${l.aVenir ? `<br><span class="muted">dont ${l.aVenir} à venir</span>` : ''}${l.absents ? `<br><span class="muted">+ ${l.absents} client${l.absents > 1 ? 's' : ''} absent${l.absents > 1 ? 's' : ''} (soin non fait)</span>` : ''}</td>
          <td>${Object.entries(l.groupes).map(([g, n]) => `${esc(g)} min × ${n}`).join('<br>') || '—'}
            <details><summary class="muted" style="cursor:pointer">Voir chaque soin</summary>${l.soins.map((so) => `<div><a href="/equipe?date=${so.date}">${esc(so.date)}</a> · ${esc(S.groupe(so))} min · ${esc(so.client)}${so.statut === 'absent' ? ' · absent' : ''}</div>`).join('')}</details></td>
          <td>${heures(l.minutes)}</td></tr>`).join('')}</table>
        <p class="muted">${b.total} soin${b.total > 1 ? 's' : ''} ce mois-là. Seuls les soins donnés comptent : un soin dont la cliente a annulé ou était absente n’y est pas, il attend sa nouvelle date.</p></div>` : '<p class="card">Aucun soin ce mois-là.</p>'}`;
  }

  function pageSoins(du, jours, msg, mois) {
    const th = S.therapeutes(db);
    const blocs = [];
    for (let i = 0; i < jours; i++) {
      const d = L.addDays(du, i);
      const soins = S.duJour(db, d);
      const dispo = S.dispo(db, d);
      const ouvert = settings(db).jours_ouverts.includes(L.weekday(d)) && !L.jour(db, d).bloque;
      if (!soins.length && !dispo.length && !ouvert) continue;
      const clientsJour = [...new Set(L.journee(db, d).rows.map((r) => r.nom))];
      const cap = dispo.reduce((a, t) => a + t.max_par_jour, 0);
      const libres = soins.filter((x) => !x.therapeute_id).length;
      blocs.push(`<div class="card"><h3><a href="/equipe?date=${d}">${esc(L.longDate(d))}</a></h3>
        <p class="muted">${soins.length} soin${soins.length > 1 ? 's' : ''}${cap ? ` sur ${cap} possibles` : ''}${libres ? ` · <b style="color:#A4532F">${libres} à assigner</b>` : ''}</p>
        ${soins.length > cap && cap ? '<p class="err">Plus de soins que de places chez les thérapeutes.</p>' : ''}
        ${listeSoinsJour(d, { retour: 'soins', du, jours, vente: true })}
        ${formAjoutSoin(d, 'soins', clientsJour, th, `<input type="hidden" name="du" value="${du}"><input type="hidden" name="jours" value="${jours}">`)}</div>`);
    }
    const attente = S.enAttente(db);
    return page('Soins', `${CSS_CAL}<p class="lbl">Soins de bio-optimisation</p><h1>Soins</h1>${msg ? `<p class="ok">${esc(msg)}</p>` : ''}
      <p class="muted">Une seule liste de soins : ce que vous changez ici change aussi dans la fiche du client (Journée) et dans le bilan.</p>
      <p><a class="btn btn--line btn--sm" href="#bilan">Bilan par thérapeute</a> <a class="btn btn--line btn--sm" href="#occupation">Occupation sur 30 jours</a></p>
      <h2 style="margin-top:24px">Les soins, jour par jour</h2>
      <form method="get" action="/equipe/soins" class="card" style="display:flex;gap:12px;align-items:flex-end;flex-wrap:wrap">
        <div><label style="margin-top:0">À partir du</label><input type="date" name="du" value="${du}"></div>
        <div><label style="margin-top:0">Période</label><select name="jours">${[[1, '1 jour'], [7, '1 semaine'], [14, '2 semaines'], [31, '1 mois'], [62, '2 mois'], [92, '3 mois']].map(([n, t]) => `<option value="${n}" ${n === jours ? 'selected' : ''}>${t}</option>`).join('')}</select></div>
        <button class="btn btn--line" style="margin:0">Afficher</button>
        <a class="btn btn--line btn--sm" style="margin:0" href="/equipe/soins?du=${L.today().slice(0, 8)}01&jours=31">Ce mois-ci, depuis le 1er</a></form>
      ${th.length ? '' : '<p class="err">Aucune thérapeute. Ajoutez-les dans Réglages → Thérapeutes, avec leurs jours et leur maximum de soins par jour.</p>'}
      ${blocs.join('') || '<p class="card">Aucun soin sur cette période.</p>'}
      ${blocs.length ? `<form id="assigner-tout" method="post" action="/equipe/soins/assigner-tout" class="sauver-barre"><input type="hidden" name="du" value="${du}"><input type="hidden" name="jours" value="${jours}">
        <span id="th-modifs" class="muted">Les thérapeutes s’enregistrent tout de suite. Ventes sur place : changez, puis enregistrez une fois.</span><button class="btn">Enregistrer les ventes</button></form>
        <style>.sauver-barre{position:sticky;bottom:0;z-index:5;display:flex;gap:14px;align-items:center;justify-content:space-between;flex-wrap:wrap;background:#fff;border:1px solid #D9CDBB;border-top:3px solid #C57B4E;border-radius:12px 12px 0 0;padding:12px 16px;margin-top:16px;box-shadow:0 -6px 18px rgba(26,23,20,.08)}.sauver-barre.change{border-top-color:#1A1714}.th-sel.change{border-color:#C57B4E;box-shadow:0 0 0 2px #C57B4E33}.vente-l{display:flex;gap:6px;flex-wrap:wrap}.vente-l select,.vente-l input{width:auto;min-width:0;margin:0;font-size:13px;padding:6px 8px}.vente-l input{width:100px}</style>
        <script>(function(){var f=document.getElementById('assigner-tout'),m=document.getElementById('th-modifs'),base=m.textContent;function maj(){var n=0;document.querySelectorAll('.th-sel').forEach(function(x){var c=x.value!==x.getAttribute('data-avant');x.classList.toggle('change',c);if(c)n++;});f.classList.toggle('change',n>0);m.textContent=n?n+' changement'+(n>1?'s':'')+' de vente à enregistrer':base;}
        document.querySelectorAll('.th-sel').forEach(function(x){x.addEventListener('change',maj);x.addEventListener('input',maj);});
        document.querySelectorAll('.vente-l').forEach(function(l){var v=l.querySelector('select[name^=vente_]'),st=l.querySelector('select[name^=station_]'),m=l.querySelector('input');function aff(){st.style.display=v.value==='echange'?'':'none';m.style.display=v.value?'':'none';}
          v.addEventListener('change',function(){if(v.value&&!m.value)m.value=v.value==='echange'?m.dataset.prixe:m.dataset.prix;if(v.value==='ajout'&&m.value===m.dataset.prixe)m.value=m.dataset.prix;if(v.value==='echange'&&m.value===m.dataset.prix)m.value=m.dataset.prixe;aff();maj();});aff();});window.addEventListener('beforeunload',function(e){if(f.classList.contains('change')&&!f._envoi){e.preventDefault();e.returnValue='';}});f.addEventListener('submit',function(){f._envoi=1;});})();</script>` : ''}
      ${blocBilan(mois || L.today().slice(0, 7))}
      ${attente.length ? `<h2 style="margin-top:36px">Soins en attente d’une nouvelle date</h2>
        <p class="muted">La réservation a été marquée Annulé ou Absent : le soin n’a pas été donné, il ne compte pas pour la thérapeute. Il reste sur la commande et revient seul quand la personne reprend une date (en ligne, ou par l’équipe avec le même numéro de commande).</p>
        <div class="card">${attente.map((so) => `<div>${esc(S.groupe(so))} min · ${esc(so.client)}${so.commande ? ' · ' + esc(so.commande) : ''} <span class="muted">· prévu le ${esc(so.date)}</span></div>`).join('')}</div>` : ''}
      <div id="occupation"></div>
      ${grilleSoins(du)}
      <h2 style="margin-top:36px">Ajouter un soin</h2>
      <form method="post" action="/equipe/soins/ajouter" class="card"><input type="hidden" name="du" value="${du}"><div class="row2">
        <div><label>Date</label><input type="date" name="date" value="${du}" required></div>
        <div><label>Heure (facultatif)</label><input name="heure" placeholder="13h00"></div>
        <div><label>Soin</label><select name="type">${S.TYPES.map((t) => `<option>${esc(t)}</option>`).join('')}</select></div>
        <div><label>Durée</label><select name="duree">${S.DUREES.map((d) => `<option value="${d}">${d} min</option>`).join('')}</select></div>
        <div><label>Client</label><input name="client" required></div>
        <div><label>Thérapeute</label><select name="therapeute"><option value="">À assigner</option>${th.map((t) => `<option value="${t.id}">${esc(t.nom)}</option>`).join('')}</select></div>
        <div><label>Numéro de commande</label><input name="commande"></div>
        <div><label>Note</label><input name="note"></div></div>
        <button class="btn">Ajouter</button></form>${SCRIPT_TH_VIF}`, { equipe: true });
  }

  // Repas servis ce jour-là, regroupés
  function blocRepas(date) {
    const j = R.recap(db, date, date)[date];
    if (!j) return '';
    return `<div class="card"><p class="lbl">Repas du jour</p>${R.MOMENTS.filter((m) => j[m.k]).map((m) => `<p><b>${m.nom}</b> : ${Object.entries(j[m.k]).map(([c, v]) => `<span class="pill ${c === R.A_CHOISIR ? 'pill--e' : ''}">${v.total} × ${esc(c)}</span>`).join(' ')}</p>`).join('')}</div>`;
  }

  function pageCuisine(du, au) {
    const rec = R.recap(db, du, au);
    const jours = [];
    for (let d = du; d <= au; d = L.addDays(d, 1)) jours.push(d);
    const tot = R.totaux(db, du, au);
    const poke = R.commandesPoke(db, L.today());
    const cmd = poke.map((c) => `<div class="card"><p class="lbl">Commande de poké bowls · ${esc(L.longDate(c.commande))}</p>
      <p>Cueillette ${esc(L.longDate(c.cueillette))}, pour les repas du ${esc(L.longDate(c.du))} au ${esc(L.longDate(c.au))}</p>
      ${c.lignes.length ? c.lignes.map((l) => `<span class="pill">${l.total} × ${esc(l.choix)}</span>`).join(' ') : '<p class="muted">Aucun poké pour l’instant.</p>'}</div>`).join('');
    const tab = jours.filter((d) => rec[d]).map((d) => `<tr><td><b>${esc(L.longDate(d))}</b></td><td>${R.MOMENTS.filter((m) => rec[d][m.k]).map((m) =>
      `<p style="margin:0 0 6px"><b>${m.nom}</b><br>${Object.entries(rec[d][m.k]).map(([c, v]) => `<span class="pill ${c === R.A_CHOISIR ? 'pill--e' : ''}">${v.total} × ${esc(c)}</span> <span class="muted">${esc(v.noms.join(', '))}</span>`).join('<br>')}</p>`).join('')}</td></tr>`).join('');
    return page('Cuisine', `<p class="lbl">Cuisine</p><h1>Repas à préparer</h1>
      <form method="get" action="/equipe/cuisine" class="card" style="display:flex;gap:12px;align-items:flex-end;flex-wrap:wrap">
        <div><label style="margin-top:0">Du</label><input type="date" name="du" value="${du}"></div>
        <div><label style="margin-top:0">Au</label><input type="date" name="au" value="${au}"></div>
        <button class="btn btn--line" style="margin:0">Afficher</button></form>
      ${cmd}
      <div class="card"><p class="lbl">Total de la période</p>${tot.length ? tot.map((l) => `<span class="pill ${l.choix === R.A_CHOISIR ? 'pill--e' : ''}">${l.total} × ${esc(l.choix)}</span>`).join(' ') : '<p class="muted">Aucun repas.</p>'}</div>
      ${tab ? `<table><tr><th>Jour</th><th>Repas</th></tr>${tab}</table>` : ''}
      <p class="muted">« À choisir » : le client n’a pas encore choisi son repas.</p>`, { equipe: true });
  }

  function champsRepas(items = []) {
    const menu = R.menu(db);
    return `<h3 style="margin-top:22px">Repas</h3><p class="muted">Le petit-déjeuner est servi le lendemain matin. Il est inclus dans l’Immersion ; avec un soin nocturne seul ou ajouté, il est en sus (${argent(prixRepas().dejeuner)})${R.texteDejeuner(db) ? ` : ${esc(R.texteDejeuner(db))}` : ''}.</p><div class="row2">${R.MOMENTS.map((m) => {
      const mine = items.filter((i) => i.moment === m.k);
      return [0, 1].map((n) => {
        const it = mine[n] || {};
        const choix = m.k === 'dejeuner' ? ['Petit-déjeuner'] : [R.A_CHOISIR, ...(menu[m.k] || [])]; // V8.4 : le petit-déjeuner n'a pas de choix
        if (it.choix && !choix.includes(it.choix)) choix.push(it.choix);
        return `<div><label>${m.nom}${n ? ' (autre choix)' : ''}</label><div style="display:flex;gap:8px">
          <select name="repas_${m.k}_${n}"><option value="">Aucun</option>${choix.map((c) => `<option ${c === it.choix ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select>
          <input name="repas_${m.k}_${n}_q" type="number" min="1" max="20" value="${it.quantite || 1}" style="width:80px" aria-label="Quantité"></div></div>`;
      }).join('');
    }).join('')}</div>`;
  }

  const ETATS = ['Clarté mentale', 'Recharge & Vitalité', 'Calme & Régulation', 'Ancrage & Équilibre', 'Optimisation & Performance'];
  // V8 (Val, 22 déc. 2026) : le même formulaire sert dans la page Modifier et directement dans le carré de la cliente (onglet Journée)
  function formModifier(r, enLigne) {
    const produits = db.prepare('SELECT * FROM produits ORDER BY rowid').all();
    const esp = L.espaces(db);
    const cur = r.espace_id && db.prepare('SELECT nom FROM espaces WHERE id = ?').get(r.espace_id);
    return `<form method="post" action="/equipe/modifier" class="card${enLigne ? ' jmodf' : ''}"><input type="hidden" name="id" value="${r.id}">
      <div class="row2">
        <div><label>Date</label><input type="date" name="date" value="${r.date}" required></div>
        <div><label>Nom</label><input name="nom" value="${esc(r.nom)}" required></div>
        ${champsProfondeurEtat(produits, r.produit, r.etat)}
        <div><label>Téléphone</label><input name="telephone" value="${esc(r.telephone || '')}"></div>
        <div><label>Courriel</label><input name="courriel" type="email" value="${esc(r.courriel || '')}"></div>
        <div><label>Nombre de personnes</label><input name="personnes" type="number" min="1" max="20" value="${r.personnes}"></div>
${selPlage(r.plage)}
        <div><label>Soin nocturne</label><select name="espace"><option value="">${cur ? 'Garder : ' + esc(cur.nom) : (L.produit(db, r.produit) || {}).nuit ? 'Le premier libre' : 'Aucun soin nocturne'}</option>${esp.map((e) => `<option>${esc(e.nom)}</option>`).join('')}${cur && !(L.produit(db, r.produit) || {}).nuit ? '<option value="__aucun">Retirer le soin nocturne</option>' : ''}</select></div>
        <div><label>Numéro de commande</label><input name="commande" value="${esc(r.commande || '')}"></div>
      </div>
      <label>Note</label><textarea name="note" rows="4">${esc(r.note || '')}</textarea>
      ${champsRepas(R.deReservation(db, r.id))}
      <label><input type="checkbox" name="hors" value="1" ${r.hors_capacite ? 'checked' : ''}>Accepter même si la journée est complète ou fermée</label>
      <p class="muted">Changer les repas, l’état, les contacts ou la note se fait toujours, même si la journée est complète.</p>
      <button class="btn">Enregistrer</button>${enLigne ? '' : ` <a class="btn btn--line" href="/equipe?date=${r.date}">Retour</a>`}</form>`;
  }
  // V8 : une journée passée se corrige pendant 7 jours par l'équipe ; ensuite, seulement par une administratrice (les archives restent fiables)
  const JOURS_CORRECTION = 7;
  const corrigeable = (date, moi) => date >= L.addDays(L.today(), -JOURS_CORRECTION) || (moi && moi.role === 'admin');
  function pageModifier(r, err) {
    return page('Modifier', `<p class="lbl">Modifier la réservation</p><h1>${esc(r.nom)}</h1>${err ? `<p class="err">${esc(err)}</p>` : ''}
      ${formModifier(r)}`, { equipe: true });
  }

  function pageReglages(msg) {
    const s = settings(db);
    const esp = L.espaces(db, true);
    const produits = db.prepare('SELECT * FROM produits ORDER BY rowid').all();
    return page('Réglages', `
      <p class="lbl">Réglages</p><h1>Réglages</h1>
      <p><a class="btn btn--line" href="/equipe/apercu" target="_blank">Voir ce que voit le client (aperçu)</a></p>
      <form method="post" action="/equipe/avis-test"><button class="btn btn--line">Envoyer un courriel d’essai à ${esc(A.EQUIPE)}</button></form>${msg ? `<p class="ok">${esc(msg)}</p>` : ''}
      <form method="post" action="/equipe/reglages" class="card">
        <h2>Journée</h2>
        <div class="row2">
          <div><label>Places par jour</label><input type="number" name="places" min="1" max="60" value="${s.places_par_jour}"></div>
          <input type="hidden" name="plages_ok" value="1">
          <div><label>Heures Découverte (une par ligne)</label><textarea name="plages_decouverte" rows="5">${esc(((s.plages || {})['ankhora-decouverte'] || []).join('\n'))}</textarea></div>
          <div><label>Blocs Exploration (un par ligne)</label><textarea name="plages_exploration" rows="3">${esc(((s.plages || {})['ankhora-exploration'] || []).join('\n'))}</textarea></div>
          <div><label>Personnes max par heure ou bloc (0 = sans limite)</label><input type="number" name="max_par_plage" min="0" max="60" value="${Number(s.max_par_plage) || 0}"></div>
          <div><label>Elevation : réservations max par mois (0 = sans limite)</label><input type="number" name="elevation_max_par_mois" min="0" max="24" value="${Number(s.elevation_max_par_mois) || 0}"></div>
          <div><label>Réservations ouvertes jusqu’à (jours)</label><input type="number" name="horizon" min="7" max="365" value="${s.horizon_jours}"></div>
          <div><label>Heure de départ Immersion</label><input name="depart" value="${esc(s.heure_depart_immersion)}"></div>
        </div>
        <label>Jours ouverts</label>
        <p>${L.JOURS.map((j, i) => `<label style="display:inline-block;font-weight:400;margin-right:14px"><input type="checkbox" name="jour${i}" value="1" ${s.jours_ouverts.includes(i) ? 'checked' : ''}>${j}</label>`).join('')}</p>
        <h2 style="margin-top:24px">Encadrement</h2>
        <table><tr><th>Jusqu’à (personnes)</th><th>Accueil</th><th>Plancher</th></tr>
        ${s.encadrement.map((r, i) => `<tr><td><input type="number" name="enc_max${i}" value="${r.max}"></td><td><input type="number" name="enc_acc${i}" value="${r.accueil}"></td><td><input type="number" name="enc_pla${i}" value="${r.plancher}"></td></tr>`).join('')}
        </table>
        <h2 style="margin-top:24px">Espaces de nuit</h2>
        <table><tr><th>Nom</th><th>Actif</th></tr>
        ${esp.map((e) => `<tr><td><input name="esp_nom${e.id}" value="${esc(e.nom)}"></td><td><input type="checkbox" name="esp_actif${e.id}" value="1" ${e.actif ? 'checked' : ''}></td></tr>`).join('')}
        <tr class="nouv-esp"><td><input name="esp_nouveau_0" placeholder="Nom du nouvel espace"></td><td></td></tr></table>
        <button type="button" class="btn btn--line btn--sm" onclick="ajouterLigne(this,'nouv-esp')">+ Ajouter un espace</button>
        <script>function ajouterLigne(b,c){var t=b.previousElementSibling;var l=t.querySelectorAll('.'+c),d=l[l.length-1],n=d.cloneNode(true),k=l.length;
          n.querySelectorAll('input,select').forEach(function(i){i.name=i.name.replace(/_\\d+(?=(_|$))/,'_'+k);if(i.type==='checkbox')i.checked=false;else if(i.type==='number')i.value=4;else if(i.tagName==='SELECT')i.selectedIndex=0;else i.value='';});
          d.parentNode.insertBefore(n,d.nextSibling);var f=n.querySelector('input');f.focus();}</script>
        <h2 style="margin-top:24px">Thérapeutes</h2><p class="muted">Pour chaque jour : AM (avant-midi) en haut, PM (après-midi) en bas. « Oui » = disponible ; « Appel » = sur appel (elle ne se déplace que si on l'appelle). Fins de semaine : « 1 sur 2 » ou « 1 sur 3 » à compter de la date indiquée (sa première fin de semaine de travail).</p>
        <div class="therapeutes">${S.therapeutes(db, true).map((t) => carteTherapeute({
          nom: `th_nom${t.id}`, valeurNom: t.nom, creneau: (i, m) => `th_c${t.id}_${i}_${m}`, val: (i, m) => (t.creneaux.includes(i + m) ? '1' : t.appel.includes(i + m) ? 'a' : ''),
          rythme: (d, champ) => `th_r${t.id}_${d}_${champ}`, vRythme: t.rythme, max: `th_max${t.id}`, vMax: t.max_par_jour, actif: `th_actif${t.id}`, vActif: t.actif })).join('')}
        ${ligneNouvelleTherapeute(0)}</div>
        <button type="button" class="btn btn--line btn--sm" onclick="ajouterLigne(this,'nouv-th')">+ Ajouter une thérapeute</button>
        <h2 style="margin-top:24px">Menu</h2><p class="muted">Un choix par ligne.</p>
        <div class="row2">${R.MOMENTS.map((m) => `<div><label>${m.nom}</label><textarea name="menu_${m.k}" rows="6">${esc((s.menu[m.k] || []).join('\n'))}</textarea></div>`).join('')}</div>
        <h2 style="margin-top:24px">Parcours</h2>
        <table><tr><th>Nom</th><th>Compte dans les places</th><th>Utilise un espace de nuit</th></tr>
        ${produits.map((p, i) => `<tr><td><input name="p_nom${i}" value="${esc(p.nom)}"><input type="hidden" name="p_h${i}" value="${esc(p.handle)}"><br><span class="muted">${esc(p.handle)}</span></td>
          <td><input type="checkbox" name="p_place${i}" value="1" ${p.compte_place ? 'checked' : ''}></td><td><input type="checkbox" name="p_nuit${i}" value="1" ${p.nuit ? 'checked' : ''}></td></tr>`).join('')}
        </table>
        <h2 style="margin-top:24px">Ressenti de 0 à 10</h2><p class="muted">Les 4 notes demandées à l’arrivée, à la fin et 3 jours après. Changer un nom garde les notes déjà prises. Cochez « plus bas, c’est mieux » pour une note comme la tension.</p>
        <input type="hidden" name="ressenti_ok" value="1">
        <div class="row2">${RS.notes(s).map((n, i) => `<div><label>Note ${i + 1}</label><input name="ressenti_nom_${i}" value="${esc(n.nom)}" maxlength="40"><label style="font-weight:400"><input type="checkbox" name="ressenti_bas_${i}" value="1" ${n.bas ? 'checked' : ''}> plus bas, c’est mieux</label></div>`).join('')}</div>
        <label>Lien pour laisser un avis Google (montré à tout le monde après le sondage, quelles que soient ses notes)</label><input name="lien_avis_google" value="${esc(s.lien_avis_google || '')}" placeholder="https://g.page/r/…/review">
        <button class="btn">Enregistrer</button>
      </form>`, { equipe: true });
  }

  function ligneNouvelleTherapeute(k) {
    return carteTherapeute({ cls: 'nouv-th', nom: `th_nouveau_${k}`, valeurNom: '', placeholder: 'Nom de la nouvelle thérapeute', creneau: (i, m) => `thn_${k}_${i}${m}`, val: () => '',
      rythme: (d, champ) => `thr_${k}_${d}_${champ}`, vRythme: { 6: { freq: 1 }, 0: { freq: 1 } }, max: `th_maxn_${k}`, vMax: 4 });
  }
  // Une carte par thérapeute : nom en grand, puis chaque jour avec AM en haut et PM en bas
  function carteTherapeute(c) {
    return `<div class="card th-carte ${c.cls || ''}" style="margin-bottom:14px">
      <label style="margin-top:0">Nom</label><input name="${c.nom}" value="${esc(c.valeurNom)}" ${c.placeholder ? `placeholder="${esc(c.placeholder)}"` : ''} style="font-size:18px">
      <div class="th-jours">${L.JOURS.map((j, i) => `<div class="th-jour"><b>${j.slice(0, 3)}</b>
        <span class="th-m">AM</span>${choixCreneau(c.creneau(i, 'am'), c.val(i, 'am'), `${j} avant-midi`)}
        <span class="th-m">PM</span>${choixCreneau(c.creneau(i, 'pm'), c.val(i, 'pm'), `${j} après-midi`)}</div>`).join('')}</div>
      <div class="th-bas">
        ${[[6, 'Samedis'], [0, 'Dimanches']].map(([d, nom]) => `<div><label>${nom}</label>${choixFds(c.rythme(d, 'freq'), c.rythme(d, 'deb'), c.vRythme[d].freq, c.vRythme[d].debut)}</div>`).join('')}
        <div><label>Maximum de soins par jour</label><input type="number" min="1" max="12" name="${c.max}" value="${c.vMax}" style="width:100px"></div>
        ${c.actif ? `<div><label><input type="checkbox" name="${c.actif}" value="1" ${c.vActif ? 'checked' : ''}>Active</label></div>` : ''}
      </div></div>`;
  }
  function choixCreneau(nom, val, titre) {
    return `<select name="${nom}" title="${esc(titre)}" class="th-sel">${[['', '—'], ['1', 'Oui'], ['a', 'Appel']].map(([v, t]) => `<option value="${v}" ${v === val ? 'selected' : ''}>${t}</option>`).join('')}</select>`;
  }
  function choixFds(nomF, nomD, freq, debut) {
    return `<select name="${nomF}" style="width:auto">${[[1, 'Chaque semaine'], [2, '1 sur 2'], [3, '1 sur 3'], [4, '1 sur 4']].map(([v, t]) => `<option value="${v}" ${v === freq ? 'selected' : ''}>${t}</option>`).join('')}</select> <span class="muted">à compter du</span> <input type="date" name="${nomD}" value="${esc(debut || '')}" title="Première fin de semaine de travail" style="width:auto">`;
  }

  // Cases AM/PM du formulaire → { creneaux: ["2am", ...], jours: [2, ...] }
  function creneauxForm(coche) {
    const creneaux = [], appel = [];
    for (let i = 0; i < 7; i++) for (const m of S.MOMENTS) { const v = coche(i, m); if (v === 'a') appel.push(i + m); else if (v) creneaux.push(i + m); }
    return { creneaux, appel, jours: [0, 1, 2, 3, 4, 5, 6].filter((i) => [...creneaux, ...appel].some((c) => c === i + 'am' || c === i + 'pm')) };
  }
  // Samedis et dimanches, chacun son rythme ; « commun » = ancienne forme (un seul rythme pour les deux)
  function rythmeForm(champ, commun, actuel) {
    const out = {};
    for (const d of [6, 0]) {
      if (champ(d, 'freq') !== undefined) out[d] = fdsForm(champ(d, 'freq'), champ(d, 'deb'));
      else if (commun) out[d] = commun;
      else out[d] = actuel ? actuel[d] : { freq: 1, debut: null };
    }
    return out;
  }
  const fdsForm = (freq, debut) => ({ freq: Math.min(8, Math.max(1, Number(freq) || 1)), debut: /^\d{4}-\d{2}-\d{2}$/.test(debut || '') ? debut : null });

  function saveReglages(f) {
    const int = (v, d) => (Number.isFinite(Number(v)) && v !== '' ? Math.round(Number(v)) : d);
    const s = settings(db);
    setSetting(db, 'places_par_jour', int(f.places, s.places_par_jour));
    setSetting(db, 'horizon_jours', int(f.horizon, s.horizon_jours));
    setSetting(db, 'heure_depart_immersion', (f.depart || s.heure_depart_immersion).slice(0, 20));
    if (f.plages_ok) {
      const lignes = (v) => String(v || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean).slice(0, 12);
      setSetting(db, 'plages', { ...(s.plages || {}), 'ankhora-decouverte': lignes(f.plages_decouverte), 'ankhora-exploration': lignes(f.plages_exploration) });
      setSetting(db, 'max_par_plage', Math.max(0, int(f.max_par_plage, 0)));
      if (f.elevation_max_par_mois !== undefined) setSetting(db, 'elevation_max_par_mois', Math.min(24, Math.max(0, int(f.elevation_max_par_mois, 0))));
    }
    if (R.MOMENTS.some((m) => f['menu_' + m.k] !== undefined))
      setSetting(db, 'menu', Object.fromEntries(R.MOMENTS.map((m) => [m.k, String(f['menu_' + m.k] || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean)])));
    setSetting(db, 'jours_ouverts', [0, 1, 2, 3, 4, 5, 6].filter((i) => f['jour' + i]));
    // V9.1 : les 4 notes du ressenti et le lien d'avis Google
    if (f.ressenti_ok) {
      const av = RS.notes(s);
      setSetting(db, 'ressenti_notes', av.map((n, i) => ({ nom: String(f['ressenti_nom_' + i] || '').trim().slice(0, 40) || n.nom, bas: Boolean(f['ressenti_bas_' + i]) })));
      const g = String(f.lien_avis_google || '').trim();
      setSetting(db, 'lien_avis_google', /^https:\/\/[^\s"<>]+$/.test(g) ? g : '');
    }
    setSetting(db, 'encadrement', s.encadrement.map((r, i) => ({ max: int(f['enc_max' + i], r.max), accueil: int(f['enc_acc' + i], r.accueil), plancher: int(f['enc_pla' + i], r.plancher) })));
    for (const e of L.espaces(db, true)) {
      const nom = (f['esp_nom' + e.id] || '').trim();
      db.prepare('UPDATE espaces SET nom = ?, actif = ? WHERE id = ?').run(nom || e.nom, f['esp_actif' + e.id] ? 1 : 0, e.id);
    }
    for (const t of S.therapeutes(db, true)) {
      if (f['th_nom' + t.id] === undefined) continue;
      const cr = creneauxForm((i, m) => f[`th_c${t.id}_${i}_${m}`] || f[`th_j${t.id}_${i}`]);
      const ry = rythmeForm((d, champ) => f[`th_r${t.id}_${d}_${champ}`], f['th_freq' + t.id] !== undefined ? fdsForm(f['th_freq' + t.id], f['th_fdeb' + t.id]) : null, t.rythme);
      db.prepare('UPDATE therapeutes SET nom = ?, jours = ?, creneaux = ?, appel = ?, rythme = ?, max_par_jour = ?, actif = ? WHERE id = ?').run(
        (f['th_nom' + t.id] || '').trim() || t.nom, JSON.stringify(cr.jours), JSON.stringify(cr.creneaux), JSON.stringify(cr.appel), JSON.stringify(ry),
        int(f['th_max' + t.id], t.max_par_jour), f['th_actif' + t.id] ? 1 : 0, t.id);
    }
    // Nouvelles thérapeutes : autant de lignes que voulu (th_nouveau_0, _1, …) ; th_nouveau = ancienne forme
    const nouvelles = [];
    if ((f.th_nouveau || '').trim()) nouvelles.push({ nom: f.th_nouveau, coche: (i, m) => f[`th_cn_${i}_${m}`] || f['th_jn_' + i], max: f.th_maxn });
    for (let k = 0; k < 50; k++) if ((f['th_nouveau_' + k] || '').trim()) nouvelles.push({ nom: f['th_nouveau_' + k], coche: (i, m) => f[`thn_${k}_${i}${m}`], max: f['th_maxn_' + k], ry: rythmeForm((d, champ) => f[`thr_${k}_${d}_${champ}`]) });
    for (const n of nouvelles) {
      const cr = creneauxForm(n.coche);
      db.prepare('INSERT INTO therapeutes (nom, jours, creneaux, appel, rythme, max_par_jour) VALUES (?, ?, ?, ?, ?, ?)').run(
        n.nom.trim(), JSON.stringify(cr.jours), JSON.stringify(cr.creneaux), JSON.stringify(cr.appel), JSON.stringify(n.ry || rythmeForm(() => undefined)), int(n.max, 4));
    }
    for (const k of ['esp_nouveau', ...Array.from({ length: 50 }, (_, i) => 'esp_nouveau_' + i)])
      if ((f[k] || '').trim()) db.prepare('INSERT OR IGNORE INTO espaces (nom, ordre) VALUES (?, 99)').run(f[k].trim());
    for (let i = 0; f['p_h' + i]; i++) {
      db.prepare('UPDATE produits SET nom = ?, compte_place = ?, nuit = ? WHERE handle = ?')
        .run((f['p_nom' + i] || '').trim() || f['p_h' + i], f['p_place' + i] ? 1 : 0, f['p_nuit' + i] ? 1 : 0, f['p_h' + i]);
    }
  }

  // ---------- Ambassadeurs ----------
  const SITE = () => (settings(db).amb_site || 'https://ankhora.care').replace(/\/+$/, '');
  const BASE_URL = () => process.env.BASE_URL || 'https://reservations.ankhora.care';
  // Collection Shopify « Échange de points · Ambassadeurs » : parcours, soins nocturnes et Momentum
  const COLL_AMB = 'gid://shopify/Collection/517859311786';
  const collAmb = () => { const c = settings(db).amb_collection; return c === undefined ? COLL_AMB : c; };
  const tauxAmb = () => { const t = Number(settings(db).amb_taux); return t > 0 && t < 1 ? t : AM.TAUX_DEFAUT; };
  const pts = (x) => (Math.round(x * 100) / 100).toLocaleString('fr-CA', { maximumFractionDigits: 2 });
  const dollars = (x) => Number(x || 0).toLocaleString('fr-CA', { style: 'currency', currency: 'CAD' });
  const lienAffil = (a) => `${BASE_URL()}/a/${a.code}`;
  const qr = (txt, taille = 360) => `https://api.qrserver.com/v1/create-qr-code/?size=${taille}x${taille}&margin=12&data=${encodeURIComponent(txt)}`;
  const prenomInitiale = (nom) => { const m = String(nom || '').trim().split(/\s+/); return m[0] ? m[0] + (m[1] ? ' ' + m[1][0] + '.' : '') : 'Un client'; };
  const CSS_AMB = `<style>
    .amb-kpi{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin:0 0 18px}
    .amb-kpi div{background:#1A1714;color:#D9CDBB;border-radius:16px;padding:18px 20px}
    .amb-kpi b{display:block;font-family:'Source Serif 4',Georgia,serif;font-weight:400;font-size:34px;color:#fff;line-height:1.1}
    .amb-kpi span{font-size:12px;letter-spacing:.14em;text-transform:uppercase}
    .amb-lien{display:flex;gap:10px;flex-wrap:wrap;align-items:center}.amb-lien input{flex:1;min-width:220px}
    .amb-lien .btn{margin:0}
    .amb-partage{display:grid;grid-template-columns:1fr 180px;gap:22px;align-items:center}
    .amb-partage img{width:180px;height:180px;border-radius:12px;background:#fff;border:1px solid #E6DCCD}
    .amb-steps{display:grid;grid-template-columns:repeat(3,1fr);gap:14px;margin:6px 0 0}
    .amb-steps div{border-top:1px solid #C57B4E;padding-top:12px}.amb-steps b{display:block;font-family:'Source Serif 4',Georgia,serif;font-weight:400;font-size:21px;color:#1A1714;margin-bottom:4px}
    @media (max-width:640px){.amb-partage{grid-template-columns:1fr}.amb-partage img{margin:0 auto}.amb-steps{grid-template-columns:1fr}}
  </style>`;
  const COPIER = `<script>document.querySelectorAll('[data-copier]').forEach(function(b){b.addEventListener('click',function(){var i=document.getElementById(b.getAttribute('data-copier'));i.select();try{navigator.clipboard.writeText(i.value)}catch(e){document.execCommand('copy')}var t=b.textContent;b.textContent='Copié ✓';setTimeout(function(){b.textContent=t},1800)})});
document.querySelectorAll('[data-partager]').forEach(function(b){if(!navigator.share){b.style.display='none';return}b.addEventListener('click',function(){navigator.share({title:'Ankhora',text:b.getAttribute('data-texte')||'',url:b.getAttribute('data-partager')}).catch(function(){})})});</script>`;

  function ambQui(req) {
    const v = unsign(cookies(req).ak_amb);
    if (!v) return null;
    const [id, exp] = v.split('|');
    if (!(Number(exp) > Date.now())) return null;
    const a = AM.parId(db, Number(id));
    return a && a.actif ? a : null;
  }
  function cookieAmb(id) {
    const v = sign(`${id}|${Date.now() + 30 * 24 * 3600e3}`);
    return { 'Set-Cookie': `ak_amb=${encodeURIComponent(v)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000` };
  }
  const heroAmb = { eyebrow: 'Programme ambassadeurs', title: 'Deviens ambassadeur Ankhora', sub: 'Tu vibres à cette fréquence ? Fais connaître Ankhora, et reçois des soins en retour.', img: photo('pyramide') };

  function pageInscriptionAmb(err, v = {}) {
    const t = Math.round(tauxAmb() * 100);
    return page('Deviens ambassadeur', `${CSS_AMB}
      <div class="card"><p class="lbl">Comment ça marche</p><h2>Simple, sans équipe ni niveaux.</h2>
        <p>Tu aimes Ankhora et tu as envie que les gens autour de toi le vivent aussi ? On te donne un lien à toi. Quand quelqu’un achète sur ankhora.care grâce à ce lien, tu reçois <b>${t} % de son achat en points</b>. Chaque point vaut 1 $ de services Ankhora.</p>
        <div class="amb-steps"><div><b>1. Inscris-toi</b>Tu reçois ton lien unique et ton code QR, tout de suite.</div><div><b>2. Partage-le</b>Par texto, Messenger, courriel ou sur tes réseaux.</div><div><b>3. Reçois tes points</b>${t} % de chaque achat fait avec ton lien. Échange-les contre ton prochain parcours.</div></div>
        <p class="muted" style="margin-top:16px">Exemple : une amie achète un parcours Signature de 499 $ avec ton lien : tu reçois ${pts(499 * tauxAmb())} points, soit ${dollars(499 * tauxAmb())} de services. Les points ne sont pas remboursables en argent.</p></div>
      ${err ? `<p class="err">${esc(err)}</p>` : ''}
      <form method="post" action="/ambassadeur" class="card"><p class="lbl">Inscription</p><h2>Ton portail d’ambassadeur</h2>
        <div class="row2"><div><label for="prenom">Prénom</label><input id="prenom" name="prenom" required autocomplete="given-name" value="${esc(v.prenom || '')}"></div>
        <div><label for="nom">Nom</label><input id="nom" name="nom" required autocomplete="family-name" value="${esc(v.nom || '')}"></div></div>
        <div class="row2"><div><label for="courriel">Courriel</label><input id="courriel" name="courriel" type="email" required autocomplete="email" value="${esc(v.courriel || '')}"></div>
        <div><label for="telephone">Téléphone</label><input id="telephone" name="telephone" type="tel" required autocomplete="tel" value="${esc(v.telephone || '')}"></div></div>
        <label for="adresse">Adresse postale <span class="muted">(facultatif)</span></label><input id="adresse" name="adresse" autocomplete="street-address" value="${esc(v.adresse || '')}">
        <label for="mdp">Choisis un mot de passe <span class="muted">(8 caractères ou plus, pour revenir à ton portail)</span></label><input id="mdp" name="mdp" type="password" required minlength="8" autocomplete="new-password">
        <label style="font-weight:400;margin-top:16px"><input type="checkbox" name="accord" value="1" required> J’ai compris : je reçois ${t} % des achats faits avec mon lien, en points échangeables contre des services Ankhora, jamais en argent. Mes propres achats ne donnent pas de points.</label>
        <button class="btn">Devenir ambassadeur</button>
        <p class="muted" style="margin-top:14px">Déjà inscrit ? <a href="/ambassadeur/connexion">Accéder à mon portail</a></p></form>`, { hero: heroAmb });
  }
  function pageConnexionAmb(err, ok) {
    return page('Portail ambassadeur', `${err ? `<p class="err">${esc(err)}</p>` : ''}${ok ? `<p class="ok">${esc(ok)}</p>` : ''}
      <form method="post" action="/ambassadeur/connexion" class="card"><p class="lbl">Portail ambassadeur</p><h2>Connexion</h2>
        <label for="courriel">Courriel</label><input id="courriel" name="courriel" type="email" required autocomplete="email">
        <label for="mdp">Mot de passe</label><input id="mdp" name="mdp" type="password" required autocomplete="current-password">
        <button class="btn">Ouvrir mon portail</button>
        <p class="muted" style="margin-top:14px"><a href="/ambassadeur/oubli">Mot de passe oublié ?</a> On t’envoie un lien par courriel pour en choisir un nouveau.</p>
        <p class="muted">Pas encore ambassadeur ? <a href="/ambassadeur">Inscris-toi ici</a>.</p></form>`, { hero: { ...heroAmb, title: 'Ton portail', sub: 'Ton lien, tes ventes, tes points.' } });
  }
  function pageOubliAmb(ok, err) {
    return page('Mot de passe oublié', `${err ? `<p class="err">${esc(err)}</p>` : ''}${ok ? `<p class="ok">${esc(ok)}</p>` : ''}
      <form method="post" action="/ambassadeur/oubli" class="card"><p class="lbl">Portail ambassadeur</p><h2>Mot de passe oublié</h2>
        <p class="muted">Écris le courriel de ton inscription. On t’envoie un lien, valable 24 heures, pour choisir un nouveau mot de passe.</p>
        <label for="courriel">Courriel</label><input id="courriel" name="courriel" type="email" required autocomplete="email">
        <button class="btn">Recevoir le lien</button>
        <p class="muted" style="margin-top:14px"><a href="/ambassadeur/connexion">Retour à la connexion</a></p></form>`, { hero: { ...heroAmb, title: 'Ton portail', sub: 'Un nouveau mot de passe en deux minutes.' } });
  }
  function pagePortailAmb(a, msg, err) {
    const b = AM.bilan(db, a, tauxAmb());
    const lien = lienAffil(a);
    const mes = AM.mesCommandes(db, a);
    const ech = b.echanges.filter((e) => e.type === 'echange');
    const texte = `Je te partage Ankhora, un sanctuaire de biohacking à Lac-Brome. Voici mon lien :`;
    return page('Mon portail', `${CSS_AMB}${msg ? `<p class="ok">${msg}</p>` : ''}${err ? `<p class="err">${esc(err)}</p>` : ''}
      <div class="amb-kpi"><div><span>Mes points</span><b>${pts(b.solde)}</b><span>= ${dollars(Math.floor(b.solde))} de services</span></div>
        <div><span>Achats grâce à mon lien</span><b>${b.n}</b><span>${dollars(b.ventesTotal)}</span></div>
        <div><span>Points gagnés</span><b>${pts(b.gagnes + b.ajustes)}</b><span>depuis le début</span></div>
        <div><span>Clics sur mon lien</span><b>${a.clics}</b><span>visites</span></div></div>
      <div class="card"><p class="lbl">Mon lien à partager</p><div class="amb-partage"><div>
        <div class="amb-lien"><input id="lien" readonly value="${esc(lien)}" onclick="this.select()"><button type="button" class="btn" data-copier="lien">Copier</button><button type="button" class="btn btn--line" data-partager="${esc(lien)}" data-texte="${esc(texte)}">Partager</button></div>
        <p class="muted" style="margin-top:12px">Envoie-le par texto, Messenger ou courriel. Quand quelqu’un achète sur ankhora.care dans les 30 jours qui suivent son clic, tu reçois ${Math.round(tauxAmb() * 100)} % de son achat (avant taxes) en points.</p>
        <p class="muted">Ton code : <b>${esc(a.code)}</b> · <a href="${qr(lien, 900)}" target="_blank" rel="noopener">Télécharger mon code QR</a></p></div>
        <img src="${qr(lien)}" alt="Code QR de ton lien Ankhora" width="180" height="180"></div></div>
      <form method="post" action="/ambassadeur/echanger" class="card"><p class="lbl">J’échange mes points</p><h2>Réserver mon parcours avec mes points</h2>
        ${Math.floor(b.solde) >= AM.MIN_ECHANGE ? `<p>Tu as <b>${Math.floor(b.solde)} points</b>. Choisis combien tu en utilises : on crée ton code et on t’amène sur ankhora.care, où il s’applique tout seul au paiement.</p>
        <div class="amb-lien"><input name="points" type="number" min="${AM.MIN_ECHANGE}" max="${Math.floor(b.solde)}" value="${Math.floor(b.solde)}" inputmode="numeric" style="max-width:160px"><button class="btn">Échanger et aller sur ankhora.care</button></div>
        <p class="muted" style="margin-top:12px">Le code sert une seule fois, pour un achat d’au moins sa valeur : un montant non utilisé est perdu. Il est valable 12 mois.</p>`
        : `<p>L’échange se fait à partir de ${AM.MIN_ECHANGE} points. Il te manque ${pts(AM.MIN_ECHANGE - b.solde)} points : partage ton lien !</p>`}</form>
      ${ech.length ? `<div class="card"><p class="lbl">Mes codes</p><table><thead><tr><th>Date</th><th>Code</th><th>Points</th><th></th></tr></thead><tbody>${ech.map((e) => `<tr><td>${esc(e.cree_le.slice(0, 10))}</td><td><b>${esc(e.code || '')}</b><br><span class="muted">${esc(e.note || '')}</span></td><td>${pts(e.points)}</td><td>${e.code ? `<a href="${SITE()}/discount/${encodeURIComponent(e.code)}?redirect=${encodeURIComponent(settings(db).amb_redirect || '/')}">Utiliser</a>` : ''}</td></tr>`).join('')}</tbody></table></div>` : ''}
      <div class="card"><p class="lbl">Les gens qui ont commandé grâce à mon lien</p>
        ${b.ventes.length ? `<div class="tscroll"><table><thead><tr><th>Date</th><th>Client</th><th>Achat</th><th>Points</th></tr></thead><tbody>${b.ventes.map((v) => `<tr><td>${esc(v.date)}</td><td>${esc(prenomInitiale(v.client))}</td><td>${dollars(v.montant)}</td><td>${v.points ? '+ ' + pts(v.points) : `<span class="muted">${esc(v.raison)}</span>`}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">Personne encore. Ton premier partage, c’est maintenant.</p>'}
        ${b.echanges.filter((e) => e.type === 'ajustement').map((e) => `<p class="muted">${esc(e.cree_le.slice(0, 10))} · ${e.points > 0 ? '+ ' : ''}${pts(e.points)} points ajoutés par ${esc(e.qui ? prenomDe({ nom: e.qui }) : 'l’équipe')}${e.note ? ' : ' + esc(e.note) : ''}</p>`).join('')}</div>
      <div class="card"><p class="lbl">Mes commandes</p>
        ${mes.length ? `<div class="tscroll"><table><thead><tr><th>Date</th><th>Commande</th><th>Achat</th><th>Montant</th></tr></thead><tbody>${mes.map((v) => `<tr><td>${esc(v.date)}</td><td>${esc(v.numero)}</td><td>${v.lignes.map((l) => esc(l.titre)).join('<br>')}</td><td>${dollars(v.sous_total)}${v.annule ? ' <span class="muted">(annulée)</span>' : ''}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">Aucune commande à ton courriel sur ankhora.care pour l’instant.</p>'}</div>
      <form method="post" action="/ambassadeur/profil" class="card"><p class="lbl">Mon profil</p><h2>${esc(a.prenom)} ${esc(a.nom)}</h2>
        <p class="muted">${esc(a.courriel)} · ambassadeur depuis le ${esc(a.cree_le.slice(0, 10))}</p>
        <div class="row2"><div><label for="telephone">Téléphone</label><input id="telephone" name="telephone" type="tel" value="${esc(a.telephone || '')}"></div>
        <div><label for="adresse">Adresse postale</label><input id="adresse" name="adresse" value="${esc(a.adresse || '')}"></div></div>
        <button class="btn btn--line">Enregistrer</button>
        <p class="muted" style="margin-top:14px"><a href="/ambassadeur/deconnexion">Me déconnecter</a></p></form>${COPIER}`,
    { hero: { eyebrow: 'Ambassadeur Ankhora', title: `Bonjour ${esc(a.prenom)}`, sub: 'Merci de faire rayonner Ankhora.', img: photo('terrasse') } });
  }
  /** V6 : l'équipe voit le portail d'un ambassadeur exactement comme lui, en lecture seule (aucun bouton n'agit, aucune connexion à son compte) */
  // ---------- V6.2 : « Mon espace » des clientes (Valérie, 16 déc. 2026) ----------
  function clientQui(req) {
    const v = unsign(cookies(req).ak_client);
    if (!v) return null;
    const [id, exp] = v.split('|');
    if (!(Number(exp) > Date.now())) return null;
    const c = CL.parId(db, Number(id));
    return c && c.hash ? c : null;
  }
  function cookieClient(id) {
    const v = sign(`${id}|${Date.now() + 30 * 24 * 3600e3}`);
    return { 'Set-Cookie': `ak_client=${encodeURIComponent(v)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000` };
  }
  const heroEspace = { eyebrow: 'Mon espace', title: 'Votre espace Ankhora', sub: 'Vos forfaits, vos visites et ce qu’il vous reste à vivre.', img: photo('pyramide') };
  const CSS_ESP = `<style>
    .esp-kpi{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:12px 0 4px}
    .esp-kpi div{background:#1A1714;color:#D9CDBB;border-radius:14px;padding:14px 16px}
    .esp-kpi b{display:block;font-family:'Source Serif 4',Georgia,serif;font-weight:400;font-size:30px;color:#fff;line-height:1.1}
    .esp-kpi span{font-size:11px;letter-spacing:.14em;text-transform:uppercase}
    .esp-barre{height:8px;border-radius:99px;background:#E6DCCD;overflow:hidden;margin:10px 0 4px}.esp-barre i{display:block;height:100%;background:#C57B4E}
    .esp-v{display:flex;gap:12px;justify-content:space-between;align-items:center;flex-wrap:wrap;padding:12px 0;border-top:1px solid #E6DCCD}
    .esp-v:first-of-type{border-top:0}
    .esp-pol{font-size:14px;color:#5E554E}
  </style>`;
  function contenuLiving() {
    const c = settings(db).living_contenu;
    return c && typeof c === 'object' ? c : {};
  }
  const lienSur = (u) => (/^https:\/\/[^\s"'<>]+$/.test(String(u || '').trim()) ? String(u).trim() : '');
  function carteAchat(a, apercu) {
    const ech = a.echeanceReelle ? `<p class="muted">${a.echu ? 'Date limite passée le' : 'À vivre au plus tard le'} ${esc(L.longDate(a.echeanceReelle))}</p>` : '';
    const btn = (txt) => (a.statut === 'actif' && !a.echu && a.reste > 0 ? `<a class="btn" href="/mon-espace/reserver?a=${a.id}"${apercu ? ' data-apercu="1"' : ''}>${txt}</a>` : '');
    // V8.9 : paiement en versements : où on en est, et les réservations en attente si un versement est en retard
    const vsTxt = (vs, momentum) => (!vs ? '' : vs.retard
      ? `<p class="err">Un versement est en attente : vos nouvelles réservations sont en pause jusqu’à ce qu’il passe. Appelez-nous au ${PHONE} ou écrivez à <a href="mailto:hello@ankhora.care">hello@ankhora.care</a>.</p>`
      : `<p class="muted">Versements : ${vs.recus} sur ${vs.total}${vs.attendu ? `, le prochain vers le ${esc(L.longDate(vs.attendu))}` : ''}.${momentum && !vs.complet ? ' Vos stations se débloquent à chaque versement.' : ''}</p>`);
    if (a.solde && a.solde.versements && a.solde.versements.retard) a = { ...a, reste: 0 };
    if (a.genre === 'momentum') {
      const s = a.solde;
      return `<div class="card"><p class="lbl">Momentum · carte partageable · ${esc(a.numero)}</p><h3>${s.total} stations</h3>${s.debloque < s.total ? `<p><b>${s.debloque} stations débloquées</b> sur ${s.total}</p>` : ''}${vsTxt(s.versements, true)}
        <div class="esp-barre"><i style="width:${Math.round((s.utilise / Math.max(1, s.total)) * 100)}%"></i></div>
        <p><b>${s.reste} station${s.reste > 1 ? 's' : ''} restante${s.reste > 1 ? 's' : ''}</b> · ${s.utilise} utilisée${s.utilise > 1 ? 's' : ''} ou réservée${s.utilise > 1 ? 's' : ''}</p>
        <p class="muted">${s.ancienneRegle ? 'Une Découverte utilise 1 station, une Exploration 2, une Signature 4, par personne.' : 'Votre carte se réserve en Découvertes : 1 station par personne, ou 2 Découvertes collées, une après l’autre (2 stations).'} Votre carte se partage avec un proche ou des invités.</p>
        ${ech}${btn('Réserver une visite')}</div>`;
    }
    if (a.genre === 'living') {
      const c = a.solde.compteurs;
      const l = (k, nom) => `<div><span>${nom}</span><b>${c[k].reste}</b><span>restant${c[k].reste > 1 ? 's' : ''} sur ${c[k].total}</span></div>`;
      return `<div class="card"><p class="lbl">Living · abonnement annuel · ${esc(a.numero)}</p><h3>Ce qu’il vous reste cette année</h3>
        <div class="esp-kpi">${l('signature', 'Signatures')}${l('exploration', 'Explorations')}${l('coaching', 'Coachings 45 min')}</div>
        <p class="muted">Pour réserver un coaching, écrivez-nous à <a href="mailto:hello@ankhora.care">hello@ankhora.care</a>.</p>${vsTxt(a.solde.versements)}
        ${ech}${btn('Réserver une Signature ou une Exploration')}</div>`;
    }
    if (a.genre === 'elevation') {
      const c = a.solde.compteurs.exploration;
      return `<div class="card"><p class="lbl">Elevation · abonnement annuel · ${esc(a.numero)}</p><h3>${c.reste} Exploration${c.reste > 1 ? 's' : ''} restante${c.reste > 1 ? 's' : ''} sur ${c.total}</h3>
        <div class="esp-barre"><i style="width:${Math.round((c.utilise / Math.max(1, c.total)) * 100)}%"></i></div>
        <p class="muted">Pour vous, une Exploration à la fois.${elevationMax() ? ` Jusqu’à ${elevationMax()} par mois.` : ''}</p>${vsTxt(a.solde.versements)}
        ${ech}${btn('Réserver une Exploration')}</div>`;
    }
    const total = Math.max(0, a.quantite - a.utilise);
    return `<div class="card"><p class="lbl">${esc(a.produit_nom || 'Parcours')} · ${esc(a.numero)}</p><h3>${esc(a.libelle || 'Parcours')}</h3>
      <p>${a.statut === 'annule' ? 'Annulé' : a.statut === 'rabais' ? 'Converti en rabais' : a.echu ? 'Date limite passée : le montant payé peut s’appliquer en rabais sur un parcours. Écrivez-nous.' : a.reste > 0 ? `<b>${a.reste} à réserver</b> sur ${total}` : `Tout est réservé (${total})`}</p>
      ${ech}${btn(a.reste > 1 ? `Choisir mes dates (${a.reste})` : 'Choisir ma date')}</div>`;
  }
  /** Peut-on reporter en ligne ? Seulement à 3 jours ou plus de la visite (la politique retient 25 % à moins de 72 h). */
  const reportable = (v) => Math.round((Date.parse(v.date) - Date.parse(L.today())) / 864e5) >= 3;
  const RECUS_URL = 'https://shopify.com/70548947114/account/orders';
  function commandes(achats) {
    const par = new Map();
    for (const a of achats) {
      const k = a.numero || '—';
      if (!par.has(k)) par.set(k, { numero: k, date: a.date_achat || '', lignes: [], montant: 0, annule: true });
      const c = par.get(k); c.lignes.push(a.libelle || a.produit_nom || 'Achat'); c.montant += Number(a.montant) || 0; if (a.statut !== 'annule') c.annule = false;
    }
    const liste = [...par.values()];
    if (!liste.length) return '<p class="muted" style="margin:0">Aucune commande pour l’instant.</p>';
    return `<div class="tscroll"><table><thead><tr><th>Date</th><th>Commande</th><th>Achat</th><th>Montant</th></tr></thead><tbody>${liste.map((c) => `<tr><td>${esc(c.date || '—')}</td><td>${esc(c.numero)}</td><td>${c.lignes.map(esc).join('<br>')}${c.annule ? '<br><span class="muted">annulée</span>' : ''}</td><td>${c.montant ? esc(argent(c.montant)) : '—'}</td></tr>`).join('')}</tbody></table></div>`;
  }
  function pageEspace(d, msg, { apercu = false } = {}) {
    const prenom = esc(String(d.nom || '').split(' ')[0] || 'à vous');
    const actifs = d.achats.filter((a) => a.genre !== 'carte' && a.statut !== 'annule');
    const liv = d.living ? contenuLiving() : null;
    const nomsEsp = Object.fromEntries(L.espaces(db, true).map((e) => [e.id, e.nom]));
    // V8.4 : la cliente voit aussi son soin nocturne et ses soins de bio-optimisation (V8.5 : sans promettre le petit-déjeuner)
    const ajoutsVisite = (v) => [v.espace_id && nomsEsp[v.espace_id] ? `Soin nocturne · ${esc(nomsEsp[v.espace_id])}` : null,
      ...d.soins.filter((s) => s.reservation_id === v.id && s.statut === 'confirme').map((s) => `Soin · ${esc(s.type)} ${s.duree} min`)].filter(Boolean);
    const visite = (v, futur) => `<div class="esp-v"><div><b>${esc(L.longDate(v.date))}</b><br><span class="muted">${esc(v.produit_nom || 'Visite')}${v.etat ? ' · ' + esc(v.etat) : ''}${v.personnes > 1 ? ` · ${v.personnes} personnes` : ''}${v.plage ? ' · ' + esc(v.plage) : ''}${v.statut === 'annulee' ? ' · annulée' : v.statut === 'absent' ? ' · absence' : ''}</span>${ajoutsVisite(v).length ? `<br><span class="muted">${ajoutsVisite(v).join(' · ')}</span>` : ''}</div>
      ${futur ? (reportable(v) ? `<form method="post" action="/mon-espace/reporter" onsubmit="return confirm('Libérer cette date pour en choisir une autre ?')"><input type="hidden" name="id" value="${v.id}"><button class="btn btn--line btn--sm">Reporter</button></form>`
        : '<span class="esp-pol">Moins de 72 h : appelez-nous pour la reporter</span>') : ''}</div>`;
    return page('Mon espace', `${CSS_ESP}${msg ? `<p class="ok">${msg}</p>` : ''}
      <h2>Bonjour ${prenom}</h2>
      <p class="muted">${esc(d.courriel)} · <a href="/mon-espace/deconnexion">Me déconnecter</a></p>
      <p class="lbl" style="margin-top:22px">Mes forfaits</p>
      ${actifs.length ? actifs.map((a) => carteAchat(a, apercu)).join('') : '<p class="card">Aucun forfait pour l’instant. Découvrez nos parcours sur <a href="https://ankhora.care">ankhora.care</a>.</p>'}
      ${liv ? `<p class="lbl" style="margin-top:22px">Living · entre les visites</p>
        ${liv.enseignement_titre ? `<div class="card"><p class="lbl">L’enseignement du mois</p><h3>${esc(liv.enseignement_titre)}</h3>${liv.enseignement_texte ? `<p style="white-space:pre-wrap">${esc(liv.enseignement_texte)}</p>` : ''}${lienSur(liv.enseignement_lien) ? `<a class="btn btn--line" href="${esc(lienSur(liv.enseignement_lien))}" target="_blank" rel="noopener">Voir l’enseignement</a>` : ''}</div>` : ''}
        ${liv.live_quand || lienSur(liv.live_lien) ? `<div class="card"><p class="lbl">Live Q&amp;A du mois</p><h3>${esc(liv.live_quand || 'Ce mois-ci')}</h3>${lienSur(liv.live_lien) ? `<a class="btn" href="${esc(lienSur(liv.live_lien))}" target="_blank" rel="noopener">Rejoindre le live</a>` : ''}</div>` : ''}
        ${(liv.meditations || []).length ? `<div class="card"><p class="lbl">Méditations et pratiques</p>${liv.meditations.map((m) => `<p>${lienSur(m.lien) ? `<a href="${esc(lienSur(m.lien))}" target="_blank" rel="noopener">${esc(m.titre || m.lien)}</a>` : esc(m.titre)}</p>`).join('')}</div>` : ''}
        ${!liv.enseignement_titre && !liv.live_quand && !lienSur(liv.live_lien) && !(liv.meditations || []).length ? '<p class="card">L’enseignement du mois, le lien du live et les méditations arrivent ici bientôt.</p>' : ''}` : ''}
      <p class="lbl" style="margin-top:22px">Mes prochaines visites</p>
      <div class="card">${d.aVenir.length ? d.aVenir.map((v) => visite(v, true)).join('') : '<p class="muted" style="margin:0">Aucune visite à venir.</p>'}
        <p class="esp-pol" style="margin-top:12px">Politique de report : à 3 jours ou plus, vous reportez vous-même ici, sans frais. Avec moins de 72 h d’avis, 25 % de la valeur est retenue ; moins de 48 h, 50 % ; moins de 24 h, 100 %. Pour un report à moins de 72 h, appelez-nous au <a href="tel:+14503240369">${PHONE}</a>.</p></div>
      ${d.passees.length ? `<p class="lbl" style="margin-top:22px">Mes visites passées</p><div class="card">${d.passees.slice(0, 30).map((v) => visite(v, false)).join('')}</div>` : ''}
      <p class="lbl" style="margin-top:22px">Mes commandes</p>
      <div class="card recus">${commandes(d.achats)}
        <p class="muted" style="margin-top:12px">Pour télécharger un reçu ou une facture, ouvrez Mes reçus d’achat. Vous y entrez avec le courriel de vos achats et un code reçu par courriel.</p>
        <a class="btn btn--line" href="${RECUS_URL}" target="_blank" rel="noopener">Mes reçus d’achat</a></div>`,
    { hero: { ...heroEspace, title: `Bonjour ${prenom}`, sub: 'Vos forfaits, vos visites et ce qu’il vous reste à vivre.' } });
  }
  function pageConnexionClient(err, ok) {
    return page('Mon espace', `${err ? `<p class="err">${esc(err)}</p>` : ''}${ok ? `<p class="ok">${esc(ok)}</p>` : ''}
      <form method="post" action="/mon-espace/connexion" class="card"><p class="lbl">Mon espace</p><h2>Connexion</h2>
        <label for="courriel">Courriel</label><input id="courriel" name="courriel" type="email" required autocomplete="email">
        <label for="mdp">Mot de passe</label><input id="mdp" name="mdp" type="password" required autocomplete="current-password">
        <button class="btn">Entrer dans mon espace</button>
        <p class="muted" style="margin-top:14px"><a href="/mon-espace/acces">Première visite ou mot de passe oublié ?</a> Recevez un lien par courriel pour choisir votre mot de passe.</p></form>`,
    { hero: heroEspace });
  }
  function pageAccesClient(ok, err) {
    return page('Mon espace', `${err ? `<p class="err">${esc(err)}</p>` : ''}${ok ? `<p class="ok">${esc(ok)}</p>` : ''}
      <form method="post" action="/mon-espace/acces" class="card"><p class="lbl">Mon espace</p><h2>Créer mon compte ou choisir un nouveau mot de passe</h2>
        <p class="muted">Écrivez le courriel utilisé lors de vos achats. Nous vous envoyons un lien, valable 24 heures, pour choisir votre mot de passe. Tous vos achats faits avec ce courriel s’y rattachent.</p>
        <label for="courriel">Courriel de vos achats</label><input id="courriel" name="courriel" type="email" required autocomplete="email">
        <button class="btn">Recevoir mon lien</button>
        <p class="muted" style="margin-top:14px"><a href="/mon-espace">Retour à la connexion</a></p></form>`,
    { hero: { ...heroEspace, sub: 'Un compte en deux minutes, avec le courriel de vos achats.' } });
  }
  function pageMdpClient(c, t, err) {
    return page('Mon espace', `${err ? `<p class="err">${esc(err)}</p>` : ''}
      <form method="post" action="/mon-espace/mdp" class="card"><p class="lbl">Mon espace</p><h2>Choisir mon mot de passe</h2>
        <p class="muted">${esc(c.courriel)}</p><input type="hidden" name="t" value="${esc(t)}">
        <input type="hidden" name="courriel" value="${esc(c.courriel)}" autocomplete="username">
        <label for="m1">Mot de passe (8 caractères ou plus)</label><input id="m1" type="password" name="mdp" required minlength="8" autocomplete="new-password">
        <label for="m2">Encore une fois</label><input id="m2" type="password" name="mdp2" required minlength="8" autocomplete="new-password">
        <button class="btn">Enregistrer et entrer</button></form>`, { hero: heroEspace });
  }

  // ---------- V6.2 : onglet Clients de l'équipe ----------
  const TYPES_AJ = { stations: 'Stations Momentum', signature: 'Signature Living', exploration: 'Exploration Living ou Elevation', coaching: 'Coaching Living' };
  // V8.9 : Elevation, réservations par mois (0 = sans limite, seulement le rythme suggéré). Val choisit dans Réglages.
  const elevationMax = () => Math.max(0, Number(settings(db).elevation_max_par_mois) || 0);
  function pageClients(q) {
    const rows = CL.chercher(db, q || '');
    const liste = rows.slice(0, 200);
    return page('Clients', `<p class="lbl">Ventes</p><h1>Clients</h1>
      <p class="muted">Chaque cliente avec ses achats, ses visites et ce qui lui reste. ${rows.length} au total${q ? ' pour cette recherche' : ''}.</p>
      <form method="get" class="card" style="display:flex;gap:12px;align-items:flex-end;flex-wrap:wrap"><div style="flex:1;min-width:220px"><label>Chercher</label><input name="q" value="${esc(q || '')}" placeholder="Nom, courriel ou téléphone"></div><button class="btn btn--line">Chercher</button>
        ${AU.permis('admin', 'POST', '/equipe/clients/living') ? '<a class="btn btn--line" href="/equipe/clients/living">Contenu Living</a>' : ''}
        <a class="btn" href="/equipe/offre-fidelite">Offre fidélité 24 h</a></form>
      ${liste.length ? `<div class="tscroll"><table><thead><tr><th>Cliente</th><th>Achats</th><th>Visites</th><th>Dernière activité</th><th>Mon espace</th></tr></thead><tbody>
        ${liste.map((g) => `<tr><td><a href="/equipe/clients/fiche?k=${encodeURIComponent(g.cle)}"><b>${esc(g.nom || '—')}</b></a><br><span class="muted">${esc(g.courriel)} ${esc(g.telephone || '')}</span></td>
          <td>${g.achats}</td><td>${g.visites}</td><td>${esc(g.derniere || '—')}</td><td>${g.compte ? '<span class="pill pill--e">Compte créé</span>' : '<span class="muted">—</span>'}</td></tr>`).join('')}
      </tbody></table></div>${rows.length > liste.length ? `<p class="muted">Les 200 plus récentes sont affichées. Cherchez un nom pour trouver les autres.</p>` : ''}` : '<p class="muted">Aucune cliente trouvée.</p>'}`, { equipe: true });
  }
  function pageFicheClient(k, ok, err, moi) {
    const d = CL.dossier(db, k, AC);
    if (!d.achats.length && !d.aVenir.length && !d.passees.length) return page('Cliente', '<h1>Cliente introuvable</h1><p><a href="/equipe/clients">← Clients</a></p>', { equipe: true });
    const compte = d.courriel ? CL.parCourriel(db, d.courriel) : null;
    const etat = (a) => (a.statut === 'annule' ? 'Annulé' : a.statut === 'rabais' ? 'Converti en rabais' : a.echu ? 'Échu' : a.reste > 0 ? 'À réserver' : 'Tout réservé');
    const reste = (a) => {
      const vs = a.solde && a.solde.versements;
      const vt = vs ? ` · versements ${vs.recus}/${vs.total}${vs.retard ? ' · EN RETARD, réservations en pause' : vs.attendu ? ', prochain vers le ' + vs.attendu : ''}` : '';
      if (a.genre === 'momentum') return `${a.solde.reste} station${a.solde.reste > 1 ? 's' : ''} sur ${a.solde.total}${a.solde.debloque < a.solde.total ? ` (${a.solde.debloque} débloquées)` : ''}${vt}`;
      if (a.genre === 'elevation') { const c = a.solde.compteurs.exploration; return `Explorations ${c.reste}/${c.total}${vt}`; }
      if (a.genre === 'living') { const c = a.solde.compteurs; return `Signatures ${c.signature.reste}/${c.signature.total} · Explorations ${c.exploration.reste}/${c.exploration.total} · Coachings ${c.coaching.reste}/${c.coaching.total}${vt}`; }
      if (a.genre === 'carte') return 'Carte cadeau';
      return `${a.reste} sur ${Math.max(0, a.quantite - a.utilise)}`;
    };
    const ajustables = d.achats.filter((a) => ['momentum', 'living', 'elevation'].includes(a.genre) && a.statut === 'actif');
    const histoAj = ajustables.flatMap((a) => a.solde.ajustements.map((c) => ({ ...c, numero: a.numero })));
    return page('Cliente', `<p><a href="/equipe/clients">← Clients</a></p><p class="lbl">Cliente</p><h1>${esc(d.nom || 'Sans nom')}</h1>
      ${ok ? `<p class="ok">${esc(ok)}</p>` : ''}${err ? `<p class="err">${esc(err)}</p>` : ''}
      <div class="card"><dl class="dl">${d.courriel ? `<div><dt>Courriel</dt><dd>${esc(d.courriel)}</dd></div>` : ''}${d.telephone ? `<div><dt>Téléphone</dt><dd>${esc(d.telephone)}</dd></div>` : ''}
        <div><dt>Total acheté</dt><dd>${esc(argent(d.total))}</dd></div><div><dt>Mon espace</dt><dd>${compte && compte.hash ? `Compte créé${compte.derniere_connexion ? ', dernière connexion ' + esc(compte.derniere_connexion.slice(0, 10)) : ''}` : 'Pas encore de compte'}</dd></div></dl>
        <p style="margin-top:14px"><a class="btn" href="/equipe/clients/voir?k=${encodeURIComponent(k)}">Voir ce que la cliente voit</a>${d.courriel ? ` <a class="btn btn--line" href="/equipe/offre-fidelite?${new URLSearchParams({ nom: d.nom || '', courriel: d.courriel })}">Offre fidélité 24 h</a>` : ''}</p></div>
      <h2>Achats et ce qui reste</h2>
      <div class="tscroll"><table><thead><tr><th>Date</th><th>Commande</th><th>Achat</th><th>Reste</th><th>État</th><th>Échéance</th></tr></thead><tbody>
        ${d.achats.map((a) => `<tr><td>${esc(a.date_achat || '—')}</td><td>${esc(a.numero)}</td><td>${esc(a.libelle || a.produit_nom || '—')}${a.montant ? `<br><span class="muted">${esc(argent(a.montant))}</span>` : ''}</td><td>${esc(reste(a))}</td><td>${etat(a)}</td><td>${esc(a.echeanceReelle || '—')}</td></tr>`).join('')}
      </tbody></table></div>
      ${ajustables.length ? `<h2>Poinçonner ou corriger</h2>
        <form method="post" action="/equipe/clients/ajuster" class="card"><input type="hidden" name="k" value="${esc(k)}">
          <p class="muted">Pour une visite vécue sans réservation en ligne, un coaching donné ou une correction. Un nombre négatif redonne des stations ou des visites.</p>
          <div class="row2"><div><label>Forfait</label><select name="achat">${ajustables.map((a) => `<option value="${a.id}">${esc(a.numero)} · ${a.genre === 'momentum' ? 'Momentum' : CL.NOM_FORFAIT[a.genre]}</option>`).join('')}</select></div>
          <div><label>Quoi</label><select name="type">${Object.entries(TYPES_AJ).map(([v, t]) => `<option value="${v}">${t}</option>`).join('')}</select></div></div>
          <div class="row2"><div><label>Nombre</label><input name="quantite" type="number" value="1" step="1"></div><div><label>Note</label><input name="note" maxlength="300" placeholder="Ex. : Signature du 20 décembre avec son conjoint"></div></div>
          <button class="btn">Enregistrer</button></form>
        ${histoAj.length ? `<div class="card"><p class="lbl">Historique des poinçons</p>${histoAj.map((c) => `<p class="muted">${esc(c.date)} · ${esc(c.numero)} · ${c.quantite > 0 ? '−' : '+'}${Math.abs(c.quantite)} ${esc(CL.NOMS[c.type])}${c.note ? ' · ' + esc(c.note) : ''}${c.qui ? ' · ' + esc(c.qui) : ''}</p>`).join('')}</div>` : ''}` : ''}
      ${blocCourrielClient(k, d)}
      <h2>Visites</h2>
      ${d.aVenir.length || d.passees.length ? `<div class="tscroll"><table><thead><tr><th>Date</th><th>Parcours</th><th>Personnes</th><th>Statut</th></tr></thead><tbody>
        ${[...d.aVenir, ...d.passees].map((v) => `<tr><td><a href="/equipe?date=${v.date}">${esc(v.date)}</a></td><td>${esc(v.produit_nom || v.produit)}${v.etat ? `<br><span class="muted">${esc(v.etat)}</span>` : ''}</td><td>${v.personnes || 1}</td><td>${v.statut === 'confirmee' ? (v.date >= L.today() ? 'À venir' : 'Venue') : v.statut === 'absent' ? 'Absence' : 'Annulée'}</td></tr>`).join('')}
      </tbody></table></div>` : '<p class="muted">Aucune visite.</p>'}
      ${blocRessentiFiche(k, moi)}
      ${d.soins.length ? `<h2>Soins de bio-optimisation</h2><div class="card">${d.soins.map((s) => `<p><a href="/equipe?date=${esc(s.date)}">${esc(s.date)}</a> · ${esc(s.type)} ${s.duree} min${s.therapeute ? ' · ' + esc(s.therapeute) : ''}${s.statut === 'attente' ? ' · en attente d’une nouvelle date' : s.statut === 'absent' ? ' · absente' : ''}</p>`).join('')}</div>` : ''}`, { equipe: true });
  }
  // ---------- V6.6 : envoyer un courriel à une cliente, depuis sa fiche ----------
  const MODELES_MANUELS = { apres_achat: 'Après l’achat · Comment réserver', libre: 'Message libre' };
  // ---------- V9.0 (Val, 26 déc. 2026) : offre fidélité de 24 heures ----------
  // Une cliente hésite après son parcours : l'équipe lui envoie un lien personnel au prix fidélité (15 %), bon une seule fois, qui s'éteint
  // seul après 24 heures. Le lien passe par le tableau (/offre/…), qui l'éteint à l'heure dite ; le code Shopify derrière finit à la même heure,
  // ne sert qu'une fois, seulement pour cette variante et en un seul paiement (jamais en versements).
  const OFFRES_FIDELITE = [
    { k: 'momentum10', nom: 'la carte Momentum de 10 stations', court: 'Momentum · 10 stations', handle: 'ankhora-momentum', variante: '10 stations' },
    { k: 'momentum20', nom: 'la carte Momentum de 20 stations', court: 'Momentum · 20 stations', handle: 'ankhora-momentum', variante: '20 stations' },
    { k: 'momentum40', nom: 'la carte Momentum de 40 stations', court: 'Momentum · 40 stations', handle: 'ankhora-momentum', variante: '40 stations' },
    { k: 'elevation', nom: 'l’abonnement Elevation, 24 Explorations par année', court: 'Elevation · 24 Explorations', handle: 'ankhora-elevation', variante: '' },
    { k: 'living', nom: 'l’abonnement Living', court: 'Living · l’abonnement annuel', handle: 'ankhora-living', variante: '' },
  ];
  const FIDELITE = 0.15;
  const HEURES_OFFRE = 24;
  const finTexte = (iso) => new Intl.DateTimeFormat('fr-CA', { timeZone: L.TZ || 'America/Toronto', weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
  const prixFid = (p) => Math.round(p * (1 - FIDELITE) * 100) / 100;
  const dol = (n) => (Math.round(Number(n) * 100) / 100).toLocaleString('fr-CA', { minimumFractionDigits: Number(n) % 1 ? 2 : 0, maximumFractionDigits: 2 }) + '\u00a0$';
  /** La variante en vente sur ankhora.care (en un paiement) : son id et son prix régulier, lus sur la page publique du produit */
  async function varianteOffre(o) {
    const v = await shopify.prixPublics(o.handle);
    if (!v) return null;
    return v.find((x) => (o.variante ? x.titre === o.variante : x.titre === '' || /une fois/i.test(x.titre))) || (o.variante ? null : v[0]) || null;
  }
  function etatOffre(x) {
    if (x.utilisee_le) return { t: `Utilisée${x.numero ? ' · ' + x.numero : ''}`, c: 'st--reserve' };
    if (x.retiree_le) return { t: 'Retirée', c: 'st--annule' };
    if (new Date(x.expire_le) <= new Date()) return { t: 'Terminée', c: 'st--expire' };
    return { t: `Active jusqu’au ${finTexte(x.expire_le)}`, c: 'st--a_reserver' };
  }
  function pageOffreFidelite(f = {}, { msg, err, apercu } = {}) {
    const liste = db.prepare('SELECT * FROM offres_fidelite ORDER BY id DESC LIMIT 30').all();
    const o = OFFRES_FIDELITE.find((x) => x.k === f.offre);
    return page('Clients', `<p><a href="/equipe/clients">← Clients</a></p><p class="lbl">Ventes</p><h1>Offre fidélité · 24 heures</h1>
      ${msg ? `<p class="ok">${msg}</p>` : ''}${err ? `<p class="err">${esc(err)}</p>` : ''}
      <form method="post" action="/equipe/offre-fidelite" class="card" id="offre"><input type="hidden" name="etape" value="${apercu ? 'envoyer' : 'apercu'}">
        <p class="muted">Pour une cliente qui hésite après son parcours. Elle reçoit par courriel un lien personnel au prix fidélité (15 % de rabais, en un seul paiement). Le lien fonctionne une seule fois et s’éteint seul ${HEURES_OFFRE} heures après l’envoi.</p>
        <div class="row2"><div><label>Nom de la cliente</label><input name="nom" required value="${esc(f.nom || '')}"${apercu ? ' readonly' : ''}></div>
          <div><label>Courriel</label><input name="courriel" type="email" required value="${esc(f.courriel || '')}"${apercu ? ' readonly' : ''}></div>
          <div><label>Abonnement offert</label><select name="offre" required${apercu ? ' disabled' : ''}><option value="">Choisissez…</option>${OFFRES_FIDELITE.map((x) => `<option value="${x.k}"${f.offre === x.k ? ' selected' : ''}>${esc(x.court)}</option>`).join('')}</select>${apercu ? `<input type="hidden" name="offre" value="${esc(f.offre)}">` : ''}</div></div>
        ${apercu ? `<div class="card" style="margin-top:14px"><p class="lbl">Le courriel qu’elle recevra</p><p><b>${esc(apercu.sujet)}</b></p>
          <iframe sandbox="" class="of-apercu" srcdoc="${esc(C.document(apercu.sujet, apercu.html))}" title="Aperçu du courriel" style="display:block;width:100%;height:960px;border:1px solid #C9BBA8;border-radius:12px;background:#ECE4D7"></iframe>
          <p class="muted">Le texte se modifie dans l’onglet Courriels, modèle « Offre fidélité · 24 heures ».</p></div>
          <button class="btn">Envoyer l’offre à ${esc(f.courriel)}</button> <a class="btn btn--line" href="/equipe/offre-fidelite?${new URLSearchParams({ nom: f.nom || '', courriel: f.courriel || '', offre: f.offre || '' })}">Changer</a>`
        : '<button class="btn">Voir le courriel avant d’envoyer</button>'}</form>
      <h2>Offres envoyées</h2>
      ${liste.length ? `<div class="tscroll"><table><thead><tr><th>Envoyée</th><th>Cliente</th><th>Abonnement</th><th>Prix</th><th>État</th><th></th></tr></thead><tbody>
        ${liste.map((x) => { const e = etatOffre(x); return `<tr><td>${esc(finTexte(x.cree_le))}${x.cree_par ? `<br><span class="muted">par ${esc(x.cree_par)}</span>` : ''}</td><td><b>${esc(x.nom || '—')}</b><br><span class="muted">${esc(x.courriel)}</span>${x.envoye ? '' : '<br><span class="err">Courriel non parti</span>'}</td>
          <td>${esc(x.libelle || x.offre)}</td><td>${dol(x.prix)}<br><span class="muted">au lieu de ${dol(x.prix_regulier)}</span></td><td><span class="st ${e.c}">${esc(e.t)}</span></td>
          <td>${e.c === 'st--a_reserver' ? `<form method="post" action="/equipe/offre-fidelite/retirer"><input type="hidden" name="id" value="${x.id}"><button class="btn btn--line btn--sm">Retirer</button></form>${x.envoye ? '' : `<span class="muted">Lien : ${esc(BASE_URL())}/offre/${esc(x.jeton)}</span>`}` : ''}</td></tr>`; }).join('')}
      </tbody></table></div>` : '<p class="muted">Aucune offre envoyée pour l’instant.</p>'}`, { equipe: true });
  }
  async function apercuOffre(f) {
    const o = OFFRES_FIDELITE.find((x) => x.k === f.offre);
    if (!o) throw new Error('Choisissez l’abonnement offert.');
    if (!String(f.nom || '').trim()) throw new Error('Écrivez le nom de la cliente.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(f.courriel || '').trim())) throw new Error('Écrivez le courriel de la cliente.');
    const v = await varianteOffre(o);
    if (!v) throw new Error(`${o.court} n’est pas en vente sur ankhora.care en ce moment : le lien ne pourrait pas fonctionner. Le produit doit être actif dans la boutique en ligne.`);
    const fin = new Date(Date.now() + HEURES_OFFRE * 3600e3).toISOString();
    const vals = (lien) => ({ prenom: String(f.nom).trim().split(/\s+/)[0], abonnement: o.nom, prix: dol(prixFid(v.prix)), prix_regulier: dol(v.prix), fin: finTexte(fin), lien_offre: lien });
    return { o, v, fin, vals };
  }
  async function envoyerOffre(f, qui) {
    const { o, v, fin, vals } = await apercuOffre(f);
    if (process.env.NODE_ENV !== 'test' && !shopify.configured()) throw new Error('Shopify n’est pas branché au tableau.');
    const jeton = crypto.randomBytes(18).toString('base64url');
    const code = 'AKF-' + crypto.randomBytes(5).toString('hex').toUpperCase();
    const debut = new Date().toISOString();
    let discountId;
    try {
      discountId = await shopify.creerCodeFidelite({ variantId: v.id, code, titre: `Offre fidélité 24 h · ${String(f.nom).trim()} · ${o.court}`, debut, fin, pourcentage: FIDELITE });
    } catch (e) {
      throw new Error(/write_discounts|access denied/i.test(e.message) ? 'Shopify refuse de créer le code : l’app « Ankhora Réservations » n’a pas encore la permission write_discounts (voir les étapes de la V9.0).' : 'Shopify a refusé le code : ' + e.message);
    }
    const courriel = String(f.courriel).trim().toLowerCase();
    const info = db.prepare(`INSERT INTO offres_fidelite (jeton, nom, courriel, offre, libelle, variant_id, code, discount_id, prix, prix_regulier, cree_le, expire_le, cree_par)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(jeton, String(f.nom).trim(), courriel, o.k, o.court, String(v.id), code, discountId || null, prixFid(v.prix), v.prix, debut, fin, qui || null);
    const id = Number(info.lastInsertRowid);
    const c = C.special(db, 'offre_fidelite', vals(`${BASE_URL()}/offre/${jeton}`));
    const ok = await A.envoyerClient(courriel, 'offre-fidelite-' + id, c);
    if (ok) db.prepare('UPDATE offres_fidelite SET envoye = 1 WHERE id = ?').run(id);
    return { id, ok, fin, jeton };
  }

  function blocCourrielClient(k, d) {
    const numeros = [...new Set(d.achats.map((a) => a.numero).filter(Boolean))];
    const h = E.historique(db, d.courriel);
    const etiquette = (e) => (e.statut === 'avant_v66' ? 'avant la V6.6, pas envoyé par le tableau' : e.statut === 'carte_cadeau' ? 'carte cadeau, pas de courriel' : e.qui === 'automatique' ? 'envoyé tout seul' : 'envoyé' + (e.qui ? ' par ' + e.qui : ''));
    return `<h2>Courriels</h2>
      <form method="get" action="/equipe/clients/courriel" class="card"><input type="hidden" name="k" value="${esc(k)}">
        <p class="muted">Choisissez un modèle : le texte se remplit avec son achat, vous le relisez et le changez au besoin avant de l’envoyer.</p>
        <div class="row2"><div><label>Modèle</label><select name="modele">${Object.entries(MODELES_MANUELS).map(([v, t]) => `<option value="${v}">${esc(t)}</option>`).join('')}</select></div>
        <div><label>Commande</label><select name="numero">${numeros.length ? numeros.map((n) => `<option>${esc(n)}</option>`).join('') : '<option value="">Aucune</option>'}</select></div></div>
        <button class="btn">Préparer le courriel</button></form>
      ${h.length ? `<div class="card"><p class="lbl">Courriels de cette cliente</p>${h.map((e) => `<p class="muted">${esc(heureLocale(e.quand))} · ${esc(e.sujet || MODELES_MANUELS[e.type] || e.type)}${e.numero ? ' · ' + esc(e.numero) : ''} · ${esc(etiquette(e))}</p>`).join('')}</div>` : ''}`;
  }
  function pageCourrielClient(k, f, err) {
    const d = CL.dossier(db, k, AC);
    const html = C.page(f.sujet || '', C.enHtml(f.corps || ''));
    return page('Courriel', `<p><a href="/equipe/clients/fiche?k=${encodeURIComponent(k)}">← Fiche de la cliente</a></p><p class="lbl">Courriel à une cliente</p><h1>${esc(d.nom || 'Cliente')}</h1>${err ? `<p class="err">${esc(err)}</p>` : ''}
      <style>.cr-g{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:18px;align-items:start}.cr-g textarea{width:100%;min-height:460px;font:14px/1.5 ui-monospace,Menlo,monospace}.cr-g iframe{width:100%;height:700px;border:1px solid #D9CDBB;border-radius:12px;background:#ECE4D7}@media (max-width:900px){.cr-g{grid-template-columns:1fr}}</style>
      <form method="post" action="/equipe/clients/courriel"><input type="hidden" name="k" value="${esc(k)}"><input type="hidden" name="modele" value="${esc(f.modele || 'libre')}"><input type="hidden" name="numero" value="${esc(f.numero || '')}">
      <div class="cr-g"><div>
        <label>À</label><input name="courriel" type="email" required value="${esc(f.courriel || '')}" style="width:100%">
        <label>Objet</label><input name="sujet" required value="${esc(f.sujet || '')}" style="width:100%">
        <label>Texte</label><textarea name="corps" required>${esc(f.corps || '')}</textarea>
        <p class="muted"><b>Mise en forme :</b> une ligne vide sépare les paragraphes · <code>## Titre</code> · <code>- puce</code> · <code>**gras**</code> · <code>[texte](https://lien)</code> · <code>[bouton: texte](https://lien)</code></p>
        <p><button class="btn btn--line" name="faire" value="apercu">Voir l’aperçu</button> <button class="btn" name="faire" value="envoyer" onclick="return confirm('Envoyer ce courriel à la cliente ?')">Envoyer le courriel</button></p>
        <p class="muted">Il part de hello@ankhora.care, aux couleurs d’Ankhora. Il est noté dans la fiche de la cliente.</p>
      </div><div><p class="lbl">Aperçu</p><iframe sandbox="" srcdoc="${esc(C.document(f.sujet || '', html))}" title="Aperçu du courriel"></iframe></div></div></form>`, { equipe: true });
  }
  /** Ce que voit la cliente, en lecture seule (comme l'aperçu des ambassadeurs) */
  function pageApercuClient(k) {
    const d = CL.dossier(db, k, AC);
    const barre = `<div style="position:sticky;top:0;z-index:50;display:flex;gap:12px;align-items:center;flex-wrap:wrap;background:#C57B4E;color:#fff;padding:12px 20px;font-family:'Source Sans 3',Arial,sans-serif">
      <a class="btn btn--line btn--sm" href="/equipe/clients/fiche?k=${encodeURIComponent(k)}" style="color:#fff;border-color:#fff">← Fiche de la cliente</a>
      <span style="flex:1;min-width:220px">Ce que voit <b>${esc(d.nom || 'la cliente')}</b> dans Mon espace. Lecture seule : rien ne peut être changé ici.</span></div>`;
    let html = pageEspace(d, null, { apercu: true }).replace('<body class="cl">', '<body class="cl">' + barre);
    html = html.split('method="post" action="/mon-espace/').join('onsubmit="return false" data-apercu="/mon-espace/')
      .split('href="/mon-espace/deconnexion"').join('href="#"').split('href="/mon-espace/reserver?').join('data-apercu="1" href="#?');
    return html.replace('</head>', '<style>form[data-apercu] button,a[data-apercu]{pointer-events:none;opacity:.55}</style></head>');
  }
  function pageLiving(ok) {
    const c = contenuLiving();
    return page('Contenu Living', `<p><a href="/equipe/clients">← Clients</a></p><p class="lbl">Living</p><h1>Contenu du mois</h1>
      ${ok ? `<p class="ok">${esc(ok)}</p>` : ''}
      <p class="muted">Ce que les membres Living voient dans Mon espace, entre les visites. Les liens doivent commencer par https://.</p>
      <form method="post" action="/equipe/clients/living" class="card">
        <label>Enseignement du mois · titre</label><input name="enseignement_titre" value="${esc(c.enseignement_titre || '')}" placeholder="Ex. : Le système nerveux">
        <label>Enseignement · quelques lignes</label><textarea name="enseignement_texte" rows="3">${esc(c.enseignement_texte || '')}</textarea>
        <label>Enseignement · lien</label><input name="enseignement_lien" value="${esc(c.enseignement_lien || '')}" placeholder="https://">
        <div class="row2"><div><label>Live Q&amp;A · quand</label><input name="live_quand" value="${esc(c.live_quand || '')}" placeholder="Ex. : mardi 12 janvier, 19 h"></div><div><label>Live Q&amp;A · lien Zoom</label><input name="live_lien" value="${esc(c.live_lien || '')}" placeholder="https://"></div></div>
        <label>Méditations et pratiques · une par ligne : titre | lien</label><textarea name="meditations" rows="4" placeholder="Respiration du matin | https://…">${esc((c.meditations || []).map((m) => `${m.titre} | ${m.lien}`).join('\n'))}</textarea>
        <button class="btn">Enregistrer</button></form>`, { equipe: true });
  }
  function pageApercuAmb(id) {
    const as = AM.liste(db, tauxAmb());
    const i = as.findIndex((x) => x.id === id);
    if (i < 0) return page('Ambassadeur', '<h1>Ambassadeur introuvable</h1><p><a href="/equipe/ambassadeurs">← Ambassadeurs</a></p>', { equipe: true });
    const a = AM.parId(db, id);
    const prec = as[i - 1]; const suiv = as[i + 1];
    const barre = `<div style="position:sticky;top:0;z-index:50;display:flex;gap:12px;align-items:center;flex-wrap:wrap;background:#C57B4E;color:#fff;padding:12px 20px;font-family:'Source Sans 3',Arial,sans-serif">
      <a class="btn btn--line btn--sm" href="/equipe/ambassadeurs" style="color:#fff;border-color:#fff">← Ambassadeurs</a>
      <span style="flex:1;min-width:220px">Ce que voit <b>${esc(a.prenom)} ${esc(a.nom)}</b> (${i + 1} sur ${as.length}). Lecture seule : rien ne peut être changé ici.</span>
      ${prec ? `<a class="btn btn--line btn--sm" style="color:#fff;border-color:#fff" href="/equipe/ambassadeurs/voir?id=${prec.id}">← ${esc(prec.prenom)}</a>` : ''}
      ${suiv ? `<a class="btn btn--line btn--sm" style="color:#fff;border-color:#fff" href="/equipe/ambassadeurs/voir?id=${suiv.id}">${esc(suiv.prenom)} →</a>` : ''}</div>`;
    let html = pagePortailAmb(a).replace('<body class="cl">', '<body class="cl">' + barre);
    // Lecture seule : les formulaires ne s'envoient pas et la déconnexion ne fait rien
    html = html.split('method="post" action="/ambassadeur/').join('onsubmit="return false" data-apercu="/ambassadeur/')
      .split('href="/ambassadeur/deconnexion"').join('href="#"');
    return html.replace('</head>', '<style>form[data-apercu] button,form[data-apercu] input{pointer-events:none;opacity:.55}</style></head>');
  }
  function pageReinitAmb(a, t, err) {
    return page('Nouveau mot de passe', `${err ? `<p class="err">${esc(err)}</p>` : ''}<form method="post" class="card"><p class="lbl">Portail ambassadeur</p><h2>Bonjour ${esc(a.prenom)}, choisis ton mot de passe</h2>
      <input type="hidden" name="t" value="${esc(t)}"><label for="mdp">Nouveau mot de passe (8 caractères ou plus)</label><input id="mdp" name="mdp" type="password" required minlength="8" autocomplete="new-password">
      <button class="btn">Enregistrer et ouvrir mon portail</button></form>`, { hero: { ...heroAmb, title: 'Ton portail', sub: '' } });
  }

  function pageAmbassadeurs(ok, err, lienMdp) {
    const as = AM.liste(db, tauxAmb());
    const inscr = `${BASE_URL()}/ambassadeur`;
    const tot = as.reduce((s, a) => ({ v: s.v + a.b.ventesTotal, n: s.n + a.b.n, solde: s.solde + Math.max(0, a.b.solde), ut: s.ut + a.b.utilises }), { v: 0, n: 0, solde: 0, ut: 0 });
    const bouton = (a, faire, txt) => `<form method="post" action="/equipe/ambassadeurs/modifier" style="display:inline"><input type="hidden" name="id" value="${a.id}"><input type="hidden" name="faire" value="${faire}"><button class="btn btn--line btn--sm">${txt}</button></form>`;
    const opts = as.filter((a) => a.actif).map((a) => `<option value="${esc(a.code)}">${esc(a.prenom)} ${esc(a.nom)} (${esc(a.code)})</option>`).join('');
    const sansAttr = db.prepare("SELECT numero, date, client, sous_total FROM ventes WHERE annule = 0 AND COALESCE(NULLIF(ambassadeur_manuel,''), ambassadeur) IS NULL ORDER BY cree_le DESC LIMIT 40").all();
    return page('Ambassadeurs', `${CSS_AMB}<p class="lbl">Programme</p><h1>Ambassadeurs Ankhora</h1>
      ${ok ? `<p class="ok">${esc(ok)}</p>` : ''}${err ? `<p class="err">${esc(err)}</p>` : ''}
      ${lienMdp ? `<div class="card"><p><b>Lien pour choisir un nouveau mot de passe</b> (valable 7 jours) :</p><div class="amb-lien"><input id="lmdp" readonly value="${esc(lienMdp)}"><button type="button" class="btn" data-copier="lmdp">Copier</button></div></div>` : ''}
      <div class="card"><p class="lbl">Deviens ambassadeur Ankhora</p><h2>Le lien d’inscription à envoyer</h2>
        <div class="amb-partage"><div><div class="amb-lien"><input id="inscr" readonly value="${esc(inscr)}" onclick="this.select()"><button type="button" class="btn" data-copier="inscr">Copier</button><button type="button" class="btn btn--line" data-partager="${esc(inscr)}" data-texte="Deviens ambassadeur Ankhora :">Partager</button></div>
        <p class="muted" style="margin-top:12px">Copiez-le dans un texto, Messenger ou un courriel. La personne s’inscrit elle-même et reçoit tout de suite son lien unique, son code QR et son portail.</p></div>
        <img src="${qr(inscr)}" alt="Code QR de l’inscription" width="180" height="180"></div></div>
      <div class="amb-kpi"><div><span>Ambassadeurs actifs</span><b>${as.filter((a) => a.actif).length}</b></div><div><span>Ventes grâce aux liens</span><b>${dollars(tot.v)}</b><span>${tot.n} commande${tot.n > 1 ? 's' : ''}</span></div>
        <div><span>Points à utiliser</span><b>${pts(tot.solde)}</b><span>= ${dollars(tot.solde)} de services</span></div><div><span>Points échangés</span><b>${pts(tot.ut)}</b></div></div>
      <div class="tscroll"><table><thead><tr><th>Ambassadeur</th><th>Lien</th><th>Clics</th><th>Ventes</th><th>Points</th><th>Solde</th><th></th></tr></thead><tbody>
      ${as.map((a) => `<tr><td><a href="/equipe/ambassadeurs/voir?id=${a.id}"><b>${esc(a.prenom)} ${esc(a.nom)}</b></a>${a.actif ? '' : ' <span class="pill">Désactivé</span>'}<br><span class="muted">${esc(a.courriel)} · ${esc(a.telephone || '')}</span>${a.adresse ? `<br><span class="muted">${esc(a.adresse)}</span>` : ''}</td>
        <td><b>${esc(a.code)}</b><br><span class="muted">${esc(lienAffil(a))}</span></td><td>${a.clics}</td><td>${a.b.n}<br><span class="muted">${dollars(a.b.ventesTotal)}</span></td>
        <td>${pts(a.b.gagnes + a.b.ajustes)} gagnés<br><span class="muted">${pts(a.b.utilises)} échangés</span></td><td><b>${pts(a.b.solde)}</b></td>
        <td><details class="gerer"><summary>Détail</summary>
          ${a.b.ventes.map((v) => `<p class="muted">${esc(v.date)} · ${esc(v.numero)} · ${esc(v.client || '')} · ${dollars(v.montant)} · ${v.points ? '+' + pts(v.points) : esc(v.raison)}${v.ambassadeur_manuel ? ' (manuel)' : ''}</p>`).join('') || '<p class="muted">Aucune vente.</p>'}
          ${a.b.echanges.map((e) => `<p class="muted">${esc(e.cree_le.slice(0, 10))} · ${e.type === 'echange' ? 'Échange ' + esc(e.code || '') + ' · −' : 'Ajustement · '}${pts(e.points)}${e.note ? ' · ' + esc(e.note) : ''}${e.qui ? ' · ' + esc(e.qui) : ''}</p>`).join('')}
          </details><a class="btn btn--sm" href="/equipe/ambassadeurs/voir?id=${a.id}">Voir ce que l’ambassadeur voit</a> ${bouton(a, 'mdp', 'Lien mot de passe')} ${a.actif ? bouton(a, 'desactiver', 'Désactiver') : bouton(a, 'activer', 'Réactiver')}</td></tr>`).join('') || '<tr><td colspan="7" class="muted">Aucun ambassadeur encore. Envoyez le lien d’inscription !</td></tr>'}
      </tbody></table></div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:16px;margin-top:18px">
        <form method="post" action="/equipe/ambassadeurs/attribuer" class="card"><p class="lbl">Relier une commande</p><h3>Vente faite sans le lien</h3>
          <p class="muted">Ex. une cliente qui achète à la caisse et dit qui l’envoie. Laissez « Aucun » pour détacher une commande.</p>
          <label>Numéro de commande</label><input name="commande" required placeholder="AK1024" list="cmds">
          <datalist id="cmds">${sansAttr.map((v) => `<option value="${esc(v.numero)}">${esc(v.date)} · ${esc(v.client || '')} · ${dollars(v.sous_total)}</option>`).join('')}</datalist>
          <label>Ambassadeur</label><select name="code"><option value="">Aucun</option>${opts}</select>
          <button class="btn">Relier</button></form>
        <form method="post" action="/equipe/ambassadeurs/ajuster" class="card"><p class="lbl">Ajuster des points</p><h3>Ajouter ou retirer</h3>
          <label>Ambassadeur</label><select name="code" required>${opts}</select>
          <label>Points <span class="muted">(négatif pour retirer)</span></label><input name="points" required inputmode="decimal" placeholder="25">
          <label>Raison</label><input name="note" required placeholder="Geste commercial, correction…">
          <button class="btn">Enregistrer</button></form>
        <form method="post" action="/equipe/ambassadeurs/reglages" class="card"><p class="lbl">Réglages</p><h3>Programme</h3>
          <label>Pourcentage en points</label><input name="taux" type="number" min="1" max="50" value="${Math.round(tauxAmb() * 100)}">
          <label>Page d’arrivée après un échange</label><input name="redirect" value="${esc(settings(db).amb_redirect || '/')}" placeholder="/collections/parcours">
          <label>Collection où les points s’appliquent <span class="muted">(facultatif : identifiant Shopify)</span></label><input name="collection" value="${esc(collAmb())}" placeholder="gid://shopify/Collection/…">
          <p class="muted">Par défaut : la collection « Échange de points · Ambassadeurs » (parcours, soins nocturnes et Momentum, jamais les soins de bio-optimisation). Pour permettre un nouveau produit, ajoutez-le à cette collection dans Shopify. Vide : le code s’appliquerait à tout ankhora.care.</p>
          <button class="btn btn--line">Enregistrer</button></form>
      </div>
      <p class="muted" style="margin-top:14px">Les ventes arrivent avec la synchronisation Shopify (aux 15 minutes). Un achat compte quand il est payé ; une commande annulée ou remboursée retire ses points ; les achats de l’ambassadeur lui-même ne donnent pas de points.</p>${COPIER}`, { equipe: true });
  }

  // ---------- Routeur ----------

  handler.synchroniser = synchroniser;
  handler.envoyerSondages = envoyerSondages;
  return handler;
  async function handler(req, res) {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname.replace(/\/+$/, '') || '/';
    try {
      if (p === '/sante') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
      if (p === '/') return redirect(res, '/reserver');

      // Client
      if (p === '/reserver' && req.method === 'GET') {
        // Lien d'un courriel : /reserver?commande=CL2475&courriel=x@y.ca (même vérification que le formulaire)
        const v = { commande: url.searchParams.get('commande') || '', courriel: url.searchParams.get('courriel') || '' };
        if (v.commande && v.courriel) {
          const cmd = AC.trouver(db, v.commande, v.courriel);
          if (cmd && !cmd.carte && !cmd.echu) return redirect(res, '/reserver/commande?t=' + newToken(cmd));
        }
        return send(res, 200, formCommande(null, v));
      }
      if (/^\/img\/[a-z0-9-]+\.jpg$/.test(p)) {
        const f = require('path').join(__dirname, '..', 'public', p);
        if (!fs.existsSync(f)) return send(res, 404, 'Introuvable');
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
        return res.end(fs.readFileSync(f));
      }
      // V8.3 : cadeaux des kits Carbon Living. La clé est dans un en-tête, jamais dans l'adresse ; sans clé dans Render, tout est refusé.
      if (p === '/api/carbon/cadeaux') {
        const rep = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify(o)); };
        if (!CD.autorise(req.headers.authorization)) return rep(403, { erreur: CD.branche() ? 'Clé refusée.' : 'CLE_CADEAUX est vide dans Render, service ankhora-reservations.' });
        cadeauxVus = new Date().toLocaleString('fr-CA', { timeZone: L.TZ, dateStyle: 'short', timeStyle: 'short' });
        if (req.method === 'GET') return rep(200, { cadeaux: CD.etats(db) });
        if (req.method !== 'POST') return rep(405, { erreur: 'Méthode refusée.' });
        let d = '';
        for await (const c of req) { d += c; if (d.length > 5000) return rep(413, { erreur: 'Trop gros.' }); }
        try {
          d = JSON.parse(d);
          const r = d.action === 'annuler' ? CD.annuler(db, d.id) : CD.creer(db, d);
          return r ? rep(200, r) : rep(404, { erreur: 'Cadeau introuvable.' });
        } catch (e) { return rep(400, { erreur: e.message }); }
      }
      // Rapport de gestion → système : le script du Google Sheet envoie chaque nuit Mensuel, Paie et le Journal (même clé que les CSV)
      if (p === '/api/rapport/feuille' && req.method === 'POST') {
        const cle = String(url.searchParams.get('cle') || '');
        const h = crypto.createHash('sha256').update(cle).digest('hex');
        if (!crypto.timingSafeEqual(Buffer.from(h), Buffer.from(CLE_RAPPORT_SHA256))) return send(res, 403, 'Accès refusé');
        let brut = '';
        for await (const c of req) { brut += c; if (brut.length > 3e6) return send(res, 413, 'Trop gros'); }
        let d;
        try { d = JSON.parse(brut); } catch { return send(res, 400, 'JSON invalide'); }
        const liste = (x) => (Array.isArray(x) ? x.slice(0, 2000) : []);
        setSetting(db, 'feuille_rapport', { recu_le: new Date().toISOString().replace('T', ' ').slice(0, 19), maj: String(d.maj || ''), mensuel: liste(d.mensuel), paie: liste(d.paie), jours: liste(d.jours), historique: liste(d.historique), en_ligne: liste(d.en_ligne), depenses: Array.isArray(d.depenses) ? liste(d.depenses) : undefined });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, mensuel: liste(d.mensuel).length, paie: liste(d.paie).length, jours: liste(d.jours).length }));
      }
      // V6.9 : rapport financier d'un mois, en page complète, pour le PDF que le Sheet envoie le 1er de chaque mois (même clé que les CSV)
      if (p === '/api/rapport/mensuel.html') {
        const cle = String(url.searchParams.get('cle') || '');
        const h = crypto.createHash('sha256').update(cle).digest('hex');
        if (!crypto.timingSafeEqual(Buffer.from(h), Buffer.from(CLE_RAPPORT_SHA256))) return send(res, 403, 'Accès refusé');
        const auj = L.today();
        const okM = (x) => /^\d{4}-(0[1-9]|1[0-2])$/.test(x || '');
        const m = okM(url.searchParams.get('mois')) ? url.searchParams.get('mois') : RP.moisAvant(auj.slice(0, 7));
        const P = okM(url.searchParams.get('de')) && okM(url.searchParams.get('a')) ? RP.periode({ de: url.searchParams.get('de'), a: url.searchParams.get('a') }, auj) : { de: m, a: m };
        const F = settings(db).feuille_rapport;
        const r = RP.calculer(F, RP.enLigneParMois(db, P.de, P.a), P.de, P.a, auj);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(RP.document(r));
      }
      // V6.9 : demandes « M'envoyer ce rapport en PDF », lues par le script du Sheet aux 15 minutes (même clé)
      if (p === '/api/rapport/demandes' || p === '/api/rapport/demandes/fait') {
        const cle = String(url.searchParams.get('cle') || '');
        const h = crypto.createHash('sha256').update(cle).digest('hex');
        if (!crypto.timingSafeEqual(Buffer.from(h), Buffer.from(CLE_RAPPORT_SHA256))) return send(res, 403, 'Accès refusé');
        if (p.endsWith('/fait') && req.method === 'POST') RP.envoye(db, url.searchParams.get('id'));
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify(p.endsWith('/fait') ? { ok: true } : { demandes: RP.enAttente(db, ADMIN_COURRIEL()) }));
      }
      // Rapport de gestion (Google Sheet, IMPORTDATA) : clients et soins par jour, en CSV, protégé par une clé
      if (p === '/api/rapport/soins.csv' || p === '/api/rapport/jours.csv' || p === '/api/rapport/caisse.csv') {
        const cle = String(url.searchParams.get('cle') || '');
        const h = crypto.createHash('sha256').update(cle).digest('hex');
        if (!crypto.timingSafeEqual(Buffer.from(h), Buffer.from(CLE_RAPPORT_SHA256))) return send(res, 403, 'Accès refusé');
        const du = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get('du') || '') ? url.searchParams.get('du') : L.addDays(L.today(), -45);
        const au = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get('au') || '') ? url.searchParams.get('au') : L.addDays(L.today(), 1);
        const csv = (rows) => rows.map((r) => r.map((v) => { const t = v == null ? '' : String(v); return /[",\n;]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; }).join(',')).join('\n') + '\n';
        const out = [];
        if (p.endsWith('caisse.csv')) {
          // Ventes de la caisse Shopify d'Ankhora (POS), une ligne par article, plus une ligne par pourboire
          out.push(['date', 'heure', 'commande', 'article', 'variante', 'vendeur', 'type_produit', 'quantite', 'brut', 'remise', 'statut', 'emplacement']);
          if (shopify.configured()) {
            const tz = (iso) => { const f = new Intl.DateTimeFormat('fr-CA', { timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date(iso)); const g = (t) => (f.find((x) => x.type === t) || {}).value; return [`${g('year')}-${g('month')}-${g('day')}`, `${g('hour')}:${g('minute')}`]; };
            let after = null;
            do {
              const dta = await shopify.gql(`query($q:String!,$a:String){ orders(first:50, after:$a, sortKey:CREATED_AT, query:$q){ pageInfo{ hasNextPage endCursor } nodes{
                name createdAt cancelledAt displayFinancialStatus retailLocation{ name } totalTipReceivedSet{ shopMoney{ amount } }
                refunds{ createdAt totalRefundedSet{ shopMoney{ amount } } }
                lineItems(first:100){ nodes{ title variantTitle quantity vendor originalTotalSet{ shopMoney{ amount } } totalDiscountSet{ shopMoney{ amount } } } } } } }`,
              { q: `source_name:pos created_at:>=${du}T00:00:00-05:00 created_at:<=${au}T23:59:59-05:00`, a: after });
              for (const o of dta.orders.nodes) {
                const [d, h] = tz(o.createdAt);
                const rembourse = o.refunds.length ? `remboursée ${o.refunds.map((r) => tz(r.createdAt)[0] + ' ' + r.totalRefundedSet.shopMoney.amount).join(' ; ')}` : '';
                const statut = o.cancelledAt ? 'annulée' : rembourse || 'payée';
                const lieu = (o.retailLocation || {}).name || '';
                for (const l of o.lineItems.nodes) out.push([d, h, o.name, l.title, l.variantTitle || '', l.vendor || '', '', l.quantity, l.originalTotalSet.shopMoney.amount, l.totalDiscountSet.shopMoney.amount, statut, lieu]);
                const tip = Number(o.totalTipReceivedSet.shopMoney.amount);
                if (tip) out.push([d, h, o.name, 'Pourboire', '', '', '', 1, tip.toFixed(2), '0.00', statut, lieu]);
              }
              after = dta.orders.pageInfo.hasNextPage ? dta.orders.pageInfo.endCursor : null;
            } while (after);
          }
        } else if (p.endsWith('soins.csv')) {
          out.push(['date', 'heure', 'code', 'type', 'duree', 'client', 'commande', 'massotherapeute', 'note', 'id']);
          const rows = db.prepare(`SELECT s.*, t.nom therapeute FROM soins s LEFT JOIN therapeutes t ON t.id = s.therapeute_id
            WHERE s.date >= ? AND s.date <= ? AND s.statut = 'confirme' ORDER BY s.date, COALESCE(s.heure, '99'), s.id`).all(du, au);
          for (const so of rows) out.push([so.date, so.heure, (/cr[aâ]nio/i.test(so.type) ? 'C' : 'N') + so.duree, so.type, so.duree, so.client, so.commande, so.therapeute || 'À assigner', so.note, so.id]);
        } else {
          out.push(['date', 'clients', 'reservations', 'soins', 'soins_sans_massotherapeute', 'soins_nocturnes', 'journee_bloquee', 'note_du_jour']);
          for (let d = du; d <= au; d = L.addDays(d, 1)) {
            const nres = db.prepare("SELECT COUNT(*) n FROM reservations WHERE date = ? AND statut = 'confirmee'").get(d).n;
            const so = db.prepare("SELECT COUNT(*) n, SUM(therapeute_id IS NULL) sans FROM soins WHERE date = ? AND statut = 'confirme'").get(d);
            const nuits = db.prepare("SELECT COUNT(*) n FROM reservations WHERE date = ? AND statut = 'confirmee' AND espace_id IS NOT NULL").get(d).n;
            const j = L.jour(db, d) || {};
            if (!nres && !so.n && !j.bloque && !j.note) continue;
            out.push([d, L.occupation(db, d), nres, so.n, so.sans || 0, nuits, j.bloque ? 'oui' : '', j.note || '']);
          }
        }
        res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(csv(out));
      }
      // V9.1 : sondage du 3e jour (lien personnel, 14 jours)
      if (p.startsWith('/ressenti/')) {
        const s = RS.parJeton(db, p.slice(10));
        if (!s) return send(res, 410, page('Votre ressenti', `<div class="card"><h2>Ce lien ne fonctionne plus.</h2><p>Vous voulez nous dire comment vous allez ? Écrivez-nous à <a href="mailto:hello@ankhora.care">hello@ankhora.care</a> ou appelez-nous au <a href="tel:+14503240369">${PHONE}</a>.</p></div>`));
        if (req.method === 'POST') {
          const f = await body(req);
          try { RS.repondre(db, s, [0, 1, 2, 3].map((i) => f['n' + i]), f.commentaire); }
          catch (e) { return send(res, 400, pageSondage(s, { err: e.message })); }
          return send(res, 200, pageSondage(s, { merci: true }));
        }
        return send(res, 200, pageSondage(s));
      }
      // V9.0 : lien de l'offre fidélité. Il mène au paiement avec le code tant qu'il est actif ; après, il s'éteint.
      if (p.startsWith('/offre/')) {
        const x = db.prepare('SELECT * FROM offres_fidelite WHERE jeton = ?').get(p.slice(7));
        const fini = (t) => send(res, 410, page('Offre fidélité', `<div class="card"><h2>${t}</h2><p>Vous voulez en parler ? Appelez-nous au <a href="tel:+14503240369">${PHONE}</a> ou écrivez à <a href="mailto:hello@ankhora.care">hello@ankhora.care</a>. Ça nous fera plaisir.</p></div>`, { hero: { img: photoEtat(null), eyebrow: 'Ankhora', title: 'Offre fidélité', sub: '' } }));
        if (!x) return fini('Ce lien n’existe pas.');
        if (x.utilisee_le) return fini('Cette offre a déjà été utilisée. Merci !');
        if (x.retiree_le || new Date(x.expire_le) <= new Date()) return fini(`Cette offre a pris fin le ${esc(finTexte(x.expire_le))}.`);
        return redirect(res, `https://ankhora.care/cart/${encodeURIComponent(x.variant_id)}:1?${new URLSearchParams({ discount: x.code, 'checkout[email]': x.courriel })}`);
      }
      if (p === '/r') {
        const c = AC.numero(url.searchParams.get('c')) || null;
        const sig = String(url.searchParams.get('s') || '').toLowerCase();
        // Partie secrète de la page d'état de commande Shopify (…/orders/<jeton>?key=…), propre à chaque commande
        const secret = (u) => { const m = String(u || '').match(/\/orders\/([A-Za-z0-9]+)(?:\/[^?#]*)?\?(?:.*&)?key=([A-Za-z0-9]+)/); return m ? m[1] + ':' + m[2] : ''; };
        const u = secret(url.searchParams.get('u'));
        const sigOk = c && sig.length === 64 && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(signatureLien(c)));
        if (c && sigOk) { const loc = AC.trouver(db, c, null, true, { achatId: url.searchParams.get('a') }); if (loc) return redirect(res, '/reserver/commande?t=' + newToken(loc)); }
        if (!c || (!sigOk && !u) || !shopify.configured()) return send(res, 200, formCommande('Ce lien n’est plus valide. Entrez votre numéro de commande et votre courriel.', { commande: c || '' }));
        let cmd = null;
        try { cmd = await shopify.trouverCommande(c, null, true); } catch (e) { console.error(e); }
        if (cmd && !sigOk) {
          const a = Buffer.from(u); const b = Buffer.from(secret(cmd.statusPageUrl));
          if (!b.length || a.length !== b.length || !crypto.timingSafeEqual(a, b)) cmd = null;
        }
        if (!cmd) return send(res, 200, formCommande('Nous n’arrivons pas à retrouver cette commande pour l’instant. Entrez votre numéro de commande et votre courriel.', { commande: c }));
        return redirect(res, '/reserver/commande?t=' + newToken(cmd));
      }
      if (p === '/reserver' && req.method === 'POST') {
        const f = await body(req);
        const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
        const k = String(ip).split(',')[0];
        const t = tries.get(k) || { n: 0, exp: Date.now() + 15 * 60e3 };
        if (t.exp < Date.now()) { t.n = 0; t.exp = Date.now() + 15 * 60e3; }
        if (++t.n > 10) { tries.set(k, t); return send(res, 429, formCommande('Trop d’essais. Réessayez dans 15 minutes ou appelez-nous.', f)); }
        tries.set(k, t);
        // D'abord la base (ancien stock, Carbon Living, commandes déjà synchronisées), puis Shopify Ankhora en direct
        let cmd = AC.trouver(db, f.commande, f.courriel);
        if (!cmd && shopify.configured() && shopify.normaliserNumero(f.commande)) {
          try { cmd = await shopify.trouverCommande(f.commande, f.courriel); } catch (e) {
            console.error(e); return send(res, 502, formCommande(`Nous n’arrivons pas à vérifier votre commande en ce moment. Réessayez, ou appelez-nous au ${PHONE}.`, f));
          }
        }
        if (!cmd) return send(res, 404, formCommande('Nous ne trouvons pas cette commande avec ce courriel ou ce téléphone. Vérifiez le numéro (il commence par AK ou CL, par KDO pour un cadeau, ou par SP pour un achat fait sur place) et le courriel ou le téléphone donné lors de l’achat.', f));
        if (cmd.carte) return send(res, 200, formCommande(`Ce numéro est une carte cadeau. Elle ne se réserve pas directement : elle s’applique en paiement sur le parcours de votre choix. Choisissez votre parcours sur ankhora.care ou appelez-nous au ${PHONE}, nous l’appliquerons pour vous.`, f));
        if (cmd.echu) return send(res, 200, formCommande(`La date limite pour réserver cette commande est passée.${cmd.credit ? ` Le montant payé (${cmd.credit.toFixed(2).replace('.', ',')} $)` : ' Le montant payé'} peut être appliqué en rabais sur un parcours à prix régulier (non cumulable avec une autre promotion). Appelez-nous au ${PHONE} pour en profiter.`, f));
        return redirect(res, '/reserver/commande?t=' + newToken(cmd));
      }
      if (p === '/reserver/commande') {
        const t = url.searchParams.get('t'); const cmd = getToken(t);
        if (!cmd) return redirect(res, '/reserver');
        return send(res, 200, pageCommande(t, cmd));
      }
      if (p === '/reserver/date') {
        const t = url.searchParams.get('t'); const cmd = getToken(t);
        if (!cmd) return redirect(res, '/reserver');
        const x = lignesReservables(cmd).find((y) => String(y.i) === url.searchParams.get('l'));
        if (!x || x.reste < 1) return redirect(res, '/reserver/commande?t=' + t);
        return send(res, 200, pageDate(t, x));
      }
      if (p === '/reserver/confirmer' && req.method === 'POST') {
        const f = await body(req); const cmd = getToken(f.t);
        if (!cmd) return redirect(res, '/reserver');
        const x = lignesReservables(cmd).find((y) => String(y.i) === f.l);
        if (!x || x.reste < 1) return redirect(res, '/reserver/commande?t=' + f.t);
        const etat = x.etat || (ETATS_CLIENT.includes(f.etat) ? f.etat : null);
        const np = nbPers(x, f.personnes);
        if (x.reste > 1 && !x.l.perso && !f.personnes) return send(res, 400, pageDate(f.t, x, 'Indiquez pour combien de personnes vous réservez cette date.', ETATS_CLIENT.includes(f.etat) ? f.etat : null));
        if (x.aChoisir && !etat) return send(res, 400, pageDate(f.t, x, 'Choisissez l’état dans lequel vous voulez repartir.', null, np));
        if (!/^\d{4}-\d{2}-\d{2}$/.test(f.date || '')) return send(res, 400, pageDate(f.t, x, 'Choisissez une date.', etat, np));
        if (x.l.echeance && f.date > x.l.echeance) return send(res, 400, pageDate(f.t, x, `Choisissez une date au plus tard le ${L.longDate(x.l.echeance)}.`, etat, np));
        const rp = repasPour(x);
        const choix = rp.inclus.filter((m) => m !== 'dejeuner');
        if (!f.repas_ok) {
          const v = L.verifier(db, f.date, x.p.handle, { espaceNom: x.espace, nuit: x.nuit, personnes: np });
          if (!v.ok) return send(res, 409, pageDate(f.t, x, v.raison, etat, np));
          return send(res, 200, pageRepasClient(f.t, x, f.date, null, etat, { personnes: np }));
        }
        const menu = R.menu(db);
        if (choix.some((m) => Array.from({ length: np }, (_, k) => f[`repas_${m}_${k}`]).some((c) => !(menu[m] || []).includes(c)))) return send(res, 400, pageRepasClient(f.t, x, f.date, 'Choisissez votre repas.', etat, f));
        const pl = L.plages(db, x.p.handle, f.date);
        const collees = Boolean(x.l.droit && x.l.droit.collees && f.plage && / et /.test(f.plage));
        if (collees) {
          if (!pairesLibres(f.date, np).includes(f.plage)) return send(res, 409, pageRepasClient(f.t, x, f.date, `${f.plage} n’est plus libre. Choisissez une autre heure.`, etat, f));
        } else if (pl.length) {
          const q = pl.find((y) => y.nom === f.plage);
          if (!q) return send(res, 400, pageRepasClient(f.t, x, f.date, x.p.handle === 'ankhora-exploration' ? 'Choisissez votre bloc : le matin ou l’après-midi.' : 'Choisissez votre heure d’arrivée.', etat, f));
          if (q.reste < np) return send(res, 409, pageRepasClient(f.t, x, f.date, `${q.nom} est complet. Choisissez une autre heure.`, etat, f));
        }
        const ex = extrasDepuis(x, f, f.date);
        if (!ex) return send(res, 400, pageRepasClient(f.t, x, f.date, 'Un de vos choix n’est pas valable. Vérifiez vos options.', etat, f));
        if (cmd.demo) return send(res, 200, pageCommande(f.t, cmd, `Aperçu : la réservation serait confirmée pour le <b>${esc(L.longDate(f.date))}</b>. Rien n’a été enregistré.`, true));
        // V6.2 : Momentum et Living, le solde a pu changer depuis l'ouverture de la page
        // V8.9 : Elevation, limite par mois si Val en a mis une dans Réglages
        if (x.l.droit && x.l.droit.genre === 'elevation' && elevationMax()) {
          const mois = f.date.slice(0, 7);
          const dansMois = db.prepare("SELECT COUNT(*) n FROM reservations WHERE (ligne_id = ? OR ligne_id LIKE ?) AND statut IN ('confirmee', 'absent') AND substr(date, 1, 7) = ?").get(x.l.id.split(':')[0], x.l.id.split(':')[0] + ':%', mois).n;
          if (dansMois >= elevationMax()) return send(res, 409, pageDate(f.t, x, `Votre Elevation compte ${elevationMax()} Exploration${elevationMax() > 1 ? 's' : ''} par mois, et ce mois-ci est complet. Choisissez une date dans un autre mois.`, etat, np));
        }
        if (x.l.droit) { const a0 = db.prepare('SELECT * FROM achats WHERE id = ?').get(x.l.droit.achat); const s0 = a0 && CL.solde(db, a0); if (s0 && s0.versements && s0.versements.retard) return send(res, 409, pageDate(f.t, x, `Un versement de votre forfait est en attente : les nouvelles réservations sont en pause. Appelez-nous au ${PHONE}.`, etat, np)); }
        if (x.l.droit && !CL.peutReserver(db, x.l.droit, np, collees ? 2 : 1)) return send(res, 409, pageDate(f.t, x, x.l.droit.genre === 'momentum' ? 'Il ne reste plus assez de stations sur votre carte pour cette visite. Retournez à votre espace pour voir votre solde.' : 'Cette visite de votre Living est déjà réservée. Retournez à votre espace pour voir ce qui reste.', etat, np));
        const note = ex.lignes.length ? `À régler sur place : ${ex.lignes.join(' · ')} (total ${argent(ex.total)} avant taxes)` : null;
        const r = L.reserver(db, {
          date: f.date, produit: x.p.handle, etat, espaceNom: x.espace || ex.nuit || undefined, nuit: x.nuit || Boolean(ex.nuit), nom: cmd.nom, courriel: cmd.email,
          telephone: cmd.telephone, commande: cmd.name, ligne_id: x.l.id, quantite: x.l.quantite, personnes: np, source: 'client', note, plage: f.plage || null,
        });
        if (!r.ok) return send(res, 409, ex.nuit ? pageRepasClient(f.t, x, f.date, r.raison, etat, { ...f, nuit_ajout: '' }) : pageDate(f.t, x, r.raison, etat, np));
        if (collees) db.prepare('UPDATE reservations SET stations = 2 WHERE id = ?').run(r.id);
        const items = choix.flatMap((m) => Array.from({ length: np }, (_, k) => ({ moment: m, choix: f[`repas_${m}_${k}`] }))).concat(ex.repas);
        // V8.4 : le petit-déjeuner n'est pas un choix (sa description vit dans Réglages › Menu) : on l'inscrit toujours sous le nom « Petit-déjeuner »
        // V8.5 : inclus seulement quand le parcours le comprend (Immersion) ; sinon il vient de ex.repas, choisi et payé en sus
        if (rp.inclus.includes('dejeuner')) items.push({ moment: 'dejeuner', choix: 'Petit-déjeuner', quantite: np });
        R.remplacer(db, r.id, items);
        if (!S.reprendreEnAttente(db, r.id, { ligne_id: x.l.id })) for (const so of x.soins) S.ajouter(db, { reservation_id: r.id, date: f.date, type: so.type, duree: so.duree, client: cmd.nom, commande: cmd.name, ligne_id: x.l.id });
        for (const so of ex.soins) S.ajouter(db, { reservation_id: r.id, date: f.date, type: so.type, duree: so.duree, client: cmd.nom, commande: cmd.name, ligne_id: x.l.id, note: `Ajouté en ligne · à régler sur place (${argent(so.prix)})` });
        A.nouvelleReservation(db, r.id);
        A.confirmationClient(db, r.id).catch(() => {});
        return send(res, 200, pageCommande(f.t, cmd, `C’est réservé pour le <b>${esc(L.longDate(f.date))}</b>${np > 1 ? `, pour <b>${np} personnes</b>` : ''}.`, true, recapReservation(r.id)));
      }

      // V6.2 : Mon espace des clientes
      if (p === '/mon-espace' && req.method === 'GET') {
        const c = clientQui(req);
        if (!c) return send(res, 200, pageConnexionClient());
        return send(res, 200, pageEspace(CL.dossier(db, c.courriel, AC), url.searchParams.get('ok') ? esc(url.searchParams.get('ok')) : null));
      }
      if (p === '/mon-espace/connexion') {
        if (req.method !== 'POST') return redirect(res, '/mon-espace');
        const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0];
        const essais = (tries.get('mc' + ip) || []).filter((t) => t > Date.now() - 15 * 60e3);
        if (essais.length >= 10) return send(res, 429, pageConnexionClient('Trop d’essais. Réessayez dans 15 minutes.'));
        const f = await body(req);
        const c = CL.connecter(db, f.courriel, f.mdp, AU.verifierMdp);
        if (!c) { tries.set('mc' + ip, [...essais, Date.now()]); return send(res, 401, pageConnexionClient('Courriel ou mot de passe incorrect. Première visite ? Cliquez sur « Première visite ou mot de passe oublié ».')); }
        return redirect(res, '/mon-espace', cookieClient(c.id));
      }
      if (p === '/mon-espace/acces') {
        if (req.method !== 'POST') return send(res, 200, pageAccesClient());
        const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0];
        const essais = (tries.get('ma' + ip) || []).filter((t) => t > Date.now() - 3600e3);
        if (essais.length >= 5) return send(res, 429, pageAccesClient(null, 'Trop de demandes d’ici. Réessayez dans une heure.'));
        tries.set('ma' + ip, [...essais, Date.now()]);
        const f = await body(req);
        const t = CL.lienAcces(db, f.courriel);
        if (t) A.accesClient(String(f.courriel).trim().toLowerCase(), `${BASE_URL()}/mon-espace/mdp?t=${t}`).catch(() => {});
        return send(res, 200, pageAccesClient('Si ce courriel correspond à un achat chez Ankhora, un lien part dans quelques minutes. Regardez aussi dans les onglets Promotions et Indésirables.'));
      }
      if (p === '/mon-espace/mdp') {
        if (req.method === 'POST') {
          const f = await body(req); const c = CL.parJeton(db, f.t);
          if (!c) return send(res, 410, pageAccesClient(null, 'Ce lien n’est plus valide. Demandez-en un nouveau.'));
          const m = String(f.mdp || '');
          if (m.length < 8 || m !== f.mdp2) return send(res, 400, pageMdpClient(c, f.t, m.length < 8 ? 'Au moins 8 caractères.' : 'Les deux mots de passe ne sont pas pareils.'));
          CL.definirMdp(db, c.id, m, AU.hacher);
          return redirect(res, '/mon-espace', cookieClient(c.id));
        }
        const t = url.searchParams.get('t') || ''; const c = CL.parJeton(db, t);
        return c ? send(res, 200, pageMdpClient(c, t)) : send(res, 410, pageAccesClient(null, 'Ce lien n’est plus valide. Demandez-en un nouveau.'));
      }
      if (p === '/mon-espace/deconnexion') return redirect(res, '/mon-espace', { 'Set-Cookie': 'ak_client=; Path=/; Max-Age=0' });
      if (p === '/mon-espace/reserver') {
        const c = clientQui(req);
        if (!c) return redirect(res, '/mon-espace');
        const a = db.prepare('SELECT * FROM achats WHERE id = ?').get(Number(url.searchParams.get('a')));
        if (!a || String(a.courriel || '').toLowerCase() !== c.courriel) return redirect(res, '/mon-espace');
        const cmd = AC.trouver(db, a.numero, c.courriel);
        if (!cmd || cmd.carte || cmd.echu) return redirect(res, '/mon-espace?ok=' + encodeURIComponent('Ce forfait ne peut plus se réserver en ligne. Écrivez-nous à hello@ankhora.care.'));
        return redirect(res, '/reserver/commande?t=' + newToken(cmd));
      }
      if (p === '/mon-espace/reporter' && req.method === 'POST') {
        const c = clientQui(req);
        if (!c) return redirect(res, '/mon-espace');
        const f = await body(req);
        const d = CL.dossier(db, c.courriel, AC);
        const v = d.aVenir.find((x) => x.id === Number(f.id));
        if (!v) return redirect(res, '/mon-espace');
        if (!reportable(v)) return redirect(res, '/mon-espace?ok=' + encodeURIComponent(`Votre visite est dans moins de 72 heures : appelez-nous au ${PHONE} pour la reporter.`));
        L.annuler(db, v.id, 'report', 'La cliente (Mon espace)');
        S.suivreReservation(db, v.id); // V7 : le soin attend la nouvelle date
        return redirect(res, '/mon-espace?ok=' + encodeURIComponent(`Votre visite du ${L.longDate(v.date)} est libérée. Choisissez votre nouvelle date avec le bouton de votre forfait.`));
      }
      // Ambassadeurs (public)
      if (p.startsWith('/a/')) {
        const code = decodeURIComponent(p.slice(3)).trim();
        const a = AM.parCode(db, code);
        if (a && a.actif) AM.clic(db, a.code);
        return redirect(res, a && a.actif ? `${SITE()}/?amb=${encodeURIComponent(a.code)}` : SITE());
      }
      if (p === '/ambassadeur' && req.method === 'GET') { const a = ambQui(req); return a ? redirect(res, '/ambassadeur/portail') : send(res, 200, pageInscriptionAmb()); }
      if (p === '/ambassadeur' && req.method === 'POST') {
        const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0];
        const essais = (tries.get('ai' + ip) || []).filter((t) => t > Date.now() - 3600e3);
        const f = await body(req);
        if (essais.length >= 8) return send(res, 429, pageInscriptionAmb('Trop d’inscriptions d’ici. Réessaie dans une heure.', f));
        if (!f.accord) return send(res, 400, pageInscriptionAmb('Coche la case pour confirmer que tu as compris le fonctionnement.', f));
        let a;
        try { a = AM.inscrire(db, f); } catch (e) { return send(res, 400, pageInscriptionAmb(e.message, f)); }
        tries.set('ai' + ip, [...essais, Date.now()]);
        A.nouvelAmbassadeur(a, `${BASE_URL()}/ambassadeur/portail`, lienAffil(a)).catch(() => {});
        return redirect(res, '/ambassadeur/portail?bienvenue=1', cookieAmb(a.id));
      }
      if (p === '/ambassadeur/connexion') {
        if (req.method !== 'POST') return send(res, 200, pageConnexionAmb());
        const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0];
        const essais = (tries.get('ac' + ip) || []).filter((t) => t > Date.now() - 15 * 60e3);
        if (essais.length >= 10) return send(res, 429, pageConnexionAmb('Trop d’essais. Réessaie dans 15 minutes.'));
        const f = await body(req);
        const a = AM.connecter(db, f.courriel, f.mdp || '');
        if (!a) { tries.set('ac' + ip, [...essais, Date.now()]); return send(res, 401, pageConnexionAmb('Courriel ou mot de passe incorrect.')); }
        return redirect(res, '/ambassadeur/portail', cookieAmb(a.id));
      }
      if (p === '/ambassadeur/oubli') {
        if (req.method !== 'POST') return send(res, 200, pageOubliAmb());
        const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0];
        const essais = (tries.get('ao' + ip) || []).filter((t) => t > Date.now() - 3600e3);
        if (essais.length >= 5) return send(res, 429, pageOubliAmb(null, 'Trop de demandes d’ici. Réessaie dans une heure.'));
        tries.set('ao' + ip, [...essais, Date.now()]);
        const f = await body(req);
        const a = AM.parCourriel(db, f.courriel);
        if (a) {
          const lien = `${BASE_URL()}/ambassadeur/mdp?t=${AM.lienReinit(db, a.id, 24)}`;
          A.oubliAmbassadeur(a, lien).catch(() => {});
        }
        return send(res, 200, pageOubliAmb('Si ce courriel est inscrit, tu vas recevoir un lien dans quelques minutes. Regarde aussi dans tes courriels indésirables.'));
      }
      if (p === '/ambassadeur/deconnexion') return redirect(res, '/ambassadeur/connexion', { 'Set-Cookie': 'ak_amb=; Path=/; Max-Age=0' });
      if (p === '/ambassadeur/mdp') {
        const t = url.searchParams.get('t') || '';
        if (req.method === 'POST') {
          const f = await body(req); const a = AM.parReinit(db, f.t);
          if (!a) return send(res, 410, pageConnexionAmb('Ce lien n’est plus valide. Demande-en un nouveau avec « Mot de passe oublié ».'));
          if (String(f.mdp || '').length < 8) return send(res, 400, pageReinitAmb(a, f.t, 'Au moins 8 caractères.'));
          AM.definirMdp(db, a.id, f.mdp);
          return redirect(res, '/ambassadeur/portail', cookieAmb(a.id));
        }
        const a = AM.parReinit(db, t);
        return a ? send(res, 200, pageReinitAmb(a, t)) : send(res, 410, pageConnexionAmb('Ce lien n’est plus valide. Demande-en un nouveau avec « Mot de passe oublié ».'));
      }
      if (p === '/ambassadeur/portail' || p === '/ambassadeur/echanger' || p === '/ambassadeur/profil') {
        const a = ambQui(req);
        if (!a) return redirect(res, '/ambassadeur/connexion');
        if (p === '/ambassadeur/profil' && req.method === 'POST') {
          const f = await body(req);
          db.prepare('UPDATE ambassadeurs SET telephone = ?, adresse = ? WHERE id = ?').run(String(f.telephone || '').trim().slice(0, 40), String(f.adresse || '').trim().slice(0, 200) || null, a.id);
          return send(res, 200, pagePortailAmb(AM.parId(db, a.id), 'Profil enregistré.'));
        }
        if (p === '/ambassadeur/echanger' && req.method === 'POST') {
          const f = await body(req);
          if (!shopify.ankhora.configured()) return send(res, 503, pagePortailAmb(a, null, 'L’échange n’est pas encore ouvert. Écris à hello@ankhora.care.'));
          try {
            const r = await AM.echanger(db, a, f.points, shopify.ankhora.gql, { taux: tauxAmb(), collection: collAmb() });
            return redirect(res, `${SITE()}/discount/${encodeURIComponent(r.code)}?redirect=${encodeURIComponent(settings(db).amb_redirect || '/')}`);
          } catch (e) {
            console.error('échange ambassadeur', e.message);
            const m = /points|solde/.test(e.message) && !/Shopify/.test(e.message) ? e.message : 'L’échange n’a pas pu être créé. Tes points sont intacts : écris à hello@ankhora.care et on s’en occupe.';
            return send(res, 400, pagePortailAmb(a, null, m));
          }
        }
        return send(res, 200, pagePortailAmb(a, url.searchParams.get('bienvenue') ? `Bienvenue, ${esc(a.prenom)} ! Ton lien est prêt : copie-le et partage-le. Garde aussi l’adresse de ton portail : <b>${esc(BASE_URL())}/ambassadeur</b>` : null));
      }

      // Équipe
      if (p === '/equipe/connexion' && req.method === 'POST') {
        const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0];
        const essais = (tries.get('cx' + ip) || []).filter((t) => t > Date.now() - 15 * 60e3);
        if (essais.length >= 10) return send(res, 429, pageConnexion('Trop d’essais. Réessayez dans 15 minutes.'));
        const f = await body(req);
        let courriel = String(f.identifiant != null ? f.identifiant : (f.courriel || '')).trim();
        // V6.1 : si le navigateur a rempli la case avec autre chose qu'un courriel (ex. une adresse), on l'ignore
        if (!courriel.includes('@')) courriel = '';
        const estAdmin = !courriel || (courriel.toLowerCase() === ADMIN_COURRIEL() && !db.prepare('SELECT id FROM utilisateurs WHERE courriel = ? AND actif = 1 AND hash IS NOT NULL').get(courriel.toLowerCase()));
        if (estAdmin) {
          if (!mdpAdminOk(f.motdepasse)) { tries.set('cx' + ip, [...essais, Date.now()]); return send(res, 401, pageConnexion('Courriel ou mot de passe incorrect.')); }
          AU.noter(db, { nom: 'Valérie (administratrice)', role: 'admin' }, 'Connexion');
          return redirect(res, '/equipe', cookieSession(0));
        }
        const u = AU.connecter(db, courriel, f.motdepasse || '');
        if (!u) { tries.set('cx' + ip, [...essais, Date.now()]); return send(res, 401, pageConnexion('Courriel ou mot de passe incorrect.')); }
        AU.noter(db, u, 'Connexion');
        return redirect(res, '/equipe', cookieSession(u.id));
      }
      if (p === '/equipe/oubli') {
        if (req.method !== 'POST') return send(res, 200, pageOubliEquipe());
        const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0];
        const essais = (tries.get('eo' + ip) || []).filter((t) => t > Date.now() - 3600e3);
        if (essais.length >= 5) return send(res, 429, pageOubliEquipe(null, 'Trop de demandes d’ici. Réessayez dans une heure.'));
        tries.set('eo' + ip, [...essais, Date.now()]);
        const f = await body(req);
        const c = String(f.courriel || '').trim().toLowerCase();
        const membre = c ? db.prepare('SELECT * FROM utilisateurs WHERE courriel = ? AND actif = 1').get(c) : null;
        if (membre) {
          const t = AU.inviter(db, { nom: membre.nom, courriel: membre.courriel, role: membre.role });
          A.oubliEquipe(membre.courriel, membre.nom.split(' ')[0], lienInvitation(t), '7 jours').catch(() => {});
          AU.noter(db, membre, 'Mot de passe oublié : lien envoyé');
        } else if (c && c === ADMIN_COURRIEL()) {
          const t = crypto.randomBytes(24).toString('base64url');
          setSetting(db, 'admin_reinit', { h: shaT(t), exp: Date.now() + 3600e3 });
          A.oubliEquipe(ADMIN_COURRIEL(), 'Valérie', `${BASE_URL()}/equipe/reinit?t=${t}`).catch(() => {});
          AU.noter(db, { nom: 'Valérie (administratrice)', role: 'admin' }, 'Mot de passe oublié : lien envoyé');
        }
        return send(res, 200, pageOubliEquipe('Si ce courriel a un accès à l’espace équipe, un lien part dans quelques minutes.'));
      }
      if (p === '/equipe/reinit') {
        const valide = (t) => { const r = settings(db).admin_reinit; return !!(t && r && r.h === shaT(t) && r.exp > Date.now()); };
        const perime = () => send(res, 410, pageOubliEquipe(null, 'Ce lien n’est plus valide. Demandez-en un nouveau.'));
        if (req.method === 'POST') {
          const f = await body(req);
          if (!valide(f.t)) return perime();
          const m = String(f.mdp || '');
          if (m.length < 10 || m !== f.mdp2) return send(res, 400, pageReinitEquipe(f.t, m.length < 10 ? 'Au moins 10 caractères.' : 'Les deux mots de passe ne sont pas pareils.'));
          setSetting(db, 'admin_hash', AU.hacher(m));
          setSetting(db, 'admin_reinit', null);
          AU.noter(db, { nom: 'Valérie (administratrice)', role: 'admin' }, 'Nouveau mot de passe choisi');
          return redirect(res, '/equipe', cookieSession(0));
        }
        const t = url.searchParams.get('t') || '';
        return valide(t) ? send(res, 200, pageReinitEquipe(t)) : perime();
      }
      if (p === '/equipe/invitation') {
        const t = url.searchParams.get('t') || '';
        const u = AU.parInvitation(db, t);
        if (!u) return send(res, 410, page('Invitation', '<h1>Ce lien n’est plus valide</h1><p>Demandez un nouveau lien à Valérie.</p>', { equipe: false }));
        if (req.method === 'POST') {
          const f = await body(req);
          const m = String(f.mdp || '');
          if (m.length < 10 || m !== f.mdp2) return send(res, 400, pageInvitation(u, t, m.length < 10 ? 'Au moins 10 caractères.' : 'Les deux mots de passe ne sont pas pareils.'));
          AU.definirMdp(db, u.id, m);
          AU.noter(db, u, 'Mot de passe choisi');
          return redirect(res, '/equipe', cookieSession(u.id));
        }
        return send(res, 200, pageInvitation(u, t));
      }
      if (p.startsWith('/equipe')) {
        if (p === '/equipe/deconnexion') return redirect(res, '/equipe', { 'Set-Cookie': 'ak_equipe=; Path=/equipe; Max-Age=0' });
        const moi = qui(req);
        if (!moi) return send(res, 200, pageConnexion());
        res._moi = moi;
        if (!AU.permis(moi.role, req.method, p)) return send(res, 403, page('Accès', `<h1>Accès réservé</h1><p>Votre accès (${esc(AU.ROLES[moi.role].nom)}) ne permet pas cette action. Demandez à Valérie si vous en avez besoin.</p><p><a href="/equipe">← Retour</a></p>`, { equipe: true }));
        if (req.method === 'POST') {
          const gros = /importer/.test(p);
          if (!gros) { try { req._f = await body(req); } catch { req._f = {}; } }
          if (p !== '/equipe/nouveautes') AU.noter(db, moi, AU.ACTIONS[p] || p, gros ? '' : AU.resume(req._f));
        }
        if (p === '/equipe/acces' && req.method === 'GET') return send(res, 200, pageAcces(url.searchParams.get('ok'), url.searchParams.get('lien')));
        if (p === '/equipe/acces/ajouter' && req.method === 'POST') {
          const f = req._f;
          try {
            const t = AU.inviter(db, { nom: f.nom || '', courriel: f.courriel, role: f.role });
            return redirect(res, `/equipe/acces?ok=${encodeURIComponent('Accès prêt pour ' + (f.nom || f.courriel) + '. Envoyez-lui ce lien :')}&lien=${encodeURIComponent(lienInvitation(t))}`);
          } catch (e) { return send(res, 400, pageAcces(null, null, e.message)); }
        }
        if (p === '/equipe/acces/modifier' && req.method === 'POST') {
          const f = req._f; const id = Number(f.id); const u = AU.parId(db, id);
          if (!u) return redirect(res, '/equipe/acces');
          if (f.faire === 'role') AU.changerRole(db, id, f.role);
          if (f.faire === 'desactiver') AU.activer(db, id, false);
          if (f.faire === 'activer') AU.activer(db, id, true);
          if (f.faire === 'lien') {
            const t = AU.inviter(db, { nom: u.nom, courriel: u.courriel, role: u.role });
            return redirect(res, `/equipe/acces?ok=${encodeURIComponent('Nouveau lien pour ' + u.nom + ' :')}&lien=${encodeURIComponent(lienInvitation(t))}`);
          }
          return redirect(res, '/equipe/acces?ok=' + encodeURIComponent('Accès de ' + u.nom + ' mis à jour.'));
        }
        if (p === '/equipe/journal') return send(res, 200, pageJournal(url.searchParams.get('qui') || ''));
        if (p === '/equipe/confirmation' && req.method === 'POST') {
          const f = req._f; const c = await A.confirmationClient(db, Number(f.id));
          return redirect(res, `/equipe?date=${encodeURIComponent(f.date || '')}&ok=${encodeURIComponent(c.ok ? 'Confirmation envoyée au client.' : 'Confirmation non envoyée : ' + c.raison)}`);
        }
        if (p === '/equipe/courriels') return send(res, 200, pageCourriels(url.searchParams.get('ok')));
        if (p === '/equipe/courriels/modifier') {
          const cle = url.searchParams.get('cle') || (req._f || {}).cle; const m = C.modele(db, cle);
          if (!m) return redirect(res, '/equipe/courriels');
          if (req.method === 'POST') {
            const f = req._f;
            const brouillon = { ...m, sujet: f.sujet || m.sujet, corps: f.corps || m.corps, actif: f.actif ? 1 : 0 };
            if (f.faire === 'apercu') return send(res, 200, pageCourriel(brouillon));
            if (f.faire === 'origine') { C.remettre(db, cle); return redirect(res, '/equipe/courriels/modifier?cle=' + cle); }
            if (f.faire === 'essai') {
              try { const h = C.apercu(cle, brouillon); await A.essaiModele(C.remplir(brouillon.sujet, { prenom: 'Julie' }), h.slice(h.indexOf('<table'), h.lastIndexOf('</table>') + 8)); return send(res, 200, pageCourriel(brouillon, 'Essai envoyé à ' + A.EQUIPE + '. Il arrive en moins de 2 minutes.')); }
              catch (e) { return send(res, 200, pageCourriel(brouillon, null, e.message)); }
            }
            C.enregistrer(db, cle, brouillon, moi.nom);
            return redirect(res, '/equipe/courriels?ok=' + encodeURIComponent(`Modèle « ${m.nom} » enregistré${brouillon.actif ? ' et activé' : ' (pas encore activé)'}.`));
          }
          return send(res, 200, pageCourriel(m));
        }
        if (p === '/equipe/ambassadeurs') return send(res, 200, pageAmbassadeurs(url.searchParams.get('ok'), url.searchParams.get('err')));
        if (p === '/equipe/ambassadeurs/voir' && req.method === 'GET') return send(res, 200, pageApercuAmb(Number(url.searchParams.get('id'))));
        if (p.startsWith('/equipe/ambassadeurs/') && req.method === 'POST') {
          const f = req._f; const retour = (k, m) => redirect(res, `/equipe/ambassadeurs?${k}=${encodeURIComponent(m)}`);
          try {
            if (p === '/equipe/ambassadeurs/modifier') {
              const a = AM.parId(db, Number(f.id)); if (!a) return retour('err', 'Ambassadeur introuvable.');
              if (f.faire === 'mdp') return send(res, 200, pageAmbassadeurs(null, null, `${BASE_URL()}/ambassadeur/mdp?t=${AM.lienReinit(db, a.id)}`));
              AM.activer(db, a.id, f.faire === 'activer');
              return retour('ok', `${a.prenom} ${a.nom} : ${f.faire === 'activer' ? 'réactivé' : 'désactivé'}.`);
            }
            if (p === '/equipe/ambassadeurs/attribuer') { const n = AM.attribuer(db, f.commande, f.code); return retour('ok', f.code ? `Commande ${n} reliée à ${f.code}.` : `Commande ${n} détachée.`); }
            if (p === '/equipe/ambassadeurs/ajuster') { const a = AM.parCode(db, f.code); if (!a) return retour('err', 'Ambassadeur introuvable.'); AM.ajuster(db, a.id, f.points, f.note, res._moi.nom); return retour('ok', `Points ajustés pour ${a.prenom} ${a.nom}.`); }
            if (p === '/equipe/ambassadeurs/reglages') {
              const t = Number(f.taux); if (t >= 1 && t <= 50) setSetting(db, 'amb_taux', t / 100);
              setSetting(db, 'amb_redirect', /^\/[\w\-/?=&.]*$/.test(f.redirect || '') ? f.redirect : '/');
              setSetting(db, 'amb_collection', /^gid:\/\/shopify\/Collection\/\d+$/.test((f.collection || '').trim()) ? f.collection.trim() : '');
              return retour('ok', 'Réglages du programme enregistrés.');
            }
          } catch (e) { return retour('err', e.message); }
        }
        if (p === '/equipe/inventaire') return send(res, 200, pageInventaire(url.searchParams.get('ok')));
        if (p.startsWith('/equipe/inventaire/') && req.method === 'POST') {
          const f = req._f; const date = /^\d{4}-\d{2}-\d{2}$/.test(f.date || '') ? f.date : L.today();
          const ps = INV.plats(db); let n = 0;
          ps.forEach((x, i) => {
            const v = String(f['q' + i] || '').trim();
            if (p.endsWith('/reception') && Number(v) > 0) { INV.noter(db, { date, plat: x.nom, quantite: v, type: 'reception', qui: moi.nom, note: f.note }); n++; }
            if (p.endsWith('/compte') && v !== '' && Number.isFinite(Number(v))) { INV.noter(db, { date, plat: x.nom, quantite: v, type: 'compte', qui: moi.nom, note: f.note || 'Compte d’inventaire' }); n++; }
            if (p.endsWith('/plats')) INV.reglerPlat(db, x.nom, f['suivi' + i], f['seuil' + i]);
          });
          const msg = p.endsWith('/reception') ? `Réception notée (${n} plat${n > 1 ? 's' : ''}).` : p.endsWith('/compte') ? `Compte noté (${n} plat${n > 1 ? 's' : ''}).` : 'Plats mis à jour.';
          return redirect(res, '/equipe/inventaire?ok=' + encodeURIComponent(msg));
        }
        if (p === '/equipe/indicateurs') return send(res, 200, pageIndicateurs(Object.fromEntries(url.searchParams), moi));
        if (p === '/equipe/rapport' || p === '/equipe/rapport/envoyer') {
          // Seulement l'administratrice et les adresses qu'elle a ajoutées (Val, 20 déc. 2026)
          if (moi.role !== 'admin' && !RP.peut(db, ADMIN_COURRIEL(), moi.courriel)) return send(res, 403, page('Accès', '<h1>Accès réservé</h1><p>Le rapport financier est réservé aux personnes que Valérie a ajoutées.</p><p><a href="/equipe">← Journée</a></p>', { equipe: true }));
          if (p === '/equipe/rapport/envoyer' && req.method === 'POST') {
            const f = req._f || {};
            const r = RP.demander(db, ADMIN_COURRIEL(), moi.courriel, f.de, f.a);
            const msg = r.ok ? `Le PDF part à ${moi.courriel} dans les 15 prochaines minutes.` : 'Ton adresse n’est pas dans la liste du rapport. Demande à Valérie.';
            return redirect(res, `/equipe/rapport?de=${encodeURIComponent(f.de || '')}&a=${encodeURIComponent(f.a || '')}&ok=${encodeURIComponent(msg)}`);
          }
          return send(res, 200, pageRapport(Object.fromEntries(url.searchParams), moi));
        }
        if (p === '/equipe/rapport/destinataires' && req.method === 'POST') {
          const f = req._f || {};
          let msg = '';
          if (f.ajouter) { const r = RP.ajouter(db, ADMIN_COURRIEL(), f.ajouter); msg = r.ok ? `${f.ajouter.trim()} peut maintenant voir le rapport et se l’envoyer.` : r.err; }
          else if (f.retirer) { RP.retirer(db, ADMIN_COURRIEL(), f.retirer); msg = `${f.retirer} ne reçoit plus le rapport.`; }
          return redirect(res, '/equipe/rapport?ok=' + encodeURIComponent(msg));
        }
        if (p === '/equipe/stations' && req.method === 'POST') {
          const f = req._f || {};
          const r = db.prepare('SELECT * FROM reservations WHERE id = ?').get(Number(f.id));
          const retour = /^\/equipe(\?[\w=&%.-]*)?$/.test(f.retour || '') ? f.retour : '/equipe';
          if (!r) return redirect(res, retour);
          const v = ST.novaDepuisFormulaire(f, r.personnes, r.etat);
          if (v.err) return send(res, 400, page('Stations NOVA', `<h1>Stations NOVA</h1><p class="err">${esc(v.err)}</p><p><a href="${esc(retour)}">← Retour</a></p>`, { equipe: true }));
          db.prepare('UPDATE reservations SET stations_nova = ? WHERE id = ?').run(JSON.stringify(v.nova), r.id);
          return redirect(res, retour + (retour.includes('?') ? '&' : '?') + 'ok=' + encodeURIComponent('Stations NOVA enregistrées pour ' + r.nom + '.'));
        }
        if (p === '/equipe/indicateurs/maj' && req.method === 'POST') { await synchroniser(); return redirect(res, '/equipe/indicateurs'); }
        if (p === '/equipe/calendrier') return send(res, 200, pageCalendrier(url.searchParams.get('du')));
        if (p === '/equipe/nocturnes') return send(res, 200, pageNocturnes(url.searchParams.get('du')));
        if (p === '/equipe/parcours') return send(res, 200, pageParcours(url.searchParams.get('du'), url.searchParams.get('ok'), { numero: url.searchParams.get('num'), k: url.searchParams.get('k') }));
        if (p === '/equipe/parcours/rabais' && req.method === 'GET') return send(res, 200, await pageRabais(Object.fromEntries(url.searchParams)));
        if (p === '/equipe/parcours/rabais' && req.method === 'POST') {
          const f = req._f || {};
          try {
            const a = appliquerRabais(f, moi && moi.nom ? String(moi.nom).split(' ')[0] : null);
            const msg = `Rabais de ${mtRabais(a.applique)} appliqué pour ${a.nom}. ${a.aPayer > 0 ? `Encaissez ${mtRabais(a.aPayer)} à la caisse (Square).` : 'Rien à payer.'}${a.garde > 0 ? ` Il lui reste ${mtRabais(a.garde)} de rabais pour un autre parcours.` : ''}`;
            return redirect(res, `/equipe/parcours?ok=${encodeURIComponent(msg)}&num=${encodeURIComponent(a.numero)}&k=${encodeURIComponent(a.k)}#ajouter-parcours`);
          } catch (e) { return send(res, 400, await pageRabais(f, e.message)); }
        }
        if (p === '/equipe/parcours/ajouter' && req.method === 'POST') {
          const f = req._f || {};
          try {
            const a = ajouterVenteSurPlace(f, moi && moi.nom ? String(moi.nom).split(' ')[0] : null);
            return redirect(res, `/equipe/parcours?ok=${encodeURIComponent(`Parcours ajouté pour ${f.nom}.`)}&num=${encodeURIComponent(a.numero)}&k=${encodeURIComponent(a.k)}#ajouter-parcours`);
          } catch (e) { return send(res, 400, pageParcours(null, null, { f, err: e.message })); }
        }
        if (p === '/equipe/capacites' && req.method === 'POST') {
          const f = req._f || {};
          const retour = /^\/equipe\/(parcours|soins)(\?du=\d{4}-\d{2}-\d{2})?$/.test(f.retour || '') ? f.retour : '/equipe/parcours';
          const ent = (v, min, max) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n >= min && n <= max ? n : null; };
          if (f.places !== undefined) { const n = ent(f.places, 1, 60); if (n) setSetting(db, 'places_par_jour', n); }
          if (f.c90 !== undefined || f.c45 !== undefined) { const c = capacites(); const c90 = ent(f.c90, 1, 30) || c.c90; const c45 = ent(f.c45, 1, 40) || c.c45; setSetting(db, 'capacite_soins', { c90, c45 }); }
          return redirect(res, retour + (retour.includes('?') ? '&' : '?') + 'ok=' + encodeURIComponent('Capacité enregistrée.'));
        }
        if (p === '/equipe') {
          const d = url.searchParams.get('date');
          return send(res, 200, pageJournee(/^\d{4}-\d{2}-\d{2}$/.test(d || '') ? d : L.today(), url.searchParams.get('ok'), null, moi));
        }
        if (p === '/equipe/achats') {
          return send(res, 200, pageAchats((url.searchParams.get('q') || '').trim(), url.searchParams.get('etape') || '', url.searchParams.get('source') || '', url.searchParams.get('ok')));
        }
        if (p === '/equipe/achats/export') {
          // Destinataires d'un envoi : achats actifs, encore à réserver, avec courriel (filtre facultatif par échéance)
          const ech = url.searchParams.get('echeance') || '';
          const base = process.env.BASE_URL || 'https://reservations.ankhora.care';
          const rows = AC.lister(db, {}).rows.filter((r) => r.etape === 'a_reserver' && r.courriel && r.produit !== 'carte-cadeau' && (!ech || r.echeance === ech));
          const out = rows.map((r) => ({
            id: r.id, numero: r.numero, nom: r.nom, courriel: r.courriel, telephone: r.telephone, libelle: r.libelle,
            reste: r.reste, echeance: r.echeance,
            lien: `${base}/r?c=${encodeURIComponent(r.numero)}&a=${r.id}&s=${signatureLien(r.numero)}`,
          }));
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          return res.end(JSON.stringify(out));
        }
        if (p === '/equipe/achats/modifier' && req.method === 'POST') {
          const f = await body(req);
          AC.changer(db, Number(f.id), f);
          const r = String(f.retour || '');
          return redirect(res, r.startsWith('/equipe/') ? r : '/equipe/achats');
        }
        if (p === '/equipe/achats/regles' && req.method === 'POST') {
          const n = AC.appliquerRegles(db, settings(db).regles_echeance);
          return redirect(res, '/equipe/achats?ok=' + encodeURIComponent(`${n} achats ont reçu une échéance.`));
        }
        if (p === '/equipe/achats/completer' && req.method === 'POST') {
          if (!shopify.carbon.configured()) return redirect(res, '/equipe/achats?ok=' + encodeURIComponent('Carbon Living n’est pas connecté.'));
          const r = await AC.completerCoordonnees(db, shopify.carbon);
          return redirect(res, '/equipe/achats?ok=' + encodeURIComponent(`Courriels trouvés : ${r.trouves.join(', ') || 'aucun'}. Introuvables : ${r.introuvables.join(', ') || 'aucun'}.`));
        }
        if (p === '/equipe/achats/synchro' && req.method === 'POST') {
          await synchroniser();
          return redirect(res, '/equipe/achats?ok=' + encodeURIComponent('Synchronisation terminée.'));
        }
        if (p === '/equipe/prospects') return send(res, 200, pageProspects((url.searchParams.get('q') || '').trim(), url.searchParams.get('etape') || '', url.searchParams.get('ok'), url.searchParams.get('suivi') === '1', url.searchParams.get('question') || '', url.searchParams.get('reponse') || '', url.searchParams.get('rep') || ''));
        if (p === '/equipe/prospects/fiche') return send(res, 200, pageFicheProspect(Number(url.searchParams.get('id')), url.searchParams.get('ok')));
        if (p === '/equipe/prospects/note' && req.method === 'POST') {
          const f = req._f; PR.ajouterNote(db, Number(f.id), { type: f.type, texte: f.texte, auteur: res._moi.nom });
          return redirect(res, `/equipe/prospects/fiche?id=${Number(f.id)}&ok=${encodeURIComponent('Note ajoutée.')}`);
        }
        if (p === '/equipe/prospects/suivi' && req.method === 'POST') {
          const f = req._f;
          if (f.assigne_choix !== undefined) f.assigne = f.assigne_choix === '__autre' ? String(f.assigne_autre || '').trim().slice(0, 60) : f.assigne_choix;
          PR.changerSuivi(db, Number(f.id), f);
          return redirect(res, `/equipe/prospects/fiche?id=${Number(f.id)}&ok=${encodeURIComponent('Suivi enregistré.')}`);
        }
        if (p === '/equipe/prospects/importer' && req.method === 'GET') return send(res, 200, pageImportProspects(null));
        if (p === '/equipe/prospects/importer' && req.method === 'POST') {
          let f; try { f = await body(req, 30e6); } catch { return send(res, 413, pageImportProspects(null, 'Fichier trop gros (20 Mo maximum).')); }
          let rows;
          try { rows = X.lire(Buffer.from(f.donnees || '', 'base64'), f.nom); } catch (e) { return send(res, 400, pageImportProspects(null, e.message)); }
          rows = rows.filter((r) => r.some((c) => c));
          if (rows.length < 2) return send(res, 400, pageImportProspects(null, 'Le fichier est vide ou n’a pas de ligne de titres.'));
          const tok = crypto.randomBytes(12).toString('hex');
          for (const [k, v] of importsP) if (v.exp < Date.now()) importsP.delete(k);
          importsP.set(tok, { nom: f.nom || 'fichier', source: f.source === 'meta' ? 'meta' : 'ghl', entetes: rows[0], rows: rows.slice(1), map: PR.deviner(rows[0]), exp: Date.now() + 3600e3 });
          return send(res, 200, pageImportProspects(tok));
        }
        if ((p === '/equipe/prospects/importer/apercu' || p === '/equipe/prospects/importer/confirmer') && req.method === 'POST') {
          const f = await body(req);
          const im = importsP.get(f.t);
          if (!im) return send(res, 200, pageImportProspects(null, 'L’aperçu a expiré. Choisissez le fichier de nouveau.'));
          im.map = Object.fromEntries(PR.CHAMPS.map(([k]) => [k, f['m_' + k] === '' || f['m_' + k] === undefined ? undefined : Number(f['m_' + k])]).filter(([, v]) => v !== undefined));
          if (p.endsWith('/apercu')) return send(res, 200, pageImportProspects(f.t));
          const { prospects } = PR.preparer(im.rows, im.entetes, im.map, { source: im.source });
          let n = 0, nv = 0;
          db.exec('BEGIN');
          try { for (const x of prospects) { const r = PR.enregistrer(db, x); n++; if (r.nouveau) nv++; } db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); return send(res, 500, pageImportProspects(f.t, 'Erreur : ' + e.message)); }
          importsP.delete(f.t);
          return redirect(res, '/equipe/prospects?ok=' + encodeURIComponent(`${n} prospects importés de ${im.nom} (${nv} nouvelles fiches).`));
        }
        if (p === '/equipe/achats/importer' && req.method === 'GET') return send(res, 200, pageImport(null));
        if (p === '/equipe/achats/importer' && req.method === 'POST') {
          let f; try { f = await body(req, 30e6); } catch { return send(res, 413, pageImport(null, 'Fichier trop gros (20 Mo maximum).')); }
          let rows;
          try { rows = X.lire(Buffer.from(f.donnees || '', 'base64'), f.nom); } catch (e) { return send(res, 400, pageImport(null, e.message)); }
          rows = rows.filter((r) => r.some((c) => c));
          if (rows.length < 2) return send(res, 400, pageImport(null, 'Le fichier est vide ou n’a pas de ligne de titres.'));
          const tok = crypto.randomBytes(12).toString('hex');
          for (const [k, v] of imports) if (v.exp < Date.now()) imports.delete(k);
          imports.set(tok, { nom: f.nom || 'fichier', entetes: rows[0], rows: rows.slice(1), map: AC.deviner(rows[0]), echeance: null, exp: Date.now() + 3600e3 });
          return send(res, 200, pageImport(tok));
        }
        if ((p === '/equipe/achats/importer/apercu' || p === '/equipe/achats/importer/confirmer') && req.method === 'POST') {
          const f = await body(req);
          const im = imports.get(f.t);
          if (!im) return send(res, 200, pageImport(null, 'L’aperçu a expiré. Choisissez le fichier de nouveau.'));
          im.map = Object.fromEntries(AC.CHAMPS.map(([k]) => [k, f['m_' + k] === '' || f['m_' + k] === undefined ? undefined : Number(f['m_' + k])]).filter(([, v]) => v !== undefined));
          im.echeance = /^\d{4}-\d{2}-\d{2}$/.test(f.echeance || '') ? f.echeance : null;
          if (p.endsWith('/apercu')) return send(res, 200, pageImport(f.t));
          if (im.map.numero === undefined) return send(res, 400, pageImport(f.t, 'Choisissez la colonne du numéro de commande.'));
          const { achats } = AC.preparer(db, im.rows, im.map, { echeance: im.echeance, regles: settings(db).regles_echeance });
          db.exec('BEGIN');
          try { for (const a of achats) AC.enregistrer(db, a); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); return send(res, 500, pageImport(f.t, 'Erreur : ' + e.message)); }
          imports.delete(f.t);
          return redirect(res, '/equipe/achats?source=ancien&ok=' + encodeURIComponent(`${achats.length} achats importés de ${im.nom}.`));
        }
        if (p === '/equipe/recherche') {
          const q = (url.searchParams.get('q') || '').trim();
          const res1 = L.rechercher(db, q);
          let cmds = [], errS = '';
          if (q.length >= 2 && shopify.configured()) {
            try { cmds = await shopify.chercherCommandes(q); } catch (e) { errS = e.message; }
          }
          const dejaRes = new Set(db.prepare("SELECT DISTINCT commande FROM reservations WHERE commande IS NOT NULL AND statut = 'confirmee'").all().map((x) => x.commande));
          const base = q.length >= 2 ? AC.lister(db, { q }).rows : [];
          for (const b of base) dejaRes.add(b.numero);
          const nonRes = cmds.filter((c) => !c.annulee && !dejaRes.has(c.name));
          const lignes = res1.map((r) => `<tr>
            <td><a href="/equipe?date=${r.date}"><b>${esc(L.longDate(r.date))}</b></a>${r.statut === 'annulee' ? ' <span class="pill pill--e">annulée</span>' : ''}</td>
            <td><b>${esc(r.nom)}</b>${r.personnes > 1 ? ` <span class="pill">${r.personnes} pers.</span>` : ''}<br><span class="muted">${esc(r.telephone || '')} ${esc(r.courriel || '')}</span></td>
            <td>${esc(r.produit_nom)}${r.etat ? `<br><span class="muted">${esc(r.etat)}</span>` : ''}${r.espace_nom ? `<br><span class="pill pill--e">${esc(r.espace_nom)}</span>` : ''}</td>
            <td>${esc(r.commande || '')}<br><span class="muted">${r.source === 'client' ? 'en ligne' : esc(r.par || 'équipe')}</span></td>
            <td>${r.statut === 'annulee' ? '' : `<a class="btn btn--line btn--sm" href="/equipe/modifier?id=${r.id}">Modifier</a>`}</td></tr>`).join('');
          const lignesC = nonRes.map((c) => `<tr><td><b>${esc(c.name)}</b><br><span class="muted">${esc(L.longDate(c.creee.slice(0, 10)))}</span></td>
            <td><b>${esc(c.nom)}</b><br><span class="muted">${esc(c.telephone)} ${esc(c.email)}</span></td>
            <td>${c.lignes.map(esc).join('<br>')}</td><td><span class="pill">pas encore réservée</span></td></tr>`).join('');
          return send(res, 200, page('Recherche', `
            <p class="lbl">Recherche</p><h1>${q ? `« ${esc(q)} »` : 'Rechercher'}</h1>
            <form method="get" action="/equipe/recherche" class="card" style="display:flex;gap:10px;flex-wrap:wrap"><input name="q" type="search" value="${esc(q)}" placeholder="Numéro de commande, nom, prénom, courriel ou téléphone" style="flex:1;min-width:220px" autofocus><button class="btn">Rechercher</button></form>
            ${q.length < 2 ? '<p class="muted">Entrez au moins 2 caractères.</p>' : `
            <div class="res-sec"><h2>Réservations</h2>${res1.length ? `<div class="tscroll"><table><thead><tr><th>Date</th><th>Client</th><th>Parcours</th><th>Commande</th><th></th></tr></thead><tbody>${lignes}</tbody></table></div>` : '<p class="muted">Aucune réservation trouvée.</p>'}</div>
            <div class="res-sec"><h2>Base de données des achats</h2>${base.length ? tableAchats(base, '/equipe/recherche?q=' + encodeURIComponent(q)) : '<p class="muted">Aucun achat trouvé.</p>'}</div>
            ${shopify.configured() ? `<div class="res-sec"><h2>Commandes Shopify pas encore réservées</h2>${errS ? `<p class="err">Shopify : ${esc(errS)}</p>` : nonRes.length ? `<div class="tscroll"><table><thead><tr><th>Commande</th><th>Client</th><th>Achat</th><th></th></tr></thead><tbody>${lignesC}</tbody></table></div>` : '<p class="muted">Aucune.</p>'}</div>` : ''}`}`, { equipe: true }));
        }
        if (p === '/equipe/reserver' && req.method === 'POST') {
          const f = await body(req);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(f.date || '') || !(f.nom || '').trim()) return send(res, 400, pageJournee(L.today(), null, 'Date et nom obligatoires.', moi));
          if (PARCOURS_AVEC_ETAT.includes(f.produit) && !ETATS_LISTE.includes(f.etat)) return send(res, 400, pageJournee(f.date, null, 'Choisissez l’état (Clarté, Recharge, Calme, Ancrage ou Performance) à côté de la profondeur.', moi));
          const r = L.reserver(db, {
            date: f.date, produit: f.produit, etat: f.etat, espaceNom: f.espace || null, nom: f.nom.trim(), courriel: f.courriel,
            telephone: f.telephone, commande: (f.commande || '').trim().toUpperCase() || null, personnes: Math.max(1, Math.min(20, Number(f.personnes) || 1)),
            note: f.note, source: 'equipe', horsCapacite: Boolean(f.hors), plage: f.plage || null,
          });
          if (!r.ok) return send(res, 409, pageJournee(f.date, null, r.raison + ' Cochez « Réserver même si… » pour passer outre.', moi));
          db.prepare('UPDATE reservations SET par = ? WHERE id = ?').run(prenomDe(moi), r.id);
          R.remplacer(db, r.id, R.depuisFormulaire(f));
          AC.lier(db);
          const repris = (f.commande || '').trim() ? S.reprendreEnAttente(db, r.id, { commande: f.commande.trim().toUpperCase() }) : 0;
          let msgC = repris ? ` ${repris} soin${repris > 1 ? 's' : ''} en attente sur cette commande ${repris > 1 ? 'sont revenus' : 'est revenu'} avec la nouvelle date.` : '';
          if (f.envoyer) { const c = await A.confirmationClient(db, r.id); msgC = c.ok ? ' Confirmation envoyée au client.' : ' Confirmation non envoyée : ' + c.raison; }
          return redirect(res, `/equipe?date=${f.date}&ok=${encodeURIComponent('Réservation ajoutée.' + msgC)}`);
        }
        if (p === '/equipe/modifier' && req.method === 'GET') {
          const r = db.prepare(`SELECT * FROM reservations WHERE id = ? AND statut = 'confirmee'`).get(Number(url.searchParams.get('id')));
          if (r && !corrigeable(r.date, moi)) return send(res, 403, pageModifier(r, `Cette journée a plus de ${JOURS_CORRECTION} jours : seule une administratrice peut la corriger.`));
          return r ? send(res, 200, pageModifier(r)) : redirect(res, '/equipe');
        }
        if (p === '/equipe/modifier' && req.method === 'POST') {
          const f = await body(req);
          const id = Number(f.id);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(f.date || '') || !(f.nom || '').trim()) return redirect(res, '/equipe/modifier?id=' + id);
          const avant = db.prepare('SELECT * FROM reservations WHERE id = ?').get(id);
          if (avant && (!corrigeable(avant.date, moi) || !corrigeable(f.date, moi))) return send(res, 403, pageModifier(avant, `Cette journée a plus de ${JOURS_CORRECTION} jours : seule une administratrice peut la corriger, pour garder les archives fiables.`));
          if (PARCOURS_AVEC_ETAT.includes(f.produit) && !ETATS_LISTE.includes(f.etat)) { const r0 = db.prepare('SELECT * FROM reservations WHERE id = ?').get(id); return send(res, 400, pageModifier(r0 || { id, nom: f.nom, date: f.date }, 'Choisissez l’état à côté de la profondeur.')); }
          const v = L.modifier(db, id, {
            date: f.date, produit: f.produit, etat: f.etat, espaceNom: f.espace || null, nom: f.nom.trim(), courriel: f.courriel,
            telephone: f.telephone, commande: (f.commande || '').trim().toUpperCase(), personnes: f.personnes, note: f.note, plage: f.plage || null,
          }, Boolean(f.hors));
          if (!v.ok) {
            const r = db.prepare('SELECT * FROM reservations WHERE id = ?').get(id);
            return send(res, 409, pageModifier(r || { id, nom: f.nom, date: f.date }, v.raison));
          }
          const repasAvant = R.deReservation(db, id).map((x) => `${x.moment} ${x.choix} ×${x.quantite}`).join(', ');
          R.remplacer(db, id, R.depuisFormulaire(f));
          S.suivreReservation(db, id);
          AC.lier(db);
          // V8 : une correction faite après la journée est notée sur la fiche (qui, quand) et au journal (repas avant → après)
          if (avant && avant.date < L.today()) {
            const quand = new Date().toLocaleString('fr-CA', { timeZone: L.TZ, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
            db.prepare('UPDATE reservations SET corrige = ? WHERE id = ?').run(`le ${quand} par ${moi && moi.nom ? String(moi.nom).split(' ')[0] : 'l’équipe'}`, id);
            const repasApres = R.deReservation(db, id).map((x) => `${x.moment} ${x.choix} ×${x.quantite}`).join(', ');
            AU.noter(db, moi, 'Correction d’une journée passée', `Réservation ${id} du ${avant.date} · repas avant : ${repasAvant || 'aucun'} · après : ${repasApres || 'aucun'}`);
          }
          return redirect(res, `/equipe?date=${f.date}&ok=${encodeURIComponent('Réservation modifiée.')}`);
        }
        if (p === '/equipe/annuler' && req.method === 'POST') {
          const f = await body(req);
          const motif = L.annuler(db, Number(f.id), f.motif, res._moi && res._moi.nom);
          S.suivreReservation(db, Number(f.id)); // V7 : soin en attente (Annulé) ou non fait (Absent), jamais perdu
          return redirect(res, `/equipe?date=${encodeURIComponent(f.date || L.today())}&ok=${encodeURIComponent(motif === 'absent' ? 'Absence notée.' : 'Réservation annulée.')}`);
        }
        if (p === '/equipe/retablir' && req.method === 'POST') {
          const f = await body(req);
          const r = L.retablir(db, Number(f.id), f.passer === '1');
          if (r.ok) S.suivreReservation(db, Number(f.id)); // V7 : ses soins reviennent avec elle
          return redirect(res, `/equipe?date=${encodeURIComponent(f.date || L.today())}&${r.ok ? 'ok=' + encodeURIComponent('Réservation remise.') : 'ok=' + encodeURIComponent('Impossible de la remettre : ' + r.raison)}`);
        }
        if (p === '/equipe/annulations') return send(res, 200, pageAnnulations(url.searchParams.get('du'), url.searchParams.get('au')));
        if (p === '/equipe/nouveautes') {
          // Réservations faites en ligne depuis la dernière vue (pour l’avis dans le tableau)
          const depuis = Number(url.searchParams.get('depuis')) || 0;
          const max = db.prepare(`SELECT COALESCE(MAX(id), 0) m FROM reservations WHERE source = 'client'`).get().m;
          const rows = depuis ? db.prepare(`SELECT id FROM reservations WHERE source = 'client' AND statut = 'confirmee' AND id > ? ORDER BY id DESC LIMIT 5`).all(depuis) : [];
          // V6.7 (Val, 17 déc.) : avis aussi pour chaque nouvel achat ankhora.care arrivé par la synchronisation Shopify
          // V8.3 : et pour chaque cadeau d'une nouvelle ambassadrice Carbon Living
          const maxAchat = db.prepare(`SELECT COALESCE(MAX(id), 0) m FROM achats WHERE source IN ('ankhora', 'cadeau-carbon')`).get().m;
          const depuisAchat = url.searchParams.has('achat') ? Number(url.searchParams.get('achat')) : null;
          const achatsNv = depuisAchat === null || Number.isNaN(depuisAchat) ? [] : db.prepare(`SELECT numero, MAX(nom) nom, GROUP_CONCAT(COALESCE(libelle, produit), ' · ') libelles, MIN(date_achat) date_achat, MAX(id) id, MAX(source) source
            FROM achats WHERE source IN ('ankhora', 'cadeau-carbon') AND id > ? GROUP BY numero ORDER BY MAX(id) DESC LIMIT 5`).all(depuisAchat);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          return res.end(JSON.stringify({ max, nouvelles: rows.map((x) => A.details(db, x.id)), max_achat: maxAchat,
            achats: achatsNv.map((a) => ({ numero: a.numero, cadeau: a.source === CD.SOURCE, nom: a.nom || '', achat: a.libelles || '', date: a.date_achat ? L.longDate(String(a.date_achat).slice(0, 10)) : '' })) }));
        }
        if (p === '/equipe/apercu') {
          // Aperçu de ce que voit le client, avec une commande fictive (rien n’est enregistré)
          const demo = { demo: true, name: 'AK0000', email: 'apercu@ankhora.care', nom: 'Marie Aperçu', telephone: '', lignes: [
            { id: 'demo-p', handle: 'ankhora-signature', titre: 'Parcours Signature', variante: url.searchParams.get('etat') || 'Calme & Régulation', quantite: 1 },
            { id: 'demo-n', handle: 'ankhora-nuit', titre: 'Soin nocturne d’intégration', variante: 'L’Expansive', quantite: 1 },
            { id: 'demo-s', handle: 'ankhora-soin', titre: 'Soin de bio-optimisation', variante: 'Crânio-sensoriel / 45 min', quantite: 1 }] };
          return redirect(res, '/reserver/commande?t=' + newToken(demo));
        }
        if (p === '/equipe/avis-test' && req.method === 'POST') {
          try { await A.essai(); return send(res, 200, page('Avis', `<p class="ok">Courriel d’essai envoyé à ${esc(A.EQUIPE)}. Il arrive d’habitude en moins de 2 minutes (vérifiez aussi les indésirables).</p><p><a href="/equipe/reglages">← Réglages</a></p>`, { equipe: true })); }
          catch (e) { return send(res, 200, page('Avis', `<p class="err">${esc(e.message)}</p><p><a href="/equipe/reglages">← Réglages</a></p>`, { equipe: true })); }
        }
        if (p === '/equipe/shopify') {
          if (!shopify.configured()) return send(res, 200, page('Shopify', `<p class="err">Shopify n’est pas encore branché. Variables vides dans Render : ${['SHOPIFY_SHOP', 'SHOPIFY_CLIENT_ID', 'SHOPIFY_CLIENT_SECRET'].filter((k) => !(process.env[k] || '').trim()).join(', ')}.</p>`, { equipe: true }));
          try {
            const d = await shopify.gql('{ shop { name } orders(first: 1, sortKey: CREATED_AT, reverse: true) { nodes { name } } }');
            return send(res, 200, page('Shopify', `<p class="ok">Shopify est branché : ${esc(d.shop.name)}. Dernière commande : ${esc((d.orders.nodes[0] || {}).name || 'aucune')}.</p>`, { equipe: true }));
          } catch (e) { return send(res, 200, page('Shopify', `<p class="err">Erreur Shopify : ${esc(e.message)}</p>`, { equipe: true })); }
        }
        if (p === '/equipe/soins') {
          const du = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get('du') || '') ? url.searchParams.get('du') : L.today();
          const jours = Math.min(92, Math.max(1, Number(url.searchParams.get('jours')) || 14));
          const mois = /^\d{4}-(0[1-9]|1[0-2])$/.test(url.searchParams.get('mois') || '') ? url.searchParams.get('mois') : null;
          return send(res, 200, pageSoins(du, jours, url.searchParams.get('ok'), mois));
        }
        if (p === '/equipe/soins/ajouter' && req.method === 'POST') {
          const f = await body(req);
          if (/^\d{4}-\d{2}-\d{2}$/.test(f.date || '') && (f.client || '').trim() && S.TYPES.includes(f.type))
            S.ajouter(db, { date: f.date, heure: (f.heure || '').slice(0, 10), type: f.type, duree: f.duree, client: f.client.trim(), therapeute_id: Number(f.therapeute) || null, commande: (f.commande || '').toUpperCase(), note: f.note,
              vente: f.vente, supplement: String(f.supplement || '').replace(',', '.').replace(/[^\d.]/g, ''), station_remplacee: f.vente === 'echange' && ST.ST[f.station_remplacee] ? f.station_remplacee : null,
              reservation_id: ((Number(f.reservation_id) && db.prepare("SELECT id FROM reservations WHERE id = ? AND date = ?").get(Number(f.reservation_id), f.date)) || db.prepare("SELECT id FROM reservations WHERE date = ? AND statut = 'confirmee' AND lower(nom) = lower(?) LIMIT 1").get(f.date, f.client.trim()) || {}).id || null });
          if (f.retour === 'journee') return redirect(res, `/equipe?date=${encodeURIComponent(f.date || '')}&ok=${encodeURIComponent('Soin ajouté' + (f.client ? ' pour ' + f.client.trim() : '') + '. Il est aussi dans l’onglet Soins.')}${Number(f.reservation_id) ? '#soins-' + Number(f.reservation_id) : '#soins-du-jour'}`);
          return redirect(res, `/equipe/soins?du=${encodeURIComponent(f.du || f.date || '')}&jours=${Math.min(92, Math.max(1, Number(f.jours) || 14))}&ok=${encodeURIComponent('Soin ajouté.')}`);
        }
        if (p === '/equipe/soins/assigner-tout' && req.method === 'POST') {
          const f = req._f || {}; let n = 0;
          for (const [k, v] of Object.entries(f)) {
            const m = /^th_(\d+)$/.exec(k); if (!m) continue;
            const so = db.prepare('SELECT therapeute_id FROM soins WHERE id = ?').get(Number(m[1]));
            const nv = Number(v) || null;
            if (so && (so.therapeute_id || null) !== nv) { S.assigner(db, Number(m[1]), nv); n++; }
          }
          for (const [k, v] of Object.entries(f)) {
            const m = /^vente_(\d+)$/.exec(k); if (!m) continue;
            const id = Number(m[1]);
            const so = db.prepare('SELECT vente, supplement, station_remplacee FROM soins WHERE id = ?').get(id); if (!so) continue;
            const vente = ['ajout', 'echange'].includes(v) ? v : null;
            const st = vente === 'echange' && ST.ST[f['station_' + id]] ? f['station_' + id] : null;
            const brut = String(f['supp_' + id] || '').replace(',', '.').replace(/[^\d.]/g, '');
            const supp = vente && brut !== '' && isFinite(Number(brut)) ? Number(brut) : null;
            if ((so.vente || null) !== vente || (so.station_remplacee || null) !== st || (so.supplement == null ? null : Number(so.supplement)) !== supp) {
              db.prepare('UPDATE soins SET vente = ?, station_remplacee = ?, supplement = ? WHERE id = ?').run(vente, st, supp, id); n++;
            }
          }
          const jr = Math.min(92, Math.max(1, Number(f.jours) || 14));
          return redirect(res, `/equipe/soins?du=${encodeURIComponent(f.du || '')}&jours=${jr}&ok=${encodeURIComponent(n ? `Changements enregistrés (${n} changement${n > 1 ? 's' : ''}).` : 'Aucun changement.')}`);
        }
        if (p === '/equipe/soins/vente' && req.method === 'POST') {
          const f = await body(req);
          const so = db.prepare('SELECT * FROM soins WHERE id = ?').get(Number(f.id));
          const vente = ['ajout', 'echange'].includes(f.vente) ? f.vente : null;
          let supp = null;
          if (so) {
            // Le prix de la carte, sauf si un montant différent avait déjà été inscrit pour cette même façon de vendre
            supp = vente ? (so.vente === vente && so.supplement != null ? Number(so.supplement) : S.prixVente(so.type, so.duree, vente)) : null;
            db.prepare('UPDATE soins SET vente = ?, supplement = ?, station_remplacee = CASE WHEN ? = \'echange\' THEN station_remplacee ELSE NULL END WHERE id = ?').run(vente, supp, vente, so.id);
          }
          res.writeHead(so ? 200 : 404, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end(JSON.stringify({ ok: Boolean(so), supplement: supp }));
        }
        if (p === '/equipe/soins/assigner' && req.method === 'POST') {
          const f = await body(req);
          const tid = Number(f.therapeute) || null;
          const okT = !tid || db.prepare('SELECT 1 FROM therapeutes WHERE id = ?').get(tid);
          if (okT) S.assigner(db, Number(f.id), tid);
          if (f.ajax) { res.writeHead(okT ? 200 : 400, { 'Content-Type': 'application/json; charset=utf-8' }); return res.end(JSON.stringify({ ok: Boolean(okT) })); }
          if (f.retour === 'journee') return redirect(res, `/equipe?date=${encodeURIComponent(f.date || '')}&ok=${encodeURIComponent('Thérapeute assignée.')}#soins-du-jour`);
          return redirect(res, `/equipe/soins?du=${encodeURIComponent(f.du || '')}&ok=${encodeURIComponent('Thérapeute assignée.')}`);
        }
        if (p === '/equipe/soins/groupe' && req.method === 'POST') {
          const f = await body(req);
          const tid = Number(f.therapeute) || null;
          const t = tid && db.prepare('SELECT nom FROM therapeutes WHERE id = ?').get(tid);
          const n = t && /^\d{4}-\d{2}-\d{2}$/.test(f.date || '') ? S.assignerGroupe(db, f.date, String(f.groupe || ''), tid, f.combien) : 0;
          const msg = n ? `${n} soin${n > 1 ? 's' : ''} ${String(f.groupe || '')} min donné${n > 1 ? 's' : ''} à ${t.nom}.` : 'Aucun soin donné : choisissez une thérapeute.';
          if (f.retour === 'journee') return redirect(res, `/equipe?date=${encodeURIComponent(f.date || '')}&ok=${encodeURIComponent(msg)}#soins-du-jour`);
          return redirect(res, `/equipe/soins?du=${encodeURIComponent(f.du || f.date || '')}&jours=${Math.min(92, Math.max(1, Number(f.jours) || 14))}&ok=${encodeURIComponent(msg)}`);
        }
        if (p === '/equipe/soins/annuler' && req.method === 'POST') {
          const f = await body(req); S.annuler(db, Number(f.id));
          if (f.retour === 'journee') return redirect(res, `/equipe?date=${encodeURIComponent(f.date || '')}&ok=${encodeURIComponent('Soin retiré.')}`);
          return redirect(res, `/equipe/soins?du=${encodeURIComponent(f.du || '')}&jours=${Math.min(92, Math.max(1, Number(f.jours) || 14))}&ok=${encodeURIComponent('Soin annulé.')}`);
        }
        if (p === '/equipe/cuisine') {
          const ok = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
          const du = ok(url.searchParams.get('du')) ? url.searchParams.get('du') : L.today();
          let au = ok(url.searchParams.get('au')) ? url.searchParams.get('au') : L.addDays(du, 13);
          if (au < du) au = du;
          return send(res, 200, pageCuisine(du, au));
        }
        // V6.2 : onglet Clients
        if (p === '/equipe/clients') return send(res, 200, pageClients(url.searchParams.get('q') || ''));
        if (p === '/equipe/offre-fidelite' && req.method === 'GET') return send(res, 200, pageOffreFidelite(Object.fromEntries(url.searchParams), { msg: url.searchParams.get('ok') ? esc(url.searchParams.get('ok')) : null }));
        if (p === '/equipe/offre-fidelite' && req.method === 'POST') {
          const f = req._f || {};
          try {
            if (f.etape !== 'envoyer') { const x = await apercuOffre(f); return send(res, 200, pageOffreFidelite(f, { apercu: C.special(db, 'offre_fidelite', x.vals(`${BASE_URL()}/offre/…`)) })); }
            const r = await envoyerOffre(f, moi && moi.nom ? String(moi.nom).split(' ')[0] : null);
            const msg = r.ok ? `Offre envoyée à ${f.courriel}. Le lien fonctionne jusqu’au ${finTexte(r.fin)}.` : `L’offre est créée, mais le courriel n’est pas parti. Envoyez-lui ce lien vous-même : ${BASE_URL()}/offre/${r.jeton}`;
            return redirect(res, '/equipe/offre-fidelite?ok=' + encodeURIComponent(msg));
          } catch (e) { return send(res, 400, pageOffreFidelite(f, { err: e.message })); }
        }
        if (p === '/equipe/offre-fidelite/retirer' && req.method === 'POST') {
          const x = db.prepare('SELECT * FROM offres_fidelite WHERE id = ?').get(Number((req._f || {}).id));
          if (x && !x.utilisee_le && !x.retiree_le) {
            try { if (x.discount_id) await shopify.retirerCodeFidelite(x.discount_id); } catch (e) { return send(res, 400, pageOffreFidelite({}, { err: 'Shopify n’a pas retiré le code : ' + e.message })); }
            db.prepare("UPDATE offres_fidelite SET retiree_le = datetime('now') WHERE id = ?").run(x.id);
          }
          return redirect(res, '/equipe/offre-fidelite?ok=' + encodeURIComponent('Offre retirée : le lien ne fonctionne plus.'));
        }
        if (p === '/equipe/ressenti/accord' && req.method === 'POST') {
          const f = await body(req);
          const r = f.reservation_id ? db.prepare('SELECT * FROM reservations WHERE id = ?').get(Number(f.reservation_id)) : null;
          const k = r ? CL.cle(r) : String(f.k || '');
          const retour = /^\/equipe[\w/?=&#%.:-]*$/.test(f.retour || '') ? f.retour : '/equipe';
          if (!k) return redirect(res, retour);
          if (f.statut === 'non' && !r && !f.confirme) return redirect(res, retour);
          RS.consentir(db, k, f.statut, { comment: 'verbal', qui: prenomDe(moi) });
          return redirect(res, retour);
        }
        if (p === '/equipe/ressenti' && req.method === 'POST') {
          const f = await body(req);
          const r = db.prepare('SELECT * FROM reservations WHERE id = ?').get(Number(f.reservation_id));
          const retour = /^\/equipe[\w/?=&#%.:-]*$/.test(f.retour || '') ? f.retour : '/equipe';
          if (!r || !['arrivee', 'fin'].includes(f.moment)) return redirect(res, retour);
          // « Elle accepte » ouvre la fenêtre : l'accord et ses notes d'arrivée s'enregistrent ensemble
          if (f.accord === 'oui') RS.consentir(db, CL.cle(r), 'oui', { comment: 'verbal', qui: prenomDe(moi) });
          try { RS.enregistrer(db, { reservation_id: r.id, cle: CL.cle(r), moment: f.moment, valeurs: [0, 1, 2, 3].map((i) => f['n' + i]), qui: prenomDe(moi) }); }
          catch (e) { return send(res, 400, pageJournee(r.date, null, e.message, moi)); }
          return redirect(res, retour);
        }
        if (p === '/equipe/clients/fiche') return send(res, 200, pageFicheClient(String(url.searchParams.get('k') || ''), url.searchParams.get('ok'), url.searchParams.get('err'), moi));
        if (p === '/equipe/clients/voir') return send(res, 200, pageApercuClient(String(url.searchParams.get('k') || '')));
        if (p === '/equipe/clients/courriel') {
          const f = req.method === 'POST' ? await body(req) : Object.fromEntries(url.searchParams);
          const k = String(f.k || '');
          const d = CL.dossier(db, k, AC);
          if (!d.achats.length && !d.aVenir.length && !d.passees.length) return redirect(res, '/equipe/clients');
          const numero = d.achats.some((a) => a.numero === f.numero) ? f.numero : '';
          const modele = f.modele === 'apres_achat' ? 'apres_achat' : 'libre';
          if (req.method !== 'POST') {
            const b = E.brouillon(db, C, modele, numero, d.nom);
            if (!b) return redirect(res, `/equipe/clients/fiche?k=${encodeURIComponent(k)}&err=${encodeURIComponent('Choisissez une commande pour ce modèle.')}`);
            const cmd = numero ? E.commande(db, numero) : null;
            return send(res, 200, pageCourrielClient(k, { ...b, modele, numero, courriel: (cmd && cmd.courriel) || d.courriel }));
          }
          const v = { modele, numero, courriel: String(f.courriel || '').trim().toLowerCase(), sujet: String(f.sujet || '').slice(0, 200), corps: String(f.corps || '').slice(0, 20000) };
          if (f.faire !== 'envoyer') return send(res, 200, pageCourrielClient(k, v));
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.courriel) || !v.sujet.trim() || !v.corps.trim()) return send(res, 400, pageCourrielClient(k, v, 'Il manque le courriel, l’objet ou le texte.'));
          const html = C.page(v.sujet, C.enHtml(v.corps));
          const ok = await A.envoyerClient(v.courriel, 'manuel-' + Date.now(), { sujet: v.sujet, html });
          if (!ok) return send(res, 502, pageCourrielClient(k, v, 'Le courriel n’est pas parti : Klaviyo n’a pas répondu. Réessayez dans un instant.'));
          E.noter(db, { cle: 'manuel:' + Date.now() + ':' + Math.random().toString(36).slice(2, 7), type: modele, numero: numero || null, courriel: v.courriel, sujet: v.sujet, qui: moi && moi.nom ? String(moi.nom).split(' ')[0] : null });
          if (modele === 'apres_achat' && numero) E.noter(db, { cle: 'apres_achat:' + numero, type: 'apres_achat', numero, courriel: v.courriel, sujet: v.sujet, qui: moi && moi.nom ? String(moi.nom).split(' ')[0] : null });
          return redirect(res, `/equipe/clients/fiche?k=${encodeURIComponent(k)}&ok=${encodeURIComponent('Courriel envoyé à ' + v.courriel + '.')}`);
        }
        if (p === '/equipe/clients/ajuster' && req.method === 'POST') {
          const f = await body(req);
          const k = String(f.k || '');
          const a = db.prepare('SELECT * FROM achats WHERE id = ?').get(Number(f.achat));
          if (!a || !CL.dossier(db, k, AC).achats.some((x) => x.id === a.id)) return redirect(res, '/equipe/clients');
          try { CL.ajuster(db, a.id, f.type, f.quantite, f.note, moi && moi.nom ? String(moi.nom).split(' ')[0] : null); } catch (e) {
            return redirect(res, `/equipe/clients/fiche?k=${encodeURIComponent(k)}&err=${encodeURIComponent(e.message)}`);
          }
          return redirect(res, `/equipe/clients/fiche?k=${encodeURIComponent(k)}&ok=${encodeURIComponent('Enregistré.')}`);
        }
        if (p === '/equipe/clients/living') {
          if (req.method !== 'POST') return send(res, 200, pageLiving(url.searchParams.get('ok')));
          const f = await body(req);
          const txt = (k, n) => String(f[k] || '').trim().slice(0, n);
          setSetting(db, 'living_contenu', {
            enseignement_titre: txt('enseignement_titre', 120), enseignement_texte: txt('enseignement_texte', 1500), enseignement_lien: txt('enseignement_lien', 500),
            live_quand: txt('live_quand', 120), live_lien: txt('live_lien', 500),
            meditations: String(f.meditations || '').split('\n').map((l) => l.split('|').map((x) => x.trim())).filter((x) => x[0]).slice(0, 20).map(([titre, lien]) => ({ titre: titre.slice(0, 120), lien: (lien || '').slice(0, 500) })),
          });
          return redirect(res, '/equipe/clients/living?ok=' + encodeURIComponent('Contenu Living enregistré.'));
        }
        if (p === '/equipe/operations/ajouter' && req.method === 'POST') {
          const f = await body(req);
          const d = /^\d{4}-\d{2}-\d{2}$/.test(f.date || '') ? f.date : null;
          const titre = String(f.titre || '').trim().slice(0, 120);
          if (!d || !titre) return redirect(res, `/equipe?date=${d || L.today()}&ok=${encodeURIComponent('Indiquez la date et quoi.')}`);
          const heure = /^\d{2}:\d{2}$/.test(f.heure || '') ? f.heure : null;
          const qui = moi && moi.nom ? String(moi.nom).split(' ')[0].replace(/\(.*\)/, '').trim() : null;
          db.prepare('INSERT INTO operations (date, heure, titre, note, qui) VALUES (?, ?, ?, ?, ?)').run(d, heure, titre, String(f.note || '').trim().slice(0, 1000) || null, qui);
          return redirect(res, `/equipe?date=${d}&ok=${encodeURIComponent('Opération ajoutée à cette journée.')}`);
        }
        if (p === '/equipe/operations/retirer' && req.method === 'POST') {
          const f = await body(req);
          db.prepare('DELETE FROM operations WHERE id = ?').run(Number(f.id) || 0);
          const d = /^\d{4}-\d{2}-\d{2}$/.test(f.date || '') ? f.date : L.today();
          return redirect(res, `/equipe?date=${d}&ok=${encodeURIComponent('Opération retirée.')}`);
        }
        if (p === '/equipe/jour' && req.method === 'POST') {
          const f = await body(req);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(f.date || '')) return redirect(res, '/equipe');
          L.setJour(db, f.date, Boolean(f.bloque), (f.note || '').slice(0, 500));
          return redirect(res, `/equipe?date=${f.date}&ok=${encodeURIComponent('Journée mise à jour.')}`);
        }
        if (p === '/equipe/importer' && req.method === 'POST') {
          let data;
          try { data = JSON.parse((await body(req)).donnees || ''); } catch { return send(res, 400, page('Import', '<p class="err">Le contenu n’est pas valide.</p>', { equipe: true })); }
          const r = L.importer(db, data);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end(JSON.stringify(r));
        }
        if (p === '/equipe/reglages' && req.method === 'GET') return send(res, 200, pageReglages());
        if (p === '/equipe/reglages' && req.method === 'POST') { saveReglages(await body(req)); return send(res, 200, pageReglages('Réglages enregistrés.')); }
      }
      return send(res, 404, page('Introuvable', '<h1>Page introuvable</h1><p><a href="/reserver">Réserver ma journée</a> · <a href="/mon-espace">Mon espace</a></p>'));
    } catch (e) {
      console.error(e);
      return send(res, 500, page('Erreur', `<h1>Un problème est survenu</h1><p>Réessayez, ou appelez-nous au ${PHONE}.</p>`));
    }
  };
}

if (require.main === module) {
  const db = open(DB_FILE);
  const port = Number(process.env.PORT) || 3000;
  const app = createApp(db);
  http.createServer(app).listen(port, () => console.log(`Ankhora Réservations sur le port ${port}`));
  // Commandes Carbon Living (promo des fêtes) et ankhora.care : dans la base aux 15 minutes
  const tourner = () => app.synchroniser().catch((e) => console.error(e));
  setTimeout(tourner, 5e3); setInterval(tourner, 15 * 60e3);
}

module.exports = { createApp };
