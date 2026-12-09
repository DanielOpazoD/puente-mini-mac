const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
const { constants } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { request } = require('playwright');
const { BASE, ExalabError } = require('./exalabHtml');
const { requestPortal, sessionExpired, unavailable } = require('./exalabPortal');

const PROFILE_DIRECTORY = path.join(__dirname, '..', '.exalab-profile');
const PORTAL_HOST = new URL(BASE).hostname;
const COOKIE_DOMAINS = new Set([PORTAL_HOST, PORTAL_HOST.slice(PORTAL_HOST.indexOf('.') + 1)]);

const portalCookies = cookies => (Array.isArray(cookies) ? cookies : [])
  .filter(cookie => cookie && typeof cookie.name === 'string' && typeof cookie.value === 'string' &&
    typeof cookie.domain === 'string' && COOKIE_DOMAINS.has(cookie.domain.toLowerCase().replace(/^\./, '')) &&
    typeof cookie.path === 'string' && cookie.path.startsWith('/') &&
    (cookie.expires === undefined || cookie.expires === -1 || cookie.expires > Date.now() / 1000))
  .map(({ name, value, domain, path, expires = -1, httpOnly, secure, sameSite }) =>
    ({ name, value, domain, path, expires, httpOnly, secure, sameSite }));
const hasSession = cookies => cookies.some(cookie => cookie.name === 'PHPSESSID' && cookie.value);

async function readPrivate(file) {
  const fd = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await fd.stat();
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o600) throw unavailable();
    return await fd.readFile();
  } finally { await fd.close(); }
}

async function writePrivate(file, bytes, exclusive = false) {
  const temporary = file + '.' + randomBytes(8).toString('hex');
  const fd = await fs.open(temporary, 'wx', 0o600);
  try {
    try {
      await fd.writeFile(bytes);
      await fd.sync();
    } finally { await fd.close(); }
    if (exclusive) await fs.link(temporary, file);
    else await fs.rename(temporary, file);
  } finally {
    await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

async function readRecord(file, key) {
  let bytes;
  try { bytes = await readPrivate(file); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    cipher.setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8'));
  } catch {
    return null;
  }
}

async function writeRecord(file, key, value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const payload = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  await writePrivate(file, Buffer.concat([iv, cipher.getAuthTag(), payload]));
}

class ExalabProfile {
  constructor({ directory = PROFILE_DIRECTORY, createContext = options => request.newContext(options) } = {}) {
    this.directory = directory;
    this.loginFile = path.join(directory, 'login.bin');
    this.stateFile = path.join(directory, 'session.bin');
    this.keyFile = path.join(directory, 'session.key');
    this.createContext = createContext;
  }

  async prepareDirectory() {
    await fs.mkdir(this.directory, { mode: 0o700, recursive: true });
    const info = await fs.lstat(this.directory);
    if (!info.isDirectory() || info.uid !== process.getuid()) throw unavailable();
    await fs.chmod(this.directory, 0o700);
  }

  async readKey(create = false) {
    let key;
    try { key = await readPrivate(this.keyFile); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (!create) throw sessionExpired();
      try { await writePrivate(this.keyFile, randomBytes(32), true); }
      catch (createError) { if (createError.code !== 'EEXIST') throw createError; }
      key = await readPrivate(this.keyFile);
    }
    if (key.length !== 32) throw unavailable();
    return key;
  }

  // Interactive browser login and verified extension session sync write the login snapshot.
  // Express writes a separate update tagged with its generation, so a slow response cannot undo a newer login.
  async saveLogin({ cookies, userAgent }) {
    const scoped = portalCookies(cookies);
    if (!hasSession(scoped)) throw sessionExpired();
    if (typeof userAgent !== 'string' || !userAgent || userAgent.length > 1024 || /[\r\n]/.test(userAgent)) {
      throw unavailable();
    }
    await this.prepareDirectory();
    const login = { generation: randomBytes(16).toString('hex'), userAgent, cookies: scoped };
    await writeRecord(this.loginFile, await this.readKey(true), login);
  }

  // Validates a candidate session against Exalab before touching disk so an expired
  // or invalid sync payload never overwrites an existing active session.
  async verifyAndSaveLogin({ cookies, userAgent }, verify) {
    const scoped = portalCookies(cookies);
    if (!hasSession(scoped)) throw sessionExpired('cookie_ausente');
    if (typeof userAgent !== 'string' || !userAgent || userAgent.length > 1024 || /[\r\n]/.test(userAgent)) {
      throw unavailable();
    }
    let context;
    try {
      context = await this.createContext({ userAgent, storageState: { cookies: scoped, origins: [] } });
    } catch (error) {
      if (error instanceof ExalabError) throw error;
      throw unavailable();
    }
    try {
      const result = await verify((target, form) => requestPortal(context, target, form));
      const refreshed = portalCookies((await context.storageState()).cookies);
      await this.saveLogin({ cookies: hasSession(refreshed) ? refreshed : scoped, userAgent });
      return result;
    } finally {
      await context.dispose().catch(() => {});
    }
  }

  async withSession(operation) {
    let key, login, context;
    try {
      key = await this.readKey();
      login = await readRecord(this.loginFile, key);
      if (!login?.generation) throw sessionExpired();
      const update = await readRecord(this.stateFile, key);
      const active = update?.generation === login.generation ? update : login;
      const cookies = portalCookies(active.cookies);
      if (active.expired) throw sessionExpired(active.reason || 'caducidad_anterior');
      if (!hasSession(cookies)) throw sessionExpired('cookie_ausente');
      context = await this.createContext({ userAgent: login.userAgent, storageState: { cookies, origins: [] } });
    } catch (error) {
      if (error instanceof ExalabError) throw error;
      throw unavailable();
    }

    let result, failure;
    try {
      result = await operation((target, form) => requestPortal(context, target, form));
    } catch (error) { failure = error; }

    try {
      const generation = login.generation;
      const cookies = portalCookies((await context.storageState()).cookies);
      if (!hasSession(cookies) && failure?.code !== 'EXALAB_SESSION_EXPIRED') failure = sessionExpired('cookie_ausente');
      const updated = failure?.code === 'EXALAB_SESSION_EXPIRED'
        ? { generation, expired: true, reason: failure.reason }
        : { generation, cookies };
      await writeRecord(this.stateFile, key, updated);
    } catch {
      if (!failure) failure = unavailable();
    } finally { await context.dispose().catch(() => {}); }
    if (failure) throw failure;
    return result;
  }
}

module.exports = { ExalabProfile, PROFILE_DIRECTORY };
