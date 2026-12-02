// Thin client for the Lightroom Services API (base https://lr.adobe.io/v2).
// Endpoint shapes follow Adobe's published Lightroom docs (catalog > albums/assets > renditions).
// Links are resolved against the response's `base` as RFC 3986 relative URIs, per Adobe's
// "Links and Pagination" guide, rather than hand-built.

export class LightroomError extends Error {
  constructor(message, { status, body } = {}) {
    super(message);
    this.name = 'LightroomError';
    this.status = status;
    this.body = body;
  }
}

const enc = encodeURIComponent;
export const MAX_PAGE = 500; // Adobe: asset listing `limit` maximum is 500.
export const MAX_ALBUM_PAGES = 50; // Safety cap for listAllAlbums (50 pages is about 5,000 albums and folders).

export class LightroomClient {
  // getAuth({ force }) -> { clientId, accessToken }; supplied by auth.mjs makeAuth().
  constructor(cfg, { fetchImpl = fetch, getAuth }) {
    this.baseUrl = cfg.baseUrl;
    this.fetchImpl = fetchImpl;
    this.getAuth = getAuth;
  }

  async #send(url, { accept = 'application/json', retried = false, method = 'GET', json } = {}) {
    const { clientId, accessToken } = await this.getAuth({ force: retried });
    const headers = { 'x-api-key': clientId, authorization: `Bearer ${accessToken}`, accept };
    const init = { method, headers };
    if (json !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(json);
    }
    const res = await this.fetchImpl(url, init);
    if (res.status === 401 && !retried) return this.#send(url, { accept, retried: true, method, json });
    if (!res.ok) {
      const body = (await res.text()).slice(0, 500);
      const hint =
        res.status === 403
          ? ' Likely causes: the Developer Console project does not have the Lightroom API added, the Client ID is not entitled to Lightroom Services, or the integration is not approved for this account. Check the project in Developer Console, then run lightroom_health.'
          : '';
      throw new LightroomError(`Lightroom API returned HTTP ${res.status} for ${new URL(url).pathname}.${hint}`, {
        status: res.status,
        body,
      });
    }
    return res;
  }

  // Adobe prefixes every JSON body with `while(1){}` (an anti-hijacking guard). Strip it before parsing.
  async #parseJson(res) {
    const text = await res.text();
    return JSON.parse(text.replace(/^\s*while\s*\(\s*1\s*\)\s*\{\s*\}\s*/, ''));
  }

  async #json(pathOrUrl) {
    const url = new URL(pathOrUrl, this.baseUrl);
    return this.#parseJson(await this.#send(url));
  }

  health() {
    return this.#json('/v2/health');
  }

  // Adobe documents a single GET /v2/catalog that returns the user's catalog (not a list endpoint).
  listCatalogs() {
    return this.#json('/v2/catalog');
  }

  // The signed-in user's catalog id. Adobe's token decides which catalog this is, so it is a trustworthy owner key.
  async getCatalogId() {
    const body = await this.listCatalogs();
    const id = body?.id ?? body?.resources?.[0]?.id;
    if (!id) throw new LightroomError('Adobe returned no catalog for this account.');
    return id;
  }

  listAlbums(catalogId) {
    return this.#json(`/v2/catalogs/${enc(catalogId)}/albums`);
  }

  // Every album and folder in the catalog, following Adobe's next links (about 100 per page).
  // Stops after MAX_ALBUM_PAGES pages as a safety limit.
  async listAllAlbums(catalogId, { maxPages = MAX_ALBUM_PAGES } = {}) {
    let url = new URL(`/v2/catalogs/${enc(catalogId)}/albums`, this.baseUrl);
    const resources = [];
    let pages = 0;
    while (url && pages < maxPages) {
      const page = await this.#parseJson(await this.#send(url));
      pages += 1;
      resources.push(...(page.resources ?? []));
      const next = page.links?.next?.href;
      url = next ? new URL(next, page.base ?? url.toString()) : null;
    }
    return { resources, pages, truncated: Boolean(url) };
  }

  // Every album of one subtype ("project" albums or "project_set" folders), following next links.
  async listAlbumsOfSubtype(catalogId, subtype) {
    let url = new URL(`/v2/catalogs/${enc(catalogId)}/albums`, this.baseUrl);
    url.searchParams.set('subtype', subtype);
    const all = [];
    for (let i = 0; i < 20 && url; i += 1) {
      const page = await this.#parseJson(await this.#send(url));
      all.push(...(page.resources ?? []));
      const next = page.links?.next?.href;
      url = next ? new URL(next, page.base ?? url.toString()) : null;
    }
    return all;
  }

  // Writes. Adobe wants the client to generate the id (RFC 4122 UUID without dashes). Albums created
  // through the API are "project" albums, tied to this integration's API key (serviceId).
  async createAlbum(catalogId, name, { albumId = crypto.randomUUID().replaceAll('-', ''), folder = false, parentId = null } = {}) {
    const { clientId } = await this.getAuth();
    const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
    await this.#send(new URL(`/v2/catalogs/${enc(catalogId)}/albums/${enc(albumId)}`, this.baseUrl), {
      method: 'PUT',
      json: {
        subtype: folder ? 'project_set' : 'project',
        serviceId: clientId,
        payload: { userCreated: now, userUpdated: now, name, ...(parentId ? { parent: { id: parentId } } : {}), publishInfo: { version: 3 } },
      },
    });
    return { album_id: albumId, name, kind: folder ? 'folder' : 'album', parent_id: parentId };
  }

  // Adobe accepts at most 50 assets per call. Returns per-batch outcomes so a partial failure is visible.
  async addAssetsToAlbum(catalogId, albumId, assetIds) {
    const out = { added: [], failed: [] };
    for (let i = 0; i < assetIds.length; i += 50) {
      const batch = assetIds.slice(i, i + 50);
      try {
        await this.#send(new URL(`/v2/catalogs/${enc(catalogId)}/albums/${enc(albumId)}/assets`, this.baseUrl), {
          method: 'PUT',
          json: { resources: batch.map((id) => ({ id })) },
        });
        out.added.push(...batch);
      } catch (err) {
        out.failed.push({ asset_ids: batch, error: err.message, status: err.status, body: err.body });
      }
    }
    return out;
  }

  getAsset(catalogId, assetId) {
    return this.#json(`/v2/catalogs/${enc(catalogId)}/assets/${enc(assetId)}`);
  }

  // One page of the assets inside an album (read only). Adobe caps `limit` at 500.
  async listAlbumAssets(catalogId, albumId, { limit = 50 } = {}) {
    const url = new URL(`/v2/catalogs/${enc(catalogId)}/albums/${enc(albumId)}/assets`, this.baseUrl);
    url.searchParams.set('embed', 'asset');
    url.searchParams.set('limit', String(Math.min(Math.max(1, limit), MAX_PAGE)));
    return this.#parseJson(await this.#send(url));
  }

  // One page of assets. Pass `nextUrl` (from a previous page) to continue. `limit` is capped at Adobe's
  // documented maximum of 500. `updatedSince` (ISO timestamp) lists only assets changed since then.
  async listAssetsPage(catalogId, { limit = 50, subtype = 'image', nextUrl = null, updatedSince = null } = {}) {
    let url;
    if (nextUrl) {
      url = new URL(nextUrl, this.baseUrl);
    } else {
      url = new URL(`/v2/catalogs/${enc(catalogId)}/assets`, this.baseUrl);
      url.searchParams.set('limit', String(Math.min(Math.max(1, limit), MAX_PAGE)));
      if (subtype) url.searchParams.set('subtype', subtype);
      if (updatedSince) url.searchParams.set('updated_since', updatedSince);
    }
    const page = await this.#parseJson(await this.#send(url));
    const base = page.base ?? url.toString();
    const nextHref = page.links?.next?.href;
    return {
      count: (page.resources ?? []).length,
      resources: page.resources ?? [],
      next: nextHref ? new URL(nextHref, base).toString() : null,
    };
  }

  // Walks pages up to `max` assets so a caller can read a whole library in one go.
  async listAllAssets(catalogId, { max = 500, subtype = 'image', pageSize = MAX_PAGE } = {}) {
    const resources = [];
    let nextUrl = null;
    let pages = 0;
    do {
      const page = await this.listAssetsPage(catalogId, { limit: pageSize, subtype, nextUrl });
      resources.push(...page.resources);
      nextUrl = page.next;
      pages += 1;
    } while (nextUrl && resources.length < max);
    return { resources: resources.slice(0, max), pages, truncated: Boolean(nextUrl) };
  }

  // Returns the rendition as raw bytes. Only derived images are documented, not originals.
  async downloadRendition(catalogId, assetId, renditionType = '2048') {
    const url = new URL(
      `/v2/catalogs/${enc(catalogId)}/assets/${enc(assetId)}/renditions/${enc(renditionType)}`,
      this.baseUrl,
    );
    const res = await this.#send(url, { accept: 'image/*' });
    return {
      contentType: res.headers.get('content-type') ?? 'application/octet-stream',
      bytes: Buffer.from(await res.arrayBuffer()),
    };
  }
}
