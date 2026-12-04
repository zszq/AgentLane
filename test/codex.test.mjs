import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { CodexClient, resolveCodexPath } from '../native/codex.mjs';

function fakeProcess() {
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.kill = () => { child.stdin.destroy(); child.stdout.end(); child.stderr.end(); child.emit('exit', 0); };
  child.stdin.on('data', bytes => {
    for (const line of bytes.toString().trim().split('\n')) {
      const message = JSON.parse(line);
      if (message.method === 'initialize') child.stdout.write(JSON.stringify({ id: message.id, result: { userAgent: 'test' } }) + '\n');
    }
  });
  return child;
}
test('Codex transport initializes once, routes responses and rejects an unfinished call on disconnect', async () => {
  let spawns = 0;
  const child = fakeProcess();
  const client = new CodexClient('codex.exe', { spawnImpl: (file, args, options) => {
    spawns++; assert.equal(file, 'codex.exe'); assert.equal(options.shell, false); assert.equal(options.windowsHide, true); return child;
  } });
  assert.equal((await client.start()).userAgent, 'test'); await client.start(); assert.equal(spawns, 1);
  const request = client.request('fs/readDirectory', { path: 'fixture' });
  const rejected = assert.rejects(request, /closed/);
  child.kill(); await rejected;
});
test('transport times out without retrying a task and forwards server requests separately', async () => {
  const child = fakeProcess(); const client = new CodexClient('codex', { spawnImpl: () => child, timeout: 15 });
  await client.start();
  const seen = once(client, 'request');
  child.stdout.write(JSON.stringify({ id: 'approval-1', method: 'approval', params: {} }) + '\n');
  assert.equal((await seen)[0].id, 'approval-1');
  await assert.rejects(client.request('fs/readDirectory', {}), /do not automatically retry/);
  client.close();
});
test('transport rejects every model entry point before writing to the process', async () => {
  const child = fakeProcess(); const client = new CodexClient('codex', { spawnImpl: () => child });
  await client.start();
  for (const method of ['thread/start', 'thread/resume', 'turn/start']) await assert.rejects(client.request(method, {}), /forbids/);
  assert.equal(client.pending.size, 0); client.close();
});
test('resolveCodexPath follows a unique updated Codex Desktop binary and fails closed otherwise', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentlane-codex-resolve-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const binRoot = path.join(root, 'OpenAI', 'Codex', 'bin');
  const stale = path.join(binRoot, '5b4923dff14fbe66', 'codex.exe');
  const updatedDir = path.join(binRoot, '05cc0fd428644ef6');
  const updated = path.join(updatedDir, 'codex.exe');
  fs.mkdirSync(updatedDir, { recursive: true });
  fs.writeFileSync(updated, 'stub');
  assert.equal(resolveCodexPath(updated, { localAppData: root }), updated);
  assert.equal(resolveCodexPath(stale, { localAppData: root }), updated);
  assert.equal(resolveCodexPath(path.join(root, 'other', 'codex.exe'), { localAppData: root }), null);
  const secondDir = path.join(binRoot, 'ffffffffffffffff');
  fs.mkdirSync(secondDir, { recursive: true });
  fs.writeFileSync(path.join(secondDir, 'codex.exe'), 'stub');
  assert.equal(resolveCodexPath(stale, { localAppData: root }), null);
});
