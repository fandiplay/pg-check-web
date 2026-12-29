// One-time GoBiz OTP login for the poller.
// Usage: node gobiz-login.js 08xxxxxxxxxx   (or set GOBIZ_PHONE in .env)
// Sends an OTP to the merchant phone, asks for the code here in the
// terminal, and caches the token in data/gobiz-token.json for server.js.
// The OTP code never leaves this terminal.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { requestOtp, verifyOtp, GoBizPoller } from './gobiz.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
try {
  for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch { /* no .env */ }

const phone = process.argv[2] || process.env.GOBIZ_PHONE || '';
if (!phone) {
  console.error('Isi nomor HP merchant: node gobiz-login.js 08xxxxxxxxxx');
  process.exit(1);
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q) => new Promise((resolve) => rl.question(q, resolve));

try {
  console.log(`Mengirim OTP ke ${phone} ...`);
  const { otpToken, channel, otpLength, expiresIn, rawKeys, success, message } = await requestOtp(phone);
  console.log(`Respons server: success=${success}, field=[${rawKeys.join(', ')}], otp_token=${otpToken ? 'ada' : 'TIDAK ADA'}, message=${JSON.stringify(message)}`);
  if (!otpToken) throw new Error('server tidak memberi sesi OTP (otp_token kosong) — OTP memang tidak dikirim, jangan masukkan kode tebakan');
  console.log(`Kanal OTP: ${channel || 'tidak disebutkan'}, panjang kode: ${otpLength || '?'}, berlaku: ${expiresIn ? `${expiresIn} detik` : '?'}`);
  const code = await ask('Masukkan kode OTP dari SMS/WhatsApp: ');
  const { token, refreshToken } = await verifyOtp(phone, code, otpToken);
  const cacheFile = path.join(ROOT, 'data', 'gobiz-token.json');
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  fs.writeFileSync(cacheFile, JSON.stringify({ token, refresh_token: refreshToken, merchant_id: '' }));
  console.log('Login OTP berhasil, token tersimpan. Memeriksa merchant + transaksi terakhir...');

  const poller = new GoBizPoller({
    email: '', password: '', cacheFile,
    onTransaction: async () => {},
  });
  await poller.ensureMerchant();
  const txs = await poller.fetchTransactions();
  console.log(`Merchant OK. Transaksi QRIS/GoPay 24 jam terakhir: ${txs.length}`);
  for (const tx of txs.slice(0, 5)) {
    console.log(`- Rp${tx.amount.toLocaleString('id-ID')} ${new Date(tx.time).toLocaleString('id-ID')} ${tx.paymentType} ${tx.status}`);
  }
  console.log('Selesai. Jalankan server seperti biasa: node server.js');
} catch (e) {
  console.error('Gagal:', e.message || e);
  process.exitCode = 1;
} finally {
  rl.close();
}
