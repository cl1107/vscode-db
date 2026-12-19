#!/usr/bin/env node
import {performance} from 'node:perf_hooks';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
const {Sidecar, VERSION} = require('../dist/sidecar.js');
const {resolvePlatformTarget, bundledBinaryPath} = require('../dist/sidecar-installer.js');

const target = resolvePlatformTarget({version: VERSION});
if (!target.supported) {
  console.error(target.reason);
  process.exit(1);
}

const bin = process.env.VSCODE_DB_SERVER_BINARY || bundledBinaryPath(resolve('.'), VERSION, target);
const dir = await mkdtemp(join(tmpdir(), 'vscdb-bench-'));
const file = join(dir, 'bench.sqlite');

try {
  execFileSync('sqlite3', [
    file,
    'CREATE TABLE bench (id INTEGER PRIMARY KEY, val TEXT); WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 5000) INSERT INTO bench SELECT x, "row-" || x FROM c;'
  ]);

  // 1. Cold start + initialize handshake (5 runs)
  const coldTimes = [];
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    const s = new Sidecar({binary: bin, storage: join(dir, 'cold-' + i)});
    await s.start();
    coldTimes.push(performance.now() - t0);
    await s.stop();
  }

  const db = new Sidecar({binary: bin, storage: join(dir, 'main')});
  const source = {id: 'bench', name: 'Bench', driver: 'sqlite', file, readOnly: false};
  await db.saveSource(source);
  await db.connect(source);

  // 2. Warm small query RTT (50 runs)
  const smallTimes = [];
  for (let i = 0; i < 50; i++) {
    const t0 = performance.now();
    await db.query({id: source.id, text: 'SELECT 1', from: 0, to: 8, maxRows: 10});
    smallTimes.push(performance.now() - t0);
  }

  // 3. 5,000-row capture (5 runs)
  const bulkTimes = [];
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    const [res] = await db.query({
      id: source.id,
      text: 'SELECT id, val FROM bench',
      from: 0,
      to: 25,
      maxRows: 5000,
      capture: {rows: 5000, cellUnits: 32768}
    });
    if (res.kind !== 'rows' || res.grid.rows.length !== 5000) {
      throw new Error('Unexpected row count during benchmark');
    }
    bulkTimes.push(performance.now() - t0);
  }

  // 4. Isolated Agent read-only session (20 runs)
  const agentTimes = [];
  for (let i = 0; i < 20; i++) {
    const t0 = performance.now();
    await db.executeAgentSql(
      source,
      {sql: 'SELECT id, val FROM bench LIMIT 50', limit: 50, write: false},
      {},
      new AbortController().signal,
      async () => {}
    );
    agentTimes.push(performance.now() - t0);
  }

  // 5. 16 concurrent mixed requests (8 isolated Agent RO + 8 metadata)
  const tConc0 = performance.now();
  await Promise.all(Array.from({length: 16}, (_, i) =>
    i % 2 === 0
      ? db.executeAgentSql(source, {sql: 'SELECT COUNT(*) FROM bench', limit: 10, write: false}, {}, new AbortController().signal, async () => {})
      : db.tables(source.id, 'main')
  ));
  const concMs = performance.now() - tConc0;

  await db.stop();

  const stat = arr => {
    const s = [...arr].sort((a, b) => a - b);
    const avg = s.reduce((a, b) => a + b, 0) / s.length;
    const p50 = s[Math.floor(s.length * 0.5)];
    const p95 = s[Math.min(s.length - 1, Math.floor(s.length * 0.95))];
    return {avg: +avg.toFixed(2), p50: +p50.toFixed(2), p95: +p95.toFixed(2)};
  };

  console.log(JSON.stringify({
    binary: bin,
    platform: `${process.platform}-${process.arch}`,
    coldStartMs: stat(coldTimes),
    warmSelect1Ms: stat(smallTimes),
    capture5000RowsMs: stat(bulkTimes),
    agentIsolatedRoMs: stat(agentTimes),
    concurrent16TotalMs: +concMs.toFixed(2)
  }, null, 2));
} finally {
  await rm(dir, {recursive: true, force: true});
}
