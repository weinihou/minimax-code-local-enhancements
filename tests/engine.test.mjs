import test from 'node:test';
import assert from 'node:assert/strict';
import { GuardEngine } from '../modules/credit-guard/engine.mjs';
function fixture() {
  let now = Date.parse('2026-11-17T01:59:00Z');
  let balance = 1000, unavailable = false, stopCalls = 0, resumeCalls = 0, resumeFails = false;
  let commands = [{ id: 'configure1', kind: 'configure', sessionId: 'test', enabled: true, limit: 100 }];
  const snapshot = { sessionId: 'test', agentName: 'mavis', archived: false, running: true, waiting: false,
    continuation: 2, updatedAt: 1, lastMsgId: 'msg', goal: null, tasks: [] };
  const saves = [];
  const acks = [];
  const call = async (method, ...args) => {
    if (method === 'credits') { if (unavailable) throw Error('offline'); return { balance, fetchedAt: now, scope: 'test-account' }; }
    if (method === 'snapshot') return structuredClone(snapshot);
    if (method === 'drain') return commands;
    if (method === 'ack') { acks.push({ id: args[0], result: args[1] }); commands = commands.filter(x => x.id !== args[0]); return; }
    if (method === 'stop') { stopCalls++; snapshot.running = false; snapshot.continuation = 1; return { accepted: true }; }
    if (method === 'resume') {
      resumeCalls++;
      if (resumeFails) return { started: false, reason: 'session-unavailable' };
      snapshot.running = true; snapshot.continuation = 2; return { started: true };
    }
    if (method === 'view') return;
    throw Error(method);
  };
  const engine = new GuardEngine({ call, save: async s => { saves.push(structuredClone(s)); }, now: () => now });
  return { engine, snapshot, saves, acks, call, get now() { return now; },
    step: ms => { now += ms; }, spend: n => { balance -= n; }, offline: () => { unavailable = true; },
    online: () => { unavailable = false; }, failResume: () => { resumeFails = true; },
    get stops() { return stopCalls; }, get resumes() { return resumeCalls; },
    command: cmd => { commands.push(cmd); } };
}
test('budget stop waits for child tasks, then resumes once in next period', async () => {
  const f = fixture(); await f.engine.tick();
  f.snapshot.tasks = [{ taskId: 'child', status: 1 }];
  f.spend(100); f.step(16000); await f.engine.tick(); assert.equal(f.stops, 1);
  await f.engine.tick(); assert.equal(f.engine.item('test').phase, 'stopping');
  f.snapshot.tasks[0].status = 5; f.step(3000); await f.engine.tick();
  assert.equal(f.engine.item('test').phase, 'paused'); assert.equal(f.resumes, 0);
  f.step(60000); await f.engine.tick(); assert.equal(f.resumes, 1);
  await f.engine.tick(); assert.equal(f.resumes, 1);
  assert(f.saves.some(s => s.engine.sessions[0].phase === 'resuming'));
});
test('user takeover cancels scheduled resume', async () => {
  const f = fixture(); await f.engine.tick(); f.spend(100); f.step(16000); await f.engine.tick(); await f.engine.tick();
  f.command({ id: 'manual', kind: 'cancelResume', sessionId: 'test' }); await f.engine.tick();
  f.step(60000); await f.engine.tick(); assert.equal(f.resumes, 0);
});
test('changed persisted history is not resumed', async () => {
  const f = fixture(); await f.engine.tick(); f.spend(100); f.step(16000); await f.engine.tick(); await f.engine.tick();
  f.snapshot.lastMsgId = 'new-user-message'; f.step(60000); await f.engine.tick(); assert.equal(f.resumes, 0);
});
test('stale credits conservatively stop managed running work', async () => {
  const f = fixture(); await f.engine.tick(); f.offline();
  for (let i = 0; i < 4; i++) { f.step(20000); await f.engine.tick(); }
  assert.equal(f.stops, 1); assert.equal(f.engine.item('test').budgetPause.reason, 'stale');
});
test('disabling does not start a paused session', async () => {
  const f = fixture(); await f.engine.tick(); f.spend(100); f.step(16000); await f.engine.tick(); await f.engine.tick();
  f.command({ id: 'disable', kind: 'configure', sessionId: 'test', enabled: false, limit: 100 }); await f.engine.tick();
  f.step(60000); await f.engine.tick(); assert.equal(f.resumes, 0); assert.equal(f.engine.item('test').enabled, false);
});
function pendingClaim(f, overrides = {}) {
  const state = structuredClone(f.engine.state);
  state.engine.sessions[0].phase = 'resuming';
  // 崩溃时的落盘状态：认领已经写盘，但恢复请求未必发出去
  state.engine.sessions[0].budgetPause = { ownership: 'budget', resumeAllowed: false, resumeEligible: true,
    periodKey: '2026-11-17T05:00+08:00',
    capture: { updatedAt: 1, lastMsgId: 'msg', goalId: null, goalUpdatedAt: null }, ...overrides };
  return state;
}

test('a crash right after the resume claim retries instead of giving up', async () => {
  const f = fixture(); await f.engine.tick();
  f.snapshot.running = false; f.snapshot.continuation = 1;
  const restarted = new GuardEngine({ state: pendingClaim(f), call: f.call, save: async () => {}, now: () => f.now });
  await restarted.tick();
  assert.equal(restarted.item('test').phase, 'paused');
  assert.equal(restarted.item('test').budgetPause.resumeAllowed, true);
  await restarted.tick();
  assert.equal(f.resumes, 1);
  assert.equal(restarted.item('test').phase, 'active');
});

test('a resume that already took effect is not started twice', async () => {
  const f = fixture(); await f.engine.tick();
  const restarted = new GuardEngine({ state: pendingClaim(f), call: f.call, save: async () => {}, now: () => f.now });
  await restarted.tick();
  assert.equal(f.resumes, 0);
  assert.equal(restarted.item('test').phase, 'active');
  assert.equal(restarted.item('test').budgetPause, null);
});

test('a resume that advanced the session counts as done even after the turn ended', async () => {
  const f = fixture(); await f.engine.tick();
  f.snapshot.running = false; f.snapshot.continuation = 1; f.snapshot.lastMsgId = 'msg-after-resume';
  const restarted = new GuardEngine({ state: pendingClaim(f), call: f.call, save: async () => {}, now: () => f.now });
  await restarted.tick();
  assert.equal(f.resumes, 0);
  assert.equal(restarted.item('test').phase, 'active');
});

test('a pending claim stays resumable across a period change', async () => {
  const f = fixture(); await f.engine.tick();
  f.snapshot.running = false; f.snapshot.continuation = 1;
  const restarted = new GuardEngine({ state: pendingClaim(f), call: f.call, save: async () => {}, now: () => f.now });
  await restarted.tick();
  f.step(10 * 60_000);                 // 跨过 10:00 计量周期
  await restarted.tick();
  // 跨周期时 resumeEligible 要按当前 resumeAllowed 重算：认领后中断过就必须还能拉起来
  assert.equal(f.resumes, 1);
  assert.equal(restarted.item('test').phase, 'active');
});

test('a sleep gap restarts the stale clock instead of stopping the session', async () => {
  const f = fixture(); await f.engine.tick();
  f.offline();                    // 唤醒瞬间应用还没恢复，读不到积分
  f.step(10 * 60_000); await f.engine.tick();
  assert.equal(f.stops, 0);
  assert.equal(f.engine.item('test').phase, 'active');
});

test('a stale stop resumes once credits are readable again, without waiting for the next period', async () => {
  const f = fixture(); await f.engine.tick(); f.offline();
  for (let i = 0; i < 4; i++) { f.step(20000); await f.engine.tick(); }
  assert.equal(f.stops, 1);
  await f.engine.tick();
  assert.equal(f.engine.item('test').phase, 'paused');
  f.online(); f.step(20000); await f.engine.tick();
  assert.equal(f.resumes, 1);
  assert.equal(f.engine.item('test').phase, 'active');
});

test('a transient state right after wake does not cancel the resume', async () => {
  const f = fixture(); await f.engine.tick(); f.spend(100); f.step(16000); await f.engine.tick(); await f.engine.tick();
  assert.equal(f.engine.item('test').phase, 'paused');
  f.snapshot.waiting = true;
  f.step(10 * 60_000); await f.engine.tick();
  assert.equal(f.engine.item('test').phase, 'paused');
  assert.equal(f.engine.item('test').budgetPause.resumeAllowed, true);
  assert.equal(f.resumes, 0);
  f.snapshot.waiting = false;
  f.step(100000); await f.engine.tick();
  assert.equal(f.resumes, 1);
});

test('reconfiguring a session drops a pause record that can never resume', async () => {
  const f = fixture(); await f.engine.tick(); f.spend(100); f.step(16000); await f.engine.tick(); await f.engine.tick();
  assert.equal(f.engine.item('test').phase, 'paused');
  f.engine.item('test').budgetPause.resumeAllowed = false;
  f.command({ id: 'reconf', kind: 'configure', sessionId: 'test', enabled: true, limit: 100 });
  await f.engine.tick();
  const item = f.engine.item('test');
  assert.equal(item.budgetPause, null);
  assert.equal(item.phase, 'active');
});

test('a long read gap drops the unknown spending window instead of charging it to the session', async () => {
  const f = fixture(); await f.engine.tick();
  f.spend(100);
  f.offline();
  for (let i = 0; i < 4; i++) { f.step(20000); await f.engine.tick(); }
  assert.equal(f.stops, 1);
  f.online(); f.step(20000); await f.engine.tick();
  assert.equal(f.engine.item('test').spent, 0);
  await f.engine.tick();
  assert.equal(f.resumes, 1);
  assert.equal(f.engine.item('test').phase, 'active');
});

test('a healthy session clears a stale error message', async () => {
  const f = fixture(); await f.engine.tick();
  f.engine.item('test').error = 'CDP request timed out';
  f.step(20000); await f.engine.tick();
  assert.equal(f.engine.item('test').error, null);
});

test('a failed resume keeps the pause record and retries', async () => {
  const f = fixture(); await f.engine.tick(); f.spend(100); f.step(16000); await f.engine.tick(); await f.engine.tick();
  assert.equal(f.engine.item('test').phase, 'paused');
  f.failResume();
  f.step(5 * 60_000); await f.engine.tick();
  assert.equal(f.resumes, 1);
  assert.equal(f.engine.item('test').phase, 'paused');
  assert.equal(f.engine.item('test').budgetPause.resumeAllowed, true);
  f.step(11000); await f.engine.tick();
  assert.equal(f.resumes, 2);
  assert.equal(f.engine.item('test').phase, 'paused');
});

test('manual early resume clears the period spend and restarts the paused session at once', async () => {
  const f = fixture(); await f.engine.tick();
  f.spend(100); f.step(16000); await f.engine.tick(); await f.engine.tick();
  assert.equal(f.engine.item('test').phase, 'paused');
  assert.equal(f.engine.item('test').spent, 100);
  f.command({ id: 'early', kind: 'earlyResume', sessionId: 'test' });
  await f.engine.tick();
  assert.equal(f.resumes, 1);
  assert.equal(f.engine.item('test').phase, 'active');
  assert.equal(f.engine.item('test').spent, 0);
  assert.equal(f.acks.at(-1).result.ok, true);
});

test('manual early resume re-arms a pause whose fingerprint went stale', async () => {
  const f = fixture(); await f.engine.tick();
  f.spend(100); f.step(16000); await f.engine.tick(); await f.engine.tick();
  f.snapshot.lastMsgId = 'changed-after-restart';   // 正常路径会把这判成用户接管
  f.command({ id: 'early-stale', kind: 'earlyResume', sessionId: 'test' });
  await f.engine.tick();
  assert.equal(f.resumes, 1);
  assert.equal(f.engine.item('test').phase, 'active');
});

test('manual early resume on a running session only clears the counter', async () => {
  const f = fixture(); await f.engine.tick();
  f.spend(50); f.step(16000); await f.engine.tick();
  assert.equal(f.engine.item('test').phase, 'active');
  f.command({ id: 'early-running', kind: 'earlyResume', sessionId: 'test' });
  await f.engine.tick();
  assert.equal(f.resumes, 0);
  assert.equal(f.engine.item('test').spent, 0);
  assert.equal(f.engine.item('test').phase, 'active');
});

test('manual early resume is refused without an enabled limit', async () => {
  const f = fixture(); await f.engine.tick();
  f.command({ id: 'early-missing', kind: 'earlyResume', sessionId: 'missing' });
  await f.engine.tick();
  const ack = f.acks.at(-1);
  assert.equal(ack.id, 'early-missing');
  assert.equal(ack.result.ok, false);
});
