// Adapter: provides window.claude.use(...) like the claude.ai artifact runtime,
// backed by this game's own server (Socket.IO + a few HTTP endpoints).
(function(){
  const socket = io({ transports: ["websocket", "polling"] });
  const call = (ev, payload) => new Promise((resolve, reject) => {
    socket.emit(ev, payload, res => {
      if (res && res.error) reject({ code: res.error, message: res.error });
      else resolve(res);
    });
  });
  const uid = (() => {
    try { let v = localStorage.getItem("ce-uid"); if (!v){ v = "u_" + crypto.getRandomValues(new Uint32Array(3)).join(""); localStorage.setItem("ce-uid", v); } return v; }
    catch { return "u_" + Math.random().toString(36).slice(2); }
  })();

  // ---- database ----
  let subSeq = 0; const subCbs = new Map();
  socket.on("db:snap", m => { const cb = subCbs.get(m.subId); if (cb) cb(m); });
  // re-subscribe after a reconnect
  const activeSubs = new Map();
  socket.on("connect", () => { for (const [subId, spec] of activeSubs) socket.emit("db:sub", { subId, ...spec }); });

  const docSnap = d => ({ id: d.id, exists: !!d.exists, data: () => d.data, metadata: { fromCache: false, hasPendingWrites: false } });
  const querySnap = rows => ({ docs: rows.map(r => ({ id: r.id, data: () => r.data })), size: rows.length, empty: !rows.length, metadata: { fromCache: false, hasPendingWrites: false } });
  function subscribe(spec, onData, onErr){
    const subId = "s" + (++subSeq);
    subCbs.set(subId, onData); activeSubs.set(subId, spec);
    socket.emit("db:sub", { subId, ...spec }, res => { if (res && res.error && onErr) onErr({ code: res.error }); });
    return () => { subCbs.delete(subId); activeSubs.delete(subId); socket.emit("db:unsub", subId); };
  }
  function docRef(path){
    return {
      id: path.split("/").pop(), path,
      get: () => call("db:get", path).then(r => docSnap(r.doc)),
      set: data => call("db:set", { path, data }).then(() => ({})),
      update: data => call("db:update", { path, data }).then(() => ({})),
      delete: () => call("db:delete", path).then(() => ({})),
      onSnapshot: (cb, err) => subscribe({ kind: "doc", path }, m => cb(docSnap(m.doc)), err)
    };
  }
  function queryRef(col, q){
    q = q || { col, where: [], orderBy: null, limit: 0 };
    const next = patch => queryRef(col, { ...q, ...patch });
    return {
      where: (f, op, v) => next({ where: q.where.concat([[f, op, v]]) }),
      orderBy: (f, dir) => next({ orderBy: [f, dir || "asc"] }),
      limit: n => next({ limit: n }),
      get: () => call("db:query", q).then(r => querySnap(r.rows)),
      add: data => call("db:add", { col, data }).then(r => docRef(col + "/" + r.id)),
      onSnapshot: (cb, err) => subscribe({ kind: "query", q }, m => cb(querySnap(m.rows)), err)
    };
  }
  const db = { doc: docRef, collection: p => queryRef(p) };

  // ---- player identity (no accounts: a random id kept in this browser) ----
  const user = { id: async () => uid, me: async () => ({ name: "" }), can: async () => true };

  // ---- image storage ----
  const assets = {
    upload: async (blob, opts) => {
      const r = await fetch("/api/assets", { method: "POST", headers: { "content-type": (opts && opts.type) || blob.type || "image/jpeg", "x-user": uid }, body: blob });
      const j = await r.json(); if (!r.ok) throw { code: j.code || "error" }; return j;
    },
    delete: async id => { await fetch("/api/assets/" + encodeURIComponent(id), { method: "DELETE", headers: { "x-user": uid } }); return { deleted: true }; }
  };

  // ---- live rooms ----
  const roomHandlers = new Map(); // name -> topic -> Set(cb)
  socket.on("room:msg", m => { const t = roomHandlers.get(m.name); const set = t && t.get(m.topic); if (set) for (const cb of set) cb({ data: m.data, sameTab: false }); });
  const joined = new Set();
  socket.on("connect", () => { for (const n of joined) socket.emit("room:join", n); });
  const room = {
    join: async name => {
      joined.add(name); await call("room:join", name);
      if (!roomHandlers.has(name)) roomHandlers.set(name, new Map());
      const topics = roomHandlers.get(name);
      return {
        emit: (topic, data) => call("room:emit", { name, topic, data }),
        on: (topic, cb) => { if (!topics.has(topic)) topics.set(topic, new Set()); topics.get(topic).add(cb); return () => topics.get(topic).delete(cb); },
        leave: async () => { joined.delete(name); socket.emit("room:leave", name); roomHandlers.delete(name); }
      };
    }
  };

  // ---- the art critic (Claude, through the server) ----
  const toDataUrl = b => typeof b === "string" ? Promise.resolve(b) : new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = rej; fr.readAsDataURL(b); });
  async function ask(prompt, opts, json){
    const images = await Promise.all(((opts && opts.images) || []).map(toDataUrl));
    const r = await fetch("/api/sample", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt, images, json }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw { code: j.code || "error" };
    return j.text || "";
  }
  const sample = async (prompt, opts) => ({ text: await ask(prompt, opts, false) });
  sample.json = async (prompt, opts) => {
    const t = (await ask(prompt, opts, true)).replace(/```json|```/g, "").trim();
    const m = t.match(/\{[\s\S]*\}/); if (!m) throw { code: "bad_json" };
    return JSON.parse(m[0]);
  };
  let limitsP = null;
  sample.limits = () => (limitsP = limitsP || fetch("/api/sample/limits").then(r => r.json()));

  const permissions = { request: async () => true };
  const caps = { db, user, assets, room, sample, permissions };
  window.claude = { use: async name => caps[name] || null };
})();
