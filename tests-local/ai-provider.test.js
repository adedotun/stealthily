'use strict';
// node --test tests-local/ai-provider.test.js
const { test } = require('node:test');
const assert = require('node:assert');
const { PROVIDERS, resolveModel, migrateDeepSeekSettings, chatComplete } = require('../src/main/ai-provider');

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

test('deepseek without a key errors clearly', async () => {
  const s = { provider: 'deepseek', keys: {}, models: {} };
  await assert.rejects(
    () => chatComplete(s, { messages: [{ role: 'user', content: 'hi' }] }),
    /DeepSeek API key is not configured/
  );
});
