// Client-half smoke test for both entries: the composer toggle and the
// per-answer speaker button, over a fake loader, React, EventSource and audio.
// Run with the bundled node: node test/client-smoke.mjs
let definition;
const opened = [];
const fetched = [];
const writtenUrls = [];
const audioInstances = [];

function FakeAudio(url) {
  const element = {
    url,
    paused: false,
    onended: null,
    onerror: null,
    play() { return Promise.resolve(); },
    pause() { element.paused = true; },
    finish() { element.onended?.(); },
  };
  audioInstances.push(element);
  return element;
}

function FakeEventSource(url) {
  const source = { url, onmessage: null, onerror: null, closed: false, close() { source.closed = true; } };
  opened.push(source);
  return source;
}

globalThis.window = {
  __ModuleLoader__: { load: (value) => { definition = value; } },
  localStorage: { getItem: () => '1', setItem: () => {} },
  EventSource: FakeEventSource,
  atob: (value) => Buffer.from(value, 'base64').toString('binary'),
  URL: {
    createObjectURL: () => {
      const url = `blob:${writtenUrls.length + 1}`;
      writtenUrls.push(url);
      return url;
    },
    revokeObjectURL: () => {},
  },
  Audio: FakeAudio,
};
globalThis.Audio = FakeAudio;
globalThis.URL = window.URL;
globalThis.fetch = async (url) => {
  fetched.push(String(url));
  return { ok: true, status: 202, text: async () => '' };
};

await import('../client.js');
if (!definition) throw new Error('module never registered');
console.log('module id:', definition.id);

// Minimal React stub with just enough hook behaviour to render one tree.
// Effects run immediately so the engine's SSE subscription is observable.
const cleanups = [];
const React = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
  useEffect: (fn) => { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup); },
  useCallback: (fn) => fn,
  useRef: (init) => ({ current: init }),
  useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
};
const plugin = definition.factory((name) => {
  if (name === 'react') return React;
  throw new Error(`unexpected require: ${name}`);
});
console.log('inject:', plugin.inject.join(', '));

const registered = [];
const styles = [];
globalThis.document = {
  createElement: () => ({ dataset: {}, textContent: '', remove() {} }),
  head: { appendChild: (tag) => { styles.push(tag); } },
};
plugin.apply({
  effect: (fn) => fn(),
  locale: { register: (ns, dict) => { registered.push(`locale:${ns}:${Object.keys(dict).join('/')}`); } },
  slots: {
    inject: (slot, fn) => fn(),
    register: (options, component) => { registered.push(`slot:${options.name}:${options.id}`); },
  },
});
console.log('registered:', registered.join(' | '));

// Render both entries.
const entries = {};
plugin.apply({
  effect: (fn) => fn(),
  locale: { register: () => {} },
  slots: { inject: (slot, fn) => fn(), register: (options, component) => { entries[options.name] = component; } },
});

const find = (node, predicate) => {
  if (!node || typeof node !== 'object') return undefined;
  if (predicate(node)) return node;
  for (const child of node.children ?? []) {
    const hit = find(child, predicate);
    if (hit) return hit;
  }
  return undefined;
};

const toggle = entries['conversation.composer.dock']({ sessionId: 's1', t: (key) => key });
const toggleButton = find(toggle, (node) => node.type === 'button');
console.log('dock button:', toggleButton?.props['aria-label'], 'press:', toggleButton?.props['aria-pressed'], 'url:', opened.at(-1)?.url);

// Streaming audio only plays while the toggle is on; the toggle mounts with it on.
const stream = opened.at(-1);
stream.onmessage({ data: JSON.stringify({ kind: 'ready', voice: 'v' }) });
stream.onmessage({ data: JSON.stringify({ kind: 'audio', text: 'hi', b64: 'AAAA' }) });
console.log('streaming audio playing:', audioInstances.at(-1)?.url);

// The per-answer action reads the whole reply of one message id.
const chatSnapshot = {
  order: ['t1', 't2', 't3'],
  nodes: {
    get: () => undefined,
    values: () => [
      { kind: 'assistant-step', data: { turn: 1, step: 1, blocks: [{ kind: 'text', text: '第一段回答。' }], finalNode: { messageId: 'm1' } } },
      { kind: 'assistant-step', data: { turn: 1, step: 2, blocks: [{ kind: 'text', text: '第二段回答。' }], finalNode: { messageId: 'm1' } } },
      // A step that streamed and settled twice must not be read twice.
      { kind: 'assistant-step', data: { turn: 2, step: 1, blocks: [{ kind: 'text', text: '旧的部分。' }], finalNode: { messageId: 'm2' } } },
      { kind: 'assistant-step', data: { turn: 2, step: 1, blocks: [{ kind: 'text', text: '定稿的部分。' }], finalNode: { messageId: 'm2' } } },
      // Tool-call-only step: no prose, contributes nothing but does not break order.
      { kind: 'assistant-step', data: { turn: 2, step: 2, blocks: [{ kind: 'reasoning', text: '想想看' }, { kind: 'tool-call' }], finalNode: { messageId: 'm2' } } },
    ],
  },
};
const useChat = (select) => select(chatSnapshot);
let replayBody = null;
globalThis.fetch = async (url, init) => {
  fetched.push(String(url));
  if (init?.body !== undefined) replayBody = JSON.parse(init.body);
  return { ok: true, status: 202, text: async () => '' };
};
const speaker = entries['conversation.chat.assistant-actions']({
  sessionId: 's1', messageId: 'm1', t: (key) => key, useChat,
});
console.log('speak button:', speaker?.props?.['aria-label'], 'state:', speaker?.props?.['data-voice-reader-speak']);
speaker.props.onClick();
await new Promise((resolve) => setTimeout(resolve, 50));
console.log('replay request:', fetched.at(-1), 'text:', JSON.stringify(replayBody?.text), 'token:', replayBody?.token);

// A second message in the same transcript deduplicates repeated steps.
const second = entries['conversation.chat.assistant-actions']({
  sessionId: 's1', messageId: 'm2', t: (key) => key, useChat,
});
second.props.onClick();
await new Promise((resolve) => setTimeout(resolve, 50));
console.log('second reply text:', JSON.stringify(replayBody?.text));
if (replayBody?.text !== '定稿的部分。') throw new Error('repeated step was not deduplicated');

// A message with no speakable text reports instead of calling the Host.
const empty = entries['conversation.chat.assistant-actions']({
  sessionId: 's1', messageId: 'missing', t: (key) => key, useChat,
});
const before = fetched.length;
empty.props.onClick();
await new Promise((resolve) => setTimeout(resolve, 20));
console.log('empty reply requested nothing:', fetched.length === before);

// A tagged replay sentence reaches the queue and plays.
const stream2 = opened.at(-1);
stream2.onmessage({ data: JSON.stringify({ kind: 'audio', rid: replayBody?.token, b64: 'AAAA' }) });
console.log('replay audio playing:', audioInstances.at(-1)?.url);
stream2.onmessage({ data: JSON.stringify({ kind: 'replay-done', rid: replayBody?.token }) });
console.log('styles injected:', styles.length);
cleanups.forEach((cleanup) => cleanup());
