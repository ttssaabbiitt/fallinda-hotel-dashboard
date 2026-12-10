# 🏨 Fallinda Hotel - Front Office & Inhouse Backend Dashboard

Dashboard backend & front-office interaktif untuk **FALLINDA HOTEL** dengan referensi langsung dari Google Spreadsheet **INHOUSE REPORTED**.

---

## ✨ Fitur Utama

1. **Dua Tampilan Dashboard**:
   - **Semua Pengunjung**: Menampilkan seluruh data reservasi dengan filter dan ringkasan operasional.
   - **Kedatangan Hari Ini**: Menampilkan reservasi dengan tanggal arrival hari ini, dihitung menurut zona waktu WIB dan diperbarui saat tanggal berganti.
   - Ringkasan khusus kedatangan hari ini menampilkan jumlah reservasi, total pax, dan total harga reservasi.

2. **Dashboard KPI Real-Time**:
   - 👥 **Total Tamu In-House (Pax)**: Jumlah total tamu yang sedang menginap.
   - 🚪 **Okupansi Kamar**: Persentase tingkat keterisian kamar dengan status bar visual.
   - 📥 **Arrival Hari Ini**: Jadwal tamu check-in hari ini.
   - 📤 **Departure Hari Ini**: Jadwal tamu check-out hari ini.
   - 💰 **Total Revenue / Omset**: Kalkulasi otomatis akumulasi pembayaran kamar (IDR).
   - ⏰ **Live Jam & Tanggal WIB**: Penunjuk waktu operasional front office.

3. **Tabel Inhouse Sesuai Google Sheet**:
   - Kolom lengkap: `No`, `Room No`, `Room Type` (Superior, Deluxe Balkon, Single, dll), `FO Status`, `Arrival (Date/Time)`, `Departure (Date/Time)`, `Guest Name`, `Pax`, `Price`, `Payment`, `Remark`, `No HP / WA`, `ID Type & No`, `Address`, `Email`.
   - **Tombol WhatsApp Otomatis**: Klik langsung nomor telepon tamu untuk membuka chat WA konfirmasi booking.
   - **Filter & Pencarian Instan**:
     - Cari berdasarkan nama tamu, nomor kamar, nomor HP, email, atau ID.
     - Filter status: *In-House*, *Confirmed*, *Checked Out*, *Cancelled*.
     - Filter tipe kamar & metode bayar (*Cash*, *QRIS*, *Tiket.com*, *Agoda*, *Traveloka*, *Transfer*).

4. **Manajemen Reservasi & Tamu (CRUD)**:
   - Tambah Check-In / Booking baru via modal.
   - Edit detail reservasi.
   - Perubahan F.O. Status pada form edit disimpan kembali ke Google Sheet agar status tabel mengikuti data terbaru.
   - Simpan dan edit reservasi menggunakan satu permintaan tulis langsung ke SheetDB; daftar yang sudah dimuat di browser dipakai untuk menghindari pembacaan ulang sebelum menyimpan.
   - Satu dropdown memilih nomor dan tipe kamar sekaligus berdasarkan daftar `data/rooms.json`.
   - Quick Check-Out (satu klik untuk mengubah status menjadi 'Checked Out' dan mencatat jam kepulangan).
   - Hapus reservasi.

5. **Export & Print**:
   - 📥 **Export CSV**: Mengunduh data dalam format CSV yang 100% kompatibel dengan Google Spreadsheet hotel.
   - 🖨️ **Cetak Laporan**: Template cetak format A4 rapi untuk laporan harian manager hotel / shift hand-over.

6. **Pembayaran DP & Pelunasan Check-In**:
   - Catat nominal dan metode DP secara bebas, lalu unggah bukti pembayaran JPG, PNG, WEBP, atau PDF (maksimal 2,8 MB).
   - User/staff dan admin dapat mengunggah atau mengganti bukti dari form reservasi.
   - Catat pembayaran lanjutan saat check-in; status pembayaran dan sisa tagihan dihitung otomatis.
   - Fitur ini mencatat pembayaran manual dan bukti transfer; aplikasi tidak memproses transaksi ke penyedia pembayaran.

---

## 🚀 Cara Menjalankan

### 1. Masuk ke direktori proyek:
```bash
cd "C:\Users\Muhamad Tsabit\.gemini\antigravity\scratch\fallinda-hotel-dashboard"
```

### 2. Jalankan Server:
```bash
npm start
```
*(atau `node server.js`)*

### 3. Buka di Browser:
Buka [http://localhost:3000](http://localhost:3000)

---

## 🔌 API Endpoints

- `POST /api/auth/login` : Login dan membuat sesi HttpOnly
- `GET /api/auth/session` : Memvalidasi sesi aktif
- `POST /api/auth/logout` : Mengakhiri sesi
- `GET /api/rooms` : Mengambil daftar nomor kamar dan tipe kamar
- `GET /api/stats` : Mengambil data ringkasan KPI & okupansi
- `GET /api/bookings` : Mengambil daftar tamu (mendukung parameter `search`, `foStatus`, `roomType`, `payment`, `dateStart`, `dateEnd`)
- `GET /api/bookings/:id` : Detail data satu reservasi
- `POST /api/bookings` : Menambah tamu / check-in baru
- `PUT /api/bookings/:id` : Memperbarui data tamu
- `POST /api/bookings/:id/checkout` : Check-out cepat satu klik
- `GET /api/payment-proofs/:id` : Melihat bukti DP dengan sesi login aktif
- `DELETE /api/bookings/:id` : Menghapus reservasi
- `GET /api/export/csv` : Unduh laporan CSV (mendukung parameter `dateStart` dan `dateEnd` berdasarkan tanggal arrival)

Semua endpoint reservasi, statistik, ekspor, bukti pembayaran, dan admin memerlukan sesi login server yang ditandatangani; header role dari browser tidak dipakai untuk otorisasi. Cookie sesi `HttpOnly`, `SameSite=Strict`, dan berumur 8 jam. Password akun disimpan sebagai hash scrypt dan tidak ditampilkan kembali kepada admin. Pendaftaran mandiri dinonaktifkan di Vercel; akun staff dibuat oleh admin.

### SheetDB request limits

Dashboard menggunakan API SheetDB `https://sheetdb.io/api/v1/qqpnfejhhldyn`.

Reservasi baru diberi Timestamp oleh SheetDB agar dapat ditemukan kembali saat diedit, check-out, atau dihapus. Baris lama tanpa Timestamp memakai kolom unik yang divalidasi sebelum perubahan. Pesan error SheetDB ditampilkan bersama kode HTTP agar kesalahan seperti `No results found` dapat ditelusuri.

Pembacaan SheetDB dalam satu instance server di-cache sebentar dan permintaan bersamaan digabung. Perubahan reservasi memakai PATCH/POST langsung tanpa GET tambahan bila Timestamp tersedia; jika SheetDB mengembalikan HTTP 429, aplikasi menampilkan waktu tunggu sebelum mencoba lagi. Batas kuota atau rate limit SheetDB tetap harus pulih di akun/API SheetDB sebelum operasi tulis dapat berhasil.

Setelah data awal dimuat, pencarian, filter, ringkasan KPI, dan cetak laporan menggunakan data di browser sehingga tidak mengirim GET berulang ke SheetDB. Jika pembacaan awal dibatasi, gunakan tombol **Coba lagi** setelah hitung mundur selesai. Ekspor CSV mengambil data terbaru langsung dari SheetDB.

### Kolom pembayaran DP di Google Sheet

Tambahkan header berikut pada baris header Google Sheet yang sama sebelum memakai fitur DP:

- `DP Amount`
- `DP Method`
- `DP Proof`
- `Paid at Check-in`

Bukti pembayaran dan akun staff disimpan di private Vercel Blob pada deployment Vercel. Untuk menyiapkan proyek produksi:

1. Buat Vercel Blob store dengan akses **Private** dan hubungkan ke proyek ini untuk environment Production (serta Preview jika dibutuhkan).
2. Atur environment variable `FALLINDA_AUTH_SECRET` dengan nilai acak minimal 32 karakter.
3. Atur `FALLINDA_ADMIN_USERNAME` dan `FALLINDA_ADMIN_PASSWORD` (minimal 12 karakter) untuk membuat admin pertama. Kredensial ini hanya dipakai saat Blob belum berisi akun; simpan nilainya dengan aman dan jangan commit ke repository.
4. Setelah environment variables tersedia, deploy ulang. Login pertama akan membuat akun admin di private Blob; akun staff berikutnya dapat dibuat dari panel admin. Akun lama di `data/users.json` tidak disalin ke Blob, sehingga staff perlu dibuat ulang oleh admin.

Untuk development lokal, file akun dan bukti tetap menggunakan `data/users.json` dan `data/payment-proofs`. Environment produksi wajib memakai private Blob karena filesystem function Vercel tidak persisten.
