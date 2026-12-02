// House rule: everything this connector creates lives under one top-level folder named "Automation",
// so it never clutters the user's own workspace. Projects are sub-folders of it, albums sit in those.
export const ROOT_NAME = 'Automation';

const parentId = (r) => r.payload?.parent?.id ?? null;

// Finds the Automation folder (top level, so no parent) or creates it. Returns { id, folders }.
export async function ensureAutomation(client, catalogId) {
  const folders = await client.listAlbumsOfSubtype(catalogId, 'project_set');
  const root = folders.find((f) => f.payload?.name === ROOT_NAME && !parentId(f));
  if (root) return { id: root.id, folders, created: false };
  const made = await client.createAlbum(catalogId, ROOT_NAME, { folder: true });
  return { id: made.album_id, folders: [...folders, { id: made.album_id, payload: { name: ROOT_NAME } }], created: true };
}

// True when `id` is the root or sits somewhere beneath it.
export function isInside(rootId, id, rows) {
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (let cur = id, hops = 0; cur && hops < 20; hops += 1) {
    if (cur === rootId) return true;
    cur = parentId(byId.get(cur) ?? {});
  }
  return false;
}

// The folder new work goes into: Automation itself when none is asked for, otherwise the requested
// folder, which must already be inside Automation.
export async function resolveParent(client, catalogId, requested) {
  const root = await ensureAutomation(client, catalogId);
  if (!requested) return { parentId: root.id, rootId: root.id, rootCreated: root.created };
  if (!isInside(root.id, requested, root.folders)) {
    throw new Error(`Folder ${requested} is not inside the "${ROOT_NAME}" folder. All work must go in "${ROOT_NAME}" or one of its sub-folders.`);
  }
  return { parentId: requested, rootId: root.id, rootCreated: root.created };
}
