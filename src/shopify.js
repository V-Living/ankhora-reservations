// Lecture des commandes Shopify (API Admin GraphQL).
'use strict';

const API_VERSION = '2025-10';

// Deux façons de se connecter :
// 1. App du Dev Dashboard (recommandé) : SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET (jeton renouvelé toutes les 24 h)
// 2. Ancien jeton fixe : SHOPIFY_ADMIN_TOKEN
/** Connexion à une boutique. Préfixe SHOPIFY (Ankhora) ou CL_SHOPIFY (Carbon Living). */
function client(prefix) {
  const v = (k) => (process.env[`${prefix}_${k}`] || '').trim();
  const configured = () => Boolean(v('SHOP') && (v('ADMIN_TOKEN') || (v('CLIENT_ID') && v('CLIENT_SECRET'))));
  let cache = { token: null, exp: 0 };
  async function token() {
    if (!(v('CLIENT_ID') && v('CLIENT_SECRET'))) return v('ADMIN_TOKEN');
    if (cache.token && cache.exp > Date.now() + 60e3) return cache.token;
    const res = await fetch(`https://${v('SHOP')}/admin/oauth/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: v('CLIENT_ID'), client_secret: v('CLIENT_SECRET') }),
    });
    if (!res.ok) throw new Error(`Jeton Shopify refusé (${res.status}) : ${(await res.text()).slice(0, 200)}`);
    const j = await res.json();
    cache = { token: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
    return cache.token;
  }
  async function gql(query, variables) {
    const res = await fetch(`https://${v('SHOP')}/admin/api/${API_VERSION}/graphql.json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': await token() },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) throw new Error(`Shopify ${res.status}`);
    const j = await res.json();
    // V7.2 (21 déc. 2026) : un champ refusé (ex. courriel ou adresse sans l'accès « données clients protégées »)
    // ne bloque plus toute la synchro. Shopify rend alors les commandes avec ce champ vide : on les garde
    // et on note l'avertissement. Seule une réponse sans les commandes elles-mêmes reste une erreur.
    if (j.errors) {
      const msg = (Array.isArray(j.errors) ? j.errors.map((e) => e.message || '').join(' · ') : JSON.stringify(j.errors)).slice(0, 300);
      const vide = !j.data || Object.values(j.data).some((x) => x == null);
      if (vide) throw new Error(msg);
      etat.avertissement = msg;
    }
    return j.data;
  }
  const etat = { avertissement: null };
  return { configured, gql, prefix, etat };
}

const ankhora = client('SHOPIFY');

// L'app « Ankhora Réservations » n'a que la permission « lire les commandes » (pas read_products ni read_customers).
// On ne demande donc jamais les champs product ni customer : le handle du produit se déduit du titre de la ligne.
// (17 déc. 2026 : le champ product.handle faisait échouer toute la synchro ankhora.care avec « Access denied … read_products ».)
const plat = (x) => String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[’']/g, "'").replace(/\s+/g, ' ').trim();
const TITRES = {
  'parcours decouverte': 'ankhora-decouverte', 'parcours exploration': 'ankhora-exploration', 'parcours signature': 'ankhora-signature',
  'parcours immersion': 'ankhora-immersion', 'vip ankhora · une journee et demie': 'parcours-alta-vip',
  'ankhora momentum · carte partageable': 'ankhora-momentum', "ankhora living · l'abonnement annuel": 'ankhora-living',
  'ankhora elevation · 24 explorations par annee': 'ankhora-elevation',
  'ankhora living · offre sur place': 'ankhora-living-sur-place', "soin nocturne d'integration · ajout a un parcours": 'ankhora-nuit',
  'soin de bio-optimisation': 'ankhora-soin', 'coffret decouverte · offrir un etat': 'ankhora-coffret-decouverte',
  'coffret exploration · offrir un etat': 'ankhora-coffret-exploration', 'coffret signature · offrir un etat': 'ankhora-coffret-signature',
};
// V8.6 (Boxing Day, 26 au 31 déc. 2026) : les promos se réservent comme des journées Signature (journée complète, 4 sessions, dîner, état choisi).
// fois : journées par achat ; nuit : un soin nocturne offert après chaque journée (jamais le petit-déjeuner, 17 $ en option) ;
// echeance : date limite pour vivre la journée, selon la page du produit ; « 2 personnes » compte 2 places.
const PROMOS = [
  { re: /4 saisons/, nom: 'Tes 4 saisons', handle: 'ankhora-signature', fois: 4, nuit: true, echeance: '2027-12-31' },
  { re: /cocooning/, nom: 'Journée Cocooning & biohacking', handle: 'ankhora-signature', fois: 1, nuit: false, echeance: '2027-03-31' },
];
/**
 * V8.7 : prix réguliers (avant taxes) lus sur la page publique du produit d'ankhora.care, une liste de { titre, prix } par variante.
 * Aucune clé ni permission de l'app (elle lit seulement les commandes). null si la page ne répond pas : l'équipe écrit alors le prix.
 * En test, jamais de vrai appel : prixPublics.test(handle) donne la réponse.
 */
async function prixPublics(handle) {
  if (process.env.NODE_ENV === 'test') return prixPublics.test ? prixPublics.test(handle) : null;
  try {
    const r = await fetch(`https://ankhora.care/products/${encodeURIComponent(handle)}.json`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    const j = await r.json();
    const v = ((j && j.product && j.product.variants) || []).map((x) => ({ id: x.id, titre: x.title === 'Default Title' ? '' : String(x.title || ''), prix: Number(x.price) })).filter((x) => x.prix > 0);
    return v.length ? v : null;
  } catch { return null; }
}
prixPublics.test = null;

/**
 * V9.0 (Val, 26 déc. 2026) : offre fidélité de 24 heures. Un code de rabais Shopify à usage unique : 15 % sur une seule variante,
 * en un paiement seulement (jamais sur un plan en versements), sans cumul, qui commence maintenant et finit à l'heure dite.
 * Shopify refuse lui-même le code après sa fin. Demande la permission write_discounts à l'app « Ankhora Réservations ».
 */
async function creerCodeFidelite({ variantId, code, titre, debut, fin, pourcentage = 0.15 }) {
  if (process.env.NODE_ENV === 'test') return creerCodeFidelite.test ? creerCodeFidelite.test({ variantId, code, titre, debut, fin, pourcentage }) : null;
  const d = await gql(`mutation($d: DiscountCodeBasicInput!){ discountCodeBasicCreate(basicCodeDiscount: $d){ codeDiscountNode{ id } userErrors{ field message } } }`, { d: {
    title: titre, code, startsAt: debut, endsAt: fin, usageLimit: 1, appliesOncePerCustomer: true, context: { all: 'ALL' },
    customerGets: { value: { percentage: pourcentage }, items: { products: { productVariantsToAdd: [`gid://shopify/ProductVariant/${variantId}`] } }, appliesOnOneTimePurchase: true, appliesOnSubscription: false },
    combinesWith: { orderDiscounts: false, productDiscounts: false, shippingDiscounts: false },
  } });
  const r = d.discountCodeBasicCreate;
  if (!r || (r.userErrors && r.userErrors.length)) throw new Error((r && r.userErrors.map((e) => e.message).join(' · ')) || 'Shopify a refusé le code.');
  return r.codeDiscountNode.id;
}
creerCodeFidelite.test = null;
async function retirerCodeFidelite(id) {
  if (process.env.NODE_ENV === 'test') return creerCodeFidelite.retrait ? creerCodeFidelite.retrait(id) : true;
  const d = await gql('mutation($id: ID!){ discountCodeDelete(id: $id){ deletedCodeDiscountId userErrors{ message } } }', { id });
  const r = d.discountCodeDelete;
  if (!r || (r.userErrors && r.userErrors.length)) throw new Error((r && r.userErrors.map((e) => e.message).join(' · ')) || 'Shopify a refusé.');
  return true;
}

/** La promo d'une ligne de commande, avec le nombre de personnes de sa variante (« 2 personnes ») ; null si ce n'est pas une promo */
function promoDuTitre(titre, variante) {
  const t = plat(titre);
  const p = PROMOS.find((x) => x.re.test(t));
  if (!p) return null;
  const m = plat(`${variante || ''} ${titre}`).match(/(\d+)\s*personnes?/);
  const personnes = m ? Math.max(1, Number(m[1])) : 1;
  return { ...p, personnes, parAchat: p.fois * personnes };
}
function handleDuTitre(titre) {
  const t = plat(titre);
  if (!t) return null;
  if (TITRES[t]) return TITRES[t];
  const promo = promoDuTitre(titre);
  if (promo) return promo.handle;
  if (/coffret|carte.cadeau|gift card/.test(t)) return null;
  if (/nocturne/.test(t)) return 'ankhora-nuit';
  if (/bio-optimisation/.test(t)) return 'ankhora-soin';
  if (/elevation/.test(t)) return 'ankhora-elevation'; // V8.9 : son titre dit « Explorations », ce n'est pas une Exploration
  for (const [re, h] of [[/immersion/, 'ankhora-immersion'], [/\bvip\b/, 'parcours-alta-vip'], [/signature/, 'ankhora-signature'], [/exploration/, 'ankhora-exploration'],
    [/decouverte/, 'ankhora-decouverte'], [/momentum/, 'ankhora-momentum'], [/sur place/, 'ankhora-living-sur-place'], [/\bliving\b/, 'ankhora-living']]) if (re.test(t)) return h;
  return null;
}
const carbon = client('CL_SHOPIFY');
const configured = () => ankhora.configured();
const gql = (q, vars) => ankhora.gql(q, vars);

function normaliserNumero(s) {
  const t = String(s || '').trim().toUpperCase().replace(/^#/, '').replace(/\s+/g, '');
  return /^[A-Z]{0,3}\d{3,7}$/.test(t) ? t : null;
}

/** Retourne { name, email, nom, telephone, lignes:[{id, handle, titre, variante, quantite}] } ou null */
async function trouverCommande(numero, courriel, sansCourriel) {
  const n = normaliserNumero(numero);
  if (!n) return null;
  const data = await gql(`query($q:String!){ orders(first:1, query:$q){ nodes{
      name email phone cancelledAt statusPageUrl
      billingAddress{ firstName lastName phone }
      lineItems(first:50){ nodes{ id title variantTitle quantity } } } } }`, { q: `name:${n}` });
  const o = data.orders.nodes[0];
  if (!o || o.cancelledAt) return null;
  if (!sansCourriel && (!o.email || o.email.trim().toLowerCase() !== String(courriel || '').trim().toLowerCase())) return null;
  const c = o.billingAddress || {};
  return {
    name: o.name,
    statusPageUrl: o.statusPageUrl || '',
    email: o.email,
    nom: [c.firstName, c.lastName].filter(Boolean).join(' ') || o.email,
    telephone: o.phone || c.phone || (o.billingAddress && o.billingAddress.phone) || '',
    lignes: o.lineItems.nodes.map((l) => {
      const promo = promoDuTitre(l.title, l.variantTitle);
      return { id: l.id, handle: handleDuTitre(l.title), titre: l.title, variante: l.variantTitle || '', quantite: l.quantity * (promo ? promo.parAchat : 1), echeance: promo ? promo.echeance : null };
    }),
  };
}

/** Recherche de commandes pour l'équipe : numéro, nom, courriel ou téléphone */
async function chercherCommandes(texte) {
  const t = String(texte || '').trim();
  if (!t) return [];
  const num = normaliserNumero(t);
  const q = /^AK\d+$/.test(num) ? `name:${num}` : t.includes('@') ? `email:${t}` : t.replace(/[^\p{L}\p{N}@.+\- ]/gu, ' ');
  const data = await gql(`query($q:String!){ orders(first:10, sortKey:CREATED_AT, reverse:true, query:$q){ nodes{
      name email phone createdAt cancelledAt displayFinancialStatus
      billingAddress{ firstName lastName phone }
      lineItems(first:20){ nodes{ title variantTitle quantity } } } } }`, { q });
  return data.orders.nodes.map((o) => {
    const c = o.billingAddress || {};
    return { name: o.name, email: o.email || '', telephone: o.phone || c.phone || (o.billingAddress || {}).phone || '',
      nom: [c.firstName, c.lastName].filter(Boolean).join(' '), creee: o.createdAt, annulee: Boolean(o.cancelledAt),
      paiement: o.displayFinancialStatus, lignes: o.lineItems.nodes.map((l) => l.title + (l.variantTitle ? ' · ' + l.variantTitle : '') + (l.quantity > 1 ? ' ×' + l.quantity : '')) };
  });
}

module.exports = { creerCodeFidelite, retirerCodeFidelite, prixPublics, gql, configured, trouverCommande, normaliserNumero, chercherCommandes, handleDuTitre, promoDuTitre, PROMOS, ankhora, carbon };
