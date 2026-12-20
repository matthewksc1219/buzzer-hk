// Shared buzzer room logic for the cloud (Cloudflare Durable Object)
// and local-network (Node) versions. The server is the referee: buzz
// order is the order the server receives buzzes, never client clocks.

export const MAX_PLAYERS = 64;
export const ROOM_TTL_MS = 12 * 60 * 60 * 1000;

const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export function randomCode(len = 6) {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => CODE_CHARS[b % CODE_CHARS.length]).join("");
}

export function randomToken() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function cleanName(name) {
  return String(name ?? "").replace(/\s+/g, " ").trim().slice(0, 24);
}

export function createRoom(code, now = Date.now()) {
  return {
    code,
    hostToken: randomToken(),
    createdAt: now,
    updatedAt: now,
    round: 1,
    phase: "idle", // idle | armed | locked
    armedAt: null,
    winnerId: null,
    buzzes: [], // {playerId, name, at, offsetMs}
    excluded: [], // playerIds barred for the rest of this round (wrong answer)
    earlyUntil: {}, // playerId -> timestamp
    settings: { points: 10, earlyLockSec: 3 },
    players: {}, // id -> {id, name, token, score, online, joinedAt}
    history: [], // {round, winnerName, result, at}
  };
}

export function publicState(room, now = Date.now()) {
  return {
    code: room.code,
    round: room.round,
    phase: room.phase,
    armedAt: room.armedAt,
    winnerId: room.winnerId,
    buzzes: room.buzzes.map((b, i) => ({
      playerId: b.playerId,
      name: b.name,
      rank: i + 1,
      offsetMs: b.offsetMs,
      diffMs: i === 0 ? 0 : b.offsetMs - room.buzzes[0].offsetMs,
    })),
    excluded: room.excluded,
    earlyUntil: room.earlyUntil,
    settings: room.settings,
    players: Object.values(room.players)
      .map((p) => ({ id: p.id, name: p.name, score: p.score, online: !!p.online }))
      .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)),
    history: room.history.slice(-20),
    serverNow: now,
  };
}

function fail(error, status = 400) {
  return { ok: false, error, status, changed: false };
}
function done(extra = {}) {
  return { ok: true, changed: true, ...extra };
}

export function joinRoom(room, body, now = Date.now()) {
  // Rejoin with existing credentials (page refresh / reconnect).
  if (body.playerId && body.playerToken) {
    const p = room.players[body.playerId];
    if (p && p.token === body.playerToken) {
      p.online = true;
      room.updatedAt = now;
      return done({ playerId: p.id, playerToken: p.token, name: p.name });
    }
  }
  const name = cleanName(body.name);
  if (!name) return fail("請輸入組名");
  if (Object.keys(room.players).length >= MAX_PLAYERS) return fail("房間已滿", 409);
  const dup = Object.values(room.players).some(
    (p) => p.name.toLowerCase() === name.toLowerCase() && p.online
  );
  if (dup) return fail("呢個組名已經有人用緊，請改另一個", 409);
  const id = randomToken().slice(0, 12);
  room.players[id] = {
    id,
    name,
    token: randomToken(),
    score: 0,
    online: true,
    joinedAt: now,
  };
  room.updatedAt = now;
  return done({ playerId: id, playerToken: room.players[id].token, name });
}

function isHost(room, body) {
  return body.hostToken && body.hostToken === room.hostToken;
}
function playerOf(room, body) {
  const p = body.playerId ? room.players[body.playerId] : null;
  return p && body.playerToken && p.token === body.playerToken ? p : null;
}

export function applyAction(room, body, now = Date.now()) {
  const type = body.type;

  if (type === "buzz") {
    const p = playerOf(room, body);
    if (!p) return fail("未加入房間", 401);
    if (room.excluded.includes(p.id)) return fail("你今題已經答錯，下一題先可以再搶", 409);
    if (room.buzzes.some((b) => b.playerId === p.id)) return fail("你已經撳咗", 409);
    if (room.phase === "idle") {
      // Early press: lock this player out briefly.
      const until = now + room.settings.earlyLockSec * 1000;
      room.earlyUntil[p.id] = until;
      room.updatedAt = now;
      return { ok: false, error: "偷步！未開始搶答", status: 409, changed: true, earlyUntil: until };
    }
    if (room.earlyUntil[p.id] && room.earlyUntil[p.id] > now) {
      return fail("偷步鎖定中，稍等", 409);
    }
    // phase armed or locked: record order even after first buzz,
    // so the host sees the full 1st/2nd/3rd order.
    room.buzzes.push({
      playerId: p.id,
      name: p.name,
      at: now,
      offsetMs: room.armedAt ? now - room.armedAt : 0,
    });
    if (room.phase === "armed") {
      room.phase = "locked";
      room.winnerId = p.id;
    }
    room.updatedAt = now;
    return done({ rank: room.buzzes.length, winner: room.winnerId === p.id });
  }

  // Everything below is host-only.
  if (!isHost(room, body)) return fail("主持人權限不足", 401);

  switch (type) {
    case "arm": {
      if (room.phase === "armed") return fail("已經開始咗搶答", 409);
      room.phase = "armed";
      room.armedAt = now;
      room.winnerId = null;
      room.buzzes = [];
      room.excluded = [];
      room.updatedAt = now;
      return done();
    }
    case "reset": {
      room.phase = "idle";
      room.armedAt = null;
      room.winnerId = null;
      room.buzzes = [];
      room.excluded = [];
      room.earlyUntil = {};
      room.updatedAt = now;
      return done();
    }
    case "next": {
      room.round += 1;
      room.phase = "idle";
      room.armedAt = null;
      room.winnerId = null;
      room.buzzes = [];
      room.excluded = [];
      room.earlyUntil = {};
      room.updatedAt = now;
      return done();
    }
    case "correct": {
      const w = room.winnerId ? room.players[room.winnerId] : null;
      if (!w) return fail("未有搶答成功嘅組別", 409);
      const points = Number.isFinite(body.points) ? Math.trunc(body.points) : room.settings.points;
      w.score += points;
      room.history.push({ round: room.round, winnerName: w.name, result: `答對 +${points}`, at: now });
      room.updatedAt = now;
      // Move straight to the next round, ready to arm.
      room.round += 1;
      room.phase = "idle";
      room.armedAt = null;
      room.winnerId = null;
      room.buzzes = [];
      room.excluded = [];
      room.earlyUntil = {};
      return done();
    }
    case "wrong": {
      const w = room.winnerId ? room.players[room.winnerId] : null;
      if (!w) return fail("未有搶答成功嘅組別", 409);
      const penalty = Number.isFinite(body.points) ? Math.trunc(body.points) : 0;
      if (penalty) w.score -= penalty;
      room.history.push({
        round: room.round,
        winnerName: w.name,
        result: penalty ? `答錯 -${penalty}` : "答錯",
        at: now,
      });
      room.excluded.push(w.id);
      room.buzzes = room.buzzes.filter((b) => b.playerId !== w.id);
      // Next in line becomes winner; if nobody else buzzed, reopen.
      if (room.buzzes.length > 0) {
        room.winnerId = room.buzzes[0].playerId;
        room.phase = "locked";
      } else {
        room.winnerId = null;
        room.phase = "armed";
        room.armedAt = now;
      }
      room.updatedAt = now;
      return done();
    }
    case "settings": {
      if (Number.isFinite(body.points)) room.settings.points = Math.max(0, Math.min(1000, Math.trunc(body.points)));
      if (Number.isFinite(body.earlyLockSec))
        room.settings.earlyLockSec = Math.max(0, Math.min(30, Math.trunc(body.earlyLockSec)));
      room.updatedAt = now;
      return done();
    }
    case "removePlayer": {
      const p = room.players[body.playerId];
      if (!p) return fail("搵唔到呢組", 404);
      delete room.players[body.playerId];
      room.buzzes = room.buzzes.filter((b) => b.playerId !== body.playerId);
      room.excluded = room.excluded.filter((id) => id !== body.playerId);
      if (room.winnerId === body.playerId) {
        room.winnerId = room.buzzes[0]?.playerId ?? null;
        room.phase = room.winnerId ? "locked" : room.phase === "locked" ? "armed" : room.phase;
        if (room.phase === "armed") room.armedAt = now;
      }
      room.updatedAt = now;
      return done();
    }
    case "adjustScore": {
      const p = room.players[body.playerId];
      if (!p || !Number.isFinite(body.delta)) return fail("參數唔啱");
      p.score += Math.trunc(body.delta);
      room.updatedAt = now;
      return done();
    }
    case "clearScores": {
      for (const p of Object.values(room.players)) p.score = 0;
      room.history = [];
      room.round = 1;
      room.updatedAt = now;
      return done();
    }
    default:
      return fail("唔識呢個動作");
  }
}

export function setPresence(room, body, online, now = Date.now()) {
  if (isHost(room, body)) return false;
  const p = playerOf(room, body);
  if (!p || p.online === online) return false;
  p.online = online;
  room.updatedAt = now;
  return true;
}
