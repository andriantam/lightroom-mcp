// Writes manifest.json (the MCPB / Claude Desktop extension manifest) from package.json and the
// tool list, so the bundle never drifts from the code. Run: npm run manifest
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { TOOLS } from '../src/tools.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const firstSentence = (d) => d.split(/(?<=\.)\s/)[0];

export const manifest = {
  manifest_version: '0.3',
  name: pkg.name,
  display_name: 'Adobe Lightroom',
  version: pkg.version,
  description: 'Search, preview and organise your Adobe Lightroom cloud library from Claude.',
  long_description:
    'Search your Lightroom library by lens, camera, date, place and exposure settings, look at previews, see library statistics, and create albums. Runs on your computer with your own Adobe Developer Console keys. A metadata index is kept locally; photos are never stored. Anything created goes inside a top-level "Automation" folder, and nothing is ever deleted. Optional edits run as Adobe Firefly jobs on an image URL you supply; the result is not written back to your library.',
  author: { name: pkg.author },
  repository: pkg.repository,
  homepage: pkg.homepage,
  support: pkg.bugs.url,
  license: pkg.license,
  keywords: pkg.keywords.filter((k) => k !== 'mcpb'),
  privacy_policies: [`${pkg.homepage.replace(/#readme$/, '')}/blob/main/PRIVACY.md`],
  server: {
    type: 'node',
    entry_point: 'bin/lightroom-mcp.mjs',
    mcp_config: {
      command: 'node',
      args: ['${__dirname}/bin/lightroom-mcp.mjs'],
      env: {
        ADOBE_CLIENT_ID: '${user_config.adobe_client_id}',
        ADOBE_CLIENT_SECRET: '${user_config.adobe_client_secret}',
        ADOBE_REDIRECT_URI: '${user_config.redirect_uri}',
      },
    },
  },
  tools: TOOLS.map((t) => ({ name: t.name, description: firstSentence(t.description) })),
  user_config: {
    adobe_client_id: {
      type: 'string',
      title: 'Adobe Client ID (API key)',
      description: 'From your project in Adobe Developer Console (OAuth Web App credential with the Lightroom Services API).',
      required: true,
    },
    adobe_client_secret: {
      type: 'string',
      title: 'Adobe Client Secret',
      description: 'From the same credential. Stored in your system keychain by Claude Desktop.',
      sensitive: true,
      required: false,
    },
    redirect_uri: {
      type: 'string',
      title: 'Redirect URI',
      description: 'Must match a redirect URI registered on the credential. The sign-in page listens on its port.',
      default: 'http://localhost:8787/callback',
      required: false,
    },
  },
  compatibility: {
    platforms: ['darwin', 'win32', 'linux'],
    runtimes: { node: pkg.engines.node },
  },
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  writeFileSync(new URL('../manifest.json', import.meta.url), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`manifest.json written (${manifest.tools.length} tools, version ${manifest.version})`);
}
