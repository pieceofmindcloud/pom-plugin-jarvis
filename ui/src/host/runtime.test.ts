import { test } from "node:test";
import assert from "node:assert/strict";
import { llmTurn, llmTurnAvailability } from "./runtime";

type MockHost = {
  version: number;
  plugin: (code: string) => { llm?: { turn: (body: unknown, options?: { signal?: AbortSignal }) => Promise<unknown> } };
};

type HostGlobal = typeof globalThis & { __POM_HOST__?: MockHost };

function withHost(host: MockHost, run: () => void | Promise<void>) {
  const global = globalThis as HostGlobal;
  const original = global.__POM_HOST__;
  global.__POM_HOST__ = host;
  return Promise.resolve()
    .then(run)
    .finally(() => {
      global.__POM_HOST__ = original;
    });
}

test("the LLM turn helper explains when host SDK 16 is missing", async () => {
  await withHost({ version: 15, plugin: () => ({ llm: { turn: async () => ({}) } }) }, () => {
    assert.deepEqual(llmTurnAvailability(), { available: false, reason: "needsHost16" });
  });
});

test("the LLM turn helper forwards the body and abort signal without an engine", async () => {
  const controller = new AbortController();
  const body = { messages: [{ role: "user", content: "hello" }], max_tokens: 16 };
  let receivedBody: unknown;
  let receivedSignal: AbortSignal | undefined;
  await withHost({
    version: 16,
    plugin: () => ({ llm: { turn: async (request, options) => {
      receivedBody = request;
      receivedSignal = options?.signal;
      return { text: "Hi", listen: false };
    } } }),
  }, async () => {
    assert.deepEqual(llmTurnAvailability(), { available: true });
    assert.deepEqual(await llmTurn(body, controller.signal), { text: "Hi", listen: false });
    assert.deepEqual(receivedBody, body);
    assert.equal(receivedSignal, controller.signal);
  });
});

test("the LLM turn helper explains when SDK 16 lacks its turn call", async () => {
  await withHost({ version: 16, plugin: () => ({}) }, () => {
    assert.deepEqual(llmTurnAvailability(), { available: false, reason: "llmUnavailable" });
  });
});
