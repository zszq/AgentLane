import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { CapabilityCatalog } from './capabilities.mjs';

export const PROTOCOL_VERSION = 2;
const BUSY = new Set(['starting', 'running', 'waiting_for_approval', 'cancelling']);
const METHODS = new Set(['fs/readFile', 'fs/readDirectory', 'fs/writeFile', 'command/exec']);
const DISCOVERY = ['capabilities/list', 'skills/read', 'mcp/call'];
const MAX_FILE_BYTES = 65536;
const MAX_RESULT_CHARS = 72000;
const CONFIG_LOCK_STALE_MS = 10000;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const cut = (value, max = 16000) => String(value ?? '').slice(0, max);
const keysOnly = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key));

export function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

const WEB_PROVIDERS = [
  { id: 'chatgpt', origin: 'https://chatgpt.com', pattern: /^\/(?:g\/[^/]+\/)?c\/[a-zA-Z0-9-]+\/?$/ },
  { id: 'gemini', origin: 'https://gemini.google.com', pattern: /^\/(?:u\/\d+\/)?app\/[0-9a-f]{12,64}\/?$/i },
];

export function conversationUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 512) throw new Error('Invalid conversation URL');
  const url = new URL(raw);
  const supported = WEB_PROVIDERS.some(provider => url.origin === provider.origin && provider.pattern.test(url.pathname));
  if (url.username || url.password || !supported) throw new Error('请先打开受支持的网页对话');
  return url.origin + url.pathname.replace(/\/$/, '');
}

function parseCall(text) {
  let call;
  try { call = JSON.parse(text); } catch { throw new Error('需要 JSON 工具调用；不会将自然语言交给本地模型'); }
  if (keysOnly(call, ['tool', 'arguments']) && DISCOVERY.includes(call.tool)) {
    const args = call.arguments;
    if (call.tool === 'capabilities/list' && keysOnly(args, [])) return call;
    if (call.tool === 'skills/read' && keysOnly(args, ['name']) && typeof args.name === 'string' && args.name.length <= 128) return call;
    if (call.tool === 'mcp/call' && keysOnly(args, ['server', 'tool', 'arguments']) && typeof args.server === 'string' &&
      typeof args.tool === 'string' && args.arguments && typeof args.arguments === 'object' && !Array.isArray(args.arguments)) return call;
    throw new Error('能力工具参数无效。');
  }
  if (!keysOnly(call, ['tool', 'arguments']) || !METHODS.has(call.tool) || !keysOnly(call.arguments, call.tool === 'command/exec' ? ['command', 'timeoutMs'] : call.tool === 'fs/writeFile' ? ['path', 'text', 'expectedSha256'] : ['path'])) throw new Error('不支持的工具或参数；不能更改本地权限策略');
  if (call.tool === 'command/exec') {
    const { command, timeoutMs = 15000 } = call.arguments;
    if (!Array.isArray(command) || !command.length || command.length > 64 || command.some(arg => typeof arg !== 'string' || arg.includes('\0')) || !command[0].trim()) throw new Error('command 必须是非空 argv 字符串数组');
    if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30000) throw new Error('timeoutMs 必须为 100–30000');
  } else {
    if (typeof call.arguments.path !== 'string' || !call.arguments.path || call.arguments.path.length > 4096 || call.arguments.path.includes('\0')) throw new Error('需要有效的项目内路径');
    if (call.tool === 'fs/writeFile' && (typeof call.arguments.text !== 'string' || typeof call.arguments.expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(call.arguments.expectedSha256))) throw new Error('修改现有文件需要 text 和读取时得到的 expectedSha256');
  }
  return call;
}

function scopedPath(root, input) {
  const resolved = fs.realpathSync(path.resolve(root, input));
  const relative = path.relative(root, resolved);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('路径超出本地授权项目');
  return resolved;
}

function pilotText(bytes) {
  if (bytes.length > MAX_FILE_BYTES) throw new Error('文件修改试验只支持不超过 64 KiB 的文本');
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  if (text.startsWith('\uFEFF') || text.includes('\0')) throw new Error('文件修改试验只支持无 BOM、无 NUL 的 UTF-8 文本');
  const withoutCRLF = text.replace(/\r\n/g, '');
  if (withoutCRLF.includes('\r') || (text.includes('\r\n') && withoutCRLF.includes('\n'))) throw new Error('文件修改试验只支持一致的 LF 或 CRLF 换行');
  return text;
}

function isRelativeWriteTarget(value) {
  return typeof value === 'string' && value.length > 0 && !path.parse(value).root &&
    !/[:\0]/.test(value) && !value.split(/[\\/]/).includes('..');
}

export function validateWriteTarget(root, requested) {
  if (!isRelativeWriteTarget(requested)) throw new Error('写入需要本地授权的项目内相对路径');
  const target = path.resolve(root, requested);
  const stat = fs.lstatSync(target, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > MAX_FILE_BYTES || path.relative(target, scopedPath(root, requested))) throw new Error('写入目标必须是授权的现有小型普通文件，且不能通过链接访问');
  const fd = fs.openSync(target, 'r');
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size > MAX_FILE_BYTES) throw new Error('文件已改变，请重新读取');
    const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (!count) break;
      length += count;
    }
    const bytes = buffer.subarray(0, length);
    return { target, relative: path.relative(root, target).replaceAll(path.sep, '/'), text: pilotText(bytes), bytes, dev: stat.dev, ino: stat.ino };
  } finally {
    fs.closeSync(fd);
  }
}

function stateTool(state) {
  try { return JSON.parse(state.task)?.tool; } catch { return undefined; }
}

function approvalScope(call, write) {
  if (call.tool === 'fs/writeFile' && write) {
    return { key: `fs/writeFile:${write.relative}`, label: `文件 ${write.relative}` };
  }
  if (call.tool === 'command/exec') {
    const program = String(call.arguments?.command?.[0] || '').trim();
    return { key: `command/exec:${program}`, label: `命令 ${program}` };
  }
  return null;
}

function cleanNote(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim().slice(0, 1000);
}

function isInsideOrSame(parentDir, childPath) {
  const rel = path.relative(parentDir, childPath);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}

export function writeAtomic(filePath, content) {
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  try { fs.renameSync(tmp, filePath); }
  catch (error) { try { fs.unlinkSync(tmp); } catch {} throw error; }
}

export function effectiveConfigSignature(cfg) {
  if (!cfg || typeof cfg !== 'object') return '';
  const projects = Array.isArray(cfg.projects)
    ? cfg.projects.map(p => ({ id: p?.id ?? '', name: p?.name ?? '', path: p?.path ?? '' }))
    : [];
  return JSON.stringify({
    extensionId: cfg.extensionId ?? null,
    codexPath: cfg.codexPath ?? null,
    maxMode: cfg.maxMode ?? null,
    writeTarget: cfg.writeTarget ?? null,
    capabilityPolicyPath: cfg.capabilityPolicyPath ?? null,
    codexHome: cfg.codexHome ?? null,
    projects,
  });
}

function acquireConfigLock(lockPath) {
  const deadline = Date.now() + 250;
  for (let attempt = 0; attempt < 25; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try { fs.writeFileSync(fd, `${process.pid}:${Date.now()}`); } finally { fs.closeSync(fd); }
      return () => { try { fs.unlinkSync(lockPath); } catch {} };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > CONFIG_LOCK_STALE_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch { continue; }
      if (Date.now() >= deadline) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  throw codedError('CONFIG_CONFLICT', '本地配置正在被另一操作修改，请稍后重试。');
}

export function withConfigLock(configPath, fn) {
  const release = acquireConfigLock(`${configPath}.lock`);
  try { return fn(); }
  finally { release(); }
}

export function updateConfigAtomic(configPath, { expectedRevision, transform }) {
  return withConfigLock(configPath, () => {
    const exists = fs.existsSync(configPath);
    const current = exists ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : null;
    if (expectedRevision !== undefined && current?.projectRevision && current.projectRevision !== expectedRevision) {
      throw codedError('PROJECT_CHANGED', '本地授权配置已被其他操作更新，请重新连接并核对当前目录。');
    }
    const next = transform(current);
    if (!next) return current;
    writeAtomic(configPath, JSON.stringify(next, null, 2));
    return next;
  });
}

export function validateProjectDir(requestedPath, { capabilityPolicyPath, codexHome, nativeDir, allowRelative = false } = {}) {
  if (typeof requestedPath !== 'string') throw new Error('请提供有效的本地文件夹路径');
  let trimmed = requestedPath.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (!trimmed || trimmed.length > 4096 || trimmed.includes('\0') || (!allowRelative && !path.isAbsolute(trimmed))) {
    throw new Error('请输入有效的本地绝对目录路径');
  }
  let resolved;
  try { resolved = fs.realpathSync(trimmed); }
  catch { throw new Error('指定的目录不存在或无法访问'); }
  if (!fs.statSync(resolved).isDirectory()) throw new Error('指定路径不是文件夹');
  if (path.dirname(resolved) === resolved) throw new Error('为安全起见，不能直接授权整个磁盘根目录');
  if (capabilityPolicyPath) {
    const policy = fs.realpathSync(capabilityPolicyPath);
    if (isInsideOrSame(resolved, policy)) throw new Error('授权目录不能包含能力授权清单文件');
  }
  if (codexHome) {
    const home = fs.realpathSync(codexHome);
    if (isInsideOrSame(resolved, home)) throw new Error('授权目录不能包含 Codex 配置目录');
  }
  if (nativeDir) {
    const dir = fs.realpathSync(nativeDir);
    if (isInsideOrSame(resolved, dir)) throw new Error('授权目录不能包含 AgentLane 本地配置目录');
  }
  return resolved;
}

export class Relay {
  constructor({ config, client, statePath, configPath, emit }) {
    this.config = { ...config };
    this.client = client; this.statePath = statePath; this.configPath = configPath; this.emit = emit;
    this.configStale = false;
    if (!this.config.projectRevision || typeof this.config.projectRevision !== 'string') {
      const generated = randomUUID();
      if (configPath && fs.existsSync(configPath)) {
        const synced = updateConfigAtomic(configPath, {
          transform: current => {
            if (current && typeof current.projectRevision === 'string' && current.projectRevision) return null;
            return { ...(current || this.config), projectRevision: generated };
          },
        });
        this.config = { ...this.config, ...(synced || {}), projectRevision: synced?.projectRevision || generated };
      } else {
        this.config.projectRevision = generated;
      }
    }
    if (this.config.capabilityPolicyPath) this.capabilities = new CapabilityCatalog({ policyPath: this.config.capabilityPolicyPath, client });
    this.pending = new Map();
    this.sessionAllowed = new Map();
    this.cancelHooks = new Set();
    this.state = { version: 2, status: 'idle', seen: [], events: [], result: '', approvals: [] };
    if (fs.existsSync(statePath)) {
      this.state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (this.state.version !== 2 || !Array.isArray(this.state.seen)) throw new Error('旧版状态不兼容，请保留旧安装并使用新版独立目录');
      if (this.state.status === 'waiting_for_approval') {
        this.state.status = 'cancelled';
        this.state.error = '本地连接已重置，待审批操作未执行';
      } else if (BUSY.has(this.state.status)) {
        this.state.status = 'unknown';
        this.state.error = '上次执行结果未确认，请检查后恢复连接；不会自动重放';
      }
      this.state.approvals = [];
    }
    client.on('request', message => client.reject(message.id));
    client.on('disconnect', () => {
      this.connected = false; this.pending.clear(); this.sessionAllowed.clear(); this.state.approvals = [];
      this.stopWorkers();
      if (this.state.status === 'waiting_for_approval') {
        this.state.status = 'cancelled';
        this.state.error = '本地连接中断，待审批操作未执行';
      } else if (BUSY.has(this.state.status)) {
        this.state.status = 'unknown';
        this.state.error = '本地工具连接中断，执行结果未确认';
      }
      this.publish();
    });
  }
  stopWorkers() {
    for (const stop of [...this.cancelHooks]) { try { stop(); } catch {} }
    this.cancelHooks.clear();
  }
  checkDiskConfig() {
    if (!this.configPath || !fs.existsSync(this.configPath)) return;
    let onDisk;
    try { onDisk = JSON.parse(fs.readFileSync(this.configPath, 'utf8')); }
    catch {
      this.configStale = true;
      throw codedError('PROJECT_CHANGED', '本地配置文件无法读取，请重新连接并检查配置。');
    }
    const revisionChanged = typeof onDisk?.projectRevision === 'string' && onDisk.projectRevision !== this.config.projectRevision;
    const effectiveChanged = effectiveConfigSignature(onDisk) !== effectiveConfigSignature(this.config);
    if (revisionChanged || effectiveChanged) {
      this.configStale = true;
      throw codedError('PROJECT_CHANGED', '本地授权配置已被其他操作更新，请重新连接以加载最新配置。');
    }
  }
  reloadDiskConfig() {
    if (!this.configPath || !fs.existsSync(this.configPath)) return false;
    if (BUSY.has(this.state.status) || this.activeWrite || this.state.status === 'unknown') return false;
    const onDisk = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
    const revisionChanged = typeof onDisk?.projectRevision === 'string' && onDisk.projectRevision !== this.config.projectRevision;
    const effectiveChanged = effectiveConfigSignature(onDisk) !== effectiveConfigSignature(this.config);
    if (!revisionChanged && !effectiveChanged) {
      this.configStale = false;
      return false;
    }
    if (!Array.isArray(onDisk.projects) || !onDisk.projects.length || !path.isAbsolute(onDisk.codexPath || '')) {
      throw codedError('PROJECT_CHANGED', '磁盘上的 AgentLane 配置无效，请重新运行 install.ps1。');
    }
    if (this.config.extensionId && onDisk.extensionId !== this.config.extensionId) {
      throw codedError('PROJECT_CHANGED', '磁盘配置中的扩展 ID 已变更，请重新连接。');
    }
    if (onDisk.codexHome !== undefined && (!path.isAbsolute(onDisk.codexHome) ||
        path.relative(onDisk.codexHome, fs.realpathSync(onDisk.codexHome)) || !fs.statSync(onDisk.codexHome).isDirectory())) {
      throw codedError('PROJECT_CHANGED', '磁盘配置中的 Codex 配置目录无效。');
    }
    if (!onDisk.projectRevision || typeof onDisk.projectRevision !== 'string') {
      const updated = updateConfigAtomic(this.configPath, {
        transform: current => ({ ...(current || onDisk), projectRevision: current?.projectRevision || randomUUID() }),
      });
      onDisk.projectRevision = updated.projectRevision;
    }
    const clientChanged = onDisk.codexPath !== this.config.codexPath || onDisk.codexHome !== this.config.codexHome;
    this.config = onDisk;
    this.configStale = false;
    if (clientChanged && this.client) {
      this.connected = false;
      this.client.close?.();
      if (this.client.runOptions) {
        this.client.runOptions.env = onDisk.codexHome ? { ...process.env, CODEX_HOME: onDisk.codexHome } : undefined;
      }
    }
    this.capabilities = onDisk.capabilityPolicyPath ? new CapabilityCatalog({ policyPath: onDisk.capabilityPolicyPath, client: this.client }) : undefined;
    this.sessionAllowed.clear();
    this.pending.clear();
    // Preserve terminal task state so the originating chat can still reconcile its result read-only.
    return true;
  }
  sessionBucket(source, projectId, mode, projectRevision = this.config.projectRevision) {
    return `${source}\0${projectId}\0${mode}\0${projectRevision}`;
  }
  isSessionAllowed(source, projectId, mode, scopeKey, projectRevision = this.config.projectRevision) {
    return !!scopeKey && !!this.sessionAllowed.get(this.sessionBucket(source, projectId, mode, projectRevision))?.has(scopeKey);
  }
  grantSession(source, projectId, mode, scopeKey, projectRevision = this.config.projectRevision) {
    if (!scopeKey) return;
    const bucket = this.sessionBucket(source, projectId, mode, projectRevision);
    let set = this.sessionAllowed.get(bucket);
    if (!set) { set = new Set(); this.sessionAllowed.set(bucket, set); }
    set.add(scopeKey);
  }
  clearSession() {
    this.sessionAllowed.clear();
    return this.snapshot();
  }
  setProject(requestedPath, { expectedRevision, requireRevision = false } = {}) {
    if (BUSY.has(this.state.status) || this.activeWrite || this.state.status === 'unknown') {
      throw new Error('请先等待当前本地工具结束或处理未确认状态，再切换授权目录');
    }
    if (requireRevision && (typeof expectedRevision !== 'string' || !expectedRevision)) {
      throw codedError('PROJECT_CHANGED', '缺少项目配置修订号，请刷新后重试。');
    }
    if (expectedRevision !== undefined && expectedRevision !== this.config.projectRevision) {
      throw codedError('PROJECT_CHANGED', '授权配置已变更，请刷新后重试。');
    }
    this.checkDiskConfig();
    const resolved = validateProjectDir(requestedPath, {
      capabilityPolicyPath: this.config.capabilityPolicyPath,
      codexHome: this.config.codexHome,
      nativeDir: this.configPath ? path.dirname(this.configPath) : undefined,
    });
    const nextBase = {
      ...this.config,
      projects: [{ id: 'project', name: path.basename(resolved) || resolved, path: resolved }],
    };
    const pathChanged = this.config.projects?.[0]?.path !== resolved;
    if (pathChanged && nextBase.writeTarget !== undefined) {
      delete nextBase.writeTarget;
      nextBase.maxMode = 'read-only';
    }
    const changed = effectiveConfigSignature(this.config) !== effectiveConfigSignature(nextBase);
    const nextConfig = {
      ...nextBase,
      projectRevision: changed ? randomUUID() : this.config.projectRevision,
    };
    if (this.configPath) {
      updateConfigAtomic(this.configPath, {
        expectedRevision: expectedRevision ?? this.config.projectRevision,
        transform: () => nextConfig,
      });
    }
    this.config = nextConfig;
    this.configStale = false;
    if (changed) {
      this.sessionAllowed.clear();
    }
    this.publish();
    return this.snapshot();
  }
  tools() {
    const pilot = this.config.writeTarget !== undefined;
    const writeAllowed = this.config.maxMode === 'workspace-write' && this.config.projects.length === 1 && isRelativeWriteTarget(this.config.writeTarget);
    const tools = [...METHODS].filter(tool => tool === 'fs/writeFile' ? writeAllowed : tool !== 'command/exec' || !pilot);
    return this.capabilities ? tools.concat(DISCOVERY) : tools;
  }
  snapshot() {
    const { seen, projectRevision: jobProjectRevision, ...state } = this.state;
    const tools = this.tools();
    const writeTarget = tools.includes('fs/writeFile') ? path.normalize(this.config.writeTarget).replaceAll(path.sep, '/') : undefined;
    return {
      ...state,
      protocolVersion: PROTOCOL_VERSION,
      projectRevision: this.config.projectRevision,
      ...(jobProjectRevision ? { jobProjectRevision } : {}),
      connected: !!this.connected,
      projects: this.config.projects.map(p => ({ ...p })),
      maxMode: this.config.maxMode,
      tools,
      ...(writeTarget ? { writeTarget } : {}),
    };
  }
  save() {
    fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
    writeAtomic(this.statePath, JSON.stringify(this.state));
  }
  publish() { this.save(); this.emit({ type: 'state', state: this.snapshot() }); }
  async connect() {
    const info = await this.client.start();
    this.connected = true; this.state.codexVersion = cut(info?.userAgent || 'Codex local tools', 180);
    this.publish(); return this.snapshot();
  }
  finish(status, result, error = '') {
    const text = result === undefined ? '' : JSON.stringify(result, null, 2);
    this.state.result = text.length > MAX_RESULT_CHARS
      ? JSON.stringify({ ...(result?.tool ? { tool: result.tool } : {}), truncated: true, totalChars: text.length, preview: text.slice(0, 16000) })
      : text;
    this.state.error = cut(error); this.state.status = status; this.state.approvals = []; this.pending.clear(); this.publish();
  }
  async submit(message, { requireRevision = false } = {}) {
    const { requestId, task, source } = message;
    const projectId = message.projectId ?? this.config.projects[0]?.id;
    const mode = message.mode ?? this.config.maxMode;
    if (typeof requestId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(requestId)) throw new Error('Invalid request ID');
    if (this.state.seen.includes(requestId)) {
      if (this.state.requestId !== requestId) throw new Error('旧任务 ID 已使用，不会重放');
      const projectMismatch = message.projectId !== undefined && this.state.projectId !== message.projectId;
      const modeMismatch = message.mode !== undefined && this.state.mode !== message.mode;
      const revisionMismatch = message.projectRevision !== undefined && this.state.projectRevision && message.projectRevision !== this.state.projectRevision;
      if (this.state.task !== task?.trim() || this.state.source !== source || projectMismatch || modeMismatch || revisionMismatch) {
        throw new Error('任务 ID 重复但内容不同');
      }
      return this.snapshot();
    }
    if (this.configStale) throw codedError('PROJECT_CHANGED', '本地授权配置已变更，请重新连接以加载最新配置。');
    this.checkDiskConfig();
    if (requireRevision && (typeof message.projectRevision !== 'string' || !message.projectRevision)) {
      throw codedError('PROJECT_CHANGED', '缺少项目配置修订号，任务未执行，请重新提问。');
    }
    if (message.projectRevision !== undefined && message.projectRevision !== this.config.projectRevision) {
      throw codedError('PROJECT_CHANGED', '授权项目配置已变更，旧任务未执行，请重新提问。');
    }
    if (BUSY.has(this.state.status)) throw new Error('已有工具运行中');
    if (this.state.status === 'unknown') throw new Error('上次结果未确认，请检查后恢复连接');
    if (typeof task !== 'string' || !task.trim() || task.length > 12000) throw new Error('调用须为 1–12000 字符');
    const url = conversationUrl(source);
    const project = this.config.projects.find(p => p.id === projectId);
    if (!project || !['read-only', 'workspace-write'].includes(mode) || mode !== this.config.maxMode) throw new Error('不能更改本地项目或权限');
    if (this.state.source && (this.state.source !== url || this.state.projectId !== projectId || this.state.mode !== mode ||
      (this.state.projectRevision && this.state.projectRevision !== this.config.projectRevision))) {
      throw new Error('对话或项目已改变，请新建连接');
    }
    const root = fs.realpathSync(project.path);
    if (root !== project.path || !fs.statSync(root).isDirectory()) throw new Error('项目路径已改变，请重新授权配置');
    const revision = this.config.projectRevision;
    this.state.seen = [...this.state.seen, requestId].slice(-200);
    Object.assign(this.state, { status: 'starting', requestId, task: task.trim(), source: url, projectId, mode, projectRevision: revision, result: '', error: '', events: [], approvals: [] });
    this.publish();
    try {
      const call = parseCall(task);
      if (!this.tools().includes(call.tool)) throw new Error('本地配置未授权此工具');
      const write = call.tool === 'fs/writeFile' ? this.prepareWrite(root, call.arguments) : null;
      if (!write && !DISCOVERY.includes(call.tool)) this.parameters(call, root, requestId);
      if (call.tool === 'command/exec' || call.tool === 'fs/writeFile') {
        const scope = approvalScope(call, write);
        if (this.isSessionAllowed(url, projectId, mode, scope?.key, revision)) {
          this.run(call, root, requestId, write);
        } else {
          const id = randomUUID();
          this.pending.set(id, { call, root, requestId, source: url, projectId, mode, projectRevision: revision, write, scopeKey: scope?.key });
          this.state.status = 'waiting_for_approval';
          this.state.approvals = [{
            id, method: write ? 'item/fileChange/requestApproval' : 'item/commandExecution/requestApproval',
            params: {
              tool: call.tool, arguments: write ? { path: write.relative, expectedSha256: write.preview.beforeSha256 } : call.arguments,
              cwd: root, mode, projectId, projectRevision: revision, ...(write ? { preview: write.preview } : {}),
              ...(scope ? { sessionScope: scope.label } : {}),
              reason: write ? '网页 AI 请求修改本地文件，请检查这一次修改的差异。' : '网页 AI 请求本地命令，请检查全部参数。',
            },
          }];
          this.publish();
        }
      } else this.run(call, root, requestId);
    } catch (error) { this.finish('failed', undefined, error.message); }
    return this.snapshot();
  }
  readWriteTarget(root, requested) {
    const configured = this.config.writeTarget;
    if (!this.tools().includes('fs/writeFile') || !isRelativeWriteTarget(requested)) throw new Error('写入需要本地授权的项目内相对路径');
    if (path.relative(path.resolve(root, configured), path.resolve(root, requested))) throw new Error('仅允许修改本地配置指定的文件');
    return validateWriteTarget(root, configured);
  }
  prepareWrite(root, { path: requested, text, expectedSha256 }) {
    const { target, relative, text: before, bytes, dev, ino } = this.readWriteTarget(root, requested);
    const beforeSha256 = sha256(bytes);
    if (beforeSha256 !== expectedSha256) throw new Error('文件已改变，请重新读取再提出修改');
    const afterBytes = Buffer.from(text, 'utf8');
    const after = pilotText(afterBytes);
    if (after !== text) throw new Error('拟写内容不能无损编码为 UTF-8');
    if (before.includes('\n') && after.includes('\n') && before.includes('\r\n') !== after.includes('\r\n')) throw new Error('修改时须保留 LF 或 CRLF 换行格式');
    const preview = Object.freeze({ before, after, beforeSha256, afterSha256: sha256(afterBytes) });
    return Object.freeze({ target, dev, ino, relative, preview, dataBase64: afterBytes.toString('base64') });
  }
  parameters(call, root, requestId) {
    if (call.tool === 'command/exec') return {
      command: call.arguments.command, cwd: root, processId: requestId,
      timeoutMs: call.arguments.timeoutMs ?? 15000, ...(process.platform === 'win32' ? {} : { outputBytesCap: 16000 }),
      sandboxPolicy: this.state.mode === 'read-only' ? { type: 'readOnly', networkAccess: false } : { type: 'workspaceWrite', writableRoots: [root], networkAccess: false, excludeSlashTmp: true, excludeTmpdirEnvVar: true },
    };
    const target = scopedPath(root, call.arguments.path), stat = fs.statSync(target);
    if (call.tool === 'fs/readFile' && (!stat.isFile() || stat.size > MAX_FILE_BYTES)) throw new Error('只支持不超过 64 KiB 的普通文本文件');
    if (call.tool === 'fs/readDirectory' && !stat.isDirectory()) throw new Error('路径不是目录');
    return { path: target };
  }
  run(call, root, requestId, write = null) {
    this.state.status = 'running'; this.publish();
    this.job = (async () => {
      try {
        await this.connect();
        const active = () => this.state.requestId === requestId && this.state.status === 'running';
        if (!active()) return;
        if (DISCOVERY.includes(call.tool)) {
          let result;
          const registerCancel = fn => { this.cancelHooks.add(fn); return () => this.cancelHooks.delete(fn); };
          try { result = await this.capabilities.run(call.tool, call.arguments, root, this.tools().filter(tool => !DISCOVERY.includes(tool)), active, registerCancel); }
          catch { throw new Error('本地能力当前不可用、参数不受支持，或本地授权已撤销。请重新查询能力目录。'); }
          if (active()) this.finish('completed', { tool: call.tool, ...result });
          return;
        }
        let params;
        if (write) {
          // shortcut: this check and the RPC are separate; use only the disposable write pilot.
          const latest = this.readWriteTarget(root, write.relative);
          if (path.relative(write.target, latest.target) || latest.dev !== write.dev || latest.ino !== write.ino || sha256(latest.bytes) !== write.preview.beforeSha256) throw new Error('文件已改变，请重新读取再审批');
          params = { path: write.target, dataBase64: write.dataBase64 };
        } else params = this.parameters(call, root, requestId);
        this.activeCommand = call.tool === 'command/exec';
        this.activeWrite = !!write;
        const response = await this.client.request(call.tool, params);
        if (this.state.requestId !== requestId || !['running', 'cancelling'].includes(this.state.status)) return;
        if (this.state.status === 'cancelling') { this.finish('cancelled', undefined, '已取消命令'); return; }
        if (write) {
          const actual = this.readWriteTarget(root, write.relative);
          const hash = sha256(actual.bytes);
          if (path.relative(write.target, actual.target) || hash !== write.preview.afterSha256) throw new Error('读回内容与已审批内容不一致');
          this.finish('completed', { tool: call.tool, path: write.relative, previousSha256: write.preview.beforeSha256, sha256: hash, verified: true });
          return;
        }
        const bytes = call.tool === 'fs/readFile' ? Buffer.from(response.dataBase64, 'base64') : null;
        const result = bytes ? { path: call.arguments.path, sha256: sha256(bytes), text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) } : response;
        if (call.tool === 'fs/readFile') {
          const payload = { tool: call.tool, ...result };
          if (JSON.stringify(payload, null, 2).length > MAX_RESULT_CHARS) {
            this.finish('failed', undefined, `文件内容序列化后超出 ${MAX_RESULT_CHARS} 字符单次回传上限，无法完整返回；请缩小读取范围或使用只读命令分段查看`);
            return;
          }
          this.finish('completed', payload);
          return;
        }
        this.finish(call.tool === 'command/exec' && response.exitCode !== 0 ? 'failed' : 'completed', { tool: call.tool, ...result });
      } catch (error) {
        if (this.state.requestId !== requestId || !BUSY.has(this.state.status)) return;
        if (this.activeWrite) this.finish('unknown', undefined, '写入结果未确认，请在本地核对文件：' + error.message);
        else this.finish(/timed out|closed/i.test(error.message) ? 'unknown' : 'failed', undefined, error.message);
      } finally {
        if (this.state.requestId === requestId) { this.activeCommand = false; this.activeWrite = false; }
      }
    })();
  }
  respond({ approvalId, decision, note, requestId, projectRevision }, { requireRevision = false, requireRequestId = false } = {}) {
    const pending = this.pending.get(approvalId);
    if (!pending || this.state.status !== 'waiting_for_approval' || pending.requestId !== this.state.requestId ||
      pending.source !== this.state.source || pending.projectId !== this.state.projectId || pending.mode !== this.state.mode) throw new Error('批准已失效');
    if (requestId !== undefined && requestId !== pending.requestId) throw new Error('批准已失效');
    if (!['accept', 'accept_session', 'decline'].includes(decision)) throw new Error('只支持本次允许、本会话允许或拒绝');
    if (decision !== 'decline') {
      if (requireRequestId && (typeof requestId !== 'string' || !requestId)) throw new Error('批准已失效');
      if (this.configStale) throw codedError('PROJECT_CHANGED', '本地授权配置已变更，旧审批已失效，请重新连接。');
      this.checkDiskConfig();
      if (pending.projectRevision !== this.config.projectRevision ||
        (requireRevision && (typeof projectRevision !== 'string' || !projectRevision)) ||
        (projectRevision !== undefined && projectRevision !== pending.projectRevision)) {
        throw codedError('PROJECT_CHANGED', '授权项目配置已变更，旧审批已失效。');
      }
    }
    this.pending.delete(approvalId); this.state.approvals = [];
    if (decision === 'decline') {
      const base = pending.write ? '用户拒绝文件写入' : '用户拒绝命令执行';
      const guidance = cleanNote(note);
      this.finish('cancelled', undefined, guidance ? `${base}。用户补充说明（请按此调整处理方式）：${guidance}` : base);
    } else {
      if (decision === 'accept_session') this.grantSession(pending.source, pending.projectId, pending.mode, pending.scopeKey, pending.projectRevision);
      this.run(pending.call, pending.root, pending.requestId, pending.write);
    }
    return this.snapshot();
  }
  async cancel() {
    if (!BUSY.has(this.state.status)) return this.snapshot();
    this.stopWorkers();
    if (this.activeWrite) this.finish('unknown', undefined, '写入已经提交，取消时结果未确认，请在本地核对文件');
    else if (!this.activeCommand) this.finish('cancelled', undefined, stateTool(this.state) === 'fs/writeFile' ? '已取消，未提交文件写入' : '已取消本地工具请求');
    else {
      this.state.status = 'cancelling'; this.publish();
      await this.client.request('command/exec/terminate', { processId: this.state.requestId });
    }
    return this.snapshot();
  }
  reset({ acknowledge = false } = {}) {
    if (BUSY.has(this.state.status) || this.activeWrite) throw new Error('请先取消或等待执行结束');
    if (this.state.status === 'unknown' && stateTool(this.state) === 'fs/writeFile' && !acknowledge) throw new Error('写入结果未确认，请在本地核对文件后处理');
    this.state = { version: 2, status: 'idle', seen: this.state.seen, events: [], result: '', approvals: [] };
    this.publish(); return this.snapshot();
  }
}
