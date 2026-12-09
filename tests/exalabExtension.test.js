const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const config = require('../config/env');
const logger = require('../utils/logger');
const { createApp } = require('../server');
const { BASE } = require('../services/exalabHtml');
const { ExalabService } = require('../services/exalabService');
const { ExalabExtensionService, KEEP_ALIVE_INTERVAL } = require('../services/exalabExtensionService');
const { ExalabProfile } = require('../services/exalabProfile');
const { INDEX, CONSULT, WINDOW, MAX_PDF_BYTES, validateBridgeSource } = require('../services/exalabPortal');

const token = 'synthetic-exalab-bridge-token-0123456789';
const legacyToken = 'synthetic-legacy-bridge-token-0123456789';
const rut = '12345678-5';
const source = 'http://localhost/web_ssmo/proactive/getexamen.php?id=42';
const folderPdf = 'pdf/synthetic-report.pdf';
const study = { source, id: '42', rut };
const authenticatedPage = '<h1>Consulta Exámenes</h1><input id="rut">';
const emptyList = '<h3>Folios Asociados</h3><table><tr><th>Num</th><th>N Examen</th><th>Fecha</th><th>Hora</th>' +
  '<th>Rut</th><th>Nombre</th><th>Laboratorio/Procedencia</th><th>Examenes</th></tr></table>';
const list = `<table><tr onclick="other()"><td>Control</td></tr>` +
  `<tr onclick="ver_ficha_param2('${source}',42,12345678)"><td>1</td><td>42</td>` +
  `<td>05-12-2026</td><td>09:08:07</td><td>${rut}</td><td>PERSONA DE PRUEBA</td>` +
  '<td>Laboratorio de prueba</td><td>Examen de prueba</td></tr></table>';
const viewer = `<object data="/web_ssmo/${folderPdf}"></object>`;
const original = Buffer.from('%PDF-1.4\nDocumento sintético\n%%EOF\n');
const login = {
  cookies: [{ name: 'PHPSESSID', value: 'synthetic-session', domain: 'exalab.saludoriente.cl', path: '/',
    expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }],
  userAgent: 'Synthetic Browser',
};

const upstream = (value, status = 200, contentType = 'text/html; charset=utf-8', location) => ({
  status: () => status, ok: () => status === 200,
  headers: () => ({ 'content-type': contentType, location }),
  body: async () => Buffer.from(value), dispose: async () => {},
});
const defaultReply = async url => {
  switch (url) {
    case BASE + INDEX: return upstream(authenticatedPage);
    case BASE + CONSULT: return upstream(list);
    case BASE + WINDOW: return upstream(viewer);
    case BASE + folderPdf: return upstream(original, 200, 'application/pdf');
    default: throw new Error('Destino sintético inesperado');
  }
};

describe('rutas Exalab de la extensión con sesión persistente', () => {
  let temp, profile, server, origin, portal, service;
  beforeAll(async () => {
    temp = await fs.mkdtemp(path.join(os.tmpdir(), 'ex-'));
    portal = jest.fn(defaultReply);
    profile = new ExalabProfile({ directory: temp, createContext: async ({ storageState }) => ({
      fetch: portal, storageState: async () => storageState, dispose: async () => {},
    }) });
    service = new ExalabExtensionService({ profile });
    server = createApp({ getExalabExtension: () => service }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    origin = `http://127.0.0.1:${server.address().port}`;
  });
  beforeEach(async () => {
    config.apiToken = legacyToken;
    jest.spyOn(config, 'readExalabExtensionToken').mockResolvedValue(token);
    portal.mockReset().mockImplementation(defaultReply);
    await profile.saveLogin(login);
  });
  afterEach(() => { service.stopKeepAlive(); jest.restoreAllMocks(); });
  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
    await service.close();
    await fs.rm(temp, { recursive: true, force: true });
  });

  const call = (url, options = {}) => fetch(origin + '/api/exalab/' + url, {
    ...options, headers: { Authorization: 'Bearer ' + token, ...options.headers },
  });
  const download = (body = study) => call('pdf', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const syncSession = body => call('session/sync', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  test('la clave de Exalab protege las cuatro rutas e impide usar la de Syslab', async () => {
    for (const [url, method] of [['health', 'GET'], ['session/sync', 'POST'], ['exams', 'GET'], ['pdf', 'POST']]) {
      for (const authorization of ['', 'Bearer ' + legacyToken, 'Bearer ' + token.slice(0, -1) + 'x']) {
        const res = await call(url, { method, headers: { Authorization: authorization } });
        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ ok: false, code: 'EXALAB_AUTH_ERROR', error: expect.any(String) });
      }
    }
    expect((await call('session')).status).toBe(401);
    expect((await call('session/sync')).status).toBe(401);
    expect((await call('pdf')).status).toBe(401);
    expect((await call('health', { method: 'HEAD' })).status).toBe(401);
    const syslab = await fetch(origin + '/live', { headers: { Authorization: 'Bearer ' + token } });
    expect(syslab.status).toBe(401);
    config.readExalabExtensionToken.mockResolvedValueOnce('x'.repeat(31));
    expect((await call('health', { headers: { Authorization: 'Bearer ' + 'x'.repeat(31) } })).status).toBe(401);
    expect(portal).not.toHaveBeenCalled();
  });

  test('health verifica #rut y devuelve el contrato con una fecha ISO', async () => {
    const res = await call('health');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ ok: true, connected: true, sessionActive: true, service: 'EXALAB Bridge',
      version: '1.0.0', sessionCheckedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/) });
    expect(portal.mock.calls.map(([url]) => url)).toEqual([BASE + INDEX]);
  });

  test('session/sync valida las cookies de la extensión, cifra login.bin y recupera una sesión vencida', async () => {
    const info = jest.spyOn(logger, 'info').mockReturnValue(logger);
    portal.mockResolvedValueOnce(upstream('<h1>ClaveÚnica</h1>'));
    expect((await call('health')).status).toBe(503);
    portal.mockClear();

    const syncedCookieValue = 'synthetic-synced-session-token-987654';
    const res = await syncSession({
      cookies: [
        { name: 'PHPSESSID', value: syncedCookieValue, domain: 'exalab.saludoriente.cl' },
        { name: 'cf_clearance', value: 'synthetic-cf-token', domain: '.exalab.saludoriente.cl' },
      ],
      userAgent: '',
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({
      ok: true, connected: true, sessionActive: true, service: 'EXALAB Bridge',
      version: '1.0.0', sessionCheckedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
    });
    expect(portal.mock.calls.map(([url]) => url)).toEqual([BASE + INDEX]);
    expect(info).toHaveBeenCalledWith('Exalab session/sync resultado=activa');
    expect(info.mock.calls.flat().join(' ')).not.toContain(syncedCookieValue);

    const rawLogin = await fs.readFile(profile.loginFile);
    expect((await fs.stat(profile.loginFile)).mode & 0o777).toBe(0o600);
    expect(rawLogin.includes(Buffer.from(syncedCookieValue))).toBe(false);

    const healthy = await call('health');
    expect(healthy.status).toBe(200);
    expect(await healthy.json()).toMatchObject({ ok: true, connected: true, sessionActive: true });
    const examsRes = await call('exams?rut=' + rut);
    expect(examsRes.status).toBe(200);
  });

  test('session/sync vencida responde 503 EXALAB_SESSION_EXPIRED sin sobrescribir una sesión activa previa', async () => {
    expect((await call('health')).status).toBe(200);
    portal.mockResolvedValueOnce(upstream('<h1>ClaveÚnica</h1>'));

    const res = await syncSession({
      cookies: [{ name: 'PHPSESSID', value: 'synthetic-expired-sync', domain: 'exalab.saludoriente.cl' }],
      userAgent: 'Synthetic Chrome',
    });
    expect(res.status).toBe(503);
    const bodyText = await res.text();
    expect(bodyText).not.toContain('synthetic-expired-sync');
    expect(JSON.parse(bodyText)).toEqual({
      ok: false, connected: true, sessionActive: false,
      code: 'EXALAB_SESSION_EXPIRED', error: expect.any(String),
    });

    const stillHealthy = await call('health');
    expect(stillHealthy.status).toBe(200);
    expect(await stillHealthy.json()).toMatchObject({ ok: true, connected: true, sessionActive: true });
  });

  test('session/sync rechaza payloads inválidos o dominios ajenos sin consultar Exalab ni exponer valores', async () => {
    const secretValue = 'synthetic-secret-cookie-value-0001';
    for (const payload of [
      {},
      { cookies: [] },
      { cookies: [{ name: 'cf_clearance', value: secretValue, domain: 'exalab.saludoriente.cl' }] },
      { cookies: [{ name: 'PHPSESSID', value: secretValue, domain: 'accounts.claveunica.gob.cl' }] },
      { cookies: [{ name: 'PHPSESSID', value: secretValue, domain: 'saludoriente.cl' }] },
      { cookies: [{ name: 'PHPSESSID', value: secretValue + '; evil=1', domain: 'exalab.saludoriente.cl' }] },
      { cookies: [
        { name: 'PHPSESSID', value: secretValue, domain: 'exalab.saludoriente.cl' },
        { name: 'PHPSESSID', value: 'duplicate', domain: 'exalab.saludoriente.cl' },
      ] },
      { cookies: [
        { name: 'PHPSESSID', value: secretValue, domain: 'exalab.saludoriente.cl' },
        { name: 'other_cookie', value: 'x', domain: 'exalab.saludoriente.cl' },
      ] },
      { cookies: [{ name: 'PHPSESSID', value: secretValue, domain: 'exalab.saludoriente.cl' }], userAgent: 'Bad\r\nUA' },
      { cookies: [{ name: 'PHPSESSID', value: secretValue, domain: 'exalab.saludoriente.cl', expires: 1 }] },
    ]) {
      const res = await syncSession(payload);
      expect(res.status).toBe(400);
      const raw = await res.text();
      expect(raw).not.toContain(secretValue);
      expect(JSON.parse(raw)).toMatchObject({ ok: false, code: 'EXALAB_INVALID_REQUEST' });
    }
    expect(portal).not.toHaveBeenCalled();
  });

  test('valida DV, envía el formulario indicado y devuelve solo los campos del contrato', async () => {
    const invalid = await call('exams?rut=12345678-6');
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ ok: false, code: 'EXALAB_INVALID_RUT' });
    expect(portal).not.toHaveBeenCalled();
    const res = await call('exams?rut=12.345.678-5');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, rut, data: [{ id: '42', rut, date: '2026-12-05', time: '09:08:07',
      laboratory: 'Laboratorio de prueba', exams: 'Examen de prueba', source }] });
    const [url, request] = portal.mock.calls[1];
    expect(url).toBe(BASE + CONSULT);
    expect(request.method).toBe('POST');
    expect(request.maxRedirects).toBe(0);
    expect(request.form).toEqual({ rut });
    expect(request.headers).not.toHaveProperty('Authorization');
    portal.mockImplementation(url => url === BASE + CONSULT ? upstream(emptyList) : defaultReply(url));
    expect(await (await call('exams?rut=' + rut)).json()).toEqual({ ok: true, rut, data: [] });
  });

  test('distingue una respuesta sin cuerpo de una tabla de Exalab sin folios', async () => {
    const info = jest.spyOn(logger, 'info').mockReturnValue(logger);
    portal.mockImplementation(url => url === BASE + CONSULT ? upstream('') : defaultReply(url));
    const unknown = await call('exams?rut=' + rut);
    expect(unknown.status).toBe(502);
    expect(await unknown.json()).toMatchObject({ ok: false, code: 'EXALAB_EMPTY_RESPONSE' });
    expect(info).toHaveBeenLastCalledWith('Exalab consulta.php http=200 bytes=0 resultado=vacio');
    portal.mockImplementation(url => url === BASE + CONSULT ? upstream(emptyList) : defaultReply(url));
    const empty = await call('exams?rut=' + rut);
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ ok: true, rut, data: [] });
    expect(info).toHaveBeenLastCalledWith(
      `Exalab consulta.php http=200 bytes=${Buffer.byteLength(emptyList)} resultado=tabla_sin_filas`);
  });

  test.each([
    [302, '', 'pantallassmo.php'],
    [302, '', 'https://accounts.claveunica.gob.cl/accounts/login'],
    [401, '', undefined],
    [200, '<a href="pantallassmo.php">Acceso</a>', undefined],
    [200, '<h1>Clave&Uacute;nica</h1>', undefined],
  ])('una señal explícita de ingreso rechaza las consultas con HTTP %i del portal', async (status, html, location) => {
      portal.mockImplementation(async () => upstream(html, status, undefined, location));
      const res = await call('health');
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ ok: false, connected: true, sessionActive: false, code: 'EXALAB_SESSION_EXPIRED',
        error: expect.any(String) });
      for (const clinical of [await call('exams?rut=' + rut), await download()]) {
        expect(clinical.status).toBe(503);
        expect(await clinical.json()).toMatchObject({ ok: false, code: 'EXALAB_SESSION_EXPIRED' });
      }
      expect(portal.mock.calls.every(([url]) => url === BASE + INDEX)).toBe(true);
    });

  test.each([
    [200, '', undefined],
    [200, '<h1>Servicio de ClaveÚnica temporalmente no disponible</h1>', undefined],
    [302, '', 'index.php?temporal=1'],
    [403, '', undefined],
  ])('la sesión se recupera con la misma cookie después de una respuesta HTTP %i inconclusa', async (status, html, location) => {
    portal.mockResolvedValueOnce(upstream(html, status, undefined, location));
    const inconclusive = await call('health');
    expect(inconclusive.status).toBe(503);
    expect(await inconclusive.json()).toMatchObject({ code: 'EXALAB_UNAVAILABLE' });
    const active = await call('health');
    expect(active.status).toBe(200);
    expect(await active.json()).toMatchObject({ sessionActive: true });
    expect(portal).toHaveBeenCalledTimes(2);
  });

  test('reconoce al portal de inicio de sesión si la sesión vence después de comprobar index.php', async () => {
    portal.mockImplementation(url => url === BASE + INDEX ? defaultReply(url) : upstream('<h1>ClaveÚnica</h1>'));
    for (const operation of [() => call('exams?rut=' + rut), download]) {
      await profile.saveLogin(login);
      const res = await operation();
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: 'EXALAB_SESSION_EXPIRED' });
    }
  });

  test('recarga un inicio manual nuevo en el mismo servidor después de una expiración', async () => {
    portal.mockResolvedValueOnce(upstream('<h1>ClaveÚnica</h1>'));
    const expired = await call('health');
    expect(expired.status).toBe(503);
    expect(await expired.json()).toMatchObject({ code: 'EXALAB_SESSION_EXPIRED' });
    expect((await call('health')).status).toBe(503);
    expect(portal).toHaveBeenCalledTimes(1);
    await profile.saveLogin({ ...login, cookies: [{ ...login.cookies[0], value: 'synthetic-relogin' }] });
    const active = await call('health');
    expect(active.status).toBe(200);
    expect(await active.json()).toMatchObject({ sessionActive: true });
    expect(portal).toHaveBeenCalledTimes(2);
  });

  test('devuelve el mismo PDF y solo envía el RUT sin DV a ventana.php', async () => {
    const res = await download();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(original);
    const [url, request] = portal.mock.calls[1];
    expect(url).toBe(BASE + WINDOW);
    expect(request.method).toBe('POST');
    expect(request.form).toEqual({ id: '42', rut: '12345678', url: source });
    expect(portal.mock.calls.map(([url]) => url)).toEqual([BASE + INDEX, BASE + WINDOW, BASE + folderPdf]);
  });

  test('valida los cuatro orígenes y rechaza parámetros o destinos que salen de la lista', async () => {
    for (const value of [source, 'https://localhost/web_ssmo/controlador/detalleexamenesexalab.php?id=42',
      'https://syslab.calvomackenna.cl/detalleexameneshlcm.php?id=42', 'http://10.23.0.255/syslab/detalleexamenes.php?id=42']) {
      expect(validateBridgeSource(value, '42')).toBe(value);
    }
    for (const invalid of [
      source.replace('id=42', 'id=43'), source + '&id=42', source + '&x=1', source + '#a',
      source.replace('localhost', 'localhost.example.test'), source.replace('localhost', 'test@localhost'),
      source.replace('web_ssmo', 'foo/../web_ssmo'), 'http://10.0.0.2:8080/syslab/detalleexamenes.php?id=42',
      'http://0x0a000002/syslab/detalleexamenes.php?id=42', 'http://127.0.0.1/syslab/detalleexamenes.php?id=42',
    ]) {
      const res = await download({ ...study, source: invalid });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'EXALAB_INVALID_SOURCE' });
    }
    expect(portal).not.toHaveBeenCalled();
  });

  test('acepta exactamente 12 MiB y rechaza archivos mayores, firmas inválidas y visores externos', async () => {
    const large = Buffer.alloc(MAX_PDF_BYTES + 1);
    original.copy(large);
    let result = upstream(large.subarray(0, MAX_PDF_BYTES), 200, 'application/pdf');
    portal.mockImplementation(url => url === BASE + folderPdf ? result : defaultReply(url));
    const valid = await download();
    expect(valid.status).toBe(200);
    expect((await valid.arrayBuffer()).byteLength).toBe(MAX_PDF_BYTES);
    result = upstream(large, 200, 'application/pdf');
    const oversized = await download();
    expect(oversized.status).toBe(502);
    expect(await oversized.json()).toMatchObject({ code: 'EXALAB_RESPONSE_TOO_LARGE' });
    result = upstream('No es PDF', 200, 'application/pdf');
    expect((await download()).status).toBe(502);
    portal.mockImplementation(url => url === BASE + WINDOW ? upstream('<iframe src="https://example.test/web_ssmo/pdf/report.pdf"></iframe>')
      : defaultReply(url));
    portal.mockClear();
    expect((await download()).status).toBe(502);
    expect(portal.mock.calls.map(([url]) => url)).toEqual([BASE + INDEX, BASE + WINDOW]);
  }, 30_000);

  test('los errores de transporte y de JSON no exponen diagnósticos crudos', async () => {
    const body = '{"source":"contenido-sintetico-privado"';
    const malformed = await call('pdf', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    expect(malformed.status).toBe(400);
    expect(await malformed.text()).not.toContain('contenido-sintetico-privado');
    portal.mockRejectedValueOnce(new Error('diagnóstico-sintético-privado'));
    const failed = await call('health');
    expect(failed.status).toBe(503);
    expect(await failed.text()).not.toContain('diagnóstico-sintético-privado');
  });

  test('serializa un PDF completo frente a otro examen y la integración existente', async () => {
    let release;
    const hold = new Promise(resolve => { release = resolve; });
    let started;
    const entered = new Promise(resolve => { started = resolve; });
    portal.mockImplementation(async url => {
      if (url === BASE + WINDOW) { started(); await hold; }
      return defaultReply(url);
    });
    const legacyFetch = jest.fn(async () => new Response(authenticatedPage));
    const legacy = new ExalabService({ fetchImpl: legacyFetch });
    const pendingPdf = service.pdf(study);
    const owner = 'a'.repeat(64);
    try {
      await entered;
      const waitingExams = service.exams(rut);
      const waitingLegacy = legacy.connect(legacy.pair(owner).pair, {
        cookies: [{ name: 'PHPSESSID', value: 'synthetic', domain: 'exalab.saludoriente.cl' }], userAgent: 'Synthetic',
      });
      await new Promise(setImmediate);
      expect(portal.mock.calls.map(([url]) => url)).toEqual([BASE + INDEX, BASE + WINDOW]);
      expect(legacyFetch).not.toHaveBeenCalled();
      release();
      await expect(pendingPdf).resolves.toEqual(original);
      await expect(waitingExams).resolves.toMatchObject({ ok: true });
      await expect(waitingLegacy).resolves.toMatchObject({ connected: true });
      expect(portal.mock.calls.map(([url]) => url)).toEqual([
        BASE + INDEX, BASE + WINDOW, BASE + folderPdf, BASE + INDEX, BASE + CONSULT,
      ]);
    } finally {
      release();
      await legacy.close();
    }
  });
});

test('el keep-alive de cuatro minutos se recupera tras una indisponibilidad y se detiene al caducar', async () => {
  expect(KEEP_ALIVE_INTERVAL).toBe(240_000);
  jest.useFakeTimers();
  const reply = html => ({ status: 200, bytes: Buffer.from(html), contentType: 'text/html' });
  const transport = jest.fn(async () => reply(authenticatedPage));
  const hasRut = async html => html.includes('id="rut"');
  const service = new ExalabExtensionService({ profile: { withSession: operation => operation(transport) }, html: { hasRut } });
  try {
    await service.health();
    await jest.advanceTimersByTimeAsync(KEEP_ALIVE_INTERVAL - 1);
    expect(transport).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(transport).toHaveBeenCalledTimes(2);
    transport.mockResolvedValueOnce(reply(''));
    await jest.advanceTimersByTimeAsync(2 * KEEP_ALIVE_INTERVAL);
    expect(transport).toHaveBeenCalledTimes(4);
    transport.mockResolvedValueOnce(reply('<h1>ClaveÚnica</h1>'));
    await jest.advanceTimersByTimeAsync(3 * KEEP_ALIVE_INTERVAL);
    expect(transport.mock.calls).toEqual(Array.from({ length: 5 }, () => [INDEX, undefined]));
    await service.health();
    await jest.advanceTimersByTimeAsync(KEEP_ALIVE_INTERVAL);
    expect(transport).toHaveBeenCalledTimes(7);
  } finally {
    await service.close();
    jest.useRealTimers();
  }
});

test('el login guardado arma el keep-alive al arrancar Express', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'ex-ka-'));
  const loginFile = path.join(temp, 'login.bin');
  await fs.writeFile(loginFile, 'synthetic');
  jest.useFakeTimers();
  const transport = jest.fn(async () => ({ status: 302, bytes: Buffer.alloc(0), contentType: '', loginRedirect: true }));
  const service = new ExalabExtensionService({ profile: { loginFile, withSession: operation => operation(transport) } });
  try {
    service.startKeepAlive();
    await jest.advanceTimersByTimeAsync(2 * KEEP_ALIVE_INTERVAL);
    expect(transport.mock.calls).toEqual([[INDEX, undefined]]);
  } finally {
    await service.close();
    jest.useRealTimers();
    await fs.rm(temp, { recursive: true, force: true });
  }
});
