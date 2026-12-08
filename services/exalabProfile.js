const http = require('node:http');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { BASE, ExalabError, normalizeRut } = require('./exalabHtml');
const {
  INDEX, CONSULT, WINDOW, PDF_PATH, MAX_PDF_BYTES, MAX_HTML_BYTES,
  validateBridgeSource, sessionExpired, unavailable, responseTooLarge,
} = require('./exalabPortal');

const PROFILE_DIRECTORY = path.join(__dirname, '..', '.exalab-profile');
const READY_FILE = path.join(PROFILE_DIRECTORY, 'ready');
const SOCKET_NAME = /^s-[a-f0-9]{12}$/;
const FORM_LIMIT = 8 * 1024;
const PORTAL_TIMEOUT = 25_000;

const readBytes = async (stream, limit) => {
  const chunks = [];
  let length = 0;
  for await (const chunk of stream) {
    length += chunk.length;
    if (length > limit) throw responseTooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
};

const validEndpoint = (method, target) => method === 'GET'
  ? target === INDEX || PDF_PATH.test(target)
  : method === 'POST' && (target === CONSULT || target === WINDOW);

const requestProfile = async (target, parameters, readyFile = READY_FILE) => {
  const method = parameters ? 'POST' : 'GET';
  if (!validEndpoint(method, target)) throw unavailable();
  try {
    const socketName = (await readFile(readyFile, 'utf8')).trim();
    if (!SOCKET_NAME.test(socketName)) throw unavailable();
    const body = parameters ? new URLSearchParams(parameters).toString() : undefined;
    return await new Promise((resolve, reject) => {
      const request = http.request({
        socketPath: path.join(path.dirname(readyFile), socketName),
        path: '/' + target, method, signal: AbortSignal.timeout(PORTAL_TIMEOUT + 5_000),
        headers: body ? { 'Content-Length': Buffer.byteLength(body) } : {},
      }, async response => {
        try {
          const bytes = await readBytes(response, PDF_PATH.test(target) ? MAX_PDF_BYTES : MAX_HTML_BYTES);
          resolve({ status: response.statusCode, contentType: response.headers['content-type'] || '', bytes });
        } catch (error) { reject(error); }
      });
      request.once('error', reject);
      request.end(body);
    });
  } catch (error) {
    if (error instanceof ExalabError) throw error;
    if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') throw sessionExpired();
    throw unavailable();
  }
};

const readForm = async (request, target) => {
  const body = await readBytes(request, FORM_LIMIT);
  const form = new URLSearchParams(body.toString());
  if (target === CONSULT && form.size === 1 && normalizeRut(form.get('rut')) === form.get('rut')) return body;
  if (target === WINDOW && form.size === 3 && /^\d{1,8}$/.test(form.get('rut') || '')) {
    validateBridgeSource(form.get('url'), form.get('id') || '');
    return body;
  }
  throw new Error('Formulario Exalab inválido.');
};

const createProfileRelay = browserRequest => http.createServer(async (request, response) => {
  const target = request.url.slice(1);
  if (!validEndpoint(request.method, target)) return response.writeHead(404).end();
  let data;
  try {
    if (request.method === 'POST') data = await readForm(request, target);
  } catch {
    return response.writeHead(400).end();
  }
  let result;
  try {
    result = await browserRequest.fetch(BASE + target, {
      method: request.method, data, maxRedirects: 0, timeout: PORTAL_TIMEOUT,
      headers: { Referer: BASE + INDEX, ...(data ? {
        'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest',
      } : {}) },
    });
    if (!result.ok()) return response.writeHead(result.status()).end();
    const headers = result.headers();
    const limit = PDF_PATH.test(target) ? MAX_PDF_BYTES : MAX_HTML_BYTES;
    if (Number(headers['content-length']) > limit) return response.writeHead(413).end();
    const body = await result.body();
    if (body.length > limit) return response.writeHead(413).end();
    return response.writeHead(result.status(), {
      'Content-Type': headers['content-type'] || 'application/octet-stream',
      'Content-Length': body.length,
    }).end(body);
  } catch {
    if (!response.headersSent) response.writeHead(502).end();
    else response.destroy();
  } finally {
    await result?.dispose().catch(() => {});
  }
});

module.exports = { PROFILE_DIRECTORY, READY_FILE, requestProfile, createProfileRelay };
