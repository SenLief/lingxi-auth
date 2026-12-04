// Minimal RFC 6455 WebSocket client over node:https / node:http Upgrade.
// Used across both Bun and Node.js so custom handshake headers (Cookie,
// Origin, User-Agent) are always sent verbatim and non-101 HTTP responses
// (e.g. 401/403 when wps_sid expires) surface with their real HTTP status.
import { randomBytes, createHash } from "node:crypto"
import http from "node:http"
import https from "node:https"
import zlib from "node:zlib"

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

function encodeFrame(opcode, payloadBuf) {
  const mask = randomBytes(4)
  const len = payloadBuf.length
  let header
  if (len < 126) {
    header = Buffer.alloc(6)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 0x80 | len
    mask.copy(header, 2)
  } else if (len < 65536) {
    header = Buffer.alloc(8)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 0x80 | 126
    header.writeUInt16BE(len, 2)
    mask.copy(header, 4)
  } else {
    header = Buffer.alloc(14)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(len), 2)
    mask.copy(header, 10)
  }
  const masked = Buffer.allocUnsafe(len)
  for (let i = 0; i < len; i++) masked[i] = payloadBuf[i] ^ mask[i & 3]
  return Buffer.concat([header, masked])
}

export class UpgradeError extends Error {
  constructor(status, body, headers = {}) {
    super(`WebSocket upgrade failed with HTTP ${status}`)
    this.name = "UpgradeError"
    this.status = status
    this.body = body
    this.headers = headers
  }
}

export function connectWebSocket(
  urlStr,
  { headers = {}, signal, connectTimeoutMs = 15000, createConnection } = {},
) {
  const url = new URL(urlStr)
  const isSecure = url.protocol === "wss:" || url.protocol === "https:"
  const mod = isSecure ? https : http
  const key = randomBytes(16).toString("base64")
  const expectedAccept = createHash("sha1").update(key + GUID).digest("base64")

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      return reject(signal.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" }))
    }

    let settled = false
    const fail = (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      reject(err)
    }

    const req = mod.request({
      protocol: isSecure ? "https:" : "http:",
      hostname: url.hostname,
      port: url.port || (isSecure ? 443 : 80),
      path: url.pathname + url.search,
      method: "GET",
      ...(createConnection ? { createConnection } : {}),
      headers: {
        Host: url.host,
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Cache-Control": "no-cache",
        Pragma: "no-cache",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": key,
        ...headers,
      },
    })

    const onAbort = () => {
      try { req.destroy() } catch {}
      fail(signal?.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" }))
    }
    signal?.addEventListener("abort", onAbort, { once: true })

    const timer = setTimeout(() => {
      try { req.destroy() } catch {}
      fail(Object.assign(new Error(`WebSocket connect timed out after ${connectTimeoutMs}ms`), { name: "TimeoutError" }))
    }, connectTimeoutMs)

    req.on("error", fail)

    req.on("response", (res) => {
      const chunks = []
      res.on("data", (c) => chunks.push(Buffer.from(c)))
      res.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8")
        fail(new UpgradeError(res.statusCode ?? 502, body, res.headers))
      })
    })

    req.on("upgrade", (res, socket, head) => {
      if (settled) {
        try { socket.destroy() } catch {}
        return
      }
      const accept = res.headers["sec-websocket-accept"]
      if (accept && accept !== expectedAccept) {
        try { socket.destroy() } catch {}
        return fail(new Error("Invalid Sec-WebSocket-Accept header"))
      }

      const ext = String(res.headers["sec-websocket-extensions"] ?? "")
      const deflated = /\bpermessage-deflate\b/i.test(ext)

      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      socket.setNoDelay?.(true)

      const listeners = { message: new Set(), close: new Set(), error: new Set() }
      let closed = false
      let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0)
      let fragOpcode = 0
      let fragCompressed = false
      let fragChunks = []

      const emit = (type, ev) => {
        for (const fn of listeners[type]) {
          try { fn(ev) } catch {}
        }
      }

      const inflatePayload = (raw) => {
        if (!deflated) return raw
        try {
          return zlib.inflateRawSync(Buffer.concat([raw, Buffer.from([0x00, 0x00, 0xff, 0xff])]))
        } catch {
          return raw
        }
      }

      const closeSocket = (code = 1000, reason = "") => {
        if (closed) return
        closed = true
        try {
          const reasonBuf = Buffer.from(String(reason).slice(0, 120), "utf8")
          const payload = Buffer.alloc(2 + reasonBuf.length)
          payload.writeUInt16BE(code, 0)
          reasonBuf.copy(payload, 2)
          socket.write(encodeFrame(0x8, payload))
        } catch {}
        try { socket.end() } catch {}
        setTimeout(() => { try { socket.destroy() } catch {} }, 500).unref?.()
      }

      const parseFrames = () => {
        while (buf.length >= 2) {
          const b0 = buf[0]
          const b1 = buf[1]
          const fin = (b0 & 0x80) !== 0
          const rsv1 = (b0 & 0x40) !== 0
          const opcode = b0 & 0x0f
          const isMasked = (b1 & 0x80) !== 0
          let len = b1 & 0x7f
          let offset = 2

          if (len === 126) {
            if (buf.length < 4) return
            len = buf.readUInt16BE(2)
            offset = 4
          } else if (len === 127) {
            if (buf.length < 10) return
            const big = buf.readBigUInt64BE(2)
            len = Number(big)
            offset = 10
          }

          let maskKey = null
          if (isMasked) {
            if (buf.length < offset + 4) return
            maskKey = buf.subarray(offset, offset + 4)
            offset += 4
          }

          if (buf.length < offset + len) return
          let payload = buf.subarray(offset, offset + len)
          buf = buf.subarray(offset + len)

          if (maskKey) {
            const unmasked = Buffer.allocUnsafe(len)
            for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ maskKey[i & 3]
            payload = unmasked
          }

          // Control frames (ping / pong / close)
          if (opcode === 0x9) {
            try { socket.write(encodeFrame(0x0a, payload)) } catch {}
            continue
          }
          if (opcode === 0x0a) continue
          if (opcode === 0x8) {
            const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005
            const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : ""
            if (!closed) {
              closed = true
              try { socket.end(encodeFrame(0x8, payload.subarray(0, 2))) } catch {}
            }
            emit("close", { code, reason })
            return
          }

          // Data frames (text=0x1, binary=0x2, continuation=0x0)
          if (opcode !== 0x0) {
            fragOpcode = opcode
            fragCompressed = rsv1
            fragChunks = [Buffer.from(payload)]
          } else {
            fragChunks.push(Buffer.from(payload))
          }

          if (fin) {
            let full = Buffer.concat(fragChunks)
            if (fragCompressed) full = inflatePayload(full)
            const data = fragOpcode === 0x1 ? full.toString("utf8") : full
            fragOpcode = 0
            fragCompressed = false
            fragChunks = []
            emit("message", { data })
          }
        }
      }

      socket.on("data", (chunk) => {
        buf = buf.length ? Buffer.concat([buf, chunk]) : chunk
        try {
          parseFrames()
        } catch (err) {
          emit("error", err)
          closeSocket(1002, "Frame error")
        }
      })

      socket.on("error", (err) => emit("error", err))
      socket.on("close", () => {
        if (!closed) {
          closed = true
          emit("close", { code: 1006, reason: "Socket closed" })
        }
      })

      const wsAbort = () => closeSocket(1000, "Client aborted")
      signal?.addEventListener("abort", wsAbort, { once: true })

      const handle = {
        headers: res.headers,
        send(data) {
          if (closed) throw new Error("WebSocket is already closed")
          const isText = typeof data === "string"
          const payload = isText ? Buffer.from(data, "utf8") : Buffer.from(data)
          socket.write(encodeFrame(isText ? 0x1 : 0x2, payload))
        },
        close: closeSocket,
        on(type, fn) {
          listeners[type]?.add(fn)
          return () => listeners[type]?.delete(fn)
        },
      }

      // Process any trailing frame bytes received with the upgrade packet
      if (buf.length) queueMicrotask(parseFrames)
      resolve(handle)
    })

    req.end()
  })
}
