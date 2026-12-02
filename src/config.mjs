// Settings for the local server. Adobe keys come from environment variables, which can be set by:
//   1. the MCP client (Claude Desktop extension settings, or "env" in an MCP config), which wins;
//   2. a .env file: --env-file / LIGHTROOM_MCP_ENV, then ./.env, then the package folder's .env,
//      then the data folder's .env. A value already set is never overwritten.
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Minimal .env parser: KEY=VALUE, optional quotes, # comments. No variable expansion.
export function parseEnv(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2];
    const quoted = /^(['"])(.*)\1$/.exec(value);
    if (quoted) value = quoted[2];
    else value = value.replace(/\s+#.*$/, '').trim();
    out[m[1]] = value;
  }
  return out;
}

export function defaultHome(env = process.env) {
  if (env.LIGHTROOM_MCP_HOME) return resolve(env.LIGHTROOM_MCP_HOME);
  if (process.platform === 'win32' && env.APPDATA) return join(env.APPDATA, 'lightroom-mcp');
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'lightroom-mcp');
}

// Loads .env files into `env` without overriding values that are already set (empty counts as unset,
// because MCP clients pass empty strings for optional settings left blank). Returns the files read.
export function loadEnvFiles(env = process.env, { envFile = null, cwd = process.cwd() } = {}) {
  const candidates = [envFile, env.LIGHTROOM_MCP_ENV, join(cwd, '.env'), join(PACKAGE_ROOT, '.env'), join(defaultHome(env), '.env')]
    .filter(Boolean)
    .map((p) => resolve(p));
  const loaded = [];
  for (const file of [...new Set(candidates)]) {
    if (!existsSync(file)) continue;
    for (const [k, v] of Object.entries(parseEnv(readFileSync(file, 'utf8')))) {
      if (env[k] === undefined || env[k] === '') env[k] = v;
    }
    loaded.push(file);
  }
  return loaded;
}

export function loadConfig(env = process.env) {
  const redirectUri = env.ADOBE_REDIRECT_URI || 'http://localhost:8787/callback';
  let redirect;
  try {
    redirect = new URL(redirectUri);
  } catch {
    throw new Error(`ADOBE_REDIRECT_URI is not a valid URL: ${redirectUri}`);
  }
  const home = defaultHome(env);
  return {
    clientId: (env.ADOBE_CLIENT_ID || '').trim(),
    clientSecret: (env.ADOBE_CLIENT_SECRET || '').trim() || null,
    redirectUri,
    // The local sign-in page listens on the redirect URI's port, on 127.0.0.1 only.
    loginPort: Number(redirect.port) || (redirect.protocol === 'https:' ? 443 : 80),
    scopes: env.LR_SCOPES || 'openid,AdobeID,lr_partner_apis,lr_partner_rendition_apis',
    imsBase: env.IMS_BASE_URL || 'https://ims-na1.adobelogin.com',
    lrBase: env.LR_BASE_URL || 'https://lr.adobe.io',
    home,
    tokenFile: join(home, 'tokens.json'),
    dbFile: env.LIGHTROOM_MCP_DB || join(home, 'library.db'),
    syncPageBudget: Number(env.SYNC_PAGE_BUDGET) || undefined,
  };
}

export const MISSING_KEYS =
  'Adobe API keys are not set. Put ADOBE_CLIENT_ID (the "Client ID" / API key from Adobe Developer Console) and ADOBE_CLIENT_SECRET in a .env file (see .env.example), or in the extension settings in Claude Desktop.';
