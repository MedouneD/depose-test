// depose.js — logique d'envoi de la page de TEST (étape B), version 2. Aucun habillage ici : l'apparence est dans
// style.css, la structure dans index.html, l'empreinte du code dans config.js. On peut refaire le design sans toucher
// à ce fichier, à condition de garder ces identifiants d'éléments (le « contrat » entre la page et la logique) :
//   ecranCode, code, valider, msgCode            écran du code d'accès
//   ecranDepot, docs, medias, envoyer            écran de dépôt (deux champs fichier, un bouton)
//   choixDocs, choixMedias, compteur             listes des fichiers choisis (ul) et compteur
//   etat, liste, resultats, places, version      zones d'affichage
//   classes CSS posées par la logique : cache, fichier, barre, ok, ko, info, diag, retirer
//
// Version 2 (2026-12-03), après le premier essai sur iPhone :
//  - CORRIGÉ : l'adresse de session était abîmée (« &session_crd= » encodé en « %26session_crd%3D ») ; Google
//    répondait 404 à la pré-vérification, sans autorisation CORS, et Safari ne montrait qu'un « code 0 ».
//  - En-tête X-GUploader-No-308 : Google répond 200 + « X-HTTP-Status-Code-Override: 308 » au lieu d'un vrai 308,
//    que les navigateurs peuvent prendre pour une redirection.
//  - Chaque morceau est d'abord lu en mémoire : une erreur de lecture du fichier est affichée comme telle.
//  - Diagnostic lisible : lecture du fichier / réseau ou autorisation (statut 0) / réponse HTTP de Google.
//  - Chaque choix de fichiers s'ajoute à une liste visible, avec un bouton pour retirer et un compteur.
'use strict';
const VERSION = '2';
const EMPREINTE_CODE = (window.DEPOSE_CONFIG || {}).empreinteCode;   // SHA-256 du code (config.js), jamais le code
const MORCEAU = 8 * 1024 * 1024;                  // 8 Mio, multiple de 256 Kio comme l'exige Drive
const ESSAIS_MAX = 25;                            // nouvelles tentatives par fichier après une coupure
const PREFIXE = 'depose.v2.';                     // nouvelle mémoire : la v1 avait retenu des adresses abîmées

function lireLien(fragment) {                     // « #<base64url de {b, p:[ids], a:[ids]}> »
  const brut = (fragment || '').replace(/^#/, '');
  if (!brut) return null;
  const json = decodeURIComponent(escape(atob(brut.replace(/-/g, '+').replace(/_/g, '/'))));
  const d = JSON.parse(json);
  // L'identifiant est recollé TEL QUEL : il contient « &session_crd=… », qu'il ne faut surtout pas encoder.
  const adresse = (id) => (id.startsWith('https://') ? id : d.b + id);
  return { prod: (d.p || []).map(adresse), arrivee: (d.a || []).map(adresse), cree: d.t || '' };
}

function prochainOctet(range, fin) {              // « bytes=0-8388607 » -> 8388608 ; sans Range -> valeur connue
  const m = /bytes=0-(\d+)/.exec(range || '');
  return m ? Number(m[1]) + 1 : fin;
}

const memoire = {                                   // ce que le téléphone retient entre deux ouvertures de la page
  lire(k, d) { try { const v = JSON.parse(localStorage.getItem(PREFIXE + k)); return v === null ? d : v; } catch (e) { return d; } },
  ecrire(k, v) { try { localStorage.setItem(PREFIXE + k, JSON.stringify(v)); } catch (e) { /* mode privé */ } },
};

function cleFichier(f) { return f.name + '|' + f.size; }   // pas lastModified : iOS le change à chaque sélection

function attribuer(f, liste, sessions) {          // une session par fichier, retrouvée si on renvoie le même fichier
  const affect = memoire.lire('affectations', {});
  const k = liste + '|' + cleFichier(f);
  if (affect[k]) return affect[k];
  const prises = new Set(Object.values(affect).map((x) => x.url));
  const libre = sessions[liste].find((u) => !prises.has(u));
  if (!libre) return null;
  affect[k] = { url: libre, decale: 0, fini: false };
  memoire.ecrire('affectations', affect);
  return affect[k];
}
function noter(f, liste, champs) {
  const affect = memoire.lire('affectations', {});
  Object.assign(affect[liste + '|' + cleFichier(f)], champs);
  memoire.ecrire('affectations', affect);
}

// Lit un morceau du fichier en mémoire AVANT de l'envoyer : si iOS ne peut plus le lire (fichier iCloud non
// téléchargé, autorisation perdue), on le dit, au lieu d'un échec réseau muet.
async function lireMorceau(f, debut, fin) {
  try {
    return { octets: await f.slice(debut, fin + 1).arrayBuffer() };
  } catch (e) {
    return { erreur: `lecture du fichier impossible (${e && e.name ? e.name : 'erreur'}${e && e.message ? ' : ' + e.message : ''})` };
  }
}

// Une requête vers Google. Rend toujours un objet : statut « logique » (308 si Google dit « incomplet »),
// et un diagnostic lisible quand ça échoue.
function requete(methode, url, entetes, corps, surProgres) {
  return new Promise((ok) => {
    const x = new XMLHttpRequest();
    try {
      x.open(methode, url);
      for (const [k, v] of Object.entries(entetes)) x.setRequestHeader(k, v);
    } catch (e) {
      ok({ statut: -1, diagnostic: 'requête refusée par le navigateur avant l\'envoi : ' + e.message }); return;
    }
    if (surProgres) x.upload.onprogress = (e) => surProgres(e.loaded);
    x.onload = () => {
      const surcharge = x.getResponseHeader('X-HTTP-Status-Code-Override');
      const statut = surcharge ? Number(surcharge) : x.status;
      ok({ statut, range: x.getResponseHeader('Range'), texte: x.responseText,
        diagnostic: statut >= 400 ? `Google a répondu ${statut} : ${(x.responseText || '').slice(0, 160)}` : '' });
    };
    x.onerror = () => ok({ statut: 0, diagnostic: 'réseau coupé, ou réponse refusée par Safari (autorisation CORS)' });
    x.ontimeout = () => ok({ statut: 0, diagnostic: 'délai dépassé (2 minutes sans réponse)' });
    x.onabort = () => ok({ statut: 0, diagnostic: 'envoi interrompu par le navigateur (écran verrouillé, page en arrière-plan ?)' });
    x.timeout = 120000;
    x.send(corps);
  });
}
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const NO308 = { 'X-GUploader-No-308': 'yes' };

async function etatSession(url, taille) {          // demande à Drive où il en est (reprise après coupure)
  const r = await requete('PUT', url, { ...NO308, 'Content-Range': 'bytes */' + taille }, null);
  if (r.statut === 200 || r.statut === 201) return { fini: true, drive: JSON.parse(r.texte || '{}') };
  if (r.statut === 308) return { fini: false, decale: r.range ? prochainOctet(r.range, 0) : null };
  return { erreur: r.diagnostic || ('statut ' + r.statut), statut: r.statut };
}

async function envoyer(f, liste, sessions, ui) {
  const a = attribuer(f, liste, sessions);
  if (!a) { ui.fin('ko', 'plus de session de test libre'); return false; }
  if (a.fini && a.drive) { ui.fin('ok', 'déjà envoyé', a.drive); return true; }
  let decale = a.decale || 0, essais = 0;
  const attendre = async (diag) => {
    essais++;
    ui.info(`essai ${essais}/${ESSAIS_MAX} — ${diag}`);
    await pause(Math.min(30000, 2000 * essais));
  };
  while (essais <= ESSAIS_MAX) {
    if (essais > 0 || decale > 0) {               // reprise : on redemande l'état à Drive
      const e = await etatSession(a.url, f.size);
      if (e.fini) { noter(f, liste, { fini: true, drive: e.drive }); ui.fin('ok', 'terminé', e.drive); return true; }
      if (e.erreur) {
        if (e.statut === 404 || e.statut === 410) { ui.fin('ko', 'session expirée ou inconnue : ' + e.erreur); return false; }
        await attendre('état de l\'envoi illisible : ' + e.erreur); continue;
      }
      if (e.decale !== null) decale = e.decale;
    }
    const fin = Math.min(decale + MORCEAU, f.size) - 1;
    const m = await lireMorceau(f, decale, fin);
    if (m.erreur) { await attendre(m.erreur); continue; }
    const r = await requete('PUT', a.url, { ...NO308, 'Content-Range': `bytes ${decale}-${fin}/${f.size}` }, m.octets,
      (n) => ui.progres(decale + n, f.size));
    if (r.statut === 308) {
      decale = r.range ? prochainOctet(r.range, fin + 1) : fin + 1;
      noter(f, liste, { decale });
      ui.progres(decale, f.size);
      continue;
    }
    if (r.statut === 200 || r.statut === 201) {
      const drive = JSON.parse(r.texte || '{}');
      noter(f, liste, { fini: true, drive, decale: f.size });
      ui.fin('ok', 'terminé', drive);
      return true;
    }
    if (r.statut === 404 || r.statut === 410) { ui.fin('ko', 'session expirée ou inconnue : ' + r.diagnostic); return false; }
    await attendre(r.diagnostic || ('statut ' + r.statut));
  }
  ui.fin('ko', 'abandon après ' + ESSAIS_MAX + ' essais : choisir à nouveau le même fichier pour reprendre');
  return false;
}

function taille(o) { return o >= 1048576 ? (o / 1048576).toFixed(1) + ' Mo' : Math.max(1, Math.round(o / 1024)) + ' Ko'; }

// ---- sélection cumulative : chaque choix s'ajoute ; un bouton retire un fichier ; un compteur
const selection = { prod: [], arrivee: [] };
function ajouter(liste, fichiers) {
  for (const f of fichiers) if (!selection[liste].some((g) => cleFichier(g) === cleFichier(f))) selection[liste].push(f);
}
function retirer(liste, i) { selection[liste].splice(i, 1); }
function compter() {
  const n = selection.prod.length + selection.arrivee.length;
  return n === 0 ? 'Aucun fichier choisi' : n === 1 ? '1 fichier prêt à envoyer' : n + ' fichiers prêts à envoyer';
}

function afficherSelection() {
  for (const [liste, id] of [['prod', 'choixDocs'], ['arrivee', 'choixMedias']]) {
    const ul = document.getElementById(id);
    ul.textContent = '';
    selection[liste].forEach((f, i) => {
      const li = document.createElement('li');
      const nom = document.createElement('span'); nom.textContent = f.name + ' — ' + taille(f.size);
      const b = document.createElement('button'); b.type = 'button'; b.className = 'retirer'; b.textContent = 'Retirer';
      b.onclick = () => { retirer(liste, i); afficherSelection(); };
      li.append(nom, b); ul.appendChild(li);
    });
  }
  document.getElementById('compteur').textContent = compter();
}

function ligneUi(f) {
  const d = document.createElement('div'); d.className = 'fichier';
  d.innerHTML = '<div></div><div class="barre"><div></div></div><div class="info"></div><div class="diag"></div>';
  d.children[0].textContent = f.name + ' (' + taille(f.size) + ')';
  document.getElementById('liste').appendChild(d);
  return {
    progres(n, t) { d.querySelector('.barre > div').style.width = Math.min(100, (100 * n) / t).toFixed(1) + '%'; d.children[2].textContent = taille(n) + ' / ' + taille(t); },
    info(t) { d.children[3].textContent = t; },
    fin(sorte, texte, drive) {
      d.children[2].textContent = texte; d.children[2].className = sorte;
      const tr = document.createElement('tr');
      const recu = drive && drive.size ? Number(drive.size) : null;
      const egal = recu === f.size;
      tr.innerHTML = '<td></td><td></td><td></td><td></td>';
      tr.children[0].textContent = f.name + (drive && drive.name ? ' → ' + drive.name : '');
      tr.children[1].textContent = f.size + ' o';
      tr.children[2].textContent = recu === null ? '—' : recu + ' o' + (drive.mimeType ? ' (' + drive.mimeType + ')' : '');
      tr.children[3].textContent = recu === null ? '✗' : egal ? '✓' : '≠';
      tr.children[3].className = egal ? 'ok' : 'ko';
      document.getElementById('resultats').appendChild(tr);
    },
  };
}

async function empreinte(t) {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

(function demarrer() {
  if (typeof document === 'undefined' || !document.getElementById) return;   // tests hors navigateur
  document.getElementById('version').textContent = VERSION;
  let sessions;
  try { sessions = lireLien(location.hash); } catch (e) { sessions = null; }
  if (sessions) memoire.ecrire('sessions', sessions); else sessions = memoire.lire('sessions', null);
  const ecranCode = document.getElementById('ecranCode'), ecranDepot = document.getElementById('ecranDepot');
  if (!sessions) { document.getElementById('msgCode').textContent = 'Lien incomplet : ouvrir le lien reçu, en entier.'; return; }
  const ouvrir = () => {
    ecranCode.classList.add('cache'); ecranDepot.classList.remove('cache');
    const prises = Object.keys(memoire.lire('affectations', {})).length;
    document.getElementById('places').textContent = `Sessions de test : ${sessions.prod.length} documents, ${sessions.arrivee.length} photos et vidéos ; ${prises} déjà attribuées. Ouvertes le ${sessions.cree}, valables une semaine.`;
    afficherSelection();
  };
  if (memoire.lire('codeOk', '') === EMPREINTE_CODE) ouvrir();
  document.getElementById('valider').onclick = async () => {
    if (await empreinte(document.getElementById('code').value.trim()) === EMPREINTE_CODE) { memoire.ecrire('codeOk', EMPREINTE_CODE); ouvrir(); }
    else document.getElementById('msgCode').textContent = 'Code incorrect.';
  };
  for (const [id, liste] of [['docs', 'prod'], ['medias', 'arrivee']]) {
    const champ = document.getElementById(id);
    champ.onchange = () => { ajouter(liste, [...champ.files]); champ.value = ''; afficherSelection(); };
  }
  document.getElementById('envoyer').onclick = async () => {
    const bouton = document.getElementById('envoyer');
    const fichiers = selection.prod.map((f) => [f, 'prod']).concat(selection.arrivee.map((f) => [f, 'arrivee']));
    if (!fichiers.length) { document.getElementById('etat').textContent = 'Choisir au moins un fichier.'; return; }
    bouton.disabled = true;
    const debut = Date.now();
    document.getElementById('etat').textContent = 'Envoi en cours : garder la page ouverte.';
    for (const [f, liste] of fichiers) {
      if (await envoyer(f, liste, sessions, ligneUi(f))) selection[liste] = selection[liste].filter((g) => g !== f);
    }
    afficherSelection();
    document.getElementById('etat').textContent = `Terminé en ${Math.round((Date.now() - debut) / 1000)} s.`;
    bouton.disabled = false;
  };
})();
