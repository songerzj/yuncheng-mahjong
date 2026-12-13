'use strict';

/**
 * 「困难」AI 决策内核（公平信息博弈 + 全玩法向听/进张枚举 + 大牌做牌与攻守判断）。
 *
 * 核心原则：
 *  1. 严格信息公平（零透视）：绝不读取任何对手的暗手牌 game.hands[s]、暗扣牌或他人暗杠真牌；
 *     所有剩余枚数与点炮/抢杠危险度仅由本家手牌 + 公开牌河 + 公开副露 + 公开亮金区推导。
 *  2. 扣点点（136 张）：DFS 向听数（标准型/七对/十三幺）+ 有效进张（点数期望加权：1/2点=0，
 *     3-5点自摸半权，6+点全权×点数加成）+ 大牌潜力（七对去低点废单张、清一色、一条龙）+
 *     基于现物/点数免疫/筋牌(Suji)/壁牌(Kabe)/生熟字牌的公平概率防守与深巡弃和兜牌。
 *  3. 红中 / 贴金（万能牌玩法）：采用 shantenWithWild + improvingTilesWithWild 全阶段向听与
 *     进张计算，消除早中期回退，配合搭子形状分、雀头保护碰牌与贴金锁金/包胡期公平防守。
 */

const rules = require('./rules');
const shanten = require('./shanten');
const calibration = require('./ai-calibration');

const HONORS = new Set(rules.HONOR_TILES);
const ALL_TYPES = rules.getTileTypes();
const HZ_TYPES = rules.getHongZhongTileTypes();

// ---- 决策轨迹（供 ai-journal 复盘）----------------------------------------
let activeCapture = null;

function captureTrace(fn) {
  const prev = activeCapture;
  const bag = [];
  activeCapture = bag;
  try {
    return { result: fn(), traces: bag };
  } finally {
    activeCapture = prev;
  }
}

function emitTrace(trace) {
  if (activeCapture) activeCapture.push(trace);
}

// ============ 公平可见牌统计（零暗牌透视） ============

/**
 * 站在 viewerSeat 视角统计某张牌还剩多少张未知（仅统计本家手牌、本家暗扣、四家公开弃牌、
 * 公开副露与贴金公开亮金区；他人暗手牌、他人暗扣与他人暗杠一律不可见）。
 */
function fairRemainingCount(game, viewerSeat, tile) {
  if (!game || !tile) return 0;
  let used = 0;
  const myHand = game.hands && game.hands[viewerSeat];
  if (Array.isArray(myHand)) {
    for (const t of myHand) if (t === tile) used++;
  }
  const myKou = game.kouTiles && game.kouTiles[viewerSeat];
  if (typeof myKou === 'string' && myKou !== 'back' && myKou === tile) used++;

  const discards = game.discards || [];
  for (let s = 0; s < discards.length; s++) {
    const d = discards[s] || [];
    for (const t of d) {
      if (t && t !== 'back' && t === tile) used++;
    }
  }

  const melds = game.melds || [];
  for (let s = 0; s < melds.length; s++) {
    const ms = melds[s] || [];
    for (const m of ms) {
      if (!m) continue;
      // 他人暗杠在牌桌上为 4 张牌背，公平视角不读取其牌面
      if (s !== viewerSeat && m.type === 'angang') continue;
      if (Array.isArray(m.tiles) && m.tiles.length) {
        for (const t of m.tiles) if (t === tile) used++;
      } else if (m.tile === tile) {
        used += m.type === 'peng' ? 3 : 4;
      }
    }
  }

  const shangjin = game.shangjinTiles || [];
  for (let s = 0; s < shangjin.length; s++) {
    const sj = shangjin[s] || [];
    for (const t of sj) if (t === tile) used++;
  }

  return Math.max(0, 4 - used);
}

// ============ 扣点点：进张权重、大牌做牌与公平概率防守 ============

/**
 * 进张权重：依据 rules.canHuByPoints，1/2 点不能胡（权重 0），3/4/5 点只能自摸（半权），
 * 6+ 点可点炮可自摸（全权 × 点数收益系数）。
 */
function winWeight(tile, boost = 1) {
  const pt = rules.tilePoints(tile);
  if (!rules.canHuByPoints(pt, 'zimo')) return 0;
  const base = rules.canHuByPoints(pt, 'dianpao') ? 1 : 0.5;
  return base * (1 + (pt / 20) * boost);
}

/** 壁牌（Kabe）系数：构成顺子搭子的两张邻牌若任一已见满 4 张（绝壁），搭子概率归零；仅余 1 张（薄壁）大幅折减 */
function kabeFactor(remFn, suit, a, b) {
  const ra = remFn(suit + a);
  const rb = remFn(suit + b);
  if (ra <= 0 || rb <= 0) return 0;
  const m = Math.min(ra, rb);
  return m === 1 ? 0.45 : m === 2 ? 0.78 : 1.0;
}

/**
 * 扣点点单家公平点炮危险度（仅当 targetSeat 已报听时可点炮）：
 *  - ≤5 点牌规则禁止点炮胡 → 0 风险；
 *  - 现物（该家牌河已打过同牌） → 0 风险；
 *  - 字牌（10 点）：仅可能双碰或单骑，按未知剩余张数（0=绝张安全，3=生张高危）分级；
 *  - 6~9 点数牌：综合两面搭子（含筋牌 Suji 折减与壁牌 Kabe 阻断）、边张、嵌张、双碰与单骑组合概率 × 点数赔率。
 */
function fairKoudianSeatThreat(game, viewerSeat, targetSeat, tile) {
  const pt = rules.tilePoints(tile);
  if (!rules.canHuByPoints(pt, 'dianpao')) return 0;

  const river = ((game.discards || [])[targetSeat] || []).filter((x) => x && x !== 'back');
  const riverSet = new Set(river);
  if (riverSet.has(tile)) return 0; // 现物绝对安全

  const rem = (t) => fairRemainingCount(game, viewerSeat, t);
  const rTile = rem(tile);

  if (HONORS.has(tile)) {
    if (rTile <= 0) return 0; // 已见满 4 张，不可能双碰或常规单骑
    const shanpon = rTile >= 2 ? (rTile >= 3 ? 16 : 9) : 0;
    const tanki = rTile >= 2 ? 7 : 4;
    return (shanpon + tanki) * 1.65;
  }

  const s = rules.suitOf(tile);
  const n = rules.numOf(tile); // n ∈ {6, 7, 8, 9}
  // 下侧两面 [n-2, n-1]（45听3/6、56听4/7、67听5/8、78听6/9），对应筋牌 n-3
  const lowSuji = riverSet.has(s + (n - 3)) ? 0.35 : 1.0;
  const lowRyanmen = 18 * kabeFactor(rem, s, n - 2, n - 1) * lowSuji;
  // 上侧两面仅 n=6 存在（78听6/9），对应筋牌 9
  const upRyanmen = n === 6 ? 18 * kabeFactor(rem, s, 7, 8) * (riverSet.has(s + 9) ? 0.35 : 1.0) : 0;
  // 边张仅 n=7 存在（89边七）
  const penchan = n === 7 ? 8 * kabeFactor(rem, s, 8, 9) : 0;
  // 嵌张 [n-1, n+1] 仅 n∈{6,7,8} 存在（9 无嵌张！）
  const kanchan = n <= 8 ? 10 * kabeFactor(rem, s, n - 1, n + 1) : 0;
  const shanpon = rTile >= 2 ? 8 : 0;
  const tanki = rTile >= 1 ? 3.5 : 0;

  const payout = 0.7 + pt / 10;
  return (lowRyanmen + upRyanmen + penchan + kanchan + shanpon + tanki) * payout;
}

/** 汇总场上所有已报听对手的公平点炮危险度 */
function fairKoudianThreat(game, seat, tile) {
  const tingSeats = game.tingSeats || [];
  let threat = 0;
  for (let s = 0; s < 4; s++) {
    if (s === seat || !tingSeats.includes(s)) continue;
    threat += fairKoudianSeatThreat(game, seat, s, tile);
  }
  return threat;
}

/**
 * 公平补杠防抢杠判定（替代旧版偷看对手暗手牌）：
 * 自己持有碰刻 + 第 4 张真牌时，对手不可能双碰或单骑该牌（字牌 4 张全在自己手里零常规抢杠风险）；
 * 仅当该牌为 ≥6 点数牌，且已报听对手的牌河未见此牌、顺子搭子未被壁牌封死时视为存在抢杠风险。
 */
function isFairQianggangRisk(game, seat, tile) {
  if (!rules.canHuByPoints(rules.tilePoints(tile), 'qianggang')) return false;
  if (HONORS.has(tile)) return false;
  return fairKoudianThreat(game, seat, tile) >= 12;
}

/** 逐家点炮风险（扣点点，零透视）：公平报听危险度（不受弱线索缩放削弱） + 现物/字牌/幺九弱线索 */
function discardRisk(game, seat, tile, riskWeight = 1) {
  const threat = fairKoudianThreat(game, seat, tile);
  let weak = 0;
  for (let s = 0; s < 4; s++) {
    if (s === seat) continue;
    const river = (game.discards || [])[s] || [];
    if (river.includes(tile)) {
      weak -= 6;
    }
  }
  if (HONORS.has(tile)) weak -= 1;
  else {
    const n = rules.numOf(tile);
    if (n === 1 || n === 9) weak -= 0.5;
  }
  return threat + weak * riskWeight;
}

/**
 * 扣点点大牌潜力加分（仅在明显进入射程时介入，不影响普通散牌的纯牌效基准）：
 *  1. 门清 5+ 对子（七小对×4 / 豪七×8 射程）：重罚无法胡牌的 1/2 点废单张，奖励高点活单张；
 *  2. 房间开启清一色且同花色 ≥10 张（副露同色）：奖励保留清一色牌型；
 *  3. 房间开启一条龙且同花色已齐 ≥7 种点数：奖励保留龙牌链条。
 */
function koudianYakuBonus(rest, melds, game, seat, room) {
  let bonus = 0;
  const mList = (melds || []).filter((x) => x && typeof x === 'object' && x.tile);
  const cnt = rules.countTiles(rest);

  // 1) 七小对 / 豪华七小对高点单骑塑造（门清且已有 ≥5 对子单位）
  if (mList.length === 0) {
    let pairUnits = 0;
    for (const c of cnt.values()) pairUnits += Math.floor(c / 2);
    if (pairUnits >= 5) {
      for (const [t, c] of cnt) {
        if (c % 2 === 1) {
          const pt = rules.tilePoints(t);
          if (pt <= 2) bonus -= 2.5; // 1/2 点单钓在扣点点里永远胡不了
          else if (pt >= 6 && fairRemainingCount(game, seat, t) > 0) bonus += 0.8 + pt / 15;
          else if (pt >= 3) bonus += 0.15;
        }
      }
    }
  }

  const settings = room && room.settings;
  if (!settings) return bonus;

  // 2) 清一色做牌加分（开启开关且副露无杂色、主花色 ≥10 张）
  if (settings.enableQingYiSe) {
    for (const suit of ['w', 't', 'b']) {
      const meldsOk = mList.every((m) => rules.suitOf(m.tile) === suit);
      if (!meldsOk) continue;
      let suitTiles = mList.length * 3;
      for (const t of rest) if (rules.suitOf(t) === suit) suitTiles++;
      if (suitTiles >= 10) {
        bonus += (suitTiles - 9) * 1.4;
      }
    }
  }

  // 3) 一条龙做牌加分（开启开关且同花色已凑齐 ≥7 个数字）
  if (settings.enableYiTiaoLong) {
    for (const suit of ['w', 't', 'b']) {
      const ranks = new Set();
      for (const t of rest) if (rules.suitOf(t) === suit) ranks.add(rules.numOf(t));
      for (const m of mList) {
        if (rules.suitOf(m.tile) === suit) ranks.add(rules.numOf(m.tile));
      }
      if (ranks.size >= 7) {
        bonus += (ranks.size - 6) * 1.1;
      }
    }
  }

  return bonus;
}

/** 评估每个候选弃牌：向听数 / 有效进张数 / 加权进张 / 公平点炮风险 */
function scoreDiscards(hand, game, seat, params = calibration.getParams(), room = null) {
  const melds = (game.melds && game.melds[seat]) || [];
  const cnt = rules.countTiles(hand);
  const out = [];
  for (const d of [...new Set(hand)]) {
    const rest = hand.slice();
    rest.splice(rest.indexOf(d), 1);
    let raw = 0;
    let weighted = 0;
    for (const t of shanten.improvingTiles(rest, melds)) {
      const remain = fairRemainingCount(game, seat, t);
      if (!remain) continue;
      raw += remain;
      weighted += remain * winWeight(t, params.winWeightBoost);
    }
    const yaku = koudianYakuBonus(rest, melds, game, seat, room);
    const threat = fairKoudianThreat(game, seat, d);
    out.push({
      tile: d,
      shanten: shanten.shanten(rest, melds),
      raw,
      weighted: weighted + yaku,
      threat,
      risk: discardRisk(game, seat, d, params.riskWeight),
      honorSingle: HONORS.has(d) && cnt.get(d) === 1 ? 1 : 0,
    });
  }
  return out;
}

/**
 * 困难难度出牌（扣点点 136 张，支持深巡弃和兜牌与公平概率避炮）。
 * @returns {string|null}
 */
function chooseDiscard(hand, game, seat, params = calibration.getParams(), room = null) {
  const base = { phase: 'discard', params, candidates: [] };
  const fallback = () => {
    emitTrace({ ...base, picked: null, fellBack: true });
    return null;
  };
  if (!Array.isArray(hand) || hand.length < 2) return fallback();
  let scored;
  try {
    scored = scoreDiscards(hand, game, seat, params, room);
  } catch {
    return fallback();
  }
  if (!scored.length) return fallback();
  base.candidates = scored;

  const byEfficiency = scored.slice().sort(
    (a, b) => a.shanten - b.shanten || b.weighted - a.weighted || b.raw - a.raw
  );
  const best = byEfficiency[0];
  if (best.weighted <= 0 && best.raw === 0) return fallback();

  const oppTingCount = (game.tingSeats || []).filter((s) => s !== seat).length;

  // 无人报听：零点炮风险，严格按向听数与加权进张推进，弱安全线索仅在同权值时裁决
  if (oppTingCount === 0) {
    if (best.weighted <= 0) return fallback();
    const pool = scored.filter(
      (c) => c.shanten === best.shanten && best.raw - c.raw <= params.defenseSlack
    );
    pool.sort(
      (a, b) =>
        b.weighted - a.weighted ||
        a.risk - b.risk ||
        b.honorSingle - a.honorSingle ||
        b.raw - a.raw
    );
    const picked = pool[0] ? pool[0].tile : best.tile;
    emitTrace({ ...base, picked, fellBack: false });
    return picked;
  }

  // 有人已报听（未报听者放炮独赔 3 份）：
  // 1) 自身 ≥2 向听且最优牌效张高危（≥32）：主动兜牌/弃和，优先打 ≤5 点免疫张、现物或壁牌安全张
  if (best.shanten >= 2 && best.threat >= 32) {
    const safePool = scored.filter((c) => c.threat <= 10 && c.shanten <= best.shanten + 1);
    const foldPool = safePool.length
      ? safePool
      : scored.filter((c) => c.shanten <= best.shanten + 1);
    foldPool.sort(
      (a, b) =>
        a.threat - b.threat ||
        a.shanten - b.shanten ||
        b.weighted - a.weighted ||
        a.risk - b.risk
    );
    const picked = foldPool[0] ? foldPool[0].tile : best.tile;
    emitTrace({ ...base, picked, fellBack: false });
    return picked;
  }

  // 2) 0/1 向听可一战：在进张容差池内按「加权进张收益 - 公平点炮风险成本」综合择优
  if (best.weighted <= 0) return fallback();
  const slack = best.shanten === 0 ? params.defenseSlack : params.defenseSlack + 2;
  const riskPenalty = best.shanten === 0 ? 0.04 : 0.075;
  const pool = scored.filter(
    (c) => c.shanten === best.shanten && best.raw - c.raw <= slack
  );
  const netEv = (c) => c.weighted - c.threat * riskPenalty;
  pool.sort(
    (a, b) =>
      netEv(b) - netEv(a) ||
      a.risk - b.risk ||
      b.honorSingle - a.honorSingle ||
      b.raw - a.raw
  );
  const picked = pool[0] ? pool[0].tile : best.tile;
  emitTrace({ ...base, picked, fellBack: false });
  return picked;
}

// ============ 红中 / 贴金：全阶段带癞子向听与公平攻守 ============

/** 剩余手牌的搭子连接度与中张质量（用于同向听同进张时的形状优劣裁决） */
function connectivity(hand, isWild) {
  const cnt = rules.countTiles(hand);
  let score = 0;
  for (const [t, c] of cnt) {
    if (isWild(t)) {
      score += c * 4;
      continue;
    }
    if (c >= 2) score += 2.2;
    if (HONORS.has(t)) continue;
    const s = rules.suitOf(t);
    const n = rules.numOf(t);
    // 中张（3-7）靠张能力明显强于边张/幺九
    if (n >= 3 && n <= 7) score += 0.35 * c;
    else if (n === 2 || n === 8) score += 0.15 * c;
    if (n <= 8 && (cnt.get(s + (n + 1)) || 0)) score += (n >= 2 && n <= 7 ? 2.2 : 1.5);
    if (n <= 7 && (cnt.get(s + (n + 2)) || 0)) score += 1.0;
  }
  return score;
}

/**
 * 贴金公平点炮危险度（零透视）：
 *  - 仅已亮金（shangjinCount[s] > 0）且未被锁金（!locked[s]）的对手具备点炮胡资格；
 *  - 牌墙剩最后 4 张（包胡区）放炮独赔三家，危险系数放大 2.6 倍；
 *  - 结合对手现物、未知金牌余量、壁牌、筋牌与中张/生张字牌概率评估。
 */
function fairTieJinThreat(game, seat, tile) {
  if (!game || !game.goldTile) return 0;
  if (rules.isGold(tile, game.goldTile)) return 0;
  const rem = (t) => fairRemainingCount(game, seat, t);
  const rTile = rem(tile);
  const unseenGold = rem(game.goldTile);
  const wallRemain =
    typeof game.wallRemain === 'number'
      ? game.wallRemain
      : Array.isArray(game.wall) && typeof game.wallPos === 'number'
        ? game.wall.length - game.wallPos
        : 99;
  const baoHuMult = wallRemain <= 4 ? 2.6 : 1.0;

  let total = 0;
  for (let s = 0; s < 4; s++) {
    if (s === seat) continue;
    const litCount = ((game.shangjinCount || [])[s] || 0);
    const isLocked = !!(game.locked && game.locked[s]);
    if (litCount <= 0 || isLocked) continue; // 无点炮胡资格

    const river = ((game.discards || [])[s] || []).filter((x) => x && x !== 'back');
    const riverSet = new Set(river);
    if (riverSet.has(tile)) continue; // 现物安全

    // 对手巡目越深或副露越多，听牌概率越高
    const oppMelds = ((game.melds || [])[s] || []).length;
    const progress = Math.min(1.35, 0.55 + river.length * 0.06 + oppMelds * 0.18);

    let base = 0;
    if (HONORS.has(tile)) {
      if (rTile <= 0) base = 0;
      else base = (rTile >= 3 ? 18 : rTile === 2 ? 11 : 4) + unseenGold * 2.5;
    } else {
      const suit = rules.suitOf(tile);
      const n = rules.numOf(tile);
      if (n >= 3) {
        const suji = riverSet.has(suit + (n - 3)) ? 0.45 : 1.0;
        base += 12 * kabeFactor(rem, suit, n - 2, n - 1) * suji;
      }
      if (n <= 7) {
        const suji = riverSet.has(suit + (n + 3)) ? 0.45 : 1.0;
        base += 12 * kabeFactor(rem, suit, n + 1, n + 2) * suji;
      }
      if (n >= 2 && n <= 8) base += 6 * kabeFactor(rem, suit, n - 1, n + 1);
      if (rTile >= 2) base += 5;
      if (rTile >= 1) base += 2 + unseenGold * 2;
    }
    total += base * progress * baoHuMult;
  }
  return total;
}

/** 万能牌玩法风险（兼容旧调用签名，零透视） */
function variantRisk(game, seat, tile, arg4, arg5) {
  const riskWeight = typeof arg4 === 'number' ? arg4 : typeof arg5 === 'number' ? arg5 : 1;
  const isTieJin = !!(game && game.goldTile);
  const threat = isTieJin ? fairTieJinThreat(game, seat, tile) : 0;
  let weak = 0;
  for (let s = 0; s < 4; s++) {
    if (s === seat) continue;
    const river = (game.discards || [])[s] || [];
    if (river.includes(tile)) weak -= 6;
  }
  if (HONORS.has(tile)) weak -= 1;
  return threat + weak * riskWeight;
}

/**
 * 红中 / 贴金通用全期选牌：
 * 用带癞子向听数 shantenWithWild + 有效进张 improvingTilesWithWild 覆盖从起手到听牌的每一步，
 * 彻底消除无听口回退。
 */
function pickVariantDiscard(game, seat, opts) {
  const { hand, wildTile, tileTypes, fourWildWin, isTieJin } = opts;
  const params = opts.params || calibration.getParams();
  const base = { phase: 'discard', params, candidates: [] };
  const fallback = () => {
    emitTrace({ ...base, picked: null, fellBack: true });
    return null;
  };
  if (!Array.isArray(hand) || hand.length < 2) return fallback();

  const isWild = (t) => t === wildTile;
  const melds = (game.melds && game.melds[seat]) || [];
  const mCount = melds.filter((x) => x && typeof x === 'object' && x.tile).length;
  const allowed = [...new Set(hand)].filter((t) => !isWild(t));
  if (!allowed.length) return fallback();

  const wildOpts = { fourWildWin: !!fourWildWin, allowQiDui: true };
  const scored = [];

  for (const d of allowed) {
    const rest = hand.slice();
    rest.splice(rest.indexOf(d), 1);
    const st = shanten.shantenWithWild(rest, melds, wildTile, wildOpts);
    const imp = shanten.improvingTilesWithWild(rest, melds, wildTile, tileTypes, wildOpts);
    let raw = 0;
    let weighted = 0;
    for (const t of imp) {
      const remain = fairRemainingCount(game, seat, t);
      if (!remain) continue;
      raw += remain;
      // 摸入万能牌价值更高（贴金还能亮金补牌加金分，红中直接多一张百搭）
      const w = isWild(t)
        ? 1.5
        : 1 + (rules.tilePoints(t) / 28) * params.winWeightBoost;
      weighted += remain * w;
    }

    // 贴金门清七小对(×2)/豪华七小对(×4)潜力加成
    let shapeBonus = 0;
    if (isTieJin && mCount === 0) {
      const cnt = rules.countTiles(rest);
      const wCnt = cnt.get(wildTile) || 0;
      cnt.delete(wildTile);
      let pairUnits = 0;
      let fourReady = 0;
      for (const c of cnt.values()) {
        pairUnits += Math.floor(c / 2);
        if (c >= 3) fourReady++;
      }
      if (pairUnits + wCnt >= 5) {
        shapeBonus += 1.5 + fourReady * 1.2;
      }
    }

    const threat = isTieJin ? fairTieJinThreat(game, seat, d) : 0;
    scored.push({
      tile: d,
      shanten: st,
      raw,
      weighted: weighted + shapeBonus,
      conn: connectivity(rest, isWild),
      threat,
      risk: variantRisk(game, seat, d, params.riskWeight),
    });
  }

  if (!scored.length) return fallback();
  base.candidates = scored;

  const byEff = scored.slice().sort(
    (a, b) => a.shanten - b.shanten || b.weighted - a.weighted || b.conn - a.conn
  );
  const best = byEff[0];

  // 贴金深巡/包胡期兜牌：当自身 ≥2 向听且面临高点炮威胁（如包胡期或多人亮金深巡），优先打安全牌
  if (isTieJin && best.shanten >= 2 && best.threat >= 34) {
    const safePool = scored.filter((c) => c.threat <= 10 && c.shanten <= best.shanten + 1);
    const foldPool = safePool.length
      ? safePool
      : scored.filter((c) => c.shanten <= best.shanten + 1);
    foldPool.sort(
      (a, b) =>
        a.threat - b.threat ||
        a.shanten - b.shanten ||
        b.weighted - a.weighted ||
        b.conn - a.conn
    );
    const picked = foldPool[0] ? foldPool[0].tile : best.tile;
    emitTrace({ ...base, picked, fellBack: false });
    return picked;
  }

  const slack = isTieJin && best.threat > 0
    ? (best.shanten === 0 ? params.defenseSlack : params.defenseSlack + 2)
    : params.defenseSlack;
  const pool = scored.filter(
    (x) => x.shanten === best.shanten && best.raw - x.raw <= slack
  );
  const riskPenalty = isTieJin ? (best.shanten === 0 ? 0.035 : 0.065) : 0;
  const netEv = (x) => x.weighted + x.conn * 0.12 - x.threat * riskPenalty;
  pool.sort(
    (a, b) => netEv(b) - netEv(a) || a.risk - b.risk || b.conn - a.conn || b.raw - a.raw
  );
  const picked = pool[0] ? pool[0].tile : best.tile;
  emitTrace({ ...base, picked, fellBack: false });
  return picked;
}

function chooseHongZhongDiscard(game, seat) {
  const hand = (game.hands || [])[seat];
  if (!Array.isArray(hand)) return null;
  return pickVariantDiscard(game, seat, {
    hand,
    wildTile: rules.HONG_ZHONG,
    tileTypes: HZ_TYPES,
    fourWildWin: true,
    isTieJin: false,
  });
}

function chooseTieJinDiscard(game, seat) {
  const hand = (game.hands || [])[seat];
  if (!Array.isArray(hand)) return null;
  return pickVariantDiscard(game, seat, {
    hand,
    wildTile: game.goldTile,
    tileTypes: ALL_TYPES,
    fourWildWin: false,
    isTieJin: true,
  });
}

// ============ 困难难度：碰 / 杠响应决策 ============

/** 一副 13 张等效手牌的牌效：向听数 + 加权有效进张（供碰牌前后对比） */
function handValue(hand, game, seat, melds, params) {
  const st = shanten.shanten(hand, melds);
  let raw = 0;
  let weighted = 0;
  for (const t of shanten.improvingTiles(hand, melds)) {
    const remain = fairRemainingCount(game, seat, t);
    if (!remain) continue;
    raw += remain;
    weighted += remain * winWeight(t, params.winWeightBoost);
  }
  return { shanten: st, raw, weighted };
}

/**
 * 扣点点碰牌判据（零透视公平风险）：
 * 对比碰前 13 张与「碰后补明刻并弃一张」的最优牌效，若碰后只剩高危牌可打（threat >= 55 且向听未进）则放弃。
 */
function decideKoudianPeng(game, seat, tile, params) {
  const hand = (game.hands || [])[seat];
  if (!Array.isArray(hand)) return 'pass';
  if (hand.filter((t) => t === tile).length < 2) return 'pass';
  if ((game.tingSeats || []).includes(seat)) return 'pass';

  const melds = (game.melds || [])[seat] || [];
  const before = handValue(hand, game, seat, melds, params);
  const rest = hand.slice();
  rest.splice(rest.indexOf(tile), 1);
  rest.splice(rest.indexOf(tile), 1);
  const meldsAfter = melds.concat([{ type: 'peng', tile, tiles: [tile, tile, tile] }]);

  let best = null;
  for (const d of [...new Set(rest)]) {
    const threat = fairKoudianThreat(game, seat, d);
    // 场上有人报听时，不为不进向听的碰牌强行打出高危生张
    if (threat >= 58 && before.shanten > 1) continue;
    const r = rest.slice();
    r.splice(r.indexOf(d), 1);
    const v = handValue(r, game, seat, meldsAfter, params);
    const adjWeighted = v.weighted - threat * 0.04;
    if (
      !best ||
      v.shanten < best.shanten ||
      (v.shanten === best.shanten && adjWeighted > best.adjWeighted)
    ) {
      best = { ...v, adjWeighted };
    }
  }
  if (!best) return 'pass';
  if (best.shanten < before.shanten) return 'peng';
  return best.shanten === before.shanten && best.adjWeighted >= before.weighted * params.pengAggression
    ? 'peng'
    : 'pass';
}

/**
 * 红中 / 贴金碰牌判据：
 *  1. 绝不碰万能牌；
 *  2. 雀头保护：无备用对子且无万能牌时不碰唯一对子；
 *  3. 向听保护：利用 shantenWithWild 检验碰后最优弃牌的向听数，若碰牌拆散顺子/七对导致向听倒退则不碰。
 */
function decideVariantPeng(game, seat, tile, wildTile, fourWildWin, params) {
  const hand = (game.hands || [])[seat] || [];
  const isWild = (t) => t === wildTile;
  if (isWild(tile)) return 'pass';
  const cnt = rules.countTiles(hand);
  if ((cnt.get(tile) || 0) < 2) return 'pass';

  let hasHeadBackup = (cnt.get(tile) || 0) >= 3;
  if (!hasHeadBackup) {
    let otherPairs = 0;
    let wild = 0;
    for (const [t, n] of cnt) {
      if (t === tile) continue;
      if (isWild(t)) wild += n;
      else if (n >= 2) otherPairs++;
    }
    hasHeadBackup = otherPairs > 0 || wild > 0 || (params.pengAggression < 0.9 && connectivity(hand, isWild) >= 8);
  }
  if (!hasHeadBackup) return 'pass';

  // 向听校验：防止碰牌把已成型顺子或门清五对半七对拆坏导致向听恶化
  const melds = (game.melds || [])[seat] || [];
  const wildOpts = { fourWildWin: !!fourWildWin, allowQiDui: true };
  const shBefore = shanten.shantenWithWild(hand, melds, wildTile, wildOpts);
  const rest = hand.slice();
  rest.splice(rest.indexOf(tile), 1);
  rest.splice(rest.indexOf(tile), 1);
  const meldsAfter = melds.concat([{ type: 'peng', tile, tiles: [tile, tile, tile] }]);
  let bestAfter = 8;
  for (const d of [...new Set(rest)]) {
    if (isWild(d)) continue;
    const r = rest.slice();
    r.splice(r.indexOf(d), 1);
    const sh = shanten.shantenWithWild(r, meldsAfter, wildTile, wildOpts);
    if (sh < bestAfter) bestAfter = sh;
  }
  if (bestAfter > shBefore) return 'pass';
  return 'peng';
}

/** 困难难度响应：胡/明杠沿用共用流程，碰牌按玩法走牌效判据 */
function decideResponse(game, room, seat, prompt, params = calibration.getParams()) {
  const p = prompt || {};
  const emit = (choice) =>
    emitTrace({ phase: 'response', params, picked: choice, fellBack: false, candidates: [] });
  let choice;
  if (p.canHu) choice = 'hu';
  else if (p.canGang) choice = 'gang';
  else if (!p.canPeng) choice = 'pass';
  else {
    const tile = game && game.pending && game.pending.tile;
    const variant = room && room.settings && room.settings.variant;
    if (!tile) choice = 'pass';
    else if (variant === 'hongzhong') {
      choice = decideVariantPeng(game, seat, tile, rules.HONG_ZHONG, true, params);
    } else if (variant === 'tiejin') {
      choice = decideVariantPeng(game, seat, tile, game.goldTile, false, params);
    } else {
      choice = decideKoudianPeng(game, seat, tile, params);
    }
  }
  emit(choice);
  return choice;
}

module.exports = {
  chooseDiscard,
  chooseHongZhongDiscard,
  chooseTieJinDiscard,
  decideResponse,
  decideKoudianPeng,
  captureTrace,
  scoreDiscards,
  discardRisk,
  variantRisk,
  fairRemainingCount,
  fairKoudianThreat,
  fairTieJinThreat,
  isFairQianggangRisk,
  winWeight,
  handValue,
  connectivity,
};
