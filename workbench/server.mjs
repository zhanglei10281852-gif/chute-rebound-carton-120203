// HTTP workbench API + operator dashboard. Same Workbench facade as the CLI, so
// every route issue/recall, sync, record, correction and shift action goes
// through the same journaled domain logic.

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { WorkbenchError } from './workbench.mjs';
import { DeviceUnreachable, DeviceHttpError } from './device-client.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64 * 1024) throw Object.assign(new Error('请求体过大'), { status: 413 });
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    const data = JSON.parse(text);
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    throw Object.assign(new Error('请求体不是 JSON 对象'), { status: 400 });
  }
}

function statusForError(error) {
  if (error instanceof WorkbenchError) {
    if (error.code.endsWith('_NOT_FOUND')) return 404;
    if (error.code.startsWith('BAD_') || error.code === 'CORRECTION_REASON_REQUIRED') return 400;
    if (['PRIMARY_ROUTE_EXISTS', 'FALLBACK_EXISTS', 'ROUTE_LOCKED_SEALED', 'BIN_NOT_FREE',
      'SEAL_CODE_REUSED', 'CONFLICT_NOT_FOUND'].includes(error.code)) return 409;
    return 422;
  }
  if (error instanceof DeviceUnreachable) return 502;
  if (error instanceof DeviceHttpError) return error.status >= 400 && error.status < 600 ? error.status : 502;
  return error.status ?? 500;
}

export function createServer(wb, { dashboardFile = join(HERE, 'dashboard.html') } = {}) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    try {
      if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
        const html = await readFile(dashboardFile, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(html);
        return;
      }
      if (path === '/api/health' && req.method === 'GET') {
        sendJson(res, 200, { ok: true, shiftId: wb.view.shiftId, entries: wb.ledger.data.entries.length });
        return;
      }
      if (path === '/api/status' && req.method === 'GET') {
        sendJson(res, 200, wb.board());
        return;
      }
      if (path === '/api/state' && req.method === 'GET') {
        sendJson(res, 200, wb.snapshot());
        return;
      }
      if (path === '/api/history' && req.method === 'GET') {
        sendJson(res, 200, wb.history({ type: url.searchParams.get('type') ?? null, limit: Number(url.searchParams.get('limit') ?? 200) }));
        return;
      }
      if (path === '/api/book' && req.method === 'GET') {
        const code = url.searchParams.get('code');
        sendJson(res, 200, code ? wb.verifySeal(code) : wb.consumerBook().toJSON());
        return;
      }
      if (path === '/api/trace' && req.method === 'GET') {
        sendJson(res, 200, wb.traceCredential(url.searchParams.get('credential') ?? url.searchParams.get('code') ?? url.searchParams.get('proof')));
        return;
      }
      if (req.method !== 'POST' || !path.startsWith('/api/')) {
        sendJson(res, 404, { error: { code: 'NOT_FOUND', message: `没有这个接口: ${req.method} ${path}` } });
        return;
      }
      const body = await readBody(req);
      let result;
      switch (path) {
        case '/api/devices': result = await wb.registerDevice(body); break;
        case '/api/sync': result = await wb.sync({ deviceId: body.deviceId ?? null }); break;
        case '/api/plan': result = await wb.planSwitch(body); break;
        case '/api/routes': result = await wb.issueRoute(body); break;
        case '/api/routes/recall': result = await wb.recallRoute(body); break;
        case '/api/boxes/request': result = await wb.requestBox(body); break;
        case '/api/boxes/allocate': result = await wb.allocateBox(body); break;
        case '/api/bins/release': result = await wb.releaseBin(body); break;
        case '/api/inbin': result = await wb.recordInBin(body); break;
        case '/api/seals/issue': result = await wb.issueSeal(body); break;
        case '/api/seals/record': result = await wb.recordSeal(body); break;
        case '/api/quarantine-seals': result = await wb.sealQuarantine(body); break;
        case '/api/receive': result = await wb.issueReceive(body); break;
        case '/api/claims/issue': result = await wb.issueClaim(body); break;
        case '/api/claims/record': result = await wb.recordClaim(body); break;
        case '/api/correct': result = await wb.correctAttribution(body); break;
        case '/api/conflicts/resolve': result = await wb.resolveConflict(body); break;
        case '/api/external': result = await wb.ingestExternal(body); break;
        case '/api/shift/open': result = await wb.openShift(body.id); break;
        case '/api/shift/close': result = await wb.closeShift(); break;
        default:
          sendJson(res, 404, { error: { code: 'NOT_FOUND', message: `没有这个接口: ${path}` } });
          return;
      }
      sendJson(res, 200, { ok: true, result });
    } catch (error) {
      const status = statusForError(error);
      sendJson(res, status, { error: { code: error.code ?? error.name ?? 'INTERNAL', message: error.message, details: error.details ?? null } });
    }
  });
  return server;
}

export async function startServer(wb, { port = 8787, host = '127.0.0.1' } = {}) {
  const server = createServer(wb);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(Number(port), host, resolve);
  });
  const address = server.address();
  return { server, url: `http://${host}:${address.port}` };
}
