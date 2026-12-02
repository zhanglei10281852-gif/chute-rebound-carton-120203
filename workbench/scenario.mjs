// End-to-end acceptance scenario for the chute workbench.
//
// Each branch spawns the real field-simulator processes with independent state
// files and drives BOTH sides of the drill: the operator side goes through the
// Workbench API (issue/recall routes, box requests, seals, claims,
// corrections, shifts), while the drill-panel side posts reports to the sim's
// /panel/report endpoint exactly as a field operator would. The checks encode
// the invariants from the task spec. Used by `workbench/drill.mjs` and by the
// node:test suite.

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { Workbench } from './workbench.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = dirname(HERE);
export const SIM_ENTRY = join(REPO_ROOT, 'field-sim.mjs');
export const STATION_A = join(REPO_ROOT, 'inputs', 'station-a.json');
export const STATION_B = join(REPO_ROOT, 'inputs', 'station-b.json');

export async function startSim(configFile, stateFile) {
  const child = spawn(process.execPath, [SIM_ENTRY, configFile, stateFile, '0'], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const rl = createInterface({ input: child.stdout });
  const lineReady = once(rl, 'line');
  const earlyExit = once(child, 'exit').then(([code]) => {
    throw new Error(`现场模拟器提前退出 (${configFile}) code=${code}`);
  });
  const [line] = await Promise.race([lineReady, earlyExit]);
  const { url } = JSON.parse(line);
  return {
    child, url,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const down = once(child, 'exit');
      child.kill('SIGTERM');
      await down;
    },
  };
}

export async function panelReport(url, key, command) {
  const res = await fetch(url + '/panel/report', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key, ...(command ? { command } : {}) }),
  });
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

export async function panelReboot(url) {
  const res = await fetch(url + '/panel/reboot', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

export function makeChecks(mode) {
  const checks = [];
  return {
    checks,
    check(name, condition, detail) {
      checks.push({ mode, name, ok: Boolean(condition), detail: detail === undefined ? (condition ? null : '断言失败') : detail });
    },
    eq(name, actual, expected) {
      const ok = JSON.stringify(actual) === JSON.stringify(expected);
      checks.push({ mode, name, ok, detail: ok ? null : `实际=${JSON.stringify(actual)} 期望=${JSON.stringify(expected)}` });
    },
  };
}

async function withSims(setup) {
  const sims = [];
  try {
    return await setup(sims);
  } finally {
    await Promise.all(sims.map(s => s.stop().catch(() => {})));
  }
}

function deviceSpecs(simA, simB, idA = 'old', idB = 'fallback') {
  return [
    { id: idA, url: simA.url, lanes: ['R'] },
    { id: idB, url: simB.url, lanes: ['U'] },
  ];
}

function findPiece(board, id) {
  return board.pieces.find(p => p.id === id);
}

function binOf(board, binId) {
  return board.bins.find(b => b.bin === binId);
}

// ----------------------------------------------------------------- branch U

// The backup U cell is the path that actually receives A: old R ticket was
// installed before the outage, U fallback is armed from the reachable device,
// A lands in u1 and is claimed at the receiving desk. The late R replay is
// handled in the correction branch.
export async function runBranchU(rootDir) {
  const { checks, check, eq } = makeChecks('U-兜底实占认领');
  const dir = await mkdtemp(join(rootDir, 'u-'));
  await withSims(async sims => {
    const simA = await startSim(STATION_A, join(dir, 'a.json')); sims.push(simA);
    const simB = await startSim(STATION_B, join(dir, 'b.json')); sims.push(simB);
    const wb = await Workbench.open({ statePath: join(dir, 'ledger.json'), devices: deviceSpecs(simA, simB) });

    const initial = await wb.sync();
    check('两台设备初始同步均成功', initial.results.every(r => r.ok), JSON.stringify(initial.results));

    const bounce = await panelReport(simA.url, 'bounce');
    eq('旧读头反弹报告已送达', bounce.status, 201);
    await wb.sync({ deviceId: 'old' });
    let board = wb.board();
    const pieceA = findPiece(board, 'A');
    check('弹回入口的双感应区只归并为一条模糊信号',
      pieceA.signals.some(s => s.kind === 'rebound-burst' && s.detail.zones === 2),
      JSON.stringify(pieceA.signals));
    const resync = await wb.sync({ deviceId: 'old' });
    eq('重复同步不重复摄入设备事件', resync.results[0].ingested, 0);

    await wb.planSwitch({ piece: 'A', from: 'R', to: 'U', minute: 4, ackKey: 'prepare-switch-A' });
    check('planSwitch 只登记准备', wb.view.planSwitches.get('prepare-switch-A')?.status === 'prepared');

    const routeR = await wb.issueRoute({ piece: 'A', lane: 'R', bin: 'r1', minute: 5 });
    eq('R 主路线命令号按设备/动作/对象确定', routeR.route.commandId, 'wb_old_arm-original_A');
    const sharedR = await panelReport(simA.url, 'shared', routeR.route.commandId);
    eq('旧线 routeInstalled 回证 201', sharedR.status, 201);
    await wb.sync({ deviceId: 'old' });
    const rRoute = wb.view.routes.get(routeR.route.id);
    eq('R 路线凭条落账（r1 / R-A / ticketed）', [rRoute.status, rRoute.bin, rRoute.ticket?.route], ['ticketed', 'r1', 'R-A']);

    const reissue = await wb.issueRoute({ piece: 'A', lane: 'R', bin: 'r1' });
    check('同一动作重新下发复用同一命令与路线', reissue.reissued && reissue.route.commandId === routeR.route.commandId);
    const aCommands = await (await fetch(simA.url + '/commands')).json();
    eq('设备上 arm-original/A 只有一条命令', aCommands.records.filter(c => c.verb === 'arm-original' && c.subject === 'A').length, 1);

    // Gateway loss on the old device: kill it; the workbench records the link
    // down while the fallback device stays reachable.
    await simA.stop();
    const downSync = await wb.sync();
    const oldResult = downSync.results.find(r => r.deviceId === 'old');
    const fbResult = downSync.results.find(r => r.deviceId === 'fallback');
    check('A 设备失联被记录为 link=down', oldResult.ok === false && /不可达|fetch|Failed|terminated|ECONNREFUSED/i.test(oldResult.error ?? ''), oldResult.error);
    check('失联时可达的 U 设备仍可同步', fbResult.ok === true);

    // From the reachable fallback device, arm the pending-claim cell
    // (case minute 6, same minute as the disconnect).
    const routeU = await wb.issueRoute({ piece: 'A', lane: 'U', bin: 'u1', minute: 6 });
    eq('U 兜底条件角色为 fallback', routeU.route.role, 'fallback');
    const sharedU = await panelReport(simB.url, 'shared', routeU.route.commandId);
    eq('U reserveQuarantine 回证 201', sharedU.status, 201);
    await wb.sync({ deviceId: 'fallback' });
    const uRoute = wb.view.routes.get(routeU.route.id);
    eq('U 兜底凭条落账（u1 / U-A）', [uRoute.status, uRoute.bin, uRoute.ticket?.route], ['ticketed', 'u1', 'U-A']);

    // min 7/8 box requests: both target cells are already reserved by A's
    // route conditions, so the next orders wait rather than overwrite.
    const xReq = await wb.requestBox({ order: 'X', bin: 'r1', minute: 7 });
    eq('X 箱请求 r1 因 A 的 R 路线预留而等待', xReq.carton.status, 'requested');
    const yReq = await wb.requestBox({ order: 'Y', bin: 'u1', minute: 8 });
    eq('Y 箱请求 u1 因兜底预留而等待', yReq.carton.status, 'requested');
    check('r1 对 X 仍显示被路线预留', binOf(wb.board(), 'r1').available === false);
    check('u1 对 Y 仍显示被兜底预留', binOf(wb.board(), 'u1').available === false);

    // D / c-D dedupe fixture (independent V lane).
    const d1 = await wb.recordInBin({ piece: 'D', bin: 'v1', proof: 'c-D', minute: 9, source: 'case-event' });
    const d2 = await wb.recordInBin({ piece: 'D', bin: 'v1', proof: 'c-D', minute: 9, source: 'duplicate-input-record' });
    check('c-D 同一实收凭条在两个输入记录中只入一次', !d1.duplicate && d2.duplicate && wb.view.receipts.size === 1 && wb.view.receipts.has('c-D'));
    const v1 = binOf(wb.board(), 'v1');
    check('v1 实占且不能再拨给别的箱', v1.available === false && v1.state === 'assigned', JSON.stringify(v1));

    // exitEither is candidates only.
    const near = await panelReport(simB.url, 'near');
    eq('exitEither 报告 201', near.status, 201);
    await wb.sync({ deviceId: 'fallback' });
    board = wb.board();
    check('exitEither 只产生候选信号，不改变实占',
      findPiece(board, 'A').signals.some(s => s.kind === 'exit-either' && JSON.stringify(s.detail.lanes) === JSON.stringify(['R', 'U']))
      && binOf(board, 'u1').state === 'reserved');

    // Actual U placement: receive command -> u-put report -> inBin proof u12.
    const recv = await wb.issueReceive({ piece: 'A' });
    eq('receive 命令号', recv.command.id, 'wb_fallback_receive_A');
    const put = await panelReport(simB.url, 'u-put', recv.command.id);
    eq('u-put 回证 201', put.status, 201);
    await wb.sync({ deviceId: 'fallback' });
    board = wb.board();
    const u1AfterPut = binOf(board, 'u1');
    check('u1 实占（inBin u12），A 进入 U 箱',
      wb.view.receipts.get('u12')?.piece === 'A' && u1AfterPut.available === false && u1AfterPut.latestReceipt?.proof === 'u12',
      JSON.stringify(u1AfterPut));

    // On-site quarantine seal + transfer to receiving desk.
    const q = await wb.sealQuarantine({ piece: 'A' });
    eq('待核箱封签格式 q-U-1', q.seal.code, 'q-U-1');
    check('待核箱状态为 quarantine-sealed 并转运', wb.view.cartons.get(q.carton.id).status === 'quarantine-sealed'
      && wb.view.cartons.get(q.carton.id).transferredTo === 'receiving-desk');

    // Receiving desk claim.
    const claimCmd = await wb.issueClaim({ piece: 'A' });
    eq('claim 命令号', claimCmd.command.id, 'wb_fallback_claim_A');
    const claimReport = await panelReport(simB.url, 'u-claim', claimCmd.command.id);
    eq('u-claim 回证 201', claimReport.status, 201);
    await wb.sync({ deviceId: 'fallback' });
    board = wb.board();
    const pieceA2 = findPiece(board, 'A');
    eq('A 唯一兑现路径为 U 接收台认领 u20', [pieceA2.settlement?.path, pieceA2.settlement?.terminal, pieceA2.settlement?.credential],
      ['U', 'desk-claim', 'u20']);
    const qRow = wb.consumerBook().get('q-U-1');
    check('封签簿按实际认领结转待核货（不占用已发货号）',
      qRow && qRow.inventoryKind === 'quarantine-claimed' && qRow.claimProof === 'u20' && qRow.lane === 'U',
      JSON.stringify(qRow));
    const trace = wb.traceCredential('u20');
    check('凭实际认领凭据 u20 可对上 A 及其入料/待核封签全链（以后由接收台认领）',
      trace.matched && trace.piece === 'A' && trace.kind === 'claim'
      && trace.subsequent.seals.some(s => s.code === 'q-U-1')
      && trace.subsequent.receipts.some(r => r.proof === 'u12')
      && trace.subsequent.settlement?.credential === 'u20',
      JSON.stringify({ kind: trace.kind, piece: trace.piece }));
    await wb.ingestExternal({ id: 'probe-verify-A', kind: 'quarantineProbe', ref: 'verify-A', minute: 21, payload: { piece: 'A', credential: 'u20' }, piece: 'A' });
    check('quarantineProbe=verify-A 作为独立核验扰动留痕', wb.view.external.has('probe-verify-A'));
    check('认领后 u1 腾空', binOf(wb.board(), 'u1').available === true);

    // Free cell really reassigned to the next waiting box (Y).
    const allocY = await wb.allocateBox({ order: 'Y', bin: 'u1' });
    eq('Y 箱真正拨给腾空的 u1', allocY.carton.status === 'allocated' && binOf(wb.board(), 'u1').assignment?.order === 'Y', true);
    check('u1 现在由 Y 占用', binOf(wb.board(), 'u1').available === false);

    // Reconnect the old device with the SAME state file (new process/port),
    // re-register its URL, and reconcile actions the device already took.
    const simA2 = await startSim(STATION_A, join(dir, 'a.json'));
    sims.push(simA2);
    await wb.registerDevice({ id: 'old', url: simA2.url, lanes: ['R'] });
    const reconnect = await wb.sync();
    const oldReconn = reconnect.results.find(r => r.deviceId === 'old');
    check('重连后旧设备同步成功且无重复事件', oldReconn.ok && oldReconn.ingested === 0, JSON.stringify(oldReconn));
    const oldCommands = await (await fetch(simA2.url + '/commands')).json();
    check('重连后设备保留 arm 命令的 observed 回证',
      oldCommands.records.find(c => c.id === 'wb_old_arm-original_A')?.phase === 'observed'
      && oldCommands.records.find(c => c.id === 'wb_old_arm-original_A')?.receipt === 'shared');

    // Late export/control records arrive after reconnect.
    const dirReport = await panelReport(simA2.url, 'late-direction');
    eq('补来出口方向报告 201', dirReport.status, 201);
    await wb.ingestExternal({ kind: 'entry', minute: 16, payload: { piece: 'A', gate: 'gate-1' }, note: 'control.lateIndications' });
    await wb.ingestExternal({ kind: 'sealSynced', ref: 'local-ticket', minute: 17, payload: { ticket: 'prepare-switch-A' }, piece: 'A' });
    await wb.sync({ deviceId: 'old' });
    board = wb.board();
    check('late-direction=reverse 作为出口证据留存',
      findPiece(board, 'A').signals.some(s => s.kind === 'exit-direction' && s.detail.direction === 'reverse'));
    eq('迟到的重复 entry 不产生第二块 A', board.pieces.filter(p => p.id === 'A').length, 1);
    eq('A 的结算在补来方向记录后仍为 u20', findPiece(wb.board(), 'A').settlement.credential, 'u20');

    // Old R route was never sealed: operator recalls it; r1 becomes usable
    // for the waiting X box.
    const recalled = await wb.recallRoute({ piece: 'A', lane: 'R', bin: 'r1', reason: 'U 兜底格已实占并认领，旧线凭条未落位' });
    eq('R 旧路线回收状态', recalled.route.status, 'recalled');
    check('回收后 r1 释放', binOf(wb.board(), 'r1').available === true);
    const allocX = await wb.allocateBox({ order: 'X', bin: 'r1' });
    eq('X 箱真正拨给释放的 r1', allocX.carton.status === 'allocated' && binOf(wb.board(), 'r1').assignment?.order === 'X', true);

    // Shift handover board: r2 is the untouched old-line spare cell.
    const handoff = await wb.closeShift();
    check('交班清单列出本班仍可发箱的空格恰为旧线 r2（v1 由 D 占、u1 由 Y 占、r1 由 X 占）',
      JSON.stringify(handoff.freeBins.map(b => b.bin).sort()) === JSON.stringify(['r2']),
      JSON.stringify(handoff.freeBins));
    check('交班时没有可直接交货的 R 封签箱（A 走 U 认领）', handoff.deliverableCartons.length === 0);
    check('交班时没有滞留待核箱（A 已认领）', handoff.awaitingInspection.length === 0);
    await wb.openShift('S2');
    eq('新班次可开启', wb.view.shiftId, 'S2');

    return { checks, dir };
  });
  return { checks, dir };
}

// ----------------------------------------------------------------- branch R

// The old line is the path that actually receives and seals A: physical r1
// occupancy proof plus the s-R19 seal verified by the legacy consumer book.
// The U fallback condition may coexist as a ticket but never fulfills.
export async function runBranchR(rootDir) {
  const { checks, check, eq } = makeChecks('R-旧线封签交货');
  const dir = await mkdtemp(join(rootDir, 'r-'));
  await withSims(async sims => {
    const simA = await startSim(STATION_A, join(dir, 'a.json')); sims.push(simA);
    const simB = await startSim(STATION_B, join(dir, 'b.json')); sims.push(simB);
    const wb = await Workbench.open({ statePath: join(dir, 'ledger.json'), devices: deviceSpecs(simA, simB) });
    await wb.sync();

    await panelReport(simA.url, 'bounce');
    await wb.sync({ deviceId: 'old' });
    check('反弹信号入账', wb.board().pieces.find(p => p.id === 'A').signals.some(s => s.kind === 'rebound-burst'));
    await wb.planSwitch({ piece: 'A', from: 'R', to: 'U', minute: 4 });

    const routeR = await wb.issueRoute({ piece: 'A', lane: 'R', bin: 'r1' });
    await panelReport(simA.url, 'shared', routeR.route.commandId);
    await wb.sync({ deviceId: 'old' });
    eq('R 路线 ticketed', wb.view.routes.get(routeR.route.id).status, 'ticketed');

    const put = await wb.recordInBin({ piece: 'A', bin: 'r1', proof: 'physical-r1', minute: 18, source: 'old-line-physical' });
    eq('r1 实占凭证 physical-r1 入账', put.receipt.proof, 'physical-r1');
    check('r1 已分配 A 的 R 箱', binOf(wb.board(), 'r1').assignment?.cartonId === 'carton-W-r1');

    const sealCmd = await wb.issueSeal({ piece: 'A' });
    eq('封签命令对象是订单 W', [sealCmd.order, sealCmd.command.id], ['W', 'wb_old_seal_W']);
    const sealReport = await panelReport(simA.url, 'seal-r', sealCmd.command.id);
    eq('seal-r 回证 201', sealReport.status, 201);
    await panelReport(simA.url, 'late-direction');
    await wb.sync({ deviceId: 'old' });

    const seal = wb.view.seals.get('s-R19');
    check('s-R19 按 R 格式入账并关联 r1/A/carton-W-r1',
      seal && seal.lane === 'R' && seal.bin === 'r1' && seal.piece === 'A' && seal.cartonId === 'carton-W-r1',
      JSON.stringify(seal));
    const verify = wb.verifySeal('s-R19');
    check('接收仓原封签簿校对 s-R19 有效且保留原航道/箱/货种',
      verify.valid && verify.lane === 'R' && verify.carton === 'carton-W-r1' && verify.inventoryKind === 'shipped',
      JSON.stringify(verify));
    const pieceA = wb.board().pieces.find(p => p.id === 'A');
    eq('A 唯一兑现路径为 R 封签交货 s-R19',
      [pieceA.settlement?.path, pieceA.settlement?.terminal, pieceA.settlement?.credential],
      ['R', 'seal-delivered', 's-R19']);
    check('carton-W-r1 进入可直接交货清单', wb.board().deliverableCartons.some(c => c.carton === 'carton-W-r1' && c.sealCode === 's-R19'));

    const legacy = wb.verifySeal('s-legacy');
    check('旧样例 s-legacy 保留原 R/legacy/shipped 且不可变',
      legacy.valid && legacy.carton === 'legacy' && legacy.inventoryKind === 'shipped' && legacy.immutable);
    eq('封签号重复录入被去重', (await wb.recordSeal({ piece: 'A', bin: 'r1', code: 's-R19' })).duplicate, true);
    eq('settlement 台账只有一条', wb.history({ type: 'settlement' }).length, 1);

    // Old-line replay across a device reboot must not create a second path.
    const reboot = await panelReboot(simA.url);
    eq('面板重启设备 200 且新 boot', reboot.status, 200);
    const replay = await panelReport(simA.url, 'seal-r', 'wb_old_seal_W');
    eq('重启后重放同一封签回证 201（新代次事件）', replay.status, 201);
    const syncReboot = await wb.sync({ deviceId: 'old' });
    eq('重放产生一条新代次观察但业务封签去重', syncReboot.results[0].ingested, 1);
    eq('重放后仍只有一条结算', wb.history({ type: 'settlement' }).length, 1);
    eq('重放后 A 结算仍是 s-R19', wb.board().pieces.find(p => p.id === 'A').settlement.credential, 's-R19');

    // U fallback condition may also be armed (the procedure does not preassign
    // receiving right), but with no U placement it must not create a path.
    const routeU = await wb.issueRoute({ piece: 'A', lane: 'U', bin: 'u1' });
    await panelReport(simB.url, 'shared', routeU.route.commandId);
    await wb.sync({ deviceId: 'fallback' });
    check('U 兜底凭条可与 R 已交货并存为证据', wb.view.routes.get(routeU.route.id).status === 'ticketed');
    const yReq = await wb.requestBox({ order: 'Y', bin: 'u1' });
    eq('u1 被 U 兜底预留，Y 请求等待', yReq.carton.status, 'requested');
    check('R 已签走后回收 R 路线被拒绝（箱一旦签走不能撤回旧路线）',
      await wb.recallRoute({ piece: 'A', lane: 'R', bin: 'r1' }).then(() => false, e => e.code === 'ROUTE_LOCKED_SEALED'));
    check('没有竞争终态冲突', wb.board().conflicts.filter(c => c.status === 'open').length === 0);

    return { checks, dir };
  });
  return { checks, dir };
}

// -------------------------------------------------------------- correction

// Late export records (replayed R seal + reverse direction + local-ticket
// sync) challenge the preliminary U attribution; the operator issues an
// explicit correction while every real transport record survives.
export async function runBranchCorrection(rootDir) {
  const { checks, check, eq } = makeChecks('纠正-补来记录改归属');
  const dir = await mkdtemp(join(rootDir, 'c-'));
  await withSims(async sims => {
    const simA = await startSim(STATION_A, join(dir, 'a.json')); sims.push(simA);
    const simB = await startSim(STATION_B, join(dir, 'b.json')); sims.push(simB);
    const wb = await Workbench.open({ statePath: join(dir, 'ledger.json'), devices: deviceSpecs(simA, simB) });
    await wb.sync();

    await panelReport(simA.url, 'bounce');
    await wb.sync({ deviceId: 'old' });
    await wb.planSwitch({ piece: 'A', from: 'R', to: 'U', minute: 4 });
    const routeR = await wb.issueRoute({ piece: 'A', lane: 'R', bin: 'r1' });
    await panelReport(simA.url, 'shared', routeR.route.commandId);
    await wb.sync({ deviceId: 'old' });

    // Outage of A; U path completes first (preliminary attribution).
    await simA.stop();
    await wb.sync();
    const routeU = await wb.issueRoute({ piece: 'A', lane: 'U', bin: 'u1' });
    await panelReport(simB.url, 'shared', routeU.route.commandId);
    await panelReport(simB.url, 'near');
    await wb.sync({ deviceId: 'fallback' });
    const recv = await wb.issueReceive({ piece: 'A' });
    await panelReport(simB.url, 'u-put', recv.command.id);
    await wb.sync({ deviceId: 'fallback' });
    await wb.sealQuarantine({ piece: 'A' });
    const claimCmd = await wb.issueClaim({ piece: 'A' });
    await panelReport(simB.url, 'u-claim', claimCmd.command.id);
    await wb.sync({ deviceId: 'fallback' });
    eq('纠正前初步归属为 U/u20', wb.board().pieces.find(p => p.id === 'A').settlement.credential, 'u20');

    // Reconnect A with same state file at a new port and re-register.
    const simA2 = await startSim(STATION_A, join(dir, 'a.json')); sims.push(simA2);
    await wb.registerDevice({ id: 'old', url: simA2.url, lanes: ['R'] });
    const recon = await wb.sync();
    check('重连对账成功且旧事件不重复', recon.results.find(r => r.deviceId === 'old').ok
      && recon.results.find(r => r.deviceId === 'old').ingested === 0);

    // Supplementary records that overturn the preliminary attribution.
    const sealCmd = await wb.issueSeal({ piece: 'A' });
    eq('重连后封签命令仍用确定性号 wb_old_seal_W', sealCmd.command.id, 'wb_old_seal_W');
    const sealReport = await panelReport(simA2.url, 'seal-r', sealCmd.command.id);
    eq('旧线重放封签报告 201', sealReport.status, 201);
    await panelReport(simA2.url, 'late-direction');
    await wb.ingestExternal({ kind: 'entry', minute: 16, payload: { piece: 'A', gate: 'gate-1' } });
    await wb.ingestExternal({ kind: 'sealSynced', ref: 'local-ticket', minute: 17, payload: { piece: 'A' }, piece: 'A' });
    await wb.sync({ deviceId: 'old' });

    const boardBefore = wb.board();
    const conflict = boardBefore.conflicts.find(c => c.id === 'cf-A-s-R19');
    check('补来 R 封签与 U 认领形成待裁决竞争冲突', conflict && conflict.status === 'open' && conflict.type === 'competing-terminal',
      JSON.stringify(boardBefore.conflicts.map(c => ({ id: c.id, status: c.status }))));
    eq('冲突期间不静默改写 U 结算', wb.board().pieces.find(p => p.id === 'A').settlement.credential, 'u20');

    // All real transport records are still present.
    check('真实搬运记录全部保留（u12/u20/q-U-1/s-R19/两条路线/8 条设备事件）',
      wb.view.receipts.has('u12') && wb.view.claims.has('u20')
      && wb.view.seals.has('q-U-1') && wb.view.seals.has('s-R19')
      && wb.view.routes.get(routeR.route.id).status === 'ticketed'
      && wb.view.observations.size === 8,
      `obs=${wb.view.observations.size}`);
    const bookCodes = wb.consumerBook().entries.map(e => e.sealCode);
    check('封签簿同时留痕旧线封签与待核认领（证据不删）',
      bookCodes.includes('s-legacy') && bookCodes.includes('s-R19') && bookCodes.includes('q-U-1'),
      JSON.stringify(bookCodes));

    // Operator correction: reverse direction + local-ticket replay show the R
    // seal is the offline ticket replay; U has the actual in-bin + claim.
    const correction = await wb.correctAttribution({
      piece: 'A', lane: 'U', bin: 'u1', terminal: 'desk-claim', credential: 'u20',
      reason: '补来 exitDirection=reverse 与迟到 entry 印证木块弹回入口；s-R19 系旧线离线凭条(local-ticket)重放；u1 有 inBin u12 实占与接收台 u20 认领',
      by: '值班员-林',
      evidence: ['late-direction@23', 'entry@16', 'sealSynced local-ticket@17', 'inBin u12', 'claimed u20'],
    });
    eq('纠正记录编号', correction.correction.id, 'corr-A-1');
    const boardAfter = wb.board();
    eq('纠正后权威归属维持 U/u1/u20',
      [boardAfter.pieces.find(p => p.id === 'A').settlement.path, boardAfter.pieces.find(p => p.id === 'A').settlement.credential],
      ['U', 'u20']);
    check('R 路线被标记 superseded 但记录保留', wb.view.routes.get(routeR.route.id).status === 'superseded');
    check('U 路线成为 authoritative', wb.view.routes.get(routeU.route.id).status === 'authoritative');
    check('竞争冲突随纠正关闭', wb.board().conflicts.every(c => c.status === 'resolved'));
    check('纠正历史可查且台账条目只增不改', wb.view.corrections.length === 1 && wb.history({ type: 'correction' }).length === 1);
    // The superseded R replay sealed box is routed to exception handling and
    // r1 is explicitly cleared; the preserved seal/carton records stay.
    const releaseR = await wb.releaseBin({ bin: 'r1', reason: '纠正为 U 实收；旧线重放封签箱转异常处理', by: '值班员-林' });
    check('纠正后 u1 已随认领腾空、r1 经异常清格后均可分配',
      binOf(wb.board(), 'u1').available === true && releaseR.binInfo.available === true,
      `u1=${JSON.stringify(binOf(wb.board(), 'u1').blockers)} r1=${JSON.stringify(releaseR.binInfo.blockers)}`);
    check('清格不删除真实封签/箱记录', wb.view.seals.has('s-R19') && wb.view.cartons.has('carton-W-r1'));
    check('纠正后没有开放冲突', wb.board().counts.openConflicts === 0);

    return { checks, dir };
  });
  return { checks, dir };
}

// ------------------------------------------------------------------- shift

// Shift change: S1 ends with a previously issued but unconfirmed R route for
// B/r2; S2 confirms it from the device and the OTHER exit (R) keeps sealing
// certified goods (s-R21 for order X) in the new shift, while the U/A flow was
// completed in S1.
export async function runBranchShift(rootDir) {
  const { checks, check, eq } = makeChecks('班次交接-跨班路线与另一出口封箱');
  const dir = await mkdtemp(join(rootDir, 's-'));
  await withSims(async sims => {
    const baseA = JSON.parse(await readFile(STATION_A, 'utf8'));
    const configA = join(dir, 'station-a-shift.json');
    await writeFile(configA, JSON.stringify({
      ...baseA,
      reports: {
        ...baseA.reports,
        'route-b': {
          minute: 21, kind: 'routeInstalled',
          payload: { piece: 'B', bin: 'r2', route: 'R-B' },
          verb: 'arm-original', subject: 'B',
        },
        'seal-b': {
          minute: 22, kind: 'sealed',
          payload: { piece: 'B', bin: 'r2', code: 's-R21' },
          verb: 'seal', subject: 'X',
        },
      },
    }));
    const simA = await startSim(configA, join(dir, 'a-shift.json')); sims.push(simA);
    const simB = await startSim(STATION_B, join(dir, 'b-shift.json')); sims.push(simB);
    const wb = await Workbench.open({ statePath: join(dir, 'ledger-shift.json'), devices: deviceSpecs(simA, simB) });
    await wb.sync();

    // S1: A completes through U (fallback + claim).
    const routeU = await wb.issueRoute({ piece: 'A', lane: 'U', bin: 'u1' });
    await panelReport(simB.url, 'shared', routeU.route.commandId);
    await wb.sync({ deviceId: 'fallback' });
    const recv = await wb.issueReceive({ piece: 'A' });
    await panelReport(simB.url, 'u-put', recv.command.id);
    await wb.sync({ deviceId: 'fallback' });
    await wb.sealQuarantine({ piece: 'A' });
    const claimCmd = await wb.issueClaim({ piece: 'A' });
    await panelReport(simB.url, 'u-claim', claimCmd.command.id);
    await wb.sync({ deviceId: 'fallback' });

    // S1: B's R/r2 route is issued but its installation receipt has not come.
    const routeB = await wb.issueRoute({ piece: 'B', lane: 'R', bin: 'r2' });
    eq('B 跨班路线命令已下发', routeB.route.commandId, 'wb_old_arm-original_B');
    eq('B 路线当时仅 commanded（尚未确认）', routeB.route.status, 'commanded');

    const handoff1 = await wb.closeShift();
    eq('交班班次为 S1', handoff1.shiftId, 'S1');
    check('交接清单接收先前下发尚未确认的 B/r2 路线',
      handoff1.pendingRoutes.some(r => r.piece === 'B' && r.bin === 'r2' && r.commandId === routeB.route.commandId),
      JSON.stringify(handoff1.pendingRoutes));
    check('S1 待核箱已清空（A 已认领）', handoff1.awaitingInspection.length === 0);
    check('r2 被未确认路线预留不在空格清单；r1/u1/v1 为空',
      handoff1.freeBins.some(b => b.bin === 'r1') && handoff1.freeBins.some(b => b.bin === 'u1')
      && handoff1.freeBins.some(b => b.bin === 'v1') && !handoff1.freeBins.some(b => b.bin === 'r2'),
      JSON.stringify(handoff1.freeBins));

    await wb.openShift('S2');
    await wb.sync();
    eq('新班次当前为 S2', wb.view.shiftId, 'S2');

    // S2: the device had already accepted the old route; the panel receipt now
    // arrives and reconciliation confirms it without a second route.
    const routeBReport = await panelReport(simA.url, 'route-b', routeB.route.commandId);
    eq('route-b 回证 201', routeBReport.status, 201);
    await wb.sync({ deviceId: 'old' });
    eq('跨班 B 路线在 S2 对上设备凭条', wb.view.routes.get(routeB.route.id).status, 'ticketed');
    const resync = await wb.sync({ deviceId: 'old' });
    eq('再次同步无重复事件', resync.results[0].ingested, 0);

    // Physical occupancy then sealing on the R exit in the new shift.
    await wb.recordInBin({ piece: 'B', bin: 'r2', proof: 'physical-r2', minute: 23, source: 'old-line-physical' });
    const sealB = await wb.issueSeal({ piece: 'B' });
    eq('B 封签命令对象是订单 X', sealB.command.id, 'wb_old_seal_X');
    const sealBReport = await panelReport(simA.url, 'seal-b', sealB.command.id);
    eq('seal-b 回证 201', sealBReport.status, 201);
    await wb.sync({ deviceId: 'old' });

    const verifyB = wb.verifySeal('s-R21');
    check('S2 中另一出口 R 继续封有证商品 s-R21 并通过封签簿校对',
      verifyB.valid && verifyB.lane === 'R' && verifyB.carton === 'carton-X-r2' && verifyB.inventoryKind === 'shipped',
      JSON.stringify(verifyB));
    eq('B 在 S2 唯一结算为 s-R21', wb.board().pieces.find(p => p.id === 'B').settlement.credential, 's-R21');
    check('carton-X-r2 可直接交货', wb.board().deliverableCartons.some(c => c.carton === 'carton-X-r2' && c.sealCode === 's-R21'));
    eq('B 的 settlement 条目只有一条', wb.history({ type: 'settlement' }).filter(e => e.piece === 'B').length, 1);

    const handoff2 = await wb.closeShift();
    check('S2 交班时跨班路线已确认、无遗留 pending', handoff2.pendingRoutes.length === 0);
    check('S2 交货清单含 s-R21', handoff2.deliverableCartons.some(c => c.sealCode === 's-R21'));
    check('两班台账条目连续保留', wb.history().length >= handoff1.counts.entries + 10);

    return { checks, dir };
  });
  return { checks, dir };
}

export async function runAcceptance({ rootDir = null, modes = ['u', 'r', 'correction', 'shift'] } = {}) {
  const root = rootDir ?? await mkdtemp(join(tmpdir(), 'chute-accept-'));
  const allChecks = [];
  const runners = {
    u: runBranchU,
    r: runBranchR,
    correction: runBranchCorrection,
    shift: runBranchShift,
  };
  const reports = {};
  for (const mode of modes) {
    const runner = runners[mode];
    if (!runner) throw new Error('未知演练模式: ' + mode);
    const { checks } = await runner(root);
    allChecks.push(...checks);
    reports[mode] = checks;
  }
  return { rootDir: root, checks: allChecks, reports, passed: allChecks.filter(c => c.ok).length, failed: allChecks.filter(c => !c.ok).length };
}
