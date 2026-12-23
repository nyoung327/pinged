// Pinged server — runs on Cloudflare Workers.
// Room = one live game (everyone's phone connects to it). Hub = the whole site's memory (players, games, bans, admin).
import { DurableObject } from "cloudflare:workers";

const BUILD = 10;
const DEFAULT_PASS = "67420";          // admin passcode until you change it in the admin panel
const TOKEN_HOURS = 12;

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const dayKey = (t = Date.now()) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(t);
const clean = (s, n) => String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, n);
const hubOf = env => env.HUB.get(env.HUB.idFromName("hub"));
const roomOf = (env, code) => env.ROOM.get(env.ROOM.idFromName(code));
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
const sha = async s => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("pinged-admin:" + s)));
const randHex = n => hex(crypto.getRandomValues(new Uint8Array(n)));
const HOST_GONE_MS = 45e3;           // host silent this long = someone else takes over

/* ---------- everything a phone sends is checked here before other phones see it ---------- */
const num = (v, lo, hi, d = 0) => typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d;
const pick = (v, list, d) => list.includes(v) ? v : d;
const pid = v => typeof v === "string" && /^[a-z0-9]{6,24}$/.test(v) ? v : null;
const isLat = v => typeof v === "number" && Math.abs(v) <= 90, isLng = v => typeof v === "number" && Math.abs(v) <= 180;
const T = 1e14, DAY = 86400e3;
const isObj = o => !!o && typeof o === "object" && !Array.isArray(o);
function safePlayer(o, id) {
  const u = isObj(o.used) ? o.used : {};
  const out = { id, name: clean(o.name, 16) || "Player", role: pick(o.role, ["runner", "hunter"], "runner"), status: pick(o.status, ["active", "caught"], "active"),
    color: /^#[0-9a-f]{6}$/i.test(o.color) ? o.color : "#ffd23f", used: {}, dist: num(o.dist, 0, 1e6), lastSeen: num(o.lastSeen, 0, T), g: num(o.g, 0, T),
    startRole: pick(o.startRole, ["runner", "hunter"], null), caughtAt: typeof o.caughtAt === "number" ? num(o.caughtAt, 0, T) : null, caughtBy: pid(o.caughtBy), infected: !!o.infected, freedAt: typeof o.freedAt === "number" ? num(o.freedAt, 0, T) : null,
    was: (Array.isArray(o.was) ? o.was : []).map(pid).filter(Boolean).slice(0, 30) }; // who caught them earlier this round, before a teammate freed them
  for (const k of ["ghost", "decoy", "radar", "scan"]) if (u[k] != null && u[k] !== false) out.used[k] = typeof u[k] === "number" ? num(u[k], -DAY, T) : true; // game time it was used, so it can recharge
  if (typeof o.gps === "number") out.gps = num(o.gps, -2, 1e6, -1);
  return out;
}
function safePing(o) {
  const out = { g: num(o.g, 0, T), t: num(o.t, 0, T), n: num(o.n, -1, 1e6, -1), why: pick(o.why, ["scheduled", "radar", "zone"], "scheduled") };
  if (o.ghost) out.ghost = true;
  else if (!isLat(o.lat) || !isLng(o.lng)) out.nofix = true;
  else Object.assign(out, { lat: o.lat, lng: o.lng, r: num(o.r, 0, 1000), acc: num(o.acc, 0, 1e6), fa: num(o.fa, 0, 1e6) });
  return out;
}
function safeZone(z) {
  if (!isObj(z) || !isLat(z.lat) || !isLng(z.lng)) return null;
  if (!Array.isArray(z.pts)) return z.r > 0 ? { lat: z.lat, lng: z.lng, r: num(z.r, 50, 20000, 500) } : null;
  const pts = z.pts.slice(0, 40).filter(p => Array.isArray(p) && isLat(p[0]) && isLng(p[1])).map(p => [p[0], p[1]]);
  return pts.length >= 3 ? { lat: z.lat, lng: z.lng, r: 0, pts } : null;
}
const safePoint = p => isObj(p) && isLat(p.lat) && isLng(p.lng) ? { lat: p.lat, lng: p.lng } : null;
function safeCfg(o, host) {
  const out = { host, state: pick(o.state, ["lobby", "live", "over"], "lobby"), mode: pick(o.mode, ["classic", "infection", "jailbreak"], "classic"),
    ping: num(o.ping, 5000, DAY, 120000), head: num(o.head, 0, DAY, 120000), dur: num(o.dur, 30000, DAY, 1800000), fuzzy: !!o.fuzzy, abil: o.abil !== false, rech: num(o.rech, 0, 3600e3), shrink: !!o.shrink, drift: !!o.drift, lock: !!o.lock, end: safePoint(o.end), jail: safePoint(o.jail),
    hv: pick(o.hv, ["off", "ping", "live"], "off"), zone: safeZone(o.zone), startAt: num(o.startAt, 0, T), pausedAt: num(o.pausedAt, 0, T) || null, pausedBy: pid(o.pausedBy),
    pauseTotal: num(o.pauseTotal, 0, T), winner: pick(o.winner, ["runners", "hunters", "admin"], null), endT: typeof o.endT === "number" ? num(o.endT, -T, T) : null, v: num(o.v, 0, T) };
  if (isObj(o.assign)) {
    out.assign = {}; out.assignV = num(o.assignV, 0, T);
    for (const [k, v] of Object.entries(o.assign).slice(0, 200)) if (pid(k)) out.assign[k] = pick(v, ["runner", "hunter"], "runner");
  }
  return out;
}
function safeEv(o) {
  const out = { type: pick(o.type, ["tag", "tagNo", "caught", "radar", "scan", "scanR", "pause", "resume", "say", "free", "freed"], null), g: num(o.g, 0, T) };
  if (!out.type) return null;
  for (const k of ["id", "by", "from", "to", "sid"]) if (pid(o[k])) out[k] = o[k];
  if (out.type === "scan") { if (!isLat(o.lat) || !isLng(o.lng)) return null; out.lat = o.lat; out.lng = o.lng; }
  if (out.type === "scanR") out.inr = !!o.inr;
  if (out.type === "say") out.i = Math.floor(num(o.i, 0, 5));
  return out;
}
const human = ms => { const m = Math.round(ms / 60000); if (m < 60) return m + " min"; const h = Math.round(m / 60); if (h < 48) return h + " h"; return Math.round(h / 24) + " days"; };

/* ---------- pages: fills in the site address, and gives invite links their own preview ---------- */
async function page(req, env, url, path, code) {
  const res = await env.ASSETS.fetch(new Request(new URL(path, url), req)); // passes "not changed" checks through
  if (res.status !== 200) return res;
  let html = (await res.text()).replaceAll("{{origin}}", url.origin);
  if (code) html = html.replace(/<!--og-->[\s\S]*?<!--\/og-->/, `<meta property="og:type" content="website">
<meta property="og:site_name" content="Pinged">
<meta property="og:title" content="Join my manhunt">
<meta property="og:description" content="Game code ${code}. Tap to play in your browser. No download, no sign-up.">
<meta property="og:url" content="${url.origin}/j/${code}">
<meta property="og:image" content="${url.origin}/icons/invite.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="Join my manhunt on Pinged">
<meta name="twitter:card" content="summary_large_image">`);
  const h = new Headers(res.headers); h.delete("content-length"); h.delete("content-encoding");
  if (code) h.set("x-robots-tag", "noindex"); // private games stay out of Google
  return new Response(html, { status: 200, headers: h });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url), p = url.pathname;
    if (p === "/api/ping") return json({ pinged: true, build: BUILD });
    let m = p.match(/^\/api\/room\/([A-Z0-9]{6})\/ws$/);
    if (m) {
      if (req.headers.get("Upgrade") !== "websocket") return json({ error: "expected websocket" }, 426);
      return roomOf(env, m[1]).fetch(req);
    }
    if (p === "/api/status") return json(await hubOf(env).status());
    if (p === "/api/feedback" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      const r = await hubOf(env).feedback(b, req.headers.get("CF-Connecting-IP") || "");
      return json(r, r.error ? 400 : 200);
    }
    m = p.match(/^\/api\/me(\/delete)?$/);
    if (m && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      const r = m[1] ? await hubOf(env).forgetMe(b) : await hubOf(env).myStats(b);
      return json(r, r.error ? 400 : 200);
    }
    m = p.match(/^\/api\/admin\/([a-zA-Z]+)$/);
    if (m && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      const r = await hubOf(env).admin(m[1], b, req.headers.get("x-admin-token") || "", req.headers.get("CF-Connecting-IP") || "local");
      return json(r.body, r.status);
    }
    if (p.startsWith("/api/")) return json({ error: "not found" }, 404);
    if (req.method === "GET" || req.method === "HEAD") {
      m = p.match(/^\/j\/([A-Za-z0-9]{6})\/?$/);
      if (m) return page(req, env, url, "/", m[1].toUpperCase());
      if (p === "/" || p === "/manhunt") return page(req, env, url, p);
      if (p === "/robots.txt") return new Response(`User-agent: *\nAllow: /\nDisallow: /api/\n\nSitemap: ${url.origin}/sitemap.xml\n`, { headers: { "content-type": "text/plain" } });
      if (p === "/sitemap.xml") return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${["/", "/manhunt", "/privacy"].map(x => `<url><loc>${url.origin}${x}</loc></url>`).join("")}</urlset>\n`, { headers: { "content-type": "application/xml" } });
      if (p === "/admin") { const r = await env.ASSETS.fetch(req), h = new Headers(r.headers); h.set("x-robots-tag", "noindex"); return new Response(r.body, { status: r.status, headers: h }); }
    }
    return env.ASSETS.fetch(req);
  }
};

/* =========================== ROOM: one game =========================== */
export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)");
    this.R = new Map(); this.meta = {};
    for (const r of this.sql.exec("SELECT k, v FROM kv")) {
      if (r.k.startsWith("m:")) this.meta[r.k.slice(2)] = JSON.parse(r.v); else this.R.set(r.k, JSON.parse(r.v));
    }
    this.syncT = null;
  }
  setMeta(k, v) { this.meta[k] = v; this.sql.exec("INSERT OR REPLACE INTO kv VALUES (?, ?)", "m:" + k, JSON.stringify(v)); }
  retain(sub, obj) {
    if (obj == null) { this.R.delete(sub); this.sql.exec("DELETE FROM kv WHERE k = ?", sub); }
    else { this.R.set(sub, obj); this.sql.exec("INSERT OR REPLACE INTO kv VALUES (?, ?)", sub, JSON.stringify(obj)); }
  }
  hub() { return hubOf(this.env); }
  open() { return this.ctx.getWebSockets().filter(w => w.readyState === 1 && (w.deserializeAttachment() || {}).id); }
  att(ws) { return ws.deserializeAttachment() || {}; }
  send(ws, o) { try { ws.send(JSON.stringify(o)); } catch (e) {} }
  bcast(o) { const s = JSON.stringify(o); for (const w of this.open()) { try { w.send(s); } catch (e) {} } }
  fatal(ws, code, msg) { this.send(ws, { t: "err", code, msg }); try { ws.close(4001, code); } catch (e) {} }

  async fetch(req) {
    const code = new URL(req.url).pathname.split("/")[3];
    if (this.meta.code !== code) this.setMeta("code", code);
    const pair = new WebSocketPair(); const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ id: null, n: 0, w: Date.now(), country: (req.cf && req.cf.country) || "" });
    return new Response(null, { status: 101, webSocket: client });
  }

  // is this player's phone connected and still talking to us?
  present(id) { const t = Date.now(); return this.open().some(w => { const a = this.att(w); return a.id === id && t - (a.s || a.w) < HOST_GONE_MS; }); }

  // If the host disappears, hand the game to whoever has been here longest, so it never gets stuck.
  ensureHost(leftNow) {
    const cfg = this.R.get("cfg"); if (!cfg) return;
    if (!leftNow && this.present(cfg.host)) { this.hostGone = 0; return; }
    if (!leftNow) { this.hostGone = this.hostGone || Date.now(); if (Date.now() - this.hostGone < (cfg.state === "lobby" ? 150e3 : 20e3)) return; }
    const next = [...this.R.keys()].filter(k => k.startsWith("p/")).map(k => k.slice(2)).find(id => id !== cfg.host && this.present(id));
    if (!next) return;
    this.hostGone = 0;
    const o = { ...cfg, host: next, v: (cfg.v || 0) + 1 };
    this.retain("cfg", o); this.bcast({ t: "m", s: "cfg", o }); this.scheduleSync();
  }

  // Only the host changes the rules or ends the game. Anyone can call or end a safety pause.
  nextCfg(prev, o, id) {
    if (!prev) return safeCfg(o, id);
    if (prev.host === id) { // if someone paused or resumed at the same moment, the host's older copy must not undo it
      const c = safeCfg(o, id), old = prev.state === "live" && c.state === "live" && c.startAt === prev.startAt && c.v <= (prev.v || 0);
      return old ? { ...c, pausedAt: prev.pausedAt, pausedBy: prev.pausedBy, pauseTotal: prev.pauseTotal, v: (prev.v || 0) + 1 } : c;
    }
    const v = Math.max(prev.v || 0, num(o.v, 0, T)) + 1, t = Date.now();
    if (o.host === id && !this.present(prev.host)) return { ...prev, host: id, v };
    if (prev.state === "live" && o.state === "live" && o.startAt === prev.startAt) {
      if (o.pausedAt && !prev.pausedAt) return { ...prev, pausedAt: t, pausedBy: id, v };
      if (!o.pausedAt && prev.pausedAt) return { ...prev, pausedAt: null, pauseTotal: (prev.pauseTotal || 0) + Math.max(0, t - prev.pausedAt), v };
    }
    return { ...prev, v }; // not allowed: send the real settings back
  }

  // Team messages only reach the same side. Caught players can see everything, so they can't send any.
  say(o, id) {
    const p = this.R.get("p/" + id); if (!p || p.status !== "active") return;
    const s = JSON.stringify({ t: "m", s: "ev", o });
    for (const w of this.open()) { const q = this.R.get("p/" + this.att(w).id); if (q && q.role === p.role) { try { w.send(s); } catch (e) {} } }
  }

  allowed(sub, o, id, clearing) {
    if (!clearing && !isObj(o)) return false;
    if (sub === "cfg") return !clearing && typeof o.state === "string";
    let m = sub.match(/^(p|ping|loc)\/([a-z0-9]{6,24})$/);
    if (m) {
      if (m[2] === id) return true;
      const cfg = this.R.get("cfg");
      return clearing && m[1] === "ping" && cfg && cfg.host === id; // host can clear pings when going back to lobby
    }
    if (sub === "ev" && !clearing && o && typeof o === "object") {
      const field = { caught: "id", freed: "id", pause: "by", resume: "by" }[o.type] || "from";
      return o[field] === id;
    }
    return false;
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > 8000) return;
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    const a = this.att(ws), t = Date.now();
    if (t - a.w > 10000) { a.w = t; a.n = 0; }
    a.n++; a.s = t; ws.serializeAttachment(a);
    if (a.n > 80) return; // flood guard
    if (m.t === "hello") return this.hello(ws, a, m);
    if (!a.id || (this.meta.kicked || []).includes(a.id)) return;
    this.ensureHost();
    const sub = String(m.sub || "");
    if (m.t === "pub") {
      if (!this.allowed(sub, m.obj, a.id, false)) return;
      const prevCfg = sub === "cfg" ? this.R.get("cfg") : null;
      if (/^(ping|loc)\//.test(sub) && (this.R.get("cfg") || {}).state !== "live") return; // no locations outside a round
      if (m.obj.type === "free" && sub === "ev") { const p = this.R.get("p/" + a.id); if (!p || p.role !== "runner" || p.status !== "active") return; } // only a free runner can open the jail
      const kind = sub.split("/")[0], o = kind === "cfg" ? this.nextCfg(prevCfg, m.obj, a.id) : kind === "p" ? safePlayer(m.obj, a.id) : kind === "ping" ? safePing(m.obj)
        : kind === "loc" ? (isLat(m.obj.lat) && isLng(m.obj.lng) ? { g: num(m.obj.g, 0, T), t: num(m.obj.t, 0, T), lat: m.obj.lat, lng: m.obj.lng } : null) : safeEv(m.obj);
      if (!o) return;
      if (kind === "cfg" || kind === "p" || kind === "ping") this.retain(sub, o); // live positions and events are never stored
      if (o.type === "say" && kind === "ev") return this.say(o, a.id);
      this.bcast({ t: "m", s: sub, o });
      if (sub === "cfg") this.onCfg(prevCfg, o);
      if (sub === "cfg" || sub.startsWith("p/")) this.scheduleSync();
    } else if (m.t === "kick") { // the host removes a player
      const id = pid(m.id), c = this.R.get("cfg");
      if (id && id !== a.id && c && c.host === a.id && this.R.has("p/" + id)) this.adminKick(id, "The host removed you from this game.");
    } else if (m.t === "clr") {
      if (!this.allowed(sub, null, a.id, true)) return;
      this.retain(sub, null); this.bcast({ t: "m", s: sub, o: null });
      if (sub.startsWith("p/")) { const c = this.R.get("cfg"); if (c && c.host === a.id && sub === "p/" + a.id) this.ensureHost(true); this.scheduleSync(); }
    }
  }

  async hello(ws, a, m) {
    const id = clean(m.id, 24), name = clean(m.name, 16) || "Player";
    if (!/^[a-z0-9]{6,24}$/.test(id)) return this.fatal(ws, "bad", "Bad request.");
    if ((this.meta.kicked || []).includes(id)) return this.fatal(ws, "kicked", "You were removed from this game.");
    const chk = await this.hub().seen({ id, name, country: a.country, code: this.meta.code, key: clean(m.key, 64) });
    if (chk.badKey) return this.fatal(ws, "auth", "This phone's player profile didn't match, so we made a new one. Try again.");
    if (chk.banned) return this.fatal(ws, "banned", chk.msg);
    const cfg = this.R.get("cfg"), wasHere = this.R.has("p/" + id);
    if (m.create && cfg) return this.fatal(ws, "taken", "That code is taken.");
    if (!m.create && !cfg) return this.fatal(ws, "nogame", "No game found with that code.");
    if (chk.maint && !wasHere) return this.fatal(ws, "maint", chk.maintMsg);
    if (num(m.build, 0, 1e6) < 9 && (!cfg || cfg.state !== "live" || cfg.mode === "jailbreak" || cfg.end)) return this.fatal(ws, "old", "Pinged was updated. Refresh the page to get the new version, then join again.");
    const members = this.meta.members || [];
    if (cfg && cfg.lock && !wasHere && !members.includes(id)) return this.fatal(ws, "locked", "The host locked this game. Ask them to unlock it, then try again.");
    a.id = id; a.name = name; a.s = Date.now(); ws.serializeAttachment(a);
    this.send(ws, { t: "welcome", now: Date.now(), retained: [...this.R.entries()], notice: chk.announce || null, name: chk.name !== name ? chk.name : undefined });
    if (!members.includes(id)) this.setMeta("members", [...members, id].slice(-200));
    if (this.meta.emptyAt) this.setMeta("emptyAt", null);
    await this.ctx.storage.deleteAlarm();
    this.scheduleSync();
  }

  async webSocketClose(ws) { const id = this.att(ws).id; try { ws.close(); } catch (e) {} await this.afterLeave(id); }
  async webSocketError(ws) { await this.afterLeave(this.att(ws).id); }
  async afterLeave(id) {
    this.scheduleSync();
    if (!id && this.meta.emptyAt) return; // a phone that was refused doesn't restart the countdown
    if (!this.open().length) { this.setMeta("emptyAt", Date.now()); await this.ctx.storage.setAlarm(Date.now() + 15 * 60e3); } // everyone left: erase locations after 15 minutes, the whole game after 6 hours
  }
  async alarm() {
    if (this.open().length) return;
    const gone = (this.meta.emptyAt || 0) + 6 * 3600e3;
    if (Date.now() < gone - 60e3) { this.dropPings(); await this.ctx.storage.setAlarm(gone); return; }
    const code = this.meta.code;
    await this.ctx.storage.deleteAll(); this.R.clear(); this.meta = {};
    if (code) await this.hub().roomGone(code);
  }

  dropPings() { for (const k of [...this.R.keys()]) if (k.startsWith("ping/")) this.retain(k, null); }

  // record a finished game once
  onCfg(prev, next) {
    if (next.state !== "live") this.dropPings(); // the round is over: forget where everyone was
    if (!prev || prev.state !== "live" || !prev.startAt) return;
    if (next.state === "live" && next.startAt === prev.startAt) return;
    const done = this.meta.recorded || [];
    if (done.includes(prev.startAt)) return;
    this.setMeta("recorded", [...done, prev.startAt].slice(-20));
    const final = next.startAt === prev.startAt ? next : prev;
    const ps = [...this.R].filter(([k, v]) => k.startsWith("p/") && v && v.g === prev.startAt)
      .map(([k, v]) => ({ id: v.id, name: clean(v.name, 16), startRole: v.startRole || v.role, role: v.role, status: v.status, infected: !!v.infected, caughtBy: v.caughtBy || null, was: (v.was || []).length ? v.was : undefined, dist: Math.round(v.dist || 0) }));
    const host = this.R.get("p/" + prev.host);
    const over = next.state === "over" && next.startAt === prev.startAt;
    this.ctx.waitUntil(this.hub().gameOver({
      code: this.meta.code, startAt: prev.startAt, mode: prev.mode, winner: over ? (next.winner || "unknown") : "abandoned",
      dur: over && final.endT != null ? Math.max(0, final.endT - final.head) : null, host: host ? clean(host.name, 16) : "", players: ps
    }));
  }

  summary() {
    const cfg = this.R.get("cfg") || {}, on = new Set(this.open().map(w => this.att(w).id));
    const players = [...this.R].filter(([k, v]) => k.startsWith("p/") && v).map(([k, v]) => ({
      id: v.id, name: clean(v.name, 16), role: v.role, startRole: v.startRole || null, status: v.status, infected: !!v.infected, online: on.has(v.id),
      inGame: cfg.state === "lobby" || v.g === cfg.startAt
    }));
    const host = players.find(p => p.id === cfg.host);
    return {
      code: this.meta.code, state: cfg.state || "none", mode: cfg.mode, startAt: cfg.startAt || 0, head: cfg.head, dur: cfg.dur, ping: cfg.ping,
      pausedAt: cfg.pausedAt || null, pauseTotal: cfg.pauseTotal || 0, winner: cfg.winner || null, fuzzy: !!cfg.fuzzy, abil: cfg.abil !== false,
      zoneR: cfg.zone ? (cfg.zone.pts ? -1 : cfg.zone.r) : 0, hv: cfg.hv || "off", host: host ? host.name : "", players, connected: on.size
    };
  }
  scheduleSync() {
    if (this.syncT) return;
    this.syncT = setTimeout(() => { this.syncT = null; if (this.meta.code) this.ctx.waitUntil(this.hub().roomSync(this.summary())); }, 1200);
  }

  /* ---- admin actions (called by the Hub) ---- */
  info() { return this.summary(); }
  adminEnd() {
    const cfg = this.R.get("cfg"); if (!cfg || cfg.state !== "live") return { ok: false, error: "Game isn't running" };
    const endT = (cfg.pausedAt || Date.now()) - cfg.startAt - (cfg.pauseTotal || 0);
    const next = { ...cfg, state: "over", winner: "admin", endT, v: (cfg.v || 0) + 1 };
    this.retain("cfg", next); this.bcast({ t: "m", s: "cfg", o: next });
    this.bcast({ t: "notice", text: "An admin ended this game." });
    this.onCfg(cfg, next); this.scheduleSync();
    return { ok: true };
  }
  adminKick(id, msg) {
    const k = this.meta.kicked || []; if (!k.includes(id)) this.setMeta("kicked", [...k, id].slice(-100));
    for (const w of this.open()) if (this.att(w).id === id) { this.send(w, { t: "kicked", msg: msg || "An admin removed you from this game." }); try { w.close(4002, "kicked"); } catch (e) {} }
    for (const s of ["p/" + id, "ping/" + id]) if (this.R.has(s)) { this.retain(s, null); this.bcast({ t: "m", s, o: null }); }
    this.scheduleSync();
    return { ok: true };
  }
  adminNotice(text) { this.bcast({ t: "notice", text: clean(text, 300) }); return { ok: true }; }
  adminRename(id, name) { for (const w of this.open()) if (this.att(w).id === id) this.send(w, { t: "rename", name }); return { ok: true }; }
  async adminClose() {
    for (const w of this.ctx.getWebSockets()) { this.send(w, { t: "err", code: "closed", msg: "An admin closed this game." }); try { w.close(4003, "closed"); } catch (e) {} }
    const code = this.meta.code;
    await this.ctx.storage.deleteAll(); this.R.clear(); this.meta = {};
    if (code) await this.hub().roomGone(code);
    return { ok: true };
  }
}

/* =========================== HUB: the whole site =========================== */
export class Hub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    const S = s => this.sql.exec(s);
    S(`CREATE TABLE IF NOT EXISTS players (id TEXT PRIMARY KEY, name TEXT, first INTEGER, last INTEGER, games INTEGER DEFAULT 0, wins INTEGER DEFAULT 0,
       caught INTEGER DEFAULT 0, tags INTEGER DEFAULT 0, dist INTEGER DEFAULT 0, country TEXT, forced INTEGER DEFAULT 0, ban_reason TEXT, ban_until INTEGER)`);
    S("CREATE TABLE IF NOT EXISTS visits (day TEXT, id TEXT, PRIMARY KEY (day, id))");
    S(`CREATE TABLE IF NOT EXISTS games (gid INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT, started INTEGER, ended INTEGER, mode TEXT, winner TEXT, dur INTEGER,
       nplayers INTEGER, runners INTEGER, hunters INTEGER, host TEXT, detail TEXT, UNIQUE (code, started))`);
    S("CREATE TABLE IF NOT EXISTS rooms (code TEXT PRIMARY KEY, summary TEXT, updated INTEGER, connected INTEGER)");
    S("CREATE TABLE IF NOT EXISTS feedback (fid INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER, pid TEXT, name TEXT, text TEXT, page TEXT, done INTEGER DEFAULT 0)");
    S("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)");
    S("CREATE TABLE IF NOT EXISTS audit (aid INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER, action TEXT, detail TEXT)");
    if (!this.q("PRAGMA table_info(players)").some(c => c.name === "pkey")) S("ALTER TABLE players ADD COLUMN pkey TEXT"); // secret that proves a phone owns its player id
    this.fails = new Map(); this.fbRate = new Map();
  }
  q(s, ...b) { return this.sql.exec(s, ...b).toArray(); }
  one(s, ...b) { return this.q(s, ...b)[0]; }
  kvGet(k, d) { const r = this.one("SELECT v FROM kv WHERE k = ?", k); return r ? JSON.parse(r.v) : d; }
  kvSet(k, v) { if (v == null) this.sql.exec("DELETE FROM kv WHERE k = ?", k); else this.sql.exec("INSERT OR REPLACE INTO kv VALUES (?, ?)", k, JSON.stringify(v)); }
  log(action, detail) { this.sql.exec("INSERT INTO audit (t, action, detail) VALUES (?, ?, ?)", Date.now(), action, clean(detail, 300)); }
  announce() { const a = this.kvGet("announce", null); return a && a.until > Date.now() ? a : null; }
  maint() { return this.kvGet("maint", { on: false, msg: "" }); }

  /* ---- called by rooms ---- */
  async seen({ id, name, country, code, key }) {
    const t = Date.now(), kh = key && key.length >= 16 ? await sha(key) : null, ex = this.one("SELECT forced, pkey FROM players WHERE id = ?", id);
    if (ex && ex.pkey && ex.pkey !== kh) return { badKey: true };
    if (!ex) this.sql.exec("INSERT INTO players (id, name, first, last, country) VALUES (?, ?, ?, ?, ?)", id, name, t, t, country || "");
    else this.sql.exec("UPDATE players SET last = ?, country = CASE WHEN ? = '' THEN country ELSE ? END, name = CASE WHEN forced = 1 THEN name ELSE ? END WHERE id = ?", t, country || "", country || "", name, id);
    if (kh) this.sql.exec("UPDATE players SET pkey = ? WHERE id = ? AND pkey IS NULL", kh, id);
    this.sql.exec("INSERT OR IGNORE INTO visits VALUES (?, ?)", dayKey(t), id);
    const p = this.one("SELECT * FROM players WHERE id = ?", id);
    const banned = p.ban_until != null && (p.ban_until === 0 || p.ban_until > t);
    const m = this.maint(), a = this.announce();
    return {
      banned, name: p.name,
      msg: banned ? `You're banned from Pinged${p.ban_reason ? ": " + p.ban_reason : ""}. ${p.ban_until === 0 ? "This ban is permanent." : "It ends in " + human(p.ban_until - t) + "."}` : null,
      maint: !!m.on, maintMsg: m.msg || "Pinged is getting an update. Try again in a few minutes.", announce: a ? a.text : null
    };
  }
  roomSync(s) { this.sql.exec("INSERT OR REPLACE INTO rooms VALUES (?, ?, ?, ?)", s.code, JSON.stringify(s), Date.now(), s.connected || 0); }
  roomGone(code) { this.sql.exec("DELETE FROM rooms WHERE code = ?", code); }
  gameOver(g) {
    const ps = g.players || [], runners = ps.filter(p => p.startRole === "runner").length;
    const cur = this.sql.exec("INSERT OR IGNORE INTO games (code, started, ended, mode, winner, dur, nplayers, runners, hunters, host, detail) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      g.code, g.startAt, Date.now(), g.mode || "classic", g.winner, g.dur, ps.length, runners, ps.length - runners, g.host || "", JSON.stringify(ps));
    if (!cur.rowsWritten) return;
    const counted = g.winner === "runners" || g.winner === "hunters";
    for (const p of ps) {
      const won = (g.winner === "runners" && p.startRole === "runner" && p.role === "runner" && (p.status === "active" || g.mode === "jailbreak")) || (g.winner === "hunters" && p.role === "hunter");
      const caught = p.startRole === "runner" && (p.status === "caught" || p.infected) ? 1 : 0;
      const tags = ps.reduce((n, x) => n + (x.caughtBy === p.id ? 1 : 0) + (x.was || []).filter(i => i === p.id).length, 0);
      this.sql.exec("UPDATE players SET games = games + 1, wins = wins + ?, caught = caught + ?, tags = tags + ?, dist = dist + ? WHERE id = ?", counted && won ? 1 : 0, caught, tags, p.dist || 0, p.id);
    }
  }

  /* ---- public ---- */
  onlineNow() { return this.q("SELECT SUM(connected) AS n FROM rooms WHERE updated > ?", Date.now() - 15 * 60e3)[0].n || 0; }
  status() { const m = this.maint(), a = this.announce(); return { maint: !!m.on, maintMsg: m.msg || "", announce: a ? a.text : null, build: BUILD, online: this.onlineNow(), mapKey: this.kvGet("mapKey", null) }; }
  async owner(b) { // the player row, only if the phone knows its secret
    const id = pid(b.id), key = clean(b.key, 64); if (!id || key.length < 16) return null;
    const p = this.one("SELECT * FROM players WHERE id = ?", id);
    return p && p.pkey && p.pkey === await sha(key) ? p : null;
  }
  async myStats(b) {
    const p = await this.owner(b); if (!p) return { player: null, games: [] };
    const games = this.q("SELECT started, mode, winner, dur, nplayers, detail FROM games WHERE detail LIKE ? ORDER BY started DESC LIMIT 8", '%"id":"' + p.id + '"%').map(g => {
      const x = JSON.parse(g.detail).find(x => x.id === p.id) || {};
      const won = (g.winner === "runners" && x.startRole === "runner" && x.role === "runner" && (x.status === "active" || g.mode === "jailbreak")) || (g.winner === "hunters" && x.role === "hunter");
      return { started: g.started, mode: g.mode, players: g.nplayers, role: x.startRole, dist: x.dist || 0, result: g.winner === "runners" || g.winner === "hunters" ? (won ? "won" : "lost") : "unfinished" };
    });
    return { player: { name: p.name, since: p.first, games: p.games, wins: p.wins, caught: p.caught, tags: p.tags, dist: p.dist }, games };
  }
  async forgetMe(b) {
    const p = await this.owner(b); if (!p) return { error: "No saved data found for this phone." };
    if (p.ban_until != null && (p.ban_until === 0 || p.ban_until > Date.now())) return { error: "This player is banned. Send feedback to ask for deletion." };
    for (const g of this.q("SELECT gid, host, detail FROM games WHERE detail LIKE ?", '%"id":"' + p.id + '"%')) {
      const d = JSON.parse(g.detail), mine = d.find(x => x.id === p.id), wasHost = mine && g.host === mine.name;
      for (const x of d) { if (x.id === p.id) { x.id = "deleted"; x.name = "Deleted"; } if (x.caughtBy === p.id) x.caughtBy = "deleted"; if (x.was) x.was = x.was.map(i => i === p.id ? "deleted" : i); }
      this.sql.exec("UPDATE games SET detail = ?, host = ? WHERE gid = ?", JSON.stringify(d), wasHost ? "Deleted" : g.host, g.gid);
    }
    for (const q of ["DELETE FROM players WHERE id = ?", "DELETE FROM visits WHERE id = ?", "DELETE FROM feedback WHERE pid = ?"]) this.sql.exec(q, p.id);
    return { ok: true };
  }
  feedback(b, ip) {
    const t = Date.now(), r = (this.fbRate.get(ip) || []).filter(x => t - x < 3600e3);
    if (r.length >= 6) return { error: "Too much feedback from you this hour. Try later." };
    const text = clean(b.text, 1000); if (text.length < 3) return { error: "Write a bit more." };
    r.push(t); this.fbRate.set(ip, r);
    this.sql.exec("INSERT INTO feedback (t, pid, name, text, page) VALUES (?, ?, ?, ?, ?)", t, clean(b.id, 24), clean(b.name, 16), text, clean(b.page, 40));
    return { ok: true };
  }

  /* ---- admin ---- */
  async admin(action, b, token, ip) {
    const t = Date.now();
    if (action === "unlock") {
      const f = (this.fails.get(ip) || []).filter(x => t - x < 15 * 60e3);
      if (f.length >= 6) return { status: 429, body: { error: "Too many wrong tries. Wait 15 minutes." } };
      const code = clean(b.code, 200);
      const stored = this.kvGet("pass", null) || await sha(DEFAULT_PASS);
      const ok = code && ((await sha(code)) === stored || (this.env.ADMIN_KEY && code === this.env.ADMIN_KEY));
      if (!ok) { f.push(t); this.fails.set(ip, f); return { status: 401, body: { error: "Wrong passcode." } }; }
      this.fails.delete(ip);
      const tok = randHex(24); this.kvSet("tok:" + tok, t + TOKEN_HOURS * 3600e3);
      this.log("unlock", "Admin signed in");
      return { status: 200, body: { token: tok, defaultPass: !this.kvGet("pass", null) } };
    }
    const exp = token && this.kvGet("tok:" + token, 0);
    if (!exp || exp < t) return { status: 401, body: { error: "Signed out. Enter the passcode again." } };
    try { return { status: 200, body: await this.act(action, b, token) }; }
    catch (e) { return { status: 400, body: { error: String(e.message || e) } }; }
  }

  async act(a, b, token) {
    const t = Date.now(), room = code => roomOf(this.env, String(code || "").toUpperCase());
    const need = (c, msg) => { if (!c) throw new Error(msg); };
    const liveRooms = () => this.q("SELECT * FROM rooms WHERE updated > ?", t - 12 * 3600e3).map(r => ({ ...JSON.parse(r.summary), updated: r.updated }));
    switch (a) {
      case "overview": {
        const today = dayKey(t), rooms = liveRooms().filter(r => r.connected > 0);
        const days = []; for (let i = 13; i >= 0; i--) days.push(dayKey(t - i * 86400e3));
        const vis = Object.fromEntries(this.q("SELECT day, COUNT(*) AS n FROM visits WHERE day >= ? GROUP BY day", days[0]).map(r => [r.day, r.n]));
        const newBy = {}, gamesBy = {};
        for (const r of this.q("SELECT first FROM players WHERE first > ?", t - 15 * 86400e3)) { const d = dayKey(r.first); newBy[d] = (newBy[d] || 0) + 1; }
        for (const r of this.q("SELECT started FROM games WHERE started > ?", t - 15 * 86400e3)) { const d = dayKey(r.started); gamesBy[d] = (gamesBy[d] || 0) + 1; }
        const w = Object.fromEntries(this.q("SELECT winner, COUNT(*) AS n FROM games GROUP BY winner").map(r => [r.winner, r.n]));
        const avg = this.one("SELECT AVG(dur) AS d, AVG(nplayers) AS p FROM games WHERE winner IN ('runners','hunters')") || {};
        return {
          online: rooms.reduce((s, r) => s + r.connected, 0), liveGames: rooms.filter(r => r.state === "live").length, lobbies: rooms.filter(r => r.state === "lobby").length,
          totalPlayers: this.one("SELECT COUNT(*) AS n FROM players").n, todayPlayers: vis[today] || 0, newToday: newBy[today] || 0, gamesToday: gamesBy[today] || 0,
          totalGames: this.one("SELECT COUNT(*) AS n FROM games").n,
          series: days.map(d => ({ day: d, active: vis[d] || 0, fresh: newBy[d] || 0, games: gamesBy[d] || 0 })),
          wins: { runners: w.runners || 0, hunters: w.hunters || 0, other: (w.abandoned || 0) + (w.admin || 0) + (w.unknown || 0) },
          avgDur: avg.d || 0, avgPlayers: avg.p || 0,
          top: this.q("SELECT id, name, games, wins, country FROM players ORDER BY games DESC, wins DESC LIMIT 5"),
          countries: this.q("SELECT country, COUNT(*) AS n FROM players WHERE country != '' GROUP BY country ORDER BY n DESC LIMIT 6"),
          maint: this.maint(), announce: this.announce(), defaultPass: !this.kvGet("pass", null), build: BUILD,
          mapKey: (k => k ? k.slice(0, 4) + "…" + k.slice(-4) : null)(this.kvGet("mapKey", null))
        };
      }
      case "live": return { rooms: liveRooms().sort((x, y) => (y.connected - x.connected) || (y.updated - x.updated)) };
      case "room": { need(b.code, "No code"); return { room: await room(b.code).info() }; }
      case "players": {
        const qs = "%" + clean(b.q, 30) + "%", sort = { last: "last DESC", first: "first DESC", games: "games DESC", wins: "wins DESC", name: "name COLLATE NOCASE" }[b.sort] || "last DESC";
        const rows = this.q(`SELECT * FROM players WHERE name LIKE ? ORDER BY ${sort} LIMIT 300`, qs);
        const recent = Object.fromEntries(this.q("SELECT id, COUNT(*) AS n FROM visits WHERE day >= ? GROUP BY id", dayKey(t - 13 * 86400e3)).map(r => [r.id, r.n]));
        const online = new Set(); for (const r of liveRooms()) for (const p of r.players || []) if (p.online) online.add(p.id);
        return { players: rows.map(({ pkey, ...p }) => ({ ...p, days14: recent[p.id] || 0, online: online.has(p.id), banned: p.ban_until != null && (p.ban_until === 0 || p.ban_until > t) })), total: this.one("SELECT COUNT(*) AS n FROM players").n };
      }
      case "player": {
        const p = this.one("SELECT * FROM players WHERE id = ?", String(b.id)); need(p, "Player not found"); delete p.pkey;
        const days = this.q("SELECT day FROM visits WHERE id = ? ORDER BY day DESC LIMIT 60", p.id).map(r => r.day);
        const games = this.q("SELECT gid, code, started, mode, winner, dur, nplayers, detail FROM games WHERE detail LIKE ? ORDER BY started DESC LIMIT 25", '%"id":"' + p.id + '"%')
          .map(g => { const me = JSON.parse(g.detail).find(x => x.id === p.id) || {}; delete g.detail; return { ...g, me }; });
        return { player: { ...p, banned: p.ban_until != null && (p.ban_until === 0 || p.ban_until > t) }, days, games };
      }
      case "games": return { games: this.q("SELECT gid, code, started, ended, mode, winner, dur, nplayers, runners, hunters, host FROM games ORDER BY started DESC LIMIT 150") };
      case "game": { const g = this.one("SELECT * FROM games WHERE gid = ?", +b.gid); need(g, "Game not found"); g.detail = JSON.parse(g.detail); return { game: g }; }
      case "endGame": { const r = await room(b.code).adminEnd(); if (r.ok) this.log("end game", b.code); return r; }
      case "kick": { need(b.id, "No player"); const r = await room(b.code).adminKick(String(b.id), clean(b.reason, 120) ? "An admin removed you: " + clean(b.reason, 120) : ""); this.log("kick", `${b.name || b.id} from ${b.code}`); return r; }
      case "notice": { const txt = clean(b.text, 300); need(txt, "Write a message"); await room(b.code).adminNotice(txt); this.log("message game", `${b.code}: ${txt}`); return { ok: true }; }
      case "closeRoom": { await room(b.code).adminClose(); this.roomGone(String(b.code).toUpperCase()); this.log("close game", b.code); return { ok: true }; }
      case "ban": {
        const p = this.one("SELECT name FROM players WHERE id = ?", String(b.id)); need(p, "Player not found");
        const hours = +b.hours || 0, reason = clean(b.reason, 120), until = hours > 0 ? t + hours * 3600e3 : 0;
        this.sql.exec("UPDATE players SET ban_reason = ?, ban_until = ? WHERE id = ?", reason, until, String(b.id));
        for (const r of liveRooms()) if ((r.players || []).some(x => x.id === b.id)) await room(r.code).adminKick(String(b.id), `You're banned from Pinged${reason ? ": " + reason : ""}.`);
        this.log("ban", `${p.name} (${hours ? hours + "h" : "forever"})${reason ? " — " + reason : ""}`); return { ok: true };
      }
      case "unban": { this.sql.exec("UPDATE players SET ban_reason = NULL, ban_until = NULL WHERE id = ?", String(b.id)); this.log("unban", b.name || b.id); return { ok: true }; }
      case "rename": {
        const name = clean(b.name, 16); need(name, "Name can't be empty");
        const p = this.one("SELECT name FROM players WHERE id = ?", String(b.id)); need(p, "Player not found");
        this.sql.exec("UPDATE players SET name = ?, forced = 1 WHERE id = ?", name, String(b.id));
        for (const r of liveRooms()) if ((r.players || []).some(x => x.id === b.id && x.online)) await room(r.code).adminRename(String(b.id), name);
        this.log("rename", `${p.name} → ${name}`); return { ok: true };
      }
      case "unlockName": { this.sql.exec("UPDATE players SET forced = 0 WHERE id = ?", String(b.id)); return { ok: true }; }
      case "deletePlayer": {
        const p = this.one("SELECT name FROM players WHERE id = ?", String(b.id)); need(p, "Player not found");
        this.sql.exec("DELETE FROM players WHERE id = ?", String(b.id)); this.sql.exec("DELETE FROM visits WHERE id = ?", String(b.id));
        this.log("delete player", p.name); return { ok: true };
      }
      case "announce": {
        const text = clean(b.text, 300), hours = Math.min(720, Math.max(1, +b.hours || 24));
        this.kvSet("announce", text ? { text, until: t + hours * 3600e3 } : null);
        if (text) for (const r of liveRooms()) if (r.connected > 0) await room(r.code).adminNotice(text);
        this.log(text ? "announcement" : "clear announcement", text); return { ok: true, announce: this.announce() };
      }
      case "maint": {
        const m = { on: !!b.on, msg: clean(b.msg, 200) }; this.kvSet("maint", m);
        if (m.on && b.warn) for (const r of liveRooms()) if (r.connected > 0) await room(r.code).adminNotice(m.msg || "Pinged is about to get an update. Games in progress keep going.");
        this.log(m.on ? "maintenance on" : "maintenance off", m.msg); return { ok: true, maint: m };
      }
      case "pass": {
        const next = clean(b.next, 100); need(next.length >= 4, "Passcode needs at least 4 characters");
        this.kvSet("pass", await sha(next));
        for (const r of this.q("SELECT k FROM kv WHERE k LIKE 'tok:%'")) if (r.k !== "tok:" + token) this.kvSet(r.k, null);
        this.log("passcode changed", "Other admin sessions signed out"); return { ok: true };
      }
      case "mapKey": {
        const k = clean(b.key, 120);
        if (k && !/^[A-Za-z0-9_.\-]{8,120}$/.test(k)) throw new Error("That doesn't look like a CARTO key. Paste just the key.");
        this.kvSet("mapKey", k || null); this.log(k ? "map key saved" : "map key removed", k ? "CARTO tiles on" : "Back to OpenStreetMap"); return { ok: true };
      }
      case "feedbackList": return { items: this.q("SELECT * FROM feedback ORDER BY done, t DESC LIMIT 200"), open: this.one("SELECT COUNT(*) AS n FROM feedback WHERE done = 0").n };
      case "feedbackDone": { this.sql.exec("UPDATE feedback SET done = ? WHERE fid = ?", b.done ? 1 : 0, +b.fid); return { ok: true }; }
      case "feedbackDel": { this.sql.exec("DELETE FROM feedback WHERE fid = ?", +b.fid); return { ok: true }; }
      case "audit": return { items: this.q("SELECT * FROM audit ORDER BY aid DESC LIMIT 150") };
      case "logout": { this.kvSet("tok:" + token, null); return { ok: true }; }
    }
    throw new Error("Unknown action");
  }
}
