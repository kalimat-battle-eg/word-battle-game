// معركة الكلمات v2 — game server: static files + WebSocket rooms + conquest board.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const ROOT = __dirname;
const PORT = process.env.PORT || 8901;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.ttf': 'font/ttf', '.css': 'text/css; charset=utf-8', '.xml': 'application/xml; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.apk': 'application/vnd.android.package-archive' };

const server = http.createServer((req, res) => {
  let p = decodeURIComponent((req.url || '/').split('?')[0]);
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(ROOT, p));
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
});

const wss = new WebSocketServer({ server });

const wordsSrc = fs.readFileSync(path.join(ROOT, 'words.js'), 'utf8');
const ANSWERS = JSON.parse(wordsSrc.match(/const ANSWERS=(\[.*?\]);/s)[1]);
const CATS = JSON.parse(wordsSrc.match(/const CATS=(\{[\s\S]*?\});/)[1]);
const wordList = cat => (cat && CATS[cat] && CATS[cat].length ? CATS[cat] : ANSWERS);
const LETTERS = [...'ابتثجحخدذرزسشصضطظعغفقكلمنهويةءئؤ'];

const rooms = new Map();
const live = x => x.ws || x.bot;
const queue = [];
const QM_FILL_MS = +process.env.QM_FILL_MS || 12000;
const QM_COUNTDOWN_MS = +process.env.QM_COUNTDOWN_MS || 5000;
const BOT_NAMES = ['سلمى','يوسف','نور','كريم','هنا','عمر','مريم','آدم','ليلى','زياد','جنى','مالك','رنا','حمزة','سعاد','طارق'];
const CODE_CHARS = 'ابجدهوزحطيكلمنسعفصقرشتثخذضظغ';

function makeCode() {
  let code;
  do { code = Array.from({ length: 4 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join(''); } while (rooms.has(code));
  return code;
}
function scramble(word) {
  const a = [...word];
  for (let t = 0; t < 20; t++) {
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1));[a[i], a[j]] = [a[j], a[i]]; }
    if (a.join('') !== word) return a.join('');
  }
  return a.reverse().join('');
}
const R = n => Math.floor(Math.random() * n);

// ---- conquest board ----
function newBoard() { const b = Array(25).fill(null); b[0] = 'A'; b[1] = 'A'; b[5] = 'A'; b[24] = 'B'; b[23] = 'B'; b[19] = 'B'; return b; }
const adj = i => { const r = Math.floor(i / 5), c = i % 5; return [[r - 1, c], [r + 1, c], [r, c - 1], [r, c + 1]].filter(([r, c]) => r >= 0 && r < 5 && c >= 0 && c < 5).map(([r, c]) => r * 5 + c); };
function allocTiles(room, team, n, preferSteal) {
  const taken = [];
  for (let k = 0; k < n; k++) {
    const enemy = room.board.map((v, i) => v && v !== team ? i : -1).filter(i => i >= 0);
    const frontier = room.board.map((v, i) => v === team ? i : -1).filter(i => i >= 0).flatMap(adj).filter(i => room.board[i] === null);
    const neutral = room.board.map((v, i) => v === null ? i : -1).filter(i => i >= 0);
    let pick = -1;
    if (preferSteal && enemy.length) pick = enemy[R(enemy.length)];
    else if (frontier.length) pick = frontier[R(frontier.length)];
    else if (neutral.length) pick = neutral[R(neutral.length)];
    else if (enemy.length) pick = enemy[R(enemy.length)];
    if (pick < 0) break;
    room.board[pick] = team; taken.push(pick);
  }
  return taken;
}

function publicPlayers(room) {
  return [...room.players.values()].map(p => ({ id: p.id, name: p.name, team: p.team, pts: p.pts, streak: p.streak || 0, avatar: p.avatar || null, bot: !!p.bot, connected: !!(p.ws || p.bot) }));
}
function broadcast(room, msg) { const s = JSON.stringify(msg); for (const p of room.players.values()) if (p.ws && p.ws.readyState === 1) p.ws.send(s); }
const tilesOf = (room, t) => room.board.filter(v => v === t).length;

const ROUNDS = +process.env.ROUNDS || 8;
// ---- بطولة الواحة ----
const TOUR_MATCHES = +process.env.TOUR_MATCHES || 3;
const TOUR_THRESHOLD = +process.env.TOUR_THRESHOLD || 12;
const TOUR_BREAK_MS = +process.env.TOUR_BREAK_MS || 6000;
const NORMAL_MS = +process.env.ROUND_MS || 25000, BETWEEN_MS = +process.env.BETWEEN_MS || 8000;
const GOLDEN_SECS = +process.env.GOLDEN_SECS || 25, SPRINT_SECS = +process.env.SPRINT_SECS || 12, MISSING_SECS = +process.env.MISSING_SECS || 20;

function roundPlan(i) { // i = 1-based round number
  if (i === ROUNDS) return { type: 'golden', secs: GOLDEN_SECS, label: 'الجولة الذهبية — بلاطات مضاعفة!' };
  if (i === 4) return { type: 'sprint', secs: SPRINT_SECS, label: 'جولة سرعة — ١٢ ثانية بس!' };
  if (i === 7) return { type: 'missing', secs: MISSING_SECS, label: 'كمّل الحروف الناقصة' };
  return { type: 'scramble', secs: Math.round(NORMAL_MS / 1000), label: '' };
}

function makeRound(room) {
  const plan = roundPlan(room.round);
  const list = wordList(room.cat);
  let word = list[R(list.length)];
  for (let k = 0; k < 8 && list.length > 1 && word === room.lastWord; k++) word = list[R(list.length)];
  room.lastWord = word;
  const rd = { type: plan.type, label: plan.label, secs: plan.secs, word, cat: (room.cat && CATS[room.cat]) ? room.cat : '' };
  if (plan.type === 'missing') {
    const positions = [0, 1, 2, 3, 4].sort(() => Math.random() - .5).slice(0, 2).sort((a, b) => a - b);
    const chars = [...word];
    const blanks = positions.map(i => chars[i]);
    const pattern = chars.map((c, i) => positions.includes(i) ? '_' : c).join('');
    const bank = [...blanks];
    while (bank.length < 5) { const l = LETTERS[R(LETTERS.length)]; if (!blanks.includes(l) || bank.filter(x => x === l).length < chars.filter(x => x === l).length) bank.push(l); }
    rd.pattern = pattern; rd.bank = bank.sort(() => Math.random() - .5).join(''); rd.blanks = positions;
  } else {
    rd.letters = scramble(word);
  }
  return rd;
}

function startGame(room) {
  room.round = 0; room.phase = 'game'; room.board = newBoard();
  for (const p of room.players.values()) { p.pts = 0; p.streak = 0; }
  broadcast(room, { t: 'start' });
  nextRound(room);
}

function nextRound(room) {
  room.round++;
  if (room.round > ROUNDS) return endGame(room);
  room.ijtiyah_A = room.ijtiyah_B = false;
  room.rd = makeRound(room);
  room.solved = new Set();
  room.firstTaken = false;
  room.phase = 'round';
  const rd = room.rd;
  broadcast(room, { t: 'round', n: room.round, total: ROUNDS, type: rd.type, label: rd.label, cat: rd.cat, letters: rd.letters, pattern: rd.pattern, bank: rd.bank, secs: rd.secs, board: room.board, players: publicPlayers(room) });
  room.timer = setTimeout(() => endRound(room), rd.secs * 1000);
  scheduleBots(room);
}

function endRound(room) {
  if (room.phase !== 'round') return;
  room.phase = 'between';
  for (const p of room.players.values()) if (!room.solved.has(p.id)) p.streak = 0;
  broadcast(room, { t: 'result', n: room.round, word: room.rd.word, board: room.board, tilesA: tilesOf(room, 'A'), tilesB: tilesOf(room, 'B'), players: publicPlayers(room) });
  room.timer = setTimeout(() => nextRound(room), BETWEEN_MS);
}

function endGame(room) {
  room.phase = 'end';
  const players = publicPlayers(room);
  broadcast(room, { t: 'end', board: room.board, tilesA: tilesOf(room, 'A'), tilesB: tilesOf(room, 'B'), players });
  if (room.tour) tourAfterMatch(room);
}

// ---- بطولة الواحة: تأهيل من عدة مباريات ثم نهائي ----
function tourAfterMatch(room) {
  const t = room.tour;
  for (const p of room.players.values()) t.scores[p.id] = (t.scores[p.id] || 0) + (p.pts || 0);
  if (t.stage === 'qual') {
    if (t.match < TOUR_MATCHES) {
      t.match++;
      broadcast(room, { t: 'tour', stage: 'qual-next', match: t.match, matches: TOUR_MATCHES, threshold: TOUR_THRESHOLD, scores: t.scores, players: publicPlayers(room) });
      room.timer = setTimeout(() => { if (room.phase === 'end') startGame(room); }, TOUR_BREAK_MS);
    } else {
      const humans = [...room.players.values()].filter(p => !p.bot);
      const ranked = humans.sort((a, b) => (t.scores[b.id] || 0) - (t.scores[a.id] || 0));
      let q = ranked.slice(0, 2).filter(p => (t.scores[p.id] || 0) >= TOUR_THRESHOLD);
      if (!q.length && ranked.length) q = [ranked[0]];
      t.qualified = q.map(p => p.id);
      t.stage = 'final';
      broadcast(room, { t: 'tour', stage: 'qual-done', match: t.match, matches: TOUR_MATCHES, threshold: TOUR_THRESHOLD, scores: t.scores, qualified: t.qualified, players: publicPlayers(room) });
      room.timer = setTimeout(() => startTourFinal(room), TOUR_BREAK_MS);
    }
  } else if (t.stage === 'final') {
    const humans = [...room.players.values()].filter(p => !p.bot);
    const pool = humans.length ? humans : [...room.players.values()];
    const champ = pool.slice().sort((a, b) => b.pts - a.pts)[0];
    t.stage = 'done';
    broadcast(room, { t: 'tour', stage: 'done', scores: t.scores, champion: champ ? { id: champ.id, name: champ.name, bot: !!champ.bot } : null, players: publicPlayers(room) });
  }
}

function startTourFinal(room) {
  const t = room.tour;
  t.stage = 'final';
  for (const p of [...room.players.values()]) {
    if (p.bot) continue;
    if (!(t.qualified || []).includes(p.id)) {
      if (p.ws) { p.ws.send(JSON.stringify({ t: 'tour', stage: 'out', scores: t.scores })); p.ws._room = null; }
      room.players.delete(p.id);
    }
  }
  fillBots(room, 4);
  room.phase = 'lobby';
  broadcast(room, { t: 'lobby', players: publicPlayers(room) });
  broadcast(room, { t: 'tour', stage: 'final-start', scores: t.scores, qualified: t.qualified, players: publicPlayers(room) });
  room.timer = setTimeout(() => { if (room.phase === 'lobby') startGame(room); }, TOUR_BREAK_MS);
}

function handleSolve(room, p) {
  room.solved.add(p.id);
  p.streak = (p.streak || 0) + 1;
  const pts = room.firstTaken ? 1 : 2;
  room.firstTaken = true;
  p.pts += pts;
  let nCaps = room.firstTaken && pts === 2 ? 2 : 1;
  if (room.rd.type === 'golden') nCaps *= 2;
  const caps = allocTiles(room, p.team, nCaps, false);
  let power = null;
  if (p.streak >= 2) {
    const steal = allocTiles(room, p.team, 1, true);
    if (steal.length && room.board[steal[0]] === p.team) { caps.push(...steal); power = { kind: 'saaqa', by: p.name, team: p.team }; }
  }
  p.ws && p.ws.send(JSON.stringify({ t: 'correct', pts }));
  broadcast(room, { t: 'capture', team: p.team, tiles: caps, by: p.name, power, board: room.board, players: publicPlayers(room) });
  // اجتياح: every connected member of a team solved this round
  for (const t of ['A', 'B']) {
    const members = [...room.players.values()].filter(x => x.team === t && live(x));
    if (members.length && members.every(x => room.solved.has(x.id)) && !room['ijtiyah_' + t]) {
      room['ijtiyah_' + t] = true;
      const bonus = allocTiles(room, t, 1);
      if (bonus.length) broadcast(room, { t: 'capture', team: t, tiles: bonus, by: '', power: { kind: 'ijtiyah', team: t }, board: room.board, players: publicPlayers(room) });
    }
  }
  if ([...room.players.values()].filter(live).every(x => room.solved.has(x.id))) { clearTimeout(room.timer); endRound(room); }
}

function scheduleBots(room) {
  const n = room.round;
  for (const p of room.players.values()) {
    if (!p.bot) continue;
    if (Math.random() > p.skill) continue;
    const delay = room.rd.secs * 1000 * (0.3 + Math.random() * 0.55);
    setTimeout(() => {
      if (room.phase === 'round' && room.round === n && !room.solved.has(p.id)) handleSolve(room, p);
    }, delay);
  }
}

function fillBots(room, want) {
  let total = room.players.size;
  const names = BOT_NAMES.slice().sort(() => Math.random() - .5);
  const frames = ['bronze', 'silver', 'gold', 'violet', 'emerald'];
  for (let k = 0; total < want; k++, total++) {
    const id = 'b' + Math.random().toString(36).slice(2, 8);
    const nA = [...room.players.values()].filter(x => x.team === 'A').length;
    const nB = [...room.players.values()].filter(x => x.team === 'B').length;
    room.players.set(id, { id, name: names[k % names.length], team: nA <= nB ? 'A' : 'B', pts: 0, streak: 0, avatar: { frame: frames[R(3)] }, ws: null, bot: true, skill: 0.55 + Math.random() * 0.3 });
  }
}

function startMatch(entries) {
  const room = { code: makeCode(), players: new Map(), host: null, phase: 'lobby', round: 0, board: newBoard(), quick: true, cat: (entries[0] && entries[0].cat && CATS[entries[0].cat]) ? entries[0].cat : '' };
  rooms.set(room.code, room);
  entries.forEach(e => { joinRoom(e.ws, { name: e.name, avatar: e.avatar, pid: null }, room); });
  // fill with bots to at least 4 players, even count
  let total = room.players.size;
  fillBots(room, Math.max(4, total + (total % 2)));
  broadcast(room, { t: 'lobby', players: publicPlayers(room) });
  broadcast(room, { t: 'countdown', secs: Math.round(QM_COUNTDOWN_MS / 1000) });
  setTimeout(() => { if (room.phase === 'lobby' && [...room.players.values()].some(x => x.ws)) startGame(room); }, QM_COUNTDOWN_MS);
}

function matchTick() {
  for (let i = queue.length - 1; i >= 0; i--) if (!queue[i].ws || queue[i].ws.readyState !== 1) queue.splice(i, 1);
  if (queue.length) {
    const now = Date.now();
    if (queue.length >= 4 || (queue.length >= 2 && now - queue[0].since >= QM_FILL_MS) || (queue.length >= 1 && now - queue[0].since >= QM_FILL_MS)) {
      startMatch(queue.splice(0, 6));
    } else {
      for (const e of queue) e.ws.send(JSON.stringify({ t: 'queue', n: queue.length, waited: Math.floor((now - e.since) / 1000), fill: Math.round(QM_FILL_MS / 1000) }));
    }
  }
  const online = wss.clients.size;
  for (const c of wss.clients) if (c.readyState === 1 && !c._room) c.send(JSON.stringify({ t: 'online', n: online }));
}
setInterval(matchTick, 1000);

wss.on('connection', ws => {
  ws.send(JSON.stringify({ t: 'online', n: wss.clients.size }));
  ws.on('message', raw => {
    let msg; try { msg = JSON.parse(raw); } catch { return; }
    try {
      if (msg.t === 'create') {
        const room = { code: makeCode(), players: new Map(), host: null, phase: 'lobby', round: 0, board: newBoard(), cat: (msg.cat && CATS[msg.cat]) ? msg.cat : '' };
        rooms.set(room.code, room);
        joinRoom(ws, msg, room);
        room.host = ws._pid;
        ws.send(JSON.stringify({ t: 'host', code: room.code, you: ws._pid }));
      } else if (msg.t === 'tourney') {
        if (ws._room) return;
        const room = { code: makeCode(), players: new Map(), host: null, phase: 'lobby', round: 0, board: newBoard(), tour: { stage: 'qual', match: 1, scores: {}, qualified: [] }, cat: (msg.cat && CATS[msg.cat]) ? msg.cat : '' };
        rooms.set(room.code, room);
        joinRoom(ws, msg, room);
        fillBots(room, 4);
        broadcast(room, { t: 'lobby', players: publicPlayers(room) });
        broadcast(room, { t: 'tour', stage: 'start', match: 1, matches: TOUR_MATCHES, threshold: TOUR_THRESHOLD, scores: {}, players: publicPlayers(room) });
        broadcast(room, { t: 'countdown', secs: Math.round(QM_COUNTDOWN_MS / 1000) });
        setTimeout(() => { if (room.phase === 'lobby' && [...room.players.values()].some(x => x.ws)) startGame(room); }, QM_COUNTDOWN_MS);
      } else if (msg.t === 'quick') {
        if (ws._room) return;
        const i = queue.findIndex(e => e.ws === ws); if (i >= 0) queue.splice(i, 1);
        queue.push({ ws, name: String(msg.name || 'لاعب').slice(0, 20), avatar: msg.avatar || null, cat: (msg.cat && CATS[msg.cat]) ? msg.cat : '', since: Date.now() });
        ws.send(JSON.stringify({ t: 'queue', n: queue.length, waited: 0, fill: Math.round(QM_FILL_MS / 1000) }));
      } else if (msg.t === 'cancel') {
        const i = queue.findIndex(e => e.ws === ws); if (i >= 0) queue.splice(i, 1);
      } else if (msg.t === 'leave') {
        const room = ws._room; if (room) { const p = room.players.get(ws._pid); if (p) p.ws = null; ws._room = null; broadcast(room, { t: 'lobby', players: publicPlayers(room) }); maybeClose(room); }
      } else if (msg.t === 'join') {
        const room = rooms.get((msg.code || '').trim());
        if (!room) return ws.send(JSON.stringify({ t: 'err', msg: 'الكود ده مش موجود' }));
        if (room.players.size >= 20) return ws.send(JSON.stringify({ t: 'err', msg: 'الغرفة مليانة' }));
        joinRoom(ws, msg, room);
      } else if (msg.t === 'start') {
        const room = ws._room;
        if (!room || ws._pid !== room.host) return;
        if (room.players.size < 2) return ws.send(JSON.stringify({ t: 'err', msg: 'لازم لاعبين على الأقل' }));
        startGame(room);
      } else if (msg.t === 'answer') {
        const room = ws._room;
        if (!room || room.phase !== 'round' || msg.round !== room.round) return;
        const p = room.players.get(ws._pid);
        if (!p || room.solved.has(p.id)) return;
        if ((msg.word || '') === room.rd.word) handleSolve(room, p);
        else ws.send(JSON.stringify({ t: 'wrong' }));
      } else if (msg.t === 'rematch') {
        const room = ws._room;
        if (room && ws._pid === room.host && room.phase === 'end') { room.ijtiyah_A = room.ijtiyah_B = false; startGame(room); }
      }
    } catch (e) { console.error(e); }
  });
  ws.on('close', () => {
    const qi = queue.findIndex(e => e.ws === ws); if (qi >= 0) queue.splice(qi, 1);
    const room = ws._room;
    if (!room) return;
    const p = room.players.get(ws._pid);
    if (p) { p.ws = null; broadcast(room, { t: 'lobby', players: publicPlayers(room) }); }
    setTimeout(() => maybeClose(room), (room.quick ? 60 : 600) * 1000);
  });
});
function maybeClose(room) { if ([...room.players.values()].every(x => !x.ws)) { clearTimeout(room.timer); rooms.delete(room.code); } }

function joinRoom(ws, msg, room) {
  let p = msg.pid && room.players.get(msg.pid);
  if (!p) {
    const id = 'p' + Math.random().toString(36).slice(2, 9);
    const nA = [...room.players.values()].filter(x => x.team === 'A').length;
    const nB = [...room.players.values()].filter(x => x.team === 'B').length;
    p = { id, name: (msg.name || 'لاعب').slice(0, 20), team: nA <= nB ? 'A' : 'B', pts: 0, streak: 0, avatar: null, ws: null };
    room.players.set(id, p);
  }
  p.ws = ws; p.name = (msg.name || p.name).slice(0, 20); if (msg.avatar) p.avatar = msg.avatar;
  ws._room = room; ws._pid = p.id;
  ws.send(JSON.stringify({ t: 'joined', code: room.code, you: p.id, host: room.host, phase: room.phase, quick: !!room.quick, tour: !!room.tour, players: publicPlayers(room) }));
  broadcast(room, { t: 'lobby', players: publicPlayers(room) });
}

server.listen(PORT, () => console.log('معركة الكلمات v2 on :' + PORT));
