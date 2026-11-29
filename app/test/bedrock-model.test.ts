import assert from "node:assert/strict";
import test from "node:test";
import { bedrockChoice, BEDROCK_MODELS } from "../src/bedrock-model.js";

test("Bedrock offers OpenAI and Claude and prices cache buckets separately", async () => {
  const ids = BEDROCK_MODELS.map(model => model.id);
  assert.deepEqual(ids, ["openai/gpt-6-luna", "openai/gpt-6.2-sol", "anthropic/claude-sonnet-5.5", "anthropic/claude-opus-5.5"]);
  const signal = new AbortController().signal;
  let calls = 0;
  const choose = bedrockChoice(async ({ input }, abortSignal) => {
    assert.equal(abortSignal, signal);
    assert.equal(input.modelId, "us.anthropic.claude-sonnet-5-5");
    assert.equal(input.inferenceConfig?.maxTokens, 1024);
    assert.deepEqual(input.messages?.at(-1)?.content?.at(-1), { cachePoint: { type: "default" } });
    assert.equal(input.messages?.length, ++calls === 1 ? 1 : 3);
    if (calls === 2) assert.equal(input.messages?.at(1)?.content?.[0].text, '{"option":1}');
    return {
      $metadata: {}, stopReason: "end_turn", output: { message: { role: "assistant", content: [{ text: '{"option":1}' }] } },
      usage: { inputTokens: 1000, outputTokens: 20, totalTokens: 1770, cacheReadInputTokens: 500, cacheWriteInputTokens: 250 },
    };
  });
  const options = ["first", "second"];
  const response = await choose(ids[2], { options }, signal, { tricks: [] });
  assert.equal(response.index, 1);
  assert.equal(response.metered, true);
  assert.equal(Math.round(response.cost * 1_000_000), 3163);
  await choose(ids[2], { options }, signal, { tricks: [], previous: response.conversation });
  await assert.rejects(() => choose("google/gemini-4-carbon", { options }, signal, { tricks: [] }), /Unsupported/);
});

test("Bedrock rejects invalid choices and leaves responses with missing usage unmetered", async () => {
  const choose = bedrockChoice(async () => ({
    $metadata: {}, stopReason: "end_turn", output: { message: { role: "assistant", content: [{ text: '{"option":12}' }] } },
  }));
  const result = await choose("openai/gpt-6-luna", { options: ["first", "second"] }, new AbortController().signal, { tricks: [] });
  assert.deepEqual(result, { index: -1, cost: 0, metered: false });
});
