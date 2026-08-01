import { getStore } from "@netlify/blobs";
import { randomUUID, timingSafeEqual } from "node:crypto";

export const config = { path: "/api/*" };

const PARTS = ["head", "body", "legs"];
const store = () => getStore({ name: "hbl", consistency: "strong" });

const j = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json" },
  });

// pending key: p/{part}/{invertedTs}-{whoTag}-{uuid}
// lexicographic sort ascending = newest first; reversed = oldest first
const invTs = () => String(1e13 - Date.now()).padStart(13, "0");
const whoTag = (key) => key.split("/")[2].split("-")[1];

// Lab gate. lab.html is a static file, so hiding it proves nothing — the check
// that matters is here, on the endpoints that cost money. Fails closed: with no
// LAB_PASSWORD set, nothing can spend.
// trimmed both sides: HTTP strips whitespace around header values anyway, so an
// env var with a stray trailing space would otherwise never match
const labAuthed = (req) => {
  const want = Buffer.from((process.env.LAB_PASSWORD || "").trim());
  const got = Buffer.from((req.headers.get("x-lab-key") || "").trim());
  return want.length > 0 && want.length === got.length && timingSafeEqual(want, got);
};

const iurl = (k) => "/api/img/" + k.slice(2);
const pub = (key, c) => ({
  id: key,
  head: iurl(c.head),
  body: iurl(c.body),
  legs: iurl(c.legs),
  ts: c.ts,
});

export default async (req) => {
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/api\//, "");
  const s = store();

  // ---- serve a part image (only completed characters ever expose these urls)
  if (path.startsWith("img/")) {
    const buf = await s.get(`i/${path.slice(4)}`, { type: "arrayBuffer" });
    if (!buf) return new Response("not found", { status: 404 });
    return new Response(buf, {
      headers: {
        "content-type": "image/png",
        "cache-control": "public, max-age=31536000, immutable",
      },
    });
  }

  // ---- which part should this visitor draw? (the scarcest)
  if (path === "assign") {
    const counts = {};
    for (const p of PARTS)
      counts[p] = (await s.list({ prefix: `p/${p}/` })).blobs.length;
    const min = Math.min(...PARTS.map((p) => counts[p]));
    const pool = PARTS.filter((p) => counts[p] === min);
    return j({ part: pool[Math.floor(Math.random() * pool.length)] });
  }

  // ---- submit a drawing
  if (path === "submit" && req.method === "POST") {
    let body;
    try {
      body = await req.json();
    } catch {
      return j({ error: "bad request" }, 400);
    }
    const { part, img, who } = body || {};
    if (!PARTS.includes(part) || typeof who !== "string" || !who || who.length > 64)
      return j({ error: "bad request" }, 400);
    if (
      typeof img !== "string" ||
      !img.startsWith("data:image/png;base64,") ||
      img.length > 1_500_000
    )
      return j({ error: "bad image" }, 400);

    const bytes = Buffer.from(img.slice("data:image/png;base64,".length), "base64");
    const id = randomUUID();
    const imgKey = `i/${id}`;
    await s.set(imgKey, bytes);

    const pKey = `p/${part}/${invTs()}-${who.replace(/[^a-z0-9]/gi, "").slice(0, 8)}-${id}`;
    await s.setJSON(pKey, { img: imgKey, who });

    // ---- try to assemble a character
    const lists = {};
    for (const p of PARTS) {
      const { blobs } = await s.list({ prefix: `p/${p}/` });
      lists[p] = blobs.map((b) => b.key).sort().reverse(); // oldest first
    }
    if (!PARTS.every((p) => lists[p].length)) return j({ done: false });

    // prefer three distinct contributors where the pool allows it
    const chosen = {};
    const used = new Set();
    for (const p of PARTS) {
      const key = lists[p].find((k) => !used.has(whoTag(k))) || lists[p][0];
      chosen[p] = key;
      used.add(whoTag(key));
    }

    const metas = {};
    for (const p of PARTS) {
      metas[p] = await s.get(chosen[p], { type: "json" });
      if (!metas[p]) return j({ done: false }); // lost a race; the other request built it
    }

    const cKey = `c/${invTs()}-${randomUUID()}`;
    const char = {
      head: metas.head.img,
      body: metas.body.img,
      legs: metas.legs.img,
      who: PARTS.map((p) => metas[p].who),
      ts: Date.now(),
    };
    await s.setJSON(cKey, char);

    for (const w of new Set(char.who)) {
      const mKey = `m/${w}`;
      const arr = (await s.get(mKey, { type: "json" })) || [];
      arr.unshift(cKey);
      await s.setJSON(mKey, arr.slice(0, 200));
    }
    for (const p of PARTS) await s.delete(chosen[p]);

    return j({ done: true, char: pub(cKey, char) });
  }

  // ---- gallery, newest first, paged
  if (path === "gallery") {
    const { blobs } = await s.list({ prefix: "c/" });
    const keys = blobs.map((b) => b.key).sort(); // newest first
    const cursor = url.searchParams.get("cursor");
    const start = cursor ? keys.indexOf(cursor) + 1 : 0;
    const page = keys.slice(start, start + 12);
    const chars = [];
    for (const k of page) {
      const c = await s.get(k, { type: "json" });
      if (c) chars.push(pub(k, c));
    }
    return j({
      chars,
      cursor: keys.length > start + 12 ? page[page.length - 1] : null,
    });
  }

  // ---- lab: stash a composited character ahead of the join (see lab.html)
  // this sync function accepts 6MB, but the background function that does the
  // actual join is capped at a 256KB *request* payload, so the image can't
  // travel with the job — only its key can
  if (path === "lab-upload" && req.method === "POST") {
    if (!labAuthed(req)) return j({ error: "locked" }, 401);
    let body;
    try {
      body = await req.json();
    } catch {
      return j({ error: "bad request" }, 400);
    }
    const { img } = body || {};
    if (
      typeof img !== "string" ||
      !img.startsWith("data:image/png;base64,") ||
      img.length > 5_000_000
    )
      return j({ error: "bad image" }, 400);
    const key = `t/${randomUUID()}`;
    await s.set(key, Buffer.from(img.slice("data:image/png;base64,".length), "base64"));
    return j({ key });
  }

  // ---- lab: is this password right? (lets the page lock its own UI)
  if (path === "lab-check") {
    if (!labAuthed(req))
      return j(
        { error: process.env.LAB_PASSWORD ? "Wrong password." : "LAB_PASSWORD is not set on this deploy." },
        401,
      );
    return j({ ok: true });
  }

  // ---- lab: status of AI join jobs, keyed by character id (see lab.html)
  if (path === "lab") {
    const ids = (url.searchParams.get("ids") || "")
      .split(",")
      .filter((x) => x.startsWith("c/"))
      .slice(0, 24);
    const jobs = {};
    for (const id of ids) {
      const rec = await s.get("j/" + id.replace(/\//g, "_"), { type: "json" });
      if (!rec) continue;
      jobs[id] = rec.status === "done" ? { ...rec, img: iurl(rec.img) } : rec;
    }
    return j({ jobs });
  }

  // ---- characters this visitor contributed to
  if (path === "mine") {
    const who = url.searchParams.get("who") || "";
    if (!who) return j({ chars: [] });
    const arr = (await s.get(`m/${who}`, { type: "json" })) || [];
    const chars = [];
    for (const k of arr.slice(0, 60)) {
      const c = await s.get(k, { type: "json" });
      if (c) chars.push(pub(k, c));
    }
    return j({ chars });
  }

  return j({ error: "not found" }, 404);
};
