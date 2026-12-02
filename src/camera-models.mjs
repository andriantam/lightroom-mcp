// Mapping from camera body codes (what the EXIF Model field actually says) to the names people use.
//
// Key: the model code folded to lower-case letters and digits, with the brand word removed
//      ("SONY ILCE-7M4" -> model "ILCE-7M4" -> key "ilce7m4"; "Canon EOS M50m2" -> "eosm50m2").
// name:    friendly display name. The code stays in the standard name, e.g. "Sony A7 IV (ILCE-7M4)".
// aliases: other ways people type it. The raw code, and brand + code, are always searchable too.
//
// Add a line here when you learn a code. A body with no line (or no name) keeps its code as its name,
// so it is always found by the code. Only add names that are certain.
export const CAMERA_MODELS = {
  ilce7m4: { name: 'Sony A7 IV', aliases: ['a7iv', 'a74', 'alpha 7 iv', 'a7m4'] },
  ilce6000: { name: 'Sony A6000', aliases: ['a6000', 'alpha 6000'] },
  ilce7c: { name: 'Sony A7C', aliases: ['a7c', 'alpha 7c'] },
  a6003: { name: 'OnePlus 6', aliases: ['op6'] },
  elel29: { name: 'Huawei P30', aliases: ['p30'] },
  smn770f: { name: 'Samsung Galaxy Note10 Lite', aliases: ['note10 lite', 'galaxy note 10 lite'] },
  lgh870ds: { name: 'LG G6', aliases: ['g6'] },
  eosm50m2: { name: 'Canon EOS M50 Mark II', aliases: ['m50 ii', 'm50 mark ii', 'eos m50 mark ii'] },
  eoskissx10: { aliases: ['250d', 'eos 250d', 'rebel sl3', 'eos rebel sl3'] },
  eosrebelt1i: { aliases: ['500d', 'eos 500d'] },
  eos600d: { aliases: ['rebel t3i', 'eos rebel t3i'] },
  eos1100d: { aliases: ['rebel t3', 'eos rebel t3'] },
  // Code only for now: DJI drone body. Searchable as "FC3682" and "DJI FC3682". Add its name here once confirmed.
  fc3682: {},
  fc1102: {},
};
