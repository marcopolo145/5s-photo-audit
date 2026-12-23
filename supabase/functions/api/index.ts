// Supabase Edge Function: AI scoring + Google Sheet / Drive saving.
// Secrets (set with `supabase secrets set`): ALLOWED, ANTHROPIC_API_KEY or GEMINI_API_KEY,
// APPS_SCRIPT_URL, APPS_SCRIPT_SECRET. Optional: CLAUDE_MODEL.

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

// The gateway has already verified the JWT; here we only read the email from it.
function emailOf(req: Request): string {
  try {
    const t = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const p = JSON.parse(atob(t.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    return String(p.email || "").toLowerCase();
  } catch {
    return "";
  }
}

function allowed(email: string): boolean {
  const list = (Deno.env.get("ALLOWED") || "").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
  if (!email || !list.length) return false; // deny by default
  return list.some((a) => (a.startsWith("@") ? email.endsWith(a) : email === a));
}


// Free tier allows 15 requests/minute per model, so work is spread over two models and falls back to the other one when busy.
const MODELS = () => (Deno.env.get("GEMINI_MODELS") || "gemini-3.1-flash-lite,gemini-3.5-flash-lite").split(",").map((x) => x.trim()).filter(Boolean);
const MODEL = () => MODELS().join(" + ");
async function sha256(t: string): Promise<string> {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t));
  return Array.from(new Uint8Array(b)).map((x) => x.toString(16).padStart(2, "0")).join("");
}
// Same photos + same question = same answer. Results are remembered so a repeat can never differ.
const REST = () => (Deno.env.get("SUPABASE_URL") || "") + "/rest/v1/ai_cache";
const SK = () => Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
async function cacheGet(key: string) {
  try {
    const r = await fetch(`${REST()}?key=eq.${key}&select=result`, { headers: { apikey: SK(), Authorization: "Bearer " + SK() } });
    const j = await r.json();
    return Array.isArray(j) && j[0] ? j[0].result : null;
  } catch { return null; }
}
async function cachePut(key: string, result: unknown) {
  try {
    await fetch(REST(), {
      method: "POST",
      headers: { apikey: SK(), Authorization: "Bearer " + SK(), "Content-Type": "application/json", Prefer: "resolution=ignore-duplicates" },
      body: JSON.stringify({ key, result, model: MODEL() }),
    });
  } catch { /* cache is optional */ }
}


// Score the same photos several times and keep the median of each indicator, so one unlucky answer cannot move the total.
const VOTES = () => Math.max(1, Math.min(5, Number(Deno.env.get("VOTES") || 3)));
// Do not wait for a slow straggler: continue as soon as k answers are in.
function firstK<T>(ps: Promise<T>[], k: number): Promise<T[]> {
  return new Promise((resolve, reject) => {
    const ok: T[] = [];
    let failed = 0, done = false;
    const finish = () => { if (!done) { done = true; ok.length ? resolve(ok.slice()) : reject(new Error("all AI calls failed")); } };
    ps.forEach((p) => p.then((v) => { ok.push(v); if (ok.length >= k) finish(); }).catch(() => { failed++; if (failed + ok.length >= ps.length) finish(); }));
  });
}
function median(a: number[]) {
  const b = [...a].sort((x, y) => x - y), m = b.length >> 1;
  return b.length % 2 ? b[m] : Math.round((b[m - 1] + b[m]) / 2);
}
function mergeVotes(votes: any[]) {
  if (votes.length === 1) return votes[0];
  const ids: string[] = [];
  votes.forEach((v) => (v.items || []).forEach((it: any) => { if (!ids.includes(it.id)) ids.push(it.id); }));
  const need = Math.ceil(votes.length / 2);
  const merged: Record<string, number | null> = {};
  ids.forEach((id) => {
    const ps = votes.map((v) => (v.items || []).find((it: any) => it.id === id)?.p).filter((p) => typeof p === "number") as number[];
    merged[id] = ps.length >= need ? median(ps) : null; // "not visible" only if most answers say so
  });
  // use the answer closest to the medians for the wording and the actions
  let best = votes[0], bd = Infinity;
  votes.forEach((v) => {
    let d = 0;
    ids.forEach((id) => {
      const p = (v.items || []).find((it: any) => it.id === id)?.p;
      d += Math.abs((typeof p === "number" ? p : -5) - (merged[id] ?? -5));
    });
    if (d < bd) { bd = d; best = v; }
  });
  const items = ids.map((id) => {
    const src = (best.items || []).find((it: any) => it.id === id) || { id };
    return { ...src, p: merged[id] };
  });
  return { ...best, items };
}

function parseJson(t: string) {
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a < 0 || b < a) throw { code: "bad_ai_reply", message: "AI reply was not JSON" };
  return JSON.parse(t.slice(a, b + 1));
}

async function ai(prompt: string, images: string[], opts: { t?: number; seed?: number; model?: string } = {}) {
  const ak = Deno.env.get("ANTHROPIC_API_KEY"), gk = Deno.env.get("GEMINI_API_KEY");
  const text = prompt + "\n\nReturn ONLY valid JSON, nothing else.";
  let out = "";
  if (ak) {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": ak, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({
        model: Deno.env.get("CLAUDE_MODEL") || "claude-sonnet-5-5",
        max_tokens: 8000,
        temperature: opts.t ?? 0,
        messages: [{
          role: "user",
          content: [
            ...images.map((d) => ({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: d } })),
            { type: "text", text },
          ],
        }],
      }),
    });
    const j = await r.json();
    if (!r.ok) throw { code: "ai_error", message: j?.error?.message || r.statusText };
    out = (j.content || []).map((c: { text?: string }) => c.text || "").join("");
  } else if (gk) {
    const model = opts.model || MODELS()[0];
    const level = Deno.env.get("GEMINI_THINKING") || "off";
    const call = async (withThinking: boolean) => {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), Number(Deno.env.get("AI_TIMEOUT_MS") || 25000));
      try {
        const cfg: Record<string, unknown> = { responseMimeType: "application/json", maxOutputTokens: 8192, temperature: opts.t ?? 0, topP: 1, seed: opts.seed ?? 20261120 };
        if (withThinking && level !== "off") cfg.thinkingConfig = { thinkingLevel: level };
        const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
          method: "POST",
          signal: ctl.signal,
          headers: { "x-goog-api-key": gk, "content-type": "application/json" },
          body: JSON.stringify({
            contents: [{ parts: [...images.map((d) => ({ inline_data: { mime_type: "image/jpeg", data: d } })), { text }] }],
            generationConfig: cfg,
          }),
        });
        const body = await resp.json(); // read inside the timeout too, so a stalled body cannot hang the audit
        return { ok: resp.ok, statusText: resp.statusText, j: body };
      } catch (e) {
        if ((e as Error).name === "AbortError") throw { code: "ai_timeout", message: "The AI took too long. Please try again." };
        throw e;
      } finally {
        clearTimeout(timer);
      }
    };
    let r = await call(true);
    let j = r.j;
    if (!r.ok && /thinking/i.test(j?.error?.message || "")) { r = await call(false); j = r.j; }
    if (!r.ok) throw { code: "ai_error", message: j?.error?.message || r.statusText };
    out = (j.candidates?.[0]?.content?.parts || []).map((p: { text?: string }) => p.text || "").join("");
  } else {
    throw { code: "no_ai_key", message: "No AI key is set on the server" };
  }
  return parseJson(out);
}

async function sheet(tool: string, args: unknown) {
  const url = Deno.env.get("APPS_SCRIPT_URL"), secret = Deno.env.get("APPS_SCRIPT_SECRET");
  if (!url || !secret) throw { code: "no_sheet_backend", message: "Google Sheet backend is not set up" };
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "text/plain" },
    body: JSON.stringify({ secret, tool, args }),
    redirect: "follow",
  });
  const t = await r.text();
  let j;
  try { j = JSON.parse(t); } catch { throw { code: "sheet_bad_reply", message: "Google script replied with: " + t.slice(0, 120) }; }
  if (!j.ok) throw { code: "tool_error", message: j.error || "Google script error" };
  return j.result;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (!allowed(emailOf(req))) return json({ error: "This account is not allowed.", code: "forbidden" }, 403);
  let b;
  try { b = await req.json(); } catch { return json({ error: "Bad request", code: "bad_request" }, 400); }
  try {
    if (b.action === "ai") return json({ json: await ai(String(b.prompt || ""), b.images || []) });
    if (b.action === "ai_multi") {
      // several prompts about the same photos: photos are uploaded once, scored in parallel, one retry each
      const imgs: string[] = b.images || [];
      const prompts: string[] = (b.prompts || []).slice(0, 8).map(String);
      const photoHash = await sha256(imgs.join("|"));
      const one = async (q: string) => {
        const key = await sha256(MODEL() + "|v" + VOTES() + "|" + q + "|" + photoHash);
        const hit = await cacheGet(key);
        if (hit) return hit;
        const n = VOTES();
        const ms = MODELS();
        const vote = async (i: number) => {
          const o = n === 1 ? { model: ms[0] } : { t: 0.4, seed: 1000 + i * 7919, model: ms[0] };
          try { return await ai(q, imgs, o); } catch (_e) { return await ai(q, imgs, { ...o, model: ms[1] || ms[0] }); }
        };
        const rs = await firstK(Array.from({ length: n }, (_, i) => vote(i)), Math.max(1, Math.ceil(n * 2 / 3)));
        const r = mergeVotes(rs);
        await cachePut(key, r);
        return r;
      };
      return json({ json: await Promise.all(prompts.map(one)), model: MODELS()[0], photo_hash: photoHash });
    }
    if (b.action === "sheet") return json({ result: await sheet(String(b.tool || ""), b.args) });
  } catch (e) {
    const x = e as { code?: string; message?: string };
    return json({ error: x.message || String(e), code: x.code || "server_error" }, 500);
  }
  return json({ error: "Unknown action", code: "bad_request" }, 400);
});
