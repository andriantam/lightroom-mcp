// Standardised names for EXIF values (lens, camera model, country, city).
//
// Photos store the same thing many ways ("Canon RF24-105mm F2.8 L IS USM Z" vs "RF24-105mm F2.8 L IS USM Z",
// "iPhone 15 Pro back triple camera 6.765mm f/1.78" vs "... back camera ..."). Each distinct stored value
// (the "raw" value) maps to one canonical name. Users type loose names ("Canon 45mm f1.2"), which are matched
// against the canonical names and their aliases. Nothing here touches the database, so it is easy to test.

// Lower-case, fold accents, and drop everything except letters and digits.
// "RF 45mm f/1.2" and "RF45mm F1.2" both become "rf45mmf12".
export const foldKey = (s) =>
  String(s ?? '')
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');

import { CAMERA_MODELS } from './camera-models.mjs';

const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const trimNum = (n) => String(+n);

// ---------- lenses ----------

const UNNAMED = '(unnamed lens)';
const MOUNTS = /^(EF-S|EF-M|EF|RF-S|RF|FE|E)(?=\d|\s)/;
const CANON_MOUNTS = new Set(['EF-S', 'EF-M', 'EF', 'RF-S', 'RF']);

// Returns { canonical, status }. status 'flagged' means the stored value is not a real lens name,
// so a person should look at it before it is trusted.
export function canonicalLens(raw) {
  let s = clean(raw);
  if (!s || /^[-\s]+$/.test(s)) return { canonical: UNNAMED, status: 'flagged' };

  // Some files only record a focal length ("45.0mm", "24.0-105.0mm", "1-65535mm") and no lens name.
  const focal = s.match(/^(\d+(?:\.\d+)?)(?:\s*-\s*(\d+(?:\.\d+)?))?\s*mm$/i);
  if (focal) {
    const a = Number(focal[1]);
    const b = focal[2] === undefined ? null : Number(focal[2]);
    if (a < 1 || (b !== null && b > 2000)) return { canonical: UNNAMED, status: 'flagged' };
    return { canonical: `${b === null ? trimNum(a) : `${trimNum(a)}-${trimNum(b)}`}mm (no lens name)`, status: 'flagged' };
  }

  s = s
    .replace(/^(Canon|Sony)\s+/i, '') // brand repeated in front of the mount
    .replace(/^(EF-S|EF-M|EF|RF-S|RF)\s+(?=\d)/i, '$1') // "EF 70-300" -> "EF70-300"
    .replace(/\bback (?:triple|dual wide|dual) camera\b/i, 'back camera'); // same iPhone lens, different label
  return { canonical: s, status: 'auto' };
}

// ---------- cameras ----------

const BRANDS = new Map([
  ['canon', 'Canon'], ['sony', 'Sony'], ['nikon', 'Nikon'], ['nikoncorporation', 'Nikon'],
  ['fujifilm', 'Fujifilm'], ['fujiphotofilmcoltd', 'Fujifilm'], ['olympus', 'Olympus'], ['olympusimagingcorp', 'Olympus'],
  ['apple', 'Apple'], ['dji', 'DJI'], ['oneplus', 'OnePlus'], ['honor', 'Honor'], ['huawei', 'Huawei'],
  ['samsung', 'Samsung'], ['xiaomi', 'Xiaomi'], ['lgelectronics', 'LG'], ['arashivision', 'Insta360'], ['snowcorp', 'Snowcorp'],
]);

// Brand word removed from the front of a model: "Canon EOS R8" -> "EOS R8", "ILCE-7M4" stays.
const stripBrand = (model) => {
  const lead = String(model).match(/^(\S+)\s+(.*)$/);
  return lead && BRANDS.has(foldKey(lead[1])) ? lead[2] : String(model);
};

// make + model -> one display name, e.g. ("SONY", "ILCE-7M4") -> "Sony A7 IV (ILCE-7M4)" when the code is
// in camera-models.mjs, else "Sony ILCE-7M4". The raw code is always kept in the name so it stays searchable.
export function canonicalCamera(make, model) {
  const m = clean(model);
  const mk = clean(make);
  if (!m && !mk) return { canonical: '(unknown camera)', status: 'flagged' };
  if (!m) return { canonical: BRANDS.get(foldKey(mk)) ?? mk, status: 'auto' };

  // Brand shown once: use the make if known, else a brand word at the start of the model.
  let brand = BRANDS.get(foldKey(mk)) ?? null;
  let body = m;
  const lead = m.match(/^(\S+)\s+(.*)$/);
  if (lead && BRANDS.has(foldKey(lead[1]))) {
    brand ??= BRANDS.get(foldKey(lead[1]));
    if (BRANDS.get(foldKey(lead[1])) === brand) body = lead[2];
  }
  if (!brand && mk) brand = mk;
  const friendly = CAMERA_MODELS[foldKey(body)]?.name;
  if (friendly) return { canonical: `${friendly} (${body})`, status: 'auto' };
  return { canonical: brand ? `${brand} ${body}` : body, status: 'auto' };
}

// ---------- places ----------

const COUNTRY_CANON = new Map([["people'srepublicofchina", 'China']]);
const PLACE_ALIASES = {
  country: {
    China: ['prc', 'mainlandchina', "people'srepublicofchina"],
    Malaysia: ['my', 'msia'], Singapore: ['sg', 'sgp'], Germany: ['deutschland'], Austria: ['osterreich'],
    Italy: ['italia'], 'Hong Kong': ['hk', 'hongkong'], 'Sri Lanka': ['ceylon'],
  },
  city: {
    Malacca: ['melaka'], Penang: ['pulaupinang', 'georgetown'], Munich: ['munchen'], Nuremberg: ['nurnberg'],
    Gothenburg: ['goteborg'], Rome: ['roma'], 'Ganzi Tibetan Autonomous Prefecture': ['ganzi', 'garze', 'kardze'],
  },
};

export function canonicalPlace(kind, raw) {
  const s = clean(raw);
  if (!s) return { canonical: '(unknown)', status: 'flagged' };
  if (kind === 'country') {
    const key = String(s).normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase().replace(/\s+/g, '');
    return { canonical: COUNTRY_CANON.get(key) ?? s, status: 'auto' };
  }
  return { canonical: s, status: 'auto' };
}

// ---------- one entry point + aliases ----------

export function canonicalName(kind, raw, { make } = {}) {
  if (kind === 'lens') return canonicalLens(raw);
  if (kind === 'model') return canonicalCamera(make, raw);
  return canonicalPlace(kind, raw);
}

// Every key (see foldKey) that should resolve to this canonical name.
export function aliasKeys(kind, canonical) {
  const keys = new Set([foldKey(canonical)]);

  if (kind === 'lens') {
    const mount = canonical.match(MOUNTS)?.[1] ?? null;
    const spec = canonical.match(/(\d+(?:\.\d+)?(?:-\d+(?:\.\d+)?)?)mm\s*[fF]?\/?\s*(\d+(?:\.\d+)?(?:-\d+(?:\.\d+)?)?)?/);
    if (spec) {
      const focal = `${spec[1]}mm`;
      const heads = ['', mount ?? '', ...(mount && CANON_MOUNTS.has(mount) ? ['canon', `canon ${mount}`] : [])];
      for (const head of heads) {
        keys.add(foldKey(`${head} ${focal}`));
        if (spec[2]) {
          keys.add(foldKey(`${head} ${focal} f${spec[2]}`));
          keys.add(foldKey(`${head} f${spec[2]} ${focal}`));
        }
      }
    }
  }

  if (kind === 'model') {
    // A mapped body looks like "Sony A7 IV (ILCE-7M4)": the code is in brackets, the friendly name before it.
    const inBrackets = canonical.match(/^(.*?)\s*\(([^)]+)\)$/);
    const code = inBrackets ? inBrackets[2] : stripBrand(canonical);
    const entry = CAMERA_MODELS[foldKey(code)];
    const brandWord = canonical.split(' ')[0];
    // The code alone, brand + code ("SONY ILCE-7M4"), and every friendly alias, with and without the brand.
    for (const k of [code, `${brandWord} ${code}`, inBrackets?.[1] ?? '']) keys.add(foldKey(k));
    for (const a of entry?.aliases ?? []) {
      keys.add(foldKey(a));
      keys.add(foldKey(`${brandWord} ${a}`));
    }
    for (const rawBrand of [...BRANDS.keys()].filter((b) => BRANDS.get(b) === brandWord)) keys.add(`${rawBrand}${foldKey(code)}`);

    const noBrand = stripBrand(inBrackets ? inBrackets[1] : canonical);
    const noEos = noBrand.replace(/^EOS\s+/i, ''); // "EOS R6 Mark III" is just "R6 Mark III" to most people
    keys.add(foldKey(noBrand));
    keys.add(foldKey(noEos));
    for (const base of [canonical, noBrand, noEos]) {
      const mark = base.match(/^(.*?)\s*Mark (I{1,3}|IV|V)$/);
      if (mark) {
        const n = { I: 1, II: 2, III: 3, IV: 4, V: 5 }[mark[2]];
        for (const form of [`${mark[1]} ${mark[2]}`, `${mark[1]} mk${n}`, `${mark[1]} m${n}`, `${mark[1]} mark ${n}`]) keys.add(foldKey(form));
      }
    }
  }

  if (kind === 'country' || kind === 'city') {
    for (const a of PLACE_ALIASES[kind][canonical] ?? []) keys.add(foldKey(a));
    const short = canonical.replace(/\s+(District|Prefecture)$/i, '');
    if (short !== canonical) keys.add(foldKey(short));
  }

  keys.delete('');
  return keys;
}

// Rough similarity for "did you mean" suggestions (Dice coefficient on character pairs).
export function similarity(a, b) {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const pairs = (s) => {
    const m = new Map();
    for (let i = 0; i < s.length - 1; i += 1) m.set(s.slice(i, i + 2), (m.get(s.slice(i, i + 2)) ?? 0) + 1);
    return m;
  };
  const pa = pairs(a);
  const pb = pairs(b);
  let hit = 0;
  for (const [k, n] of pa) hit += Math.min(n, pb.get(k) ?? 0);
  return (2 * hit) / (a.length - 1 + (b.length - 1));
}
