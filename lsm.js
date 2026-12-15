import { mkdir, readdir, open, readFile, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { MemTable, TOMBSTONE } from './memtable.js';
import { SSTable } from './sstable.js';

const WAL_SET = 1;
const WAL_DEL = 2;

function encodeWalOp(op, key, value = '') {
  const kBuf = Buffer.from(key, 'utf8');
  const vBuf = op === WAL_DEL ? Buffer.alloc(0) : Buffer.from(value, 'utf8');
  const out = Buffer.allocUnsafe(9 + kBuf.length + vBuf.length);
  out.writeUInt8(op, 0);
  out.writeUInt32BE(kBuf.length, 1);
  out.writeUInt32BE(vBuf.length, 5);
  kBuf.copy(out, 9);
  vBuf.copy(out, 9 + kBuf.length);
  return out;
}

export class LSMTree {
  constructor(dirPath, options = {}) {
    this.dirPath = dirPath;
    this.walPath = join(dirPath, 'active.wal');
    this.memtableMaxBytes = options.memtableMaxBytes ?? 32 * 1024;
    this.maxSSTables = options.maxSSTables ?? 4;
    this.autoCompact = options.autoCompact ?? true;
    this.syncWal = options.syncWal ?? false;

    this.memtable = new MemTable(this.memtableMaxBytes);
    this.sstables = []; // Ordered newest -> oldest
    this.nextSeq = 1;
    this.walFh = null;
    this.stats = {
      flushes: 0,
      compactions: 0,
      bloomSkips: 0,
      diskLookups: 0,
    };
  }

  async open() {
    await mkdir(this.dirPath, { recursive: true });

    // Load existing SSTables sorted newest -> oldest
    const files = await readdir(this.dirPath);
    const sstFiles = files
      .filter((f) => /^\d+\.sst$/.test(f))
      .sort((a, b) => Number(b.slice(0, -4)) - Number(a.slice(0, -4)));

    this.sstables = [];
    for (const file of sstFiles) {
      const seq = Number(file.slice(0, -4));
      if (seq >= this.nextSeq) this.nextSeq = seq + 1;
      const sst = await SSTable.open(join(this.dirPath, file));
      this.sstables.push(sst);
    }

    // Replay active.wal if present
    const walBuf = await readFile(this.walPath).catch(() => null);
    if (walBuf && walBuf.length > 0) {
      let pos = 0;
      while (pos + 9 <= walBuf.length) {
        const op = walBuf.readUInt8(pos);
        const kLen = walBuf.readUInt32BE(pos + 1);
        const vLen = walBuf.readUInt32BE(pos + 5);
        const total = 9 + kLen + vLen;
        if (pos + total > walBuf.length) break; // ignore incomplete tail record

        const key = walBuf.subarray(pos + 9, pos + 9 + kLen).toString('utf8');
        if (op === WAL_SET) {
          const val = walBuf.subarray(pos + 9 + kLen, pos + total).toString('utf8');
          this.memtable.put(key, val);
        } else if (op === WAL_DEL) {
          this.memtable.delete(key);
        }
        pos += total;
      }
    }

    this.walFh = await open(this.walPath, 'a');
    return this;
  }

  async #appendWal(buf) {
    if (!this.walFh) throw new Error('LSMTree is not open');
    await this.walFh.write(buf);
    if (this.syncWal) await this.walFh.sync();
  }

  async put(key, value) {
    const k = String(key);
    const v = String(value);
    await this.#appendWal(encodeWalOp(WAL_SET, k, v));
    this.memtable.put(k, v);
    if (this.memtable.isFull()) {
      await this.flush();
    }
  }

  async delete(key) {
    const k = String(key);
    await this.#appendWal(encodeWalOp(WAL_DEL, k));
    this.memtable.delete(k);
    if (this.memtable.isFull()) {
      await this.flush();
    }
  }

  async get(key) {
    const k = String(key);

    // 1. Check active MemTable first
    const memHit = this.memtable.get(k);
    if (memHit.found) {
      return memHit.tombstone ? undefined : memHit.value;
    }

    // 2. Search SSTables from newest to oldest
    for (const sst of this.sstables) {
      const res = await sst.get(k);
      if (res.bloomRejected) {
        this.stats.bloomSkips += 1;
        continue;
      }
      this.stats.diskLookups += 1;
      if (res.found) {
        return res.tombstone ? undefined : res.value;
      }
    }

    return undefined;
  }

  async flush() {
    if (this.memtable.size === 0) return null;

    const seq = this.nextSeq++;
    const sstName = `${String(seq).padStart(6, '0')}.sst`;
    const sstPath = join(this.dirPath, sstName);

    const sst = await SSTable.write(sstPath, this.memtable.sortedEntries());
    this.sstables.unshift(sst); // newest first
    this.stats.flushes += 1;

    // Reset MemTable and truncate WAL
    this.memtable = new MemTable(this.memtableMaxBytes);
    if (this.walFh) {
      await this.walFh.close();
      this.walFh = null;
    }
    await writeFile(this.walPath, Buffer.alloc(0));
    this.walFh = await open(this.walPath, 'a');

    if (this.autoCompact && this.sstables.length >= this.maxSSTables) {
      await this.compact();
    }

    return sst;
  }

  async compact() {
    if (this.sstables.length <= 1) return null;

    // Merge newest -> oldest so newer keys/tombstones win
    const merged = new Map();
    const oldTables = [...this.sstables];

    for (const sst of oldTables) {
      for await (const rec of sst.entries()) {
        if (!merged.has(rec.key)) {
          merged.set(rec.key, rec.tombstone ? TOMBSTONE : rec.value);
        }
      }
    }

    // Full compaction across all SSTables can safely drop tombstones
    const sorted = Array.from(merged.entries())
      .filter(([, val]) => val !== TOMBSTONE)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

    const seq = this.nextSeq++;
    const mergedPath = join(this.dirPath, `${String(seq).padStart(6, '0')}.sst`);
    const compacted = await SSTable.write(mergedPath, sorted);

    this.sstables = [compacted];
    this.stats.compactions += 1;

    for (const old of oldTables) {
      await unlink(old.filePath).catch(() => {});
    }

    return compacted;
  }

  async close() {
    if (this.walFh) {
      await this.walFh.sync();
      await this.walFh.close();
      this.walFh = null;
    }
  }
}
