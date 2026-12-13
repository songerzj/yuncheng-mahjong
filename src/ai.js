'use strict';

/**
 * AI 决策模块（机器人 / 断线托管代打）
 *
 * 难度按座位判定：room.players[seat].aiDifficulty 优先，
 * 未指定时回落房间默认 room.settings.aiDifficulty（自动补位 / 托管 / 旧存档兼容）。
 * 因此同一局里可以混搭普通与困难人机，判定统一走 ./ai-difficulty.js。
 * 普通模式行为完全保持原样；困难模式替换出牌选择与碰牌响应判断，
 * 胡/杠/报听流程两档共用。决策内核见 ./ai-hard.js 与 ./shanten.js。
 * 困难档每次决策的候选快照由 ./ai-journal.js 落盘，用于胜率复盘与自动校准。
 */

const rules = require('./rules');
const hard = require('./ai-hard');
const aiJournal = require('./ai-journal');
const { isHard } = require('./ai-difficulty');

/**
 * 回合摸牌后的决策
 * @returns {{type:'hu'|'gang'|'play', gangType?:string, tile?:string}}
 */
function decideDrawAction(game, room, seat) {
  const hand = game.hands[seat];

  // 1) 自摸胡（受点数限制：1/2 点不能胡，3/4/5 点可自摸）；明牌区刻子计入已成型面子
  if (
    game.drawnTile !== null &&
    game.tingSeats.includes(seat) && // A1 修复：136 玩法须报听后方可自摸胡（与真人提示一致，禁止跳过报听）
    rules.checkHu(hand, game.melds[seat]) &&
    rules.canHuByPoints(rules.tilePoints(game.drawnTile), 'zimo')
  ) {
    return { type: 'hu' };
  }

  // 1.5) 报听：房间开启且未报听时，若打出某张后仍听牌且听口含 ≥6 点牌则报听（优先于杠，保住听口）
  // 覆盖两种时机：摸牌后（drawnTile 非空）与碰牌后未摸牌（justPeng，碰完即听立即识别，不待下一轮摸牌）
  // 听口判定均计入明牌区碰/杠刻子（melds）
  const justPeng = !!(game.lastAction && game.lastAction.type === 'peng');
  if (
    room.settings.allowTing &&
    (!game.tingSeats || !game.tingSeats.includes(seat)) &&
    (game.drawnTile !== null || justPeng)
  ) {
    if (rules.canDeclareTing136(hand, game.melds[seat])) {
      // D1/D3 修复：枚举全部合法弃牌，排除死听口后按"期望 = 剩余张数 × 点数 × 可达牌型倍数"择优。
      // 扣点点得分与胡牌点数线性相关，选错听口 = 本局报废（报听不可逆）。
      const hardMode = isHard(room, seat);
      const multOpts = {
        qingyise: { enabled: !!room.settings.enableQingYiSe, mult: room.settings.qingYiSeMult || 4 },
        yitiaolong: { enabled: !!room.settings.enableYiTiaoLong, mult: room.settings.yiTiaoLongMult || 4 },
        shisanyao: { enabled: !!room.settings.enableShiSanYao, mult: room.settings.shisanyaoMult || room.settings.shiSanYaoMult || 8 },
      };
      let best = null;
      for (const t of [...new Set(hand)]) {
        const rest = hand.slice();
        rest.splice(rest.indexOf(t), 1);
        const ting = rules.isTing(rest, game.melds[seat]);
        const live6 = ting.filter((x) => rules.tilePoints(x) >= 6); // 能点炮/自摸
        if (!live6.length) continue; // 报听硬条件：听口须含 ≥6 点牌
        const live3 = ting.filter((x) => rules.tilePoints(x) >= 3); // 能胡到（含自摸）
        const remain = (x) =>
          hardMode ? hard.fairRemainingCount(game, seat, x) : rules.remainingCount(game, seat, x);
        const outs = live3.reduce((a, x) => a + remain(x), 0);
        if (outs === 0) continue; // ① 排除死听口：一张都胡不到
        const ev = live3.reduce((a, x) => {
          const pt = rules.tilePoints(x);
          // 困难档精确区分和牌通道：≥6 点可点炮（三家喂牌）+ 自摸翻倍，3-5 点仅能靠自己摸牌（概率约 1/3）
          const channelFactor = hardMode && pt < 6 ? 0.35 : 1.0;
          const mult = rules.calcMultiplier136([...rest, x], { melds: game.melds[seat] }, multOpts);
          return a + remain(x) * pt * mult * channelFactor;
        }, 0);
        if (!best || ev > best.ev) best = { tile: t, ev };
      }
      if (best) return { type: 'ting', tile: best.tile };
    }
  }

  // 2) 暗杠 / 3) 补杠：仅摸牌后可杠（碰牌后 drawnTile 为 null，服务端 _gang 会拒绝“当前不能杠”，
  // 若此处仍返回 gang，AI 动作被拒后无后续出牌，牌局将死锁）
  if (game.drawnTile !== null) {
    const cnt = rules.countTiles(hand);
    // D4 修复：手牌对子单位 ≥6 且未报听时不优先暗杠——七小对(×4)/豪华七小对(×8)在射程内，
    // 暗杠会破坏对子结构并放弃高倍数牌型（暗杠收益 = 点数×2×3，七对/豪七是乘在胡牌点数上的高倍数）。
    const pairUnits = [...cnt.values()].reduce((a, c) => a + Math.floor(c / 2), 0);
    for (const [t, c] of cnt) {
      if (c === 4) {
        if (!game.tingSeats.includes(seat) && pairUnits >= 6) continue;
        return { type: 'gang', gangType: 'angang', tile: t };
      }
    }
    for (const m of game.melds[seat]) {
      if (m.type === 'peng' && cnt.get(m.tile) >= 1) {
        // D2 公平修复：补杠前基于公开牌河与壁牌判断是否存在被报听对手抢杠的高风险（绝不读取对手暗手牌）
        if (hard.isFairQianggangRisk(game, seat, m.tile)) continue;
        return { type: 'gang', gangType: 'bugang', tile: m.tile };
      }
    }
  }

  // 4) 出牌
  return { type: 'play', tile: chooseDiscard(hand, game, room, seat) };
}

/**
 * 响应阶段决策（难度分派）：困难档用碰后牌效对比，普通档保持原行为。
 */
function decideResponse(game, room, seat, prompt) {
  if (isHard(room, seat)) {
    const { result, traces } = hard.captureTrace(() =>
      hard.decideResponse(game, room, seat, prompt)
    );
    for (const t of traces) aiJournal.recordDecision(room, seat, t);
    return result;
  }
  return decideResponseNormal(game, room, seat, prompt);
}

/** 普通难度响应：这段是原实现，未作任何改动 */
function decideResponseNormal(game, room, seat, prompt) {
  if (prompt.canHu) return 'hu';
  if (prompt.canGang) return 'gang';
  if (prompt.canPeng) {
    // 简单策略：接近听牌时倾向不碰，否则碰；明牌区刻子计入听口判断
    if (game.hands[seat].length <= 13 && rules.isTing(game.hands[seat], game.melds[seat]).length > 0) return 'pass';
    return 'peng';
  }
  return 'pass';
}

/**
 * 出牌选择（难度分派）：困难走向听/进张枚举，普通走原有启发式。
 * 困难策略无法给出有效解时回退普通策略，保证 AI 任何局面都能出牌。
 */
function chooseDiscard(hand, game, room, seat) {
  if (isHard(room, seat)) {
    const { result, traces } = hard.captureTrace(() =>
      hard.chooseDiscard(hand, game, seat, undefined, room)
    );
    for (const t of traces) aiJournal.recordDecision(room, seat, t);
    if (result) return result;
  }
  return chooseDiscardNormal(hand, game, room, seat);
}

/**
 * 红中 / 贴金响应分派：困难档走牌效判据（含轨迹记录）；
 * 返回 null 表示普通档，由 GameServer 沿用其原有的「能碰就碰」策略。
 */
function decideVariantResponse(game, room, seat, prompt) {
  if (!isHard(room, seat)) return null;
  const { result, traces } = hard.captureTrace(() =>
    hard.decideResponse(game, room, seat, prompt)
  );
  for (const t of traces) aiJournal.recordDecision(room, seat, t);
  return result;
}

/** 红中 / 贴金困难出牌的统一入口：顺带把决策轨迹交给复盘日志 */
function hardChooseHongZhongDiscard(game, seat, room) {
  const { result, traces } = hard.captureTrace(() => hard.chooseHongZhongDiscard(game, seat));
  if (room) for (const t of traces) aiJournal.recordDecision(room, seat, t);
  return result;
}

function hardChooseTieJinDiscard(game, seat, room) {
  const { result, traces } = hard.captureTrace(() => hard.chooseTieJinDiscard(game, seat));
  if (room) for (const t of traces) aiJournal.recordDecision(room, seat, t);
  return result;
}

/**
 * 普通难度出牌：安全度优先（别人打过的牌），其次保留价值低（孤张/边张）的牌。
 * 这段是原实现，未作任何改动，保证默认难度行为与历史完全一致。
 */
function chooseDiscardNormal(hand, game, room, seat) {
  const safe = new Set();
  for (const d of game.discards) {
    for (const t of d) safe.add(t);
  }

  // C1 修复：安全牌权重随放炮风险缩放（不再固定 -12）。
  // 规则依据：未报听者放炮独赔 3 份；自己报听后摸牌只能胡或系统自动摸打，
  // 不再走选牌逻辑，因此只需按对手报听情况计算。
  // 无人报听时（未报听者不可胡）点炮风险为零 -> 安全加成归零，避免无差别拆牌；
  // 有对手报听时按报听人数递增防守权重。
  const oppTing = (game.tingSeats || []).filter((s) => s !== seat).length;
  const safePenalty = oppTing > 0 ? 14 + (oppTing - 1) * 3 : 0;

  const cnt = rules.countTiles(hand);
  let best = null;
  let bestScore = Infinity;
  for (const t of hand) {
    const c = cnt.get(t);
    const s = rules.suitOf(t);
    const num = rules.numOf(t);
    let score = 0;
    // 对子/刻子保留价值高（分数高 = 不优先打）
    if (c >= 3) score += 40;
    else if (c === 2) score += 20;
    // 相邻牌成顺价值
    for (const d of [-2, -1, 1, 2]) {
      const nt = s + (num + d);
      if (num + d >= 1 && num + d <= 9 && cnt.get(nt)) score += 3 - Math.abs(d);
    }
    // 孤张字牌无法成顺，保留价值低于可靠张的 1/9 边张
    if (c === 1 && rules.HONOR_NAMES[t]) score -= 2;
    // 边张价值略低
    if (num === 1 || num === 9) score -= 1;
    // 安全牌优先打出（权重随放炮风险缩放）
    if (safe.has(t)) score -= safePenalty;
    // 与上家刚打出的牌同花色的中张保守处理：无额外逻辑
    if (score < bestScore) {
      bestScore = score;
      best = t;
    }
  }
  return best || hand[0];
}

module.exports = {
  decideDrawAction,
  decideResponse,
  decideResponseNormal,
  decideVariantResponse,
  chooseDiscard,
  chooseDiscardNormal,
  isHard,
  // 红中/贴金专用 AI 在 GameServer 内，困难模式由此接入同一套牌效思维
  hardChooseHongZhongDiscard,
  hardChooseTieJinDiscard,
};
