/**
 * Voice reader — Client half.
 *
 * Two entry points share one playback engine:
 *
 * - `conversation.composer.dock`: the auto-read toggle. While it is on, the
 *   Host's same-origin SSE stream plays every sentence as the reply streams.
 * - `conversation.chat.assistant-actions`: a speaker button under each answer
 *   that reads that reply from the beginning, whether or not auto-read is on.
 *
 * All synthesis happens on the Host; this module only decodes and plays audio.
 */

window.__ModuleLoader__.load({
  id: 'dsh-voice-reader',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'voice-reader'
    const STORAGE_KEY = 'dsh.voiceReader.enabled'

    const zh = {
      read: '朗读回复',
      stop: '停止朗读',
      playing: '正在朗读',
      error: '朗读出错',
      off: '朗读已关闭',
      reply: '从头朗读这条回复',
      replyStop: '停止朗读这条回复',
      replyBusy: '正在准备朗读',
      replyEmpty: '这条回复没有可朗读的文字',
    }
    const en = {
      read: 'Read replies aloud',
      stop: 'Stop reading',
      playing: 'Reading aloud',
      error: 'Read-aloud failed',
      off: 'Read-aloud is off',
      reply: 'Read this reply from the start',
      replyStop: 'Stop reading this reply',
      replyBusy: 'Preparing audio',
      replyEmpty: 'This reply has no speakable text',
    }

    function remembered() {
      try { return window.localStorage.getItem(STORAGE_KEY) !== '0' } catch { return true }
    }
    function remember(value) {
      try { window.localStorage.setItem(STORAGE_KEY, value ? '1' : '0') } catch { /* private mode */ }
    }
    function decodeAudio(b64) {
      const binary = window.atob(b64)
      const bytes = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
      return new Blob([bytes], { type: 'audio/mpeg' })
    }

    /**
     * One page-wide speaker: a single audio queue, one EventSource per session,
     * and a small observable snapshot both entries render from.
     * @returns the engine facade.
     */
    function createEngine() {
      const listeners = new Set()
      const queue = []
      const holders = new Map()
      let holderSeq = 0
      let snapshot = { status: 'idle', rid: '', messageId: '', error: '', auto: false }
      let playing = false
      let audio = null
      let source = null
      let sourceSession = ''
      let sourceAuto = false
      let ready = false
      let readyWaiters = []
      // The Host finished sending every sentence of the current replay.
      let replayDone = false

      function publish(patch) {
        snapshot = { ...snapshot, ...patch }
        for (const listener of [...listeners]) {
          try { listener() } catch { /* subscriber gone */ }
        }
      }
      function subscribe(listener) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      }
      function getSnapshot() { return snapshot }

      function settleReady() {
        ready = true
        const waiters = readyWaiters
        readyWaiters = []
        for (const wake of waiters) { try { wake() } catch { /* gone */ } }
      }

      function closeSource() {
        const current = source
        source = null
        sourceSession = ''
        sourceAuto = false
        ready = false
        if (current) { try { current.close() } catch { /* closed */ } }
      }

      function handleFrame(data) {
        if (data?.kind === 'audio' && typeof data.b64 === 'string') {
          const rid = typeof data.rid === 'string' ? data.rid : ''
          if (rid !== '') {
            if (rid !== snapshot.rid) return
          } else if (!snapshot.auto || snapshot.rid !== '') {
            return
          }
          let url
          try { url = URL.createObjectURL(decodeAudio(data.b64)) } catch { return }
          queue.push({ url, rid })
          while (queue.length > 24) {
            const dropped = queue.shift()
            try { URL.revokeObjectURL(dropped.url) } catch { /* revoked */ }
          }
          playNext()
          return
        }
        if (data?.kind === 'replay-done') {
          const rid = typeof data.rid === 'string' ? data.rid : ''
          if (rid === '' || rid !== snapshot.rid) return
          // Sentences already queued keep playing; only then is the reply done.
          replayDone = true
          if (!playing && queue.length === 0) finish()
          return
        }
        if (data?.kind === 'error') {
          publish({ error: String(data.message ?? '') })
          return
        }
        if (data?.kind === 'ready') {
          if (snapshot.status === 'error') publish({ status: 'idle' })
          return
        }
      }

      function openSource(sessionId, auto) {
        if (typeof window.EventSource !== 'function') return
        let created
        try {
          created = new window.EventSource(
            `/voice-reader/stream?session=${encodeURIComponent(sessionId)}${auto ? '' : '&mode=replay'}`,
          )
        } catch {
          publish({ status: 'error' })
          return
        }
        source = created
        sourceSession = sessionId
        sourceAuto = auto
        ready = false
        created.onmessage = (event) => {
          if (source !== created) return
          if (!ready) settleReady()
          let data
          try { data = JSON.parse(event.data) } catch { return }
          handleFrame(data)
        }
        created.onerror = () => {
          if (source === created && snapshot.status !== 'idle') publish({ status: 'error' })
        }
      }

      function syncLink() {
        let sessionId = ''
        let bestPriority = -1
        for (const holder of holders.values()) {
          if (holder.priority > bestPriority) { bestPriority = holder.priority; sessionId = holder.sessionId }
        }
        if (sessionId === '') { closeSource(); return }
        let auto = false
        for (const holder of holders.values()) {
          if (holder.sessionId === sessionId && holder.auto) auto = true
        }
        // One connection carries both streams: replay frames are tagged, and
        // streaming frames only play while the toggle is on.
        if (source !== null && sourceSession === sessionId && sourceAuto === auto) return
        closeSource()
        openSource(sessionId, auto)
      }

      /**
       * Keep one SSE subscription alive for as long as the caller holds it.
       * @param sessionId - Session the audio belongs to.
       * @param auto - whether this holder wants streaming audio (priority 0).
       * @param priority - 1 for a replay owner, which outranks the toggle.
       */
      function hold(sessionId, auto, priority = 0) {
        const token = ++holderSeq
        holders.set(token, { sessionId, auto, priority })
        syncLink()
        return () => {
          holders.delete(token)
          syncLink()
        }
      }

      function waitReady(timeoutMs) {
        if (source !== null && ready) return Promise.resolve(true)
        return new Promise((resolve) => {
          const timer = setTimeout(() => resolve(false), timeoutMs)
          readyWaiters.push(() => { clearTimeout(timer); resolve(true) })
        })
      }

      function revokeAll() {
        while (queue.length > 0) {
          const item = queue.shift()
          try { URL.revokeObjectURL(item.url) } catch { /* revoked */ }
        }
      }

      function playNext() {
        if (playing) return
        const item = queue.shift()
        if (item === undefined) {
          if (snapshot.rid !== '') {
            // More sentences may still arrive; only a finished replay ends here.
            if (replayDone) finish()
            else if (snapshot.status !== 'pending') publish({ status: 'pending' })
            return
          }
          if (snapshot.status !== 'idle') finish()
          return
        }
        // Frames from a replay that is no longer the current one are dropped.
        if (item.rid !== '' && item.rid !== snapshot.rid) {
          try { URL.revokeObjectURL(item.url) } catch { /* revoked */ }
          playNext()
          return
        }
        playing = true
        publish({ status: 'playing' })
        const element = new Audio(item.url)
        audio = element
        const done = () => {
          if (audio === element) audio = null
          playing = false
          try { URL.revokeObjectURL(item.url) } catch { /* revoked */ }
          playNext()
        }
        element.onended = done
        element.onerror = done
        element.play().catch((failure) => {
          publish({ error: String(failure?.message ?? failure) })
          done()
        })
      }

      let release = null
      function releaseReplay() {
        const current = release
        release = null
        if (current) { try { current() } catch { /* gone */ } }
      }

      function finish() {
        replayDone = false
        releaseReplay()
        if (snapshot.status !== 'idle' || snapshot.rid !== '') publish({ status: 'idle', rid: '', messageId: '' })
      }

      function halt() {
        if (audio) {
          const current = audio
          audio = null
          try { current.pause() } catch { /* detached */ }
        }
        playing = false
        revokeAll()
      }

      /** Start (or restart) reading one whole reply from its first sentence. */
      async function replay(sessionId, messageId, text) {
        if (typeof sessionId !== 'string' || sessionId === '') return
        const body = typeof text === 'string' ? text : ''
        if (body.trim() === '') {
          publish({ error: 'empty' })
          return
        }
        const previous = snapshot.rid
        if (previous !== '') await requestStop(sessionId, previous)
        halt()
        releaseReplay()
        replayDone = false
        release = hold(sessionId, false, 1)
        const token = `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
        publish({ status: 'pending', rid: token, messageId, error: '' })
        try {
          await waitReady(1500)
          const response = await fetch(`/voice-reader/replay?session=${encodeURIComponent(sessionId)}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text: body, token }),
          })
          if (!response.ok) {
            const detail = await response.text().catch(() => '')
            throw new Error(detail === '' ? `HTTP ${response.status}` : `HTTP ${response.status} ${detail.slice(0, 120)}`)
          }
          if (snapshot.rid !== token) return
          publish({ status: queue.length > 0 ? 'playing' : 'pending' })
        } catch (failure) {
          publish({ status: 'idle', rid: '', messageId: '', error: String(failure?.message ?? failure) })
          halt()
          releaseReplay()
        }
      }

      async function requestStop(sessionId, rid) {
        try {
          await fetch(
            `/voice-reader/replay/stop?session=${encodeURIComponent(sessionId)}&token=${encodeURIComponent(rid ?? '')}`,
            { method: 'POST' },
          )
        } catch { /* best effort */ }
      }

      /** Stop whatever is playing: the replay, or the streaming queue. */
      function stop(sessionId) {
        const rid = snapshot.rid
        halt()
        replayDone = false
        publish({ rid: '', messageId: '', status: 'idle' })
        releaseReplay()
        if (rid !== '') void requestStop(sessionId, rid)
      }

      /**
       * Stop streaming playback only. A replay the human started with the reply
       * button keeps going, because that button is independent of the toggle.
       */
      function stopStreaming() {
        if (snapshot.rid !== '') { revokeStreaming(); return }
        halt()
        if (snapshot.status !== 'idle') publish({ status: 'idle' })
      }

      /** Reflect the composer toggle so streaming frames play only when it is on. */
      function setAuto(value) {
        if (snapshot.auto === value) return
        publish({ auto: value })
        if (!value) {
          if (snapshot.rid === '') halt()
          // Drop already queued streaming audio; a replay in flight keeps going.
          else revokeStreaming()
        }
        syncLink()
      }

      function revokeStreaming() {
        for (let index = queue.length - 1; index >= 0; index -= 1) {
          if (queue[index].rid !== '') continue
          const [item] = queue.splice(index, 1)
          try { URL.revokeObjectURL(item.url) } catch { /* revoked */ }
        }
      }

      return {
        subscribe, getSnapshot, hold, replay, stop, stopStreaming, setAuto, closeSource,
      }
    }

    const engine = createEngine()

    /** Subscribe one component to the engine snapshot, with a React 17 fallback. */
    function useEngine() {
      if (typeof React.useSyncExternalStore === 'function') {
        return React.useSyncExternalStore(engine.subscribe, engine.getSnapshot, engine.getSnapshot)
      }
      const [, bump] = React.useState(0)
      React.useEffect(() => engine.subscribe(() => bump((value) => value + 1)), [])
      return engine.getSnapshot()
    }

    function SpeakIcon({ muted }) {
      return h('svg', { viewBox: '0 0 24 24', width: 16, height: 16, 'aria-hidden': true, focusable: 'false' },
        h('path', {
          d: 'M4 9.5h3.2L12 5.6v12.8L7.2 14.5H4z',
          fill: 'currentColor', stroke: 'none',
        }),
        muted
          ? h('path', { d: 'M16 9.6l4.6 5.2m0-5.2L16 14.8', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round' })
          : h('path', {
            d: 'M15.6 8.9a4.4 4.4 0 0 1 0 6.2M18.4 6.6a8 8 0 0 1 0 10.8',
            fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round',
          }))
    }

    /** Read one settled reply from its first sentence. */
    function Reader(props) {
      const sessionId = props.sessionId
      const t = typeof props.t === 'function' ? props.t : (key) => (zh[key] ?? key)
      const [on, setOn] = React.useState(remembered)
      const state = useEngine()
      const release = React.useRef(null)

      React.useEffect(() => {
        engine.setAuto(on)
        if (!on || typeof sessionId !== 'string' || sessionId === '') return undefined
        const letGo = engine.hold(sessionId, true)
        release.current = letGo
        return () => {
          release.current = null
          letGo()
        }
      }, [on, sessionId])

      React.useEffect(() => () => {
        if (release.current !== null) { release.current(); release.current = null }
      }, [])

      if (typeof sessionId !== 'string' || sessionId === '') return null

      const toggle = () => {
        const next = !on
        setOn(next)
        remember(next)
        if (!next) engine.stopStreaming()
      }

      const busy = state.status === 'playing' && state.rid === ''
      const label = on ? (busy ? t('playing') : t('stop')) : t('read')
      const message = state.error === 'empty' ? '' : state.error
      return h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
        h('button', {
          type: 'button',
          onClick: toggle,
          'aria-pressed': on,
          title: message === '' ? label : `${label} · ${message}`,
          'aria-label': label,
          'data-voice-reader': on ? 'on' : 'off',
          className: 'vr-dock',
          style: {
            display: 'inline-flex', alignItems: 'center', gap: 5,
            height: 28, padding: '0 9px', borderRadius: 14,
            border: '1px solid color-mix(in srgb, currentColor 22%, transparent)',
            background: on ? 'color-mix(in srgb, currentColor 10%, transparent)' : 'transparent',
            color: 'inherit', cursor: 'pointer', fontSize: 12, lineHeight: 1,
            opacity: on ? 1 : 0.72,
          },
        },
        h(SpeakIcon, { muted: !on }),
        h('span', { 'aria-hidden': true }, busy ? t('playing') : '')),
        busy ? h('span', { 'aria-hidden': true, className: 'vr-pulse' }) : null)
    }

    const replyIndexes = new WeakMap()

    /**
     * Index every settled assistant message of one Chat snapshot to the prose of
     * its turn, in transcript order. One pass per snapshot, then the same
     * snapshot answers in O(1) for every action row.
     * @param snapshot - the Chat snapshot.
     * @returns messageId -> reply text.
     */
    function replyIndex(snapshot) {
      const cached = replyIndexes.get(snapshot)
      if (cached !== undefined) return cached
      const index = new Map()
      const nodes = []
      const order = Array.isArray(snapshot?.order) ? snapshot.order : []
      for (const key of order) {
        const node = snapshot.nodes?.get?.(key)
        if (node !== undefined && node !== null) nodes.push(node)
      }
      if (nodes.length === 0) {
        for (const node of snapshot?.nodes?.values?.() ?? []) nodes.push(node)
      }
      const textOf = (node) => {
        const parts = []
        for (const block of node?.data?.blocks ?? []) {
          if (block?.kind === 'text' && typeof block.text === 'string' && block.text.trim() !== '') parts.push(block.text)
        }
        return parts.join('\n')
      }
      // One reply may appear as a streaming partial and then a settled node for
      // the same step: keep only the last node of each step so nothing repeats.
      const messageTurns = new Map()
      const stepNodes = new Map()
      for (const node of nodes) {
        if (node?.kind !== 'assistant-step') continue
        const turn = node.data?.turn
        const step = node.data?.step
        if (typeof turn !== 'number' || typeof step !== 'number') continue
        const id = node.data?.finalNode?.messageId ?? node.data?.messageId
        if (typeof id === 'string' && !messageTurns.has(id)) messageTurns.set(id, turn)
        const perTurn = stepNodes.get(turn) ?? new Map()
        perTurn.set(step, node)
        stepNodes.set(turn, perTurn)
      }
      const texts = new Map()
      for (const [id, turn] of messageTurns) {
        const perTurn = stepNodes.get(turn)
        if (perTurn === undefined) { texts.set(id, ''); continue }
        const parts = []
        for (const step of [...perTurn.keys()].sort((left, right) => left - right)) {
          const text = textOf(perTurn.get(step))
          if (text !== '') parts.push(text)
        }
        texts.set(id, parts.join('\n'))
      }
      replyIndexes.set(snapshot, texts)
      return texts
    }

    /** Collect the visible prose of one reply, in transcript order. */
    function replyText(snapshot, messageId) {
      return replyIndex(snapshot).get(messageId) ?? ''
    }

    /** The per-answer speaker button in the assistant action row. */
    function SpeakReply(props) {
      const sessionId = props.sessionId
      const messageId = props.messageId
      const t = typeof props.t === 'function' ? props.t : (key) => (zh[key] ?? key)
      // Always the same call order: the fallback is a plain stable reader, not a Hook.
      const useChat = typeof props.useChat === 'function' ? props.useChat : (select) => select(undefined)
      const text = useChat((snapshot) => replyText(snapshot, messageId))
      const state = useEngine()
      if (typeof sessionId !== 'string' || sessionId === '' || typeof messageId !== 'string') return null

      const mine = state.rid !== '' && state.messageId === messageId
      const busy = mine && (state.status === 'playing' || state.status === 'pending')
      const empty = text.trim() === ''
      const label = mine ? (busy ? t('replyBusy') : t('replyStop')) : (empty ? t('replyEmpty') : t('reply'))
      const hint = state.error === '' || state.error === 'empty' ? '' : ` · ${state.error}`
      return h('button', {
        type: 'button',
        className: 'vr-speak',
        onClick: () => {
          if (mine) engine.stop(sessionId)
          else if (!empty) void engine.replay(sessionId, messageId, text)
        },
        title: `${label}${hint}`,
        'aria-label': label,
        'aria-pressed': mine,
        'aria-disabled': empty && !mine ? true : undefined,
        'data-voice-reader-speak': mine ? 'on' : 'off',
        'data-busy': busy ? 'on' : undefined,
      }, h(SpeakIcon, { muted: empty && !mine }))
    }

    const STYLES = `
.vr-dock{font:inherit}
.vr-pulse{width:6px;height:6px;border-radius:3px;background:currentColor;opacity:.7;animation:vr-pulse 1.1s ease-in-out infinite}
.vr-speak{display:inline-flex;align-items:center;justify-content:center;width:calc(28px + var(--dsh-content-font-delta,0px));height:calc(28px + var(--dsh-content-font-delta,0px));padding:6px;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-tertiary,currentColor);cursor:pointer}
.vr-speak svg{width:calc(17px + var(--dsh-content-font-delta,0px));height:calc(17px + var(--dsh-content-font-delta,0px))}
.vr-speak:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));color:var(--dsw-alias-label-secondary,currentColor)}
.vr-speak[data-voice-reader-speak='on']{color:var(--dsw-alias-label-primary,currentColor)}
.vr-speak[data-busy='on'] svg{animation:vr-breathe 1.3s ease-in-out infinite}
.vr-speak[aria-disabled='true']{opacity:.4;cursor:default}
.vr-speak[aria-disabled='true']:hover{background:transparent;color:var(--dsw-alias-label-tertiary,currentColor)}
@keyframes vr-pulse{0%,100%{opacity:.25}50%{opacity:.9}}
@keyframes vr-breathe{0%,100%{opacity:.45}50%{opacity:1}}
`

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'voice-reader: dictionaries')
        ctx.effect(() => {
          if (typeof document === 'undefined') return undefined
          const tag = document.createElement('style')
          tag.dataset.plugin = 'dsh-voice-reader'
          tag.textContent = STYLES
          document.head.appendChild(tag)
          return () => { tag.remove() }
        }, 'voice-reader: styles')
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'voice-reader',
          order: 30,
          locale: NS,
        }, Reader))
        ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register({
          name: 'conversation.chat.assistant-actions',
          id: 'voice-reader',
          order: 12,
          locale: NS,
        }, SpeakReply))
      },
    }
  },
})
