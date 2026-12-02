// Preview images for Claude to look at. Fetches a rendition from Adobe and returns it as MCP image
// content. Nothing is stored: the bytes live in memory for this one request.

export const SIZES = ['640', '1280', '2048'];
export const MAX_IMAGES = 4;
const MAX_BYTES = 2_500_000; // per image, so one call cannot blow past response limits
const ID = /^[0-9a-f]{32}$/;

const b64 = (bytes) => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

// Returns MCP content blocks: for each image a text label (from the index) followed by the picture,
// or a text note saying why that image could not be shown.
export async function previewContent(db, client, ownerId, assetIds, size = '1280') {
  if (!Array.isArray(assetIds) || assetIds.length === 0) throw new Error('asset_ids must be a list of 1 to ' + MAX_IMAGES + ' asset ids.');
  if (assetIds.length > MAX_IMAGES) throw new Error(`At most ${MAX_IMAGES} images per call. Ask for the next batch in a second call.`);
  if (!SIZES.includes(size)) throw new Error(`size must be one of: ${SIZES.join(', ')}`);
  const ids = [...new Set(assetIds.map(String))];
  const bad = ids.filter((id) => !ID.test(id));
  if (bad.length) throw new Error(`Not valid asset ids: ${bad.join(', ')}`);

  const parts = await Promise.all(
    ids.map(async (id) => {
      const row = await db.prepare('SELECT file_name, captured_at, lens, model, aperture, shutter_s, iso FROM assets WHERE owner_id = ? AND asset_id = ?').bind(ownerId, id).first();
      const label = row
        ? `${id} | ${row.file_name ?? '?'} | ${row.captured_at ?? '?'} | ${row.model ?? '?'} | ${row.lens ?? '?'} | f/${row.aperture ?? '?'} | ISO ${row.iso ?? '?'}`
        : `${id} (not in the index)`;
      try {
        const { contentType, bytes } = await client.downloadRendition(ownerId, id, size);
        if (bytes.length > MAX_BYTES) return [{ type: 'text', text: `${label}\nToo large to send at size ${size} (${Math.round(bytes.length / 1024)} KB). Try a smaller size.` }];
        return [
          { type: 'text', text: label },
          { type: 'image', data: b64(new Uint8Array(bytes)), mimeType: contentType.split(';')[0] || 'image/jpeg' },
        ];
      } catch (err) {
        return [{ type: 'text', text: `${label}\nCould not fetch the preview from Adobe: ${err.message}` }];
      }
    }),
  );
  return parts.flat();
}
