import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { LSMTree } from './index.js';

const dir = await mkdtemp(join(tmpdir(), 'nano-lsm-bench-'));

try {
  const db = await new LSMTree(dir, {
    memtableMaxBytes: 64 * 1024,
    maxSSTables: 4,
    autoCompact: true,
  }).open();

  const N = 15_000;
  let t0 = performance.now();
  for (let i = 0; i < N; i++) {
    await db.put(`key:${String(i % 5000).padStart(5, '0')}`, `value-${i}-0123456789abcdef`);
  }
  await db.flush();
  const writeMs = performance.now() - t0;

  t0 = performance.now();
  for (let i = 0; i < 1000; i++) {
    await db.get(`key:${String(i).padStart(5, '0')}`);
  }
  const hitMs = performance.now() - t0;

  t0 = performance.now();
  for (let i = 0; i < 1000; i++) {
    await db.get(`missing:${i}`);
  }
  const missMs = performance.now() - t0;

  console.log('=== nano-lsm-tree Benchmark ===');
  console.log(`Writes (${N} ops, 3x overwrite): ${writeMs.toFixed(1)}ms (${Math.round((N / writeMs) * 1000).toLocaleString()} ops/sec)`);
  console.log(`Flushes: ${db.stats.flushes}, Compactions: ${db.stats.compactions}, Active SSTables: ${db.sstables.length}`);
  console.log(`1,000 point reads (hits): ${hitMs.toFixed(1)}ms`);
  console.log(`1,000 negative reads (Bloom skipped ${db.stats.bloomSkips}): ${missMs.toFixed(1)}ms`);

  await db.close();
} finally {
  await rm(dir, { recursive: true, force: true });
}
