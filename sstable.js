import { open, writeFile } from 'node:fs/promises';
import { BloomFilter } from './bloom.js';
import { TOMBSTONE } from './memtable.js';

const FOOTER_MAGIC = Buffer.from('NSST0001', 'ascii'); // 8 bytes
const FOOTER_SIZE = 24; // 8B indexOffset + 8B bloomOffset + 8B magic

function encodeRecord(key, value) {
  const isTombstone = value === TOMBSTONE || value === null;
  const kBuf = Buffer.from(key, 'utf8');
  const vBuf = isTombstone ? Buffer.alloc(0) : Buffer.from(String(value), 'utf8');
  const rec = Buffer.allocUnsafe(9 + kBuf.length + vBuf.length);
  rec.writeUInt8(isTombstone ? 1 : 0, 0);
  rec.writeUInt32BE(kBuf.length, 1);
  rec.writeUInt32BE(vBuf.length, 5);
  kBuf.copy(rec, 9);
  vBuf.copy(rec, 9 + kBuf.length);
  return rec;
}

function decodeRecord(buf, offset = 0) {
  const flags = buf.readUInt8(offset);
  const kLen = buf.readUInt32BE(offset + 1);
  const vLen = buf.readUInt32BE(offset + 5);
  const key = buf.subarray(offset + 9, offset + 9 + kLen).toString('utf8');
  const tombstone = (flags & 1) === 1;
  const value = tombstone ? null : buf.subarray(offset + 9 + kLen, offset + 9 + kLen + vLen).toString('utf8');
  return {
    key,
    value,
    tombstone,
    bytesRead: 9 + kLen + vLen,
  };
}

export class SSTable {
  constructor(filePath, meta) {
    this.filePath = filePath;
    this.indexOffset = meta.indexOffset;
    this.bloomOffset = meta.bloomOffset;
    this.sparseIndex = meta.sparseIndex;
    this.bloom = meta.bloom;
    this.minKey = meta.minKey;
    this.maxKey = meta.maxKey;
    this.entryCount = meta.entryCount;
  }

  static async write(filePath, sortedEntries, sparseInterval = 16) {
    const bloom = BloomFilter.forItems(Math.max(1, sortedEntries.length), 0.01);
    const dataChunks = [];
    const sparseIndex = [];
    let offset = 0;

    for (let i = 0; i < sortedEntries.length; i++) {
      const [key, value] = sortedEntries[i];
      bloom.add(key);
      if (i % sparseInterval === 0) {
        sparseIndex.push({ key, offset });
      }
      const rec = encodeRecord(key, value);
      dataChunks.push(rec);
      offset += rec.length;
    }

    const indexOffset = offset;
    const idxParts = [Buffer.alloc(4)];
    idxParts[0].writeUInt32BE(sparseIndex.length, 0);
    for (const item of sparseIndex) {
      const kBuf = Buffer.from(item.key, 'utf8');
      const header = Buffer.alloc(4);
      header.writeUInt32BE(kBuf.length, 0);
      const offBuf = Buffer.alloc(8);
      offBuf.writeBigUInt64BE(BigInt(item.offset), 0);
      idxParts.push(header, kBuf, offBuf);
    }
    const indexBuf = Buffer.concat(idxParts);

    const bloomOffset = indexOffset + indexBuf.length;
    const bloomBuf = bloom.toBuffer();

    const footer = Buffer.alloc(FOOTER_SIZE);
    footer.writeBigUInt64BE(BigInt(indexOffset), 0);
    footer.writeBigUInt64BE(BigInt(bloomOffset), 8);
    FOOTER_MAGIC.copy(footer, 16);

    await writeFile(filePath, Buffer.concat([...dataChunks, indexBuf, bloomBuf, footer]));
    return SSTable.open(filePath);
  }

  static async open(filePath) {
    const fh = await open(filePath, 'r');
    try {
      const { size } = await fh.stat();
      if (size < FOOTER_SIZE) throw new Error('SSTable file too small');

      const footer = Buffer.alloc(FOOTER_SIZE);
      await fh.read(footer, 0, FOOTER_SIZE, size - FOOTER_SIZE);
      if (!footer.subarray(16).equals(FOOTER_MAGIC)) {
        throw new Error('Invalid SSTable magic footer');
      }

      const indexOffset = Number(footer.readBigUInt64BE(0));
      const bloomOffset = Number(footer.readBigUInt64BE(8));
      const metaLen = size - FOOTER_SIZE - indexOffset;
      const metaBuf = Buffer.alloc(metaLen);
      await fh.read(metaBuf, 0, metaLen, indexOffset);

      const indexLen = bloomOffset - indexOffset;
      const indexBuf = metaBuf.subarray(0, indexLen);
      const bloomBuf = metaBuf.subarray(indexLen);

      const count = indexBuf.readUInt32BE(0);
      const sparseIndex = [];
      let pos = 4;
      for (let i = 0; i < count; i++) {
        const kLen = indexBuf.readUInt32BE(pos);
        pos += 4;
        const key = indexBuf.subarray(pos, pos + kLen).toString('utf8');
        pos += kLen;
        const offset = Number(indexBuf.readBigUInt64BE(pos));
        pos += 8;
        sparseIndex.push({ key, offset });
      }

      const bloom = BloomFilter.fromBuffer(bloomBuf);
      const minKey = sparseIndex[0]?.key ?? null;

      let maxKey = minKey;
      let entryCount = 0;
      if (indexOffset > 0) {
        const dataBuf = Buffer.alloc(indexOffset);
        await fh.read(dataBuf, 0, indexOffset, 0);
        let dPos = 0;
        while (dPos < indexOffset) {
          const rec = decodeRecord(dataBuf, dPos);
          maxKey = rec.key;
          entryCount += 1;
          dPos += rec.bytesRead;
        }
      }

      return new SSTable(filePath, {
        indexOffset,
        bloomOffset,
        sparseIndex,
        bloom,
        minKey,
        maxKey,
        entryCount,
      });
    } finally {
      await fh.close();
    }
  }

  async get(key) {
    const k = String(key);
    if (this.entryCount === 0 || k < this.minKey || k > this.maxKey) {
      return { found: false };
    }
    if (!this.bloom.mightContain(k)) {
      return { found: false, bloomRejected: true };
    }

    let lo = 0;
    let hi = this.sparseIndex.length - 1;
    let blockIdx = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (this.sparseIndex[mid].key <= k) {
        blockIdx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    const startOffset = this.sparseIndex[blockIdx].offset;
    const endOffset =
      blockIdx + 1 < this.sparseIndex.length
        ? this.sparseIndex[blockIdx + 1].offset
        : this.indexOffset;

    const sliceLen = endOffset - startOffset;
    const fh = await open(this.filePath, 'r');
    try {
      const blockBuf = Buffer.alloc(sliceLen);
      await fh.read(blockBuf, 0, sliceLen, startOffset);
      let pos = 0;
      while (pos < sliceLen) {
        const rec = decodeRecord(blockBuf, pos);
        if (rec.key === k) {
          return { found: true, tombstone: rec.tombstone, value: rec.value };
        }
        if (rec.key > k) break;
        pos += rec.bytesRead;
      }
      return { found: false };
    } finally {
      await fh.close();
    }
  }

  async *entries() {
    if (this.indexOffset === 0) return;
    const fh = await open(this.filePath, 'r');
    try {
      const dataBuf = Buffer.alloc(this.indexOffset);
      await fh.read(dataBuf, 0, this.indexOffset, 0);
      let pos = 0;
      while (pos < this.indexOffset) {
        const rec = decodeRecord(dataBuf, pos);
        yield rec;
        pos += rec.bytesRead;
      }
    } finally {
      await fh.close();
    }
  }
}
