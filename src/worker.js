// IPL Mega Auction on Cloudflare Workers.
// Every phone is equal: the auction itself lives in a "room" (one Durable Object),
// so it keeps running whoever drops out.
import { DurableObject } from "cloudflare:workers";
import { Engine, newGame } from "./engine.js";

const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ";
const ROOM_TTL_MS = 3 * 24 * 60 * 60 * 1000;
const newCode = () => Array.from(crypto.getRandomValues(new Uint8Array(4)), (x) => CODE_CHARS[x % CODE_CHARS.length]).join("");
const page = async (env, url, name) => {
  let a = await env.ASSETS.fetch(new Request(new URL("/" + name, url)));
  if (!a.ok) a = await env.ASSETS.fetch(new Request(new URL("/" + name + ".html", url)));
  return new Response(a.body, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/api/new" && request.method === "POST") {
      for (let i = 0; i < 8; i++) {
        const room = newCode();
        const key = crypto.randomUUID().replace(/-/g, "");
        const r = await env.ROOMS.get(env.ROOMS.idFromName(room)).fetch(`https://room/init?key=${key}`);
        if (r.ok) return Response.json({ room, key });
      }
      return new Response("Could not create a room, try again", { status: 503 });
    }

    const ws = path.match(/^\/ws\/([A-Z]{4})$/);
    if (ws) {
      if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected WebSocket", { status: 426 });
      return env.ROOMS.get(env.ROOMS.idFromName(ws[1])).fetch(request);
    }

    let m;
    if ((m = path.match(/^\/[rj]\/([A-Za-z]{4})\/?$/))) {
      if (m[1] !== m[1].toUpperCase() || path.startsWith("/j/")) return Response.redirect(new URL("/r/" + m[1].toUpperCase(), url), 302);
      return page(env, url, "play");
    }
    if ((m = path.match(/^\/tv\/([A-Za-z]{4})\/?$/))) return page(env, url, "tv");

    return env.ASSETS.fetch(request);
  },
};

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    this.ctx.blockConcurrencyWhile(async () => {
      this.g = (await this.ctx.storage.get("g")) || null;
      this.key = (await this.ctx.storage.get("key")) || null;
    });
    this.closing = null;
  }

  engine() {
    return new Engine(this.g, {
      now: () => Date.now(),
      online: (pid) => this.sockets(pid).length > 0,
      tell: (pid, text) => this.sockets(pid).forEach((w) => { try { w.send(JSON.stringify({ t: "msg", text })); } catch (e) {} }),
    });
  }
  sockets(pid) {
    return this.ctx.getWebSockets("p").filter((w) => w !== this.closing && (w.deserializeAttachment() || {}).pid === pid);
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/init") {
      if (this.key) return new Response("taken", { status: 409 });
      this.key = url.searchParams.get("key");
      this.g = newGame();
      await this.ctx.storage.put({ key: this.key, g: this.g, touched: Date.now() });
      await this.ctx.storage.setAlarm(Date.now() + ROOM_TTL_MS);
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
    server.serializeAttachment({ pid: tv ? null : pid, tv });
    if (!tv) {
      const e = this.engine();
      e.ensure(pid);
      if (url.searchParams.get("key") && url.searchParams.get("key") === this.key) this.g.admin = pid;
      e.online(pid);
    }
    await this.commit();
    return new Response(null, { status: 101, webSocket: client });
  }

  async commit(e = this.engine(), touch = true) {
    e.tick();
    const now = Date.now();
    await this.ctx.storage.put(touch ? { g: this.g, touched: now } : { g: this.g });
    const view = e.view();
    const body = JSON.stringify(view);
    for (const w of this.ctx.getWebSockets()) {
      if (w === this.closing) continue;
      const a = w.deserializeAttachment() || {};
      if (!a.tv && !a.pid) continue;
      const p = a.pid && this.g.players[a.pid];
      const me = p ? { uid: p.uid, team: e.teamOf(a.pid), admin: this.g.admin === a.pid } : null;
      try { w.send(`{"t":"state","me":${JSON.stringify(me)},"s":${body}}`); } catch (x) {}
    }
    const wake = e.nextWake();
    await this.ctx.storage.setAlarm(wake != null ? Math.max(wake, now + 50) : now + ROOM_TTL_MS);
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== "string" || !this.g) return;
    const a = ws.deserializeAttachment() || {};
    if (a.tv || !a.pid) return;
    let m;
    try { m = JSON.parse(message); } catch (x) { return; }
    if (!m || typeof m !== "object") return;
    const e = this.engine();
    e.handle(a.pid, m);
    await this.commit(e);
  }

  async webSocketClose(ws, code) {
    try { ws.close(code >= 3000 && code < 5000 ? code : 1000, ""); } catch (x) {}
    await this.dropped(ws);
  }
  async webSocketError(ws) { await this.dropped(ws); }
  async dropped(ws) {
    if (!this.g) return;
    const a = ws.deserializeAttachment() || {};
    this.closing = ws;
    try {
      const e = this.engine();
      if (a.pid && !e.io.online(a.pid)) e.offline(a.pid);
      await this.commit(e);
    } finally { this.closing = null; }
  }

  async alarm() {
    if (!this.g) return;
    const touched = (await this.ctx.storage.get("touched")) || 0;
    if (Date.now() - touched > ROOM_TTL_MS && !this.ctx.getWebSockets().length) {
      await this.ctx.storage.deleteAll();
      this.g = null; this.key = null;
      return;
    }
    await this.commit(this.engine(), false);
  }
}
