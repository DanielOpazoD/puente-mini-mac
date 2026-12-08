const { existsSync, watchFile, unwatchFile } = require('node:fs');
const { BASE, ExalabError, ExalabHtml, normalizeRut, changed } = require('./exalabHtml');
const { ExalabProfile } = require('./exalabProfile');
const {
  INDEX, CONSULT, WINDOW, PDF_PATH, MAX_PDF_BYTES, withExalabLock,
  validateBridgeSource, sessionExpired, unavailable, responseTooLarge,
} = require('./exalabPortal');

const KEEP_ALIVE_INTERVAL = 4 * 60_000;
const PDF_SIGNATURE = Buffer.from('%PDF-');
const LOGIN_PAGE = /pantallassmo\.php|claveunica\.gob\.cl|clave\s*(?:ú|u|&uacute;|&#250;)nica/i;
const expired = error => error.code === 'EXALAB_SESSION_EXPIRED';
const text = ({ bytes, contentType }) => bytes.toString(/charset\s*=\s*['"]?(?:iso-8859-1|latin-1|windows-1252)/i.test(contentType)
  ? 'latin1' : 'utf8');

class ExalabExtensionService {
  constructor({ profile = new ExalabProfile(), html = new ExalabHtml() } = {}) {
    this.profile = profile;
    this.html = html;
    this.timer = null;
  }

  async request(transport, target, form) {
    const response = await transport(target, form);
    if ((response.status >= 300 && response.status < 400) || response.status === 401 || response.status === 403) throw sessionExpired();
    if (response.status === 413) throw responseTooLarge();
    if (response.status !== 200) throw unavailable();
    return response;
  }

  async readHtml(transport, target, form) {
    const html = text(await this.request(transport, target, form));
    if (target !== INDEX && LOGIN_PAGE.test(html)) throw sessionExpired();
    return html;
  }

  async checkSession(transport) {
    const html = await this.readHtml(transport, INDEX);
    if (!await this.html.hasRut(html)) throw sessionExpired();
    return new Date().toISOString();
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
        if (expired(error) && this.timer === timer) this.stopKeepAlive();
        throw error;
      }
    });
  }

  health() {
    return this.withSession((_transport, sessionCheckedAt) => ({
      ok: true, connected: true, sessionActive: true, service: 'EXALAB Bridge', version: '1.0.0', sessionCheckedAt,
    }));
  }

  async exams(input) {
    const rut = normalizeRut(input);
    return this.withSession(async transport => {
      const rows = await this.html.list(await this.readHtml(transport, CONSULT, { rut }), rut);
      const data = rows.map(({ id, date, time, laboratory, exams, source }) => ({
        id, rut, date, time, laboratory, exams, source: validateBridgeSource(source, id),
      }));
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
      const html = await this.readHtml(transport, WINDOW, { url: source, id, rut: rut.split('-')[0] });
      const url = await this.html.pdfUrl(html);
      const target = url.startsWith(BASE) && url.slice(BASE.length);
      if (!target || !PDF_PATH.test(target)) throw changed();
      const reply = await this.request(transport, target);
      if (reply.bytes.length > MAX_PDF_BYTES) throw responseTooLarge();
      if (!reply.bytes.subarray(0, PDF_SIGNATURE.length).equals(PDF_SIGNATURE)) {
        if (LOGIN_PAGE.test(text(reply))) throw sessionExpired();
        throw changed();
      }
      return reply.bytes;
    });
  }

  armKeepAlive() {
    if (this.timer) return;
    const timer = setTimeout(() => withExalabLock(async () => {
      if (this.timer !== timer) return;
      try {
        await this.profile.withSession(transport => this.checkSession(transport));
      } catch (error) {
        if (expired(error)) {
          if (this.timer === timer) this.stopKeepAlive();
          return;
        }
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
