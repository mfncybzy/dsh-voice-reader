// Host-half replay test: fake ctx, fake http req/res, fake Volcengine fetch.
// Run with the bundled node: node test/host-replay.mjs
import { apply } from '../index.js';

// Fake Volcengine unidirectional TTS: one SSE-ish line carrying base64 audio.
// `delayMs` lets a stop test interrupt a replay mid-flight.
const calls = [];
let delayMs = 0;
globalThis.fetch = async (url, init) => {
  calls.push(JSON.parse(init.body).req_params.text);
  if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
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
const ctx = {
  logger: { warn: (...args) => console.warn('[warn]', ...args), info: () => {} },
  effect(fn) { fn(); return () => {}; },
  on(name, handler) { listeners.set(name, handler); return () => listeners.delete(name); },
  get() { return undefined; },
  webServer: { register(route) { routes.push(route); return () => {}; } },
};

apply(ctx, { enabled: true, apiKey: 'test-key', voice: 'zh_female_vv_uranus_bigtts', speed: 0 });
console.log('routes:', routes.map((r) => `${r.kind}:${r.path}`).join(', '));
const route = routes.find((r) => r.path === '/voice-reader');
if (route === undefined) throw new Error('voice-reader route not registered');

function fakeResponse(label) {
  const writes = [];
  const res = {
    label,
    statusCode: 0,
    headers: null,
    writeHead(code, headers) { this.statusCode = code; this.headers = headers; },
    write(chunk) { writes.push(String(chunk)); return true; },
    end(body) { if (body !== undefined) writes.push(`[end]${body}`); this.ended = true; },
    on() {},
    writes,
  };
  return res;
}

function fakeRequest(url, method, body) {
  const handlers = new Map();
  const req = {
    url,
    method,
    headers: {},
    on(name, handler) { handlers.set(name, handler); return req; },
  };
  // Drive the body asynchronously, as a real socket would.
  if (body !== undefined) {
    const buffer = Buffer.from(JSON.stringify(body));
    setTimeout(() => {
      handlers.get('data')?.(buffer);
      handlers.get('end')?.();
    }, 0);
  }
  return req;
}

// 1. Subscribe with an auto viewer so the session has a listener.
const viewer = fakeResponse('viewer');
route.handler(fakeRequest('/voice-reader/stream?session=s1', 'GET'), viewer);
console.log('sse status:', viewer.statusCode, viewer.headers?.['content-type']);

// 2. Ask for the whole reply to be read from the start.
const accepted = fakeResponse('accepted');
route.handler(fakeRequest('/voice-reader/replay?session=s1', 'POST', {
  text: '第一句。第二句！\n```js\nconst x = 1\n```\n第三句？',
  token: 'tok1',
}), accepted);
await new Promise((resolve) => setTimeout(resolve, 300));
console.log('replay status:', accepted.statusCode, 'body:', accepted.writes.find((w) => w.startsWith('[end]')));
console.log('synthesized:', JSON.stringify(calls));

const frames = viewer.writes.filter((line) => line.startsWith('data:')).map((line) => JSON.parse(line.slice(5).trim()));
const kinds = frames.map((frame) => frame.kind === 'audio' ? `audio:${frame.rid ?? 'auto'}:${frame.text}` : frame.kind);
console.log('frames:', kinds.join(' | '));
const done = frames.find((frame) => frame.kind === 'replay-done');
if (done?.rid !== 'tok1') throw new Error(`replay-done token mismatch: ${JSON.stringify(done)}`);
const audioFrames = frames.filter((frame) => frame.kind === 'audio' && frame.rid === 'tok1');
if (audioFrames.length !== 3) throw new Error(`expected 3 sentences, got ${audioFrames.length}`);
if (calls.some((text) => text.includes('const x'))) throw new Error('code fence was spoken');

// 3. Stop mid-flight: the second replay must not finish.
calls.length = 0;
delayMs = 120;
const accepted2 = fakeResponse('accepted2');
route.handler(fakeRequest('/voice-reader/replay?session=s1', 'POST', {
  text: '一句话。二句话。三句话。四句话。',
  token: 'tok2',
}), accepted2);
await new Promise((resolve) => setTimeout(resolve, 60));
const stopped = fakeResponse('stopped');
route.handler(fakeRequest('/voice-reader/replay/stop?session=s1&token=tok2', 'POST'), stopped);
await new Promise((resolve) => setTimeout(resolve, 400));
delayMs = 0;
console.log('stop status:', stopped.statusCode, 'body:', stopped.writes.find((w) => w.startsWith('[end]')));
const after = viewer.writes.filter((line) => line.startsWith('data:')).map((line) => JSON.parse(line.slice(5).trim()));
const tok2Frames = after.filter((frame) => frame.rid === 'tok2');
console.log('tok2 frames:', tok2Frames.map((frame) => frame.kind).join(','), 'synthesized:', calls.length);
if (tok2Frames.at(-1)?.kind !== 'replay-done') throw new Error('stop did not close the replay');
if (calls.length > 2) throw new Error(`stop left synthesis running: ${calls.length} calls`);

// 4. No listener: replay is refused rather than synthesized for nobody.
const lonely = fakeResponse('lonely');
route.handler(fakeRequest('/voice-reader/replay?session=nobody', 'POST', { text: '谁在听？', token: 'tok3' }), lonely);
await new Promise((resolve) => setTimeout(resolve, 50));
console.log('no-listener status:', lonely.statusCode, 'body:', lonely.writes.find((w) => w.startsWith('[end]')));
if (lonely.statusCode !== 409) throw new Error('expected 409 without a listener');

// 5. Streaming audio still only reaches auto viewers.
const replayOnly = fakeResponse('replay-only');
route.handler(fakeRequest('/voice-reader/stream?session=s2&mode=replay', 'GET'), replayOnly);
console.log('mode header frame:', replayOnly.writes[0]?.trim());
console.log('ALL OK');
