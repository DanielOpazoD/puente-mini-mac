const { once } = require('node:events');
const { existsSync } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');
const { BASE } = require('../services/exalabHtml');
const { INDEX, CONSULT, WINDOW } = require('../services/exalabPortal');
const { ExalabProfile } = require('../services/exalabProfile');

const MAC_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const prepareProfile = async profile => {
  await profile.prepareDirectory();
  const browserProfile = path.join(profile.directory, 'chromium');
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
const cookieUrls = [INDEX, CONSULT, WINDOW, 'pdf/'].map(target => BASE + target);

async function main() {
  process.umask(0o077);
  const profile = new ExalabProfile();
  const channel = process.platform === 'darwin' && existsSync(MAC_CHROME) ? 'chrome' : undefined;
  const context = await chromium.launchPersistentContext(await prepareProfile(profile), {
    channel, headless: false, viewport: null, chromiumSandbox: true,
  });
  const browserClosed = once(context, 'close');
  try {
    const observe = page => {
      let navigation = 0;
      const check = async () => {
        const observed = ++navigation;
        if (!isExalabIndex(page.url())) return;
        try {
          await page.locator('#rut').waitFor({ state: 'attached', timeout: 20_000 });
          const cookies = await context.cookies(cookieUrls);
          const userAgent = await page.evaluate(() => navigator.userAgent);
          if (observed !== navigation || !isExalabIndex(page.url())) return;
          await profile.saveLogin({ cookies, userAgent });
          console.log('Sesión de Exalab guardada para el puente.');
        } catch { /* The browser remains available for manual login. */ }
      };
      page.on('domcontentloaded', check);
    };
    context.on('page', observe);
    context.pages().forEach(observe);
    const page = context.pages()[0] || await context.newPage();
    console.log('Inicia sesión manualmente en Exalab. El puente guardará la sesión cuando aparezca Consulta Exámenes.');
    await page.goto(BASE + INDEX, { waitUntil: 'domcontentloaded', timeout: 25_000 }).catch(() => {});
    await browserClosed;
  } finally {
    await context.close().catch(() => {});
  }
}

main().catch(() => {
  console.error('No se pudo abrir el perfil de Exalab. Comprueba que Chrome o Chromium esté instalado y que el perfil esté libre.');
  process.exitCode = 1;
});
