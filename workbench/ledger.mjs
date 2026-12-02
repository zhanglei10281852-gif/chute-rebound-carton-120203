// Durable, append-only workbench ledger.
//
// Every business fact (device observation, command, route, box request,
// in-bin receipt, seal, claim, correction, shift) is appended as an entry.
// The materialized view is rebuilt by replaying entries, so history —
// including transport records later overturned by a correction — is never
// mutated or deleted.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';

export function newId(prefix, ...parts) {
  const digest = createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 10);
  return `${prefix}-${digest}`;
}

export function createView() {
  return {
    shiftId: 'S1',
    shifts: new Map(),
    topology: null,
    devices: new Map(),
    cursors: new Map(),
    observations: new Map(),
    commands: new Map(),
    signals: [],
    planSwitches: new Map(),
    routes: new Map(),
    cartons: new Map(),
    receipts: new Map(),
    seals: new Map(),
    claims: new Map(),
    binState: new Map(),
    consumerEntries: [],
    corrections: [],
    conflicts: new Map(),
    external: new Map(),
    notes: [],
    pieces: new Map(),
  };
}

function pieceOf(view, pieceId) {
  if (!pieceId) return null;
  let piece = view.pieces.get(pieceId);
  if (!piece) {
    piece = {
      id: pieceId, order: null, candidates: [], signals: [], routeIds: [],
      receiptProofs: [], sealCodes: [], claimProofs: [],
      settlement: null, settlementHistory: [], attribution: null,
      corrections: [], conflictIds: [],
    };
    view.pieces.set(pieceId, piece);
  }
  return piece;
}

function indexPiece(view, pieceId, mutator) {
  const piece = pieceOf(view, pieceId);
  if (piece) mutator(piece);
  return piece;
}

// Pure reducer: applies one journal entry to the materialized view.
export function applyEntry(view, entry) {
  switch (entry.type) {
    case 'init': {
      view.topology = entry.topology;
      view.consumerMeta = entry.consumer ?? null;
      for (const [pieceId, spec] of Object.entries(entry.topology?.pieces ?? {})) {
        const piece = pieceOf(view, pieceId);
        piece.order = spec.order ?? piece.order;
        piece.candidates = Array.isArray(spec.candidates) ? [...spec.candidates] : piece.candidates;
      }
      if (!view.shifts.has(view.shiftId)) {
        view.shifts.set(view.shiftId, { id: view.shiftId, openedAt: entry.at, closedAt: null });
      }
      break;
    }
    case 'device-upsert': {
      view.devices.set(entry.device.id, { ...(view.devices.get(entry.device.id) ?? {}), ...entry.device });
      break;
    }
    case 'link': {
      const device = view.devices.get(entry.deviceId);
      if (device) device.link = { status: entry.status, checkedAt: entry.at, error: entry.error ?? null, boot: entry.boot ?? device.boot ?? null };
      break;
    }
    case 'cursor': {
      view.cursors.set(`${entry.deviceId}:${entry.boot}`, entry.after);
      break;
    }
    case 'observation': {
      const obs = entry.obs;
      const id = obs.id ?? `${obs.source}:${obs.boot}:${obs.seq}`;
      if (!view.observations.has(id)) view.observations.set(id, { ...obs, id });
      break;
    }
    case 'command-upsert': {
      const existing = view.commands.get(entry.command.id) ?? {};
      view.commands.set(entry.command.id, { ...existing, ...entry.command });
      break;
    }
    case 'signal': {
      const sig = entry.signal;
      const piece = indexPiece(view, sig.piece, p => {
        if (sig.dedupeKey && p.signals.some(s => s.dedupeKey === sig.dedupeKey)) return;
        p.signals.push(sig);
      });
      if (piece && !view.signals.some(s => s.id === sig.id)) view.signals.push(sig);
      break;
    }
    case 'plan-switch': {
      view.planSwitches.set(entry.record.id, entry.record);
      break;
    }
    case 'route-upsert': {
      view.routes.set(entry.route.id, entry.route);
      indexPiece(view, entry.route.piece, p => {
        if (!p.routeIds.includes(entry.route.id)) p.routeIds.push(entry.route.id);
      });
      break;
    }
    case 'route-update': {
      const route = view.routes.get(entry.routeId);
      if (route) Object.assign(route, entry.patch);
      break;
    }
    case 'carton-upsert': {
      view.cartons.set(entry.carton.id, entry.carton);
      break;
    }
    case 'carton-update': {
      const carton = view.cartons.get(entry.cartonId);
      if (carton) Object.assign(carton, entry.patch);
      break;
    }
    case 'receipt': {
      const receipt = entry.receipt;
      if (view.receipts.has(receipt.proof)) break;
      view.receipts.set(receipt.proof, receipt);
      indexPiece(view, receipt.piece, p => {
        if (!p.receiptProofs.includes(receipt.proof)) p.receiptProofs.push(receipt.proof);
      });
      break;
    }
    case 'seal': {
      const seal = entry.seal;
      if (view.seals.has(seal.code)) break;
      view.seals.set(seal.code, seal);
      indexPiece(view, seal.piece, p => {
        if (!p.sealCodes.includes(seal.code)) p.sealCodes.push(seal.code);
      });
      break;
    }
    case 'claim': {
      const claim = entry.claim;
      if (view.claims.has(claim.proof)) break;
      view.claims.set(claim.proof, claim);
      indexPiece(view, claim.piece, p => {
        if (!p.claimProofs.includes(claim.proof)) p.claimProofs.push(claim.proof);
      });
      break;
    }
    case 'bin-assign': {
      const current = view.binState.get(entry.binId) ?? { assignment: null, history: [] };
      view.binState.set(entry.binId, { ...current, assignment: entry.assignment });
      break;
    }
    case 'bin-release': {
      const current = view.binState.get(entry.binId) ?? { assignment: null, history: [] };
      if (current.assignment) {
        current.history.push({ assignment: current.assignment, releasedAt: entry.at, reason: entry.reason ?? null });
      }
      view.binState.set(entry.binId, { ...current, assignment: null, releasedAt: entry.at });
      break;
    }
    case 'consumer-entry': {
      view.consumerEntries.push(entry.row);
      break;
    }
    case 'settlement': {
      const piece = pieceOf(view, entry.piece);
      const next = entry.settlement;
      if (piece.settlement && piece.settlement.credential !== next.credential) {
        piece.settlementHistory.push({ ...piece.settlement, supersededAt: entry.at });
      }
      piece.settlement = next;
      piece.attribution = next.attribution ?? next.path ?? piece.attribution;
      break;
    }
    case 'correction': {
      const record = entry.record;
      view.corrections.push(record);
      indexPiece(view, record.piece, p => {
        if (!p.corrections.includes(record.id)) p.corrections.push(record.id);
        p.attribution = {
          lane: record.to.lane, bin: record.to.bin, terminal: record.to.terminal ?? null,
          credential: record.to.credential ?? null, correctedAt: record.at, correctionId: record.id,
          reason: record.reason, by: record.by,
        };
      });
      break;
    }
    case 'conflict': {
      view.conflicts.set(entry.conflict.id, entry.conflict);
      indexPiece(view, entry.conflict.piece, p => {
        if (!p.conflictIds.includes(entry.conflict.id)) p.conflictIds.push(entry.conflict.id);
      });
      break;
    }
    case 'conflict-update': {
      const conflict = view.conflicts.get(entry.id);
      if (conflict) Object.assign(conflict, entry.patch);
      break;
    }
    case 'shift-open': {
      view.shiftId = entry.shift.id;
      view.shifts.set(entry.shift.id, entry.shift);
      break;
    }
    case 'shift-close': {
      const shift = view.shifts.get(entry.shiftId);
      if (shift) Object.assign(shift, { closedAt: entry.at, handoff: entry.handoff ?? null });
      break;
    }
    case 'external': {
      view.external.set(entry.record.id, entry.record);
      break;
    }
    case 'note': {
      view.notes.push({ at: entry.at, text: entry.text, by: entry.by ?? 'operator' });
      break;
    }
    default:
      throw new Error(`未知台账条目类型: ${entry.type}`);
  }
  return view;
}

export class Ledger {
  constructor({ path = null, data = null } = {}) {
    this.path = path;
    this.data = data ?? { version: 1, createdAt: new Date().toISOString(), entries: [] };
    if (!Array.isArray(this.data.entries)) this.data.entries = [];
    this.view = this.#rebuild();
  }

  #rebuild() {
    const view = createView();
    for (const entry of this.data.entries) applyEntry(view, entry);
    return view;
  }

  static async open(path) {
    let data = null;
    try {
      const text = await readFile(path, 'utf8');
      data = JSON.parse(text);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return new Ledger({ path, data });
  }

  static async create(path) {
    const ledger = new Ledger({ path });
    await ledger.save();
    return ledger;
  }

  commit(type, payload = {}) {
    const seq = this.data.entries.length + 1;
    const entry = { seq, id: `e${seq}`, at: new Date().toISOString(), type, ...payload };
    this.data.entries.push(entry);
    applyEntry(this.view, entry);
    return entry;
  }

  async save() {
    if (!this.path) return;
    await mkdir(dirname(this.path), { recursive: true });
    const tmp = this.path + '.writing';
    await writeFile(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    await rename(tmp, this.path);
  }

  // Commit and persist; persistence failures surface to the caller.
  async append(type, payload = {}) {
    const entry = this.commit(type, payload);
    await this.save();
    return entry;
  }
}

// JSON-safe snapshot of the view for APIs and CLI output.
export function snapshotView(view) {
  const mapToObject = map => Object.fromEntries([...map.entries()].map(([k, v]) => [k, JSON.parse(JSON.stringify(v))]));
  return {
    shiftId: view.shiftId,
    shifts: mapToObject(view.shifts),
    topology: view.topology ? JSON.parse(JSON.stringify(view.topology)) : null,
    devices: mapToObject(view.devices),
    observations: mapToObject(view.observations),
    commands: mapToObject(view.commands),
    signals: JSON.parse(JSON.stringify(view.signals)),
    planSwitches: mapToObject(view.planSwitches),
    routes: mapToObject(view.routes),
    cartons: mapToObject(view.cartons),
    receipts: mapToObject(view.receipts),
    seals: mapToObject(view.seals),
    claims: mapToObject(view.claims),
    binState: mapToObject(view.binState),
    consumerEntries: JSON.parse(JSON.stringify(view.consumerEntries)),
    corrections: JSON.parse(JSON.stringify(view.corrections)),
    conflicts: mapToObject(view.conflicts),
    external: mapToObject(view.external),
    notes: JSON.parse(JSON.stringify(view.notes)),
    pieces: mapToObject(view.pieces),
  };
}
