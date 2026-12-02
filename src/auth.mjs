// Adobe sign-in for the local server.
//  - Keys (Client ID, Client Secret) come from the environment / .env (see config.mjs).
//  - Tokens are saved to <home>/tokens.json, readable only by your user account (mode 600).
//  - Sign-in runs a small page on 127.0.0.1 at the redirect URI's port. Adobe sends the browser back
//    to the redirect URI; if that cannot reach the page (for example an https:// redirect URI), the
//    user pastes the address from the browser into the page instead. The `state` check covers both.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { MISSING_KEYS } from './config.mjs';

const SAFETY_MARGIN_MS = 60_000;
const LOGIN_TIMEOUT_MS = 15 * 60_000;

export const NOT_CONNECTED =
  'Not signed in to Adobe yet. Call the lightroom_connect tool and open the link it returns, or run `npx lightroom-mcp login` in a terminal.';

export class NotConnectedError extends Error {
  constructor(message = NOT_CONNECTED) {
    super(message);
    this.name = 'NotConnectedError';
  }
}

// ---------- token file ----------

export function readTokens(cfg) {
  try {
    return JSON.parse(readFileSync(cfg.tokenFile, 'utf8'));
  } catch {
    return null;
  }
}

export function saveTokens(cfg, tokens) {
  mkdirSync(dirname(cfg.tokenFile), { recursive: true, mode: 0o700 });
  const tmp = `${cfg.tokenFile}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(tokens, null, 2), { mode: 0o600 });
  renameSync(tmp, cfg.tokenFile);
  try {
    chmodSync(cfg.tokenFile, 0o600);
  } catch {
    /* not supported on this file system (e.g. Windows) */
  }
}

export const clearTokens = (cfg) => rmSync(cfg.tokenFile, { force: true });

// ---------- Adobe IMS ----------

export function requireKeys(cfg) {
  if (!cfg.clientId) throw new Error(MISSING_KEYS);
}

export function authorizeUrl(cfg, state) {
  requireKeys(cfg);
  const url = new URL('/ims/authorize/v2', cfg.imsBase);
  url.searchParams.set('client_id', cfg.clientId);
  url.searchParams.set('scope', cfg.scopes);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', cfg.redirectUri);
  url.searchParams.set('state', state);
  return url.toString();
}

async function tokenRequest(cfg, params) {
  requireKeys(cfg);
  const form = { client_id: cfg.clientId, ...params };
  if (cfg.clientSecret) form.client_secret = cfg.clientSecret;
  let res;
  try {
    res = await fetch(new URL('/ims/token/v3', cfg.imsBase), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form),
    });
  } catch (err) {
    throw new Error(`Adobe sign-in is unreachable (${err.message}). Check your internet connection and try again.`);
  }
  const text = await res.text();
  if (!res.ok) {
    let code = '';
    try {
      code = JSON.parse(text).error ?? '';
    } catch {
      /* not JSON */
    }
    if (params.grant_type === 'refresh_token' && (code === 'invalid_grant' || res.status === 400)) {
      throw new NotConnectedError('Adobe sign-in expired or was revoked. Call lightroom_connect (or run `npx lightroom-mcp login`) to sign in again.');
    }
    const hint = code === 'invalid_client' ? ' Check ADOBE_CLIENT_ID and ADOBE_CLIENT_SECRET.' : code === 'invalid_grant' ? ' The sign-in code expired or was already used: start the sign-in again.' : '';
    throw new Error(`Adobe token service returned HTTP ${res.status}${code ? ` (${code})` : ''}.${hint}`);
  }
  const json = JSON.parse(text);
  return {
    access_token: json.access_token,
    refresh_token: json.refresh_token ?? null,
    expires_at: Date.now() + (Number(json.expires_in) || 3600) * 1000 - SAFETY_MARGIN_MS,
  };
}

export async function exchangeCode(cfg, code) {
  const t = await tokenRequest(cfg, { grant_type: 'authorization_code', code, redirect_uri: cfg.redirectUri });
  const tokens = { ...t, client_id: cfg.clientId, signed_in_at: new Date().toISOString() };
  saveTokens(cfg, tokens);
  return tokens;
}

// getAuth({ force }) -> { clientId, accessToken }, as LightroomClient expects. Refreshes when the
// access token has expired (or on force, after a 401), and saves the new tokens. One refresh at a time.
export function makeAuth(cfg) {
  let inflight = null;
  return async ({ force = false } = {}) => {
    requireKeys(cfg);
    const t = readTokens(cfg);
    if (!t?.refresh_token && !t?.access_token) throw new NotConnectedError();
    if (t.client_id && t.client_id !== cfg.clientId) {
      throw new NotConnectedError('The saved Adobe sign-in was made with a different Client ID. Call lightroom_connect (or run `npx lightroom-mcp login`) to sign in again.');
    }
    if (!force && !inflight && t.access_token && t.expires_at > Date.now()) return { clientId: cfg.clientId, accessToken: t.access_token };
    if (!t.refresh_token) throw new NotConnectedError('The Adobe sign-in has expired. Call lightroom_connect to sign in again.');
    inflight ??= (async () => {
      try {
        const r = await tokenRequest(cfg, { grant_type: 'refresh_token', refresh_token: t.refresh_token });
        const next = { ...t, access_token: r.access_token, refresh_token: r.refresh_token ?? t.refresh_token, expires_at: r.expires_at, client_id: cfg.clientId };
        saveTokens(cfg, next);
        return next;
      } finally {
        inflight = null;
      }
    })();
    const next = await inflight;
    return { clientId: cfg.clientId, accessToken: next.access_token };
  };
}

// ---------- local sign-in page ----------

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const STYLE = `:root{color-scheme:light dark}body{margin:0;font:16px/1.5 system-ui,-apple-system,sans-serif;background:Canvas;color:CanvasText}
main{max-width:560px;margin:0 auto;padding:32px 16px}a.btn,button{display:inline-block;padding:12px 18px;border-radius:8px;border:0;background:#0d66d0;color:#fff;font-size:16px;text-decoration:none;cursor:pointer}
input{width:100%;box-sizing:border-box;padding:10px;font-size:14px;margin:8px 0}.mut{opacity:.75;font-size:.92rem}.err{color:#b42318}code{word-break:break-all}`;
const page = (title, body) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`;

let active = null; // one sign-in page per process

// Starts (or reuses) the sign-in page. Returns { url, done } where `done` resolves with the saved
// tokens once sign-in succeeds, and rejects if it fails or times out.
export async function startLogin(cfg, { timeoutMs = LOGIN_TIMEOUT_MS } = {}) {
  requireKeys(cfg);
  if (active) return active.info;

  const state = randomBytes(24).toString('base64url');
  const port = cfg.loginPort;
  const origin = `http://localhost:${port}`;
  const callbackPath = new URL(cfg.redirectUri).pathname || '/';
  const allowedHosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]);
  let resolveDone;
  let rejectDone;
  const done = new Promise((res, rej) => {
    resolveDone = res;
    rejectDone = rej;
  });
  done.catch(() => {}); // callers that only want the link must not see an unhandled rejection

  const servers = [];
  let timer = null;
  const finish = (err, tokens) => {
    clearTimeout(timer);
    setTimeout(() => servers.forEach((s) => s.close()), 250).unref();
    active = null;
    if (err) rejectDone(err);
    else resolveDone(tokens);
  };

  const complete = async (params, res) => {
    const send = (status, html) => {
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer' });
      res.end(html);
    };
    if (params.get('state') !== state) return send(400, page('Sign-in', '<h1>That link is not from this sign-in</h1><p class="err">The state does not match. Start again from the sign-in page.</p>'));
    if (params.get('error')) {
      send(400, page('Sign-in', `<h1>Adobe sign-in was cancelled</h1><p class="err">${esc(params.get('error_description') || params.get('error'))}</p>`));
      return finish(new Error(`Adobe sign-in failed: ${params.get('error')}`));
    }
    const code = params.get('code');
    if (!code) return send(400, page('Sign-in', '<h1>No sign-in code</h1><p class="err">The address has no code. Copy the whole address from the browser bar.</p>'));
    try {
      const tokens = await exchangeCode(cfg, code);
      send(200, page('Signed in', '<h1>Lightroom is connected</h1><p>You can close this tab and go back to Claude.</p>'));
      finish(null, tokens);
    } catch (err) {
      send(502, page('Sign-in', `<h1>Sign-in failed</h1><p class="err">${esc(err.message)}</p><p><a href="/">Try again</a></p>`));
    }
  };

  const handler = async (req, res) => {
    try {
      // Only answer requests addressed to this machine by name (blocks DNS-rebinding pages).
      if (!allowedHosts.has(String(req.headers.host))) {
        res.writeHead(421).end('Misdirected request');
        return;
      }
      const url = new URL(req.url, origin);
      if (req.method === 'GET' && url.pathname === callbackPath) return await complete(url.searchParams, res);
      if (req.method === 'GET' && url.pathname === '/login') {
        res.writeHead(302, { location: authorizeUrl(cfg, state), 'cache-control': 'no-store' }).end();
        return;
      }
      if (req.method === 'POST' && url.pathname === '/paste') {
        const fromOrigin = req.headers.origin;
        if (fromOrigin && !allowedHosts.has(fromOrigin.replace(/^https?:\/\//, ''))) {
          res.writeHead(403).end('Cross-site request refused');
          return;
        }
        let body = '';
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 10_000) break;
        }
        let pasted;
        try {
          pasted = new URL(new URLSearchParams(body).get('url') || '');
        } catch {
          pasted = null;
        }
        if (!pasted) {
          res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' }).end(page('Sign-in', '<h1>That is not an address</h1><p><a href="/">Back</a></p>'));
          return;
        }
        return await complete(pasted.searchParams, res);
      }
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY' });
        res.end(
          page(
            'Connect Lightroom',
            `<h1>Connect Lightroom</h1>
<p>Sign in with the Adobe account that owns your Lightroom library.</p>
<p><a class="btn" href="/login">Sign in with Adobe</a></p>
<hr>
<p class="mut">After signing in, did the browser end on an error page or a page that would not load? Copy the full address from the browser bar and paste it here.</p>
<form method="post" action="/paste"><input name="url" placeholder="${esc(cfg.redirectUri)}?code=..." autocomplete="off" required><button type="submit">Finish sign-in</button></form>`,
          ),
        );
        return;
      }
      res.writeHead(404).end('Not found');
    } catch (err) {
      if (!res.headersSent) res.writeHead(500).end(String(err.message));
    }
  };

  const listen = (host) =>
    new Promise((resolve, reject) => {
      const s = createServer(handler);
      s.once('error', reject);
      s.listen(port, host, () => {
        servers.push(s);
        resolve();
      });
    });
  try {
    await listen('127.0.0.1');
  } catch (err) {
    if (err.code === 'EADDRINUSE') {
      throw new Error(`Port ${port} is busy, so the sign-in page cannot start. Close the program using it, or set ADOBE_REDIRECT_URI to another port (and register that redirect in Adobe Developer Console).`);
    }
    throw err;
  }
  await listen('::1').catch(() => {}); // browsers may resolve "localhost" to IPv6 first

  timer = setTimeout(() => finish(new Error('Sign-in timed out after 15 minutes. Start it again.')), timeoutMs);
  timer.unref();

  const info = { url: `${origin}/`, done };
  active = { info };
  return info;
}
