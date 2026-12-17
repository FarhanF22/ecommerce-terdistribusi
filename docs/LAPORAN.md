---
title: "Laporan: E-commerce dengan Database Terdistribusi"
author: "[isi nama] - [isi NIM]"
---

**LAPORAN TUGAS**

**Rancang Bangun Aplikasi E-Commerce**

Berbasis Database Terdistribusi (3 Shard, Docker Compose)

Mata kuliah: [isi nama mata kuliah]

Dosen pengampu: [isi nama dosen]

Nama: [isi nama]

NIM: [isi NIM]

Program studi dan kampus: [isi]

Desember 2026

# 1. Pendahuluan

Laporan ini menjelaskan perancangan dan pembangunan aplikasi e-commerce berbasis database terdistribusi. Domain yang dipilih adalah toko daring dengan data pelanggan, produk, stok, dan pesanan. Data dibagi ke tiga shard PostgreSQL yang dijalankan dengan Docker Compose.

Tujuan tugas ini adalah menunjukkan: (1) strategi fragmentasi dan alokasi data yang dapat dijustifikasi, (2) query satu shard, scatter-gather, dan agregasi lintas shard, (3) transaksi lintas shard dengan penanganan kegagalan, (4) pengujian kegagalan node beserta analisis CAP/PACELC, dan (5) benchmark untuk konfigurasi 1, 2, dan 3 shard.

Tautan pengumpulan: repositori kode [isi link GitHub] dan video presentasi [isi link YouTube].

# 2. Arsitektur dan Cara Menjalankan

Sistem terdiri dari empat container pada satu jaringan Docker Compose: tiga container PostgreSQL 16 (shard1, shard2, shard3) dan satu container aplikasi Node.js. Aplikasi bertindak sebagai router sekaligus koordinator transaksi. Aplikasi menentukan shard tujuan dari kunci shard, menjalankan query ke satu atau banyak shard, dan mengoordinasikan transaksi lintas shard. Aplikasi juga menyediakan halaman web di alamat http://localhost:3000 untuk mencoba semua fitur. Keempat container yang berjalan di Docker Desktop terlihat pada Gambar 9. Setiap shard dibatasi 0,5 CPU, diberi alamat IP tetap pada jaringan dbnet (172.28.5.11 sampai 172.28.5.13), dan dijalankan dengan max_prepared_transactions=100 agar PostgreSQL menerima PREPARE TRANSACTION. Container aplikasi memakai restart: on-failure, sehingga langsung hidup kembali setelah crash, dan memasang volume coordinator di /data.

Cara menjalankan:

```bash
docker compose up -d --build
curl.exe http://localhost:3000/health # hasil: {"shardCount":3,"down":[]}
bash scripts/uji-kegagalan.sh # uji kegagalan
bash scripts/bench.sh # benchmark 1, 2, dan 3 shard
```

# 3. Strategi Fragmentasi dan Alokasi

Fragmentasi yang dipakai adalah fragmentasi horizontal berbasis hash sederhana: shard ditentukan oleh (kunci mod 3) + 1. Sebagai contoh, pelanggan 7 berada di shard2 (7 mod 3 = 1), produk 2 di shard3, dan produk 3 di shard1. Data ini sesuai dengan keluaran uji kegagalan. Pemetaan ini diimplementasikan di app/src/shards.js sebagai shardOf(key) = key % SHARD_COUNT, dengan indeks shard dimulai dari 0. Data awal dibuat oleh app/src/seed.js: 10.000 pelanggan, 1.000 produk, dan 20.000 pesanan. Tabel order_items ikut disimpan bersama pesanannya, dan kolom orders.customer_id diberi indeks (orders_customer).

| Tabel | Penempatan | Kunci shard | Justifikasi |
|---|---|---|---|
| customers | Di-shard | id mod 3 | Pertumbuhan data pelanggan terbesar. Detail pelanggan selalu diambil lewat id, sehingga cukup menyentuh satu shard. |
| orders, order_items | Di-shard, satu lokasi dengan pelanggan | customer_id mod 3 | Pesanan ditempatkan di shard yang sama dengan pelanggannya (co-location). Detail pelanggan beserta riwayat pesanannya dapat dibaca dari satu shard tanpa join lintas shard. |
| inventory (stok) | Di-shard | product_id mod 3 | Stok sering diubah. Dengan sharding, beban tulis tersebar ke semua shard. |
| products (katalog) | Direplikasi ke semua shard | Tidak ada | Tabel kecil, sering dibaca, jarang diubah. Replikasi membuat pembacaan dapat dilayani satu shard mana pun dan tetap berjalan saat satu shard mati. |

Konsekuensi rancangan ini: pesanan milik pelanggan di satu shard, tetapi stok produk yang dibeli dapat berada di shard lain. Karena itu pembuatan pesanan menjadi transaksi lintas shard dan memerlukan protokol 2PC (bagian 5). Biaya replikasi tabel products adalah perubahan harga harus ditulis ke semua replika. Biaya sharding adalah query yang tidak memakai kunci shard harus dikirim ke semua shard.

# 4. Query: Satu Shard, Scatter-Gather, dan Agregasi

| Endpoint | Jenis | Cara kerja |
|---|---|---|
| GET /customers/:id | Satu shard | Shard dihitung dari id, lalu query hanya dikirim ke shard itu. Hasil memuat data pelanggan dan pesanannya. |
| GET /customers?limit=N | Scatter-gather | Query dikirim ke semua shard, hasil digabung oleh aplikasi. Mode ketat menolak (503) bila ada shard mati. Dengan partial=true, hasil sebagian tetap dikembalikan dan ditandai. |
| GET /products | Replika | Tabel direplikasi, sehingga cukup dibaca dari satu shard (kolom servedBy menunjukkan shard yang melayani). |
| GET /products/:id | Satu shard | Harga dari katalog, stok dari shard pemilik stok (kolom stockShard). |
| GET /reports/sales | Agregasi lintas shard | Setiap shard menjalankan GROUP BY kategori dengan COUNT(DISTINCT order_id), SUM(qty), dan SUM(qty × price). Aplikasi menjumlahkan hasil parsial per kategori, lalu menghitung rata-rata per pesanan dari total gabungan. Jumlah pesanan aman dijumlahkan karena satu pesanan hanya ada di satu shard. |
| POST /orders | Transaksi lintas shard | Memakai 2PC (bagian 5). |
| PUT /products/:id/price | Tulis ke replika | Harga diubah di semua replika dalam satu transaksi 2PC (write-all), sehingga semua replika berubah bersama atau tidak sama sekali. Ditolak (503) bila ada shard yang tidak tersedia. |

Contoh agregasi lintas shard: setelah ketiga shard hidup, laporan penjualan menampilkan sekitar 4.000 pesanan per kategori hasil gabungan data dari tiga shard (partial: false). Saat shard3 mati, laporan dalam mode ketat ditolak, sedangkan dengan partial=true laporan hanya memuat data shard1 dan shard2 (sekitar 2.668 pesanan per kategori) dan ditandai failed: ["shard3"].

Pembacaan tabel replika memakai round-robin dengan failover (fungsi anyReplica di app/src/shards.js). Bila replika yang dipilih gagal, aplikasi mencoba replika berikutnya. Rata-rata per pesanan pada laporan penjualan dihitung setelah penggabungan, bukan dengan merata-ratakan rata-rata tiap shard, sehingga hasilnya tetap benar walaupun jumlah pesanan per shard berbeda.

# 5. Transaksi Lintas Shard: Two-Phase Commit (2PC)

Pembuatan pesanan menyentuh beberapa shard: shard pelanggan (menyimpan pesanan) dan shard pemilik stok tiap produk (mengurangi stok). Agar pesanan dan pengurangan stok bersifat atomik, aplikasi bertindak sebagai koordinator 2PC. Pada contoh uji, pesanan pelanggan 7 untuk produk 2 dan 3 melibatkan shard1, shard2, dan shard3. Pesanan disimpan di shard2 (pemilik pelanggan 7), stok produk 2 dikurangi di shard3, dan stok produk 3 dikurangi di shard1.

## 5.1 Alur

- Fase 1 (PREPARE): koordinator meminta semua partisipan menyiapkan perubahannya. Tiap partisipan memberi suara YES atau NO.

- Keputusan: bila semua YES, koordinator memutuskan COMMIT. Bila ada satu NO atau satu partisipan gagal, koordinator memutuskan ROLLBACK.

- Fase 2: koordinator mengirim keputusan ke semua partisipan.

## 5.2 Penanganan kegagalan

- Partisipan memberi suara NO: seluruh transaksi dibatalkan. Aplikasi menjawab HTTP 409 dan stok tidak berubah.

- Koordinator crash setelah PREPARE dan sebelum ada keputusan: saat aplikasi hidup kembali, proses recovery menemukan transaksi yang menggantung dan melakukan ROLLBACK di semua shard.

- Koordinator crash setelah keputusan COMMIT dan sebelum fase 2 selesai: proses recovery menyelesaikan dengan COMMIT di semua shard, sehingga keputusan yang sudah diambil tetap dijalankan.

- Salah satu shard mati saat pesanan dibuat: pesanan ditolak (HTTP 503) dan tidak ada perubahan sebagian.

Koordinator di app/src/twopc.js memakai pola presumed abort. Setelah semua partisipan berhasil PREPARE, gid transaksi ditulis ke berkas tx.log dan di-fsync ke disk; inilah titik keputusan COMMIT. Fungsi recover() berjalan saat aplikasi mulai dan setiap 3 detik. Fungsi ini membaca pg_prepared_xacts di tiap shard: gid yang tercatat di tx.log diselesaikan dengan COMMIT PREPARED, dan yang tidak tercatat di-ROLLBACK. Bila COMMIT PREPARED gagal di sebagian shard, aplikasi menjawab HTTP 202 dan recover() menuntaskannya kemudian. Setiap partisipan juga memakai lock_timeout 3 detik agar tidak menunggu kunci tanpa batas.

## 5.3 Keterbatasan 2PC

2PC bersifat blocking: antara PREPARE dan keputusan, partisipan menahan kunci. Bila koordinator crash pada saat itu, transaksi menggantung sampai koordinator pulih. Koordinator hanya satu, sehingga menjadi titik kegagalan tunggal.

Keputusan COMMIT disimpan di /data/tx.log pada volume coordinator, sehingga tetap ada walaupun container aplikasi dibuat ulang. Setelah crash, restart: on-failure menjalankan ulang aplikasi, lalu recover() memakai log ini: gid yang tercatat di-COMMIT, yang tidak tercatat di-ROLLBACK. Isi log saat diperiksa dengan docker compose exec app cat /data/tx.log:

```
1 ecom_662a879b-db83-428d-86fd-f90952057b0e
2 ecom_59ad9376-b7b2-4993-a381-cec05b2957f3
3 ecom_2c86e3cf-be50-4512-8239-5f4a5e21c913
4 ecom_02e78ab3-8bee-4cb8-b0ec-bafad9bd09c5
5 ecom_e72149fb-1205-435e-a536-27a0cb93cfb1
6 ecom_3c0e6390-be2f-4f0e-920c-7721d81782cb
7 ecom_c4e9fb93-a63e-49f0-85aa-a01509b8ca7c
8 ecom_058ce5ce-2fba-42de-95e2-03226a95bf31
9 ecom_d25141ec-0777-42e7-a712-5ee3ebb4b3e8
10 ecom_93c60fe9-9828-4b46-8578-28de56fdc2e4
```

Setiap baris adalah satu transaksi yang diputuskan COMMIT. Baris terakhir adalah pesanan yang dibuat lewat halaman web pukul 21.25 WIB.

# 6. Pengujian Kegagalan Node

Pengujian dijalankan dengan skrip scripts/uji-kegagalan.sh. Keluaran lengkap tersimpan di hasil/uji-kegagalan.txt.

| No | Skenario | Hasil yang teramati |
|---|---|---|
| 1 | 2PC normal | HTTP 201. Stok produk 2 dan 3 turun dari 1000 menjadi 999 di dua shard berbeda. |
| 2 | Partisipan vote NO | HTTP 409. Stok tetap 999 (rollback menyeluruh). |
| 3 | Koordinator crash setelah PREPARE | Koneksi terputus (HTTP 000). Log recovery: ROLLBACK di shard1, shard2, shard3. Stok tetap 999. |
| 4 | Koordinator crash setelah keputusan COMMIT | Koneksi terputus (HTTP 000). Log recovery: COMMIT di shard1, shard2, shard3. Stok menjadi 998. |
| 5 | shard3 dimatikan | /health melaporkan shard3 mati. /customers/7 (shard2) tetap 200. /customers/8 (shard3) 503. /customers dan /reports/sales mode ketat 503, dengan partial=true 200 dan ditandai tidak lengkap. /products tetap 200. POST /orders dan PUT harga 503. |
| 6 | shard3 dihidupkan kembali | /health kembali normal, pesanan berhasil (201), dan /reports/sales kembali lengkap (partial: false). |

Catatan: HTTP 000 pada skenario 3 dan 4 memang diharapkan, karena aplikasi sengaja dibuat crash sebelum sempat menjawab klien.

## 6.1 Uji tambahan melalui halaman web

Pengujian tambahan dilakukan lewat halaman web. Dengan shard3 mati, GET /products/2 menghasilkan HTTP 503 setelah 1712 ms dengan pesan "shard3 tidak tersedia: connect EHOSTUNREACH 172.28.5.13:5432" (Gambar 8). Harga produk 2 sebenarnya tersedia di replika, tetapi stoknya hanya tersimpan di shard3, sehingga aplikasi menolak seluruh respons. Saat shard3 hidup, endpoint yang sama menjawab dalam 9 ms (Gambar 4). Pada percobaan lain, pesan galatnya berupa connection timeout; keduanya berarti alamat shard3 tidak bisa dihubungi karena container-nya berhenti.

Permintaan yang tidak menyentuh shard3 tetap cepat saat shard3 mati (7–18 ms). Permintaan yang menyentuh shard3 baru ditolak setelah sekitar 1,5 sampai 1,7 detik, karena pool koneksi menunggu batas waktu koneksi 1500 ms (connectionTimeoutMillis di app/src/shards.js) sebelum menyatakan shard mati. Gambar 1 sampai 4 diambil saat semua shard hidup, dan Gambar 5 sampai 8 saat shard3 mati. Gambar 2 dan 6 juga memperlihatkan pemilihan replika: katalog dilayani shard3 saat normal, lalu shard1 saat shard3 mati.

![Gambar 1](media/fig1.png)

*Gambar 1. Semua shard hidup: detail pelanggan 7 (query satu shard) dijawab shard2, HTTP 200 dalam 7 ms.*

![Gambar 2](media/fig2.png)

*Gambar 2. Semua shard hidup: katalog produk dilayani replika shard3, HTTP 200 dalam 4 ms.*

![Gambar 3](media/fig3.png)

*Gambar 3. Semua shard hidup: pesanan 2PC pelanggan 7 untuk produk 2 melibatkan partisipan shard2 dan shard3, HTTP 201 dalam 64 ms.*

![Gambar 4](media/fig4.png)

*Gambar 4. Semua shard hidup: detail produk 2 dijawab HTTP 200 dalam 9 ms, stok 988 di shard3.*

![Gambar 5](media/fig5.png)

*Gambar 5. shard3 mati: detail pelanggan 7 (shard2) tetap HTTP 200 dalam 18 ms.*

![Gambar 6](media/fig6.png)

*Gambar 6. shard3 mati: katalog produk tetap dilayani replika shard1, HTTP 200 dalam 7 ms.*

![Gambar 7](media/fig7.png)

*Gambar 7. shard3 mati: pesanan yang menyentuh shard3 ditolak, HTTP 503 setelah 1525 ms.*

![Gambar 8](media/fig8.png)

*Gambar 8. shard3 mati: detail produk 2 ditolak karena stoknya di shard3, HTTP 503 setelah 1712 ms.*

Gambar 9 dan 10 memperlihatkan sisi Docker dari pengujian ini. Saat dimatikan, shard3 menerima fast shutdown request, membatalkan transaksi yang aktif, lalu berhenti dengan bersih (pukul 22.28 dan 22.36 WIB). Saat dihidupkan lagi, PostgreSQL melewati inisialisasi karena direktori datanya masih tersimpan di volume shard3data, sehingga data shard3 kembali utuh tanpa pengisian ulang.

![Gambar 9](media/fig9.png)

*Gambar 9. Docker Desktop: keempat container (shard1, shard2, shard3, app) berjalan. Log shard3 menunjukkan PostgreSQL memakai kembali data lama saat dihidupkan pukul 22.36 WIB.*

![Gambar 10](media/fig10.png)

*Gambar 10. Docker Desktop: shard3 dihentikan (ikon kosong). Log menunjukkan PostgreSQL menerima fast shutdown request lalu berhenti dengan bersih pukul 22.36 WIB.*

# 7. Analisis CAP dan PACELC per Fitur

CAP hanya menjelaskan perilaku saat terjadi partisi atau kegagalan: sistem memilih tetap menjawab (availability) atau menolak demi data yang benar (consistency). PACELC menambahkan kondisi normal tanpa partisi, yaitu pilihan antara latensi rendah (L) dan konsistensi (C). Pada pengujian ini, matinya shard3 diperlakukan sebagai partisi dari sudut pandang aplikasi.

| Fitur | Bukti | Saat partisi | Kondisi normal | Klasifikasi |
|---|---|---|---|---|
| Detail pelanggan (satu shard) | /customers/7 200, /customers/8 503 | Data di shard mati ditolak, tidak pernah basi | Satu salinan, otomatis konsisten | PC/EC |
| Daftar pelanggan dan laporan, mode ketat | 503 saat shard3 mati | Menolak hasil tidak lengkap | Menunggu semua shard, latensi naik | PC/EC |
| Sama, dengan partial=true | 200 dengan partial: true dan failed: [shard3] | Memilih menjawab, hasil ditandai tidak lengkap | Sama seperti mode ketat | PA saat partisi |
| Baca produk (replika) | /products 200, dilayani shard1 | Tetap tersedia dari replika lain | Satu replika cukup, latensi rendah | PA/EL |
| Ubah harga produk | PUT 503 | Menolak karena tidak semua replika dapat diperbarui | Menulis ke semua replika, latensi naik | PC/EC |
| Buat pesanan (2PC) | POST /orders 503 | Menolak, tidak ada commit sebagian | Beberapa putaran pesan antar-shard | PC/EC |
| Status shard (/health) | 200, melaporkan shard3 mati | Selalu menjawab | Ringan | PA/EL |

Detail produk (GET /products/:id) juga memilih konsistensi (PC). Walaupun katalog direplikasi, stok hanya ada di shard pemiliknya, sehingga saat shard itu mati endpoint menolak (503) daripada menampilkan produk tanpa stok yang benar (Gambar 8). Pengujian ini juga memperlihatkan biaya mendeteksi kegagalan: penolakan baru terjadi setelah sekitar 1,5 sampai 1,7 detik, jauh di atas 4–18 ms untuk permintaan normal.

Pola umumnya: fitur yang mengubah data atau memerlukan data lengkap memilih konsistensi (PC/EC), sedangkan fitur baca pada data yang direplikasi memilih ketersediaan dan latensi (PA/EL). Mode partial=true memberi pengguna pilihan eksplisit untuk menukar kelengkapan dengan ketersediaan. Hasil benchmark mendukung sisi "EC": latensi /customers naik bersama jumlah shard karena harus menunggu semua shard, sedangkan /products yang dilayani satu replika tidak melambat.

Klasifikasi di atas sesuai dengan kode. PUT harga memakai twoPhaseCommit ke semua shard (write-all), sehingga bila satu replika tidak bisa dihubungi seluruh perubahan dibatalkan (PC). Pada kondisi normal, perubahan harga harus melewati dua fase di tiga shard, jadi lebih lambat daripada menulis ke satu shard (EC). Sisi PA pada baca produk punya catatan: replika dipilih secara round-robin, sehingga permintaan yang kebetulan diarahkan ke shard mati menunggu 1500 ms sebelum pindah ke replika lain. Data tetap tersedia, tetapi sebagian permintaan menjadi lambat.

# 8. Benchmark

## 8.1 Lingkungan

| Komponen | Spesifikasi |
|---|---|
| Perangkat | MSI Cyborg 15 A13VEK |
| Prosesor | Intel Core i5-13420H, 8 core / 12 thread, 2,10 GHz dasar |
| RAM | 8 GB (7,71 GB dapat dipakai), 5200 MT/s |
| Penyimpanan | SSD 477 GB |
| Sistem operasi | Windows 11, 64-bit |
| Docker Desktop | 12 CPU, RAM sekitar 3,68 GB |
| Perangkat lunak | PostgreSQL 16 (alpine), Node.js, autocannon |
| Topologi | Aplikasi, tiga shard, dan autocannon berjalan pada satu mesin yang sama. Tiap shard dibatasi 0,5 CPU; container aplikasi tanpa batas |

## 8.2 Metode

Setiap skenario diukur dengan autocannon: npx autocannon -c 20 -d 15 untuk tiga endpoint (/customers/7, /customers, /products), pada konfigurasi 1, 2, dan 3 shard. Skrip scripts/bench.sh mengulang prosedur yang sama untuk ketiga konfigurasi, termasuk mengosongkan dan mengisi ulang data. Setiap skenario dijalankan satu kali tanpa pengulangan, berurutan pada 17 Desember 2026 pukul 20.06 sampai 20.12 WIB (1 shard pukul 20.06–20.07, 2 shard 20.08–20.09, 3 shard 20.10–20.11). Autocannon juga mencatat jumlah permintaan setiap detik (15 sampel per uji). Sampel ini dipakai untuk menilai kestabilan hasil (Tabel 3).

## 8.3 Hasil

| Endpoint | Shard | Req/s | Latensi rata-rata (ms) | Latensi p99 (ms) | Error | Non-2xx |
|---|---|---|---|---|---|---|
| /customers/7 | 1 | 736,6 | 26,65 | 110 | 0 | 0 |
| /customers/7 | 2 | 1305 | 14,84 | 86 | 0 | 0 |
| /customers/7 | 3 | 858,94 | 22,80 | 90 | 0 | 0 |
| /customers | 1 | 2951 | 6,28 | 13 | 0 | 0 |
| /customers | 2 | 2123,4 | 8,92 | 17 | 0 | 0 |
| /customers | 3 | 1710,67 | 11,19 | 21 | 0 | 0 |
| /products | 1 | 3082,74 | 5,99 | 12 | 0 | 0 |
| /products | 2 | 2940,74 | 6,30 | 14 | 0 | 0 |
| /products | 3 | 3187,27 | 5,78 | 11 | 0 | 0 |

*Tabel 1. Hasil benchmark (autocannon -c 20 -d 15)*

| Endpoint | Req/s, 2 shard vs 1 | Req/s, 3 shard vs 1 | p99 pada 1 → 2 → 3 shard |
|---|---|---|---|
| /customers/7 | +77% | +17% | 110 → 86 → 90 ms |
| /customers | −28% | −42% | 13 → 17 → 21 ms |
| /products | −5% | +3% | 12 → 14 → 11 ms |

*Tabel 2. Perubahan relatif terhadap konfigurasi 1 shard*

## 8.4 Pembahasan

Endpoint /customers (scatter-gather) menunjukkan satu-satunya pola yang konsisten. Throughput turun dari 2951 ke 2123 lalu 1711 req/s, latensi rata-rata naik dari 6,28 ke 8,92 lalu 11,19 ms, dan p99 naik dari 13 ke 17 lalu 21 ms. Hal ini sesuai dengan sifat scatter-gather: setiap permintaan harus menghubungi semua shard dan menunggu respons paling lambat. Penurunan ini terjadi walaupun kuota CPU database ikut bertambah: docker-compose.yml membatasi tiap shard 0,5 CPU, sehingga 3 shard mendapat total 1,5 CPU. Jadi hambatannya kemungkinan besar bukan di database, melainkan di proses Node.js aplikasi yang berjalan di satu thread. Untuk setiap permintaan /customers, aplikasi mengirim query ke semua shard, menunggu, lalu menggabungkan dan mengurutkan hasilnya, sehingga kerjanya bertambah seiring jumlah shard. Throughput /products yang tetap sekitar 3.000 req/s pada semua konfigurasi juga menunjukkan bahwa batas atasnya ada di sisi aplikasi.

Endpoint /products relatif tidak berubah (2941 sampai 3187 req/s, latensi 5,8 sampai 6,3 ms) karena tabelnya direplikasi sehingga satu shard cukup melayani pembacaan. Selisih 3 sampai 5% masih berada dalam kisaran noise pengukuran. Rata-rata 2 shard sedikit lebih rendah karena satu detik turun ke 1889 req/s (latensi maksimum 366 ms). Median per detiknya (3077 req/s) setara dengan 1 shard (3131) dan 3 shard (3205).

Endpoint /customers/7 (query satu shard) berkisar 737 sampai 1305 req/s tanpa tren yang jelas. Tabel 3 memperlihatkan alasannya. Dalam satu uji pun, throughput per detik endpoint ini berayun lebar (koefisien variasi 20–31%), dan rentang ketiga konfigurasi saling tumpang-tindih. Sebaliknya, rentang /customers tidak tumpang-tindih sama sekali, sehingga penurunannya merupakan efek nyata. Uji ulang terpisah pada 3 shard juga memberi sekitar 1051 req/s, dibandingkan 859 req/s pada Tabel 1. Karena itu lonjakan pada 2 shard kemungkinan besar noise, dan tidak dapat disimpulkan bahwa 2 shard lebih baik untuk query satu shard.

| Endpoint, shard | Req/s per detik: min–maks | Median req/s per detik | Simpangan baku (koef. variasi) |
|---|---|---|---|
| /customers/7, 1 | 353–1120 | 752 | 217,4 (29,5%) |
| /customers/7, 2 | 700–1579 | 1387 | 264,2 (20,2%) |
| /customers/7, 3 | 472–1395 | 776 | 267,5 (31,1%) |
| /customers, 1 | 2697–3129 | 2945 | 130,2 (4,4%) |
| /customers, 2 | 1940–2227 | 2141 | 89,8 (4,2%) |
| /customers, 3 | 1369–1835 | 1725 | 104,7 (6,1%) |
| /products, 1 | 2732–3290 | 3131 | 162,2 (5,3%) |
| /products, 2 | 1889–3155 | 3077 | 372,0 (12,7%) |
| /products, 3 | 3008–3318 | 3205 | 90,2 (2,8%) |

*Tabel 3. Kestabilan throughput per detik dalam satu uji (15 sampel per uji)*

Hasil ini tidak berarti sharding tidak bermanfaat. Manfaat utama sharding adalah kapasitas data dan penulisan yang lebih besar serta isolasi kegagalan. Keduanya tidak terukur ketika semua shard berada pada satu mesin dengan data sekecil ini. Pada penerapan nyata, shard berada pada mesin terpisah sehingga kerja paralelnya menambah kapasitas.

Endpoint /customers/7 lebih lambat daripada /customers walaupun hanya menyentuh satu shard. Kodenya di app/src/server.js menjalankan dua query berurutan ke shard yang sama: data pelanggan, lalu 10 pesanan terakhirnya. Setiap permintaan jadi membutuhkan dua perjalanan ke database dan dua kali mengambil koneksi dari pool, sedangkan /customers cukup satu query per shard yang dijalankan paralel. Penyebabnya bukan pemindaian tabel, karena orders.customer_id sudah berindeks, dan bukan ukuran data, karena responsnya hanya sekitar 0,46 kB dibandingkan 3,9 kB untuk /customers. Dua query berurutan menjelaskan sebagian selisih, tetapi tidak seluruh ekor latensinya (persentil ke-75 mencapai 47 ms pada 1 shard dan 33 ms pada 3 shard). Sisanya kemungkinan berasal dari antrean dan gangguan pada mesin bersama, sesuai dengan variasi per detik yang besar di Tabel 3.

# 9. Kesimpulan dan Keterbatasan

Sistem e-commerce dengan tiga shard berhasil dibangun dan dijalankan dengan Docker Compose. Tabel customers, orders, dan inventory di-shard, sedangkan products direplikasi. Query satu shard, scatter-gather, dan agregasi lintas shard berfungsi. Transaksi pesanan lintas shard memakai 2PC dan pulih dengan benar setelah crash koordinator. Fitur baca yang bergantung pada replika tetap tersedia saat satu shard mati, sedangkan fitur tulis dan fitur yang memerlukan data lengkap memilih konsistensi.

Keterbatasan:

- Semua shard dan klien benchmark berjalan pada satu mesin dengan RAM 8 GB, sehingga hasil benchmark tidak menggambarkan skalabilitas pada mesin terpisah.

- Setiap skenario benchmark hanya dijalankan satu kali. Throughput per detik /customers/7 berayun 20–31% dalam satu uji, dan uji ulang pada konfigurasi yang sama berbeda sekitar 20%.

- Koordinator 2PC hanya satu dan menjadi titik kegagalan tunggal. Transaksi yang menggantung baru selesai setelah koordinator pulih.

- Penambahan shard baru memerlukan pemindahan data (resharding) karena fragmentasi memakai modulo tetap. Hal ini tidak diimplementasikan.
