import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { FrameDecoder, encodeFrame } from './framing.mjs';
import { CodexClient, resolveCodexPath } from './codex.mjs';
import { PROTOCOL_VERSION, Relay, codedError } from './relay.mjs';

const dir = path.dirname(fileURLToPath(import.meta.url));
const hostRoot = fs.realpathSync(path.dirname(dir));
let hostVersion = '';
try {
  const pkg = JSON.parse(fs.readFileSync(path.join(hostRoot, 'package.json'), 'utf8'));
  if (typeof pkg?.version === 'string' && pkg.version) hostVersion = pkg.version;
} catch {}
const hostInfo = { hostRoot, ...(hostVersion ? { hostVersion } : {}) };
const withHost = snapshot => (snapshot && typeof snapshot === 'object' ? { ...snapshot, ...hostInfo } : snapshot);
const attachHost = result => (result && typeof result === 'object' && result.state ? { ...result, state: withHost(result.state) } : withHost(result));
const configPath = path.join(dir, 'config.json');
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const origin = process.argv[2];
if (!/^[a-p]{32}$/.test(config.extensionId) || origin !== `chrome-extension://${config.extensionId}/`) {
  process.stderr.write('AgentLane: extension origin rejected\n');
  process.exit(1);
}
if (!path.isAbsolute(config.codexPath) || !Array.isArray(config.projects) || !config.projects.length) {
  throw new Error('Invalid local AgentLane configuration');
}

const send = message => process.stdout.write(encodeFrame(message));
const emitState = message => send(message?.type === 'state' ? { ...message, state: withHost(message.state) } : message);
if (config.codexHome !== undefined && (!path.isAbsolute(config.codexHome) ||
    path.relative(config.codexHome, fs.realpathSync(config.codexHome)) || !fs.statSync(config.codexHome).isDirectory())) {
  throw new Error('Invalid local AgentLane Codex profile');
}
const env = config.codexHome ? { ...process.env, CODEX_HOME: config.codexHome } : undefined;
const ensureCodex = () => {
  const resolved = resolveCodexPath(relay.config.codexPath);
  if (!resolved) throw new Error('未找到本地 Codex 程序（可能已自动更新或存在多个版本），请重新运行 install.ps1 更新配置。');
  client.executable = resolved;
  return resolved;
};
const client = new CodexClient(resolveCodexPath(config.codexPath) || config.codexPath, { env });
const relay = new Relay({ config, client, statePath: path.join(dir, 'data', 'tool-state.json'), configPath, emit: emitState });

function pickDirectory(initialPath) {
  if (process.platform !== 'win32') return Promise.reject(new Error('当前仅支持在 Windows 上弹出文件夹选择器，请直接粘贴路径。'));
  const script = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class AgentLaneFolderPicker {
  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")] class FileOpenDialog {}
  [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IFileDialog {
    [PreserveSig] int Show(IntPtr parent);
    void SetFileTypes(uint cFileTypes, IntPtr rgFilterSpec);
    void SetFileTypeIndex(uint iFileType);
    void GetFileTypeIndex(out uint piFileType);
    void Advise(IntPtr pfde, out uint pdwCookie);
    void Unadvise(uint dwCookie);
    void SetOptions(uint fos);
    void GetOptions(out uint pfos);
    void SetDefaultFolder(IShellItem psi);
    void SetFolder(IShellItem psi);
    void GetFolder(out IShellItem ppsi);
    void GetCurrentSelection(out IShellItem ppsi);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
    void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
    void GetResult(out IShellItem ppsi);
  }
  [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellItem {
    void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
    void GetParent(out IShellItem ppsi);
    void GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);
    void GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);
    void Compare(IShellItem psi, uint hint, out int piOrder);
  }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  static extern int SHCreateItemFromParsingName(string pszPath, IntPtr pbc, ref Guid riid, out IShellItem ppv);
  public static string Pick(string initialDir) {
    var dialog = (IFileDialog)new FileOpenDialog();
    uint options;
    dialog.GetOptions(out options);
    dialog.SetOptions(options | 0x20u | 0x40u | 0x800u);
    dialog.SetTitle("选择 AgentLane 授权目录");
    if (!string.IsNullOrEmpty(initialDir)) {
      Guid iid = typeof(IShellItem).GUID;
      IShellItem item;
      if (SHCreateItemFromParsingName(initialDir, IntPtr.Zero, ref iid, out item) == 0 && item != null) dialog.SetFolder(item);
    }
    if (dialog.Show(IntPtr.Zero) != 0) return "";
    IShellItem result;
    dialog.GetResult(out result);
    string path;
    result.GetDisplayName(0x80058000u, out path);
    return path ?? "";
  }
}
'@
$chosen = [AgentLaneFolderPicker]::Pick($env:AGENTLANE_PICK_INITIAL)
if ($chosen) { [Console]::Out.Write($chosen) }
`;
  const pickerEnv = { ...process.env, AGENTLANE_PICK_INITIAL: typeof initialPath === 'string' ? initialPath : '' };
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], {
      windowsHide: true, timeout: 120000, maxBuffer: 65536, env: pickerEnv, encoding: 'utf8',
    }, (error, stdout) => {
      if (error) reject(new Error('无法打开系统文件夹选择窗口，请直接输入或粘贴目录路径。'));
      else resolve(String(stdout || '').trim());
    });
  });
}
const decoder = new FrameDecoder();
let shuttingDown = false, handshaken = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try { await relay.cancel(); } catch { /* Closing the transport must not grant permissions. */ }
  client.close();
  process.exit(0);
}
process.stdin.on('data', chunk => {
  try {
    for (const message of decoder.push(chunk)) {
      if (!message || typeof message.id !== 'string' || message.id.length > 80) throw new Error('Invalid envelope');
      Promise.resolve().then(async () => {
        if (message.action === 'hello') {
          if (message.protocolVersion !== PROTOCOL_VERSION) {
            handshaken = false;
            throw codedError('PROTOCOL_MISMATCH', `本地宿主需要协议 v${PROTOCOL_VERSION}，当前扩展版本过旧或不匹配；请在浏览器扩展页重新加载新版 AgentLane 扩展。`);
          }
          relay.reloadDiskConfig();
          handshaken = true;
          return relay.snapshot();
        }
        if (!handshaken) {
          throw codedError('PROTOCOL_MISMATCH', `连接尚未完成协议 v${PROTOCOL_VERSION} 握手；请在浏览器扩展页重新加载新版 AgentLane 扩展后重试。`);
        }
        switch (message.action) {
          case 'connect': relay.reloadDiskConfig(); ensureCodex(); return relay.connect();
          case 'submit': ensureCodex(); return relay.submit(message, { requireRevision: true });
          case 'approve': return relay.respond(message, { requireRevision: true, requireRequestId: true });
          case 'clearSession': return relay.clearSession();
          case 'setProject': return relay.setProject(message.path, { expectedRevision: message.projectRevision, requireRevision: true });
          case 'pickProject': {
            const expectedRevision = message.projectRevision;
            if (typeof expectedRevision !== 'string' || !expectedRevision) {
              throw codedError('PROJECT_CHANGED', '缺少项目配置修订号，请刷新后重试。');
            }
            if (expectedRevision !== relay.config.projectRevision) {
              throw codedError('PROJECT_CHANGED', '授权配置已变更，请刷新后重试。');
            }
            relay.checkDiskConfig();
            const chosen = await pickDirectory(relay.config.projects?.[0]?.path || '');
            return chosen
              ? { cancelled: false, state: relay.setProject(chosen, { expectedRevision, requireRevision: true }) }
              : { cancelled: true, state: relay.snapshot() };
          }
          case 'cancel': return relay.cancel();
          case 'reset': return relay.reset({ acknowledge: message.acknowledge === true });
          default: throw new Error('Unsupported action');
        }
      }).then(
        result => send({ id: message.id, ok: true, result: attachHost(result) }),
        error => send({ id: message.id, ok: false, error: String(error.message).slice(0, 16000), ...(error.code ? { errorCode: error.code } : {}) })
      );
    }
  } catch (error) {
    process.stderr.write(`AgentLane: ${error.message}\n`);
    void shutdown();
  }
});
process.stdin.on('end', () => void shutdown());
process.stdout.on('error', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
