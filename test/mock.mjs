// A stand-in for Surplus, from its documentation. Run alone, it listens on PORT.
import { createServer } from "node:http"

export const KEYS = {
  open: "inf_open0000aaaaaaaaaaaaaaaaaaaaaaaa",
  chat: "inf_chat0000bbbbbbbbbbbbbbbbbbbbbbbb",
  messages: "inf_mess0000cccccccccccccccccccccccc",
  spent: "inf_spnt0000dddddddddddddddddddddddd",
  none: "inf_none0000eeeeeeeeeeeeeeeeeeeeeeee",
}
const SCOPE = { chat: ["chat"], messages: ["messages"], none: [] }
const PATHS = { "/v1/chat/completions": "chat", "/v1/responses": "responses", "/anthropic/v1/messages": "messages" }
const model = (id, output = ["text"]) => ({
  id, name: `Vendor: ${id}`, context_length: 200000,
  architecture: { input_modalities: ["text", "image"], output_modalities: output },
  pricing: { prompt: "0.000001", completion: "0.000002" },
  top_provider: { max_completion_tokens: 32000 },
  supported_parameters: ["tools", "temperature", "reasoning"],
  reasoning: { supported_efforts: ["high", "low"] },
})
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export function createMock({ budgets = 403 } = {}) {
  const calls = []
  const server = createServer(async (req, res) => {
    let raw = ""
    for await (const c of req) raw += c
    const url = new URL(req.url, "http://mock")
    const secret = (req.headers.authorization ?? "").replace(/^Bearer /, "")
    const who = Object.keys(KEYS).find((k) => KEYS[k] === secret)
    const name = PATHS[url.pathname]
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers })
      res.end(JSON.stringify(body))
    }
    calls.push({ who, method: req.method, path: url.pathname, query: url.search, headers: req.headers, raw })
    if (url.pathname === "/__calls") return send(200, calls)
    if (url.pathname === "/api/markets") {
      return send(200, { markets: [{ model: "deepseek-x", best_input_per_1m: 9000, best_output_per_1m: 36000, best_trusted_input_per_1m: 26085, best_trusted_output_per_1m: 104340 }] })
    }
    const fail = (status, type, code, message, detail) =>
      send(status, name === "messages" ? { type: "error", error: { type, message } } : { error: { type, code, message, detail } }, {
        "x-ratelimit-limit": "1200", "x-ratelimit-remaining": "1100", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 50),
      })
    if (!who) return fail(401, "authentication_error", "invalid_api_key", "Invalid API key.")
    if (url.pathname === "/v1/models") return send(200, { data: [model("claude-x"), model("gpt-x"), model("deepseek-x"), model("picture-x", ["image"])] })
    if (url.pathname === "/v1/buyer/keys") {
      return send(200, { items: Object.entries(KEYS).map(([k, v]) => ({ id: `id-${k}`, key_prefix: v.slice(0, 12), label: `label ${k}` })) })
    }
    if (url.pathname.endsWith("/preferences")) return send(200, { preferences: who === "messages" ? { allow_untrusted: true } : {}, limits: {} })
    if (url.pathname === "/v1/payments/balance") return send(200, { credit_balance_usdc: "142180000" })
    if (url.pathname === "/v1/budgets/spend") {
      if (budgets !== 200) return send(403, { error: { type: "authentication_error", code: "forbidden", message: "requires budgets.read" } })
      return send(200, { budgets: ["open", "chat"].map((k) => ({
        budget_ref: `key#id-${k}`, windows: [{ window: "lifetime", limit_micro: 50000000, spent_micro: k === "open" ? 10000000 : 1 }],
        scope_type: "key", scope_id: `id-${k}`, status: "active", hard_stop: true,
      })).concat({ budget_ref: "org#o1", windows: [{ window: "month", limit_micro: 90000000, spent_micro: 1000000 }], scope_type: "org" }) })
    }
    if (!name) return send(404, { error: { code: "not_found", message: "no such path" } })
    if (SCOPE[who] && !SCOPE[who].includes(name)) {
      return fail(403, name === "messages" ? "permission_error" : "authentication_error", "endpoint_not_in_key_scope", "This endpoint is not in the key's scope.")
    }
    const body = JSON.parse(raw || "{}")
    if (!body.model) return fail(400, "invalid_request_error", "invalid_request", "model is required")
    if (who === "spent") {
      return fail(402, "invalid_request_error", "budget_exceeded", "Budget reached.", {
        window: "day", limit_micro: 5000000, spent_micro: 5000000, resets_at: new Date(Date.now() + 3600e3).toISOString(),
      })
    }
    const rate = { "x-ratelimit-limit": "1200", "x-ratelimit-remaining": "1199", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 50) }
    const words = ["one ", "two ", "three"]
    if (!body.stream) {
      const text = words.join("")
      return send(200, {
        chat: { id: "c", object: "chat.completion", model: body.model, choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 3, total_tokens: 6 } },
        responses: { id: "r", object: "response", status: "completed", model: body.model, output: [{ type: "message", id: "m", status: "completed", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] }], usage: { input_tokens: 3, output_tokens: 3, total_tokens: 6 } },
        messages: { id: "m", type: "message", role: "assistant", model: body.model, content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 3, output_tokens: 3 } },
      }[name], rate)
    }
    res.writeHead(200, { "content-type": "text/event-stream", ...rate })
    const ev = (o) => res.write(`${name === "chat" ? "" : `event: ${o.type}\n`}data: ${JSON.stringify(o)}\n\n`)
    if (name === "messages") {
      ev({ type: "message_start", message: { id: "m", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage: { input_tokens: 3, output_tokens: 0 } } })
      ev({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })
    }
    if (name === "responses") ev({ type: "response.created", response: { id: "r", object: "response", status: "in_progress", model: body.model, output: [] } })
    for (const w of words) {
      if (name === "chat") ev({ id: "c", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: { content: w }, finish_reason: null }] })
      if (name === "messages") ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: w } })
      if (name === "responses") ev({ type: "response.output_text.delta", item_id: "m", output_index: 0, content_index: 0, delta: w })
      await sleep(300)
    }
    if (name === "chat") {
      ev({ id: "c", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })
      res.write("data: [DONE]\n\n")
    }
    if (name === "messages") {
      ev({ type: "content_block_stop", index: 0 })
      ev({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } })
      ev({ type: "message_stop" })
    }
    if (name === "responses") {
      ev({ type: "response.completed", response: { id: "r", object: "response", status: "completed", model: body.model, output: [{ type: "message", id: "m", status: "completed", role: "assistant", content: [{ type: "output_text", text: words.join(""), annotations: [] }] }], usage: { input_tokens: 3, output_tokens: 3, total_tokens: 6 } } })
    }
    res.end()
  })
  return { server, calls }
}

if (process.env.PORT) createMock({ budgets: Number(process.env.BUDGETS) || 403 }).server.listen(Number(process.env.PORT), "127.0.0.1")
