# nano-lsm-tree

Zero-dependency Log-Structured Merge-Tree (LSM) storage engine in Node.js featuring a Write-Ahead Log, byte-bounded sorted MemTable, sparse-indexed immutable SSTables, embedded Bloom filters, and merge compaction.

## Architecture

1. **Write Path (`put` / `delete`):** Appends mutations to `active.wal` and inserts into the in-memory `MemTable` (using `TOMBSTONE` markers for deletes).
2. **SSTable Flush:** When `MemTable.byteSize >= memtableMaxBytes`, entries are serialized sorted to `<seq>.sst` with a sparse key index and an embedded double-hashed Bloom filter.
3. **Read Path (`get`):** Checks `MemTable` first, then queries SSTables newest-to-oldest, using Bloom filters and min/max key bounds to skip unnecessary disk reads.
4. **Compaction (`compact`):** Merges SSTable segments newest-to-oldest, reclaiming overwritten keys and purging tombstones.

## Quick Start

    npm test
    npm run bench
