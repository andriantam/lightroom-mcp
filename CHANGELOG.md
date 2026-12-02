# Changelog

Versions are YY.MAJOR.MINOR (see [Versioning](README.md#versioning)). Newest first.

## 27.1.0 (unreleased)

First public release.

- MCP server over stdio for the Adobe Lightroom cloud library, with 20 tools:
  - search, statistics and standardised names;
  - previews;
  - folder and album structure;
  - create and add, only inside the "Automation" folder;
  - raw Adobe reads.
- Local SQLite metadata index (Node's built-in `node:sqlite`). It is resumable and incremental, and fully re-walked weekly.
- Adobe sign-in through a local page on 127.0.0.1, with a paste-the-address fallback. Tokens are saved with mode 600 and refresh automatically.
- Adobe keys from the environment, `.env` files, or Claude Desktop extension settings.
- `lightroom-mcp` command: `serve`, `init`, `login` (with `--no-browser`), `status`, `sync`, `install-skill`, `logout`.
- Claude Desktop extension bundle (`.mcpb`) and the `lightroom-search` skill.
