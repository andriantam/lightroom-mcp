// Unit tests for the edit routes. Adobe is mocked with a fake fetch, so no account or network is needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyEdit, buildV2Body, editStatus, legacyRoute, normalizeEdit, validateAdjustments } from '../src/edits.mjs';

const SOURCE = 'https://files.example.test/in.jpg';
const OUTPUT = 'https://files.example.test/out.jpg';
const getAuth = async () => ({ clientId: 'cid', accessToken: 'tok' });

// fake fetch: routes[url] = () => Response
function fakeFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    const make = routes[String(url)];
    if (!make) return new Response('no route', { status: 404 });
    return make(init);
  };
  return { fetchImpl, calls };
}

const jobOk = () => Response.json({ jobId: 'job-1', statusUrl: 'https://photoshop-api.adobe.io/v2/status/job-1' });

test('validateAdjustments rejects unknown names, bad types and out-of-range values', () => {
  assert.deepEqual(validateAdjustments({ exposure: 0.5, vibrance: 10 }), { exposure: 0.5, vibrance: 10 });
  assert.throws(() => validateAdjustments({ hueShift: 3 }), /Unknown adjustment/);
  assert.throws(() => validateAdjustments({ exposure: '1' }), /must be a number/);
  assert.throws(() => validateAdjustments({ exposure: 6 }), /between -5 and 5/);
  assert.throws(() => validateAdjustments({ sharpenRadius: 4 }), /between 0.5 and 3/);
  assert.throws(() => validateAdjustments(['exposure']), /must be an object/);
});

test('normalizeEdit requires https and something to do', () => {
  assert.throws(() => normalizeEdit({ source_url: 'http://x.test/a.jpg', auto_tone: true }), /must use https/);
  assert.throws(() => normalizeEdit({ source_url: SOURCE }), /Nothing to do/);
  assert.throws(() => normalizeEdit({ source_url: SOURCE, auto_tone: true, output_media_type: 'image/gif' }), /output_media_type/);
  assert.throws(() => normalizeEdit({ source_url: SOURCE, presets: Array(11).fill(SOURCE) }), /At most 10/);
});

test('buildV2Body groups sliders under the v2 field names', () => {
  const body = buildV2Body(
    normalizeEdit({ source_url: SOURCE, auto_tone: true, adjustments: { exposure: 0.3, vibrance: 10, vignette: -20, sharpenRadius: 1.2, noiseColor: 15 } }),
  );
  assert.equal(body.image.source.url, SOURCE);
  assert.equal(body.edits.autoTone, true);
  assert.deepEqual(body.edits.light, { exposure: 0.3 });
  assert.deepEqual(body.edits.color, { vibrance: 10 });
  assert.deepEqual(body.edits.effects, { vignette: -20 });
  assert.deepEqual(body.edits.sharpen, { radius: 1.2 });
  assert.deepEqual(body.edits.noiseReduction, { color: 15 });
  assert.deepEqual(body.outputs, [{ destination: { validityPeriod: 3600 }, mediaType: 'image/jpeg' }]);
});

test('buildV2Body wraps preset URLs as source.url', () => {
  const body = buildV2Body(normalizeEdit({ source_url: SOURCE, presets: ['https://files.example.test/p1.xmp'] }));
  assert.deepEqual(body.edits.presets, [{ source: { url: 'https://files.example.test/p1.xmp' } }]);
});

test('v2 success returns the v2 job and makes no legacy call', async () => {
  const { fetchImpl, calls } = fakeFetch({ 'https://photoshop-api.adobe.io/v2/edit': jobOk });
  const out = await applyEdit({ source_url: SOURCE, adjustments: { exposure: 0.2 } }, { fetchImpl, getAuth });
  assert.equal(out.route, 'v2');
  assert.equal(out.job_id, 'job-1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.headers['x-api-key'], 'cid');
  assert.equal(calls[0].init.headers.authorization, 'Bearer tok');
});

test('v2 404 falls back to the legacy edit route when output_url is given', async () => {
  const { fetchImpl, calls } = fakeFetch({
    'https://photoshop-api.adobe.io/v2/edit': () => new Response('gone', { status: 404 }),
    'https://image.adobe.io/lrService/edit': () => Response.json({ _links: { self: { href: 'https://image.adobe.io/lrService/status/job-9' } } }),
  });
  const out = await applyEdit({ source_url: SOURCE, adjustments: { exposure: 0.2, clarity: 5 }, output_url: OUTPUT }, { fetchImpl, getAuth });
  assert.equal(out.route, 'legacy');
  assert.equal(out.job_id, 'job-9');
  const legacyBody = JSON.parse(calls[1].init.body);
  assert.deepEqual(legacyBody.options, { Exposure: 0.2, Clarity: 5 });
  assert.deepEqual(legacyBody.inputs, { source: { href: SOURCE, storage: 'external' } });
  assert.deepEqual(legacyBody.outputs, [{ href: OUTPUT, type: 'image/jpeg', storage: 'external' }]);
});

test('v2 404 without output_url does not call legacy and says why', async () => {
  const { fetchImpl, calls } = fakeFetch({ 'https://photoshop-api.adobe.io/v2/edit': () => new Response('gone', { status: 404 }) });
  await assert.rejects(applyEdit({ source_url: SOURCE, auto_tone: true }, { fetchImpl, getAuth }), /needs output_url/);
  assert.equal(calls.length, 1);
});

test('non-fallback errors (400, 403) are returned without trying the legacy route', async () => {
  for (const status of [400, 403]) {
    const { fetchImpl, calls } = fakeFetch({ 'https://photoshop-api.adobe.io/v2/edit': () => new Response('nope', { status }) });
    await assert.rejects(applyEdit({ source_url: SOURCE, auto_tone: true, output_url: OUTPUT }, { fetchImpl, getAuth }), new RegExp(`HTTP ${status}`));
    assert.equal(calls.length, 1, `no fallback for ${status}`);
  }
});

test('legacy route handles one operation per request', () => {
  assert.throws(() => legacyRoute(normalizeEdit({ source_url: SOURCE, auto_tone: true, adjustments: { exposure: 1 }, output_url: OUTPUT })), /one operation/);
  assert.equal(legacyRoute(normalizeEdit({ source_url: SOURCE, auto_tone: true, output_url: OUTPUT })).path, 'https://image.adobe.io/lrService/autoTone');
  assert.equal(
    legacyRoute(normalizeEdit({ source_url: SOURCE, presets: ['https://files.example.test/p.xmp'], output_url: OUTPUT })).path,
    'https://image.adobe.io/lrService/presets',
  );
});

test('editStatus refuses URLs off Adobe hosts, so the token is never sent elsewhere', async () => {
  const { fetchImpl, calls } = fakeFetch({});
  await assert.rejects(editStatus('https://evil.example.test/status', { fetchImpl, getAuth }), /job status URL/);
  assert.equal(calls.length, 0);
});

test('editStatus polls an Adobe status URL with auth', async () => {
  const url = 'https://photoshop-api.adobe.io/v2/status/job-1';
  const { fetchImpl, calls } = fakeFetch({ [url]: () => Response.json({ status: 'running' }) });
  const out = await editStatus(url, { fetchImpl, getAuth });
  assert.deepEqual(out, { status: 'running' });
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.headers.authorization, 'Bearer tok');
});
