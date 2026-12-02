---
name: lightroom-search
description: Search, browse, preview and organise the user's Adobe Lightroom cloud library through the lightroom MCP tools (lightroom_*). Use for album lookups, finding images by lens, camera, date or location, looking at photos, creating albums, library statistics (camera, lens, location, format breakdowns), and any question about the state of the library index or sync.
---

# Lightroom search and analytics

This skill goes with the `lightroom-mcp` server (local) or the hosted Lightroom connector. All tools are named `lightroom_*`.

## 0. Sign-in and house rules

- If any tool says the user is not signed in, call `lightroom_connect`, give the user the link it returns, and ask them to say when they have signed in. (The hosted connector signs in when it is added in Claude, so this only applies to the local server.)
- Albums and folders are only ever created inside the top-level **Automation** folder (`lightroom_create_folder`, `lightroom_create_album`). Never offer to delete, move or edit photos: no tool can.
- To look at photos, use `lightroom_preview` with asset ids from a search (at most 4 per call).

The library is reachable two ways, and they behave differently:

- **Adobe (live):** album, catalog and asset listing tools (`lightroom_list_catalogs`, `lightroom_list_albums`, `lightroom_list_assets`, `lightroom_get_asset`). Always current, works at any time, including during the first sync.
- **Index (database):** `lightroom_search_assets`, `lightroom_index_summary`, `lightroom_index_status`, `lightroom_standard_names`. Fast and searchable by EXIF (lens, camera, date, location), but only complete once the first sync has finished.

## 1. Classify the request first

| Request type | Examples | Route |
|---|---|---|
| Immediate lookup | "find the album Tibet", "show the newest photos in album X" | Adobe tools. Run now, no sync check needed. |
| Advanced search | "all images with lens X", "every photo from 2019 in Nepal" | Index. Follow section 2. |
| Analytics | "what % of my photos are on camera X" | Index. Follow sections 2 and 5. |

## 2. Before any index-dependent query

1. Call `lightroom_index_status` (cheap, does not contact Adobe).
2. If `status` is complete (`last_full_sync_at` set): run the query.
3. If the sync is not complete (`not_started` or `syncing`):
   - Tell the user plainly that the library is still being indexed, with the progress (see section 3).
   - Do not present results as complete. Offer a choice: wait for the sync, or show what has been found so far, clearly labelled as partial.
   - If the user wants to wait, keep calling `lightroom_sync` until `complete` is true, reporting progress after each pass.
4. A first-time user (`not_started`) triggers the first sync automatically. It must finish once before advanced search is trustworthy.

`lightroom_sync` only advances when called (about 3,000 images per call). Treat "keep calling until complete" as part of the job, not optional.

## 3. Progress and honesty

- Report `indexed` as a running count. If a catalog total is available from Adobe (`lightroom_list_catalogs` / listing counts), show "X of ~Y (Z%)". If no total is known, say so; never invent one.
- Partial results must be stated as partial: "Found 12 so far in 3,000 of ~Y indexed images; there may be more."
- Never say "you have N images with..." unless the index is complete.
- If `last_error` is set, tell the user and do not claim the index is healthy.

## 4. Cross-check index against Adobe

Always cross-check, never trust one side alone:

- `lightroom_search_assets` spot-checks a few results against Adobe by default (`cross_check`). For numbers that matter, run `lightroom_cross_check` with a bigger `sample`.
- Compare the index total with the Adobe total. If they differ, report the gap and its likely cause (sync in progress, or images deleted in Lightroom, which only a `full=true` sync removes) rather than hiding it.
- For album-scoped questions, list the album from Adobe and compare it to the index results for that album.
- When the two disagree, report both numbers and say which one you trust and why.

## 5. Name resolution (EXIF standardisation)

Users type loose names ("Canon 45mm f1.2", "5d4"). Resolve before searching:

1. Searches already resolve loose names and report what they matched in `resolved`. To check by hand, use `lightroom_standard_names` (kind `lens`, `model`, `country` or `city`) or `lightroom_index_summary` (group `lens` or `camera`; `refresh=false` is fine once the index is complete).
2. Match case-insensitively and fuzzily on focal length, aperture and brand; check common aliases.
3. If one match: say what you resolved it to, then search.
4. If several or none: list the closest real values and ask. Do not guess. Note when the requested item does not exist in the library at all (e.g. a lens the user may have misnamed).
5. The standardised list is kept in the index database (`lightroom_standard_names`). When the user confirms a nickname, save it with `lightroom_add_alias`. Never add an alias the user has not confirmed.

## 6. Library analytics report

When asked for library stats (or "analytics"), produce this report. Requires a complete index; otherwise label every figure partial and show indexed vs total.

1. **Total images:** index count vs Adobe cloud catalog count (section 4).
2. **Camera usage:** `lightroom_index_summary` group `camera`. Percent of total per camera.
3. **Lens usage:** group `lens`. Percent per lens.
4. **Location:** groups `country` and `city`. Percent per place, and the share of images with no location data.
5. **Format split (JPEG / RAW / video):** `lightroom_index_summary` has no format grouping. Derive it from asset metadata (`lightroom_get_asset` / `lightroom_list_all_assets`, using the asset type and file extension fields). If those fields are not available in the index, say the breakdown can't be produced from the index and offer to compute it from Adobe data, or to add a format field to the sync.

Rules for every percentage:
- State the denominator. Percentages are of all images, with an explicit "unknown / missing EXIF" row so figures sum to 100%.
- Show the count next to each percentage.
- Sort descending, and group the long tail as "other" past roughly 10 rows.
- Say when the data is partial or the Adobe and index totals disagree.

## 7. Wording

- Immediate lookups: answer directly.
- Index busy: "Your library is still being indexed (X of ~Y). I can show partial results now or wait for the full search. Which do you prefer?"
- Index complete: answer, and mention the cross-check result in one line.
