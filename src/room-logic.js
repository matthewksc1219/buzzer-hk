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
    settings: { points: 10, earlyLockSec: 3, answerSec: 30, totalRounds: 0, targetScore: 0, mode: "buzz" },
    answers: {},
    answerLog: [],
    revealed: false,
    poll: null,
    homework: {},
    finished: false,
    championId: null,
    scoreRounds: [],
    adjustStack: [],
    answerDeadline: null,
    locked: false,
    password: "",
    questions: [], // {text, options:[], correct:index} — correct never sent to clients
    currentQuestion: -1,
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
      adjustedMs: b.adjustedMs ?? b.offsetMs,
      diffMs: i === 0 ? 0 : (b.adjustedMs ?? b.offsetMs) - (room.buzzes[0].adjustedMs ?? room.buzzes[0].offsetMs),
    })),
    excluded: room.excluded,
    earlyUntil: room.earlyUntil,
    settings: room.settings,
    answerDeadline: room.answerDeadline,
    locked: room.locked,
    hasPassword: !!room.password,
    question: room.currentQuestion >= 0 && room.questions[room.currentQuestion]
      ? { index: room.currentQuestion, total: room.questions.length,
          text: room.questions[room.currentQuestion].text,
          options: room.questions[room.currentQuestion].options,
          category: room.questions[room.currentQuestion].category || "",
          difficulty: room.questions[room.currentQuestion].difficulty || "",
          image: room.questions[room.currentQuestion].image || "",
          type: room.questions[room.currentQuestion].type || "mc",
          explanation: room.revealed ? (room.questions[room.currentQuestion].explanation || "") : "",
          correct: room.revealed ? room.questions[room.currentQuestion].correct : null,
          corrects: room.revealed ? (room.questions[room.currentQuestion].corrects || []) : null,
          answerText: room.revealed ? (room.questions[room.currentQuestion].answerText || "") : "" }
      : null,
    questionCount: room.questions.length,
    finished: room.finished,
    championId: room.championId,
    scoreRounds: room.scoreRounds || [],
    revealed: !!room.revealed,
    answeredCount: Object.keys(room.answers || {}).length,
    answers: room.revealed ? (room.answers || {}) : {},
    answerLog: (room.answerLog || []).slice(-200),
    poll: room.poll ? { question: room.poll.question, options: room.poll.options,
      open: room.poll.open,
      counts: room.poll.options.map((_, i) =>
        Object.values(room.poll.votes).filter((v) => v === i).length),
      words: room.poll.words.slice(-100) } : null,
    homework: room.homework || {},
    homeworkQuestions: room.settings.mode === "homework"
      ? room.questions.map((q, i) => ({ index: i, text: q.text, options: q.options,
          type: q.type || "mc", image: q.image || "" }))
      : [],
    players: Object.values(room.players)
      .map((p) => ({ id: p.id, name: p.name, score: p.score, online: !!p.online,
        color: p.color || "#38bdf8", pingMs: p.pingMs ?? null, awayCount: p.awayCount || 0 }))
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
  if (room.locked) return fail("主持人已鎖房，唔接受新組別加入", 409);
  if (room.password && body.password !== room.password)
    return fail("入房密碼唔啱", 401);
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
    color: /^#[0-9a-f]{6}$/i.test(body.color || "") ? body.color
      : ["#38bdf8","#f59e0b","#22c55e","#ef4444","#a78bfa","#f472b6","#2dd4bf","#facc15"]
        [Object.keys(room.players).length % 8],
    pingMs: null,
    joinedAt: now,
  };
  room.updatedAt = now;
  return done({ playerId: id, playerToken: room.players[id].token, name });
}

function setDeadline(room, now) {
  room.answerDeadline = room.settings.answerSec > 0
    ? now + room.settings.answerSec * 1000 : null;
}
export function applyTimeout(room, now = Date.now()) {
  if (room.phase !== "locked" || !room.answerDeadline || room.answerDeadline > now)
    return { ok: false, changed: false };
  if (room.settings.mode === "all" && room.phase === "armed")
    return revealAll(room, now);
  const result = applyAction(room, { type: "wrong", hostToken: room.hostToken }, now);
  if (result.ok) {
    const last = room.history[room.history.length - 1];
    if (last) last.result = "超時答錯";
  }
  return result;
}
function isHost(room, body) {
  return body.hostToken && body.hostToken === room.hostToken;
}
function playerOf(room, body) {
  const p = body.playerId ? room.players[body.playerId] : null;
  return p && body.playerToken && p.token === body.playerToken ? p : null;
}

function gradeAnswer(q, body) {
  if (!q) return false;
  if (q.type === "fill")
    return String(body.text || "").trim().toLowerCase() ===
      String(q.answerText || "").trim().toLowerCase() && !!q.answerText;
  if (q.type === "multi") {
    const got = [...new Set((body.choices || []).map(Number))].sort().join(",");
    const want = [...(q.corrects || [q.correct])].sort().join(",");
    return got === want && got !== "";
  }
  return Math.trunc(body.choice) === q.correct;
}
function revealAll(room, now) {
  if (room.revealed) return { ok: true, changed: false };
  const q = room.questions[room.currentQuestion];
  const windowMs = (room.settings.answerSec > 0 ? room.settings.answerSec : 30) * 1000;
  for (const [pid, a] of Object.entries(room.answers || {})) {
    const p = room.players[pid];
    if (!p) continue;
    const correct = gradeAnswer(q, a);
    const elapsed = Math.max(0, a.at - (room.armedAt || a.at));
    const pts = correct
      ? Math.max(1, Math.round(room.settings.points *
          (0.5 + 0.5 * Math.max(0, 1 - elapsed / windowMs))))
      : 0;
    p.score += pts;
    a.correct = correct; a.points = pts; a.elapsedMs = elapsed;
    (room.answerLog ||= []).push({ round: room.round, question: q?.text || "",
      name: p.name, correct, points: pts, elapsedMs: elapsed, at: now });
  }
  room.revealed = true;
  room.phase = "locked";
  room.answerDeadline = null;
  room.history.push({ round: room.round, winnerName: "全員作答",
    result: `已公佈（${Object.keys(room.answers || {}).length} 組作答）`, at: now, offsetMs: null });
  if (room.settings.targetScore > 0) {
    const top = Object.values(room.players).sort((a,b)=>b.score-a.score)[0];
    if (top && top.score >= room.settings.targetScore) {
      room.finished = true; room.championId = top.id;
    }
  }
  room.updatedAt = now;
  return { ok: true, changed: true };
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
    const offsetMs = room.armedAt ? now - room.armedAt : 0;
    // Latency compensation: subtract half the round-trip ping.
    const adjustedMs = Math.max(0, offsetMs - Math.round((p.pingMs || 0) / 2));
    room.buzzes.push({ playerId: p.id, name: p.name, at: now, offsetMs, adjustedMs });
    room.buzzes.sort((a, b) => (a.adjustedMs ?? a.offsetMs) - (b.adjustedMs ?? b.offsetMs));
    if (room.phase === "armed") {
      room.phase = "locked";
      room.winnerId = room.buzzes[0].playerId;
      setDeadline(room, now);
    } else if (room.phase === "locked" && room.buzzes[0].playerId !== room.winnerId &&
        now - room.buzzes[0].at < 2000) {
      // A later arrival with lower adjusted time takes the win.
      room.winnerId = room.buzzes[0].playerId;
      setDeadline(room, now);
    }
    room.updatedAt = now;
    return done({ rank: room.buzzes.length, winner: room.winnerId === p.id });
  }

  if (type === "reportPing") {
    const p = playerOf(room, body);
    if (!p || !Number.isFinite(body.pingMs)) return fail("參數唔啱");
    const v = Math.max(0, Math.min(9999, Math.round(body.pingMs)));
    if (p.pingMs !== null && Math.abs(p.pingMs - v) < 20)
      return { ok: true, changed: false };
    p.pingMs = v; room.updatedAt = now;
    return done();
  }
  if (type === "answer") {
    const p = playerOf(room, body);
    if (!p) return fail("未加入房間", 401);
    if (room.winnerId !== p.id) return fail("只有搶答成功嘅組別可以答", 409);
    const q = room.questions[room.currentQuestion];
    if (!q) return fail("而家冇題目", 409);
    const ok = gradeAnswer(q, body);
    (room.answerLog ||= []).push({ round: room.round, question: q.text,
      name: p.name, correct: ok, points: ok ? room.settings.points : 0,
      elapsedMs: room.buzzes.find((b) => b.playerId === p.id)?.offsetMs ?? null, at: now });
    return applyAction(room,
      { type: ok ? "correct" : "wrong", hostToken: room.hostToken }, now);
  }

  if (type === "answerAll") {
    const p = playerOf(room, body);
    if (!p) return fail("未加入房間", 401);
    if (room.settings.mode !== "all" || room.phase !== "armed" || room.revealed)
      return fail("而家唔係全員作答時間", 409);
    if ((room.answers ||= {})[p.id]) return fail("你已經答咗", 409);
    room.answers[p.id] = { choice: body.choice, choices: body.choices,
      text: String(body.text || "").slice(0, 100), at: now };
    room.updatedAt = now;
    const online = Object.values(room.players).filter((x) => x.online && !x.manual);
    if (online.length && online.every((x) => room.answers[x.id]))
      revealAll(room, now);
    return done();
  }
  if (type === "reportAway") {
    const p = playerOf(room, body);
    if (!p) return fail("未加入房間", 401);
    p.awayCount = (p.awayCount || 0) + 1;
    room.updatedAt = now;
    return done();
  }

  if (type === "vote") {
    const p = playerOf(room, body);
    if (!p) return fail("未加入房間", 401);
    if (!room.poll?.open) return fail("投票未開始", 409);
    if (room.poll.options.length) {
      const c = Math.trunc(body.choice);
      if (!(c >= 0 && c < room.poll.options.length)) return fail("選項唔啱");
      room.poll.votes[p.id] = c;
    } else {
      const word = String(body.word || "").trim().slice(0, 30);
      if (!word) return fail("請輸入答案");
      room.poll.words.push(word);
    }
    room.updatedAt = now;
    return done();
  }
  if (type === "homeworkAnswer") {
    const p = playerOf(room, body);
    if (!p) return fail("未加入房間", 401);
    if (room.settings.mode !== "homework") return fail("唔係功課模式", 409);
    if (room.settings.homeworkDeadline && now > room.settings.homeworkDeadline)
      return fail("功課已過限期", 409);
    const hw = (room.homework ||= {})[p.id] ||= { index: 0, score: 0, done: false, log: [] };
    if (hw.done) return fail("你已經交咗功課", 409);
    const q = room.questions[hw.index];
    if (!q) { hw.done = true; return done(); }
    const ok = gradeAnswer(q, body);
    if (ok) { hw.score += room.settings.points; p.score += room.settings.points; }
    hw.log.push({ question: q.text, correct: ok });
    (room.answerLog ||= []).push({ round: hw.index + 1, question: q.text,
      name: p.name, correct: ok, points: ok ? room.settings.points : 0,
      elapsedMs: null, at: now });
    hw.index += 1;
    if (hw.index >= room.questions.length) hw.done = true;
    room.updatedAt = now;
    return done({ correct: ok, done: hw.done });
  }

  // Everything below is host-only.
  if (!isHost(room, body)) return fail("主持人權限不足", 401);

  switch (type) {
    case "arm": {
      if (room.finished) return fail("比賽已完結，請清除分數重新開始", 409);
      if (room.phase === "armed") return fail("已經開始咗搶答", 409);
      room.phase = "armed";
      room.armedAt = now;
      room.winnerId = null;
      room.buzzes = [];
      room.excluded = [];
      room.answers = {};
      room.revealed = false;
      room.answerDeadline = room.settings.mode === "all"
        ? now + (room.settings.answerSec > 0 ? room.settings.answerSec : 30) * 1000
        : null;
      room.updatedAt = now;
      return done();
    }
    case "startPoll": {
      room.poll = { question: String(body.question || "").slice(0, 200),
        options: (Array.isArray(body.options) ? body.options : []).slice(0, 6)
          .map((o) => String(o).slice(0, 60)).filter(Boolean),
        open: true, votes: {}, words: [] };
      room.updatedAt = now;
      return done();
    }
    case "endPoll": {
      if (room.poll) room.poll.open = false;
      room.updatedAt = now;
      return done();
    }
    case "revealAll": {
      if (room.settings.mode !== "all") return fail("唔係全員作答模式", 409);
      return revealAll(room, now);
    }
    case "reset": {
      room.phase = "idle";
      room.armedAt = null;
      room.winnerId = null;
      room.buzzes = [];
      room.excluded = [];
      room.earlyUntil = {};
      room.answerDeadline = null;
      room.answers = {};
      room.revealed = false;
      room.updatedAt = now;
      return done();
    }
    case "next": {
      if (room.settings.mode === "all" && room.revealed &&
          room.currentQuestion >= 0 && room.currentQuestion < room.questions.length - 1)
        room.currentQuestion += 1;
      room.round += 1;
      room.phase = "idle";
      room.armedAt = null;
      room.winnerId = null;
      room.buzzes = [];
      room.excluded = [];
      room.earlyUntil = {};
      room.answerDeadline = null;
      room.answers = {};
      room.revealed = false;
      room.updatedAt = now;
      return done();
    }
    case "correct": {
      const w = room.winnerId ? room.players[room.winnerId] : null;
      if (!w) return fail("未有搶答成功嘅組別", 409);
      const points = Number.isFinite(body.points) ? Math.trunc(body.points) : room.settings.points;
      w.score += points;
      room.history.push({ round: room.round, winnerName: w.name, result: `答對 +${points}`, at: now,
        offsetMs: room.buzzes.find((b) => b.playerId === w.id)?.offsetMs ?? null });
      room.updatedAt = now;
      // Move straight to the next round, ready to arm.
      room.round += 1;
      if (room.currentQuestion >= 0 && room.currentQuestion < room.questions.length - 1)
        room.currentQuestion += 1;
      if ((room.settings.targetScore > 0 && w.score >= room.settings.targetScore) ||
          (room.settings.totalRounds > 0 && room.round > room.settings.totalRounds)) {
        room.finished = true;
        const top = Object.values(room.players).sort((a,b)=>b.score-a.score)[0];
        room.championId = top ? top.id : w.id;
      }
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
        offsetMs: room.buzzes.find((b) => b.playerId === w.id)?.offsetMs ?? null,
      });
      room.excluded.push(w.id);
      room.buzzes = room.buzzes.filter((b) => b.playerId !== w.id);
      // Next in line becomes winner; if nobody else buzzed, reopen.
      if (room.buzzes.length > 0) {
        room.winnerId = room.buzzes[0].playerId;
        room.phase = "locked";
        setDeadline(room, now);
      } else {
        room.winnerId = null;
        room.phase = "armed";
        room.armedAt = now;
        room.answerDeadline = null;
      }
      room.updatedAt = now;
      return done();
    }
    case "settings": {
      if (Number.isFinite(body.points)) room.settings.points = Math.max(0, Math.min(1000, Math.trunc(body.points)));
      if (Number.isFinite(body.earlyLockSec))
        room.settings.earlyLockSec = Math.max(0, Math.min(30, Math.trunc(body.earlyLockSec)));
      if (Number.isFinite(body.answerSec))
        room.settings.answerSec = Math.max(0, Math.min(600, Math.trunc(body.answerSec)));
      if (Number.isFinite(body.totalRounds))
        room.settings.totalRounds = Math.max(0, Math.min(200, Math.trunc(body.totalRounds)));
      if (Number.isFinite(body.targetScore))
        room.settings.targetScore = Math.max(0, Math.min(100000, Math.trunc(body.targetScore)));
      if (["buzz","all","homework"].includes(body.mode)) room.settings.mode = body.mode;
      if (Number.isFinite(body.homeworkDeadline))
        room.settings.homeworkDeadline = Math.trunc(body.homeworkDeadline) || null;
      if (typeof body.locked === "boolean") room.locked = body.locked;
      if (typeof body.password === "string") room.password = body.password.slice(0, 32);
      room.updatedAt = now;
      return done();
    }
    case "setQuestions": {
      if (!Array.isArray(body.questions)) return fail("題目格式唔啱");
      room.questions = body.questions.slice(0, 100).map((q) => ({
        text: String(q.text || "").slice(0, 300),
        options: (Array.isArray(q.options) ? q.options : []).slice(0, 4)
          .map((o) => String(o).slice(0, 120)),
        correct: Math.max(0, Math.min(3, Math.trunc(q.correct) || 0)),
        category: String(q.category || "").slice(0, 40),
        difficulty: String(q.difficulty || "").slice(0, 20),
        image: /^https:\/\//.test(q.image || "") ? String(q.image).slice(0, 500) : "",
        type: ["mc","tf","fill","multi"].includes(q.type) ? q.type : "mc",
        corrects: Array.isArray(q.corrects)
          ? q.corrects.map(Number).filter((n) => n >= 0 && n <= 3) : [],
        answerText: String(q.answerText || "").slice(0, 100),
        explanation: String(q.explanation || "").slice(0, 500),
      })).filter((q) => q.text && (q.type === "fill" ? q.answerText : q.options.length >= 2));
      room.currentQuestion = room.questions.length ? 0 : -1;
      room.updatedAt = now;
      return done();
    }
    case "shuffleQuestions": {
      for (let i = room.questions.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [room.questions[i], room.questions[j]] = [room.questions[j], room.questions[i]];
      }
      room.currentQuestion = room.questions.length ? 0 : -1;
      room.updatedAt = now;
      return done();
    }
    case "setQuestion": {
      const i = Math.trunc(body.index);
      if (!(i >= -1 && i < room.questions.length)) return fail("題號唔啱");
      room.currentQuestion = i;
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
      const delta = Math.max(-100000, Math.min(100000, Math.trunc(body.delta)));
      p.score += delta;
      (room.adjustStack ||= []).push({ playerId: p.id, delta });
      if (room.adjustStack.length > 100) room.adjustStack.shift();
      room.updatedAt = now;
      return done();
    }
    case "undoScore": {
      const last = (room.adjustStack || []).pop();
      if (!last) return fail("冇嘢可以撤銷", 409);
      const p = room.players[last.playerId];
      if (p) p.score -= last.delta;
      room.updatedAt = now;
      return done();
    }
    case "addTeam": {
      const name = String(body.name || "").trim().slice(0, 24);
      if (!name) return fail("請填組名");
      if (Object.values(room.players).some((p) => p.name === name))
        return fail("已經有呢組", 409);
      const id = randomToken().slice(0, 12);
      room.players[id] = {
        id, name, token: randomToken(), score: 0, online: false,
        color: /^#[0-9a-f]{6}$/i.test(body.color || "") ? body.color : ["#38bdf8","#f59e0b","#22c55e","#ef4444","#a78bfa","#f472b6","#2dd4bf","#facc15"][Object.keys(room.players).length % 8],
        pingMs: null, joinedAt: now, manual: true,
      };
      room.updatedAt = now;
      return done();
    }
    case "snapshotRound": {
      const scores = {};
      for (const p of Object.values(room.players)) scores[p.id] = p.score;
      (room.scoreRounds ||= []).push({
        round: room.scoreRounds.length + 1, scores, at: now,
        names: Object.fromEntries(Object.values(room.players).map(p=>[p.id,p.name])),
      });
      if (body.resetScores)
        for (const p of Object.values(room.players)) p.score = 0;
      room.updatedAt = now;
      return done();
    }
    case "clearScores": {
      for (const p of Object.values(room.players)) p.score = 0;
      room.history = [];
      room.round = 1;
      room.finished = false;
      room.championId = null;
      room.scoreRounds = [];
      room.answerLog = [];
      room.answers = {};
      room.revealed = false;
      room.adjustStack = [];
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
