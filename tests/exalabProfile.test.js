const http = require('node:http');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { request } = require('playwright');
const { ExalabProfile } = require('../services/exalabProfile');
const { INDEX, sessionExpired } = require('../services/exalabPortal');

const domain = 'exalab.saludoriente.cl';
const userAgent = 'Synthetic Exalab Browser';
const cookie = (value, options = {}) => ({
  name: 'PHPSESSID', value, domain, path: '/', expires: -1, secure: true, httpOnly: true, sameSite: 'Lax', ...options,
});

let directory;
beforeEach(async () => { directory = await fs.mkdtemp(path.join(os.tmpdir(), 'exalab-state-')); });
afterEach(async () => { await fs.rm(directory, { recursive: true, force: true }); });

test('una cookie de sesión sobrevive al cierre del perfil y guarda las rotaciones reales de Set-Cookie', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ cookie: req.headers.cookie || '', userAgent: req.headers['user-agent'] });
    if (seen.length === 1) {
      res.setHeader('Set-Cookie', ['PHPSESSID=synthetic-rotated; Path=/; HttpOnly',
        'portal_hint=synthetic-hint; Path=/web_ssmo; HttpOnly']);
    } else if (seen.length === 3) {
      res.setHeader('Set-Cookie', 'PHPSESSID=; Path=/; Max-Age=0; HttpOnly');
    }
    res.end('<input id="rut">');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const locally = 'http://127.0.0.1:' + server.address().port;

  // Redirect only the test fixture, leaving the production destination allowlist intact.
  const createContext = async options => {
    const context = await request.newContext({ ...options, storageState: {
      origins: [], cookies: options.storageState.cookies.map(entry => ({ ...entry, domain: '127.0.0.1', secure: false })),
    } });
    return {
      fetch: (url, init) => context.fetch(locally + new URL(url).pathname, init),
      storageState: async () => ({ cookies: (await context.storageState()).cookies.map(entry => ({ ...entry, domain, secure: true })) }),
      dispose: () => context.dispose(),
    };
  };
  try {
    const browserWriter = new ExalabProfile({ directory });
    await browserWriter.saveLogin({ userAgent, cookies: [cookie('synthetic-initial'),
      cookie('synthetic-other-origin', { domain: 'accounts.claveunica.gob.cl' })] });

    const openBridge = () => new ExalabProfile({ directory, createContext });
    const check = profile => profile.withSession(transport => transport(INDEX));
    expect(await check(openBridge())).toMatchObject({ status: 200 });
    expect(await check(openBridge())).toMatchObject({ status: 200 });
    expect(seen[0]).toEqual({ cookie: 'PHPSESSID=synthetic-initial', userAgent });
    expect(seen[1].cookie.split('; ').sort()).toEqual(['PHPSESSID=synthetic-rotated', 'portal_hint=synthetic-hint']);
    await expect(check(openBridge())).rejects.toMatchObject({ code: 'EXALAB_SESSION_EXPIRED' });
    await expect(check(openBridge())).rejects.toMatchObject({ code: 'EXALAB_SESSION_EXPIRED' });
    expect(seen).toHaveLength(3);
    for (const name of ['login.bin', 'session.bin', 'session.key']) {
      const file = path.join(directory, name);
      expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
      const bytes = await fs.readFile(file);
      expect(bytes.includes(Buffer.from('synthetic-initial'))).toBe(false);
      expect(bytes.includes(Buffer.from('synthetic-rotated'))).toBe(false);
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('una respuesta tardía del portal no reemplaza un inicio manual más reciente', async () => {
  const createContext = jest.fn(async ({ storageState }) => ({
    storageState: async () => storageState, dispose: async () => {},
  }));
  const profile = new ExalabProfile({ directory, createContext });
  await profile.saveLogin({ userAgent, cookies: [cookie('synthetic-first')] });
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const previous = profile.withSession(async () => {
    entered();
    await held;
    throw sessionExpired();
  });
  const expiration = expect(previous).rejects.toMatchObject({ code: 'EXALAB_SESSION_EXPIRED' });
  await started;
  await profile.saveLogin({ userAgent, cookies: [cookie('synthetic-newer')] });
  release();
  await expiration;
  await profile.withSession(async () => {});
  expect(createContext.mock.calls.at(-1)[0].storageState.cookies).toEqual([cookie('synthetic-newer')]);
});

test('el perfil rechaza cookies de ClaveÚnica y PHPSESSID ya vencidas', async () => {
  const profile = new ExalabProfile({ directory });
  for (const candidate of [cookie('synthetic-other-origin', { domain: 'accounts.claveunica.gob.cl' }),
    cookie('synthetic-expired', { expires: Date.now() / 1000 - 60 })]) {
    await expect(profile.saveLogin({ userAgent, cookies: [candidate] }))
      .rejects.toMatchObject({ code: 'EXALAB_SESSION_EXPIRED' });
  }
  await expect(fs.stat(profile.loginFile)).rejects.toMatchObject({ code: 'ENOENT' });
});
