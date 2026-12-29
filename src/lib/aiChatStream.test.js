import test from 'node:test';
import assert from 'node:assert/strict';
import { readChatStream } from './aiChatStream.js';

const encode = value => new TextEncoder().encode(value);
const line = event => JSON.stringify(event) + '\n';
const result = { requestId: 'id', mode: 'opschat', analysis: { answer: 'Kumusta 👋 po!' } };
const final = line({ result });
const first = line({ draft: 'Kumusta 👋' });
const read = (response, draft = () => {}, controller = new AbortController()) =>
  readChatStream(response, 'id', controller.signal, draft);

test('text renders before completion across split UTF-8 characters; only final result resolves', async () => {
  let socket;
  const response = new Response(new ReadableStream({ start(c) { socket = c; } }));
  const drafts = [];
  const done = read(response, text => {
    drafts.push(text);
    socket.enqueue(encode(final));
    socket.close();
  });
  for (const byte of encode(first)) socket.enqueue(Uint8Array.of(byte));
  assert.deepEqual(await done, result);
  assert.deepEqual(drafts, ['Kumusta 👋']);
});

test('broken streams and mismatched proposals cannot reach the action handler', async () => {
  const action = line({result: { ...result, analysis: { ...result.analysis, catalogIntent: { operation: 'price' } } }});
  for (const wire of [first, final.slice(0,-1), final + first, final + final, first + action,
    'PRIVATE_CANARY\n', line({ result: { ...result, requestId: 'other' } }), line({draft:'hi', result})]) {
    await assert.rejects(read(new Response(wire)), /response was interrupted/);
  }
  assert.equal((await read(new Response(action))).analysis.catalogIntent.operation, 'price');
});

test('session switch drops drafts and terminal errors retain retry semantics', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(read(new Response(first + final), assert.fail, controller), {name:'AbortError'});
  for (const status of [403, 429, 503]) {
    await assert.rejects(read(new Response(first + line({error:status}))), {retryWithNewId:status !== 503});
  }
});
