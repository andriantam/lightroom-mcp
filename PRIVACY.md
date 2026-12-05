# Privacy: lightroom-mcp (local)

lightroom-mcp runs entirely on your own computer. The authors run no server for it and receive none of your data.

## What it stores, on your computer only

Everything lives in the data folder: `~/.config/lightroom-mcp`, or `%APPDATA%\lightroom-mcp` on Windows, or the folder set by `LIGHTROOM_MCP_HOME`.

- **`tokens.json`**: your Adobe access and refresh tokens. The file is readable only by your user account (mode 600). Anyone who can sign in as you on this computer can read it, so treat it like a password file.
- **`library.db`**: a SQLite index of photo metadata from your Lightroom library, used for fast search. For each photo it holds:
  - asset ID, original file name, capture date, and when the photo was last changed;
  - camera, lens, focal length, aperture, shutter speed and ISO;
  - image size, and city and country.

  It also holds the standardised lens, camera and place names, any aliases you teach it, and sync progress. It does **not** hold photos, previews, edit settings or GPS coordinates. When you ask for an edit, the image URL and the settings you choose are sent to Adobe's Firefly service, which runs the job; this server does not keep them.
- **Your Adobe Client ID and Secret** stay wherever you put them: your `.env` file, or Claude Desktop's extension settings (the secret goes in your system keychain).

## Who it talks to

- **Adobe** (Adobe sign-in and the Lightroom API), using your own keys and tokens, to answer the requests Claude makes.
- **Your MCP client** (for example Claude Desktop or Claude Code), which receives tool results, including any previews you ask to see. What happens to them next is covered by that client's privacy policy, for example Anthropic's for Claude.

lightroom-mcp makes no other network connections and has no analytics or telemetry.

## Deleting your data

- `npx lightroom-mcp logout` deletes the saved tokens.
- To remove everything, delete the data folder.
- You can also delete or rotate the credential in Adobe Developer Console.
