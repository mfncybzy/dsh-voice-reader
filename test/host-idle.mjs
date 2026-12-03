// Does the Host synthesize when nobody is listening? Count fetch calls with no SSE viewer.
import { apply } from '../index.js';

let fetches = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = (...args) => { fetches += 1; return realFetch(...args); };

const listeners = new Map();
const ctx = {
  logger: { warn: () => {}, info: () => {} },
  effect: (fn) => { fn(); return () => {}; },
  on: (name, handler) => { listeners.set(name, handler); return () => {}; },
  get: () => undefined,
  webServer: { register: () => () => {} },
};

apply(ctx, { enabled: true, apiKey: 'unused-key-for-this-test', voice: 'S_xxxxxxxxxx' });

const frames = [];
const agent = {
  session: { id: 'idle-session' },
  ctx: { on: (name, handler) => { if (name === 'agent/assistant-stream') frames.push(handler); return () => {}; } },
};
listeners.get('agent/created')({ agent });

const emit = (frame) => frames.forEach((fn) => fn({ agent, frame }));
emit({ type: 'start', attemptId: 'a1', revision: 1, turn: 1, step: 1 });
for (let i = 0; i < 6; i += 1) {
  emit({ type: 'chunk', attemptId: 'a1', revision: 1, index: i, time: i,
    chunk: { type: 'text-delta', index: 0, text: `第${i + 1}句话说明这里应该被切出来。` } });
}
emit({ type: 'end', attemptId: 'a1', revision: 1, index: 9, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 1 } });

await new Promise((resolve) => setTimeout(resolve, 1500));
globalThis.fetch = realFetch;
console.log(JSON.stringify({ fetchCallsWithNoViewer: fetches }));
process.exit(fetches === 0 ? 0 : 1);
