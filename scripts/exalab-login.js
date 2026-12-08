const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { existsSync } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');
const { BASE } = require('../services/exalabHtml');
const { INDEX } = require('../services/exalabPortal');
const { PROFILE_DIRECTORY, READY_FILE, createProfileRelay } = require('../services/exalabProfile');

const MAC_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const prepareProfile = async () => {
  await fs.mkdir(PROFILE_DIRECTORY, { mode: 0o700, recursive: true });
  const directory = await fs.lstat(PROFILE_DIRECTORY);
  if (!directory.isDirectory() || directory.uid !== process.getuid()) throw new Error('Perfil local inválido.');
  await fs.chmod(PROFILE_DIRECTORY, 0o700);
  const browserProfile = path.join(PROFILE_DIRECTORY, 'chromium');
  const preferences = path.join(browserProfile, 'Default', 'Preferences');
  await fs.mkdir(path.dirname(preferences), { recursive: true });
  try {
    await fs.writeFile(preferences, JSON.stringify({
      credentials_enable_service: false,
      credentials_enable_autosignin: false,
      profile: { password_manager_enabled: false },
      autofill: { profile_enabled: false },
    }), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  return browserProfile;
};

const isExalabIndex = url => [BASE, BASE + INDEX].includes(url.split(/[?#]/, 1)[0]);

async function main() {
  process.umask(0o077);
  const channel = process.platform === 'darwin' && existsSync(MAC_CHROME) ? 'chrome' : undefined;
  const context = await chromium.launchPersistentContext(await prepareProfile(), {
    channel, headless: false, viewport: null, chromiumSandbox: true,
  });
  const browserClosed = once(context, 'close');
  const relay = createProfileRelay(context.request);
  const socketName = 's-' + randomBytes(6).toString('hex');
  const socketPath = path.join(PROFILE_DIRECTORY, socketName);
  try {
    relay.listen(socketPath);
    await once(relay, 'listening');
    await fs.chmod(socketPath, 0o600);
    const observe = page => {
      const check = async () => {
        if (!isExalabIndex(page.url())) return;
        try {
          await page.locator('#rut').waitFor({ state: 'attached', timeout: 20_000 });
          if (!isExalabIndex(page.url())) return;
          const pending = path.join(PROFILE_DIRECTORY, 'ready-' + randomBytes(6).toString('hex'));
          await fs.writeFile(pending, socketName, { mode: 0o600, flag: 'wx' });
          await fs.rename(pending, READY_FILE);
        } catch { /* The browser remains available for manual login. */ }
      };
      page.on('domcontentloaded', check);
      void check();
    };
    context.on('page', observe);
    context.pages().forEach(observe);
    const page = context.pages()[0] || await context.newPage();
    console.log('Inicia sesión manualmente en Exalab. Deja abierto este navegador para usar el puente.');
    await page.goto(BASE + INDEX, { waitUntil: 'domcontentloaded', timeout: 25_000 }).catch(() => {});
    await browserClosed;
  } finally {
    await context.close().catch(() => {});
    if (relay.listening) {
      const closed = once(relay, 'close');
      relay.close();
      relay.closeAllConnections();
      await closed;
    }
  }
}

main().catch(() => {
  console.error('No se pudo abrir el perfil de Exalab. Comprueba que Chrome o Chromium esté instalado y que el perfil esté libre.');
  process.exitCode = 1;
});
