import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { codedError, effectiveConfigSignature, validateProjectDir, validateWriteTarget, withConfigLock, writeAtomic } from '../native/relay.mjs';
import { readCapabilityPolicy } from '../native/capabilities.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const configPath = path.join(root, 'native/config.json');
const initialRaw = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : null;
const initialConfig = initialRaw === null ? null : JSON.parse(initialRaw);
const initialRevision = typeof initialConfig?.projectRevision === 'string' && initialConfig.projectRevision
  ? initialConfig.projectRevision : null;
const cli = process.argv.slice(2);
const options = new Map();
while (cli.length >= 6 && ['--capability-policy', '--codex-home'].includes(cli.at(-2))) {
  const [option, value] = cli.splice(-2);
  if (options.has(option)) throw new Error('Duplicate AgentLane option');
  options.set(option, value);
}
if (cli.length > 5) throw new Error('Unexpected AgentLane arguments');
const [extensionId, projectPath, codexPath, maxMode = 'read-only', writeTarget] = cli;
if (!/^[a-p]{32}$/.test(extensionId || '')) throw new Error('Extension ID must contain 32 letters a–p');
if (!['read-only', 'workspace-write'].includes(maxMode)) throw new Error('Invalid maximum permission mode');
if (maxMode === 'workspace-write' && !writeTarget) throw new Error('workspace-write requires one existing project-relative write target');
if (maxMode === 'read-only' && writeTarget !== undefined) throw new Error('read-only cannot specify a write target');
const codex = fs.realpathSync(codexPath);
if (!fs.statSync(codex).isFile()) throw new Error('Invalid project or Codex executable');
const policy = options.has('--capability-policy') ? fs.realpathSync(options.get('--capability-policy')) : undefined;
if (policy) readCapabilityPolicy(policy);
const home = options.has('--codex-home') ? fs.realpathSync(options.get('--codex-home')) : undefined;
if (home && !fs.statSync(home).isDirectory()) throw new Error('专用 Codex 配置目录无效');
const project = validateProjectDir(projectPath, {
  allowRelative: true, capabilityPolicyPath: policy, codexHome: home, nativeDir: path.join(root, 'native'),
});
const config = {
  extensionId, codexPath: codex, maxMode,
  projects: [{ id: 'project', name: path.basename(project), path: project }],
};
if (writeTarget !== undefined) config.writeTarget = validateWriteTarget(project, writeTarget).relative;
if (policy) config.capabilityPolicyPath = policy;
if (home) config.codexHome = home;
const manifest = {
  name: 'com.agentlane.codex.v08', description: 'AgentLane local Codex adapter',
  path: path.join(root, 'native/AgentLaneHost.exe'), type: 'stdio',
  allowed_origins: [`chrome-extension://${extensionId}/`],
};

withConfigLock(configPath, () => {
  const currentRaw = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : null;
  const previous = currentRaw === null ? null : JSON.parse(currentRaw);
  if (initialRaw === null) {
    if (currentRaw !== null) throw codedError('PROJECT_CHANGED', '本地授权配置已被另一安装进程创建，请重新确认后再运行。');
  } else if (initialRevision) {
    if (!previous || previous.projectRevision !== initialRevision) {
      throw codedError('PROJECT_CHANGED', '本地授权配置已变化，请重新确认当前配置后再运行安装。');
    }
  } else if (currentRaw !== initialRaw) {
    throw codedError('PROJECT_CHANGED', '本地授权配置已变化，请重新确认当前配置后再运行安装。');
  }
  const unchanged = !!previous && effectiveConfigSignature(previous) === effectiveConfigSignature(config);
  const revision = unchanged && typeof previous.projectRevision === 'string' && previous.projectRevision
    ? previous.projectRevision
    : randomUUID();
  const nextConfig = { ...config, projectRevision: revision };
  const state = path.join(root, 'native/data/tool-state.json');
  const pendingCleanupPath = path.join(root, 'native/data/.pending-state-cleanup.json');
  const prevPendingRaw = fs.existsSync(pendingCleanupPath) ? fs.readFileSync(pendingCleanupPath, 'utf8') : null;
  let pendingCleanup = null;
  if (prevPendingRaw !== null) {
    try { pendingCleanup = JSON.parse(prevPendingRaw); }
    catch { pendingCleanup = { targetRevision: null, stateSha256: null }; }
  }
  let backup = null, copiedState = false, wrotePending = false;
  if (previous && !unchanged) {
    backup = path.join(root, 'native/data', `previous-install-${Date.now()}-${process.pid}`);
    fs.mkdirSync(backup, { recursive: true });
    fs.copyFileSync(configPath, path.join(backup, 'config.json'));
    if (fs.existsSync(state)) {
      const stateBytes = fs.readFileSync(state);
      fs.copyFileSync(state, path.join(backup, 'state.json'));
      copiedState = true;
      const stateSha256 = createHash('sha256').update(stateBytes).digest('hex');
      pendingCleanup = { targetRevision: revision, stateSha256, backup };
      writeAtomic(pendingCleanupPath, JSON.stringify(pendingCleanup, null, 2));
      wrotePending = true;
    }
  }
  try {
    writeAtomic(configPath, JSON.stringify(nextConfig, null, 2));
  } catch (error) {
    if (wrotePending) {
      try {
        if (prevPendingRaw !== null) writeAtomic(pendingCleanupPath, prevPendingRaw);
        else fs.rmSync(pendingCleanupPath, { force: true });
      } catch {}
    }
    if (backup) { try { fs.rmSync(backup, { recursive: true, force: true }); } catch {} }
    throw error;
  }
  if (copiedState || pendingCleanup) {
    if (fs.existsSync(state)) {
      let shouldRemove = copiedState;
      if (!shouldRemove) {
        const currentBytes = fs.readFileSync(state);
        const currentSha = createHash('sha256').update(currentBytes).digest('hex');
        let stateRev = null;
        try { stateRev = JSON.parse(currentBytes.toString('utf8'))?.projectRevision || null; } catch {}
        shouldRemove = currentSha === pendingCleanup.stateSha256 || stateRev !== revision;
      }
      if (shouldRemove) fs.unlinkSync(state);
    }
    fs.rmSync(pendingCleanupPath, { force: true });
  }
});
fs.writeFileSync(path.join(root, 'native/host-manifest.json'), JSON.stringify(manifest, null, 2));
fs.writeFileSync(path.join(root, 'native/node-path.txt'), process.execPath, 'utf8');
console.log(`Configured ${project} (${maxMode}); no model task started.`);
