// IPL-Mega Auction on Cloudflare Workers.
// The TV screen (index.html) runs the game; phones (phone.html at /j/ROOM) send bids.
// Each game is a "room": one Durable Object that relays state from the TV to the phones
// and actions from the phones to the TV over WebSockets.
import { DurableObject } from "cloudflare:workers";

const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ";
const ROOM_TTL_MS = 3 * 24 * 60 * 60 * 1000; // rooms clean themselves up after 3 days

function newCode() {
  const b = crypto.getRandomValues(new Uint8Array(4));
  return Array.from(b, (x) => CODE_CHARS[x % CODE_CHARS.length]).join("");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/api/mode") return Response.json({ mode: "cloud" });

    if (path === "/api/new" && request.method === "POST") {
      for (let i = 0; i < 8; i++) {
        const room = newCode();
        const key = crypto.randomUUID().replace(/-/g, "");
        const stub = env.ROOMS.get(env.ROOMS.idFromName(room));
        const r = await stub.fetch(`https://room/init?key=${key}`);
        if (r.ok) return Response.json({ room, key });
      }
      return new Response("Could not create a room, try again", { status: 503 });
    }

    const ws = path.match(/^\/ws\/([A-Z]{4})$/);
    if (ws) {
      if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected WebSocket", { status: 426 });
      return env.ROOMS.get(env.ROOMS.idFromName(ws[1])).fetch(request);
    }

    if (/^\/j\/[A-Z]{4}\/?$/.test(path)) {
      let a = await env.ASSETS.fetch(new Request(new URL("/phone", url)));
      if (!a.ok) a = await env.ASSETS.fetch(new Request(new URL("/phone.html", url)));
      return new Response(a.body, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    }

    return env.ASSETS.fetch(request);
  },
};

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Keep-alive pings are answered without waking the object.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/init") {
      if (await this.ctx.storage.get("key")) return new Response("taken", { status: 409 });
      await this.ctx.storage.put("key", url.searchParams.get("key"));
      await this.ctx.storage.setAlarm(Date.now() + ROOM_TTL_MS);
      return new Response("ok");
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const key = await this.ctx.storage.get("key");
    const role = url.searchParams.get("role");

    if (!key) {
      this.ctx.acceptWebSocket(server, ["gone"]);
      server.close(4004, "room not found");
      return new Response(null, { status: 101, webSocket: client });
    }

    if (role === "host") {
      if (url.searchParams.get("key") !== key) {
        this.ctx.acceptWebSocket(server, ["gone"]);
        server.close(4001, "bad key");
        return new Response(null, { status: 101, webSocket: client });
      }
      this.ctx.acceptWebSocket(server, ["host"]);
      server.serializeAttachment({ role: "host" });
      server.send(this.peersMsg());
      await this.ctx.storage.setAlarm(Date.now() + ROOM_TTL_MS);
    } else {
      const dev = (url.searchParams.get("dev") || "").slice(0, 64);
      this.ctx.acceptWebSocket(server, ["phone"]);
      server.serializeAttachment({ role: "phone", dev, team: null });
      const state = await this.ctx.storage.get("state");
      if (state) server.send(`{"t":"state","v":${(await this.ctx.storage.get("v")) || 0},"s":${state}}`);
      this.toHosts(this.peersMsg());
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  peersMsg(exclude) {
    const list = this.ctx.getWebSockets("phone")
      .filter((w) => w !== exclude)
      .map((w) => {
        const a = w.deserializeAttachment() || {};
        return { dev: a.dev, team: a.team ?? null };
      });
    return JSON.stringify({ t: "peers", list });
  }

  toHosts(msg) {
    for (const h of this.ctx.getWebSockets("host")) {
      try { h.send(msg); } catch (e) {}
    }
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== "string") return;
    let m;
    try { m = JSON.parse(message); } catch (e) { return; }
    const a = ws.deserializeAttachment() || {};

    if (a.role === "host" && m.t === "state" && m.s) {
      const s = JSON.stringify(m.s);
      const v = ((await this.ctx.storage.get("v")) || 0) + 1;
      if (s.length < 120000) await this.ctx.storage.put({ state: s, v });
      else await this.ctx.storage.put({ v });
      const out = `{"t":"state","v":${v},"s":${s}}`;
      for (const p of this.ctx.getWebSockets("phone")) {
        try { p.send(out); } catch (e) {}
      }
      return;
    }

    if (a.role === "phone" && m.t === "hello") {
      a.team = Number.isInteger(m.team) ? m.team : null;
      ws.serializeAttachment(a);
      this.toHosts(this.peersMsg());
      return;
    }

    if (a.role === "phone" && m.t === "act" && m.d && typeof m.d === "object") {
      if (!this.ctx.getWebSockets("host").length) { ws.send('{"t":"nohost"}'); return; }
      this.toHosts(JSON.stringify({ t: "act", dev: a.dev, d: m.d }));
    }
  }

  async webSocketClose(ws, code) {
    try { ws.close(code >= 3000 && code < 5000 ? code : 1000, ""); } catch (e) {}
    const a = ws.deserializeAttachment() || {};
    if (a.role === "phone") this.toHosts(this.peersMsg(ws));
  }

  async webSocketError(ws) {
    const a = ws.deserializeAttachment() || {};
    if (a.role === "phone") this.toHosts(this.peersMsg(ws));
  }

  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}
