import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

export function resolveCodexPath(configuredPath, { localAppData = process.env.LOCALAPPDATA } = {}) {
  if (typeof configuredPath !== 'string' || !path.isAbsolute(configuredPath)) return null;
  try {
    if (fs.statSync(configuredPath).isFile()) return configuredPath;
  } catch { /* Fall through to managed Codex Desktop bin lookup. */ }
  if (!localAppData || !path.isAbsolute(localAppData)) return null;
  const binRoot = path.resolve(localAppData, 'OpenAI', 'Codex', 'bin');
  const resolvedConfigured = path.resolve(configuredPath);
  const parent = path.dirname(resolvedConfigured);
  if (path.basename(resolvedConfigured).toLowerCase() !== 'codex.exe' ||
      path.dirname(parent).toLowerCase() !== binRoot.toLowerCase()) {
    return null;
  }
  let realBinRoot;
  try { realBinRoot = fs.realpathSync(binRoot); } catch { return null; }
  const candidates = [];
  for (const entry of fs.readdirSync(realBinRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(realBinRoot, entry.name, 'codex.exe');
    try {
      const resolved = fs.realpathSync(candidate);
      const rel = path.relative(realBinRoot, resolved);
      if (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel) && fs.statSync(resolved).isFile()) {
        candidates.push(resolved);
      }
    } catch { /* Skip incomplete version directories. */ }
  }
  return candidates.length === 1 ? candidates[0] : null;
}

export class CodexClient extends EventEmitter {
  constructor(executable, { spawnImpl = spawn, timeout = 45000, cwd, env, isolatedMcp = false } = {}) {
    super();
    this.executable = executable;
    this.spawnImpl = spawnImpl;
    this.timeout = timeout;
    this.runOptions = { cwd, env };
    this.isolatedMcp = isolatedMcp;
    this.pending = new Map();
    this.nextId = 0;
  }

  async start() {
    if (this.starting) return this.starting;
    this.starting = this.initialize();
    try { return await this.starting; }
    catch (error) { this.close(); throw error; }
  }

  async initialize() {
    this.child = this.spawnImpl(this.executable, ['app-server', '--stdio', ...(process.platform === 'win32' ? ['-c', 'windows.sandbox="unelevated"'] : [])], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false, ...this.runOptions,
    });
    const child = this.child;
    child.on('error', error => this.fail(error));
    child.on('exit', (code, signal) => {
      if (this.child !== child) return;
      this.starting = null;
      this.fail(new Error(`Codex connection closed (${code ?? signal})`));
      this.emit('disconnect');
    });
    // Drain stderr without exposing user configuration or credentials to the page.
    this.child.stderr.on('data', () => {});
    this.child.stdin.on('error', error => this.fail(error));
    this.lines = createInterface({ input: this.child.stdout });
    this.lines.on('line', line => {
      try { this.receive(JSON.parse(line)); }
      catch { this.fail(new Error('Invalid Codex JSON response')); this.close(); }
    });
    const result = await this.request('initialize', {
      clientInfo: { name: 'agentlane', title: 'AgentLane Direct Tools', version: '0.8.0' },
      capabilities: { experimentalApi: true, requiredHumanApproval: true, explicitGatewayOauth: true },
    });
    this.send({ method: 'initialized' });
    return result;
  }

  receive(message) {
    if (message.method) {
      this.emit(message.id === undefined ? 'notification' : 'request', message);
      return;
    }
    const entry = this.pending.get(message.id);
    if (!entry) return;
    this.pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(message.error.message || 'Codex request failed'));
    else entry.resolve(message.result);
  }

  send(message) {
    if (!this.child?.stdin.writable) throw new Error('Codex is not connected');
    this.child.stdin.write(JSON.stringify(message) + '\n');
  }

  request(method, params) {
    const direct = ['initialize', 'fs/readFile', 'fs/readDirectory', 'fs/writeFile', 'command/exec', 'command/exec/terminate',
      'skills/list', 'plugin/list', 'plugin/read', 'config/read'];
    const isolated = ['thread/start', 'mcpServerStatus/list', 'mcpServer/tool/call'];
    if (!direct.includes(method) && !(this.isolatedMcp && isolated.includes(method))) return Promise.reject(new Error('AgentLane direct-tools forbids model/thread/turn RPCs'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex request timed out: ${method}; do not automatically retry a task`));
      }, this.timeout);
      this.pending.set(id, { resolve, reject, timer });
      try { this.send({ id, method, params }); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }

  respond(id, result) { this.send({ id, result }); }
  reject(id) { this.send({ id, error: { code: -32601, message: 'AgentLane does not support this interaction; no approval granted' } }); }
  fail(error) {
    for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(error); }
    this.pending.clear();
  }
  close() {
    this.fail(new Error('Codex connection closed'));
    this.lines?.close();
    this.child?.stdin.end();
    this.child?.kill();
    this.starting = null;
  }
}
