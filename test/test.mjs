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
  // --- batch 2: questions, countdown timeout, lock/password, ping/color ---
  await host("settings", { answerSec: 1, password: "pw123" });
  assert.equal((await post(`/api/rooms/${code}/join`, { name: "第四組" })).status, 401,
    "password required");
  const t4 = await post(`/api/rooms/${code}/join`,
    { name: "第四組", password: "pw123", color: "#ff0000" });
  assert.equal(t4.status, 200);
  assert.equal(t4.data.state.players.find(p => p.name === "第四組").color, "#ff0000");
  await host("settings", { locked: true });
  assert.equal((await post(`/api/rooms/${code}/join`,
    { name: "第五組", password: "pw123" })).status, 409, "locked room rejects joins");
  await host("settings", { locked: false, password: "" });

  await host("setQuestions", { questions: [
    { text: "1+1=?", options: ["1", "2", "3"], correct: 1 },
    { text: "天空咩色？", options: ["藍", "綠"], correct: 0 },
  ]});
  let st = (await host("reset")).data.state;
  assert.equal(st.question.text, "1+1=?");
  assert.equal(st.question.correct, undefined, "correct answer must not leak to clients");
  await host("arm");
  await buzz(teams[0]);
  const ans = await post(`/api/rooms/${code}/action`,
    { type: "answer", playerId: teams[0].playerId, playerToken: teams[0].playerToken, choice: 1 });
  assert.equal(ans.data.state.players.find(p => p.name === "第一組").score, 20);
  assert.equal(ans.data.state.question.text, "天空咩色？", "auto-advance question");
  assert.ok(ans.data.state.history.at(-1).offsetMs !== null, "reaction time recorded");

  // Wrong choice answer -> excluded, reopen
  await host("arm");
  await buzz(teams[1]);
  const wrongAns = await post(`/api/rooms/${code}/action`,
    { type: "answer", playerId: teams[1].playerId, playerToken: teams[1].playerToken, choice: 1 });
  assert.equal(wrongAns.data.state.phase, "armed");
  assert.ok(wrongAns.data.state.excluded.includes(teams[1].playerId));
  await host("reset");

  // Answer countdown timeout (answerSec=1) auto-wrongs the winner
  await host("arm");
  await buzz(teams[2]);
  await sleep(1600);
  st = hostEvents.last();
  assert.equal(st.phase, "armed", "timeout reopens buzzing");
  assert.match(st.history.at(-1).result, /超時/);
  await host("settings", { answerSec: 30 });
  await host("reset");

  // Ping report shows for host
  await post(`/api/rooms/${code}/action`,
    { type: "reportPing", playerId: teams[0].playerId, playerToken: teams[0].playerToken, pingMs: 42 });
  await sleep(150);
  assert.equal(hostEvents.last().players.find(p => p.name === "第一組").pingMs, 42);

  // --- batch 3: target score finish, question meta, shuffle ---
  await host("clearScores");
  await host("settings", { targetScore: 10, totalRounds: 0 });
  await host("setQuestions", { questions: [
    { text: "分類題？", options: ["甲","乙"], correct: 0,
      category: "常識", difficulty: "易", image: "https://example.com/a.png" },
    { text: "第二題？", options: ["甲","乙"], correct: 1 },
  ]});
  st = (await host("reset")).data.state;
  assert.equal(st.question.category, "常識");
  assert.equal(st.question.image, "https://example.com/a.png");
  await host("shuffleQuestions");
  await host("setQuestion", { index: -1 });
  await host("arm");
  await buzz(teams[0]);
  const fin = await host("correct");
  assert.equal(fin.data.state.finished, true, "target score finishes match");
  assert.equal(fin.data.state.championId, teams[0].playerId);
  assert.equal((await host("arm")).status, 409, "cannot arm after finish");
  st = (await host("clearScores")).data.state;
  assert.equal(st.finished, false);
  await host("settings", { targetScore: 0 });

  // --- integrated score system ---
  await host("clearScores");
  const added = await host("addTeam", { name: "手動組" });
  const manual = added.data.state.players.find(p => p.name === "手動組");
  assert.ok(manual, "manual team added");
  await host("adjustScore", { playerId: manual.id, delta: 20 });
  let sc = (await host("adjustScore", { playerId: manual.id, delta: 5 })).data.state;
  assert.equal(sc.players.find(p => p.id === manual.id).score, 25);
  sc = (await host("undoScore")).data.state;
  assert.equal(sc.players.find(p => p.id === manual.id).score, 20, "undo last adjustment");
  sc = (await host("snapshotRound", { resetScores: true })).data.state;
  assert.equal(sc.scoreRounds.length, 1);
  assert.equal(sc.scoreRounds[0].scores[manual.id], 20);
  assert.equal(sc.players.find(p => p.id === manual.id).score, 0, "reset after snapshot");
  await host("removePlayer", { playerId: manual.id });
  await host("clearScores");

  // --- batch 5: all-answer mode, types, explanation, away ---
  await host("clearScores");
  await host("setQuestions", { questions: [
    { text: "2+2=?", options: ["3","4"], correct: 1, explanation: "2加2等於4" },
    { text: "香港首都是？", type: "fill", answerText: "冇首都", options: [] },
    { text: "邊啲係水果？", type: "multi", options: ["蘋果","石頭","香蕉"],
      correct: 0, corrects: [0,2] },
  ]});
  await host("settings", { mode: "all", answerSec: 30, points: 10 });
  st = (await host("arm")).data.state;
  assert.equal(st.question.explanation, "", "explanation hidden before reveal");
  assert.equal(st.question.correct, null, "correct hidden before reveal");
  const ansAll = (t, body) => post(`/api/rooms/${code}/action`,
    { type: "answerAll", playerId: t.playerId, playerToken: t.playerToken, ...body });
  await ansAll(teams[0], { choice: 1 });
  await ansAll(teams[1], { choice: 0 });
  const dup = await ansAll(teams[0], { choice: 1 });
  assert.equal(dup.status, 409, "duplicate answer rejected");
  st = (await host("revealAll")).data.state;
  assert.equal(st.revealed, true);
  assert.equal(st.question.explanation, "2加2等於4");
  const t1 = st.players.find(p => p.name === "第一組");
  const t2 = st.players.find(p => p.name === "第二組");
  assert.ok(t1.score >= 5 && t1.score <= 10, "speed points for correct");
  assert.equal(t2.score, 0, "no points for wrong");
  assert.equal(st.answerLog.length, 2);
  await host("next");
  await host("arm");
  await ansAll(teams[0], { text: "冇首都" });
  st = (await host("revealAll")).data.state;
  assert.ok(st.players.find(p => p.name === "第一組").score > t1.score, "fill graded");
  await host("next");
  await host("arm");
  await ansAll(teams[1], { choices: [2,0] });
  st = (await host("revealAll")).data.state;
  assert.ok(st.players.find(p => p.name === "第二組").score > 0, "multi graded");
  await post(`/api/rooms/${code}/action`,
    { type: "reportAway", playerId: teams[0].playerId, playerToken: teams[0].playerToken });
  await sleep(150);
  assert.equal(hostEvents.last().players.find(p => p.name === "第一組").awayCount, 1);
  await host("settings", { mode: "buzz" });
  await host("clearScores");

  // --- batch 6: poll, homework, latency compensation ---
  await host("startPoll", { question: "玩邊個？", options: ["甲遊戲", "乙遊戲"] });
  await post(`/api/rooms/${code}/action`,
    { type: "vote", playerId: teams[0].playerId, playerToken: teams[0].playerToken, choice: 0 });
  await post(`/api/rooms/${code}/action`,
    { type: "vote", playerId: teams[1].playerId, playerToken: teams[1].playerToken, choice: 0 });
  await sleep(150);
  assert.deepEqual(hostEvents.last().poll.counts, [2, 0]);
  await host("startPoll", { question: "用一個詞形容今日", options: [] });
  await post(`/api/rooms/${code}/action`,
    { type: "vote", playerId: teams[0].playerId, playerToken: teams[0].playerToken, word: "開心" });
  await sleep(150);
  assert.deepEqual(hostEvents.last().poll.words, ["開心"]);
  await host("endPoll");

  await host("clearScores");
  await host("setQuestions", { questions: [
    { text: "1+1=?", options: ["1", "2"], correct: 1 },
    { text: "2+2=?", options: ["3", "4"], correct: 1 },
  ]});
  await host("settings", { mode: "homework", homeworkDeadline: Date.now() + 86400000 });
  const hwAns = (choice) => post(`/api/rooms/${code}/action`,
    { type: "homeworkAnswer", playerId: teams[0].playerId,
      playerToken: teams[0].playerToken, choice });
  let hw = await hwAns(1);
  assert.equal(hw.data.correct, true);
  hw = await hwAns(1);
  assert.equal(hw.data.done, true);
  assert.equal(hw.data.state.homework[teams[0].playerId].score, 20);
  assert.equal((await hwAns(1)).status, 409, "already submitted");
  await host("settings", { mode: "buzz" });
  await host("clearScores");

  hostEvents.close();
  console.log("local server tests: PASS");

  // Cloud worker: mock Durable Object storage, exercise fetch handler.
  const { BuzzerRoom } = await import("../src/worker.js");
  const store = new Map();
  const ctx = { storage: {
    get: async (k) => store.get(k),
    put: async (k, v) => store.set(k, structuredClone(v)),
    setAlarm: async () => {},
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
