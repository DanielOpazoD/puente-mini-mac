const { BASE, ExalabError, changed, validateSource } = require('./exalabHtml');

const INDEX = 'index.php';
const CONSULT = 'controlador/consulta.php';
const WINDOW = 'controlador/ventana.php';
const PDF_PATH = /^pdf\/[A-Za-z0-9_-]+\.pdf$/;
const MAX_PDF_BYTES = 12 * 1024 * 1024;
const MAX_HTML_BYTES = 8 * 1024 * 1024;
const PORTAL_TIMEOUT = 25_000;
const PORTAL_ORIGIN = new URL(BASE).origin;
const EXPIRATION_REASONS = new Set([
  'sin_sesion_guardada', 'cookie_ausente', 'redireccion_ingreso', 'http_401', 'pantalla_ingreso', 'caducidad_anterior',
]);

let pending = Promise.resolve();
const withExalabLock = operation => {
  const run = pending.then(operation);
  pending = run.catch(() => {});
  return run;
};

const validateBridgeSource = (source, id) => {
  if (typeof source !== 'string' || !/^\d+$/.test(id)) throw changed();
  validateSource(source, id);
  const { protocol, hostname, pathname } = new URL(source);
  // Reject spellings that URL parsers might interpret differently, including alternate IPs and ports.
  if (source !== `${protocol}//${hostname}${pathname}?id=${id}` || pathname !== pathname.toLowerCase()) throw changed();
  return source;
};

const sessionExpired = (reason = 'sin_sesion_guardada') => Object.assign(
  new ExalabError('EXALAB_SESSION_EXPIRED',
    'Renueva tu sesión de Exalab con npm run exalab-login e inicia sesión manualmente.', 503),
  { reason: EXPIRATION_REASONS.has(reason) ? reason : 'caducidad_anterior' },
);
const unavailable = () => new ExalabError('EXALAB_UNAVAILABLE', 'No se pudo conectar con Exalab.', 503);
const responseTooLarge = () => new ExalabError('EXALAB_RESPONSE_TOO_LARGE', 'La respuesta de Exalab excede el límite permitido.');

const isLoginRedirect = (location, url) => {
  if (!location) return false;
  try {
    const target = new URL(location, url);
    return target.protocol === 'https:' && (
      target.hostname === 'claveunica.gob.cl' || target.hostname.endsWith('.claveunica.gob.cl') ||
      (target.origin === PORTAL_ORIGIN && target.pathname.startsWith('/web_ssmo/') &&
        target.pathname.endsWith('/pantallassmo.php'))
    );
  } catch {
    return false;
  }
};

const requestPortal = async (context, target, form) => {
  if (form ? target !== CONSULT && target !== WINDOW : target !== INDEX && !PDF_PATH.test(target)) throw changed();
  let result;
  try {
    const url = BASE + target;
    result = await context.fetch(url, {
      method: form ? 'POST' : 'GET', form, maxRedirects: 0, timeout: PORTAL_TIMEOUT,
      headers: { Referer: BASE + INDEX, ...(form ? {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        Origin: PORTAL_ORIGIN,
        'X-Requested-With': 'XMLHttpRequest',
      } : {}) },
    });
    const status = result.status();
    const headers = result.headers();
    if (!result.ok()) return {
      status, contentType: '', bytes: Buffer.alloc(0),
      loginRedirect: status >= 300 && status < 400 && isLoginRedirect(headers.location, url),
    };
    const limit = PDF_PATH.test(target) ? MAX_PDF_BYTES : MAX_HTML_BYTES;
    if (Number(headers['content-length']) > limit) throw responseTooLarge();
    const bytes = await result.body();
    if (bytes.length > limit) throw responseTooLarge();
    return { status, contentType: headers['content-type'] || '', bytes };
  } catch (error) {
    if (error instanceof ExalabError) throw error;
    throw unavailable();
  } finally {
    await result?.dispose().catch(() => {});
  }
};

module.exports = {
  INDEX, CONSULT, WINDOW, PDF_PATH, MAX_PDF_BYTES, MAX_HTML_BYTES,
  withExalabLock, validateBridgeSource, sessionExpired, unavailable, responseTooLarge, requestPortal,
};
