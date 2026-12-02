// Workbench facade: operator operations over the durable ledger and the two
// independent field devices. All mutations are journaled; device sync is
// idempotent and safe to repeat after reconnect/reboot.

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { Ledger, newId, snapshotView } from './ledger.mjs';
import { DeviceClient, DeviceHttpError, DeviceUnreachable, parseLinesEventText, normalizeRow } from './device-client.mjs';
import {
  ConsumerBook, sealFormatForLane, isValidSealCode, quarantineSealCode, readbackRow,
} from './sealbook.mjs';

const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const DEFAULT_CASE = resolve(PACKAGE_ROOT, 'inputs/case.json');
export const DEFAULT_CONSUMER = resolve(PACKAGE_ROOT, 'inputs/consumer.json');

export class WorkbenchError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'WorkbenchError';
    this.code = code;
    this.details = details;
  }
}

// Deterministic device command id: re-confirming the same (device, verb,
// subject) after reconnect must hit the same request on the simulator, so the
// device keeps one command and the ledger keeps one route condition.
export function commandIdFor(deviceId, verb, subject) {
  const slug = String(subject).replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 48) || 'x';
  const base = `wb_${String(deviceId).replace(/[^A-Za-z0-9_.-]+/g, '_')}_${verb}_${slug}`;
  return base.length <= 120 ? base : `wb_${newId('cmd', deviceId, verb, subject)}`;
}

const ACTIVE_ROUTE_STATUSES = ['commanded', 'ticketed', 'placed', 'authoritative'];
const PRE_PLACEMENT_STATUSES = ['commanded', 'ticketed'];

export class Workbench {
  constructor({ ledger, caseData, consumerData, casePath = DEFAULT_CASE, consumerPath = DEFAULT_CONSUMER } = {}) {
    if (!ledger) throw new Error('Workbench 需要 Ledger');
    this.ledger = ledger;
    this.view = ledger.view;
    this.caseData = caseData ?? { lanes: {}, blocks: {}, events: [], control: {} };
    this.consumerData = consumerData ?? { entries: [], readback: [] };
    this.casePath = casePath;
    this.consumerPath = consumerPath;
  }

  static async loadJson(path) {
    return JSON.parse(await readFile(path, 'utf8'));
  }

  // Open (or create) a workbench backed by a ledger file. Device specs are
  // registered immediately; the plan/topology is seeded on first init.
  static async open({
    statePath, casePath = DEFAULT_CASE, consumerPath = DEFAULT_CONSUMER, devices = [],
  } = {}) {
    const ledger = await Ledger.open(statePath);
    const [caseData, consumerData] = await Promise.all([
      Workbench.loadJson(casePath), Workbench.loadJson(consumerPath),
    ]);
    const wb = new Workbench({ ledger, caseData, consumerData, casePath, consumerPath });
    if (!wb.view.topology) await wb.#seedPlan();
    for (const spec of devices) await wb.registerDevice(spec, { persist: true });
    return wb;
  }

  async #commit(type, payload = {}) {
    return this.ledger.append(type, payload);
  }

  get now() { return new Date().toISOString(); }

  async #seedPlan() {
    const topology = {
      casePath: this.casePath,
      consumerPath: this.consumerPath,
      lanes: JSON.parse(JSON.stringify(this.caseData.lanes ?? {})),
      pieces: JSON.parse(JSON.stringify(this.caseData.blocks ?? {})),
      planEvents: this.caseData.events ?? [],
      control: this.caseData.control ?? {},
    };
    await this.#commit('init', { topology, consumer: this.consumerData });
  }

  // ---------------------------------------------------------------- devices

  async registerDevice(spec, { persist = true } = {}) {
    const existing = this.view.devices.get(spec.id) ?? {};
    const device = {
      id: spec.id,
      url: spec.url.replace(/\/+$/, ''),
      lanes: Array.isArray(spec.lanes) ? spec.lanes : (existing.lanes ?? []),
      source: spec.source ?? existing.source ?? null,
      role: spec.role ?? existing.role ?? null,
      wire: spec.wire ?? existing.wire ?? null,
      commands: spec.commands ?? existing.commands ?? [],
      boot: existing.boot ?? null,
      tail: existing.tail ?? 0,
      link: existing.link ?? { status: 'unknown', checkedAt: null, error: null },
      registeredAt: existing.registeredAt ?? this.now,
    };
    const entry = this.ledger.commit('device-upsert', { device });
    if (persist) await this.ledger.save();
    return entry;
  }

  deviceClient(deviceId) {
    const device = this.view.devices.get(deviceId);
    if (!device) throw new WorkbenchError('DEVICE_NOT_FOUND', `未注册设备 ${deviceId}`);
    return new DeviceClient(device.url);
  }

  deviceForLane(laneId) {
    for (const device of this.view.devices.values()) {
      if ((device.lanes ?? []).includes(laneId)) return device;
    }
    return null;
  }

  laneOfBin(binId) {
    for (const [laneId, lane] of Object.entries(this.view.topology?.lanes ?? {})) {
      if ((lane.bins ?? []).includes(binId)) return { laneId, lane };
    }
    return null;
  }

  consumerBook() {
    return ConsumerBook.fromRows(this.consumerData, this.view.consumerEntries);
  }

  verifySeal(code) {
    return this.consumerBook().verify(code);
  }

  // Trace an actual credential (R seal code, U quarantine seal code, in-bin
  // proof or claim proof) to its piece and to every later seal/claim/settlement
  // for that piece. This is how a replayed old-line seal or a fallback
  // receipt is matched to who eventually claims the block.
  traceCredential(credential) {
    if (!credential) throw new WorkbenchError('BAD_TRACE', 'trace 需要 credential');
    const seal = this.view.seals.get(credential) ?? [...this.view.seals.values()].find(s => s.code === credential) ?? null;
    const claim = this.view.claims.get(credential) ?? null;
    const receipt = this.view.receipts.get(credential) ?? null;
    const bookRow = this.consumerBook().get(credential) ?? null;
    const pieceId = seal?.piece ?? claim?.piece ?? receipt?.piece ?? bookRow?.piece ?? null;
    const piece = pieceId ? this.view.pieces.get(pieceId) : null;
    return {
      credential,
      matched: Boolean(seal || claim || receipt || bookRow),
      kind: seal ? 'seal' : claim ? 'claim' : receipt ? 'inbin-receipt' : bookRow ? 'consumer-book' : 'unknown',
      piece: pieceId,
      seal: seal ? JSON.parse(JSON.stringify(seal)) : null,
      claim: claim ? JSON.parse(JSON.stringify(claim)) : null,
      receipt: receipt ? JSON.parse(JSON.stringify(receipt)) : null,
      book: bookRow ? this.consumerBook().verify(credential) : null,
      subsequent: piece ? {
        seals: [...this.view.seals.values()].filter(s => s.piece === pieceId).map(s => ({ code: s.code, lane: s.lane, bin: s.bin, minute: s.minute, source: s.source })),
        receipts: [...this.view.receipts.values()].filter(r => r.piece === pieceId).map(r => ({ proof: r.proof, bin: r.bin, minute: r.minute, source: r.source })),
        claims: [...this.view.claims.values()].filter(c => c.piece === pieceId).map(c => ({ proof: c.proof, fromBin: c.fromBin, minute: c.minute, claimer: c.claimer, source: c.source })),
        settlement: piece.settlement ? { ...piece.settlement } : null,
        settlementHistory: piece.settlementHistory.map(s => ({ ...s })),
        corrections: piece.corrections.map(id => this.view.corrections.find(c => c.id === id)).filter(Boolean),
        openConflicts: [...this.view.conflicts.values()].filter(c => c.piece === pieceId && c.status === 'open').map(c => ({ id: c.id, detail: c.detail })),
      } : null,
    };
  }

  // ------------------------------------------------------------------ sync

  // Reconcile one or all devices. A device that cannot be reached is recorded
  // as link=down and does not stop the other devices from being synced.
  async sync({ deviceId = null } = {}) {
    const ids = deviceId ? [deviceId] : [...this.view.devices.keys()];
    const results = [];
    for (const id of ids) {
      const device = this.view.devices.get(id);
      if (!device) { results.push({ deviceId: id, ok: false, error: '未注册设备' }); continue; }
      const client = new DeviceClient(device.url);
      const result = { deviceId: id, source: device.source ?? null, ok: false, ingested: 0, seen: 0, commands: 0, boot: device.boot ?? null, link: 'down' };
      try {
        const info = await client.device();
        await this.#commit('device-upsert', {
          device: {
            ...device,
            source: info.source, role: info.role, wire: info.wire,
            commands: info.commands ?? [], boot: info.boot, tail: info.tail ?? 0,
            link: { status: 'up', checkedAt: this.now, error: null },
          },
        });
        await this.#commit('link', { deviceId: id, status: 'up', boot: info.boot });
        result.link = 'up'; result.boot = info.boot; result.source = info.source;

        const commandResponse = await client.commands();
        for (const record of commandResponse.records ?? []) {
          await this.#upsertCommand(id, record);
          result.commands += 1;
        }

        let boot = info.boot;
        let after = this.view.cursors.get(`${id}:${boot}`) ?? 0;
        let pages = 0;
        while (pages < 128) {
          let page;
          try {
            page = await client.events({ boot, after, limit: 16 });
          } catch (error) {
            if (error instanceof DeviceHttpError && error.status === 409 && error.body?.boot) {
              boot = error.body.boot;
              after = this.view.cursors.get(`${id}:${boot}`) ?? 0;
              await this.#commit('cursor', { deviceId: id, boot, after });
              continue;
            }
            throw error;
          }
          const rows = info.wire === 'lines'
            ? parseLinesEventText(page.text).map(row => normalizeRow(row, 'lines'))
            : (page.body?.records ?? []).map(row => normalizeRow(row, 'object'));
          if (!rows.length) break;
          for (const row of rows) {
            result.seen += 1;
            const obsId = `${info.source}:${boot}:${row.seq}`;
            if (this.view.observations.has(obsId)) { after = Math.max(after, row.seq); continue; }
            const obs = {
              id: obsId, deviceId: id, source: info.source, boot, seq: row.seq,
              key: row.key, minute: row.minute, kind: row.kind, payload: row.payload ?? {},
            };
            await this.#commit('observation', { obs });
            result.ingested += 1;
            await this.#dispatchObservation(obs);
            after = Math.max(after, row.seq);
          }
          await this.#commit('cursor', { deviceId: id, boot, after });
          if (rows.length < 16) break;
          pages += 1;
        }
        await this.#correlateReceipts(id);
        result.ok = true;
      } catch (error) {
        await this.#commit('link', { deviceId: id, status: 'down', error: error.message, boot: device.boot ?? null }).catch(() => {});
        result.error = error.message;
      }
      results.push(result);
    }
    return { syncedAt: this.now, results };
  }

  async #upsertCommand(deviceId, record) {
    const existing = this.view.commands.get(record.id);
    const command = {
      id: record.id,
      deviceId,
      verb: record.verb,
      subject: record.subject,
      phase: record.phase ?? 'accepted',
      receipt: record.receipt ?? null,
      signature: record.signature ?? null,
      origin: existing?.origin ?? 'device',
      bizKey: existing?.bizKey ?? null,
      firstAt: existing?.firstAt ?? this.now,
      lastAt: this.now,
    };
    await this.#commit('command-upsert', { command });
    return command;
  }

  async sendCommand(deviceId, { id = null, verb, subject, bizKey = null } = {}) {
    if (!verb || !subject) throw new WorkbenchError('BAD_COMMAND', '命令需要 verb 和 subject');
    const device = this.view.devices.get(deviceId);
    if (!device) throw new WorkbenchError('DEVICE_NOT_FOUND', `未注册设备 ${deviceId}`);
    const commandId = id ?? commandIdFor(deviceId, verb, subject);
    const client = new DeviceClient(device.url);
    const response = await client.postCommand({ id: commandId, verb, subject });
    const record = response.record ?? { id: commandId, verb, subject, phase: 'accepted', receipt: null };
    const existing = this.view.commands.get(commandId);
    const command = {
      id: commandId, deviceId, verb, subject,
      phase: record.phase ?? 'accepted',
      receipt: record.receipt ?? null,
      signature: record.signature ?? null,
      origin: existing?.origin ?? 'workbench',
      bizKey: bizKey ?? existing?.bizKey ?? null,
      firstAt: existing?.firstAt ?? this.now,
      lastAt: this.now,
      httpStatus: response.status,
    };
    await this.#commit('command-upsert', { command });
    return command;
  }

  // Match observed command receipts to journal rows even when the event
  // payload did not carry the command id.
  async #correlateReceipts(deviceId) {
    for (const command of this.view.commands.values()) {
      if (command.deviceId !== deviceId || command.phase !== 'observed' || !command.receipt) continue;
      const obs = [...this.view.observations.values()]
        .filter(o => o.deviceId === deviceId && o.key === command.receipt)
        .sort((a, b) => b.boot - a.boot || b.seq - a.seq)[0];
      if (obs && !this.#routeForObservation(obs)) await this.#dispatchObservation(obs);
    }
  }

  #routeForObservation(obs) {
    return [...this.view.routes.values()].find(r =>
      r.commandId && this.view.commands.get(r.commandId)?.receipt === obs.key &&
      this.view.commands.get(r.commandId)?.deviceId === obs.deviceId)
      ?? [...this.view.routes.values()].find(r => r.piece === obs.payload?.piece && r.bin === obs.payload?.bin)
      ?? null;
  }

  // Interpret one normalized device row as ledger domain facts. Every branch
  // is idempotent via proof/code/route indexes.
  async #dispatchObservation(obs) {
    const p = obs.payload ?? {};
    switch (obs.kind) {
      case 'entryBurst': {
        const zones = Array.isArray(p.observations) ? p.observations.length : (p.zones ?? 0);
        await this.#addSignal({
          id: newId('sig-burst', obs.source, obs.boot, obs.seq),
          piece: p.piece, kind: 'rebound-burst', minute: obs.minute, gate: p.gate ?? null,
          detail: { zones, observations: p.observations ?? [] },
          dedupeKey: `burst:${obs.id}`,
        });
        break;
      }
      case 'entry':
      case 'rebound': {
        await this.#addSignal({
          id: newId('sig', obs.source, obs.boot, obs.seq),
          piece: p.piece, kind: obs.kind, minute: obs.minute, gate: p.gate ?? null,
          detail: p, dedupeKey: `entry:${obs.id}`,
        });
        break;
      }
      case 'routeInstalled':
      case 'reserveQuarantine': {
        await this.#handleRouteTicket(obs, p);
        break;
      }
      case 'exitEither': {
        await this.#addSignal({
          id: newId('sig-either', obs.source, obs.boot, obs.seq),
          piece: p.piece, kind: 'exit-either', minute: obs.minute, gate: null,
          detail: { lanes: p.lanes ?? [], candidates: p.candidates ?? [] },
          dedupeKey: `either:${obs.id}`,
        });
        break;
      }
      case 'exitDirection': {
        await this.#addSignal({
          id: newId('sig-dir', obs.source, obs.boot, obs.seq),
          piece: p.piece, kind: 'exit-direction', minute: obs.minute, gate: p.sensor ?? null,
          detail: { direction: p.direction, sensor: p.sensor ?? null },
          dedupeKey: `dir:${obs.id}`,
        });
        await this.reconcilePiece(p.piece).catch(() => {});
        break;
      }
      case 'inBin': {
        await this.recordInBin({
          piece: p.piece, bin: p.bin, proof: p.proof, minute: obs.minute,
          source: `device:${obs.source}`, obsId: obs.id,
        });
        break;
      }
      case 'sealed': {
        await this.recordSeal({
          piece: p.piece, bin: p.bin, code: p.code, minute: obs.minute,
          source: `device:${obs.source}`, obsId: obs.id,
        });
        break;
      }
      case 'claimed': {
        await this.recordClaim({
          piece: p.piece, proof: p.proof, from: p.from ?? p.bin, minute: obs.minute,
          claimer: p.claimer ?? null, source: `device:${obs.source}`, obsId: obs.id,
        });
        break;
      }
      default: {
        if (p.piece) {
          await this.#addSignal({
            id: newId('sig-other', obs.source, obs.boot, obs.seq, obs.kind),
            piece: p.piece, kind: obs.kind, minute: obs.minute, gate: null, detail: p,
            dedupeKey: `other:${obs.id}`,
          });
        }
      }
    }
  }

  async #addSignal(signal) {
    if (!signal.piece) return;
    const existing = this.view.pieces.get(signal.piece);
    if (existing?.signals.some(s => s.dedupeKey && s.dedupeKey === signal.dedupeKey)) return;
    await this.#commit('signal', { signal });
  }

  async #handleRouteTicket(obs, p) {
    let route = null;
    if (p.command) route = [...this.view.routes.values()].find(r => r.commandId === p.command) ?? null;
    if (!route) route = [...this.view.routes.values()].find(r => r.piece === p.piece && r.bin === p.bin) ?? null;
    if (!route) {
      const located = this.laneOfBin(p.bin);
      const laneId = located?.laneId ?? (p.route?.startsWith('U-') ? 'U' : 'R');
      const device = this.deviceForLane(laneId);
      const command = [...this.view.commands.values()]
        .find(c => c.deviceId === device?.id && c.receipt === obs.key) ?? null;
      route = {
        id: newId('route-adopted', p.piece, p.bin, obs.key),
        bizKey: `adopt:${p.piece}:${p.bin}:${obs.key}`,
        piece: p.piece, lane: laneId, bin: p.bin,
        role: this.view.topology?.lanes[laneId]?.quarantine ? 'fallback' : 'primary',
        deviceId: device?.id ?? obs.deviceId,
        verb: command?.verb ?? obs.kind, subject: command?.subject ?? p.piece,
        commandId: command?.id ?? p.command ?? null,
        status: 'ticketed', origin: 'device-adopted', minute: obs.minute ?? null,
        shiftId: this.view.shiftId, createdAt: this.now,
      };
      await this.#commit('route-upsert', { route });
    }
    const patch = { ticket: { key: obs.key, minute: obs.minute, route: p.route ?? null, obsId: obs.id } };
    if (p.command && !route.commandId) patch.commandId = p.command;
    // Only advance a not-yet-observed condition; a later placement/correction
    // status must not be rolled back by a replayed ticket event.
    if (['prepared', 'commanded'].includes(route.status)) patch.status = 'ticketed';
    await this.#commit('route-update', { routeId: route.id, patch });
  }

  // ------------------------------------------------------------ plan switch

  async planSwitch({ piece, from = null, to = null, minute = null, ackKey = null }) {
    if (!this.view.pieces.has(piece)) throw new WorkbenchError('UNKNOWN_PIECE', `资料中没有木块 ${piece}`);
    const id = ackKey ? `prepare-switch-${piece}` : newId('plan', piece, from, to);
    const existing = this.view.planSwitches.get(id);
    if (existing) return { record: existing, idempotent: true };
    const record = { id, piece, from, to, minute, ackKey, status: 'prepared', at: this.now };
    await this.#commit('plan-switch', { record });
    return { record };
  }

  // ---------------------------------------------------------------- routes

  #inferArmVerb(device) {
    const arm = (device?.commands ?? []).find(verb => verb.startsWith('arm-'));
    if (!arm) throw new WorkbenchError('NO_ARM_VERB', `设备 ${device?.id} 没有可用于下发接收条件的 arm 动作`);
    return arm;
  }

  async issueRoute({ piece, lane = null, bin = null, role = null, deviceId = null, verb = null, minute = null }) {
    if (!this.view.pieces.has(piece)) throw new WorkbenchError('UNKNOWN_PIECE', `资料中没有木块 ${piece}`);
    const pieceSpec = this.view.topology.pieces[piece];
    if (!lane) {
      // Prefer a candidate lane that has a bound device; otherwise first candidate.
      const candidateBin = (pieceSpec.candidates ?? [])[0];
      lane = this.laneOfBin(candidateBin)?.laneId ?? Object.keys(this.view.topology.lanes)[0];
    }
    const laneSpec = this.view.topology.lanes[lane];
    if (!laneSpec) throw new WorkbenchError('UNKNOWN_LANE', `未知航道 ${lane}`);
    if (!bin) bin = laneSpec.bins[0];
    if (!laneSpec.bins.includes(bin)) throw new WorkbenchError('UNKNOWN_BIN', `格口 ${bin} 不属于航道 ${lane}`);
    const resolvedRole = role ?? (laneSpec.quarantine ? 'fallback' : 'primary');

    const same = [...this.view.routes.values()]
      .find(r => r.piece === piece && r.lane === lane && r.bin === bin && !['recalled', 'void'].includes(r.status));
    if (same) {
      let command = this.view.commands.get(same.commandId) ?? null;
      if (same.deviceId && same.commandId && same.verb && same.subject) {
        try {
          command = await this.sendCommand(same.deviceId, { id: same.commandId, verb: same.verb, subject: same.subject, bizKey: same.bizKey });
        } catch (error) {
          // Re-confirmation is best-effort when the link is down; the ledger
          // keeps the existing route and a later sync reconciles the device.
          if (!(error instanceof DeviceUnreachable)) throw error;
        }
      }
      return { route: this.view.routes.get(same.id), command, reissued: true };
    }

    if (resolvedRole === 'primary') {
      const other = [...this.view.routes.values()].find(r =>
        r.piece === piece && r.role === 'primary' && r.lane !== lane && ACTIVE_ROUTE_STATUSES.includes(r.status));
      if (other) {
        throw new WorkbenchError('PRIMARY_ROUTE_EXISTS',
          `木块 ${piece} 已有有效主路线 ${other.lane}:${other.bin}（${other.id}）；请先回收旧路线或用纠正变更归属`,
          { existingRouteId: other.id });
      }
    }
    if (resolvedRole === 'fallback') {
      const otherFb = [...this.view.routes.values()].find(r =>
        r.piece === piece && r.role === 'fallback' && ACTIVE_ROUTE_STATUSES.includes(r.status) &&
        !(r.lane === lane && r.bin === bin));
      if (otherFb) throw new WorkbenchError('FALLBACK_EXISTS', `木块 ${piece} 已有待认领兜底格 ${otherFb.bin}`);
    }

    const device = deviceId ? this.view.devices.get(deviceId) : this.deviceForLane(lane);
    const routeId = newId('route', piece, lane, bin, resolvedRole);
    let command = null;
    if (device) {
      const armVerb = verb ?? laneSpec.armVerb ?? ({ R: 'arm-original', U: 'arm-fallback' })[lane] ?? this.#inferArmVerb(device);
      const subject = piece; // arm reports in the bundled data are keyed by piece
      command = await this.sendCommand(device.id, { verb: armVerb, subject, bizKey: `route:${piece}:${lane}:${bin}` });
    }
    const route = {
      id: routeId, bizKey: `route:${piece}:${lane}:${bin}`,
      piece, lane, bin, role: resolvedRole,
      deviceId: device?.id ?? null,
      verb: command?.verb ?? verb ?? null,
      subject: piece,
      commandId: command?.id ?? null,
      status: command ? 'commanded' : 'prepared',
      origin: 'workbench', minute: minute ?? null, shiftId: this.view.shiftId, createdAt: this.now,
    };
    await this.#commit('route-upsert', { route });
    return { route, command, reissued: false };
  }

  async recallRoute({ routeId = null, piece = null, lane = null, bin = null, reason = '操作员回收路线', by = 'operator' } = {}) {
    let route = routeId ? this.view.routes.get(routeId) : null;
    if (!route && piece) {
      route = [...this.view.routes.values()]
        .filter(r => r.piece === piece && (!lane || r.lane === lane) && (!bin || r.bin === bin))
        .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))[0] ?? null;
    }
    if (!route) throw new WorkbenchError('ROUTE_NOT_FOUND', '找不到要回收的路线');
    if (['recalled', 'void'].includes(route.status)) return { route, idempotent: true };

    const sealedHere = [...this.view.seals.values()].some(s => s.piece === route.piece && s.lane === route.lane && s.bin === route.bin);
    const pieceState = this.view.pieces.get(route.piece);
    const settledHere = pieceState?.settlement && pieceState.settlement.path === route.lane && pieceState.settlement.bin === route.bin;
    const carton = this.cartonForPieceAt(route.piece, route.bin) ?? [...this.view.cartons.values()].find(c => c.bin === route.bin && c.sealCode);
    if (sealedHere || settledHere || carton?.sealCode) {
      throw new WorkbenchError('ROUTE_LOCKED_SEALED',
        `箱已在 ${route.lane}:${route.bin} 签走/兑现，旧路线不能当成已撤回（封签 ${carton?.sealCode ?? [...this.view.seals.values()].find(s => s.piece === route.piece)?.code ?? '?'}）`);
    }
    await this.#commit('route-update', {
      routeId: route.id,
      patch: { status: 'recalled', recalledAt: this.now, recallReason: reason, recalledBy: by },
    });
    // Generic device-side withdrawal: the bundled sims only expose arm/seal
    // verbs (no cancel), so recall is a ledger decision there. If a registered
    // device advertises a cancel/disarm verb, also deliver the withdrawal.
    let cancelCommand = null;
    let cancelError = null;
    const device = route.deviceId ? this.view.devices.get(route.deviceId) : null;
    const cancelVerb = (device?.commands ?? []).find(v => /cancel|recall|disarm|withdraw|stop/i.test(v));
    if (device && cancelVerb && route.subject) {
      try {
        cancelCommand = await this.sendCommand(device.id, {
          verb: cancelVerb, subject: route.subject, bizKey: `recall:${route.id}`,
          id: commandIdFor(device.id, cancelVerb, route.subject),
        });
      } catch (error) {
        cancelError = error.message;
      }
    }
    return { route: this.view.routes.get(route.id), cancelCommand, cancelError };
  }

  // ------------------------------------------------------------- box/carton

  cartonForPiece(piece) {
    const order = this.view.topology?.pieces?.[piece]?.order;
    return [...this.view.cartons.values()].find(c => c.pieceIds?.includes(piece))
      ?? (order ? this.view.cartons.get(`carton-${order}`) : null)
      ?? null;
  }

  cartonForPieceAt(piece, bin) {
    return [...this.view.cartons.values()].find(c => c.pieceIds?.includes(piece) && c.bin === bin) ?? null;
  }

  // Cartons are identified per order AND bin: the same block can have a normal
  // R carton at r1 and a separate quarantine carton at u1 in a dispute.
  cartonIdFor(orderOrPiece, bin) {
    return `carton-${orderOrPiece ?? 'piece'}-${bin ?? 'unassigned'}`;
  }

  // A sealed carton is directly deliverable only when its seal is the
  // effective settlement credential of its piece (a disputed/replayed seal
  // stays evidence but is not offered as a deliverable box).
  isDeliverableCarton(carton) {
    if (carton.status !== 'sealed' || !carton.sealCode) return false;
    if (!this.consumerBook().verify(carton.sealCode).valid) return false;
    const pieceId = carton.pieceId ?? carton.pieceIds?.[0] ?? null;
    if (pieceId) {
      const piece = this.view.pieces.get(pieceId);
      if (piece?.settlement && piece.settlement.credential !== carton.sealCode) return false;
    }
    return true;
  }

  binInfo(binId) {
    const located = this.laneOfBin(binId);
    const laneId = located?.laneId ?? null;
    const state = this.view.binState.get(binId);
    const assignment = state?.assignment ?? null;
    const releasedAt = state?.releasedAt ?? null;
    const routesHere = [...this.view.routes.values()].filter(r => r.bin === binId);
    const reservation = routesHere.find(r => PRE_PLACEMENT_STATUSES.includes(r.status)) ?? null;
    const placedRoute = routesHere.find(r => r.status === 'placed') ?? null;
    // A receipt whose bin was explicitly released after the claim/handoff no
    // longer occupies the cell (the transport record itself is preserved).
    const liveReceipts = [...this.view.receipts.values()]
      .filter(r => r.bin === binId && (!releasedAt || (r.at ?? '') > releasedAt));
    const latestReceipt = liveReceipts.sort((a, b) => (a.at ?? '').localeCompare(b.at ?? ''))[liveReceipts.length - 1] ?? null;
    const cartonHere = [...this.view.cartons.values()].filter(c => c.bin === binId);
    // Cartons sealed/created before the last explicit cell release belong to
    // handled/exception transports and no longer block the cell.
    const blockingCarton = cartonHere.find(c =>
      ['allocated', 'received', 'sealed', 'quarantine-sealed'].includes(c.status)
      && (!releasedAt || (c.sealedAt ?? c.transferredAt ?? c.createdAt ?? '') > releasedAt));

    const blockers = [];
    if (assignment) blockers.push({ kind: 'assignment', cartonId: assignment.cartonId, order: assignment.order, piece: assignment.piece });
    if (reservation) blockers.push({ kind: 'route-reservation', routeId: reservation.id, piece: reservation.piece, role: reservation.role, status: reservation.status });
    if (latestReceipt && !assignment) blockers.push({ kind: 'receipt', proof: latestReceipt.proof, piece: latestReceipt.piece });
    if (blockingCarton && !assignment) blockers.push({ kind: 'carton', cartonId: blockingCarton.id, status: blockingCarton.status });

    const available = blockers.length === 0;
    let state2 = 'free';
    if (assignment || blockingCarton) state2 = 'assigned';
    else if (reservation) state2 = 'reserved';
    else if (latestReceipt || placedRoute) state2 = 'occupied';
    return { bin: binId, lane: laneId, laneSpec: located?.lane ?? null, state: state2, available, blockers, assignment, reservation, latestReceipt };
  }

  async requestBox({ order, bin, minute = null }) {
    if (!order) throw new WorkbenchError('BAD_REQUEST', 'requestBox 需要 order');
    const located = this.laneOfBin(bin);
    if (!located) throw new WorkbenchError('UNKNOWN_BIN', `未知格口 ${bin}`);
    const pieceEntry = Object.entries(this.view.topology.pieces).find(([, spec]) => spec.order === order);
    const piece = pieceEntry?.[0] ?? null;
    const cartonId = this.cartonIdFor(order, bin);
    const existing = this.view.cartons.get(cartonId);
    if (existing) return { carton: existing, binInfo: this.binInfo(bin), idempotent: true };

    const info = this.binInfo(bin);
    const carton = {
      id: cartonId, order, pieceId: piece, pieceIds: piece ? [piece] : [],
      lane: located.laneId, bin, desiredBin: bin,
      status: info.available ? 'allocated' : 'requested',
      waitingFor: info.available ? null : info.blockers,
      sealCode: null, claimProof: null, minute,
      createdAt: this.now, shiftId: this.view.shiftId,
    };
    await this.#commit('carton-upsert', { carton });
    if (info.available) {
      await this.#commit('bin-assign', {
        binId: bin,
        assignment: { cartonId, order, piece, at: this.now, minute },
      });
    }
    return { carton: this.view.cartons.get(cartonId), binInfo: this.binInfo(bin) };
  }

  async allocateBox({ cartonId = null, order = null, bin = null }) {
    const carton = cartonId ? this.view.cartons.get(cartonId)
      : order ? this.view.cartons.get(this.cartonIdFor(order, bin ?? ''))
      : null;
    if (!carton) throw new WorkbenchError('CARTON_NOT_FOUND', '找不到箱单');
    const target = bin ?? carton.bin ?? carton.desiredBin;
    if (!target) throw new WorkbenchError('BAD_REQUEST', '拨箱需要格口');
    // Idempotent re-confirmation: the carton is already allocated to this bin.
    if (carton.status === 'allocated' && carton.bin === target && this.view.binState.get(target)?.assignment?.cartonId === carton.id) {
      return { carton: this.view.cartons.get(carton.id), binInfo: this.binInfo(target), idempotent: true };
    }
    const info = this.binInfo(target);
    if (!info.available) {
      throw new WorkbenchError('BIN_NOT_FREE', `格口 ${target} 尚不能拨给下一箱`, { blockers: info.blockers });
    }
    await this.#commit('carton-update', { cartonId: carton.id, patch: { bin: target, status: 'allocated', waitingFor: null } });
    await this.#commit('bin-assign', {
      binId: target,
      assignment: { cartonId: carton.id, order: carton.order, piece: carton.pieceId, at: this.now },
    });
    return { carton: this.view.cartons.get(carton.id), binInfo: this.binInfo(target) };
  }

  // Operator clears a cell after its current carton has been handed off,
  // claimed, or routed to exception handling. Immutable receipts/seals stay.
  async releaseBin({ bin, reason = '格口清空', by = '值班员' } = {}) {
    if (!this.laneOfBin(bin)) throw new WorkbenchError('UNKNOWN_BIN', `未知格口 ${bin}`);
    await this.#commit('bin-release', { binId: bin, reason: `${reason}（${by}）`, at: this.now });
    return { bin, binInfo: this.binInfo(bin) };
  }

  // ------------------------------------------------------------- receipts

  async recordInBin({ piece, bin, proof, minute = null, source = 'operator', obsId = null }) {
    if (!piece || !bin || !proof) throw new WorkbenchError('BAD_RECEIPT', 'inBin 需要 piece、bin、proof');
    if (this.view.receipts.has(proof)) {
      return { duplicate: true, receipt: this.view.receipts.get(proof) };
    }
    const located = this.laneOfBin(bin);
    const lane = located?.laneId ?? null;
    const receipt = { proof, piece, bin, lane, minute, source, obsId, at: this.now };
    await this.#commit('receipt', { receipt });

    const order = this.view.topology?.pieces?.[piece]?.order ?? null;
    const cartonId = this.cartonIdFor(order ?? piece, bin);
    let carton = this.view.cartons.get(cartonId) ?? this.cartonForPieceAt(piece, bin);
    if (!carton) {
      carton = {
        id: cartonId, order, pieceId: piece, pieceIds: [piece], lane, bin,
        status: 'received', sealCode: null, claimProof: null, minute,
        createdAt: this.now, shiftId: this.view.shiftId,
      };
      await this.#commit('carton-upsert', { carton });
    } else {
      const pieceIds = Array.from(new Set([...(carton.pieceIds ?? []), piece]));
      await this.#commit('carton-update', {
        cartonId: carton.id,
        patch: { pieceIds, bin: carton.bin ?? bin, lane: carton.lane ?? lane, status: 'received' },
      });
    }

    const route = [...this.view.routes.values()].find(r => r.piece === piece && r.bin === bin && ['ticketed', 'commanded'].includes(r.status));
    if (route) await this.#commit('route-update', { routeId: route.id, patch: { status: 'placed', placedAt: this.now, receiptProof: proof } });

    const binState = this.view.binState.get(bin);
    if (!binState?.assignment) {
      await this.#commit('bin-assign', {
        binId: bin,
        assignment: { cartonId: carton.id, order: carton.order, piece, at: this.now, proof },
      });
    }
    await this.reconcilePiece(piece).catch(() => {});
    return { duplicate: false, receipt: this.view.receipts.get(proof), carton: this.view.cartons.get(carton.id) };
  }

  // ---------------------------------------------------------------- seals

  // Operator action that asks the R device to perform its seal command. The
  // actual seal code is learned from the device's `sealed` report via sync.
  async issueSeal({ piece }) {
    const order = this.view.topology?.pieces?.[piece]?.order;
    if (!order) throw new WorkbenchError('UNKNOWN_ORDER', `木块 ${piece} 没有订单号，无法确定封签动作对象`);
    const signedLane = Object.entries(this.view.topology.lanes).find(([, lane]) => lane.signedRoute)?.[0] ?? 'R';
    const device = this.deviceForLane(signedLane) ?? [...this.view.devices.values()].find(d => (d.commands ?? []).includes('seal'));
    if (!device) throw new WorkbenchError('NO_SEAL_DEVICE', '没有可执行 seal 的现场设备');
    const command = await this.sendCommand(device.id, { verb: 'seal', subject: order, bizKey: `seal:${order}` });
    return { command, order, deviceId: device.id };
  }

  // Record an actual seal (from a device `sealed` event or an offline entry).
  async recordSeal({ piece, bin, code, minute = null, source = 'operator', obsId = null, lane = null }) {
    if (this.view.seals.has(code)) return { duplicate: true, seal: this.view.seals.get(code) };
    const located = bin ? this.laneOfBin(bin) : null;
    const resolvedLane = lane ?? located?.laneId ?? (this.view.topology?.pieces?.[piece]?.candidates?.[0] && this.laneOfBin(this.view.topology.pieces[piece].candidates[0])?.laneId) ?? 'R';
    if (!isValidSealCode(resolvedLane, code)) {
      throw new WorkbenchError('BAD_SEAL_FORMAT', `封签号 ${code} 不符合 ${resolvedLane} 出口格式 ${sealFormatForLane(resolvedLane).pattern}`);
    }
    const order = this.view.topology?.pieces?.[piece]?.order ?? null;
    const cartonBin = bin ?? this.view.topology?.pieces?.[piece]?.candidates?.[0] ?? null;
    const cartonId = this.cartonIdFor(order ?? piece, cartonBin);
    let carton = this.view.cartons.get(cartonId) ?? this.cartonForPieceAt(piece, cartonBin);
    if (!carton) {
      carton = {
        id: cartonId, order, pieceId: piece, pieceIds: [piece],
        lane: resolvedLane, bin: cartonBin, status: 'sealed', sealCode: code,
        claimProof: null, minute, createdAt: this.now, shiftId: this.view.shiftId,
      };
      await this.#commit('carton-upsert', { carton });
    }
    const seal = {
      code, format: sealFormatForLane(resolvedLane).label, pattern: sealFormatForLane(resolvedLane).pattern.source,
      lane: resolvedLane, piece, bin: bin ?? carton.bin ?? null, cartonId: carton.id,
      minute, source, obsId, at: this.now,
    };
    await this.#commit('seal', { seal });
    await this.#commit('carton-update', {
      cartonId: carton.id,
      patch: { status: resolvedLane === 'U' ? 'quarantine-sealed' : 'sealed', sealCode: code, sealedAt: this.now },
    });

    if (resolvedLane !== 'U') {
      const row = readbackRow({
        sealCode: code, lane: resolvedLane, carton: carton.id,
        inventoryKind: sealFormatForLane(resolvedLane).kind,
        piece, bin: seal.bin, minute, origin: source,
      });
      await this.#appendConsumerRow(row);
      await this.#settle(piece, {
        path: resolvedLane, lane: resolvedLane, bin: seal.bin,
        terminal: 'seal-delivered', credential: code, cartonId: carton.id,
        minute, via: source, attribution: `${resolvedLane}:${seal.bin ?? ''}`,
      });
    }
    await this.reconcilePiece(piece).catch(() => {});
    return { duplicate: false, seal: this.view.seals.get(code), carton: this.view.cartons.get(carton.id), book: this.verifySeal(code) };
  }

  // On-site sealing of a pending-verification (quarantine) carton at U.
  async sealQuarantine({ piece, code = null, minute = null, note: noteText = '现场封待核箱，转运接收台' } = {}) {
    const laneId = 'U';
    const laneSpec = this.view.topology.lanes[laneId];
    if (!laneSpec?.quarantine) throw new WorkbenchError('NOT_QUARANTINE_LANE', 'U 不是待核兜底出口');
    const uBin = laneSpec.bins[0];
    const order = this.view.topology?.pieces?.[piece]?.order ?? null;
    const cartonId = this.cartonIdFor(order ?? piece, uBin);
    let carton = this.view.cartons.get(cartonId) ?? this.cartonForPieceAt(piece, uBin);
    if (!carton) {
      carton = {
        id: cartonId, order, pieceId: piece, pieceIds: [piece],
        lane: laneId, bin: uBin, status: 'received', sealCode: null, claimProof: null,
        minute, createdAt: this.now, shiftId: this.view.shiftId,
      };
      await this.#commit('carton-upsert', { carton });
    }
    const uCount = [...this.view.seals.values()].filter(s => s.lane === 'U').length;
    const sealCode = code ?? quarantineSealCode(laneId, uCount + 1);
    if (this.view.seals.has(sealCode)) return { duplicate: true, seal: this.view.seals.get(sealCode), carton: this.view.cartons.get(carton.id) };
    const seal = {
      code: sealCode, format: sealFormatForLane('U').label, pattern: sealFormatForLane('U').pattern.source,
      lane: 'U', piece, bin: carton.bin ?? laneSpec.bins[0], cartonId: carton.id,
      minute, source: 'operator-quarantine-seal', at: this.now,
    };
    await this.#commit('seal', { seal });
    await this.#commit('carton-update', {
      cartonId: carton.id,
      patch: { status: 'quarantine-sealed', sealCode: sealCode, sealedAt: this.now, transferredTo: 'receiving-desk', transferredAt: this.now },
    });
    await this.#commit('note', { text: `${noteText}：${sealCode}（块 ${piece}，格 ${seal.bin}）`, by: 'operator' });
    return { seal: this.view.seals.get(sealCode), carton: this.view.cartons.get(carton.id) };
  }

  // Operator asks the fallback device for the `receive` action that backs the
  // u-put in-bin report.
  async issueReceive({ piece }) {
    const device = this.deviceForLane('U') ?? [...this.view.devices.values()].find(d => (d.commands ?? []).includes('receive'));
    if (!device) throw new WorkbenchError('NO_RECEIVE_DEVICE', '没有可执行 receive 的兜底设备');
    const command = await this.sendCommand(device.id, { verb: 'receive', subject: piece, bizKey: `receive:${piece}` });
    return { command, deviceId: device.id };
  }

  // Operator asks the receiving desk device for the `claim` action.
  async issueClaim({ piece }) {
    const device = this.deviceForLane('U') ?? [...this.view.devices.values()].find(d => (d.commands ?? []).includes('claim'));
    if (!device) throw new WorkbenchError('NO_CLAIM_DEVICE', '没有可执行 claim 的接收台设备');
    const command = await this.sendCommand(device.id, { verb: 'claim', subject: piece, bizKey: `claim:${piece}` });
    return { command, deviceId: device.id };
  }

  // Receiving-desk claim (from a device `claimed` event or a direct record).
  async recordClaim({ piece, proof, from = null, minute = null, claimer = '接收台', source = 'operator', obsId = null }) {
    if (!piece || !proof) throw new WorkbenchError('BAD_CLAIM', 'claim 需要 piece 和 proof');
    if (this.view.claims.has(proof)) return { duplicate: true, claim: this.view.claims.get(proof) };
    const bin = from ?? this.view.topology?.lanes?.U?.bins?.[0] ?? null;
    const located = bin ? this.laneOfBin(bin) : null;
    const lane = located?.laneId ?? 'U';
    const claim = { proof, piece, fromBin: bin, lane, minute, claimer, source, obsId, at: this.now };
    await this.#commit('claim', { claim });

    const order = this.view.topology?.pieces?.[piece]?.order ?? null;
    const cartonId = this.cartonIdFor(order ?? piece, bin);
    let carton = this.view.cartons.get(cartonId) ?? this.cartonForPieceAt(piece, bin);
    if (!carton) {
      carton = {
        id: cartonId, order, pieceId: piece, pieceIds: [piece],
        lane, bin, status: 'quarantine-sealed', sealCode: null, claimProof: proof,
        minute, createdAt: this.now, shiftId: this.view.shiftId,
      };
      await this.#commit('carton-upsert', { carton });
    }
    let sealCode = carton.sealCode;
    if (!sealCode || !this.view.seals.has(sealCode)) {
      const uCount = [...this.view.seals.values()].filter(s => s.lane === 'U').length;
      sealCode = quarantineSealCode('U', uCount + 1);
      const seal = {
        code: sealCode, format: sealFormatForLane('U').label, pattern: sealFormatForLane('U').pattern.source,
        lane: 'U', piece, bin, cartonId: carton.id, minute, source: 'claim-auto-seal', at: this.now,
      };
      await this.#commit('seal', { seal });
    }
    await this.#commit('carton-update', { cartonId: carton.id, patch: { status: 'claimed', claimProof: proof, sealCode, claimedAt: this.now } });

    const row = readbackRow({
      sealCode, lane: 'U', carton: carton.id, inventoryKind: 'quarantine-claimed',
      piece, claimProof: proof, claimer, minute, origin: source,
    });
    await this.#appendConsumerRow(row);

    if (bin) await this.#commit('bin-release', { binId: bin, reason: `接收台认领 ${proof}，格口腾空`, at: this.now });

    await this.#settle(piece, {
      path: 'U', lane: 'U', bin, terminal: 'desk-claim', credential: proof,
      cartonId: carton.id, sealCode, minute, via: source, attribution: `U:${bin ?? ''}`,
    });
    await this.reconcilePiece(piece).catch(() => {});
    return { duplicate: false, claim: this.view.claims.get(proof), carton: this.view.cartons.get(carton.id), book: this.verifySeal(sealCode) };
  }

  async #appendConsumerRow(row) {
    const book = this.consumerBook();
    if (book.has(row.sealCode)) {
      throw new WorkbenchError('SEAL_CODE_REUSED', `封签号 ${row.sealCode} 已在封签簿中`, { code: row.sealCode });
    }
    await this.#commit('consumer-entry', { row: { ...row, bookedAt: this.now } });
  }

  // ----------------------------------------------------------- settlement

  async #settle(piece, settlement) {
    const state = this.view.pieces.get(piece);
    if (state?.settlement) {
      if (state.settlement.credential === settlement.credential) return { idempotent: true, settlement: state.settlement };
      const conflictId = `cf-${piece}-${settlement.credential}`;
      if (!this.view.conflicts.has(conflictId)) {
        const conflict = {
          id: conflictId, piece, type: 'competing-terminal', severity: 'high', status: 'open',
          createdAt: this.now,
          detail: `块 ${piece} 已有兑现路径 ${state.settlement.path}:${state.settlement.bin}（${state.settlement.terminal} ${state.settlement.credential}），又出现另一终态凭据 ${settlement.terminal} ${settlement.credential}（${settlement.path}:${settlement.bin}）`,
          existing: { path: state.settlement.path, bin: state.settlement.bin, terminal: state.settlement.terminal, credential: state.settlement.credential },
          incoming: { path: settlement.path, bin: settlement.bin, terminal: settlement.terminal, credential: settlement.credential, source: settlement.via ?? null },
          evidence: this.#evidenceFor(piece),
        };
        await this.#commit('conflict', { conflict });
      }
      return { conflict: true, conflictId };
    }
    const full = { ...settlement, at: this.now };
    await this.#commit('settlement', { piece, settlement: full });
    return { settled: true, settlement: full };
  }

  #evidenceFor(piece) {
    return {
      signals: (this.view.pieces.get(piece)?.signals ?? []).map(s => ({ kind: s.kind, minute: s.minute, gate: s.gate, detail: s.detail })),
      seals: [...this.view.seals.values()].filter(s => s.piece === piece).map(s => ({ code: s.code, lane: s.lane, bin: s.bin, minute: s.minute, source: s.source })),
      claims: [...this.view.claims.values()].filter(c => c.piece === piece).map(c => ({ proof: c.proof, fromBin: c.fromBin, minute: c.minute, source: c.source })),
      receipts: [...this.view.receipts.values()].filter(r => r.piece === piece).map(r => ({ proof: r.proof, bin: r.bin, minute: r.minute, source: r.source })),
      routes: (this.view.pieces.get(piece)?.routeIds ?? []).map(id => {
        const r = this.view.routes.get(id);
        return r ? { id: r.id, lane: r.lane, bin: r.bin, role: r.role, status: r.status, commandId: r.commandId, origin: r.origin } : null;
      }).filter(Boolean),
    };
  }

  // Build (or refresh) the conflict record for a piece whose evidence now
  // contains more than one terminal path. Idempotent.
  async reconcilePiece(piece) {
    const state = this.view.pieces.get(piece);
    if (!state) return [];
    const created = [];
    const terminals = [];
    for (const seal of this.view.seals.values()) {
      if (seal.piece === piece && seal.lane !== 'U') terminals.push({ kind: 'seal', path: seal.lane, bin: seal.bin, credential: seal.code, terminal: 'seal-delivered', minute: seal.minute, source: seal.source });
    }
    for (const claim of this.view.claims.values()) {
      if (claim.piece === piece) terminals.push({ kind: 'claim', path: claim.lane ?? 'U', bin: claim.fromBin, credential: claim.proof, terminal: 'desk-claim', minute: claim.minute, source: claim.source });
    }
    const authoritative = state.settlement;
    for (const t of terminals) {
      if (authoritative && authoritative.credential === t.credential) continue;
      if (authoritative && authoritative.path === t.path && authoritative.terminal === t.terminal) continue;
      const conflictId = `cf-${piece}-${t.credential}`;
      if (this.view.conflicts.has(conflictId)) continue;
      const conflict = {
        id: conflictId, piece, type: 'competing-terminal', severity: 'high', status: 'open',
        createdAt: this.now,
        detail: `块 ${piece} 的补来记录给出另一可兑现路径：${t.terminal} ${t.credential} @ ${t.path}:${t.bin}（${t.source ?? '未知来源'}）`,
        existing: authoritative ? { path: authoritative.path, bin: authoritative.bin, terminal: authoritative.terminal, credential: authoritative.credential } : null,
        incoming: t, evidence: this.#evidenceFor(piece),
      };
      await this.#commit('conflict', { conflict });
      created.push(conflictId);
    }
    return created;
  }

  // Explicit operator correction when late export records overturn the
  // preliminary attribution. The journal (and every transport record) stays.
  async correctAttribution({ piece, lane, bin, terminal = null, credential = null, reason, by = '值班员', evidence = [] }) {
    if (!this.view.pieces.has(piece)) throw new WorkbenchError('UNKNOWN_PIECE', `未知木块 ${piece}`);
    if (!this.view.topology.lanes[lane]) throw new WorkbenchError('UNKNOWN_LANE', `未知航道 ${lane}`);
    if (!this.view.topology.lanes[lane].bins.includes(bin)) throw new WorkbenchError('UNKNOWN_BIN', `${bin} 不属于 ${lane}`);
    if (!reason || !String(reason).trim()) throw new WorkbenchError('CORRECTION_REASON_REQUIRED', '纠正必须填写理由');
    const state = this.view.pieces.get(piece);
    const corrId = `corr-${piece}-${this.view.corrections.length + 1}`;
    const from = state.attribution
      ? { ...state.attribution }
      : state.settlement ? { lane: state.settlement.path, bin: state.settlement.bin, terminal: state.settlement.terminal, credential: state.settlement.credential }
      : null;
    const record = {
      id: corrId, piece, from,
      to: { lane, bin, terminal, credential },
      reason: String(reason), by, at: this.now, evidence,
    };
    await this.#commit('correction', { record });

    for (const routeId of state.routeIds) {
      const route = this.view.routes.get(routeId);
      if (!route || ['recalled', 'void'].includes(route.status)) continue;
      if (route.lane === lane && route.bin === bin) {
        await this.#commit('route-update', { routeId: route.id, patch: { status: 'authoritative' } });
      } else if (ACTIVE_ROUTE_STATUSES.includes(route.status)) {
        await this.#commit('route-update', { routeId: route.id, patch: { status: 'superseded', supersededBy: corrId } });
      }
    }

    if (credential) {
      const inferredTerminal = terminal ?? (this.view.claims.has(credential) ? 'desk-claim' : 'seal-delivered');
      const credentialSeal = this.view.seals.get(credential);
      const cartonId = credentialSeal?.cartonId
        ?? this.cartonForPieceAt(piece, bin)?.id
        ?? this.cartonForPiece(piece)?.id
        ?? null;
      await this.#commit('settlement', {
        piece,
        settlement: {
          path: lane, lane, bin, terminal: inferredTerminal, credential,
          cartonId,
          minute: null, via: `correction:${corrId}`, attribution: `${lane}:${bin}`, correctedBy: corrId, at: this.now,
        },
      });
    }
    for (const conflict of this.view.conflicts.values()) {
      if (conflict.piece === piece && conflict.status === 'open') {
        await this.#commit('conflict-update', { id: conflict.id, patch: { status: 'resolved', resolution: corrId, resolvedAt: this.now } });
      }
    }
    return { correction: this.view.corrections[this.view.corrections.length - 1], piece: this.view.pieces.get(piece) };
  }

  async resolveConflict({ conflictId, resolution = '操作员核对后维持现归属', by = '值班员' } = {}) {
    const conflict = this.view.conflicts.get(conflictId);
    if (!conflict) throw new WorkbenchError('CONFLICT_NOT_FOUND', conflictId);
    await this.#commit('conflict-update', { id: conflictId, patch: { status: 'resolved', resolution, resolvedBy: by, resolvedAt: this.now } });
    return this.view.conflicts.get(conflictId);
  }

  // ------------------------------------------------------------- external

  async ingestExternal({ id = null, kind, ref = null, minute = null, payload = {}, note = null, piece = payload.piece ?? null }) {
    const recordId = id ?? newId('ext', kind, ref ?? '', JSON.stringify(payload));
    if (this.view.external.has(recordId)) return { duplicate: true, record: this.view.external.get(recordId) };
    const record = { id: recordId, kind, ref, minute, payload, note, at: this.now };
    await this.#commit('external', { record });
    if (piece) {
      await this.#addSignal({
        id: newId('sig-ext', recordId), piece, kind, minute, gate: payload.gate ?? null,
        detail: { ref, ...payload }, dedupeKey: `ext:${recordId}`,
      });
      await this.reconcilePiece(piece).catch(() => {});
    }
    return { duplicate: false, record };
  }

  // ---------------------------------------------------------------- shift

  async openShift(id) {
    if (!id || !/^[A-Za-z0-9_.-]{1,40}$/.test(id)) throw new WorkbenchError('BAD_SHIFT', '班次号无效');
    if (this.view.shifts.has(id) && !this.view.shifts.get(id).closedAt) {
      return { shift: this.view.shifts.get(id), idempotent: true };
    }
    const shift = { id, openedAt: this.now, closedAt: null, handoff: null };
    await this.#commit('shift-open', { shift });
    return { shift };
  }

  buildHandoff() {
    const pendingRoutes = [...this.view.routes.values()]
      .filter(r => r.status === 'commanded')
      .map(r => ({ id: r.id, piece: r.piece, lane: r.lane, bin: r.bin, role: r.role, deviceId: r.deviceId, commandId: r.commandId, shiftId: r.shiftId }));
    const activeRoutes = [...this.view.routes.values()]
      .filter(r => ['ticketed', 'placed', 'authoritative'].includes(r.status))
      .map(r => ({ id: r.id, piece: r.piece, lane: r.lane, bin: r.bin, status: r.status }));
    const bins = Object.keys(this.view.topology?.lanes ?? {}).flatMap(lane =>
      (this.view.topology.lanes[lane].bins ?? []).map(bin => this.binInfo(bin)));
    const deliverableCartons = [...this.view.cartons.values()]
      .filter(c => this.isDeliverableCarton(c))
      .map(c => ({ carton: c.id, order: c.order, lane: c.lane, bin: c.bin, sealCode: c.sealCode, verify: this.verifySeal(c.sealCode) }));
    const awaitingInspection = [...this.view.cartons.values()]
      .filter(c => ['received', 'quarantine-sealed'].includes(c.status) && c.lane === 'U')
      .map(c => ({ carton: c.id, order: c.order, piece: c.pieceId, bin: c.bin, status: c.status, sealCode: c.sealCode }));
    const openConflicts = [...this.view.conflicts.values()].filter(c => c.status === 'open');
    return {
      shiftId: this.view.shiftId,
      closedAt: this.now,
      pendingRoutes, activeRoutes,
      freeBins: bins.filter(b => b.available).map(b => ({ bin: b.bin, lane: b.lane, state: b.state })),
      occupiedBins: bins.filter(b => !b.available).map(b => ({ bin: b.bin, lane: b.lane, state: b.state, blockers: b.blockers })),
      deliverableCartons,
      awaitingInspection,
      openConflicts: openConflicts.map(c => ({ id: c.id, piece: c.piece, detail: c.detail })),
      counts: {
        pieces: this.view.pieces.size,
        routes: this.view.routes.size,
        cartons: this.view.cartons.size,
        receipts: this.view.receipts.size,
        seals: this.view.seals.size,
        claims: this.view.claims.size,
        entries: this.ledger.data.entries.length,
      },
    };
  }

  async closeShift() {
    const handoff = this.buildHandoff();
    await this.#commit('shift-close', { shiftId: this.view.shiftId, handoff });
    return handoff;
  }

  // ----------------------------------------------------------------- board

  pieceBoard(pieceId) {
    const p = this.view.pieces.get(pieceId);
    if (!p) return null;
    const evidence = this.#evidenceFor(pieceId);
    let label = 'known';
    if (p.settlement) label = `settled:${p.settlement.terminal}@${p.settlement.path}`;
    else if ([...this.view.conflicts.values()].some(c => c.piece === pieceId && c.status === 'open')) label = 'conflict';
    else if (p.claimProofs.length) label = 'claimed';
    else if (p.receiptProofs.length) label = `in-bin:${[...this.view.receipts.values()].filter(r => r.piece === pieceId).at(-1)?.bin ?? '?'}`;
    else if (p.routeIds.some(id => this.view.routes.get(id)?.status === 'placed')) label = 'placed';
    else if (p.routeIds.some(id => ['ticketed', 'authoritative'].includes(this.view.routes.get(id)?.status))) label = 'route-ticketed';
    else if (p.routeIds.some(id => this.view.routes.get(id)?.status === 'commanded')) label = 'route-pending-confirmation';
    else if (p.signals.length) label = 'signaled';
    return {
      id: pieceId, order: p.order, candidates: p.candidates, label,
      attribution: p.attribution, settlement: p.settlement,
      settlementHistory: p.settlementHistory,
      signals: p.signals,
      routes: evidence.routes, seals: evidence.seals, claims: evidence.claims, receipts: evidence.receipts,
      corrections: p.corrections.map(id => this.view.corrections.find(c => c.id === id)).filter(Boolean),
      openConflicts: [...this.view.conflicts.values()].filter(c => c.piece === pieceId && c.status === 'open').map(c => ({ id: c.id, detail: c.detail })),
    };
  }

  board() {
    const laneList = Object.entries(this.view.topology?.lanes ?? {}).map(([laneId, lane]) => ({
      lane: laneId, role: lane.role ?? null, signedRoute: Boolean(lane.signedRoute), quarantine: Boolean(lane.quarantine), independent: Boolean(lane.independent),
      bins: (lane.bins ?? []).map(bin => this.binInfo(bin)),
    }));
    const cartons = [...this.view.cartons.values()].map(c => ({
      ...c,
      sealVerification: c.sealCode ? this.verifySeal(c.sealCode) : null,
      deliverable: this.isDeliverableCarton(c),
    }));
    const deliverable = cartons.filter(c => c.deliverable);
    const awaitingInspection = cartons.filter(c => c.lane === 'U' && ['received', 'quarantine-sealed'].includes(c.status));
    return {
      generatedAt: this.now,
      shiftId: this.view.shiftId,
      shifts: [...this.view.shifts.values()],
      devices: [...this.view.devices.values()].map(d => ({
        id: d.id, url: d.url, source: d.source, role: d.role, wire: d.wire,
        lanes: d.lanes, boot: d.boot, tail: d.tail, commands: d.commands, link: d.link,
      })),
      lanes: laneList,
      bins: laneList.flatMap(l => l.bins),
      cartons,
      pieces: [...this.view.pieces.keys()].map(id => this.pieceBoard(id)),
      routes: [...this.view.routes.values()],
      seals: [...this.view.seals.values()],
      claims: [...this.view.claims.values()],
      receipts: [...this.view.receipts.values()],
      conflicts: [...this.view.conflicts.values()],
      corrections: this.view.corrections,
      deliverableCartons: deliverable.map(c => ({
        carton: c.id, order: c.order, lane: c.lane, bin: c.bin, sealCode: c.sealCode, verify: c.sealVerification,
      })),
      awaitingInspection,
      pendingRoutes: [...this.view.routes.values()].filter(r => r.status === 'commanded'),
      consumerBook: this.consumerBook().toJSON(),
      handoff: this.view.shifts.get(this.view.shiftId)?.handoff ?? null,
      counts: {
        entries: this.ledger.data.entries.length,
        observations: this.view.observations.size,
        commands: this.view.commands.size,
        pieces: this.view.pieces.size,
        routes: this.view.routes.size,
        cartons: this.view.cartons.size,
        receipts: this.view.receipts.size,
        seals: this.view.seals.size,
        claims: this.view.claims.size,
        openConflicts: [...this.view.conflicts.values()].filter(c => c.status === 'open').length,
      },
    };
  }

  history({ type = null, limit = 200 } = {}) {
    const entries = type ? this.ledger.data.entries.filter(e => e.type === type) : this.ledger.data.entries;
    return entries.slice(-limit);
  }

  snapshot() {
    return {
      ...snapshotView(this.view),
      entryCount: this.ledger.data.entries.length,
      board: this.board(),
    };
  }
}
