import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { LSMTree } from './index.js';

test('LSMTree flushes MemTables, compacts SSTables, respects tombstones, and recovers from WAL', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nano-lsm-'));
  try {
    const db = await new LSMTree(dir, {
      memtableMaxBytes: 512,
      maxSSTables: 3,
      autoCompact: true,
    }).open();

    // Write enough keys to trigger multiple flushes and auto-compaction
    for (let i = 0; i < 60; i++) {
      await db.put(`k:${String(i).padStart(3, '0')}`, `v1-${i}`);
    }
    // Overwrite and delete across SSTable generations
    await db.put('k:005', 'v2-overwritten');
    await db.delete('k:010');
    await db.flush();

    assert.ok(db.stats.flushes >= 3);
    assert.ok(db.stats.compactions >= 1);

    // Leave unflushed writes in active.wal before closing
    await db.put('wal:only', 'recovered-after-restart');
    await db.close();

    // Reopen from disk SSTables + active.wal
    const reopened = await new LSMTree(dir, { memtableMaxBytes: 512 }).open();
    assert.equal(await reopened.get('k:005'), 'v2-overwritten');
    assert.equal(await reopened.get('k:010'), undefined);
    assert.equal(await reopened.get('k:045'), 'v1-45');
    assert.equal(await reopened.get('wal:only'), 'recovered-after-restart');
    assert.equal(await reopened.get('nonexistent:key'), undefined);
    await reopened.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
