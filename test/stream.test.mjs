import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEvents, replyFromStream } from '../lib/stream.mjs';
import { parseActions, isDone } from '../lib/blocks.mjs';

// Captured from chatgpt.com in December 2026, with the session token and the
// account's profile/memory context messages stripped out.
const LIVE = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'stream-live.sse'), 'utf8');

const sse = (...events) =>
  events.map((e) => (typeof e === 'string' ? `data: ${e}` : `data: ${JSON.stringify(e)}`)).join('\n\n') + '\n\n';
const msg = (id, extra = {}) => ({
  message: {
    id,
    author: { role: 'assistant' },
    content: { content_type: 'text', parts: [''] },
    status: 'in_progress',
    recipient: 'all',
    channel: 'final',
    ...extra,
  },
});

test('the live stream rebuilds to the exact markdown the model wrote', () => {
  const r = replyFromStream(LIVE);
  assert.equal(r.done, true);
  assert.equal(r.sawReply, true);
  assert.equal(r.status, 'finished_successfully');
  // The ````patch fence around a bare ``` line is exactly what the DOM reader
  // mangled; here it arrives verbatim.
  assert.equal(
    r.text,
    'Here is the requested format.\n\n```sh\necho hi\nls\n```\n\n````patch\n```\n````\n\n- Item 1\n- Item 2\n\nDONE',
  );
  assert.deepEqual(parseActions(r.text).map((a) => [a.kind, a.body]), [['sh', 'echo hi\nls'], ['patch', '```']]);
  assert.ok(isDone(r.text));
});

test('a stream cut off part-way gives the partial text and done=false', () => {
  const cut = LIVE.slice(0, LIVE.indexOf('"v":" 1\\n- Item 2'));
  const r = replyFromStream(cut);
  assert.equal(r.done, false);
  assert.match(r.text, /^Here is the requested format\./);
  assert.doesNotMatch(r.text, /DONE/);
});

test('an event still arriving is not parsed until its blank line', () => {
  assert.deepEqual(parseEvents('data: {"a":1}\n\ndata: {"b":'), [{ event: null, data: '{"a":1}' }]);
  assert.deepEqual(parseEvents('event: delta\r\ndata: 1\r\n\r\n'), [{ event: 'delta', data: '1' }]);
});

test('the {"v":"…"} shorthand repeats the previous op', () => {
  const r = replyFromStream(
    sse(
      { p: '', o: 'add', v: msg('a'), c: 0 },
      { p: '/message/content/parts/0', o: 'append', v: 'Hel' },
      { v: 'lo' },
      { v: ' there' },
      { type: 'message_stream_complete' },
    ),
  );
  assert.equal(r.text, 'Hello there');
  assert.equal(r.done, true);
});

test('thinking and tool messages are not the reply', () => {
  const r = replyFromStream(
    sse(
      { v: msg('think', { channel: 'analysis' }), c: 0 },
      { v: [{ p: '/message/content/parts/0', o: 'append', v: 'secret reasoning' }] },
      { v: msg('tool', { recipient: 'python', channel: null }), c: 1 },
      { v: [{ p: '/message/content/parts/0', o: 'append', v: 'print(1)' }] },
      { v: msg('final'), c: 2 },
      { o: 'patch', v: [{ p: '/message/content/parts/0', o: 'append', v: 'the answer' }] },
      '[DONE]',
    ),
  );
  assert.equal(r.text, 'the answer');
});

test('a stream with no assistant text says so, so the caller reads the page', () => {
  const r = replyFromStream(sse({ type: 'title_generation', title: 'x' }, '[DONE]'));
  assert.equal(r.sawReply, false);
  assert.equal(r.text, '');
});

test('malformed lines and unknown ops are skipped, not fatal', () => {
  const r = replyFromStream(
    sse(
      { v: msg('a'), c: 0 },
      'not json',
      { v: [{ p: '/message/content/parts/0', o: 'teleport', v: 'x' }] },
      { v: [{ p: '/message/content/parts/0', o: 'append', v: 'ok' }] },
      { type: 'error', message: 'rate limited' },
    ),
  );
  assert.equal(r.text, 'ok');
  assert.equal(r.error, 'rate limited');
});
