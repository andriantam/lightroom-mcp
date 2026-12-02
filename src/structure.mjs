// The whole folder / album structure of a Lightroom catalog.
//
// Adobe has no separate "folder" type. Both folders and albums are `album` records, told apart by
// `subtype`. Two families exist:
//   app-made:  collection (album)  / collection_set (folder)   - what the Lightroom apps create and show
//   API-made:  project (album)     / project_set (folder)      - created through the API, tied to one
//                                                                 integration (`serviceId`)
// A plain "list albums" call returns only the app-made family, so API-made folders (such as "Automation")
// do not appear in it. Each family must be asked for by subtype.

export const SUBTYPES = ['collection', 'collection_set', 'project', 'project_set'];
const FOLDER = new Set(['collection_set', 'project_set']);

// Fields that tell a folder from an album, and an app-made one from an API-made one. Returned with every
// answer so the rules are visible, not assumed.
export const HOW_TO_TELL = {
  folder_or_album: 'subtype: collection_set or project_set = folder, collection or project = album. Folders also lack the /rels/album_assets link that albums have.',
  app_or_api: 'subtype: collection and collection_set are made in the Lightroom apps. project and project_set are made through the API and carry a serviceId.',
  nesting: 'payload.parent.id (and the /rels/parent_album link) names the containing folder. No parent means top level.',
};

const parentOf = (r) => r.payload?.parent?.id ?? null;

export function toNode(r) {
  return {
    id: r.id,
    name: r.payload?.name ?? '(unnamed)',
    kind: FOLDER.has(r.subtype) ? 'folder' : 'album',
    subtype: r.subtype,
    made_by: r.subtype?.startsWith('project') ? 'api' : 'app',
    parent_id: parentOf(r),
    created: r.created ?? null,
    updated: r.updated ?? null,
    has_album_assets_link: Boolean(r.links?.['/rels/album_assets']),
    service_id: r.serviceId ?? null,
    hidden_in_organize: r.payload?.hideInOrganize ?? undefined,
  };
}

// Records from all four subtypes -> nodes with a path and a place in the tree.
export function buildStructure(records) {
  const nodes = new Map();
  for (const r of records) nodes.set(r.id, toNode(r));
  for (const n of nodes.values()) n.parent_found = n.parent_id ? nodes.has(n.parent_id) : true;

  const children = new Map();
  for (const n of nodes.values()) {
    const key = n.parent_id && nodes.has(n.parent_id) ? n.parent_id : null;
    if (!children.has(key)) children.set(key, []);
    children.get(key).push(n);
  }
  const byName = (a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name, undefined, { numeric: true }) : a.kind === 'folder' ? -1 : 1);
  for (const list of children.values()) list.sort(byName);

  const pathOf = (n) => {
    const parts = [];
    for (let cur = n, hops = 0; cur && hops < 30; hops += 1) {
      parts.unshift(cur.name);
      cur = cur.parent_id ? nodes.get(cur.parent_id) : null;
    }
    return parts.join(' / ');
  };
  for (const n of nodes.values()) n.path = n.parent_found ? pathOf(n) : `(parent ${n.parent_id} not found) / ${n.name}`;

  return { nodes, children };
}

function count(children, id) {
  let folders = 0;
  let albums = 0;
  for (const c of children.get(id) ?? []) {
    if (c.kind === 'folder') {
      folders += 1;
      const sub = count(children, c.id);
      folders += sub.folders;
      albums += sub.albums;
    } else albums += 1;
  }
  return { folders, albums };
}

// Draws the tree as indented lines. `[F]` folder, `[A]` album, `api` marks API-made items.
export function drawTree(structure, { rootId = null, includeAlbums = false, maxDepth = 12 } = {}) {
  const { children, nodes } = structure;
  const lines = [];
  const walk = (parent, depth) => {
    for (const n of children.get(parent) ?? []) {
      if (n.kind === 'album' && !includeAlbums) continue;
      const tag = `${n.kind === 'folder' ? '[F]' : '[A]'}${n.made_by === 'api' ? ' api' : ''}`;
      let info = '';
      if (n.kind === 'folder') {
        const c = count(children, n.id);
        info = ` (${c.albums} albums, ${c.folders} sub-folders)`;
      }
      lines.push(`${'  '.repeat(depth)}${tag} ${n.name}${info}  ${n.id}${n.parent_found ? '' : '  !parent missing'}`);
      if (n.kind === 'folder' && depth < maxDepth) walk(n.id, depth + 1);
    }
  };
  if (rootId && !nodes.has(rootId)) throw new Error(`No folder with id ${rootId}.`);
  walk(rootId, 0);
  return lines;
}

export function summarize(structure) {
  const by = {};
  for (const n of structure.nodes.values()) by[n.subtype] = (by[n.subtype] ?? 0) + 1;
  const all = [...structure.nodes.values()];
  return {
    folders: all.filter((n) => n.kind === 'folder').length,
    albums: all.filter((n) => n.kind === 'album').length,
    by_subtype: by,
    top_level: (structure.children.get(null) ?? []).length,
    orphans: all.filter((n) => !n.parent_found).length,
  };
}

export function findNodes(structure, text) {
  const q = String(text).toLowerCase();
  return [...structure.nodes.values()].filter((n) => n.name.toLowerCase().includes(q)).sort((a, b) => a.path.localeCompare(b.path));
}

// Reads every page of every subtype. A failure on one subtype is reported, not hidden.
export async function loadAllAlbums(client, catalogId) {
  const settled = await Promise.all(
    SUBTYPES.map(async (s) => {
      try {
        return { subtype: s, records: await client.listAlbumsOfSubtype(catalogId, s) };
      } catch (err) {
        return { subtype: s, records: [], error: err.message };
      }
    }),
  );
  return {
    records: settled.flatMap((s) => s.records),
    fetched: Object.fromEntries(settled.map((s) => [s.subtype, s.error ? `failed: ${s.error}` : s.records.length])),
  };
}
