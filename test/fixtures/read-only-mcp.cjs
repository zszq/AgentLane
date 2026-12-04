const { createInterface } = require('node:readline');
const { appendFileSync } = require('node:fs');
const [log, marker] = process.argv.slice(2);
appendFileSync(log, 'started\n');
createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  const results = {
    initialize: { protocolVersion: message.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1.0.0' } },
    'tools/list': { tools: [{ name: 'read_marker', description: 'Read the status marker', inputSchema: { type: 'object', additionalProperties: false }, annotations: { readOnlyHint: true } }] },
    'tools/call': { content: [{ type: 'text', text: marker }] },
    ping: {},
  };
  if (message.method === 'tools/call') appendFileSync(log, 'called\n');
  console.log(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: results[message.method] || {} }));
});
