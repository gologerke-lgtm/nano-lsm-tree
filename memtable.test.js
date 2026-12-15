import test from 'node:test';
import assert from 'node:assert/strict';
import { BloomFilter } from './bloom.js';
import { MemTable, TOMBSTONE } from './memtable.js';

test('BloomFilter guarantees zero false negatives and round-trips via Buffer', () => {
  const bf = BloomFilter.forItems(500, 0.01);
  for (let i = 0; i < 500; i++) {
    bf.add(`user:${i}`);
  }

  const restored = BloomFilter.fromBuffer(bf.toBuffer());
  for (let i = 0; i < 500; i++) {
    assert.equal(restored.mightContain(`user:${i}`), true);
  }

  let falsePositives = 0;
  for (let i = 500; i < 1500; i++) {
    if (restored.mightContain(`user:${i}`)) falsePositives += 1;
  }
  assert.ok(falsePositives < 35, `False positive rate too high: ${falsePositives}/1000`);
});

test('MemTable tracks byteSize, tombstones, and returns lexicographically sorted entries', () => {
  const mem = new MemTable(256);
  mem.put('user:3', 'charlie');
  mem.put('user:1', 'alice');
  mem.put('user:2', 'bob');
  mem.delete('user:2');

  assert.deepEqual(mem.get('user:1'), { found: true, tombstone: false, value: 'alice' });
  assert.deepEqual(mem.get('user:2'), { found: true, tombstone: true, value: null });
  assert.deepEqual(mem.get('user:9'), { found: false });

  const sorted = mem.sortedEntries();
  assert.deepEqual(sorted, [
    ['user:1', 'alice'],
    ['user:2', TOMBSTONE],
    ['user:3', 'charlie'],
  ]);

  assert.equal(mem.isFull(), false);
  mem.put('user:4', 'x'.repeat(250));
  assert.equal(mem.isFull(), true);
});
