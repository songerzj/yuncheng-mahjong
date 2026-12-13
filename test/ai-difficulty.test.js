'use strict';

// ============ AI 难度（普通 / 困难）单测 ============
// 困难 = 引用《麻将概率助手电脑版》的牌效思维：向听数 + 有效进张 + 逐家点炮风险，
//        按运城扣点点点数规则（1/2 点不能胡、3/4/5 点只能自摸）加权。
// 普通 = 原有固定权重启发式，行为必须完全不变。

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const rules = require('../src/rules');
const shanten = require('../src/shanten');
const hard = require('../src/ai-hard');
const ai = require('../src/ai');
const { GameServer } = require('../src/game');
const { newServer, makeWs, send, lastOf, cleanupServer } = require('../lib/testutils');

const ROOT = path.join(__dirname, '..');
const NORMAL = { settings: { allowTing: false } };
const HARD = { settings: { allowTing: false, aiDifficulty: 'hard' } };

function makeGame(overrides = {}) {
  return Object.assign(
    {
      drawnTile: null,
      lastAction: null,
      tingSeats: [],
      hands: [[]],
      melds: [[]],
      discards: [[], [], [], []],
      goldTile: null,
      shangjinCount: [0, 0, 0, 0],
    },
    overrides
  );
}

const FOUR_MELDS = ['w1', 'w2', 'w3', 'w4', 'w5', 'w6', 'w7', 'w8', 'w9', 't1', 't2', 't3'];

// ============ 1. 向听内核 ============

test('向听数：和牌 -1、听牌 0，且与 rules.isTing 完全一致（随机 80 手）', () => {
  const win = FOUR_MELDS.concat(['b1', 'b1']);
  assert.equal(rules.checkHu(win), true);
  assert.equal(shanten.shanten(win, []), -1);

  const ten = FOUR_MELDS.concat(['b1']);
  assert.deepEqual(rules.isTing(ten, []), ['b1']);
  assert.equal(shanten.shanten(ten, []), 0);
  assert.deepEqual(shanten.improvingTiles(ten, []), ['b1']);

  const tiles = rules.createTiles();
  for (let k = 0; k < 80; k++) {
    const pool = tiles.slice();
    const h = [];
    for (let i = 0; i < 13; i++) {
      const j = Math.floor(Math.random() * pool.length);
      h.push(pool.splice(j, 1)[0]);
    }
    const s = shanten.shanten(h, []);
    assert.equal(s === 0, rules.isTing(h, []).length > 0, `第 ${k} 手向听/听口不一致：${h.join(' ')}`);
  }
});

test('向听数：七对与十三幺两条支线生效', () => {
  const sixPairs = ['w1', 'w1', 'w2', 'w2', 't3', 't3', 't5', 't5', 'b7', 'b7', 'e', 'e', 'z'];
  assert.equal(shanten.shanten(sixPairs, []), 0, '六对 + 单张 = 听牌（七对支线）');
  const kokushi = ['w1', 'w9', 't1', 't9', 'b1', 'b9', 'e', 's', 'x', 'n', 'z', 'f', 'p'];
  assert.equal(shanten.shanten(kokushi, []), 0, '十三幺 13 种齐 = 听牌');
  assert.equal(shanten.improvingTiles(kokushi, []).length, 13);
});

test('进张权重按运城点数规则：1/2 点无效、3/4/5 点半权、6+ 点全权且随点数递增', () => {
  assert.equal(hard.winWeight('w1'), 0);
  assert.equal(hard.winWeight('w2'), 0);
  assert.equal(hard.winWeight('w4'), 0.5 * 1.2);
  assert.ok(hard.winWeight('w9') > hard.winWeight('w6'));
  assert.equal(hard.winWeight('e'), 1.5, '字牌 10 点可点炮，收益最高');
});

// ============ 2. 困难策略 vs 普通策略 ============

test('困难按点数加权选牌：普通打 b9，困难打 b5（保留 9 点听口）', () => {
  const hand = FOUR_MELDS.concat(['b5', 'b9']);
  const g = makeGame({ hands: [hand] });
  assert.equal(ai.chooseDiscard(hand, g, NORMAL, 0), 'b9', '普通难度保持原有行为');
  assert.equal(ai.chooseDiscard(hand, g, HARD, 0), 'b5', '困难难度保留高点数听口');

  const scores = hard.scoreDiscards(hand, g, 0);
  const b5 = scores.find((x) => x.tile === 'b5');
  const b9 = scores.find((x) => x.tile === 'b9');
  assert.equal(b5.shanten, 0);
  assert.equal(b9.shanten, 0);
  assert.ok(b5.weighted > b9.weighted, '弃 b5 后听 9 点，加权进张应更高');
});

test('困难公平概率防守（零透视）：对手报听时结合两面/嵌张/筋牌/壁牌避险，绝不偷看对手暗手牌', () => {
  const hand = FOUR_MELDS.concat(['b8', 'b9']);
  const oppWaitB8 = FOUR_MELDS.concat(['b8']);
  const oppWaitW9 = FOUR_MELDS.concat(['w9']);
  const noTing = makeGame({ hands: [hand, oppWaitB8], tingSeats: [] });
  const withTingA = makeGame({ hands: [hand, oppWaitB8], tingSeats: [1] });
  const withTingB = makeGame({ hands: [hand, oppWaitW9], tingSeats: [1] });

  assert.equal(ai.chooseDiscard(hand, noTing, HARD, 0), 'b8', '无人报听时按加权进张选牌（留 9 点打 8 点）');
  // 有人报听且无筋牌线索时：b8 同时受 67 两面与 79 嵌张威胁，b9 无嵌张更安全 → 改打 b9
  assert.equal(ai.chooseDiscard(hand, withTingA, HARD, 0), 'b9', '有人报听时优先打结构更安全的边九 b9');
  assert.ok(hard.discardRisk(withTingA, 0, 'b8') > hard.discardRisk(withTingA, 0, 'b9'));

  // 零暗牌透视证明：偷偷替换对手暗手牌（由听 b8 改为听 w9），风险评分与出牌决策分毫不差
  assert.equal(
    hard.discardRisk(withTingA, 0, 'b8'),
    hard.discardRisk(withTingB, 0, 'b8'),
    '禁止透视对手暗手牌：改变对手手牌不得影响风险值'
  );
  assert.equal(ai.chooseDiscard(hand, withTingB, HARD, 0), 'b9');

  // 筋牌推理：若报听对手牌河已打过 b5（5-8 筋牌），b8 两面威胁大幅下降，重新优于无筋 b9
  const withSuji58 = makeGame({ hands: [hand, oppWaitB8], tingSeats: [1], discards: [[], ['b5'], [], []] });
  assert.ok(hard.discardRisk(withSuji58, 0, 'b8') < hard.discardRisk(withSuji58, 0, 'b9'));
  assert.equal(ai.chooseDiscard(hand, withSuji58, HARD, 0), 'b8', '读出对手 5-8 筋牌后合理打出 b8');

  // 点数免疫与深巡弃和：≤5 点牌规则禁止点炮（风险=0）；自身 ≥2 向听面对报听对手高危生张时主动兜牌
  assert.equal(hard.fairKoudianThreat(withTingA, 0, 'b5'), 0, '≤5 点牌点炮威胁恒为 0');
  const farHand = ['w1', 'w4', 'w8', 't2', 't6', 't9', 'b3', 'b7', 'e', 's', 'x', 'n', 'z', 'f'];
  const farGame = makeGame({ hands: [farHand, oppWaitB8], tingSeats: [1], discards: [[], ['e'], [], []] });
  const foldPick = ai.chooseDiscard(farHand, farGame, HARD, 0);
  assert.ok(hard.fairKoudianThreat(farGame, 0, foldPick) <= 10, `2+ 向听面对报听应优先兜打安全牌，实际打出 ${foldPick}`);
});

test('现物（对手已打过同牌）是强安全线索，但不压过明显更多的胡牌机会', () => {
  const hand = FOUR_MELDS.concat(['b5', 'b9']);
  const g = makeGame({ hands: [hand], discards: [[], ['b9'], [], []] });
  assert.ok(hard.discardRisk(g, 0, 'b9') < hard.discardRisk(g, 0, 'b5'));
  assert.equal(ai.chooseDiscard(hand, g, HARD, 0), 'b5', '弱安全线索不应翻转牌效排序');
});

test('普通难度行为完全不变；困难难度在任意手牌都能给出合法弃牌（不卡死）', () => {
  assert.equal(ai.isHard(NORMAL), false);
  assert.equal(ai.isHard(HARD), true);
  assert.equal(ai.isHard({ settings: {} }), false);
  assert.equal(ai.isHard(null), false);

  const tiles = rules.createTiles();
  for (let k = 0; k < 30; k++) {
    const pool = tiles.slice();
    const h = [];
    for (let i = 0; i < 14; i++) {
      const j = Math.floor(Math.random() * pool.length);
      h.push(pool.splice(j, 1)[0]);
    }
    const g = makeGame({ hands: [h] });
    assert.equal(ai.chooseDiscard(h, g, NORMAL, 0), ai.chooseDiscardNormal(h, g, NORMAL, 0));
    const picked = ai.chooseDiscard(h, g, HARD, 0);
    assert.ok(h.includes(picked), `困难难度返回了不在手牌中的牌：${picked}`);
  }
});

test('困难策略无有效解时回退普通策略', () => {
  assert.equal(hard.chooseDiscard([], makeGame(), 0), null);
  assert.equal(hard.chooseDiscard(['w1'], makeGame(), 0), null);
  const hand = FOUR_MELDS.concat(['w1', 'w2']); // 低点牌，进张加权可能为 0
  const g = makeGame({ hands: [hand] });
  assert.ok(hand.includes(ai.chooseDiscard(hand, g, HARD, 0)));
});

// ============ 3. 红中 / 贴金也能吃到困难难度 ============

test('红中困难：全阶段带癞子向听与进张选牌（早中期不回退、不拆两面搭子，绝不打红中）', () => {
  const hand = FOUR_MELDS.concat(['b5', rules.HONG_ZHONG]);
  const g = makeGame({ hands: [hand] });
  assert.ok(hard.chooseHongZhongDiscard(g, 0), '有听口时应给出困难解');
  const srv = Object.create(GameServer.prototype);
  const picked = srv._chooseHongZhongDiscard(g, HARD, 0);
  assert.notEqual(picked, rules.HONG_ZHONG);
  assert.ok(hand.includes(picked));
  const normalPicked = srv._chooseHongZhongDiscard(g, NORMAL, 0);
  assert.ok(hand.includes(normalPicked));

  // 早中期（2 向听，无直接听口）：含 w2-w3 优质两面搭子与孤张 t5，普通档按牌序误拆 w2，困难档不回退并保留两面打孤张
  const earlyHz = ['w2', 'w3', 'w7', 'w7', 't5', 't8', 't9', 'b2', 'b3', 'b6', 'b6', 'b8', 'b8', 'z0'];
  const gEarly = makeGame({ hands: [earlyHz] });
  assert.equal(srv._chooseHongZhongDiscard(gEarly, NORMAL, 0), 'w2', '普通档按静态单张牌序拆掉 w2');
  const hardEarlyPick = hard.chooseHongZhongDiscard(gEarly, 0);
  assert.ok(hardEarlyPick !== null, '困难档早中期由带癞子向听内核直接接管，不再回退 null');
  assert.equal(hardEarlyPick, 't5', '困难档保留 w2-w3 两面与 b8-b9 边张，精准打出孤张 t5');
});

test('贴金困难：全阶段带癞子向听选牌、七对/清一色做牌意识与公平防守', () => {
  const gold = 'b3';
  const hand = FOUR_MELDS.concat(['b5', gold]);
  const g = makeGame({ hands: [hand], goldTile: gold });
  assert.ok(hard.chooseTieJinDiscard(g, 0), '有听口时应给出困难解');
  const srv = Object.create(GameServer.prototype);
  const picked = srv._chooseTieJinDiscard(g, HARD, 0);
  assert.notEqual(picked, gold);
  assert.ok(hand.includes(picked));

  // 贴金早中期不回退：保留顺子搭子，优先打孤张字牌
  const earlyTj = ['w2', 'w3', 'w6', 'w7', 't3', 't4', 'b5', 'b6', 'b8', 'b8', 'e', 's', 'f', gold];
  const gTjEarly = makeGame({ hands: [earlyTj], goldTile: gold });
  const tjPick = hard.chooseTieJinDiscard(gTjEarly, 0);
  assert.ok(['e', 's', 'f'].includes(tjPick), `贴金早中期应优先打孤张字牌而非拆搭子，实际 ${tjPick}`);

  // 扣点点大牌意识：七小对 5 对 + 废单张 w1（1 点不可胡）+ 高点单张 b9 → 必先打废单张 w1
  const qiduiHand = ['w3', 'w3', 'w5', 'w5', 't4', 't4', 't7', 't7', 'b6', 'b6', 'w1', 'b9', 'e', 'z'];
  const gQidui = makeGame({ hands: [qiduiHand] });
  assert.equal(ai.chooseDiscard(qiduiHand, gQidui, HARD, 0), 'w1', '七对射程内优先淘汰永远无法胡牌的 1 点废单张');

  // 扣点点清一色做牌意识：开启清一色且万字已达 11 张时，优先淘汰杂色单搭而非万字
  const flushRoom = { settings: { allowTing: true, aiDifficulty: 'hard', enableQingYiSe: true, qingYiSeMult: 4 } };
  const flushHand = ['w1', 'w2', 'w3', 'w4', 'w5', 'w6', 'w7', 'w7', 'w8', 'w9', 'w9', 't4', 'b8', 'e'];
  const gFlush = makeGame({ hands: [flushHand] });
  assert.ok(['e', 't4', 'b8'].includes(ai.chooseDiscard(flushHand, gFlush, flushRoom, 0)));
});

// ============ 4. 房间设置：校验 / 归一化 / 下发 ============

test('_validateSettings 三种玩法均归一化 aiDifficulty，非法值回落普通', () => {
  const validate = (s) => GameServer.prototype._validateSettings.call({}, s);
  for (const variant of ['koudian', 'hongzhong', 'tiejin']) {
    assert.equal(validate({ totalRounds: 4, variant, aiDifficulty: 'hard' }).aiDifficulty, 'hard');
    assert.equal(validate({ totalRounds: 4, variant }).aiDifficulty, 'normal', '旧客户端缺省 = 普通');
    assert.equal(validate({ totalRounds: 4, variant, aiDifficulty: 'impossible' }).aiDifficulty, 'normal');
  }
});

test('端到端：建房透传困难难度，房间列表与房间状态都带上 aiDifficulty', () => {
  const srv = newServer();
  try {
    const wa = makeWs();
    srv.handleConnection(wa);
    send(wa, { type: 'join_lobby', name: '房主' });
    send(wa, { type: 'create_room', settings: { totalRounds: 4, aiFill: true, aiDifficulty: 'hard' } });
    const room = [...srv.rooms.values()][0];
    assert.equal(room.settings.aiDifficulty, 'hard');

    const wb = makeWs();
    srv.handleConnection(wb);
    send(wb, { type: 'join_lobby', name: '路人' });
    const lobby = lastOf(wb, 'lobby_state');
    assert.equal(lobby.rooms[0].settings.aiDifficulty, 'hard');
    const roomState = lastOf(wa, 'room_state');
    assert.equal(roomState.room.settings.aiDifficulty, 'hard');
  } finally {
    cleanupServer(srv);
  }
});

// ============ 5. 前端：难度选择器 ============

function createFrontendEnv() {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const dom = new JSDOM(html, { url: 'http://localhost:3100/', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  window.SpeechSynthesisUtterance = class { constructor(t) { this.text = t; } };
  window.speechSynthesis = { getVoices: () => [], speak() {}, cancel() {}, addEventListener() {}, removeEventListener() {} };
  window.fetch = () => Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
  window.Audio = class { constructor(src) { this.src = src; } play() { return Promise.resolve(); } };
  window.WebSocket = class {
    constructor(url) { this.url = url; this.readyState = 1; this.sent = []; window.__lastWs = this; }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() {}
  };
  window.eval(appJs);
  return dom;
}

test('前端建房弹窗：默认普通，切到困难后 create_room 透传 aiDifficulty', () => {
  const dom = createFrontendEnv();
  try {
    const doc = dom.window.document;
    const seg = doc.querySelector('#seg-ai-difficulty');
    assert.ok(seg, '建房弹窗应有 AI 难度选择器');
    const btns = [...seg.querySelectorAll('.seg-item')];
    assert.deepEqual(btns.map((b) => b.dataset.value), ['normal', 'hard']);
    assert.ok(btns[0].classList.contains('active'), '默认选中普通');

    doc.querySelector('#create-confirm').click();
    const first = dom.window.__lastWs.sent.find((m) => m.type === 'create_room');
    assert.equal(first.settings.aiDifficulty, 'normal');

    btns[1].click();
    assert.ok(btns[1].classList.contains('active'));
    doc.querySelector('#create-confirm').click();
    const msgs = dom.window.__lastWs.sent.filter((m) => m.type === 'create_room');
    assert.equal(msgs.length, 2);
    assert.equal(msgs[1].settings.aiDifficulty, 'hard');
  } finally {
    dom.window.close();
  }
});
