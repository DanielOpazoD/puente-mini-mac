const { readFile } = require('node:fs/promises');
const path = require('node:path');
const dotenv = require('dotenv');

const envFile = path.resolve('.env');
const fileEnv = {};
dotenv.config({ path: envFile, quiet: true, processEnv: fileEnv });
delete fileEnv.EXALAB_EXTENSION_TOKEN;
dotenv.populate(process.env, fileEnv);

const decodeEnv = (encoded, plain) => encoded === undefined
  ? plain || '' : Buffer.from(encoded, 'base64').toString('utf8');

module.exports = {
  host: process.env.HOST || '127.0.0.1',
  port: process.env.PORT || 3100,
  apiToken: decodeEnv(process.env.SYSLAB_API_TOKEN_BASE64, process.env.SYSLAB_API_TOKEN),
  async readExalabExtensionToken() {
    if (process.env.EXALAB_EXTENSION_TOKEN !== undefined) return process.env.EXALAB_EXTENSION_TOKEN;
    try {
      // Reading the file here allows key rotation without restarting the browser session.
      return dotenv.parse(await readFile(envFile)).EXALAB_EXTENSION_TOKEN || '';
    } catch {
      return '';
    }
  },
  syslab: {
    baseUrl: process.env.SYSLAB_BASE_URL || 'http://10.4.69.90/syslab/',
    user: decodeEnv(process.env.SYSLAB_USER_BASE64, process.env.SYSLAB_USER),
    pass: decodeEnv(process.env.SYSLAB_PASS_BASE64, process.env.SYSLAB_PASS)
  }
};
