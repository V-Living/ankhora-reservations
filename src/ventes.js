// Ventes Shopify d'Ankhora (site ankhora.care et caisse sur place), gardées pour les indicateurs.
'use strict';

function init(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS ventes (
    numero TEXT PRIMARY KEY, cree_le TEXT NOT NULL, date TEXT NOT NULL, canal TEXT NOT NULL,
    client TEXT, lieu TEXT, sous_total REAL NOT NULL DEFAULT 0, total REAL NOT NULL DEFAULT 0, rembourse REAL NOT NULL DEFAULT 0,
    annule INTEGER NOT NULL DEFAULT 0, statut TEXT, lignes TEXT NOT NULL DEFAULT '[]', maj_le TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE INDEX IF NOT EXISTS idx_ventes_date ON ventes(date);`);
  // Courriel du client et ambassadeur (attribut de panier « ambassadeur » posé par le lien d'affiliation)
  const cols = db.prepare('PRAGMA table_info(ventes)').all().map((c) => c.name);
  for (const c of ['courriel', 'ambassadeur', 'ambassadeur_manuel']) if (!cols.includes(c)) db.exec(`ALTER TABLE ventes ADD COLUMN ${c} TEXT`);
}

/** Code d'ambassadeur d'une commande : attribut de panier (lien ankhora.care/?amb=CODE) */
function codeAmbassadeur(attrs) {
  const a = (attrs || []).find((x) => /^_?(ambassadeur|amb)$/i.test(String(x.key || '')));
  const v = a ? String(a.value || '').trim().toUpperCase() : '';
  return /^[A-Z0-9]{3,16}$/.test(v) ? v : '';
}

const PARCOURS = /^(ankhora-(decouverte|exploration|signature|immersion)|parcours-alta-vip)$/;
function categorie(l) {
  const h = String(l.handle || ''); const t = String(l.titre || '').toLowerCase(); const v = String(l.vendor || '').toLowerCase();
  if (PARCOURS.test(h)) return 'Parcours';
  if (h === 'ankhora-soin' || /soin|cr[aâ]nio|neuro/.test(t) && !/nocturne/.test(t)) return 'Soins de bio-optimisation';
  if (h === 'ankhora-nuit' || /nocturne/.test(t)) return 'Soins nocturnes';
  if (/momentum|living/.test(h + ' ' + t)) return 'Momentum et Living';
  if (/coffret/.test(h + ' ' + t)) return 'Coffrets cadeaux';
  if (/carte.cadeau|gift/.test(h + ' ' + t)) return 'Cartes cadeaux';
  if (/carbon/.test(v)) return 'Produits Carbon Living';
  if (/repas|d[iî]ner|souper|pok[ée]/.test(t)) return 'Repas';
  return 'Autres';
}

const fmtJour = (iso, tz) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));

/** Lit les commandes depuis une date (AAAA-MM-JJ) et les garde. Retourne le nombre lu. */
async function synchroniser(db, gql, depuis, tz = 'America/Toronto') {
  let after = null; let n = 0;
  const up = db.prepare(`INSERT INTO ventes (numero, cree_le, date, canal, client, lieu, sous_total, total, rembourse, annule, statut, lignes, courriel, ambassadeur, maj_le)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(numero) DO UPDATE SET client = excluded.client, courriel = excluded.courriel, ambassadeur = excluded.ambassadeur, lieu = excluded.lieu, sous_total = excluded.sous_total, total = excluded.total,
      rembourse = excluded.rembourse, annule = excluded.annule, statut = excluded.statut, lignes = excluded.lignes, canal = excluded.canal, maj_le = datetime('now')`);
  for (let page = 0; page < 40; page++) {
    const d = await gql(`query($q:String!, $after:String){ orders(first: 100, after: $after, sortKey: CREATED_AT, query: $q) {
      pageInfo { hasNextPage endCursor }
      nodes { name createdAt sourceName cancelledAt displayFinancialStatus email customAttributes { key value }
        currentSubtotalPriceSet { shopMoney { amount } } currentTotalPriceSet { shopMoney { amount } } totalRefundedSet { shopMoney { amount } }
        retailLocation { name } customer { displayName } billingAddress { firstName lastName }
        lineItems(first: 50) { nodes { title variantTitle quantity vendor product { handle productType } discountedTotalSet { shopMoney { amount } } } } } } }`,
    { q: `created_at:>=${depuis}`, after });
    const o = d.orders;
    for (const x of o.nodes) {
      const lignes = x.lineItems.nodes.map((l) => {
        const y = { titre: l.title, variante: l.variantTitle || '', quantite: l.quantity, vendor: l.vendor || '', handle: l.product ? l.product.handle : '', montant: Number(l.discountedTotalSet.shopMoney.amount) || 0 };
        y.categorie = categorie(y);
        return y;
      });
      const b = x.billingAddress || {};
      up.run(x.name.replace('#', ''), x.createdAt, fmtJour(x.createdAt, tz), x.sourceName === 'pos' ? 'caisse' : 'en ligne',
        (x.customer && x.customer.displayName) || [b.firstName, b.lastName].filter(Boolean).join(' ') || '', x.retailLocation ? x.retailLocation.name : '',
        Number(x.currentSubtotalPriceSet.shopMoney.amount) || 0, Number(x.currentTotalPriceSet.shopMoney.amount) || 0, Number(x.totalRefundedSet.shopMoney.amount) || 0,
        x.cancelledAt ? 1 : 0, x.displayFinancialStatus || '', JSON.stringify(lignes), String(x.email || '').trim().toLowerCase() || null, codeAmbassadeur(x.customAttributes) || null);
      n++;
    }
    if (!o.pageInfo.hasNextPage) break;
    after = o.pageInfo.endCursor;
  }
  return n;
}

/** Ventes d'une période [du, au] (dates locales incluses), sans les commandes annulées */
function periode(db, du, au) {
  return db.prepare('SELECT * FROM ventes WHERE date >= ? AND date <= ? AND annule = 0 ORDER BY cree_le DESC').all(du, au)
    .map((v) => ({ ...v, lignes: JSON.parse(v.lignes || '[]') }));
}
function resume(vs) {
  const r = { total: 0, n: vs.length, enLigne: 0, caisse: 0, cat: {}, produits: {} };
  for (const v of vs) {
    r.total += v.sous_total; r[v.canal === 'caisse' ? 'caisse' : 'enLigne'] += v.sous_total;
    for (const l of v.lignes) {
      r.cat[l.categorie] = (r.cat[l.categorie] || 0) + l.montant;
      const k = l.titre;
      r.produits[k] = r.produits[k] || { titre: k, categorie: l.categorie, quantite: 0, montant: 0 };
      r.produits[k].quantite += l.quantite; r.produits[k].montant += l.montant;
    }
  }
  r.moyen = r.n ? r.total / r.n : 0;
  return r;
}

module.exports = { init, synchroniser, periode, resume, categorie, codeAmbassadeur };
