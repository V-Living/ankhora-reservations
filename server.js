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
const AC = require('./achats');
const X = require('./xlsx');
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
  C.init(db);
  INV.init(db);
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
    if (uid === '0') return { id: 0, nom: 'Valérie (administratrice)', role: 'admin' };
    const u = AU.parId(db, Number(uid));
    return u && u.actif ? { id: u.id, nom: u.nom, role: u.role } : null;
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
      <td>${r.etape === 'a_reserver' && r.reservations.length ? `<span class="st st--reserve">Réservé</span><br><span class="st st--a_reserver" style="margin-top:4px">${r.reste} à réserver</span>` : `<span class="st st--${r.etape}">${esc(AC.ETAPES[r.etape])}</span>`}${r.echeance ? `<br><span class="muted">jusqu’au ${esc(r.echeance)}</span>` : ''}${r.note ? `<br><span class="muted">${esc(r.note)}</span>` : ''}</td>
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
      ? `<li>${label} : ${synchro[k] ? (synchro[k].err ? `<span class="err">erreur — ${esc(synchro[k].err)}</span>` : `à jour (${esc(synchro[k].quand)}, ${synchro[k].n} lignes lues)`) : 'en attente de la première synchro'}</li>`
      : `<li>${label} : <span class="muted">pas encore branché</span></li>`;
    const retour = lienF(etape);
    return page('Base de données', `
      <p class="lbl">Base de données</p><h1>Tout ce qui a été acheté</h1>
      <p class="muted">L’ancien stock, la promo des fêtes sur Carbon Living et les commandes ankhora.care, au même endroit.</p>
      ${ok ? `<p class="ok">${esc(ok)}</p>` : ''}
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
  async function synchroniser() {
    const quand = new Date().toLocaleString('fr-CA', { timeZone: L.TZ, dateStyle: 'short', timeStyle: 'short' });
    for (const [k, cl] of [['carbon', shopify.carbon], ['ankhora', shopify.ankhora]]) {
      if (!cl.configured()) continue;
      try { synchro[k] = { quand, n: await AC.synchroniser(db, cl, k, process.env.SYNCHRO_DEPUIS || '2026-11-01') }; }
      catch (e) { console.error('synchro', k, e.message); synchro[k] = { quand, err: e.message.slice(0, 160) }; }
    }
    // Ventes d'Ankhora (site et caisse) pour les indicateurs : le mois en cours et le précédent
    if (shopify.ankhora.configured()) {
      const debut = L.addDays(L.today(), -70).slice(0, 7) + '-01';
      try { synchro.ventes = { quand, n: await V.synchroniser(db, shopify.ankhora.gql, debut, L.TZ) }; }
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

  // ---------- Pages client ----------

  function formCommande(err, v = {}) {
    return page('Réserver ma journée', `
      ${err ? `<p class="err">${esc(err)}</p>` : ''}
      <form method="post" action="/reserver" class="card">
        <p class="lbl">Votre commande</p><h3>Retrouvons votre parcours</h3>
        <p class="muted">Entrez le numéro de votre commande (il commence par AK ou CL) et le courriel ou le téléphone donné lors de l’achat. Vous les trouverez dans votre courriel de confirmation.</p>
        <label for="c">Numéro de commande</label><input id="c" name="commande" placeholder="AK1001" value="${esc(v.commande)}" required autocomplete="off">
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
      const resv = db.prepare(`SELECT date, personnes FROM reservations WHERE ligne_id = ? AND statut = 'confirmee' ORDER BY date`).all(l.id);
      const faites = resv.map((r) => r.date);
      const places = resv.reduce((t, r) => t + Math.max(1, Number(r.personnes) || 1), 0);
      const faitesTxt = resv.map((r) => (r.personnes > 1 ? `${L.longDate(r.date)} · ${r.personnes} personnes` : L.longDate(r.date)));
      const parts = l.variante === 'Default Title' ? [] : l.variante.split(' / ');
      const seul = l.handle === ADDONS.soin;
      const ajoutNuit = n === 0 && nuit && !p.nuit;
      const espace = p.nuit ? parts[1] || null : ajoutNuit && nuit !== 'Le premier libre' ? nuit : null;
      return {
        i, l, p, etat: seul ? null : ETATS_CLIENT.includes(parts[0]) ? parts[0] : null, aChoisir: !seul && PARCOURS_AVEC_ETAT.includes(p.handle) && !ETATS_CLIENT.includes(parts[0]), espace, nuit: Boolean(ajoutNuit), faites, faitesTxt, reste: Math.max(0, l.quantite - places),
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
  const prixRepas = () => settings(db).prix_repas_sus || { diner: 25, souper: 30 };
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

  function pageCommande(t, cmd, msg, confirme) {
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
      ${items || `<p class="card">Cette commande ne contient pas de parcours à réserver en ligne. Appelez-nous au <a href="tel:+14503240369">${PHONE}</a>.</p>`}
      ${confirme ? `<div class="card"><p class="lbl">Avant votre visite</p><p>Vous recevrez un rappel quelques jours avant votre venue. Pour déplacer votre date, écrivez-nous à <a href="mailto:hello@ankhora.care">hello@ankhora.care</a> ou appelez-nous au <a href="tel:+14503240369">${PHONE}</a>, au moins 72 heures à l’avance.</p></div>` : ''}`,
    { hero, etape: confirme ? 4 : 1 });
  }

  // Combien de personnes pour cette date (quand l'achat compte plusieurs parcours) : 1 par défaut
  const nbPers = (x, v) => Math.min(Math.max(1, x.reste), Math.max(1, Number(v) || 1));
  function choixPersonnes(x, val) {
    if (x.reste < 2) return '';
    return `<p class="lbl" id="lbl-pers">Pour combien de personnes, à cette date ?</p><fieldset class="card cl-etats" aria-labelledby="lbl-pers">
      ${Array.from({ length: x.reste }, (_, k) => k + 1).map((n) => `<label class="cl-etat"><input type="radio" name="personnes" value="${n}" required${Number(val) === n ? ' checked' : ''}> ${n === 1 ? '1 personne' : `${n} personnes, la même journée`}</label>`).join('')}
      <p class="muted">Votre achat compte ${x.reste} parcours à réserver. Les parcours non utilisés ici pourront être réservés à une autre date.</p></fieldset>`;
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
      ${x.p.nuit || x.nuit ? `<p>Votre soin nocturne d’intégration commence le soir du jour choisi. Le départ se fait le lendemain à ${esc(settings(db).heure_depart_immersion)}.</p>` : ''}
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
        : `<label class="cl-etat" style="opacity:.45"><input type="radio" disabled> ${esc(q.nom)} · complet</label>`).join('')}</div></div>`;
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
        ${rp.inclus.includes('dejeuner') ? '<p class="muted" style="margin-top:14px">Le petit-déjeuner du lendemain est inclus.</p>' : ''}</div>` : ''}
      ${sus ? `<div class="card"><p class="lbl">Repas · en sus</p><h3>Voulez-vous manger sur place ?</h3>
        <p class="muted">Le repas n’est pas inclus dans votre forfait. Voici vos choix, en sus.</p>${sus}</div>` : ''}
      <div class="card"><p class="lbl">En option · soin de bio-optimisation</p><h3>Ajouter un soin à votre journée ?</h3>
        <p>Bien plus qu’un massage : un soin qui parle au système nerveux. Le toucher, un recalibrage énergétique, et des pierres et des huiles harmonisées à votre état, réunis dans un même moment. Le corps ne fait pas que se relâcher, il change de mode, et l’effet se prolonge bien après votre départ.</p>
        ${soins}${choixSoin('soin', 'Premier soin')}${choixSoin('soin2', 'Deuxième soin (facultatif)')}</div>
      ${peutNuit ? `<div class="card"><p class="lbl">En option · soin nocturne d’intégration</p><h3>Prolonger l’expérience jusqu’au lendemain ?</h3>
        <p>Le repos d’intégration fait partie du soin : vous restez le soir de votre visite, et le départ se fait le lendemain à ${esc(settings(db).heure_depart_immersion)}.</p>
        <div class="cl-etats" style="margin-top:10px">${radio('nuit_ajout', '', 'Non merci', !f.nuit_ajout)}${libres.map((e) => radio('nuit_ajout', e.nom, `${esc(e.nom)} · ${argent(NUITS_PRIX[e.nom])}`, f.nuit_ajout === e.nom)).join('')}</div>
        ${libres.length ? '' : '<p class="muted">Tous les espaces sont déjà réservés cette nuit-là.</p>'}</div>` : ''}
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
      <form method="post" action="/equipe/connexion" class="card"><label for="c">Courriel</label>
      <input id="c" type="email" name="courriel" autocomplete="username" placeholder="votre@courriel.com">
      <label for="p">Mot de passe</label>
      <input id="p" type="password" name="motdepasse" required autocomplete="current-password"><button class="btn">Entrer</button>
      <p class="muted">Administratrice principale : laissez le courriel vide.</p></form>`, { equipe: false });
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
    const liens = `<a href="/equipe/indicateurs">Indicateurs</a><a href="/equipe/calendrier">Calendrier</a><a href="/equipe/inventaire">Inventaire</a><a href="/equipe/nocturnes">Soins nocturnes</a>` +
      (admin ? '' : '') ;
    html = html.replace('<nav><a href="/equipe">Journée</a>', `<nav>${liens}<a href="/equipe">Journée</a>`);
    if (!admin) html = html.replace('<a href="/equipe/reglages">Réglages</a>', '');
    else html = html.replace('<a href="/equipe/reglages">Réglages</a>', '<a href="/equipe/reglages">Réglages</a><a href="/equipe/courriels">Courriels</a><a href="/equipe/acces">Accès</a><a href="/equipe/journal">Journal</a>');
    html = html.replace('<a href="/equipe/deconnexion">Quitter</a>', `<span class="moi">${esc(moi.nom.split(' ')[0])} · ${esc(AU.ROLES[moi.role].nom)}</span><a href="/equipe/deconnexion">Quitter</a>`);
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
  function toutesPlages() { return [...new Set(Object.values(settings(db).plages || {}).flat())]; }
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
      <table class="tbl"><thead><tr><th>Modèle</th><th>Objet</th><th>État</th><th>Modifié</th><th></th></tr></thead><tbody>
      ${C.liste(db).map((m) => `<tr><td><b>${esc(m.nom)}</b></td><td>${esc(m.sujet)}</td><td>${m.actif ? '<span class="pill pill--e">Activé</span>' : '<span class="pill">Brouillon</span>'}</td><td class="muted">${esc(heureLocale(m.maj_le))}${m.maj_par ? ' · ' + esc(m.maj_par) : ''}</td><td><a class="btn btn--line btn--sm" href="/equipe/courriels/modifier?cle=${m.cle}">Ouvrir</a></td></tr>`).join('')}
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
        <p class="muted"><b>Champs remplis automatiquement :</b> ${Object.entries(C.VARIABLES).map(([k, d]) => `<code>{{${k}}}</code> ${esc(d)}`).join(' · ')}</p>
        <label><input type="checkbox" name="actif" value="1" ${m.actif ? 'checked' : ''}> <b>Activé</b> : envoyer ce courriel aux clients</label>
        <p><button class="btn" name="faire" value="enregistrer">Enregistrer</button> <button class="btn btn--line" name="faire" value="apercu">Voir l’aperçu</button>
        <button class="btn btn--line" name="faire" value="essai">M’envoyer un essai</button> <button class="btn btn--line" name="faire" value="origine" onclick="return confirm('Remettre le texte d’origine ?')">Texte d’origine</button></p>
      </div><div><p class="lbl">Aperçu (exemple)</p><iframe sandbox="" srcdoc="${esc(html)}" title="Aperçu du courriel"></iframe></div></div></form>`, { equipe: true });
  }
  // ---------- Indicateurs : ventes Shopify (site et caisse) et activité du lieu ----------
  const money = (n) => new Intl.NumberFormat('fr-CA', { style: 'currency', currency: 'CAD' }).format(Number(n) || 0);
  function bornes(mois) {
    const auj = L.today();
    const m = /^\d{4}-\d{2}$/.test(mois || '') ? mois : auj.slice(0, 7);
    const du = m + '-01';
    const fin = L.addDays((Number(m.slice(5)) === 12 ? `${Number(m.slice(0, 4)) + 1}-01` : `${m.slice(0, 4)}-${String(Number(m.slice(5)) + 1).padStart(2, '0')}`) + '-01', -1);
    const enCours = m === auj.slice(0, 7);
    const au = enCours ? auj : fin;
    const pm = L.addDays(du, -1).slice(0, 7);
    const pdu = pm + '-01';
    const pfin = L.addDays(du, -1);
    const pau = enCours ? (pm + '-' + String(Math.min(Number(auj.slice(8)), Number(pfin.slice(8)))).padStart(2, '0')) : pfin;
    return { m, du, au, pm, pdu, pau, enCours };
  }
  function activite(du, au) {
    const r = db.prepare(`SELECT r.personnes, r.espace_id, p.compte_place, p.nom produit_nom FROM reservations r JOIN produits p ON p.handle = r.produit
      WHERE r.statut = 'confirmee' AND r.date >= ? AND r.date <= ?`).all(du, au);
    const soins = db.prepare(`SELECT COUNT(*) n FROM soins WHERE statut = 'confirme' AND date >= ? AND date <= ?`).get(du, au).n;
    const parProduit = {};
    for (const x of r) if (x.compte_place) parProduit[PROD_COURT(x.produit_nom)] = (parProduit[PROD_COURT(x.produit_nom)] || 0) + (x.personnes || 1);
    return { clients: r.filter((x) => x.compte_place).reduce((t, x) => t + (x.personnes || 1), 0), soins, nuits: r.filter((x) => x.espace_id).length, parProduit };
  }
  const moisNom = (m) => new Date(m + '-15T12:00:00Z').toLocaleDateString('fr-CA', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  function ecart(a, b, argentOui) {
    if (!b && !a) return '<span class="muted">—</span>';
    if (!b) return '<span class="up">nouveau</span>';
    const d = (a - b) / b * 100;
    const cls = d > 0.5 ? 'up' : d < -0.5 ? 'down' : 'muted';
    return `<span class="${cls}">${d > 0.5 ? '▲' : d < -0.5 ? '▼' : '='} ${Math.abs(Math.round(d))} %</span> <span class="muted">vs ${argentOui ? money(b) : b}</span>`;
  }
  function pageIndicateurs(moisParam) {
    const b = bornes(moisParam);
    const cur = V.resume(V.periode(db, b.du, b.au)); const prev = V.resume(V.periode(db, b.pdu, b.pau));
    const ac = activite(b.du, b.au); const ap = activite(b.pdu, b.pau);
    const kpi = (lbl, val, cmp) => `<div class="kpi"><span class="lbl">${lbl}</span><b>${val}</b><span class="kpi-e">${cmp}</span></div>`;
    const cats = [...new Set([...Object.keys(cur.cat), ...Object.keys(prev.cat)])].sort((x, y) => (cur.cat[y] || 0) - (cur.cat[x] || 0));
    const prods = Object.values(cur.produits).sort((x, y) => y.montant - x.montant).slice(0, 12);
    const types = [...new Set([...Object.keys(ac.parProduit), ...Object.keys(ap.parProduit)])].sort((x, y) => (ac.parProduit[y] || 0) - (ac.parProduit[x] || 0));
    const cmd = V.periode(db, b.du, b.au);
    const sv = synchro.ventes;
    const mPrec = L.addDays(b.du, -1).slice(0, 7); const mSuiv = L.addDays(L.addDays(b.du, 32).slice(0, 7) + '-01', 0).slice(0, 7);
    return page('Indicateurs', `${CSS_CAL}<style>.up{color:#2f7a4a;font-weight:600}.down{color:#b3412e;font-weight:600}.kpi-e{display:block;font-size:12px;margin-top:2px}
      .ind-g{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:16px;margin:16px 0}
      details.cmd{border-top:1px solid #ECE4D7;padding:8px 0}details.cmd summary{cursor:pointer;display:flex;gap:10px;flex-wrap:wrap;justify-content:space-between}
      details.cmd ul{margin:6px 0 0 16px;font-size:14px}</style>
      <p class="lbl">Indicateurs</p><h1>${esc(moisNom(b.m))}</h1>
      <div class="cal-nav"><a class="btn btn--line btn--sm" href="/equipe/indicateurs?mois=${mPrec}">← Mois précédent</a>
        <a class="btn btn--line btn--sm" href="/equipe/indicateurs">Ce mois-ci</a>
        ${b.enCours ? '' : `<a class="btn btn--line btn--sm" href="/equipe/indicateurs?mois=${mSuiv}">Mois suivant →</a>`}
        <form method="post" action="/equipe/indicateurs/maj" class="inline"><button class="btn btn--sm">Mettre à jour</button></form></div>
      <p class="muted">Du ${esc(L.longDate(b.du))} au ${esc(L.longDate(b.au))}, comparé au ${esc(L.longDate(b.pdu))} au ${esc(L.longDate(b.pau))}. Ventes avant taxes, commandes annulées exclues. Mise à jour automatique aux 15 minutes${sv ? ` (dernière : ${esc(sv.quand)}${sv.err ? ', erreur : ' + esc(sv.err) : ''})` : ''}.</p>
      <h2>Ventes Shopify (ankhora.care et caisse)</h2>
      <div class="kpis">${kpi('Ventes', money(cur.total), ecart(cur.total, prev.total, true))}${kpi('Commandes', cur.n, ecart(cur.n, prev.n))}${kpi('Panier moyen', money(cur.moyen), ecart(cur.moyen, prev.moyen, true))}${kpi('En ligne', money(cur.enLigne), ecart(cur.enLigne, prev.enLigne, true))}${kpi('À la caisse', money(cur.caisse), ecart(cur.caisse, prev.caisse, true))}</div>
      <h2>Le lieu</h2>
      <div class="kpis">${kpi('Clients en parcours', ac.clients, ecart(ac.clients, ap.clients))}${kpi('Soins de bio-optimisation', ac.soins, ecart(ac.soins, ap.soins))}${kpi('Soins nocturnes', ac.nuits, ecart(ac.nuits, ap.nuits))}</div>
      <div class="ind-g">
        <div class="card"><p class="lbl">Ventes par catégorie</p><table class="tbl"><tbody>${cats.map((c) => `<tr><td>${esc(c)}</td><td><b>${money(cur.cat[c] || 0)}</b></td><td>${ecart(cur.cat[c] || 0, prev.cat[c] || 0, true)}</td></tr>`).join('') || '<tr><td class="muted">Aucune vente.</td></tr>'}</tbody></table></div>
        <div class="card"><p class="lbl">Parcours reçus (personnes)</p><table class="tbl"><tbody>${types.map((t) => `<tr><td>${esc(t)}</td><td><b>${ac.parProduit[t] || 0}</b></td><td>${ecart(ac.parProduit[t] || 0, ap.parProduit[t] || 0)}</td></tr>`).join('') || '<tr><td class="muted">Aucun.</td></tr>'}</tbody></table></div>
        <div class="card"><p class="lbl">Les plus vendus</p><table class="tbl"><tbody>${prods.map((x) => `<tr><td>${esc(x.titre)}<br><span class="muted">${esc(x.categorie)}</span></td><td>${x.quantite}</td><td><b>${money(x.montant)}</b></td></tr>`).join('') || '<tr><td class="muted">Aucun.</td></tr>'}</tbody></table></div>
      </div>
      <h2>Les commandes (${cmd.length})</h2>
      <div class="card">${cmd.map((v) => `<details class="cmd"><summary><span><b>${esc(v.numero)}</b> · ${esc(v.client || 'Client')} <span class="pill">${v.canal === 'caisse' ? 'Caisse' + (v.lieu ? ' · ' + esc(v.lieu) : '') : 'En ligne'}</span></span><span>${esc(heureLocale(v.cree_le.replace('T', ' ').replace('Z', '')))} · <b>${money(v.sous_total)}</b>${v.rembourse ? ` <span class="down">remboursé ${money(v.rembourse)}</span>` : ''}</span></summary>
        <ul>${v.lignes.map((l) => `<li>${l.quantite} × ${esc(l.titre)}${l.variante ? ' · ' + esc(l.variante) : ''} <span class="muted">(${esc(l.categorie)})</span> · ${money(l.montant)}</li>`).join('')}</ul></details>`).join('') || '<p class="muted">Aucune commande pour cette période.</p>'}</div>
      <p class="muted">Qui a vendu à la caisse : Shopify ne donne le nom du vendeur qu’aux forfaits Advanced et Plus. Les ventes Square (jusqu’à la fin de décembre) restent dans le tableau « Indicateurs Ankhora ».</p>`, { equipe: true });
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
        ${departs.map((x) => `<div class="cal-dep">↳ Jour 2 ${esc(PROD_COURT(x.produit_nom))} · ${esc(String(x.nom).split(' ')[0])}, départ 11 h</div>`).join('')}</a>`;
    }).join('');
    const mois = (d) => new Date(d + 'T12:00:00Z').toLocaleDateString('fr-CA', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    return page('Calendrier', `${CSS_CAL}<p class="lbl">Opérations</p><h1>Calendrier</h1>
      <div class="cal-nav"><a class="btn btn--line btn--sm" href="/equipe/calendrier?du=${L.addDays(debut, -28)}">← 4 semaines</a>
      <a class="btn btn--line btn--sm" href="/equipe/calendrier">Aujourd’hui</a>
      <a class="btn btn--line btn--sm" href="/equipe/calendrier?du=${L.addDays(debut, 28)}">4 semaines →</a>
      <b>${esc(mois(jours[0]))}${mois(jours[0]) !== mois(jours[34]) ? ' – ' + esc(mois(jours[34])) : ''}</b></div>
      <p class="muted">Chaque case : clients du jour sur ${s.places_par_jour} places, parcours et états, soins nocturnes (un rond par espace, plein = pris), soins de bio-optimisation et départs du matin. Cliquez une journée pour tout le détail.</p>
      <div class="cal">${['Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam', 'Dim'].map((x) => `<div class="cal-h">${x}</div>`).join('')}${cartes}</div>`, { equipe: true });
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

  function pageJournee(date, msg, err) {
    const j = L.journee(db, date);
    const s = settings(db);
    // 6 mois de journées à faire défiler sur le côté (au moins jusqu'à la date choisie)
    const nbJours = Math.max(184, s.horizon_jours + 1, Math.round((Date.parse(date) - Date.parse(L.today())) / 864e5) + 8);
    const strip = Array.from({ length: nbJours }, (_, i) => L.addDays(L.today(), i)).map((d) => {
      const n = L.occupation(db, d);
      const bloque = L.jour(db, d).bloque;
      const ouvert = s.jours_ouverts.includes(L.weekday(d)) && !bloque;
      const mois = d.endsWith('-01') || d === L.today() ? `<span class="mois">${esc(L.longDate(d).split(' ').slice(2, 3).join(''))}</span>` : '';
      return `<a href="/equipe?date=${d}" class="${d === date ? 'cur' : ''} ${n > s.places_par_jour ? 'warn' : ''} ${d.endsWith('-01') ? 'debut' : ''}">${mois}${L.JOURS[L.weekday(d)].slice(0, 3)} ${Number(d.slice(8))}<br>${ouvert ? `${n}/${s.places_par_jour}` : bloque ? 'bloqué' : 'fermé'}${n && !ouvert ? ` · ${n}` : ''}</a>`;
    }).join('');
    const enc = j.encadrement;
    const rows = j.rows.map((r) => `<tr>
      <td><b>${esc(r.nom)}</b>${r.personnes > 1 ? ` <span class="pill">${r.personnes} pers.</span>` : ''}<br><span class="muted">${esc(r.telephone || '')} ${esc(r.courriel || '')}</span></td>
      <td>${esc(r.produit_nom)}${r.etat ? `<br><span class="muted">${esc(r.etat)}</span>` : ''}${R.deReservation(db, r.id).map((x) => `<br><span class="pill">${esc(R.MOMENTS.find((m) => m.k === x.moment).nom)} : ${esc(x.choix)}${x.quantite > 1 ? ' ×' + x.quantite : ''}</span>`).join('')}</td>
      <td>${r.plage ? `<span class="pill">${esc(r.plage)}</span>` : ''}${r.espace_nom ? `<span class="pill pill--e">${esc(r.espace_nom)}</span>` : ''}${r.compte_place ? '' : '<span class="pill">hors des places</span>'}${r.hors_capacite ? '<span class="pill pill--e">ajout manuel</span>' : ''}</td>
      <td>${esc(r.commande || '')}<br><span class="muted">${r.source === 'client' ? 'en ligne' : 'équipe'}</span>${r.note ? `<br><span class="muted">${esc(r.note)}</span>` : ''}</td>
      <td><a class="btn btn--line btn--sm" href="/equipe/modifier?id=${r.id}">Modifier</a> ${r.courriel ? `<form style="display:inline" method="post" action="/equipe/confirmation"><input type="hidden" name="id" value="${r.id}"><input type="hidden" name="date" value="${date}"><button class="btn btn--line btn--sm" title="${r.confirmation_le ? 'Déjà envoyée le ' + esc(heureLocale(r.confirmation_le)) : 'Pas encore envoyée'}">${r.confirmation_le ? 'Renvoyer la confirmation' : 'Envoyer la confirmation'}</button></form> ` : ''}<form style="display:inline" method="post" action="/equipe/annuler" onsubmit="return confirm('Annuler cette réservation ?')"><input type="hidden" name="id" value="${r.id}"><input type="hidden" name="date" value="${date}"><button class="btn btn--line btn--sm">Annuler</button></form></td></tr>`).join('');
    const produits = db.prepare('SELECT * FROM produits ORDER BY rowid').all();
    const esp = L.espaces(db);
    return page('Journée', `
      <p class="lbl">Tableau de gestion</p><h1>${esc(L.longDate(date))}</h1>
      ${msg ? `<p class="ok">${esc(msg)}</p>` : ''}${err ? `<p class="err">${esc(err)}</p>` : ''}
      <div class="strip" id="strip">${strip}</div>
      <script>(function(){var s=document.getElementById('strip'),c=s&&s.querySelector('.cur');if(c)s.scrollLeft=c.offsetLeft-s.offsetLeft-40;})();</script>
      <form method="post" action="/equipe/jour" class="card" style="display:flex;gap:12px;align-items:flex-end;flex-wrap:wrap">
        <input type="hidden" name="date" value="${date}">
        <div style="flex:1;min-width:220px"><label style="margin-top:0">Note du jour</label><input name="note" value="${esc(j.jour.note || '')}" placeholder="Ex. : formation, marché de Noël 15h"></div>
        <label style="margin:0 0 12px;font-weight:400"><input type="checkbox" name="bloque" value="1" ${j.jour.bloque ? 'checked' : ''}>Bloquer cette journée (aucune réservation en ligne)</label>
        <button class="btn btn--line" style="margin:0">Enregistrer</button>
      </form>
      ${j.jour.bloque ? '<p class="err">Journée bloquée : les clients ne peuvent pas la choisir en ligne.</p>' : ''}
      <div class="stats">
        <div class="stat"><span class="lbl">Personnes</span><b>${j.n} / ${j.places}</b></div>
        <div class="stat"><span class="lbl">Encadrement</span><b>${enc.accueil} + ${enc.plancher}</b><span class="muted">accueil + plancher</span></div>
        <div class="stat"><span class="lbl">Espaces de nuit</span><b>${j.rows.filter((r) => r.espace_nom).length} / ${esp.length}</b></div>
        <div class="stat"><span class="lbl">Départs à ${esc(s.heure_depart_immersion)}</span><b>${j.departs.length}</b><span class="muted">${j.departs.map((d) => esc(d.nom)).join(', ')}</span></div>
      </div>
      ${j.n > j.places ? `<p class="err">Plus de ${j.places} personnes : prévoir ${enc.accueil} à l’accueil et ${enc.plancher} au plancher${enc.depasse ? ' (au-delà de la grille)' : ''}.</p>` : ''}
      ${blocSoins(date)}
      ${blocRepas(date)}
      ${j.rows.length ? `<table><tr><th>Client</th><th>Parcours</th><th>Espace</th><th>Commande</th><th></th></tr>${rows}</table>` : '<p class="card">Aucune réservation ce jour-là.</p>'}
      <h2 style="margin-top:36px">Ajouter une réservation</h2>
      <form method="post" action="/equipe/reserver" class="card">
        <div class="row2">
          <div><label>Date</label><input type="date" name="date" value="${date}" required></div>
          <div><label>Parcours</label><select name="produit">${produits.map((p) => `<option value="${esc(p.handle)}">${esc(p.nom)}</option>`).join('')}</select></div>
          <div><label>Nom</label><input name="nom" required></div>
          <div><label>Téléphone</label><input name="telephone"></div>
          <div><label>Courriel</label><input name="courriel" type="email"></div>
          <div><label>Nombre de personnes</label><input name="personnes" type="number" min="1" max="20" value="1"></div>
          <div><label>État</label><select name="etat"><option value=""></option>${['Clarté mentale', 'Recharge & Vitalité', 'Calme & Régulation', 'Ancrage & Équilibre', 'Optimisation & Performance'].map((e) => `<option>${esc(e)}</option>`).join('')}</select></div>${selPlage('')}
          <div><label>Espace de nuit (Immersion, VIP)</label><select name="espace"><option value="">Le premier libre</option>${esp.map((e) => `<option>${esc(e.nom)}</option>`).join('')}</select></div>
          <div><label>Numéro de commande</label><input name="commande" placeholder="AK1001"></div>
          <div><label>Note</label><input name="note"></div>
        </div>
        ${champsRepas()}
        <label><input type="checkbox" name="hors" value="1">Réserver même si la journée est complète ou fermée</label>
        <label><input type="checkbox" name="envoyer" value="1" checked>Envoyer la confirmation au client par courriel</label>
        <button class="btn">Ajouter</button>
      </form>`, { equipe: true });
  }

  // ---------- Soins ----------
  function blocSoins(date) {
    const soins = S.duJour(db, date);
    const dispo = S.dispo(db, date);
    const th = S.therapeutes(db);
    const clients = [...new Set(L.journee(db, date).rows.map((r) => r.nom))];
    return `<div class="card"><p class="lbl">Soins du jour · <a href="/equipe/soins?du=${date}">gérer</a></p>
      ${soins.map((so) => `<span class="pill ${so.therapeute ? '' : 'pill--e'}">${esc(so.heure || '')} ${esc(so.type)} ${so.duree} min · ${esc(so.client)} · ${esc(so.therapeute || 'à assigner')}</span>`).join(' ') || '<span class="muted">Aucun soin.</span>'}
      ${dispo.length ? `<p class="muted" style="margin-top:8px">Thérapeutes : ${dispo.map((t) => `${esc(t.nom)} (${t.moment}) ${t.assignes}/${t.max_par_jour}`).join(' · ')}</p>` : ''}
      <details style="margin-top:12px" id="ajout-soin"><summary class="btn btn--sm" style="display:inline-block;cursor:pointer">+ Ajouter un soin vendu sur place</summary>
      <form method="post" action="/equipe/soins/ajouter" style="margin-top:10px"><input type="hidden" name="date" value="${date}"><input type="hidden" name="retour" value="journee">
        <div class="row2">
          <div><label>Soin</label><select name="type">${S.TYPES.map((t) => `<option>${esc(t)}</option>`).join('')}</select></div>
          <div><label>Durée</label><select name="duree">${S.DUREES.map((d) => `<option value="${d}">${d} min</option>`).join('')}</select></div>
          <div><label>Client</label><input name="client" list="clients-${date}" required placeholder="Nom du client"><datalist id="clients-${date}">${clients.map((c) => `<option value="${esc(c)}">`).join('')}</datalist></div>
          <div><label>Thérapeute qui l'a fait</label><select name="therapeute"><option value="">À assigner</option>${th.map((t) => `<option value="${t.id}">${esc(t.nom)}</option>`).join('')}</select></div>
          <div><label>Numéro de commande (facultatif)</label><input name="commande" placeholder="#AK1003"></div>
          <div><label>Heure (facultatif)</label><input name="heure" placeholder="13h00"></div>
        </div>
        <button class="btn">Ajouter ce soin</button> <span class="muted">Un soin par envoi : pour 2 soins, ajoutez-les l'un après l'autre.</span>
      </form></details></div>`;
  }

  function pageSoins(du, jours, msg) {
    const th = S.therapeutes(db);
    const blocs = [];
    for (let i = 0; i < jours; i++) {
      const d = L.addDays(du, i);
      const soins = S.duJour(db, d);
      const dispo = S.dispo(db, d);
      if (!soins.length && !dispo.length) continue;
      const cap = dispo.reduce((a, t) => a + t.max_par_jour, 0);
      const rows = soins.map((so) => `<tr><td>${esc(so.heure || '')}</td><td><b>${esc(so.type)}</b> ${so.duree} min</td><td>${esc(so.client)}${so.commande ? `<br><span class="muted">${esc(so.commande)}</span>` : ''}${so.note ? `<br><span class="muted">${esc(so.note)}</span>` : ''}</td>
        <td><form method="post" action="/equipe/soins/assigner" style="display:flex;gap:6px"><input type="hidden" name="id" value="${so.id}"><input type="hidden" name="du" value="${du}">
          <select name="therapeute" onchange="this.form.submit()"><option value="">À assigner</option>${th.map((t) => `<option value="${t.id}" ${t.id === so.therapeute_id ? 'selected' : ''}>${esc(t.nom)}</option>`).join('')}</select></form></td>
        <td><form method="post" action="/equipe/soins/annuler" onsubmit="return confirm('Annuler ce soin ?')"><input type="hidden" name="id" value="${so.id}"><input type="hidden" name="du" value="${du}"><button class="btn btn--line btn--sm">Annuler</button></form></td></tr>`).join('');
      blocs.push(`<div class="card"><h3>${esc(L.longDate(d))}</h3>
        <p class="muted">${soins.length} soin${soins.length > 1 ? 's' : ''}${cap ? ` sur ${cap} possibles` : ''} · ${dispo.length ? dispo.map((t) => `${esc(t.nom)} (${t.moment}) ${t.assignes}/${t.max_par_jour}`).join(' · ') : 'aucune thérapeute à l’horaire'}</p>
        ${soins.length > cap && cap ? '<p class="err">Plus de soins que de places chez les thérapeutes.</p>' : ''}
        ${rows ? `<table><tr><th>Heure</th><th>Soin</th><th>Client</th><th>Thérapeute</th><th></th></tr>${rows}</table>` : ''}</div>`);
    }
    return page('Soins', `<p class="lbl">Soins de bio-optimisation</p><h1>Soins</h1>${msg ? `<p class="ok">${esc(msg)}</p>` : ''}
      <form method="get" action="/equipe/soins" class="card" style="display:flex;gap:12px;align-items:flex-end;flex-wrap:wrap">
        <div><label style="margin-top:0">À partir du</label><input type="date" name="du" value="${du}"></div>
        <div><label style="margin-top:0">Période</label><select name="jours">${[[7, '1 semaine'], [14, '2 semaines'], [31, '1 mois'], [62, '2 mois'], [92, '3 mois']].map(([n, t]) => `<option value="${n}" ${n === jours ? 'selected' : ''}>${t}</option>`).join('')}</select></div>
        <button class="btn btn--line" style="margin:0">Afficher</button></form>
      ${th.length ? '' : '<p class="err">Aucune thérapeute. Ajoutez-les dans Réglages → Thérapeutes, avec leurs jours et leur maximum de soins par jour.</p>'}
      ${blocs.join('') || '<p class="card">Aucun soin sur cette période.</p>'}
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
        <button class="btn">Ajouter</button></form>`, { equipe: true });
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
    return `<h3 style="margin-top:22px">Repas</h3><p class="muted">Le petit-déjeuner est servi le lendemain matin.</p><div class="row2">${R.MOMENTS.map((m) => {
      const mine = items.filter((i) => i.moment === m.k);
      return [0, 1].map((n) => {
        const it = mine[n] || {};
        const choix = [R.A_CHOISIR, ...(menu[m.k] || [])];
        if (it.choix && !choix.includes(it.choix)) choix.push(it.choix);
        return `<div><label>${m.nom}${n ? ' (autre choix)' : ''}</label><div style="display:flex;gap:8px">
          <select name="repas_${m.k}_${n}"><option value="">Aucun</option>${choix.map((c) => `<option ${c === it.choix ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select>
          <input name="repas_${m.k}_${n}_q" type="number" min="1" max="20" value="${it.quantite || 1}" style="width:80px" aria-label="Quantité"></div></div>`;
      }).join('');
    }).join('')}</div>`;
  }

  const ETATS = ['Clarté mentale', 'Recharge & Vitalité', 'Calme & Régulation', 'Ancrage & Équilibre', 'Optimisation & Performance'];
  function pageModifier(r, err) {
    const produits = db.prepare('SELECT * FROM produits ORDER BY rowid').all();
    const esp = L.espaces(db);
    const cur = r.espace_id && db.prepare('SELECT nom FROM espaces WHERE id = ?').get(r.espace_id);
    const opt = (v, sel) => `<option ${v === sel ? 'selected' : ''}>${esc(v)}</option>`;
    return page('Modifier', `<p class="lbl">Modifier la réservation</p><h1>${esc(r.nom)}</h1>${err ? `<p class="err">${esc(err)}</p>` : ''}
      <form method="post" action="/equipe/modifier" class="card"><input type="hidden" name="id" value="${r.id}">
      <div class="row2">
        <div><label>Date</label><input type="date" name="date" value="${r.date}" required></div>
        <div><label>Parcours</label><select name="produit">${produits.map((p) => `<option value="${esc(p.handle)}" ${p.handle === r.produit ? 'selected' : ''}>${esc(p.nom)}</option>`).join('')}</select></div>
        <div><label>Nom</label><input name="nom" value="${esc(r.nom)}" required></div>
        <div><label>Téléphone</label><input name="telephone" value="${esc(r.telephone || '')}"></div>
        <div><label>Courriel</label><input name="courriel" type="email" value="${esc(r.courriel || '')}"></div>
        <div><label>Nombre de personnes</label><input name="personnes" type="number" min="1" max="20" value="${r.personnes}"></div>
        <div><label>État</label><select name="etat"><option value=""></option>${ETATS.map((e) => opt(e, r.etat)).join('')}</select></div>${selPlage(r.plage)}
        <div><label>Soin nocturne</label><select name="espace"><option value="">${cur ? 'Garder : ' + esc(cur.nom) : (L.produit(db, r.produit) || {}).nuit ? 'Le premier libre' : 'Aucun soin nocturne'}</option>${esp.map((e) => `<option>${esc(e.nom)}</option>`).join('')}${cur && !(L.produit(db, r.produit) || {}).nuit ? '<option value="__aucun">Retirer le soin nocturne</option>' : ''}</select></div>
        <div><label>Numéro de commande</label><input name="commande" value="${esc(r.commande || '')}"></div>
      </div>
      <label>Note</label><textarea name="note" rows="4">${esc(r.note || '')}</textarea>
      ${champsRepas(R.deReservation(db, r.id))}
      <label><input type="checkbox" name="hors" value="1" ${r.hors_capacite ? 'checked' : ''}>Accepter même si la journée est complète ou fermée</label>
      <button class="btn">Enregistrer</button> <a class="btn btn--line" href="/equipe?date=${r.date}">Retour</a></form>`, { equipe: true });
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
    }
    if (R.MOMENTS.some((m) => f['menu_' + m.k] !== undefined))
      setSetting(db, 'menu', Object.fromEntries(R.MOMENTS.map((m) => [m.k, String(f['menu_' + m.k] || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean)])));
    setSetting(db, 'jours_ouverts', [0, 1, 2, 3, 4, 5, 6].filter((i) => f['jour' + i]));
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

  // ---------- Routeur ----------

  handler.synchroniser = synchroniser;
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
                lineItems(first:100){ nodes{ title variantTitle quantity vendor product{ productType } originalTotalSet{ shopMoney{ amount } } totalDiscountSet{ shopMoney{ amount } } } } } } }`,
              { q: `source_name:pos created_at:>=${du}T00:00:00-05:00 created_at:<=${au}T23:59:59-05:00`, a: after });
              for (const o of dta.orders.nodes) {
                const [d, h] = tz(o.createdAt);
                const rembourse = o.refunds.length ? `remboursée ${o.refunds.map((r) => tz(r.createdAt)[0] + ' ' + r.totalRefundedSet.shopMoney.amount).join(' ; ')}` : '';
                const statut = o.cancelledAt ? 'annulée' : rembourse || 'payée';
                const lieu = (o.retailLocation || {}).name || '';
                for (const l of o.lineItems.nodes) out.push([d, h, o.name, l.title, l.variantTitle || '', l.vendor || '', (l.product || {}).productType || '', l.quantity, l.originalTotalSet.shopMoney.amount, l.totalDiscountSet.shopMoney.amount, statut, lieu]);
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
        if (!cmd) return send(res, 404, formCommande('Nous ne trouvons pas cette commande avec ce courriel ou ce téléphone. Vérifiez le numéro (il commence par AK ou CL) et le courriel ou le téléphone donné lors de l’achat.', f));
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
        if (x.reste > 1 && !f.personnes) return send(res, 400, pageDate(f.t, x, 'Indiquez pour combien de personnes vous réservez cette date.', ETATS_CLIENT.includes(f.etat) ? f.etat : null));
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
        if (pl.length) {
          const q = pl.find((y) => y.nom === f.plage);
          if (!q) return send(res, 400, pageRepasClient(f.t, x, f.date, x.p.handle === 'ankhora-exploration' ? 'Choisissez votre bloc : le matin ou l’après-midi.' : 'Choisissez votre heure d’arrivée.', etat, f));
          if (q.reste < np) return send(res, 409, pageRepasClient(f.t, x, f.date, `${q.nom} est complet. Choisissez une autre heure.`, etat, f));
        }
        const ex = extrasDepuis(x, f, f.date);
        if (!ex) return send(res, 400, pageRepasClient(f.t, x, f.date, 'Un de vos choix n’est pas valable. Vérifiez vos options.', etat, f));
        if (cmd.demo) return send(res, 200, pageCommande(f.t, cmd, `Aperçu : la réservation serait confirmée pour le <b>${esc(L.longDate(f.date))}</b>. Rien n’a été enregistré.`, true));
        const note = ex.lignes.length ? `À régler sur place : ${ex.lignes.join(' · ')} (total ${argent(ex.total)} avant taxes)` : null;
        const r = L.reserver(db, {
          date: f.date, produit: x.p.handle, etat, espaceNom: x.espace || ex.nuit || undefined, nuit: x.nuit || Boolean(ex.nuit), nom: cmd.nom, courriel: cmd.email,
          telephone: cmd.telephone, commande: cmd.name, ligne_id: x.l.id, quantite: x.l.quantite, personnes: np, source: 'client', note, plage: f.plage || null,
        });
        if (!r.ok) return send(res, 409, ex.nuit ? pageRepasClient(f.t, x, f.date, r.raison, etat, { ...f, nuit_ajout: '' }) : pageDate(f.t, x, r.raison, etat, np));
        const items = choix.flatMap((m) => Array.from({ length: np }, (_, k) => ({ moment: m, choix: f[`repas_${m}_${k}`] }))).concat(ex.repas);
        if (rp.inclus.includes('dejeuner') || ex.nuit) items.push({ moment: 'dejeuner', choix: (menu.dejeuner || ['Petit-déjeuner'])[0], quantite: np });
        R.remplacer(db, r.id, items);
        for (const so of x.soins) S.ajouter(db, { reservation_id: r.id, date: f.date, type: so.type, duree: so.duree, client: cmd.nom, commande: cmd.name, ligne_id: x.l.id });
        for (const so of ex.soins) S.ajouter(db, { reservation_id: r.id, date: f.date, type: so.type, duree: so.duree, client: cmd.nom, commande: cmd.name, ligne_id: x.l.id, note: `Ajouté en ligne · à régler sur place (${argent(so.prix)})` });
        A.nouvelleReservation(db, r.id);
        A.confirmationClient(db, r.id).catch(() => {});
        return send(res, 200, pageCommande(f.t, cmd, `C’est réservé pour le <b>${esc(L.longDate(f.date))}</b>${np > 1 ? `, pour <b>${np} personnes</b>` : ''}.${ex.lignes.length ? `<br>Vos ajouts, à régler sur place : ${ex.lignes.map(esc).join(' · ')} (total ${argent(ex.total)} avant taxes).` : ''}`, true));
      }

      // Équipe
      if (p === '/equipe/connexion' && req.method === 'POST') {
        const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0];
        const essais = (tries.get('cx' + ip) || []).filter((t) => t > Date.now() - 15 * 60e3);
        if (essais.length >= 10) return send(res, 429, pageConnexion('Trop d’essais. Réessayez dans 15 minutes.'));
        const f = await body(req);
        const courriel = String(f.courriel || '').trim();
        if (!courriel) {
          const a = Buffer.from(String(f.motdepasse || '')); const b = Buffer.from(STAFF_PASSWORD);
          if (!STAFF_PASSWORD || a.length !== b.length || !crypto.timingSafeEqual(a, b)) { tries.set('cx' + ip, [...essais, Date.now()]); return send(res, 401, pageConnexion('Courriel ou mot de passe incorrect.')); }
          AU.noter(db, { nom: 'Valérie (administratrice)', role: 'admin' }, 'Connexion');
          return redirect(res, '/equipe', cookieSession(0));
        }
        const u = AU.connecter(db, courriel, f.motdepasse || '');
        if (!u) { tries.set('cx' + ip, [...essais, Date.now()]); return send(res, 401, pageConnexion('Courriel ou mot de passe incorrect.')); }
        AU.noter(db, u, 'Connexion');
        return redirect(res, '/equipe', cookieSession(u.id));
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
        if (p === '/equipe/indicateurs') return send(res, 200, pageIndicateurs(url.searchParams.get('mois')));
        if (p === '/equipe/indicateurs/maj' && req.method === 'POST') { await synchroniser(); return redirect(res, '/equipe/indicateurs'); }
        if (p === '/equipe/calendrier') return send(res, 200, pageCalendrier(url.searchParams.get('du')));
        if (p === '/equipe/nocturnes') return send(res, 200, pageNocturnes(url.searchParams.get('du')));
        if (p === '/equipe') {
          const d = url.searchParams.get('date');
          return send(res, 200, pageJournee(/^\d{4}-\d{2}-\d{2}$/.test(d || '') ? d : L.today(), url.searchParams.get('ok')));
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
            <td>${esc(r.commande || '')}<br><span class="muted">${r.source === 'client' ? 'en ligne' : 'équipe'}</span></td>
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
          if (!/^\d{4}-\d{2}-\d{2}$/.test(f.date || '') || !(f.nom || '').trim()) return send(res, 400, pageJournee(L.today(), null, 'Date et nom obligatoires.'));
          const r = L.reserver(db, {
            date: f.date, produit: f.produit, etat: f.etat, espaceNom: f.espace || null, nom: f.nom.trim(), courriel: f.courriel,
            telephone: f.telephone, commande: (f.commande || '').trim().toUpperCase() || null, personnes: Math.max(1, Math.min(20, Number(f.personnes) || 1)),
            note: f.note, source: 'equipe', horsCapacite: Boolean(f.hors), plage: f.plage || null,
          });
          if (!r.ok) return send(res, 409, pageJournee(f.date, null, r.raison + ' Cochez « Réserver même si… » pour passer outre.'));
          R.remplacer(db, r.id, R.depuisFormulaire(f));
          AC.lier(db);
          let msgC = '';
          if (f.envoyer) { const c = await A.confirmationClient(db, r.id); msgC = c.ok ? ' Confirmation envoyée au client.' : ' Confirmation non envoyée : ' + c.raison; }
          return redirect(res, `/equipe?date=${f.date}&ok=${encodeURIComponent('Réservation ajoutée.' + msgC)}`);
        }
        if (p === '/equipe/modifier' && req.method === 'GET') {
          const r = db.prepare(`SELECT * FROM reservations WHERE id = ? AND statut = 'confirmee'`).get(Number(url.searchParams.get('id')));
          return r ? send(res, 200, pageModifier(r)) : redirect(res, '/equipe');
        }
        if (p === '/equipe/modifier' && req.method === 'POST') {
          const f = await body(req);
          const id = Number(f.id);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(f.date || '') || !(f.nom || '').trim()) return redirect(res, '/equipe/modifier?id=' + id);
          const v = L.modifier(db, id, {
            date: f.date, produit: f.produit, etat: f.etat, espaceNom: f.espace || null, nom: f.nom.trim(), courriel: f.courriel,
            telephone: f.telephone, commande: (f.commande || '').trim().toUpperCase(), personnes: f.personnes, note: f.note, plage: f.plage || null,
          }, Boolean(f.hors));
          if (!v.ok) {
            const r = db.prepare('SELECT * FROM reservations WHERE id = ?').get(id);
            return send(res, 409, pageModifier(r || { id, nom: f.nom, date: f.date }, v.raison));
          }
          R.remplacer(db, id, R.depuisFormulaire(f));
          S.suivreReservation(db, id);
          AC.lier(db);
          return redirect(res, `/equipe?date=${f.date}&ok=${encodeURIComponent('Réservation modifiée.')}`);
        }
        if (p === '/equipe/annuler' && req.method === 'POST') {
          const f = await body(req);
          db.prepare(`UPDATE reservations SET statut = 'annulee' WHERE id = ?`).run(Number(f.id));
          db.prepare(`UPDATE soins SET statut = 'annule' WHERE reservation_id = ?`).run(Number(f.id));
          S.suivreReservation(db, Number(f.id));
          return redirect(res, `/equipe?date=${encodeURIComponent(f.date || L.today())}&ok=${encodeURIComponent('Réservation annulée.')}`);
        }
        if (p === '/equipe/nouveautes') {
          // Réservations faites en ligne depuis la dernière vue (pour l’avis dans le tableau)
          const depuis = Number(url.searchParams.get('depuis')) || 0;
          const max = db.prepare(`SELECT COALESCE(MAX(id), 0) m FROM reservations WHERE source = 'client'`).get().m;
          const rows = depuis ? db.prepare(`SELECT id FROM reservations WHERE source = 'client' AND statut = 'confirmee' AND id > ? ORDER BY id DESC LIMIT 5`).all(depuis) : [];
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          return res.end(JSON.stringify({ max, nouvelles: rows.map((x) => A.details(db, x.id)) }));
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
          return send(res, 200, pageSoins(du, jours, url.searchParams.get('ok')));
        }
        if (p === '/equipe/soins/ajouter' && req.method === 'POST') {
          const f = await body(req);
          if (/^\d{4}-\d{2}-\d{2}$/.test(f.date || '') && (f.client || '').trim() && S.TYPES.includes(f.type))
            S.ajouter(db, { date: f.date, heure: (f.heure || '').slice(0, 10), type: f.type, duree: f.duree, client: f.client.trim(), therapeute_id: Number(f.therapeute) || null, commande: (f.commande || '').toUpperCase(), note: f.note });
          if (f.retour === 'journee') return redirect(res, `/equipe?date=${encodeURIComponent(f.date || '')}&ok=${encodeURIComponent('Soin ajouté. Pour un autre soin, cliquez de nouveau sur « + Ajouter un soin vendu sur place ».')}#ajout-soin`);
          return redirect(res, `/equipe/soins?du=${encodeURIComponent(f.date || f.du || '')}&ok=${encodeURIComponent('Soin ajouté.')}`);
        }
        if (p === '/equipe/soins/assigner' && req.method === 'POST') {
          const f = await body(req); S.assigner(db, Number(f.id), Number(f.therapeute) || null);
          return redirect(res, `/equipe/soins?du=${encodeURIComponent(f.du || '')}&ok=${encodeURIComponent('Thérapeute assignée.')}`);
        }
        if (p === '/equipe/soins/annuler' && req.method === 'POST') {
          const f = await body(req); S.annuler(db, Number(f.id));
          return redirect(res, `/equipe/soins?du=${encodeURIComponent(f.du || '')}&ok=${encodeURIComponent('Soin annulé.')}`);
        }
        if (p === '/equipe/cuisine') {
          const ok = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
          const du = ok(url.searchParams.get('du')) ? url.searchParams.get('du') : L.today();
          let au = ok(url.searchParams.get('au')) ? url.searchParams.get('au') : L.addDays(du, 13);
          if (au < du) au = du;
          return send(res, 200, pageCuisine(du, au));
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
      return send(res, 404, page('Introuvable', '<h1>Page introuvable</h1><p><a href="/reserver">Réserver ma journée</a></p>'));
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
