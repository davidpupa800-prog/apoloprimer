// APOLOPRIMER · navegador remoto compartido por sala
// Lanza un Chromium real por sala y transmite su pantalla (JPEG por WebSocket)
// a todos los conectados. Solo el anfitrión de la sala puede navegar, hacer
// clic o escribir; el resto solo observa — igual que el control de la
// reproducción de películas en esta misma app.
import http from 'node:http';
import { chromium } from 'playwright-core';
import { WebSocketServer, WebSocket } from 'ws';

const env = (k, d) => (process.env[k] || d || '').trim();
const PORT = Number(env('PORT', '8080'));
const SUPABASE_URL = env('SUPABASE_URL').replace(/\/+$/, '');
const SUPABASE_KEY = env('SUPABASE_ANON_KEY');
const ORIGINS = env('ALLOWED_ORIGINS', 'https://apoloprimer-production.up.railway.app').split(',').map(s => s.trim()).filter(Boolean);
const MAX_ROOMS = Number(env('MAX_ROOMS', '3'));
const MAX_CLIENTS_PER_ROOM = Number(env('MAX_CLIENTS_PER_ROOM', '20'));
const IDLE_TIMEOUT_MS = Number(env('IDLE_TIMEOUT_MS', String(2 * 60 * 1000)));
const VIEWPORT = { width: Number(env('VIEWPORT_WIDTH', '1280')), height: Number(env('VIEWPORT_HEIGHT', '720')) };
const DPR = Number(env('DEVICE_SCALE', '1.5'));
const FRAME_MS = Number(env('FRAME_MS', '33'));
const START_URL = env('START_URL', 'https://search.brave.com');

const missing = ['SUPABASE_URL', 'SUPABASE_ANON_KEY'].filter(k => !env(k));
if (missing.length) console.warn('Faltan variables:', missing.join(', '));

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

// Verifica el token de Supabase: cualquier cuenta registrada puede entrar,
// no solo administradores (a diferencia de la API de subidas).
const userCache = new Map();
async function verifyUser(token) {
  if (!token) throw new HttpError(401, 'Inicia sesión para usar el navegador.');
  const hit = userCache.get(token);
  if (hit && hit.until > Date.now()) return hit.user;
  const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${token}` } });
  if (!r.ok) throw new HttpError(401, 'Tu sesión caducó. Vuelve a iniciar sesión.');
  const user = await r.json();
  userCache.set(token, { user, until: Date.now() + 5 * 60 * 1000 });
  if (userCache.size > 1000) userCache.clear();
  return user;
}

async function getRoomOwner(code, token) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/rooms?select=owner_id&code=eq.${encodeURIComponent(code)}`, {
    headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${token}` },
  });
  const rows = r.ok ? await r.json() : [];
  if (!Array.isArray(rows) || !rows.length) throw new HttpError(404, 'No encontramos esa sala.');
  return rows[0].owner_id;
}

// Protección básica contra SSRF: solo http/https y nada de redes internas.
function isBlockedUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return true; }
  if (!/^https?:$/.test(u.protocol)) return true;
  const h = u.hostname.toLowerCase();
  if (h === 'localhost' || h === '0.0.0.0' || h === '::1') return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^169\.254\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(h)) return true;
  if (/^192\.168\./.test(h)) return true;
  return false;
}

function toNavigableUrl(input) {
  const raw = String(input || '').trim();
  if (!raw) return START_URL;
  const looksLikeUrl = /^https?:\/\//i.test(raw) || (/^[\w-]+(\.[\w-]+)+(\/.*)?$/i.test(raw) && !raw.includes(' '));
  if (looksLikeUrl) return /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  return `https://search.brave.com/search?q=${encodeURIComponent(raw)}&source=web`;
}

const rooms = new Map(); // code -> RoomBrowser

async function applyViewport(room, width, height) {
  const w = Math.max(320, Math.min(1280, Math.round(width) || VIEWPORT.width));
  const h = Math.max(320, Math.min(1600, Math.round(height) || VIEWPORT.height));
  room.viewport = { width: w, height: h };
  await room.page.setViewportSize(room.viewport);
  try { await room.cdp.send('Page.stopScreencast'); } catch {}
  await room.cdp.send('Page.startScreencast', { format: 'jpeg', quality: 65, maxWidth: Math.round(w * DPR), maxHeight: Math.round(h * DPR), everyNthFrame: 1 });
  broadcast(room, { type: 'state', url: room.page.url(), viewport: room.viewport });
}

async function createRoomBrowser(code) {
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--disable-smooth-scrolling', '--mute-audio', '--disable-extensions', '--disable-background-networking', '--disable-sync', '--disable-translate'],
  });
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: DPR, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36' });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  const room = { browser, context, page, cdp, code, clients: new Map(), idleTimer: null, viewport: { ...VIEWPORT } };
  cdp.on('Page.screencastFrame', async ({ data, sessionId }) => {
    sendFrame(room, data);
    try { await cdp.send('Page.screencastFrameAck', { sessionId }); } catch {}
  });
  // Detecta videos directos (mp4/webm/HLS) para ofrecerlos en el reproductor de la sala.
  page.on('response', resp => {
    try {
      const url = resp.url();
      if (!/^https:\/\//i.test(url) || url.length > 2000) return;
      const ct = String(resp.headers()['content-type'] || '').toLowerCase();
      const isMedia = /^video\//.test(ct) || ct.includes('mpegurl') || /\.(mp4|webm|m3u8)(\?|$)/i.test(url);
      if (!isMedia || /\.(ts|m4s)(\?|$)/i.test(url) || ct.includes('mp2t')) return;
      if (room.media === url || (room.media && /\.m3u8/i.test(room.media) && /\.m3u8/i.test(url))) return;
      room.media = url;
      broadcast(room, { type: 'media', url });
    } catch {}
  });
  page.on('framenavigated', frame => {
    if (frame !== page.mainFrame()) return;
    room.media = null;
    broadcast(room, { type: 'media', url: null });
    broadcast(room, { type: 'state', url: page.url() });
  });
  await cdp.send('Page.enable');
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 65, maxWidth: Math.round(VIEWPORT.width * DPR), maxHeight: Math.round(VIEWPORT.height * DPR), everyNthFrame: 1 });
  try { await page.goto(START_URL, { waitUntil: 'domcontentloaded', timeout: 15000 }); } catch {}
  rooms.set(code, room);
  return room;
}

// Los cuadros van como binario y con control de flujo: cada cliente confirma (ack)
// lo que recibe y solo se le mandan hasta 2 cuadros sin confirmar, así la imagen
// nunca se atrasa. Si va lento, se salta a siempre el cuadro más reciente.
function sendFrame(room, b64) {
  room.latest = Buffer.from(b64, 'base64');
  room.seq = (room.seq || 0) + 1;
  if (room.frameTimer) return;
  const wait = Math.max(0, FRAME_MS - (Date.now() - (room.lastFrameAt || 0)));
  room.frameTimer = setTimeout(() => { room.frameTimer = null; pumpFrames(room); }, wait);
}

function pumpFrames(room) {
  if (!room.latest) return;
  const now = Date.now();
  for (const [ws, c] of room.clients) {
    if (ws.readyState !== WebSocket.OPEN) continue;
    if (c.inflight >= 2 && now - (c.sentAt || 0) > 1000) c.inflight = 0; // ack perdido
    if (c.inflight >= 2 || (c.lastSeq || 0) >= room.seq) continue;
    ws.send(room.latest, { binary: true });
    c.inflight = (c.inflight || 0) + 1; c.lastSeq = room.seq; c.sentAt = now;
    room.lastFrameAt = now;
  }
}

function broadcast(room, msg) {
  const data = JSON.stringify(msg);
  for (const ws of room.clients.keys()) { if (ws.readyState === WebSocket.OPEN) ws.send(data); }
}

async function destroyRoomBrowser(code) {
  const room = rooms.get(code);
  if (!room) return;
  rooms.delete(code);
  try { await room.cdp.send('Page.stopScreencast'); } catch {}
  try { await room.context.close(); } catch {}
  try { await room.browser.close(); } catch {}
}

function scheduleIdleClose(room) {
  clearTimeout(room.idleTimer);
  room.idleTimer = setTimeout(() => { if (!room.clients.size) destroyRoomBrowser(room.code); }, IDLE_TIMEOUT_MS);
}

function sendState(ws, room, isOwner) {
  ws.send(JSON.stringify({ type: 'state', url: room.page.url(), canControl: isOwner, viewport: room.viewport }));
  if (room.media) ws.send(JSON.stringify({ type: 'media', url: room.media }));
}

async function handleControl(room, isOwner, msg) {
  if (!isOwner) return;
  const { page } = room;
  try {
    switch (msg.type) {
      case 'navigate': {
        const url = toNavigableUrl(msg.url);
        if (isBlockedUrl(url)) { broadcast(room, { type: 'denied', reason: 'Esa dirección no está permitida.' }); break; }
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
        broadcast(room, { type: 'state', url: page.url() });
        break;
      }
      case 'back': await page.goBack({ waitUntil: 'domcontentloaded' }).catch(() => {}); broadcast(room, { type: 'state', url: page.url() }); break;
      case 'forward': await page.goForward({ waitUntil: 'domcontentloaded' }).catch(() => {}); broadcast(room, { type: 'state', url: page.url() }); break;
      case 'reload': await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {}); break;
      case 'viewport': await applyViewport(room, msg.width, msg.height); break;
      case 'click': await page.mouse.click(Number(msg.x) || 0, Number(msg.y) || 0); break;
      case 'touch': {
        const t = msg.phase === 'start' ? 'touchStart' : msg.phase === 'move' ? 'touchMove' : 'touchEnd';
        const pts = t === 'touchEnd' ? [] : [{ x: Math.round(Number(msg.x) || 0), y: Math.round(Number(msg.y) || 0) }];
        room.cdp.send('Input.dispatchTouchEvent', { type: t, touchPoints: pts }).catch(() => {});
        break;
      }
      case 'wheel': {
        const vp = room.viewport || VIEWPORT;
        room.cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: Math.round(vp.width / 2), y: Math.round(vp.height / 2), deltaX: Number(msg.dx) || 0, deltaY: Number(msg.dy) || 0 }).catch(() => {});
        break;
      }
      case 'keydown': if (msg.key) await page.keyboard.down(String(msg.key)); break;
      case 'keyup': if (msg.key) await page.keyboard.up(String(msg.key)); break;
      case 'text': if (msg.text) await page.keyboard.insertText(String(msg.text)); break;
    }
  } catch {
    // Puede fallar si la página navegó justo durante el gesto; se ignora.
  }
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && (req.url === '/' || req.url === '/health')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, service: 'apoloprimer-browser', rooms: rooms.size, configured: !missing.length }));
  }
  res.writeHead(404);
  res.end();
});

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const origin = req.headers.origin;
  const path = (req.url || '').split('?')[0];
  if (path !== '/ws' || (origin && !ORIGINS.includes(origin) && !ORIGINS.includes('*'))) {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
});

wss.on('connection', ws => {
  let joined = null; // { code, isOwner }
  const authTimer = setTimeout(() => { if (!joined) ws.close(1008, 'auth timeout'); }, 8000);

  ws.on('message', async raw => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

    if (!joined) {
      if (msg.type !== 'auth') return;
      clearTimeout(authTimer);
      try {
        if (missing.length) throw new HttpError(503, 'El navegador remoto no está configurado.');
        const code = String(msg.room || '').trim().toUpperCase();
        if (!code) throw new HttpError(400, 'Falta el código de la sala.');
        const user = await verifyUser(msg.token);
        const ownerId = await getRoomOwner(code, msg.token);
        const isOwner = ownerId === user.id;
        let room = rooms.get(code);
        if (!room) {
          if (rooms.size >= MAX_ROOMS) throw new HttpError(503, 'Demasiadas salas usando el navegador a la vez. Inténtalo en unos minutos.');
          room = await createRoomBrowser(code);
        }
        if (room.clients.size >= MAX_CLIENTS_PER_ROOM) throw new HttpError(503, 'Esta sala alcanzó el máximo de espectadores del navegador.');
        clearTimeout(room.idleTimer);
        room.clients.set(ws, { userId: user.id, isOwner, inflight: 0, lastSeq: 0, sentAt: 0 });
        joined = { code, isOwner };
        sendState(ws, room, isOwner);
      } catch (e) {
        ws.send(JSON.stringify({ type: 'error', message: e.message || 'No se pudo conectar.' }));
        ws.close();
      }
      return;
    }

    const room = rooms.get(joined.code);
    if (!room) return;
    if (msg.type === 'ack') {
      const c = room.clients.get(ws);
      if (c) { c.inflight = Math.max(0, (c.inflight || 0) - 1); pumpFrames(room); }
      return;
    }
    await handleControl(room, joined.isOwner, msg);
  });

  ws.on('close', () => {
    clearTimeout(authTimer);
    if (!joined) return;
    const room = rooms.get(joined.code);
    if (!room) return;
    room.clients.delete(ws);
    if (!room.clients.size) scheduleIdleClose(room);
  });
});

process.on('SIGTERM', async () => {
  for (const code of [...rooms.keys()]) await destroyRoomBrowser(code);
  process.exit(0);
});

server.listen(PORT, () => console.log('Apoloprimer browser service en el puerto', PORT));
