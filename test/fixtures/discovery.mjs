import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodexClient } from '../../native/codex.mjs';

export function discoveryFixture(t, codex) {
  const base = fs.realpathSync(tmpdir());
  const temp = fs.mkdtempSync(path.join(base, 'agentlane-discovery-'));
  assert.equal(path.dirname(fs.realpathSync(temp)), base);
  const project = path.join(temp, 'project'), home = path.join(temp, 'profile');
  const policy = path.join(temp, 'policy.json');
  const approvedLog = path.join(temp, 'approved.log'), otherLog = path.join(temp, 'other.log');
  const localMarketplace = path.join(temp, 'market');
  const manifest = path.join(localMarketplace, '.agents/plugins/marketplace.json');
  const plugin = path.join(localMarketplace, 'plugins/fixture-plugin');
  const server = fileURLToPath(new URL('./read-only-mcp.cjs', import.meta.url));
  const env = { ...process.env, CODEX_HOME: home };
  const client = new CodexClient(codex, { cwd: project, env });
  t.after(async () => {
    const exited = client.child && client.child.exitCode === null ? once(client.child, 'exit') : Promise.resolve();
    client.close();
    await exited;
    await fs.promises.rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  function write(file, text) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof text === 'string' ? text : JSON.stringify(text));
  }
  fs.mkdirSync(project);
  write(path.join(home, 'skills/fixture-skill/SKILL.md'), '---\nname: fixture-skill\ndescription: Inspect the locally authorized marker\n---\nUse read_marker to retrieve the fixture marker.\n');
  write(path.join(home, 'skills/private-skill/SKILL.md'), '---\nname: private-skill\ndescription: Private fixture metadata\n---\nDO_NOT_RETURN_THIS_SKILL\n');
  write(manifest, { name: 'fixture-market', plugins: [{ name: 'fixture-plugin', source: { source: 'local', path: './plugins/fixture-plugin' } }] });
  write(path.join(plugin, '.codex-plugin/plugin.json'), { name: 'fixture-plugin', version: '1.0.0', description: 'Local test plugin', skills: './skills' });
  write(path.join(plugin, 'skills/bundled-check/SKILL.md'), '---\nname: bundled-check\ndescription: A skill bundled in the fixture plugin\n---\nReview the marker.\n');
  const q = JSON.stringify;
  const serverConfig = (name, log) => ['[mcp_servers.' + name + ']', 'command = ' + q(process.execPath),
    'args = ' + q([server, log, 'AGENTLANE_DISCOVERY_OK'])].join('\n');
  write(path.join(home, 'config.toml'), [
    '[features]', 'apps = false', 'plugins = true',
    '[marketplaces.fixture-market]', 'source_type = "local"', 'source = ' + q(localMarketplace),
    serverConfig('approved', approvedLog), serverConfig('unapproved', otherLog),
  ].join('\n'));
  execFileSync(codex, ['plugin', 'add', 'fixture-plugin@fixture-market'], { cwd: project, env, timeout: 15000, windowsHide: true, stdio: 'pipe' });
  write(policy, { skills: ['fixture-skill'], plugins: ['fixture-plugin@fixture-market'], mcp: { server: 'approved', tool: 'read_marker' } });
  return { config: { maxMode: 'read-only', capabilityPolicyPath: policy, projects: [{ id: 'pilot', name: 'Pilot', path: project }] },
    client, statePath: path.join(temp, 'tool-state.json'), policy, approvedLog, otherLog };
}
