// IPL Mega Auction on Cloudflare Workers.
// Every phone is equal: each auction lives in its own Room Durable Object,
// while a singleton Hub Durable Object tracks live players, public matchmaking, and site traffic.
import { DurableObject } from "cloudflare:workers";
import { Engine, newGame } from "./engine.js";
import { P } from "./players.js";

const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ";
const ROOM_TTL_MS = 3 * 24 * 60 * 60 * 1000;
const TOUCH_THROTTLE_MS = 5 * 60 * 1000;
const STALE_ROOM_MS = 15 * 60 * 1000;

const newCode = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(4)), (x) => CODE_CHARS[x % CODE_CHARS.length]).join("");

const page = async (env, url, name) => {
  let a = await env.ASSETS.fetch(new Request(new URL("/" + name, url)));
  if (!a.ok) a = await env.ASSETS.fetch(new Request(new URL("/" + name + ".html", url)));
  return new Response(a.body, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
};

const hubStub = (env) => env.HUB.get(env.HUB.idFromName("global"));

async function createRoom(env, pub = false, teams = 10) {
  const t = [2, 3, 4, 5, 6, 7, 8, 9, 10].includes(+teams) ? +teams : 10;
  for (let i = 0; i < 8; i++) {
    const room = newCode();
    const key = crypto.randomUUID().replace(/-/g, "");
    const r = await env.ROOMS.get(env.ROOMS.idFromName(room)).fetch(
      `https://room/init?key=${key}&room=${room}&pub=${pub ? "1" : "0"}&teams=${t}`
    );
    if (r.ok) return { room, key };
  }
  return null;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/api/new" && request.method === "POST") {
      const created = await createRoom(env, false);
      if (!created) return new Response("Could not create a room, try again", { status: 503 });
      ctx.waitUntil(
        hubStub(env)
          .fetch("https://hub/event", {
            method: "POST",
            body: JSON.stringify({ type: "created", room: created.room, pub: false }),
          })
          .catch(() => {})
      );
      return Response.json(created);
    }

    if (path === "/api/match" && request.method === "POST") {
      let body = {};
      try { body = await request.json(); } catch (e) {}
      const reqTeams = [2, 3, 4, 5, 6, 7, 8, 9, 10].includes(+body.teams) ? +body.teams : 0;
      const res = await hubStub(env).fetch(`https://hub/match?teams=${reqTeams}`, { method: "POST" });
      if (res.ok) {
        const data = await res.json();
        if (data.room) return Response.json({ room: data.room, created: false });
      }
      const created = await createRoom(env, true, reqTeams || 10);
      if (!created) return new Response("Could not create a public room, try again", { status: 503 });
      await hubStub(env).fetch("https://hub/event", {
        method: "POST",
        body: JSON.stringify({ type: "created", room: created.room, pub: true, targetTeams: reqTeams || 10 }),
      });
      return Response.json({ room: created.room, key: created.key, created: true });
    }

    if (path === "/api/stats" && request.method === "GET") {
      return hubStub(env).fetch("https://hub/stats");
    }

    if (path === "/api/visit" && request.method === "POST") {
      const body = await request.text();
      ctx.waitUntil(hubStub(env).fetch("https://hub/visit", { method: "POST", body }).catch(() => {}));
      return new Response(null, { status: 204 });
    }

    if (path === "/api/admin/stats" && request.method === "GET") {
      const key = request.headers.get("x-admin-key") || url.searchParams.get("key") || "";
      if (!env.ADMIN_KEY || key !== env.ADMIN_KEY) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }
      return hubStub(env).fetch("https://hub/admin");
    }

    const ws = path.match(/^\/ws\/([A-Z]{4})$/);
    if (ws) {
      if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected WebSocket", { status: 426 });
      return env.ROOMS.get(env.ROOMS.idFromName(ws[1])).fetch(request);
    }

    let m;
    if ((m = path.match(/^\/[rj]\/([A-Za-z]{4})\/?$/))) {
      if (m[1] !== m[1].toUpperCase() || path.startsWith("/j/")) {
        return Response.redirect(new URL("/r/" + m[1].toUpperCase(), url), 302);
      }
      return page(env, url, "play");
    }
    if ((m = path.match(/^\/tv\/([A-Za-z]{4})\/?$/))) return page(env, url, "tv");
    if (path === "/admin" || path === "/admin/") return page(env, url, "admin");

    return env.ASSETS.fetch(request);
  },
};

async function analyzeWithGemini(env, g) {
  if (!env.GEMINI_API_KEY) return null;
  const teams = g.teams
    .map((t, k) => {
      if (t.gone) return null;
      const xi = (t.xi || []).map((pi, idx) => {
        const p = P[pi];
        const tags = [];
        if (t.cap === pi) tags.push("C");
        if (t.vc === pi) tags.push("VC");
        if (t.wk === pi) tags.push("WK");
        return `${idx + 1}. ${p.n} (${p.r}${p.os ? ", OS" : ""}${tags.length ? ", " + tags.join("/") : ""})`;
      });
      return { teamIndex: k, name: t.n, players: xi };
    })
    .filter(Boolean);
  if (teams.length < 2) return null;

  const prompt = [
    "You are an expert IPL cricket analyst.",
    "Evaluate these IPL auction Playing XIs based on players' CURRENT FORM and RECENT PERFORMANCE in IPL, international cricket, and domestic cricket, plus overall squad balance (batting depth, pace/spin attack, death bowling, wicketkeeping, leadership).",
    "Rank ALL teams from strongest (#1) to weakest, give each a score out of 100 (e.g. 92.4), write concise strengths and weaknesses for EVERY team, and explain why the #1 team is the Champion.",
    "Teams:",
    JSON.stringify(teams),
    'Respond ONLY with JSON matching: {"winnerReason":"...","ranking":[{"teamIndex":0,"score":92.4,"strengths":"...","weaknesses":"..."}]}',
  ].join("\n");

  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(12000),
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: "application/json", temperature: 0.4 },
      }),
    }
  );
  if (!res.ok) return null;
  const data = await res.json();
  const txt = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!txt) return null;
  const parsed = JSON.parse(txt);
  if (!Array.isArray(parsed?.ranking)) return null;

  const validIdx = new Set(teams.map((t) => t.teamIndex));
  const seen = new Set();
  const order = [];
  const score = g.res.score.slice();
  const analysis = {};
  for (const item of parsed.ranking) {
    const k = Number(item.teamIndex);
    if (!validIdx.has(k) || seen.has(k)) continue;
    seen.add(k);
    order.push(k);
    if (Number.isFinite(Number(item.score))) score[k] = Math.round(Number(item.score) * 10) / 10;
    analysis[k] = {
      strengths: String(item.strengths || "").slice(0, 220),
      weaknesses: String(item.weaknesses || "").slice(0, 220),
    };
  }
  for (const k of g.res.order) if (!seen.has(k)) order.push(k);
  return {
    order,
    score,
    reason: String(parsed.winnerReason || "").slice(0, 360),
    analysis,
  };
}

async function simulateFinalWithGemini(env, g) {
  const k1 = g.res.order[0], k2 = g.res.order[1];
  const t1 = g.teams[k1], t2 = g.teams[k2];
  if (!t1 || !t2) return null;
  const fmtXI = (t) => (t.xi || []).map((pi, i) => `${i + 1}. ${P[pi].n} (${P[pi].r}${t.cap === pi ? ", C" : ""}${t.wk === pi ? ", WK" : ""})`).join(", ");
  if (env.GEMINI_API_KEY) {
    try {
      const prompt = [
        "Simulate an exciting 20-over IPL Final between these two Playing XIs based on current player form and matchups.",
        `Team A: ${t1.n} -> ${fmtXI(t1)}`,
        `Team B: ${t2.n} -> ${fmtXI(t2)}`,
        'Respond ONLY with JSON: {"winner":"...","margin":"e.g. won by 14 runs or 4 wickets","score1":"e.g. 198/5 (20)","score2":"e.g. 184/8 (20)","potm":"Player Name (brief stats)","summary":"2-sentence match turning point."}',
      ].join("\n");
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          signal: AbortSignal.timeout(12000),
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: "application/json", temperature: 0.7 },
          }),
        }
      );
      if (res.ok) {
        const data = await res.json();
        const txt = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (txt) {
          const p = JSON.parse(txt);
          if (p && p.winner && p.summary) {
            return {
              winner: String(p.winner).slice(0, 60),
              margin: String(p.margin || "").slice(0, 80),
              score1: String(p.score1 || "").slice(0, 40),
              score2: String(p.score2 || "").slice(0, 40),
              potm: String(p.potm || "").slice(0, 80),
              summary: String(p.summary).slice(0, 320),
            };
          }
        }
      }
    } catch (e) {}
  }
  const star = t1.xi?.[0] != null ? P[t1.xi[0]].n : t1.n;
  return {
    winner: t1.n,
    margin: "won by 12 runs",
    score1: `${t1.n} 192/5 (20)`,
    score2: `${t2.n} 180/7 (20)`,
    potm: `${star} (64 off 36)`,
    summary: `${t1.n} defended 192 in a tense final over, sealing the title with disciplined death bowling.`,
  };
}

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    this.ctx.blockConcurrencyWhile(async () => {
      this.g = (await this.ctx.storage.get("g")) || null;
      this.key = (await this.ctx.storage.get("key")) || null;
      this.meta = (await this.ctx.storage.get("meta")) || null;
    });
    this.closing = null;
    this.lastSaved = null;
    this.lastTouch = 0;
    this.lastAlarm = 0;
    this.lastHubCount = -1;
    this.lastHubPhase = null;
    this.aiRunning = false;
    this.simRunning = false;
  }

  engine() {
    return new Engine(this.g, {
      now: () => Date.now(),
      online: (pid) => this.sockets(pid).length > 0,
      tell: (pid, text) =>
        this.sockets(pid).forEach((w) => {
          try {
            w.send(JSON.stringify({ t: "msg", text }));
          } catch (e) {}
        }),
    });
  }

  sockets(pid) {
    return this.ctx.getWebSockets("p").filter((w) => w !== this.closing && (w.deserializeAttachment() || {}).pid === pid);
  }

  playerCount() {
    const pids = new Set();
    for (const w of this.ctx.getWebSockets("p")) {
      if (w === this.closing) continue;
      const a = w.deserializeAttachment() || {};
      if (a.pid) pids.add(a.pid);
    }
    return pids.size;
  }

  syncHub(extra = {}) {
    if (!this.meta?.room || !this.g) return;
    const count = this.playerCount();
    const totalTeams = this.g.teams.filter((t) => !t.gone).length;
    const targetTeams = this.g.cfg?.teams || 10;
    const phase = this.g.phase;
    const started = phase !== "lobby" && this.lastHubPhase === "lobby" ? 1 : 0;
    const changed =
      count !== this.lastHubCount ||
      totalTeams !== this.lastHubTeams ||
      targetTeams !== this.lastHubTarget ||
      phase !== this.lastHubPhase ||
      extra.addPlayMs > 0 ||
      started > 0;
    if (!changed) return;
    this.lastHubCount = count;
    this.lastHubTeams = totalTeams;
    this.lastHubTarget = targetTeams;
    this.lastHubPhase = phase;
    this.ctx.waitUntil(
      hubStub(this.env)
        .fetch("https://hub/room-sync", {
          method: "POST",
          body: JSON.stringify({
            room: this.meta.room,
            pub: !!this.meta.pub,
            count,
            totalTeams,
            targetTeams,
            phase,
            started,
            addPlayMs: extra.addPlayMs || 0,
          }),
        })
        .catch(() => {})
    );
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/init") {
      if (this.key) return new Response("taken", { status: 409 });
      this.key = url.searchParams.get("key");
      this.meta = {
        room: url.searchParams.get("room") || "",
        pub: url.searchParams.get("pub") === "1",
      };
      const reqTeams = [2, 3, 4, 5, 6, 7, 8, 9, 10].includes(+url.searchParams.get("teams")) ? +url.searchParams.get("teams") : 10;
      this.g = newGame();
      this.g.cfg.teams = reqTeams;
      this.g.pub = this.meta.pub;
      const now = Date.now();
      this.lastTouch = now;
      this.lastSaved = JSON.stringify(this.g);
      await this.ctx.storage.put({ key: this.key, meta: this.meta, g: this.g, touched: now });
      await this.ctx.storage.setAlarm(now + ROOM_TTL_MS);
      return new Response("ok");
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    if (!this.g) {
      this.ctx.acceptWebSocket(server, ["gone"]);
      server.close(4004, "room not found");
      return new Response(null, { status: 101, webSocket: client });
    }
    const tv = url.searchParams.get("tv") === "1";
    const pid = (url.searchParams.get("pid") || "").replace(/[^a-zA-Z0-9-]/g, "").slice(0, 64);
    if (!tv && pid.length < 6) {
      this.ctx.acceptWebSocket(server, ["gone"]);
      server.close(4000, "bad id");
      return new Response(null, { status: 101, webSocket: client });
    }
    this.ctx.acceptWebSocket(server, [tv ? "tv" : "p"]);
    server.serializeAttachment({ pid: tv ? null : pid, tv, joinedAt: Date.now() });
    if (!tv) {
      const e = this.engine();
      e.ensure(pid);
      if (url.searchParams.get("key") && url.searchParams.get("key") === this.key) this.g.admin = pid;
      e.online(pid);
    }
    await this.commit(this.engine(), true, true);
    this.syncHub();
    return new Response(null, { status: 101, webSocket: client });
  }

  async commit(e = this.engine(), touch = true, force = false) {
    e.tick();
    const now = Date.now();
    const serialized = JSON.stringify(this.g);
    const changed = force || serialized !== this.lastSaved;

    if (changed) {
      this.lastSaved = serialized;
      const shouldTouch = touch && now - this.lastTouch > TOUCH_THROTTLE_MS;
      if (shouldTouch) {
        this.lastTouch = now;
        await this.ctx.storage.put({ g: this.g, touched: now });
      } else {
        await this.ctx.storage.put({ g: this.g });
      }

      const view = e.view();
      const body = JSON.stringify(view);
      for (const w of this.ctx.getWebSockets()) {
        if (w === this.closing) continue;
        const a = w.deserializeAttachment() || {};
        if (!a.tv && !a.pid) continue;
        const p = a.pid && this.g.players[a.pid];
        const me = p ? { uid: p.uid, team: e.teamOf(a.pid), admin: this.g.admin === a.pid } : null;
        try {
          w.send(`{"t":"state","me":${JSON.stringify(me)},"s":${body}}`);
        } catch (x) {}
      }
    }

    const wake = e.nextWake();
    const nextAlarm = wake != null ? Math.max(wake, now + 50) : now + ROOM_TTL_MS;
    if (changed || Math.abs(nextAlarm - this.lastAlarm) > 1000) {
      this.lastAlarm = nextAlarm;
      await this.ctx.storage.setAlarm(nextAlarm);
    }
    if (this.g.phase === "done" && this.g.res?.aiPending && !this.aiRunning) {
      this.aiRunning = true;
      this.ctx.waitUntil(this.runGeminiAnalysis());
    }
    if (this.g.phase === "done" && this.g.res?.simPending && !this.simRunning) {
      this.simRunning = true;
      this.ctx.waitUntil(this.runGeminiSim());
    }
  }

  async runGeminiSim() {
    try {
      const sim = await simulateFinalWithGemini(this.env, this.g).catch(() => null);
      if (!this.g || this.g.phase !== "done" || !this.g.res) return;
      this.g.res = { ...this.g.res, sim, simPending: false };
      await this.commit(this.engine(), true, true);
    } finally {
      this.simRunning = false;
    }
  }

  async runGeminiAnalysis() {
    try {
      const ai = await analyzeWithGemini(this.env, this.g).catch(() => null);
      if (!this.g || this.g.phase !== "done" || !this.g.res) return;
      if (ai) {
        this.g.res = { ...this.g.res, ...ai, ai: true, aiPending: false };
      } else {
        this.g.res = { ...this.g.res, aiPending: false };
      }
      await this.commit(this.engine(), true, true);
    } finally {
      this.aiRunning = false;
    }
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== "string" || !this.g) return;
    const a = ws.deserializeAttachment() || {};
    if (a.tv || !a.pid) return;
    let m;
    try {
      m = JSON.parse(message);
    } catch (x) {
      return;
    }
    if (!m || typeof m !== "object") return;
    const e = this.engine();
    e.handle(a.pid, m);
    await this.commit(e, true, false);
    this.syncHub();
  }

  async webSocketClose(ws, code) {
    try {
      ws.close(code >= 3000 && code < 5000 ? code : 1000, "");
    } catch (x) {}
    await this.dropped(ws);
  }

  async webSocketError(ws) {
    await this.dropped(ws);
  }

  async dropped(ws) {
    if (!this.g) return;
    const a = ws.deserializeAttachment() || {};
    const playMs = !a.tv && a.joinedAt ? Math.min(Math.max(0, Date.now() - a.joinedAt), 12 * 60 * 60 * 1000) : 0;
    this.closing = ws;
    try {
      const e = this.engine();
      if (a.pid && !e.io.online(a.pid)) e.offline(a.pid);
      await this.commit(e, true, false);
      this.syncHub({ addPlayMs: playMs });
    } finally {
      this.closing = null;
    }
  }

  async alarm() {
    if (!this.g) return;
    const touched = (await this.ctx.storage.get("touched")) || 0;
    if (Date.now() - touched > ROOM_TTL_MS && !this.ctx.getWebSockets().length) {
      await this.ctx.storage.deleteAll();
      this.g = null;
      this.key = null;
      return;
    }
    await this.commit(this.engine(), false, false);
    this.syncHub();
  }
}

export class Hub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.rooms = new Map();
    this.dirty = false;
    this.ctx.blockConcurrencyWhile(async () => {
      this.stats = (await this.ctx.storage.get("stats")) || {
        visitors: 0,
        views: 0,
        gamesCreated: 0,
        gamesStarted: 0,
        totalPlayMs: 0,
        daily: {},
      };
      this.seen = new Set((await this.ctx.storage.get("seen")) || []);
    });
  }

  todayKey() {
    return new Date().toISOString().slice(0, 10);
  }

  dayBucket() {
    const k = this.todayKey();
    if (!this.stats.daily[k]) {
      this.stats.daily[k] = { visitors: 0, views: 0, games: 0, playMs: 0 };
      const keys = Object.keys(this.stats.daily).sort();
      while (keys.length > 30) delete this.stats.daily[keys.shift()];
    }
    return this.stats.daily[k];
  }

  pruneRooms() {
    const cutoff = Date.now() - STALE_ROOM_MS;
    for (const [code, info] of this.rooms) {
      if (info.updatedAt < cutoff || info.count <= 0) {
        if (info.updatedAt < cutoff || (info.count <= 0 && Date.now() - info.updatedAt > 60000)) {
          this.rooms.delete(code);
        }
      }
    }
  }

  scheduleFlush() {
    if (this.dirty) return;
    this.dirty = true;
    this.ctx.waitUntil(
      this.ctx.storage.setAlarm(Date.now() + 5000).catch(() => {})
    );
  }

  async alarm() {
    if (!this.dirty) return;
    this.dirty = false;
    const seenArr = Array.from(this.seen).slice(-4000);
    this.seen = new Set(seenArr);
    await this.ctx.storage.put({ stats: this.stats, seen: seenArr });
  }

  async fetch(request) {
    const url = new URL(request.url);
    this.pruneRooms();

    if (url.pathname === "/stats") {
      let livePlayers = 0;
      let activeRooms = 0;
      let publicOpen = 0;
      for (const info of this.rooms.values()) {
        if (info.count > 0) {
          livePlayers += info.count;
          activeRooms++;
          if (info.pub && info.phase === "lobby" && (info.totalTeams ?? info.count) < (info.targetTeams ?? 10)) publicOpen++;
        }
      }
      return Response.json(
        { livePlayers, activeRooms, publicOpen },
        { headers: { "cache-control": "no-store" } }
      );
    }

    if (url.pathname === "/match" && request.method === "POST") {
      const want = +(url.searchParams.get("teams") || 0);
      let best = null;
      for (const [code, info] of this.rooms) {
        if (info.pub && info.phase === "lobby" && info.count > 0 && (info.totalTeams ?? info.count) < (info.targetTeams ?? 10)) {
          if (want && (info.targetTeams ?? 10) !== want) continue;
          if (!best || info.count > best.count) best = { room: code, count: info.count };
        }
      }
      return Response.json(best || {});
    }

    if (url.pathname === "/visit" && request.method === "POST") {
      let body = {};
      try {
        body = await request.json();
      } catch (e) {}
      const vid = String(body.vid || "").slice(0, 64);
      const day = this.dayBucket();
      this.stats.views++;
      day.views++;
      if (vid && !this.seen.has(vid)) {
        this.seen.add(vid);
        this.stats.visitors++;
        day.visitors++;
      }
      this.scheduleFlush();
      return new Response(null, { status: 204 });
    }

    if (url.pathname === "/event" && request.method === "POST") {
      let ev = {};
      try {
        ev = await request.json();
      } catch (e) {}
      if (ev.type === "created" && ev.room) {
        this.stats.gamesCreated++;
        this.dayBucket().games++;
        this.rooms.set(ev.room, {
          count: 0,
          totalTeams: 0,
          targetTeams: ev.targetTeams || 10,
          phase: "lobby",
          pub: !!ev.pub,
          updatedAt: Date.now(),
        });
        this.scheduleFlush();
      }
      return new Response(null, { status: 204 });
    }

    if (url.pathname === "/room-sync" && request.method === "POST") {
      let s = {};
      try {
        s = await request.json();
      } catch (e) {}
      if (s.room) {
        if (s.count <= 0 && s.phase === "done") {
          this.rooms.delete(s.room);
        } else {
          this.rooms.set(s.room, {
            count: s.count || 0,
            totalTeams: s.totalTeams ?? s.count ?? 0,
            targetTeams: s.targetTeams ?? 10,
            phase: s.phase || "lobby",
            pub: !!s.pub,
            updatedAt: Date.now(),
          });
        }
      }
      if (s.started) {
        this.stats.gamesStarted += s.started;
        this.scheduleFlush();
      }
      if (s.addPlayMs > 0) {
        this.stats.totalPlayMs += s.addPlayMs;
        this.dayBucket().playMs += s.addPlayMs;
        this.scheduleFlush();
      }
      return new Response(null, { status: 204 });
    }

    if (url.pathname === "/admin") {
      let livePlayers = 0;
      const rooms = [];
      for (const [code, info] of this.rooms) {
        if (info.count > 0) {
          livePlayers += info.count;
          rooms.push({ room: code, count: info.count, phase: info.phase, pub: info.pub });
        }
      }
      rooms.sort((a, b) => b.count - a.count);
      return Response.json(
        {
          livePlayers,
          activeRooms: rooms.length,
          rooms,
          stats: this.stats,
          today: this.todayKey(),
        },
        { headers: { "cache-control": "no-store" } }
      );
    }

    return new Response("Not found", { status: 404 });
  }
}
