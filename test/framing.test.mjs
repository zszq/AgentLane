import test from 'node:test';
import assert from 'node:assert/strict';
import { FrameDecoder, encodeFrame, MAX_FRAME } from '../native/framing.mjs';

test('native framing survives split headers, split UTF-8 and multiple frames', () => {
  const expected = [{ task: '读取中文路径 🧪' }, { ok: true }];
  const wire = Buffer.concat(expected.map(encodeFrame));
  const decoder = new FrameDecoder();
  const received = [];
  for (const byte of wire) received.push(...decoder.push(Buffer.from([byte])));
  decoder.end(); assert.deepEqual(received, expected);
});
test('invalid lengths, JSON, truncation and oversized output fail closed', () => {
  for (const size of [0, MAX_FRAME + 1]) {
    const header = Buffer.alloc(4); header.writeUInt32LE(size);
    assert.throws(() => new FrameDecoder().push(header));
  }
  const decoder = new FrameDecoder(); decoder.push(encodeFrame({ x: 1 }).subarray(0, 6));
  assert.throws(() => decoder.end(), /Truncated/);
  assert.throws(() => new FrameDecoder().push(Buffer.from([1, 0, 0, 0, 123])));
  assert.throws(() => encodeFrame('x'.repeat(MAX_FRAME)));
});
