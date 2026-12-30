import assert from "node:assert/strict"
import { once } from "node:events"
import { after, test } from "node:test"
import SurplusPlugin from "../index.mjs"
import { dollars, probeEndpoints, protocolsFor } from "../surplus.mjs"
import { createMock, KEYS } from "./mock.mjs"

const closed = []
async function start(options) {
  const { server, calls } = createMock(options)
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  closed.push(server)
  return { origin: `http://127.0.0.1:${server.address().port}`, calls }
}

async function account(key, options) {
  const mock = await start(options)
  process.env.SURPLUS_TEST_ORIGIN = mock.origin
  let auth = { type: "api", key }
  const hooks = await SurplusPlugin({ client: { auth: { set: async ({ body }) => void (auth = body) } } })
  const getAuth = async () => structuredClone(auth)
  return {
    ...mock, hooks, getAuth,
    models: (more) => hooks.provider.models({ models: {} }, { auth: structuredClone(auth), ...more }),
    usage: () => hooks.auth.usage(getAuth, {}),
    call: async (path, body, headers = {}) =>
      (await hooks.auth.loader(getAuth)).fetch(`${mock.origin}${path}`, { method: "POST", headers, body: JSON.stringify(body) }),
  }
}
const card = async (a) => Object.fromEntries((await a.usage()).windows.map((w) => [w.name, w]))

after(() => closed.forEach((s) => s.closeAllConnections() || s.close()))

test("money keeps its unit, and nothing said is not zero", () => {
  assert.equal(dollars("142180000"), 142.18)
  assert.equal(dollars(0), 0)
  assert.equal(dollars(undefined), undefined)
  assert.equal(dollars("x"), undefined)
})

test("a model leads with its family's protocol, without one its key lacks", () => {
  assert.equal(protocolsFor("claude-x")[0], "@ai-sdk/anthropic")
  assert.equal(protocolsFor("gpt-6")[0], "@ai-sdk/openai")
  assert.equal(protocolsFor("deepseek-x")[0], "@ai-sdk/openai-compatible")
  assert.deepEqual(protocolsFor("claude-x", { messages: "no", responses: "no" }), ["@ai-sdk/openai-compatible"])
})

test("endpoints are told apart with requests that name no model", async () => {
  const { origin, calls } = await start()
  assert.deepEqual((await probeEndpoints(origin, KEYS.open)).endpoints, { chat: "open", responses: "open", messages: "open" })
  assert.deepEqual((await probeEndpoints(origin, KEYS.chat)).endpoints, { chat: "yes", responses: "no", messages: "no" })
  assert.deepEqual((await probeEndpoints(origin, KEYS.messages)).endpoints, { chat: "no", responses: "no", messages: "yes" })
  assert.deepEqual((await probeEndpoints("http://127.0.0.1:1", KEYS.open)).endpoints, { chat: "unknown", responses: "unknown", messages: "unknown" })
  assert.ok(calls.every((c) => c.raw === "{}"))
})

test("text models are listed on every protocol the key has, at the trusted price", async () => {
  const a = await account(KEYS.open)
  const models = await a.models()
  assert.deepEqual(Object.keys(models), ["claude-x", "gpt-x", "deepseek-x"])
  assert.equal(models["claude-x"].api.npm, "@ai-sdk/anthropic")
  assert.equal(models["claude-x"].also.length, 2)
  assert.equal(models["deepseek-x"].cost.input, 0.026085)
  assert.equal(models["gpt-x"].cost.input, 1)
  // A key that allows untrusted sellers is routed to cheaper offers.
  assert.equal((await (await account(KEYS.messages)).models())["deepseek-x"].cost.input, 0.009)
  assert.equal((await a.getAuth()).metadata.email, "label open · inf_open…aaaa")
  // Kept with the key, so a second listing asks Surplus nothing.
  const asked = a.calls.length
  await a.models()
  assert.equal(a.calls.length, asked)
  // Until the user refreshes the list.
  await a.models({ refresh: true })
  assert.deepEqual(a.calls.slice(asked).map((c) => c.path), ["/v1/models"])
})

test("a key that can't serve says why", async () => {
  await assert.rejects((await account("inf_wrong")).models(), { signIn: "expired" })
  await assert.rejects((await account("inf_admin_x")).models(), /管理 key/)
  await assert.rejects((await account("si_seller_x")).models(), /卖家 key/)
  await assert.rejects((await account(KEYS.none)).models(), /没有开通/)
})

test("a request goes on unchanged, Messages to its own path", async () => {
  const a = await account(KEYS.open)
  const body = { model: "claude-x", max_tokens: 5, messages: [{ role: "user", content: "嗨  \n" }], odd: { z: 1, a: 2 } }
  const res = await a.call("/v1/messages?beta=true", body, { "x-api-key": "other", "anthropic-beta": "b1" })
  assert.equal(res.status, 200)
  const sent = a.calls.at(-1)
  assert.equal(sent.path + sent.query, "/anthropic/v1/messages?beta=true")
  assert.equal(sent.raw, JSON.stringify(body))
  assert.equal(sent.headers["x-api-key"], undefined)
  assert.equal(sent.headers["anthropic-beta"], "b1")
  assert.equal(sent.who, "open")
})

test("an answer is streamed as it comes", async () => {
  const a = await account(KEYS.open)
  const at = []
  const res = await a.call("/v1/chat/completions", { model: "x", stream: true, max_tokens: 5, tools: [], messages: [] })
  for await (const _ of res.body) at.push(Date.now())
  assert.ok(at.at(-1) - at[0] > 400, `all within ${at.at(-1) - at[0]} ms`)
})

test("an endpoint found refused later is remembered and not asked again", async () => {
  const a = await account(KEYS.chat)
  assert.equal((await a.call("/v1/messages", { model: "x" })).status, 403)
  assert.equal((await a.getAuth()).metadata.endpoints.messages, "no")
  const asked = a.calls.length
  const res = await a.call("/v1/messages", { model: "x" })
  assert.equal(res.status, 403)
  assert.equal((await res.json()).error.type, "permission_error")
  assert.equal(a.calls.length, asked)
})

test("the card shows balance, endpoints and limits, and no budget it can't read", async () => {
  const a = await account(KEYS.chat)
  await a.models()
  const c = await card(a)
  assert.equal(c["账户余额（共用）"].display, "$142.18")
  assert.equal(c["账户余额（共用）"].balance, undefined)
  assert.equal(c["预算"].display, "这个 key 无权读取")
  assert.equal(c["预算"].used, undefined)
  assert.equal(c["端点"].display, "Chat ✓ · Responses ✗ · Messages ✗")
  assert.equal(c["限频（次/分钟）"].display, "Chat 1200")
  await a.call("/v1/chat/completions", { model: "x", messages: [] })
  assert.equal((await card(a))["限频（次/分钟）"].display, "Chat 剩 1199 / 1200")
})

test("a budget is this key's own", async () => {
  const a = await account(KEYS.open, { budgets: 200 })
  await a.models()
  const c = await card(a)
  assert.equal(c["预算（总额）"].display, "$10.00 / $50.00")
  assert.equal(c["预算（总额）"].used, 20)
  // One shared with other keys is told in words, so Magpie doesn't add it up.
  assert.equal(c["组织预算（每月）"].display, "$1.00 / $90.00")
  assert.equal(c["组织预算（每月）"].limit, undefined)
})

test("a budget run out is learned from the refusal, which the agent still gets", async () => {
  const a = await account(KEYS.spent)
  const res = await a.call("/v1/chat/completions", { model: "x", messages: [] })
  assert.equal(res.status, 402)
  assert.equal((await res.json()).error.code, "budget_exceeded")
  assert.equal((await card(a))["预算（每日）"].used, 100)
})

test("the buttons check again and open the funding page", async () => {
  const a = await account(KEYS.chat)
  assert.equal((await a.hooks.auth.action(a.getAuth, {}, { id: "recheck" })).messages.zh, "可用端点：Chat")
  assert.match((await a.hooks.auth.action(a.getAuth, {}, { id: "top-up" })).url, /^https:\/\/www\.surplusintelligence\.ai\//)
})
