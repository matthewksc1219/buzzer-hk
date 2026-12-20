// Cloud buzzer: Cloudflare Worker + one Durable Object per room.
// The Durable Object is the referee — buzz order is arrival order.
import {
  createRoom, publicState, joinRoom, applyAction, applyTimeout, setPresence, randomCode,
} from "./room-logic.js";

function json(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store" },
  });
}

export class BuzzerRoom {
  constructor(ctx) {
    this.ctx = ctx;
    this.room = null;
    this.clients = new Set(); // {controller, creds}
  }
  async load() {
    if (!this.room) this.room = (await this.ctx.storage.get("room")) || null;
    return this.room;
  }
  async save() {
    await this.ctx.storage.put("room", this.room);
    if (this.room?.answerDeadline)
      await this.ctx.storage.setAlarm?.(this.room.answerDeadline + 50);
  }
  async alarm() {
    const room = await this.load();
    if (room && applyTimeout(room).changed) { await this.save(); this.broadcast(); }
  }
  broadcast() {
    const data = `data: ${JSON.stringify(publicState(this.room))}\n\n`;
    const enc = new TextEncoder();
    for (const client of this.clients) {
      try { client.controller.enqueue(enc.encode(data)); }
      catch { this.clients.delete(client); }
    }
  }
  async fetch(request) {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    const code = parts[2]?.toUpperCase();
    let room = await this.load();
    if (parts[3] === "create") {
      if (room) return json(409, { error: "房號撞咗" });
      this.room = room = createRoom(code);
      await this.save();
      return json(200, { code: room.code, hostToken: room.hostToken,
        state: publicState(room) });
    }
    if (!room) return json(404, { error: "搵唔到呢間房，請檢查房號" });

    if (request.method === "GET" && parts[3] === "ping") {
      return json(200, { serverNow: Date.now() });
    }
    if (request.method === "GET" && parts[3] === "events") {
      const creds = Object.fromEntries(url.searchParams);
      let client;
      const stream = new ReadableStream({
        start: async (controller) => {
          client = { controller, creds };
          this.clients.add(client);
          if (setPresence(room, creds, true)) { await this.save(); this.broadcast(); }
          const enc = new TextEncoder();
          controller.enqueue(enc.encode(
            `data: ${JSON.stringify(publicState(room))}\n\n`));
          client.ping = setInterval(() => {
            try { controller.enqueue(enc.encode(": ping\n\n")); }
            catch { clearInterval(client.ping); }
          }, 20000);
        },
        cancel: async () => {
          clearInterval(client?.ping);
          this.clients.delete(client);
          const still = [...this.clients].some(
            (c) => c.creds.playerId && c.creds.playerId === creds.playerId);
          if (!still && setPresence(room, creds, false)) {
            await this.save(); this.broadcast();
          }
        },
      });
      return new Response(stream, { headers: {
        "content-type": "text/event-stream", "cache-control": "no-store",
        "x-accel-buffering": "no" } });
    }

    if (request.method !== "POST") return json(405, { error: "method not allowed" });
    const body = await request.json().catch(() => ({}));

    if (parts[3] === "join") {
      const result = joinRoom(room, body);
      if (!result.ok) return json(result.status || 400, { error: result.error });
      await this.save(); this.broadcast();
      return json(200, { playerId: result.playerId,
        playerToken: result.playerToken, name: result.name,
        state: publicState(room) });
    }
    if (parts[3] === "action") {
      const result = applyAction(room, body);
      if (result.changed) { await this.save(); this.broadcast(); }
      if (!result.ok) return json(result.status || 400,
        { error: result.error, state: publicState(room) });
      return json(200, { ok: true, rank: result.rank,
        winner: result.winner, correct: result.correct, done: result.done, state: publicState(room) });
    }
    return json(404, { error: "唔識呢個請求" });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/rooms" && request.method === "POST") {
      // Generate a code and initialise its Durable Object.
      for (let attempt = 0; attempt < 5; attempt++) {
        const code = randomCode();
        const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
        const res = await stub.fetch(new Request(
          new URL(`/api/rooms/${code}/create`, url), { method: "POST" }));
        if (res.ok) return res;
      }
      return json(500, { error: "開房失敗，請再試" });
    }
    const match = url.pathname.match(/^\/api\/rooms\/([A-Za-z0-9]{6})\//);
    if (match) {
      const stub = env.ROOMS.get(env.ROOMS.idFromName(match[1].toUpperCase()));
      return stub.fetch(request);
    }
    if (url.pathname.startsWith("/api/")) return json(404, { error: "唔識呢個請求" });
    return env.ASSETS.fetch(request);
  },
};
