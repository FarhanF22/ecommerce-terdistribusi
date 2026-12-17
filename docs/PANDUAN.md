# Panduan langkah demi langkah (Docker Desktop, Windows)

## 0. Yang dibutuhkan
Docker Desktop (WSL 2 aktif), Git dan Git Bash (untuk menjalankan skrip `.sh`), Node.js, akun GitHub, Word (atau Google Docs) untuk PDF, perekam layar (OBS atau Win+Alt+R), akun YouTube.
Di Docker Desktop, alokasikan CPU dan RAM secukupnya (laporan memakai 12 CPU dan sekitar 3,68 GB RAM).

## 1. Buat repositori
github.com > New repository > nama `ecommerce-terdistribusi` > centang "Add a README" > Create. Clone ke laptop:
```bash
git clone https://github.com/<akun>/ecommerce-terdistribusi.git
cd ecommerce-terdistribusi
```

## 2. Ekstrak kode
Salin `ecommerce-terdistribusi.zip` ke folder repositori, lalu di Git Bash:
```bash
unzip -o ecommerce-terdistribusi.zip && rm ecommerce-terdistribusi.zip
docker --version && docker compose version && node -v
```

## 3. Jalankan
```bash
docker compose up -d --build
docker compose ps
curl.exe http://localhost:3000/health
```
Hasil yang diharapkan: `{"shardCount":3,"down":[]}`. Jika gagal, tunggu 30 detik. Cek log: `docker compose logs app`.
Halaman web untuk mencoba semua fitur ada di http://localhost:3000.

## 4. Coba fitur (screenshot untuk laporan)
Di PowerShell gunakan `curl.exe` (bukan `curl`). Atau pakai halaman web di atas.
```bash
curl.exe http://localhost:3000/customers/7
curl.exe "http://localhost:3000/customers?limit=5"
curl.exe http://localhost:3000/products
curl.exe http://localhost:3000/reports/sales
curl.exe -X POST http://localhost:3000/orders -H "Content-Type: application/json" -d "{\"customerId\":7,\"items\":[{\"productId\":2,\"qty\":1},{\"productId\":3,\"qty\":1}]}"
```
Buktikan fragmentasi:
```bash
for i in 1 2 3; do echo "== shard$i"; docker compose exec shard$i psql -U app -d shop \
 -c "select count(*), min(id % 3) as sisa_min, max(id % 3) as sisa_maks from customers"; done
```
Lihat log keputusan 2PC:
```bash
docker compose exec app cat /data/tx.log
```

## 5. Uji kegagalan
```bash
bash scripts/uji-kegagalan.sh
```
Keluaran tersimpan di `hasil/uji-kegagalan.txt`. Untuk gambar laporan (Gambar 1-10), ambil screenshot halaman web:
- Gambar 1-4: semua shard hidup (detail pelanggan 7, katalog produk, pesanan 2PC, detail produk 2).
- Gambar 5-8: setelah `docker compose stop shard3` (pelanggan 7 tetap 200, katalog dari replika lain, pesanan 503, detail produk 2 503).
- Gambar 9-10: Docker Desktop saat empat container berjalan, dan saat shard3 dihentikan.
Hidupkan lagi dengan `docker compose start shard3`.

## 6. Benchmark
Tutup proses lain, lalu:
```bash
bash scripts/bench.sh
cat hasil/benchmark.md
```
Skrip menjalankan `npx autocannon -c 20 -d 15` untuk /customers/7, /customers, dan /products pada 1, 2, dan 3 shard (data dikosongkan dan diisi ulang tiap konfigurasi).
Kolom Error dan Non-2xx harus 0. Angka /customers/7 berayun cukup besar antar-uji; bila sempat, jalankan ulang dan catat selisihnya di pembahasan.

## 7. Simpan ke GitHub
```bash
git add . && git commit -m "Aplikasi database terdistribusi" && git push
```
Pastikan repositori Public, atau undang dosen.

## 8. Laporan PDF
Buka `docs/LAPORAN.docx` dan isi semua bagian yang di-highlight (nama, NIM, mata kuliah, dosen, kampus, link GitHub, link YouTube). Periksa spesifikasi perangkat di 8.1 dan angka benchmark di 8.3 sesuai hasil Anda, lalu File > Save As > PDF.
Versi Markdown ada di `LAPORAN.md` (gambar di folder `media/`).

## 9. Video YouTube (sekitar 10 menit)
| Menit | Isi |
|---|---|
| 0-1 | Perkenalan dan domain |
| 1-3 | Arsitektur, fragmentasi, alasan kunci shard |
| 3-5 | Demo query satu shard, scatter-gather, agregasi |
| 5-7 | Demo 2PC dan crash koordinator |
| 7-8 | Matikan shard3, jelaskan CAP/PACELC |
| 8-10 | Tabel benchmark dan kesimpulan |

Unggah sebagai Unlisted, lalu tempel link di laporan.

## Kemungkinan pertanyaan dosen
- Mengapa products direplikasi, tetapi inventory di-shard?
- Apa yang terjadi bila koordinator mati di tengah 2PC?
- Mengapa menambah shard tidak selalu menambah kecepatan? (lihat 8.4: /customers justru melambat, bottleneck di aplikasi)
- Apa beda 2PC dan Saga?
