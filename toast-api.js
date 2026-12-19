const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');

const PORT = 7763;
const MAX_BODY_BYTES = 32 * 1024;
const JSON_TYPE = 'application/json';
const FORM_TYPE = 'application/x-www-form-urlencoded';

function isPrivateAddress(address) {
  const [first, second] = (address || '').split('.').map(Number);
  return first === 127 || first === 10 || (first === 192 && second === 168)
    || (first === 172 && second >= 16 && second <= 31)
    || (first === 100 && second >= 64 && second <= 127);
}

function getToastApiAddresses() {
  const addresses = new Map([['127.0.0.1', 'เครื่องนี้']]);
  for (const [adapter, entries] of Object.entries(os.networkInterfaces())) {
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal && isPrivateAddress(entry.address) && !addresses.has(entry.address)) {
        addresses.set(entry.address, adapter);
      }
    }
  }
  return [...addresses].map(([address, adapter]) => ({ address, adapter }));
}

function loadToken(dataDir) {
  const file = path.join(dataDir, 'toast-api-token');
  try {
    const token = fs.readFileSync(file, 'utf8').trim();
    if (/^[a-f0-9]{64}$/.test(token)) return token;
    throw new Error('Invalid API token file');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const token = randomBytes(32).toString('hex');
    fs.writeFileSync(file, token, { flag: 'wx', mode: 0o600 });
    return token;
  }
}

function respond(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'close'
  });
  response.end(JSON.stringify(body));
}

function parsePayload(body, contentType) {
  const formEncoded = contentType === FORM_TYPE;
  const raw = formEncoded ? Object.fromEntries(new URLSearchParams(body)) : JSON.parse(body);
  if (typeof raw?.flag !== 'string' || !raw.flag.trim()) throw new Error('flag must be a non-empty string');
  const { flag, title, category } = raw;
  const duration = formEncoded && typeof raw.duration === 'string' && /^\d+$/.test(raw.duration)
    ? Number(raw.duration)
    : raw.duration;
  if ((title !== undefined && typeof title !== 'string') || (category !== undefined && typeof category !== 'string')) {
    throw new Error('title and category must be strings');
  }
  if (duration !== undefined && (!Number.isInteger(duration) || duration < 0 || duration > 2147483647)) {
    throw new Error('duration must be an integer between 0 and 2147483647');
  }
  return { flag, title, category, duration };
}

function queueToast(inboxDir, payload) {
  const timestamp = new Date().toISOString().replace(/\D/g, '') + '0000';
  const name = path.join(inboxDir, timestamp + '-' + randomUUID());
  fs.writeFileSync(name + '.tmp', JSON.stringify(payload), { encoding: 'utf8', flag: 'wx' });
  try {
    fs.renameSync(name + '.tmp', name + '.json');
  } catch (error) {
    fs.rmSync(name + '.tmp', { force: true });
    throw error;
  }
}

function createToastApi(dataDir, inboxDir) {
  const token = loadToken(dataDir);
  const authorization = Buffer.from('Bearer ' + token);
  fs.mkdirSync(inboxDir, { recursive: true });

  const server = http.createServer({ requestTimeout: 10000, headersTimeout: 5000 }, async (request, response) => {
    if (!isPrivateAddress(request.socket.remoteAddress)) {
      return respond(response, 403, { error: 'Private network required' });
    }
    if (request.url !== '/toast') return respond(response, 404, { error: 'Not found' });
    if (request.method !== 'POST') {
      response.setHeader('Allow', 'POST');
      return respond(response, 405, { error: 'POST required' });
    }

    const supplied = Buffer.from(request.headers.authorization || '');
    if (supplied.length !== authorization.length || !timingSafeEqual(supplied, authorization)) {
      return respond(response, 401, { error: 'Invalid bearer token' });
    }
    const contentType = (request.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (contentType !== JSON_TYPE && contentType !== FORM_TYPE) {
      return respond(response, 415, { error: 'JSON or URL-encoded form required' });
    }
    if (Number(request.headers['content-length']) > MAX_BODY_BYTES) {
      return respond(response, 413, { error: 'Request body too large' });
    }

    const chunks = [];
    let bytes = 0;
    try {
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        bytes += chunk.length;
        if (bytes > MAX_BODY_BYTES) return respond(response, 413, { error: 'Request body too large' });
        chunks.push(chunk);
      }
    } catch (_) {
      return;
    }

    let payload;
    try {
      payload = parsePayload(Buffer.concat(chunks).toString('utf8'), contentType);
    } catch (_) {
      return respond(response, 400, { error: 'Invalid Toast fields or request body' });
    }
    try {
      queueToast(inboxDir, payload);
      respond(response, 202, { ok: true, queued: true });
    } catch (error) {
      console.error('Could not queue API Toast:', error.code || 'unknown error');
      respond(response, 500, { error: 'Could not queue Toast' });
    }
  });
  server.setTimeout(10000, (socket) => socket.destroy());
  return { server, token };
}

module.exports = { PORT, createToastApi, getToastApiAddresses };
