# Heads, Bodies & Legs

Exquisite-corpse drawing game. Static front end + one Netlify Function + Netlify Blobs.

## Deploy

```
npm install
netlify deploy --prod
```

Or push to a repo and connect it in the Netlify UI. No build step — Blobs is zero-config on Netlify. The game itself needs no env vars; only the optional Lab (below) does.

Local: `netlify dev` (Blobs runs against a local sandbox).

## How it works

- `GET /api/assign` — hands the visitor whichever part is scarcest in the pending pool.
- `POST /api/submit` — stores the PNG as a blob (`i/{uuid}`) and a pending record (`p/{part}/{invertedTs}-{whoTag}-{uuid}`). Then lists all three pools; if each has at least one entry it takes the oldest of each (preferring three distinct contributors), writes a character record (`c/…`), updates each contributor's index (`m/{who}`), deletes the pendings, and returns the finished character to the lucky submitter.
- `GET /api/gallery` — newest first, 12 per page, cursor pagination.
- `GET /api/mine?who=` — characters containing the visitor's localStorage id.
- `GET /api/img/{uuid}` — serves part PNGs, immutable-cached. Only completed characters ever expose these URLs, so in-progress parts can't be browsed.

Contributor identity is a `crypto.randomUUID()` in localStorage — anonymous, per-browser.

## The Lab (`/lab.html`)

An experiment, deliberately not linked from the game and gated by a password. It lists finished characters and lets you send one to OpenAI's image-edit endpoint asking it to join the three parts into a single coherent figure while keeping the hand-drawn style. The prompt is an editable textarea on the page — that's the point of it, so you can iterate without redeploying.

Joining is a manual, one-at-a-time export rather than something the game does on completion. That's deliberate: `/join` spends money, so it isn't wired to anything the public can trigger.

**On the gate.** `lab.html` is a static file, so hiding the page proves nothing — anyone could read its source and call the endpoints directly. The check that matters is server-side on `/api/lab-upload` and `/join`, which require an `x-lab-key` header matching `LAB_PASSWORD` (compared with `timingSafeEqual`, trimmed at both ends because HTTP strips whitespace around header values anyway). Both fail closed: with no `LAB_PASSWORD` set, nothing can spend. The lock screen on the page is only there so the UI isn't a wall of buttons that all 401.

- `POST /api/lab-upload` — takes the composited PNG and parks it at `t/{uuid}`. A sync function, so it gets the 6MB body limit.
- `POST /join` — a [background function](https://docs.netlify.com/build/functions/background-functions/) (up to 15 minutes; image edits routinely outrun the 10s sync limit). It receives only `{id, imgKey, prompt}`. **Background functions are invoked asynchronously and so cap the request payload at 256KB** — a composited character blows straight through that, which is why the image is uploaded separately and only its key travels with the job. Returns 202 immediately, so every outcome — success, upstream error, missing key, cap reached — is written to a `j/{charId}` record instead of being returned.
- `GET /api/lab?ids=…` — polls those records; the page checks every 2s and also uses it to re-show joins from earlier visits.

The page flattens the three parts into one PNG on a canvas before uploading, scaling the long edge to 1536 and snapping both edges to a multiple of 16 (what gpt-image wants, and it keeps input tokens down). Results are stored as ordinary `i/{uuid}` blobs and served through `/api/img/{uuid}`; the originals are never touched and the main gallery is unchanged. The token `usage` the API reports is kept on the job record and shown under each result, so per-join cost is measured rather than guessed.

| Env var | Default | |
|---|---|---|
| `OPENAI_API_KEY` | — | Required. Without it the Lab reports the problem on the page and spends nothing. |
| `LAB_PASSWORD` | — | Required. Unset means the Lab is fully locked, not open. |
| `LAB_DAILY_CAP` | `50` | Joins allowed per UTC day. The endpoint is public and each call costs money. |
| `LAB_MODEL` | `gpt-image-2` | |
| `LAB_SIZE` / `LAB_QUALITY` | unset | Omitted from the request unless set, so the model picks. |

## Caveats

- Blobs has no transactions: two simultaneous submits could, rarely, both claim the same pending part. The stakes are one duplicated body part in the gallery; the loser's delete is a no-op.
- Image cap is ~1.1 MB decoded; line-art PNGs at 1080×540 come in far under that.
- Parts drawn before the canvas grew are 1080×360; the gallery renders each part at its own aspect ratio, so old and new parts stack together fine.
