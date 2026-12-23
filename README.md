# Absensi Lokal (Offline PWA)

Aplikasi absensi karyawan manual berbasis **Web / PWA (100% Offline)** yang berjalan langsung di browser laptop Anda, lengkap dengan:

- **Input Absensi Harian:** Status `H` (Hadir), `I` (Izin), `S` (Sakit), `A` (Alpha) + catatan per hari, tombol cepat *Tandai Semua Hadir*, dan penyimpanan otomatis.
- **Manajemen Data Karyawan:** Tambah, edit, import massal (CSV/teks), arsip (*soft delete* agar riwayat Excel bulan lalu tidak hilang), dan hapus permanen.
- **Unduh Excel (`.xlsx`) hingga 31 Hari:** Mendukung mode **Per Bulan Kalender (28–31 hari)** maupun **Rentang Custom maks. 31 hari** (termasuk preset *31 Hari Terakhir* & *Cut-off 26–25*). Menghasilkan file `.xlsx` dengan 2 sheet (`Rekap_Absensi` lengkap rumus `COUNTIF` & pewarnaan status, serta `Detail_Harian`).
- **Backup & Restore Lokal Komputer:** Ekspor/impor file `.json`, plus tautan file backup lokal langsung di folder komputer (Chrome/Edge Desktop via *File System Access API*).
- **Privasi & PIN Lokal:** Seluruh data karyawan dan absensi **100% tersimpan lokal di IndexedDB laptop Anda**, tidak pernah dikirim ke GitHub atau server mana pun. Tersedia kunci PIN lokal opsional.

## Cara Install di Laptop (Windows — Chrome / Edge)

1. Buka halaman GitHub Pages aplikasi ini di **Google Chrome** atau **Microsoft Edge**.
2. Klik tombol **Install Aplikasi** di pojok kanan atas aplikasi (atau ikon **Install** di ujung kanan address bar browser).
3. Setelah terpasang, aplikasi akan muncul sebagai ikon di **Desktop / Start Menu** Windows dan dapat digunakan **100% tanpa internet**.
