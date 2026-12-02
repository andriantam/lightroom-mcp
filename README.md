# lightroom-mcp

[![build & tests](https://img.shields.io/github/actions/workflow/status/andriantam/lightroom-mcp/test.yml?branch=main&label=build%20%26%20tests&logo=githubactions&logoColor=white)](https://github.com/andriantam/lightroom-mcp/actions/workflows/test.yml)
[![GitHub stars](https://img.shields.io/github/stars/andriantam/lightroom-mcp?style=social)](https://github.com/andriantam/lightroom-mcp/stargazers)
[![license MIT](https://img.shields.io/github/license/andriantam/lightroom-mcp?label=license)](LICENSE)
[![node >=22.13](https://img.shields.io/badge/node-%E2%89%A522.13-5FA04E?logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![last commit](https://img.shields.io/github/last-commit/andriantam/lightroom-mcp?label=last%20commit)](https://github.com/andriantam/lightroom-mcp/commits/main)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen)](https://github.com/andriantam/lightroom-mcp/pulls)

[![Node.js](https://img.shields.io/badge/Node.js-5FA04E?style=for-the-badge&logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![JavaScript](https://img.shields.io/badge/JavaScript-F7DF1E?style=for-the-badge&logo=javascript&logoColor=black)](https://developer.mozilla.org/docs/Web/JavaScript)
[![SQLite](https://img.shields.io/badge/SQLite-003B57?style=for-the-badge&logo=sqlite&logoColor=white)](https://nodejs.org/api/sqlite.html)
[![npm](https://img.shields.io/badge/npm-CB3837?style=for-the-badge&logo=npm&logoColor=white)](https://www.npmjs.com/package/lightroom-mcp)
[![OAuth 2.0](https://img.shields.io/badge/OAuth_2.0-EB5424?style=for-the-badge&logoColor=white)](https://developer.adobe.com/developer-console/docs/guides/authentication/UserAuthentication/)

[![Claude](https://img.shields.io/badge/Claude-D97757?style=for-the-badge&logo=claude&logoColor=white)](https://claude.ai)
[![MCP](https://img.shields.io/badge/MCP-1A1A1A?style=for-the-badge&logo=modelcontextprotocol&logoColor=white)](https://modelcontextprotocol.io)
[![Claude Desktop extension (.mcpb)](https://img.shields.io/badge/Claude_Desktop-.mcpb-6B4FBB?style=for-the-badge)](https://github.com/modelcontextprotocol/mcpb)
[![Adobe Lightroom](https://img.shields.io/badge/Adobe_Lightroom-31A8FF?style=for-the-badge)](https://developer.adobe.com/lightroom/lightroom-api-docs/)

An [MCP](https://modelcontextprotocol.io) server that lets Claude (and other MCP clients) search, preview and organise your **Adobe Lightroom cloud library**. It runs on your own computer, with your own Adobe API keys.

- **Search** by lens, camera, date, place, ISO, focal length or aperture. Loose names work: "Canon 45mm f1.2" finds `RF45mm F1.2 STM`.
- **Look** at photos: up to 4 previews per call, shown directly to Claude.
- **Library statistics**: camera, lens, country and city breakdowns.
- **Organise**: create albums and folders, and add photos to albums. Anything it creates goes inside a top-level **Automation** folder. It never deletes or edits photos.

Search uses a metadata index kept locally in SQLite. Photos themselves are never stored. See [PRIVACY.md](PRIVACY.md).

> Unofficial and not affiliated with Adobe. You need your own Adobe Developer Console project.

## Requirements

- **Node.js 22.13 or newer**, for the built-in SQLite. Check with `node --version`.
- An **Adobe Developer Console** project with the **Lightroom Services** API.
- A browser on the same computer, for the one-time Adobe sign-in.

## 1. Get your Adobe keys

1. Open the [Adobe Developer Console](https://developer.adobe.com/console) and create a project.
2. **Add API → Lightroom Services**, and choose the **OAuth Web App** credential.
3. Register this redirect URI on the credential. It must match exactly:

   ```
   http://localhost:8787/callback
   ```

   If Adobe only accepts `https://`, register `https://localhost:8787/callback` instead and set `ADOBE_REDIRECT_URI` to the same value. After you sign in, the browser will show an error page. Copy that page's address into the sign-in page, which has a box for it.
4. Copy the **Client ID**, which Adobe also calls the API key, and the **Client Secret**.

## 2. Install

Choose one.

### A. Claude Desktop extension (.mcpb)

1. Download `lightroom-mcp.mcpb` from the [Releases](../../releases) page, or build it yourself with `npm run pack:mcpb`.
2. Double-click it, or drag it onto **Claude Desktop → Settings → Extensions**.
3. Enter your Client ID and Client Secret when asked. The secret is stored in your system keychain.

### B. npx (Claude Code, Claude Desktop config, or any MCP client)

1. Put your keys in a `.env` file:

   ```bash
   mkdir -p ~/.config/lightroom-mcp
   curl -o ~/.config/lightroom-mcp/.env https://raw.githubusercontent.com/andriantam/lightroom-mcp/main/.env.example
   ```

   Then edit `~/.config/lightroom-mcp/.env` and fill in `ADOBE_CLIENT_ID` and `ADOBE_CLIENT_SECRET`.

2. Add the server to Claude Code:

   ```bash
   claude mcp add lightroom -- npx -y lightroom-mcp
   ```

   Or add it to any MCP client's config, for example `claude_desktop_config.json`:

   ```json
   {
     "mcpServers": {
       "lightroom": { "command": "npx", "args": ["-y", "lightroom-mcp"] }
     }
   }
   ```

   Instead of a `.env` file, you can put the keys in the config itself, under `"env": { "ADOBE_CLIENT_ID": "...", "ADOBE_CLIENT_SECRET": "..." }`.

### C. From source

```bash
git clone https://github.com/andriantam/lightroom-mcp.git
cd lightroom-mcp
cp .env.example .env        # fill in ADOBE_CLIENT_ID and ADOBE_CLIENT_SECRET
npm install                 # dev tools only; the server has no runtime dependencies
npm test
claude mcp add lightroom -- node "$PWD/bin/lightroom-mcp.mjs"
```

## 3. Sign in to Adobe (once)

Either ask Claude to "connect Lightroom" and open the link it gives you, or run:

```bash
npx lightroom-mcp login
```

The sign-in page runs on `127.0.0.1` only, for 15 minutes at most. Tokens are saved to `~/.config/lightroom-mcp/tokens.json`, readable only by you, and refresh automatically.

## 4. Build the index (optional, recommended for big libraries)

The first search builds the index in steps of about 3,000 photos per call. For a large library, it's quicker to build it from a terminal first:

```bash
npx lightroom-mcp sync
```

After that, every search picks up new and changed photos on its own. A full re-walk runs weekly to drop photos you deleted in Lightroom, or you can force one with `sync --full`.

## 5. Add the skill (recommended)

[`skills/lightroom-search/SKILL.md`](skills/lightroom-search/SKILL.md) teaches Claude how to use these tools well. It covers when results are partial, how to resolve loose lens and camera names, how to cross-check counts against Adobe, and how to write a library statistics report.

- **Claude Code**: copy the folder into your skills directory:

  ```bash
  mkdir -p ~/.claude/skills && cp -r skills/lightroom-search ~/.claude/skills/
  ```

  If you installed with npx, the folder is in the npm package. You can also download it from this repository.
- **Claude Desktop / claude.ai**: zip the `lightroom-search` folder and upload it under **Settings → Capabilities → Skills**.

## Commands

| Command | What it does |
|---|---|
| `lightroom-mcp` | Run the MCP server over stdio. This is what Claude starts. |
| `lightroom-mcp login` | Sign in to Adobe in your browser |
| `lightroom-mcp status` | Show settings, sign-in, catalog and index status |
| `lightroom-mcp sync [--full]` | Build or update the index until it is complete |
| `lightroom-mcp logout` | Delete the saved tokens |

All commands accept `--env-file <path>`.

## Tools

| Tool | What it does |
|---|---|
| `lightroom_connect` | Sign in, or check the sign-in. Returns a local link when not signed in. |
| `lightroom_search_assets` | Search the index by lens, camera, date, ISO, focal length, aperture, place or file name |
| `lightroom_index_summary` | Counts by lens, camera, year, country or city |
| `lightroom_standard_names`, `lightroom_add_alias` | The standardised lens, camera and place names, and your own nicknames for them |
| `lightroom_cross_check` | Compare index results with Adobe, field by field |
| `lightroom_sync`, `lightroom_index_status` | Advance the index, or show its state |
| `lightroom_preview` | Show up to 4 photos to Claude (640, 1280 or 2048 px) |
| `lightroom_library_structure` | The full folder and album tree, including API-made folders |
| `lightroom_list_albums`, `lightroom_list_album_assets` | Albums and their photos, read live from Adobe |
| `lightroom_create_folder`, `lightroom_create_album`, `lightroom_add_to_album` | Create and add only, inside **Automation** |
| `lightroom_list_catalogs`, `lightroom_list_assets`, `lightroom_list_all_assets`, `lightroom_get_asset`, `lightroom_health` | Raw Adobe reads |

## Settings

Settings come from environment variables. Values set by the MCP client win. Otherwise the server reads `.env` files from these places, in order:

1. `--env-file` or `LIGHTROOM_MCP_ENV`
2. `./.env`
3. the package folder
4. `~/.config/lightroom-mcp/.env`

| Variable | Default | |
|---|---|---|
| `ADOBE_CLIENT_ID` | (required) | The Client ID, also called the API key |
| `ADOBE_CLIENT_SECRET` | | The Client Secret |
| `ADOBE_REDIRECT_URI` | `http://localhost:8787/callback` | Must match the credential. The sign-in page uses its port. |
| `LIGHTROOM_MCP_HOME` | `~/.config/lightroom-mcp` (`%APPDATA%\lightroom-mcp` on Windows) | Where tokens and the index are kept |
| `SYNC_PAGE_BUDGET` | `6` | Pages of 500 photos per index update inside a tool call |

## Development

```bash
npm test             # 51 tests, offline; Adobe is mocked
npm run manifest     # regenerate manifest.json from the tool list (a test checks it)
npm run pack:mcpb    # build lightroom-mcp.mcpb
```

The server has no runtime dependencies: it uses Node's built-in `fetch`, `http` and `node:sqlite`, and a small JSON-RPC loop over stdio.

To publish, run `npm publish`, then attach `lightroom-mcp.mcpb` to a GitHub release.

## License

[MIT](LICENSE)

---

Made by [andriantam](https://andriantam.com)
