// Router shard: menentukan lokasi data dan mengirim query
const { Pool, types } = require('pg');
types.setTypeParser(20, Number);   // BIGINT -> number
types.setTypeParser(1700, Number); // NUMERIC -> number

const SHARD_COUNT = Number(process.env.SHARD_COUNT || 3);
const hosts = process.env.SHARD_HOSTS
  ? process.env.SHARD_HOSTS.split(',')
  : ['shard1:5432', 'shard2:5432', 'shard3:5432'];

const pools = hosts.slice(0, SHARD_COUNT).map((h) => {
  const [host, port] = h.split(':');
  const pool = new Pool({
    host, port: Number(port), user: 'app', password: 'app', database: 'shop',
    max: 20, connectionTimeoutMillis: 1500, query_timeout: 5000,
  });
  pool.on('error', () => {}); // shard mati tidak boleh mematikan aplikasi
  return pool;
});

// Fragmentasi hash (modulo)
const shardOf = (key) => Number(key) % SHARD_COUNT;

class ShardDown extends Error {
  constructor(i, cause) {
    super(`shard${i + 1} tidak tersedia: ${cause.message}`);
    this.status = 503;
  }
}

// Query ke SATU shard
async function on(i, sql, params) {
  try {
    return (await pools[i].query(sql, params)).rows;
  } catch (e) {
    throw new ShardDown(i, e);
  }
}

// SCATTER-GATHER: kirim ke semua shard secara paralel.
// partial=true  -> pilih Availability (hasil sebagian)
// partial=false -> pilih Consistency (gagal bila ada shard mati)
async function scatter(sql, params, { partial = false } = {}) {
  const res = await Promise.allSettled(pools.map((_, i) => on(i, sql, params)));
  const failed = res.flatMap((r, i) => (r.status === 'rejected' ? [`shard${i + 1}`] : []));
  if (failed.length && (!partial || failed.length === pools.length)) {
    throw res.find((r) => r.status === 'rejected').reason;
  }
  return { rows: res.flatMap((r) => (r.status === 'fulfilled' ? r.value : [])), failed };
}

// Baca tabel tereplikasi: round-robin, pindah ke replika lain bila gagal
let rr = 0;
async function anyReplica(sql, params) {
  const start = rr++ % pools.length;
  let last;
  for (let n = 0; n < pools.length; n++) {
    const i = (start + n) % pools.length;
    try {
      return { rows: await on(i, sql, params), shard: i + 1 };
    } catch (e) {
      last = e;
    }
  }
  throw last;
}

module.exports = { SHARD_COUNT, pools, shardOf, on, scatter, anyReplica };
