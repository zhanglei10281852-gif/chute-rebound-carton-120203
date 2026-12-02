import http from 'node:http';
import { createHash } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const [, , configFile, stateFile, requestedPort = '0'] = process.argv;
if (!configFile || !stateFile) throw new Error('用法：node field-sim.mjs <站点资料> <设备状态文件> [端口]');
const config = JSON.parse(await readFile(configFile, 'utf8'));
const statePath = resolve(stateFile);
const digest = data => createHash('sha256').update(data).digest('hex');
const own = (map, key) => Object.hasOwn(map, key) ? map[key] : null;
let current;
try {
  current = JSON.parse(await readFile(statePath, 'utf8'));
  if (current.source !== config.source) throw new Error('状态文件属于另一个设备');
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  current = { source: config.source, boot: 1, journal: [], records: {}, emitted: {} };
}

function respond(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function reject(status, message) {
  throw Object.assign(new Error(message), { status });
}

async function bodyOf(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 32_768) reject(413, '请求体超过设备上限');
    chunks.push(chunk);
  }
  const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!data || typeof data !== 'object' || Array.isArray(data)) reject(400, '请求体应为对象');
  return data;
}

function textField(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > 160) reject(400, label + ' 无效');
  return value;
}

async function persist(next) {
  await writeFile(statePath + '.writing', JSON.stringify(next), 'utf8');
  await rename(statePath + '.writing', statePath);
  current = next;
}

function encode(rows) {
  if (config.wire === 'lines') {
    return [rows.map(row => JSON.stringify([row.seq, row.kind, row.key, row.minute, row.payload])).join('\n'),
      'application/x-ndjson; charset=utf-8'];
  }
  return [{ device: config.source, boot: current.boot, records: rows }, 'application/json; charset=utf-8'];
}

async function readRoute(path, query, res) {
  if (path === '/device') {
    respond(res, 200, { source: config.source, role: config.role, boot: current.boot, wire: config.wire,
      commands: config.commands, tail: current.journal.length });
  } else if (path === '/events') {
    const boot = Number(query.get('boot'));
    const after = Number(query.get('after') ?? 0);
    const size = Number(query.get('limit') ?? 4);
    if (boot !== current.boot) { respond(res, 409, { boot: current.boot }); return; }
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(size) || size < 1 || size > 16) {
      reject(400, '事件游标或页大小无效');
    }
    respond(res, 200, ...encode(current.journal.slice(after, after + size)));
  } else if (path === '/commands') {
    respond(res, 200, { source: config.source, records: Object.values(current.records) });
  } else {
    reject(404, '设备端点不存在');
  }
}

async function writeRoute(path, data, res) {
  const next = structuredClone(current);
  if (path === '/commands') {
    const id = textField(data.id, 'id');
    const verb = textField(data.verb, 'verb');
    const subject = textField(data.subject, 'subject');
    if (!config.commands.includes(verb)) reject(422, '这个站点不执行该动作');
    const signature = digest(JSON.stringify([verb, subject]));
    const previous = own(next.records, id);
    if (previous) {
      if (previous.signature !== signature) reject(409, '请求号已用于另一个动作');
      respond(res, 200, previous);
      return;
    }
    const entry = { id, verb, subject, signature, phase: 'accepted', receipt: null };
    Object.defineProperty(next.records, id, { value: entry, enumerable: true });
    await persist(next);
    respond(res, 202, entry);
    return;
  }
  if (path === '/panel/reboot') {
    next.boot += 1;
    next.journal = [];
    await persist(next);
    respond(res, 200, { boot: next.boot });
    return;
  }
  if (path !== '/panel/report') reject(404, '设备端点不存在');
  const key = textField(data.key, 'key');
  const report = own(config.reports, key);
  if (!report) reject(404, '设备中没有这个报告');
  let command = null;
  if (report.verb) {
    command = own(next.records, textField(data.command, 'command'));
    if (!command || command.verb !== report.verb || command.subject !== report.subject) {
      reject(409, '现场报告与已接受的动作不匹配');
    }
    if (command.receipt && command.receipt !== key) reject(409, '该动作已有另一回证');
  }
  if (own(next.emitted, key) && next.emitted[key] !== (command?.id ?? '')) reject(409, '回证已绑定');
  const row = { seq: next.journal.length + 1, key, minute: report.minute, kind: report.kind,
    payload: { ...report.payload, ...(command ? { command: command.id } : {}) } };
  next.journal.push(row);
  Object.defineProperty(next.emitted, key, { value: command?.id ?? '', enumerable: true, configurable: true });
  if (command) {
    command.phase = 'observed';
    command.receipt = key;
  }
  await persist(next);
  respond(res, 201, row);
}

let writes = Promise.resolve();
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET') {
      await readRoute(url.pathname, url.searchParams, res);
    } else if (req.method === 'POST') {
      const data = await bodyOf(req);
      const pending = writes.then(() => writeRoute(url.pathname, data, res));
      writes = pending.catch(() => {});
      await pending;
    } else {
      reject(405, '设备仅支持 GET 和 POST');
    }
  } catch (error) {
    const status = error.status ?? (error instanceof SyntaxError ? 400 : 500);
    respond(res, status, { error: status >= 500 ? '设备状态读写失败' : error.message });
  }
});
server.listen(Number(requestedPort), '127.0.0.1', () => {
  process.stdout.write(JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, source: current.source }) + '\n');
});
