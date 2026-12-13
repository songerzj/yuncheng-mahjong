'use strict';

/**
 * 账号 / 好友 / 战绩 处理层（GameServer mixin）
 *
 * 从 game.js 拆出，只依赖 users 模块与 this._sendWs，不触碰房间/牌局状态。
 * 通过 Object.assign(GameServer.prototype, accountMixin) 混入，方法内 this 上下文不变。
 */

const users = require('../users');
const aiJournal = require('../ai-journal');

const accountMixin = {
  _register(ws, msg) {
    try {
      const u = users.registerUser(msg && msg.username, msg && msg.password, msg && msg.name);
      const token = users.issueToken(u.username);
      this._sendWs(ws, { type: 'registered', token, user: u });
    } catch (e) {
      this._sendWs(ws, { type: 'error', code: e.code || 'AUTH_WEAK', message: e.message });
    }
  },

  _login(ws, msg) {
    // 支持两种登录：{username,password} 或 {token}（token 登录用于刷新页面后自动重登）
    let u;
    const existingToken = msg && msg.token ? String(msg.token) : '';
    if (existingToken) u = users.getUserByToken(existingToken);
    else u = users.verifyUser(msg && msg.username, msg && msg.password);
    if (!u) {
      this._sendWs(ws, { type: 'error', code: 'AUTH_INVALID', message: '用户名或密码错误' });
      return;
    }
    // token 重登直接续期复用原 token（消除刷新页面无限堆积会话，同时保持多标签页兼容）；密码登录签发新 token
    const token = existingToken ? (users.refreshToken(existingToken) || users.issueToken(u.username)) : users.issueToken(u.username);
    this._sendWs(ws, { type: 'logged_in', token, user: u });
  },

  _logout(ws, msg) {
    if (msg && msg.token) users.logoutToken(msg.token);
    this._sendWs(ws, { type: 'logged_out' });
  },

  // 修改显示昵称（登录用户名不变），并同步当前在线连接与等待房/大厅显示名
  _changeName(ws, msg) {
    const account = this._accountOf(ws, msg);
    if (!account) return this._sendWs(ws, { type: 'change_name_result', ok: false, code: 'AUTH', message: '请先登录' });
    try {
      const user = users.changeDisplayName(account, msg && msg.name);
      if (this.players) {
        let lobbyDirty = false;
        for (const pl of this.players.values()) {
          if (!pl || pl.account !== account) continue;
          pl.name = user.displayName;
          const room = pl.roomId && this.rooms ? this.rooms.get(pl.roomId) : null;
          if (room) {
            if (room.ownerId === pl.id) {
              room.ownerName = user.displayName;
              lobbyDirty = true;
            }
            if (typeof this._broadcastRoomState === 'function') this._broadcastRoomState(room);
          }
        }
        if (lobbyDirty && typeof this._broadcastLobby === 'function') this._broadcastLobby();
      }
      this._sendWs(ws, { type: 'change_name_result', ok: true, user });
    } catch (e) {
      this._sendWs(ws, { type: 'change_name_result', ok: false, code: e.code || 'ERR', message: e.message });
    }
  },

  // 修改密码：验证旧密码后更新（旧 token 已在 changePassword 内全量吊销，给当前操作连接签发新 token 保持登录态）
  _changePassword(ws, msg) {
    const account = this._accountOf(ws, msg);
    if (!account) return this._sendWs(ws, { type: 'change_password_result', ok: false, code: 'AUTH', message: '请先登录' });
    try {
      users.changePassword(account, msg && msg.oldPassword, msg && msg.newPassword);
      const token = users.issueToken(account);
      this._sendWs(ws, { type: 'change_password_result', ok: true, token });
    } catch (e) {
      this._sendWs(ws, { type: 'change_password_result', ok: false, code: e.code || 'ERR', message: e.message });
    }
  },

  // 注销账号：彻底删除账号与关联数据，并登出当前连接 token
  _deleteAccount(ws, msg) {
    const account = this._accountOf(ws, msg);
    if (!account) return this._sendWs(ws, { type: 'delete_account_result', ok: false, code: 'AUTH', message: '请先登录' });
    try {
      users.deleteAccount(account);
      if (msg && msg.token) users.logoutToken(msg.token);
      // 解绑所有在线连接上的该账户关联：避免已注销账号的历史/好友在后续对局中被再次写入
      for (const pl of this.players.values()) {
        if (pl && pl.account === account) pl.account = null;
      }
      this._sendWs(ws, { type: 'delete_account_result', ok: true });
    } catch (e) {
      this._sendWs(ws, { type: 'delete_account_result', ok: false, code: e.code || 'ERR', message: e.message });
    }
  },

  _getHistory(ws, msg) {
    // 账户来源：优先用已进大厅并关联账户的玩家；未进大厅（仅 token 登录）则用 token 解析
    const p = this.wsPlayers.get(ws);
    let account = p && p.account;
    if (!account && msg && msg.token) {
      const u = users.getUserByToken(msg.token);
      if (u) account = u.username;
    }
    if (!account) {
      this._sendWs(ws, { type: 'history', records: [], guest: true });
      return;
    }
    const limit = Math.min(200, Math.max(10, Number(msg && msg.limit) || 50));
    const records = users.getHistory(account, limit);
    this._sendWs(ws, { type: 'history', records, account });
  },

  // 个人战绩统计：聚合历史记录，输出胜率/净积分/单局最佳等
  _getStats(ws, msg) {
    const p = this.wsPlayers.get(ws);
    let account = p && p.account;
    if (!account && msg && msg.token) {
      const u = users.getUserByToken(msg.token);
      if (u) account = u.username;
    }
    if (!account) {
      this._sendWs(ws, { type: 'stats', guest: true });
      return;
    }
    this._sendWs(ws, { type: 'stats', account, stats: users.getUserStats(account) });
  },

  // 全局排行榜：按净积分降序取前 N（任何人可查）
  _getLeaderboard(ws, msg) {
    const limit = Math.min(100, Math.max(1, Number((msg && msg.limit)) || 20));
    this._sendWs(ws, { type: 'leaderboard', list: users.getLeaderboard(limit) });
  },

  // 解析请求账户：优先用已进大厅并关联账户的玩家；其次 token
  _accountOf(ws, msg) {
    const p = this.wsPlayers.get(ws);
    let account = p && p.account;
    if (!account && msg && msg.token) {
      const u = users.getUserByToken(msg.token);
      if (u) account = u.username;
    }
    return account || null;
  },

  // 向某个账户的所有在线连接推送好友关系变更
  _notifyFriendUpdate(username) {
    if (!username) return;
    for (const pl of this.players.values()) {
      if (pl && pl.account === username && pl.ws && pl.ws.readyState === 1) {
        this._sendWs(pl.ws, { type: 'friend_update' });
      }
    }
  },

  _addFriend(ws, msg) {
    const account = this._accountOf(ws, msg);
    if (!account) return this._sendWs(ws, { type: 'friend_result', ok: false, code: 'AUTH', message: '请先登录' });
    const target = String((msg && msg.username) || '').trim();
    try {
      const r = users.sendFriendRequest(account, target);
      if (r.already) return this._sendWs(ws, { type: 'friend_result', ok: false, code: 'ALREADY', message: '已是好友或请求待处理' });
      this._sendWs(ws, { type: 'friend_result', ok: true, autoAccepted: !!r.autoAccepted, target });
      if (r.autoAccepted) { this._notifyFriendUpdate(account); this._notifyFriendUpdate(target); }
      else this._notifyFriendUpdate(target); // 通知对方有新的好友请求
    } catch (e) {
      this._sendWs(ws, { type: 'friend_result', ok: false, code: e.code || 'ERR', message: e.message });
    }
  },

  _acceptFriend(ws, msg) {
    const account = this._accountOf(ws, msg);
    if (!account) return this._sendWs(ws, { type: 'friend_result', ok: false, code: 'AUTH', message: '请先登录' });
    const from = String((msg && msg.username) || '').trim();
    const ok = users.acceptFriendRequest(account, from);
    if (!ok) return this._sendWs(ws, { type: 'friend_result', ok: false, code: 'NO_REQ', message: '没有该好友请求' });
    this._sendWs(ws, { type: 'friend_result', ok: true, accepted: from });
    this._notifyFriendUpdate(account);
    this._notifyFriendUpdate(from);
  },

  _declineFriend(ws, msg) {
    const account = this._accountOf(ws, msg);
    if (!account) return this._sendWs(ws, { type: 'friend_result', ok: false, code: 'AUTH', message: '请先登录' });
    const from = String((msg && msg.username) || '').trim();
    users.declineFriendRequest(account, from);
    this._sendWs(ws, { type: 'friend_result', ok: true, declined: from });
  },

  _removeFriend(ws, msg) {
    const account = this._accountOf(ws, msg);
    if (!account) return this._sendWs(ws, { type: 'friend_result', ok: false, code: 'AUTH', message: '请先登录' });
    const target = String((msg && msg.username) || '').trim();
    users.removeFriend(account, target);
    this._sendWs(ws, { type: 'friend_result', ok: true, removed: target });
    this._notifyFriendUpdate(account);
    this._notifyFriendUpdate(target);
  },

  _friendList(ws, msg) {
    const account = this._accountOf(ws, msg);
    if (!account) return this._sendWs(ws, { type: 'friend_list', guest: true });
    this._sendWs(ws, {
      type: 'friend_list',
      friends: users.listFriends(account),
      requests: users.listIncomingRequests(account),
    });
  },

  // 本局结算收口：把有账户的玩家本局战绩落盘（增量 delta + 累计总分 + 是否胡牌）
  _recordRoundHistory(room) {
    if (!room || !room.players) return;
    const winners = room.game && room.game.winners;
    if (!winners) return; // 异常中止的局不记录
    const variant = room.settings ? room.settings.variant : 'unknown';
    const roundNo = room.roundNo || 0;
    const type = winners.type; // 'hu' | 'draw'
    // 兼容三玩法赢家字段：扣点点 winnerSeat、贴金 winner/winnerSeat、红中一炮多响 hzWinners
    const winSeats = type === 'hu' ? aiJournal.winnerSeatsOf(room) : [];
    for (const pl of room.players) {
      if (!pl || !pl.account) continue; // 游客不记录
      users.appendHistory(pl.account, {
        t: Date.now(),
        variant,
        roundNo,
        roomId: room.id,
        name: pl.name,
        delta: pl.roundScore || 0,
        total: pl.score || 0,
        isWin: type === 'hu' && winSeats.includes(pl.seat),
        type,
      });
    }
  },
};

module.exports = accountMixin;
