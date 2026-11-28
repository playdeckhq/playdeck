import { createHash } from 'node:crypto';

const FIRST = '0'.repeat(64);

function digest({ n, at, kind, detail, prev }) {
  return createHash('sha256').update(JSON.stringify([n, at, kind, detail, prev])).digest('hex');
}

// Each receipt carries the hash of the one before it, so a changed, removed or reordered receipt shows.
export class Receipts {
  constructor(log, { now = () => new Date() } = {}) {
    this.log = log;
    this.now = now;
  }

  add(kind, detail) {
    const last = this.log.records.at(-1);
    const body = { n: this.log.records.length + 1, at: this.now().toISOString(), kind, detail, prev: last?.hash ?? FIRST };
    const receipt = { ...body, hash: digest(body) };
    this.log.append(receipt);
    return receipt;
  }

  // Returns the number of the first receipt that does not fit, or null when all do.
  firstBroken() {
    let prev = FIRST;
    for (const [index, receipt] of this.log.records.entries()) {
      if (receipt.n !== index + 1 || receipt.prev !== prev || receipt.hash !== digest(receipt)) return index + 1;
      prev = receipt.hash;
    }
    return null;
  }
}
