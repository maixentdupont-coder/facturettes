/* Facturettes : photo de facture -> PDF façon scanner -> Dropbox (Facturettes/Société/Année) */
'use strict';

const VERSION = '1.2.0';

const COMPANIES = [
  { id: 'O2P',    label: 'O2P',                full: 'Orientation planification prestations', code: 'O2P',          keys: ['o2p', 'orientation'] },
  { id: 'CS',     label: 'Cercle social',      full: 'CS',                                    code: 'CS',           keys: ['cercle', 'cs'] },
  { id: 'OSTAL',  label: 'Ostal Distribution', full: '',                                      code: 'OSTAL',        keys: ['ostal'] },
  { id: 'QUIET',  label: 'Quietissimmo',       full: '',                                      code: 'QUIETISSIMMO', keys: ['quiet'] },
  { id: 'AVIB',   label: 'SNC AVIB',           full: '',                                      code: 'AVIB',         keys: ['avib'] },
  { id: 'AXUP',   label: 'aXup Patrimoine',    full: '',                                      code: 'AXUP',         keys: ['axup'] },
  { id: 'GATRIX', label: 'Gatrix',             full: '',                                      code: 'GATRIX',       keys: ['gatrix'] },
];

const CLIENTS_FILE = 'clients-facturettes.json';
const MAX_SIDE = 2400;      // taille max de l'image travaillée (px)
const DETECT_SIDE = 600;    // taille de l'image pour détecter les bords

/* ---------- Petits outils ---------- */
const $ = (id) => document.getElementById(id);
const norm = (s) => (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
  set(k, v) { localStorage.setItem(k, JSON.stringify(v)); },
  del(k) { localStorage.removeItem(k); },
};
function toast(msg, ms = 2500) {
  const t = $('toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.add('hidden'), ms);
}
function setStatus(el, msg, kind) { el.textContent = msg || ''; el.className = 'status' + (kind ? ' ' + kind : ''); }
function todayISO() { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); }

let settings = Object.assign({ appKey: '', baseFolder: '/Facturettes', mapping: {} }, store.get('fx_settings', {}));
function saveSettings() { store.set('fx_settings', settings); }

/* ---------- Dropbox ---------- */
const Dbx = {
  auth: store.get('fx_auth', null),
  connected() { return !!(this.auth && this.auth.refresh_token); },

  b64url(bytes) {
    let s = ''; bytes.forEach((b) => { s += String.fromCharCode(b); });
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  },
  async startAuth() {
    if (!settings.appKey) throw new Error("Collez d'abord la clé de l'app Dropbox.");
    const verifier = this.b64url(crypto.getRandomValues(new Uint8Array(48)));
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    store.set('fx_verifier', verifier);
    const p = new URLSearchParams({
      client_id: settings.appKey, response_type: 'code', code_challenge: this.b64url(digest),
      code_challenge_method: 'S256', token_access_type: 'offline',
    });
    return 'https://www.dropbox.com/oauth2/authorize?' + p.toString();
  },
  async token(params) {
    const r = await fetch('https://api.dropboxapi.com/oauth2/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(Object.assign({ client_id: settings.appKey }, params)).toString(),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error_description || j.error || ('Erreur Dropbox ' + r.status));
    return j;
  },
  async finishAuth(code) {
    const verifier = store.get('fx_verifier', null);
    if (!verifier) throw new Error("Cliquez d'abord sur « Ouvrir Dropbox pour autoriser ».");
    const j = await this.token({ code: code.trim(), grant_type: 'authorization_code', code_verifier: verifier });
    this.auth = { refresh_token: j.refresh_token, access_token: j.access_token, expires_at: Date.now() + (j.expires_in - 60) * 1000 };
    store.set('fx_auth', this.auth); store.del('fx_verifier');
  },
  logout() { this.auth = null; store.del('fx_auth'); },
  async accessToken(force) {
    if (!this.connected()) throw new Error("L'app n'est pas reliée à Dropbox (voir Réglages).");
    if (!force && this.auth.access_token && Date.now() < this.auth.expires_at) return this.auth.access_token;
    const j = await this.token({ grant_type: 'refresh_token', refresh_token: this.auth.refresh_token });
    this.auth.access_token = j.access_token; this.auth.expires_at = Date.now() + (j.expires_in - 60) * 1000;
    store.set('fx_auth', this.auth);
    return j.access_token;
  },
  headerJson(o) { // Dropbox-API-Arg doit être en ASCII
    return JSON.stringify(o).replace(/[\u007f-￿]/g, (c) => '\\u' + ('0000' + c.charCodeAt(0).toString(16)).slice(-4));
  },
  async call(url, opts) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const tok = await this.accessToken(attempt > 0);
      const headers = Object.assign({ Authorization: 'Bearer ' + tok }, opts.headers || {});
      const r = await fetch(url, Object.assign({}, opts, { headers }));
      if (r.status === 401 && attempt === 0) continue;
      return r;
    }
  },
  async rpc(endpoint, body) {
    const r = await this.call('https://api.dropboxapi.com/2/' + endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const txt = await r.text();
    let j = {}; try { j = JSON.parse(txt); } catch (e) { j = { error_summary: txt }; }
    if (!r.ok) { const e = new Error(j.error_summary || ('Erreur Dropbox ' + r.status)); e.status = r.status; e.summary = j.error_summary || ''; throw e; }
    return j;
  },
  async listFolders(path) {
    let j = await this.rpc('files/list_folder', { path });
    let entries = j.entries;
    while (j.has_more) { j = await this.rpc('files/list_folder/continue', { cursor: j.cursor }); entries = entries.concat(j.entries); }
    return entries.filter((e) => e['.tag'] === 'folder').map((e) => e.name).sort((a, b) => a.localeCompare(b, 'fr'));
  },
  async ensureFolder(path) {
    try { await this.rpc('files/create_folder_v2', { path, autorename: false }); }
    catch (e) { if (!(e.status === 409 && /path\/conflict/.test(e.summary))) throw e; }
  },
  async upload(path, blob, mode) {
    const r = await this.call('https://content.dropboxapi.com/2/files/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'Dropbox-API-Arg': this.headerJson({ path, mode: mode || 'add', autorename: true, mute: false }) },
      body: blob,
    });
    const txt = await r.text();
    if (!r.ok) throw new Error('Envoi refusé : ' + txt.slice(0, 200));
    return JSON.parse(txt);
  },
  async download(path) {
    const r = await this.call('https://content.dropboxapi.com/2/files/download', {
      method: 'POST', headers: { 'Dropbox-API-Arg': this.headerJson({ path }) },
    });
    if (r.status === 409) return null; // fichier absent
    if (!r.ok) throw new Error('Lecture impossible (' + r.status + ')');
    return r.text();
  },
};

/* ---------- Clients (autocomplétion) ---------- */
let knownClients = store.get('fx_clients', []);
function mergeClients(list) {
  const seen = new Map(knownClients.map((n) => [norm(n), n]));
  (list || []).forEach((n) => { n = (n || '').trim(); if (n && !seen.has(norm(n))) seen.set(norm(n), n); });
  knownClients = Array.from(seen.values()).sort((a, b) => a.localeCompare(b, 'fr'));
  store.set('fx_clients', knownClients);
}
async function pullClients() {
  try {
    const txt = await Dbx.download(settings.baseFolder.replace(/\/$/, '') + '/' + CLIENTS_FILE);
    if (txt) { const j = JSON.parse(txt); mergeClients(Array.isArray(j) ? j : j.clients); }
  } catch (e) { console.warn('clients', e); }
}
async function pushClients() {
  const blob = new Blob([JSON.stringify({ clients: knownClients }, null, 1)], { type: 'application/json' });
  await Dbx.upload(settings.baseFolder.replace(/\/$/, '') + '/' + CLIENTS_FILE, blob, 'overwrite');
}

/* ---------- OpenCV (détection des bords) ---------- */
let cvPromise = null;
let CV = null; // module OpenCV prêt (jamais renvoyé par une promesse : c'est un « thenable »)
function loadCv() {
  if (cvPromise) return cvPromise;
  cvPromise = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 30000);
    const done = (c) => { clearTimeout(timer); resolve(c); };
    const s = document.createElement('script');
    s.src = 'opencv.js'; s.async = true;
    s.onerror = () => done(false);
    s.onload = () => {
      let c = window.cv;
      if (!c) return done(false);
      const ready = (m) => { if (m && m.Mat) { CV = m; done(true); } else done(false); };
      if (c.Mat) return ready(c);
      if (typeof c.then === 'function') { c.then((m) => ready(m)); return; }
      c.onRuntimeInitialized = () => ready(c);
    };
    document.head.appendChild(s);
  });
  return cvPromise;
}

function orderCorners(pts) { // -> [haut-gauche, haut-droit, bas-droit, bas-gauche]
  const bySum = pts.slice().sort((a, b) => (a.x + a.y) - (b.x + b.y));
  const byDiff = pts.slice().sort((a, b) => (a.x - a.y) - (b.x - b.y));
  return [bySum[0], byDiff[3], bySum[3], byDiff[0]].map((p) => ({ x: p.x, y: p.y }));
}

function detectQuad(cv, canvas) {
  const W = canvas.width, H = canvas.height, total = W * H;
  const mats = [];
  const M = (m) => { mats.push(m); return m; };
  try {
    const src = M(cv.imread(canvas));
    const gray = M(new cv.Mat()); cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
    cv.GaussianBlur(gray, gray, new cv.Size(5, 5), 0);
    const edges = M(new cv.Mat()); cv.Canny(gray, edges, 30, 120);
    const k = M(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5)));
    cv.dilate(edges, edges, k);
    const contours = M(new cv.MatVector()); const hier = M(new cv.Mat());
    cv.findContours(edges, contours, hier, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
    let best = null, bestArea = 0, largest = -1, largestArea = 0;
    for (let i = 0; i < contours.size(); i++) {
      const c = contours.get(i);
      const a = cv.contourArea(c);
      if (a > largestArea) { largestArea = a; largest = i; }
      if (a > total * 0.12) {
        const approx = new cv.Mat();
        cv.approxPolyDP(c, approx, 0.02 * cv.arcLength(c, true), true);
        if (approx.rows === 4 && cv.isContourConvex(approx) && a > bestArea) {
          const d = approx.data32S; bestArea = a;
          best = [0, 1, 2, 3].map((j) => ({ x: d[j * 2], y: d[j * 2 + 1] }));
        }
        approx.delete();
      }
      c.delete();
    }
    if (!best && largest >= 0 && largestArea > total * 0.12) {
      const c = contours.get(largest);
      const rect = cv.minAreaRect(c);
      best = cv.RotatedRect.points(rect).map((p) => ({ x: Math.min(W, Math.max(0, p.x)), y: Math.min(H, Math.max(0, p.y)) }));
      c.delete();
    }
    return best ? orderCorners(best) : null;
  } catch (e) { console.warn('détection', e); return null; }
  finally { mats.forEach((m) => { try { m.delete(); } catch (e) { /* rien */ } }); }
}

function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }

function warpAndEnhance(cv, srcCanvas, corners, mode) {
  const [tl, tr, br, bl] = corners;
  const w = Math.max(50, Math.round(Math.max(dist(tl, tr), dist(bl, br))));
  const h = Math.max(50, Math.round(Math.max(dist(tl, bl), dist(tr, br))));
  const out = document.createElement('canvas');
  const mats = []; const M = (m) => { mats.push(m); return m; };
  try {
    const src = M(cv.imread(srcCanvas));
    const from = M(cv.matFromArray(4, 1, cv.CV_32FC2, [tl.x, tl.y, tr.x, tr.y, br.x, br.y, bl.x, bl.y]));
    const to = M(cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, w, 0, w, h, 0, h]));
    const T = M(cv.getPerspectiveTransform(from, to));
    const dst = M(new cv.Mat());
    cv.warpPerspective(src, dst, T, new cv.Size(w, h), cv.INTER_LINEAR, cv.BORDER_REPLICATE, new cv.Scalar());
    if (mode === 'bw') {
      // Effet scanner : on retire l'ombre et le fond, le papier devient blanc.
      const gray = M(new cv.Mat()); cv.cvtColor(dst, gray, cv.COLOR_RGBA2GRAY);
      const bg = M(new cv.Mat());
      const k = M(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(7, 7)));
      cv.dilate(gray, bg, k);
      cv.medianBlur(bg, bg, 21);
      const diff = M(new cv.Mat()); cv.absdiff(gray, bg, diff);
      cv.bitwise_not(diff, diff);
      cv.normalize(diff, diff, 0, 255, cv.NORM_MINMAX);
      // renforce un peu le contraste du texte
      diff.convertTo(diff, -1, 1.15, -25);
      cv.imshow(out, diff);
    } else {
      cv.imshow(out, dst);
    }
  } finally { mats.forEach((m) => { try { m.delete(); } catch (e) { /* rien */ } }); }
  return out;
}

function cropFallback(srcCanvas, corners) { // sans OpenCV : simple cadre droit
  const xs = corners.map((p) => p.x), ys = corners.map((p) => p.y);
  const x = Math.max(0, Math.min(...xs)), y = Math.max(0, Math.min(...ys));
  const w = Math.min(srcCanvas.width, Math.max(...xs)) - x, h = Math.min(srcCanvas.height, Math.max(...ys)) - y;
  const out = document.createElement('canvas'); out.width = Math.max(1, w); out.height = Math.max(1, h);
  out.getContext('2d').drawImage(srcCanvas, x, y, w, h, 0, 0, w, h);
  return out;
}

/* ---------- PDF (une image JPEG par page + tampon sur la 1re page) ---------- */
// Texte PDF en WinAnsi (accents français), écrit en hexadécimal.
const WIN = { '€': 0x80, '‚': 0x82, '„': 0x84, '…': 0x85, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '–': 0x96, '—': 0x97, 'Œ': 0x8C, 'œ': 0x9C, 'Ÿ': 0x9F };
function pdfHex(s) {
  let h = '';
  for (const ch of s) {
    let c = ch.charCodeAt(0);
    if (WIN[ch]) c = WIN[ch]; else if (c > 255 || (c >= 0x80 && c < 0xA0)) c = 0x3F;
    h += c.toString(16).padStart(2, '0');
  }
  return '<' + h + '>';
}
function wrapText(s, max) {
  const out = []; let line = '';
  s.split(/\s+/).forEach((w) => {
    if (!line) line = w; else if ((line + ' ' + w).length <= max) line += ' ' + w; else { out.push(line); line = w; }
  });
  if (line) out.push(line);
  return out;
}
// stamp : { title, lines: [] } -> opérations PDF dessinées dans une bande blanche sous la facture.
function stampOps(stamp, pageW, bandH) {
  const size = 15, titleSize = 18, lead = 20, pad = 16;
  const lines = [];
  stamp.lines.forEach((l) => wrapText(l, 44).forEach((x) => lines.push(x)));
  const longest = Math.max(stamp.title.length * titleSize * 0.6, ...lines.map((l) => l.length * size * 0.52));
  const w = Math.min(pageW - 40, longest + pad * 2), h = pad * 2 + titleSize + 6 + lines.length * lead;
  const cx = pageW / 2, cy = bandH / 2;
  const ang = -2.5 * Math.PI / 180, co = Math.cos(ang).toFixed(4), si = Math.sin(ang).toFixed(4);
  let o = 'q 1 0 0 1 ' + cx.toFixed(2) + ' ' + cy.toFixed(2) + ' cm ' + co + ' ' + si + ' ' + (-si) + ' ' + co + ' 0 0 cm\n';
  o += '0.12 0.31 0.55 RG 0.12 0.31 0.55 rg\n';
  o += '2.2 w ' + (-w / 2).toFixed(1) + ' ' + (-h / 2).toFixed(1) + ' ' + w.toFixed(1) + ' ' + h.toFixed(1) + ' re S\n';
  o += '0.8 w ' + (-w / 2 + 4).toFixed(1) + ' ' + (-h / 2 + 4).toFixed(1) + ' ' + (w - 8).toFixed(1) + ' ' + (h - 8).toFixed(1) + ' re S\n';
  let y = h / 2 - pad - titleSize + 2;
  o += 'BT /F2 ' + titleSize + ' Tf ' + (-w / 2 + pad).toFixed(1) + ' ' + y.toFixed(1) + ' Td ' + pdfHex(stamp.title) + ' Tj ET\n';
  y -= 6;
  lines.forEach((l) => { y -= lead; o += 'BT /F1 ' + size + ' Tf ' + (-w / 2 + pad).toFixed(1) + ' ' + y.toFixed(1) + ' Td ' + pdfHex(l) + ' Tj ET\n'; });
  return { ops: o + 'Q', h };
}

function buildPdf(images, stamp) {
  const enc = new TextEncoder();
  const parts = []; const offsets = []; let pos = 0;
  const add = (x) => { const b = typeof x === 'string' ? enc.encode(x) : x; parts.push(b); pos += b.length; };
  const obj = (n, body) => { offsets[n] = pos; add(n + ' 0 obj\n'); body(); add('\nendobj\n'); };
  const n = images.length; const first = 5; const count = first - 1 + n * 3;
  add('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
  obj(1, () => add('<< /Type /Catalog /Pages 2 0 R >>'));
  const kids = images.map((_, i) => (first + i * 3) + ' 0 R').join(' ');
  obj(2, () => add('<< /Type /Pages /Kids [' + kids + '] /Count ' + n + ' >>'));
  obj(3, () => add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'));
  obj(4, () => add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'));
  images.forEach((im, i) => {
    const pW = 595.28, iH = +(pW * im.h / im.w).toFixed(2);
    let band = 0, extra = '';
    if (i === 0 && stamp) { const s0 = stampOps(stamp, pW, 1000); band = Math.ceil(s0.h + 40); extra = '\n' + stampOps(stamp, pW, band).ops; }
    const pH = +(iH + band).toFixed(2);
    const pageN = first + i * 3, imgN = pageN + 1, cN = pageN + 2;
    obj(pageN, () => add('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + pW + ' ' + pH + '] /Resources << /XObject << /Im0 ' + imgN + ' 0 R >> /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ' + cN + ' 0 R >>'));
    obj(imgN, () => {
      add('<< /Type /XObject /Subtype /Image /Width ' + im.w + ' /Height ' + im.h + ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ' + im.bytes.length + ' >>\nstream\n');
      add(im.bytes); add('\nendstream');
    });
    const content = 'q ' + pW + ' 0 0 ' + iH + ' 0 ' + band + ' cm /Im0 Do Q' + extra;
    const cb = enc.encode(content);
    obj(cN, () => { add('<< /Length ' + cb.length + ' >>\nstream\n'); add(cb); add('\nendstream'); });
  });
  const xref = pos;
  let x = 'xref\n0 ' + (count + 1) + '\n0000000000 65535 f \n';
  for (let i = 1; i <= count; i++) x += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  add(x + 'trailer\n<< /Size ' + (count + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n');
  return new Blob(parts, { type: 'application/pdf' });
}

/* ---------- Pages (photos validées) ---------- */
let pages = []; // {blob, url, w, h}
function renderPages() {
  const box = $('pages'); box.innerHTML = '';
  pages.forEach((p, i) => {
    const d = document.createElement('div'); d.className = 'page';
    const img = document.createElement('img'); img.src = p.url; img.alt = 'Page ' + (i + 1);
    const b = document.createElement('button'); b.textContent = '✕'; b.setAttribute('aria-label', 'Supprimer la page');
    b.onclick = () => { URL.revokeObjectURL(p.url); pages.splice(i, 1); renderPages(); };
    d.append(img, b); box.appendChild(d);
  });
  $('pagesHint').textContent = pages.length
    ? pages.length + ' page(s). Ajoutez une autre photo si la facture a plusieurs pages.'
    : 'Prenez la facture en photo. Vous pourrez ajouter une 2e page si besoin.';
}

/* ---------- Écran de recadrage ---------- */
const crop = { work: null, corners: null, scale: 1, drag: -1 };

async function fileToCanvas(file) {
  let src;
  try { src = await createImageBitmap(file); }
  catch (e) {
    src = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = URL.createObjectURL(file); });
  }
  const w0 = src.width, h0 = src.height; const s = Math.min(1, MAX_SIDE / Math.max(w0, h0));
  const c = document.createElement('canvas'); c.width = Math.round(w0 * s); c.height = Math.round(h0 * s);
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  return c;
}

function fullCorners(c) { return [{ x: 0, y: 0 }, { x: c.width, y: 0 }, { x: c.width, y: c.height }, { x: 0, y: c.height }]; }
function defaultCorners(c) {
  const mx = c.width * 0.06, my = c.height * 0.06;
  return [{ x: mx, y: my }, { x: c.width - mx, y: my }, { x: c.width - mx, y: c.height - my }, { x: mx, y: c.height - my }];
}

function drawCrop() {
  const cv = $('cropCanvas'); const ctx = cv.getContext('2d');
  ctx.drawImage(crop.work, 0, 0, cv.width, cv.height);
  const s = cv.width / crop.work.width;
  const P = crop.corners.map((p) => ({ x: p.x * s, y: p.y * s }));
  ctx.fillStyle = 'rgba(31,78,121,0.18)'; ctx.strokeStyle = '#2e90fa'; ctx.lineWidth = Math.max(2, cv.width / 300);
  ctx.beginPath(); P.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y))); ctx.closePath(); ctx.fill(); ctx.stroke();
  const r = Math.max(10, cv.width / 40);
  P.forEach((p) => { ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, Math.PI * 2); ctx.fillStyle = 'rgba(255,255,255,0.85)'; ctx.fill(); ctx.stroke(); });
}

function canvasPoint(ev) {
  const cv = $('cropCanvas'); const rect = cv.getBoundingClientRect();
  const sx = crop.work.width / rect.width, sy = crop.work.height / rect.height;
  return { x: (ev.clientX - rect.left) * sx, y: (ev.clientY - rect.top) * sy, tol: 44 * sx };
}

function setupCropEvents() {
  const cv = $('cropCanvas');
  cv.addEventListener('pointerdown', (ev) => {
    const p = canvasPoint(ev); let best = -1, bd = Infinity;
    crop.corners.forEach((c, i) => { const d = dist(c, p); if (d < bd) { bd = d; best = i; } });
    if (bd <= p.tol * 1.5) { crop.drag = best; cv.setPointerCapture(ev.pointerId); ev.preventDefault(); }
  });
  cv.addEventListener('pointermove', (ev) => {
    if (crop.drag < 0) return;
    const p = canvasPoint(ev);
    crop.corners[crop.drag] = { x: Math.min(crop.work.width, Math.max(0, p.x)), y: Math.min(crop.work.height, Math.max(0, p.y)) };
    drawCrop(); ev.preventDefault();
  });
  const end = () => { crop.drag = -1; };
  cv.addEventListener('pointerup', end); cv.addEventListener('pointercancel', end);
}

function show(screen) {
  ['screenMain', 'screenCrop', 'screenSettings'].forEach((id) => $(id).classList.toggle('hidden', id !== screen));
  window.scrollTo(0, 0);
}

async function onPhoto(file) {
  if (!file) return;
  show('screenCrop'); setStatus($('cropStatus'), 'Analyse de la photo…');
  try {
    crop.work = await fileToCanvas(file);
    const cv = $('cropCanvas');
    const disp = Math.min(1400, crop.work.width);
    cv.width = disp; cv.height = Math.round(crop.work.height * disp / crop.work.width);
    crop.corners = defaultCorners(crop.work); drawCrop();
    const ocv = (await loadCv()) ? CV : null;
    if (ocv) {
      const small = document.createElement('canvas'); const s = Math.min(1, DETECT_SIDE / Math.max(crop.work.width, crop.work.height));
      small.width = Math.round(crop.work.width * s); small.height = Math.round(crop.work.height * s);
      small.getContext('2d').drawImage(crop.work, 0, 0, small.width, small.height);
      const q = detectQuad(ocv, small);
      if (q) { crop.corners = q.map((p) => ({ x: p.x / s, y: p.y / s })); setStatus($('cropStatus'), 'Bords détectés. Ajustez si besoin.', 'ok'); }
      else setStatus($('cropStatus'), 'Bords non trouvés : placez les coins à la main.');
    } else {
      setStatus($('cropStatus'), 'Détection automatique indisponible : placez les coins à la main.');
    }
    drawCrop();
  } catch (e) {
    console.error(e); setStatus($('cropStatus'), 'Photo illisible : ' + e.message, 'err');
  }
}

async function onCropOk() {
  const btn = $('btnCropOk'); btn.disabled = true; setStatus($('cropStatus'), 'Préparation du document…');
  try {
    const mode = document.querySelector('input[name=mode]:checked').value;
    const ocv = (await loadCv()) ? CV : null;
    const out = ocv ? warpAndEnhance(ocv, crop.work, crop.corners, mode) : cropFallback(crop.work, crop.corners);
    const blob = await new Promise((res) => out.toBlob(res, 'image/jpeg', 0.8));
    pages.push({ blob, url: URL.createObjectURL(blob), w: out.width, h: out.height });
    renderPages(); show('screenMain');
    if (pages.length === 1) readDateFrom(out);
  } catch (e) {
    console.error(e); setStatus($('cropStatus'), 'Erreur : ' + e.message, 'err');
  } finally { btn.disabled = false; }
}


/* ---------- Lecture de la date écrite sur la facture (OCR, sur le téléphone) ---------- */
const OCR = {
  lib: 'https://cdn.jsdelivr.net/npm/tesseract.js@7.0.0/dist/tesseract.min.js',
  workerPath: 'https://cdn.jsdelivr.net/npm/tesseract.js@7.0.0/dist/worker.min.js',
  corePath: 'https://cdn.jsdelivr.net/npm/tesseract.js-core@7.0.0',
  langPath: 'https://cdn.jsdelivr.net/npm/@tesseract.js-data/fra/4.0.0_best_int',
};
let ocrWorkerP = null;
function loadScript(src) {
  return new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error('chargement ' + src)); document.head.appendChild(s); });
}
function getOcr() {
  if (!ocrWorkerP) {
    ocrWorkerP = (async () => {
      if (!window.Tesseract) await loadScript(OCR.lib);
      const w = await window.Tesseract.createWorker('fra', 1, { workerPath: OCR.workerPath, corePath: OCR.corePath, langPath: OCR.langPath });
      return { w };
    })().catch((e) => { ocrWorkerP = null; throw e; });
  }
  return ocrWorkerP.then((o) => o.w);
}

const MONTHS = { janv: 1, jan: 1, janvier: 1, fevr: 2, fev: 2, fevrier: 2, mars: 3, mar: 3, avr: 4, avril: 4, mai: 5, juin: 6, juil: 7, juillet: 7,
  aout: 8, sept: 9, sep: 9, septembre: 9, oct: 10, octobre: 10, nov: 11, novembre: 11, dec: 12, decembre: 12 };

// Cherche une date plausible (pas dans le futur, moins de 3 ans) dans le texte lu.
function findDate(text, today) {
  today = today || new Date();
  const t = norm(text).replace(/[oO](?=\d)|(?<=\d)[oO]/g, '0').replace(/(?<=\d)[il|](?=\d)|[il|](?=\d{1,3}[\/.\-])/g, '1');
  const cands = [];
  const re1 = /(?<!\d)(\d{1,2})\s?[\/.\-]\s?(\d{1,2})\s?[\/.\-]\s?(\d{4}|\d{2})(?!\d)/g;
  let m;
  while ((m = re1.exec(t))) cands.push([+m[1], +m[2], +m[3], m.index]);
  const re2 = /(?<!\d)(\d{1,2})(?:er)?\s+([a-z]{3,9})\.?\s+(\d{4}|\d{2})(?!\d)/g;
  while ((m = re2.exec(t))) { const mo = MONTHS[m[2]] || MONTHS[m[2].slice(0, 4)] || MONTHS[m[2].slice(0, 3)]; if (mo) cands.push([+m[1], mo, +m[3], m.index]); }
  const re3 = /(?<!\d)(20\d{2})[\/.\-](\d{1,2})[\/.\-](\d{1,2})(?!\d)/g;
  while ((m = re3.exec(t))) cands.push([+m[3], +m[2], +m[1], m.index]);
  cands.sort((a, b) => a[3] - b[3]);
  for (const [d, mo, y0] of cands) {
    const y = y0 < 100 ? 2000 + y0 : y0;
    if (mo < 1 || mo > 12 || d < 1 || d > 31) continue;
    const dt = new Date(y, mo - 1, d);
    if (dt.getMonth() !== mo - 1) continue;
    const ageDays = (today - dt) / 86400000;
    if (ageDays < -1 || ageDays > 3 * 366) continue;
    return y + '-' + String(mo).padStart(2, '0') + '-' + String(d).padStart(2, '0');
  }
  return null;
}

let dateTouched = false;
async function readDateFrom(canvas) {
  const hint = $('dateHint');
  hint.textContent = 'Lecture de la date sur la facture…';
  try {
    const s = Math.min(1, 1600 / Math.max(canvas.width, canvas.height));
    const c = document.createElement('canvas'); c.width = Math.round(canvas.width * s); c.height = Math.round(canvas.height * s);
    c.getContext('2d').drawImage(canvas, 0, 0, c.width, c.height);
    const w = await getOcr();
    const r = await w.recognize(c);
    const found = findDate(r.data.text);
    if (dateTouched) { hint.textContent = 'Date choisie à la main.'; return; }
    if (found) {
      $('date').value = found;
      const [y, mo, d] = found.split('-');
      hint.textContent = 'Date lue sur la facture : ' + d + '/' + mo + '/' + y + '. Vous pouvez la modifier.';
    } else {
      hint.textContent = "Date non trouvée sur la facture : date du jour par défaut. Vous pouvez la modifier.";
    }
  } catch (e) {
    console.warn('ocr', e);
    if (!dateTouched) hint.textContent = 'Lecture de la date impossible (réseau ?) : date du jour par défaut. Vous pouvez la modifier.';
  }
}

/* ---------- Formulaire ---------- */
let persons = null; let clients = []; let expType = null;
const TYPES = ['Restaurant', 'Hôtel', 'Parking', 'Autre'];

function renderCompanies() {
  const box = $('companies'); box.innerHTML = '';
  COMPANIES.forEach((c) => {
    const l = document.createElement('label');
    const i = document.createElement('input'); i.type = 'checkbox'; i.value = c.id;
    const span = document.createElement('span'); span.textContent = c.label;
    if (c.full) { const sm = document.createElement('small'); sm.textContent = ' (' + c.full + ')'; span.appendChild(sm); }
    l.append(i, span); box.appendChild(l);
  });
}

function setType(t) {
  expType = t;
  document.querySelectorAll('#types .chip-btn').forEach((b) => b.classList.toggle('on', b.dataset.t === t));
  $('typeOther').classList.toggle('hidden', t !== 'Autre');
  $('personsCard').querySelector('.opt').classList.toggle('hidden', t === 'Restaurant' || !t);
}
function typeLabel() {
  if (expType === 'Autre') { const v = $('typeOther').value.trim(); return v || 'Autre'; }
  return expType;
}

function setPersons(n) {
  persons = n;
  document.querySelectorAll('#types .chip-btn').forEach((b) => { b.onclick = () => setType(b.dataset.t); });
  document.querySelectorAll('#persons .chip-btn').forEach((b) => b.classList.toggle('on', Number(b.dataset.n) === n));
  if (n && n <= 4) $('personsOther').value = '';
}

function renderClients() {
  const box = $('clientChips'); box.innerHTML = '';
  clients.forEach((n, i) => {
    const c = document.createElement('span'); c.className = 'chip'; c.textContent = n;
    const b = document.createElement('button'); b.textContent = '✕'; b.setAttribute('aria-label', 'Retirer ' + n);
    b.onclick = () => { clients.splice(i, 1); renderClients(); };
    c.appendChild(b); box.appendChild(c);
  });
}
function addClient(name) {
  name = (name || '').replace(/\s+/g, ' ').trim(); if (!name) return;
  if (!clients.some((c) => norm(c) === norm(name))) clients.push(name);
  $('clientInput').value = ''; hideSuggest(); renderClients();
}
function hideSuggest() { $('suggest').classList.add('hidden'); }
function updateSuggest() {
  const q = norm($('clientInput').value); const ul = $('suggest'); ul.innerHTML = '';
  if (q.length < 2) return hideSuggest();
  const hits = knownClients.filter((n) => !clients.some((c) => norm(c) === norm(n)))
    .filter((n) => norm(n).split(/[\s-]+/).some((w) => w.startsWith(q)) || norm(n).startsWith(q)).slice(0, 8);
  if (!hits.length) return hideSuggest();
  hits.forEach((n) => {
    const li = document.createElement('li'); li.textContent = n;
    li.addEventListener('pointerdown', (e) => { e.preventDefault(); addClient(n); });
    ul.appendChild(li);
  });
  ul.classList.remove('hidden');
}

function safeName(s) { return s.replace(/[\\/:*?"<>|#%]/g, '').replace(/\s+/g, ' ').trim(); }

function fileName(date, code) {
  const parts = [date, code];
  if (clients.length) parts.push(safeName(clients.join('-')).slice(0, 120));
  if (persons) parts.push(persons + 'pers');
  return parts.join('_') + '.pdf';
}

function resetForm() {
  pages.forEach((p) => URL.revokeObjectURL(p.url)); pages = []; renderPages();
  document.querySelectorAll('#companies input').forEach((i) => { i.checked = false; });
  setPersons(null); $('personsOther').value = ''; setType(null); $('typeOther').value = '';
  clients = []; renderClients(); $('clientInput').value = '';
  $('date').value = todayISO(); dateTouched = false;
  $('dateHint').textContent = 'Lue automatiquement sur la facture après la photo. Elle décide du dossier de l\'année.';
}

async function onSave() {
  const st = $('saveStatus');
  if ($('clientInput').value.trim()) addClient($('clientInput').value);
  const other = parseInt($('personsOther').value, 10);
  if (other > 0) persons = other;
  const chosen = COMPANIES.filter((c) => document.querySelector('#companies input[value="' + c.id + '"]').checked);
  const date = $('date').value || todayISO();
  if (!pages.length) return setStatus(st, 'Ajoutez d\'abord la photo de la facture.', 'err');
  if (!chosen.length) return setStatus(st, 'Cochez au moins une société.', 'err');
  if (!expType) return setStatus(st, 'Choisissez le type : restaurant, hôtel, parking ou autre.', 'err');
  if (!persons && expType === 'Restaurant') return setStatus(st, 'Indiquez le nombre de personnes.', 'err');
  if (!Dbx.connected()) return setStatus(st, 'Reliez d\'abord l\'app à Dropbox (Réglages).', 'err');
  const missing = chosen.filter((c) => !settings.mapping[c.id]);
  if (missing.length) return setStatus(st, 'Dossier non choisi pour : ' + missing.map((c) => c.label).join(', ') + ' (Réglages).', 'err');

  const btn = $('btnSave'); btn.disabled = true;
  try {
    setStatus(st, 'Création du PDF…');
    const imgs = [];
    for (const p of pages) imgs.push({ bytes: new Uint8Array(await p.blob.arrayBuffer()), w: p.w, h: p.h });
    const [yy, mm, dd] = date.split('-');
    const year = date.slice(0, 4); const base = settings.baseFolder.replace(/\/$/, '');
    const done = [];
    for (const c of chosen) {
      setStatus(st, 'Envoi vers ' + c.label + '…');
      const folder = base + '/' + settings.mapping[c.id] + '/' + year;
      await Dbx.ensureFolder(folder);
      const lines = [typeLabel() + ' du ' + dd + '/' + mm + '/' + yy];
      if (persons) lines.push(persons + (persons > 1 ? ' personnes' : ' personne'));
      if (clients.length) lines.push((clients.length > 1 ? 'Clients : ' : 'Client : ') + clients.join(', '));
      const pdf = buildPdf(imgs, { title: c.label.toUpperCase() + (c.full ? ' (' + c.full + ')' : ''), lines });
      const r = await Dbx.upload(folder + '/' + fileName(date, c.code), pdf, 'add');
      done.push(r.path_display || folder);
    }
    if (clients.length) { mergeClients(clients); pushClients().catch((e) => console.warn(e)); }
    resetForm();
    setStatus(st, '✅ Enregistré : ' + done.join(' ; '), 'ok');
    toast('Facture enregistrée');
  } catch (e) {
    console.error(e);
    setStatus(st, 'Échec : ' + e.message + '. Rien n\'est perdu : vérifiez le réseau et touchez à nouveau « Enregistrer ».', 'err');
  } finally { btn.disabled = false; }
}

/* ---------- Réglages ---------- */
function autoMatch(folders) {
  COMPANIES.forEach((c) => {
    if (settings.mapping[c.id] && folders.includes(settings.mapping[c.id])) return;
    const hit = folders.find((f) => {
      const words = norm(f).split(/[^a-z0-9]+/).filter(Boolean);
      return c.keys.some((k) => (k.length <= 3 ? words.includes(k) : norm(f).includes(k)));
    });
    if (hit) settings.mapping[c.id] = hit;
  });
  saveSettings();
}

function renderMapping(folders) {
  const box = $('mapping'); box.innerHTML = '';
  COMPANIES.forEach((c) => {
    const row = document.createElement('div'); row.className = 'map-row';
    const lab = document.createElement('span'); lab.textContent = c.label;
    const sel = document.createElement('select');
    const opts = [''].concat(folders || []);
    const cur = settings.mapping[c.id];
    if (cur && !opts.includes(cur)) opts.push(cur);
    opts.forEach((f) => { const o = document.createElement('option'); o.value = f; o.textContent = f || '— choisir —'; if (f === cur) o.selected = true; sel.appendChild(o); });
    sel.onchange = () => { settings.mapping[c.id] = sel.value; saveSettings(); };
    row.append(lab, sel); box.appendChild(row);
  });
}

async function scanFolders() {
  const st = $('dbxState');
  try {
    setStatus(st, 'Lecture des dossiers…');
    const folders = await Dbx.listFolders(settings.baseFolder.replace(/\/$/, ''));
    autoMatch(folders); renderMapping(folders);
    const ok = COMPANIES.filter((c) => settings.mapping[c.id]).length;
    setStatus(st, folders.length + ' dossier(s) trouvé(s). ' + ok + ' société(s) sur 7 associée(s). Vérifiez ci-dessous.', ok === 7 ? 'ok' : '');
  } catch (e) {
    setStatus(st, 'Impossible de lire « ' + settings.baseFolder + ' » : ' + e.message, 'err');
  }
}

function refreshSettingsView() {
  $('appKey').value = settings.appKey; $('baseFolder').value = settings.baseFolder;
  $('btnLogout').classList.toggle('hidden', !Dbx.connected());
  setStatus($('dbxState'), Dbx.connected() ? 'Reliée à Dropbox ✅' : 'Pas encore reliée à Dropbox.', Dbx.connected() ? 'ok' : '');
  renderMapping(null);
  $('connectBanner').classList.toggle('hidden', Dbx.connected());
}

/* ---------- Démarrage ---------- */
function init() {
  $('version').textContent = VERSION;
  renderCompanies(); renderPages(); $('date').value = todayISO();
  setupCropEvents();

  $('inCamera').onchange = (e) => { onPhoto(e.target.files[0]); e.target.value = ''; };
  $('inLibrary').onchange = (e) => { onPhoto(e.target.files[0]); e.target.value = ''; };
  $('btnCropCancel').onclick = () => show('screenMain');
  $('btnCropReset').onclick = () => { crop.corners = fullCorners(crop.work); drawCrop(); };
  $('btnCropOk').onclick = onCropOk;

  document.querySelectorAll('#types .chip-btn').forEach((b) => { b.onclick = () => setType(b.dataset.t); });
  document.querySelectorAll('#persons .chip-btn').forEach((b) => { b.onclick = () => setPersons(Number(b.dataset.n)); });
  $('personsOther').oninput = () => { const v = parseInt($('personsOther').value, 10); setPersons(null); if (v > 0) persons = v; };

  $('clientInput').addEventListener('input', updateSuggest);
  $('clientInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addClient(e.target.value); } });
  $('clientInput').addEventListener('blur', () => setTimeout(hideSuggest, 150));
  $('btnAddClient').onclick = () => addClient($('clientInput').value);
  $('btnSave').onclick = onSave;
  $('date').addEventListener('change', () => { dateTouched = true; $('dateHint').textContent = 'Date choisie à la main.'; });

  $('btnSettings').onclick = () => { refreshSettingsView(); show('screenSettings'); };
  $('btnGoSettings').onclick = $('btnSettings').onclick;
  $('btnSettingsDone').onclick = () => { refreshSettingsView(); show('screenMain'); };
  $('appKey').onchange = () => { settings.appKey = $('appKey').value.trim(); saveSettings(); };
  $('baseFolder').onchange = () => {
    let v = $('baseFolder').value.trim(); if (v && !v.startsWith('/')) v = '/' + v;
    settings.baseFolder = v.replace(/\/$/, '') || '/Facturettes'; saveSettings(); $('baseFolder').value = settings.baseFolder;
  };
  // iPhone : le lien doit être prêt AVANT le toucher, sinon Safari bloque l'ouverture.
  const prepareAuth = async () => {
    const a = $('btnAuth');
    if (!settings.appKey) { a.setAttribute('href', '#'); return; }
    try { a.setAttribute('href', await Dbx.startAuth()); } catch (e) { a.setAttribute('href', '#'); }
  };
  $('appKey').oninput = () => { settings.appKey = $('appKey').value.trim(); saveSettings(); prepareAuth(); };
  $('btnAuth').onclick = (e) => {
    if ($('btnAuth').getAttribute('href') === '#') {
      e.preventDefault();
      setStatus($('dbxState'), settings.appKey ? 'Préparation… touchez à nouveau dans une seconde.' : "Collez d'abord la clé de l'app Dropbox.", 'err');
      prepareAuth();
    }
  };
  prepareAuth();
  $('btnAuthCode').onclick = async () => {
    try {
      setStatus($('dbxState'), 'Vérification du code…');
      await Dbx.finishAuth($('authCode').value); $('authCode').value = '';
      refreshSettingsView(); await scanFolders(); pullClients();
    } catch (e) { setStatus($('dbxState'), 'Code refusé : ' + e.message, 'err'); }
  };
  $('btnLogout').onclick = () => { Dbx.logout(); refreshSettingsView(); };
  $('btnScan').onclick = scanFolders;

  refreshSettingsView();
  if (Dbx.connected()) pullClients();
  if (!Dbx.connected()) { show('screenSettings'); }

  // Charge la détection de bords en arrière-plan pour qu'elle soit prête.
  setTimeout(loadCv, 1500);
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
}

// Exposé pour les tests
window.__fx = { findDate, buildPdf, fileName, orderCorners, loadCv, detectQuad, warpAndEnhance, mergeClients, get clients() { return clients; }, set clients(v) { clients = v; }, setPersons };

document.addEventListener('DOMContentLoaded', init);
