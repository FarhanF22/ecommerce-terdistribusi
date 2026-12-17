// Merangkum hasil autocannon menjadi tabel Markdown
const fs = require('fs');
const dir = __dirname + '/../hasil';
const out = ['| Endpoint | Shard | Req/s | Latensi rata-rata (ms) | Latensi p99 (ms) | Error | Non-2xx |',
             '|---|---|---|---|---|---|---|'];
for (const ep of ['customers/7', 'customers', 'products']) {
  for (const n of [1, 2, 3]) {
    const f = `${dir}/${n}_${ep.replace('/', '-')}.json`;
    if (!fs.existsSync(f)) continue;
    const r = JSON.parse(fs.readFileSync(f));
    out.push(`| /${ep} | ${n} | ${r.requests.average} | ${r.latency.average} | ${r.latency.p99} | ${r.errors} | ${r.non2xx} |`);
  }
}
fs.writeFileSync(`${dir}/benchmark.md`, out.join('\n') + '\n');
console.log(out.join('\n'));
