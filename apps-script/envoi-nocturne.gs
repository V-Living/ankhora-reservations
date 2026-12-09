/**
 * Ankhora · envoi du rapport de gestion vers Réservations Ankhora (tableau de bord « Indicateurs »).
 * À coller dans le Google Sheet « Ankhora · Rapport ventes, paie et comparatifs » :
 * Extensions → Apps Script. Puis lancer une seule fois la fonction « installer ».
 * Chaque nuit vers 1 h, le script envoie les onglets Mensuel, Paie et Journal.
 * La clé est relue dans la formule IMPORTDATA de l'onglet « Résa · jours » : rien de secret à coller ici.
 */
var ADRESSE = 'https://reservations.ankhora.care/api/rapport/feuille';

function installer() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'envoyer') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('envoyer').timeBased().atHour(1).everyDays(1).inTimezone('America/Toronto').create();
  envoyer();
}

function cleDuRapport_(ss) {
  var noms = ['Résa · jours', 'Résa · soins', 'Résa · caisse'];
  for (var i = 0; i < noms.length; i++) {
    var f = ss.getSheetByName(noms[i]);
    if (!f) continue;
    var m = /cle=([^&"]+)/.exec(f.getRange('A1').getFormula());
    if (m) return decodeURIComponent(m[1]);
  }
  throw new Error('Clé introuvable dans les onglets « Résa ».');
}

function lignes_(ss, onglet, plage) {
  var f = ss.getSheetByName(onglet);
  return f ? f.getRange(plage).getValues() : [];
}
function jour_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, 'America/Toronto', 'yyyy-MM-dd');
  return String(v || '');
}

function envoyer() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var mensuel = lignes_(ss, 'Mensuel', 'A2:V40').filter(function (r) { return r[0]; }).map(function (r) {
    return { mois: r[0], libelle: r[1], clients: r[2], soins: r[3], ventes_nettes: r[6], carbon: r[7], ankhora: r[8], soins_bio: r[9],
      repas: r[10], bistro: r[11], salaires_soins: r[17], commissions: r[18], pourboires_verses: r[19], total_paye: r[20] };
  });
  var paie = lignes_(ss, 'Paie', 'A2:I400').filter(function (r) { return r[0] && r[1]; }).map(function (r) {
    return { mois: r[0], personne: r[1], jours: r[2], salaire: r[3], soins: r[4], ajustement: r[5], commission: r[6], pourboires: r[7], total: r[8] };
  });
  var jours = lignes_(ss, 'Journal', 'A2:Z800').filter(function (r) { return r[0]; }).map(function (r) {
    return { date: jour_(r[0]), clients: r[3], soins: r[4], carbon: r[16], ankhora: r[17], soins_bio: r[18], repas: r[19], bistro: r[20], autres: r[21], ventes_nettes: r[25] };
  });
  var historique = lignes_(ss, 'Historique Square', 'A2:H80').filter(function (r) { return r[0]; }).map(function (r) {
    return { mois: r[0], libelle: r[1], ventes: r[2], ventes_nettes: r[3], remplace: r[7] };
  });
  var enLigne = lignes_(ss, 'Ventes en ligne Ankhora', 'A2:D80').filter(function (r) { return r[0]; }).map(function (r) {
    return { mois: r[0], libelle: r[1], montant: r[2], detail: r[3] };
  });
  var rep = UrlFetchApp.fetch(ADRESSE + '?cle=' + encodeURIComponent(cleDuRapport_(ss)), {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    payload: JSON.stringify({ maj: new Date().toISOString(), mensuel: mensuel, paie: paie, jours: jours, historique: historique, en_ligne: enLigne })
  });
  Logger.log(rep.getResponseCode() + ' ' + rep.getContentText());
  if (rep.getResponseCode() !== 200) throw new Error('Envoi refusé : ' + rep.getResponseCode());
}
