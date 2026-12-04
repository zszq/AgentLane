import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { FrameDecoder, encodeFrame } from '../native/framing.mjs';

const projectRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const extensionId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentlane-native-test-')));
  const native = path.join(root, 'native');
  fs.mkdirSync(native);
  fs.writeFileSync(path.join(root, 'README.md'), 'FIXTURE_READ_OK');
  for (const name of ['host.mjs', 'codex.mjs', 'relay.mjs', 'framing.mjs', 'capabilities.mjs']) fs.copyFileSync(path.join(projectRoot, 'native', name), path.join(native, name));
  fs.copyFileSync(path.join(projectRoot, 'test/fixtures/fake-codex.cjs'), path.join(native, 'app-server'));
  fs.writeFileSync(path.join(native, 'config.json'), JSON.stringify({ extensionId, codexPath: process.execPath, maxMode: 'read-only', projects: [{ id: 'fixture', name: 'Temporary fixture', path: root }] }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return {
    root, native,
    messages: () => fs.existsSync(path.join(native, 'fake-codex-requests.jsonl')) ? fs.readFileSync(path.join(native, 'fake-codex-requests.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [],
    task: (command, projectRevision) => ({
      action: 'submit', requestId: randomUUID(), projectId: 'fixture',
      ...(projectRevision !== undefined ? { projectRevision } : {}),
      source: 'https://chatgpt.com/c/fixture-only', mode: 'read-only',
      task: JSON.stringify(command ? { tool: 'command/exec', arguments: { command: [command] } } : { tool: 'fs/readFile', arguments: { path: 'README.md' } }),
    }),
  };
}

function openHost(t, prepared, origin = `chrome-extension://${extensionId}/`) {
  const child = spawn(process.execPath, [path.join(prepared.native, 'host.mjs'), origin], { cwd: prepared.native, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false });
  const decoder = new FrameDecoder(), pending = new Map(), waiters = new Set();
  let sequence = 0, state, errors = '';
  child.stderr.on('data', data => { errors += data; });
  const exited = new Promise(resolve => child.once('exit', (code, signal) => {
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error(`Host exited ${code ?? signal}: ${errors}`)); }
    pending.clear();
    for (const w of waiters) { clearTimeout(w.timer); w.reject(new Error('Host exited while awaiting state')); }
    waiters.clear();
    resolve(code);
  }));
  child.stdin.on('error', () => {});
  child.stdout.on('data', bytes => {
    for (const message of decoder.push(bytes)) {
      if (message.type === 'state') {
        state = message.state;
        for (const w of waiters) if (w.predicate(state)) { clearTimeout(w.timer); waiters.delete(w); w.resolve(state); }
      } else if (pending.has(message.id)) {
        const p = pending.get(message.id); pending.delete(message.id); clearTimeout(p.timer);
        if (message.ok) p.resolve(message.result);
        else {
          const err = new Error(message.error);
          if (message.errorCode) err.code = message.errorCode;
          p.reject(err);
        }
      }
    }
  });
  async function close() {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 4000);
    await exited; clearTimeout(timer);
  }
  t.after(close);
  return {
    exited, close,
    request(message) {
      const id = String(++sequence);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Native request timed out: ${message.action}; ${errors}`)); }, 5000);
        pending.set(id, { resolve, reject, timer });
        child.stdin.write(encodeFrame({ ...message, id }));
      });
    },
    waitFor(predicate) {
      if (state && predicate(state)) return Promise.resolve(state);
      return new Promise((resolve, reject) => {
        const waiter = { predicate, resolve, reject };
        waiter.timer = setTimeout(() => { waiters.delete(waiter); reject(new Error(`Native state timed out: ${state?.status}; ${errors}`)); }, 5000);
        waiters.add(waiter);
      });
    },
  };
}

test('native host rejects the wrong extension before starting the fixture Codex process', { timeout: 10000 }, async t => {
  const prepared = fixture(t), host = openHost(t, prepared, 'chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/');
  assert.equal(await host.exited, 1);
  assert.equal(fs.existsSync(path.join(prepared.native, 'fake-codex-requests.jsonl')), false);
});

test('native framing → host → direct RPC keeps command approvals one-time', { timeout: 15000 }, async t => {
  const prepared = fixture(t), host = openHost(t, prepared);
  const hello = await host.request({ action: 'hello', protocolVersion: 2 });
  assert.equal(hello.status, 'idle');
  assert.equal(hello.protocolVersion, 2);
  assert.ok(hello.projectRevision);
  const rev = hello.projectRevision;
  const submitted = prepared.task('command', rev);
  await host.request(submitted);
  const waiting = await host.waitFor(s => s.status === 'waiting_for_approval');
  const approvalId = waiting.approvals[0].id;
  await assert.rejects(host.request({ action: 'approve', approvalId, requestId: submitted.requestId, projectRevision: rev, decision: 'acceptForSession' }));
  await host.request({ action: 'approve', approvalId, requestId: submitted.requestId, projectRevision: rev, decision: 'accept' });
  const completed = await host.waitFor(s => s.status === 'completed');
  assert.match(completed.result, /FIXTURE_COMMAND_OK/);
  await host.request(submitted);
  assert.equal(prepared.messages().filter(m => m.method === 'command/exec').length, 1);
  const second = prepared.task('permissions', rev);
  await host.request(second);
  const permission = await host.waitFor(s => s.status === 'waiting_for_approval');
  await host.request({ action: 'approve', approvalId: permission.approvals[0].id, requestId: second.requestId, decision: 'decline' });
  assert.equal((await host.waitFor(s => s.status === 'cancelled')).status, 'cancelled');
  assert.equal(prepared.messages().filter(m => m.method === 'command/exec').length, 1);
  assert.equal(prepared.messages().some(m => /^(thread|turn)\//.test(m.method)), false);
  await host.close();
});

test('native cancellation terminates the exact process; restart never replays a completed tool', { timeout: 15000 }, async t => {
  const prepared = fixture(t), host = openHost(t, prepared);
  const hello1 = await host.request({ action: 'hello', protocolVersion: 2 });
  const rev = hello1.projectRevision;
  const waited = prepared.task('wait', rev);
  await host.request(waited);
  const waiting = await host.waitFor(s => s.status === 'waiting_for_approval');
  await host.request({ action: 'approve', approvalId: waiting.approvals[0].id, requestId: waited.requestId, projectRevision: rev, decision: 'accept' });
  for (let i = 0; i < 100 && !prepared.messages().some(m => m.method === 'command/exec'); i++) await new Promise(resolve => setTimeout(resolve, 10));
  await host.request({ action: 'cancel' });
  assert.equal((await host.waitFor(s => s.status === 'cancelled')).status, 'cancelled');
  await host.close();
  const restored = openHost(t, prepared);
  const hello = await restored.request({ action: 'hello', protocolVersion: 2 });
  assert.equal(hello.status, 'cancelled'); assert.equal(hello.threadId, undefined);
  assert.equal(hello.projectRevision, rev, 'normal restart preserves projectRevision');
  const read = prepared.task(undefined, rev);
  await restored.request(read);
  assert.match((await restored.waitFor(s => s.status === 'completed')).result, /FIXTURE_READ_OK/);
  await restored.request(read);
  const requests = prepared.messages();
  assert.equal(requests.filter(m => m.method === 'fs/readFile').length, 1);
  assert.equal(requests.filter(m => m.method === 'command/exec/terminate').length, 1);
  assert.equal(requests.some(m => /^(thread|turn)\//.test(m.method)), false);
  await restored.close();
});

test('native host stays alive and reports a clear error when configured codexPath is missing', { timeout: 10000 }, async t => {
  const prepared = fixture(t);
  const cfgPath = path.join(prepared.native, 'config.json');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cfg.codexPath = path.join(prepared.root, 'missing-codex.exe');
  fs.writeFileSync(cfgPath, JSON.stringify(cfg));
  const host = openHost(t, prepared);
  assert.equal((await host.request({ action: 'hello', protocolVersion: 2 })).status, 'idle');
  await assert.rejects(host.request({ action: 'connect' }), /未找到本地 Codex 程序/);
  await host.close();
});

test('Stage 2 native protocol: old extension rejected, A->B->A invalidates old revision, lost response reconciles, external config change invalidates cache, and concurrent config writers serialize', { timeout: 20000 }, async t => {
  const prepared = fixture(t);
  const dirA = path.join(prepared.root, 'proj-a');
  const dirB = path.join(prepared.root, 'proj-b');
  fs.mkdirSync(dirA); fs.mkdirSync(dirB);
  fs.writeFileSync(path.join(dirA, 'a.txt'), 'A_OK');
  fs.writeFileSync(path.join(dirB, 'b.txt'), 'B_OK');

  // 1. Old extension (missing protocolVersion) and pre-handshake commands are rejected with PROTOCOL_MISMATCH.
  const host = openHost(t, prepared);
  await assert.rejects(
    host.request({ action: 'hello' }),
    err => err.code === 'PROTOCOL_MISMATCH' && /协议 v2|重新加载/.test(err.message),
  );
  await assert.rejects(
    host.request({ action: 'connect' }),
    err => err.code === 'PROTOCOL_MISMATCH',
  );
  const h1 = await host.request({ action: 'hello', protocolVersion: 2 });
  assert.equal(h1.protocolVersion, 2);
  assert.equal(h1.hostRoot, path.dirname(prepared.native));
  const revInit = h1.projectRevision;

  // 2. A -> B -> A generates distinct revisions; old revA1 submits and mismatched approval revisions are rejected with PROJECT_CHANGED.
  const stateA1 = await host.request({ action: 'setProject', path: dirA, projectRevision: revInit });
  const revA1 = stateA1.projectRevision;
  assert.notEqual(revA1, revInit);
  const stateB = await host.request({ action: 'setProject', path: dirB, projectRevision: revA1 });
  const revB = stateB.projectRevision;
  const stateA2 = await host.request({ action: 'setProject', path: dirA, projectRevision: revB });
  const revA2 = stateA2.projectRevision;
  assert.notEqual(revA2, revA1);

  // Missing projectRevision on setProject / pickProject is rejected by v2 host.
  await assert.rejects(
    host.request({ action: 'setProject', path: dirB }),
    err => err.code === 'PROJECT_CHANGED',
  );
  await assert.rejects(
    host.request({ action: 'pickProject' }),
    err => err.code === 'PROJECT_CHANGED',
  );

  await assert.rejects(
    host.request({ action: 'submit', requestId: randomUUID(), source: 'https://chatgpt.com/c/aba-test', projectRevision: revA1, task: JSON.stringify({ tool: 'fs/readFile', arguments: { path: 'a.txt' } }) }),
    err => err.code === 'PROJECT_CHANGED',
  );

  // Command approval requires matching requestId AND matching revision (missing requestId or revA1 rejected; revA2 accepted).
  const cmdReq = { action: 'submit', requestId: randomUUID(), source: 'https://chatgpt.com/c/aba-test', projectRevision: revA2, task: JSON.stringify({ tool: 'command/exec', arguments: { command: ['command'] } }) };
  await host.request(cmdReq);
  const waiting = await host.waitFor(s => s.status === 'waiting_for_approval');
  await assert.rejects(
    host.request({ action: 'approve', approvalId: waiting.approvals[0].id, projectRevision: revA2, decision: 'accept' }),
    /失效/,
  );
  await assert.rejects(
    host.request({ action: 'approve', approvalId: waiting.approvals[0].id, requestId: cmdReq.requestId, projectRevision: revA1, decision: 'accept' }),
    err => err.code === 'PROJECT_CHANGED',
  );
  await host.request({ action: 'approve', approvalId: waiting.approvals[0].id, requestId: cmdReq.requestId, projectRevision: revA2, decision: 'accept' });
  const done = await host.waitFor(s => s.status === 'completed' && s.requestId === cmdReq.requestId);
  assert.equal(done.jobProjectRevision, revA2);

  // 3. Executed task whose response was "lost": reconnecting and re-handshaking reconciles read-only without replay.
  await host.close();
  const reconnected = openHost(t, prepared);
  const hReconcile = await reconnected.request({ action: 'hello', protocolVersion: 2 });
  assert.equal(hReconcile.requestId, cmdReq.requestId);
  assert.equal(hReconcile.status, 'completed');
  assert.equal(hReconcile.projectRevision, revA2);
  assert.equal(hReconcile.jobProjectRevision, revA2);
  // Submitting the exact same requestId returns existing snapshot without a second execution.
  const same = await reconnected.request(cmdReq);
  assert.equal(same.status, 'completed');
  assert.equal(prepared.messages().filter(m => m.method === 'command/exec').length, 1);

  // 4. External config writer updates disk revision -> running host stops accepting new executions on stale cache,
  //    then reloads on fresh hello WHILE preserving the unreconciled completed job for read-only reconciliation.
  const cfgPath = path.join(prepared.native, 'config.json');
  const onDisk = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const externalRev = randomUUID();
  fs.writeFileSync(cfgPath, JSON.stringify({ ...onDisk, projects: [{ id: 'project', name: 'proj-b', path: dirB }], projectRevision: externalRev }, null, 2));
  await assert.rejects(
    reconnected.request({ action: 'submit', requestId: randomUUID(), source: 'https://chatgpt.com/c/aba-test', projectRevision: revA2, task: JSON.stringify({ tool: 'fs/readFile', arguments: { path: 'a.txt' } }) }),
    err => err.code === 'PROJECT_CHANGED',
  );
  const refreshed = await reconnected.request({ action: 'hello', protocolVersion: 2 });
  assert.equal(refreshed.projectRevision, externalRev);
  assert.equal(refreshed.projects[0].path, dirB);
  assert.equal(refreshed.status, 'completed', 'config reload must preserve unreconciled terminal result');
  assert.equal(refreshed.requestId, cmdReq.requestId);
  assert.equal(refreshed.jobProjectRevision, revA2);
  assert.match(refreshed.result, /FIXTURE_COMMAND_OK/);
  // Read-only reconciliation by original identity still succeeds after config change without re-executing.
  const reconciledAfterChange = await reconnected.request(cmdReq);
  assert.equal(reconciledAfterChange.status, 'completed');
  assert.equal(reconciledAfterChange.requestId, cmdReq.requestId);
  assert.match(reconciledAfterChange.result, /FIXTURE_COMMAND_OK/);
  assert.equal(prepared.messages().filter(m => m.method === 'command/exec').length, 1);
  await reconnected.close();

  // 5. Two concurrent writers starting from the same revision -> at most one succeeds.
  const { updateConfigAtomic } = await import('../native/relay.mjs');
  const raceScript = `
    import { updateConfigAtomic } from ${JSON.stringify(new URL('../native/relay.mjs', import.meta.url).href)};
    const [cfgPath, expectedRevision, nextRevision] = process.argv.slice(1);
    try {
      updateConfigAtomic(cfgPath, {
        expectedRevision,
        transform: cur => ({ ...cur, projectRevision: nextRevision }),
      });
      process.stdout.write('OK:' + nextRevision);
    } catch (e) {
      process.stdout.write('ERR:' + (e.code || e.message));
      process.exitCode = 1;
    }
  `;
  const runWriter = nextRev => new Promise(resolve => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', raceScript, cfgPath, externalRev, nextRev], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.once('exit', code => resolve({ code, out }));
  });
  const revRace1 = randomUUID(), revRace2 = randomUUID();
  const [w1, w2] = await Promise.all([runWriter(revRace1), runWriter(revRace2)]);
  const winners = [w1, w2].filter(r => r.code === 0);
  assert.equal(winners.length, 1, `exactly one concurrent writer must win: ${JSON.stringify([w1, w2])}`);
  const finalCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.ok([revRace1, revRace2].includes(finalCfg.projectRevision));
  assert.ok(typeof updateConfigAtomic === 'function');
});

test('Stage 2 configure.mjs: same-config reinstall and first-time projectRevision backfill preserve state without archiving', { timeout: 15000 }, async t => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentlane-cfg-stage2-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const fakeRoot = path.join(scratch, 'app');
  const nativeDir = path.join(fakeRoot, 'native');
  const dataDir = path.join(nativeDir, 'data');
  const scriptsDir = path.join(fakeRoot, 'scripts');
  const projDir = path.join(scratch, 'workspace');
  for (const d of [nativeDir, dataDir, scriptsDir, projDir]) fs.mkdirSync(d, { recursive: true });
  for (const f of ['relay.mjs', 'capabilities.mjs', 'codex.mjs', 'framing.mjs']) {
    fs.copyFileSync(path.join(projectRoot, 'native', f), path.join(nativeDir, f));
  }
  fs.copyFileSync(path.join(projectRoot, 'scripts', 'configure.mjs'), path.join(scriptsDir, 'configure.mjs'));
  const fakeCodex = path.join(scratch, 'codex.exe');
  fs.writeFileSync(fakeCodex, 'stub');
  const statePath = path.join(dataDir, 'tool-state.json');
  fs.writeFileSync(statePath, JSON.stringify({ version: 2, status: 'completed', seen: ['r1'] }));
  // Seed legacy config.json WITHOUT projectRevision.
  const cfgPath = path.join(nativeDir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    extensionId, codexPath: fakeCodex, maxMode: 'read-only',
    projects: [{ id: 'project', name: path.basename(projDir), path: projDir }],
  }, null, 2));

  const runConfigure = args => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(scriptsDir, 'configure.mjs'), ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', d => { err += d; });
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(err || `exit ${code}`)));
  });

  // 1. First run backfills projectRevision on identical legacy config -> MUST NOT archive tool-state.json.
  await runConfigure([extensionId, projDir, fakeCodex, 'read-only']);
  const cfg1 = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.ok(cfg1.projectRevision, 'backfilled projectRevision');
  assert.equal(fs.existsSync(statePath), true, 'must keep existing tool-state.json on first backfill');
  assert.equal(fs.readdirSync(dataDir).some(n => n.startsWith('previous-install-')), false);

  // 2. Second run with exact same config preserves the exact same projectRevision.
  await runConfigure([extensionId, projDir, fakeCodex, 'read-only']);
  const cfg2 = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.equal(cfg2.projectRevision, cfg1.projectRevision);
  assert.equal(fs.readdirSync(dataDir).some(n => n.startsWith('previous-install-')), false);

  // 3. Effective change (different project directory) allocates a new revision and archives previous state.
  const projDir2 = path.join(scratch, 'workspace-2');
  fs.mkdirSync(projDir2);
  await runConfigure([extensionId, projDir2, fakeCodex, 'read-only']);
  const cfg3 = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.notEqual(cfg3.projectRevision, cfg1.projectRevision);
  assert.equal(fs.readdirSync(dataDir).some(n => n.startsWith('previous-install-')), true);

  // 4. Real configure.mjs concurrent race: two installer processes ready on the same initial revision -> at most one succeeds.
  const projRaceA = path.join(scratch, 'race-a'), projRaceB = path.join(scratch, 'race-b');
  fs.mkdirSync(projRaceA); fs.mkdirSync(projRaceB);
  const lockPath = `${cfgPath}.lock`;
  fs.writeFileSync(lockPath, 'hold-both-until-ready', { flag: 'wx' });
  const spawnConfigure = (args, extraNodeArgs = []) => new Promise(resolve => {
    const child = spawn(process.execPath, [...extraNodeArgs, path.join(scriptsDir, 'configure.mjs'), ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.once('exit', code => resolve({ code, stdout, stderr }));
  });
  const pA = spawnConfigure([extensionId, projRaceA, fakeCodex, 'read-only']);
  const pB = spawnConfigure([extensionId, projRaceB, fakeCodex, 'read-only']);
  // Give both processes time to read the same initialRevision before releasing the lock.
  await new Promise(resolve => setTimeout(resolve, 120));
  fs.unlinkSync(lockPath);
  const [resA, resB] = await Promise.all([pA, pB]);
  const winners = [resA, resB].filter(r => r.code === 0);
  const losers = [resA, resB].filter(r => r.code !== 0);
  assert.equal(winners.length, 1, `at most one configure.mjs race process may win: ${JSON.stringify([resA, resB])}`);
  assert.equal(losers.length, 1);
  assert.match(losers[0].stderr, /配置已变化|正在被另一操作修改/);
  const afterRace = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.equal(afterRace.projects[0].path, resA.code === 0 ? projRaceA : projRaceB);

  // 5. Simulated final config.json rename failure leaves BOTH old config/revision AND tool-state.json readable in place.
  const preFailCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const preservedState = { version: 2, status: 'completed', seen: ['keep-me'], requestId: randomUUID(), result: 'KEEP_ON_FAIL', events: [], approvals: [] };
  fs.writeFileSync(statePath, JSON.stringify(preservedState));
  const failHookPath = path.join(scratch, 'fail-rename-hook.mjs');
  fs.writeFileSync(failHookPath, `
    import fs from 'node:fs';
    const origRename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (String(to).endsWith('config.json')) {
        const e = new Error('EPERM: simulated config.json replace failure');
        e.code = 'EPERM';
        throw e;
      }
      return origRename(from, to);
    };
  `);
  const projFail = path.join(scratch, 'workspace-fail');
  fs.mkdirSync(projFail);
  const failedInstall = await spawnConfigure([extensionId, projFail, fakeCodex, 'read-only'], ['--import', `file:///${failHookPath.replace(/\\/g, '/')}`]);
  assert.notEqual(failedInstall.code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(cfgPath, 'utf8')), preFailCfg, 'old config and revision must stay intact on rename failure');
  assert.equal(fs.existsSync(statePath), true, 'tool-state.json must remain at original path when config replace fails');
  assert.deepEqual(JSON.parse(fs.readFileSync(statePath, 'utf8')), preservedState);

  // 6. Simulated Windows EPERM on deleting old tool-state.json after config write:
  //    retrying same config while still locked MUST still fail; after unlock, same-config retry cleans stale state and succeeds.
  const failUnlinkHook = path.join(scratch, 'fail-unlink-hook.mjs');
  fs.writeFileSync(failUnlinkHook, `
    import fs from 'node:fs';
    const origUnlink = fs.unlinkSync;
    fs.unlinkSync = target => {
      if (String(target).endsWith('tool-state.json')) {
        const e = new Error('EPERM: simulated locked tool-state.json');
        e.code = 'EPERM';
        throw e;
      }
      return origUnlink(target);
    };
  `);
  const projNext = path.join(scratch, 'workspace-clean-retry');
  fs.mkdirSync(projNext);
  const hookArgs = ['--import', `file:///${failUnlinkHook.replace(/\\/g, '/')}`];
  const firstFail = await spawnConfigure([extensionId, projNext, fakeCodex, 'read-only'], hookArgs);
  assert.notEqual(firstFail.code, 0, 'configure must fail when old tool-state.json cannot be deleted');
  const cfgAfterFail = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.equal(cfgAfterFail.projects[0].path, projNext);
  assert.equal(fs.existsSync(statePath), true, 'stale tool-state.json remained locked');

  const stillLockedRetry = await spawnConfigure([extensionId, projNext, fakeCodex, 'read-only'], hookArgs);
  assert.notEqual(stillLockedRetry.code, 0, 'same-config retry must still fail while old tool-state.json remains locked');
  assert.equal(fs.existsSync(statePath), true);

  const unlockedRetry = await spawnConfigure([extensionId, projNext, fakeCodex, 'read-only']);
  assert.equal(unlockedRetry.code, 0, unlockedRetry.stderr);
  assert.equal(fs.existsSync(statePath), false, 'unlocked same-config retry must delete stale tool-state.json');
  assert.equal(fs.existsSync(path.join(dataDir, '.pending-state-cleanup.json')), false);
  assert.equal(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).projects[0].path, projNext);
});
