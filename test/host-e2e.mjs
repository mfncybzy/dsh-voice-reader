// Streaming end-to-end host test without DSH and without spending TTS credits:
// fake ctx, fake http req/res, fake Volcengine fetch.
import { apply } from '../index.js';

const calls = [];
globalThis.fetch = async (url, init) => {
  calls.push(JSON.parse(init.body).req_params.text);
  const line = JSON.stringify({ data: Buffer.from(`AUDIO:${calls.length}`).toString('base64') });
  return {
    ok: true,
    status: 200,
    body: (async function* stream() { yield Buffer.from(`${line}\n`); })(),
    text: async () => '',
  };
};

const listeners = new Map();
const routes = [];
const cleanup = [];

const ctx = {
  logger: { warn: (...args) => console.warn('[warn]', ...args), info: () => {} },
  effect(fn) { const d = fn(); cleanup.push(d); return () => {}; },
  on(name, handler) { listeners.set(name, handler); return () => listeners.delete(name); },
  get() { return undefined; },
  webServer: { register(route) { routes.push(route); return () => {}; } },
};

apply(ctx, { enabled: true, apiKey: 'test-key', voice: 'zh_female_vv_uranus_bigtts', maxChars: 220 });
console.log('routes:', routes.map((r) => `${r.kind}:${r.path}`).join(', '));

const writes = [];
const res = {
  statusCode: 0,
  headers: null,
  writeHead(code, headers) { this.statusCode = code; this.headers = headers; },
  write(chunk) { writes.push(String(chunk)); return true; },
  end() {},
  on() {},
};
const req = { url: '/voice-reader/stream?session=test-session', method: 'GET', headers: {}, on() {} };

const route = routes.find((r) => r.path === '/voice-reader');
route.handler(req, res);
console.log('sse status:', res.statusCode, res.headers?.['content-type']);

// Fake agent with an agent-scoped event bus.
const frames = [];
const agent = {
  session: { id: 'test-session' },
  ctx: { on(name, handler) { if (name === 'agent/assistant-stream') frames.push(handler); return () => {}; } },
};
listeners.get('agent/created')({ agent, source: 'startup' });

const emit = (frame) => frames.forEach((fn) => fn({ agent, frame }));
emit({ type: 'start', attemptId: 'a1', revision: 1, turn: 1, step: 1 });
emit({ type: 'chunk', attemptId: 'a1', revision: 1, index: 0, time: 1,
  chunk: { type: 'text-delta', index: 0, text: '这是一次端到端测试，用来验证切句、合成和推送。' } });
emit({ type: 'chunk', attemptId: 'a1', revision: 1, index: 1, time: 2,
  chunk: { type: 'text-delta', index: 0, text: '第二句稍微长一点，用来确认队列能接着念下去。' } });
emit({ type: 'chunk', attemptId: 'a1', revision: 1, index: 2, time: 3,
  chunk: { type: 'text-delta', index: 0, text: '\n```js\nconst x = 1\n```\n' } });
emit({ type: 'end', attemptId: 'a1', revision: 1, index: 3, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 1 } });

await new Promise((resolve) => setTimeout(resolve, 500));

const events = writes.filter((line) => line.startsWith('data:')).map((line) => JSON.parse(line.slice(5).trim()));
console.log('events:', events.map((event) => event.kind).join(' | '));
console.log('spoken:', JSON.stringify(calls));

const audio = events.filter((event) => event.kind === 'audio');
if (audio.length !== 2) throw new Error(`expected 2 spoken sentences, got ${audio.length}`);
if (audio.some((event) => event.rid !== undefined)) throw new Error('streaming audio must not carry a replay token');
if (calls.some((text) => text.includes('const x'))) throw new Error('code fence was spoken');
console.log('STREAM OK');

// Code fence state survives across deltas.
calls.length = 0;
emit({ type: 'start', attemptId: 'a2', revision: 1, turn: 2, step: 1 });
emit({ type: 'chunk', attemptId: 'a2', revision: 1, index: 0, time: 4, chunk: { type: 'text-delta', index: 0, text: '第一句正常。\n```' } });
emit({ type: 'chunk', attemptId: 'a2', revision: 1, index: 1, time: 5, chunk: { type: 'text-delta', index: 0, text: 'secret()\n```\n第二句正常。' } });
emit({ type: 'end', attemptId: 'a2', revision: 1, index: 2, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 2 } });
await new Promise((resolve) => setTimeout(resolve, 500));
console.log('fence spoken:', JSON.stringify(calls));
if (calls.some((text) => text.includes('secret'))) throw new Error('fence content leaked into speech');
console.log('FENCE OK');
