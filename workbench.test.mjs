import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { Workbench, WorkbenchError } from './workbench/workbench.mjs';
import { Ledger } from './workbench/ledger.mjs';
import { isValidSealCode, ConsumerBook } from './workbench/sealbook.mjs';
import { startServer } from './workbench/server.mjs';
import { startSim, panelReport, panelReboot, STATION_A } from './workbench/scenario.mjs';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const CLI = join(ROOT, 'workbench', 'cli.mjs');

async function tempDir(t, prefix = 'chute-unit-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function runCli(args, { cwd = ROOT } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8' });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('exit', code => resolve({ code, stdout, stderr }));
  });
}

test('两种出口封签格式不同且各自校验', () => {
  assert.ok(isValidSealCode('R', 's-R19'));
  assert.ok(!isValidSealCode('R', 'q-U-1'));
  assert.ok(isValidSealCode('U', 'q-U-1'));
  assert.ok(!isValidSealCode('U', 's-R19'));
  assert.ok(isValidSealCode('V', 's-V1'));
  const book = new ConsumerBook({ prior: { sealCode: 's-legacy', lane: 'R', carton: 'legacy', inventoryKind: 'shipped' } });
  assert.equal(book.verify('s-legacy').immutable, true);
  assert.throws(() => book.append({ sealCode: 's-legacy', lane: 'R', carton: 'x', inventoryKind: 'shipped' }), /不得复用/);
});

test('台账条目持久化并可重放重建', async t => {
  const dir = await tempDir(t);
  const path = join(dir, 'ledger.json');
  const ledger = await Ledger.create(path);
  ledger.commit('note', { text: '第一条' });
  await ledger.save();
  const reopened = await Ledger.open(path);
  assert.equal(reopened.data.entries.length, 1);
  assert.equal(reopened.view.notes[0].text, '第一条');
});

test('纠正可从 U 归属翻到 R 封签，且历史搬运记录全保留', async t => {
  const dir = await tempDir(t);
  const state = join(dir, 'ledger.json');
  const wb = await Workbench.open({ statePath: state });

  await wb.recordInBin({ piece: 'A', bin: 'u1', proof: 'u12', minute: 12 });
  await wb.sealQuarantine({ piece: 'A' });
  await wb.recordClaim({ piece: 'A', proof: 'u20', from: 'u1', minute: 20 });
  await wb.recordInBin({ piece: 'A', bin: 'r1', proof: 'physical-r1', minute: 18 });
  await wb.recordSeal({ piece: 'A', bin: 'r1', code: 's-R19', minute: 19 });

  let piece = wb.board().pieces.find(p => p.id === 'A');
  assert.equal(piece.settlement.credential, 'u20', '冲突期间不得静默改写');
  assert.ok(wb.board().conflicts.some(c => c.id === 'cf-A-s-R19' && c.status === 'open'));

  await assert.rejects(
    wb.correctAttribution({ piece: 'A', lane: 'R', bin: 'r1', credential: 's-R19' }),
    /理由/);

  await wb.correctAttribution({
    piece: 'A', lane: 'R', bin: 'r1', terminal: 'seal-delivered', credential: 's-R19',
    reason: '补来封签与方向记录经复核确认旧线为真', by: '值班员-周',
  });
  piece = wb.board().pieces.find(p => p.id === 'A');
  assert.equal(piece.settlement.path, 'R');
  assert.equal(piece.settlement.credential, 's-R19');
  assert.equal(piece.settlementHistory.length, 1);
  assert.equal(piece.settlementHistory[0].credential, 'u20');
  assert.ok(wb.view.seals.has('q-U-1') && wb.view.seals.has('s-R19'));
  assert.ok(wb.view.claims.has('u20'));
  assert.ok(wb.view.receipts.has('u12') && wb.view.receipts.has('physical-r1'));
  assert.ok(wb.board().conflicts.every(c => c.status === 'resolved'));

  const reloaded = await Workbench.open({ statePath: state });
  const reloadedPiece = reloaded.board().pieces.find(p => p.id === 'A');
  assert.equal(reloadedPiece.settlement.credential, 's-R19');
  assert.equal(reloaded.view.corrections.length, 1);
  assert.ok(reloaded.consumerBook().get('q-U-1'));
  assert.ok(reloaded.consumerBook().get('s-R19'));
});

test('纠正可从 R 初步归属翻到 U 实领', async t => {
  const dir = await tempDir(t);
  const wb = await Workbench.open({ statePath: join(dir, 'l2.json') });
  await wb.recordInBin({ piece: 'A', bin: 'r1', proof: 'physical-r1' });
  await wb.recordSeal({ piece: 'A', bin: 'r1', code: 's-R19' });
  assert.equal(wb.board().pieces.find(p => p.id === 'A').settlement.credential, 's-R19');

  await wb.recordInBin({ piece: 'A', bin: 'u1', proof: 'u12' });
  await wb.sealQuarantine({ piece: 'A' });
  await wb.recordClaim({ piece: 'A', proof: 'u20', from: 'u1' });
  assert.equal(wb.board().pieces.find(p => p.id === 'A').settlement.credential, 's-R19');
  assert.ok(wb.view.conflicts.has('cf-A-u20'));

  await wb.correctAttribution({
    piece: 'A', lane: 'U', bin: 'u1', terminal: 'desk-claim', credential: 'u20',
    reason: 'inBin u12 实占与 u20 认领推翻仅有的路线凭条归属',
  });
  const piece = wb.board().pieces.find(p => p.id === 'A');
  assert.equal(piece.settlement.credential, 'u20');
  assert.deepEqual(piece.settlementHistory.map(s => s.credential), ['s-R19']);
  assert.equal(wb.view.routes.size, 0, '无设备路线时纠正不产生路线');
});

test('格口拨箱：预留等待、占用拒绝、回收后可拨、释放可复用', async t => {
  const dir = await tempDir(t);
  const wb = await Workbench.open({ statePath: join(dir, 'bins.json') });
  // Seed a commanded (not yet observed) primary route for A at r1.
  wb.ledger.commit('route-upsert', {
    route: {
      id: 'route-test-r1', bizKey: 'route:A:R:r1', piece: 'A', lane: 'R', bin: 'r1',
      role: 'primary', deviceId: null, verb: null, subject: 'A', commandId: null,
      status: 'commanded', origin: 'test', minute: null, shiftId: 'S1', createdAt: new Date().toISOString(),
    },
  });
  await wb.ledger.save();

  const req = await wb.requestBox({ order: 'X', bin: 'r1' });
  assert.equal(req.carton.status, 'requested', '路线预留中的格口不能直接分配');
  await assert.rejects(wb.allocateBox({ order: 'X', bin: 'r1' }), /尚不能/);

  await wb.recallRoute({ piece: 'A', lane: 'R', bin: 'r1', reason: '测试回收' });
  const alloc = await wb.allocateBox({ order: 'X', bin: 'r1' });
  assert.equal(alloc.carton.status, 'allocated');
  const again = await wb.allocateBox({ order: 'X', bin: 'r1' });
  assert.equal(again.idempotent, true);
  await wb.releaseBin({ bin: 'r1', reason: '箱取走' });
  assert.equal(wb.binInfo('r1').available, true);
  // A new box can take the released cell.
  const next = await wb.requestBox({ order: 'Z', bin: 'r1' });
  assert.equal(next.carton.status, 'allocated');
});

test('traceCredential 把封签/实收/认领凭据对上同一木块与后续认领', async t => {
  const dir = await tempDir(t, 'chute-trace-');
  const wb = await Workbench.open({ statePath: join(dir, 'trace.json') });
  await wb.recordInBin({ piece: 'A', bin: 'u1', proof: 'u12', minute: 12 });
  await wb.sealQuarantine({ piece: 'A' });
  await wb.recordClaim({ piece: 'A', proof: 'u20', from: 'u1', minute: 20 });

  const byClaim = wb.traceCredential('u20');
  assert.equal(byClaim.kind, 'claim');
  assert.equal(byClaim.piece, 'A');
  assert.equal(byClaim.subsequent.settlement.credential, 'u20');
  assert.ok(byClaim.subsequent.seals.some(s => s.code === 'q-U-1'));

  const bySeal = wb.traceCredential('q-U-1');
  assert.equal(bySeal.kind, 'seal');
  assert.equal(bySeal.piece, 'A');
  assert.ok(bySeal.subsequent.claims.some(c => c.proof === 'u20'));

  const byReceipt = wb.traceCredential('u12');
  assert.equal(byReceipt.kind, 'inbin-receipt');
  assert.equal(byReceipt.piece, 'A');

  const missing = wb.traceCredential('nope');
  assert.equal(missing.matched, false);
});

test('设备同步处理 boot 换代且事件幂等', async t => {
  const dir = await tempDir(t, 'chute-client-');
  const sim = await startSim(STATION_A, join(dir, 'a.json'));
  t.after(() => sim.stop());
  const wb = await Workbench.open({ statePath: join(dir, 'ledger.json'), devices: [{ id: 'old', url: sim.url, lanes: ['R'] }] });
  const r1 = await panelReport(sim.url, 'bounce');
  assert.equal(r1.status, 201);
  const sync1 = await wb.sync({ deviceId: 'old' });
  assert.equal(sync1.results[0].ok, true);
  assert.equal(sync1.results[0].ingested, 1);
  const sync2 = await wb.sync({ deviceId: 'old' });
  assert.equal(sync2.results[0].ingested, 0);

  const reboot = await panelReboot(sim.url);
  assert.equal(reboot.status, 200);
  const replay = await panelReport(sim.url, 'bounce');
  assert.equal(replay.status, 201);
  const sync3 = await wb.sync({ deviceId: 'old' });
  assert.equal(sync3.results[0].ok, true);
  assert.equal(sync3.results[0].ingested, 1, '新 boot 序号 1 的事件应作为新观察摄入');
  assert.equal(wb.view.observations.size, 2);
  assert.ok(wb.view.observations.has('original-gate:2:1'));
});

test('HTTP 工作台提供看板与健康检查并托管页面', async t => {
  const dir = await tempDir(t, 'chute-http-');
  const wb = await Workbench.open({ statePath: join(dir, 'ledger.json') });
  const server = await startServer(wb, { port: 0 });
  t.after(async () => { await server.server.close(); });
  const health = await (await fetch(server.url + '/api/health')).json();
  assert.equal(health.ok, true);
  const status = await (await fetch(server.url + '/api/status')).json();
  assert.equal(status.shiftId, 'S1');
  const page = await (await fetch(server.url + '/')).text();
  assert.match(page, /分拣滑道工作台/);
  const post = await fetch(server.url + '/api/plan', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ piece: 'A', from: 'R', to: 'U' }),
  });
  assert.equal(post.status, 200);
  assert.equal(wb.view.planSwitches.size, 1);
  const trace = await (await fetch(server.url + '/api/trace?credential=u20')).json();
  assert.equal(trace.matched, false);
  const reg = await fetch(server.url + '/api/devices', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'old', url: 'http://127.0.0.1:9', lanes: ['R'] }),
  });
  assert.equal(reg.status, 200);
  assert.ok(wb.view.devices.has('old'));
  const bad = await fetch(server.url + '/api/correct', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ piece: 'A', lane: 'U', bin: 'u1', reason: '' }),
  });
  assert.equal(bad.status, 400);
});

test('CLI 帮助与 status 可在任意 cwd 运行并输出 JSON', async t => {
  const dir = await tempDir(t, 'chute-cli-');
  const help = spawnSync(process.execPath, [CLI, '--help'], { cwd: tmpdir(), encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /route issue/);
  const state = join(dir, 'ledger.json');
  const status = await runCli(['status', '--state', state], { cwd: tmpdir() });
  assert.equal(status.code, 0, status.stderr);
  const parsed = JSON.parse(status.stdout);
  assert.equal(parsed.board.shiftId, 'S1');
  assert.ok(Array.isArray(parsed.board.bins));
  assert.ok(parsed.board.bins.map(b => b.bin).includes('r2'));
});

test('CLI 跨进程完成 下发路线→面板回证→同步→看板', async t => {
  const dir = await tempDir(t, 'chute-cli-e2e-');
  const sim = await startSim(STATION_A, join(dir, 'a.json'));
  t.after(() => sim.stop());
  const state = join(dir, 'ledger.json');
  const deviceArgs = ['--state', state, '--device', `old=${sim.url}`, '--bind-lane', 'old=R'];

  const sync0 = await runCli(['sync', ...deviceArgs]);
  assert.equal(sync0.code, 0, sync0.stderr);
  assert.equal(JSON.parse(sync0.stdout).results[0].ok, true);

  const issued = await runCli(['route', 'issue', '--piece', 'A', '--lane', 'R', '--bin', 'r1', ...deviceArgs]);
  assert.equal(issued.code, 0, issued.stderr);
  const issuedJson = JSON.parse(issued.stdout);
  const commandId = issuedJson.route.commandId;
  assert.equal(commandId, 'wb_old_arm-original_A');

  const report = await panelReport(sim.url, 'shared', commandId);
  assert.equal(report.status, 201);

  const synced = await runCli(['sync', '--device-id', 'old', ...deviceArgs]);
  assert.equal(synced.code, 0, synced.stderr);
  const syncJson = JSON.parse(synced.stdout);
  assert.equal(syncJson.results.length, 1);
  assert.equal(syncJson.results[0].deviceId, 'old');
  assert.equal(syncJson.results[0].ingested, 1);

  const boardCli = await runCli(['status', '--json', ...deviceArgs]);
  assert.equal(boardCli.code, 0, boardCli.stderr);
  const board = JSON.parse(boardCli.stdout).board;
  const pieceA = board.pieces.find(p => p.id === 'A');
  assert.equal(pieceA.routes[0].status, 'ticketed');
  const fullRoute = board.routes.find(r => r.id === pieceA.routes[0].id);
  assert.equal(fullRoute.ticket?.route, 'R-A');
  assert.equal(fullRoute.ticket?.key, 'shared');

  const table = await runCli(['status', '--table', ...deviceArgs]);
  assert.equal(table.code, 0, table.stderr);
  assert.match(table.stdout, /本班可拨下一箱/);
  assert.doesNotMatch(table.stdout, /Failed to parse URL/);
});

test('WorkbenchError 携带稳定错误码', () => {
  const error = new WorkbenchError('BIN_NOT_FREE', 'x');
  assert.equal(error.code, 'BIN_NOT_FREE');
});

// Re-exported helpers stay wired.
test('公共入口导出完整', async () => {
  const mod = await import('./workbench/index.mjs');
  for (const name of ['Workbench', 'Ledger', 'DeviceClient', 'ConsumerBook', 'startServer', 'runAcceptance']) {
    assert.equal(typeof mod[name], 'function', name);
  }
  assert.ok((await readFile(join(ROOT, 'workbench', 'dashboard.html'), 'utf8')).includes('分拣滑道工作台'));
});
