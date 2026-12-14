// Kraftwerksspiel – kleiner Server für die Live-Verbindung zwischen Tafel und Schülergeräten.
// Läuft mit Node.js ab Version 18 und braucht keine weiteren Pakete.
// Die Tafel bleibt Schiedsrichter: Sie rechnet die Regeln und schickt ihren Spielstand hierher.
// Der Server verteilt den Spielstand an die Geräte und leitet deren Eingaben an die Tafel weiter.
// Gespeichert wird nur im Arbeitsspeicher, ohne Namen oder andere persönliche Daten.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const BOOT = crypto.randomBytes(4).toString('hex'); // changes with every server start
const ABC = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const ROOM_RE = /^[2-9A-HJ-NP-Z]{4}$/;
const KEY_RE = /^[0-9a-f]{32}$/;
const ID_RE = /^[a-z0-9]{1,24}$/;
const MAX_ROOMS = 400;        // rooms held at the same time
const MAX_DEVICES = 80;       // devices per room
const HOLD_MS = 25000;        // how long a poll waits for news
const SEEN_MS = 45000;        // a device counts as connected this long after its last poll
const TEACHER_MS = 60000;
const BODY_MAX = 128 * 1024;
const INPUTS_KEPT = 300;
const INPUTS_PER_SEC = 60;    // per room
const STEP_MAX = 99;          // highest step number a device may send; the board ignores inputs for any other step than its current one

const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8', 'no-cache'],
  '/index.html': ['index.html', 'text/html; charset=utf-8', 'no-cache'],
  '/qrcode.js': ['qrcode.js', 'text/javascript; charset=utf-8', 'public, max-age=3600'],
};
const cache = {};
for (const [url, [name, type, cc]] of Object.entries(FILES)) cache[url] = {body: fs.readFileSync(path.join(__dirname, name)), type, cc};

const BASE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'SAMEORIGIN',
};
const PAGE_CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

const rooms = new Map();
const creators = new Map(); // address -> {t, n}: new rooms per hour
function clientAddr(req) { return String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '-'; }
function mayCreate(req) {
  const a = clientAddr(req), now = Date.now(), c = creators.get(a);
  if (!c || now - c.t > 3600e3) { creators.set(a, {t: now, n: 1}); return true; }
  return ++c.n <= 30;
}

function newRoom(id, key) {
  const r = {id, key: key || '', st: null, v: 0, tab: '', pv: 0, inputs: [], seq: 0,
    devs: new Map(), pres: '{}', presV: 0, teacherSeen: 0, waiters: new Set(), touched: Date.now(), rateT: 0, rateN: 0};
  rooms.set(id, r);
  return r;
}
function freeId() {
  for (let i = 0; i < 100; i++) {
    let id = '';
    for (let k = 0; k < 4; k++) id += ABC[crypto.randomInt(ABC.length)];
    if (!rooms.has(id)) return id;
  }
  return null;
}
function presence(r) {
  const now = Date.now(), c = {};
  for (const [d, x] of r.devs) {
    if (now - x.t > SEEN_MS) { r.devs.delete(d); continue; }
    const k = x.gid || '-';
    c[k] = (c[k] || 0) + 1;
  }
  const s = JSON.stringify(c);
  if (s !== r.pres) { r.pres = s; r.presV++; return true; }
  return false;
}
function seen(r, dev, gid) {
  if (!r.devs.has(dev) && r.devs.size >= MAX_DEVICES) return false;
  r.devs.set(dev, {gid, t: Date.now()});
  if (presence(r)) notify(r);
  return true;
}

function send(res, code, obj) {
  if (res.writableEnded) return;
  const body = JSON.stringify(obj);
  res.writeHead(code, {...BASE_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body)});
  res.end(body);
}
const fail = (res, code, msg) => send(res, code, {error: msg});

// Long polling: a request waits until there is news for it, at most HOLD_MS.
function wait(r, res, check, timeout) {
  const now = check();
  if (now) return send(res, 200, now);
  const w = {res, check};
  w.timer = setTimeout(() => { r.waiters.delete(w); send(res, 200, timeout()); }, HOLD_MS);
  res.on('close', () => { clearTimeout(w.timer); r.waiters.delete(w); });
  r.waiters.add(w);
}
function notify(r) {
  for (const w of [...r.waiters]) {
    const p = w.check();
    if (p) { clearTimeout(w.timer); r.waiters.delete(w); send(w.res, 200, p); }
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let n = 0; const parts = [];
    req.on('data', d => {
      n += d.length;
      if (n > BODY_MAX) { reject(Object.assign(new Error('Anfrage zu groß'), {code: 413})); req.destroy(); }
      else parts.push(d);
    });
    req.on('end', () => {
      try { const j = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}'); if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error(); resolve(j); }
      catch (e) { reject(Object.assign(new Error('Ungültige Daten'), {code: 400})); }
    });
    req.on('error', reject);
  });
}

function validVals(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out = {}, keys = Object.keys(v);
  if (keys.length > 4) return null;
  for (const k of keys) {
    if (!ID_RE.test(k) || typeof v[k] !== 'number' || !Number.isFinite(v[k]) || Math.abs(v[k]) > 1000) return null;
    out[k] = Math.round(v[k]);
  }
  return out;
}

async function api(req, res, url) {
  const route = url.pathname.slice(5); // after "/api/"
  const q = url.searchParams;

  if (route === 'ping') return send(res, 200, {ok: true, boot: BOOT});

  if (route === 'room' && req.method === 'POST') {
    const b = await readBody(req);
    if (b.room !== undefined || b.key !== undefined) { // take an existing room back, e.g. after a restart
      if (!ROOM_RE.test(b.room) || !KEY_RE.test(b.key)) return fail(res, 400, 'Ungültiger Raum');
      let r = rooms.get(b.room), fresh = false;
      if (!r) { if (rooms.size >= MAX_ROOMS) return fail(res, 503, 'Gerade zu viele Räume'); r = newRoom(b.room, b.key); fresh = true; }
      else if (!r.key) { r.key = b.key; fresh = true; } // devices were already waiting here
      else if (r.key !== b.key) return fail(res, 403, 'Raum gehört einer anderen Tafel');
      r.touched = Date.now(); r.teacherSeen = Date.now();
      notify(r);
      return send(res, 200, {room: r.id, key: r.key, boot: BOOT, fresh});
    }
    if (rooms.size >= MAX_ROOMS) return fail(res, 503, 'Gerade zu viele Räume');
    if (!mayCreate(req)) return fail(res, 429, 'Zu viele neue Räume, bitte später noch einmal');
    const id = freeId(); if (!id) return fail(res, 503, 'Kein Raum frei');
    const r = newRoom(id, crypto.randomBytes(16).toString('hex'));
    r.teacherSeen = Date.now();
    return send(res, 200, {room: r.id, key: r.key, boot: BOOT, fresh: true});
  }

  if (route === 'state' && req.method === 'POST') {
    const b = await readBody(req);
    const r = rooms.get(b.room);
    if (!r || !r.key) return fail(res, 404, 'Raum nicht gefunden');
    if (b.key !== r.key) return fail(res, 403, 'Falscher Schlüssel');
    if (!b.st || typeof b.st !== 'object' || typeof b.tab !== 'string' || !Number.isFinite(b.pv)) return fail(res, 400, 'Ungültiger Spielstand');
    r.touched = Date.now(); r.teacherSeen = Date.now();
    if (b.tab === r.tab && b.pv <= r.pv) return send(res, 200, {ok: true, v: r.v}); // an older message overtaken by a newer one
    r.tab = b.tab.slice(0, 40); r.pv = b.pv; r.st = b.st; r.v++;
    notify(r);
    return send(res, 200, {ok: true, v: r.v});
  }

  if (route === 'input' && req.method === 'POST') {
    const b = await readBody(req);
    if (!ROOM_RE.test(b.room) || !ID_RE.test(b.gid) || !ID_RE.test(b.dev) || !Number.isInteger(b.step) || b.step < 0 || b.step > STEP_MAX) return fail(res, 400, 'Ungültige Eingabe');
    const vals = validVals(b.vals); if (!vals) return fail(res, 400, 'Ungültige Werte');
    let r = rooms.get(b.room);
    if (!r) { if (rooms.size >= MAX_ROOMS) return fail(res, 503, 'Gerade zu viele Räume'); r = newRoom(b.room, ''); }
    const now = Date.now();
    if (now - r.rateT > 1000) { r.rateT = now; r.rateN = 0; }
    if (++r.rateN > INPUTS_PER_SEC) return fail(res, 429, 'Zu viele Eingaben');
    r.touched = now;
    if (!seen(r, b.dev, b.gid)) return fail(res, 503, 'Zu viele Geräte in diesem Raum');
    r.inputs.push({seq: ++r.seq, gid: b.gid, dev: b.dev, step: b.step, vals, done: typeof b.done === 'boolean' ? b.done : undefined});
    if (r.inputs.length > INPUTS_KEPT) r.inputs.splice(0, r.inputs.length - INPUTS_KEPT);
    notify(r);
    return send(res, 200, {ok: true});
  }

  if (route === 'poll' && req.method === 'GET') {
    const id = q.get('room') || '', role = q.get('role'), b = q.get('b') || '';
    if (!ROOM_RE.test(id)) return fail(res, 400, 'Ungültiger Raum');

    if (role === 'teacher') {
      const r = rooms.get(id);
      if (!r || !r.key) return fail(res, 404, 'Raum nicht gefunden');
      if (q.get('key') !== r.key) return fail(res, 403, 'Falscher Schlüssel');
      const i = b === BOOT ? Number(q.get('i')) || 0 : 0, p = Number(q.get('p'));
      r.touched = Date.now(); r.teacherSeen = Date.now();
      const payload = () => ({boot: BOOT, seq: r.seq, inputs: r.inputs.filter(x => x.seq > i), pres: JSON.parse(r.pres), presV: r.presV});
      return wait(r, res, () => (b !== BOOT || r.seq > i || r.presV !== p) ? payload() : null, payload);
    }

    if (role === 'group') {
      const gid = q.get('gid') || '', dev = q.get('dev') || '', v = Number(q.get('v'));
      if ((gid && !ID_RE.test(gid)) || !ID_RE.test(dev)) return fail(res, 400, 'Ungültiges Gerät');
      let r = rooms.get(id);
      if (!r) { if (rooms.size >= MAX_ROOMS) return fail(res, 503, 'Gerade zu viele Räume'); r = newRoom(id, ''); } // wait here until the board comes back
      r.touched = Date.now();
      if (!seen(r, dev, gid)) return fail(res, 503, 'Zu viele Geräte in diesem Raum');
      const head = () => ({boot: BOOT, v: r.v, known: !!r.key, teacher: Date.now() - r.teacherSeen < TEACHER_MS});
      return wait(r, res, () => (b !== BOOT || v !== r.v) ? {...head(), st: r.st} : null, head);
    }
    return fail(res, 400, 'Unbekannte Rolle');
  }
  return fail(res, 404, 'Unbekannt');
}

const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch (e) { res.writeHead(400); return res.end(); }
  if (url.pathname.startsWith('/api/')) {
    try { await api(req, res, url); }
    catch (e) { fail(res, e.code >= 400 && e.code < 600 ? e.code : 500, e.code ? e.message : 'Serverfehler'); if (!e.code) console.error(e); }
    return;
  }
  const f = cache[url.pathname];
  if (!f || (req.method !== 'GET' && req.method !== 'HEAD')) { res.writeHead(404, {...BASE_HEADERS, 'Content-Type': 'text/plain; charset=utf-8'}); return res.end('Nicht gefunden'); }
  res.writeHead(200, {...BASE_HEADERS, 'Content-Type': f.type, 'Cache-Control': f.cc, 'Content-Length': f.body.length, ...(f.type.startsWith('text/html') ? {'Content-Security-Policy': PAGE_CSP} : {})});
  res.end(req.method === 'HEAD' ? undefined : f.body);
});
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

// Housekeeping: count devices again, forget empty rooms.
setInterval(() => {
  const now = Date.now();
  for (const [id, r] of rooms) {
    if (presence(r)) notify(r);
    const idle = now - r.touched, empty = r.waiters.size === 0;
    if (empty && (idle > 6 * 3600e3 || ((!r.key || r.v === 0) && idle > 20 * 60e3))) rooms.delete(id);
  }
  for (const [a, c] of creators) if (now - c.t > 3600e3) creators.delete(a);
}, 10000).unref();

server.listen(PORT, () => console.log(`Kraftwerksspiel läuft auf Port ${PORT}`));
