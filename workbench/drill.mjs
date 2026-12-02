#!/usr/bin/env node
// Runs the full scripted acceptance drill against real field simulators.
// Usage: node workbench/drill.mjs [all|u|r|correction|shift]

import { runAcceptance } from './scenario.mjs';

const mode = process.argv[2] ?? 'all';
const modes = mode === 'all' ? ['u', 'r', 'correction', 'shift'] : [mode];
if (!['all', 'u', 'r', 'correction', 'shift'].includes(mode)) {
  console.error('用法: node workbench/drill.mjs [all|u|r|correction|shift]');
  process.exit(2);
}

const report = await runAcceptance({ modes });
for (const check of report.checks) {
  process.stdout.write(`${check.ok ? 'PASS' : 'FAIL'} [${check.mode}] ${check.name}${check.detail ? ' — ' + check.detail : ''}\n`);
}
process.stdout.write(`\n通过 ${report.passed}/${report.checks.length}\n演练工作目录（含两台设备状态与台账）: ${report.rootDir}\n`);
if (report.failed > 0) process.exit(1);
