#!/usr/bin/env bash
# Benchmark otomatis untuk 1, 2, dan 3 shard. Hasil: hasil/benchmark.md
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p hasil
rm -f hasil/*.json
npm view autocannon version >/dev/null   # pastikan registry bisa diakses

for n in 1 2 3; do
  echo "=============== $n SHARD ==============="
  docker compose down -v >/dev/null 2>&1
  services=""
  for i in $(seq 1 "$n"); do services="$services shard$i"; done
  SHARD_COUNT=$n docker compose up -d --build $services app
  echo "Menunggu aplikasi siap..."
  until curl -sf http://localhost:3000/health >/dev/null; do sleep 2; done
  npx -y autocannon -c 20 -d 5 http://localhost:3000/customers >/dev/null 2>&1  # pemanasan
  for path in customers/7 customers products; do
    name="${n}_$(echo "$path" | tr '/' '-')"
    echo "--- /$path"
    npx -y autocannon -c 20 -d 15 "http://localhost:3000/$path"
    npx -y autocannon -c 20 -d 15 --json "http://localhost:3000/$path" > "hasil/$name.json"
  done
done
node scripts/rekap.js
