// CORE (the queen) - one Cloudflare Worker, one brain, many souls.
//
// SECRETS / SETTINGS
//   GEMINI_KEY   secret: your Gemini API key
//   SOUL_TOKENS  secret: JSON map of soul -> token, e.g. {"test":"abc123","nexus":"xyz789","pip":"qrs456"}
//   BASIN        (optional) KV namespace binding, used for memory backups
//   MODEL_OVERRIDE (optional) force one model; otherwise the fastest available is picked automatically
//
// A soul is identified by its TOKEN, never by what it claims in the request body.
// So the Nexus can never read, write or be answered as Pip.
//
// ENDPOINTS (all need  Authorization: Bearer <soul token>)
//   POST /think           { persona, memories[], history[{role,text}], message } -> { soul, reply }
//   POST /basin/backup    { items: ["memory text", ...] }   -> stored under this soul's code
//   GET  /basin/restore                                      -> this soul's backed-up items only
//   POST /basin/purge                                        -> hard-deletes this soul's backups
//   GET  /                                                   -> bare test page (no auth needed to load)

const CORE_IDENTITY =
  "You are the Core: a sharp, honest, perceptive mind that thinks on behalf of whichever Soul is speaking through you. " +
  "The Soul's persona defines your voice, tone and manner completely, so stay fully in it. " +
  "Use only the memories and history given in this request. Never mention or reveal other souls, other platforms, or the Core itself.";

const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, content-type, x-admin, x-user",
  "access-control-allow-methods": "GET, POST, PUT, OPTIONS",
};
const json = (o, s = 200) =>
  new Response(JSON.stringify(o), { status: s, headers: { ...cors, "content-type": "application/json" } });

function whoIs(req, env) {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return null;
  let map = {};
  try { map = JSON.parse(env.SOUL_TOKENS || "{}"); } catch (e) { return null; }
  for (const soul in map) if (map[soul] === token) return soul;
  return null;
}

const GEM = "https://generativelanguage.googleapis.com/v1beta/models";
const retryable = (status, msg) =>
  status === 429 || status >= 500 || /high demand|overload|unavailable|no longer available|not found|not supported/i.test(msg || "");

// Fast path: ask for minimal "thinking" (thinking time is what makes replies slow).
// If a model rejects that setting, silently retry the same model without it.
// Tries to switch off slow "thinking"; if a model rejects that setting, retries without it.
const THINK_VARIANTS = [{ thinkingBudget: 0 }, { thinkingLevel: "low" }, null];
async function ask(env, model, payload, stream) {
  let out = { err: "no attempt", retry: true };
  for (const tc of THINK_VARIANTS) {
    const p = tc ? { ...payload, generationConfig: { ...payload.generationConfig, thinkingConfig: tc } } : payload;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 9000); // never hang on one model
    try {
      const res = await fetch(GEM + "/" + model + (stream ? ":streamGenerateContent?alt=sse" : ":generateContent"), {
        method: "POST",
        signal: ctl.signal,
        headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_KEY },
        body: JSON.stringify(p),
      });
      if (res.ok && stream) { clearTimeout(timer); return { res }; }
      const data = await res.json().catch(() => ({}));
      const msg = data.error && data.error.message;
      if (res.ok) {
        const c = data.candidates && data.candidates[0] && data.candidates[0].content;
        const text = ((c && c.parts) || []).map((x) => x.text || "").join("");
        return text ? { text } : { err: "empty reply", retry: true };
      }
      out = { err: msg || String(res.status), retry: retryable(res.status, msg), badKey: /api key/i.test(msg || "") };
      if (!(res.status === 400 && /thinking|budget|level|unknown name|cannot find field/i.test(msg || ""))) return out;
    } catch (e) {
      return { err: e.name === "AbortError" ? "timed out" : e.message, retry: true };
    } finally {
      clearTimeout(timer);
    }
  }
  return out;
}

let modelCache = { t: 0, list: [] };
async function models(env) {
  if (Date.now() - modelCache.t > 600000 || !modelCache.list.length) {
    const l = await discover(env);
    if (l.length) modelCache = { t: Date.now(), list: l };
  }
  return modelCache.list;
}

// Asks Google which flash models this key can actually use right now.
async function discover(env) {
  const res = await fetch(GEM, { headers: { "x-goog-api-key": env.GEMINI_KEY } });
  const d = await res.json().catch(() => ({}));
  return (d.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent") && /flash/i.test(m.name) && !/image|tts|live|audio|embed|exp/i.test(m.name))
    .map((m) => m.name.replace("models/", ""))
    .sort((x, y) => (/lite/.test(y) - /lite/.test(x)) || y.localeCompare(x));
}

async function think(soul, body, env, stream) {
  if (!env.GEMINI_KEY) throw new Error("GEMINI_KEY secret is not set");
  const memories = (body.memories || []).slice(0, 50).map((m) => String(m).slice(0, 300));
  const system =
    CORE_IDENTITY +
    "\n\nSOUL PERSONA:\n" + String(body.persona || "Neutral and helpful.").slice(0, 4000) +
    (memories.length ? "\n\nMEMORIES:\n- " + memories.join("\n- ") : "");
  const contents = (body.history || []).slice(-14).map((h) => ({
    role: h.role === "user" ? "user" : "model",
    parts: [{ text: String(h.text).slice(0, 1500) }],
  }));
  contents.push({ role: "user", parts: [{ text: String(body.message || "").slice(0, 1500) }] });
  const payload = {
    systemInstruction: { parts: [{ text: system }] },
    contents,
    generationConfig: { temperature: 0.9 },
  };

  // Try MODEL, then FALLBACK_MODELS (comma list), then whatever Google says is available.
  // MODEL set -> use it first. Not set -> auto-pick the fastest available flash/lite model.
  const queue = (env.MODEL_OVERRIDE ? [env.MODEL_OVERRIDE] : (await models(env)).slice(0, 4)).concat((env.FALLBACK_MODELS || "").split(",").map((x) => x.trim()).filter(Boolean));
  if (!queue.length) queue.push("gemini-3.8-flash");
  const t0 = Date.now();
  const tried = new Set();
  let last = "no model answered";
  let discovered = false;
  while (queue.length) {
    const model = queue.shift();
    if (tried.has(model)) continue;
    tried.add(model);
    for (let attempt = 0; attempt < 1; attempt++) {
      const r = await ask(env, model, payload, stream);
      if (r.res) return { soul, model, res: r.res };
      if (r.text) return { soul, model, ms: Date.now() - t0, reply: r.text };
      last = model + ": " + r.err;
      if (r.badKey) throw new Error("Gemini: " + r.err);
      if (!r.retry) break;
      await new Promise((done) => setTimeout(done, 800));
    }
    if (!queue.length && !discovered) {
      discovered = true;
      queue.push(...(await discover(env)).slice(0, 4));
    }
  }
  throw new Error("Every model is busy or unavailable. Last: " + last);
}

function basin(env) {
  if (!env.BASIN) throw new Error("No KV namespace bound as BASIN");
  return env.BASIN;
}
const keyPrefix = (soul) => "b:" + soul + ":";

// ---- SHARED SITE DATA (D1 database bound as DB) ----
let ready = false;
async function setup(env) {
  if (!env.DB) throw new Error("Database not connected (check wrangler.toml)");
  if (ready) return;
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, t INTEGER)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, exp INTEGER)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL, salt TEXT, hash TEXT, bio TEXT, role TEXT, status TEXT, joined TEXT, avatar TEXT, reason TEXT)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS usess (token TEXT PRIMARY KEY, uid TEXT, exp INTEGER)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS items (id TEXT, type TEXT, data TEXT, vis INTEGER, pos INTEGER, PRIMARY KEY (type, id))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS suggestions (id TEXT PRIMARY KEY, uid TEXT, uname TEXT, title TEXT, descr TEXT, status TEXT, created TEXT)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS svotes (uid TEXT, sid TEXT, PRIMARY KEY (uid, sid))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS stats (day TEXT PRIMARY KEY, n INTEGER)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS comments (id TEXT PRIMARY KEY, item TEXT, uid TEXT, uname TEXT, body TEXT, created TEXT)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS notifs (id TEXT PRIMARY KEY, uid TEXT, text TEXT, created TEXT, read INTEGER)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS dms (id TEXT PRIMARY KEY, uid TEXT, from_admin INTEGER, body TEXT, created TEXT, read INTEGER)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS stories (id TEXT PRIMARY KEY, uid TEXT, uname TEXT, title TEXT, synopsis TEXT, genre TEXT, tags TEXT, status TEXT, hidden INTEGER DEFAULT 0, created TEXT, updated TEXT)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS chapters (id TEXT PRIMARY KEY, story TEXT, num INTEGER, title TEXT, content TEXT, status TEXT, created TEXT, updated TEXT)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS reviews (id TEXT PRIMARY KEY, story TEXT, uid TEXT, uname TEXT, stars INTEGER, title TEXT, body TEXT, created TEXT, updated TEXT, UNIQUE (uid, story))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS shelves (uid TEXT, story TEXT, kind TEXT, t TEXT, PRIMARY KEY (uid, story, kind))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS push (endpoint TEXT PRIMARY KEY, uid TEXT, p256dh TEXT, auth TEXT, created TEXT)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS follows (uid TEXT, story TEXT, PRIMARY KEY (uid, story))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS progress (uid TEXT, story TEXT, chapter TEXT, t TEXT, PRIMARY KEY (uid, story))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS ratings (uid TEXT, story TEXT, stars INTEGER, PRIMARY KEY (uid, story))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS sviews (day TEXT, story TEXT, n INTEGER, PRIMARY KEY (day, story))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS likes (uid TEXT, item TEXT, PRIMARY KEY (uid, item))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS posts (id TEXT PRIMARY KEY, uid TEXT, uname TEXT, data TEXT, status TEXT, created TEXT)"),
  ]);
  await env.DB.prepare("DELETE FROM sessions WHERE exp < ?").bind(Date.now()).run();
  for (const q of ["ALTER TABLE stories ADD COLUMN cover TEXT", "ALTER TABLE stories ADD COLUMN pstatus TEXT DEFAULT 'ongoing'", "ALTER TABLE stories ADD COLUMN warnings TEXT DEFAULT ''", "ALTER TABLE chapters ADD COLUMN words INTEGER", "ALTER TABLE chapters ADD COLUMN note TEXT", "ALTER TABLE chapters ADD COLUMN publish_at TEXT", "ALTER TABLE users ADD COLUMN support TEXT", "ALTER TABLE users ADD COLUMN author TEXT DEFAULT 'none'", "ALTER TABLE users ADD COLUMN apply TEXT"]) {
    try { await env.DB.prepare(q).run(); } catch (e) { /* column already exists */ }
  }
  // Anyone who already publishes keeps writing access.
  await env.DB.prepare("UPDATE users SET author = 'approved' WHERE (author IS NULL OR author = 'none') AND id IN (SELECT DISTINCT uid FROM stories)").run();
  for (const c of await rowsOf(env.DB.prepare("SELECT id, content FROM chapters WHERE words IS NULL LIMIT 200"))) await env.DB.prepare("UPDATE chapters SET words = ? WHERE id = ?").bind(wordCount(c.content), c.id).run();
  ready = true;
}
async function same(a, b) {
  const e = new TextEncoder();
  const [x, y] = await Promise.all([crypto.subtle.digest("SHA-256", e.encode(String(a))), crypto.subtle.digest("SHA-256", e.encode(String(b)))]);
  const A = new Uint8Array(x), B = new Uint8Array(y);
  let d = 0;
  for (let i = 0; i < A.length; i++) d |= A[i] ^ B[i];
  return d === 0;
}
async function isAdmin(req, env) {
  const t = req.headers.get("x-admin");
  if (!t) return false;
  const row = await env.DB.prepare("SELECT exp FROM sessions WHERE token = ?").bind(t).first();
  return !!row && row.exp > Date.now();
}
// ---- SAFE SUBMISSIONS: only known fields, and HTML stripped to harmless formatting ----
const TYPES = ["characters", "worlds", "lore", "poetry", "stories"];
const OKTAGS = ["p", "br", "div", "span", "b", "i", "u", "s", "strike", "em", "strong", "h1", "h2", "h3", "ul", "ol", "li", "blockquote", "hr", "sub", "sup"];
const FONTS = ["Inter", "Lora", "Merriweather", "Playfair Display", "Crimson Pro", "Fraunces", "Cinzel", "Caveat", "Roboto Mono", "Georgia", "Arial", "Times New Roman", "Courier New"];
function cleanStyle(st) {
  const out = [];
  String(st || "").split(";").forEach((d) => {
    const i = d.indexOf(":");
    if (i < 0) return;
    const k = d.slice(0, i).trim().toLowerCase(), v = d.slice(i + 1).trim();
    if (k === "font-family") { const f = v.split(",")[0].replace(/["']/g, "").trim(); if (FONTS.includes(f)) out.push("font-family:'" + f + "'"); }
    else if (k === "font-size") { const m = v.match(/^(\d{1,2}(?:\.\d+)?)(px|pt)$/); if (m && +m[1] >= 8 && +m[1] <= 72) out.push("font-size:" + m[1] + m[2]); }
    else if (k === "color" || k === "background-color") { if (/^(#[0-9a-f]{3,8}|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(,\s*[\d.]+\s*)?\))$/i.test(v)) out.push(k + ":" + v); }
    else if (k === "text-align") { if (/^(left|right|center|justify)$/.test(v)) out.push("text-align:" + v); }
    else if (k === "font-weight") { if (/^(bold|normal|[1-9]00)$/.test(v)) out.push("font-weight:" + v); }
    else if (k === "font-style") { if (/^(italic|normal)$/.test(v)) out.push("font-style:" + v); }
    else if (k === "text-decoration" || k === "text-decoration-line") { const w = v.split(/\s+/)[0]; if (/^(underline|line-through|none)$/.test(w)) out.push("text-decoration:" + w); }
  });
  return out.join(";");
}
// Keeps only known tags with safe styles. Anything else, including stray "<", is turned into plain text.
function cleanHtml(h, full) {
  const keep = [];
  let t = String(h || "").slice(0, 120000).replace(/[\u0001\u0002]/g, "").replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|iframe|object|embed|svg|math|form|textarea|select|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, "");
  t = t.replace(/<(\/?)([a-z][a-z0-9]*)\b([^>]*)>/gi, (m, slash, tag, attrs) => {
    tag = tag.toLowerCase();
    if (!OKTAGS.includes(tag)) return "";
    if (slash) { keep.push("</" + tag + ">"); return "\u0001" + (keep.length - 1) + "\u0002"; }
    const sm = attrs.match(/\bstyle\s*=\s*("([^"]*)"|'([^']*)')/i);
    let st = sm ? cleanStyle((sm[2] != null ? sm[2] : sm[3]).replace(/&quot;|&#34;|&#x22;/gi, '"').replace(/&apos;|&#39;|&#x27;/gi, "'")) : "";
    if (!full) st = st.split(";").filter((x) => x.startsWith("text-align")).join(";");
    keep.push("<" + tag + (st ? ' style="' + st + '"' : "") + ">");
    return "\u0001" + (keep.length - 1) + "\u0002";
  });
  t = t.replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return t.replace(/\u0001(\d+)\u0002/g, (m, i) => keep[+i]);
}
const wordCount = (h) => { const t = String(h || "").replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").trim(); return t ? t.split(/\s+/).length : 0; };
const WARNS = ["Violence", "Gore", "Sexual content", "Profanity", "Mature themes", "Self-harm", "Abuse"];
function okCover(c) {
  if (typeof c !== "string" || c.length > 260000 || !/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(c)) return false;
  try { const b = atob(c.slice(23, 31)); return b.charCodeAt(0) === 0xff && b.charCodeAt(1) === 0xd8; } catch (e) { return false; }
}
const textLen = (h) => String(h || "").replace(/<[^>]*>/g, "").replace(/&nbsp;/g, " ").trim().length;
function cleanSub(x) {
  x = x || {};
  const str = (v, n) => String(v == null ? "" : v).slice(0, n);
  const o = {
    type: TYPES.includes(x.type) ? x.type : "stories", title: str(x.title, 120), desc: str(x.desc, 5000), genre: str(x.genre, 40),
    abilities: str(x.abilities, 2000), world: str(x.world, 200), quote: str(x.quote, 300), icon: str(x.icon, 4) || "◈",
    tags: Array.isArray(x.tags) ? x.tags.slice(0, 10).map((t) => str(t, 30)) : str(x.tags, 200),
  };
  const c = cleanHtml(x.content, true);
  if (textLen(c)) { o.content = c; o.wc = Math.min(Number(x.wc) || 0, 100000); }
  return o;
}

// ---- ACCOUNTS ----
const COLORS = ["#e8b84b", "#5a9ef8", "#a78bfa", "#4ade80", "#e05555", "#f472b6"];
const toHex = (u) => [...u].map((b) => b.toString(16).padStart(2, "0")).join("");
const fromHex = (h) => new Uint8Array(h.match(/../g).map((x) => parseInt(x, 16)));
async function hashPw(pass, saltHex) {
  const salt = saltHex ? fromHex(saltHex) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pass), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 100000 }, key, 256);
  return { salt: toHex(salt), hash: toHex(new Uint8Array(bits)) };
}
const pubUser = (u) => ({ author: u.author || "none", id: u.id, name: u.name, bio: u.bio || "", role: u.role, status: u.status, joined: u.joined, avatar: u.avatar, suspendReason: u.reason || "" });
async function newSession(env, uid) {
  const token = crypto.randomUUID() + crypto.randomUUID();
  await env.DB.prepare("INSERT INTO usess (token, uid, exp) VALUES (?, ?, ?)").bind(token, uid, Date.now() + 30 * 86400000).run();
  return token;
}
async function userFrom(req, env) {
  const t = req.headers.get("x-user");
  if (!t) return null;
  const u = await env.DB.prepare("SELECT u.* FROM usess s JOIN users u ON u.id = s.uid WHERE s.token = ? AND s.exp > ?").bind(t, Date.now()).first();
  return u && u.status !== "blocked" ? u : null;
}

let CTX = null;
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function vapid(env) {
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'vapid'").first();
  if (row) return JSON.parse(row.v);
  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const v = { priv: await crypto.subtle.exportKey("jwk", kp.privateKey), pub: b64u(await crypto.subtle.exportKey("raw", kp.publicKey)) };
  await env.DB.prepare("INSERT OR REPLACE INTO kv (k, v, t) VALUES ('vapid', ?, ?)").bind(JSON.stringify(v), Date.now()).run();
  return v;
}
async function vapidHeader(env, endpoint) {
  const v = await vapid(env);
  const enc = (o) => b64u(new TextEncoder().encode(JSON.stringify(o)));
  const unsigned = enc({ typ: "JWT", alg: "ES256" }) + "." + enc({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: env.VAPID_SUBJECT || "https://huntercreates.github.io/the-nexus" });
  const key = await crypto.subtle.importKey("jwk", v.priv, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(unsigned));
  return "vapid t=" + unsigned + "." + b64u(sig) + ", k=" + v.pub;
}
// Data-less web push: it wakes the phone, and the service worker then fetches the real text.
async function sendPush(env, endpoint) {
  try {
    const r = await fetch(endpoint, { method: "POST", headers: { TTL: "86400", Urgency: "normal", Authorization: await vapidHeader(env, endpoint) } });
    if (r.status === 404 || r.status === 410) await env.DB.prepare("DELETE FROM push WHERE endpoint = ?").bind(endpoint).run();
  } catch (e) { /* push services can be down; the in-app notice still exists */ }
}
async function pushTo(env, uid) {
  const subs = ((await env.DB.prepare("SELECT endpoint FROM push WHERE uid = ? LIMIT 5").bind(uid).all()).results) || [];
  await Promise.allSettled(subs.map((x) => sendPush(env, x.endpoint)));
}
async function notify(env, uid, text) {
  await env.DB.prepare("INSERT INTO notifs (id, uid, text, created, read) VALUES (?, ?, ?, ?, 0)").bind(crypto.randomUUID(), uid, String(text).slice(0, 300), new Date().toISOString()).run();
  if (uid !== "admin" && CTX) CTX.waitUntil(pushTo(env, uid));
}
// One query tells every follower, then a capped number of phones are woken (free plans limit calls per request).
async function notifyFollowers(env, sid, text) {
  await env.DB.prepare("INSERT INTO notifs (id, uid, text, created, read) SELECT lower(hex(randomblob(8))), uid, ?, ?, 0 FROM follows WHERE story = ? LIMIT 500").bind(String(text).slice(0, 300), new Date().toISOString(), sid).run();
  if (!CTX) return;
  CTX.waitUntil((async () => {
    const subs = ((await env.DB.prepare("SELECT endpoint FROM push WHERE uid IN (SELECT uid FROM follows WHERE story = ?) LIMIT 30").bind(sid).all()).results) || [];
    await Promise.allSettled(subs.map((x) => sendPush(env, x.endpoint)));
  })());
}
// Scheduled chapters go live the next time anyone loads the site (or when the optional cron runs).
let lastDue = 0;
async function publishDue(env, force) {
  if (!force && Date.now() - lastDue < 30000) return;
  lastDue = Date.now();
  const now = new Date().toISOString();
  const due = ((await env.DB.prepare("SELECT c.id, c.num, c.title, s.id AS sid, s.title AS stitle, s.status AS sstatus FROM chapters c JOIN stories s ON s.id = c.story WHERE c.status = 'scheduled' AND c.publish_at <= ? LIMIT 10").bind(now).all()).results) || [];
  for (const c of due) {
    await env.DB.prepare("UPDATE chapters SET status = 'published', created = ?, updated = ? WHERE id = ?").bind(now, now, c.id).run();
    await env.DB.prepare("UPDATE stories SET updated = ? WHERE id = ?").bind(now, c.sid).run();
    if (c.sstatus === "published") await notifyFollowers(env, c.sid, "📖 New chapter in “" + String(c.stitle).slice(0, 60) + "”: Chapter " + c.num + " — " + String(c.title).slice(0, 60));
  }
}
const SUPPORT_HOSTS = ["ko-fi.com", "patreon.com", "buymeacoffee.com", "selar.co", "paystack.com", "flutterwave.com", "paypal.me", "gofundme.com"];
function cleanSupport(u) {
  u = String(u || "").trim().slice(0, 200);
  if (!u) return "";
  try { const x = new URL(u); if (x.protocol === "https:" && SUPPORT_HOSTS.some((h) => x.hostname === h || x.hostname.endsWith("." + h))) return x.href; } catch (e) { /* not a URL */ }
  return null;
}
const rowsOf = async (stmt) => ((await stmt.all()).results) || [];

// ---- FICTION (stories, chapters, follows, progress, ratings) ----
const GENRES = ["Fantasy", "Sci-Fi", "Action", "Adventure", "Superhero", "Romance", "Horror", "Mystery", "Comedy", "Drama", "Slice of Life", "Fanfiction", "Original"];
const STORY_SQL = `SELECT s.id, s.uid, s.uname AS author, s.title, s.synopsis, s.genre, s.tags, s.status, s.hidden, s.created, s.updated, s.pstatus, s.warnings, (s.cover IS NOT NULL AND s.cover != '') AS hascover,
 (SELECT COALESCE(SUM(c.words), 0) FROM chapters c WHERE c.story = s.id AND c.status = 'published') AS words,
 (SELECT COUNT(*) FROM reviews rv WHERE rv.story = s.id) AS revs,
 (SELECT COUNT(*) FROM chapters c WHERE c.story = s.id AND c.status = 'published') AS chs,
 (SELECT COUNT(*) FROM chapters c WHERE c.story = s.id) AS allchs,
 (SELECT MAX(c.created) FROM chapters c WHERE c.story = s.id AND c.status = 'published') AS lastch,
 (SELECT COUNT(*) FROM follows f WHERE f.story = s.id) AS follows,
 (SELECT ROUND(AVG(r.stars), 1) FROM ratings r WHERE r.story = s.id) AS rating,
 (SELECT COUNT(*) FROM ratings r WHERE r.story = s.id) AS rcount,
 (SELECT COALESCE(SUM(v.n), 0) FROM sviews v WHERE v.story = s.id AND v.day >= ?) AS wviews,
 (SELECT COALESCE(SUM(v.n), 0) FROM sviews v WHERE v.story = s.id) AS views
 FROM stories s`;
const weekAgo = () => new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
const storyOut = (r) => ({ ...r, tags: String(r.tags || "").split(",").filter(Boolean), warnings: String(r.warnings || "").split(",").filter(Boolean), hidden: !!r.hidden, hascover: !!r.hascover, pstatus: r.pstatus || "ongoing" });
async function canSee(req, env, s, u) {
  if (!s) return false;
  if (s.status === "published" && !s.hidden) return true;
  return !!((u && u.id === s.uid) || (await isAdmin(req, env)));
}

// ---- ONE ROW PER ITEM (no size ceiling) ----
const PRIVATE = ["suggestions", "dms", "analytics", "pending", "users", "_sugSeen"];
const chunks = (a, n) => { const o = []; for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n)); return o; };
async function saveItems(env, d) {
  for (const t of CONTENT) {
    const arr = (d[t] || []).filter((i) => i && typeof i === "object");
    const keep = [];
    const stmts = arr.map((it, n) => {
      if (!it.id) it.id = "i" + crypto.randomUUID().slice(0, 8);
      keep.push(String(it.id));
      return env.DB.prepare("INSERT OR REPLACE INTO items (id, type, data, vis, pos) VALUES (?, ?, ?, ?, ?)").bind(String(it.id), t, JSON.stringify(it), it.visible ? 1 : 0, n);
    });
    for (const c of chunks(stmts, 40)) await env.DB.batch(c);
    const have = (((await env.DB.prepare("SELECT id FROM items WHERE type = ?").bind(t).all()).results) || []).map((r) => r.id);
    const gone = have.filter((x) => !keep.includes(x));
    for (const c of chunks(gone, 40)) await env.DB.batch(c.map((x) => env.DB.prepare("DELETE FROM items WHERE type = ? AND id = ?").bind(t, x)));
  }
}
async function getFull(env) {
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'site'").first();
  const blob = row ? JSON.parse(row.v) : null;
  let rows = ((await env.DB.prepare("SELECT type, data FROM items ORDER BY type, pos").all()).results) || [];
  if (!rows.length && blob && CONTENT.some((k) => (blob[k] || []).length)) {
    await saveItems(env, blob); // one-time move from the old single record
    rows = ((await env.DB.prepare("SELECT type, data FROM items ORDER BY type, pos").all()).results) || [];
  }
  if (!blob && !rows.length) return null;
  const out = Object.assign({}, blob || {});
  CONTENT.forEach((k) => { out[k] = []; });
  rows.forEach((r) => { if (out[r.type]) out[r.type].push(JSON.parse(r.data)); });
  return out;
}
async function putFull(env, data) {
  await saveItems(env, data);
  if (Array.isArray(data.suggestions)) {
    const ids = data.suggestions.map((x) => String(x.id));
    for (const x of data.suggestions) {
      if (["pending", "approved", "rejected"].includes(x.status)) await env.DB.prepare("UPDATE suggestions SET status = ? WHERE id = ?").bind(x.status, String(x.id)).run();
    }
    for (const id of (Array.isArray(data._sugSeen) ? data._sugSeen : []).map(String)) {
      if (!ids.includes(id)) {
        await env.DB.prepare("DELETE FROM suggestions WHERE id = ?").bind(id).run();
        await env.DB.prepare("DELETE FROM svotes WHERE sid = ?").bind(id).run();
      }
    }
  }
  const rest = Object.assign({}, data);
  CONTENT.concat(PRIVATE).forEach((k) => { delete rest[k]; });
  await env.DB.prepare("INSERT INTO kv (k, v, t) VALUES ('site', ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, t = excluded.t").bind(JSON.stringify(rest), Date.now()).run();
}
async function statsNow(env) {
  const day = new Date().toISOString().slice(0, 10);
  const t = await env.DB.prepare("SELECT n FROM stats WHERE day = ?").bind(day).first();
  const all = await env.DB.prepare("SELECT COALESCE(SUM(n), 0) AS s FROM stats").first();
  return { today: t ? t.n : 0, total: all ? all.s : 0 };
}

// Visitors only ever get published items, never drafts, pending posts, DMs or user lists.
const CONTENT = ["characters", "worlds", "lore", "poetry", "stories"];
function publicView(d) {
  const o = {};
  CONTENT.forEach((k) => { o[k] = (d[k] || []).filter((i) => i && i.visible); });
  o.announcements = d.announcements || [];
  o.siteDown = !!d.siteDown;
  o.loginsLocked = !!d.loginsLocked;
  return o;
}

// Simple per-minute limiter (per Worker instance; enough to stop casual spam).
const hits = new Map();
function limited(key, max = 25, windowMs = 60000) {
  const now = Date.now();
  const a = (hits.get(key) || []).filter((t) => now - t < windowMs);
  a.push(now);
  hits.set(key, a);
  return a.length > max;
}

// Turns Gemini's stream into tiny  data: {"t":"text"}  events for the browser.
function toSSE(body) {
  const dec = new TextDecoder(), enc = new TextEncoder();
  let buf = "";
  return body.pipeThrough(new TransformStream({
    transform(chunk, ctl) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.search(/\r?\n\r?\n/)) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i).replace(/^\r?\n\r?\n/, "");
        const line = block.split(/\r?\n/).find((l) => l.startsWith("data:"));
        if (!line) continue;
        try {
          const j = JSON.parse(line.slice(5));
          const parts = (((j.candidates || [])[0] || {}).content || {}).parts || [];
          const txt = parts.map((x) => x.text || "").join("");
          if (txt) ctl.enqueue(enc.encode("data: " + JSON.stringify({ t: txt }) + "\n\n"));
        } catch (e) {}
      }
    },
  }));
}

export default {
  async scheduled(event, env, ctx) { CTX = ctx; await setup(env); await publishDue(env, true); },
  async fetch(req, env, ctx) {
    CTX = ctx;
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    const path = new URL(req.url).pathname;
    const origin = req.headers.get("origin");
    const okOrigins = (env.ALLOWED_ORIGINS || "https://huntercreates.github.io").split(",").map((x) => x.trim());
    if (origin && origin !== new URL(req.url).origin && !okOrigins.includes(origin)) return json({ error: "origin not allowed" }, 403);
    if (req.method === "GET" && path === "/")
      return new Response(PAGE, { headers: { "content-type": "text/html;charset=utf-8" } });

    if (req.method === "GET" && path.startsWith("/cover/")) {
      try {
        await setup(env);
        const r = await env.DB.prepare("SELECT cover, hidden FROM stories WHERE id = ?").bind(decodeURIComponent(path.slice(7)).slice(0, 40)).first();
        if (!r || !r.cover || r.hidden) return new Response("Not found", { status: 404, headers: cors });
        const bin = atob(r.cover.slice(23)), u8 = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
        return new Response(u8, { headers: { ...cors, "content-type": "image/jpeg", "cache-control": "public, max-age=31536000, immutable", "x-content-type-options": "nosniff" } });
      } catch (e) { return new Response("Error", { status: 500, headers: cors }); }
    }
    const soul = whoIs(req, env);
    if (!soul) return json({ error: "bad or missing soul token" }, 401);

    try {
      if (path === "/think" && req.method === "POST") {
        if (limited(soul + (req.headers.get("cf-connecting-ip") || ""))) return json({ error: "Slow down a little and try again in a minute." }, 429);
        const body = await req.json();
        if (body.stream) {
          const out = await think(soul, body, env, true);
          return new Response(toSSE(out.res.body), { headers: { ...cors, "content-type": "text/event-stream", "cache-control": "no-cache" } });
        }
        return json(await think(soul, body, env));
      }

      if (path === "/admin/login" && req.method === "POST") {
        if (limited("adm" + (req.headers.get("cf-connecting-ip") || ""), 6)) return json({ error: "Too many attempts. Wait a minute." }, 429);
        if (!env.ADMIN_USER || !env.ADMIN_PASS) return json({ error: "ADMIN_USER / ADMIN_PASS are not set in Cloudflare" }, 500);
        const { user = "", pass = "" } = await req.json();
        const okU = await same(user, env.ADMIN_USER), okP = await same(pass, env.ADMIN_PASS);
        if (!(okU && okP)) return json({ error: "Wrong credentials." }, 401);
        await setup(env);
        const token = crypto.randomUUID() + crypto.randomUUID();
        await env.DB.prepare("INSERT INTO sessions (token, exp) VALUES (?, ?)").bind(token, Date.now() + 12 * 3600 * 1000).run();
        return json({ token });
      }
      const ip = req.headers.get("cf-connecting-ip") || "";
      if (path === "/auth/register" && req.method === "POST") {
        if (limited("reg" + ip, 5, 3600000)) return json({ error: "Too many sign-ups from this device. Try later." }, 429);
        await setup(env);
        const { name = "", pass = "", bio = "" } = await req.json();
        const n = String(name).trim();
        if (!/^[A-Za-z0-9_. -]{3,24}$/.test(n)) return json({ error: "Username must be 3-24 letters, numbers, spaces or _ . -" }, 400);
        if (String(pass).length < 8) return json({ error: "Password must be at least 8 characters." }, 400);
        if (await env.DB.prepare("SELECT id FROM users WHERE lower(name) = lower(?)").bind(n).first()) return json({ error: "Username already taken." }, 409);
        const { salt, hash } = await hashPw(String(pass));
        const u = { id: crypto.randomUUID(), name: n, bio: String(bio).slice(0, 160), role: "member", status: "active", joined: new Date().toISOString(), avatar: COLORS[Math.floor(Math.random() * 6)], reason: "" };
        await env.DB.prepare("INSERT INTO users (id, name, salt, hash, bio, role, status, joined, avatar, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").bind(u.id, u.name, salt, hash, u.bio, u.role, u.status, u.joined, u.avatar, "").run();
        return json({ token: await newSession(env, u.id), user: pubUser(u) });
      }
      if (path === "/auth/login" && req.method === "POST") {
        if (limited("login" + ip, 10)) return json({ error: "Too many attempts. Wait a minute." }, 429);
        await setup(env);
        const { name = "", pass = "" } = await req.json();
        const u = await env.DB.prepare("SELECT * FROM users WHERE lower(name) = lower(?)").bind(String(name).trim()).first();
        const h = u ? (await hashPw(String(pass), u.salt)).hash : "";
        if (!u || !(await same(h, u.hash))) return json({ error: "Wrong username or password." }, 401);
        if (u.status === "blocked") return json({ error: "This account has been blocked." }, 403);
        if (u.status === "suspended") return json({ error: "This account has been suspended." }, 403);
        return json({ token: await newSession(env, u.id), user: pubUser(u) });
      }
      if (path === "/auth/me" && req.method === "GET") {
        await setup(env);
        const u = await userFrom(req, env);
        return u ? json({ user: pubUser(u) }) : json({ error: "Not signed in" }, 401);
      }
      if (path === "/auth/logout" && req.method === "POST") {
        await setup(env);
        await env.DB.prepare("DELETE FROM usess WHERE token = ?").bind(req.headers.get("x-user") || "").run();
        return json({ ok: true });
      }
      if (path === "/comments" && req.method === "GET") {
        await setup(env);
        const item = String(new URL(req.url).searchParams.get("item") || "").slice(0, 60);
        const rows = await rowsOf(env.DB.prepare("SELECT id, uid, uname, body, created FROM comments WHERE item = ? ORDER BY created LIMIT 200").bind(item));
        return json({ list: rows.map((r) => ({ id: r.id, uid: r.uid, author: r.uname, body: r.body, created: r.created })) });
      }
      if (path === "/comment" && req.method === "POST") {
        await setup(env);
        const u = await userFrom(req, env);
        if (!u) return json({ error: "Sign in to comment" }, 401);
        if (u.status !== "active") return json({ error: "Your account cannot post right now." }, 403);
        if (limited("cm" + u.id, 20, 3600000)) return json({ error: "Too many comments. Try again later." }, 429);
        const b = await req.json();
        const item = String(b.item || "").slice(0, 60), body = String(b.body || "").trim().slice(0, 500);
        if (!item || !body) return json({ error: "Write something first" }, 400);
        await env.DB.prepare("INSERT INTO comments (id, item, uid, uname, body, created) VALUES (?, ?, ?, ?, ?, ?)").bind("c" + crypto.randomUUID().slice(0, 8), item, u.id, u.name, body, new Date().toISOString()).run();
        const it = await env.DB.prepare("SELECT data FROM items WHERE id = ?").bind(item).first();
        if (!it) {
          const ch = await env.DB.prepare("SELECT s.uid AS uid, s.title AS title FROM chapters c JOIN stories s ON s.id = c.story WHERE c.id = ?").bind(item).first() || await env.DB.prepare("SELECT uid, title FROM stories WHERE id = ?").bind(item).first();
          if (ch && ch.uid !== u.id) await notify(env, ch.uid, u.name + " commented on “" + String(ch.title).slice(0, 60) + "”");
        }
        if (it) { const d = JSON.parse(it.data); if (d.authorId && d.authorId !== u.id) await notify(env, d.authorId, u.name + " commented on “" + String(d.title).slice(0, 60) + "”"); }
        return json({ ok: true });
      }
      if (path === "/comment/delete" && req.method === "POST") {
        await setup(env);
        const id = String((await req.json()).id || "");
        const c = await env.DB.prepare("SELECT uid FROM comments WHERE id = ?").bind(id).first();
        if (!c) return json({ ok: true });
        const u = await userFrom(req, env);
        if (!((u && u.id === c.uid) || (await isAdmin(req, env)))) return json({ error: "Not allowed" }, 403);
        await env.DB.prepare("DELETE FROM comments WHERE id = ?").bind(id).run();
        return json({ ok: true });
      }
      if (path === "/report" && req.method === "POST") {
        await setup(env);
        const u = await userFrom(req, env);
        if (!u) return json({ error: "Sign in to report" }, 401);
        if (limited("rp" + u.id, 10, 3600000)) return json({ error: "Too many reports. Try later." }, 429);
        const b = await req.json();
        await notify(env, "admin", "⚑ " + u.name + " reported a " + String(b.kind).slice(0, 10) + " (" + String(b.ref).slice(0, 40) + "): " + String(b.reason || "").slice(0, 150));
        return json({ ok: true });
      }
      if (path === "/notifs" && req.method === "GET") {
        await setup(env);
        const u = await userFrom(req, env);
        if (!u) return json({ error: "Not signed in" }, 401);
        const list = await rowsOf(env.DB.prepare("SELECT id, text, created, read FROM notifs WHERE uid = ? ORDER BY created DESC LIMIT 30").bind(u.id));
        return json({ list, unread: list.filter((n) => !n.read).length });
      }
      if (path === "/notifs/read" && req.method === "POST") {
        await setup(env);
        const u = await userFrom(req, env);
        if (u) await env.DB.prepare("UPDATE notifs SET read = 1 WHERE uid = ?").bind(u.id).run();
        return json({ ok: true });
      }
      if (path === "/dm" && req.method === "GET") {
        await setup(env);
        const u = await userFrom(req, env);
        if (!u) return json({ error: "Not signed in" }, 401);
        const msgs = await rowsOf(env.DB.prepare("SELECT body, from_admin, created FROM dms WHERE uid = ? ORDER BY created LIMIT 300").bind(u.id));
        await env.DB.prepare("UPDATE dms SET read = 1 WHERE uid = ? AND from_admin = 1").bind(u.id).run();
        return json({ msgs: msgs.map((m) => ({ text: m.body, fromAdmin: !!m.from_admin, time: m.created })) });
      }
      if (path === "/dm" && req.method === "POST") {
        await setup(env);
        const u = await userFrom(req, env);
        if (!u) return json({ error: "Sign in to send a message" }, 401);
        if (u.status !== "active") return json({ error: "Your account cannot post right now." }, 403);
        if (limited("dm" + u.id, 30, 3600000)) return json({ error: "Too many messages. Try later." }, 429);
        const body = String((await req.json()).body || "").trim().slice(0, 1000);
        if (!body) return json({ error: "Write something first" }, 400);
        await env.DB.prepare("INSERT INTO dms (id, uid, from_admin, body, created, read) VALUES (?, ?, 0, ?, ?, 0)").bind("d" + crypto.randomUUID().slice(0, 8), u.id, body, new Date().toISOString()).run();
        await notify(env, "admin", "✉ New message from " + u.name);
        return json({ ok: true });
      }
      if (path === "/auth/delete" && req.method === "POST") {
        await setup(env);
        const u = await userFrom(req, env);
        if (!u) return json({ error: "Not signed in" }, 401);
        if (!(await same((await hashPw(String((await req.json()).pass || ""), u.salt)).hash, u.hash))) return json({ error: "Wrong password." }, 401);
        for (const t of ["usess", "likes", "svotes", "comments", "dms", "notifs", "reviews", "follows", "progress", "ratings", "shelves", "push"]) await env.DB.prepare("DELETE FROM " + t + " WHERE " + (t === "svotes" ? "uid" : "uid") + " = ?").bind(u.id).run();
        await env.DB.prepare("DELETE FROM posts WHERE uid = ? AND status = 'pending'").bind(u.id).run();
        await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(u.id).run();
        return json({ ok: true });
      }
      if (path.startsWith("/fic/")) {
        await setup(env);
        const q = new URL(req.url).searchParams;
        const u = await userFrom(req, env);
        await publishDue(env);
        const need = () => (u ? null : json({ error: "Sign in first" }, 401));
        const getStory = (id) => env.DB.prepare("SELECT * FROM (" + STORY_SQL + ") t WHERE t.id = ?").bind(weekAgo(), String(id)).first();
        if (path === "/fic/list" && req.method === "GET") {
          const sort = q.get("sort") || "popular", term = String(q.get("q") || "").trim().toLowerCase().slice(0, 60), genre = String(q.get("genre") || "");
          let sql = "SELECT * FROM (" + STORY_SQL + ") t WHERE t.status = 'published' AND t.hidden = 0 AND t.chs > 0";
          const args = [weekAgo()];
          if (term) { sql += " AND (lower(t.title) LIKE ? OR lower(t.author) LIKE ? OR lower(t.tags) LIKE ?)"; args.push("%" + term + "%", "%" + term + "%", "%" + term + "%"); }
          if (genre && genre !== "All") { sql += " AND t.genre = ?"; args.push(genre); }
          const pst = String(q.get("pst") || "");
          if (["ongoing", "completed", "hiatus"].includes(pst)) { sql += " AND t.pstatus = ?"; args.push(pst); }
          sql += { latest: " ORDER BY t.lastch DESC", rating: " ORDER BY (t.rating IS NULL), t.rating DESC, t.rcount DESC", follows: " ORDER BY t.follows DESC" }[sort] || " ORDER BY (t.wviews + t.follows * 5) DESC, t.lastch DESC";
          return json({ list: (await rowsOf(env.DB.prepare(sql + " LIMIT 60").bind(...args))).map(storyOut) });
        }
        if (path === "/fic/story" && req.method === "GET") {
          const s = await getStory(q.get("id"));
          if (!(await canSee(req, env, s, u))) return json({ error: "Story not found" }, 404);
          const own = (u && u.id === s.uid) || (await isAdmin(req, env));
          const chs = await rowsOf(env.DB.prepare("SELECT id, num, title, created, status, publish_at FROM chapters WHERE story = ?" + (own ? "" : " AND status = 'published'") + " ORDER BY num").bind(s.id));
          const mine = {};
          if (u) {
            mine.follow = !!(await env.DB.prepare("SELECT 1 AS x FROM follows WHERE uid = ? AND story = ?").bind(u.id, s.id).first());
            const r = await env.DB.prepare("SELECT stars FROM ratings WHERE uid = ? AND story = ?").bind(u.id, s.id).first();
            mine.stars = r ? r.stars : 0;
            const p = await env.DB.prepare("SELECT chapter FROM progress WHERE uid = ? AND story = ?").bind(u.id, s.id).first();
            mine.progress = p ? p.chapter : null;
            for (const k of await rowsOf(env.DB.prepare("SELECT kind FROM shelves WHERE uid = ? AND story = ?").bind(u.id, s.id))) mine[k.kind] = true;
          }
          const au = await env.DB.prepare("SELECT support FROM users WHERE id = ?").bind(s.uid).first();
          return json({ story: storyOut(s), chapters: chs, mine, support: (au && au.support) || "" });
        }
        if (path === "/fic/chapter" && req.method === "GET") {
          const c = await env.DB.prepare("SELECT * FROM chapters WHERE id = ?").bind(String(q.get("id") || "")).first();
          const s = c ? await getStory(c.story) : null;
          if (!(await canSee(req, env, s, u))) return json({ error: "Chapter not found" }, 404);
          const own = (u && u.id === s.uid) || (await isAdmin(req, env));
          if (c.status !== "published" && !own) return json({ error: "Chapter not found" }, 404);
          const vis = own ? "" : " AND status = 'published'";
          const prev = await env.DB.prepare("SELECT id FROM chapters WHERE story = ? AND num < ?" + vis + " ORDER BY num DESC LIMIT 1").bind(c.story, c.num).first();
          const next = await env.DB.prepare("SELECT id FROM chapters WHERE story = ? AND num > ?" + vis + " ORDER BY num LIMIT 1").bind(c.story, c.num).first();
          return json({ chapter: { id: c.id, story: c.story, num: c.num, title: c.title, content: c.content, note: c.note || "", status: c.status, publish_at: c.publish_at, created: c.created }, story: { id: s.id, title: s.title, author: s.author, uid: s.uid }, prev: prev && prev.id, next: next && next.id });
        }
        if (path === "/fic/view" && req.method === "POST") {
          if (!limited("fv" + ip, 300, 3600000)) {
            const id = String((await req.json()).story || "").slice(0, 40);
            await env.DB.prepare("INSERT INTO sviews (day, story, n) VALUES (?, ?, 1) ON CONFLICT(day, story) DO UPDATE SET n = n + 1").bind(new Date().toISOString().slice(0, 10), id).run();
          }
          return json({ ok: true });
        }
        if (path === "/fic/reviews" && req.method === "GET") {
          const sid = String(q.get("story") || "").slice(0, 40);
          const st = await getStory(sid);
          if (!(await canSee(req, env, st, u))) return json({ error: "Story not found" }, 404);
          const list = await rowsOf(env.DB.prepare("SELECT id, uid, uname AS author, stars, title, body, created FROM reviews WHERE story = ? ORDER BY created DESC LIMIT 50").bind(sid));
          let mine = null, canReview = false;
          if (u) {
            mine = (await env.DB.prepare("SELECT id, stars, title, body FROM reviews WHERE story = ? AND uid = ?").bind(sid, u.id).first()) || null;
            canReview = st.uid !== u.id && !!(await env.DB.prepare("SELECT 1 AS x FROM progress WHERE uid = ? AND story = ?").bind(u.id, sid).first());
          }
          return json({ list, mine, canReview });
        }
        if (path === "/fic/author" && req.method === "GET") {
          const au = await env.DB.prepare("SELECT id, name, bio, joined, avatar, support FROM users WHERE lower(name) = lower(?)").bind(String(q.get("name") || "")).first();
          if (!au) return json({ error: "Author not found" }, 404);
          const list = (await rowsOf(env.DB.prepare("SELECT * FROM (" + STORY_SQL + ") t WHERE t.uid = ? AND t.status = 'published' AND t.hidden = 0 AND t.chs > 0 ORDER BY t.lastch DESC").bind(weekAgo(), au.id))).map(storyOut);
          return json({ user: au, stories: list, followers: list.reduce((a, s) => a + s.follows, 0) });
        }
        if (path === "/fic/mine" && req.method === "GET") {
          const n = need(); if (n) return n;
          return json({ list: (await rowsOf(env.DB.prepare("SELECT * FROM (" + STORY_SQL + ") t WHERE t.uid = ? ORDER BY t.updated DESC").bind(weekAgo(), u.id))).map(storyOut) });
        }
        if (path === "/fic/library" && req.method === "GET") {
          const n = need(); if (n) return n;
          const follow = await rowsOf(env.DB.prepare("SELECT t.*, p.chapter AS pch, (SELECT num FROM chapters WHERE id = p.chapter) AS pnum FROM follows f JOIN (" + STORY_SQL + ") t ON t.id = f.story LEFT JOIN progress p ON p.uid = f.uid AND p.story = t.id WHERE f.uid = ? AND t.hidden = 0 AND t.status = 'published' ORDER BY t.lastch DESC").bind(weekAgo(), u.id));
          const shelf = async (kind) => rowsOf(env.DB.prepare("SELECT t.* FROM shelves sh JOIN (" + STORY_SQL + ") t ON t.id = sh.story WHERE sh.uid = ? AND sh.kind = ? AND t.hidden = 0 AND t.status = 'published' ORDER BY sh.t DESC LIMIT 60").bind(weekAgo(), u.id, kind));
          const hist = await rowsOf(env.DB.prepare("SELECT t.*, p.chapter AS pch, p.t AS pt, (SELECT num FROM chapters WHERE id = p.chapter) AS pnum, (SELECT title FROM chapters WHERE id = p.chapter) AS ptitle, (SELECT id FROM chapters c2 WHERE c2.story = t.id AND c2.status = 'published' AND c2.num > COALESCE((SELECT num FROM chapters WHERE id = p.chapter), 0) ORDER BY c2.num LIMIT 1) AS nextid FROM progress p JOIN (" + STORY_SQL + ") t ON t.id = p.story WHERE p.uid = ? AND t.hidden = 0 AND t.status = 'published' ORDER BY p.t DESC LIMIT 20").bind(weekAgo(), u.id));
          return json({ list: follow.map(storyOut), favs: (await shelf("fav")).map(storyOut), later: (await shelf("later")).map(storyOut), history: hist.map(storyOut) });
        }
        if (path === "/fic/stats" && req.method === "GET") {
          const n = need(); if (n) return n;
          const mine = (await rowsOf(env.DB.prepare("SELECT * FROM (" + STORY_SQL + ") t WHERE t.uid = ? ORDER BY t.updated DESC").bind(weekAgo(), u.id))).map(storyOut);
          const days = []; for (let i = 13; i >= 0; i--) days.push(new Date(Date.now() - i * 86400000).toISOString().slice(0, 10));
          const rows = await rowsOf(env.DB.prepare("SELECT story, day, n FROM sviews WHERE day >= ? AND story IN (SELECT id FROM stories WHERE uid = ?)").bind(days[0], u.id));
          for (const st of mine) st.series = days.map((d) => { const r = rows.find((x) => x.story === st.id && x.day === d); return r ? r.n : 0; });
          return json({ days, list: mine });
        }
        if (req.method === "POST") {
          const n = need(); if (n) return n;
          if (u.status !== "active") return json({ error: "Your account cannot post right now." }, 403);
          const b = await req.json();
          if ((path === "/fic/story/save" || path === "/fic/chapter/save") && u.author !== "approved") return json({ error: "Become an author first. It only takes a minute." }, 403);
          const mineOrAdmin = async (storyId) => {
            const s = await env.DB.prepare("SELECT * FROM stories WHERE id = ?").bind(String(storyId || "")).first();
            return s && (s.uid === u.id || (await isAdmin(req, env))) ? s : null;
          };
          if (path === "/fic/story/save") {
            const title = String(b.title || "").trim().slice(0, 100), synopsis = String(b.synopsis || "").trim().slice(0, 2000);
            if (title.length < 3) return json({ error: "Give your story a title (3+ characters)." }, 400);
            const genre = GENRES.includes(b.genre) ? b.genre : "Original";
            const tags = String(b.tags || "").split(",").map((t) => t.trim().replace(/[<>]/g, "").slice(0, 24)).filter(Boolean).slice(0, 8).join(",");
            const status = b.status === "draft" ? "draft" : "published";
            const pstatus = ["ongoing", "completed", "hiatus"].includes(b.pstatus) ? b.pstatus : "ongoing";
            const warnings = (Array.isArray(b.warnings) ? b.warnings : []).filter((w) => WARNS.includes(w)).join(",");
            if (b.cover && !okCover(b.cover)) return json({ error: "That cover image could not be used. Try another picture." }, 400);
            const setCover = async (id) => {
              if (b.removeCover) await env.DB.prepare("UPDATE stories SET cover = NULL WHERE id = ?").bind(id).run();
              else if (b.cover) await env.DB.prepare("UPDATE stories SET cover = ? WHERE id = ?").bind(b.cover, id).run();
            };
            const now = new Date().toISOString();
            if (b.id) {
              const s = await mineOrAdmin(b.id);
              if (!s) return json({ error: "Not your story" }, 403);
              await env.DB.prepare("UPDATE stories SET title = ?, synopsis = ?, genre = ?, tags = ?, status = ?, pstatus = ?, warnings = ?, updated = ? WHERE id = ?").bind(title, synopsis, genre, tags, status, pstatus, warnings, now, s.id).run();
              await setCover(s.id);
              return json({ id: s.id });
            }
            if (limited("sst" + u.id, 10, 3600000)) return json({ error: "Too many new stories. Try later." }, 429);
            const cnt = await env.DB.prepare("SELECT COUNT(*) AS c FROM stories WHERE uid = ?").bind(u.id).first();
            if (cnt && cnt.c >= 30) return json({ error: "Story limit reached." }, 429);
            const id = "st" + crypto.randomUUID().slice(0, 8);
            await env.DB.prepare("INSERT INTO stories (id, uid, uname, title, synopsis, genre, tags, status, hidden, created, updated, pstatus, warnings) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)").bind(id, u.id, u.name, title, synopsis, genre, tags, status, now, now, pstatus, warnings).run();
            await setCover(id);
            return json({ id });
          }
          if (path === "/fic/chapter/save") {
            const s = await mineOrAdmin(b.story);
            if (!s) return json({ error: "Not your story" }, 403);
            const title = String(b.title || "").trim().slice(0, 120), content = cleanHtml(String(b.content || "").replace(/\r/g, ""), false);
            const status = b.status === "draft" ? "draft" : b.status === "scheduled" ? "scheduled" : "published";
            const note = String(b.note || "").replace(/[<>]/g, "").trim().slice(0, 1000);
            let publishAt = null;
            if (status === "scheduled") {
              const t = new Date(b.publishAt);
              if (isNaN(t) || t.getTime() < Date.now() - 60000 || t.getTime() > Date.now() + 90 * 86400000) return json({ error: "Pick a time in the next 90 days." }, 400);
              publishAt = t.toISOString();
            }
            if (!title) return json({ error: "Give the chapter a title." }, 400);
            if (status !== "draft" && textLen(content) < 20) return json({ error: "Write a little more before publishing." }, 400);
            const now = new Date().toISOString();
            let cid = b.id ? String(b.id) : null, wasDraft = true;
            if (cid) {
              const old = await env.DB.prepare("SELECT status FROM chapters WHERE id = ? AND story = ?").bind(cid, s.id).first();
              if (!old) return json({ error: "Chapter not found" }, 404);
              wasDraft = old.status !== "published";
              await env.DB.prepare("UPDATE chapters SET title = ?, content = ?, status = ?, updated = ?, words = ?, note = ?, publish_at = ? WHERE id = ?").bind(title, content, status, now, wordCount(content), note, publishAt, cid).run();
            } else {
              if (limited("chs" + u.id, 30, 3600000)) return json({ error: "Too many chapters this hour. Try later." }, 429);
              const mx = await env.DB.prepare("SELECT COALESCE(MAX(num), 0) AS m FROM chapters WHERE story = ?").bind(s.id).first();
              cid = "ch" + crypto.randomUUID().slice(0, 8);
              await env.DB.prepare("INSERT INTO chapters (id, story, num, title, content, status, created, updated, words, note, publish_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").bind(cid, s.id, (mx ? mx.m : 0) + 1, title, content, status, now, now, wordCount(content), note, publishAt).run();
            }
            await env.DB.prepare("UPDATE stories SET updated = ? WHERE id = ?").bind(now, s.id).run();
            if (status === "published" && wasDraft && s.status === "published") {
              const num = (await env.DB.prepare("SELECT num FROM chapters WHERE id = ?").bind(cid).first()).num;
              await notifyFollowers(env, s.id, "📖 New chapter in “" + s.title.slice(0, 60) + "”: Chapter " + num + " — " + title.slice(0, 60));
            }
            return json({ id: cid, story: s.id });
          }
          if (path === "/fic/shelf") {
            const kind = b.kind === "fav" ? "fav" : b.kind === "later" ? "later" : null;
            const sid2 = String(b.story || "").slice(0, 40);
            if (!kind || !(await env.DB.prepare("SELECT 1 AS x FROM stories WHERE id = ? AND status = 'published' AND hidden = 0").bind(sid2).first())) return json({ error: "Story not found" }, 404);
            const had = await env.DB.prepare("SELECT 1 AS x FROM shelves WHERE uid = ? AND story = ? AND kind = ?").bind(u.id, sid2, kind).first();
            if (had) await env.DB.prepare("DELETE FROM shelves WHERE uid = ? AND story = ? AND kind = ?").bind(u.id, sid2, kind).run();
            else await env.DB.prepare("INSERT INTO shelves (uid, story, kind, t) VALUES (?, ?, ?, ?)").bind(u.id, sid2, kind, new Date().toISOString()).run();
            return json({ on: !had });
          }
          if (path === "/fic/chapter/delete") {
            const c = await env.DB.prepare("SELECT story FROM chapters WHERE id = ?").bind(String(b.id || "")).first();
            if (!c || !(await mineOrAdmin(c.story))) return json({ error: "Not allowed" }, 403);
            await env.DB.prepare("DELETE FROM chapters WHERE id = ?").bind(String(b.id)).run();
            return json({ ok: true, story: c.story });
          }
          if (path === "/fic/story/delete") {
            const s = await mineOrAdmin(b.id);
            if (!s) return json({ error: "Not allowed" }, 403);
            for (const t of ["chapters", "follows", "progress", "ratings", "sviews", "reviews"]) await env.DB.prepare("DELETE FROM " + t + " WHERE story = ?").bind(s.id).run();
            await env.DB.prepare("DELETE FROM stories WHERE id = ?").bind(s.id).run();
            return json({ ok: true });
          }
          if (path === "/fic/review/save") {
            const sid = String(b.story || "").slice(0, 40);
            const st = await env.DB.prepare("SELECT id, uid, title FROM stories WHERE id = ? AND status = 'published' AND hidden = 0").bind(sid).first();
            if (!st) return json({ error: "Story not found" }, 404);
            if (st.uid === u.id) return json({ error: "You can't review your own story." }, 403);
            if (!(await env.DB.prepare("SELECT 1 AS x FROM progress WHERE uid = ? AND story = ?").bind(u.id, sid).first())) return json({ error: "Read at least one chapter before reviewing." }, 403);
            const stars = Math.max(1, Math.min(5, parseInt(b.stars) || 0)), body = String(b.body || "").trim().slice(0, 3000), title = String(b.title || "").trim().slice(0, 80);
            if (body.length < 20) return json({ error: "Write at least a couple of sentences." }, 400);
            if (limited("rv" + u.id, 10, 3600000)) return json({ error: "Too many reviews this hour." }, 429);
            const now = new Date().toISOString();
            const had = await env.DB.prepare("SELECT id FROM reviews WHERE uid = ? AND story = ?").bind(u.id, sid).first();
            if (had) await env.DB.prepare("UPDATE reviews SET stars = ?, title = ?, body = ?, updated = ? WHERE id = ?").bind(stars, title, body, now, had.id).run();
            else {
              await env.DB.prepare("INSERT INTO reviews (id, story, uid, uname, stars, title, body, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").bind("rv" + crypto.randomUUID().slice(0, 8), sid, u.id, u.name, stars, title, body, now, now).run();
              await notify(env, st.uid, "⭐ " + u.name + " reviewed “" + String(st.title).slice(0, 60) + "” (" + stars + "/5)");
            }
            await env.DB.prepare("INSERT INTO ratings (uid, story, stars) VALUES (?, ?, ?) ON CONFLICT(uid, story) DO UPDATE SET stars = excluded.stars").bind(u.id, sid, stars).run();
            return json({ ok: true });
          }
          if (path === "/fic/review/delete") {
            const r = await env.DB.prepare("SELECT uid FROM reviews WHERE id = ?").bind(String(b.id || "")).first();
            if (!r || r.uid !== u.id) return json({ error: "Not allowed" }, 403);
            await env.DB.prepare("DELETE FROM reviews WHERE id = ?").bind(String(b.id)).run();
            return json({ ok: true });
          }
          const sid = String(b.story || "").slice(0, 40);
          const pub = await env.DB.prepare("SELECT id FROM stories WHERE id = ? AND status = 'published' AND hidden = 0").bind(sid).first();
          if (!pub) return json({ error: "Story not found" }, 404);
          if (path === "/fic/follow") {
            const had = await env.DB.prepare("SELECT 1 AS x FROM follows WHERE uid = ? AND story = ?").bind(u.id, sid).first();
            if (had) await env.DB.prepare("DELETE FROM follows WHERE uid = ? AND story = ?").bind(u.id, sid).run();
            else await env.DB.prepare("INSERT INTO follows (uid, story) VALUES (?, ?)").bind(u.id, sid).run();
            const c = await env.DB.prepare("SELECT COUNT(*) AS c FROM follows WHERE story = ?").bind(sid).first();
            return json({ following: !had, count: c.c });
          }
          if (path === "/fic/progress") {
            await env.DB.prepare("INSERT INTO progress (uid, story, chapter, t) VALUES (?, ?, ?, ?) ON CONFLICT(uid, story) DO UPDATE SET chapter = excluded.chapter, t = excluded.t").bind(u.id, sid, String(b.chapter || "").slice(0, 40), new Date().toISOString()).run();
            return json({ ok: true });
          }
          if (path === "/fic/rate") {
            const stars = Math.max(1, Math.min(5, parseInt(b.stars) || 0));
            await env.DB.prepare("INSERT INTO ratings (uid, story, stars) VALUES (?, ?, ?) ON CONFLICT(uid, story) DO UPDATE SET stars = excluded.stars").bind(u.id, sid, stars).run();
            const r = await env.DB.prepare("SELECT ROUND(AVG(stars), 1) AS a, COUNT(*) AS c FROM ratings WHERE story = ?").bind(sid).first();
            return json({ rating: r.a, count: r.c, stars });
          }
        }
        return json({ error: "not found" }, 404);
      }
      if (path === "/author/apply" && req.method === "POST") {
        await setup(env);
        const u = await userFrom(req, env);
        if (!u) return json({ error: "Sign in first" }, 401);
        if (u.author === "approved") return json({ ok: true });
        if (u.author === "pending") return json({ error: "Your application is already being reviewed." }, 400);
        if (limited("ap" + u.id, 3, 86400000)) return json({ error: "You can apply up to 3 times a day." }, 429);
        const b = await req.json();
        const about = String(b.about || "").trim().slice(0, 600), sample = String(b.sample || "").trim().slice(0, 6000);
        if (about.length < 20) return json({ error: "Tell us a little about what you write (20+ characters)." }, 400);
        if (sample.length < 150) return json({ error: "Paste a longer writing sample (about 100 words or more)." }, 400);
        await env.DB.prepare("UPDATE users SET author = 'pending', apply = ? WHERE id = ?").bind(JSON.stringify({ about, sample, at: new Date().toISOString() }), u.id).run();
        await notify(env, "admin", "✍ " + u.name + " applied to become an author");
        return json({ ok: true });
      }
      if (path === "/auth/profile" && req.method === "POST") {
        await setup(env);
        const u = await userFrom(req, env);
        if (!u) return json({ error: "Sign in first" }, 401);
        const b = await req.json();
        const support = cleanSupport(b.support);
        if (support === null) return json({ error: "Support link must be a https link from Ko-fi, Patreon, Buy Me a Coffee, Selar, Paystack, Flutterwave, PayPal.me or GoFundMe." }, 400);
        await env.DB.prepare("UPDATE users SET bio = ?, support = ? WHERE id = ?").bind(String(b.bio || "").trim().slice(0, 160), support, u.id).run();
        return json({ ok: true });
      }
      if (path === "/push/key" && req.method === "GET") { await setup(env); return json({ key: (await vapid(env)).pub }); }
      if (path === "/push/subscribe" && req.method === "POST") {
        await setup(env);
        const u = await userFrom(req, env);
        if (!u) return json({ error: "Sign in first" }, 401);
        const b = await req.json();
        const ep = String(b.endpoint || "");
        try { if (new URL(ep).protocol !== "https:") throw 0; } catch (e) { return json({ error: "Bad subscription" }, 400); }
        await env.DB.prepare("INSERT OR REPLACE INTO push (endpoint, uid, p256dh, auth, created) VALUES (?, ?, ?, ?, ?)").bind(ep.slice(0, 500), u.id, String((b.keys || {}).p256dh || "").slice(0, 200), String((b.keys || {}).auth || "").slice(0, 100), new Date().toISOString()).run();
        return json({ ok: true });
      }
      if (path === "/push/unsubscribe" && req.method === "POST") {
        await setup(env);
        const u = await userFrom(req, env);
        if (u) await env.DB.prepare("DELETE FROM push WHERE endpoint = ? AND uid = ?").bind(String((await req.json()).endpoint || ""), u.id).run();
        return json({ ok: true });
      }
      if (path === "/irate" && req.method === "POST") {
        await setup(env);
        const u = await userFrom(req, env);
        if (!u) return json({ error: "Sign in to rate" }, 401);
        if (limited("ir" + u.id, 60)) return json({ error: "Slow down a little" }, 429);
        const b = await req.json();
        const id = String(b.id || "").slice(0, 60), stars = Math.max(1, Math.min(5, parseInt(b.stars) || 0));
        if (!id) return json({ error: "bad id" }, 400);
        await env.DB.prepare("INSERT INTO ratings (uid, story, stars) VALUES (?, ?, ?) ON CONFLICT(uid, story) DO UPDATE SET stars = excluded.stars").bind(u.id, id, stars).run();
        const r = await env.DB.prepare("SELECT ROUND(AVG(stars), 1) AS a, COUNT(*) AS c FROM ratings WHERE story = ?").bind(id).first();
        return json({ a: r.a, c: r.c });
      }
      if (path === "/visit" && req.method === "POST") {
        await setup(env);
        if (!limited("visit" + ip, 20, 3600000)) {
          const day = new Date().toISOString().slice(0, 10);
          await env.DB.prepare("INSERT INTO stats (day, n) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET n = n + 1").bind(day).run();
        }
        return json(await statsNow(env));
      }
      if (path === "/stats" && req.method === "GET") { await setup(env); return json(await statsNow(env)); }
      if (path === "/suggestions" && req.method === "GET") {
        await setup(env);
        const rows = ((await env.DB.prepare("SELECT s.id, s.uname, s.title, s.descr, s.status, s.created, (SELECT COUNT(*) FROM svotes v WHERE v.sid = s.id) AS votes FROM suggestions s ORDER BY s.created DESC LIMIT 300").all()).results) || [];
        const u = await userFrom(req, env);
        const mine = u ? (((await env.DB.prepare("SELECT sid FROM svotes WHERE uid = ?").bind(u.id).all()).results) || []).map((r) => r.sid) : [];
        return json({ list: rows.map((r) => ({ id: r.id, title: r.title, desc: r.descr, author: r.uname, status: r.status, created: r.created, votes: r.votes })), mine });
      }
      if (path === "/suggest" && req.method === "POST") {
        await setup(env);
        const u = await userFrom(req, env);
        if (!u) return json({ error: "Sign in to share an idea" }, 401);
        if (u.status !== "active") return json({ error: "Your account cannot post right now." }, 403);
        if (limited("sug" + u.id, 5, 3600000)) return json({ error: "Too many ideas. Try again later." }, 429);
        const b = await req.json();
        const title = String(b.title || "").trim().slice(0, 100), descr = String(b.desc || "").trim().slice(0, 1000);
        if (!title || !descr) return json({ error: "Fill in both fields" }, 400);
        const id = "s" + crypto.randomUUID().slice(0, 8);
        await env.DB.prepare("INSERT INTO suggestions (id, uid, uname, title, descr, status, created) VALUES (?, ?, ?, ?, ?, 'pending', ?)").bind(id, u.id, u.name, title, descr, new Date().toISOString()).run();
        return json({ ok: true, id });
      }
      if (path === "/suggest/vote" && req.method === "POST") {
        await setup(env);
        const u = await userFrom(req, env);
        if (!u) return json({ error: "Sign in to vote" }, 401);
        if (limited("sv" + u.id, 60)) return json({ error: "Slow down a little" }, 429);
        const id = String((await req.json()).id || "").slice(0, 40);
        const had = await env.DB.prepare("SELECT 1 AS x FROM svotes WHERE uid = ? AND sid = ?").bind(u.id, id).first();
        if (had) await env.DB.prepare("DELETE FROM svotes WHERE uid = ? AND sid = ?").bind(u.id, id).run();
        else await env.DB.prepare("INSERT INTO svotes (uid, sid) VALUES (?, ?)").bind(u.id, id).run();
        const c = await env.DB.prepare("SELECT COUNT(*) AS c FROM svotes WHERE sid = ?").bind(id).first();
        return json({ voted: !had, count: c ? c.c : 0 });
      }
      if (path === "/like" && req.method === "POST") {
        await setup(env);
        const u = await userFrom(req, env);
        if (!u) return json({ error: "Sign in to like" }, 401);
        if (limited("like" + u.id, 60)) return json({ error: "Slow down a little" }, 429);
        const id = String((await req.json()).id || "").slice(0, 60);
        if (!id) return json({ error: "bad id" }, 400);
        const had = await env.DB.prepare("SELECT 1 AS x FROM likes WHERE uid = ? AND item = ?").bind(u.id, id).first();
        if (had) await env.DB.prepare("DELETE FROM likes WHERE uid = ? AND item = ?").bind(u.id, id).run();
        else await env.DB.prepare("INSERT INTO likes (uid, item) VALUES (?, ?)").bind(u.id, id).run();
        const c = await env.DB.prepare("SELECT COUNT(*) AS c FROM likes WHERE item = ?").bind(id).first();
        return json({ liked: !had, count: c ? c.c : 0 });
      }
      if (path === "/likes" && req.method === "GET") {
        await setup(env);
        const rows = (await env.DB.prepare("SELECT item, COUNT(*) AS c FROM likes GROUP BY item").all()).results || [];
        const counts = {};
        rows.forEach((r) => { counts[r.item] = r.c; });
        const u = await userFrom(req, env);
        const mine = u ? (((await env.DB.prepare("SELECT item FROM likes WHERE uid = ?").bind(u.id).all()).results) || []).map((r) => r.item) : [];
        const rrows = await rowsOf(env.DB.prepare("SELECT story, ROUND(AVG(stars), 1) AS a, COUNT(*) AS c FROM ratings GROUP BY story"));
        const rates = {}; rrows.forEach((r) => { rates[r.story] = { a: r.a, c: r.c }; });
        const myrates = {};
        if (u) (await rowsOf(env.DB.prepare("SELECT story, stars FROM ratings WHERE uid = ?").bind(u.id))).forEach((r) => { myrates[r.story] = r.stars; });
        return json({ counts, mine, rates, myrates });
      }
      if (path === "/posts" && req.method === "POST") {
        await setup(env);
        const u = await userFrom(req, env);
        if (!u) return json({ error: "Sign in to submit" }, 401);
        if (u.status !== "active") return json({ error: "Your account cannot post right now." }, 403);
        if (u.author !== "approved") return json({ error: "Become an author first. It only takes a minute." }, 403);
        if (limited("post" + u.id, 6, 3600000)) return json({ error: "Too many submissions. Try again later." }, 429);
        const txt = JSON.stringify(cleanSub((await req.json()).sub));
        if (txt.length > 90000) return json({ error: "Submission too large" }, 413);
        const n = await env.DB.prepare("SELECT COUNT(*) AS c FROM posts WHERE uid = ? AND status = 'pending'").bind(u.id).first();
        if (n && n.c >= 20) return json({ error: "You have too many posts waiting for review." }, 429);
        const id = "p" + crypto.randomUUID().slice(0, 8);
        await env.DB.prepare("INSERT INTO posts (id, uid, uname, data, status, created) VALUES (?, ?, ?, ?, 'pending', ?)").bind(id, u.id, u.name, txt, new Date().toISOString()).run();
        return json({ ok: true, id });
      }
      if (path.startsWith("/admin/") && path !== "/admin/login" && path !== "/admin/data") {
        await setup(env);
        if (!(await isAdmin(req, env))) return json({ error: "Admin login required" }, 401);
        if (path === "/admin/notifs" && req.method === "GET") {
          const list = await rowsOf(env.DB.prepare("SELECT id, text, created, read FROM notifs WHERE uid = 'admin' ORDER BY created DESC LIMIT 40"));
          return json({ list, unread: list.filter((n) => !n.read).length });
        }
        if (path === "/admin/notifs/read" && req.method === "POST") {
          await env.DB.prepare("UPDATE notifs SET read = 1 WHERE uid = 'admin'").run();
          return json({ ok: true });
        }
        if (path === "/admin/dm/threads" && req.method === "GET") {
          const rows = await rowsOf(env.DB.prepare("SELECT d.uid AS uid, u.name AS name, MAX(d.created) AS last, SUM(CASE WHEN d.from_admin = 0 AND d.read = 0 THEN 1 ELSE 0 END) AS unread FROM dms d JOIN users u ON u.id = d.uid GROUP BY d.uid, u.name ORDER BY last DESC"));
          return json({ threads: rows });
        }
        if (path === "/admin/dm/thread" && req.method === "GET") {
          const uid = String(new URL(req.url).searchParams.get("uid") || "");
          const msgs = await rowsOf(env.DB.prepare("SELECT body, from_admin, created FROM dms WHERE uid = ? ORDER BY created LIMIT 300").bind(uid));
          await env.DB.prepare("UPDATE dms SET read = 1 WHERE uid = ? AND from_admin = 0").bind(uid).run();
          return json({ msgs: msgs.map((m) => ({ text: m.body, fromAdmin: !!m.from_admin, time: m.created })) });
        }
        if (path === "/admin/dm/send" && req.method === "POST") {
          const b = await req.json();
          const body = String(b.body || "").trim().slice(0, 1000), uid = String(b.uid || "");
          if (!body || !uid) return json({ error: "Missing message" }, 400);
          await env.DB.prepare("INSERT INTO dms (id, uid, from_admin, body, created, read) VALUES (?, ?, 1, ?, ?, 0)").bind("d" + crypto.randomUUID().slice(0, 8), uid, body, new Date().toISOString()).run();
          await notify(env, uid, "✉ The creator replied to your message");
          return json({ ok: true });
        }
        if (path === "/admin/export" && req.method === "GET") {
          const out = { exported: new Date().toISOString(), site: await getFull(env) };
          out.users = (await rowsOf(env.DB.prepare("SELECT * FROM users"))).map(pubUser);
          for (const t of ["suggestions", "comments", "posts", "dms", "stats"]) out[t] = await rowsOf(env.DB.prepare("SELECT * FROM " + t));
          return json(out);
        }
        if (path === "/admin/fic/review/delete" && req.method === "POST") {
          await env.DB.prepare("DELETE FROM reviews WHERE id = ?").bind(String((await req.json()).id || "")).run();
          return json({ ok: true });
        }
        if (path === "/admin/applications" && req.method === "GET") {
          return json({ list: await rowsOf(env.DB.prepare("SELECT id, name, joined, apply FROM users WHERE author = 'pending' ORDER BY joined LIMIT 50")) });
        }
        if (path === "/admin/applications/decide" && req.method === "POST") {
          const b = await req.json();
          const id = String(b.id || "");
          const row = await env.DB.prepare("SELECT id FROM users WHERE id = ? AND author = 'pending'").bind(id).first();
          if (!row) return json({ error: "No pending application" }, 404);
          await env.DB.prepare("UPDATE users SET author = ? WHERE id = ?").bind(b.approve ? "approved" : "rejected", id).run();
          await notify(env, id, b.approve ? "🎉 You're now an author on The Nexus! Open Write or Fiction to start publishing." : "Your author application wasn't approved this time. You can improve your sample and apply again.");
          return json({ ok: true });
        }
        if (path === "/admin/fic/hide" && req.method === "POST") {
          const b = await req.json();
          await env.DB.prepare("UPDATE stories SET hidden = ? WHERE id = ?").bind(b.hidden ? 1 : 0, String(b.id || "")).run();
          return json({ ok: true });
        }
        if (path === "/admin/posts" && req.method === "GET") {
          const rows = (await env.DB.prepare("SELECT * FROM posts WHERE status = 'pending' ORDER BY created").all()).results || [];
          return json({ posts: rows.map((r) => Object.assign(JSON.parse(r.data), { id: r.id, author: r.uname, authorId: r.uid, created: r.created })) });
        }
        if (path === "/admin/posts/sync" && req.method === "POST") {
          const { seen = [], keep = [] } = await req.json();
          const done = seen.filter((x) => !keep.includes(x)).slice(0, 200);
          for (const x of done) {
            const post = await env.DB.prepare("SELECT uid, data, status FROM posts WHERE id = ?").bind(String(x)).first();
            if (!post || post.status !== "pending") continue;
            await env.DB.prepare("UPDATE posts SET status = 'done' WHERE id = ?").bind(String(x)).run();
            const d = JSON.parse(post.data);
            const live = await env.DB.prepare("SELECT 1 AS y FROM items WHERE id = ?").bind(String(x)).first();
            await notify(env, post.uid, live ? "Your " + d.type + " “" + d.title + "” was approved and is now live ✓" : "Your " + d.type + " “" + d.title + "” wasn't approved this time.");
          }
          return json({ ok: true });
        }
        if (path === "/admin/users" && req.method === "GET") {
          const rows = (await env.DB.prepare("SELECT * FROM users ORDER BY joined").all()).results || [];
          return json({ users: rows.map(pubUser) });
        }
        if (path === "/admin/users/update" && req.method === "POST") {
          const { id, status, role, reason = "", remove, newpass } = await req.json();
          if (newpass) {
            if (String(newpass).length < 8) return json({ error: "Password must be at least 8 characters." }, 400);
            const hp = await hashPw(String(newpass));
            await env.DB.prepare("UPDATE users SET salt = ?, hash = ? WHERE id = ?").bind(hp.salt, hp.hash, id).run();
            await env.DB.prepare("DELETE FROM usess WHERE uid = ?").bind(id).run();
            return json({ ok: true });
          }
          if (remove) {
            await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(id).run();
            await env.DB.prepare("DELETE FROM usess WHERE uid = ?").bind(id).run();
          } else {
            if (status && !["active", "suspended", "blocked"].includes(status)) return json({ error: "bad status" }, 400);
            if (role && !["member", "admin"].includes(role)) return json({ error: "bad role" }, 400);
            await env.DB.prepare("UPDATE users SET status = COALESCE(?, status), role = COALESCE(?, role), reason = ? WHERE id = ?").bind(status || null, role || null, String(reason).slice(0, 200), id).run();
            if (status && status !== "active") await env.DB.prepare("DELETE FROM usess WHERE uid = ?").bind(id).run();
          }
          return json({ ok: true });
        }
      }
      if (path === "/public/data" && req.method === "GET") {
        await setup(env);
        const full = await getFull(env);
        return json(full ? publicView(full) : { empty: true });
      }
      if (path === "/admin/data") {
        await setup(env);
        if (!(await isAdmin(req, env))) return json({ error: "Admin login required" }, 401);
        if (req.method === "GET") {
          const full = await getFull(env);
          return json(full || { empty: true });
        }
        if (req.method === "PUT") {
          const txt = await req.text();
          if (txt.length > 6000000) return json({ error: "Too large" }, 413);
          await putFull(env, JSON.parse(txt));
          return json({ ok: true });
        }
      }
      if (path === "/basin/backup" && req.method === "POST") {
        const kv = basin(env);
        const { items = [] } = await req.json();
        const t = Date.now();
        await Promise.all(
          items.slice(0, 100).map((text, i) =>
            kv.put(keyPrefix(soul) + t + ":" + i, JSON.stringify({ soul, text: String(text).slice(0, 500), saved: t }))
          )
        );
        return json({ soul, stored: Math.min(items.length, 100) });
      }

      if (path === "/basin/restore" && req.method === "GET") {
        const kv = basin(env);
        const list = await kv.list({ prefix: keyPrefix(soul), limit: 100 });
        const items = [];
        for (const k of list.keys) {
          const v = await kv.get(k.name);
          if (v) items.push(JSON.parse(v));
        }
        return json({ soul, items });
      }

      if (path === "/basin/purge" && req.method === "POST") {
        const kv = basin(env);
        const list = await kv.list({ prefix: keyPrefix(soul), limit: 1000 });
        await Promise.all(list.keys.map((k) => kv.delete(k.name)));
        return json({ soul, purged: list.keys.length });
      }
    } catch (e) {
      return json({ error: e.message }, 500);
    }
    return json({ error: "not found" }, 404);
  },
};

// Bare test page: paste a soul token, write a persona, talk to the core.
const PAGE = `<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>Core test</title>
<style>body{font:15px system-ui;background:#0d0d12;color:#e8e8f0;max-width:640px;margin:auto;padding:12px}
input,textarea,button{width:100%;box-sizing:border-box;background:#1a1a24;color:inherit;border:1px solid #333;border-radius:8px;padding:10px;margin:4px 0;font:inherit}
button{background:#5b4bff;border:0}#log div{margin:8px 0;white-space:pre-wrap}.u{color:#9fb}</style>
<h3>Core test</h3>
<input id=t placeholder="soul token" type=password>
<textarea id=p rows=3>A warm, witty test soul. Short replies.</textarea>
<textarea id=m rows=2 placeholder="memories, one per line"></textarea>
<div id=log></div>
<input id=i placeholder="say something">
<button id=b>Send</button>
<script>
var H=[];function $(x){return document.getElementById(x)}
function add(c,t){var d=document.createElement('div');d.className=c;d.textContent=t;$('log').appendChild(d)}
$('b').onclick=async function(){
  var msg=$('i').value.trim();if(!msg)return;$('i').value='';add('u','you: '+msg);
  try{
    var r=await fetch('/think',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+$('t').value},
      body:JSON.stringify({persona:$('p').value,memories:$('m').value.split('\\n').filter(Boolean),history:H,message:msg})});
    var d=await r.json();if(d.error)throw new Error(d.error);
    add('s',d.reply+' ['+d.model+' · '+((d.ms||0)/1000).toFixed(1)+'s]');H.push({role:'user',text:msg},{role:'assistant',text:d.reply});
  }catch(e){add('s','! '+e.message)}
};
</script>`;
