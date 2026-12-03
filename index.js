/**
 * Voice reader — Host half.
 *
 * Two jobs, one route prefix:
 *
 * 1. Streaming auto-read. Taps the live assistant text stream of every agent,
 *    cuts it into sentences, synthesizes each one with Doubao / Volcengine TTS,
 *    and pushes the audio to browser clients over one same-origin SSE route.
 * 2. On-demand replay. `POST /voice-reader/replay` takes the complete text of
 *    one finished reply and reads it from its first sentence, streaming the
 *    audio over the same SSE route tagged with the caller's token.
 *
 * The TTS key never leaves the Host.
 */

import { readFileSync, appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';

const DEBUG_PATH = `${tmpdir()}/dsh-voice-reader.log`;
let debugEnabled = false;

/** Append one diagnostic line to the temporary log (never throws). */
function debug(message) {
  if (!debugEnabled) return;
  try { appendFileSync(DEBUG_PATH, `${new Date().toISOString()} ${message}\n`); } catch { /* ignore */ }
}

const ENDPOINT = 'https://openspeech.bytedance.com/api/v3/tts/unidirectional';
const ROUTE_PATH = '/voice-reader';
const STREAM_PATH = '/voice-reader/stream';
const REPLAY_PATH = '/voice-reader/replay';
const STOP_PATH = '/voice-reader/replay/stop';
const TERMINATORS = '。！？!?；;\n';
const TRAILING = '”’」』）)"\'》';
const MAX_REPLAY_CHARS = 200000;
const MAX_REPLAY_SENTENCES = 400;

/** Read KEY=VALUE pairs from an env-style file. */
function readEnvFile(path) {
  if (typeof path !== 'string' || path === '') return {};
  try {
    const out = {};
    for (const raw of readFileSync(path, 'utf8').split(/\r?\n/)) {
      const line = raw.trim();
      if (line === '' || line.startsWith('#')) continue;
      const at = line.indexOf('=');
      if (at < 0) continue;
      const key = line.slice(0, at).trim();
      let value = line.slice(at + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

/** Resolve config, environment, and env-file values into one settings object. */
function loadSettings(config) {
  const env = readEnvFile(config?.envFile);
  const apiKey = String(config?.apiKey || process.env.VOLC_API_KEY || env.VOLC_API_KEY || '').trim();
  const voice = String(config?.voice || env.VOLC_TTS_VOICE || 'zh_female_vv_uranus_bigtts').trim();
  return {
    enabled: config?.enabled !== false,
    apiKey,
    voice,
    resource: /^S_/i.test(voice) ? 'seed-icl-2.0' : 'seed-tts-2.0',
    speed: Number(config?.speed ?? 0) || 0,
    minChars: Math.max(1, Number(config?.minChars ?? 4) || 4),
    maxChars: Math.max(20, Number(config?.maxChars ?? 220) || 220),
    maxPending: Math.max(1, Number(config?.maxPending ?? 6) || 6),
    timeoutMs: Math.max(1000, Number(config?.timeoutMs ?? 45000) || 45000),
  };
}

/**
 * Find where the speakable part of the buffer ends.
 * @returns cut index, or -1 when more text is needed.
 */
function findCut(buffer, settings, final) {
  if (buffer === '') return -1;
  for (let i = 0; i < buffer.length; i++) {
    if (!TERMINATORS.includes(buffer[i])) continue;
    if (i + 1 < settings.minChars) continue;
    let end = i + 1;
    while (end < buffer.length && TRAILING.includes(buffer[end])) end++;
    return end;
  }
  if (buffer.length >= settings.maxChars) {
    const window = buffer.slice(0, settings.maxChars);
    const at = Math.max(
      window.lastIndexOf('，'), window.lastIndexOf(','),
      window.lastIndexOf('、'), window.lastIndexOf(' '),
    );
    return at > settings.maxChars * 0.4 ? at + 1 : settings.maxChars;
  }
  return final ? buffer.length : -1;
}

/**
 * Drop fenced code blocks as they stream, keeping the fence state across deltas.
 * @param {object} speech - streaming speech state carrying `inFence`.
 * @param {string} delta - incoming text fragment.
 * @returns speakable fragment with code fences removed.
 */
function stripFences(speech, delta) {
  let text = '';
  let at = 0;
  while (at < delta.length) {
    if (delta.startsWith('```', at)) { speech.inFence = !speech.inFence; at += 3; continue; }
    if (!speech.inFence) text += delta[at];
    at += 1;
  }
  return text;
}

/** Strip Markdown noise and drop fragments that should not be read aloud. */
function cleanForSpeech(raw) {
  let text = raw
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/^\s*(?:#{1,6}|>+|[-*+]|\d+[.)])\s*/gm, '')
    .replace(/[*_~]{1,3}/g, '')
    .replace(/\|/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text === '') return '';
  // Skip lines that are mostly code or punctuation.
  const letters = (text.match(/[\p{L}\p{Script=Han}]/gu) ?? []).length;
  if (letters < Math.max(2, text.length * 0.25)) return '';
  return text;
}

/**
 * Cut one complete reply into speakable sentences up front.
 * @param {string} raw - the whole reply text.
 * @param {object} settings - resolved settings.
 * @returns {string[]} sentences ready for synthesis, in order.
 */
function splitSentences(raw, settings) {
  const speech = { inFence: false };
  const body = stripFences(speech, raw);
  const sentences = [];
  let buffer = body;
  for (;;) {
    const cut = findCut(buffer, settings, true);
    if (cut < 0) break;
    const piece = buffer.slice(0, cut);
    buffer = buffer.slice(cut);
    const text = cleanForSpeech(piece);
    if (text !== '') sentences.push(text);
    if (buffer === '' || sentences.length >= MAX_REPLAY_SENTENCES) break;
  }
  return sentences;
}

/** One Volcengine unidirectional TTS call; returns MP3 bytes. */
async function synthesize(text, settings) {
  if (settings.apiKey === '') throw new Error('没有配置 API Key');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), settings.timeoutMs);
  try {
    const body = {
      user: { uid: 'dsh-voice-reader' },
      req_params: {
        text,
        speaker: settings.voice,
        audio_params: { format: 'mp3', sample_rate: 24000 },
      },
    };
    if (settings.speed !== 0) body.req_params.audio_params.speech_rate = settings.speed;
    const response = await fetch(ENDPOINT, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        'x-api-key': settings.apiKey,
        'x-api-resource-id': settings.resource,
        'x-api-request-id': randomUUID(),
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`HTTP ${response.status} ${detail.slice(0, 160)}`);
    }
    const chunks = [];
    let failure = '';
    const take = (line) => {
      const trimmed = line.trim();
      if (trimmed === '') return;
      const payload = trimmed.startsWith('data:') ? trimmed.slice(5).trim() : trimmed;
      if (payload === '' || payload === '[DONE]') return;
      let parsed;
      try { parsed = JSON.parse(payload); } catch { return; }
      const code = parsed?.header?.code ?? parsed?.code;
      if (code !== undefined && ![0, 3000, 20000000].includes(code)) {
        failure = `${code} ${parsed?.header?.message ?? parsed?.message ?? ''}`;
        return;
      }
      for (const key of ['data', 'payload', 'audio']) {
        const value = parsed?.[key];
        if (typeof value === 'string' && value !== '') {
          const bytes = Buffer.from(value, 'base64');
          if (bytes.length > 0) chunks.push(bytes);
          return;
        }
      }
    };
    const decoder = new TextDecoder('utf-8');
    let tail = '';
    for await (const part of response.body) {
      tail += decoder.decode(part, { stream: true });
      let at;
      while ((at = tail.indexOf('\n')) >= 0) {
        take(tail.slice(0, at));
        tail = tail.slice(at + 1);
      }
      if (failure !== '') break;
    }
    take(tail);
    if (failure !== '') throw new Error(failure);
    if (chunks.length === 0) throw new Error('没有拿到音频数据');
    return Buffer.concat(chunks);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Per-session reader state: sentence buffer, playback chain, SSE viewers, and
 * the one replay job currently reading a finished reply.
 */
class Hub {
  constructor(settings, logger) {
    this.settings = settings;
    this.logger = logger;
    this.sessions = new Map();
    this.agents = new Map();
  }

  state(sessionId) {
    let state = this.sessions.get(sessionId);
    if (state === undefined) {
      state = {
        viewers: new Map(), buffer: '', speech: { inFence: false },
        chain: Promise.resolve(), pending: 0, warned: 0, replay: null,
      };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  onFrame(sessionId, frame) {
    if (this.settings.enabled === false) return;
    const state = this.state(sessionId);
    state.frames = (state.frames ?? 0) + 1;
    if (state.frames === 1 || state.frames % 40 === 0) {
      debug(`frame #${state.frames} session=${sessionId} type=${frame.type} chunk=${frame.chunk?.type ?? ''}`);
    }
    if (frame.type === 'start') {
      state.buffer = '';
      state.speech = { inFence: false };
      return;
    }
    if (frame.type === 'chunk') {
      const chunk = frame.chunk;
      if (chunk?.type !== 'text-delta' || typeof chunk.text !== 'string' || chunk.text === '') return;
      this.consume(state, chunk.text);
      return;
    }
    if (frame.type === 'end') this.consume(state, '', true);
  }

  consume(state, delta, final = false) {
    state.buffer += stripFences(state.speech, delta);
    for (;;) {
      const cut = findCut(state.buffer, this.settings, final);
      if (cut < 0) return;
      const raw = state.buffer.slice(0, cut);
      state.buffer = state.buffer.slice(cut);
      const text = cleanForSpeech(raw);
      if (text !== '') this.enqueue(state, text);
      if (state.buffer === '') return;
    }
  }

  enqueue(state, text) {
    if (state.viewers.size === 0) return;            // nobody is listening: do not spend money
    if (state.replay !== null) return;               // a replay owns the speaker
    if (state.pending >= this.settings.maxPending) return;
    state.pending += 1;
    state.chain = state.chain
      .then(() => this.speak(state, text))
      .catch(() => undefined)
      .finally(() => { state.pending -= 1; });
  }

  async speak(state, text) {
    let audio;
    try {
      audio = await synthesize(text, this.settings);
    } catch (error) {
      const now = Date.now();
      if (now - state.warned > 30000) {
        state.warned = now;
        this.logger?.warn?.(`voice-reader: ${error?.message ?? error}`);
        this.broadcast(state, { kind: 'error', message: String(error?.message ?? error) });
      }
      return;
    }
    if (state.replay !== null) return;               // superseded while synthesizing
    this.broadcast(state, { kind: 'audio', text: text.slice(0, 120), b64: audio.toString('base64') }, 'auto');
    debug(`speak ok chars=${text.length} bytes=${audio.length} viewers=${state.viewers.size}`);
  }

  /**
   * Read one finished reply from its first sentence.
   * @param {object} state - session state.
   * @param {string} text - the whole reply.
   * @param {string} token - caller token echoed on every audio frame.
   * @returns {Promise<{sentences: number, bytes: number}>} summary.
   */
  async replay(state, text, token) {
    const job = { token, aborted: false };
    state.replay = job;
    const sentences = splitSentences(text, this.settings);
    debug(`replay start session token=${token} sentences=${sentences.length}`);
    let bytes = 0;
    try {
      for (const sentence of sentences) {
        if (job.aborted || state.replay !== job) return { sentences: sentences.length, bytes, aborted: true };
        let audio;
        try {
          audio = await synthesize(sentence, this.settings);
        } catch (error) {
          if (job.aborted || state.replay !== job) return { sentences: sentences.length, bytes, aborted: true };
          this.logger?.warn?.(`voice-reader: replay ${error?.message ?? error}`);
          this.broadcast(state, { kind: 'error', message: String(error?.message ?? error) });
          break;
        }
        if (job.aborted || state.replay !== job) return { sentences: sentences.length, bytes, aborted: true };
        bytes += audio.length;
        this.broadcast(state, { kind: 'audio', rid: token, text: sentence.slice(0, 120), b64: audio.toString('base64') });
      }
    } finally {
      if (state.replay === job) state.replay = null;
      if (!job.aborted) this.broadcast(state, { kind: 'replay-done', rid: token });
      debug(`replay end token=${token} bytes=${bytes} aborted=${job.aborted}`);
    }
    return { sentences: sentences.length, bytes, aborted: job.aborted };
  }

  /** Abandon the session's replay when its token matches. */
  stopReplay(state, token) {
    const job = state.replay;
    if (job === null) return false;
    if (token !== '' && job.token !== token) return false;
    job.aborted = true;
    state.replay = null;
    this.broadcast(state, { kind: 'replay-done', rid: job.token });
    return true;
  }

  /**
   * Write one SSE payload to the viewers that opt into it.
   * @param {object} state - session state.
   * @param {object} payload - JSON-serializable frame.
   * @param {'auto'|'all'} [audience] - streaming audio only reaches auto viewers.
   */
  broadcast(state, payload, audience = 'all') {
    const line = `data: ${JSON.stringify(payload)}\n\n`;
    for (const [viewer, mode] of state.viewers) {
      if (audience === 'auto' && mode !== 'auto') continue;
      try { viewer.write(line); } catch { state.viewers.delete(viewer); }
    }
  }

  attach(agent) {
    if (this.agents.has(agent)) return;
    const sessionId = agent.session?.id;
    debug(`attach attempt session=${String(sessionId)} hasCtx=${typeof agent.ctx?.on}`);
    if (typeof sessionId !== 'string') return;
    try {
      const off = agent.ctx.on('agent/assistant-stream', ({ frame }) => this.onFrame(sessionId, frame));
      this.agents.set(agent, typeof off === 'function' ? off : undefined);
      debug(`attached session=${sessionId} count=${this.agents.size}`);
    } catch (error) {
      debug(`attach failed: ${error?.message ?? error}`);
      this.logger?.warn?.(`voice-reader: could not attach to agent: ${error?.message ?? error}`);
    }
  }

  detachAll() {
    for (const off of this.agents.values()) {
      try { off?.(); } catch { /* already gone */ }
    }
    this.agents.clear();
    for (const state of this.sessions.values()) {
      if (state.replay !== null) { state.replay.aborted = true; state.replay = null; }
      for (const viewer of state.viewers.keys()) {
        try { viewer.end(); } catch { /* closed */ }
      }
      state.viewers.clear();
    }
  }
}

/** Read a bounded JSON request body. */
function readJsonBody(req, limit = 1 << 20) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    req.on('data', (part) => {
      size += part.length;
      if (size > limit) { reject(new Error('request body too large')); return; }
      parts.push(part);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8'))); } catch (error) { reject(error); }
    });
    req.on('error', reject);
  });
}

export const name = 'dsh-voice-reader';

export const inject = ['webServer'];

/**
 * Activate the voice reader: attach to every agent, serve the SSE route, and
 * accept whole-reply replay requests.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin lifetime.
 * @param {object} config - bundle patch config.
 */
export function apply(ctx, config) {
  const settings = loadSettings(config ?? {});
  debugEnabled = config?.debug === true || process.env.DSH_VOICE_READER_DEBUG === '1';
  const hub = new Hub(settings, ctx.logger);
  debug(`apply voice=${settings.voice} key=${settings.apiKey === '' ? 'missing' : 'ok'} enabled=${settings.enabled}`);

  ctx.effect(() => {
    const offCreated = ctx.on('agent/created', ({ agent }) => { hub.attach(agent); });
    let existing = [];
    try { existing = ctx.get('agents')?.list?.() ?? []; } catch (error) { debug(`agents.list failed: ${error?.message ?? error}`); existing = []; }
    debug(`existing agents=${existing.length}`);
    for (const agent of existing) hub.attach(agent);
    return () => {
      offCreated?.();
      hub.detachAll();
    };
  }, 'voice-reader: assistant stream taps');

  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'prefix',
      path: ROUTE_PATH,
      handler: (req, res) => {
        let url;
        try { url = new URL(req.url ?? '/', 'http://127.0.0.1'); } catch { res.statusCode = 400; res.end(); return; }
        if (!settings.enabled) { res.statusCode = 503; res.end('voice-reader: disabled'); return; }
        const sessionId = url.searchParams.get('session') ?? '';

        if (url.pathname === STOP_PATH) {
          if (req.method !== 'POST') { res.statusCode = 405; res.setHeader('allow', 'POST'); res.end(); return; }
          if (sessionId === '') { res.statusCode = 400; res.end('voice-reader: session required'); return; }
          const stopped = hub.stopReplay(hub.state(sessionId), url.searchParams.get('token') ?? '');
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, stopped }));
          return;
        }

        if (url.pathname === REPLAY_PATH) {
          if (req.method !== 'POST') { res.statusCode = 405; res.setHeader('allow', 'POST'); res.end(); return; }
          if (sessionId === '') { res.statusCode = 400; res.end('voice-reader: session required'); return; }
          readJsonBody(req).then((body) => {
            const text = typeof body?.text === 'string' ? body.text : '';
            const token = typeof body?.token === 'string' ? body.token.slice(0, 64) : '';
            if (text.trim() === '') { res.statusCode = 400; res.end('voice-reader: text required'); return; }
            if (text.length > MAX_REPLAY_CHARS) { res.statusCode = 413; res.end('voice-reader: text too long'); return; }
            if (token === '') { res.statusCode = 400; res.end('voice-reader: token required'); return; }
            const state = hub.state(sessionId);
            if (state.viewers.size === 0) { res.statusCode = 409; res.end('voice-reader: no listener on this session'); return; }
            hub.stopReplay(state, '');
            const sentences = splitSentences(text, settings);
            if (sentences.length === 0) {
              res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: true, sentences: 0 }));
              return;
            }
            res.writeHead(202, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, sentences: sentences.length }));
            void hub.replay(state, text, token).catch((error) => {
              debug(`replay failed token=${token}: ${error?.message ?? error}`);
            });
          }).catch((error) => {
            res.statusCode = 400;
            res.end(`voice-reader: ${error?.message ?? 'bad request'}`);
          });
          return;
        }

        if (url.pathname !== STREAM_PATH) { res.statusCode = 404; res.end('voice-reader: not found'); return; }
        if (req.method !== 'GET') { res.statusCode = 405; res.setHeader('allow', 'GET'); res.end(); return; }
        if (sessionId === '') { res.statusCode = 400; res.end('voice-reader: session required'); return; }
        const mode = url.searchParams.get('mode') === 'replay' ? 'replay' : 'auto';
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        res.write(`data: ${JSON.stringify({ kind: 'ready', voice: settings.voice, mode })}\n\n`);
        const state = hub.state(sessionId);
        state.viewers.set(res, mode);
        debug(`sse connect session=${sessionId} mode=${mode} viewers=${state.viewers.size}`);
        const heartbeat = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* closing */ } }, 15000);
        heartbeat.unref?.();
        let closed = false;
        const close = () => {
          if (closed) return;
          closed = true;
          clearInterval(heartbeat);
          state.viewers.delete(res);
        };
        req.on('close', close);
        req.on('aborted', close);
        res.on('close', close);
        res.on('error', close);
      },
    });
    return () => { dispose?.(); };
  }, 'voice-reader: sse route');

  if (settings.apiKey === '') ctx.logger?.warn?.('voice-reader: no Volcengine API key (set config.apiKey, VOLC_API_KEY, or config.envFile)');
}
