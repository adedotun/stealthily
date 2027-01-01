'use strict';
// node --test tests-local/ai-provider.test.js
const { test } = require('node:test');
const assert = require('node:assert');
const { PROVIDERS, resolveModel, resolveModelFor, routeForRequest, imageRouteNote, migrateDeepSeekSettings, chatComplete } = require('../src/main/ai-provider');

const IMG = [{ role: 'user', content: [{ type: 'image', source: { media_type: 'image/png', data: 'AAAA' } }, { type: 'text', text: 'what is this?' }] }];
const TXT = [{ role: 'user', content: 'hello' }];

test('deepseek preset: default model and family guard reject stale ids', () => {
  assert.equal(PROVIDERS.deepseek.def, 'deepseek-chat');
  const s = { provider: 'deepseek', models: { deepseek: 'claude-sonnet-5-5' } };
  assert.equal(resolveModel(s, 'claude-sonnet-5-5'), 'deepseek-chat');
  assert.equal(resolveModel(s, 'gpt-5.1'), 'deepseek-chat');
  assert.equal(resolveModel(s, 'deepseek-reasoner'), 'deepseek-reasoner');
  const saved = { provider: 'deepseek', models: { deepseek: 'deepseek-reasoner' } };
  assert.equal(resolveModel(saved, null), 'deepseek-reasoner');
});

test('migration: custom with empty baseUrl moves to deepseek, key carried over', () => {
  const s = {
    provider: 'custom',
    baseUrl: '',
    keys: { custom: 'sk-test-custom' },
    models: { custom: 'claude-sonnet-5-5' },
  };
  assert.equal(migrateDeepSeekSettings(s), true);
  assert.equal(s.provider, 'deepseek');
  assert.equal(s.keys.deepseek, 'sk-test-custom');
  assert.equal(s.keys.custom, 'sk-test-custom');
  assert.equal(s.models.deepseek, 'deepseek-chat');
  // Idempotent: a second load sees provider deepseek and does nothing.
  assert.equal(migrateDeepSeekSettings(s), false);
});

test('migration: custom pointing at DeepSeek URL moves; other endpoints untouched', () => {
  const ds = { provider: 'custom', baseUrl: 'https://api.deepseek.com', keys: { custom: 'k1' }, models: {} };
  assert.equal(migrateDeepSeekSettings(ds), true);
  assert.equal(ds.provider, 'deepseek');
  assert.equal(ds.keys.deepseek, 'k1');

  const other = { provider: 'custom', baseUrl: 'https://openrouter.ai/api/v1', keys: { custom: 'k2' }, models: { custom: 'some/model' } };
  assert.equal(migrateDeepSeekSettings(other), false);
  assert.equal(other.provider, 'custom');
  assert.equal(other.keys.deepseek, undefined);

  const anthropic = { provider: 'anthropic', baseUrl: '', keys: {}, models: {} };
  assert.equal(migrateDeepSeekSettings(anthropic), false);
  assert.equal(anthropic.provider, 'anthropic');
});

test('migration: existing deepseek key and model win over carried-over values', () => {
  const s = {
    provider: 'custom',
    baseUrl: '',
    keys: { custom: 'old', deepseek: 'current' },
    models: { deepseek: 'deepseek-reasoner' },
  };
  assert.equal(migrateDeepSeekSettings(s), true);
  assert.equal(s.keys.deepseek, 'current');
  assert.equal(s.models.deepseek, 'deepseek-reasoner');
});

test('deepseek with an image fails fast with a clear message, no request made', async () => {
  const s = { provider: 'deepseek', keys: { deepseek: 'sk-test' }, models: { deepseek: 'deepseek-chat' } };
  const messages = [{ role: 'user', content: [{ type: 'image', source: { media_type: 'image/png', data: 'AAAA' } }, { type: 'text', text: 'what is this?' }] }];
  await assert.rejects(() => chatComplete(s, { messages }), /can't read images/);
});

test('routing: deepseek + image goes to first vision provider with a key', () => {
  const all = { provider: 'deepseek', keys: { deepseek: 'd', anthropic: 'a', openai: 'o', gemini: 'g' } };
  assert.deepEqual(routeForRequest(all, IMG), { provider: 'anthropic', rerouted: true, from: 'deepseek' });
  const noClaude = { provider: 'deepseek', keys: { deepseek: 'd', openai: 'o', gemini: 'g' } };
  assert.equal(routeForRequest(noClaude, IMG).provider, 'openai');
  const geminiOnly = { provider: 'deepseek', keys: { deepseek: 'd', gemini: 'g' } };
  assert.equal(routeForRequest(geminiOnly, IMG).provider, 'gemini');
  // settings.apiKey mirrors the ACTIVE provider's key, so with DeepSeek
  // active it must NOT be mistaken for a saved Claude key.
  const mirrored = { provider: 'deepseek', keys: { deepseek: 'd' }, apiKey: 'd' };
  assert.throws(() => routeForRequest(mirrored, IMG), /no Claude\/GPT\/Gemini key is saved/);
});

test('routing: deepseek + image + no vision key throws the fallback error', () => {
  const s = { provider: 'deepseek', keys: { deepseek: 'd', custom: 'c' } };
  assert.throws(() => routeForRequest(s, IMG), /can't read images and no Claude\/GPT\/Gemini key is saved/);
});

test('routing: text requests and vision/custom providers never reroute', () => {
  const ds = { provider: 'deepseek', keys: { deepseek: 'd', anthropic: 'a' } };
  assert.deepEqual(routeForRequest(ds, TXT), { provider: 'deepseek', rerouted: false, from: 'deepseek' });
  const custom = { provider: 'custom', baseUrl: 'http://localhost:11434/v1', keys: { anthropic: 'a' } };
  assert.deepEqual(routeForRequest(custom, IMG), { provider: 'custom', rerouted: false, from: 'custom' });
  const claude = { provider: 'anthropic', keys: { anthropic: 'a' } };
  assert.deepEqual(routeForRequest(claude, IMG), { provider: 'anthropic', rerouted: false, from: 'anthropic' });
});

test('routing: rerouted model resolves per target provider, stale ids rejected', () => {
  const s = { provider: 'deepseek', models: { anthropic: 'claude-haiku-5-5', openai: 'deepseek-chat' }, model: 'claude-sonnet-5-5' };
  assert.equal(resolveModelFor(s, 'anthropic', 'deepseek-chat'), 'claude-haiku-5-5');
  assert.equal(resolveModelFor(s, 'openai', null), 'gpt-5.1');
  assert.equal(resolveModelFor(s, 'gemini', null), 'gemini-2.5-pro');
});

test('routing: note names the provider that answered the image', () => {
  assert.match(imageRouteNote({ provider: 'anthropic', rerouted: true, from: 'deepseek' }), /Image answered by Claude — DeepSeek is text-only/);
  assert.equal(imageRouteNote({ provider: 'deepseek', rerouted: false, from: 'deepseek' }), '');
});

test('routing: rerouted request hits the vision endpoint with its key and model (mocked fetch)', async () => {
  const s = { provider: 'deepseek', keys: { deepseek: 'd-key', openai: 'o-key' }, models: { openai: 'deepseek-chat' } };
  const route = routeForRequest(s, IMG);
  assert.equal(route.provider, 'openai');
  const realFetch = global.fetch;
  let seen = null;
  global.fetch = async (url, opts) => {
    seen = { url, opts };
    return { ok: true, json: async () => ({ choices: [{ message: { content: 'a screenshot' } }] }) };
  };
  try {
    const out = await chatComplete({ ...s, provider: route.provider }, { messages: IMG, model: null });
    assert.equal(out.content[0].text, 'a screenshot');
  } finally { global.fetch = realFetch; }
  assert.equal(seen.url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(seen.opts.headers.Authorization, 'Bearer o-key');
  const body = JSON.parse(seen.opts.body);
  assert.equal(body.model, 'gpt-5.1');
  assert.equal(body.messages[0].content[0].type, 'image_url');
  // Active provider setting is untouched by routing.
  assert.equal(s.provider, 'deepseek');
});

test('deepseek without a key errors clearly', async () => {
  const s = { provider: 'deepseek', keys: {}, models: {} };
  await assert.rejects(
    () => chatComplete(s, { messages: [{ role: 'user', content: 'hi' }] }),
    /DeepSeek API key is not configured/
  );
});
