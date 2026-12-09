// Gabarits HTML (marque Ankhora : Carbon, Basalt, Ember, Source Serif 4 / Source Sans 3).
'use strict';

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const CSS = `
:root{--c:#1A1714;--b:#2C2724;--e:#C57B4E;--l:#D9CDBB;--st:#7A716A;--s:#ECE4D7;--bg:#FAF7F2}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--b);font:16px/1.6 'Source Sans 3',Arial,sans-serif;-webkit-font-smoothing:antialiased}
a{color:var(--c);text-underline-offset:3px}
h1,h2,h3{font-family:'Source Serif 4',Georgia,serif;font-weight:400;color:var(--c);margin:0 0 12px;line-height:1.15}
h1{font-size:clamp(32px,5vw,48px)}h2{font-size:26px}h3{font-size:20px}
.top{background:var(--c);color:var(--s);padding:18px 20px;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}
.top a{color:var(--s);text-decoration:none;font-size:14px;letter-spacing:.12em;text-transform:uppercase}
.top b{font-family:'Source Serif 4',Georgia,serif;font-weight:400;font-size:22px;letter-spacing:.2em;text-transform:uppercase}
.top nav{display:flex;gap:18px;flex-wrap:wrap}
.cherche{flex:1;max-width:420px;display:flex;align-items:center;gap:10px;border:1px solid #4A423C;background:#241E1A;padding:0 14px;color:var(--l)}
.cherche:focus-within{border-color:var(--e)}
.cherche input{flex:1;background:transparent;border:0;color:#fff;font:16px 'Source Sans 3',Arial,sans-serif;padding:11px 0;outline:none;min-width:0}
.cherche input::placeholder{color:#9C9087}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
.res-sec{margin-top:36px}
.filtres{display:flex;gap:8px;flex-wrap:wrap;margin:18px 0}
.filtres a{border:1px solid var(--l);background:#fff;padding:8px 14px;font-size:13px;letter-spacing:.06em;text-decoration:none;color:var(--b)}
.filtres a.on{background:var(--c);color:#fff;border-color:var(--c)}
.filtres a b{font-weight:600;margin-left:6px}
.st{display:inline-block;font-size:12px;font-weight:600;letter-spacing:.06em;padding:3px 8px;border:1px solid var(--l);white-space:nowrap}
.st--a_reserver{border-color:var(--e);color:#8A4A22;background:#FBF1EA}.st--reserve{border-color:#7FA58A;color:#2F5D3D;background:#EEF5F0}
.st--rabais{border-color:#B9A6D6;color:#4E3A73;background:#F4F0FA}.st--expire,.st--annule{color:var(--st);background:#F3EFEA}
details.gerer summary{cursor:pointer;font-size:13px;letter-spacing:.08em;text-transform:uppercase;font-weight:600;color:var(--c)}
details.gerer form{margin-top:10px;display:grid;gap:8px;min-width:220px}
.cl-etats{border:1px solid var(--l);margin:0 0 24px}.cl-etats legend{padding:0 6px}
.cl-etat{display:flex;align-items:center;gap:12px;padding:12px 0;border-bottom:1px solid var(--s);font-family:'Source Serif 4',Georgia,serif;font-size:19px;color:var(--c);cursor:pointer}
.cl-etat input{width:20px;height:20px;accent-color:var(--e);margin:0}
.map{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:12px}
.tscroll{overflow-x:auto;-webkit-overflow-scrolling:touch}.tscroll table{min-width:640px}
@media (max-width:700px){.cherche{order:3;max-width:none;flex-basis:100%}}
.wrap{max-width:980px;margin:0 auto;padding:36px 20px 64px}
.lbl{font-size:12px;letter-spacing:.18em;text-transform:uppercase;font-weight:600;color:var(--st);margin:0 0 8px}
.card{background:#fff;border:1px solid var(--l);padding:24px;margin:0 0 16px}
.muted{color:var(--st);font-size:14px}
label{display:block;font-size:14px;font-weight:600;margin:14px 0 6px;color:var(--c)}
input,select,textarea{width:100%;padding:12px 14px;border:1px solid var(--l);background:#fff;font:16px 'Source Sans 3',Arial,sans-serif;color:var(--c)}
input[type=checkbox]{width:auto;margin-right:8px}
.btn{display:inline-block;background:var(--c);color:#fff;border:1px solid var(--c);padding:14px 22px;font:600 13px/1 'Source Sans 3',Arial,sans-serif;letter-spacing:.14em;text-transform:uppercase;cursor:pointer;text-decoration:none;margin-top:16px}
.btn--line{background:#fff;color:var(--c)}
.btn--sm{padding:8px 12px;margin:0;font-size:11px}
.err{background:#fff;border-left:3px solid #B3261E;padding:12px 16px;margin:0 0 16px}
.ok{background:#fff;border-left:3px solid var(--e);padding:12px 16px;margin:0 0 16px}
.grid{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:6px}
.grid .h{font-size:12px;text-align:center;color:var(--st);text-transform:uppercase;letter-spacing:.1em}
.day{background:#fff;border:1px solid var(--l);min-height:58px;padding:6px;font-size:14px;display:flex;flex-direction:column;justify-content:space-between}
.day small{font-size:11px;color:var(--st)}
.day.off{background:transparent;border-color:transparent;color:#bdb3a7}
.day.full{background:#F1ECE4;color:#9A9087}
button.day{cursor:pointer;text-align:left;font:inherit;color:var(--c)}
button.day:hover{border-color:var(--c)}
.month{margin:0 0 28px}
table{width:100%;border-collapse:collapse;background:#fff;border:1px solid var(--l)}
th,td{text-align:left;padding:10px 12px;border-bottom:1px solid var(--l);font-size:15px;vertical-align:top}
th{font-size:12px;letter-spacing:.12em;text-transform:uppercase;color:var(--st);font-weight:600}
.pill{display:inline-block;font-size:12px;padding:3px 9px;border:1px solid var(--l);background:var(--bg);margin:2px 4px 2px 0}
.pill--e{border-color:var(--e);color:var(--e)}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin:0 0 20px}
.stat{background:#fff;border:1px solid var(--l);padding:16px}
.stat b{display:block;font-family:'Source Serif 4',Georgia,serif;font-weight:400;font-size:32px;color:var(--c)}
.strip{display:flex;gap:6px;overflow-x:auto;padding-bottom:6px;margin:0 0 20px}
.strip a{flex:0 0 auto;min-width:78px;background:#fff;border:1px solid var(--l);padding:8px;text-decoration:none;font-size:13px;text-align:center}
.strip a.cur{background:var(--c);color:#fff;border-color:var(--c)}
.strip a.warn{border-color:var(--e)}
.th-jours{display:grid;grid-template-columns:repeat(7,minmax(84px,1fr));gap:8px;margin-top:14px;overflow-x:auto}
.th-jour{display:flex;flex-direction:column;gap:4px;text-align:center;font-size:15px}
.th-m{font-size:13px;color:#777;margin-top:4px}
.th-sel{padding:8px 6px;font-size:15px}
.th-bas{display:flex;flex-wrap:wrap;gap:24px;align-items:flex-end;margin-top:12px}
@media (max-width:700px){.th-jours{grid-template-columns:repeat(4,minmax(70px,1fr))}}
.strip a.debut{border-left:3px solid var(--c)}
.strip .mois{display:block;font-size:10px;text-transform:uppercase;letter-spacing:.08em;opacity:.7}
.nova-a{margin-top:6px;padding:8px 10px;border-left:3px solid #C57B4E;background:#FBF7F1}.nova-f{margin:6px 0 0}.nova-l{display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:6px}.nova-l select{width:auto;min-width:150px;margin:0}
.row2{display:grid;grid-template-columns:1fr 1fr;gap:0 16px}
@media (max-width:640px){.row2{grid-template-columns:1fr}.wrap{padding:24px 16px 48px}.day{min-height:48px;padding:4px;font-size:13px}th,td{padding:8px}}
`;

const CDN = 'https://cdn.shopify.com/s/files/1/0705/4894/7114/files/';
const LOGO = CDN + 'Logo-Ankhora-blanc.png?v=1778054146&width=440';
const MARQUE = CDN + 'Logo-Ankhora-blanc_1.png?v=1778054036';
const PHOTOS = {
  clarte: 'ak-ankhora-etat-clarte.jpg', energie: 'ak-ankhora-etat-energie.jpg', calme: 'ak-ankhora-etat-calme.jpg',
  recuperation: 'ak-ankhora-etat-recuperation.jpg', performance: 'ak-ankhora-etat-performance.jpg',
  pyramide: 'ak-ankhora-pyramide-hd.jpg', terrasse: 'ak-ankhora-terrasse.jpg', bienetre: 'ak-Ankhora-Bien-etre.jpg',
};
const ETATS = { 'Clarté mentale': 'clarte', 'Recharge & Vitalité': 'energie', 'Calme & Régulation': 'calme', 'Ancrage & Équilibre': 'recuperation', 'Optimisation & Performance': 'performance' };
function photo(cle) { return CDN + (PHOTOS[cle] || PHOTOS.pyramide) + '?width=1800'; }
function photoEtat(etat, defaut) { return photo(ETATS[etat] || defaut || 'pyramide'); }

const CSS_CLIENT = `
body.cl{background:#F6F1EA}
.cl .top{position:absolute;left:0;right:0;top:0;z-index:3;background:transparent;padding:22px 28px}
.cl .top img{display:block;height:26px;width:auto}
.cl-hero{position:relative;min-height:340px;display:flex;align-items:flex-end;color:#fff;background:#1A1714 center/cover no-repeat}
.cl-hero:before{content:"";position:absolute;inset:0;background:linear-gradient(180deg,rgba(26,23,20,.55) 0%,rgba(26,23,20,.25) 45%,rgba(26,23,20,.85) 100%)}
.cl-hero__in{position:relative;z-index:1;max-width:980px;width:100%;margin:0 auto;padding:110px 20px 44px}
.cl-hero .lbl{color:#E6D9C6}
.cl-hero h1{color:#fff;font-size:clamp(36px,6vw,60px);margin:6px 0 10px}
.cl-hero p.sub{font-family:'Source Serif 4',Georgia,serif;font-style:italic;font-size:19px;color:#ECE4D7;margin:0;max-width:620px}
.cl-hero .rule{display:block;width:44px;height:1px;background:#C57B4E;margin:14px 0 0}
.cl-steps{display:flex;gap:0;max-width:980px;margin:-22px auto 0;padding:0 20px;position:relative;z-index:2}
.cl-steps ol{display:flex;flex-wrap:wrap;gap:6px;list-style:none;margin:0;padding:10px;background:#fff;border-radius:999px;box-shadow:0 10px 30px rgba(26,23,20,.12)}
.cl-steps li{font-size:12px;letter-spacing:.14em;text-transform:uppercase;font-weight:600;color:#7A716A;padding:8px 14px;border-radius:999px}
.cl-steps li.on{background:#1A1714;color:#fff}
.cl-steps li.ok{color:#C57B4E}
.cl .wrap{padding-top:34px}
.cl .card{border:0;border-radius:18px;box-shadow:0 12px 34px rgba(26,23,20,.08);padding:28px}
.cl .btn{border-radius:999px;padding:16px 28px;transition:transform .15s,background .2s}
.cl .btn:hover{background:#2C2724;transform:translateY(-1px)}
.cl .btn--line:hover{background:#fff}
.cl input,.cl select{border-radius:12px;padding:14px 16px}
.cl .ok,.cl .err{border-radius:14px}
.cl .ok{border-left-color:#C57B4E;box-shadow:0 8px 24px rgba(26,23,20,.06)}
.cl .month{background:#fff;border-radius:18px;padding:22px 20px 20px;box-shadow:0 12px 34px rgba(26,23,20,.07)}
.cl .month h3{text-transform:capitalize;margin-bottom:16px}
.cl .grid{gap:8px}
.cl .day{border-radius:14px;border-color:#E6DCCD;min-height:66px;transition:transform .15s,border-color .15s,box-shadow .15s}
.cl button.day{background:#fff;position:relative}
.cl button.day:after{content:"";position:absolute;top:10px;right:10px;width:6px;height:6px;border-radius:50%;background:#C57B4E;opacity:.75}
.cl button.day:hover{border-color:#1A1714;transform:translateY(-2px);box-shadow:0 8px 18px rgba(26,23,20,.1)}
.cl .day small.peu{color:#C57B4E;font-weight:600}
.cl .day.full{background:#EFE8DE;border-color:transparent;color:#A9A097}
.cl .day.off{color:#C9BFB3}
.cl-item{display:grid;grid-template-columns:150px 1fr;gap:22px;align-items:center}
.cl-item__img{width:150px;height:150px;border-radius:14px;background:#1A1714 center/cover no-repeat}
.cl-tags{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0 4px;padding:0;list-style:none}
.cl-tags li{font-size:14px;padding:6px 12px;border-radius:999px;background:#F6F1EA;color:#1A1714}
.cl-tags li.e{background:#F3E6DC;color:#8A4F2C}
.cl-foot{background:#1A1714;color:#C9BBA8;text-align:center;padding:44px 20px 40px;margin-top:40px;font-size:14px}
.cl-foot img{height:34px;width:auto;margin:0 auto 14px;display:block;opacity:.9}
.cl-foot p{margin:4px 0}
.cl-foot .tag{font-family:'Source Serif 4',Georgia,serif;font-style:italic;font-size:17px;color:#ECE4D7}
.cl-foot a{color:#ECE4D7}
@media (max-width:640px){.cl-hero{min-height:280px}.cl-hero__in{padding:96px 16px 36px}.cl-item{grid-template-columns:1fr}.cl-item__img{width:100%;height:170px}.cl .day{min-height:52px;border-radius:10px}.cl button.day:after{top:6px;right:6px}.cl .month{padding:16px 10px}.cl-steps li{padding:6px 10px;font-size:11px}.cl .grid{grid-template-columns:repeat(7,minmax(0,1fr));gap:4px}.cl .day{min-width:0;padding:4px 3px;font-size:13px}.cl .day small:not(.peu){display:none}.cl .day small.peu{font-size:9px;line-height:1.1}}
`;

const CSS_AVIS = `
.avis{position:fixed;right:20px;bottom:20px;z-index:50;display:flex;flex-direction:column;gap:10px;max-width:360px}
.avis a{display:block;text-decoration:none;background:#1A1714;color:#ECE4D7;border-radius:16px;padding:16px 18px 16px 18px;box-shadow:0 16px 40px rgba(26,23,20,.35);border-left:4px solid #C57B4E;animation:avis .35s ease-out}
.avis a b{display:block;font-family:'Source Serif 4',Georgia,serif;font-weight:400;font-size:19px;color:#fff;margin:2px 0 4px}
.avis a small{display:block;font-size:11px;letter-spacing:.16em;text-transform:uppercase;color:#C57B4E}
.avis a span{display:block;font-size:14px;line-height:1.5}
.avis a em{display:block;font-style:normal;font-size:12px;letter-spacing:.12em;text-transform:uppercase;color:#fff;margin-top:8px}
@keyframes avis{from{transform:translateY(16px);opacity:0}to{transform:none;opacity:1}}
`;
// Avis « Nouvelle réservation » dans le tableau : vérifie chaque minute, retient la dernière vue dans ce navigateur
// Après un enregistrement, revenir au même endroit dans la page (au lieu du haut), et montrer le message en bas
const JS_POSITION = `<script>(function(){try{var k='ak_pos_'+location.pathname;document.addEventListener('submit',function(e){if(e.target&&e.target.method&&e.target.method.toLowerCase()==='post')sessionStorage.setItem(k,JSON.stringify({y:window.scrollY,t:Date.now()}));},true);
var v=JSON.parse(sessionStorage.getItem(k)||'null');sessionStorage.removeItem(k);if(v&&Date.now()-v.t<120000){window.scrollTo(0,v.y);var ok=document.querySelector('main .ok,main .err');if(ok){var d=document.createElement('div');d.textContent=ok.textContent;d.setAttribute('role','status');d.style.cssText='position:fixed;left:50%;bottom:96px;transform:translateX(-50%);background:#1A1714;color:#ECE4D7;padding:10px 18px;border-radius:999px;font-size:14px;z-index:9998;box-shadow:0 6px 20px rgba(0,0,0,.2)';document.body.appendChild(d);setTimeout(function(){d.remove();},3500);}}}catch(e){}})();</script>`;
const JS_AVIS = `<div class="avis" id="avis" aria-live="polite"></div><script>(function(){
var K='ak_avis_vu',titre=document.title,box=document.getElementById('avis');
function lire(){try{return Number(localStorage.getItem(K))||0}catch(e){return 0}}
function ecrire(v){try{localStorage.setItem(K,String(v))}catch(e){}}
function txt(s){var d=document.createElement('div');d.textContent=s==null?'':String(s);return d.innerHTML}
function voir(){var vu=lire();fetch('/equipe/nouveautes?depuis='+vu,{cache:'no-store'}).then(function(r){return r.json()}).then(function(j){
  if(!vu){ecrire(j.max);return}
  if(!j.nouvelles.length)return;
  j.nouvelles.forEach(function(n){var a=document.createElement('a');a.href='/equipe?date='+n.date;
    a.innerHTML='<small>Nouvelle réservation · '+txt(n.commande)+'</small><b>'+txt(n.nom_complet)+'</b><span>'+txt(n.parcours)+(n.etat?' · '+txt(n.etat):'')+'<br>'+txt(n.date_texte)+(n.espace?' · '+txt(n.espace):'')+(n.soins?'<br>Soin : '+txt(n.soins):'')+(n.repas?'<br>'+txt(n.repas):'')+'</span><em>Voir dans le tableau →</em>';
    a.addEventListener('click',function(){ecrire(j.max)});box.appendChild(a)});
  document.title='('+j.nouvelles.length+') '+titre;ecrire(j.max);
}).catch(function(){})}
voir();setInterval(voir,60000);})();</script>`;

const ETAPES = ['Votre parcours', 'Votre date', 'Votre repas', 'Confirmé'];

function page(title, body, { equipe = false, hero = null, etape = 0 } = {}) {
  if (!equipe && hero) {
    const steps = etape ? `<div class="cl-steps"><ol>${ETAPES.map((t, i) => `<li class="${i + 1 === etape ? 'on' : i + 1 < etape ? 'ok' : ''}">${i + 1 < etape ? '✓ ' : ''}${t}</li>`).join('')}</ol></div>` : '';
    return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · Ankhora</title><meta name="robots" content="noindex">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Source+Sans+3:wght@400;600&family=Source+Serif+4:ital,opsz,wght@0,8..60,400;1,8..60,400&display=swap">
<style>${CSS}${CSS_CLIENT}</style></head><body class="cl">
<header class="top"><a href="https://ankhora.care"><img src="${LOGO}" alt="Ankhora"></a><nav><a href="https://ankhora.care">Retour au site</a></nav></header>
<section class="cl-hero" style="background-image:url('${hero.img || photo('pyramide')}')"><div class="cl-hero__in">
  ${hero.eyebrow ? `<p class="lbl">${hero.eyebrow}</p>` : ''}<h1>${hero.title}</h1>${hero.sub ? `<p class="sub">${hero.sub}</p>` : ''}<span class="rule"></span></div></section>
${steps}<main class="wrap">${body}</main>
<footer class="cl-foot"><img src="${MARQUE}" alt=""><p class="tag">Ankhora rassemble ce que la vie disperse.</p>
<p>150, chemin Foster, Lac-Brome · <a href="tel:+14503240369">450 324-0369</a> · <a href="mailto:hello@ankhora.care">hello@ankhora.care</a></p></footer>
</body></html>`;
  }
  const nav = equipe
    ? `<form class="cherche" method="get" action="/equipe/recherche" role="search"><label for="q" class="sr">Rechercher</label><svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18"><circle cx="10.5" cy="10.5" r="6.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M15.5 15.5 21 21" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg><input id="q" name="q" type="search" placeholder="Commande, nom, courriel, téléphone" autocomplete="off"></form><nav><a href="/equipe">Journée</a><a href="/equipe/achats">Base de données</a><a href="/equipe/soins">Soins</a><a href="/equipe/cuisine">Cuisine</a><a href="/equipe/reglages">Réglages</a><a href="/equipe/deconnexion">Quitter</a></nav>`
    : `<nav><a href="https://ankhora.care">ankhora.care</a></nav>`;
  return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · Ankhora</title><meta name="robots" content="noindex">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Source+Sans+3:wght@400;600&family=Source+Serif+4:opsz,wght@8..60,400&display=swap">
<style>${CSS}${equipe ? CSS_AVIS : ''}</style></head><body><header class="top"><b>Ankhora</b>${nav}</header><main class="wrap">${body}</main>${equipe ? JS_AVIS + JS_POSITION : ''}</body></html>`;
}

module.exports = { esc, page, photo, photoEtat };
