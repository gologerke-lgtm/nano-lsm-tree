export const TOMBSTONE = Symbol('TOMBSTONE');

export class MemTable {
  constructor(maxBytes = 64 * 1024) {
    this.maxBytes = maxBytes;
    this.entries = new Map(); // key -> value | TOMBSTONE
    this.byteSize = 0;
  }

  #entryBytes(key, value) {
    const kBytes = Buffer.byteLength(key, 'utf8');
    const vBytes = value === TOMBSTONE ? 0 : Buffer.byteLength(value, 'utf8');
    return kBytes + vBytes + 16; // key + value + framing overhead
  }

  put(key, value) {
    const k = String(key);
    const v = String(value);
    if (this.entries.has(k)) {
      this.byteSize -= this.#entryBytes(k, this.entries.get(k));
    }
    this.entries.set(k, v);
    this.byteSize += this.#entryBytes(k, v);
  }

  delete(key) {
    const k = String(key);
    if (this.entries.has(k)) {
      this.byteSize -= this.#entryBytes(k, this.entries.get(k));
    }
    this.entries.set(k, TOMBSTONE);
    this.byteSize += this.#entryBytes(k, TOMBSTONE);
  }

  // Returns { found: false } if absent, { found: true, tombstone: true } if deleted,
  // or { found: true, tombstone: false, value } if present
  get(key) {
    const k = String(key);
    if (!this.entries.has(k)) return { found: false };
    const val = this.entries.get(k);
    if (val === TOMBSTONE) return { found: true, tombstone: true, value: null };
    return { found: true, tombstone: false, value: val };
  }

  isFull() {
    return this.byteSize >= this.maxBytes;
  }

  get size() {
    return this.entries.size;
  }

  sortedEntries() {
    return Array.from(this.entries.entries()).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  }

  scan(startKey = '', endKey = '\uffff') {
    const out = [];
    for (const [k, v] of this.sortedEntries()) {
      if (k >= startKey && k <= endKey) {
        out.push({ key: k, value: v === TOMBSTONE ? null : v, tombstone: v === TOMBSTONE });
      }
    }
    return out;
  }
}
