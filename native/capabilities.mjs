import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { CodexClient } from './codex.mjs';

const names = /^[a-z0-9][a-z0-9_.@:-]{0,127}$/i;
const mcpName = /^[a-zA-Z0-9_-]{1,64}$/;
const policyKeys = new Set(['skills', 'plugins', 'mcp']);
const clip = (value, max) => typeof value === 'string' ? value.slice(0, max) : '';
const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const isBrowserList = ({ server, tool }) => server === 'browser-use' && tool === 'browser_list_tabs';
const baseEnv = /^(path|systemroot|windir|comspec|pathext|temp|tmp|home|userprofile|appdata|localappdata)$/i;

function readLocalText(file, limit) {
  if (path.relative(file, fs.realpathSync(file))) throw new Error('不读取链接指向的能力文件。');
  const before = fs.lstatSync(file, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size > limit) throw new Error('能力文件必须是大小受限的本地普通文件。');
  const fd = fs.openSync(file, 'r');
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || opened.ino !== before.ino || opened.dev !== before.dev) throw new Error('能力文件已改变。');
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = fs.readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > limit) throw new Error('能力文件超出大小限制。');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length));
  } finally {
    fs.closeSync(fd);
  }
}

export function readCapabilityPolicy(file) {
  const policy = JSON.parse(readLocalText(file, 8192));
  if (!policy || typeof policy !== 'object' || Array.isArray(policy) || Object.keys(policy).some(k => !policyKeys.has(k))) throw new Error('本地能力授权清单无效。');
  const { skills = [], plugins = [], mcp } = policy;
  for (const items of [skills, plugins]) {
    if (!Array.isArray(items) || items.length > 12 || items.some(x => typeof x !== 'string' || !names.test(x)) || new Set(items).size !== items.length) throw new Error('能力名称或数量无效。');
  }
  if (mcp !== undefined) {
    if (!isObject(mcp) || Object.keys(mcp).some(key => !['server', 'tool', 'arguments', 'resultUrl'].includes(key)) ||
        typeof mcp.server !== 'string' || !mcpName.test(mcp.server) || typeof mcp.tool !== 'string' || !mcpName.test(mcp.tool) ||
        (mcp.arguments !== undefined && !isObject(mcp.arguments))) throw new Error('MCP 授权须指定一个本地服务器及一个工具。');
    if (isBrowserList(mcp)) {
      if (typeof mcp.resultUrl !== 'string') throw new Error('须指定一个 HTTPS 测试标签页。');
      const url = new URL(mcp.resultUrl);
      if (url.protocol !== 'https:' || url.username || url.password || !isDeepStrictEqual(mcp.arguments, { browser: 'chrome' })) {
        throw new Error('浏览器试验须限定 Chrome 和一个指定的 HTTPS 测试标签页。');
      }
    } else if (mcp.resultUrl !== undefined) throw new Error('标签页结果限定只适用于浏览器列表工具。');
  }
  return { skills, plugins, mcp };
}

function skillSummary(skill, name) {
  return { name, status: skill?.enabled ? 'available' : 'unavailable', description: clip(skill?.description, 240) };
}

function findSkill(skills, name) {
  const matches = skills.filter(item => item?.name === name);
  return matches.length === 1 ? matches[0] : null;
}

export class CapabilityCatalog {
  constructor({ policyPath, client, createMcpClient = (exe, options) => new CodexClient(exe, options) }) {
    this.policyPath = policyPath;
    this.client = client;
    this.createMcpClient = createMcpClient;
  }

  async skills(root) {
    const result = await this.client.request('skills/list', { cwds: [root], forceReload: true });
    return result.data?.flatMap(entry => entry.skills || []) || [];
  }

  async plugins(root, requested) {
    if (!requested.length) return [];
    const result = await this.client.request('plugin/list', { cwds: [root], marketplaceKinds: ['local'], forceRefetch: false });
    const entries = (result.marketplaces || []).flatMap(market => (market.plugins || [])
      .filter(plugin => plugin.installed).map(summary => ({ summary, path: market.path })));
    return Promise.all(requested.map(async id => {
      const entry = entries.find(item => item.summary.id === id);
      if (!entry) return { id, status: 'unavailable' };
      const { summary } = entry;
      const item = { id, name: clip(summary.name, 128), status: summary.enabled ? 'enabled' : 'disabled' };
      if (!entry.path) return item;
      try {
        const { plugin } = await this.client.request('plugin/read', { marketplacePath: entry.path, pluginName: summary.name });
        return { ...item, skills: (plugin.skills || []).map(skill => clip(skill.name, 128)).filter(Boolean).slice(0, 12),
          mcpServers: (plugin.mcpServers || []).map(name => clip(name, 128)).filter(Boolean).slice(0, 12),
          apps: (plugin.apps || []).map(app => clip(app.name || app.id, 128)).filter(Boolean).slice(0, 12) };
      } catch {
        return { ...item, components: 'unavailable' };
      }
    }));
  }

  async run(tool, args, root, builtins, active, onCancel) {
    const policy = readCapabilityPolicy(this.policyPath);
    if (tool === 'skills/read') {
      if (!policy.skills.includes(args.name)) throw new Error('本地清单未授权这个 Skill。');
      const skill = findSkill(await this.skills(root), args.name);
      if (!skill?.enabled || typeof skill.path !== 'string' || !path.isAbsolute(skill.path) || path.basename(skill.path) !== 'SKILL.md') throw new Error('当前工作区没有可用的唯一 Skill。');
      if (!readCapabilityPolicy(this.policyPath).skills.includes(args.name)) throw new Error('Skill 授权已撤销。');
      return { kind: 'skill', name: args.name, source: clip(skill.scope, 40), instructions: readLocalText(skill.path, 16384) };
    }
    if (tool === 'mcp/call') {
      if (policy.mcp?.server !== args.server || policy.mcp?.tool !== args.tool ||
          !isDeepStrictEqual(policy.mcp.arguments || {}, args.arguments)) throw new Error('本地清单未授权这个 MCP 工具或参数。');
      return this.mcp(root, policy.mcp, true, active, onCancel);
    }
    const [skills, plugins, mcp] = await Promise.all([
      policy.skills.length ? this.skills(root).then(entries => policy.skills.map(name => skillSummary(findSkill(entries, name), name)))
        .catch(() => policy.skills.map(name => ({ name, status: 'unavailable' }))) : [],
      this.plugins(root, policy.plugins).catch(() => policy.plugins.map(id => ({ id, status: 'unavailable' }))),
      policy.mcp ? this.mcp(root, policy.mcp, false, active, onCancel).then(tool => [tool])
        .catch(() => [{ server: policy.mcp.server, tool: policy.mcp.tool, status: 'unavailable' }]) : [],
    ]);
    const latest = readCapabilityPolicy(this.policyPath);
    return { builtins, skills: skills.filter(item => latest.skills.includes(item.name)),
      plugins: plugins.filter(item => latest.plugins.includes(item.id)),
      mcp: isDeepStrictEqual(policy.mcp, latest.mcp) ? mcp : [] };
  }

  async mcp(root, selected, invoke, active, onCancel) {
    const { server, tool } = selected;
    try {
      const { config } = await this.client.request('config/read', { cwd: root, includeLayers: false });
      const servers = config?.mcp_servers || {};
      const source = Object.hasOwn(servers, server) ? servers[server] : null;
      if (!source || source.enabled === false || typeof source.command !== 'string' || !source.command || source.url ||
          source.disabled_tools?.includes(tool) || (source.enabled_tools && !source.enabled_tools.includes(tool))) {
        throw new Error('未找到符合条件的本地 MCP。');
      }
      const args = source.args || [];
      if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string') || (source.cwd && typeof source.cwd !== 'string')) throw new Error('MCP 配置无效。');
      if (!active()) throw new Error('本地任务已取消。');
      return await this.runMcp(root, { ...source, args }, selected, invoke, active, onCancel);
    } catch {
      // Errors from third-party tools can contain credentials or machine paths.
      throw new Error('选定的只读本地 MCP 工具当前不可用。');
    }
  }

  async runMcp(root, source, selected, invoke, active, onCancel) {
    const { server, tool, arguments: args = {}, resultUrl } = selected;
    const browserList = isBrowserList(selected);
    const base = fs.realpathSync(os.tmpdir());
    const dir = fs.mkdtempSync(path.join(base, 'agentlane-mcp-'));
    let worker, detach;
    try {
      const home = path.join(dir, 'home');
      fs.mkdirSync(home);
      const configuredEnv = source.env || {};
      const inherited = source.env_vars || [];
      if (!isObject(configuredEnv) || !Array.isArray(inherited) ||
          Object.values(configuredEnv).some(value => typeof value !== 'string' || value.includes('\0'))) throw new Error('MCP 环境配置无效。');
      const declared = [...new Set([...Object.keys(configuredEnv), ...inherited])];
      if (declared.some(key => typeof key !== 'string' || !/^[A-Z_][A-Z0-9_]*$/i.test(key) || /^CODEX_|^RUST_LOG$/i.test(key) || baseEnv.test(key))) {
        throw new Error('MCP 环境变量与工作进程保留变量冲突。');
      }
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => baseEnv.test(key)));
      for (const key of declared) {
        const value = Object.hasOwn(configuredEnv, key) ? configuredEnv[key] : process.env[key];
        if (value !== undefined) Object.defineProperty(env, key, { value, enumerable: true, writable: true });
      }
      env.CODEX_HOME = home;
      const toolTimeout = browserList ? 75 : 25;
      const cfg = ['[features]', 'apps = false', 'plugins = false', '[mcp_servers.' + server + ']',
        'command = ' + JSON.stringify(source.command), 'args = ' + JSON.stringify(source.args),
        'cwd = ' + JSON.stringify(path.resolve(root, source.cwd || '.')),
        'enabled_tools = ' + JSON.stringify([tool]), 'env_vars = ' + JSON.stringify(declared),
        'startup_timeout_sec = 10', 'tool_timeout_sec = ' + toolTimeout].join('\n');
      fs.writeFileSync(path.join(home, 'config.toml'), cfg, { mode: 0o600 });
      worker = this.createMcpClient(this.client.executable, { cwd: dir, env, timeout: (toolTimeout + 15) * 1000, isolatedMcp: true });
      detach = onCancel?.(() => worker?.close());
      if (!active()) throw new Error('本地任务已取消。');
      await worker.start();
      const threadId = invoke ? (await worker.request('thread/start', { cwd: dir, ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only' })).thread?.id : undefined;
      const result = await worker.request('mcpServerStatus/list', { serverName: server, detail: 'toolsAndAuthOnly', ...(threadId ? { threadId } : {}) });
      const tools = result.data?.find(item => item.name === server)?.tools || {};
      const advertised = Object.hasOwn(tools, tool) ? tools[tool] : null;
      // The reviewed tab-list adapter may omit MCP annotations.
      const readOnly = advertised?.annotations?.readOnlyHint ?? (browserList && !!resultUrl);
      if (advertised?.name !== tool || readOnly !== true || advertised.inputSchema?.type !== 'object' ||
          (advertised.inputSchema.required || []).some(key => !Object.hasOwn(args, key))) throw new Error('选定的 MCP 工具与授权不匹配。');
      const current = readCapabilityPolicy(this.policyPath).mcp;
      if (!active() || !isDeepStrictEqual(selected, current)) throw new Error('任务已取消或 MCP 授权已撤销。');
      if (!invoke) return { server, tool, status: 'available', description: clip(advertised.description, 240), arguments: args };
      if (!threadId) throw new Error('MCP 工具没有可用的本地会话。');
      const response = await worker.request('mcpServer/tool/call', { threadId, server, tool, arguments: args });
      const after = readCapabilityPolicy(this.policyPath).mcp;
      if (!isDeepStrictEqual(selected, after) || response.isError) throw new Error('MCP 调用失败或授权已撤销。');
      if (!Array.isArray(response.content) || response.content.some(item => item.type !== 'text')) throw new Error('MCP 试验只回传文本。');
      if (browserList) {
        const all = JSON.parse(response.content.map(item => item.text).join('\n'));
        if (!Array.isArray(all)) throw new Error('浏览器返回了不支持的标签页列表。');
        const matched = all.find(tab => tab?.url === resultUrl);
        const tab = matched ? { url: resultUrl, title: clip(matched.title, 240) } : null;
        return { kind: 'mcp', server, tool, text: JSON.stringify({ found: !!tab, tab }) };
      }
      return { kind: 'mcp', server, tool, text: response.content.map(item => clip(item.text, 16000)).join('\n').slice(0, 16000) };
    } finally {
      detach?.();
      worker?.close();
      if (/^agentlane-mcp-[a-z0-9]+$/i.test(path.relative(base, fs.realpathSync(dir)))) {
        await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }).catch(() => {});
      }
    }
  }
}
