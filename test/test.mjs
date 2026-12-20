// Integration test: local server + cloud worker logic (mocked Durable Object).
import assert from "node:assert";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 18787;
const base = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function post(p, body) {
  const r = await fetch(base + p, { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, data: await r.json() };
}
function sse(p) {
  const states = [];
  const ctrl = new AbortController();
  (async () => {
    const r = await fetch(base + p, { signal: ctrl.signal });
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
        if (chunk.startsWith("data: ")) states.push(JSON.parse(chunk.slice(6)));
      }
    }
  })().catch(() => {});
  return { states, close: () => ctrl.abort(),
    last: () => states[states.length - 1] };
}

const server = spawn("node", ["local/server.mjs"],
  { cwd: root, env: { ...process.env, PORT: String(PORT) }, stdio: "pipe" });
try {
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(base + "/"); if (r.ok) break; } catch {}
    await sleep(100);
  }
  // Host creates room
  const created = await post("/api/rooms", {});
  assert.equal(created.status, 200);
  const { code, hostToken } = created.data;
  assert.match(code, /^[A-Z0-9]{6}$/);
  const hostEvents = sse(`/api/rooms/${code}/events?hostToken=${hostToken}`);

  // Three teams join
  const teams = [];
  for (const name of ["第一組", "第二組", "第三組"]) {
    const j = await post(`/api/rooms/${code}/join`, { name });
    assert.equal(j.status, 200, JSON.stringify(j.data));
    teams.push(j.data);
  }
  // Duplicate online name rejected; wrong room rejected
  assert.equal((await post(`/api/rooms/${code}/join`, { name: "第一組" })).status, 409);
  assert.equal((await post(`/api/rooms/ZZZZZZ/join`, { name: "x" })).status, 404);

  const buzz = (t) => post(`/api/rooms/${code}/action`,
    { type: "buzz", playerId: t.playerId, playerToken: t.playerToken });
  const host = (type, extra = {}) =>
    post(`/api/rooms/${code}/action`, { type, hostToken, ...extra });

  // Early press before arm -> locked out
  const early = await buzz(teams[2]);
  assert.equal(early.status, 409);
  assert.match(early.data.error, /偷步/);
  await host("settings", { earlyLockSec: 0 });
  await host("reset");

  // Arm, then buzz in order 2,1,3 — server arrival order decides
  await host("arm");
  await sleep(30);
  const b2 = await buzz(teams[1]); await sleep(20);
  const b1 = await buzz(teams[0]); await sleep(20);
  const b3 = await buzz(teams[2]);
  assert.equal(b2.data.winner, true);
  assert.equal(b1.data.rank, 2);
  assert.equal(b3.data.rank, 3);
  await sleep(150);
  let s = hostEvents.last();
  assert.equal(s.phase, "locked");
  assert.equal(s.buzzes[0].name, "第二組");
  assert.ok(s.buzzes[1].diffMs >= 10, "diff recorded");
  // Double buzz rejected
  assert.equal((await buzz(teams[1])).status, 409);
  // Player cannot act as host
  assert.equal((await post(`/api/rooms/${code}/action`,
    { type: "arm", playerId: teams[0].playerId, playerToken: teams[0].playerToken })).status, 401);

  // Wrong answer -> next in line (第一組) becomes winner
  const wrong = await host("wrong");
  s = wrong.data.state;
  assert.equal(s.buzzes[0].name, "第一組");
  assert.ok(s.excluded.includes(teams[1].playerId));
  // Correct -> +10 points, next round idle
  const correct = await host("correct", { points: 10 });
  s = correct.data.state;
  assert.equal(s.phase, "idle");
  assert.equal(s.round, 2);
  assert.equal(s.players.find((p) => p.name === "第一組").score, 10);

  // Rejoin with saved credentials keeps identity/score
  const rejoin = await post(`/api/rooms/${code}/join`,
    { playerId: teams[0].playerId, playerToken: teams[0].playerToken, name: "第一組" });
  assert.equal(rejoin.data.playerId, teams[0].playerId);
  hostEvents.close();
  console.log("local server tests: PASS");

  // Cloud worker: mock Durable Object storage, exercise fetch handler.
  const { BuzzerRoom } = await import("../src/worker.js");
  const store = new Map();
  const ctx = { storage: {
    get: async (k) => store.get(k),
    put: async (k, v) => store.set(k, structuredClone(v)),
  } };
  const roomObj = new BuzzerRoom(ctx);
  const call = async (p, body) => {
    const r = await roomObj.fetch(new Request("http://x" + p,
      { method: "POST", body: JSON.stringify(body || {}) }));
    return { status: r.status, data: await r.json() };
  };
  assert.equal((await call("/api/rooms/ABC234/join", { name: "甲組" })).status, 404,
    "joining a non-existent cloud room must fail");
  const c = await call("/api/rooms/ABC234/create");
  assert.equal(c.status, 200);
  assert.equal((await call("/api/rooms/ABC234/create")).status, 409, "no room takeover");
  const j1 = await call("/api/rooms/ABC234/join", { name: "甲組" });
  const j2 = await call("/api/rooms/ABC234/join", { name: "乙組" });
  await call("/api/rooms/ABC234/action", { type: "arm", hostToken: c.data.hostToken });
  const w = await call("/api/rooms/ABC234/action",
    { type: "buzz", playerId: j2.data.playerId, playerToken: j2.data.playerToken });
  assert.equal(w.data.winner, true);
  assert.equal(w.data.state.buzzes[0].name, "乙組");
  console.log("cloud worker tests: PASS");
  console.log("ALL TESTS PASS");
} finally {
  server.kill();
}
