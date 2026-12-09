const http = require('node:http');
const { once } = require('node:events');
const { request } = require('playwright');
const { BASE } = require('../services/exalabHtml');
const { INDEX, CONSULT, WINDOW, requestPortal } = require('../services/exalabPortal');

test('los POST llegan con los encabezados de AJAX y el formulario UTF-8 exacto', async () => {
  const received = [];
  const server = http.createServer(async (incoming, reply) => {
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    const headers = incoming.headers;
    received.push({
      path: incoming.url,
      method: incoming.method,
      contentType: headers['content-type'],
      origin: headers.origin,
      referer: headers.referer,
      requestedWith: headers['x-requested-with'],
      cookieNames: (headers.cookie || '').split(';').map(item => item.trim().split('=', 1)[0]).filter(Boolean).sort(),
      body: Buffer.concat(chunks).toString('utf8'),
    });
    reply.end('<input id="rut">');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = 'http://127.0.0.1:' + server.address().port;
  const cookieNames = ['PHPSESSID', 'cf_clearance'];
  let browserRequest;
  try {
    browserRequest = await request.newContext({ storageState: {
      origins: [],
      cookies: cookieNames.map(name => ({
        name, value: 'synthetic-fixture', domain: '127.0.0.1', path: '/', expires: -1,
        secure: false, httpOnly: true, sameSite: 'Lax',
      })),
    } });
    const mirrored = { fetch: (url, options) => browserRequest.fetch(address + new URL(url).pathname, options) };
    await requestPortal(mirrored, INDEX);
    await requestPortal(mirrored, CONSULT, { rut: 'sintético + &' });
    await requestPortal(mirrored, WINDOW, {
      url: 'http://localhost/web_ssmo/proactive/getexamen.php?id=42', id: '42', rut: 'sintético',
    });

    const common = { referer: BASE + INDEX, cookieNames };
    const ajax = { ...common, method: 'POST', contentType: 'application/x-www-form-urlencoded; charset=UTF-8',
      origin: new URL(BASE).origin, requestedWith: 'XMLHttpRequest' };
    expect(received).toEqual([
      { ...common, path: '/web_ssmo/index.php', method: 'GET', body: '' },
      { ...ajax, path: '/web_ssmo/controlador/consulta.php', body: 'rut=sint%C3%A9tico+%2B+%26' },
      { ...ajax, path: '/web_ssmo/controlador/ventana.php',
        body: 'url=http%3A%2F%2Flocalhost%2Fweb_ssmo%2Fproactive%2Fgetexamen.php%3Fid%3D42&id=42&rut=sint%C3%A9tico' },
    ]);
  } finally {
    await browserRequest?.dispose();
    await new Promise(resolve => server.close(resolve));
  }
});
