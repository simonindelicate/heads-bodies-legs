# Heads, Bodies & Legs

Exquisite-corpse drawing game. Static front end + one Netlify Function + Netlify Blobs.

## Deploy

```
npm install
netlify deploy --prod
```

Or push to a repo and connect it in the Netlify UI. No env vars, no build step — Blobs is zero-config on Netlify.

Local: `netlify dev` (Blobs runs against a local sandbox).

## How it works

- `GET /api/assign` — hands the visitor whichever part is scarcest in the pending pool.
- `POST /api/submit` — stores the PNG as a blob (`i/{uuid}`) and a pending record (`p/{part}/{invertedTs}-{whoTag}-{uuid}`). Then lists all three pools; if each has at least one entry it takes the oldest of each (preferring three distinct contributors), writes a character record (`c/…`), updates each contributor's index (`m/{who}`), deletes the pendings, and returns the finished character to the lucky submitter.
- `GET /api/gallery` — newest first, 12 per page, cursor pagination.
- `GET /api/mine?who=` — characters containing the visitor's localStorage id.
- `GET /api/img/{uuid}` — serves part PNGs, immutable-cached. Only completed characters ever expose these URLs, so in-progress parts can't be browsed.

Contributor identity is a `crypto.randomUUID()` in localStorage — anonymous, per-browser.

## Caveats

- Blobs has no transactions: two simultaneous submits could, rarely, both claim the same pending part. The stakes are one duplicated body part in the gallery; the loser's delete is a no-op.
- Image cap is ~1.1 MB decoded; line-art PNGs at 1080×540 come in far under that.
- Parts drawn before the canvas grew are 1080×360; the gallery renders each part at its own aspect ratio, so old and new parts stack together fine.
