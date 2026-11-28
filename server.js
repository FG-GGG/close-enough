// Close Enough – server for running the game outside claude.ai (e.g. on Render).
// It provides what the claude.ai runtime used to: a shared realtime database, live rooms,
// image storage and the art critic (via the Anthropic API). The game page talks to it
// through a small adapter (claude-shim.js), so the game code itself is unchanged.
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const http = require("http");
const express = require("express");
const { Server } = require("socket.io");

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const BLOB_DIR = path.join(DATA_DIR, "blobs");
const DB_FILE = path.join(DATA_DIR, "db.json");
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || "";
const ANTHROPIC_MODEL = process.env.ANTHROPIC_MODEL || "claude-sonnet-4-5";
fs.mkdirSync(BLOB_DIR, { recursive: true });

// ---------------- database: documents addressed by path "col/doc/col/doc" ----------------
let docs = new Map();
try { docs = new Map(Object.entries(JSON.parse(fs.readFileSync(DB_FILE, "utf8")))); } catch {}
// Starting content (seed.json): restored on every start, without overwriting anything newer.
// Render's free plan wipes files on restart, so this keeps the image library and Hall of Fame.
try {
  const seed = JSON.parse(fs.readFileSync(path.join(__dirname, "seed.json"), "utf8"));
  let nd = 0, nb = 0;
  for (const [p, d] of Object.entries(seed.docs || {})) if (!docs.has(p)){ docs.set(p, d); nd++; }
  for (const [id, b] of Object.entries(seed.blobs || {})){
    const f = path.join(BLOB_DIR, id.replace(/[^a-f0-9]/g, ""));
    if (!fs.existsSync(f)){ fs.writeFileSync(f, Buffer.from(b.b64, "base64")); fs.writeFileSync(f + ".json", JSON.stringify({ type: b.type })); nb++; }
  }
  console.log(`Seed loaded: ${nd} records, ${nb} images`);
} catch (e){ if (e.code !== "ENOENT") console.log("Seed not loaded:", e.message); }
let saveT = null;
function persist(){
  clearTimeout(saveT);
  saveT = setTimeout(() => {
    const tmp = DB_FILE + ".tmp";
    fs.writeFile(tmp, JSON.stringify(Object.fromEntries(docs)), err => { if (!err) fs.rename(tmp, DB_FILE, () => {}); });
  }, 800);
}
const segs = p => String(p || "").split("/").filter(Boolean);
const validDoc = p => segs(p).length >= 2 && segs(p).length % 2 === 0;
const validCol = p => segs(p).length % 2 === 1;
const parentOf = p => segs(p).slice(0, -1).join("/");
const idOf = p => segs(p).slice(-1)[0];
const isObj = v => v && typeof v === "object" && !Array.isArray(v);
function deepMerge(a, b){
  const out = isObj(a) ? { ...a } : {};
  for (const k of Object.keys(b || {})) out[k] = isObj(b[k]) && isObj(out[k]) ? deepMerge(out[k], b[k]) : b[k];
  return out;
}
function cmp(a, op, b){
  switch (op){
    case "==": return a === b;
    case "!=": return a !== b;
    case "<": return a < b;
    case "<=": return a <= b;
    case ">": return a > b;
    case ">=": return a >= b;
    case "in": return Array.isArray(b) && b.includes(a);
    case "array-contains": return Array.isArray(a) && a.includes(b);
    default: return false;
  }
}
function runQuery(q){
  const col = segs(q.col).join("/");
  let rows = [];
  for (const [p, data] of docs) if (parentOf(p) === col) rows.push({ id: idOf(p), data });
  for (const [f, op, v] of q.where || []) rows = rows.filter(r => cmp(r.data[f], op, v));
  if (q.orderBy){
    const [f, dir] = q.orderBy, s = dir === "desc" ? -1 : 1;
    rows.sort((a, b) => (a.data[f] > b.data[f] ? 1 : a.data[f] < b.data[f] ? -1 : 0) * s);
  }
  if (q.limit) rows = rows.slice(0, q.limit);
  return rows;
}

// ---------------- web server ----------------
const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 8e6 });
app.use(express.json({ limit: "20mb" }));
// The game page can live in a "public" folder or right next to server.js – both work.
const PUBLIC_DIR = fs.existsSync(path.join(__dirname, "public", "index.html")) ? path.join(__dirname, "public") : __dirname;
app.get("/", (req, res) => res.sendFile(path.join(PUBLIC_DIR, "index.html")));
app.get("/index.html", (req, res) => res.sendFile(path.join(PUBLIC_DIR, "index.html")));
app.get("/claude-shim.js", (req, res) => res.sendFile(path.join(PUBLIC_DIR, "claude-shim.js")));

// Images (the image library and suggestions)
app.post("/api/assets", express.raw({ type: "*/*", limit: "20mb" }), (req, res) => {
  if (!req.body || !req.body.length) return res.status(400).json({ code: "unsupported_type" });
  const id = crypto.randomBytes(16).toString("hex");
  const type = String(req.headers["content-type"] || "application/octet-stream").slice(0, 60);
  fs.writeFileSync(path.join(BLOB_DIR, id), req.body);
  fs.writeFileSync(path.join(BLOB_DIR, id + ".json"), JSON.stringify({ type, by: String(req.headers["x-user"] || "") }));
  res.json({ id, url: "/_blob/" + id });
});
app.delete("/api/assets/:id", (req, res) => {
  const id = req.params.id.replace(/[^a-f0-9]/g, "");
  try { fs.unlinkSync(path.join(BLOB_DIR, id)); fs.unlinkSync(path.join(BLOB_DIR, id + ".json")); } catch {}
  res.json({ deleted: true });
});
app.get("/_blob/:id", (req, res) => {
  const id = req.params.id.replace(/[^a-f0-9]/g, "");
  const file = path.join(BLOB_DIR, id);
  if (!fs.existsSync(file)) return res.status(404).end();
  let meta = {}; try { meta = JSON.parse(fs.readFileSync(file + ".json", "utf8")); } catch {}
  res.setHeader("Content-Type", meta.type || "image/jpeg");
  res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  fs.createReadStream(file).pipe(res);
});

// The art critic: forwards to the Anthropic API with the server's key (never exposed to players)
app.get("/api/sample/limits", (req, res) => res.json(ANTHROPIC_API_KEY ? { images: { maxCount: 8 } } : { images: null }));
app.post("/api/sample", async (req, res) => {
  if (!ANTHROPIC_API_KEY) return res.status(503).json({ code: "sampling_disabled" });
  try {
    const { prompt, images = [], json } = req.body || {};
    const content = [];
    for (const d of images.slice(0, 10)){
      const m = /^data:(image\/(?:jpeg|png|webp|gif));base64,(.+)$/.exec(String(d || ""));
      if (m) content.push({ type: "image", source: { type: "base64", media_type: m[1], data: m[2] } });
    }
    content.push({ type: "text", text: String(prompt || "").slice(0, 8000) + (json ? "\n\nReply with a single JSON object only, no other text." : "") });
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: ANTHROPIC_MODEL, max_tokens: 400, messages: [{ role: "user", content }] })
    });
    const out = await r.json();
    if (!r.ok) return res.status(502).json({ code: "upstream_error", detail: out && out.error && out.error.message });
    const text = (out.content || []).filter(b => b.type === "text").map(b => b.text).join("").trim();
    res.json({ text });
  } catch (e){ res.status(500).json({ code: "error" }); }
});

// ---------------- realtime: database operations, subscriptions and rooms ----------------
const subs = new Map(); // socket.id -> Map(subId -> { kind, path | query })
function pushSnapshots(changedPath){
  const parent = parentOf(changedPath);
  for (const [sid, m] of subs){
    const sock = io.sockets.sockets.get(sid); if (!sock) continue;
    for (const [subId, s] of m){
      if (s.kind === "doc" && segs(s.path).join("/") === changedPath) sock.emit("db:snap", { subId, doc: docSnap(changedPath) });
      else if (s.kind === "query" && segs(s.q.col).join("/") === parent) sock.emit("db:snap", { subId, rows: runQuery(s.q) });
    }
  }
}
const docSnap = p => ({ id: idOf(p), exists: docs.has(p), data: docs.get(p) || null });

io.on("connection", socket => {
  subs.set(socket.id, new Map());
  const reply = (ack, v) => { if (typeof ack === "function") ack(v); };
  socket.on("db:get", (p, ack) => { const k = segs(p).join("/"); reply(ack, validDoc(k) ? { doc: docSnap(k) } : { error: "invalid_argument" }); });
  socket.on("db:query", (q, ack) => reply(ack, validCol(q && q.col) ? { rows: runQuery(q) } : { error: "invalid_argument" }));
  socket.on("db:set", ({ path: p, data }, ack) => {
    const k = segs(p).join("/"); if (!validDoc(k) || !isObj(data)) return reply(ack, { error: "invalid_argument" });
    docs.set(k, data); persist(); pushSnapshots(k); reply(ack, { ok: true });
  });
  socket.on("db:update", ({ path: p, data }, ack) => {
    const k = segs(p).join("/"); if (!validDoc(k) || !isObj(data)) return reply(ack, { error: "invalid_argument" });
    if (!docs.has(k)) return reply(ack, { error: "not_found" });
    docs.set(k, deepMerge(docs.get(k), data)); persist(); pushSnapshots(k); reply(ack, { ok: true });
  });
  socket.on("db:delete", (p, ack) => { const k = segs(p).join("/"); if (docs.delete(k)){ persist(); pushSnapshots(k); } reply(ack, { ok: true }); });
  socket.on("db:add", ({ col, data }, ack) => {
    if (!validCol(col) || !isObj(data)) return reply(ack, { error: "invalid_argument" });
    const id = crypto.randomBytes(10).toString("hex"), k = segs(col).concat(id).join("/");
    docs.set(k, data); persist(); pushSnapshots(k); reply(ack, { id });
  });
  socket.on("db:sub", ({ subId, kind, path: p, q }, ack) => {
    subs.get(socket.id).set(subId, { kind, path: p, q });
    if (kind === "doc") socket.emit("db:snap", { subId, doc: docSnap(segs(p).join("/")) });
    else socket.emit("db:snap", { subId, rows: runQuery(q) });
    reply(ack, { ok: true });
  });
  socket.on("db:unsub", subId => { const m = subs.get(socket.id); if (m) m.delete(subId); });
  // live rooms (nudges, reactions, throwing)
  socket.on("room:join", (name, ack) => { socket.join("r:" + String(name).slice(0, 60)); reply(ack, { ok: true }); });
  socket.on("room:leave", name => socket.leave("r:" + String(name).slice(0, 60)));
  socket.on("room:emit", ({ name, topic, data }, ack) => {
    socket.to("r:" + String(name).slice(0, 60)).emit("room:msg", { name, topic, data });
    reply(ack, { ok: true });
  });
  socket.on("disconnect", () => subs.delete(socket.id));
});

server.listen(PORT, () => console.log(`Close Enough running on http://localhost:${PORT}`));
