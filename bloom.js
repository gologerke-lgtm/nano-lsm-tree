function fnv1a(buf) {
  let h = 0x811c9dc5;
  for (let i = 0; i < buf.length; i++) {
    h ^= buf[i];
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function djb2(buf) {
  let h = 5381;
  for (let i = 0; i < buf.length; i++) {
    h = ((h << 5) + h + buf[i]) >>> 0;
  }
  return h >>> 0;
}

export class BloomFilter {
  constructor(bitCount = 1024, hashCount = 7, bits = null) {
    this.bitCount = Math.max(8, Math.ceil(bitCount / 8) * 8);
    this.hashCount = Math.max(1, hashCount);
    this.bits = bits ?? new Uint8Array(this.bitCount / 8);
  }

  static forItems(expectedItems, falsePositiveRate = 0.01) {
    const n = Math.max(1, expectedItems);
    const p = Math.min(0.5, Math.max(0.0001, falsePositiveRate));
    const m = Math.ceil((-n * Math.log(p)) / (Math.LN2 ** 2));
    const k = Math.max(1, Math.round((m / n) * Math.LN2));
    return new BloomFilter(m, k);
  }

  add(key) {
    const buf = Buffer.isBuffer(key) ? key : Buffer.from(String(key), 'utf8');
    const h1 = fnv1a(buf);
    const h2 = (djb2(buf) | 1) >>> 0;
    for (let i = 0; i < this.hashCount; i++) {
      const bit = ((h1 + Math.imul(i, h2)) >>> 0) % this.bitCount;
      const idx = bit >>> 3;
      this.bits[idx] |= 1 << (bit & 7);
    }
  }

  mightContain(key) {
    const buf = Buffer.isBuffer(key) ? key : Buffer.from(String(key), 'utf8');
    const h1 = fnv1a(buf);
    const h2 = (djb2(buf) | 1) >>> 0;
    for (let i = 0; i < this.hashCount; i++) {
      const bit = ((h1 + Math.imul(i, h2)) >>> 0) % this.bitCount;
      const idx = bit >>> 3;
      if ((this.bits[idx] & (1 << (bit & 7))) === 0) {
        return false;
      }
    }
    return true;
  }

  toBuffer() {
    const out = Buffer.allocUnsafe(5 + this.bytesLength);
    out.writeUInt32BE(this.bitCount, 0);
    out.writeUInt8(this.hashCount, 4);
    Buffer.from(this.bits).copy(out, 5);
    return out;
  }

  get bytesLength() {
    return this.bits.length;
  }

  static fromBuffer(buf) {
    if (buf.length < 5) throw new Error('Corrupt BloomFilter buffer');
    const bitCount = buf.readUInt32BE(0);
    const hashCount = buf.readUInt8(4);
    const bits = new Uint8Array(buf.subarray(5));
    return new BloomFilter(bitCount, hashCount, bits);
  }
}
