import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CapabilityCatalog } from '../native/capabilities.mjs';
import { Relay } from '../native/relay.mjs';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';

test('the daily browser MCP uses local environment and parameters and exposes only the selected tab', async t => {
  const base = fs.realpathSync(tmpdir());
  const dir = fs.mkdtempSync(path.join(base, 'agentlane-mcp-test-'));
  assert.equal(path.dirname(fs.realpathSync(dir)), base);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const policyPath = path.join(dir, 'policy.json');
  const allowed = { server: 'browser-use', tool: 'browser_list_tabs', arguments: { browser: 'chrome' } };
  const resultUrl = 'https://example.com/test';
  fs.writeFileSync(policyPath, JSON.stringify({ mcp: { ...allowed, resultUrl } }));
  const mcp = { command: 'fixture-server', env: { BROWSER_USE_CONFIG_PATH: 'local-only-test-setting' } };
  const client = { request: async method => {
    assert.equal(method, 'config/read');
    return { config: { mcp_servers: { [allowed.server]: mcp } } };
  } };
  let calls = 0;
  const createMcpClient = (_exe, options) => {
    assert.equal(options.env.BROWSER_USE_CONFIG_PATH, 'local-only-test-setting');
    const config = fs.readFileSync(path.join(options.env.CODEX_HOME, 'config.toml'), 'utf8');
    assert.match(config, /env_vars = \["BROWSER_USE_CONFIG_PATH"\]/);
    assert.doesNotMatch(config, /local-only-test-setting/);
    return {
      start: async () => {},
      close() {},
      async request(method, params) {
        if (method === 'thread/start') return { thread: { id: 'example' } };
        if (method === 'mcpServerStatus/list') return { data: [{
          name: allowed.server,
          tools: { [allowed.tool]: { name: allowed.tool, inputSchema: { type: 'object', required: ['browser'] } } },
        }] };
        assert.equal(method, 'mcpServer/tool/call');
        assert.deepEqual(params.arguments, allowed.arguments);
        calls++;
        return { content: [{ type: 'text', text: JSON.stringify([
          { url: 'https://private.example/path', title: 'Private tab', tab_id: 'PRIVATE' },
          { url: resultUrl, title: 'Approved test tab', tab_id: 'IGNORE' },
        ]) }] };
      },
    };
  };
  const catalog = new CapabilityCatalog({ policyPath, client, createMcpClient });
  await assert.rejects(catalog.run('mcp/call', { ...allowed, arguments: { browser: 'edge' } }, dir, [], () => true), /未授权/);
  assert.equal(calls, 0);
  const directory = await catalog.run('capabilities/list', {}, dir, [], () => true);
  assert.deepEqual(directory.mcp[0].arguments, { browser: 'chrome' });
  const result = await catalog.run('mcp/call', allowed, dir, [], () => true);
  assert.deepEqual(JSON.parse(result.text), { found: true, tab: { url: resultUrl, title: 'Approved test tab' } });
  assert.equal(calls, 1);
  mcp.env.CODEX_HOME = 'outside-worker';
  await assert.rejects(catalog.run('mcp/call', allowed, dir, [], () => true), /不可用/);
  assert.equal(calls, 1);
});

test('Relay.cancel immediately closes an in-flight MCP worker process', async t => {
  const base = fs.realpathSync(tmpdir());
  const dir = fs.mkdtempSync(path.join(base, 'agentlane-mcp-cancel-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const project = path.join(dir, 'project');
  fs.mkdirSync(project);
  const policyPath = path.join(dir, 'policy.json');
  const allowed = { server: 'demo', tool: 'slow_read', arguments: {} };
  fs.writeFileSync(policyPath, JSON.stringify({ mcp: allowed }));
  const client = new EventEmitter();
  client.executable = process.execPath;
  client.start = async () => ({ userAgent: 'codex-fixture' });
  client.request = async method => {
    if (method === 'config/read') return { config: { mcp_servers: { demo: { command: 'fake-mcp' } } } };
    throw new Error('unexpected ' + method);
  };
  let closed = 0, markInFlight, rejectInFlight;
  const inFlight = new Promise(resolve => { markInFlight = resolve; });
  const relay = new Relay({
    config: { maxMode: 'read-only', capabilityPolicyPath: policyPath, projects: [{ id: 'p', name: 'P', path: project }] },
    client, statePath: path.join(dir, 'state.json'), emit() {},
  });
  relay.capabilities.createMcpClient = () => ({
    start: async () => {},
    close() { closed++; rejectInFlight?.(new Error('worker closed')); },
    async request(method) {
      if (method === 'thread/start') return { thread: { id: 't1' } };
      if (method === 'mcpServerStatus/list') return { data: [{ name: 'demo', tools: { slow_read: { name: 'slow_read', annotations: { readOnlyHint: true }, inputSchema: { type: 'object' } } } }] };
      if (method === 'mcpServer/tool/call') {
        markInFlight();
        return new Promise((_resolve, reject) => { rejectInFlight = reject; });
      }
      throw new Error('unexpected ' + method);
    },
  });
  await relay.submit({
    requestId: randomUUID(), source: 'https://chatgpt.com/c/mcp-cancel',
    task: JSON.stringify({ tool: 'mcp/call', arguments: allowed }),
  });
  await inFlight;
  await relay.cancel();
  await relay.job;
  assert.ok(closed >= 1, 'MCP worker close() called immediately on cancel');
  assert.equal(relay.snapshot().status, 'cancelled');
});
