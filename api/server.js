// APOLOPRIMER · servidor de subidas a Cloudflare R2
// Firma subidas (simples y por partes) solo para administradores de Supabase.
// La reproducción se hace directo desde la URL pública del bucket.
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import {
  S3Client, PutObjectCommand, CreateMultipartUploadCommand, UploadPartCommand,
  CompleteMultipartUploadCommand, AbortMultipartUploadCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const env = (k, d) => (process.env[k] || d || '').trim();
const PORT = Number(env('PORT', '8080'));
const ACCOUNT = env('R2_ACCOUNT_ID');
const BUCKET = env('R2_BUCKET', 'apoloprimer');
const PUBLIC = env('R2_PUBLIC_URL').replace(/\/+$/, '');
const SUPABASE_URL = env('SUPABASE_URL').replace(/\/+$/, '');
const SUPABASE_KEY = env('SUPABASE_ANON_KEY');
const ORIGINS = env('ALLOWED_ORIGINS', 'https://apoloprimer-production.up.railway.app').split(',').map(s => s.trim()).filter(Boolean);
const MAX_SIZE = 20 * 1024 ** 3; // 20 GB

const missing = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_PUBLIC_URL', 'SUPABASE_URL', 'SUPABASE_ANON_KEY'].filter(k => !env(k));
if (missing.length) console.warn('Faltan variables:', missing.join(', '));

const s3 = new S3Client({
  region: 'auto',
  endpoint: `https://${ACCOUNT}.r2.cloudflarestorage.com`,
  credentials: { accessKeyId: env('R2_ACCESS_KEY_ID'), secretAccessKey: env('R2_SECRET_ACCESS_KEY') },
});

const publicUrl = key => PUBLIC + '/' + key.split('/').map(encodeURIComponent).join('/');
const safeName = n => String(n || 'archivo').normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/[^A-Za-z0-9._-]+/g, '_').replace(/_+/g, '_').slice(-120) || 'archivo';
const validKey = k => typeof k === 'string' && /^(movies|covers)\/[A-Za-z0-9._-]+$/.test(k);

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

// Comprueba el token de Supabase y que el usuario esté en la tabla admins
const adminCache = new Map();
async function requireAdmin(req) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) throw new HttpError(401, 'Inicia sesión para subir contenido.');
  const hit = adminCache.get(token);
  if (hit && hit.until > Date.now()) return hit.user;
  const headers = { apikey: SUPABASE_KEY, Authorization: `Bearer ${token}` };
  const u = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers });
  if (!u.ok) throw new HttpError(401, 'Tu sesión caducó. Vuelve a iniciar sesión.');
  const user = await u.json();
  const a = await fetch(`${SUPABASE_URL}/rest/v1/admins?select=user_id&user_id=eq.${encodeURIComponent(user.id)}`, { headers });
  const rows = a.ok ? await a.json() : [];
  if (!Array.isArray(rows) || !rows.length) throw new HttpError(403, 'Solo las cuentas administradoras pueden subir contenido.');
  adminCache.set(token, { user, until: Date.now() + 5 * 60 * 1000 });
  if (adminCache.size > 500) adminCache.clear();
  return user;
}

async function readJson(req) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > 1e6) throw new HttpError(413, 'Petición demasiado grande.'); chunks.push(c); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw new HttpError(400, 'JSON no válido.'); }
}

const routes = {
  // Subida simple (portadas)
  async 'POST /upload-url'(body) {
    const folder = body.kind === 'cover' ? 'covers' : 'movies';
    if (Number(body.size) > MAX_SIZE) throw new HttpError(400, 'Archivo demasiado grande.');
    const key = `${folder}/${randomUUID()}-${safeName(body.fileName)}`;
    const uploadUrl = await getSignedUrl(s3, new PutObjectCommand({ Bucket: BUCKET, Key: key, ContentType: body.contentType || 'application/octet-stream' }), { expiresIn: 3600 });
    return { key, uploadUrl, playbackUrl: publicUrl(key) };
  },
  // Subida por partes (películas)
  async 'POST /multipart/create'(body) {
    if (Number(body.size) > MAX_SIZE) throw new HttpError(400, 'Archivo demasiado grande.');
    const key = `movies/${randomUUID()}-${safeName(body.fileName)}`;
    const r = await s3.send(new CreateMultipartUploadCommand({ Bucket: BUCKET, Key: key, ContentType: body.contentType || 'video/mp4' }));
    return { key, uploadId: r.UploadId, playbackUrl: publicUrl(key) };
  },
  async 'POST /multipart/part-url'(body) {
    const n = Number(body.partNumber);
    if (!validKey(body.key) || !body.uploadId || !(n >= 1 && n <= 10000)) throw new HttpError(400, 'Datos de la parte no válidos.');
    const uploadUrl = await getSignedUrl(s3, new UploadPartCommand({ Bucket: BUCKET, Key: body.key, UploadId: body.uploadId, PartNumber: n }), { expiresIn: 3600 });
    return { uploadUrl };
  },
  async 'POST /multipart/complete'(body) {
    if (!validKey(body.key) || !body.uploadId || !Array.isArray(body.parts) || !body.parts.length) throw new HttpError(400, 'Datos incompletos.');
    const Parts = body.parts.map(p => ({ PartNumber: Number(p.PartNumber), ETag: String(p.ETag) })).sort((a, b) => a.PartNumber - b.PartNumber);
    await s3.send(new CompleteMultipartUploadCommand({ Bucket: BUCKET, Key: body.key, UploadId: body.uploadId, MultipartUpload: { Parts } }));
    return { key: body.key, playbackUrl: publicUrl(body.key) };
  },
  async 'POST /multipart/abort'(body) {
    if (!validKey(body.key) || !body.uploadId) throw new HttpError(400, 'Datos incompletos.');
    await s3.send(new AbortMultipartUploadCommand({ Bucket: BUCKET, Key: body.key, UploadId: body.uploadId }));
    return { ok: true };
  },
  async 'POST /optimize-existing'() {
    throw new HttpError(501, 'La optimización de videos no está disponible en este servidor.');
  },
};

function cors(req, res) {
  const origin = req.headers.origin;
  if (origin && (ORIGINS.includes(origin) || ORIGINS.includes('*'))) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type');
    res.setHeader('Access-Control-Max-Age', '86400');
  }
}

function send(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

http.createServer(async (req, res) => {
  cors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const url = new URL(req.url, 'http://x');
  try {
    // Compatibilidad con enlaces antiguos: /stream y /download redirigen al archivo público
    if (req.method === 'GET' && (url.pathname === '/stream' || url.pathname === '/download')) {
      const key = url.searchParams.get('key') || '';
      if (!validKey(key)) throw new HttpError(400, 'Clave no válida.');
      res.writeHead(302, { Location: publicUrl(key), 'Cache-Control': 'public, max-age=3600' });
      return res.end();
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) {
      return send(res, 200, { ok: true, service: 'apoloprimer-upload-api', configured: !missing.length });
    }
    const handler = routes[`${req.method} ${url.pathname}`];
    if (!handler) throw new HttpError(404, 'Ruta no encontrada.');
    if (missing.length) throw new HttpError(503, 'El servidor no está configurado: faltan ' + missing.join(', '));
    await requireAdmin(req);
    const body = await readJson(req);
    send(res, 200, await handler(body));
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) console.error(e);
    send(res, status, { error: status >= 500 && !e.status ? 'Error interno del servidor de subidas.' : e.message });
  }
}).listen(PORT, () => console.log('Apoloprimer upload API en el puerto', PORT));
