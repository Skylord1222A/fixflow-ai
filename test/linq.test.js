import assert from 'node:assert/strict';
import test from 'node:test';
import { createLinqClient, extractMessageReceived, LinqApiError, LinqNotConfiguredError } from '../src/linq.js';
import { buildLegacyWebhookEvent, buildWebhookEvent, BOT_NUMBER, SENDER_A } from './helpers.js';

test('Linq client sends the documented v3 message shape and keeps the token server-side', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({
      chat_id: 'chat_abc',
      message: { id: `msg_${calls.length}`, parts: [{ type: 'text', value: 'ok' }] },
    }), { status: 201, headers: { 'Content-Type': 'application/json' } });
  };

  const client = createLinqClient({
    apiToken: 'offline-fake-token',
    baseUrl: 'https://api.example.invalid/api/partner/v3/',
    fetchImpl,
    timeoutMs: 5000,
  });
  assert.equal(client.configured, true);

  const result = await client.sendText({
    chatId: 'chat abc/123',
    text: 'Job FF-001 created - status NEW.',
    idempotencyKey: 'fixflow-evt_001',
  });
  assert.equal(result.chat_id, 'chat_abc');
  assert.equal(calls.length, 1);

  const [{ url, init }] = calls;
  assert.equal(url, 'https://api.example.invalid/api/partner/v3/chats/chat%20abc%2F123/messages');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.Authorization, 'Bearer offline-fake-token');
  assert.equal(init.headers['Content-Type'], 'application/json');
  assert.ok(init.signal instanceof AbortSignal);
  assert.deepEqual(JSON.parse(init.body), {
    message: {
      parts: [{ type: 'text', value: 'Job FF-001 created - status NEW.' }],
      idempotency_key: 'fixflow-evt_001',
    },
  });

  // Without an idempotency key the field is omitted, not sent empty.
  await client.sendText({ chatId: 'chat_plain', text: 'START' });
  assert.equal(calls[1].url, 'https://api.example.invalid/api/partner/v3/chats/chat_plain/messages');
  assert.deepEqual(JSON.parse(calls[1].init.body), {
    message: { parts: [{ type: 'text', value: 'START' }] },
  });

  // Errors carry only the status; no token, response body, or phone numbers.
  const failing = createLinqClient({
    apiToken: 'offline-fake-token',
    baseUrl: 'https://api.example.invalid/api/partner/v3',
    fetchImpl: async () => new Response('<!DOCTYPE html> secret upstream body', { status: 502 }),
  });
  await assert.rejects(
    () => failing.sendText({ chatId: 'chat_1', text: `text to ${SENDER_A}` }),
    (error) => {
      assert.ok(error instanceof LinqApiError);
      assert.equal(error.status, 502);
      assert.ok(!error.message.includes('offline-fake-token'));
      assert.ok(!error.message.includes(SENDER_A));
      assert.ok(!error.message.includes('upstream body'));
      return true;
    },
  );

  // Default base URL is the documented Partner API v3 base.
  const defaultedCalls = [];
  const defaulted = createLinqClient({
    apiToken: 'offline-fake-token',
    fetchImpl: async (url, init) => {
      defaultedCalls.push({ url, init });
      return new Response('{}', { status: 200 });
    },
  });
  await defaulted.sendText({ chatId: 'chat_1', text: 'START' });
  assert.equal(defaultedCalls[0].url, 'https://api.linqapp.com/api/partner/v3/chats/chat_1/messages');

  // Unconfigured client refuses to send and reports configured=false.
  const unconfigured = createLinqClient({ apiToken: '' });
  assert.equal(unconfigured.configured, false);
  await assert.rejects(() => unconfigured.sendText({ chatId: 'c', text: 't' }), LinqNotConfiguredError);
});

test('message.received extraction supports 2026-02-03 and legacy 2025-01-01 payloads', () => {
  const current = extractMessageReceived(buildWebhookEvent({
    eventId: 'evt_x',
    sender: SENDER_A,
    text: 'START',
    chatId: 'chat_x',
    messageId: 'msg_x',
  }));
  assert.deepEqual(current, {
    chatId: 'chat_x',
    sender: SENDER_A,
    botNumber: BOT_NUMBER,
    text: 'START',
    isGroup: false,
    isFromMe: false,
    messageId: 'msg_x',
  });

  const outbound = extractMessageReceived(buildWebhookEvent({ direction: 'outbound' }));
  assert.equal(outbound.isFromMe, true);

  const currentGroup = extractMessageReceived(buildWebhookEvent({ isGroup: true }));
  assert.equal(currentGroup.isGroup, true);

  const legacy = extractMessageReceived(buildLegacyWebhookEvent({
    sender: SENDER_A,
    text: 'LIST',
    chatId: 'chat_l',
    messageId: 'msg_l',
  }));
  assert.deepEqual(legacy, {
    chatId: 'chat_l',
    sender: SENDER_A,
    botNumber: BOT_NUMBER,
    text: 'LIST',
    isGroup: false,
    isFromMe: false,
    messageId: 'msg_l',
  });

  assert.equal(extractMessageReceived(buildWebhookEvent({ eventType: 'message.delivered' })), null);
  assert.equal(extractMessageReceived({ event_type: 'message.received', data: null }), null);
  assert.equal(extractMessageReceived(null), null);

  const mediaOnly = buildWebhookEvent({ text: '', partType: 'media' });
  mediaOnly.data.parts = [{ type: 'media', url: 'https://example.invalid/x.jpg', mime_type: 'image/jpeg' }];
  assert.equal(extractMessageReceived(mediaOnly).text, '');
});
