// Koordinator Two-Phase Commit dengan log keputusan (presumed abort)
const fs = require('fs');
const crypto = require('crypto');
const { pools } = require('./shards');

const LOG = process.env.TXLOG || './tx.log';
const active = new Set(); // transaksi yang sedang berjalan

const committed = () =>
  new Set(fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean) : []);

// Keputusan COMMIT harus tersimpan di disk sebelum fase 2
function logCommit(gid) {
  const fd = fs.openSync(LOG, 'a');
  fs.writeSync(fd, gid + '\n');
  fs.fsyncSync(fd);
  fs.closeSync(fd);
}

function crash(point) {
  console.error(`[FAULT] koordinator sengaja crash: ${point}`);
  process.exit(1);
}

// works: Map<indexShard, async (client) => void>
async function twoPhaseCommit(works, fault) {
  if (process.env.ALLOW_FAULT_INJECTION !== 'true') fault = undefined;
  const gid = `ecom_${crypto.randomUUID()}`;
  active.add(gid);
  const parts = [];
  try {
    // FASE 1: kerjakan lalu PREPARE di semua partisipan
    try {
      for (const [i, work] of [...works].sort((a, b) => a[0] - b[0])) {
        let client;
        try {
          client = await pools[i].connect();
        } catch (e) {
          throw Object.assign(new Error(`shard${i + 1} tidak tersedia`), { status: 503 });
        }
        client.on('error', () => {});
        const p = { i, client, prepared: false };
        parts.push(p);
        await client.query('BEGIN');
        await client.query("SET LOCAL lock_timeout = '3s'");
        await work(client);
      }
      for (const p of parts) {
        await p.client.query(`PREPARE TRANSACTION '${gid}'`);
        p.prepared = true;
      }
      if (fault === 'vote_no') {
        throw Object.assign(new Error('simulasi partisipan vote NO'), { status: 409 });
      }
      if (fault === 'crash_after_prepare') crash(fault);
      logCommit(gid); // titik keputusan
    } catch (e) {
      // ABORT
      for (const p of parts) {
        await p.client
          .query(p.prepared ? `ROLLBACK PREPARED '${gid}'` : 'ROLLBACK')
          .catch(() => {}); // sisa prepared dibereskan oleh recover()
      }
      e.status = e.status || 503;
      throw e;
    }

    if (fault === 'crash_after_decision') crash(fault);

    // FASE 2: COMMIT
    const pending = [];
    for (const p of parts) {
      await p.client
        .query(`COMMIT PREPARED '${gid}'`)
        .catch(() => pending.push(`shard${p.i + 1}`));
    }
    return { gid, participants: parts.map((p) => `shard${p.i + 1}`), pending };
  } finally {
    parts.forEach((p) => p.client.release(true));
    active.delete(gid);
  }
}

// Pemulihan: selesaikan transaksi "in-doubt" yang tertinggal
async function recover() {
  await Promise.allSettled(pools.map(async (pool, i) => {
    const { rows } = await pool.query(
      "SELECT gid FROM pg_prepared_xacts WHERE gid LIKE 'ecom\\_%'");
    for (const { gid } of rows) {
      if (active.has(gid)) continue;
      const action = committed().has(gid) ? 'COMMIT' : 'ROLLBACK';
      if (active.has(gid)) continue;
      await pool.query(`${action} PREPARED '${gid}'`);
      console.log(`[RECOVERY] shard${i + 1}: ${action} ${gid}`);
    }
  }));
}

module.exports = { twoPhaseCommit, recover };
