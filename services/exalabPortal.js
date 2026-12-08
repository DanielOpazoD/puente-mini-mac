const { ExalabError, changed, validateSource } = require('./exalabHtml');

const INDEX = 'index.php';
const CONSULT = 'controlador/consulta.php';
const WINDOW = 'controlador/ventana.php';
const PDF_PATH = /^pdf\/[A-Za-z0-9_-]+\.pdf$/;
const MAX_PDF_BYTES = 12 * 1024 * 1024;
const MAX_HTML_BYTES = 8 * 1024 * 1024;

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

const sessionExpired = () => new ExalabError('EXALAB_SESSION_EXPIRED',
  'Renueva tu sesión de Exalab con npm run exalab-login e inicia sesión manualmente.', 503);
const unavailable = () => new ExalabError('EXALAB_UNAVAILABLE', 'No se pudo conectar con Exalab.', 503);
const responseTooLarge = () => new ExalabError('EXALAB_RESPONSE_TOO_LARGE', 'La respuesta de Exalab excede el límite permitido.');

module.exports = {
  INDEX, CONSULT, WINDOW, PDF_PATH, MAX_PDF_BYTES, MAX_HTML_BYTES,
  withExalabLock, validateBridgeSource, sessionExpired, unavailable, responseTooLarge,
};
