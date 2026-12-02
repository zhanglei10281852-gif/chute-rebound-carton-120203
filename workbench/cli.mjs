#!/usr/bin/env node
// Operator command line for the chute workbench.
//
// All mutating/query commands print a JSON document on stdout (use
// `status --table` for the human duty board). Global options:
//   --state <path>      ledger file (default .workbench/ledger.json under cwd)
//   --device <id=url>   register a device (repeatable)
//   --bind-lane <id=lane> bind a registered device to a lane (repeatable,
//                       e.g. --bind-lane old=R --bind-lane fallback=U)
//   --case <path>       case.json (defaults to bundled inputs/case.json)
//   --consumer <path>   consumer.json (defaults to bundled inputs/consumer.json)

import { resolve } from 'node:path';
import { Workbench, WorkbenchError, DEFAULT_CASE, DEFAULT_CONSUMER } from './workbench.mjs';
import { startServer } from './server.mjs';
import { runAcceptance } from './scenario.mjs';

const HELP = `分拣滑道工作台 (chute workbench)

用法: node workbench/cli.mjs <命令> [参数] [全局选项]

设备与台账:
  init                      初始化台账并登记设备（幂等）
  sync [--device-id <id>]  拉取两台设备的 /device /events /commands 并对账
  devices                   查看已登记设备与链路状态
  status [--table]          值班看板：格口/箱/木块/可交货/待查验/冲突
  history [--type <type>] [--limit <n>]
  snapshot                  完整台账快照 (JSON)

全局设备登记（可重复；业务命令里的 --lane R 是另一回事）:
  --device <id=url>         登记一台现场模拟器，如 --device old=http://127.0.0.1:47101
  --bind-lane <id=lane>     把设备绑定到航道，如 --bind-lane old=R --bind-lane fallback=U
  --state <path>            台账文件（默认 .workbench/ledger.json）
  --case <path>             case.json（默认内置 inputs/case.json）
  --consumer <path>         consumer.json（默认内置 inputs/consumer.json）

路线:
  plan --piece A --from R --to U [--minute 4]
  route issue --piece A [--lane R] [--bin r1] [--role primary|fallback] [--device-id old]
  route recall (--route <id> | --piece A [--lane R] [--bin r1]) [--reason ...]
  routes [--piece A]

箱与实占:
  box request --order X --bin r1 [--minute 7]
  box allocate (--carton <id> | --order X --bin r1)
  inbin --piece A --bin u1 --proof u12 [--minute 12] [--source ...]

封签与认领:
  seal issue --piece A          向 R 设备下发 seal（对象为该块订单）
  seal record --piece A --bin r1 --code s-R19 [--minute 19]
  quarantine-seal --piece A [--code q-U-1]
  receive --piece A             向 U 设备下发 receive（配合面板 u-put）
  claim issue --piece A         向 U 设备下发 claim
  claim record --piece A --proof u20 --from u1 [--minute 20]
  book [--code s-R19]           查看/校对接收仓封签簿
  trace --credential s-R19      凭封签/实收/认领号追溯木块与后续认领（也可用 --code/--proof）

纠正与班次:
  correct --piece A --lane U --bin u1 --credential u20 --reason "..." [--terminal desk-claim]
  resolve-conflict --id <cf-id> [--resolution ...]
  conflicts
  external --kind sealSynced --ref local-ticket --piece A [--minute 17] [--payload '<json>']
  shift open --id S2
  shift close                   生成并封存交班清单
  handoff                       查看当前班次交班清单

服务与演练:
  serve [--port 8787] [--host 127.0.0.1]   启动 HTTP 工作台与看板
  drill [--mode all|u|r|correction|shift]  自启模拟器跑完整验收剧本

示例:
  node workbench/cli.mjs init --state /tmp/wb/ledger.json \\
    --device old=http://127.0.0.1:47101 --bind-lane old=R \\
    --device fallback=http://127.0.0.1:47102 --bind-lane fallback=U
  node workbench/cli.mjs sync --device-id old --state /tmp/wb/ledger.json
  node workbench/cli.mjs status --table --state /tmp/wb/ledger.json
`;

function parseArgs(argv) {
  const opts = { _: [], flags: {}, repeat: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--') { opts._.push(...argv.slice(i + 1)); break; }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const key = eq === -1 ? token.slice(2) : token.slice(2, eq);
      const inline = eq === -1 ? null : token.slice(eq + 1);
      const next = argv[i + 1];
      if (inline !== null) {
        opts.flags[key] = inline;
      } else if (next !== undefined && !next.startsWith('--')) {
        i += 1;
        if (key === 'device' || key === 'bind-lane') {
          (opts.repeat[key] ??= []).push(next);
        } else {
          opts.flags[key] = next;
        }
      } else {
        opts.flags[key] = true;
      }
    } else {
      opts._.push(token);
    }
  }
  return opts;
}

function jsonOut(value) {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

function fail(error) {
  if (error instanceof WorkbenchError) {
    process.stderr.write(JSON.stringify({ error: { code: error.code, message: error.message, details: error.details } }, null, 2) + '\n');
    process.exitCode = 1;
    return;
  }
  process.stderr.write((error?.stack ?? String(error)) + '\n');
  process.exitCode = 1;
}

function deviceSpecs(opts) {
  const lanesByDevice = {};
  for (const spec of opts.repeat['bind-lane'] ?? []) {
    const eq = spec.indexOf('=');
    if (eq === -1) throw new WorkbenchError('BAD_DEVICE_SPEC', `--bind-lane 需要 <设备id>=<航道>，收到 ${spec}`);
    const [id, lane] = [spec.slice(0, eq), spec.slice(eq + 1)];
    if (!id || !lane) throw new WorkbenchError('BAD_DEVICE_SPEC', `--bind-lane 规格无效: ${spec}`);
    (lanesByDevice[id] ??= []).push(lane);
  }
  return (opts.repeat.device ?? []).map(spec => {
    const eq = spec.indexOf('=');
    if (eq === -1) throw new WorkbenchError('BAD_DEVICE_SPEC', `--device 需要 <id>=<url>，收到 ${spec}`);
    const id = spec.slice(0, eq);
    const url = spec.slice(eq + 1);
    if (!id || !/^https?:\/\//.test(url)) throw new WorkbenchError('BAD_DEVICE_SPEC', `--device 规格无效: ${spec}`);
    return { id, url, lanes: lanesByDevice[id] ?? [] };
  });
}

async function openWb(opts) {
  const statePath = resolve(opts.flags.state ?? process.env.CHUTE_STATE ?? '.workbench/ledger.json');
  const casePath = resolve(opts.flags.case ?? DEFAULT_CASE);
  const consumerPath = resolve(opts.flags.consumer ?? DEFAULT_CONSUMER);
  return Workbench.open({ statePath, casePath, consumerPath, devices: deviceSpecs(opts) });
}

function renderTable(board) {
  const lines = [];
  lines.push(`班次 ${board.shiftId} ｜ 生成 ${board.generatedAt}`);
  lines.push('\n[设备链路]');
  for (const d of board.devices) {
    lines.push(`  ${d.id.padEnd(10)} ${(d.link?.status ?? 'unknown').padEnd(4)} boot=${d.boot ?? '-'} tail=${d.tail ?? 0} ${d.source ?? '-'} ${d.url}`
      + (d.link?.error ? `  ← ${d.link.error}` : ''));
  }
  lines.push('\n[格口] (可用=本班可拨下一箱)');
  for (const b of board.bins) {
    const mark = b.available ? '空闲 ' : '占用 ';
    const who = b.assignment ? `箱 ${b.assignment.cartonId}${b.assignment.order ? ' 订单' + b.assignment.order : ''}`
      : b.reservation ? `路线 ${b.reservation.piece}→${b.reservation.bin}(${b.reservation.status})`
      : b.latestReceipt ? `实收 ${b.latestReceipt.proof}/${b.latestReceipt.piece}` : '';
    lines.push(`  ${mark} ${b.lane}:${b.bin.padEnd(3)} ${b.state.padEnd(8)} ${who}`);
  }
  lines.push('\n[木块]');
  for (const p of board.pieces) {
    const settle = p.settlement ? ` 结算=${p.settlement.credential}@${p.settlement.path}:${p.settlement.bin}` : '';
    const corr = p.corrections?.length ? ` 纠正×${p.corrections.length}` : '';
    const conflict = p.openConflicts?.length ? ` 冲突×${p.openConflicts.length}` : '';
    lines.push(`  ${p.id.padEnd(2)} 订单${(p.order ?? '-').padEnd(3)} ${p.label}${settle}${corr}${conflict}`);
  }
  lines.push('\n[箱单]');
  for (const c of board.cartons) {
    const seal = c.sealCode ? ` 封签=${c.sealCode}${c.sealVerification?.valid ? '✓簿' : '?'}` : '';
    const deliver = c.deliverable ? ' 【可直接交货】' : '';
    lines.push(`  ${c.id.padEnd(18)} ${c.lane}:${c.bin ?? '-'} ${c.status}${seal}${deliver}`);
  }
  if (board.deliverableCartons.length) {
    lines.push('\n[可直接交货] ' + board.deliverableCartons.map(c => `${c.sealCode}(${c.carton})`).join(', '));
  }
  if (board.awaitingInspection.length) {
    lines.push('\n[到接收台待单独查验] ' + board.awaitingInspection.map(c => `${c.piece ?? c.pieceId}@${c.bin}(${c.status})`).join(', '));
  }
  if (board.conflicts.some(c => c.status === 'open')) {
    lines.push('\n[待裁决冲突]');
    for (const c of board.conflicts.filter(c => c.status === 'open')) lines.push(`  ${c.id}: ${c.detail}`);
  }
  lines.push(`\n计数: 事件${board.counts.observations} 命令${board.counts.commands} 路线${board.counts.routes} 箱${board.counts.cartons} 封签${board.counts.seals} 认领${board.counts.claims} 开放冲突${board.counts.openConflicts}`);
  return lines.join('\n');
}

async function main(argv) {
  const opts = parseArgs(argv);
  const [command, sub] = opts._;
  if (!command || command === 'help' || opts.flags.help) {
    process.stdout.write(HELP);
    return;
  }

  if (command === 'drill') {
    const mode = String(opts.flags.mode ?? 'all');
    const modes = mode === 'all' ? ['u', 'r', 'correction', 'shift'] : [mode];
    const report = await runAcceptance({ modes });
    for (const c of report.checks) {
      process.stdout.write(`${c.ok ? 'PASS' : 'FAIL'} [${c.mode}] ${c.name}${c.detail ? ' — ' + c.detail : ''}\n`);
    }
    process.stdout.write(`\n通过 ${report.passed}/${report.checks.length}；台账与模拟器目录: ${report.rootDir}\n`);
    if (report.failed) process.exitCode = 1;
    return;
  }

  if (command === 'serve') {
    const wb = await openWb(opts);
    const port = Number(opts.flags.port ?? 8787);
    const host = String(opts.flags.host ?? '127.0.0.1');
    const server = await startServer(wb, { port, host });
    process.stdout.write(JSON.stringify({ url: server.url, state: resolve(opts.flags.state ?? '.workbench/ledger.json') }) + '\n');
    const shutdown = async () => { await server.close(); process.exit(0); };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  const wb = await openWb(opts);
  const f = opts.flags;
  const asTable = f.table === true || f.format === 'table';
  const out = value => (asTable && value?.board ? process.stdout.write(renderTable(value.board) + '\n') : jsonOut(value));

  switch (command) {
    case 'init':
      jsonOut({ ok: true, state: wb.ledger.path, devices: [...wb.view.devices.values()].map(d => ({ id: d.id, url: d.url, lanes: d.lanes })), entries: wb.ledger.data.entries.length });
      break;
    case 'sync':
      jsonOut(await wb.sync({ deviceId: f['device-id'] ?? f.deviceId ?? null }));
      break;
    case 'devices':
      jsonOut([...wb.view.devices.values()].map(d => ({ id: d.id, url: d.url, source: d.source, role: d.role, wire: d.wire, lanes: d.lanes, boot: d.boot, tail: d.tail, link: d.link, commands: d.commands })));
      break;
    case 'status':
      out({ board: wb.board() });
      break;
    case 'snapshot':
      jsonOut(wb.snapshot());
      break;
    case 'history':
      jsonOut(wb.history({ type: f.type ?? null, limit: Number(f.limit ?? 200) }));
      break;
    case 'plan':
      jsonOut(await wb.planSwitch({ piece: f.piece, from: f.from ?? null, to: f.to ?? null, minute: f.minute ? Number(f.minute) : null }));
      break;
    case 'route': {
      if (sub === 'issue') {
        jsonOut(await wb.issueRoute({
          piece: f.piece, lane: f.lane ?? null, bin: f.bin ?? null,
          role: f.role ?? null, deviceId: f['device-id'] ?? f.deviceId ?? null, minute: f.minute ? Number(f.minute) : null,
        }));
      } else if (sub === 'recall') {
        jsonOut(await wb.recallRoute({ routeId: f.route ?? null, piece: f.piece ?? null, lane: f.lane ?? null, bin: f.bin ?? null, reason: f.reason ?? '操作员回收路线' }));
      } else if (!sub || sub === 'list') {
        const routes = [...wb.view.routes.values()].filter(r => !f.piece || r.piece === f.piece);
        jsonOut(routes);
      } else throw new WorkbenchError('BAD_COMMAND', `未知 route 子命令 ${sub}`);
      break;
    }
    case 'routes':
      jsonOut([...wb.view.routes.values()].filter(r => !f.piece || r.piece === f.piece));
      break;
    case 'box': {
      if (sub === 'request') {
        jsonOut(await wb.requestBox({ order: f.order, bin: f.bin, minute: f.minute ? Number(f.minute) : null }));
      } else if (sub === 'allocate') {
        jsonOut(await wb.allocateBox({ cartonId: f.carton ?? null, order: f.order ?? null, bin: f.bin ?? null }));
      } else if (sub === 'release') {
        jsonOut(await wb.releaseBin({ bin: f.bin, reason: f.reason ?? '格口清空', by: f.by ?? '值班员' }));
      } else throw new WorkbenchError('BAD_COMMAND', `未知 box 子命令 ${sub}`);
      break;
    }
    case 'bin': {
      if (sub === 'release') jsonOut(await wb.releaseBin({ bin: f.bin, reason: f.reason ?? '格口清空', by: f.by ?? '值班员' }));
      else throw new WorkbenchError('BAD_COMMAND', `未知 bin 子命令 ${sub}；用法 bin release --bin <格口>`);
      break;
    }
    case 'inbin':
      jsonOut(await wb.recordInBin({ piece: f.piece, bin: f.bin, proof: f.proof, minute: f.minute ? Number(f.minute) : null, source: f.source ?? 'cli-operator' }));
      break;
    case 'seal': {
      if (sub === 'issue') jsonOut(await wb.issueSeal({ piece: f.piece }));
      else if (sub === 'record') jsonOut(await wb.recordSeal({ piece: f.piece, bin: f.bin, code: f.code, minute: f.minute ? Number(f.minute) : null, source: f.source ?? 'cli-record' }));
      else throw new WorkbenchError('BAD_COMMAND', `未知 seal 子命令 ${sub}`);
      break;
    }
    case 'quarantine-seal':
      jsonOut(await wb.sealQuarantine({ piece: f.piece, code: f.code ?? null, minute: f.minute ? Number(f.minute) : null }));
      break;
    case 'receive':
      jsonOut(await wb.issueReceive({ piece: f.piece }));
      break;
    case 'claim': {
      if (sub === 'issue') jsonOut(await wb.issueClaim({ piece: f.piece }));
      else if (sub === 'record') jsonOut(await wb.recordClaim({ piece: f.piece, proof: f.proof, from: f.from ?? f.bin ?? null, minute: f.minute ? Number(f.minute) : null, claimer: f.claimer ?? '接收台' }));
      else throw new WorkbenchError('BAD_COMMAND', `未知 claim 子命令 ${sub}`);
      break;
    }
    case 'book':
      if (f.code) jsonOut(wb.verifySeal(f.code));
      else jsonOut(wb.consumerBook().toJSON());
      break;
    case 'trace':
      jsonOut(wb.traceCredential(f.credential ?? f.code ?? f.proof ?? null));
      break;
    case 'conflicts':
      jsonOut([...wb.view.conflicts.values()]);
      break;
    case 'resolve-conflict':
      jsonOut(await wb.resolveConflict({ conflictId: f.id, resolution: f.resolution ?? '操作员核对后处理' }));
      break;
    case 'correct':
      jsonOut(await wb.correctAttribution({
        piece: f.piece, lane: f.lane, bin: f.bin,
        terminal: f.terminal ?? null, credential: f.credential ?? null,
        reason: f.reason, by: f.by ?? '值班员',
        evidence: f.evidence ? String(f.evidence).split(';').map(s => s.trim()).filter(Boolean) : [],
      }));
      break;
    case 'external': {
      let payload = {};
      if (f.payload) payload = JSON.parse(String(f.payload));
      jsonOut(await wb.ingestExternal({ kind: f.kind, ref: f.ref ?? null, minute: f.minute ? Number(f.minute) : null, payload, piece: f.piece ?? payload.piece ?? null }));
      break;
    }
    case 'shift': {
      if (sub === 'open') jsonOut(await wb.openShift(f.id));
      else if (sub === 'close') jsonOut(await wb.closeShift());
      else throw new WorkbenchError('BAD_COMMAND', `未知 shift 子命令 ${sub}`);
      break;
    }
    case 'handoff':
      jsonOut(wb.buildHandoff());
      break;
    default:
      throw new WorkbenchError('UNKNOWN_COMMAND', `未知命令 ${command}；运行 --help 查看用法`);
  }
}

main(process.argv.slice(2)).catch(fail);
