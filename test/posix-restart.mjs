import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderReport } from '../lib/plan.js';

const helper = fileURLToPath(new URL('../lib/helper.mjs', import.meta.url));
const darwin = process.platform === 'darwin';
test('legacy null PID is not a verified restart', () => {
  const text = renderReport({ platform: 'darwin', state: 'ok', newPid: null, healthy: false, downtimeMs: 8200 });
  assert.doesNotMatch(text, /重启完成|端口已体检/);
  assert.match(text, /拉起失败/);
});
for (const mode of ['ready', 'early-exit', 'missing', 'no-listener']) {
  test(mode, { skip: process.platform === 'win32', timeout: 20000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'planner-fixture-'));
    const exe = join(dir, 'Fake App.app/Contents/MacOS/DeepSeek Harness');
    mkdirSync(dirname(exe), { recursive: true });
    copyFileSync(process.execPath, exe);
    writeFileSync(join(dir, 'app.cjs'), `
      if (process.env.ORIGINAL) {
        process.on('SIGTERM', () => {});
        console.log('ready');
        setInterval(() => {}, 500);
      } else {
        if (process.env.ELECTRON_RUN_AS_NODE || '${mode}' === 'early-exit') process.exit(2);
        if ('${mode}' === 'no-listener') setInterval(() => {}, 500);
        else require('net').createServer(s => s.end()).listen(0, '127.0.0.1');
        setTimeout(() => process.exit(), 10000);
      }`);
    const app = spawn(exe, ['app.cjs'], { cwd: dir, env: { ...process.env, ORIGINAL: '1' } });
    let report;
    t.after(() => {
      if (app.exitCode === null && app.signalCode === null) app.kill('SIGKILL');
      if (report?.newPid > 1 && ['ok', 'started-unverified', 'started-but-unhealthy'].includes(report.state)) {
        try { process.kill(report.newPid, 'SIGTERM'); } catch {}
      }
      if (dirname(dir) === tmpdir() && dir.includes('planner-fixture-')) rmSync(dir, { recursive: true, force: true });
    });
    await once(app.stdout, 'data');
    assert.ok(app.pid > 1);
    const payload = { id: 'test', stateDir: dir, cwdHint: dir, targetPid: app.pid,
      graceSeconds: 0.2, healthSeconds: 3, healthUrl: darwin ? 'http://127.0.0.1:1' : undefined };
    if (mode === 'missing') {
      // Invalid cwd emits an asynchronous spawn error even for an existing executable.
      payload.cwdHint = join(dir, 'missing');
    }
    const runner = spawn(process.env.DSH_NODE_EXECUTABLE || process.execPath, [helper, '--action', 'run', '--payload64', Buffer.from(JSON.stringify(payload)).toString('base64')],
      { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'inherit' });
    const [code] = await once(runner, 'exit');
    report = JSON.parse(readFileSync(join(dir, 'last.json')));
    assert.equal(report.targetExe, exe);
    assert.ok(report.forced.includes(app.pid));
    assert.equal(app.signalCode, 'SIGKILL');
    const expected = mode === 'ready' ? (darwin ? 'ok' : 'started-unverified') : mode === 'no-listener' ? (darwin ? 'started-but-unhealthy' : 'started-unverified') : 'relaunch-failed';
    assert.equal(report.state, expected, JSON.stringify(report));
    assert.equal(code, ['ok', 'started-unverified'].includes(expected) ? 0 : 1);
    if (expected === 'ok') {
      assert.ok(report.newPid > 1 && report.newPid !== app.pid);
      assert.ok(report.healthy && report.checkedPort > 1);
    }
  });
}
