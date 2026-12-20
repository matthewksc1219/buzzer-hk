// Local-network buzzer server: zero dependencies, Node.js 18+.
// Run on the host computer; everyone on the same Wi-Fi opens the
// printed address in a browser. No internet needed.
import http from "node:http";
import { readFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  createRoom, publicState, joinRoom, applyAction, applyTimeout, setPresence,
  randomCode, ROOM_TTL_MS,
} from "../src/room-logic.js";

const PORT = Number(process.env.PORT || 8787);
const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const rooms = new Map(); // code -> {room, clients:Set<{res, creds}>}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store" });
  res.end(body);
}
async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 64 * 1024) throw new Error("請求太大");
    chunks.push(c);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
function broadcast(entry) {
  const data = `data: ${JSON.stringify(publicState(entry.room))}\n\n`;
  for (const client of entry.clients) {
    try { client.res.write(data); } catch { /* closed */ }
  }
}
function newRoom() {
  let code = randomCode();
  while (rooms.has(code)) code = randomCode();
  const room = createRoom(code);
  const entry = { room, clients: new Set() };
  rooms.set(code, entry);
  return entry;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    const parts = url.pathname.split("/").filter(Boolean);

    if (req.method === "POST" && url.pathname === "/api/rooms") {
      await readJson(req).catch(() => ({}));
      const entry = newRoom();
      return sendJson(res, 200, { code: entry.room.code,
        hostToken: entry.room.hostToken, state: publicState(entry.room) });
    }

    if (parts[0] === "api" && parts[1] === "rooms" && parts[2]) {
      const entry = rooms.get(parts[2].toUpperCase());
      if (!entry) return sendJson(res, 404, { error: "搵唔到呢間房，請檢查房號" });
      const room = entry.room;

      if (req.method === "GET" && parts[3] === "ping") {
        return sendJson(res, 200, { serverNow: Date.now() });
      }
      if (req.method === "GET" && parts[3] === "events") {
        const creds = Object.fromEntries(url.searchParams);
        res.writeHead(200, { "content-type": "text/event-stream",
          "cache-control": "no-store", connection: "keep-alive",
          "x-accel-buffering": "no" });
        const client = { res, creds };
        entry.clients.add(client);
        if (setPresence(room, creds, true)) broadcast(entry);
        res.write(`data: ${JSON.stringify(publicState(room))}\n\n`);
        const ping = setInterval(() => { try { res.write(": ping\n\n"); } catch {} }, 20000);
        req.on("close", () => {
          clearInterval(ping);
          entry.clients.delete(client);
          const stillConnected = [...entry.clients].some(
            (c) => c.creds.playerId && c.creds.playerId === creds.playerId);
          if (!stillConnected && setPresence(room, creds, false)) broadcast(entry);
        });
        return;
      }
      if (req.method === "POST" && parts[3] === "join") {
        const body = await readJson(req);
        const result = joinRoom(room, body);
        if (!result.ok) return sendJson(res, result.status || 400, { error: result.error });
        broadcast(entry);
        return sendJson(res, 200, { playerId: result.playerId,
          playerToken: result.playerToken, name: result.name,
          state: publicState(room) });
      }
      if (req.method === "POST" && parts[3] === "action") {
        const body = await readJson(req);
        const result = applyAction(room, body);
        if (result.changed) broadcast(entry);
        if (!result.ok) return sendJson(res, result.status || 400,
          { error: result.error, state: publicState(room) });
        return sendJson(res, 200, { ok: true, rank: result.rank,
          winner: result.winner, correct: result.correct, done: result.done, state: publicState(room) });
      }
      return sendJson(res, 404, { error: "唔識呢個請求" });
    }

    // Static files (index.html, qrcode.js)
    const name = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    if (!/^[a-zA-Z0-9._-]+$/.test(name)) return sendJson(res, 404, { error: "not found" });
    const file = await readFile(path.join(publicDir, name)).catch(() => null);
    if (!file) return sendJson(res, 404, { error: "not found" });
    const types = { ".js":"text/javascript; charset=utf-8",
      ".json":"application/manifest+json", ".svg":"image/svg+xml" };
    const ext = name.slice(name.lastIndexOf("."));
    res.writeHead(200, { "content-type": types[ext] || "text/html; charset=utf-8",
      "cache-control": "no-store" });
    return res.end(file);
  } catch (e) {
    return sendJson(res, 500, { error: "伺服器錯誤：" + e.message });
  }
});

// Answer-countdown timeouts.
setInterval(() => {
  for (const entry of rooms.values())
    if (applyTimeout(entry.room).changed) broadcast(entry);
}, 400).unref();

// Clean up stale rooms hourly.
setInterval(() => {
  const cutoff = Date.now() - ROOM_TTL_MS;
  for (const [code, entry] of rooms)
    if (entry.room.updatedAt < cutoff && entry.clients.size === 0) rooms.delete(code);
}, 60 * 60 * 1000).unref();

server.listen(PORT, "0.0.0.0", () => {
  const addrs = [];
  for (const list of Object.values(networkInterfaces()))
    for (const a of list || [])
      if (a.family === "IPv4" && !a.internal) addrs.push(a.address);
  console.log("\n🔔 搶答器（本地網絡版）已啟動\n");
  console.log(`主持人喺呢部電腦開： http://localhost:${PORT}`);
  for (const ip of addrs)
    console.log(`同一 Wi-Fi 其他裝置開： http://${ip}:${PORT}`);
  console.log("\n主持人開房後，參賽者掃畫面 QR code 加入。按 Ctrl+C 停止。\n");
});
