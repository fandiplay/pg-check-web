# pg-notif-web

Verifikasi pembayaran QRIS **tanpa payment gateway**: order dibuat dengan
kode unik di ujung nominal, QRIS dinamis mengunci totalnya, lalu aplikasi
Android [pg-notif-apk](https://github.com/fandiplay/pg-notif-apk) di HP
penerima meneruskan notifikasi e-wallet ke server ini untuk dicocokkan.

## Alur

1. Pembeli buat order → server alokasikan `total = harga + kode unik 001–999`, berlaku 10 menit.
2. Server membuat QRIS dinamis sebesar `total` persis (nominal terkunci di QR).
3. Pembeli scan & bayar. Notifikasi masuk di HP penerima.
4. pg-notif-apk meneruskan notifikasi ke `POST /api/webhook/notification` (ditandatangani HMAC).
5. Nominal cocok dengan order pending → status `paid` (sekali saja) → callback ke website asal + pesan Telegram. Halaman pembayaran polling status tiap 3 detik.

## QRIS dinamis

Metode gambar QR sama seperti yang sudah dipakai website medsos/Vidloc:
`POST { qris: <payload statis>, amount }` ke API QRIS
(`QRIS_API_URL`, default `https://qris.tokocoding.my.id/api/qris/dynamic`),
hasilnya `qrImageDataUrl` ditampilkan ke pembeli.

Bedanya dari medsos: panggilan itu sekarang dari **server**, dan payload
statis disimpan di `.env` (`STATIC_QRIS`), bukan tertanam di kode yang
terkirim ke browser. Payload dinamisnya juga dibangun lokal di `qris.js`
(ubah tag 01 jadi dinamis, isi tag 54 nominal, hitung ulang CRC16) dan
dikembalikan sebagai `qris_payload`, jadi order tetap punya payload valid
walaupun API gambar sedang mati.

## Jalanin di Termux (lokal, satu HP dengan listener)

```bash
pkg install nodejs git
git clone https://github.com/fandiplay/pg-notif-web.git
cd pg-notif-web
cp .env.example .env
nano .env              # isi STATIC_QRIS + WEBHOOK_SECRET
node server.js         # .env terbaca otomatis, port 3300
```

Buka `http://127.0.0.1:3300` di browser HP. Di aplikasi pg-notif-apk isi
URL server `http://127.0.0.1:3300` dan secret yang sama. Aktifkan
`termux-wake-lock` supaya server tidak dimatikan saat layar mati.
Mode lokal ini hanya untuk HP itu sendiri; pembeli dari luar tidak bisa
mengaksesnya (untuk itu deploy ke VPS + HTTPS).

## Jalanin di komputer/VPS

```bash
cp .env.example .env   # isi STATIC_QRIS + WEBHOOK_SECRET
node server.js         # default port 3300
node test.mjs          # tes konversi QRIS + alur order/notifikasi
```

Tanpa dependency, Node >= 18. Order tersimpan di `data/orders.json`
(restart tidak menghilangkan order pending).

## API

| Endpoint | Fungsi |
|---|---|
| `POST /api/orders` `{base_amount, product?, order_id?, callback_url?}` | Buat order, balas total + QR |
| `GET /api/orders/:id` | Cek status (`pending` / `paid` / `expired`) |
| `POST /api/webhook/notification` | Dari pg-notif-apk, header `x-signature` HMAC-SHA256 |
| `POST /api/heartbeat` | Dari pg-notif-apk tiap 5 menit |
| `GET /healthz` | Status server + heartbeat listener terakhir |

## Deploy (VPS)

Jalankan terisolasi dari proyek lain: port sendiri (3300), proses PM2
sendiri, hostname tunnel sendiri.

```bash
git clone https://github.com/fandiplay/pg-notif-web.git /var/www/pg-notif-web
cd /var/www/pg-notif-web && cp .env.example .env && nano .env
pm2 start server.js --name pg-notif-web --env production
pm2 save
```

Wajib HTTPS di depan (mis. Cloudflare Tunnel hostname baru → `localhost:3300`)
karena webhook membawa secret HMAC.

## Jalur kedua: polling GoBiz (opsional)

Selain listener HP, server bisa polling riwayat transaksi portal GoBiz
(GoPay Merchant) tiap beberapa detik dan mencocokkan nominal unik yang
sama ke order pending. Aktifkan dengan login OTP sekali jalan:
`node gobiz-login.js 08xxxxxxxxxx` (kode OTP dimasukkan di terminal,
token tersimpan di `data/gobiz-token.json`), lalu isi `GOBIZ_PHONE`
di `.env`. Email+password portal (`GOBIZ_EMAIL`/`GOBIZ_PASSWORD`)
juga bisa kalau akunmu punya password. Status polling terlihat di `GET /healthz`. Ini API internal
tidak resmi: bisa berubah/kena limit, jadi interval jangan di bawah
5 detik dan QNCheck tetap disiapkan sebagai cadangan.

## Batasan jujur

- HP penerima harus online, aplikasi e-wallet login, notifikasi aktif, dan
  listener tidak dimatikan battery saver. Heartbeat membuat HP mati
  *terlihat* di `/healthz`, bukan diam-diam gagal.
- `ALLOWED_PACKAGES` harus sesuai aplikasi penerima QRIS kamu
  (DANA `id.dana`, Shopee `com.shopee.id`). Salah package = notifikasi
  asli ikut terabaikan.
- Format teks notifikasi e-wallet bisa berubah kapan saja; parser nominal
  (`Rp...`) perlu dicek terhadap notifikasi asli dan tetap siapkan
  verifikasi manual sebagai cadangan.
- API gambar QRIS pihak ketiga bisa mati/rate-limit dan melihat nominal
  transaksi. Payload lokal adalah cadangannya.
- Ini bukan payment gateway resmi: tidak ada jaminan settlement/refund,
  volume besar di akun personal bisa kena limit/review penyedia e-wallet.
