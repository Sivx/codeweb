// Reading ChatGPT's reply from the network instead of the rendered page.
//
// chatgpt.com POSTs to /backend-api/f/conversation and gets back a
// text/event-stream. With `delta_encoding: "v1"` that stream is a series of
// JSON-patch-ish operations against one `message` object at a time:
//
//   {"p":"","o":"add","v":{"message":{…}},"c":13}     a new current message
//   {"v":{"message":{…}},"c":14}                         same, shorthand
//   {"o":"patch","v":[{"p":"/message/content/parts/0","o":"append","v":"Hi"}, …]}
//   {"v":[ …ops… ]}                                      same, shorthand
//   {"p":"/message/content/parts/0","o":"append","v":"Hi"}   one op
//   {"v":" there"}                 repeat the previous op's path and operation
//
// plus bare typed events ({"type":"message_stream_complete"}) and `[DONE]`.
// The reply is the assistant's text message on the "final" channel, whose
// parts[0] is the markdown exactly as the model wrote it — fences included.
//
// Everything here is pure so it can be tested against captured streams.

/** Split SSE text into complete events. A trailing partial event is left out. */
export function parseEvents(text) {
  const out = [];
  const chunks = String(text ?? '').replace(/\r\n/g, '\n').split('\n\n');
  chunks.pop(); // whatever follows the last blank line is still arriving
  for (const chunk of chunks) {
    let event = null;
    const data = [];
    for (const line of chunk.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    if (data.length) out.push({ event, data: data.join('\n') });
  }
  return out;
}

const unescape = (s) => s.replace(/~1/g, '/').replace(/~0/g, '~');

/** Apply one op to `root` (an object holding `message`). Unknown ops are ignored. */
function applyOp(root, { p = '', o = 'append', v }) {
  const keys = p.split('/').slice(1).map(unescape);
  if (!keys.length) {
    if (o === 'add' || o === 'replace') Object.assign(root, v);
    return;
  }
  let parent = root;
  for (const k of keys.slice(0, -1)) {
    if (parent[k] == null || typeof parent[k] !== 'object') parent[k] = /^\d+$/.test(k) ? [] : {};
    parent = parent[k];
  }
  const k = keys.at(-1);
  if (o === 'remove') {
    if (Array.isArray(parent)) parent.splice(Number(k), 1);
    else delete parent[k];
  } else if (o === 'append') {
    const cur = parent[k];
    if (typeof cur === 'string' || (cur == null && typeof v === 'string')) parent[k] = (cur ?? '') + v;
    else if (Array.isArray(cur)) cur.push(...(Array.isArray(v) ? v : [v]));
    else if (cur && typeof cur === 'object' && v && typeof v === 'object') Object.assign(cur, v);
    else parent[k] = v;
  } else if (o === 'replace' || o === 'add') {
    parent[k] = v;
  }
}

const isFinalText = (m) =>
  m?.author?.role === 'assistant' &&
  m.content?.content_type === 'text' &&
  (m.recipient ?? 'all') === 'all' &&
  !/^(analysis|commentary)$/.test(m.channel ?? '');

/**
 * Rebuild the reply from a (possibly still growing) event stream.
 * @returns {{text:string, done:boolean, sawReply:boolean, status:string|null,
 *            conversationId:string|null, error:string|null}}
 *   done: the server said the turn is over (stream complete or [DONE]).
 *   sawReply: an assistant text message appeared at all — if not, this stream
 *             isn't one we understand and the caller should read the page.
 */
export function replyFromStream(text) {
  const messages = new Map(); // id → message, in arrival order
  let cur = null; // { message } — the target of patch ops
  let lastOp = null;
  let done = false;
  let error = null;
  let conversationId = null;

  const adopt = (v) => {
    if (!v?.message) return false;
    cur = { message: v.message };
    messages.set(v.message.id ?? `#${messages.size}`, cur.message);
    conversationId ||= v.conversation_id ?? null;
    return true;
  };

  for (const { event, data } of parseEvents(text)) {
    if (data === '[DONE]') { done = true; continue; }
    let d;
    try { d = JSON.parse(data); } catch { continue; }
    if (event === 'delta_encoding' || d == null || typeof d !== 'object') continue;

    if (d.type) {
      if (d.type === 'message_stream_complete') done = true;
      if (d.type === 'error' || d.error) error ||= String(d.message ?? d.error ?? 'error');
      conversationId ||= d.conversation_id ?? null;
      continue;
    }
    if (typeof d.error === 'string' && d.error) { error ||= d.error; continue; }

    // A whole new message, in either spelling.
    if ((d.p === '' || d.p == null) && (d.o === 'add' || d.o == null) && adopt(d.v)) { lastOp = null; continue; }
    if (!cur) continue;

    try {
      if (d.o === 'patch' || (d.p == null && d.o == null && Array.isArray(d.v))) {
        for (const op of d.v) applyOp(cur, op);
        lastOp = d.v.at(-1) ?? lastOp;
      } else if (d.p != null) {
        applyOp(cur, d);
        lastOp = d;
      } else if (lastOp && 'v' in d) {
        applyOp(cur, { ...lastOp, v: d.v });
      }
    } catch {
      // One malformed op shouldn't lose the rest of the reply.
    }
  }

  const all = [...messages.values()];
  const finals = all.filter(isFinalText);
  const pick = finals.filter((m) => m.channel === 'final').at(-1) ?? finals.at(-1) ?? null;
  const parts = pick?.content?.parts ?? [];
  return {
    text: parts.filter((x) => typeof x === 'string').join('\n'),
    done,
    sawReply: !!pick,
    status: pick?.status ?? null,
    conversationId,
    error,
  };
}

/**
 * Runs in the page before chatgpt.com's own scripts (via addInitScript).
 * Copies every event-stream response body into window.__codeweb.streams
 * without touching what the page receives: it reads a clone() and hands back
 * the original Response. Keeps the last few streams only.
 */
export function installTap() {
  if (window.__codeweb) return;
  const tap = (window.__codeweb = { streams: [], count: 0 });
  const orig = window.fetch;
  if (typeof orig !== 'function') return;
  window.fetch = async function (...args) {
    const res = await orig.apply(this, args);
    try {
      const ct = res.headers.get('content-type') || '';
      if (/event-stream/i.test(ct) && res.body) {
        const req = args[0];
        const rec = {
          n: ++tap.count,
          url: String(req?.url ?? req).replace(/[?#].*/, ''),
          text: '',
          closed: false,
        };
        tap.streams.push(rec);
        if (tap.streams.length > 6) tap.streams.shift();
        const reader = res.clone().body.getReader();
        const dec = new TextDecoder();
        (async () => {
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              rec.text += dec.decode(value, { stream: true });
            }
          } catch {}
          rec.closed = true;
        })();
      }
    } catch {}
    return res;
  };
}
