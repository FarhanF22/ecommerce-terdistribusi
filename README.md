# E-commerce dengan Database Terdistribusi

Node.js (Express) + 3 shard PostgreSQL 16, dijalankan dengan Docker Compose.

```
                    client / autocannon
                            |
                  app :3000 (router + koordinator 2PC)
              ______________|______________
             |              |              |
          shard1          shard2         shard3
  products (replika)     (replika)      (replika)
  customers, orders     id % 3 = 1     id % 3 = 2
  inventory: id % 3 = 0
```

## Cara menjalankan
```bash
docker compose up -d --build      # 3 shard + aplikasi, data awal otomatis
curl http://localhost:3000/health # tunggu sampai muncul {"shardCount":3,"down":[]}
docker compose down -v            # hentikan dan hapus data
```
Jumlah shard: `SHARD_COUNT=2 docker compose up -d --build shard1 shard2 app`
(jalankan `docker compose down -v` sebelum mengganti jumlah shard).

## Endpoint
| Method | Path | Jenis |
|---|---|---|
| GET | /health | status shard |
| GET | /customers/:id | satu shard |
| GET | /customers?limit=50&partial=true | scatter-gather |
| POST | /customers `{name,email,city}` | satu shard |
| GET | /products | baca replika |
| GET | /products/:id | replika + shard stok |
| PUT | /products/:id/price `{price}` | 2PC ke semua replika |
| POST | /orders `{customerId,items:[{productId,qty}]}` | 2PC lintas shard |
| GET | /reports/sales?partial=true | agregasi lintas shard |

Simulasi kegagalan pada POST /orders: `?fail=vote_no`, `?fail=crash_after_prepare`,
`?fail=crash_after_decision` (hanya untuk demo).

## Pengujian
```bash
bash scripts/uji-kegagalan.sh   # hasil: hasil/uji-kegagalan.txt
bash scripts/bench.sh           # hasil: hasil/benchmark.md
```
`bench.sh` menghapus data lalu mengukur konfigurasi 1, 2, dan 3 shard.
