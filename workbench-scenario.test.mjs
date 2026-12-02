import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runAcceptance } from './workbench/scenario.mjs';

test('完整验收剧本：U兜底实领 / R旧线封签 / 纠正改归属 / 跨班交接 全部不变量成立', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chute-accept-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const report = await runAcceptance({ rootDir: root });
  const failures = report.checks.filter(c => !c.ok);
  for (const c of failures) {
    assert.fail(`[${c.mode}] ${c.name}${c.detail ? ' — ' + c.detail : ''}`);
  }
  assert.equal(report.failed, 0);
  assert.ok(report.passed >= 100, `验收检查数应过百，实际 ${report.passed}`);

  // Each narrative branch must have run its signature assertions.
  const modes = new Set(report.checks.map(c => c.mode));
  for (const expected of ['U-兜底实占认领', 'R-旧线封签交货', '纠正-补来记录改归属', '班次交接-跨班路线与另一出口封箱']) {
    assert.ok(modes.has(expected), `缺少剧本分支 ${expected}`);
  }
});
