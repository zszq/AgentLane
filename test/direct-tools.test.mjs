import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Relay, validateProjectDir } from '../native/relay.mjs';

class FakeCodex extends EventEmitter {
  calls = []; rejected = [];
  async start() { return { userAgent: 'codex-test-no-model' }; }
  async request(method, params) {
    this.calls.push({ method, params });
    if (method === 'fs/readFile') return { dataBase64: fs.readFileSync(params.path).toString('base64') };
    if (method === 'fs/readDirectory') return { entries: [{ fileName: 'README.md', isDirectory: false }] };
    if (method === 'fs/writeFile') { fs.writeFileSync(params.path, Buffer.from(params.dataBase64, 'base64')); return {}; }
    if (method === 'command/exec') return { exitCode: 0, stdout: 'DIRECT_COMMAND_OK', stderr: '' };
    if (method === 'command/exec/terminate') return {};
    throw new Error('MODEL OR UNSUPPORTED RPC: ' + method);
  }
  reject(id) { this.rejected.push(id); }
}
function fixture(t, mode = 'read-only', writeTarget) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentlane-tools-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'README.md'), 'RELAY_READ_OK_2026');
  const client = new FakeCodex();
  const options = { config: { maxMode: mode, writeTarget, projectRevision: randomUUID(), projects: [{ id: 'p', name: 'Test', path: root }] }, client, statePath: path.join(root, 'state.json'), emit() {} };
  const relay = new Relay(options);
  const task = (tool = 'fs/readFile', args = { path: 'README.md' }) => ({ requestId: randomUUID(), source: 'https://chatgpt.com/c/test-123', task: JSON.stringify({ tool, arguments: args }) });
  return { relay, client, options, task, root };
}
async function settled(relay) {
  for (let i = 0; i < 100; i++) {
    if (!['starting', 'running', 'cancelling'].includes(relay.state.status)) return relay.snapshot();
    await new Promise(setImmediate);
  }
  throw new Error('Fixture did not settle: ' + relay.state.status);
}
test('direct read returns actual output, deduplicates and never starts a model', async t => {
  const { relay, client, task, root } = fixture(t); const input = task();
  await Promise.all([relay.submit(input), relay.submit(input)]);
  assert.equal((await settled(relay)).status, 'completed');
  assert.match(relay.state.result, /RELAY_READ_OK_2026/);
  await relay.submit(input);
  assert.deepEqual(client.calls, [{ method: 'fs/readFile', params: { path: path.join(root, 'README.md') } }]);
  assert.equal(relay.state.threadId, undefined);
  await assert.rejects(relay.submit({ ...input, task: 'changed' }), /ID/);
});
test('natural language, model RPCs and permission overrides fail without contacting Codex', async t => {
  const { relay, client, task } = fixture(t);
  for (const body of ['read a file', JSON.stringify({ tool: 'turn/start', arguments: {} }), JSON.stringify({ tool: 'command/exec', arguments: { command: ['x'], sandboxPolicy: {} } })]) {
    await relay.submit({ ...task(), task: body }); assert.equal((await settled(relay)).status, 'failed');
  }
  assert.deepEqual(client.calls, []);
});
test('read paths reject traversal, absolute escape, symlink escape and oversized files', async t => {
  const { relay, client, task, root } = fixture(t);
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentlane-outside-')));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 'private.txt'), 'DO_NOT_READ');
  fs.symlinkSync(outside, path.join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  fs.writeFileSync(path.join(root, 'large.txt'), 'x'.repeat(65537));
  for (const file of ['../private.txt', path.join(outside, 'private.txt'), 'escape/private.txt', 'large.txt']) {
    await relay.submit(task('fs/readFile', { path: file })); assert.equal((await settled(relay)).status, 'failed');
  }
  assert.deepEqual(client.calls, []);
});
test('commands require one-time local approval and forced read-only policy', async t => {
  const { relay, client, task, root } = fixture(t);
  await relay.submit(task('command/exec', { command: ['test-executable', 'hello'] }));
  assert.equal(relay.state.status, 'waiting_for_approval'); assert.equal(client.calls.length, 0);
  const id = relay.state.approvals[0].id;
  assert.throws(() => relay.respond({ approvalId: id, decision: 'acceptForSession' }));
  relay.respond({ approvalId: id, decision: 'accept' });
  assert.equal((await settled(relay)).status, 'completed'); assert.match(relay.state.result, /DIRECT_COMMAND_OK/);
  assert.deepEqual(client.calls[0].params.sandboxPolicy, { type: 'readOnly', networkAccess: false });
  assert.equal(client.calls[0].params.cwd, root);
  assert.throws(() => relay.respond({ approvalId: id, decision: 'accept' }));
});
test('denial and cancellation never run a pending command', async t => {
  const { relay, client, task } = fixture(t);
  await relay.submit(task('command/exec', { command: ['test-executable'] }));
  relay.respond({ approvalId: relay.state.approvals[0].id, decision: 'decline' }); assert.equal(relay.state.status, 'cancelled');
  await relay.submit(task('command/exec', { command: ['test-executable'] }));
  await relay.cancel(); assert.equal(relay.state.status, 'cancelled'); assert.deepEqual(client.calls, []);
});
test('page cannot change configured project, conversation or permission mode', async t => {
  const { relay, task } = fixture(t);
  await assert.rejects(relay.submit({ ...task(), projectId: 'elsewhere' }));
  await assert.rejects(relay.submit({ ...task(), mode: 'workspace-write' }));
  await relay.submit(task()); await settled(relay);
  await assert.rejects(relay.submit({ ...task(), source: 'https://chatgpt.com/c/other' }), /新建/);
});
test('workspace-write commands remain approved and limited to configured writable root', async t => {
  const { relay, client, task, root } = fixture(t, 'workspace-write');
  await relay.submit(task('command/exec', { command: ['test-executable'] }));
  relay.respond({ approvalId: relay.state.approvals[0].id, decision: 'accept' }); await settled(relay);
  assert.deepEqual(client.calls[0].params.sandboxPolicy, { type: 'workspaceWrite', writableRoots: [root], networkAccess: false, excludeSlashTmp: true, excludeTmpdirEnvVar: true });
});
test('restart cancels unapproved waits, never replays uncertain running work, and unexpected server approvals fail closed', async t => {
  const { relay, client, task, options } = fixture(t);
  await relay.submit(task('command/exec', { command: ['test-executable'] }));
  assert.equal(relay.state.status, 'waiting_for_approval');
  const afterApprovalWait = new Relay({ ...options, client: new FakeCodex() });
  assert.equal(afterApprovalWait.state.status, 'cancelled');
  assert.deepEqual(afterApprovalWait.state.approvals, []);
  await afterApprovalWait.submit(task());
  assert.equal((await settled(afterApprovalWait)).status, 'completed');

  const slow = fixture(t);
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  slow.client.request = () => { markStarted(); return new Promise(() => {}); };
  await slow.relay.submit(slow.task('command/exec', { command: ['slow-cmd'] }));
  slow.relay.respond({ approvalId: slow.relay.state.approvals[0].id, decision: 'accept' });
  await started;
  const restored = new Relay({ ...slow.options, client: new FakeCodex() });
  assert.equal(restored.state.status, 'unknown'); assert.deepEqual(restored.state.approvals, []);
  await assert.rejects(restored.submit(slow.task()), /未确认/);
  client.emit('request', { id: 'unexpected', method: 'item/permissions/requestApproval' });
  assert.deepEqual(client.rejected, ['unexpected']);
});
const digest = data => createHash('sha256').update(data).digest('hex');

test('single-file pilot previews exact bytes, approves once and verifies the result', async t => {
  const { relay, client, task, root } = fixture(t, 'workspace-write', 'README.md');
  const target = path.join(root, 'README.md'), before = '旧内容\r\n', after = '新内容\r\n';
  fs.writeFileSync(target, before);
  assert.deepEqual(relay.snapshot().tools, ['fs/readFile', 'fs/readDirectory', 'fs/writeFile']);
  assert.equal(relay.snapshot().writeTarget, 'README.md');
  const input = task('fs/writeFile', { path: 'README.md', text: after, expectedSha256: digest(before) });
  await relay.submit(input);
  assert.equal(relay.state.status, 'waiting_for_approval'); assert.equal(client.calls.length, 0);
  const approval = relay.state.approvals[0];
  assert.equal(approval.method, 'item/fileChange/requestApproval');
  assert.deepEqual(approval.params.preview, { before, after, beforeSha256: digest(before), afterSha256: digest(after) });
  assert.equal(approval.params.arguments.path, 'README.md');
  assert.equal(fs.readFileSync(target, 'utf8'), before);
  assert.throws(() => relay.respond({ approvalId: approval.id, decision: 'acceptForSession' }));
  relay.respond({ approvalId: approval.id, decision: 'accept' });
  await settled(relay);
  assert.equal(relay.state.status, 'completed');
  assert.deepEqual(JSON.parse(relay.state.result), { tool: 'fs/writeFile', path: 'README.md', previousSha256: digest(before), sha256: digest(after), verified: true });
  assert.deepEqual(client.calls, [{ method: 'fs/writeFile', params: { path: target, dataBase64: Buffer.from(after).toString('base64') } }]);
  assert.throws(() => relay.respond({ approvalId: approval.id, decision: 'accept' }), /失效/);
  await relay.submit(input);
  assert.equal(client.calls.length, 1);
  assert.equal(fs.readFileSync(target, 'utf8'), after);
});

test('denied or stale single-file approvals leave disk untouched', async t => {
  const { relay, client, task, root } = fixture(t, 'workspace-write', 'README.md');
  const target = path.join(root, 'README.md'), before = fs.readFileSync(target);
  const attempt = () => task('fs/writeFile', { path: 'README.md', text: 'proposed', expectedSha256: digest(before) });
  await relay.submit(attempt());
  relay.respond({ approvalId: relay.state.approvals[0].id, decision: 'decline' });
  assert.equal(relay.state.status, 'cancelled'); assert.match(relay.state.error, /拒绝文件写入/);
  assert.deepEqual(fs.readFileSync(target), before);
  await relay.submit(attempt());
  fs.writeFileSync(target, 'other process saved first');
  relay.respond({ approvalId: relay.state.approvals[0].id, decision: 'accept' }); await settled(relay);
  assert.equal(relay.state.status, 'failed'); assert.match(relay.state.error, /文件已改变/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'other process saved first');
  fs.writeFileSync(target, before);
  await relay.submit(attempt());
  fs.renameSync(target, path.join(root, 'original-copy'));
  fs.writeFileSync(target, before);
  relay.respond({ approvalId: relay.state.approvals[0].id, decision: 'accept' }); await settled(relay);
  assert.equal(relay.state.status, 'failed'); assert.match(relay.state.error, /文件已改变/);
  assert.deepEqual(fs.readFileSync(target), before);
  assert.deepEqual(client.calls, []);
});

test('pilot rejects other tools, paths, links and unsupported text before approval', async t => {
  for (const config of [['read-only', 'README.md'], ['workspace-write', undefined]]) {
    const f = fixture(t, ...config);
    await f.relay.submit(f.task('fs/writeFile', { path: 'README.md', text: 'hello', expectedSha256: digest('RELAY_READ_OK_2026') }));
    assert.equal(f.relay.state.status, 'failed');
    assert.equal(f.relay.snapshot().tools.includes('fs/writeFile'), false);
    assert.deepEqual(f.client.calls, []);
  }
  const multiple = fixture(t, 'workspace-write', 'README.md');
  multiple.options.config.projects.push({ ...multiple.options.config.projects[0], id: 'additional' });
  await multiple.relay.submit(multiple.task('fs/writeFile', { path: 'README.md', text: 'hello', expectedSha256: digest('RELAY_READ_OK_2026') }));
  assert.equal(multiple.relay.state.status, 'failed');
  assert.deepEqual(multiple.client.calls, []);
  const { relay, client, task, root } = fixture(t, 'workspace-write', 'README.md');
  const target = path.join(root, 'README.md');
  await relay.submit(task('command/exec', { command: ['test-executable'] }));
  assert.equal(relay.state.status, 'failed');
  for (const requested of ['new.txt', '../escape.txt', 'any/../README.md', target]) {
    await relay.submit(task('fs/writeFile', { path: requested, text: 'hello', expectedSha256: digest('RELAY_READ_OK_2026') }));
    assert.equal(relay.state.status, 'failed');
  }
  for (const bytes of [Buffer.from('\uFEFFBOM'), Buffer.from([0xc0, 0x80]), Buffer.from('one\nmixed\r\n'), Buffer.alloc(65537, 120)]) {
    fs.writeFileSync(target, bytes);
    await relay.submit(task('fs/writeFile', { path: 'README.md', text: 'hello', expectedSha256: digest(bytes) }));
    assert.equal(relay.state.status, 'failed');
  }
  const before = 'old\r\n';
  fs.writeFileSync(target, before);
  for (const text of ['LF\n', 'NUL\0', '\uD800']) {
    await relay.submit(task('fs/writeFile', { path: 'README.md', text, expectedSha256: digest(before) }));
    assert.equal(relay.state.status, 'failed');
  }
  fs.linkSync(target, path.join(root, 'same-file-hardlink'));
  await relay.submit(task('fs/writeFile', { path: 'README.md', text: 'new\r\n', expectedSha256: digest(before) }));
  assert.equal(relay.state.status, 'failed');
  assert.deepEqual(client.calls, []);
  assert.deepEqual(relay.state.approvals, []);
});

test('a lost or cancelled write response cannot claim success or cause a second write', async t => {
  const { relay, client, task } = fixture(t, 'workspace-write', 'README.md');
  const input = task('fs/writeFile', { path: 'README.md', text: 'proposed', expectedSha256: digest('RELAY_READ_OK_2026') });
  let finishCall, markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  client.request = (method, params) => {
    client.calls.push({ method, params });
    markStarted();
    return new Promise(resolve => { finishCall = resolve; });
  };
  await relay.submit(input);
  relay.respond({ approvalId: relay.state.approvals[0].id, decision: 'accept' });
  await started;
  await relay.cancel();
  assert.equal(relay.state.status, 'unknown');
  assert.throws(() => relay.reset());
  await relay.submit(input);
  await assert.rejects(relay.submit(task()), /未确认/);
  finishCall({});
  await relay.job;
  assert.equal(relay.state.status, 'unknown'); assert.equal(relay.state.result, '');
  assert.throws(() => relay.reset(), /写入结果未确认/);
  assert.equal(relay.reset({ acknowledge: true }).status, 'idle');
  await assert.rejects(relay.submit(input), /旧任务 ID 已使用|重复/);
  assert.equal(client.calls.length, 1);
});

test('a successful write RPC without matching disk bytes is not verified', async t => {
  const { relay, client, task } = fixture(t, 'workspace-write', 'README.md');
  client.request = async () => ({});
  await relay.submit(task('fs/writeFile', { path: 'README.md', text: 'proposed', expectedSha256: digest('RELAY_READ_OK_2026') }));
  relay.respond({ approvalId: relay.state.approvals[0].id, decision: 'accept' });
  await settled(relay);
  assert.equal(relay.state.status, 'unknown');
  assert.match(relay.state.error, /读回内容与已审批内容不一致/);
  assert.equal(relay.state.result, '');
});

test('setProject keeps in-memory config and session grants untouched when persisting config fails', async t => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentlane-atomic-cfg-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dirA = path.join(base, 'a'), dirB = path.join(base, 'b');
  fs.mkdirSync(dirA); fs.mkdirSync(dirB);
  const client = new FakeCodex();
  const badConfigPath = path.join(base, 'missing-subdir', 'config.json');
  const relay = new Relay({
    config: { maxMode: 'workspace-write', writeTarget: 'note.txt', projects: [{ id: 'project', name: 'a', path: dirA }] },
    client, statePath: path.join(base, 'state.json'), configPath: badConfigPath, emit() {},
  });
  const initialRev = relay.config.projectRevision;
  relay.grantSession('https://chatgpt.com/c/test-123', 'project', 'workspace-write', 'command/exec:git');
  assert.throws(() => relay.setProject(dirB));
  assert.equal(relay.config.projects[0].path, dirA);
  assert.equal(relay.config.maxMode, 'workspace-write');
  assert.equal(relay.config.writeTarget, 'note.txt');
  assert.equal(relay.config.projectRevision, initialRev);
  assert.equal(relay.isSessionAllowed('https://chatgpt.com/c/test-123', 'project', 'workspace-write', 'command/exec:git'), true);
});

test('fs/readFile returns 64 KiB plain UTF-8 losslessly and fails explicitly when JSON escaping exceeds transport cap', async t => {
  const { relay, task, root } = fixture(t);
  const fullText = 'a'.repeat(65536);
  fs.writeFileSync(path.join(root, 'full-64k.txt'), fullText);
  await relay.submit(task('fs/readFile', { path: 'full-64k.txt' }));
  const ok = await settled(relay);
  assert.equal(ok.status, 'completed');
  const parsed = JSON.parse(ok.result);
  assert.equal(parsed.text.length, 65536);
  assert.equal(parsed.sha256, digest(fullText));

  fs.writeFileSync(path.join(root, 'escaped-64k.txt'), '"'.repeat(65536));
  await relay.submit(task('fs/readFile', { path: 'escaped-64k.txt' }));
  const failed = await settled(relay);
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /超出 72000 字符/);
  assert.equal(failed.result, '');
});

test('validateProjectDir rejects disk roots and enclosing native/codex/policy directories', async t => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentlane-validate-dir-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const nativeDir = path.join(base, 'native'), projectDir = path.join(base, 'project');
  fs.mkdirSync(nativeDir); fs.mkdirSync(projectDir);
  assert.throws(() => validateProjectDir(path.parse(base).root), /磁盘根目录/);
  assert.throws(() => validateProjectDir(base, { nativeDir }), /AgentLane 本地配置目录/);
  assert.equal(validateProjectDir(projectDir, { nativeDir }), projectDir);
});
