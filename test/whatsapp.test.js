import assert from 'node:assert/strict';
import test from 'node:test';
import { readConfig } from '../src/config.js';
import {
  createWhatsappClient,
  extractWhatsappMessageReceived,
  WhatsappApiError,
  WhatsappNotConfiguredError,
  whatsappSenderKey,
} from '../src/whatsapp.js';
import {
  buildWhatsappWebhookEvent,
  createFakeWhatsapp,
  postWhatsappWebhook,
  startTestServer,
  TEST_WHATSAPP_WEBHOOK_SECRET,
  TEST_WEBHOOK_SECRET,
  WHATSAPP_BOT_PHONE,
  WHATSAPP_CUSTOMER_A,
  WHATSAPP_CUSTOMER_US,
} from './helpers.js';

const FIXED_NOW_SECONDS = () => Math.floor(Date.now() / 1000);

function withServer(t, overrides) {
  return startTestServer(overrides).then((server) => {
    t.after(() => server.close());
    return server;
  });
}

test('WhatsApp client sends the documented v1 message shape, auth header, and Idempotency-Key server-side', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({
      id: `wa_msg_${calls.length}`,
      chat_id: 'wa_chat_abc',
      status: 'accepted',
    }), { status: 202, headers: { 'Content-Type': 'application/json' } });
  };

  const client = createWhatsappClient({
    apiKey: 'sk_sbx_offline-fake-key',
    baseUrl: 'https://api.example.invalid/v1/',
    fetchImpl,
    timeoutMs: 5000,
  });
  assert.equal(client.configured, true);

  const result = await client.sendText({
    chatId: 'wa chat/123',
    text: 'Job FF-001 created - status NEW.',
    idempotencyKey: 'fixflow-wa-wa_evt_001',
  });
  assert.deepEqual(result, { id: 'wa_msg_1', chat_id: 'wa_chat_abc', status: 'accepted' });
  assert.equal(calls.length, 1);

  const [{ url, init }] = calls;
  assert.equal(url, 'https://api.example.invalid/v1/chats/wa%20chat%2F123/messages');
  assert.equal(init.method, 'POST');
  assert.deepEqual(init.headers, {
    Authorization: 'Bearer sk_sbx_offline-fake-key',
    'Content-Type': 'application/json',
    'Idempotency-Key': 'fixflow-wa-wa_evt_001',
  });
  assert.ok(init.signal instanceof AbortSignal);
  assert.deepEqual(JSON.parse(init.body), {
    parts: [{ type: 'text', body: 'Job FF-001 created - status NEW.' }],
  });

  // Without an idempotency key the header is omitted, not sent empty.
  await client.sendText({ chatId: 'wa_chat_plain', text: 'START' });
  assert.equal(calls[1].url, 'https://api.example.invalid/v1/chats/wa_chat_plain/messages');
  assert.equal('Idempotency-Key' in calls[1].init.headers, false);
  assert.deepEqual(JSON.parse(calls[1].init.body), {
    parts: [{ type: 'text', body: 'START' }],
  });

  // Empty 202 body parses to null instead of throwing.
  const emptyAccepted = createWhatsappClient({
    apiKey: 'sk_sbx_offline-fake-key',
    fetchImpl: async () => new Response('', { status: 202 }),
  });
  assert.equal(await emptyAccepted.sendText({ chatId: 'wa_chat_1', text: 'START' }), null);

  // Errors carry only the status; no key, response body, or customer id.
  const failing = createWhatsappClient({
    apiKey: 'sk_sbx_offline-fake-key',
    baseUrl: 'https://api.example.invalid/v1',
    fetchImpl: async () => new Response('<!DOCTYPE html> secret upstream body', { status: 522 }),
  });
  await assert.rejects(
    () => failing.sendText({
      chatId: 'wa_chat_1',
      text: `text to ${WHATSAPP_CUSTOMER_A}`,
      idempotencyKey: 'fixflow-wa-evt_1',
    }),
    (error) => {
      assert.ok(error instanceof WhatsappApiError);
      assert.equal(error.status, 522);
      assert.ok(!error.message.includes('sk_sbx_offline-fake-key'));
      assert.ok(!error.message.includes(WHATSAPP_CUSTOMER_A));
      assert.ok(!error.message.includes('upstream body'));
      return true;
    },
  );

  // Default base URL is the documented WhatsApp API v1 base.
  const defaultedCalls = [];
  const defaulted = createWhatsappClient({
    apiKey: 'sk_sbx_offline-fake-key',
    fetchImpl: async (url, init) => {
      defaultedCalls.push({ url, init });
      return new Response('{}', { status: 202 });
    },
  });
  await defaulted.sendText({ chatId: 'wa_chat_1', text: 'START' });
  assert.equal(defaultedCalls[0].url, 'https://whatsapp.messages.api.linqapp.com/v1/chats/wa_chat_1/messages');

  // Unconfigured client refuses to send and reports configured=false.
  const unconfigured = createWhatsappClient({ apiKey: '' });
  assert.equal(unconfigured.configured, false);
  await assert.rejects(() => unconfigured.sendText({ chatId: 'c', text: 't' }), WhatsappNotConfiguredError);
});

test('config reads separate WhatsApp env vars with safe defaults', () => {
  const defaults = readConfig({});
  assert.equal(defaults.whatsappApiKey, '');
  assert.equal(defaults.whatsappWebhookSecret, '');
  assert.equal(defaults.whatsappApiBaseUrl, 'https://whatsapp.messages.api.linqapp.com/v1');
  assert.equal(defaults.linqApiBaseUrl, 'https://api.linqapp.com/api/partner/v3');

  const configured = readConfig({
    LINQ_WHATSAPP_API_KEY: ' sk_sbx_offline-fake ',
    LINQ_WHATSAPP_WEBHOOK_SECRET: ' whsec_offline_fake ',
    LINQ_WHATSAPP_API_BASE_URL: 'https://api.example.invalid/v1///',
  });
  assert.equal(configured.whatsappApiKey, 'sk_sbx_offline-fake');
  assert.equal(configured.whatsappWebhookSecret, 'whsec_offline_fake');
  assert.equal(configured.whatsappApiBaseUrl, 'https://api.example.invalid/v1');

  const fallback = readConfig({ LINQ_WHATSAPP_API_BASE_URL: '   ' });
  assert.equal(fallback.whatsappApiBaseUrl, 'https://whatsapp.messages.api.linqapp.com/v1');
});

test('WhatsApp message.received extraction handles fresh snapshots, outbound, usernames, and non-text parts', () => {
  const current = extractWhatsappMessageReceived(buildWhatsappWebhookEvent({
    eventId: 'wa_evt_x',
    chatId: 'wa_chat_x',
    messageId: 'wa_msg_x',
    text: 'START',
  }));
  assert.deepEqual(current, {
    chatId: 'wa_chat_x',
    customer: WHATSAPP_CUSTOMER_A,
    customerKind: 'phone_number',
    text: 'START',
    isFromMe: false,
    messageId: 'wa_msg_x',
    botNumber: WHATSAPP_BOT_PHONE,
  });

  const outbound = extractWhatsappMessageReceived(buildWhatsappWebhookEvent({ direction: 'outbound' }));
  assert.equal(outbound.isFromMe, true);

  const username = extractWhatsappMessageReceived(buildWhatsappWebhookEvent({
    customer: 'fixflow_user',
    customerKind: 'username',
  }));
  assert.equal(username.customer, 'fixflow_user');
  assert.equal(username.customerKind, 'username');

  const multiPart = buildWhatsappWebhookEvent({
    parts: [
      { type: 'text', body: 'QUOTE FF-001 250' },
      { type: 'image', url: 'https://example.invalid/x.jpg', mime_type: 'image/jpeg' },
      { type: 'text', body: 'second line' },
    ],
  });
  assert.equal(extractWhatsappMessageReceived(multiPart).text, 'QUOTE FF-001 250\nsecond line');

  const mediaOnly = buildWhatsappWebhookEvent({ partType: 'image' });
  assert.equal(extractWhatsappMessageReceived(mediaOnly).text, '');
  assert.equal(extractWhatsappMessageReceived(buildWhatsappWebhookEvent({ text: '   ' })).text, '   ');

  const unsupportedAudio = extractWhatsappMessageReceived(buildWhatsappWebhookEvent({
    parts: [{ type: 'unsupported', kind: 'audio', raw: { type: 'audio' } }],
  }));
  assert.equal(unsupportedAudio.text, '');
  assert.equal(unsupportedAudio.audio, undefined);

  assert.equal(extractWhatsappMessageReceived(buildWhatsappWebhookEvent({ type: 'message.delivered' })), null);
  assert.equal(extractWhatsappMessageReceived({ type: 'message.received', data: null }), null);
  assert.equal(extractWhatsappMessageReceived({ type: 'message.received', data: {} }), null);
  assert.equal(extractWhatsappMessageReceived({ type: 'message.received', data: { message: null } }), null);
  assert.equal(extractWhatsappMessageReceived(null), null);

  assert.equal(whatsappSenderKey(WHATSAPP_CUSTOMER_A, 'phone_number'), `whatsapp:+${WHATSAPP_CUSTOMER_A}`);
  assert.equal(whatsappSenderKey(`+${WHATSAPP_CUSTOMER_A}`, 'phone_number'), `whatsapp:+${WHATSAPP_CUSTOMER_A}`);
  assert.equal(whatsappSenderKey(WHATSAPP_CUSTOMER_US), `whatsapp:+${WHATSAPP_CUSTOMER_US}`);
  assert.equal(whatsappSenderKey('fixflow_user', 'username'), 'whatsapp:fixflow_user');
  assert.equal(whatsappSenderKey('', 'phone_number'), '');
  assert.equal(whatsappSenderKey(null, 'phone_number'), '');
});

test('signed WhatsApp inbound START -> JOB -> QUOTE -> DONE -> PAID -> LIST uses the shared brain, NGN formatting, and the mock send API', async (t) => {
  const server = await withServer(t);
  const chatId = 'wa_chat_ng';
  const steps = [
    ['wa_evt_start', 'START', 'start'],
    ['wa_evt_job', 'JOB: Jane Doe, brake pads grinding, high', 'job_created'],
    ['wa_evt_quote', 'QUOTE FF-001 250', 'quote_recorded'],
    ['wa_evt_done', 'DONE FF-001', 'job_done'],
    ['wa_evt_paid', 'PAID FF-001', 'payment_recorded'],
    ['wa_evt_list', 'LIST', 'list_empty'],
  ];

  for (const [eventId, text, expectedIntent] of steps) {
    const result = await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
      eventId,
      customer: WHATSAPP_CUSTOMER_A,
      chatId,
      text,
    }));
    assert.equal(result.status, 200, `${eventId} should be accepted`);
    assert.deepEqual(result.json, { received: true, duplicate: false, intent: expectedIntent });
  }

  assert.equal(server.linq.sent.length, 0, 'WhatsApp traffic must never use the iMessage partner API');
  assert.equal(server.whatsapp.sent.length, steps.length);
  assert.deepEqual(
    server.whatsapp.sent.map((entry) => entry.chatId),
    steps.map(() => chatId),
  );
  assert.deepEqual(
    server.whatsapp.sent.map((entry) => entry.idempotencyKey),
    steps.map(([eventId]) => `fixflow-wa-${eventId}`),
  );

  const [startReply, jobReply, quoteReply, doneReply, paidReply, listReply] = server.whatsapp.sent.map((entry) => entry.text);
  assert.ok(startReply.includes('Currency: NGN (₦) - amounts format like ₦250.00.'));
  assert.ok(startReply.includes('JOB: Jane Doe, brake pads grinding, high'));
  assert.ok(jobReply.includes('Job FF-001 created - status NEW.'));
  assert.ok(quoteReply.includes('Quote recorded for FF-001: ₦250.00.'));
  assert.ok(quoteReply.includes('"Hi Jane Doe - your quote for brake pads grinding is ₦250.00. Reply with any questions or to approve the work."'));
  assert.ok(doneReply.includes('Completion report - FF-001'));
  assert.ok(doneReply.includes('Quote: ₦250.00'));
  assert.ok(paidReply.startsWith('Receipt - FF-001'));
  assert.ok(paidReply.includes('Payment recorded: ₦250.00 (marked PAID by the shop)'));
  assert.ok(paidReply.includes('History: NEW -> QUOTED -> DONE -> PAID'));
  assert.ok(listReply.startsWith('No open jobs.'));

  const turns = server.turns.recent();
  assert.equal(turns.length, 5, 'turn log keeps the last 5 turns');
  assert.deepEqual(
    turns.map((turn) => turn.intent),
    steps.slice(1).map(([, , expectedIntent]) => expectedIntent),
  );
  assert.ok(turns.every((turn) => turn.channel === 'whatsapp'));
  assert.ok(turns.every((turn) => turn.sender === 'whatsapp:[redacted-phone]'));
  assert.ok(!JSON.stringify(turns).includes(WHATSAPP_CUSTOMER_A));
  assert.ok(!JSON.stringify(turns).includes(WHATSAPP_BOT_PHONE));
  assert.equal(turns[4].ticketId, undefined);

  const workspace = server.brain.workspaces.get(`whatsapp:+${WHATSAPP_CUSTOMER_A}`);
  assert.equal(workspace.jobs.size, 1);
  assert.equal(workspace.jobs.get('FF-001').status, 'PAID');

  // Outbound echo, non-text media, and unrelated events are acknowledged without replying or changing state.
  const outbound = await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'wa_evt_outbound',
    customer: WHATSAPP_CUSTOMER_A,
    chatId,
    direction: 'outbound',
    text: 'echo',
  }));
  assert.equal(outbound.status, 200);
  assert.deepEqual(outbound.json, { received: true, ignored: 'own_message' });

  const media = await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'wa_evt_media',
    customer: WHATSAPP_CUSTOMER_A,
    chatId,
    partType: 'image',
  }));
  assert.equal(media.status, 200);
  assert.deepEqual(media.json, { received: true, ignored: 'non_text_message' });

  const blank = await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'wa_evt_blank',
    customer: WHATSAPP_CUSTOMER_A,
    chatId,
    text: '   ',
  }));
  assert.equal(blank.status, 200);
  assert.deepEqual(blank.json, { received: true, ignored: 'non_text_message' });

  const unsupported = await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'wa_evt_delivered',
    type: 'message.delivered',
  }));
  assert.equal(unsupported.status, 200);
  assert.deepEqual(unsupported.json, { received: true, ignored: 'unsupported_event' });

  assert.equal(server.whatsapp.sent.length, steps.length, 'ignored events must not send replies');
  assert.equal(server.turns.recent().length, 5, 'ignored events must not log turns');
});

test('WhatsApp username senders use a username key and unknown prefix defaults to USD', async (t) => {
  const server = await withServer(t);
  const chatId = 'wa_chat_username';
  const send = (eventId, text) => postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId,
    customer: 'fixflow_user',
    customerKind: 'username',
    chatId,
    text,
  }));

  const start = await send('wa_evt_user_start', 'START');
  assert.equal(start.status, 200);
  assert.equal(start.json.intent, 'start');
  assert.ok(server.whatsapp.sent[0].text.includes('Currency: USD ($) - amounts format like $250.00.'));

  await send('wa_evt_user_job', 'JOB: Jane Doe, brake pads grinding, high');
  const quote = await send('wa_evt_user_quote', 'QUOTE FF-001 250');
  assert.equal(quote.status, 200);
  assert.equal(quote.json.intent, 'quote_recorded');
  assert.ok(server.whatsapp.sent[2].text.includes('Quote recorded for FF-001: $250.00.'));

  const turns = server.turns.recent();
  assert.equal(turns[turns.length - 1].sender, 'whatsapp:fixflow_user');
  assert.equal(turns[turns.length - 1].ticketId, 'FF-001');
  assert.ok(server.brain.workspaces.has('whatsapp:fixflow_user'));
});

test('duplicate WhatsApp deliveries with the same event id do not duplicate jobs or replies; missing id falls back to webhook-id', async (t) => {
  const server = await withServer(t);
  const event = buildWhatsappWebhookEvent({
    eventId: 'wa_evt_dup_job',
    customer: WHATSAPP_CUSTOMER_A,
    chatId: 'wa_chat_dup',
    text: 'JOB: Jane Doe, brake pads grinding, high',
  });

  const first = await postWhatsappWebhook(server.baseUrl, event);
  assert.equal(first.status, 200);
  assert.deepEqual(first.json, { received: true, duplicate: false, intent: 'job_created' });
  assert.equal(server.whatsapp.sent.length, 1);
  assert.equal(server.whatsapp.sent[0].idempotencyKey, 'fixflow-wa-wa_evt_dup_job');
  assert.ok(server.whatsapp.sent[0].text.includes('Job FF-001 created - status NEW.'));

  // Retries carry the same event id with a fresh timestamp/signature.
  const retryOne = await postWhatsappWebhook(server.baseUrl, event, { timestamp: FIXED_NOW_SECONDS() });
  assert.equal(retryOne.status, 200);
  assert.deepEqual(retryOne.json, { received: true, duplicate: true });

  const retryTwo = await postWhatsappWebhook(server.baseUrl, event, { timestamp: FIXED_NOW_SECONDS() + 1 });
  assert.equal(retryTwo.status, 200);
  assert.deepEqual(retryTwo.json, { received: true, duplicate: true });

  assert.equal(server.whatsapp.sent.length, 1, 'duplicates must not send another reply');
  assert.equal(server.turns.recent().length, 1, 'duplicates must not log another turn');
  const workspace = server.brain.workspaces.get(`whatsapp:+${WHATSAPP_CUSTOMER_A}`);
  assert.equal(workspace.jobs.size, 1);
  assert.equal(workspace.nextTicket, 2);

  const list = await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'wa_evt_dup_list',
    customer: WHATSAPP_CUSTOMER_A,
    chatId: 'wa_chat_dup',
    text: 'LIST',
  }));
  assert.equal(list.json.intent, 'list');
  assert.equal(server.whatsapp.sent.length, 2);
  assert.ok(server.whatsapp.sent[1].text.startsWith('Open jobs (1):'));
  assert.ok(server.whatsapp.sent[1].text.includes('FF-001 | NEW | Jane Doe | quote: not set | brake pads grinding [high]'));
  assert.ok(!server.whatsapp.sent[1].text.includes('FF-002'));

  // No event.id falls back to the standard webhook-id header for dedupe and idempotency.
  const fallbackEvent = buildWhatsappWebhookEvent({
    eventId: 'wa_evt_will_remove',
    customer: WHATSAPP_CUSTOMER_US,
    chatId: 'wa_chat_fallback',
    text: 'LIST',
  });
  delete fallbackEvent.id;

  const fallbackFirst = await postWhatsappWebhook(server.baseUrl, fallbackEvent, { id: 'wa_wh_fallback_id' });
  assert.equal(fallbackFirst.status, 200);
  assert.equal(fallbackFirst.json.duplicate, false);
  assert.equal(server.whatsapp.sent.length, 3);
  assert.equal(server.whatsapp.sent[2].idempotencyKey, 'fixflow-wa-wa_wh_fallback_id');

  const fallbackSecond = await postWhatsappWebhook(server.baseUrl, fallbackEvent, { id: 'wa_wh_fallback_id' });
  assert.equal(fallbackSecond.status, 200);
  assert.deepEqual(fallbackSecond.json, { received: true, duplicate: true });
  assert.equal(server.whatsapp.sent.length, 3);
});

test('failed WhatsApp reply sends return 500; retries resend the stored reply with the same idempotency key and never re-run the brain', async (t) => {
  const whatsapp = createFakeWhatsapp({ failNext: 2 });
  const server = await withServer(t, { whatsapp });
  const event = buildWhatsappWebhookEvent({
    eventId: 'wa_evt_fail_job',
    customer: WHATSAPP_CUSTOMER_A,
    chatId: 'wa_chat_fail',
    text: 'JOB: Jane Doe, brake pads grinding, high',
  });

  const first = await postWhatsappWebhook(server.baseUrl, event);
  assert.equal(first.status, 500);
  assert.deepEqual(first.json, { error: 'reply_send_failed' });
  assert.equal(whatsapp.sent.length, 0);
  assert.equal(server.brain.workspaces.get(`whatsapp:+${WHATSAPP_CUSTOMER_A}`).jobs.size, 1);

  const retryOne = await postWhatsappWebhook(server.baseUrl, event);
  assert.equal(retryOne.status, 500);
  assert.deepEqual(retryOne.json, { error: 'reply_send_failed' });
  assert.equal(whatsapp.sent.length, 0);

  const retryTwo = await postWhatsappWebhook(server.baseUrl, event);
  assert.equal(retryTwo.status, 200);
  assert.deepEqual(retryTwo.json, { received: true, duplicate: true, resent: true });
  assert.equal(whatsapp.sent.length, 1);
  assert.equal(whatsapp.sent[0].chatId, 'wa_chat_fail');
  assert.equal(whatsapp.sent[0].idempotencyKey, 'fixflow-wa-wa_evt_fail_job');
  assert.ok(whatsapp.sent[0].text.includes('Job FF-001 created - status NEW.'));
  assert.ok(!whatsapp.sent[0].text.includes('FF-002'));

  // The brain ran exactly once: the next ticket is still FF-002 and one job exists.
  const list = await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'wa_evt_fail_list',
    customer: WHATSAPP_CUSTOMER_A,
    chatId: 'wa_chat_fail',
    text: 'LIST',
  }));
  assert.equal(list.status, 200);
  assert.equal(list.json.intent, 'list');
  assert.equal(whatsapp.sent.length, 2);
  assert.ok(whatsapp.sent[1].text.startsWith('Open jobs (1):'));
  assert.ok(whatsapp.sent[1].text.includes('FF-001 | NEW | Jane Doe'));
  assert.ok(!whatsapp.sent[1].text.includes('FF-002'));
  assert.equal(server.brain.workspaces.get(`whatsapp:+${WHATSAPP_CUSTOMER_A}`).nextTicket, 2);
  assert.equal(server.turns.recent().length, 2);
});

test('WhatsApp webhook and send configuration are separate; missing secrets/keys return 503', async (t) => {
  const noSecret = await withServer(t, { whatsappWebhookSecret: '' });
  const noSecretResult = await postWhatsappWebhook(noSecret.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'wa_evt_no_secret',
  }));
  assert.equal(noSecretResult.status, 503);
  assert.deepEqual(noSecretResult.json, { error: 'whatsapp_webhook_not_configured' });
  assert.equal(noSecret.whatsapp.sent.length, 0);

  const noKey = await withServer(t, {
    whatsapp: createWhatsappClient({ apiKey: '' }),
  });
  const noKeyResult = await postWhatsappWebhook(noKey.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'wa_evt_no_key',
  }));
  assert.equal(noKeyResult.status, 503);
  assert.deepEqual(noKeyResult.json, { error: 'whatsapp_not_configured' });
  assert.equal(noKey.turns.recent().length, 0);
  assert.equal(noKey.brain.workspaces.size, 0);
});

test('rejects bad WhatsApp signatures and malformed payloads; never logs or stores raw phone numbers or secrets', async (t) => {
  const logged = [];
  const logger = {
    error: (...args) => logged.push(args.join(' ')),
    log: (...args) => logged.push(args.join(' ')),
  };
  const server = await withServer(t, { logger });
  const listEvent = (eventId) => buildWhatsappWebhookEvent({ eventId, text: 'LIST' });

  // Missing and wrong signatures
  const missingSig = await postWhatsappWebhook(server.baseUrl, listEvent('wa_evt_sig_missing'), {
    signature: null,
    timestamp: FIXED_NOW_SECONDS(),
  });
  assert.equal(missingSig.status, 401);
  assert.deepEqual(missingSig.json, { error: 'invalid_signature' });

  const wrongSecret = await postWhatsappWebhook(server.baseUrl, listEvent('wa_evt_sig_wrong'), {
    secret: TEST_WEBHOOK_SECRET,
    timestamp: FIXED_NOW_SECONDS(),
  });
  assert.equal(wrongSecret.status, 401);
  assert.deepEqual(wrongSecret.json, { error: 'invalid_signature' });

  for (const [eventId, rawBody] of [
    ['wa_evt_bad_json', '{not json'],
    ['wa_evt_bad_array', '[]'],
  ]) {
    const bad = await postWhatsappWebhook(server.baseUrl, rawBody, { id: eventId });
    assert.equal(bad.status, 400, `${eventId} should be rejected`);
    assert.deepEqual(bad.json, { error: 'invalid_payload' });
  }

  const noChat = buildWhatsappWebhookEvent({ eventId: 'wa_evt_no_chat' });
  delete noChat.data.chat_id;
  const badChat = await postWhatsappWebhook(server.baseUrl, noChat);
  assert.equal(badChat.status, 400);
  assert.deepEqual(badChat.json, { error: 'invalid_payload' });

  const noCustomer = buildWhatsappWebhookEvent({ eventId: 'wa_evt_no_customer' });
  delete noCustomer.data.customer;
  const badCustomer = await postWhatsappWebhook(server.baseUrl, noCustomer);
  assert.equal(badCustomer.status, 400);
  assert.deepEqual(badCustomer.json, { error: 'invalid_payload' });

  const getRoute = await fetch(server.url('/webhook/whatsapp'));
  assert.equal(getRoute.status, 405);
  assert.equal(getRoute.headers.get('allow'), 'POST');
  assert.deepEqual(await getRoute.json(), { error: 'method_not_allowed' });

  assert.equal(server.whatsapp.sent.length, 0);
  assert.equal(server.turns.recent().length, 0);
  assert.equal(server.brain.workspaces.size, 0);

  // Failure logging stays redacted: no raw customer/bot phone numbers or signing secret.
  const failingWhatsapp = createFakeWhatsapp({ failNext: 1 });
  const failing = await startTestServer({ whatsapp: failingWhatsapp, logger });
  t.after(() => failing.close());
  const failed = await postWhatsappWebhook(failing.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'wa_evt_log_fail',
    customer: WHATSAPP_CUSTOMER_A,
    chatId: 'wa_chat_log',
    text: `JOB: Jane Doe, call +${WHATSAPP_CUSTOMER_A}, high`,
  }));
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.json, { error: 'reply_send_failed' });
  assert.ok(logged.length >= 1);
  const logs = logged.join('\n');
  assert.ok(!logs.includes(WHATSAPP_CUSTOMER_A));
  assert.ok(!logs.includes(WHATSAPP_BOT_PHONE));
  assert.ok(!logs.includes(TEST_WHATSAPP_WEBHOOK_SECRET));
  assert.ok(!logs.includes('sk_sbx_'));

  const turns = failing.turns.recent();
  assert.equal(turns.length, 1);
  assert.equal(turns[0].channel, 'whatsapp');
  assert.equal(turns[0].sender, 'whatsapp:[redacted-phone]');
  assert.ok(!JSON.stringify(turns).includes(WHATSAPP_CUSTOMER_A));
  assert.ok(JSON.stringify(turns).includes('[redacted-phone]'));
});
