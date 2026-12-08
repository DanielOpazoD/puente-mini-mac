const { chromium } = require('playwright');

const BASE = 'https://exalab.saludoriente.cl/web_ssmo/';
class ExalabError extends Error {
  constructor(code, message, status = 502) { super(message); this.code = code; this.status = status; }
}
const changed = () => new ExalabError('SOURCE_CHANGED', 'No se pudo verificar la respuesta de Exalab. Abre el visor original.');
const expired = () => new ExalabError('SESSION_REQUIRED', 'Conecta o renueva tu sesión personal de Exalab desde HHR con la extensión activada.', 409);
const normalizeRut = value => {
  const rut = typeof value === 'string' ? value.trim().replace(/\./g, '').toUpperCase() : '';
  const match = /^(\d{1,8})-([0-9K])$/.exec(rut);
  if (!match || Number(match[1]) === 0) throw new ExalabError('INVALID_RUT', 'Exalab requiere un RUT completo con dígito verificador.', 400);
  let sum = 0;
  [...match[1]].reverse().forEach((digit, i) => { sum += Number(digit) * (2 + i % 6); });
  const check = 11 - sum % 11;
  if (match[2] !== (check === 11 ? '0' : check === 10 ? 'K' : String(check))) {
    throw new ExalabError('INVALID_RUT', 'El dígito verificador del RUT no coincide.', 400);
  }
  return rut;
};
const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value + 'T00:00:00Z')) && new Date(value + 'T00:00:00Z').toISOString().startsWith(value);
const validateSource = (value, folio) => {
  let url;
  try { url = new URL(value); } catch { throw changed(); }
  const octets = url.hostname.split('.').map(Number);
  const internal = /^10\.(?:\d{1,3}\.){2}\d{1,3}$/.test(url.hostname) &&
    octets.every(n => n <= 255) && url.pathname.toLowerCase() === '/syslab/detalleexamenes.php';
  const fixed = new Set([
    'localhost/web_ssmo/proactive/getexamen.php',
    'localhost/web_ssmo/controlador/detalleexamenesexalab.php',
    'syslab.calvomackenna.cl/detalleexameneshlcm.php',
  ]);
  if ((!internal && !fixed.has(url.hostname + url.pathname.toLowerCase())) ||
      !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash ||
      (!internal && url.port) || [...url.searchParams.keys()].length !== 1 || url.searchParams.get('id') !== folio) throw changed();
  // A source is only a parameter returned to Exalab, never a network destination.
  return value;
};

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decodeEntities = text => text
  .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
  .replace(/&#x([\da-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
  .replace(/&([a-z]+);/gi, (match, name) => ENTITIES[name.toLowerCase()] ??
    (/^([a-z])(acute|grave|tilde|uml|circ)$/i.test(name) ? name[0] : match));
/**
 * Name of the signed-in Exalab user from the account menu of web_ssmo/index.php: the dropdown toggle
 * that carries a user icon, e.g. «👤 Nombre Apellido ( ) ▾». Null unless exactly one plausible name
 * is found, so callers fail closed. The name never leaves the bridge.
 */
const exalabUserName = html => {
  const toggles = [...String(html).matchAll(/<(a|button)\b([^>]*)>([\s\S]*?)<\/\1>/gi)]
    .filter(([, , attributes, inner]) => /\bclass=["'][^"']*\bdropdown-toggle\b/i.test(attributes) &&
      /\b(?:glyphicon-user|fa-user|bi-person|icon-user)\b/i.test(inner));
  const names = toggles.map(([, , , inner]) => decodeEntities(inner.replace(/<[^>]*>/g, ' '))
    .replace(/\(\s*[^()]*\)\s*$/, '').replace(/\s+/g, ' ').trim())
    .filter(name => name.length <= 120 && /^[\p{L}][\p{L}'.-]*(?: [\p{L}][\p{L}'.-]*)+$/u.test(name));
  return names.length === 1 ? names[0] : null;
};

class ExalabHtml {
  async document(html, operation) {
    this.browserPromise ||= chromium.launch({ headless: true }).catch(error => {
      this.browserPromise = null;
      throw error;
    });
    const browser = await this.browserPromise;
    const context = await browser.newContext({ javaScriptEnabled: false, serviceWorkers: 'block' });
    try {
      await context.route('**/*', route => route.abort());
      const page = await context.newPage();
      await page.setContent(html, { waitUntil: 'domcontentloaded', timeout: 10_000 });
      return await operation(page);
    } finally { await context.close(); }
  }
  async hasRut(html) {
    return this.document(html, async page => await page.locator('#rut').count() > 0);
  }
  async list(html, rut) {
    if (!html.trim()) return [];
    const model = await this.document(html, page => page.evaluate(() => ({
      text: document.body.innerText.replace(/\s+/g, ' ').trim(),
      rows: [...document.querySelectorAll('tr')].map(row => ({
        onclick: row.getAttribute('onclick') || '',
        cells: [...row.querySelectorAll(':scope > td, :scope > th')].map(cell => cell.textContent.replace(/\s+/g, ' ').trim()),
      })),
    })));
    const results = new Map();
    for (const row of model.rows) {
      if (!row.onclick.trimStart().startsWith('ver_ficha_param2(')) continue;
      const match = /^\s*ver_ficha_param2\(\s*(['"])([^'"]+)\1\s*,\s*(\d+)\s*,\s*(\d+)\s*\)\s*;?\s*$/.exec(row.onclick);
      if (!match || row.cells.length < 8) throw changed();
      const [, , source, id, body] = match;
      let rowRut;
      try { rowRut = normalizeRut(row.cells[4]); } catch { throw changed(); }
      if (body !== rut.split('-')[0] || rowRut !== rut || row.cells[1] !== id) throw changed();
      const stamp = /^(\d{2})-(\d{2})-(\d{4})$/.exec(row.cells[2]);
      const date = stamp && `${stamp[3]}-${stamp[2]}-${stamp[1]}`;
      if (!validDate(date) || !/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(row.cells[3])) throw changed();
      validateSource(source, id);
      results.set(source + ':' + id, {
        id, rut, date, time: row.cells[3], patientName: row.cells[5],
        laboratory: row.cells[6], exams: row.cells[7], source,
      });
    }
    if (!results.size) {
      const header = ['Num', 'N Examen', 'Fecha', 'Hora', 'Rut', 'Nombre', 'Laboratorio/Procedencia', 'Examenes'];
      if (model.rows.length !== 1 || JSON.stringify(model.rows[0].cells) !== JSON.stringify(header) ||
          model.text !== 'Folios Asociados ' + header.join(' ')) throw changed();
    }
    return [...results.values()];
  }
  async pdfUrl(html) {
    const paths = await this.document(html, page => page.evaluate(() =>
      [...document.querySelectorAll('object[data], iframe[src], embed[src]')].map(el => el.getAttribute(el.tagName === 'OBJECT' ? 'data' : 'src'))));
    if (paths.length !== 1) throw changed();
    const url = new URL(paths[0], BASE);
    if (url.origin !== new URL(BASE).origin || url.username || url.password || url.search || url.hash ||
        !/^\/web_ssmo\/pdf\/[A-Za-z0-9_-]+\.pdf$/.test(url.pathname)) throw changed();
    return url.href;
  }
  async close() { if (this.browserPromise) await (await this.browserPromise).close(); this.browserPromise = null; }
}
module.exports = { BASE, ExalabError, ExalabHtml, exalabUserName, normalizeRut, validDate, validateSource, changed, expired };
