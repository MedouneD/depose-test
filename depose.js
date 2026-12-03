// depose.js — logique d'envoi de la page de TEST (étape B). Aucun habillage ici : l'apparence est dans style.css,
// la structure dans index.html, l'empreinte du code dans config.js. On peut refaire le design sans toucher à ce fichier,
// à condition de garder ces identifiants d'éléments (le « contrat » entre la page et la logique) :
//   ecranCode, code, valider, msgCode       écran du code d'accès
//   ecranDepot, docs, medias, envoyer       écran de dépôt (deux champs fichier, un bouton)
//   etat, liste, resultats, places          zones d'affichage (état général, progression par fichier, tableau, sessions)
//   classes CSS utilisées par la logique : cache (masquer), fichier, barre, ok, ko, info
'use strict';
// ---------------------------------------------------------------------------------------------------------------
// Page de TEST de l'étape B. Les fichiers partent du téléphone DIRECTEMENT vers Google Drive, par des sessions
// d'envoi par morceaux ouvertes à l'avance par n8n (exécution manuelle). n8n ne voit jamais les fichiers.
// Les adresses des sessions arrivent dans la partie « # » du lien : elle n'est jamais envoyée au serveur de la page.
// ---------------------------------------------------------------------------------------------------------------
const EMPREINTE_CODE = (window.DEPOSE_CONFIG || {}).empreinteCode;   // SHA-256 du code (config.js), jamais le code
const MORCEAU = 8 * 1024 * 1024;                  // 8 Mio, multiple de 256 Kio comme l'exige Drive
const ESSAIS_MAX = 40;                            // nouvelles tentatives par fichier après une coupure

function lireLien(fragment) {                     // « #<base64url de {b, p:[ids], a:[ids]}> »
  const brut = (fragment || '').replace(/^#/, '');
  if (!brut) return null;
  const json = decodeURIComponent(escape(atob(brut.replace(/-/g, '+').replace(/_/g, '/'))));
  const d = JSON.parse(json);
  const adresse = (id) => (id.startsWith('https://') ? id : d.b + encodeURIComponent(id));
  return { prod: (d.p || []).map(adresse), arrivee: (d.a || []).map(adresse), cree: d.t || '' };
}

function prochainOctet(range, fin) {              // « bytes=0-8388607 » -> 8388608 ; sans Range -> valeur connue
  const m = /bytes=0-(\d+)/.exec(range || '');
  return m ? Number(m[1]) + 1 : fin;
}

const memoire = {                                   // ce que le téléphone retient entre deux ouvertures de la page
  lire(k, d) { try { return JSON.parse(localStorage.getItem('depose.' + k)) ?? d; } catch (e) { return d; } },
  ecrire(k, v) { try { localStorage.setItem('depose.' + k, JSON.stringify(v)); } catch (e) { /* mode privé */ } },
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

function requete(methode, url, entetes, corps, surProgres) {
  return new Promise((ok) => {
    const x = new XMLHttpRequest();
    x.open(methode, url);
    for (const [k, v] of Object.entries(entetes)) x.setRequestHeader(k, v);
    if (surProgres) x.upload.onprogress = (e) => surProgres(e.loaded);
    x.onload = () => ok({ statut: x.status, range: x.getResponseHeader('Range'), texte: x.responseText });
    x.onerror = () => ok({ statut: 0 });
    x.ontimeout = () => ok({ statut: 0 });
    x.timeout = 120000;
    x.send(corps);
  });
}
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function etatSession(url, taille) {          // demande à Drive où il en est (reprise après coupure)
  const r = await requete('PUT', url, { 'Content-Range': 'bytes */' + taille }, null);
  if (r.statut === 200 || r.statut === 201) return { fini: true, drive: JSON.parse(r.texte || '{}') };
  if (r.statut === 308) return { fini: false, decale: r.range ? prochainOctet(r.range, 0) : null, rangeLisible: !!r.range };
  return { erreur: r.statut };
}

async function envoyer(f, liste, sessions, ui) {
  const a = attribuer(f, liste, sessions);
  if (!a) { ui.fin('ko', 'plus de session de test libre'); return; }
  if (a.fini && a.drive) { ui.fin('ok', 'déjà envoyé', a.drive); return; }
  let decale = a.decale || 0, essais = 0, rangeVu = null;
  while (essais <= ESSAIS_MAX) {
    if (essais > 0 || decale > 0) {               // reprise : on redemande l'état à Drive
      const e = await etatSession(a.url, f.size);
      if (e.fini) { noter(f, liste, { fini: true, drive: e.drive }); ui.fin('ok', 'terminé', e.drive); return; }
      if (e.erreur !== undefined) { essais++; ui.info(`coupure (code ${e.erreur}), nouvel essai ${essais}…`); await pause(Math.min(30000, 2000 * essais)); continue; }
      rangeVu = e.rangeLisible;
      if (e.decale !== null) decale = e.decale;
    }
    const fin = Math.min(decale + MORCEAU, f.size) - 1;
    const r = await requete('PUT', a.url, { 'Content-Range': `bytes ${decale}-${fin}/${f.size}` }, f.slice(decale, fin + 1),
      (n) => ui.progres(decale + n, f.size));
    if (r.statut === 308) {
      decale = r.range ? prochainOctet(r.range, fin + 1) : fin + 1;
      if (r.range) rangeVu = true;
      noter(f, liste, { decale });
      ui.progres(decale, f.size);
      continue;
    }
    if (r.statut === 200 || r.statut === 201) {
      const drive = JSON.parse(r.texte || '{}');
      noter(f, liste, { fini: true, drive, decale: f.size });
      ui.fin('ok', 'terminé' + (rangeVu === false ? ' (Range non lisible)' : ''), drive);
      return;
    }
    essais++;
    ui.info(`coupure (code ${r.statut}), nouvel essai ${essais}…`);
    await pause(Math.min(30000, 2000 * essais));
  }
  ui.fin('ko', 'abandon après ' + ESSAIS_MAX + ' essais : renvoyer le même fichier pour reprendre');
}

function taille(o) { return o >= 1048576 ? (o / 1048576).toFixed(1) + ' Mo' : Math.round(o / 1024) + ' Ko'; }

function ligneUi(f) {
  const d = document.createElement('div'); d.className = 'fichier';
  d.innerHTML = '<div></div><div class="barre"><div></div></div><div class="info"></div>';
  d.children[0].textContent = f.name + ' (' + taille(f.size) + ')';
  document.getElementById('liste').appendChild(d);
  return {
    progres(n, t) { d.querySelector('.barre > div').style.width = Math.min(100, (100 * n) / t).toFixed(1) + '%'; d.children[2].textContent = taille(n) + ' / ' + taille(t); },
    info(t) { d.children[2].textContent = t; },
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
  let sessions;
  try { sessions = lireLien(location.hash); } catch (e) { sessions = null; }
  if (sessions) memoire.ecrire('sessions', sessions); else sessions = memoire.lire('sessions', null);
  const ecranCode = document.getElementById('ecranCode'), ecranDepot = document.getElementById('ecranDepot');
  if (!sessions) { document.getElementById('msgCode').textContent = 'Lien incomplet : ouvrir le lien reçu, en entier.'; return; }
  const ouvrir = () => {
    ecranCode.classList.add('cache'); ecranDepot.classList.remove('cache');
    const prises = Object.keys(memoire.lire('affectations', {})).length;
    document.getElementById('places').textContent = `Sessions de test : ${sessions.prod.length} documents, ${sessions.arrivee.length} photos et vidéos ; ${prises} déjà attribuées. Ouvertes le ${sessions.cree}, valables une semaine.`;
  };
  if (memoire.lire('codeOk', '') === EMPREINTE_CODE) ouvrir();
  document.getElementById('valider').onclick = async () => {
    if (await empreinte(document.getElementById('code').value.trim()) === EMPREINTE_CODE) { memoire.ecrire('codeOk', EMPREINTE_CODE); ouvrir(); }
    else document.getElementById('msgCode').textContent = 'Code incorrect.';
  };
  document.getElementById('envoyer').onclick = async () => {
    const bouton = document.getElementById('envoyer');
    const fichiers = [...document.getElementById('docs').files].map((f) => [f, 'prod'])
      .concat([...document.getElementById('medias').files].map((f) => [f, 'arrivee']));
    if (!fichiers.length) { document.getElementById('etat').textContent = 'Choisir au moins un fichier.'; return; }
    bouton.disabled = true;
    const debut = Date.now();
    document.getElementById('etat').textContent = 'Envoi en cours : garder la page ouverte.';
    for (const [f, liste] of fichiers) await envoyer(f, liste, sessions, ligneUi(f));
    document.getElementById('etat').textContent = `Terminé en ${Math.round((Date.now() - debut) / 1000)} s.`;
    bouton.disabled = false;
  };
})();
