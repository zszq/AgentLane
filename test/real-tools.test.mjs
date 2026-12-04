import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { CodexClient } from '../native/codex.mjs';
import { Relay } from '../native/relay.mjs';

test('real Codex direct file tools need no model; command sandbox fails closed when unavailable', { skip: !process.env.AGENTLANE_CODEX_PATH, timeout: 60000 }, async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentlane-real-tools-')));
  const home = path.join(root, 'empty-codex-home'), project = path.join(root, 'project');
  fs.mkdirSync(home); fs.mkdirSync(project); fs.writeFileSync(path.join(project, 'README.md'), 'REAL_READ_OK');
  fs.writeFileSync(path.join(home, 'config.toml'), '[analytics]\nenabled = false\n[feedback]\nenabled = false\n[windows]\nsandbox = "unelevated"\n');
  const client = new CodexClient(process.env.AGENTLANE_CODEX_PATH, { spawnImpl: (file, args, options) => spawn(file, args, { ...options, cwd: project, env: { ...process.env, CODEX_HOME: home } }) });
  const calls = [], request = client.request.bind(client);
  client.request = (method, params) => { calls.push(method); return request(method, params); };
  t.after(async () => {
    const exited = client.child && client.child.exitCode === null ? once(client.child, 'exit') : Promise.resolve();
    client.close(); await exited;
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const relay = (mode, writeTarget) => new Relay({ config: { maxMode: mode, writeTarget, projects: [{ id: 'p', name: 'Disposable', path: project }] }, client, statePath: path.join(root, (writeTarget ? 'pilot' : mode) + '.json'), emit() {} });
  const run = async (bridge, tool, args, approve = false) => {
    await bridge.submit({ requestId: randomUUID(), source: 'https://chatgpt.com/c/direct-tools-fixture', task: JSON.stringify({ tool, arguments: args }) });
    if (approve) bridge.respond({ approvalId: bridge.state.approvals[0].id, decision: 'accept' });
    await bridge.job; return bridge.snapshot();
  };
  const readOnly = relay('read-only');
  assert.match((await run(readOnly, 'fs/readFile', { path: 'README.md' })).result, /REAL_READ_OK/);
  assert.equal((await run(readOnly, 'fs/readDirectory', { path: '.' })).status, 'completed');
  const denied = await run(readOnly, 'command/exec', { command: [process.execPath, '-e', "require('fs').writeFileSync('denied.txt','must not be written')"] }, true);
  assert.equal(fs.existsSync(path.join(project, 'denied.txt')), false, 'readOnly sandbox unexpectedly allowed a write');
  assert.notEqual(denied.status, 'completed');
  const filePilot = relay('workspace-write', 'README.md');
  const before = JSON.parse((await run(filePilot, 'fs/readFile', { path: 'README.md' })).result);
  const fileWritten = await run(filePilot, 'fs/writeFile', { path: 'README.md', text: 'DIRECT_FILE_WRITE_OK', expectedSha256: before.sha256 }, true);
  assert.equal(fileWritten.status, 'completed', fileWritten.error);
  assert.equal(JSON.parse(fileWritten.result).verified, true);
  assert.equal(fs.readFileSync(path.join(project, 'README.md'), 'utf8'), 'DIRECT_FILE_WRITE_OK');
  const writable = relay('workspace-write');
  const written = await run(writable, 'command/exec', { command: [process.execPath, '-e', "require('fs').writeFileSync('approved.txt','DIRECT_WRITE_OK');console.log('DIRECT_WRITE_OK')"] }, true);
  if (/CreateRestrictedToken failed/.test(written.error)) {
    assert.equal(fs.existsSync(path.join(project, 'approved.txt')), false);
    assert.equal(written.status, 'failed');
    t.diagnostic('Command execution unavailable in this restricted Windows process: ' + written.error);
    assert.equal(calls.some(method => /^(thread|turn)\//.test(method)), false);
    assert.equal(fs.existsSync(path.join(home, 'auth.json')), false);
    return;
  }
  assert.equal(written.status, 'completed', written.error || written.result);
  assert.equal(fs.readFileSync(path.join(project, 'approved.txt'), 'utf8'), 'DIRECT_WRITE_OK');
  const outside = await run(writable, 'command/exec', { command: [process.execPath, '-e', "require('fs').writeFileSync('../outside.txt','must not be written')"] }, true);
  assert.equal(fs.existsSync(path.join(root, 'outside.txt')), false, 'workspaceWrite sandbox unexpectedly allowed writing outside the project');
  assert.notEqual(outside.status, 'completed');
  assert.equal(fs.existsSync(path.join(home, 'auth.json')), false);
  assert.equal(calls.some(method => /^(thread|turn)\//.test(method)), false);
});
