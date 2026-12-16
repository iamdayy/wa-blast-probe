# wa-blast-probe

Probe standalone buat proyek WA Blast (tomyroft) — membuktikan apakah dua issue kirim
bisa diperbaiki di core lib Baileys, **tanpa** membangun sistem lengkapnya.

## Yang diuji (sesuai permintaan Wisanggeni: session + sendMessage)

1. Buat sesi WhatsApp via **pairing code** (nomor fresh).
2. Memastikan sesi cocok dengan `--sender`; untuk SATU nomor tujuan, cek `onWhatsApp`,
   resolve **LID**, dan baca **tokencontact** + **tc-token** yang tersimpan.
3. Kirim SATU pesan tes, catat hasil pemanggilan `sendMessage` (id atau error) dan
   receipt jika diterima.

## Empat mode

| Mode | Artinya |
|---|---|
| `baseline` | Perilaku stock Baileys 7.x. Token tc-token baru diterbitkan **setelah** pesan pertama terkirim — jadi pesan pertama ke nomor non-kontak berangkat **tanpa** tc-token. Ini hipotesis penyebab gagal. |
| `patched` | Sebelum kirim, terbitkan dulu privacy token ke penerima (`issuePrivacyTokens`) dan simpan. Pengiriman dibatalkan bila token tidak berhasil disimpan. Ini ide patch core-lib-nya, diuji **tanpa fork Baileys**. |
| `diagnose` | **Tidak mengirim pesan.** Hanya mencoba `issuePrivacyTokens` ke JID nomor telepon dan JID LID, mencatat hasil IQ mentah dari server, server props, dan keadaan token sebelum/sesudah. Aman untuk nomor fresh: tidak ada yang terkirim, nomor tidak terbakar. |
| `triggers` | **Tidak mengirim pesan.** Menguji apakah interaksi non-pesan (presence subscribe, foto profil, status, profil bisnis, simpan kontak via app state) memicu lawan/server menerbitkan tc-token untuk kita sebelum pesan pertama. Keadaan token diperiksa setelah tiap aksi; rangkaian berhenti begitu token muncul agar pemicunya jelas. |
| `save-contact` | Reproduce simpan nomor: target disimpan sebagai kontak via app state, app state di-resync, lalu keadaan token dipantau berkala (default 12 × 10 detik). Pesan hanya dikirim bila `--send true` diberikan eksplisit. |

### Temuan 16 Des 2026 (mode patched, sender fresh → non-kontak)

`issuePrivacyTokens` dari sender fresh ke nomor non-kontak dibalas server
dengan IQ **tanpa node `<tokens>`** — tidak ada bytes token yang
dikembalikan, jadi tidak ada yang bisa disimpan sebelum kirim. Ini bukan
bug probe: `storeTcTokensFromIqResult` bawaan Baileys juga mengharapkan
node `<tokens>` dan diam saja kalau tidak ada. Dari source Baileys:
tc-token yang ditempel pengirim adalah token yang diterbitkan **lawan
bicara** dan tiba lewat notifikasi `privacy_token` setelah kontak
pertama; `issuePrivacyTokens` menerbitkan token **untuk penerima**,
bukan menghasilkan token untuk ditempel. Terkonfirmasi 16 Des 2026
malam: mode `diagnose` dari akun mapan memberi hasil identik (IQ kosong
ke JID nomor telepon dan JID LID). Jadi pre-issue sebelum pesan pertama
ke non-kontak tidak bisa menambal 479/ban. Mode `triggers` menguji
celah terakhir: pemicu token dari interaksi non-pesan.

## Cara jalan

```bash
# 1. Node 18+ harus terpasang. Lalu:
npm install

# 2. Baseline ke nomor NON-KONTAK (kasus yang gagal menurut Wisanggeni)
node probe.mjs --sender 62812xxxx --target 62819xxxx --mode baseline

# 3. Baseline ke nomor KONTAK (menurut Wisanggeni ini berhasil)
node probe.mjs --sender 62812xxxx --target 62819xxxx --mode baseline

# 4. Patched ke nomor NON-KONTAK (apakah pre-issue token memperbaikinya?)
node probe.mjs --sender 62812xxxx --target 62819xxxx --mode patched

# 5. Diagnose: issue token saja, tanpa kirim pesan (nomor tidak terbakar)
node probe.mjs --sender 62812xxxx --target 62819xxxx --mode diagnose --auth ./auth_info_diagnose

# 6. Triggers: uji pemicu token non-pesan, tanpa kirim pesan
node probe.mjs --sender 62812xxxx --target 62819xxxx --mode triggers --auth ./auth_info_triggers

# 7. Save-contact: reproduce simpan nomor dulu, pantau token (tanpa kirim)
node probe.mjs --sender 62812xxxx --target 62819xxxx --mode save-contact --auth ./auth_info_save
```

- `--sender`: nomor pengirim (fresh, dari virtusimotp — Tomy yang supply topup).
- `--target`: nomor tujuan, satu per jalan. Format internasional tanpa `+`, mis. `6281234567890`.
- Saat pertama jalan, script mencetak **pairing code** — masukkan di WhatsApp
  (Perangkat Tertaut > Tautkan dengan nomor telepon) di HP nomor pengirim.
- Probe menunggu WebSocket terbuka dan sinyal kesiapan pairing dari server sebelum meminta pairing code.
- Jika pairing sukses dan Baileys menutup socket dengan `515 / restartRequired`, probe menyimpan kredensial lalu membuat ulang socket satu kali.
- Sesi tersimpan di `./auth_info`. Hapus folder itu kalau mau pairing ulang.
- Untuk membandingkan `baseline` dan `patched`, gunakan folder `--auth` terpisah yang belum pernah menyimpan token untuk target. `baseline` bisa menyimpan token setelah kirim, sehingga menjalankan `patched` pada sesi yang sama bukan uji pesan pertama tanpa token.
- Jika sesi yang tersimpan bukan milik `--sender`, probe berhenti sebelum memeriksa tujuan atau mengirim pesan.
- Jika `onWhatsApp` gagal atau tujuan tidak terverifikasi, pesan tidak dikirim.
- Setiap jalan menulis `probe-report-<mode>-<target>-<waktu>.json`.

## Yang dikirim ke klien sebagai bukti

**File `probe-report-*.json` + ringkasan di console — bukan source code ini.**
Kode jangan diserahkan sebelum kesepakatan bayaran + pembayaran pertama jelas
(pelajaran cazhid-absensi: kode diserahkan setelah milestone dibayar).

## Cara membaca hasil

- `onWhatsApp.exists = false` → nomor tidak terverifikasi sebagai akun WA; probe berhenti tanpa mengirim.
- `lid = null` → PN tidak bisa dipetakan ke LID (masalah addressing → kandidat penyebab 479).
- `tcTokenBefore.present = false` + kirim gagal → pesan pertama berangkat tanpa token.
- **Dua hal berbeda, jangan disamakan:**
  - **`tokencontact`** = catatan (entry) per kontak di store `tctoken` Baileys
    (key-nya LID, isi `{ token, timestamp, senderTimestamp }`).
    Di laporan JSON bagiannya `tokenContact` (`tokenContactAfterSend`),
    status `missing` (tidak ada entry), `expired` (timestamp kedaluwarsa,
    aturan ~28 hari), atau `valid`. "tokencontact invalid" = `missing`
    atau `expired`.
  - **`tc-token`** = bytes token yang ditempel ke stanza pesan sebagai node
    `<tctoken>` (di laporan: `tcToken`, `attachedToMessage`).
    "tc-token invalid" = tidak ada bytes yang ditempel (karena tokencontact
    invalid), atau server menolak tokennya. Alurnya: tokencontact invalid →
    pesan pertama ke non-kontak berangkat tanpa tc-token → server menolak
    dengan **479** (atau **463** "missing tctoken for contact" di sisi terima).
  - Di mode `baseline` pesan pertama tetap dikirim tanpa token, di mode
    `patched` token diterbitkan dulu sebelum kirim.
- `patched` berhasil sementara `baseline` gagal pada pengujian terisolasi yang sebanding
  → mendukung hipotesis pre-issue token, tetapi belum membuktikannya sendirian. Ulangi
  pengujian sebelum menyimpulkan patch produksi diperlukan.
- `send.receipts` mencatat update pesan/receipt yang diterima selama 15 detik setelah pengiriman;
  receipt yang tidak muncul dalam jendela itu tidak membuktikan bahwa pesan gagal terkirim.
  Hanya receipt untuk id pesan probe sendiri yang dicatat (update dari history sync disaring).
- Koneksi tertutup `403`/`503` → kemungkinan penolakan/enforcement dari server.
  Hentikan pengujian dan tinjau kebijakan WhatsApp; jangan mencoba menghindarinya
  dengan rotasi nomor atau proxy.

## Catatan

- Hanya tes ke nomor yang Tomy sediakan atau nomor sendiri. Jangan blast ke nomor acak.
- Probe ini tidak mengubah apa pun di server WhatsApp selain mengirim SATU pesan tes
  per jalan dan (di mode patched) satu IQ penerbitan token.
- Dibangun dan diverifikasi terhadap source `@whiskeysockets/baileys@7.0.1`
  (tc-token store, `issuePrivacyTokens`, `lid-mapping`, error 479 = smax-invalid).
  Uji end-to-end (kirim sungguhan) hanya bisa dilakukan dengan nomor asli — belum
  dijalankan di sini karena tidak ada nomor/sesi WhatsApp yang tersedia.
