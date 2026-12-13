'use strict';

/**
 * 全量审查修复回归测试：
 * 1. P0 未报听禁止绕过提示直发 hu 自摸
 * 2. P0 十三幺全链路（checkHu / isTing / canDeclareTing136 / 真实对局报听+胡牌 / 倍数开关与加算模型）
 * 3. P0 贴金与红中一炮多响的历史战绩 isWin 胜负统计正确
 * 4. P0 前端 DOM XSS 防护（牌桌轮次提示与三玩法结算弹窗昵称转义）
 * 5. P1 红中一炮多响（多人抢杠胡）：全体赢家手牌 14 张完整展示 + 逆时针首响坐庄
 * 6. P1 会话 Token 续期不泄漏、改密吊销旧 Token 并给当前连接轮换新 Token、并发上限淘汰
 * 7. P1 friends.json 原子写与损坏备份
 * 8. P1 红中 z0 出牌语音播报「红中」（非「0筒」）+ 一炮多响含真人正常播报
 * 9. P2 WebRTC 同座位换人回收旧连接、在线改昵称同步房间/大厅、普通 AI 优先打孤张字牌、4 困难 AI 自博弈不振荡校准
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kd-audit-fix-'));
process.env.KD_DATA_DIR = tmpDir;

const ROOT = path.join(__dirname, '..');
const rules = require('../src/rules');
const ai = require('../src/ai');
const aiJournal = require('../src/ai-journal');
const calibration = require('../src/ai-calibration');
const users = require('../src/users');
const { makeWs, send, lastOf, newServer, cleanupServer } = require('../lib/testutils');

const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');

function createFrontendDom() {
  const dom = new JSDOM(html, {
    url: 'https://localhost:3443/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  window.localStorage.setItem('kd.voice', 'male');
  const ttsTexts = [];
  const closedPcs = [];
  window.SpeechSynthesisUtterance = class { constructor(t) { this.text = t; } };
  window.speechSynthesis = { getVoices: () => [], speak() {}, cancel() {}, addEventListener() {}, removeEventListener() {} };
  window.fetch = (url) => {
    const u = String(url);
    if (u.startsWith('/api/tts/audio')) {
      const params = new URLSearchParams(u.split('?')[1] || '');
      ttsTexts.push(params.get('text'));
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ url: '/tts/male/mock.mp3' }) });
  };
  window.Audio = class { constructor(src) { this.src = src; } play() { return Promise.resolve(); } pause() {} };
  window.RTCPeerConnection = class {
    constructor() { this.closed = false; this.tracks = []; }
    addTrack(t) { this.tracks.push(t); }
    async createOffer() { return { type: 'offer', sdp: 'o' }; }
    async createAnswer() { return { type: 'answer', sdp: 'a' }; }
    async setLocalDescription(d) { this.localDescription = d; }
    async setRemoteDescription(d) { this.remoteDescription = d; }
    async addIceCandidate() {}
    close() { this.closed = true; closedPcs.push(this); }
  };
  Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
  window.navigator.mediaDevices = {
    getUserMedia: async () => ({
      getTracks: () => [{ stop() {} }],
    }),
  };
  window.WebSocket = class {
    constructor(url) { this.url = url; this.readyState = 1; this.sent = []; window.__lastWs = this; }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() {}
  };
  window.eval(appJs);
  return { dom, window, document: window.document, ttsTexts, closedPcs, get ws() { return window.__lastWs; } };
}

test('P0-1：扣点点未报听玩家直发 hu 自摸被服务端拒绝，报听后可正常自摸胡', () => {
  const srv = newServer();
  try {
    const ws = makeWs();
    srv.handleConnection(ws);
    send(ws, { type: 'join_lobby', name: '甲' });
    send(ws, { type: 'create_room', settings: { totalRounds: 4, variant: 'koudian', aiFill: true } });
    const room = [...srv.rooms.values()][0];
    send(ws, { type: 'start_game' });
    for (const t of room.timers.values()) clearTimeout(t);
    room.timers.clear();

    const g = room.game;
    g.turn = 0;
    g.stage = 'draw';
    g.tingSeats = [];
    g.hands[0] = ['t1', 't1', 't2', 't2', 't3', 't3', 'w4', 'w4', 'w5', 'w5', 'b6', 'b6', 'b7', 'b7'];
    g.melds[0] = [];
    g.drawnTile = 'b7';

    send(ws, { type: 'hu' });
    const err = lastOf(ws, 'error');
    assert.ok(err && /未报听/.test(err.message), '未报听直发 hu 必须被拒');
    assert.equal(g.winners, null, '不得产生胡牌结算');

    // 已报听后同一手牌可合法自摸胡
    g.tingSeats = [0];
    send(ws, { type: 'hu' });
    assert.ok(g.winners && g.winners.type === 'hu' && g.winners.winnerSeat === 0, '报听后可合法自摸胡');
  } finally {
    cleanupServer(srv);
  }
});

test('P0-2：十三幺全链路可报听、点炮胡、自摸胡，且倍数开关与加算加番准确生效', () => {
  const yao13 = ['w1', 'w9', 't1', 't9', 'b1', 'b9', 'e', 's', 'x', 'n', 'z', 'f', 'p'];
  const yao14 = [...yao13, 'z'];
  assert.equal(rules.checkHu(yao14), true, 'checkHu 应识别十三幺');
  assert.equal(rules.isTing(yao13).length, 13, '十三幺十三面听应返回 13 张幺九');
  assert.equal(rules.canDeclareTing136([...yao13, 'w5']), true, '含非幺九杂牌时打出杂牌可报听十三幺');

  // 倍数开关：关闭时按 1 倍平胡，开启时按配置倍数
  const offRes = rules.calcMultiplier136(yao14, { winType: 'zimo', melds: [] }, { shisanyao: { enabled: false, mult: 8 } }, true);
  assert.equal(offRes.mult, 1);
  assert.deepEqual(offRes.names, ['平胡']);
  const onRes = rules.calcMultiplier136(yao14, { winType: 'zimo', melds: [] }, { shisanyao: { enabled: true, mult: 8 } }, true);
  assert.equal(onRes.mult, 8);
  assert.deepEqual(onRes.names, ['十三幺']);

  // 加算模型：十三幺给 +60 固定加番
  const addRes = rules.calcAddPoints136(yao14, { winType: 'zimo', melds: [] }, {});
  assert.equal(addRes.add, 60);
  assert.deepEqual(addRes.names, ['十三幺']);

  // 真实对局：玩家报听十三幺并自摸胡
  const srv = newServer();
  try {
    const ws = makeWs();
    srv.handleConnection(ws);
    send(ws, { type: 'join_lobby', name: '国士' });
    send(ws, { type: 'create_room', settings: { totalRounds: 4, variant: 'koudian', aiFill: true, enableShiSanYao: true, shiSanYaoMult: 8 } });
    const room = [...srv.rooms.values()][0];
    send(ws, { type: 'start_game' });
    for (const t of room.timers.values()) clearTimeout(t);
    room.timers.clear();

    const g = room.game;
    g.turn = 0;
    g.stage = 'draw';
    g.tingSeats = [];
    g.hands[0] = [...yao13, 'w5'];
    g.melds[0] = [];
    g.drawnTile = 'w5';
    send(ws, { type: 'ting', tile: 'w5' });
    assert.ok(g.tingSeats.includes(0), '十三幺听牌应成功报听');

    // 轮回到 0 号位摸到红中自摸
    for (const t of room.timers.values()) clearTimeout(t);
    room.timers.clear();
    g.turn = 0;
    g.stage = 'draw';
    g.hands[0] = [...yao13, 'z'];
    g.drawnTile = 'z';
    send(ws, { type: 'hu' });
    assert.ok(g.winners && g.winners.type === 'hu');
    assert.equal(g.winners.mult, 8);
    assert.ok(g.winners.multNames.includes('十三幺'));
  } finally {
    cleanupServer(srv);
  }
});

test('P0-3 & P1-6：贴金赢家历史记录 isWin 为 true；红中一炮多响双赢家均记胜、均展示 14 张手牌且逆时针首响坐庄', async () => {
  // 1) 贴金历史战绩 isWin
  const srvTj = newServer();
  try {
    const ws = makeWs();
    srvTj.handleConnection(ws);
    send(ws, { type: 'register', username: 'tj_win_u', password: 'password123', name: '贴金赢家' });
    const tok = lastOf(ws, 'registered').token;
    send(ws, { type: 'join_lobby', name: '贴金赢家', token: tok });
    send(ws, { type: 'create_room', settings: { totalRounds: 4, variant: 'tiejin', aiFill: true } });
    const room = [...srvTj.rooms.values()][0];
    send(ws, { type: 'start_game' });
    for (const t of room.timers.values()) clearTimeout(t);
    room.timers.clear();
    const g = room.game;
    g.goldTile = 'w9';
    g.shangjinCount = [1, 0, 0, 0];
    g.turn = 0;
    g.stage = 'draw';
    g.drawnTile = 'b7';
    g.hands[0] = ['t1', 't1', 't2', 't2', 't3', 't3', 'w4', 'w4', 'w5', 'w5', 'b6', 'b6', 'b7', 'b7'];
    g.melds[0] = [];
    send(ws, { type: 'hu' });
    await users.flush();
    const stats = users.getUserStats('tj_win_u');
    assert.equal(stats.wins, 1, '贴金赢家战绩应计为 1 胜');
    assert.equal(stats.losses, 0, '贴金赢家不得误计为负场');
    assert.equal(stats.winRate, 1);
  } finally {
    cleanupServer(srvTj);
  }

  // 2) 红中一炮多响：seat 2 补杠 w5，seat 3（逆时针首响）与 seat 1（次响）同时抢杠胡
  const srvHz = newServer();
  try {
    const wss = [makeWs(), makeWs(), makeWs(), makeWs()];
    const tokens = [];
    wss.forEach((ws, i) => {
      srvHz.handleConnection(ws);
      send(ws, { type: 'register', username: `hz_m_${i}`, password: 'password123', name: `红中${i}` });
      const tok = lastOf(ws, 'registered').token;
      tokens.push(tok);
      send(ws, { type: 'join_lobby', name: `红中${i}`, token: tok });
    });
    send(wss[0], { type: 'create_room', settings: { totalRounds: 4, variant: 'hongzhong', aiFill: false, zhaMa: 0 } });
    const room = [...srvHz.rooms.values()][0];
    for (let i = 1; i < 4; i++) send(wss[i], { type: 'join_room', roomId: room.id });
    send(wss[0], { type: 'start_game' });

    const g = room.game;
    const tingW5 = ['w6', 'w6', 'w6', 'w7', 'w8', 'w9', 't1', 't1', 't1', 't2', 't3', 't4', 'z0'];
    const plain13 = ['b1', 'b1', 'b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7', 'b8', 'b9', 't2', 't2'];
    // seat 2 补杠 w5；逆时针顺序应为 seat 3 -> seat 0 -> seat 1
    g.melds = [[], [], [{ type: 'peng', tile: 'w5', tiles: ['w5', 'w5', 'w5'] }], []];
    g.hands[0] = plain13.slice();
    g.hands[1] = tingW5.slice();
    g.hands[2] = ['w5', 'w1', 'w2', 'w3', 'w4', 'w6', 'w7', 'w8', 't1', 't1', 't1', 't2'];
    g.hands[3] = tingW5.slice();
    g.turn = 2;
    g.stage = 'draw';
    g.drawnTile = 't2';

    send(wss[2], { type: 'gang', tile: 'w5', gangType: 'bugang' });
    assert.ok(g.pending && g.pending.type === 'qianggang');
    assert.deepEqual(g.pending.responders.map((r) => r.seat), [3, 1], '抢杠响应顺序按逆时针排列（3 在前，1 在后）');

    send(wss[1], { type: 'hu' });
    send(wss[3], { type: 'hu' });
    assert.ok(g.winners && g.winners.type === 'hu');
    assert.equal(room.lastWinner, 3, '一炮多响下一局由逆时针首响（seat 3）坐庄，而非座位号顺序');
    assert.equal(g.winners.hands[3].hand.length, 14, '首响赢家结算手牌应补齐为 14 张');
    assert.equal(g.winners.hands[1].hand.length, 14, '次响赢家结算手牌也应补齐为 14 张');

    await users.flush();
    assert.equal(users.getUserStats('hz_m_3').wins, 1, '首响赢家历史记录 isWin 为 true');
    assert.equal(users.getUserStats('hz_m_1').wins, 1, '次响赢家历史记录 isWin 也为 true');
    assert.equal(users.getUserStats('hz_m_2').wins, 0, '被抢杠者为负');
  } finally {
    cleanupServer(srvHz);
  }
});

test('P0-4 & P1-9 & P2-10：前端昵称 XSS 转义、红中 z0 播报「红中」及同座换人 WebRTC 连接回收', async () => {
  const env = createFrontendDom();
  try {
    const { window, document, ws, ttsTexts, closedPcs } = env;
    const xssName = '<img/src=x>';
    ws.onmessage({ data: JSON.stringify({ type: 'hello', playerId: 'me', secret: 'sec', name: '我' }) });
    ws.onmessage({
      data: JSON.stringify({
        type: 'room_state',
        room: {
          id: '8888',
          state: 'playing',
          roundNo: 1,
          roomType: 'public',
          ownerId: 'me',
          settings: { variant: 'hongzhong', totalRounds: 4, aiFill: false },
          players: [
            { seat: 0, id: 'me', name: '我', isAI: false, connected: true, score: 0, roundScore: 0 },
            { seat: 1, id: 's1', name: xssName, isAI: false, connected: true, score: 0, roundScore: 0 },
            { seat: 2, id: 's2', name: '<b>丙</b>', isAI: false, connected: true, score: 0, roundScore: 0 },
            { seat: 3, id: 's3', name: '丁', isAI: true, connected: true, score: 0, roundScore: 0 },
          ],
          logs: [],
          chat: [],
        },
      }),
    });

    // 1) 牌桌轮次提示 XSS 防护 + 基线帧
    const basePlayers = [0, 1, 2, 3].map((s) => ({
      seat: s,
      name: s === 1 ? xssName : s === 2 ? '<b>丙</b>' : 'P' + s,
      hand: s === 0 ? ['w1'] : null,
      handCount: 13,
      discards: [],
      melds: [],
      score: 0,
      roundScore: 0,
      connected: true,
      isAI: s === 3,
    }));
    ws.onmessage({
      data: JSON.stringify({
        type: 'game_state',
        game: { stage: 'draw', roundNo: 1, yourSeat: 0, turn: 1, wallCount: 50, players: basePlayers },
      }),
    });
    assert.equal(document.querySelectorAll('#table-wrap img').length, 0, '轮次提示不得解析恶意 <img> 标签');
    assert.match(document.querySelector('.turn-info').textContent, /<img\/src=x>/, '应作为纯文本安全展示');

    // 2) 红中打出 z0 时语音请求必须为「红中」而非「0筒」
    const afterDiscardPlayers = basePlayers.map((p) => (p.seat === 1 ? { ...p, discards: ['z0'] } : p));
    ws.onmessage({
      data: JSON.stringify({
        type: 'game_state',
        game: { stage: 'draw', roundNo: 1, yourSeat: 0, turn: 2, wallCount: 49, players: afterDiscardPlayers },
      }),
    });
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(ttsTexts, ['红中'], '打出 z0 必须播报「红中」而非「0筒」');

    // 3) 结算弹窗 XSS 防护（一炮多响双赢家标签 + 恶意昵称转义）
    ws.onmessage({
      data: JSON.stringify({
        type: 'settlement',
        result: {
          type: 'hu',
          variant: 'hongzhong',
          winType: 'qianggang',
          winnerSeat: 1,
          tile: 'w5',
          score: 6,
          winners: [
            { winnerSeat: 1, winType: 'qianggang', zmaMult: 1, zhaMaTiles: ['w1'], zhaMaCount: 1 },
            { winnerSeat: 2, winType: 'qianggang', zmaMult: 1, zhaMaTiles: ['w2'], zhaMaCount: 0 },
          ],
          payments: [],
          hands: basePlayers.map((p) => ({ seat: p.seat, name: p.name, hand: ['w1'], melds: [], roundScore: 0 })),
        },
      }),
    });
    assert.equal(document.querySelectorAll('#settle-content img').length, 0, '结算弹窗不得注入 <img>');
    const handBoldTexts = [...document.querySelectorAll('#settle-content .settle-hands .row > b')].map((el) => el.textContent);
    assert.ok(handBoldTexts[1].includes('（胡）') && handBoldTexts[2].includes('（胡）'), '一炮多响两位赢家均应标注（胡）');

    // 4) WebRTC 开启后 s1 座位换人，旧 RTCPeerConnection 自动关闭回收
    document.querySelector('#btn-voice').click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(closedPcs.length, 0);
    // s1 换成了新玩家「新乙」
    ws.onmessage({
      data: JSON.stringify({
        type: 'room_state',
        room: {
          id: '8888',
          state: 'waiting',
          roundNo: 1,
          roomType: 'public',
          ownerId: 'me',
          settings: { variant: 'hongzhong', totalRounds: 4, aiFill: false },
          players: [
            { seat: 0, id: 'me', name: '我', isAI: false, connected: true, score: 0, roundScore: 0 },
            { seat: 1, id: 's1', name: '新乙', isAI: false, connected: true, score: 0, roundScore: 0 },
            null,
            null,
          ],
          logs: [],
          chat: [],
        },
      }),
    });
    assert.ok(closedPcs.length >= 1, 's1 座位换人或 s2 离座后，旧 RTCPeerConnection 应被主动关闭回收');
  } finally {
    env.dom.window.close();
  }
});

test('P1-7 & P1-8 & P2-11：Token 续期与改密吊销、并发上限淘汰、friends.json 原子写与损坏备份、改昵称在线同步', async () => {
  const srv = newServer();
  try {
    const ws = makeWs();
    srv.handleConnection(ws);
    send(ws, { type: 'register', username: 'sec_u1', password: 'password123', name: '旧名字' });
    const tok1 = lastOf(ws, 'registered').token;

    // 1) Token 重登续期复用同一 token，不新造会话
    send(ws, { type: 'login', token: tok1 });
    const li = lastOf(ws, 'logged_in');
    assert.equal(li.token, tok1, 'token 重登应续期复用原 token');

    // 2) 进入大厅并创建房间后改昵称：在线玩家名、房间 ownerName 同步更新
    send(ws, { type: 'join_lobby', name: '旧名字', token: tok1 });
    send(ws, { type: 'create_room', settings: { totalRounds: 4, variant: 'koudian', aiFill: true } });
    const room = [...srv.rooms.values()][0];
    assert.equal(room.ownerName, '旧名字');
    send(ws, { type: 'change_name', name: '新名字', token: tok1 });
    assert.equal(lastOf(ws, 'change_name_result').ok, true);
    assert.equal(room.players[0].name, '新名字', '房间内在线玩家名应同步为新昵称');
    assert.equal(room.ownerName, '新名字', '房主改名后房间 ownerName 同步更新');

    // 3) 修改密码：旧 token 立即失效，同时给当前连接返回新 token
    send(ws, { type: 'change_password', oldPassword: 'password123', newPassword: 'newpassword9', token: tok1 });
    const cp = lastOf(ws, 'change_password_result');
    assert.equal(cp.ok, true);
    assert.ok(cp.token && cp.token !== tok1, '改密成功后应签发新 token');
    assert.equal(users.getUserByToken(tok1), null, '改密后旧 token 必须立即失效');
    assert.ok(users.getUserByToken(cp.token), '新签发 token 正常可用');

    // 4) 单用户超过 5 个并发 token 自动淘汰最早签发项
    const issued = [];
    for (let i = 0; i < 6; i++) issued.push(users.issueToken('sec_u1'));
    assert.equal(users.getUserByToken(issued[0]), null, '超出单用户并发上限的最旧 token 应被淘汰');
    assert.ok(users.getUserByToken(issued[5]), '最新签发 token 保持有效');

    // 5) friends.json 原子写与损坏备份
    users.registerUser('sec_u2', 'password123', '好友乙');
    users.sendFriendRequest('sec_u1', 'sec_u2');
    await users.flush();
    assert.equal(fs.existsSync(path.join(tmpDir, 'friends.json.tmp')), false, 'friends.json 原子写后不残留 .tmp');
    assert.ok(fs.existsSync(path.join(tmpDir, 'friends.json')));

    fs.writeFileSync(path.join(tmpDir, 'friends.json'), '{corrupt-friends!!!');
    users.initUsers();
    const backups = fs.readdirSync(tmpDir).filter((f) => f.startsWith('friends.json.corrupt-'));
    assert.equal(backups.length, 1, '损坏的 friends.json 应自动备份留档');
  } finally {
    cleanupServer(srv);
  }
});

test('P2-12：普通 AI 优先打出孤张字牌而非 1/9 边张；4 困难 AI 纯自博弈局不污染在线校准窗口', () => {
  // 1) 含孤张东风 e 与孤张 1 万 w1 时，普通 AI 应优先打无法成顺的孤张东风 e
  const hand = ['t2', 't3', 't4', 't6', 't7', 't8', 'b2', 'b3', 'b4', 'b6', 'b6', 'b6', 'w1', 'e'];
  const g = { discards: [[], [], [], []], tingSeats: [] };
  const picked = ai.chooseDiscardNormal(hand, g, { settings: {} }, 0);
  assert.equal(picked, 'e', '孤张字牌无法成顺，应先于 1/9 数牌打出');

  // 2) 4 座全为困难 AI 的房间：finishRound 写盘但不喂给在线校准窗口
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kd-4hard-'));
  try {
    aiJournal.configure({
      dir: logDir,
      enabled: false,
      calibration: { enabled: true, file: path.join(logDir, 'calib.json'), minRounds: 10 },
    });
    const room4Hard = {
      id: 'R4H',
      roundNo: 1,
      settings: { variant: 'koudian', aiDifficulty: 'hard' },
      players: [0, 1, 2, 3].map((s) => ({ seat: s, isAI: true, aiDifficulty: 'hard', roundScore: s === 0 ? 12 : -4 })),
      game: { winners: { type: 'hu', winnerSeat: 0, discarder: 1, winType: 'dianpao' } },
    };
    aiJournal.finishRound(room4Hard);
    assert.equal(calibration.windowSize(), 0, '4 困难 AI 纯自博弈样本不应进入在线校准窗口');
    calibration.configure({ enabled: false });
  } finally {
    fs.rmSync(logDir, { recursive: true, force: true });
  }
});

test.after(() => {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});
