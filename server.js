// pg-notif-web — payment verification by Android notification + unique code.
//
// Flow: website creates an order (base amount + unique code, dynamic QRIS
// with the total locked in) -> buyer pays -> the pg-notif-apk listener on
// the receiving phone forwards the wallet notification here -> exact-total
// match marks the order paid once -> callback URL + Telegram are notified.
//
// Zero dependencies, Node >= 18. Orders persist to data/orders.json.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toDynamicQris, fetchQrImage } from './qris.js';
import { GoBizPoller } from './gobiz.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));

// Auto-load .env next to server.js (Termux-friendly: just `node server.js`).
// Real environment variables win over .env values.
try {
  for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch { /* no .env file: environment only */ }
const PORT = Number(process.env.PORT || 3300);
// Two receiving channels can run side by side with the same exact total:
// GoPay Merchant (verified by GoBiz polling, phone may be away) and a
// listener wallet such as Shopee/DANA (verified by QNCheck notification).
// STATIC_QRIS stays as the legacy single-channel fallback.
const QRIS_CHANNELS = [
  { id: 'gopay', label: process.env.QRIS_GOPAY_LABEL || 'GoPay Merchant', payload: process.env.STATIC_QRIS_GOPAY || '' },
  { id: 'listener', label: process.env.QRIS_LISTENER_LABEL || 'Shopee / DANA', payload: process.env.STATIC_QRIS_LISTENER || '' },
].filter((c) => c.payload);
if (!QRIS_CHANNELS.length && process.env.STATIC_QRIS) {
  QRIS_CHANNELS.push({ id: 'utama', label: 'QRIS', payload: process.env.STATIC_QRIS });
}
const SECRET = process.env.WEBHOOK_SECRET || '';
if (!SECRET) {
  console.error('WEBHOOK_SECRET wajib diisi di .env (mis. hasil `openssl rand -hex 32`). Server menolak jalan tanpa secret agar webhook tidak bisa dipalsukan.');
  process.exit(1);
}
const QRIS_API_URL = process.env.QRIS_API_URL || 'https://qris.tokocoding.my.id/api/qris/dynamic';
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const TG_CHAT = process.env.TELEGRAM_CHAT_ID || '';
const ORDER_TTL_MS = Number(process.env.ORDER_TTL_MINUTES || 5) * 60_000; // buyer pays within 5 minutes
const ALLOWED_PACKAGES = (process.env.ALLOWED_PACKAGES || 'id.dana,com.shopee.id')
  .split(',').map((s) => s.trim()).filter(Boolean);
const DATA_FILE = process.env.DATA_FILE || path.join(ROOT, 'data', 'orders.json');
const SETTINGS_FILE = path.join(ROOT, 'data', 'settings.json');
const DASH_USER = process.env.DASHBOARD_USER || '';
const DASH_PASS = process.env.DASHBOARD_PASSWORD || '';
let settings = { default_channel: 'both' }; // both | gopay | listener
try { settings = { ...settings, ...JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) }; } catch {}
function saveSettings() {
  fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2));
}
function activeChannels() {
  if (settings.default_channel === 'both') return QRIS_CHANNELS;
  const one = QRIS_CHANNELS.filter((c) => c.id === settings.default_channel);
  return one.length ? one : QRIS_CHANNELS;
}
function dashToken() {
  return crypto.createHmac('sha256', SECRET).update(`dashboard:${DASH_USER}`).digest('hex');
}
function dashAuthed(req) {
  if (!DASH_USER || !DASH_PASS) return false;
  const cookie = String(req.headers.cookie || '');
  return cookie.split(';').some((c) => c.trim() === `dash=${dashToken()}`);
}

// ---------- storage ----------
let orders = new Map();
let seenNotifications = new Set();
let lastHeartbeat = null;

function loadStore() {
  try {
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    orders = new Map(raw.orders.map((o) => [o.order_id, o]));
    seenNotifications = new Set(raw.seen || []);
  } catch { /* first run */ }
}
function saveStore() {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ orders: [...orders.values()], seen: [...seenNotifications] }));
  fs.renameSync(tmp, DATA_FILE);
}
loadStore();

// ---------- helpers ----------
function json(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
function signatureOk(raw, header) {
  if (!SECRET) return false; // no secret configured: reject everything
  if (!header) return false;
  const expected = crypto.createHmac('sha256', SECRET).update(raw).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(String(header));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
// "Kamu menerima Rp10.123 dari ..." -> 10123 ; handles "Rp 10.123,00"
export function parseAmount(text) {
  const m = String(text || '').match(/Rp\.?\s*([\d.]+)(?:,00)?/i);
  if (!m) return null;
  const n = Number(m[1].replace(/\./g, ''));
  return Number.isInteger(n) && n > 0 ? n : null;
}
function allocateTotal(baseAmount) {
  const now = Date.now();
  const taken = new Set([...orders.values()]
    .filter((o) => o.status === 'pending' && o.expires_at > now)
    .map((o) => o.total));
  for (let i = 0; i < 999; i++) {
    const code = 1 + Math.floor(Math.random() * 999);
    if (!taken.has(baseAmount + code)) return { code, total: baseAmount + code };
  }
  return null;
}
function publicOrder(o) {
  const { callback_url, ...rest } = o;
  return rest;
}
async function notifyTelegram(text) {
  if (!TG_TOKEN || !TG_CHAT) return;
  await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: TG_CHAT, text }),
  }).catch(() => {});
}
let gobizPoller = null;

// Polling only while at least one order is pending: the first buyer starts
// the single shared poller, later buyers join it, and it stops by itself
// when the last pending order is paid or expires. Idle server = no GoBiz
// traffic at all.
function pendingCount() {
  const now = Date.now();
  return [...orders.values()].filter((o) => o.status === 'pending' && o.expires_at > now).length;
}
function syncPolling() {
  if (!gobizPoller) return;
  if (pendingCount() > 0) gobizPoller.start();
  else gobizPoller.stop();
}

async function markPaid(order, amount, source) {
  order.status = 'paid';
  order.paid_at = Date.now();
  order.paid_via = source;
  saveStore();
  syncPolling();
  console.log(`[paid] order ${order.order_id} Rp${amount} via ${source}`);
  await Promise.all([
    notifyCallback(order),
    notifyTelegram(`✅ Pembayaran masuk Rp${amount.toLocaleString('id-ID')} — order ${order.order_id} LUNAS (${source})`),
  ]);
}

// GoBiz portal polling (optional): match recent QRIS transactions to
// pending orders. Transaction time must fall inside the order window so
// an old payment with the same total can never settle a new order.
async function onGoBizTransaction(tx) {
  const key = `gobiz:${tx.id || `${tx.amount}:${tx.time}`}`;
  if (seenNotifications.has(key)) return;
  const order = [...orders.values()].find(
    (o) => o.status === 'pending' && o.total === tx.amount
      && tx.time >= o.created_at - 60_000 && tx.time <= o.expires_at + 60_000,
  );
  if (!order) return;
  seenNotifications.add(key);
  await markPaid(order, tx.amount, 'gobiz-polling');
}

async function notifyCallback(order) {
  if (!order.callback_url) return;
  await fetch(order.callback_url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ order_id: order.order_id, status: 'paid', total: order.total }),
  }).catch(() => {});
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (req.method === 'GET' && url.pathname === '/healthz') {
      return json(res, 200, { ok: true, listener_last_heartbeat: lastHeartbeat, gobiz: gobizPoller ? gobizPoller.status() : { enabled: false } });
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
      return res.end(html);
    }

    if (req.method === 'GET' && url.pathname === '/dashboard') {
      const html = fs.readFileSync(path.join(ROOT, 'public', 'dashboard.html'));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
      return res.end(html);
    }
    if (req.method === 'POST' && url.pathname === '/api/dashboard/login') {
      if (!DASH_USER || !DASH_PASS) return json(res, 503, { error: 'DASHBOARD_USER / DASHBOARD_PASSWORD belum diisi di .env' });
      const body = JSON.parse((await readBody(req)).toString() || '{}');
      const okUser = crypto.timingSafeEqual(Buffer.from(String(body.user || '').padEnd(64).slice(0, 64)), Buffer.from(DASH_USER.padEnd(64).slice(0, 64)));
      const okPass = crypto.timingSafeEqual(Buffer.from(String(body.password || '').padEnd(64).slice(0, 64)), Buffer.from(DASH_PASS.padEnd(64).slice(0, 64)));
      if (!okUser || !okPass) return json(res, 401, { error: 'user / password salah' });
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': `dash=${dashToken()}; HttpOnly; Path=/; Max-Age=86400; SameSite=Lax` });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (url.pathname.startsWith('/api/dashboard/')) {
      if (!dashAuthed(req)) return json(res, 401, { error: 'login dulu' });
      if (req.method === 'GET' && url.pathname === '/api/dashboard/status') {
        return json(res, 200, {
          settings,
          channels: QRIS_CHANNELS.map((c) => ({ id: c.id, label: c.label })),
          pending: pendingCount(),
          gobiz: gobizPoller ? gobizPoller.status() : { enabled: false },
          listener_last_heartbeat: lastHeartbeat,
          orders: [...orders.values()].sort((a, b) => b.created_at - a.created_at).slice(0, 20)
            .map((o) => ({ order_id: o.order_id, product: o.product, total: o.total, status: o.status, paid_via: o.paid_via || null, created_at: o.created_at, expires_at: o.expires_at })),
        });
      }
      if (req.method === 'POST' && url.pathname === '/api/dashboard/settings') {
        const body = JSON.parse((await readBody(req)).toString() || '{}');
        if (!['both', 'gopay', 'listener'].includes(body.default_channel)) return json(res, 400, { error: 'default_channel harus both/gopay/listener' });
        settings.default_channel = body.default_channel;
        saveSettings();
        return json(res, 200, { ok: true, settings });
      }
    }

    // Create order + dynamic QRIS for the exact total (base + unique code).
    if (req.method === 'POST' && url.pathname === '/api/orders') {
      const body = JSON.parse((await readBody(req)).toString() || '{}');
      const base = Number(body.base_amount);
      if (!Number.isInteger(base) || base <= 0) return json(res, 400, { error: 'base_amount invalid' });
      const channels = activeChannels();
      if (!channels.length) return json(res, 503, { error: 'STATIC_QRIS_GOPAY / STATIC_QRIS_LISTENER belum diisi di .env server' });
      const alloc = allocateTotal(base);
      if (!alloc) return json(res, 503, { error: 'kode unik habis, coba lagi sebentar' });
      const order = {
        order_id: body.order_id || crypto.randomUUID(),
        product: String(body.product || '').slice(0, 120),
        base_amount: base,
        unique_code: alloc.code,
        total: alloc.total,
        status: 'pending',
        callback_url: body.callback_url || null,
        qris_payload: toDynamicQris(channels[0].payload, alloc.total),
        qr_image: null,
        qris_options: channels.map((c) => ({
          id: c.id, label: c.label,
          qris_payload: toDynamicQris(c.payload, alloc.total),
          qr_image: null,
        })),
        created_at: Date.now(),
        expires_at: Date.now() + ORDER_TTL_MS,
        paid_at: null,
      };
      // Best-effort QR images for every channel; payloads remain valid.
      await Promise.all(order.qris_options.map(async (opt, i) => {
        try { opt.qr_image = await fetchQrImage(channels[i].payload, alloc.total, QRIS_API_URL); }
        catch (e) { opt.qr_image_error = String(e.message || e); }
      }));
      order.qr_image = order.qris_options[0]?.qr_image || null;
      orders.set(order.order_id, order);
      saveStore();
      syncPolling();
      return json(res, 201, publicOrder(order));
    }

    // Android listener forwards a wallet notification.
    if (req.method === 'POST' && url.pathname === '/api/webhook/notification') {
      const raw = await readBody(req);
      if (!signatureOk(raw, req.headers['x-signature'])) return json(res, 401, { error: 'bad signature' });
      const body = JSON.parse(raw.toString() || '{}');
      if (body.package && !ALLOWED_PACKAGES.includes(body.package)) {
        return json(res, 200, { matched: false, reason: 'ignored package' });
      }
      const amount = Number(body.amount) || parseAmount(`${body.title || ''} ${body.text || ''}`);
      if (!amount) return json(res, 200, { matched: false, reason: 'amount not found in notification' });
      const hash = crypto.createHash('sha256').update(raw).digest('hex');
      if (seenNotifications.has(hash)) return json(res, 200, { matched: false, reason: 'duplicate notification' });
      seenNotifications.add(hash);
      const now = Date.now();
      const order = [...orders.values()].find(
        (o) => o.status === 'pending' && o.total === amount && o.expires_at > now,
      );
      if (!order) { saveStore(); return json(res, 200, { matched: false, reason: 'no pending order with that total', amount }); }
      await markPaid(order, amount, 'listener');
      return json(res, 200, { matched: true, order_id: order.order_id, status: 'paid' });
    }

    // Listener heartbeat so a dead phone app is visible, not silent.
    if (req.method === 'POST' && url.pathname === '/api/heartbeat') {
      const raw = await readBody(req);
      if (!signatureOk(raw, req.headers['x-signature'])) return json(res, 401, { error: 'bad signature' });
      lastHeartbeat = Date.now();
      return json(res, 200, { ok: true });
    }

    const m = url.pathname.match(/^\/api\/orders\/(.+)$/);
    if (req.method === 'GET' && m) {
      const order = orders.get(decodeURIComponent(m[1]));
      if (!order) return json(res, 404, { error: 'not found' });
      if (order.status === 'pending' && order.expires_at <= Date.now()) {
        order.status = 'expired';
        saveStore();
      }
      return json(res, 200, publicOrder(order));
    }

    return json(res, 404, { error: 'not found' });
  } catch (e) {
    return json(res, 500, { error: String(e.message || e) });
  }
});

if (import.meta.url === `file://${process.argv[1]}`) {
  server.listen(PORT, () => {
    console.log(`pg-notif-web on :${PORT} (packages: ${ALLOWED_PACKAGES.join(', ')})`);
    if ((process.env.GOBIZ_EMAIL && process.env.GOBIZ_PASSWORD) || process.env.GOBIZ_PHONE) {
      gobizPoller = new GoBizPoller({
        email: process.env.GOBIZ_EMAIL || '',
        password: process.env.GOBIZ_PASSWORD || '',
        merchantId: process.env.GOBIZ_MERCHANT_ID || '',
        intervalMs: Number(process.env.GOBIZ_POLL_SECONDS || 10) * 1000,
        cacheFile: path.join(ROOT, 'data', 'gobiz-token.json'),
        onTransaction: onGoBizTransaction,
      });
      // Not started here: polling wakes on the first pending order.
      syncPolling();
      setInterval(() => {
        const now = Date.now();
        let changed = false;
        for (const o of orders.values()) {
          if (o.status === 'pending' && o.expires_at <= now) { o.status = 'expired'; changed = true; }
        }
        if (changed) saveStore();
        syncPolling();
      }, 5000).unref?.();
    }
  });
}
export default server;
