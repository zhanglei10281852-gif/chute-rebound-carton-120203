// HTTP client for the field-simulator protocol documented in field-link.md.
// The workbench only ever talks to GET /device, GET /events, GET /commands and
// POST /commands. The /panel/* endpoints belong to the drill operator and are
// intentionally not used here.

export class DeviceUnreachable extends Error {
  constructor(url, cause) {
    super(`设备不可达 ${url}: ${cause?.message ?? cause}`);
    this.name = 'DeviceUnreachable';
    this.url = url;
    this.cause = cause;
  }
}

export class DeviceHttpError extends Error {
  constructor(status, body, url) {
    super(`设备返回 ${status} ${url}: ${typeof body === 'string' ? body.slice(0, 200) : JSON.stringify(body)}`);
    this.name = 'DeviceHttpError';
    this.status = status;
    this.body = body;
    this.url = url;
  }
}

const DEFAULT_TIMEOUT_MS = 6000;

export class DeviceClient {
  constructor(url, { timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = globalThis.fetch } = {}) {
    if (!url || typeof url !== 'string') throw new Error('DeviceClient 需要设备 URL');
    this.url = url.replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
    this.fetch = fetchImpl;
  }

  async #call(method, path, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response;
    try {
      response = await this.fetch(this.url + path, {
        method,
        headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      throw new DeviceUnreachable(this.url + path, error);
    } finally {
      clearTimeout(timer);
    }
    const text = await response.text();
    let parsed;
    if (text) {
      try { parsed = JSON.parse(text); } catch { parsed = text; }
    }
    if (!response.ok) {
      throw new DeviceHttpError(response.status, parsed, this.url + path);
    }
    return { status: response.status, headers: response.headers, body: parsed, text };
  }

  async device() {
    const { body } = await this.#call('GET', '/device');
    return body;
  }

  // Returns the raw event response. For wire === 'object' body is
  // {device, boot, records:[...]}; for wire === 'lines' body is the ndjson
  // text (each line is [seq, kind, key, minute, payload]).
  async events({ boot, after = 0, limit = 16 }) {
    const query = new URLSearchParams({ boot: String(boot), after: String(after), limit: String(limit) });
    const result = await this.#call('GET', `/events?${query}`);
    return result;
  }

  async commands() {
    const { body } = await this.#call('GET', '/commands');
    return body;
  }

  async postCommand(command) {
    const { status, body } = await this.#call('POST', '/commands', command);
    return { status, record: body };
  }
}

// Normalize one event row from either wire format into the common shape used
// by the ledger: { seq, key, minute, kind, payload }.
export function normalizeRow(row, wire) {
  if (wire === 'lines') {
    const tuple = typeof row === 'string' ? JSON.parse(row) : row;
    const [seq, kind, key, minute, payload] = tuple;
    return { seq, kind, key, minute, payload: payload ?? {} };
  }
  return { seq: row.seq, kind: row.kind, key: row.key, minute: row.minute, payload: row.payload ?? {} };
}

export function parseLinesEventText(text) {
  return text.split('\n').map(line => line.trim()).filter(Boolean).map(line => JSON.parse(line));
}
