import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { activityExpression } from '../runtime/idle-proof.mjs';

const adapterSource = await readFile(
  resolve(fileURLToPath(new URL('..', import.meta.url)), 'modules/credit-guard/page-adapter.js'), 'utf8');

function makeClient() {
  return {
    abortSession: async () => ({ accepted: true }),
    getSession: async () => ({ session: { sessionId: 's1', status: { statusType: 0 } } }),
    getSessionActivity: async () => ({ state: 0, truncated: false, items: [], sessionCount: 1, checkedAtMs: 1 }),
  };
}

// 页面里的运行环境：只有 ECMAScript 内建对象，定时器要自己塞。
function pageWindow(req) {
  const window = { __QB_QUOTA__: { req } };
  const context = {
    window,
    crypto: { randomUUID: () => 'id-' + String(Math.random()), subtle: { digest: async () => new ArrayBuffer(32) } },
    setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {},
  };
  return { window, context };
}

test('adapter resolves the client when the app renames the minified export', () => {
  const client = makeClient();
  const req = id => {
    if (Number(id) === 76599) return { uE: () => client };
    throw new Error('unknown module ' + id);
  };
  const { window, context } = pageWindow(req);
  runInNewContext(adapterSource, context);
  assert.equal(window.__CREDIT_GUARD_PAGE__?.version, 2);
  assert.notEqual(client.abortSession.name, 'abortSession', '客户端方法应被拦截包装');
  assert.equal(typeof window.__CREDIT_GUARD_PAGE__.snapshot, 'function');
});

test('adapter falls back to a marker scan when the module id changes', () => {
  const client = makeClient();
  const factory = function () { throw new Error('DesktopService is unavailable for cloud conversations'); };
  const req = id => {
    if (Number(id) === 424242) return { zZ: () => client };
    throw new Error('unknown module ' + id);
  };
  req.m = { 76599: function () {}, 424242: factory };
  const { window, context } = pageWindow(req);
  runInNewContext(adapterSource, context);
  assert.equal(window.__CREDIT_GUARD_PAGE__?.version, 2);
});

test('adapter fails loudly when no client can be resolved', () => {
  const req = id => { throw new Error('unknown module ' + id); };
  req.m = { 76599: function () {} };
  const { context } = pageWindow(req);
  assert.throws(() => runInNewContext(adapterSource, context), /Runtime client unavailable/);
});

test('idle proof resolves the client without relying on a fixed export name', async () => {
  const client = { getSessionActivity: async () => ({ state: 0, truncated: false, items: [], sessionCount: 1, checkedAtMs: 100000 }) };
  const factory = function () { throw new Error('DesktopService is unavailable for cloud conversations'); };
  const req = id => {
    if (Number(id) === 424242) return { qQ: () => client };
    throw new Error('unknown module ' + id);
  };
  req.m = { 424242: factory };
  const context = { window: { __QB_QUOTA__: { req } }, Date: { now: () => 100000 } };
  const result = await runInNewContext(activityExpression(['s1'], 100000), context);
  assert.equal(result.safe, true);
});
