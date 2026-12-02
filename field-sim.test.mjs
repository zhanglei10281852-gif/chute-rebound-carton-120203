import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const sim = fileURLToPath(new URL('./field-sim.mjs', import.meta.url));
const files = ['station-a.json', 'station-b.json'].map(name => fileURLToPath(new URL('./inputs/' + name, import.meta.url)));

async function open(file, state, children) {
  const child = spawn(process.execPath, [sim, file, state], { stdio: ['ignore', 'pipe', 'inherit'] });
  children.push(child);
  const lines = createInterface({ input: child.stdout });
  const online = once(lines, 'line');
  const stopped = once(child, 'exit').then(([code]) => { throw new Error('模拟设备提前退出: ' + code); });
  const [line] = await Promise.race([online, stopped]);
  return { child, url: JSON.parse(line).url };
}

async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const down = once(child, 'exit');
  child.kill();
  await down;
}

function post(url, path, body) {
  return fetch(url + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

test('两个设备独立运行，命令接受与现场回证可分别核对', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'field-sim-'));
  const children = [];
  t.after(async () => {
    await Promise.all(children.map(stop));
    await rm(temp, { recursive: true, force: true });
  });
  const state = join(temp, 'a.json');
  const configs = await Promise.all(files.map(async file => JSON.parse(await readFile(file, 'utf8'))));
  const [a, b] = await Promise.all([open(files[0], state, children), open(files[1], join(temp, 'b.json'), children)]);
  const [sampleA, physicalA, sampleB] = [
    Object.entries(configs[0].reports).find(([, report]) => !report.verb),
    Object.entries(configs[0].reports).find(([, report]) => report.verb),
    Object.entries(configs[1].reports).find(([, report]) => !report.verb),
  ];
  const [proofKey, proof] = physicalA;
  const action = { id: 'demo', verb: proof.verb, subject: proof.subject };
  assert.equal((await post(a.url, '/panel/report', { key: proofKey, command: action.id })).status, 409);
  assert.equal((await post(a.url, '/commands', action)).status, 202);
  assert.equal((await post(a.url, '/commands', action)).status, 200);
  assert.equal((await post(a.url, '/commands', { ...action, subject: 'another' })).status, 409);
  assert.equal((await (await fetch(a.url + '/commands')).json()).records[0].phase, 'accepted');
  assert.deepEqual((await (await fetch(b.url + '/commands')).json()).records, []);
  await Promise.all([
    post(a.url, '/panel/report', { key: sampleA[0] }), post(b.url, '/panel/report', { key: sampleB[0] }),
  ]);
  assert.equal((await post(a.url, '/panel/report', { key: proofKey, command: action.id })).status, 201);
  const page = await (await fetch(a.url + '/events?boot=1&after=1&limit=1')).json();
  assert.equal(page.records[0].key, proofKey);
  const line = await (await fetch(b.url + '/events?boot=1&after=0')).text();
  assert.equal(JSON.parse(line)[2], sampleB[0]);
  assert.equal((await post(a.url, '/panel/reboot', {})).status, 200);
  assert.equal((await fetch(a.url + '/events?boot=1&after=9')).status, 409);
  await stop(a.child);
  const restarted = await open(files[0], state, children);
  assert.equal((await (await fetch(restarted.url + '/commands')).json()).records[0].receipt, proofKey);
  assert.deepEqual((await (await fetch(restarted.url + '/events?boot=2&after=0')).json()).records, []);
  assert.equal((await post(restarted.url, '/panel/report', { key: proofKey, command: action.id })).status, 201);
  assert.equal((await (await fetch(restarted.url + '/events?boot=2')).json()).records[0].seq, 1);
});
