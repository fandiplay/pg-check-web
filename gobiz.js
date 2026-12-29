// GoBiz (GoPay Merchant) portal polling — unofficial, own account only.
//
// The merchant portal at portal.gofoodmerchant.co.id talks to
// api.gobiz.co.id. This module logs in with the merchant email+password
// from the environment (never hardcoded, never logged), caches the token
// under data/, and polls recent QRIS transactions so server.js can match
// them against pending orders by exact total. It complements the Android
// notification listener: polling needs no phone, but only works for a
// GoBiz merchant QRIS and depends on an undocumented internal API that
// can change or rate-limit without notice. Poll gently.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const BASE = 'https://api.gobiz.co.id';
const AUTH_BASE = 'https://api.gobiz.co.id'; // portal login page calls GoID here (REACT_APP_GOBIZ_API_HOST); portal host has no /goid route
const CLIENT_ID = 'go-biz-web-new';

const SESSION_UNIQUE_ID = crypto.randomUUID(); // portal keeps one device id per login session

function headers(token) {
  return {
    accept: 'application/json, text/plain, */*',
    'accept-language': 'id',
    'authentication-type': 'go-id',
    authorization: token ? `Bearer ${token}` : 'Bearer',
    'content-type': 'application/json',
    'gojek-country-code': 'ID',
    'gojek-timezone': 'Asia/Jakarta',
    origin: 'https://portal.gofoodmerchant.co.id',
    referer: 'https://portal.gofoodmerchant.co.id/',
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36',
    'x-appversion': process.env.GOBIZ_APP_VERSION || 'platform-v3.133.0-d6701fe1',
    'x-phonemake': 'Windows 10 64-bit',
    'x-phonemodel': 'Chrome 148.0.0.0 on Windows 10 64-bit',
    'x-user-locale': 'en-US',
    'x-deviceos': 'Web',
    'x-platform': 'Web',
    'x-user-type': 'merchant',
    'x-appid': 'go-biz-web-dashboard',
    'x-uniqueid': SESSION_UNIQUE_ID,
  };
}

// Login endpoints reject some HTTP clients; curl is what the portal
// traffic tolerates reliably, so use it when present, fetch otherwise.
async function postJson(url, body, token) {
  const h = headers(token);
  try {
    const args = ['-4', '-sS', '-X', 'POST', url];
    for (const [k, v] of Object.entries(h)) args.push('-H', `${k}: ${v}`);
    args.push('--data-raw', JSON.stringify(body));
    const { stdout } = await execFileAsync('curl', args, { timeout: 30_000 });
    return JSON.parse(stdout);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    const res = await fetch(url, { method: 'POST', headers: h, body: JSON.stringify(body) });
    return res.json();
  }
}

export function normalizePhone(phone) {
  let n = String(phone || '').replace(/\D/g, '');
  if (n.startsWith('62')) n = n.slice(2);
  else if (n.startsWith('0')) n = n.slice(1);
  return n;
}

/** Step 1 of OTP login: ask GoBiz to send an OTP to the merchant phone. */
export async function requestOtp(phone) {
  const data = await postJson(`${AUTH_BASE}/goid/login/request`, {
    client_id: CLIENT_ID,
    phone_number: normalizePhone(phone),
    country_code: '62',
  });
  if (data.errors?.length) throw new Error(`request OTP gagal: ${data.errors[0].message}`);
  const d = data.data || data;
  return {
    rawKeys: Object.keys(d),
    success: data.success ?? null,
    message: d.message || data.message || null,
    otpToken: d.otp_token || d.token || null,
    channel: d.next_state?.state || d.channel || null,
    otpLength: d.otp_length || null,
    expiresIn: d.otp_expires_in || null,
  };
}

/** Step 2: exchange the OTP code for access + refresh tokens. */
export async function verifyOtp(phone, code, otpToken) {
  const data = await postJson(`${AUTH_BASE}/goid/token`, {
    client_id: CLIENT_ID,
    grant_type: 'otp',
    data: { otp: String(code).trim(), otp_token: otpToken },
  });
  if (data.errors?.length || !data.access_token) {
    throw new Error(`login OTP gagal: ${data.errors?.[0]?.message || 'kode salah/kedaluwarsa'}`);
  }
  return { token: data.access_token, refreshToken: data.refresh_token || null };
}

export function normalizeTransactions(data) {
  const list = Array.isArray(data?.transactions) ? data.transactions : [];
  return list
    .map((tx) => ({
      id: String(tx.id || tx.transaction_id || tx.order_id || ''),
      // GoBiz reports gross_amount in sen: 10600000 = Rp106.000.
      amount: typeof tx.gross_amount === 'number' ? tx.gross_amount / 100 : null,
      time: tx.transaction_time ? Date.parse(tx.transaction_time) : null,
      status: String(tx.status || '').toUpperCase(),
      paymentType: String(tx.payment_type || '').toUpperCase(),
    }))
    .filter((tx) => tx.amount > 0 && tx.time);
}

export class GoBizPoller {
  constructor({ email, password, merchantId = '', intervalMs = 10_000, cacheFile, onTransaction, log = console.log }) {
    this.email = email;
    this.password = password;
    this.merchantId = merchantId;
    this.intervalMs = Math.max(5_000, intervalMs);
    this.cacheFile = cacheFile;
    this.onTransaction = onTransaction;
    this.log = log;
    this.token = null;
    this.timer = null;
    this.polling = false;
    this.lastPollAt = null;
    this.lastError = null;
    this.loadCache();
  }

  loadCache() {
    try {
      const c = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
      this.token = c.token || null;
      this.refreshToken = c.refresh_token || null;
      if (!this.merchantId) this.merchantId = c.merchant_id || '';
    } catch { /* first run */ }
  }

  saveCache() {
    try {
      fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true });
      fs.writeFileSync(this.cacheFile, JSON.stringify({ token: this.token, refresh_token: this.refreshToken || null, merchant_id: this.merchantId }));
    } catch { /* cache is best-effort */ }
  }

  async login() {
    if (!this.email || !this.password) {
      if (this.refreshToken) {
        const data = await postJson(`${AUTH_BASE}/goid/token`, {
          client_id: CLIENT_ID,
          grant_type: 'refresh_token',
          data: { refresh_token: this.refreshToken },
        }).catch(() => null);
        if (data?.access_token) {
          this.token = data.access_token;
          this.refreshToken = data.refresh_token || this.refreshToken;
          this.saveCache();
          this.log('[gobiz] token diperbarui');
          return;
        }
      }
      throw new Error('token GoBiz kedaluwarsa — jalankan lagi: node gobiz-login.js');
    }
    await postJson(`${AUTH_BASE}/goid/login/request`, {
      email: this.email, login_type: 'password', client_id: CLIENT_ID,
    }).catch(() => {});
    const data = await postJson(`${AUTH_BASE}/goid/token`, {
      client_id: CLIENT_ID,
      grant_type: 'password',
      data: { email: this.email, password: this.password },
    });
    if (data.errors?.length || !data.access_token) {
      throw new Error(`login GoBiz gagal: ${data.errors?.[0]?.message || 'token tidak diterima'}`);
    }
    this.token = data.access_token;
    this.refreshToken = data.refresh_token || null;
    this.saveCache();
    this.log('[gobiz] login berhasil');
  }

  async ensureMerchant() {
    if (this.merchantId) return;
    const data = await postJson(`${BASE}/v1/merchants/search`, {
      from: 0, to: 50, _source: ['id', 'merchant_name'],
    }, this.token);
    const list = Array.isArray(data) ? data
      : data.merchants || data.data || data.hits?.hits?.map((h) => h._source || h) || data.hits || [];
    if (!list.length) throw new Error('tidak ada merchant di akun GoBiz ini');
    this.merchantId = list[0].id || list[0].merchant_id;
    this.log(`[gobiz] merchant: ${list[0].merchant_name || this.merchantId}`);
    this.saveCache();
  }

  async fetchTransactions() {
    const url = new URL('https://api.gojekapi.com/merchant-analytics/v2/merchants/transactions');
    url.searchParams.set('from', '0');
    url.searchParams.set('size', '50');
    url.searchParams.set('statuses', 'SETTLEMENT,CAPTURE');
    url.searchParams.set('payment_types', 'QRIS,GOPAY');
    url.searchParams.set('start_time', new Date(Date.now() - 24 * 3600_000).toISOString());
    url.searchParams.set('end_time', new Date().toISOString());
    url.searchParams.set('merchant_ids', this.merchantId);
    const res = await fetch(url, { headers: headers(this.token) });
    if (res.status === 401) {
      this.token = null;
      await this.login();
      return this.fetchTransactions();
    }
    if (!res.ok) throw new Error(`transaksi GoBiz HTTP ${res.status}`);
    return normalizeTransactions(await res.json());
  }

  async pollOnce() {
    if (this.polling) return;
    this.polling = true;
    try {
      if (!this.token) await this.login();
      await this.ensureMerchant();
      const txs = await this.fetchTransactions();
      this.lastPollAt = Date.now();
      this.lastError = null;
      for (const tx of txs) await this.onTransaction(tx);
    } catch (e) {
      this.lastError = String(e.message || e);
      this.log(`[gobiz] polling gagal: ${this.lastError}`);
    } finally {
      this.polling = false;
    }
  }

  // One shared timer for every pending order: start() is idempotent, so
  // a second buyer joins the running poll instead of spawning another.
  start() {
    if (this.timer) return false;
    this.log(`[gobiz] polling aktif tiap ${this.intervalMs / 1000} detik`);
    this.pollOnce();
    this.timer = setInterval(() => this.pollOnce(), this.intervalMs);
    this.timer.unref?.();
    return true;
  }

  stop() {
    if (!this.timer) return false;
    clearInterval(this.timer);
    this.timer = null;
    this.log('[gobiz] polling berhenti (tidak ada order pending)');
    return true;
  }

  status() {
    return {
      enabled: true,
      polling_active: Boolean(this.timer),
      merchant_id: this.merchantId || null,
      last_poll_at: this.lastPollAt,
      last_error: this.lastError,
    };
  }
}
