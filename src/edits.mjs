// Photo edits through Adobe Firefly Services.
//
// Primary route: Photoshop API v2 `POST /v2/edit` (photoshop-api.adobe.io). It covers Auto Tone,
// presets (by URL), XMP, and the Lightroom-style sliders.
//
// Fallback route: the legacy Lightroom `POST /lrService/{presets|edit|autoTone}` (image.adobe.io).
// Adobe lists these as ended (end-of-life July 31, 2026), so the fallback only runs when v2 says the
// route is gone (404, 410 or 501). Other errors (400, 401, 403, 5xx) are returned as they are, because a
// retry on the legacy route would hide them. The legacy route needs an output upload URL, so it runs
// only when the caller provides one.
import { LightroomError } from './lightroom-client.mjs';

export const V2_BASE = 'https://photoshop-api.adobe.io';
export const V1_BASE = 'https://image.adobe.io';
export const FALLBACK_STATUSES = new Set([404, 410, 501]);
export const MAX_PRESETS = 10;
export const MEDIA_TYPES = ['image/jpeg', 'image/png'];

// Flat adjustment names accepted by the tool, with their v2 location and legacy (v1) option name.
// Ranges come from Adobe's Apply Edits documentation (Exposure -5..5; the others -100..100 unless noted).
const ADJUSTMENTS = {
  exposure: { v2: ['light', 'exposure'], v1: 'Exposure', range: [-5, 5] },
  contrast: { v2: ['light', 'contrast'], v1: 'Contrast', range: [-100, 100] },
  highlights: { v2: ['light', 'highlights'], v1: 'Highlights', range: [-100, 100] },
  shadows: { v2: ['light', 'shadows'], v1: 'Shadows', range: [-100, 100] },
  whites: { v2: ['light', 'whites'], v1: 'Whites', range: [-100, 100] },
  blacks: { v2: ['light', 'blacks'], v1: 'Blacks', range: [-100, 100] },
  saturation: { v2: ['color', 'saturation'], v1: 'Saturation', range: [-100, 100] },
  vibrance: { v2: ['color', 'vibrance'], v1: 'Vibrance', range: [-100, 100] },
  clarity: { v2: ['effects', 'clarity'], v1: 'Clarity', range: [-100, 100] },
  dehaze: { v2: ['effects', 'dehaze'], v1: 'Dehaze', range: [-100, 100] },
  texture: { v2: ['effects', 'texture'], v1: 'Texture', range: [-100, 100] },
  vignette: { v2: ['effects', 'vignette'], v1: 'VignetteAmount', range: [-100, 100] },
  sharpenDetail: { v2: ['sharpen', 'detail'], v1: 'SharpenDetail', range: [0, 100] },
  sharpenRadius: { v2: ['sharpen', 'radius'], v1: 'SharpenRadius', range: [0.5, 3] },
  sharpenEdgeMasking: { v2: ['sharpen', 'edgeMasking'], v1: 'SharpenEdgeMasking', range: [0, 100] },
  noiseLuminance: { v2: ['noiseReduction', 'luminance'], v1: 'NoiseReduction', range: [0, 100] },
  noiseColor: { v2: ['noiseReduction', 'color'], v1: 'ColorNoiseReduction', range: [0, 100] },
};

export function validateHttpsUrl(value, label) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} must be a full https URL.`);
  }
  if (url.protocol !== 'https:') throw new Error(`${label} must use https.`);
  return url.toString();
}

// Returns a clean { name: number } map. Rejects unknown names, non-numbers and out-of-range values.
export function validateAdjustments(input = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('adjustments must be an object such as { "exposure": 0.5, "vibrance": 10 }.');
  }
  const out = {};
  for (const [name, value] of Object.entries(input)) {
    const spec = ADJUSTMENTS[name];
    if (!spec) throw new Error(`Unknown adjustment "${name}". Allowed: ${Object.keys(ADJUSTMENTS).join(', ')}.`);
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`adjustments.${name} must be a number.`);
    const [min, max] = spec.range;
    if (value < min || value > max) throw new Error(`adjustments.${name} must be between ${min} and ${max}.`);
    out[name] = value;
  }
  return out;
}

export function validatePresets(presets = []) {
  if (!Array.isArray(presets)) throw new Error('presets must be a list of https URLs.');
  if (presets.length > MAX_PRESETS) throw new Error(`At most ${MAX_PRESETS} presets per request.`);
  return presets.map((p) => validateHttpsUrl(p, 'Each preset'));
}

// Validates everything the tool accepts, so both routes start from the same checked input.
export function normalizeEdit(args = {}) {
  const sourceUrl = validateHttpsUrl(args.source_url, 'source_url');
  const mediaType = args.output_media_type ?? 'image/jpeg';
  if (!MEDIA_TYPES.includes(mediaType)) throw new Error(`output_media_type must be one of: ${MEDIA_TYPES.join(', ')}.`);
  const adjustments = validateAdjustments(args.adjustments);
  const presets = validatePresets(args.presets);
  const autoTone = args.auto_tone === true;
  const outputUrl = args.output_url ? validateHttpsUrl(args.output_url, 'output_url') : null;
  if (!autoTone && presets.length === 0 && Object.keys(adjustments).length === 0) {
    throw new Error('Nothing to do: set auto_tone, presets or adjustments.');
  }
  return { sourceUrl, mediaType, adjustments, presets, autoTone, outputUrl };
}

// Body for Photoshop API v2 POST /v2/edit. Only the groups that are used are included.
export function buildV2Body(edit) {
  const edits = {};
  if (edit.autoTone) edits.autoTone = true;
  if (edit.presets.length) edits.presets = edit.presets.map((url) => ({ source: { url } }));
  for (const [name, value] of Object.entries(edit.adjustments)) {
    const [group, field] = ADJUSTMENTS[name].v2;
    edits[group] = { ...(edits[group] ?? {}), [field]: value };
  }
  return {
    image: { source: { url: edit.sourceUrl } },
    edits,
    outputs: [{ destination: { validityPeriod: 3600 }, mediaType: edit.mediaType }],
  };
}

// Legacy route. One operation per call, because each legacy operation is its own endpoint.
export function legacyRoute(edit) {
  const ops = [edit.autoTone, edit.presets.length > 0, Object.keys(edit.adjustments).length > 0].filter(Boolean).length;
  if (ops !== 1) {
    throw new LightroomError('The legacy fallback handles one operation per request (auto_tone, presets or adjustments). Split the request.');
  }
  if (!edit.outputUrl) {
    throw new LightroomError('The legacy fallback needs output_url, a writable upload URL for the result.');
  }
  const inputs = { source: { href: edit.sourceUrl, storage: 'external' } };
  const outputs = [{ href: edit.outputUrl, type: edit.mediaType, storage: 'external' }];
  if (edit.autoTone) {
    return { path: `${V1_BASE}/lrService/autoTone`, body: { inputs, outputs } };
  }
  if (edit.presets.length) {
    const options = { presets: edit.presets.map((href) => ({ href, storage: 'external' })) };
    return { path: `${V1_BASE}/lrService/presets`, body: { inputs, options, outputs } };
  }
  const options = {};
  for (const [name, value] of Object.entries(edit.adjustments)) options[ADJUSTMENTS[name].v1] = value;
  return { path: `${V1_BASE}/lrService/edit`, body: { inputs, options, outputs } };
}

// getAuth({ force }) -> { clientId, accessToken }, as in lightroom-client.mjs. A 401 retries once with a fresh token.
async function send(fetchImpl, getAuth, url, { method = 'POST', json } = {}, retried = false) {
  const { clientId, accessToken } = await getAuth({ force: retried });
  const headers = { 'x-api-key': clientId, authorization: `Bearer ${accessToken}`, accept: 'application/json' };
  const init = { method, headers };
  if (json !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(json);
  }
  const res = await fetchImpl(url, init);
  if (res.status === 401 && !retried) return send(fetchImpl, getAuth, url, { method, json }, true);
  return res;
}

async function jobFrom(res, path) {
  const text = await res.text();
  let body = {};
  try {
    body = JSON.parse(text);
  } catch {
    /* keep empty */
  }
  const statusUrl = body.statusUrl ?? body._links?.self?.href ?? null;
  const jobId = body.jobId ?? (statusUrl ? statusUrl.split('/').pop() : null);
  if (!statusUrl && !jobId) throw new LightroomError(`Edit request accepted by ${path} but no job was returned.`, { status: res.status, body: text.slice(0, 300) });
  return { route: path.includes('/lrService/') ? 'legacy' : 'v2', job_id: jobId, status_url: statusUrl };
}

// Runs one edit: v2 first, legacy fallback only when v2 reports the route missing.
export async function applyEdit(args, { fetchImpl = fetch, getAuth }) {
  const edit = normalizeEdit(args);
  const v2Url = `${V2_BASE}/v2/edit`;
  const res = await send(fetchImpl, getAuth, v2Url, { json: buildV2Body(edit) });
  if (res.ok) return jobFrom(res, v2Url);

  const v2Body = (await res.text()).slice(0, 300);
  if (!FALLBACK_STATUSES.has(res.status)) {
    throw new LightroomError(`Photoshop API v2 /v2/edit returned HTTP ${res.status}.`, { status: res.status, body: v2Body });
  }
  const legacy = legacyRoute(edit); // throws with a clear message if the fallback cannot run
  const legacyRes = await send(fetchImpl, getAuth, legacy.path, { json: legacy.body });
  if (!legacyRes.ok) {
    throw new LightroomError(
      `Photoshop API v2 returned HTTP ${res.status} and the legacy fallback ${legacy.path} returned HTTP ${legacyRes.status}. Adobe lists the Lightroom endpoints as ended, so the legacy route may no longer work.`,
      { status: legacyRes.status, body: (await legacyRes.text()).slice(0, 300) },
    );
  }
  return jobFrom(legacyRes, legacy.path);
}

// Polls a job. The URL must be on an Adobe Firefly host, because the bearer token is sent to it.
export async function editStatus(statusUrl, { fetchImpl = fetch, getAuth }) {
  const url = validateHttpsUrl(statusUrl, 'status_url');
  const host = new URL(url).host;
  if (host !== new URL(V2_BASE).host && host !== new URL(V1_BASE).host) {
    throw new Error('status_url must be a job status URL from the edit response.');
  }
  const res = await send(fetchImpl, getAuth, url, { method: 'GET' });
  const text = await res.text();
  if (!res.ok) throw new LightroomError(`Job status returned HTTP ${res.status}.`, { status: res.status, body: text.slice(0, 300) });
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text.slice(0, 2000) };
  }
}
