#!/usr/bin/env bash
# Demo kegagalan. Jalankan setelah: docker compose up -d --build
# Output disimpan ke hasil/uji-kegagalan.txt
cd "$(dirname "$0")/.."
mkdir -p hasil
exec > >(tee hasil/uji-kegagalan.txt) 2>&1
U=http://localhost:3000

req() { echo "\$ curl $*"; curl -s -m 20 -w '  [HTTP %{http_code}]' "$@" | cut -c1-400; echo; }
order() { req -X POST "$U/orders$1" -H 'Content-Type: application/json' \
  -d '{"customerId":7,"items":[{"productId":2,"qty":1},{"productId":3,"qty":1}]}'; }
stock() { echo "Stok produk 2 dan 3:"; for p in 2 3; do req "$U/products/$p"; done; }
ready() { until curl -sf $U/health >/dev/null; do sleep 1; done; sleep 5; }
judul() { echo; echo "========== $* =========="; }

ready
judul "1. Transaksi lintas shard normal (2PC)"; stock; order ""; stock
judul "2. Partisipan vote NO -> semua rollback"; order "?fail=vote_no"; stock
judul "3. Koordinator crash setelah PREPARE -> recovery ABORT"
order "?fail=crash_after_prepare"; sleep 3; ready; stock
judul "4. Koordinator crash setelah keputusan COMMIT -> recovery COMMIT"
order "?fail=crash_after_decision"; sleep 3; ready; stock
docker compose logs app | grep -E 'FAULT|RECOVERY'

judul "5. shard3 dimatikan"
docker compose stop shard3; sleep 2
req "$U/health"
req "$U/customers/7"
req "$U/customers/8"
req "$U/customers?limit=5"
req "$U/customers?limit=5&partial=true"
req "$U/products/1"
req "$U/reports/sales"
req "$U/reports/sales?partial=true"
order ""
req -X PUT "$U/products/1/price" -H 'Content-Type: application/json' -d '{"price":15000}'
req "$U/products?x=1"

judul "6. shard3 dihidupkan kembali"
docker compose start shard3; sleep 8
req "$U/health"; order ""; req "$U/reports/sales"
