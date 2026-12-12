// ==UserScript==
// @name         Zenchef vers Kik Planif'
// @namespace    kik-planif
// @version      1.6
// @description  Relève les couverts réservés dans ZenchefOS et les envoie au planning
// @author       Kik Planif'
// @match        https://app.zenchef.com/*
// @match        https://*.zenchef.com/*
// @grant        GM_xmlhttpRequest
// @connect      firebasedatabase.app
// @connect      firebaseio.com
// @run-at       document-start
// ==/UserScript==

(function(){
"use strict";

/* ====================================================================
   RÉGLAGES — la seule partie à modifier
   ==================================================================== */
const CFG = {
  base:   "https://towerdefense-c303b-default-rtdb.europe-west1.firebasedatabase.app",
  noeud:  "planning",      // même nœud que dans Mon établissement
  secret: "",              // à remplir seulement si vos règles exigent un secret
  seuilSoir: 16*60+30,     // bascule midi / soir, en minutes
  jours: 21,               // nombre de jours balayés à partir d'aujourd'hui
  horizon: 60,             // ignore les réservations au-delà de 60 jours
  attente: 2500,           // délai avant envoi, pour grouper les appels
  pause: 400,              // délai entre deux jours balayés, pour ménager Zenchef
  pauseClic: 1500          // délai après un clic sur la flèche, le temps du chargement
};

/* ====================================================================
   CAPTURE DES RÉPONSES DE ZENCHEF
   Le script n'ouvre rien et ne clique nulle part : il écoute les
   données que la page reçoit déjà pour s'afficher.
   ==================================================================== */
const CLE_DATE  = /^(date|day|jour|booking_date|reservation_date|date_time|datetime|start|start_date|startDate)$/i;
const CLE_HEURE = /^(time|hour|heure|booking_time|start_time|startTime|slot|arrival|arrival_time)$/i;
const CLE_CVT   = /^(guests|pax|nb_guests|nbguests|covers|couverts|people|persons|nb_persons|nbpersons|seats|party_size|partysize|nb_couverts|nbcouverts)$/i;
const CLE_STATUT= /^(status|state|etat|statut|booking_status)$/i;
const CLE_ID    = /^(id|_id|uuid|booking_id|reservation_id|ref|reference)$/i;

const ANNULE = /cancel|annul|refus|declin|no[_\s-]?show|absent|deleted|waiting|attente|pending/i;
const DANGER = /mutation|create|update|delete|cancel|insert|remove|save/i;
const ISO    = /\d{4}-\d{2}-\d{2}/g;

const vues    = new Map();   // identifiant -> réservation
const balayes = new Set();   // jours effectivement interrogés, zéros compris
let modele = null;           // requête type, apprise en observant la page
let brutes = [], rejouees = [], tEnvoi = null, derniere = null, enCours = false, balayeFait = false;
let dernierJson = 0;     // horodatage de la dernière réponse JSON reçue
let modeParcours = false;  // vrai quand seul le parcours de l'écran fonctionne

function estDate(v){ return typeof v==="string" && /^\d{4}-\d{2}-\d{2}/.test(v); }
function heureDe(v){
  if(typeof v!=="string") return null;
  const m = v.match(/(\d{1,2}):(\d{2})/);
  return m ? String(m[1]).padStart(2,"0")+":"+m[2] : null;
}
const pad = n => String(n).padStart(2,"0");
const ymd = d => d.getFullYear()+"-"+pad(d.getMonth()+1)+"-"+pad(d.getDate());
function jourPlus(n){ const d=new Date(); d.setHours(0,0,0,0); d.setDate(d.getDate()+n); return ymd(d); }

/* Date portée par un objet, éventuellement transmise à ses enfants
   (certaines réponses groupent les réservations sous un objet « jour »). */
function dateDe(o){
  for(const [k,v] of Object.entries(o))
    if(CLE_DATE.test(k) && estDate(v)) return v.slice(0,10);
  return null;
}

/* Reconnaît un objet « réservation ». Exige une heure : sans elle, on ne
   saurait pas la rattacher au midi ou au soir, et c'est aussi ce qui
   distingue une réservation d'une ligne de statistiques journalières. */
function lire(o, dateCtx){
  if(!o || typeof o!=="object" || Array.isArray(o)) return null;
  let date=null, heure=null, cvt=null, statut="", id=null;
  for(const [k,v] of Object.entries(o)){
    if(v===null || v===undefined) continue;
    if(date===null && CLE_DATE.test(k) && estDate(v)){ date=v.slice(0,10); if(!heure) heure=heureDe(v); }
    if(heure===null && CLE_HEURE.test(k)) heure=heureDe(v);
    if(cvt===null && CLE_CVT.test(k) && typeof v==="number" && v>=0 && v<500) cvt=v;
    if(!statut && CLE_STATUT.test(k) && typeof v==="string") statut=v;
    if(id===null && CLE_ID.test(k) && (typeof v==="string"||typeof v==="number")) id=String(v);
  }
  if(!date) date = dateCtx || null;
  if(!date || cvt===null || heure===null) return null;
  /* un identifiant ou un statut : c'est ce qui sépare une réservation
     d'un simple créneau de disponibilité, qui n'en a ni l'un ni l'autre */
  if(id===null && !statut) return null;
  return {id: id || (date+"|"+heure+"|"+cvt), date, heure, cvt, statut};
}

function fouiller(n, trouve, prof, dateCtx){
  if(prof>7 || !n || typeof n!=="object") return;
  if(Array.isArray(n)){ for(const x of n) fouiller(x, trouve, prof+1, dateCtx); return; }
  const r = lire(n, dateCtx);
  if(r) trouve.push(r);
  const ctx = dateDe(n) || dateCtx;
  for(const v of Object.values(n)) if(v && typeof v==="object") fouiller(v, trouve, prof+1, ctx);
}

/* Traite une réponse. `req` décrit la requête qui l'a produite ; si elle
   contient des réservations, elle devient le modèle à rejouer. */
function traiter(texte, req, silencieux){
  if(!texte || texte.length<20 || texte.length>4000000) return 0;
  let j; try{ j = JSON.parse(texte); }catch(e){ return 0; }
  dernierJson = Date.now();
  const trouve = [];
  fouiller(j, trouve, 0, null);
  if(!trouve.length) return 0;

  if(req && req.url){
    brutes.unshift({url:String(req.url).slice(0,160), quand:new Date().toLocaleTimeString("fr-FR"),
                    n:trouve.length, extrait:JSON.stringify(trouve.slice(0,3))});
    brutes = brutes.slice(0,8);
    if(!silencieux) apprendre(req);
  }

  const auj = new Date(); auj.setHours(0,0,0,0);
  for(const r of trouve){
    const d = new Date(r.date+"T00:00:00");
    if(isNaN(d) || (d-auj)/86400000 < -1 || (d-auj)/86400000 > CFG.horizon) continue;
    vues.set(r.id, r);
  }
  if(!silencieux) programmer();
  majPanneau();
  return trouve.length;
}

/* Retient la requête comme modèle si elle porte une date et qu'elle est
   sans effet de bord : on ne rejoue qu'une lecture. */
function apprendre(req){
  const sujet = String(req.url) + " " + String(req.body||"");
  if(!ISO.test(sujet)) { ISO.lastIndex=0; return; }
  ISO.lastIndex = 0;
  const m = (req.methode||"GET").toUpperCase();
  if(m !== "GET" && (m !== "POST" || DANGER.test(String(req.body||"")))) return;
  if(!modele || (modele.url !== req.url)) etat("Requête apprise, balayage possible");
  modele = {url:String(req.url), methode:m, body:req.body||null};
  if(!balayeFait){ balayeFait = true; setTimeout(()=>balayer(false), 1500); }
}

/* --- interception de fetch --- */
const fetchOrigine = window.fetch;
window.fetch = function(...a){
  const p = fetchOrigine.apply(this, a);
  let url="", methode="GET", body=null;
  try{
    if(a[0] && typeof a[0]==="object" && a[0].url){ url=a[0].url; methode=a[0].method||"GET"; }
    else { url=String(a[0]||""); }
    if(a[1]){ methode=a[1].method||methode; if(typeof a[1].body==="string") body=a[1].body; }
  }catch(e){}
  p.then(rep=>{
    try{
      const t = rep.headers.get("content-type")||"";
      if(t.includes("json")) rep.clone().text().then(x=>traiter(x,{url,methode,body},false)).catch(()=>{});
    }catch(e){}
  }).catch(()=>{});
  return p;
};

/* --- interception de XMLHttpRequest --- */
const ouvrirOrigine  = XMLHttpRequest.prototype.open;
const envoyerOrigine = XMLHttpRequest.prototype.send;
XMLHttpRequest.prototype.open = function(m,u){ this.__kpU=u; this.__kpM=m; return ouvrirOrigine.apply(this, arguments); };
XMLHttpRequest.prototype.send = function(b){
  const corps = typeof b==="string" ? b : null;
  this.addEventListener("load", ()=>{
    try{ traiter(this.responseText, {url:this.__kpU, methode:this.__kpM, body:corps}, false); }catch(e){}
  });
  return envoyerOrigine.apply(this, arguments);
};

/* ====================================================================
   BALAYAGE : rejouer la requête apprise pour chaque jour
   ==================================================================== */
function pourDate(txt, d){
  if(!txt) return txt;
  return String(txt).replace(ISO, d);
}

/* Nombre de dates écrites dans un texte. On compte les occurrences et non
   les valeurs distinctes : une vue d'une seule journée demandée à une API
   de plage porte deux fois la même date (date_begin et date_end), ce qui
   signale quand même une plage. */
function nbDates(txt){
  ISO.lastIndex = 0;
  return ((String(txt||"")).match(ISO) || []).length;
}
function aUnePlage(){
  return nbDates(modele.url) >= 2 || nbDates(modele.body) >= 2;
}

/* Remplace la première occurrence par `debut`, la dernière par `fin`,
   et laisse les éventuelles dates du milieu en place. */
function pourPlage(txt, debut, fin){
  if(!txt) return txt;
  const n = nbDates(txt);
  if(n < 2) return txt;
  let i = 0;
  ISO.lastIndex = 0;
  return String(txt).replace(ISO, m => { i++; return i===1 ? debut : (i===n ? fin : m); });
}

/* Une réponse qui couvre réellement une plage contient plusieurs jours. */
function joursDansTexte(txt){
  ISO.lastIndex = 0;
  return new Set((txt.match(ISO)||[]).filter(d=>d>=jourPlus(0) && d<=jourPlus(CFG.jours))).size;
}

async function balayer(manuel){
  if(enCours) return;
  enCours = true;
  if(!modele){
    /* Aucune requête datée repérée : seul le parcours de l'écran peut aider. */
    modeParcours = true;
    await parcourir();
    enCours = false;
    return;
  }
  const total = CFG.jours;
  let vus = 0, rates = 0;
  rejouees = [];

  /* 1re tentative : une seule requête sur toute la plage. */
  if(aUnePlage()){
    const debut = jourPlus(0), fin = jourPlus(total-1);
    etat("Demande des "+total+" jours en une fois");
    try{
      const url = pourPlage(modele.url, debut, fin);
      const opt = {method:modele.methode, credentials:"include", headers:{}};
      if(modele.body){ opt.body = pourPlage(modele.body, debut, fin);
                       opt.headers["Content-Type"] = "application/json"; }
      const rep = await fetchOrigine(url, opt);
      if(rep.ok){
        const txt = await rep.text();
        const n = joursDansTexte(txt);
        rejouees.push({mode:"plage", de:debut, a:fin, joursDistincts:n, extrait:txt.slice(0,500)});
        if(n >= 2){
          traiter(txt, {url}, true);
          for(let i=0;i<total;i++) balayes.add(jourPlus(i));
          enCours = false;
          etat("Plage reçue · "+total+" jours en une requête");
          envoyer(false);
          return;
        }
      }
    }catch(e){}
    etat("Plage refusée, passage jour par jour");
  }

  /* 2e tentative : un jour après l'autre. */
  for(let i=0; i<total; i++){
    const d = jourPlus(i);
    etat("Balayage "+(i+1)+"/"+total+" · "+d.slice(8)+"/"+d.slice(5,7));
    try{
      const url = pourDate(modele.url, d);
      const opt = {method:modele.methode, credentials:"include", headers:{}};
      if(modele.body){ opt.body = pourDate(modele.body, d);
                       opt.headers["Content-Type"] = "application/json"; }
      const rep = await fetchOrigine(url, opt);
      if(rep.ok){
        const txt = await rep.text();
        /* Zenchef peut ignorer la date qu'on lui passe et renvoyer la
           journée affichée à l'écran. Sans cette vérification, on
           inscrirait 0 couvert sur des jours qui n'ont jamais été lus. */
        const repond = txt.indexOf(d) >= 0;
        if(rejouees.length < 3) rejouees.push({jour:d, repondPourCeJour:repond, extrait:txt.slice(0,500)});
        if(repond){ vus += traiter(txt, {url}, true); balayes.add(d); }
        else rates++;
      } else rates++;
    }catch(e){ rates++; }
    majPanneau();
    await new Promise(r=>setTimeout(r, CFG.pause));
  }
  if(rates > total/2){
    /* La date ne passe ni par l'URL ni par le corps : on parcourt l'écran. */
    etat("La date est interne à Zenchef · parcours des jours");
    modeParcours = true;
    await parcourir();
    enCours = false;
    return;
  }
  enCours = false;
  etat("Balayage fini · "+balayes.size+" jours"+(rates?" · "+rates+" sans réponse":""));
  envoyer(false);
}

/* ====================================================================
   DERNIER RECOURS : PARCOURIR LES JOURS DANS L'INTERFACE
   Quand la date vit dans l'état interne de l'application et non dans la
   requête, la rejouer ne sert à rien. On clique alors la flèche « jour
   suivant », et Zenchef émet lui-même la bonne requête, qu'on capte.
   ==================================================================== */
const dormir = ms => new Promise(r=>setTimeout(r, ms));
const MOIS = [["janv"],["févr","fevr"],["mars"],["avr"],["mai"],["juin"],
              ["juil"],["août","aout"],["sept"],["oct"],["nov"],["déc","dec"]];

/* L'élément le plus court qui affiche une date en toutes lettres. */
function elementDate(){
  const re = /(lun|mar|mer|jeu|ven|sam|dim)[a-z]*\.?\s+\d{1,2}\s+[a-zéû]/i;
  let meilleur = null;
  for(const e of document.querySelectorAll("button,span,div,a,p,h1,h2,h3")){
    if(e.children.length > 2) continue;
    const t = (e.textContent||"").trim();
    if(t.length < 6 || t.length > 44) continue;
    if(!re.test(t)) continue;
    if(!meilleur || t.length < meilleur.textContent.trim().length) meilleur = e;
  }
  return meilleur;
}

/* « sam. 12 déc. » devient 2026-12-12. L'année est déduite : l'interface
   ne l'affiche pas, et une date très en arrière appartient à l'an prochain. */
function dateAffichee(){
  const e = elementDate(); if(!e) return null;
  const t = e.textContent.trim().toLowerCase();
  const m = t.match(/(\d{1,2})\s+([a-zéûô]+)/);
  if(!m) return null;
  const jour = +m[1], mot = m[2].replace(/\./g,"");
  let mois = -1;
  MOIS.forEach((noms,i)=>{ if(noms.some(n=>mot.startsWith(n.slice(0,3)) && mot.startsWith(n.slice(0,4))||mot.startsWith(n))) mois = i; });
  if(mois < 0) MOIS.forEach((noms,i)=>{ if(noms.some(n=>mot.startsWith(n.slice(0,3)))) mois = i; });
  if(mois < 0) return null;
  const auj = new Date(); auj.setHours(0,0,0,0);
  let d = new Date(auj.getFullYear(), mois, jour);
  if((d - auj)/86400000 < -300) d = new Date(auj.getFullYear()+1, mois, jour);
  if((d - auj)/86400000 >  300) d = new Date(auj.getFullYear()-1, mois, jour);
  return isNaN(d) ? null : ymd(d);
}

/* Les petits boutons alignés avec la date : les flèches sont parmi eux.
   `cote` vaut "droite" pour le jour suivant, "gauche" pour le précédent. */
function candidatsFleche(cote){
  const z = elementDate(); if(!z) return [];
  const rz = z.getBoundingClientRect();
  const out = [];
  let p = z.parentElement;
  for(let i=0; i<5 && p; i++, p = p.parentElement){
    for(const b of p.querySelectorAll("button,[role=button],a,svg,i")){
      const r = b.getBoundingClientRect();
      if(r.width < 8 || r.width > 72 || r.height < 8) continue;
      if(Math.abs((r.top+r.bottom)/2 - (rz.top+rz.bottom)/2) > 34) continue;
      if(cote === "droite" ? r.left < rz.right - 4 : r.right > rz.left + 4) continue;
      const el = b.closest("button,[role=button],a") || b;
      if(!out.includes(el)) out.push(el);
    }
    if(out.length) break;
  }
  out.sort((a,b)=>a.getBoundingClientRect().left - b.getBoundingClientRect().left);
  return cote === "droite" ? out : out.reverse();   // la flèche est la plus proche de la date
}

const ecartJours = (a,b) => Math.round((new Date(b+"T00:00:00") - new Date(a+"T00:00:00"))/86400000);
const echap = () => document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}));

/* Essaie les candidats et retient celui qui décale la date d'un jour dans
   le sens voulu. Les autres sont annulés en refermant ce qu'ils ont ouvert. */
async function trouverFleche(cote){
  const pas = cote === "droite" ? 1 : -1;
  for(const c of candidatsFleche(cote)){
    const avant = dateAffichee();
    if(!avant) return null;
    try{ c.click(); }catch(e){ continue; }
    await dormir(1000);
    echap();
    const apres = dateAffichee();
    if(apres && ecartJours(avant, apres) === pas) return c;
  }
  return null;
}

/* Attend qu'une réponse JSON arrive après le clic. Sans réponse, le jour
   n'est pas marqué comme lu : pas de zéro inventé. */
async function attendreReponse(depuis, max){
  const t0 = Date.now();
  while(Date.now() - t0 < max){
    if(dernierJson > depuis) { await dormir(250); return true; }
    await dormir(120);
  }
  return false;
}

/* Ramène l'écran sur `cible`, quel que soit l'endroit où on se trouve. */
async function ramener(cible, suiv, prec){
  for(let garde=0; garde<60; garde++){
    const ici = dateAffichee();
    if(!ici) return false;
    const e = ecartJours(cible, ici);
    if(e === 0) return true;
    const b = e > 0 ? prec : suiv;
    if(!b) return false;
    b.click();
    await dormir(600);
  }
  return false;
}

async function parcourir(){
  const depart = dateAffichee();
  if(!depart){ etat("Date introuvable à l'écran · cliquez sur Diag.", true); return false; }

  etat("Repérage des flèches");
  const suiv = await trouverFleche("droite");
  const prec = await trouverFleche("gauche");
  if(!suiv){
    await ramener(depart, suiv, prec);
    etat("Flèche « jour suivant » introuvable · cliquez sur Diag.", true);
    return false;
  }
  await ramener(depart, suiv, prec);

  balayes.add(depart);
  for(let i = 1; i < CFG.jours; i++){
    const avant = dateAffichee(), t = Date.now();
    suiv.click();
    await attendreReponse(t, CFG.pauseClic + 2500);
    const apres = dateAffichee();
    if(!apres || apres === avant) break;            // l'interface ne suit plus
    if(dernierJson > t) balayes.add(apres);
    etat("Parcours des jours " + (i+1) + "/" + CFG.jours + " · " + apres.slice(8) + "/" + apres.slice(5,7));
    majPanneau();
    await dormir(150);
  }

  const revenu = await ramener(depart, suiv, prec);
  etat(revenu ? "Parcours fini · " + balayes.size + " jours"
              : "Parcours fini · remettez l'écran sur le bon jour", !revenu);
  envoyer(false);
  return true;
}

/* ====================================================================
   AGRÉGATION ET ENVOI
   ==================================================================== */
const minutes = h => { const [a,b]=h.split(":").map(Number); return (a||0)*60+(b||0); };

function agreger(){
  const out = {};
  for(const d of balayes) out[d] = {midi:0, soir:0, annulees:0};  // zéros assumés
  for(const r of vues.values()){
    (out[r.date] ||= {midi:0, soir:0, annulees:0});
    if(ANNULE.test(r.statut)){ out[r.date].annulees++; continue; }
    out[r.date][minutes(r.heure) >= CFG.seuilSoir ? "soir" : "midi"] += r.cvt;
  }
  return out;
}

function charge(){
  const a = agreger(), maj = Date.now(), corps = {};
  for(const [d,v] of Object.entries(a))
    corps[d] = {midi:{n:v.midi, src:"zenchef", maj}, soir:{n:v.soir, src:"zenchef", maj}};
  return corps;
}

function envoyer(manuel){
  const corps = charge();
  if(!Object.keys(corps).length){ if(manuel) etat("Rien de détecté pour le moment"); return; }
  const url = CFG.base.replace(/\/+$/,"") + "/" + CFG.noeud + "/couverts.json"
            + (CFG.secret ? "?auth="+encodeURIComponent(CFG.secret) : "");
  const fini = (ok,msg)=>{
    derniere = new Date();
    etat(ok ? "Envoyé à "+derniere.toLocaleTimeString("fr-FR") : "Échec : "+msg, !ok);
    majPanneau();
  };
  if(typeof GM_xmlhttpRequest === "function"){
    GM_xmlhttpRequest({
      method:"PATCH", url, data: JSON.stringify(corps),
      headers:{"Content-Type":"application/json"},
      onload: r => fini(r.status>=200 && r.status<300, r.status+" "+String(r.responseText||"").slice(0,120)),
      onerror: () => fini(false,"réseau")
    });
  } else {
    fetchOrigine(url,{method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify(corps)})
      .then(r=>fini(r.ok, r.status+"")).catch(e=>fini(false,e.message));
  }
}

function programmer(){
  clearTimeout(tEnvoi);
  tEnvoi = setTimeout(()=>envoyer(false), CFG.attente);
}

/* ====================================================================
   PETIT PANNEAU DE CONTRÔLE
   ==================================================================== */
let boite, ligneEtat;
function etat(t, erreur){
  if(ligneEtat){ ligneEtat.textContent = t; ligneEtat.style.color = erreur ? "#c0392b" : "#2f8f5b"; }
}
function majPanneau(){
  if(!boite) return;
  const a = agreger();
  const jours = Object.keys(a).sort().slice(0,31);
  boite.querySelector(".kp-n").textContent =
    vues.size + " réservation" + (vues.size>1?"s":"") + (balayes.size?" · "+balayes.size+" jours":"");
  boite.querySelector(".kp-liste").innerHTML = jours.length
    ? jours.map(d=>{
        const v=a[d], [,m,j]=d.split("-");
        return `<div class="kp-l"><span>${j}/${m}</span><b>${v.midi}</b><b>${v.soir}</b></div>`;
      }).join("")
    : '<div class="kp-vide">Ouvrez le cahier de réservations</div>';
  const bb = boite.querySelector(".kp-bal");
  if(bb){ bb.disabled = enCours || !modele; bb.textContent = enCours ? "..." : "Balayer"; }
}
function panneau(){
  if(document.getElementById("kp-boite")) return;
  const s = document.createElement("style");
  s.textContent = `
  #kp-boite{position:fixed;right:14px;bottom:14px;z-index:2147483000;width:228px;
    font:12px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;
    background:#fff;color:#233043;border:1px solid #c3ced8;border-radius:9px;
    box-shadow:0 8px 24px rgba(12,22,32,.22);overflow:hidden}
  #kp-boite .kp-t{display:flex;align-items:center;gap:7px;padding:8px 10px;background:#e8763f;color:#fff;font-weight:650}
  #kp-boite .kp-t span{flex:1}
  #kp-boite .kp-t button{background:rgba(255,255,255,.22);border:none;color:#fff;border-radius:4px;
    width:20px;height:20px;cursor:pointer;font-size:13px;line-height:1}
  #kp-boite .kp-c{padding:9px 10px}
  #kp-boite .kp-n{font-weight:650;display:block;margin-bottom:6px}
  #kp-boite .kp-ent{display:flex;justify-content:space-between;font-size:9.5px;color:#8496a6;
    font-weight:650;padding-bottom:3px;border-bottom:1px solid #dde3e9;margin-bottom:3px}
  #kp-boite .kp-l{display:flex;justify-content:space-between;padding:2px 0;font-variant-numeric:tabular-nums}
  #kp-boite .kp-l b{width:34px;text-align:right}
  #kp-boite .kp-liste{max-height:168px;overflow:auto}
  #kp-boite .kp-vide{color:#8496a6;padding:6px 0}
  #kp-boite .kp-e{font-size:10.5px;margin-top:7px;min-height:14px}
  #kp-boite .kp-b{display:flex;gap:5px;margin-top:8px}
  #kp-boite .kp-b button{flex:1;border:1px solid #c3ced8;background:#fff;border-radius:5px;
    padding:5px 3px;cursor:pointer;font-size:11px;color:#233043}
  #kp-boite .kp-b button.p{background:#e8763f;border-color:#e8763f;color:#fff;font-weight:600}
  #kp-boite .kp-b button:disabled{opacity:.45;cursor:default}
  #kp-boite.kp-plie .kp-c{display:none}`;
  document.documentElement.appendChild(s);

  boite = document.createElement("div");
  boite.id = "kp-boite";
  boite.innerHTML = `
    <div class="kp-t"><span>Kik Planif'</span>
      <button class="kp-plier" title="Replier">–</button></div>
    <div class="kp-c">
      <span class="kp-n">0 réservation</span>
      <div class="kp-ent"><span>Jour</span><span>Midi</span><span>Soir</span></div>
      <div class="kp-liste"></div>
      <div class="kp-e"></div>
      <div class="kp-b">
        <button class="p kp-bal" disabled>Balayer</button>
        <button class="kp-env">Envoyer</button>
        <button class="kp-diag">Diag.</button>
      </div>
    </div>`;
  document.body.appendChild(boite);
  ligneEtat = boite.querySelector(".kp-e");
  boite.querySelector(".kp-plier").onclick = ()=>boite.classList.toggle("kp-plie");
  boite.querySelector(".kp-bal").onclick  = ()=>balayer(true);
  boite.querySelector(".kp-env").onclick  = ()=>envoyer(true);
  boite.querySelector(".kp-diag").onclick = ()=>{
    const r = {modele, reponsesVues: brutes, reponsesRejouees: rejouees,
               totalReservations: vues.size, joursBalayes:[...balayes],
               exemple:[...vues.values()].slice(0,5), agrege: agreger()};
    console.log("%cKik Planif' — diagnostic", "font-weight:bold;color:#e8763f", r);
    navigator.clipboard?.writeText(JSON.stringify(r,null,1)).then(
      ()=>etat("Diagnostic copié, collez-le dans la conversation"),
      ()=>etat("Diagnostic dans la console (F12)"));
  };
  majPanneau();
}

if(document.readyState==="loading")
  document.addEventListener("DOMContentLoaded", panneau);
else panneau();

/* balayage et renvoi réguliers, la page restant ouverte la journée */
let tourMinute = 0;
setInterval(()=>{
  tourMinute++;
  /* Le parcours fait défiler l'écran de Zenchef : on l'espace à une heure.
     Les autres modes restent sur dix minutes. */
  if(modeParcours){ if(tourMinute % 6 === 0) balayer(false); }
  else if(modele) balayer(false);
  else if(vues.size) envoyer(false);
}, 10*60*1000);

window.__kikPlanif = {vues, balayes, agreger, charge, envoyer, balayer, get modele(){return modele;}, brutes, CFG};
})();
