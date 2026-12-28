// Courriels de confirmation de réservation : modèles modifiables par l'administration, envoyés par Klaviyo.
'use strict';
const L = require('./logic');
const R = require('./repas');
const { settings } = require('./db');

const GPS = 'https://www.google.com/maps/search/?api=1&query=45.2863395%2C-72.4907833';
const CDN = 'https://cdn.shopify.com/s/files/1/0705/4894/7114/files/';

const VARIABLES = {
  prenom: 'Prénom du client', nom: 'Nom complet', commande: 'Numéro de commande (AK…)', date: 'Date de la visite',
  date_depart: 'Lendemain (départ du soin nocturne)', heure: 'Heure d’arrivée ou bloc', parcours: 'Parcours', etat: 'État choisi',
  espace: 'Espace du soin nocturne', personnes: 'Nombre de personnes', repas: 'Repas choisis', soins: 'Soins de bio-optimisation', gps: 'Lien Google Maps',
  stationnement: 'Où se stationner, avec le plan (hiver ou été selon la date de la visite)',
  ajouts: 'Ce que la cliente a ajouté : soin nocturne et départ, petit-déjeuner s’il a été pris, soins de bio-optimisation, montant à régler sur place (vide s’il n’y a rien)',
  'bonifier:debut': 'Début du texte « Envie de bonifier » : il disparaît quand la cliente a déjà ajouté un soin nocturne ou un soin de bio-optimisation',
  'bonifier:fin': 'Fin du texte « Envie de bonifier »',
};

// V8 (Val, 22 déc. 2026) : le plan du stationnement va dans chaque confirmation, en image dans le courriel (pas en pièce jointe).
// Plan d'hiver du 15 novembre au 30 avril, plan d'été du 1er mai au 14 novembre, selon la date de la visite (Val, 22 déc. 2026).
// Le changement se fait tout seul : chaque courriel choisit son plan au moment où il est préparé, d'après la date de la visite.
const BASE = () => process.env.BASE_URL || 'https://reservations.ankhora.care';
const STATIONNEMENT = {
  hiver: `Quatre endroits, tous indiqués sur le plan :
- **A :** devant Ankhora (4 places, en perpendiculaire)
- **B :** le long du chemin à l’arrière de la maison (4 places). Laisse assez de place pour que les autos passent à côté de la tienne.
- **C :** au bord de la route, entre la borne-fontaine et le gros arbre (4 places, 1 minute de marche)
- **D :** au Parc de loisirs (4 minutes de marche)`,
  ete: `Quatre endroits, tous indiqués sur le plan :
- **A :** devant Ankhora (4 places, en perpendiculaire) et 2 places sur le côté de la bâtisse
- **B :** au bord de la route, entre le panneau d’arrêt et le gros arbre (8 places, 30 secondes de marche)
- **C :** le long du chemin à l’arrière de la maison (6 places). Laisse assez de place pour que les autos passent à côté de la tienne.
- **D :** au Parc de loisirs (4 minutes de marche)`,
};
const saison = (iso) => { const md = String(iso || '').slice(5, 10); return md >= '05-01' && md < '11-15' ? 'ete' : 'hiver'; };
function stationnementPour(iso) {
  const k = saison(iso);
  return `${STATIONNEMENT[k]}

[image: Plan du stationnement ${k === 'ete' ? 'd’été' : 'd’hiver'}](${BASE()}/img/stationnement-${k}.jpg)`;
}
const BLOC_STATIONNEMENT = `## Où te stationner
{{stationnement}}`;

const APPORTER = `## À apporter
- Deux grandes serviettes
- Une bouteille d’eau
- Ton maillot de bain et des sandales d’intérieur
- Un petit cahier et un crayon

**Petit conseil :** privilégie des vêtements doux et confortables.`;
const SOINS = `## Envie de bonifier ton expérience ?
Tu aimerais ajouter un soin de bio-optimisation à ta journée ? Bien plus qu’un massage : un soin qui parle au système nerveux. Réponds simplement à ce courriel ou appelle-nous au 450 324-0369, et nous vérifierons les disponibilités.`;
// V8.7 (25 déc. 2026) : le courriel « Après l'achat » donne aussi le lien « Réserver ma journée », pour réserver avec le numéro sans créer de compte
// (achats faits sur place, numéros SP). Ajouté une seule fois aux textes déjà enregistrés.
const RESERVER_SANS_COMPTE = `Sans compte, ou pour un cadeau : réservez avec votre numéro de commande et le courriel de votre achat.

[bouton: Réserver ma journée]({{lien_reserver}})`;
// V8.4 (Val, 25 déc. 2026) : « Envie de bonifier » ne s'affiche plus quand la cliente a déjà ajouté un soin nocturne ou un soin
const BONIFIER = `{{bonifier:debut}}
${SOINS}
{{bonifier:fin}}`;
const ARRIVEE = `## Pour venir
**Espace Ankhora :** 150, chemin Foster, Lac-Brome

[bouton: Ouvrir l’itinéraire dans Google Maps]({{gps}})

**Téléphone :** 450 324-0369 · **Courriel :** hello@ankhora.care

${BLOC_STATIONNEMENT}`;
const FIN = `## Au plaisir de t’accueillir
Nous avons très hâte de te recevoir. Merci de te choisir.

Avec amour,
L’équipe d’Ankhora`;
const CHANGER = `## Changer ta date
Ta visite peut toujours être déplacée : préviens-nous au moins 72 heures à l’avance et le changement se fait sans frais. Plus près de la date, une partie de la valeur est retenue (25 % à moins de 72 h, 50 % à moins de 48 h, la totalité à moins de 24 h).`;

const journee = (titre, horaire, extra) => `Bonjour {{prenom}},

Quelle joie de t’accueillir pour ton parcours **${titre}**. Un moment pour toi, pour ton corps, et pour retrouver ton état.

## Ta réservation
- **Parcours :** {{parcours}}
- **État :** {{etat}}
- **Date :** {{date}}
- **Arrivée :** ${horaire}
- **Personnes :** {{personnes}}
- **Commande :** {{commande}}
${extra || ''}
{{ajouts}}

${APPORTER}

${BONIFIER}

${ARRIVEE}

${CHANGER}

${FIN}`;

const nocturne = (titre, extraIntro, dejInclus = true) => `Bonjour {{prenom}},

Quelle joie de savoir que tu as choisi de t’offrir ce moment, pour ton corps, ton cœur et ta conscience. Toute l’équipe d’Ankhora est honorée de t’accueillir pour ton parcours **${titre}**.${extraIntro || ''}

## Ta réservation
- **Parcours :** {{parcours}}
- **État :** {{etat}}
- **Jour 1 :** {{date}}, arrivée à l’Espace Ankhora quelques minutes avant 9 h. Parcours de 9 h à 16 h.
- **Soin nocturne :** {{espace}}, le soir du jour 1, à partir de 16 h
- **Jour 2 :** {{date_depart}}, ${dejInclus ? 'petit-déjeuner inclus entre 8 h et 9 h' : 'petit-déjeuner entre 8 h et 9 h'}, départ au plus tard à 11 h
- **Personnes :** {{personnes}}
- **Commande :** {{commande}}

## Tes repas
{{repas}}

Le dîner est servi au pavillon Ankhora entre 12 h et 13 h. **Allergies ou intolérances ?** Réponds simplement à ce courriel.

## Ton soin nocturne d’intégration
Ton parcours comprend un soin nocturne dans l’espace **{{espace}}**, un environnement fréquentiel pensé pour le repos et l’intégration : le corps poursuit pendant la nuit ce qu’il a reçu le jour.

{{ajouts}}

## À apporter
- Deux grandes serviettes
- Une bouteille d’eau
- Ton maillot de bain et des sandales d’intérieur
- Un petit cahier et un crayon
- Ton téléphone et des écouteurs pour les pratiques guidées (nous pouvons t’en prêter)
- Des souliers de marche et un livre inspirant

**Petit conseil :** privilégie des vêtements doux et confortables.

${BONIFIER}

${ARRIVEE}

${CHANGER}

${FIN}`;

const DEFAUTS = {
  decouverte: { nom: 'Découverte', sujet: '🌿 Ta Découverte chez Ankhora est confirmée !', corps: journee('Découverte', '{{heure}}, quelques minutes avant ton heure. Compte environ une heure.') },
  exploration: { nom: 'Exploration', sujet: '🌿 Ton Exploration chez Ankhora est confirmée !', corps: journee('Exploration', '{{heure}}. Arrive quelques minutes avant le début de ton bloc.') },
  signature: { nom: 'Signature', sujet: '🌿 Ta journée Signature chez Ankhora est confirmée !', corps: journee('Signature', 'quelques minutes avant 9 h. Parcours de 9 h à 16 h.', `
## Ton dîner est inclus
{{repas}}

Il est servi au pavillon Ankhora entre 12 h et 13 h. **Allergies ou intolérances ?** Réponds simplement à ce courriel.
`) },
  immersion: { nom: 'Immersion', sujet: '✨ Ton Immersion chez Ankhora est confirmée !', corps: nocturne('Immersion', ' Ton Immersion comprend aussi le rituel d’intégration du soir et l’activation du matin.') },
  vip: { nom: 'VIP', sujet: '✨ Ton parcours VIP chez Ankhora est confirmé !', corps: nocturne('VIP', `

## Ton bonus VIP
Pour amorcer ton expérience en douceur avant même ton arrivée, voici une méditation guidée pour apaiser le mental et détendre le corps.

[bouton: Écouter ta méditation guidée](https://vimeo.com/1117518332?fl=pl&fe=sh)`) },
  journee: { nom: 'Anciens forfaits et autres (journée)', sujet: '🌿 Ta journée chez Ankhora est confirmée !', corps: journee('{{parcours}}', 'quelques minutes avant 9 h. Parcours de 9 h à 16 h.', `
## Tes repas
{{repas}}
`) },
  nuit: { nom: 'Anciens forfaits avec soin nocturne', sujet: '✨ Ton parcours chez Ankhora est confirmé !', corps: nocturne('{{parcours}}', '', false) },
};

// V6.2 (Valérie, 13 déc. 2026) : les courriels des ambassadrices et de Mon espace, modifiables comme les confirmations.
// Ils partent toujours (pas de case « Activé ») : le texte modifié ici remplace le texte d'origine.
const SPECIAUX = {
  amb_bienvenue: { nom: 'Ambassadrice · Bienvenue', sujet: 'Bienvenue parmi les ambassadeurs d’Ankhora',
    variables: { prenom: 'Prénom', code: 'Son code', lien_partage: 'Son lien à partager', lien_portail: 'Lien de son espace' },
    corps: `Bonjour {{prenom}},

Merci de faire rayonner Ankhora. Ton espace ambassadeur est prêt.

## Ton lien à partager
**{{lien_partage}}**

Ton code : **{{code}}**

Chaque fois qu’une personne achète par ton lien, 10 % de son achat devient des points pour ton prochain reset. Un point vaut un dollar. Dès 10 points, tu les échanges contre un rabais dans ton espace.

[bouton: Ouvrir mon espace]({{lien_portail}})

Pour y entrer, utilise ton courriel et le mot de passe choisi à l’inscription. Tu l’as oublié ? Sur la page de connexion, clique sur « Mot de passe oublié ».

Tes points sont valables sur nos parcours, nos soins nocturnes et Momentum. Les soins de bio-optimisation, offerts en supplément, ne sont pas inclus.

À très bientôt,
L’équipe Ankhora` },
  amb_oubli: { nom: 'Ambassadrice · Mot de passe oublié', sujet: 'Ton nouveau mot de passe ambassadeur',
    variables: { prenom: 'Prénom', lien: 'Lien pour choisir le mot de passe (24 h)' },
    corps: `Bonjour {{prenom}},

Tu as demandé à choisir un nouveau mot de passe pour ton espace ambassadeur. Ce lien est valable 24 heures.

[bouton: Choisir mon mot de passe]({{lien}})

Ce n’est pas toi ? Ignore ce courriel : ton mot de passe actuel reste le même.

L’équipe Ankhora` },
  apres_achat: { nom: 'Après l’achat · Comment réserver', sujet: 'Votre achat Ankhora : réservez votre date', optionnel: true,
    variables: { prenom: 'Prénom', commande: 'Numéro de commande (AK…)', achat: 'Ce qui a été acheté (une ligne par article)', lien_espace: 'Lien vers Mon espace', lien_reserver: 'Lien vers « Réserver ma journée » (avec le numéro et le courriel, sans compte)' },
    corps: `Bonjour {{prenom}},

Merci pour votre confiance. Votre achat est confirmé.

## Votre achat
{{achat}}
- **Commande :** {{commande}}

## Pour réserver votre date
Réservez en ligne dans Mon espace. Entrez avec le courriel de votre achat : vous choisissez votre date et vous voyez ce qu’il vous reste et vos commandes. La première fois, vous recevez un lien pour choisir votre mot de passe.

[bouton: Ouvrir Mon espace]({{lien_espace}})

${RESERVER_SANS_COMPTE}

Vous préférez qu’on s’en occupe ? Écrivez-nous à hello@ankhora.care avec deux dates qui vous conviennent, ou appelez-nous au 450 324-0369.

Au plaisir de vous recevoir,
L’équipe Ankhora` },
  // V9.0 (Val, 26 déc. 2026) : offre fidélité de 24 heures, envoyée par l'équipe à une cliente qui hésite
  offre_fidelite: { nom: 'Offre fidélité · 24 heures', sujet: 'Votre offre fidélité Ankhora, valable 24 heures',
    variables: { prenom: 'Prénom', abonnement: 'L’abonnement offert', prix: 'Prix fidélité', prix_regulier: 'Prix régulier', fin: 'Fin de l’offre (jour et heure)', lien_offre: 'Lien personnel de l’offre' },
    corps: `Bonjour {{prenom}},

Merci de votre visite chez Ankhora. Comme promis, voici votre offre fidélité : {{abonnement}} à {{prix}} au lieu de {{prix_regulier}}, en un seul paiement.

[bouton: Profiter de mon offre]({{lien_offre}})

Ce lien est personnel et fonctionne une seule fois, jusqu’au {{fin}}. Après, il s’éteint de lui-même.

Vous avez une question, ou vous préférez en parler de vive voix ? Appelez-nous au 450 324-0369, ça nous fera plaisir.

Au plaisir de vous revoir,
L’équipe Ankhora` },
  // V9.1 (Val, 28 déc. 2026) : 3 jours après la visite, merci, les 4 notes, un commentaire, et la prochaine visite. Désactivé au départ : rien ne part avant le oui de Val.
  sondage_ressenti: { nom: 'Après la visite · Ressenti 3 jours plus tard', sujet: 'Comment allez-vous depuis votre visite ?', optionnel: true, inactif: true,
    variables: { prenom: 'Prénom', date_visite: 'Jour de la visite', parcours: 'Parcours vécu', mes_notes: 'Ses notes avant et après le parcours (rien si elle n’a pas noté)', lien_sondage: 'Lien personnel du sondage (14 jours)', prochaine_visite: 'Sa prochaine visite (selon ce qui lui reste, ou rien de commercial pour un cadeau)' },
    corps: `Bonjour {{prenom}},

Merci pour votre visite chez Ankhora {{date_visite}}. On pense à vous.

{{mes_notes}}

## Et aujourd’hui ?
Trois jours plus tard, comment vous sentez-vous ? Les mêmes quatre notes de 0 à 10, pour voir ce qui a bougé depuis votre journée. Ça prend une minute.

[bouton: Donner mes notes d’aujourd’hui]({{lien_sondage}})

Un mot sur votre journée ? Il y a une place pour vos commentaires à la fin. On les lit tous, et ils sont les bienvenus.

{{prochaine_visite}}

Merci encore de votre confiance,
L’équipe Ankhora` },
  client_acces: { nom: 'Mon espace · Créer son compte ou nouveau mot de passe', sujet: 'Votre espace Ankhora',
    variables: { lien: 'Lien pour choisir le mot de passe (24 h)' },
    corps: `Bonjour,

Voici votre lien pour choisir votre mot de passe et entrer dans votre espace Ankhora. Vous y verrez vos forfaits, ce qu’il vous reste à vivre et vos prochaines visites. Ce lien est valable 24 heures.

[bouton: Choisir mon mot de passe]({{lien}})

Vous n’avez rien demandé ? Ignorez ce courriel : rien ne change.

L’équipe Ankhora` },
};
const estSpecial = (cle) => Boolean(SPECIAUX[cle]);
// Un courriel spécial « fixe » part toujours ; un « optionnel » (Après l'achat) s'active ou se désactive dans l'onglet Courriels
const fixe = (cle) => Boolean(SPECIAUX[cle] && !SPECIAUX[cle].optionnel);
const variablesPour = (cle) => (SPECIAUX[cle] ? SPECIAUX[cle].variables : VARIABLES);
/** { sujet, html } d'un courriel spécial, avec le texte tel que modifié dans l'onglet Courriels */
function special(db, cle, v) {
  const m = modele(db, cle);
  if (!m) return null;
  const sujet = remplir(m.sujet, v);
  return { sujet, html: page(sujet, enHtml(remplir(m.corps, v))) };
}

function init(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS courriels (
    cle TEXT PRIMARY KEY, nom TEXT NOT NULL, sujet TEXT NOT NULL, corps TEXT NOT NULL, actif INTEGER NOT NULL DEFAULT 0,
    maj_le TEXT NOT NULL DEFAULT (datetime('now')), maj_par TEXT)`);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('reservations') WHERE name = 'confirmation_le'").get()) db.exec('ALTER TABLE reservations ADD COLUMN confirmation_le TEXT');
  const ins = db.prepare('INSERT OR IGNORE INTO courriels (cle, nom, sujet, corps) VALUES (?, ?, ?, ?)');
  for (const [k, d] of Object.entries(DEFAUTS)) ins.run(k, d.nom, d.sujet, d.corps);
  const insS = db.prepare('INSERT OR IGNORE INTO courriels (cle, nom, sujet, corps, actif) VALUES (?, ?, ?, ?, ?)');
  // V9.1 : un modèle « inactif » arrive désactivé (le sondage après la visite part seulement quand Val l'active)
  for (const [k, d] of Object.entries(SPECIAUX)) insS.run(k, d.nom, d.sujet, d.corps, d.inactif ? 0 : 1);
  // V8 : ajoute une seule fois « Où te stationner » aux confirmations déjà enregistrées (le reste du texte de Val ne bouge pas)
  const fait = db.prepare("SELECT 1 FROM reglages WHERE cle = 'courriels_stationnement_v8'").get();
  if (!fait) {
    for (const k of Object.keys(DEFAUTS)) {
      const m = modele(db, k);
      if (!m || /\{\{\s*stationnement\s*\}\}/.test(m.corps)) continue;
      const i = ['## Changer ta date', '## Au plaisir'].map((t) => m.corps.indexOf(t)).find((x) => x >= 0);
      const corps = i != null && i >= 0 ? m.corps.slice(0, i) + BLOC_STATIONNEMENT + '\n\n' + m.corps.slice(i) : m.corps + '\n\n' + BLOC_STATIONNEMENT;
      db.prepare('UPDATE courriels SET corps = ? WHERE cle = ?').run(corps, k);
    }
    db.prepare("INSERT INTO reglages (cle, valeur) VALUES ('courriels_stationnement_v8', '1')").run();
  }
  // V8.4 : une seule fois, sur les confirmations déjà enregistrées, sans effacer les textes de Val :
  // le bloc « Envie de bonifier » est entouré de ses repères, {{ajouts}} s'ajoute avant « À apporter », et le petit-déjeuner du jour 2 est dit inclus.
  if (!db.prepare("SELECT 1 FROM reglages WHERE cle = 'courriels_ajouts_v84'").get()) {
    for (const k of Object.keys(DEFAUTS)) {
      const m = modele(db, k);
      if (m) db.prepare('UPDATE courriels SET corps = ? WHERE cle = ?').run(migrerV84(m.corps), k);
    }
    db.prepare("INSERT INTO reglages (cle, valeur) VALUES ('courriels_ajouts_v84', '1')").run();
  }
  // V8.5 : le petit-déjeuner n'est inclus que dans l'Immersion (et le VIP) : on enlève « inclus » que la V8.4 avait ajouté aux anciens forfaits avec soin nocturne
  if (!db.prepare("SELECT 1 FROM reglages WHERE cle = 'courriels_dejeuner_v85'").get()) {
    const m = modele(db, 'nuit');
    if (m) db.prepare('UPDATE courriels SET corps = ? WHERE cle = ?').run(m.corps.replace('petit-déjeuner inclus entre 8 h et 9 h', 'petit-déjeuner entre 8 h et 9 h'), 'nuit');
    db.prepare("INSERT INTO reglages (cle, valeur) VALUES ('courriels_dejeuner_v85', '1')").run();
  }
  if (!db.prepare("SELECT 1 FROM reglages WHERE cle = 'courriels_reserver_v87'").get()) {
    const m = modele(db, 'apres_achat');
    if (m) db.prepare('UPDATE courriels SET corps = ? WHERE cle = ?').run(migrerV87(m.corps), 'apres_achat');
    db.prepare("INSERT INTO reglages (cle, valeur) VALUES ('courriels_reserver_v87', '1')").run();
  }
}
/** V8.7 : ajoute le bouton « Réserver ma journée » au courriel « Après l'achat » enregistré, sans toucher au reste du texte */
function migrerV87(corps) {
  const c = String(corps);
  if (/\{\{\s*lien_reserver\s*\}\}/.test(c)) return c;
  const i = c.indexOf('Vous préférez qu’on s’en occupe');
  if (i >= 0) return `${c.slice(0, i)}${RESERVER_SANS_COMPTE}\n\n${c.slice(i)}`;
  const b = c.search(/\[bouton:[^\]]*\]\(\{\{\s*lien_espace\s*\}\}\)/);
  if (b >= 0) { const f = c.indexOf('\n', b); const fin = f >= 0 ? f : c.length; return `${c.slice(0, fin)}\n\n${RESERVER_SANS_COMPTE}${c.slice(fin)}`; }
  const a = c.indexOf('Au plaisir');
  return a >= 0 ? `${c.slice(0, a)}${RESERVER_SANS_COMPTE}\n\n${c.slice(a)}` : `${c}\n\n${RESERVER_SANS_COMPTE}`;
}
function migrerV84(corps) {
  let c = String(corps);
  if (!c.includes('{{bonifier:debut}}')) {
    const i = c.indexOf('## Envie de bonifier');
    if (i >= 0) {
      const j = c.indexOf('\n## ', i + 3);
      const fin = j >= 0 ? j : c.length;
      c = `${c.slice(0, i)}{{bonifier:debut}}\n${c.slice(i, fin).replace(/\s+$/, '')}\n{{bonifier:fin}}${j >= 0 ? '\n\n' : ''}${c.slice(fin).replace(/^\s+/, '')}`;
    }
  }
  if (!/\{\{\s*ajouts\s*\}\}/.test(c)) {
    const i = ['## À apporter', '## Pour venir', '## Où te stationner', '## Changer ta date', '## Au plaisir'].map((t) => c.indexOf(t)).find((x) => x >= 0);
    c = i != null && i >= 0 ? `${c.slice(0, i)}{{ajouts}}\n\n${c.slice(i)}` : `${c}\n\n{{ajouts}}`;
  }
  return c.replace('petit-déjeuner entre 8 h et 9 h', 'petit-déjeuner inclus entre 8 h et 9 h');
}
function liste(db) { const o = [...Object.keys(DEFAUTS), ...Object.keys(SPECIAUX)]; return db.prepare('SELECT * FROM courriels').all().sort((a, b) => o.indexOf(a.cle) - o.indexOf(b.cle)); }
function modele(db, cle) { return db.prepare('SELECT * FROM courriels WHERE cle = ?').get(cle); }
function enregistrer(db, cle, { sujet, corps, actif }, qui) {
  if (fixe(cle)) actif = true;
  db.prepare("UPDATE courriels SET sujet = ?, corps = ?, actif = ?, maj_le = datetime('now'), maj_par = ? WHERE cle = ?").run(String(sujet).slice(0, 200), String(corps).slice(0, 20000), actif ? 1 : 0, qui || null, cle);
}
function remettre(db, cle) { const d = DEFAUTS[cle] || SPECIAUX[cle]; if (d) db.prepare('UPDATE courriels SET sujet = ?, corps = ? WHERE cle = ?').run(d.sujet, d.corps, cle); }

/** Le modèle qui va avec une réservation */
function clePour(res) {
  const h = res.produit;
  if (h === 'ankhora-decouverte') return 'decouverte';
  if (h === 'ankhora-exploration') return 'exploration';
  if (h === 'ankhora-signature') return 'signature';
  if (h === 'ankhora-immersion') return 'immersion';
  if (h === 'parcours-alta-vip') return 'vip';
  return res.espace_id ? 'nuit' : 'journee';
}

/** Valeurs à mettre dans le modèle */
function valeurs(db, id) {
  const r = db.prepare(`SELECT r.*, p.nom produit_nom, e.nom espace_nom FROM reservations r JOIN produits p ON p.handle = r.produit
    LEFT JOIN espaces e ON e.id = r.espace_id WHERE r.id = ?`).get(id);
  if (!r) return null;
  // V8.6 : une journée de promo (Cocooning, 4 saisons) porte le nom de la promo et prend le modèle « journée » : pas de choix d'état ni de stations
  const achat = r.ligne_id ? db.prepare('SELECT libelle, variante FROM achats WHERE ligne_id = ? LIMIT 1').get(r.ligne_id) : null;
  const promo = achat ? require('./shopify').promoDuTitre(achat.libelle, achat.variante) : null;
  const cle = promo ? 'journee' : clePour(r);
  const nocturneTpl = ['immersion', 'vip', 'nuit'].includes(cle);
  const items = R.deReservation(db, id);
  const texteDej = R.texteDejeuner(db);
  const qte = (x) => (x.quantite > 1 ? ' × ' + x.quantite : '');
  // V8.4 : le petit-déjeuner n'est plus un « choix » : il va avec la nuit (le lendemain matin), jamais sous le dîner d'une journée
  const dej = items.find((x) => x.moment === 'dejeuner');
  // V8.5 (Val, 25 déc. 2026) : le petit-déjeuner est inclus dans l'Immersion seulement (et le VIP, retiré de la vente). Ailleurs, il est en sus.
  const dejInclus = ((settings(db).repas_inclus || {})[r.produit] || []).includes('dejeuner');
  const lignesDej = dej ? `Petit-déjeuner du lendemain${dejInclus ? ', inclus' : ''}, entre 8 h et 9 h${texteDej ? ' : ' + texteDej : ''}${qte(dej)}` : null;
  const repas = items.filter((x) => x.moment !== 'dejeuner').map((x) => `${R.MOMENTS.find((m) => m.k === x.moment).nom} : ${x.choix}${qte(x)}`);
  if (nocturneTpl && lignesDej) repas.push(lignesDej);
  const lesSoins = db.prepare(`SELECT type, duree, heure FROM soins WHERE reservation_id = ? AND statut = 'confirme'`).all(id);
  const soins = lesSoins.map((s) => `${s.type} ${s.duree} min${s.heure ? ' à ' + s.heure : ''}`);
  const prodNuit = Boolean((db.prepare('SELECT nuit FROM produits WHERE handle = ?').get(r.produit) || {}).nuit);
  const nuitAjoutee = Boolean(r.espace_nom) && !prodNuit;
  const depart = String(settings(db).heure_depart_immersion || '11 h').replace(/(\d)h/, '$1 h');
  const aRegler = /^À régler sur place/.test(r.note || '') ? String(r.note).replace(/^À régler sur place\s*:\s*/, '') : '';
  /** {{ajouts}} : ce que le modèle ne dit pas déjà (s'il contient {{espace}}, la nuit y est déjà ; s'il contient {{soins}}, les soins y sont déjà) */
  const ajoutsPour = (corps) => {
    const a = (k) => new RegExp(`\\{\\{\\s*${k}\\s*\\}\\}`).test(corps || '');
    const parts = [];
    if (r.espace_nom && !a('espace') && !nocturneTpl) parts.push(`## Ton soin nocturne d’intégration
Ton soin nocturne se vit dans l’espace **${r.espace_nom}**, le soir du ${L.longDate(r.date)}, à partir de 16 h. Pendant ce repos d’intégration, le corps poursuit ce qu’il a reçu le jour.
${dej ? `- **Petit-déjeuner :** le lendemain, ${L.longDate(L.addDays(r.date, 1))}, entre 8 h et 9 h${texteDej ? ` (${texteDej})` : ''}${qte(dej)}\n` : ''}- **Départ :** au plus tard à ${depart}`);
    if (lesSoins.length && !a('soins')) parts.push(`## ${lesSoins.length > 1 ? 'Tes soins' : 'Ton soin'} de bio-optimisation
${lesSoins.map((s) => `- ${s.type} · ${s.duree} min${s.heure ? ' à ' + s.heure : ''}`).join('\n')}`);
    if (aRegler) parts.push(`**À régler sur place :** ${aRegler}`);
    return parts.join('\n\n');
  };
  return {
    // V8.6 : un soin nocturne offert (4 saisons) n'est pas un ajout : on invite encore à ajouter un soin de bio-optimisation
    r, cle, promo, ajoutsPour, bonifie: lesSoins.length > 0 || (nuitAjoutee && /soin nocturne/i.test(aRegler)),
    v: {
      prenom: String(r.nom).split(' ')[0], nom: r.nom, commande: r.commande || '—', date: L.longDate(r.date), date_depart: L.longDate(L.addDays(r.date, 1)),
      heure: r.plage || '9 h', parcours: promo ? promo.nom : r.produit_nom, etat: r.etat || (promo ? 'ta journée est déjà composée par l’équipe Ankhora' : 'à choisir avec l’équipe'), espace: r.espace_nom || '—', personnes: String(r.personnes || 1),
      repas: repas.length ? repas.map((x) => '- ' + x).join('\n') : 'Aucun repas choisi pour l’instant.', soins: soins.join(', ') || 'Aucun', gps: GPS,
      stationnement: stationnementPour(r.date),
    },
  };
}
/** Les repères {{bonifier:debut}} … {{bonifier:fin}} : le texte entre les deux part seulement si rien n'a été ajouté */
function bonifier(corps, bonifie) {
  const c = String(corps);
  return bonifie ? c.replace(/\{\{bonifier:debut\}\}[\s\S]*?\{\{bonifier:fin\}\}\n*/g, '') : c.replace(/\{\{bonifier:(debut|fin)\}\}\n?/g, '');
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function remplir(texte, v) { return String(texte).replace(/\{\{\s*(\w+)\s*\}\}/g, (m, k) => (k in v ? v[k] : m)); }

/** Texte simple → HTML aux couleurs d'Ankhora. ## titre, - puce, **gras**, [texte](lien), [bouton: texte](lien). */
function enHtml(corps) {
  const ligne = (t) => esc(t)
    .replace(/\[image:\s*([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (m, a, u) => `<img src="${u}" alt="${a}" width="536" style="display:block;width:100%;max-width:536px;height:auto;border:0;border-radius:10px;margin:6px 0">`)
    .replace(/\[bouton:\s*([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (m, a, u) => `<a href="${u}" style="display:inline-block;background:#1A1714;color:#F6F1EA;text-decoration:none;border-radius:999px;padding:13px 26px;font-size:13px;letter-spacing:.12em;text-transform:uppercase">${a}</a>`)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" style="color:#C57B4E">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
  const blocs = String(corps).replace(/\r/g, '').split(/\n\s*\n/);
  return blocs.map((b) => {
    const ls = b.split('\n').filter((x) => x.trim());
    if (!ls.length) return '';
    let out = '';
    let liste = [];
    const vider = () => { if (liste.length) { out += `<ul style="margin:0 0 14px;padding-left:20px;color:#2C2724">${liste.map((x) => `<li style="margin:4px 0;color:#2C2724">${ligne(x)}</li>`).join('')}</ul>`; liste = []; } };
    for (const l of ls) {
      if (/^##\s+/.test(l)) { vider(); out += `<p style="margin:26px 0 8px;font-size:12px;letter-spacing:.16em;text-transform:uppercase;color:#C57B4E;font-weight:600">${ligne(l.replace(/^##\s+/, ''))}</p>`; }
      else if (/^-\s+/.test(l)) liste.push(l.replace(/^-\s+/, ''));
      else { vider(); out += `<p style="margin:0 0 12px;color:#2C2724">${ligne(l)}</p>`; }
    }
    vider();
    return out;
  }).join('');
}
function document(sujet, interieur) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light only"><style>:root{color-scheme:light only}</style><title>${esc(sujet)}</title></head><body style="margin:0;padding:0;background:#ECE4D7;color:#2C2724">${interieur}</body></html>`;
}
function page(sujet, corpsHtml) {
  // V9.0.1 : couleurs écrites sur chaque cellule (bgcolor et color) et mode clair déclaré, pour que le courriel se lise aussi en mode sombre (Gmail, Apple Mail)
  return `<meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light only">
<table width="100%" cellpadding="0" cellspacing="0" bgcolor="#ECE4D7" style="background:#ECE4D7;font-family:'Source Sans 3',Arial,sans-serif;color:#2C2724;font-size:16px;line-height:1.6;color-scheme:light only"><tr><td align="center" bgcolor="#ECE4D7" style="padding:24px 12px;background:#ECE4D7;color:#2C2724">
<table width="600" cellpadding="0" cellspacing="0" bgcolor="#F6F1EA" style="max-width:600px;width:100%;background:#F6F1EA;border-radius:16px;overflow:hidden;color:#2C2724">
<tr><td bgcolor="#1A1714" style="background:#1A1714;padding:28px 32px;color:#F6F1EA"><img src="https://cdn.klaviyomail.com/company/RSwqpA/images/94a1a28f-676b-493b-90b4-da81021a652d.png" alt="Ankhora" width="150" style="display:block;border:0">
<div style="margin-top:10px;font-size:11px;letter-spacing:.18em;text-transform:uppercase;color:#C57B4E">S’ancrer pour s’élever</div></td></tr>
<tr><td bgcolor="#F6F1EA" style="padding:30px 32px 10px;background:#F6F1EA;color:#2C2724"><h1 style="font-family:'Source Serif 4',Georgia,serif;font-weight:400;font-size:27px;line-height:1.25;color:#1A1714;margin:0 0 18px">${esc(sujet).replace(/^[^\wÀ-ÿ]+/, '')}</h1>${corpsHtml}</td></tr>
<tr><td bgcolor="#2C2724" style="background:#2C2724;padding:18px 32px;color:#D9CDBB;font-size:12px;line-height:1.6" align="center">Ankhora rassemble ce que la vie disperse.<br>150, chemin Foster, Lac-Brome J0E 1R0 · 450 324-0369 · hello@ankhora.care</td></tr>
</table></td></tr></table>`;
}
/** { sujet, html } prêts à envoyer pour une réservation (ou pour un modèle donné, en aperçu) */
function composer(db, id, cleForcee, brouillon) {
  const x = valeurs(db, id);
  if (!x) return null;
  const m = brouillon || modele(db, cleForcee || x.cle);
  const sujet = remplir(m.sujet, x.v);
  // V8.7 : pour une promo, la ligne « État : » n'a pas de sens (journée déjà composée) : elle devient une phrase, seulement dans ce courriel
  const base = x.promo && !x.r.etat ? m.corps.replace(/^-\s*\*\*État\s*:\*\*\s*\{\{\s*etat\s*\}\}[ \t]*$/m, '- Ta journée est déjà composée par l’équipe Ankhora.') : m.corps;
  const corps = remplir(bonifier(base, x.bonifie), { ...x.v, ajouts: x.ajoutsPour(m.corps) });
  return { cle: cleForcee || x.cle, actif: Boolean(m.actif), sujet, html: page(sujet, enHtml(corps)), courriel: x.r.courriel, nom: x.r.nom };
}

const EXEMPLE = {
  prenom: 'Julie', nom: 'Julie Exemple', commande: 'AK1001', date: 'samedi 9 janvier 2027', date_depart: 'dimanche 10 janvier 2027', heure: '10 h',
  parcours: 'Parcours exemple', etat: 'Calme & Régulation', espace: 'L’Expansive', personnes: '1', repas: '- Dîner : Poké saumon\n- Souper : Tofu bourguignon', soins: 'Crânio-sensoriel 45 min', gps: GPS,
  achat: '- Parcours Exploration · Recharge & Vitalité', lien_espace: 'https://reservations.ankhora.care/mon-espace', lien_reserver: 'https://reservations.ankhora.care/reserver',
  stationnement: stationnementPour('2027-01-09'), ajouts: '',
  date_visite: 'le samedi 9 janvier 2027', mes_notes: '## Votre journée en chiffres\nVos notes de 0 à 10, à votre arrivée et à la fin du parcours :\n- **Énergie :** 4 avant, 7 après\n- **Sommeil :** 5 avant, 6 après\n- **Tension :** 7 avant, 3 après\n- **Concentration :** 3 avant, 6 après', lien_sondage: 'https://reservations.ankhora.care/ressenti/exemple',
  prochaine_visite: '## Votre prochaine visite\nIl vous reste 6 stations sur votre carte Momentum. Avez-vous déjà choisi votre prochaine date ?\n\n[bouton: Choisir ma prochaine visite](https://reservations.ankhora.care/mon-espace)',
  code: 'JULIEX7K', lien_partage: 'https://reservations.ankhora.care/a/JULIEX7K', lien_portail: 'https://reservations.ankhora.care/ambassadeur/portail', lien: 'https://reservations.ankhora.care/',
};
/** Aperçu d'un modèle avec des valeurs d'exemple (document complet) */
function apercu(cle, m) {
  const v = { ...EXEMPLE, heure: cle === 'exploration' ? 'AM · 9 h à 12 h' : cle === 'decouverte' ? '10 h' : '9 h', parcours: (DEFAUTS[cle] || {}).nom || 'Parcours' };
  const sujet = remplir(m.sujet, v);
  return document(sujet, page(sujet, enHtml(remplir(bonifier(m.corps, false), v))));
}

module.exports = { migrerV87, migrerV84, bonifier, saison, fixe, special, estSpecial, variablesPour, SPECIAUX, apercu, document, init, liste, modele, enregistrer, remettre, composer, clePour, VARIABLES, DEFAUTS, enHtml, page, remplir };
