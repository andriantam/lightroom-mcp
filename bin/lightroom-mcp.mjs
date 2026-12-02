#!/usr/bin/env node
// lightroom-mcp: Adobe Lightroom MCP server (stdio) and a few helper commands.

// node:sqlite prints an "experimental" warning on every start. Hide that one; keep all others.
process.removeAllListeners('warning');
process.on('warning', (w) => {
  if (w.name === 'ExperimentalWarning' && /SQLite/i.test(w.message)) return;
  process.stderr.write(`${w.name}: ${w.message}\n`);
});

const { spawn } = await import('node:child_process');
const { chmodSync, cpSync, existsSync, mkdirSync } = await import('node:fs');
const { homedir } = await import('node:os');
const { join, resolve } = await import('node:path');
const { loadConfig, loadEnvFiles, MISSING_KEYS, PACKAGE_ROOT } = await import('../src/config.mjs');

const HELP = `lightroom-mcp: let Claude search and organise your Adobe Lightroom library.

Usage: lightroom-mcp [command] [options]

Commands:
  serve           Run the MCP server over stdio (default; this is what Claude starts)
  init            Create a .env for your Adobe keys in the data folder
  login           Sign in to Adobe in your browser and save the tokens (--no-browser: only print the link)
  status          Show settings, sign-in and index status
  sync            Build or update the local library index until it is complete (--full re-walks everything)
  install-skill   Copy the lightroom-search skill to ~/.claude/skills (or to --dir <folder>)
  logout          Delete the saved Adobe tokens

Options:
  --env-file <path>   Read settings from this .env file first
  --help, --version

Settings come from environment variables or a .env file; see .env.example.`;

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const valueOf = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : null;
};
const envFile = valueOf('--env-file');
const command = argv.find((a, i) => !a.startsWith('-') && !['--env-file', '--dir'].includes(argv[i - 1])) ?? 'serve';

if (flag('--help') || flag('-h') || command === 'help') {
  console.log(HELP);
  process.exit(0);
}

loadEnvFiles(process.env, { envFile });
const cfg = loadConfig();
const { VERSION, runStdio, createContext } = await import('../src/server.mjs');

if (flag('--version') || flag('-v')) {
  console.log(VERSION);
  process.exit(0);
}

const fail = (msg) => {
  console.error(msg);
  process.exit(1);
};

function openBrowser(url) {
  const [cmd, args] =
    process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  try {
    spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  } catch {
    /* the URL is printed anyway */
  }
}

switch (command) {
  case 'serve':
    runStdio(cfg);
    break;

  case 'login': {
    if (!cfg.clientId) fail(MISSING_KEYS);
    const { startLogin } = await import('../src/auth.mjs');
    let login;
    try {
      login = await startLogin(cfg);
    } catch (err) {
      fail(err.message);
    }
    const noBrowser = flag('--no-browser');
    console.log(`${noBrowser ? 'Open' : 'Opening'} ${login.url}\nSign in with the Adobe account that owns your Lightroom library. Waiting (15 minutes max)...`);
    if (!noBrowser) openBrowser(login.url);
    try {
      await login.done;
      console.log(`Signed in. Tokens saved to ${cfg.tokenFile}`);
      process.exit(0);
    } catch (err) {
      fail(err.message);
    }
    break;
  }

  case 'status': {
    const { readTokens } = await import('../src/auth.mjs');
    const { indexStatus } = await import('../src/index-db.mjs');
    const t = readTokens(cfg);
    console.log(`lightroom-mcp ${VERSION} on Node ${process.versions.node}`);
    console.log(`Data folder:   ${cfg.home}`);
    console.log(`Client ID:     ${cfg.clientId ? `set (${cfg.clientId.slice(0, 4)}…)` : 'NOT SET'}`);
    console.log(`Client Secret: ${cfg.clientSecret ? 'set' : 'not set'}`);
    console.log(`Redirect URI:  ${cfg.redirectUri}`);
    console.log(`Signed in:     ${t ? `yes, since ${t.signed_in_at ?? 'unknown'}` : 'no (run: lightroom-mcp login)'}`);
    if (t && cfg.clientId) {
      const { client, db } = createContext(cfg);
      try {
        const owner = await client.getCatalogId();
        console.log(`Catalog:       ${owner}`);
        const s = await indexStatus(await db(), owner);
        console.log(`Index:         ${s.indexed} images, ${s.status}${s.last_checked_at ? `, last checked ${s.last_checked_at}` : ''}${s.last_error ? `, last error: ${s.last_error}` : ''}`);
      } catch (err) {
        console.log(`Adobe check:   failed: ${err.message}`);
        process.exitCode = 1;
      }
    }
    break;
  }

  case 'sync': {
    const { syncOwner } = await import('../src/index-db.mjs');
    const { client, db } = createContext(cfg);
    try {
      const owner = await client.getCatalogId();
      let full = flag('--full');
      for (;;) {
        const r = await syncOwner(await db(), client, owner, { full, maxPages: 20, timeBudgetMs: 120_000 });
        full = false;
        console.log(`${r.indexed} images indexed (${r.mode}, +${r.assets_written} this pass)${r.warning ? ` – ${r.warning}` : ''}`);
        if (r.complete) break;
        if (r.warning) fail('Sync paused. Run `lightroom-mcp sync` again to continue from where it stopped.');
      }
      console.log('Index complete.');
    } catch (err) {
      fail(err.message);
    }
    break;
  }

  case 'init': {
    const target = join(cfg.home, '.env');
    if (existsSync(target)) {
      console.log(`${target} already exists. Edit it to change your Adobe keys.`);
      break;
    }
    mkdirSync(cfg.home, { recursive: true, mode: 0o700 });
    cpSync(join(PACKAGE_ROOT, '.env.example'), target);
    try {
      chmodSync(target, 0o600);
    } catch {
      /* not supported on this file system */
    }
    console.log(`Created ${target}\nOpen it and fill in ADOBE_CLIENT_ID and ADOBE_CLIENT_SECRET, then run: lightroom-mcp login`);
    break;
  }

  case 'install-skill': {
    const dest = resolve(valueOf('--dir') ?? join(homedir(), '.claude', 'skills'), 'lightroom-search');
    mkdirSync(dest, { recursive: true });
    cpSync(join(PACKAGE_ROOT, 'skills', 'lightroom-search'), dest, { recursive: true });
    console.log(`Installed the lightroom-search skill to ${dest}`);
    break;
  }

  case 'logout': {
    const { clearTokens } = await import('../src/auth.mjs');
    clearTokens(cfg);
    console.log(`Signed out: deleted ${cfg.tokenFile}. The library index (${cfg.dbFile}) is kept; delete it to remove it.`);
    break;
  }

  default:
    fail(`Unknown command: ${command}\n\n${HELP}`);
}
