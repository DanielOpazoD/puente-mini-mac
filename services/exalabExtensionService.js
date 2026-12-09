const { existsSync, watchFile, unwatchFile } = require('node:fs');
const { BASE, ExalabError, ExalabHtml, normalizeRut, changed } = require('./exalabHtml');
const { ExalabProfile } = require('./exalabProfile');
const logger = require('../utils/logger');
const {
  INDEX, CONSULT, WINDOW, PDF_PATH, MAX_PDF_BYTES, withExalabLock,
  validateBridgeSource, sessionExpired, unavailable, responseTooLarge,
} = require('./exalabPortal');

const KEEP_ALIVE_INTERVAL = 4 * 60_000;
const PDF_SIGNATURE = Buffer.from('%PDF-');
const DEFAULT_SYNC_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SYNC_COOKIE_NAMES = new Set(['PHPSESSID', 'cf_clearance']);
const PORTAL_HOST = new URL(BASE).hostname;
const PORTAL_PARENT_DOMAIN = PORTAL_HOST.slice(PORTAL_HOST.indexOf('.') + 1);
const invalidSyncRequest = () => new ExalabError(
  'EXALAB_INVALID_REQUEST',
  'Las cookies o el formato de la sesión de Exalab no son válidos.',
  400,
);
const normalizeSyncPayload = input => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalidSyncRequest();
  if (!Array.isArray(input.cookies) || input.cookies.length < 1 || input.cookies.length > 2) throw invalidSyncRequest();
  let userAgent = DEFAULT_SYNC_USER_AGENT;
  if (input.userAgent !== undefined && input.userAgent !== '') {
    if (typeof input.userAgent !== 'string' || input.userAgent.length > 1024 || /[\r\n]/.test(input.userAgent)) {
      throw invalidSyncRequest();
    }
    userAgent = input.userAgent.trim() || DEFAULT_SYNC_USER_AGENT;
  }
  const seen = new Set();
  const cookies = [];
  for (const item of input.cookies) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw invalidSyncRequest();
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    const value = typeof item.value === 'string' ? item.value.trim() : '';
    const rawDomain = typeof item.domain === 'string' ? item.domain.trim().toLowerCase().replace(/^\./, '') : '';
    const allowedDomains = name === 'cf_clearance' ? [PORTAL_HOST, PORTAL_PARENT_DOMAIN] : [PORTAL_HOST];
    if (!SYNC_COOKIE_NAMES.has(name) || seen.has(name) || !allowedDomains.includes(rawDomain)) {
      throw invalidSyncRequest();
    }
    if (!value || value.length > 8192 || /[\r\n;]/.test(value)) throw invalidSyncRequest();
    let cookiePath = '/';
    if (item.path !== undefined) {
      if (typeof item.path !== 'string' || !item.path.startsWith('/') || /[\r\n;]/.test(item.path)) {
        throw invalidSyncRequest();
      }
      cookiePath = item.path;
    }
    let expires = -1;
    if (item.expires !== undefined && item.expires !== -1) {
      if (typeof item.expires !== 'number' || !Number.isFinite(item.expires) || item.expires <= Date.now() / 1000) {
        throw invalidSyncRequest();
      }
      expires = item.expires;
    }
    seen.add(name);
    cookies.push({
      name, value, domain: rawDomain, path: cookiePath, expires,
      httpOnly: name === 'PHPSESSID', secure: true, sameSite: 'Lax',
    });
  }
  if (!seen.has('PHPSESSID')) throw invalidSyncRequest();
  return { cookies, userAgent };
};
const LOGIN_PAGE = /pantallassmo\.php|accounts\.claveunica\.gob\.cl\/(?:accounts\/login|openid\/authorize)|iniciar\s+sesi[oó]n\s+con\s+clave\s*(?:ú|u|&uacute;|&#250;|&#xfa;)nica|>\s*clave\s*(?:ú|u|&uacute;|&#250;|&#xfa;)nica\s*</i;
const expired = error => error.code === 'EXALAB_SESSION_EXPIRED';
const text = ({ bytes, contentType }) => bytes.toString(/charset\s*=\s*['"]?(?:iso-8859-1|latin-1|windows-1252)/i.test(contentType)
  ? 'latin1' : 'utf8');
const authenticatedHtml = reply => {
  const html = text(reply);
  if (LOGIN_PAGE.test(html)) throw sessionExpired('pantalla_ingreso');
  return html;
};
const logPortalReply = (target, { status, bytes }, outcome) => {
  logger.info(`Exalab ${target} http=${status} bytes=${bytes.length} resultado=${outcome}`);
};

class ExalabExtensionService {
  constructor({ profile = new ExalabProfile(), html = new ExalabHtml() } = {}) {
    this.profile = profile;
    this.html = html;
    this.timer = null;
  }

  async request(transport, target, form) {
    const response = await transport(target, form);
    const reason = response.loginRedirect ? 'redireccion_ingreso' : response.status === 401 ? 'http_401' : null;
    if (target === INDEX && response.status !== 200) {
      logPortalReply(INDEX, response, reason || 'respuesta_inconclusa');
    }
    if (reason) throw sessionExpired(reason);
    if (response.status === 413) throw responseTooLarge();
    if (response.status !== 200) throw unavailable();
    return response;
  }

  async checkSession(transport) {
    const response = await this.request(transport, INDEX);
    const html = text(response);
    if (html.trim() && await this.html.hasRut(html)) return new Date().toISOString();
    if (LOGIN_PAGE.test(html)) {
      logPortalReply(INDEX, response, 'pantalla_ingreso');
      throw sessionExpired('pantalla_ingreso');
    }
    logPortalReply(INDEX, response, html.trim() ? 'sin_buscador' : 'vacio');
    throw unavailable();
  }

  withSession(operation) {
    return withExalabLock(async () => {
      const timer = this.timer;
      try {
        const result = await this.profile.withSession(async transport =>
          operation(transport, await this.checkSession(transport)));
        this.armKeepAlive();
        return result;
      } catch (error) {
        if (expired(error)) {
          if (this.timer === timer) this.stopKeepAlive();
        } else this.armKeepAlive();
        throw error;
      }
    });
  }

  health() {
    return this.withSession((_transport, sessionCheckedAt) => ({
      ok: true, connected: true, sessionActive: true, service: 'EXALAB Bridge', version: '1.0.0', sessionCheckedAt,
    }));
  }

  syncSession(input) {
    const candidate = normalizeSyncPayload(input);
    return withExalabLock(async () => {
      try {
        const sessionCheckedAt = await this.profile.verifyAndSaveLogin(
          candidate,
          transport => this.checkSession(transport),
        );
        this.stopKeepAlive();
        this.armKeepAlive();
        logger.info('Exalab session/sync resultado=activa');
        return {
          ok: true, connected: true, sessionActive: true,
          service: 'EXALAB Bridge', version: '1.0.0', sessionCheckedAt,
        };
      } catch (error) {
        if (expired(error)) {
          logger.info(`Exalab session/sync resultado=vencida motivo=${error.reason || 'pantalla_ingreso'}`);
          throw Object.assign(
            new ExalabError(
              'EXALAB_SESSION_EXPIRED',
              'La sesión de Exalab enviada ya caducó. Inicia sesión con ClaveÚnica e intenta nuevamente.',
              503,
            ),
            { reason: error.reason },
          );
        }
        throw error;
      }
    });
  }

  async exams(input) {
    const rut = normalizeRut(input);
    return this.withSession(async transport => {
      const reply = await this.request(transport, CONSULT, { rut });
      const html = authenticatedHtml(reply);
      if (!html.trim()) {
        logPortalReply('consulta.php', reply, 'vacio');
        throw new ExalabError('EXALAB_EMPTY_RESPONSE',
          'Exalab devolvió una respuesta vacía. Verifica ese caso en el portal de Exalab.');
      }
      const rows = await this.html.list(html, rut);
      const data = rows.map(({ id, date, time, laboratory, exams, source }) => ({
        id, rut, date, time, laboratory, exams, source: validateBridgeSource(source, id),
      }));
      logPortalReply('consulta.php', reply, rows.length ? 'tabla_con_filas' : 'tabla_sin_filas');
      return { ok: true, rut, data };
    });
  }

  async pdf(input) {
    const rut = normalizeRut(input?.rut);
    const id = typeof input?.id === 'number' && Number.isSafeInteger(input.id) ? String(input.id) : input?.id;
    let source;
    try {
      if (typeof id !== 'string') throw changed();
      source = validateBridgeSource(input?.source, id);
    } catch {
      throw new ExalabError('EXALAB_INVALID_SOURCE', 'El origen o el folio del PDF no es válido.', 400);
    }
    return this.withSession(async transport => {
      const viewer = await this.request(transport, WINDOW, { url: source, id, rut: rut.split('-')[0] });
      const url = await this.html.pdfUrl(authenticatedHtml(viewer));
      const target = url.startsWith(BASE) && url.slice(BASE.length);
      if (!target || !PDF_PATH.test(target)) throw changed();
      const reply = await this.request(transport, target);
      if (reply.bytes.length > MAX_PDF_BYTES) throw responseTooLarge();
      if (!reply.bytes.subarray(0, PDF_SIGNATURE.length).equals(PDF_SIGNATURE)) {
        if (LOGIN_PAGE.test(text(reply))) throw sessionExpired('pantalla_ingreso');
        throw changed();
      }
      logPortalReply('ventana.php', viewer, 'visor_pdf');
      logPortalReply('pdf', reply, 'firma_pdf_valida');
      return reply.bytes;
    });
  }

  armKeepAlive() {
    if (this.timer) return;
    const timer = setTimeout(() => withExalabLock(async () => {
      if (this.timer !== timer) return;
      try {
        await this.profile.withSession(transport => this.checkSession(transport));
        logger.info('Exalab keep-alive resultado=activa');
      } catch (error) {
        if (expired(error)) {
          logger.info(`Exalab keep-alive resultado=vencida motivo=${error.reason || 'caducidad_anterior'}`);
          if (this.timer === timer) this.stopKeepAlive();
          return;
        }
        logger.info('Exalab keep-alive resultado=inconclusa');
      }
      if (this.timer === timer) {
        this.timer = null;
        this.armKeepAlive();
      }
    }), KEEP_ALIVE_INTERVAL);
    this.timer = timer.unref();
  }

  stopKeepAlive() {
    clearTimeout(this.timer);
    this.timer = null;
  }

  startKeepAlive() {
    if (this.profileChanged) return;
    this.profileChanged = current => {
      this.stopKeepAlive();
      if (current.isFile()) this.armKeepAlive();
    };
    watchFile(this.profile.loginFile, { persistent: false, interval: 5_000 }, this.profileChanged);
    if (existsSync(this.profile.loginFile)) this.armKeepAlive();
  }

  async close() {
    if (this.profileChanged) unwatchFile(this.profile.loginFile, this.profileChanged);
    this.profileChanged = null;
    this.stopKeepAlive();
    await this.html.close?.();
  }
}

module.exports = { ExalabExtensionService, KEEP_ALIVE_INTERVAL };
