// Disposable subprocess fixture. It never calls a model or executes a command.
const fs = require('node:fs');
const readline = require('node:readline');
const logPath = 'fake-codex-requests.jsonl';
const send = message => process.stdout.write(JSON.stringify(message) + '\n');
let active;

readline.createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  fs.appendFileSync(logPath, line + '\n');
  const reply = result => send({ id: message.id, result });
  if (message.method === 'initialize') return reply({ userAgent: 'FAKE_CODEX_TEST_ONLY' });
  if (message.method === 'initialized') return;
  if (message.method === 'fs/readFile') return reply({ dataBase64: Buffer.from('FIXTURE_READ_OK').toString('base64') });
  if (message.method === 'fs/readDirectory') return reply({ entries: [] });
  if (message.method === 'command/exec') {
    if (message.params.command[0] === 'wait') { active = { id: message.id, processId: message.params.processId }; return; }
    return reply({ exitCode: 0, stdout: 'FIXTURE_COMMAND_OK', stderr: '' });
  }
  if (message.method === 'command/exec/terminate' && active?.processId === message.params.processId) {
    send({ id: active.id, result: { exitCode: 1, stdout: '', stderr: 'terminated' } }); active = null;
    return reply({});
  }
  if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: 'Unsupported fixture method' } });
});
