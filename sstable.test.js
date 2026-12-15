import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MemTable } from './memtable.js';
import { SSTable } from './sstable.js';

test('SSTable writes sorted entries, performs sparse binary search, and rejects absent keys via Bloom filter', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nano-sst-'));
  try {
    const sstPath = join(dir, '000001.sst');
    const mem = new MemTable();
    for (let i = 0; i < 100; i++) {
      const k = `item:${String(i).padStart(4, '0')}`;
      mem.put(k, `val-${i}`);
    }
    mem.delete('item:0042');

    const sst = await SSTable.write(sstPath, mem.sortedEntries(), 8);
    assert.equal(sst.entryCount, 100);
    assert.equal(sst.minKey, 'item:0000');
    assert.equal(sst.maxKey, 'item:0099');

    const hit = await sst.get('item:0077');
    assert.deepEqual(hit, { found: true, tombstone: false, value: 'val-77' });

    const del = await sst.get('item:0042');
    assert.deepEqual(del, { found: true, tombstone: true, value: null });

    const miss = await sst.get('item:9999');
    assert.equal(miss.found, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
