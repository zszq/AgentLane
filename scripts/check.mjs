import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
let count = 0;
// Windows PowerShell 5.1 decodes BOM-less scripts with the system ANSI code page.
for (const relative of ['install.ps1', 'uninstall.ps1', ...fs.readdirSync(path.join(root, 'scripts'), { recursive: true }).filter(name => name.endsWith('.ps1')).map(name => path.join('scripts', name))]) {
  const bytes = fs.readFileSync(path.join(root, relative));
  if (bytes.some(byte => byte > 127) && !bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) {
    throw new Error(`PowerShell script requires UTF-8 BOM for Windows PowerShell 5.1: ${relative}`);
  }
}
for (const folder of ['native', 'extension', 'scripts', 'test']) {
  for (const name of fs.readdirSync(path.join(root, folder), { recursive: true })) {
    if (!/\.(mjs|cjs|js)$/.test(name)) continue;
    const result = spawnSync(process.execPath, ['--check', path.join(root, folder, name)], { encoding: 'utf8', windowsHide: true });
    if (result.status !== 0) throw new Error(result.stderr || result.error?.message);
    count++;
  }
}
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'extension/manifest.json')));
for (const file of [
  manifest.background.service_worker,
  manifest.side_panel.default_path,
  ...(manifest.content_scripts || []).flatMap(c => c.js),
  ...(manifest.web_accessible_resources || []).flatMap(r => r.resources || []),
]) {
  if (!fs.existsSync(path.join(root, 'extension', file))) throw new Error('Missing manifest file: ' + file);
}
console.log(`Syntax checked ${count} JavaScript files; PowerShell encoding and extension manifest paths verified.`);

if (process.platform === 'win32') {
  const strictHost = process.argv.includes('--strict-host');
  const regKey = 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.agentlane.codex.v08';
  const query = spawnSync('reg.exe', ['query', regKey, '/ve'], { encoding: 'utf8', windowsHide: true });
  if (query.status === 0) {
    const match = query.stdout.match(/REG_SZ\s+(.+?)\r?\n/);
    const registered = match?.[1]?.trim();
    if (registered) {
      const normalize = p => {
        try { return fs.realpathSync(p).toLowerCase(); }
        catch { return path.resolve(p).toLowerCase(); }
      };
      const expected = path.join(root, 'native/host-manifest.json');
      if (normalize(registered) === normalize(expected)) {
        console.log(`Registered Native Host matches this directory: ${registered}`);
      } else {
        const message = `Native Host registry drift: Chrome points to ${registered}, not ${expected}`;
        if (strictHost) throw new Error(message);
        console.warn(`WARNING: ${message}`);
      }
    }
  }
}
