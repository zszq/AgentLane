import { spawn } from 'node:child_process';
import path from 'node:path';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { FrameDecoder, encodeFrame } from '../native/framing.mjs';

const [launcher, extensionId] = process.argv.slice(2);
if (!launcher || !/^[a-p]{32}$/.test(extensionId || '')) throw new Error('Usage: node scripts/native-smoke.mjs <prepared AgentLaneHost.exe> <extension-id>');
const child = spawn(path.resolve(launcher), [`chrome-extension://${extensionId}/`], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false });
const decoder = new FrameDecoder();
const replies = new Map();
let nextId = 0;
child.stderr.on('data', () => {});
child.on('error', error => { for (const p of replies.values()) p.reject(error); });
child.on('exit', code => { for (const p of replies.values()) p.reject(new Error(`Host exited before reply (${code})`)); });
child.stdout.on('data', bytes => {
  try {
    for (const message of decoder.push(bytes)) {
      const pending = replies.get(message.id);
      if (!pending) continue;
      replies.delete(message.id);
      clearTimeout(pending.timer);
      message.ok ? pending.resolve(message.result) : pending.reject(new Error(message.error));
    }
  } catch (error) { for (const p of replies.values()) p.reject(error); }
});
function request(action, params = {}) {
  const id = String(++nextId);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { replies.delete(id); reject(new Error(`Native host timed out: ${action}`)); }, 25000);
    replies.set(id, { resolve, reject, timer });
    child.stdin.write(encodeFrame({ ...params, id, action }));
  });
}
async function runTool(tool, args, projectRevision) {
  await request('submit', { requestId: randomUUID(), source: 'https://chatgpt.com/c/direct-tools-smoke-fixture',
    projectRevision, task: JSON.stringify({ tool, arguments: args }) });
  const deadline = Date.now() + 15000;
  let state;
  do {
    state = await request('hello', { protocolVersion: 2 });
    if (!['starting', 'running'].includes(state.status)) break;
    await new Promise(resolve => setTimeout(resolve, 30));
  } while (Date.now() < deadline);
  assert.equal(state.status, 'completed', state.error);
  return state;
}
try {
  const hello = await request('hello', { protocolVersion: 2 });
  if (hello.protocolVersion !== 2 || !hello.projectRevision) throw new Error('Smoke test requires native protocol v2');
  if (hello.status !== 'idle') throw new Error('Smoke test requires a fresh prepared fixture');
  const connected = await request('connect');
  if (!connected.connected) throw new Error('Codex did not connect');
  const state = await runTool('fs/readFile', { path: 'README.md' }, connected.projectRevision);
  assert.match(state.result, /RELAY_READ_OK_2026/);
  assert.equal(state.threadId, undefined);
  let capabilityCatalog = 'not configured';
  if (connected.tools.includes('capabilities/list')) {
    const catalog = JSON.parse((await runTool('capabilities/list', {}, connected.projectRevision)).result);
    assert.equal(catalog.tool, 'capabilities/list');
    assert.ok(catalog.builtins.includes('fs/readFile'));
    capabilityCatalog = 'passed';
  }
  console.log(JSON.stringify({ nativeFraming: 'passed', windowsLauncher: 'passed', codexHandshake: 'passed',
    directFileRead: 'passed', capabilityCatalog, expectedMarker: 'RELAY_READ_OK_2026', codexVersion: connected.codexVersion, modelTurnStarted: false }, null, 2));
} catch (error) { console.error(error.message); process.exitCode = 1; }
finally {
  for (const p of replies.values()) clearTimeout(p.timer);
  replies.clear(); child.stdin.end();
  const timer = setTimeout(() => child.kill(), 5000);
  child.once('exit', () => clearTimeout(timer));
}
