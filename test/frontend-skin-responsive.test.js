'use strict';

// ============ 运城麻将：多皮肤主题、双端响应式抽屉、触屏上滑与桌面快捷键 jsdom 单测 ============

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');

function createEnv(opts = {}) {
  const { storedSkin = null, innerWidth = 1280, blockStorage = false } = opts;
  const dom = new JSDOM(html, {
    url: 'http://localhost:3100/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const { document } = window;

  Object.defineProperty(window, 'innerWidth', { value: innerWidth, writable: true, configurable: true });

  if (blockStorage) {
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        throw new window.DOMException('The operation is insecure.', 'SecurityError');
      },
    });
  } else if (storedSkin !== null) {
    window.localStorage.setItem('kd.skin', storedSkin);
  }

  window.SpeechSynthesisUtterance = class {
    constructor(text) { this.text = text; this.lang = ''; this.voice = null; }
  };
  window.speechSynthesis = {
    getVoices() { return [{ name: 'Microsoft Huihui - Chinese (Simplified, PRC)', lang: 'zh-CN' }]; },
    speak() {}, cancel() {}, addEventListener() {}, removeEventListener() {},
  };
  window.fetch = () => Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
  window.Audio = class { constructor(src) { this.src = src; } play() { return Promise.resolve(); } pause() {} };
  window.WebSocket = class {
    constructor(url) { this.url = url; this.readyState = 1; this.sent = []; window.__lastWs = this; }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() {}
  };

  window.eval(appJs);

  return { dom, window, document, get ws() { return window.__lastWs; } };
}

function broadcast(env, msg) {
  env.ws.onmessage({ data: JSON.stringify(msg) });
}

function enterPlayingRoom(env, opts = {}) {
  const { hand = ['w1', 'w2', 'w3'], newTile = null, tingHints = null, canDeclareTing = false } = opts;
  broadcast(env, { type: 'hello', playerId: 'p0', name: 'P0', secret: 'sec0' });
  broadcast(env, {
    type: 'room_state',
    room: {
      id: '8888',
      ownerId: 'p0',
      state: 'playing',
      roundNo: 1,
      players: [0, 1, 2, 3].map((seat) => ({
        id: 'p' + seat,
        seat,
        name: 'P' + seat,
        score: 0,
        roundScore: 0,
        connected: true,
        isAI: seat > 0,
      })),
      settings: { variant: 'koudian', totalRounds: 4, aiFill: true },
      logs: [],
      chat: [],
    },
  });
  const players = [0, 1, 2, 3].map((seat) => ({
    seat,
    name: 'P' + seat,
    hand: seat === 0 ? hand : [],
    handCount: seat === 0 ? hand.length : 13,
    discards: seat === 1 ? ['w1', 't9'] : [],
    melds: [],
    score: 0,
    roundScore: 0,
    connected: true,
    isAI: seat > 0,
    isDealer: seat === 0,
    ting: false,
    hosted: false,
  }));
  const game = {
    stage: 'playing',
    roundNo: 1,
    yourSeat: 0,
    turn: 0,
    isDrawTurn: true,
    wallCount: 68,
    newTile,
    players,
  };
  if (tingHints) game.tingHints = tingHints;
  broadcast(env, { type: 'game_state', game });
  broadcast(env, {
    type: 'action_prompt',
    prompt: { type: 'draw', actions: ['play'], gangOptions: [], canHu: false, canDeclareTing },
  });
}

// ---------- 1. 多皮肤主题系统 ----------
test('主题皮肤：默认翡翠雀馆(jade)，大厅切换 4 套皮肤即时更新 data-skin、theme-color 并持久化', () => {
  const env = createEnv();
  const root = env.document.documentElement;
  const meta = env.document.querySelector('#meta-theme-color');

  assert.equal(root.getAttribute('data-skin'), 'jade');
  assert.equal(meta.getAttribute('content'), '#0b5d3e');

  const expectedColors = {
    jade: '#0b5d3e',
    palace: '#6e1610',
    ink: '#ded9cc',
    obsidian: '#151821',
  };

  for (const skin of ['palace', 'ink', 'obsidian', 'jade']) {
    const btn = env.document.querySelector(`#seg-skin [data-skin-id="${skin}"]`);
    assert.ok(btn, `存在大厅皮肤按钮 ${skin}`);
    btn.click();
    assert.equal(root.getAttribute('data-skin'), skin);
    assert.equal(meta.getAttribute('content'), expectedColors[skin]);
    assert.equal(env.window.localStorage.getItem('kd.skin'), skin);
    assert.ok(btn.classList.contains('active'));
    assert.ok(env.document.querySelector(`#modal-skin-picker [data-skin-id="${skin}"]`).classList.contains('active'));
  }
});

test('主题皮肤：自动恢复已保存皮肤，非法值回退 jade，禁用 localStorage 时不崩溃', () => {
  const envSaved = createEnv({ storedSkin: 'obsidian' });
  assert.equal(envSaved.document.documentElement.getAttribute('data-skin'), 'obsidian');
  assert.ok(envSaved.document.querySelector('#seg-skin [data-skin-id="obsidian"]').classList.contains('active'));

  const envInvalid = createEnv({ storedSkin: 'nonexistent-skin' });
  assert.equal(envInvalid.document.documentElement.getAttribute('data-skin'), 'jade');

  const envBlocked = createEnv({ blockStorage: true });
  envBlocked.document.querySelector('#seg-skin [data-skin-id="palace"]').click();
  assert.equal(envBlocked.document.documentElement.getAttribute('data-skin'), 'palace');
});

// ---------- 2. 牌桌内外观与操作偏好弹窗双向同步 ----------
test('牌桌内偏好弹窗：对局中随时切换皮肤、语音播报、音效与单击直出，与大厅/顶栏完全双向同步', () => {
  const env = createEnv();
  enterPlayingRoom(env, { hand: ['w1', 'w2', 'w3'] });

  // 先选中一张手牌
  env.document.querySelectorAll('#table-wrap .hand-tiles .tile.discardable')[0].click();
  assert.equal(env.document.querySelectorAll('#table-wrap .hand-tiles .tile.selected').length, 1);

  // 打开偏好弹窗
  const btnPref = env.document.querySelector('#btn-pref');
  assert.ok(btnPref, '房间顶栏存在外观设置按钮');
  btnPref.click();
  assert.ok(!env.document.querySelector('#pref-modal').classList.contains('hidden'));

  // 1) 弹窗内切水墨宣纸皮肤 -> 同步到大厅选择器
  env.document.querySelector('#modal-skin-picker [data-skin-id="ink"]').click();
  assert.equal(env.document.documentElement.getAttribute('data-skin'), 'ink');
  assert.ok(env.document.querySelector('#seg-skin [data-skin-id="ink"]').classList.contains('active'));

  // 2) 弹窗内切女声 -> 同步到大厅 #seg-voice 与 localStorage
  env.document.querySelector('#seg-voice-modal [data-value="female"]').click();
  assert.equal(env.window.localStorage.getItem('kd.voice'), 'female');
  assert.ok(env.document.querySelector('#seg-voice [data-value="female"]').classList.contains('active'));

  // 3) 弹窗内关闭音效 -> 顶栏 #btn-sfx 同步关闭
  const sfxChk = env.document.querySelector('#opt-sfx-modal');
  assert.equal(sfxChk.checked, true);
  sfxChk.click();
  assert.equal(env.window.localStorage.getItem('kd.sfx'), 'off');
  assert.equal(env.document.querySelector('#btn-sfx').classList.contains('sfx-on'), false);
  assert.equal(env.document.querySelector('#btn-sfx').textContent, '音效');

  // 4) 弹窗内开启「单击直接出牌」-> 清除已有选中态、同步大厅开关、更新操作引导文案
  const tapModalChk = env.document.querySelector('#opt-tap-discard-modal');
  tapModalChk.click();
  assert.equal(env.window.localStorage.getItem('kd.tapToDiscard'), '1');
  assert.equal(env.document.querySelector('#opt-tap-discard').checked, true);
  assert.equal(env.document.querySelectorAll('#table-wrap .hand-tiles .tile.selected').length, 0);
  assert.equal(env.document.querySelector('#action-bar .countdown').textContent, '点击手牌出牌');

  // 关闭按钮可收起弹窗
  env.document.querySelector('#pref-close').click();
  assert.ok(env.document.querySelector('#pref-modal').classList.contains('hidden'));
});

// ---------- 3. 移动端侧栏抽屉与未读聊天角标 ----------
test('移动端抽屉与未读角标：收起时收到他人聊天累加红点，点开自动跳到聊天页并清零', () => {
  const env = createEnv({ innerWidth: 390 });
  enterPlayingRoom(env);

  const panel = env.document.querySelector('#side-panel');
  const backdrop = env.document.querySelector('#side-drawer-backdrop');
  assert.equal(panel.classList.contains('drawer-open'), false);
  assert.equal(backdrop.classList.contains('hidden'), true);

  // 收到对手 2 条聊天消息 -> 未读角标累加为 2
  const chatLog = [{ from: 'P1', text: '快点出牌~' }];
  broadcast(env, { type: 'chat', chat: chatLog });
  assert.equal(env.document.querySelector('#btn-drawer .unread-dot').textContent, '1');

  chatLog.push({ from: 'P2', text: '哈哈' });
  broadcast(env, { type: 'chat', chat: chatLog });
  assert.equal(env.document.querySelector('#btn-drawer .unread-dot').textContent, '2');

  // 自己发的消息不计入未读
  chatLog.push({ from: 'P0', text: '来了' });
  broadcast(env, { type: 'chat', chat: chatLog });
  assert.equal(env.document.querySelector('#btn-drawer .unread-dot').textContent, '2');

  // 点击顶栏「侧栏」-> 滑出抽屉，自动切到聊天标签并清零角标
  env.document.querySelector('#btn-drawer').click();
  assert.equal(panel.classList.contains('drawer-open'), true);
  assert.equal(backdrop.classList.contains('hidden'), false);
  assert.equal(env.document.querySelector('#tab-chat').classList.contains('active'), true);
  assert.equal(env.document.querySelector('#btn-drawer .unread-dot'), null);

  // 点击遮罩关闭抽屉
  backdrop.click();
  assert.equal(panel.classList.contains('drawer-open'), false);
  assert.equal(backdrop.classList.contains('hidden'), true);
});

// ---------- 4. 移动端触屏上滑出牌手势 ----------
test('触屏上滑手势：向上划动可出牌手牌直接打出（跟手位移 + 防幽灵二次点击），报听选牌上滑确认报听', () => {
  const env = createEnv({ innerWidth: 390 });
  enterPlayingRoom(env, {
    hand: ['w1', 'w2', 'w3'],
    tingHints: { w1: 2, w2: 1 },
    canDeclareTing: true,
  });

  const tiles = env.document.querySelectorAll('#table-wrap .hand-tiles .tile.discardable');
  const secondTile = tiles[1]; // w2

  // 横向滑动不触发出牌
  secondTile.dispatchEvent(new env.window.MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 100, clientY: 300 }));
  env.window.dispatchEvent(new env.window.MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 160, clientY: 265 }));
  assert.equal(env.ws.sent.some((m) => m.type === 'play_tile'), false);

  // 向上划动（dy = -55px <= -28px）：跟手位移并在抬手时直接打出 w2
  secondTile.dispatchEvent(new env.window.MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 100, clientY: 300 }));
  secondTile.dispatchEvent(new env.window.MouseEvent('pointermove', { bubbles: true, clientX: 102, clientY: 270 }));
  assert.match(secondTile.style.transform, /translateY\(-30px\)/);
  env.window.dispatchEvent(new env.window.MouseEvent('pointerup', { bubbles: true, clientX: 102, clientY: 245 }));
  assert.equal(secondTile.style.transform, '');

  const playMsgs = env.ws.sent.filter((m) => m.type === 'play_tile');
  assert.equal(playMsgs.length, 1);
  assert.deepEqual(playMsgs[0], { type: 'play_tile', tile: 'w2' });

  // 紧随其后的合成幽灵 click 被抑制，不重复发送
  secondTile.click();
  assert.equal(env.ws.sent.filter((m) => m.type === 'play_tile').length, 1);

  // 进入报听选牌阶段后上滑可报听牌 -> 直接发送 ting
  env.document.querySelector('#action-bar .act-ting').click();
  const tingTile = env.document.querySelectorAll('#table-wrap .hand-tiles .tile.discardable')[0]; // w1
  tingTile.dispatchEvent(new env.window.MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 80, clientY: 300 }));
  env.window.dispatchEvent(new env.window.MouseEvent('pointerup', { bubbles: true, clientX: 80, clientY: 240 }));
  assert.deepEqual(env.ws.sent[env.ws.sent.length - 1], { type: 'ting', tile: 'w1' });
});

// ---------- 5. 桌面端键盘快捷键 ----------
test('桌面端键盘快捷键：左右方向键按视觉顺序选牌（含置右新摸牌）、回车出牌、Esc 取消选牌且输入框内不误触', () => {
  const env = createEnv({ innerWidth: 1440 });
  // 手牌数组 ['w1', 'w2', 'w3']，其中 w1 为 newTile 会被单独渲染在最右侧：视觉顺序为 w2, w3, w1
  enterPlayingRoom(env, { hand: ['w1', 'w2', 'w3'], newTile: 'w1' });

  const pressKey = (key, target = env.document.body) => {
    target.dispatchEvent(new env.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  };

  // 聊天输入框聚焦时按方向键与回车绝不误触选牌/出牌
  const chatInput = env.document.querySelector('#chat-input');
  pressKey('ArrowRight', chatInput);
  pressKey('Enter', chatInput);
  assert.equal(env.document.querySelectorAll('#table-wrap .hand-tiles .tile.selected').length, 0);
  assert.equal(env.ws.sent.some((m) => m.type === 'play_tile'), false);

  // 首次 ArrowRight -> 选中视觉第 1 张（w2）
  pressKey('ArrowRight');
  assert.equal(env.document.querySelector('#table-wrap .hand-tiles .tile.selected').dataset.tile, 'w2');

  // 再次 ArrowRight -> 视觉第 2 张（w3）；再按一次 -> 视觉最右侧的新摸牌（w1），并触发弃牌区同牌弱高亮
  pressKey('ArrowRight');
  assert.equal(env.document.querySelector('#table-wrap .hand-tiles .tile.selected').dataset.tile, 'w3');
  pressKey('ArrowRight');
  assert.equal(env.document.querySelector('#table-wrap .hand-tiles .tile.selected').dataset.tile, 'w1');
  assert.equal(env.document.querySelectorAll('#table-wrap .discard-area .tile.weak-highlight').length, 1);

  // Esc -> 取消手牌选中与弱高亮
  pressKey('Escape');
  assert.equal(env.document.querySelectorAll('#table-wrap .hand-tiles .tile.selected').length, 0);
  assert.equal(env.document.querySelectorAll('#table-wrap .discard-area .tile.weak-highlight').length, 0);

  // ArrowLeft -> 反向选中视觉最后一张（w1），按 Enter 打出
  pressKey('ArrowLeft');
  assert.equal(env.document.querySelector('#table-wrap .hand-tiles .tile.selected').dataset.tile, 'w1');
  pressKey('Enter');
  assert.deepEqual(env.ws.sent[env.ws.sent.length - 1], { type: 'play_tile', tile: 'w1' });
});
