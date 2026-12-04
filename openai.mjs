// OpenAI Chat Completions SSE & JSON response builders for Lingxi streams.
import { heldFrom, parseReply } from "./prompt.mjs"

const enc = new TextEncoder()

export class Streamer {
  constructor({ parseTools = false } = {}) {
    this.parseTools = parseTools
    this.text = ""
    this.shown = 0
    this.reasoning = ""
  }

  pushDelta({ contentDelta = "", reasoningDelta = "" }) {
    const out = {}
    if (reasoningDelta) {
      this.reasoning += reasoningDelta
      out.reasoning = reasoningDelta
    }
    if (contentDelta) {
      this.text += contentDelta
      if (!this.parseTools) {
        this.shown = this.text.length
        out.content = contentDelta
      } else {
        const upto = heldFrom(this.text)
        if (upto > this.shown) {
          out.content = this.text.slice(this.shown, upto)
          this.shown = upto
        }
      }
    }
    return out
  }

  finish(final, newId) {
    const fullText = final?.text ?? this.text
    const p = parseReply(fullText, { parseTools: this.parseTools, newId })
    const shownText = this.text.slice(0, this.shown)
    let remaining = p.raw.startsWith(shownText) ? p.raw.slice(shownText.length) : ""
    if (p.calls.length) {
      const stripped = remaining.replace(/```[a-z]*\s*```/gi, "")
      remaining = stripped.trim() ? stripped.trimEnd() : ""
    }
    return { content: remaining, calls: p.calls }
  }
}

export function estimateUsage(promptTokens, text = "", reasoning = "") {
  const completion = Math.max(1, Math.ceil((text.length + reasoning.length) / 3))
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completion,
    total_tokens: promptTokens + completion,
  }
}

const sseChunk = (id, model, delta, finish = null, extra = {}) =>
  enc.encode(
    "data: " +
      JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, delta, finish_reason: finish }],
        ...extra,
      }) +
      "\n\n",
  )

// Streams ask(onEvent, signal) as OpenAI text/event-stream.
// Waits until the WebSocket handshake succeeds (or first event arrives) before
// returning HTTP 200, so authentication / quota failures return non-2xx HTTP
// responses that Magpie's router can fail over cleanly.
export async function streamSSE({
  id,
  model,
  parseTools = false,
  promptTokens = 0,
  signal,
  newId,
  ask,
}) {
  const st = new Streamer({ parseTools })
  const abort = new AbortController()
  const combined = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal
  const buf = []
  let ctl = null
  let ended = false
  let failure = null
  let opened = false
  let unlock
  const readyPromise = new Promise((r) => (unlock = r))

  const push = (bytes) => (ctl ? ctl.enqueue(bytes) : buf.push(bytes))
  const emitDeltas = (d) => {
    if (d.reasoning) push(sseChunk(id, model, { reasoning_content: d.reasoning }))
    if (d.content) push(sseChunk(id, model, { content: d.content }))
  }

  push(sseChunk(id, model, { role: "assistant", content: "" }))

  ;(async () => {
    try {
      const final = await ask(
        (ev) => {
          if (ev.type === "open") {
            opened = true
            unlock()
            return
          }
          opened = true
          unlock()
          emitDeltas(st.pushDelta(ev))
        },
        combined,
      )
      opened = true
      unlock()
      // If Lingxi sent full_content only at component.end without deltas
      if (final?.text && !st.text) {
        emitDeltas(st.pushDelta({ contentDelta: final.text }))
      }
      const { content, calls } = st.finish(final, newId)
      if (content) push(sseChunk(id, model, { content }))
      if (calls.length) {
        push(
          sseChunk(id, model, {
            tool_calls: calls.map((x, index) => ({
              index,
              id: x.id,
              type: "function",
              function: x.function,
            })),
          }),
        )
      }
      push(sseChunk(id, model, {}, calls.length ? "tool_calls" : "stop"))
      push(
        sseChunk(id, model, {}, null, {
          choices: [],
          usage: estimateUsage(promptTokens, final?.text ?? st.text, final?.reasoning ?? st.reasoning),
        }),
      )
      push(enc.encode("data: [DONE]\n\n"))
    } catch (err) {
      failure = err
      if (opened && !combined.aborted) {
        push(
          enc.encode(
            "data: " +
              JSON.stringify({
                error: { message: String(err?.message ?? err), type: err?.code ?? "lingxi_error" },
              }) +
              "\n\n",
          ),
        )
      }
    } finally {
      ended = true
      unlock()
      if (ctl) {
        try { ctl.close() } catch {}
      }
    }
  })()

  await readyPromise
  if (failure && !opened) throw failure

  const stream = new ReadableStream({
    start(c) {
      ctl = c
      for (const b of buf.splice(0)) c.enqueue(b)
      if (ended) c.close()
    },
    cancel() {
      abort.abort()
    },
  })

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
    },
  })
}

export function buildCompletion({ id, model, final, parseTools = false, promptTokens = 0, newId }) {
  const { text, calls } = parseReply(final?.text ?? "", { parseTools, newId })
  const message = {
    role: "assistant",
    content: text || (calls.length ? null : ""),
  }
  if (final?.reasoning) message.reasoning_content = final.reasoning
  if (calls.length) message.tool_calls = calls
  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: calls.length ? "tool_calls" : "stop",
      },
    ],
    usage: estimateUsage(promptTokens, final?.text ?? "", final?.reasoning ?? ""),
  }
}
