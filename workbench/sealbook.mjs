// Seal formats and the receiving warehouse seal book.
//
// The two exits use different credential formats:
//   * R (old line)  : ordinary carton seals like "s-R19" (current format
//     /^s-R\d+$/), booked by the warehouse consumer book as inventoryKind
//     "shipped". The legacy "s-legacy" record is historical and immutable.
//   * U (backup)    : quarantine / pending-verification cartons carry a
//     generated "q-U-<n>" field seal. Closure is the receiving-desk claim
//     receipt (e.g. proof "u20"); it is carried forward by the actual claim
//     and must never reuse a shipped seal number.
//
// inputs/consumer.json is the original warehouse book. We never mutate the
// bundled file; its `prior` row is seeded into the durable ledger and new
// readback rows are appended there.

export const SEAL_FORMATS = {
  R: {
    label: '旧线 R 普通封签',
    pattern: /^s-R\d+$/,
    example: 's-R19',
    kind: 'shipped',
  },
  U: {
    label: '备用出口 U 待核封签',
    pattern: /^q-U-\d+$/,
    example: 'q-U-1',
    kind: 'quarantine',
  },
  V: {
    label: '独立线 V 封签',
    pattern: /^s-V\d+$/,
    example: 's-V1',
    kind: 'shipped',
  },
};

export function sealFormatForLane(lane) {
  return SEAL_FORMATS[lane] ?? { label: `${lane} 封签`, pattern: /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/, kind: 'generic' };
}

export function isValidSealCode(lane, code) {
  return typeof code === 'string' && sealFormatForLane(lane).pattern.test(code);
}

// Deterministic quarantine seal code for a lane/carton sequence.
export function quarantineSealCode(lane, seq) {
  return `q-${lane}-${seq}`;
}

// Build the readback row shape declared by consumer.json `readback`.
// Any additional business fields (piece, claimProof, minute, origin...) are
// preserved alongside the four declared fields.
export function readbackRow(input) {
  const { sealCode, lane, carton, inventoryKind, ...rest } = input;
  return { sealCode, lane, carton, inventoryKind, ...rest };
}

// The consumer book as loaded from inputs/consumer.json plus runtime rows.
export class ConsumerBook {
  constructor(consumerFile) {
    this.consumer = consumerFile?.consumer ?? '仓库封签簿';
    this.contract = consumerFile?.contract ?? '';
    this.readbackFields = consumerFile?.readback ?? ['sealCode', 'lane', 'carton', 'inventoryKind'];
    this.entries = [];
    if (consumerFile?.prior) {
      this.entries.push({ ...consumerFile.prior, origin: 'prior', immutable: true });
    }
  }

  has(code) {
    return this.entries.some(entry => entry.sealCode === code);
  }

  get(code) {
    return this.entries.find(entry => entry.sealCode === code) ?? null;
  }

  // Append a verified delivery row. The contract forbids reusing a shipped
  // seal number for a quarantine carry-forward and vice versa.
  append(row, { allowDuplicate = false } = {}) {
    if (!row || typeof row.sealCode !== 'string') throw new Error('封签簿行缺少 sealCode');
    const existing = this.get(row.sealCode);
    if (existing && !allowDuplicate) {
      const error = new Error(`封签号 ${row.sealCode} 已在封签簿中（${existing.inventoryKind}），不得复用`);
      error.code = 'SEAL_CODE_REUSED';
      throw error;
    }
    const entry = { ...row, origin: row.origin ?? 'workbench', bookedAt: row.bookedAt ?? new Date().toISOString() };
    this.entries.push(entry);
    return entry;
  }

  verify(code) {
    const entry = this.get(code);
    if (!entry) return { valid: false, code, reason: '封签簿中没有该号' };
    return {
      valid: true,
      code,
      lane: entry.lane,
      carton: entry.carton,
      inventoryKind: entry.inventoryKind,
      origin: entry.origin,
      immutable: Boolean(entry.immutable),
    };
  }

  // Rebuild a book from the bundled consumer file plus journaled runtime rows.
  static fromRows(consumerFile, rows = []) {
    const book = new ConsumerBook(consumerFile);
    for (const row of rows) book.entries.push({ ...row });
    return book;
  }

  toJSON() {
    return { consumer: this.consumer, contract: this.contract, readback: this.readbackFields, entries: this.entries };
  }
}
