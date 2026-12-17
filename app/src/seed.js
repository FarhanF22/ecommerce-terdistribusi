// Membuat skema dan data awal sesuai strategi fragmentasi
const { Client } = require('pg');
const { pools, SHARD_COUNT } = require('./shards');

const CUSTOMERS = 10000, PRODUCTS = 1000, ORDERS = 20000;

const schema = `
-- DIREPLIKASI penuh ke semua shard
CREATE TABLE IF NOT EXISTS products (
  id BIGINT PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL,
  price NUMERIC(12,2) NOT NULL);
-- DIFRAGMENTASI horizontal, kunci: product_id
CREATE TABLE IF NOT EXISTS inventory (
  product_id BIGINT PRIMARY KEY REFERENCES products(id),
  stock INT NOT NULL CHECK (stock >= 0));
-- DIFRAGMENTASI horizontal, kunci: customer id
CREATE TABLE IF NOT EXISTS customers (
  id BIGINT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, city TEXT NOT NULL);
-- Fragmentasi turunan (co-located dengan customers), kunci: customer_id
CREATE TABLE IF NOT EXISTS orders (
  id BIGINT PRIMARY KEY, customer_id BIGINT NOT NULL REFERENCES customers(id),
  total NUMERIC(14,2) NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS orders_customer ON orders(customer_id);
CREATE TABLE IF NOT EXISTS order_items (
  order_id BIGINT NOT NULL REFERENCES orders(id), product_id BIGINT NOT NULL REFERENCES products(id),
  qty INT NOT NULL, price NUMERIC(12,2) NOT NULL, PRIMARY KEY (order_id, product_id));
`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Koneksi khusus tanpa query_timeout karena pengisian data bisa lama
async function connect(pool) {
  for (let n = 0; n < 60; n++) {
    const c = new Client({ ...pool.options, password: pool.options.password, query_timeout: 0 });
    c.on('error', () => {});
    try { await c.connect(); return c; } catch { await c.end().catch(() => {}); await sleep(1000); }
  }
  throw new Error('shard tidak bisa dihubungi');
}

async function seedShard(pool, i) {
  const c = await connect(pool);
  try {
    // Sudah terisi? Lewati DDL agar tidak menunggu kunci milik transaksi prepared
    const { rows: [t] } = await c.query("SELECT to_regclass('meta') AS meta");
    if (t.meta) {
      const { rows: [m] } = await c.query('SELECT shard_count FROM meta');
      if (m.shard_count !== SHARD_COUNT) {
        throw new Error('Jumlah shard berubah: jalankan "docker compose down -v" dahulu');
      }
      return;
    }
    await c.query('BEGIN');
    await c.query(schema);
    await c.query('CREATE TABLE meta (shard_count INT NOT NULL)');
    await c.query(`INSERT INTO meta VALUES (${SHARD_COUNT})`);
      const n = SHARD_COUNT;
      await c.query(`INSERT INTO products
        SELECT g, 'Produk ' || g, (ARRAY['Elektronik','Fashion','Buku','Rumah','Olahraga'])[1 + g % 5],
               10000 + (g % 100) * 1000
        FROM generate_series(1, ${PRODUCTS}) g`);
      await c.query(`INSERT INTO inventory
        SELECT g, 1000 FROM generate_series(1, ${PRODUCTS}) g WHERE g % ${n} = ${i}`);
      await c.query(`INSERT INTO customers
        SELECT g, 'Pelanggan ' || g, 'user' || g || '@toko.id',
               (ARRAY['Jakarta','Bandung','Surabaya','Medan','Makassar'])[1 + g % 5]
        FROM generate_series(1, ${CUSTOMERS}) g WHERE g % ${n} = ${i}`);
      await c.query(`INSERT INTO orders (id, customer_id, total)
        SELECT g, 1 + g % ${CUSTOMERS}, 0 FROM generate_series(1, ${ORDERS}) g
        WHERE (1 + g % ${CUSTOMERS}) % ${n} = ${i}`);
      await c.query(`INSERT INTO order_items
        SELECT o.id, p.id, 1 + o.id % 3, p.price FROM orders o
        JOIN products p ON p.id = 1 + o.id % ${PRODUCTS}`);
      await c.query(`UPDATE orders o SET total =
        (SELECT SUM(qty * price) FROM order_items WHERE order_id = o.id)`);
    await c.query('COMMIT');
    await c.query('ANALYZE');
  } finally {
    await c.end();
  }
}

module.exports = () => Promise.all(pools.map(seedShard));
