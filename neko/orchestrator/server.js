// APOLOPRIMER · orquestador del navegador de salas (neko + Brave)
//
// Por cada sala que abre el navegador crea un contenedor de neko con Brave.
// neko transmite la pantalla como video en vivo (WebRTC, H.264 con sonido),
// que el teléfono decodifica por hardware: fluido y sin calentarse.
//
// - Verifica la sesión de Supabase y quién es el dueño de la sala.
// - El anfitrión entra como admin (controla); los invitados solo miran.
// - Hace de proxy HTTP/WebSocket de https://HOST/r/<CODIGO>/ al contenedor.
// - La barra de búsqueda de Apoloprimer escribe en la barra de Brave (xdotool).
// - Cierra el contenedor si nadie lo usa en IDLE_MS.
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';

const env = (k, d = '') => String(process.env[k] ?? d).trim();
const PORT = Number(env('PORT', '3000'));
const BIND = env('BIND', '127.0.0.1');
const PUBLIC_IP = env('PUBLIC_IP');
const PUBLIC_HOST = env('PUBLIC_HOST');
const SUPABASE_URL = env('SUPABASE_URL').replace(/\/+$/, '');
const SUPABASE_KEY = env('SUPABASE_ANON_KEY');
const ORIGINS = env('ALLOWED_ORIGINS', 'https://apoloprimer-production.up.railway.app').split(',').map(s => s.trim()).filter(Boolean);
const MAX_ROOMS = Math.max(1, Number(env('MAX_ROOMS', '1')) || 1);
const IDLE_MS = Number(env('IDLE_MS', String(3 * 60 * 1000)));
const NEKO_IMAGE = env('NEKO_IMAGE', 'ghcr.io/m1k1o/neko/brave:latest');
const NETWORK = env('NEKO_NETWORK', 'apolo-neko');
const CONF_DIR = env('CONF_DIR', '/opt/apoloprimer/neko'); // ruta en el HOST (para montar archivos)
const SCREEN = env('NEKO_SCREEN', '800x1600@30');
const UDP_BASE = Number(env('UDP_BASE', '52000'));
const HTTP_BASE = Number(env('HTTP_BASE', '18000'));
const DOCKER_SOCK = env('DOCKER_SOCK', '/var/run/docker.sock');
const LABEL = 'apoloprimer.neko';

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---------- Docker Engine API por el socket unix (sin dependencias) ----------
function docker(method, path, body, { raw = false, timeout = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      socketPath: DOCKER_SOCK, method, path, timeout,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {},
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        if (res.statusCode >= 400) {
          let msg = buf.toString();
          try { msg = JSON.parse(msg).message || msg; } catch {}
          return reject(Object.assign(new Error(`docker ${method} ${path}: ${res.statusCode} ${msg}`), { status: res.statusCode }));
        }
        if (raw) return resolve(buf);
        if (!buf.length) return resolve(null);
        try { resolve(JSON.parse(buf.toString())); } catch { resolve(buf.toString()); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('docker timeout')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

// Ejecuta un comando dentro del contenedor y espera a que termine.
async function dockerExec(id, cmd) {
  const ex = await docker('POST', `/containers/${id}/exec`, {
    Cmd: cmd, User: 'neko', Env: ['DISPLAY=:99.0'], AttachStdout: true, AttachStderr: true,
  });
  await docker('POST', `/exec/${ex.Id}/start`, { Detach: false, Tty: false }, { raw: true, timeout: 20000 });
}

// ---------- Supabase ----------
const userCache = new Map();
async function verifyUser(token) {
  if (!token) throw new HttpError(401, 'Inicia sesión para usar el navegador.');
  const hit = userCache.get(token);
  if (hit && hit.until > Date.now()) return hit.user;
  const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${token}` } });
  if (!r.ok) throw new HttpError(401, 'Tu sesión caducó. Vuelve a iniciar sesión.');
  const user = await r.json();
  if (userCache.size > 2000) userCache.clear();
  userCache.set(token, { user, until: Date.now() + 5 * 60 * 1000 });
  return user;
}
const ownerCache = new Map();
async function getRoomOwner(code, token) {
  const hit = ownerCache.get(code);
  if (hit && hit.until > Date.now()) return hit.owner;
  const r = await fetch(`${SUPABASE_URL}/rest/v1/rooms?select=owner_id&code=eq.${encodeURIComponent(code)}`, {
    headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${token}` },
  });
  const rows = r.ok ? await r.json() : [];
  if (!Array.isArray(rows) || !rows.length) throw new HttpError(404, 'No encontramos esa sala.');
  ownerCache.set(code, { owner: rows[0].owner_id, until: Date.now() + 10 * 60 * 1000 });
  return rows[0].owner_id;
}
async function auth(body) {
  const code = String(body.room || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{4,16}$/.test(code)) throw new HttpError(400, 'Código de sala no válido.');
  const user = await verifyUser(String(body.token || ''));
  const owner = await getRoomOwner(code, String(body.token || ''));
  return { code, user, isOwner: owner === user.id };
}

// ---------- Salas ----------
// code -> { id, name, slot, adminPwd, userPwd, lastSeen, ready: Promise }
const rooms = new Map();
const nameOf = code => `neko-${code.toLowerCase()}`;
const pwd = () => crypto.randomBytes(18).toString('base64url');

function freeSlot() {
  const used = new Set([...rooms.values()].map(r => r.slot));
  for (let i = 0; i < MAX_ROOMS; i++) if (!used.has(i)) return i;
  return -1;
}

async function waitHealthy(room, ms = 60000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const ok = await new Promise(resolve => {
      const req = http.get({ host: '127.0.0.1', port: HTTP_BASE + room.slot, path: `/r/${room.code}/health`, timeout: 2000 }, res => { res.resume(); resolve(res.statusCode < 500); });
      req.on('error', () => resolve(false));
      req.on('timeout', () => { req.destroy(); resolve(false); });
    });
    if (ok) return;
    await new Promise(r => setTimeout(r, 700));
  }
  throw new HttpError(504, 'El navegador tardó demasiado en arrancar. Inténtalo otra vez.');
}

async function createRoom(code) {
  const slot = freeSlot();
  if (slot < 0) throw new HttpError(503, 'Todos los navegadores están ocupados ahora mismo. Inténtalo en unos minutos.');
  const room = { code, name: nameOf(code), slot, adminPwd: pwd(), userPwd: pwd(), lastSeen: Date.now(), id: null };
  rooms.set(code, room);
  room.ready = (async () => {
    try { await docker('DELETE', `/containers/${room.name}?force=true`); } catch {}
    const mux = UDP_BASE + slot;
    const c = await docker('POST', `/containers/create?name=${room.name}`, {
      Image: NEKO_IMAGE,
      Env: [
        'NEKO_SERVER_BIND=0.0.0.0:8080',
        'NEKO_SERVER_PROXY=true',
        `NEKO_SERVER_PATH_PREFIX=/r/${code}/`,
        `NEKO_DESKTOP_SCREEN=${SCREEN}`,
        'NEKO_CAPTURE_VIDEO_CODEC=h264',
        'NEKO_MEMBER_PROVIDER=multiuser',
        `NEKO_MEMBER_MULTIUSER_ADMIN_PASSWORD=${room.adminPwd}`,
        `NEKO_MEMBER_MULTIUSER_USER_PASSWORD=${room.userPwd}`,
        'NEKO_SESSION_LOCKED_CONTROLS=true',
        'NEKO_SESSION_IMPLICIT_HOSTING=true',
        'NEKO_SESSION_MERCIFUL_RECONNECT=true',
        'NEKO_SESSION_COOKIE_ENABLED=false',
        `NEKO_WEBRTC_UDPMUX=${mux}`,
        `NEKO_WEBRTC_TCPMUX=${mux}`,
        'NEKO_WEBRTC_ICELITE=true',
        ...(PUBLIC_IP ? [`NEKO_WEBRTC_NAT1TO1=${PUBLIC_IP}`] : []),
      ],
      Labels: { [LABEL]: '1', [`${LABEL}.code`]: code, [`${LABEL}.slot`]: String(slot), [`${LABEL}.admin`]: room.adminPwd, [`${LABEL}.user`]: room.userPwd },
      ExposedPorts: { '8080/tcp': {}, [`${mux}/udp`]: {}, [`${mux}/tcp`]: {} },
      HostConfig: {
        NetworkMode: NETWORK,
        ShmSize: 2 * 1024 ** 3,
        Memory: 3 * 1024 ** 3,
        PortBindings: {
          '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: String(HTTP_BASE + slot) }],
          [`${mux}/udp`]: [{ HostPort: String(mux) }],
          [`${mux}/tcp`]: [{ HostPort: String(mux) }],
        },
        Binds: [
          `${CONF_DIR}/brave.conf:/etc/neko/supervisord/brave.conf:ro`,
          `${CONF_DIR}/brave-policies.json:/etc/brave/policies/managed/policies.json:ro`,
        ],
        RestartPolicy: { Name: 'no' },
      },
    });
    room.id = c.Id;
    await docker('POST', `/containers/${c.Id}/start`);
    log('sala creada', code, 'slot', slot);
    await waitHealthy(room);
  })();
  room.ready.catch(err => { log('error al crear', code, err.message); destroyRoom(code); });
  return room;
}

async function destroyRoom(code) {
  const room = rooms.get(code);
  if (!room) return;
  rooms.delete(code);
  try { await docker('DELETE', `/containers/${room.name}?force=true`); log('sala cerrada', code); } catch {}
}

// Recupera salas vivas si el orquestador se reinicia (p. ej. al actualizar).
async function recover() {
  try {
    const list = await docker('GET', `/containers/json?all=true&filters=${encodeURIComponent(JSON.stringify({ label: [LABEL] }))}`);
    for (const c of list || []) {
      const L = c.Labels || {};
      const code = L[`${LABEL}.code`];
      if (c.State !== 'running' || !code || rooms.has(code)) { await docker('DELETE', `/containers/${c.Id}?force=true`).catch(() => {}); continue; }
      rooms.set(code, { code, name: nameOf(code), id: c.Id, slot: Number(L[`${LABEL}.slot`]), adminPwd: L[`${LABEL}.admin`], userPwd: L[`${LABEL}.user`], lastSeen: Date.now(), ready: Promise.resolve() });
      log('sala recuperada', code);
    }
  } catch (e) { log('no se pudo leer docker:', e.message); }
}

setInterval(() => {
  for (const [code, r] of rooms) if (Date.now() - r.lastSeen > IDLE_MS) destroyRoom(code);
}, 30000).unref();

// ---------- Acciones desde Apoloprimer ----------
const KEYS = { back: ['alt+Left'], forward: ['alt+Right'], reload: ['F5'], backspace: ['BackSpace'], enter: ['Return'] };

async function handleApi(path, body, isOwnerOnly) {
  const { code, user, isOwner } = await auth(body);
  let room = rooms.get(code);
  if (path === '/api/session') {
    if (!room) {
      if (!isOwner) throw new HttpError(409, 'El anfitrión todavía no ha abierto el navegador.');
      room = await createRoom(code);
    }
    room.lastSeen = Date.now();
    await room.ready;
    const meta = user.user_metadata || {};
    const display = String(body.name || meta.display_name || meta.username || (user.email || '').split('@')[0] || 'Invitado').slice(0, 24);
    const q = new URLSearchParams({ usr: display, pwd: isOwner ? room.adminPwd : room.userPwd, embed: '1' });
    return { url: `https://${PUBLIC_HOST}/r/${code}/?${q}`, isOwner };
  }
  if (!room) throw new HttpError(404, 'El navegador de esta sala está cerrado.');
  room.lastSeen = Date.now();
  if (path === '/api/heartbeat') return { ok: true };
  if (!isOwner) throw new HttpError(403, 'Solo el anfitrión controla el navegador.');
  await room.ready;
  if (path === '/api/navigate') {
    const text = String(body.url || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 2000) || 'https://search.brave.com';
    await dockerExec(room.id, ['xdotool', 'key', '--clearmodifiers', 'ctrl+l']);
    await dockerExec(room.id, ['xdotool', 'type', '--clearmodifiers', '--delay', '2', '--', text]);
    await dockerExec(room.id, ['xdotool', 'key', '--clearmodifiers', 'Return']);
    return { ok: true };
  }
  if (path === '/api/type') {
    const text = String(body.text || '').replace(/[\r\n\t]+/g, ' ').slice(0, 2000);
    if (text) await dockerExec(room.id, ['xdotool', 'type', '--clearmodifiers', '--delay', '2', '--', text]);
    if (body.enter) await dockerExec(room.id, ['xdotool', 'key', '--clearmodifiers', 'Return']);
    return { ok: true };
  }
  if (path === '/api/key') {
    const k = KEYS[String(body.key)];
    if (!k) throw new HttpError(400, 'Tecla no válida.');
    await dockerExec(room.id, ['xdotool', 'key', '--clearmodifiers', ...k]);
    return { ok: true };
  }
  if (path === '/api/close') {
    await destroyRoom(code);
    return { ok: true };
  }
  throw new HttpError(404, 'No encontrado.');
}

// ---------- Proxy a cada neko: /r/<CODIGO>/... ----------
function targetFor(url) {
  const m = /^\/r\/([A-Za-z0-9]{4,16})\//.exec(url || '');
  if (!m) return null;
  const room = rooms.get(m[1].toUpperCase());
  return room ? { room, port: HTTP_BASE + room.slot } : null;
}

function proxyHttp(req, res, t) {
  t.room.lastSeen = Date.now();
  const up = http.request({ host: '127.0.0.1', port: t.port, method: req.method, path: req.url, headers: req.headers }, r => {
    res.writeHead(r.statusCode, r.headers);
    r.pipe(res);
  });
  up.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
  req.pipe(up);
}

function proxyUpgrade(req, socket, head, t) {
  t.room.lastSeen = Date.now();
  const up = net.connect(t.port, '127.0.0.1', () => {
    let h = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
    for (let i = 0; i < req.rawHeaders.length; i += 2) h += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
    up.write(h + '\r\n');
    if (head && head.length) up.write(head);
    up.pipe(socket); socket.pipe(up);
  });
  const bump = setInterval(() => { t.room.lastSeen = Date.now(); }, 30000);
  const done = () => { clearInterval(bump); up.destroy(); socket.destroy(); };
  up.on('error', done); socket.on('error', done); up.on('close', done); socket.on('close', done);
}

// ---------- Servidor ----------
function cors(req, res) {
  const o = req.headers.origin;
  if (o && (ORIGINS.includes(o) || ORIGINS.includes('*'))) {
    res.setHeader('Access-Control-Allow-Origin', o);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Max-Age', '600');
  }
}
const json = (res, status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

const server = http.createServer(async (req, res) => {
  const path = (req.url || '').split('?')[0];
  if (path.startsWith('/r/')) {
    const t = targetFor(req.url);
    if (t) return proxyHttp(req, res, t);
    res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end('<body style="background:#06060a;color:#aaa;font:15px system-ui;display:grid;place-items:center;height:100vh;margin:0">El navegador de esta sala está cerrado.</body>');
  }
  cors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (req.method === 'GET' && (path === '/' || path === '/health')) {
    return json(res, 200, { ok: true, service: 'apoloprimer-neko', rooms: rooms.size, max: MAX_ROOMS, host: PUBLIC_HOST, configured: !!(SUPABASE_URL && SUPABASE_KEY) });
  }
  if (req.method === 'POST' && path.startsWith('/api/')) {
    let raw = '';
    req.on('data', c => { raw += c; if (raw.length > 20000) req.destroy(); });
    req.on('end', async () => {
      try {
        const body = raw ? JSON.parse(raw) : {};
        json(res, 200, await handleApi(path, body));
      } catch (e) {
        const status = e instanceof HttpError ? e.status : 500;
        if (status === 500) log('error', path, e.message);
        json(res, status, { error: status === 500 ? 'Error del servidor del navegador.' : e.message });
      }
    });
    return;
  }
  json(res, 404, { error: 'No encontrado.' });
});

server.on('upgrade', (req, socket, head) => {
  const t = targetFor(req.url);
  if (!t) return socket.destroy();
  proxyUpgrade(req, socket, head, t);
});

process.on('SIGTERM', () => server.close(() => process.exit(0)));

await recover();
server.listen(PORT, BIND, () => log(`orquestador en ${BIND}:${PORT} · host ${PUBLIC_HOST} · máx. ${MAX_ROOMS} salas`));
