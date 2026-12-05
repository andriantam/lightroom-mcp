// The Lightroom tools. Each tool gets { args, client, db, cfg }: `client` is a LightroomClient signed in
// with the local Adobe tokens, `db` the local SQLite index (opened on first use).
import { ensureAutomation, isInside, resolveParent, ROOT_NAME } from './automation.mjs';
import { buildStructure, drawTree, findNodes, HOW_TO_TELL, loadAllAlbums, summarize } from './structure.mjs';
import { crossCheck } from './cross-check.mjs';
import { MAX_IMAGES, previewContent, SIZES } from './preview.mjs';
import { addAlias, indexStatus, listStandardNames, searchAssets, summarizeIndex, syncOwner } from './index-db.mjs';
import { readTokens, startLogin } from './auth.mjs';
import { applyEdit, editStatus } from './edits.mjs';

const catalogProp = {
  catalog_id: { type: 'string', description: 'Lightroom catalog id. Use lightroom_list_catalogs to find it.' },
};

const cleanIds = (ids) => {
  if (!Array.isArray(ids)) throw new Error('asset_ids must be a list.');
  const bad = ids.filter((id) => !/^[0-9a-f]{32}$/.test(id));
  if (bad.length) throw new Error(`Invalid asset id(s): ${bad.slice(0, 3).join(', ')}. Use ids from lightroom_search_assets.`);
  return [...new Set(ids)];
};

const parentOf = (id) => {
  if (id == null || id === '') return null;
  if (!/^[0-9a-f]{32}$/.test(id)) throw new Error('Folder id must be a 32-character id from lightroom_create_folder.');
  return id;
};

const need = (args) => {
  if (!args.catalog_id) throw new Error('catalog_id is required. Call lightroom_list_catalogs first.');
  return args.catalog_id;
};


// ---- Library index (local SQLite) --------------------------------------------------------------
// The owner key is the Adobe catalog id fetched with your own token, as in the hosted version.

// Runs `fn` against the index after bringing it up to date. If Adobe is unreachable the index is
// still searched, and the response says the freshness check failed.
async function withIndex({ args, client, db, cfg }, fn, { refresh = true } = {}) {
  const ownerId = await client.getCatalogId();
  const index =
    refresh && args.refresh !== false
      ? await syncOwner(await db(), client, ownerId, { maxPages: cfg.syncPageBudget })
      : await indexStatus(await db(), ownerId);
  return { index, ...(await fn(await db(), ownerId)) };
}

// Search, then compare a sample of the results with Adobe. A failed cross-check never hides the results.
async function searchWithCrossCheck({ args, client }, db, ownerId, { sample, force = false }) {
  const res = await searchAssets(db, ownerId, args);
  if ((!force && args.cross_check === false) || res.assets.length === 0) return res;
  try {
    const check = await crossCheck(db, client, ownerId, res.assets.map((a) => a.asset_id), { sample });
    return { ...res, cross_check: check };
  } catch (err) {
    return { ...res, cross_check: { status: 'partly_checked', summary: `The Adobe cross-check could not run: ${err.message}` } };
  }
}

const filterProps = {
  lens: { type: 'string', description: 'Lens name or part of it, e.g. "45mm", "RF 45mm f/1.2", "24-105".' },
  camera: { type: 'string', description: 'Camera model or part of it, e.g. "EOS R5".' },
  country: { type: 'string' },
  city: { type: 'string' },
  file_name: { type: 'string', description: 'Part of the original file name.' },
  captured_from: { type: 'string', description: 'Earliest capture date, YYYY-MM-DD or ISO time (UTC).' },
  captured_to: { type: 'string', description: 'Latest capture date, YYYY-MM-DD or ISO time (UTC).' },
  iso_min: { type: 'number' },
  iso_max: { type: 'number' },
  focal_min: { type: 'number', description: 'Minimum focal length in mm.' },
  focal_max: { type: 'number', description: 'Maximum focal length in mm.' },
  aperture_min: { type: 'number', description: 'Minimum f-number, e.g. 4 for f/4 and narrower.' },
  aperture_max: { type: 'number', description: 'Maximum f-number, e.g. 2 for f/2 and wider.' },
  order: { type: 'string', enum: ['desc', 'asc'], default: 'desc', description: 'Sort by capture time.' },
  limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
  offset: { type: 'integer', minimum: 0, default: 0 },
  refresh: { type: 'boolean', default: true, description: 'Check Adobe for new or changed images before answering. Set false only for a faster answer from the existing index.' },
};

export const TOOLS = [
  {
    name: 'lightroom_connect',
    noAuth: true,
    description:
      'Sign in to Adobe Lightroom, or check the sign-in. If not signed in, returns a local link (http://localhost:...) for the user to open in their browser and sign in with their Adobe account; give the user that link. If signed in, reports the catalog. Pass reconnect=true to sign in again (for example with another Adobe account).',
    inputSchema: { type: 'object', properties: { reconnect: { type: 'boolean', default: false } } },
    run: async ({ args, client, cfg }) => {
      if (args.reconnect !== true && readTokens(cfg)) {
        try {
          const catalogId = await client.getCatalogId();
          return { connected: true, catalog_id: catalogId, message: 'Signed in to Adobe. Lightroom tools are ready.' };
        } catch (err) {
          if (err.name !== 'NotConnectedError' && err.status !== 401) throw err;
        }
      }
      const { url } = await startLogin(cfg);
      return {
        connected: false,
        sign_in_url: url,
        message: `Open ${url} in a browser on this computer and sign in with the Adobe account that owns the Lightroom library. Then ask again. The link works for 15 minutes.`,
      };
    },
  },
  {
    name: 'lightroom_search_assets',
    description:
      'PREFERRED way to find images. Searches the local library index by lens, camera, date, ISO, focal length, aperture, place or file name, and returns compact rows. The index is brought up to date on every call. If `index.complete` is false the first sync is still running: results are partial and calling again continues it.',
    inputSchema: { type: 'object', properties: { ...filterProps, cross_check: { type: 'boolean', default: true, description: 'Spot-check a few returned images against Adobe and report whether the index is up to date. Leave on unless speed matters more.' } } },
    run: (ctx) => withIndex(ctx, (db, ownerId) => searchWithCrossCheck(ctx, db, ownerId, { sample: 3 })),
  },
  {
    name: 'lightroom_cross_check',
    description:
      'Compare the index with Adobe right now. Runs the same filters as lightroom_search_assets, then fetches a spread of the returned images live from Adobe and compares camera, lens, settings, place and capture time field by field, and reports any changes in Adobe the index has not picked up. Use when the user asks to verify results, or when a number matters.',
    inputSchema: { type: 'object', properties: { ...filterProps, sample: { type: 'integer', minimum: 1, maximum: 10, default: 5, description: 'How many images to check against Adobe.' } } },
    run: (ctx) => withIndex(ctx, (db, ownerId) => searchWithCrossCheck(ctx, db, ownerId, { sample: ctx.args.sample ?? 5, force: true })),
  },
  {
    name: 'lightroom_index_summary',
    description: 'Counts images in the synced index grouped by lens, camera, year, country or city. Use it to see which lenses or cameras exist before searching.',
    inputSchema: {
      type: 'object',
      properties: {
        group: { type: 'string', enum: ['lens', 'camera', 'year', 'country', 'city'], default: 'lens' },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
        refresh: filterProps.refresh,
      },
    },
    run: (ctx) => withIndex(ctx, (db, ownerId) => summarizeIndex(db, ownerId, ctx.args)),
  },
  {
    name: 'lightroom_standard_names',
    description:
      'The standardised list of lens, camera, country or city names found in the library, each with the spellings it is stored under, its image count and a status (auto, flagged = needs a look, confirmed). Use it to resolve a loose name ("Canon 45mm f1.2") to the real one before searching. Searches already resolve names automatically and report what they matched.',
    inputSchema: {
      type: 'object',
      properties: { kind: { type: 'string', enum: ['lens', 'model', 'country', 'city'], default: 'lens', description: '`model` is the camera.' }, refresh: filterProps.refresh },
    },
    run: (ctx) => withIndex(ctx, async (db, ownerId) => ({ kind: ctx.args.kind ?? 'lens', names: await listStandardNames(db, ownerId, ctx.args.kind ?? 'lens') }), { refresh: false }),
  },
  {
    name: 'lightroom_add_alias',
    description: 'Teach the standardised list an extra name for an existing canonical value, e.g. alias "nifty fifty" for lens "RF50mm F1.8 STM". Only add one when the user asks or confirms it.',
    inputSchema: {
      type: 'object',
      properties: { kind: { type: 'string', enum: ['lens', 'model', 'country', 'city'] }, alias: { type: 'string' }, canonical: { type: 'string', description: 'Exact canonical name from lightroom_standard_names.' } },
      required: ['kind', 'alias', 'canonical'],
    },
    run: async ({ args, client, db }) => addAlias(await db(), await client.getCatalogId(), args.kind, args.alias, args.canonical),
  },
  {
    name: 'lightroom_preview',
    description:
      'Look at images. Fetches up to 4 previews live from Adobe and returns them as pictures you can see, each labelled with file name, capture time, camera, lens, aperture and ISO. Nothing is stored. Use asset ids from lightroom_search_assets. Sizes: 640, 1280 (default), 2048. Previews are processed JPEGs, so they are good for composition, bokeh and overall quality, but not for judging pixel-level sharpness.',
    inputSchema: {
      type: 'object',
      properties: {
        asset_ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: MAX_IMAGES, description: 'Asset ids from a search result.' },
        size: { type: 'string', enum: SIZES, default: '1280' },
      },
      required: ['asset_ids'],
    },
    run: async ({ args, client, db }) => {
      const ownerId = await client.getCatalogId();
      return { __mcpContent: await previewContent(await db(), client, ownerId, args.asset_ids, args.size ?? '1280') };
    },
  },
  {
    name: 'lightroom_create_album',
    description:
      'HOUSE RULE: everything is created inside the top-level "Automation" folder (found or created automatically), never loose in the user\'s workspace. Create a new album in Lightroom and optionally put images in it, so the user can open it in the Lightroom app to edit and export. Only creates; never deletes or edits anything. Use asset ids from lightroom_search_assets. Albums made through the API are "project" albums and may appear under Connections / the integration section of the Lightroom app rather than in the normal albums list.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', maxLength: 200, description: 'Album name.' },
        folder_id: { type: 'string', description: `Optional project sub-folder id (from lightroom_create_folder) inside "${ROOT_NAME}". Defaults to the "${ROOT_NAME}" folder itself.` },
        asset_ids: { type: 'array', items: { type: 'string' }, maxItems: 500, description: 'Optional asset ids to add right away.' },
      },
      required: ['name'],
    },
    run: async ({ args, client }) => {
      const ids = cleanIds(args.asset_ids ?? []);
      const name = String(args.name ?? '').trim();
      if (!name) throw new Error('name is required.');
      const catalogId = await client.getCatalogId();
      const { parentId, rootCreated } = await resolveParent(client, catalogId, parentOf(args.folder_id));
      const album = await client.createAlbum(catalogId, name, { parentId });
      const added = ids.length ? await client.addAssetsToAlbum(catalogId, album.album_id, ids) : { added: [], failed: [] };
      return { ...album, location: `${ROOT_NAME}${args.folder_id ? ' > (sub-folder)' : ''}`, automation_folder_created: rootCreated, requested: ids.length, added: added.added.length, failed: added.failed };
    },
  },
  {
    name: 'lightroom_create_folder',
    description: 'HOUSE RULE: created inside the top-level "Automation" folder (found or created automatically), one sub-folder per project. Creates a folder (Adobe calls it a project set) that albums can sit in. Only creates. Pass the returned album_id as folder_id to lightroom_create_album. May appear under Connections in the Lightroom app like API albums.',
    inputSchema: { type: 'object', properties: { name: { type: 'string', maxLength: 200 }, parent_folder_id: { type: 'string', description: 'Optional parent folder id for nesting.' } }, required: ['name'] },
    run: async ({ args, client }) => {
      const name = String(args.name ?? '').trim();
      if (!name) throw new Error('name is required.');
      const catalogId = await client.getCatalogId();
      const { parentId, rootCreated } = await resolveParent(client, catalogId, parentOf(args.parent_folder_id));
      return { ...(await client.createAlbum(catalogId, name, { folder: true, parentId })), automation_folder_created: rootCreated };
    },
  },
  {
    name: 'lightroom_add_to_album',
    description: 'Add images to an existing album anywhere in the library, the album the user names (app-made or API-made). Only adds; never removes. Ids that are already in the album are reported as failed, not duplicated. Album ids come from lightroom_list_albums. Folders are refused.',
    inputSchema: {
      type: 'object',
      properties: {
        album_id: { type: 'string' },
        asset_ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 500 },
      },
      required: ['album_id', 'asset_ids'],
    },
    run: async ({ args, client }) => {
      if (!/^[0-9a-f]{32}$/.test(args.album_id ?? '')) throw new Error('album_id must be a 32-character album id.');
      const ids = cleanIds(args.asset_ids ?? []);
      if (!ids.length) throw new Error('asset_ids must contain at least one id.');
      const catalogId = await client.getCatalogId();
      const { records } = await loadAllAlbums(client, catalogId);
      const target = records.find((x) => x.id === args.album_id);
      if (!target) throw new Error('No album with that id in this catalog, so nothing was added.');
      if (target.subtype === 'collection_set' || target.subtype === 'project_set') throw new Error('That id is a folder, not an album, so nothing was added.');
      const r = await client.addAssetsToAlbum(catalogId, args.album_id, ids);
      return { album_id: args.album_id, requested: ids.length, added: r.added.length, failed: r.failed };
    },
  },
  {
    name: 'lightroom_sync',
    description:
      'Advance the library index now. The first sync of a large library takes several calls: keep calling until `complete` is true. Pass full=true to re-walk the whole library (this also removes images deleted in Lightroom).',
    inputSchema: { type: 'object', properties: { full: { type: 'boolean', default: false } } },
    run: async ({ args, client, db, cfg }) => {
      const ownerId = await client.getCatalogId();
      return { index: await syncOwner(await db(), client, ownerId, { full: args.full === true, maxPages: cfg.syncPageBudget }) };
    },
  },
  {
    name: 'lightroom_index_status',
    description: 'Shows how many images are indexed, whether the first sync has finished, and when the index last checked Adobe. Does not contact Adobe for images.',
    inputSchema: { type: 'object', properties: {} },
    run: (ctx) => withIndex(ctx, async () => ({}), { refresh: false }),
  },
  {
    name: 'lightroom_health',
    description: 'Check that Adobe accepts this connection and the Lightroom API is reachable.',
    inputSchema: { type: 'object', properties: {} },
    run: ({ client }) => client.health(),
  },
  {
    name: 'lightroom_list_catalogs',
    description: 'List the Lightroom catalogs this account can access.',
    inputSchema: { type: 'object', properties: {} },
    run: ({ client }) => client.listCatalogs(),
  },
  {
    name: 'lightroom_list_albums',
    description:
      'Every album and folder in the catalog, all pages, both app-made (collection, collection_set) and API-made (project, project_set) families. Each record: subtype, payload.name, payload.parent.id (the containing folder). Folders have subtype collection_set or project_set. Use lightroom_library_structure to draw the tree.',
    inputSchema: { type: 'object', properties: { ...catalogProp }, required: ['catalog_id'] },
    run: async ({ args, client }) => {
      const { records, fetched } = await loadAllAlbums(client, need(args));
      return { resources: records, fetched };
    },
  },
  {
    name: 'lightroom_list_album_assets',
    description:
      'Read-only. One page of the photos inside one album (album_id from lightroom_list_albums). Returns the raw Adobe page: each resource has the asset id, and the embedded asset details when Adobe includes them. Use lightroom_get_asset on an id for full metadata.',
    inputSchema: {
      type: 'object',
      properties: {
        ...catalogProp,
        album_id: { type: 'string', description: 'Album id from lightroom_list_albums.' },
        limit: { type: 'integer', minimum: 1, maximum: 500, default: 50 },
      },
      required: ['catalog_id', 'album_id'],
    },
    run: ({ args, client }) =>
      client.listAlbumAssets(need(args), args.album_id, { limit: args.limit ?? 50 }),
  },
  {
    name: 'lightroom_library_structure',
    description:
      'The complete folder and album structure of the account. Reads every page of all four album types (app-made: collection, collection_set; API-made: project, project_set) and draws the tree: [F] folder, [A] album, "api" marks API-made items, each with its id, and folders with album and sub-folder counts. API-made folders such as "Automation" are NOT shown by lightroom_list_albums or, usually, in the main album list of the Lightroom apps. Use `find` to locate one by name and get its full path and parent. By default only folders are drawn (to keep it short): pass include_albums for albums, folder_id to draw one folder.',
    inputSchema: {
      type: 'object',
      properties: {
        find: { type: 'string', description: 'Part of a folder or album name. Returns each match with its path, parent, type and how it was made.' },
        folder_id: { type: 'string', description: 'Draw only this folder and everything inside it.' },
        include_albums: { type: 'boolean', default: false, description: 'Also list albums, not just folders.' },
        max_depth: { type: 'integer', minimum: 1, maximum: 20, default: 12 },
      },
    },
    run: async ({ args, client }) => {
      const catalogId = await client.getCatalogId();
      const { records, fetched } = await loadAllAlbums(client, catalogId);
      const structure = buildStructure(records);
      const root = args.folder_id ? parentOf(args.folder_id) : null;
      const failed = Object.values(fetched).some((v) => String(v).startsWith('failed'));
      return {
        catalog_id: catalogId,
        complete: !failed,
        fetched,
        summary: summarize(structure),
        how_to_tell: HOW_TO_TELL,
        ...(args.find ? { matches: findNodes(structure, args.find) } : {}),
        tree: drawTree(structure, { rootId: root, includeAlbums: args.include_albums === true, maxDepth: args.max_depth ?? 12 }),
      };
    },
  },
  {
    name: 'lightroom_list_assets',
    description: 'List one page of assets (images by default). Pass next_url from a previous result for the next page.',
    inputSchema: {
      type: 'object',
      properties: {
        ...catalogProp,
        limit: { type: 'integer', minimum: 1, maximum: 500, default: 50 },
        subtype: { type: 'string', default: 'image' },
        next_url: { type: 'string' },
      },
      required: ['catalog_id'],
    },
    run: ({ args, client }) =>
      client.listAssetsPage(need(args), {
        limit: args.limit ?? 50,
        subtype: args.subtype ?? 'image',
        nextUrl: args.next_url ?? null,
      }),
  },
  {
    name: 'lightroom_list_all_assets',
    description: 'Read up to `max` raw asset records across pages. Output is very large (about 10 KB per image). Prefer lightroom_search_assets for finding images.',
    inputSchema: {
      type: 'object',
      properties: { ...catalogProp, max: { type: 'integer', minimum: 1, maximum: 1000, default: 300 } },
      required: ['catalog_id'],
    },
    run: ({ args, client }) =>
      client.listAllAssets(need(args), { max: args.max ?? 300, subtype: 'image', pageSize: 500 }),
  },
  {
    name: 'lightroom_get_asset',
    description: 'Get full metadata for one asset.',
    inputSchema: {
      type: 'object',
      properties: { ...catalogProp, asset_id: { type: 'string' } },
      required: ['catalog_id', 'asset_id'],
    },
    run: ({ args, client }) => client.getAsset(need(args), args.asset_id),
  },
  {
    name: 'lightroom_apply_edit',
    description:
      'Apply edits to an image by URL: Auto Tone, presets (by URL, up to 10) and Lightroom-style sliders (exposure, contrast, highlights, shadows, whites, blacks, saturation, vibrance, clarity, dehaze, texture, vignette, sharpening, noise reduction). ' +
      'Adobe runs the edit as a job: this returns a job_id and status_url. Call lightroom_edit_status to check it. ' +
      'The source must be an https URL that Adobe can read, and the result is written to Adobe-hosted storage that expires. ' +
      'It tries Photoshop API v2 first and falls back to the legacy Lightroom endpoint only if v2 reports the route missing (the legacy route also needs output_url).',
    inputSchema: {
      type: 'object',
      properties: {
        source_url: { type: 'string', description: 'https URL of the image to edit.' },
        output_media_type: { type: 'string', enum: ['image/jpeg', 'image/png'], description: 'Result format. Default image/jpeg.' },
        auto_tone: { type: 'boolean', description: 'Apply Adobe Auto Tone.' },
        presets: {
          type: 'array',
          maxItems: 10,
          items: { type: 'string' },
          description: 'https URLs of .xmp preset files to apply, in order.',
        },
        adjustments: {
          type: 'object',
          description:
            'Slider values, e.g. {"exposure": 0.3, "vibrance": 10}. exposure is -5..5; the rest are -100..100, except sharpenRadius (0.5..3), sharpenDetail, sharpenEdgeMasking, noiseLuminance and noiseColor (0..100).',
          additionalProperties: { type: 'number' },
        },
        output_url: {
          type: 'string',
          description: 'Optional https URL where the result can be uploaded. Needed only for the legacy fallback.',
        },
      },
      required: ['source_url'],
    },
    run: ({ args, client }) => applyEdit(args, { getAuth: client.getAuth, fetchImpl: (url, init) => fetch(url, init) }),
  },
  {
    name: 'lightroom_edit_status',
    description: 'Check an edit job. Pass the status_url returned by lightroom_apply_edit.',
    inputSchema: {
      type: 'object',
      properties: { status_url: { type: 'string', description: 'The status_url from lightroom_apply_edit.' } },
      required: ['status_url'],
    },
    run: ({ args, client }) => editStatus(args.status_url, { getAuth: client.getAuth, fetchImpl: (url, init) => fetch(url, init) }),
  },
];

