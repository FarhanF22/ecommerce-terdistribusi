const express = require('express');
const { SHARD_COUNT, shardOf, on, scatter, anyReplica } = require('./shards');
const { twoPhaseCommit, recover } = require('./twopc');
const seed = require('./seed');

const app = express();
app.use(express.json());

const h = (fn) => (req, res, next) => fn(req, res).catch(next);
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const posInt = (v) => {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n <= 0) throw bad('harus bilangan bulat positif');
  return n;
};
const newId = () => Date.now() * 1000 + Math.floor(Math.random() * 1000);

app.get('/', (req, res) => res.sendFile(require('path').join(__dirname, '../public/index.html')));

app.get('/health', h(async (req, res) => {
  const { failed } = await scatter('SELECT 1', [], { partial: true });
  res.json({ shardCount: SHARD_COUNT, down: failed });
}));

// SATU SHARD: data pelanggan + pesanannya berada di shard yang sama
app.get('/customers/:id', h(async (req, res) => {
  const id = posInt(req.params.id);
  const s = shardOf(id);
  const [customer] = await on(s, 'SELECT * FROM customers WHERE id = $1', [id]);
  if (!customer) throw bad('pelanggan tidak ditemukan', 404);
  const orders = await on(s,
    'SELECT id, total, created_at FROM orders WHERE customer_id = $1 ORDER BY id DESC LIMIT 10', [id]);
  res.json({ shard: s + 1, ...customer, orders });
}));

// SCATTER-GATHER: ambil N teratas tiap shard, gabung, urutkan, potong
app.get('/customers', h(async (req, res) => {
  const limit = Math.min(posInt(req.query.limit || 50), 200);
  const { rows, failed } = await scatter(
    'SELECT * FROM customers ORDER BY id LIMIT $1', [limit],
    { partial: req.query.partial === 'true' });
  rows.sort((a, b) => a.id - b.id);
  res.json({ partial: failed.length > 0, failed, data: rows.slice(0, limit) });
}));

app.post('/customers', h(async (req, res) => {
  const { name, email, city } = req.body || {};
  if (!name || !email || !city) throw bad('name, email, city wajib diisi');
  const id = newId();
  await on(shardOf(id), 'INSERT INTO customers VALUES ($1,$2,$3,$4)', [id, name, email, city]);
  res.status(201).json({ id, shard: shardOf(id) + 1 });
}));

// TABEL TEREPLIKASI: cukup baca dari salah satu replika
app.get('/products', h(async (req, res) => {
  const { rows, shard } = await anyReplica('SELECT * FROM products ORDER BY id LIMIT 50');
  res.json({ servedBy: `shard${shard}`, data: rows });
}));

app.get('/products/:id', h(async (req, res) => {
  const id = posInt(req.params.id);
  const { rows: [product] } = await anyReplica('SELECT * FROM products WHERE id = $1', [id]);
  if (!product) throw bad('produk tidak ditemukan', 404);
  const [inv] = await on(shardOf(id), 'SELECT stock FROM inventory WHERE product_id = $1', [id]);
  res.json({ ...product, stock: inv.stock, stockShard: shardOf(id) + 1 });
}));

// Tulis ke tabel tereplikasi: write-all memakai 2PC agar semua replika sama
app.put('/products/:id/price', h(async (req, res) => {
  const id = posInt(req.params.id);
  const price = posInt(req.body?.price);
  const works = new Map();
  for (let i = 0; i < SHARD_COUNT; i++) {
    works.set(i, async (c) => {
      const r = await c.query('UPDATE products SET price = $1 WHERE id = $2', [price, id]);
      if (!r.rowCount) throw bad('produk tidak ditemukan', 404);
    });
  }
  res.json({ id, price, tx: await twoPhaseCommit(works) });
}));

// TRANSAKSI LINTAS SHARD: kurangi stok (shard produk) + buat pesanan (shard pelanggan)
app.post('/orders', h(async (req, res) => {
  const customerId = posInt(req.body?.customerId);
  if (!Array.isArray(req.body.items) || !req.body.items.length) throw bad('items wajib diisi');
  const qtyBy = new Map();
  for (const it of req.body.items) {
    const pid = posInt(it.productId);
    qtyBy.set(pid, (qtyBy.get(pid) || 0) + posInt(it.qty));
  }

  const items = [];
  for (const [productId, qty] of [...qtyBy].sort((a, b) => a[0] - b[0])) {
    const { rows: [p] } = await anyReplica('SELECT price FROM products WHERE id = $1', [productId]);
    if (!p) throw bad(`produk ${productId} tidak ditemukan`, 404);
    items.push({ productId, qty, price: p.price });
  }
  const total = items.reduce((s, it) => s + it.qty * it.price, 0);
  const orderId = newId();
  const home = shardOf(customerId);

  const works = new Map();
  const add = (shard, fn) => works.set(shard, [...(works.get(shard) || []), fn]);
  add(home, async (c) => {
    const r = await c.query('SELECT 1 FROM customers WHERE id = $1', [customerId]);
    if (!r.rowCount) throw bad('pelanggan tidak ditemukan', 404);
    await c.query('INSERT INTO orders (id, customer_id, total) VALUES ($1,$2,$3)',
      [orderId, customerId, total]);
    for (const it of items) {
      await c.query('INSERT INTO order_items VALUES ($1,$2,$3,$4)',
        [orderId, it.productId, it.qty, it.price]);
    }
  });
  for (const it of items) {
    add(shardOf(it.productId), async (c) => {
      const r = await c.query(
        'UPDATE inventory SET stock = stock - $1 WHERE product_id = $2 AND stock >= $1',
        [it.qty, it.productId]);
      if (!r.rowCount) throw bad(`stok produk ${it.productId} tidak cukup`, 409);
    });
  }
  const merged = new Map([...works].map(([s, fns]) =>
    [s, async (c) => { for (const f of fns) await f(c); }]));

  const tx = await twoPhaseCommit(merged, req.query.fail);
  res.status(tx.pending.length ? 202 : 201).json({ orderId, total, tx });
}));

// AGREGASI LINTAS SHARD: agregasi parsial di tiap shard, digabung di aplikasi
app.get('/reports/sales', h(async (req, res) => {
  const { rows, failed } = await scatter(
    `SELECT p.category, COUNT(DISTINCT oi.order_id) AS orders,
            SUM(oi.qty) AS units, SUM(oi.qty * oi.price) AS revenue
     FROM order_items oi JOIN products p ON p.id = oi.product_id
     GROUP BY p.category`, [], { partial: req.query.partial === 'true' });
  const acc = {};
  for (const r of rows) {
    const a = (acc[r.category] ||= { category: r.category, orders: 0, units: 0, revenue: 0 });
    a.orders += r.orders; // aman: satu order hanya ada di satu shard
    a.units += r.units;
    a.revenue += r.revenue;
  }
  const data = Object.values(acc)
    .map((a) => ({ ...a, avgPerOrder: Math.round(a.revenue / a.orders) }))
    .sort((a, b) => b.revenue - a.revenue);
  res.json({ partial: failed.length > 0, failed, data });
}));

app.use((err, req, res, next) => {
  res.status(err.status || 500).json({ error: err.message });
});

(async () => {
  // Selesaikan transaksi in-doubt lebih dulu karena masih memegang kunci
  await recover();
  setInterval(() => recover().catch((e) => console.error(e.message)), 3000);
  await seed();
  app.listen(3000, () => console.log(`siap di :3000 dengan ${SHARD_COUNT} shard`));
})().catch((e) => { console.error(e); process.exit(1); });
