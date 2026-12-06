import { createState, advancePeriod, recordBalance, configureSession, cancelResume,
  pauseLive, pauseResumableNow, clearBaseline, clearSessionSpend } from './core.mjs';
import { captureOf, sameCapture, nextReset } from './lib.mjs';
const liveTasks = s => (s.tasks || []).filter(t => [0, 1, 2].includes(t.status));
const errorText = e => String(e?.message || e).slice(0, 500);
const GAP_MS = 60_000;            // 超过这个间隔说明进程被挂起过（机器休眠）
const RESUME_GRACE_MS = 90_000;    // 醒来后的观察窗口：状态没稳之前不判定为用户接管
const RESUME_RETRY_MS = 10_000;   // 拉起失败后的重试间隔
const RESUME_ATTEMPTS = 6;         // 拉起失败的重试次数上限

// 恢复是否真的动过会话：会话在跑、goal 变活跃、或出现了新消息/goal 更新。
// 指纹不完整时不算证据——宁可重试，也不能凭空认定已经恢复。
function resumeEvident(pause, snap) {
  if (!snap) return false;
  if (snap.running) return true;
  if (snap.goal?.status === 'active') return true;
  const before = pause?.capture;
  if (!before || !Object.hasOwn(before, 'lastMsgId')) return false;
  return before.lastMsgId !== (snap.lastMsgId ?? null)
    || before.goalUpdatedAt !== (snap.goal?.updatedAt ?? null);
}
export class GuardEngine {
  constructor({ state, call, save, now = Date.now }) {
    this.state = state || { engine: createState(now()), processed: [], lastFreshAt: null, scope: null };
    this.call = call; this.save = save; this.now = now;
    this.nextSample = 0;
    this.recoveryUntil = 0;
  }
  item(id) { return this.state.engine.sessions.find(s => s.sessionId === id); }
  async persist() { this.state.updatedAt = this.now(); await this.save(this.state); }
  async sample() {
    const read = await this.call('credits');
    if (!read || !Number.isFinite(read.balance) || read.balance < 0 || !Number.isFinite(read.fetchedAt)
      || this.now() - read.fetchedAt > 30000 || read.fetchedAt > this.now() + 5000 || !read.scope) throw Error('积分读数无效或过期');
    if (this.state.scope && this.state.scope !== read.scope) {
      for (const s of this.state.engine.sessions) { s.enabled = false; s.budgetPause = null; s.error = '登录账号已变化，请重新开启限额'; }
      this.state.engine.balanceBaseline = null;
    }
    this.state.scope = read.scope;
    if (this.now() - (this.state.lastFreshAt || 0) > 60000) {
      // 超过一分钟没有成功读数，这段消费无从得知：重新取基线，不把差额算到会话头上
      this.state.engine = clearBaseline(this.state.engine);
    }
    this.state.engine = recordBalance(this.state.engine, { balance: read.balance }, this.now()).state;
    this.state.lastFreshAt = read.fetchedAt; this.state.creditError = null;
    return read.balance;
  }
  async command(cmd) {
    if (this.state.processed.includes(cmd.id)) { await this.call('ack', cmd.id, { ok: true }); return; }
    try {
      if (cmd.kind === 'configure') {
        const snap = await this.call('snapshot', cmd.sessionId);
        if (snap.archived) throw Error('归档会话不能开启限额');
        if (typeof cmd.enabled !== 'boolean' || !Number.isFinite(cmd.limit) || cmd.limit < 0) throw Error('请输入非负积分限额');
        let balance;
        if (cmd.enabled || this.item(cmd.sessionId)?.enabled) { try { balance = await this.sample(); } catch (e) { this.state.creditError = errorText(e); } }
        this.state.engine = configureSession(this.state.engine, { ...cmd, agentName: snap.agentName, balance }, this.now());
        const item = this.item(cmd.sessionId);
        if (!cmd.enabled) { item.budgetPause = null; item.phase = 'disabled'; }
        else {
          if (item.budgetPause && !pauseLive(item)) {
            // 旧的暂停记录已经无法恢复：别留一个永不恢复的假暂停
            item.budgetPause = null;
            item.phase = 'active';
            item.error = null;
          } else {
            item.phase = item.budgetPause ? 'paused' : 'active';
          }
          item.enabledAt = this.now();
        }
      } else if (cmd.kind === 'earlyResume') {
        const item = this.item(cmd.sessionId);
        if (!item) throw Error('该会话没有开启过积分限额');
        if (!item.enabled) throw Error('该会话没有开启积分限额');
        if (item.phase === 'stopping' || item.phase === 'stop-error') throw Error('正在停止中，请稍后再试');
        const snap = await this.call('snapshot', cmd.sessionId);
        if (snap.archived) throw Error('归档会话无法恢复');
        // 清零本周期消耗；守护停住的会话按当前状态重新变得可拉起
        this.state.engine = clearSessionSpend(this.state.engine, cmd.sessionId, { capture: captureOf(snap) }, this.now());
      } else if (cmd.kind === 'cancelResume' || cmd.kind === 'watchdogStop') {
        if (this.item(cmd.sessionId)) {
          this.state.engine = cancelResume(this.state.engine, cmd.sessionId, this.now());
          const item = this.item(cmd.sessionId);
          item.phase = 'manual';
          if (cmd.kind === 'watchdogStop') item.error = '监控心跳中断，已保守停止；需手动继续';
        }
      } else throw Error('Unknown guard command');
      this.state.processed = [...this.state.processed.slice(-199), cmd.id];
      await this.persist();
      await this.call('ack', cmd.id, { ok: true });
    } catch (e) { await this.call('ack', cmd.id, { ok: false, error: errorText(e) }); }
  }
  async beginStop(item, snap, reason) {
    item.phase = 'stopping'; item.error = reason === 'stale' ? '积分读数持续不可用，已保守停止' : null;
    item.stopStartedAt = this.now(); item.stopAttemptAt = this.now();
    item.budgetPause = { ownership: 'budget', periodKey: this.state.engine.periodKey,
      resumeAllowed: true, resumeEligible: false, capture: null, reason };
    await this.persist();
    try {
      const result = await this.call('stop', item.sessionId);
      if (result === false || result?.accepted === false || result?.success === false) throw Error('完整停止请求未被接受');
    } catch (e) { item.error = errorText(e); }
  }
  async observe(item) {
    const snap = await this.call('snapshot', item.sessionId);
    if (snap.archived) { item.enabled = false; item.budgetPause = null; item.phase = 'disabled'; return; }
    const pause = item.budgetPause;
    if (item.phase === 'stopping' || item.phase === 'stop-error') {
      if (!snap.running && !liveTasks(snap).length && (!snap.goal || snap.goal.status !== 'active')) {
        item.phase = 'paused'; item.budgetPause.capture = captureOf(snap);
        if ((snap.tasks || []).some(t => t.stopError)) item.error = '子任务已结束，但曾报告停止错误，请留意结果';
        await this.persist();
      } else if (this.now() - item.stopAttemptAt > 10000) {
        item.stopAttemptAt = this.now();
        if (this.now() - item.stopStartedAt > 60000) { item.phase = 'stop-error'; item.error = '停止仍未完成，正在重试；不能确认子任务已全部停止'; }
        await this.persist(); await this.call('stop', item.sessionId);
      }
      return;
    }
    if (item.phase === 'resuming') {
      // 上次认领之后进程可能就没了（合盖休眠、崩溃）：有证据说明续跑真的发生了才算成功，
      // 否则退回可重试的暂停态——一次中断不该把自动恢复永久取消。
      if (resumeEvident(pause, snap)) {
        item.budgetPause = null;
        item.phase = 'active';
        item.error = null;
        item.resumeAttempts = 0;
        item.resumeRetryAt = 0;
      } else {
        if (pause) pause.resumeAllowed = true;
        item.phase = 'paused';
        item.resumeRetryAt = 0;
        item.error = '上次的自动恢复没有真正启动，正在重试';
      }
      return;
    }
    if (pause && !pauseLive(item)) {
      // 暂停记录已失效（用户接管过）：清掉，别留一个永不恢复的假暂停
      item.budgetPause = null;
      item.phase = 'manual';
      item.error = '此前的自动恢复已取消，请手动继续该会话';
      return;
    }
    if (pause?.ownership === 'budget' && pause.capture) {
      const unstable = snap.running || snap.waiting || !sameCapture(pause.capture, captureOf(snap))
        || (snap.goal && snap.goal.status !== 'paused');
      if (unstable) {
        if (this.now() < this.recoveryUntil) {
          // 刚醒来，状态还没稳：先观察，别把瞬时状态当作用户接管
          item.error = '唤醒后会话状态待确认，正在等待稳定后恢复';
          return;
        }
        this.state.engine = cancelResume(this.state.engine, item.sessionId, this.now());
        this.item(item.sessionId).phase = 'manual';
        return;
      }
      const fresh = this.state.lastFreshAt && this.now() - this.state.lastFreshAt <= 60000;
      const exhausted = item.spent > 0 && item.spent >= item.limit;
      const staleUsed = pause.reason === 'stale'
        && item.staleResumedInPeriod === this.state.engine.periodKey;
      if (pauseResumableNow(item) && fresh && !exhausted && !staleUsed
        && this.now() >= (item.resumeRetryAt || 0)) {
        if (!snap.goal && snap.continuation !== 1) { pause.resumeAllowed = false; item.phase = 'manual'; item.error = '历史状态不可续跑，已取消自动恢复'; return; }
        const capture = pause.capture;
        const reason = pause.reason;
        // 不在这里清掉 resumeAllowed：暂停记录要活到确认恢复成功为止。
        // 中途重启或跨过计量周期时，这段暂停才仍有机会被拉起。
        item.phase = 'resuming'; item.resumeClaimedAt = this.now();
        await this.persist();
        let result;
        try { result = await this.call('resume', item.sessionId, capture); }
        catch (e) { result = { error: errorText(e) }; }
        const accepted = result === true || result?.started === true || result?.ok === true;
        if (accepted) {
          item.budgetPause = null;
          item.phase = 'active';
          item.error = null;
          item.resumeAttempts = 0;
          item.resumeRetryAt = 0;
          if (reason === 'stale') item.staleResumedInPeriod = this.state.engine.periodKey;
        } else {
          // 拉起没成功：保留暂停记录继续重试，别一次失败就把守卫撤了
          pause.resumeAllowed = true;
          item.resumeAttempts = (item.resumeAttempts || 0) + 1;
          item.resumeRetryAt = this.now() + RESUME_RETRY_MS;
          item.phase = 'paused';
          item.error = result?.error || result?.reason || '续跑未启动，正在重试';
          if (item.resumeAttempts >= RESUME_ATTEMPTS) {
            item.budgetPause = null;
            item.phase = 'manual';
            item.error = '续跑多次未成功，请手动确认';
          }
        }
        await this.persist();
      }
      return;
    }
    const reached = item.spent > 0 && item.spent >= item.limit;
    // 刚醒来时从醒来那一刻重新计时：睡着期间读不到积分，不算作读数异常
    const since = Math.max(this.state.lastFreshAt || 0, this.state.wokeAt || 0);
    const stale = this.now() - (since || item.enabledAt || 0) > 60000;
    if ((reached || stale) && (snap.running || liveTasks(snap).length || snap.goal?.status === 'active')) {
      if (snap.waiting) { item.error = '会话正在等待确认，未自动恢复或接管'; return; }
      await this.beginStop(item, snap, stale ? 'stale' : 'budget');
    } else if (item.phase === 'active') {
      // 恢复正常后清掉过期报错，避免健康会话还挂着旧错误
      item.error = null;
    }
  }
  async tick() {
    const now = this.now();
    // 上一轮到现在间隔过长 = 进程被挂起过（机器休眠）。睡着期间读不到积分，
    // 不算读数异常，也不能据此判定超限：过期计时从醒来重新开始。
    if (this.state.updatedAt && now - this.state.updatedAt > GAP_MS) {
      this.state.wokeAt = now;
      this.recoveryUntil = now + RESUME_GRACE_MS;
    }
    this.state.engine = advancePeriod(this.state.engine, this.now()).state;
    const commands = await this.call('drain');
    for (const command of commands || []) await this.command(command);
    const managed = this.state.engine.sessions.some(s => s.enabled);
    if (managed && this.now() >= this.nextSample) {
      this.nextSample = this.now() + 15000;
      try { await this.sample(); } catch (e) { this.state.creditError = errorText(e); }
    }
    for (const id of this.state.engine.sessions.filter(s => s.enabled).map(s => s.sessionId)) {
      const item = this.item(id);
      try { await this.observe(item); } catch (e) { item.error = errorText(e); }
    }
    await this.persist();
    const records = Object.fromEntries(this.state.engine.sessions.map(s => [s.sessionId, {
      ...s, spent: Math.round(s.spent * 1000) / 1000, nextReset: nextReset(this.now()),
      phase: s.phase === 'stop-error' ? 'error' : s.phase,
      error: s.error || (s.enabled ? this.state.creditError : null),
    }]));
    await this.call('view', records);
  }
}
