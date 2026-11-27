import net from 'node:net';
import { readFile } from 'node:fs/promises';
import { appendFileSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
let stopping = false;
process.on('SIGTERM', () => { stopping = true; });
process.on('SIGINT', () => { stopping = true; });
import { GuardEngine } from './engine.mjs';
import { cancelPendingResumes } from './core.mjs';
import { STATE_DIR, loadJSON, saveJSON, inject, pageCall, evalInApp } from './lib.mjs';

// 轮转日志：事后要能回答「为什么这个会话没自动恢复」。只写本机，保留一份上一轮。
const LOG_PATH = join(STATE_DIR, 'guard.log');
const LOG_MAX_BYTES = 512 * 1024;
function log(message) {
  try {
    try { if (statSync(LOG_PATH).size > LOG_MAX_BYTES) renameSync(LOG_PATH, LOG_PATH + '.1'); } catch { /* 还没有日志文件 */ }
    appendFileSync(LOG_PATH, new Date().toISOString() + ' ' + message + '\n', { mode: 0o600 });
  } catch { /* 写日志失败不影响守护本身 */ }
}
function phaseDigest(engine) {
  return (engine.state.engine.sessions || [])
    .map(s => `${String(s.sessionId).slice(-6)}:${s.phase}${s.error ? '!' : ''}`)
    .join(' ');
}
const lock = net.createServer(socket => socket.destroy());
lock.on('error', e => { process.stderr.write('credit-guard: ' + e.message + '\n'); process.exit(e.code === 'EADDRINUSE' ? 0 : 1); });
lock.listen(19334, '127.0.0.1', async () => {
  let engine;
  try {
    const state = await loadJSON('state.json', null);
    if (state && (state.engine?.version !== 1 || !Array.isArray(state.engine?.sessions))) throw Error('Invalid persisted state; refusing to reset counters');
    engine = new GuardEngine({ state, call: pageCall, save: s => saveJSON('state.json', s) });
  } catch (e) { process.stderr.write(String(e) + '\n'); log('启动失败 ' + String(e?.message || e)); process.exit(1); }
  async function authorized() {
    const dir = process.env.LOCAL_ENHANCEMENTS_CONFIG_DIR;
    if (!dir) return true;
    try {
      const config = JSON.parse(await readFile(join(dir, 'config.json'), 'utf8'));
      const m = config.modules?.['credit-guard'];
      return config.schemaVersion === 1 && m?.enabled === true && m.background === true;
    } catch { return false; }
  }
  log('守护启动 pid=' + process.pid);
  let lastDigest = phaseDigest(engine);
  while (!stopping) {
    try {
      if (!(await authorized()) || !(await loadJSON('enabled.json', { enabled: false })).enabled) break;
      const result = await inject();
      if (!result?.ready || !result?.ui) throw Error('Page adapter injection unavailable');
      await engine.tick();
      const digest = phaseDigest(engine);
      if (digest !== lastDigest) { log('状态变化 ' + digest); lastDigest = digest; }
      await saveJSON('health.json', { pid: process.pid, at: Date.now(), ok: true, error: null });
    } catch (e) {
      const message = String(e?.message || e).slice(0, 500);
      log('守护异常 ' + message);
      await saveJSON('health.json', { pid: process.pid, at: Date.now(), ok: false, error: message }).catch(() => {});
    }
    await new Promise(resolve => setTimeout(resolve, 3000));
  }
  // 只有明确停用才取消待恢复的会话；进程重启要保留等待中的自动恢复
  const stillEnabled = (await loadJSON('enabled.json', { enabled: false })).enabled === true
    && await authorized();
  engine.state.engine = cancelPendingResumes(engine.state.engine, { enabled: stillEnabled });
  await engine.persist();
  log('守护退出 stillEnabled=' + stillEnabled);
  try { await evalInApp('window.__CREDIT_GUARD_PAGE__?.dispose(); window.__CREDIT_GUARD_UI__?.dispose(); true'); } catch {}
  lock.close(); process.exit(0);
});
