import { getStore } from "@netlify/blobs";
import { randomUUID, timingSafeEqual } from "node:crypto";

// Background function: returns 202 immediately and then runs for up to 15
// minutes, which is what image editing needs. Nothing it does after the 202
// can reach the client, so every outcome is written to the job record and the
// lab page polls /api/lab for it.
export const config = { path: "/join", method: "POST", background: true };

const store = () => getStore({ name: "hbl", consistency: "strong" });

// job record for one character: c/123-abc -> j/c_123-abc
const jobKey = (id) => "j/" + id.replace(/\//g, "_");

const MODEL = process.env.LAB_MODEL || "gpt-image-2";
const DAILY_CAP = Number(process.env.LAB_DAILY_CAP || 50);

// deliberately duplicated from api.mjs: Netlify bundles each function
// separately, and this is the endpoint that actually spends money
const labAuthed = (req) => {
  const want = Buffer.from((process.env.LAB_PASSWORD || "").trim());
  const got = Buffer.from((req.headers.get("x-lab-key") || "").trim());
  return want.length > 0 && want.length === got.length && timingSafeEqual(want, got);
};

export default async (req) => {
  const s = store();
  let id = null;

  // the client is long gone by now; the job record is the only channel back
  const fail = async (error, status = 500) => {
    if (id) await s.setJSON(jobKey(id), { status: "error", error, ts: Date.now() });
    return new Response(error, { status });
  };

  try {
    // before anything else, and before any record is written: an unauthorised
    // caller shouldn't be able to touch job state at all
    if (!labAuthed(req)) return new Response("locked", { status: 401 });

    const body = await req.json();
    id = typeof body?.id === "string" && body.id.startsWith("c/") ? body.id : null;
    if (!id) return new Response("bad id", { status: 400 });

    // only the key travels: this function is invoked asynchronously and so is
    // capped at a 256KB request payload, well under a composited character
    const { imgKey, prompt } = body;
    if (typeof imgKey !== "string" || !/^t\/[0-9a-f-]{36}$/.test(imgKey))
      return fail("bad image key", 400);
    if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 4000)
      return fail("bad prompt", 400);

    const key = process.env.OPENAI_API_KEY;
    if (!key) return fail("OPENAI_API_KEY is not set on this deploy.");

    // fetch the upload before touching the cap, so a stale key costs no quota
    const bytes = await s.get(imgKey, { type: "arrayBuffer" });
    if (!bytes) return fail("the uploaded image went missing — try again", 400);
    await s.delete(imgKey); // one-shot: a retry re-uploads

    // soft daily cap — this endpoint spends money and anyone can reach it
    const day = new Date().toISOString().slice(0, 10);
    const nKey = `lab/n/${day}`;
    const used = (await s.get(nKey, { type: "json" })) || 0;
    if (used >= DAILY_CAP)
      return fail(`Daily cap of ${DAILY_CAP} joins reached. Try again tomorrow.`, 429);
    await s.setJSON(nKey, used + 1);

    await s.setJSON(jobKey(id), { status: "pending", ts: Date.now() });

    const fd = new FormData();
    fd.append("model", MODEL);
    fd.append("image", new Blob([bytes], { type: "image/png" }), "character.png");
    fd.append("prompt", prompt);
    fd.append("n", "1");
    // both optional: gpt-image-2 sizes the output from the input by default
    if (process.env.LAB_SIZE) fd.append("size", process.env.LAB_SIZE);
    if (process.env.LAB_QUALITY) fd.append("quality", process.env.LAB_QUALITY);

    const r = await fetch("https://api.openai.com/v1/images/edits", {
      method: "POST",
      headers: { authorization: `Bearer ${key}` }, // no content-type: fetch sets the boundary
      body: fd,
      signal: AbortSignal.timeout(10 * 60_000),
    });

    const out = await r.json().catch(() => null);
    if (!r.ok) return fail(out?.error?.message || `image edit failed (HTTP ${r.status})`, 502);

    const b64 = out?.data?.[0]?.b64_json;
    if (!b64) return fail("no image came back", 502);

    const outKey = `i/${randomUUID()}`;
    await s.set(outKey, Buffer.from(b64, "base64"));
    // usage is what the bill is actually computed from — keep it so the page
    // can show real numbers instead of an estimate
    await s.setJSON(jobKey(id), {
      status: "done",
      img: outKey,
      model: MODEL,
      usage: out.usage || null,
      ts: Date.now(),
    });

    return new Response("ok");
  } catch (e) {
    return fail(String(e?.message || e));
  }
};
