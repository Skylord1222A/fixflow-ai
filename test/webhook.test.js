import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildLegacyWebhookEvent,
  buildWebhookEvent,
  BOT_NUMBER,
  createFakeLinq,
  postWebhook,
  SENDER_A,
  SENDER_B,
  signStandardWebhook,
  startTestServer,
  TEST_WEBHOOK_SECRET,
} from './helpers.js';

const FIXED_NOW_MS = Date.parse('2026-12-16T10:00:00.000Z');
const FIXED_NOW_SECONDS = Math.floor(FIXED_NOW_MS / 1000);

function withServer(t, overrides) {
  return startTestServer(overrides).then((server) => {
    t.after(() => server.close());
    return server;
  });
}

test('valid signed 2026-02-03 message.received START is verified and replies once', async (t) => {
  const server = await withServer(t);
  const event = buildWebhookEvent({
    eventId: 'evt_start_001',
    text: 'START',
    chatId: 'chat_start_001',
    messageId: 'msg_start_001',
  });

  const result = await postWebhook(server.baseUrl, event);
  assert.equal(result.status, 200);
  assert.deepEqual(result.json, { received: true, duplicate: false, intent: 'start' });
  assert.equal(server.linq.sent.length, 1);

  const [sent] = server.linq.sent;
  assert.equal(sent.chatId, 'chat_start_001');
  assert.equal(sent.idempotencyKey, 'fixflow-evt_start_001');
  assert.match(sent.text, /^FixFlow AI here - run service jobs by text\. No app, no login\./);
  assert.ok(sent.text.includes('JOB: Jane Doe, brake pads grinding, high'));

  const turns = server.turns.recent();
  assert.equal(turns.length, 1);
  assert.equal(turns[0].channel, 'sms');
  assert.equal(turns[0].sender, '[redacted-phone]');
  assert.equal(turns[0].input, 'START');
  assert.equal(turns[0].intent, 'start');
  assert.ok(!JSON.stringify(turns).includes(SENDER_A));
});

test('rejects missing, malformed, wrong-secret, tampered, and stale signatures; accepts the 300s boundary', async (t) => {
  const server = await withServer(t, { now: () => new Date(FIXED_NOW_MS) });
  const listEvent = (eventId) => buildWebhookEvent({ eventId, text: 'LIST' });

  // Missing header
  const missing = await postWebhook(server.baseUrl, listEvent('evt_sig_missing'), {
    signature: null,
    timestamp: FIXED_NOW_SECONDS,
  });
  assert.equal(missing.status, 401);
  assert.deepEqual(missing.json, { error: 'invalid_signature' });

  // Malformed header
  const malformed = await postWebhook(server.baseUrl, listEvent('evt_sig_malformed'), {
    signature: 'v1,not-base64!!',
    timestamp: FIXED_NOW_SECONDS,
  });
  assert.equal(malformed.status, 401);

  // Wrong version prefix
  const valid = signStandardWebhook({
    body: listEvent('evt_sig_version'),
    id: 'evt_sig_version',
    timestamp: FIXED_NOW_SECONDS,
  });
  const wrongVersion = await postWebhook(server.baseUrl, listEvent('evt_sig_version'), {
    signature: valid.headers['webhook-signature'].replace('v1,', 'v2,'),
    timestamp: FIXED_NOW_SECONDS,
  });
  assert.equal(wrongVersion.status, 401);

  // Wrong secret
  const wrongSecret = await postWebhook(server.baseUrl, listEvent('evt_sig_wrong_secret'), {
    secret: `whsec_${Buffer.from('a-different-offline-key').toString('base64')}`,
    timestamp: FIXED_NOW_SECONDS,
  });
  assert.equal(wrongSecret.status, 401);

  // Tampered body with a signature made for the original body
  const original = buildWebhookEvent({
    eventId: 'evt_sig_tamper',
    text: 'JOB: Evil, hacked, high',
    chatId: 'chat_tamper',
  });
  const tampered = JSON.parse(JSON.stringify(original));
  tampered.data.parts[0].value = 'LIST';
  const signedOriginal = signStandardWebhook({
    body: original,
    id: 'evt_sig_tamper',
    timestamp: FIXED_NOW_SECONDS,
  });
  const tamperedResponse = await fetch(server.url('/webhook'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...signedOriginal.headers },
    body: JSON.stringify(tampered),
  });
  assert.equal(tamperedResponse.status, 401);

  // Stale timestamps: just outside 300 seconds on both sides
  for (const [eventId, timestamp] of [
    ['evt_sig_stale_past', FIXED_NOW_SECONDS - 301],
    ['evt_sig_stale_future', FIXED_NOW_SECONDS + 301],
  ]) {
    const stale = await postWebhook(server.baseUrl, listEvent(eventId), { timestamp });
    assert.equal(stale.status, 401, `${eventId} should be rejected as stale`);
  }

  assert.equal(server.linq.sent.length, 0, 'rejected events must never reach the brain or Linq');

  // Exactly 300 seconds on either side is still accepted
  for (const [eventId, timestamp] of [
    ['evt_sig_past_boundary', FIXED_NOW_SECONDS - 300],
    ['evt_sig_future_boundary', FIXED_NOW_SECONDS + 300],
  ]) {
    const accepted = await postWebhook(server.baseUrl, listEvent(eventId), { timestamp });
    assert.equal(accepted.status, 200, `${eventId} should be accepted at the 300s boundary`);
    assert.equal(accepted.json.intent, 'list_empty');
  }

  // Space-separated signature list containing one valid v1 token is accepted
  const multiEvent = listEvent('evt_sig_multi');
  const multiSigned = signStandardWebhook({
    body: multiEvent,
    id: 'evt_sig_multi',
    timestamp: FIXED_NOW_SECONDS,
  });
  const multi = await postWebhook(server.baseUrl, multiEvent, {
    timestamp: FIXED_NOW_SECONDS,
    signature: `v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= ${multiSigned.headers['webhook-signature']}`,
  });
  assert.equal(multi.status, 200);
  assert.equal(multi.json.intent, 'list_empty');

  assert.equal(server.linq.sent.length, 3);
  assert.equal(server.turns.recent().length, 3);
});

test('returns 503 when LINQ_WEBHOOK_SECRET is not configured', async (t) => {
  const server = await withServer(t, { webhookSecret: '' });
  const result = await postWebhook(server.baseUrl, buildWebhookEvent({ eventId: 'evt_no_secret' }));
  assert.equal(result.status, 503);
  assert.deepEqual(result.json, { error: 'webhook_not_configured' });
  assert.equal(server.linq.sent.length, 0);
});

test('duplicate delivery with the same event_id does not duplicate jobs or replies', async (t) => {
  const server = await withServer(t);
  const jobEvent = buildWebhookEvent({
    eventId: 'evt_dup_job',
    text: 'JOB: Jane Doe, brake pads grinding, high',
    chatId: 'chat_dup_job',
  });

  const first = await postWebhook(server.baseUrl, jobEvent);
  assert.equal(first.status, 200);
  assert.deepEqual(first.json, { received: true, duplicate: false, intent: 'job_created' });
  assert.equal(server.linq.sent.length, 1);
  assert.ok(server.linq.sent[0].text.includes('Job FF-001 created - status NEW.'));

  // Linq retries carry the same event_id with a fresh timestamp/signature.
  const retryOne = await postWebhook(server.baseUrl, jobEvent);
  assert.equal(retryOne.status, 200);
  assert.deepEqual(retryOne.json, { received: true, duplicate: true });

  const retryTwo = await postWebhook(server.baseUrl, jobEvent, { timestamp: Math.floor(Date.now() / 1000) + 1 });
  assert.equal(retryTwo.status, 200);
  assert.deepEqual(retryTwo.json, { received: true, duplicate: true });

  assert.equal(server.linq.sent.length, 1, 'duplicates must not send another reply');
  assert.equal(server.turns.recent().length, 1, 'duplicates must not log another turn');
  const workspace = server.brain.workspaces.get(SENDER_A);
  assert.equal(workspace.jobs.size, 1);
  assert.equal(workspace.nextTicket, 2);

  const list = await postWebhook(server.baseUrl, buildWebhookEvent({
    eventId: 'evt_dup_list',
    text: 'LIST',
    chatId: 'chat_dup_job',
  }));
  assert.equal(list.json.intent, 'list');
  assert.equal(server.linq.sent.length, 2);
  assert.ok(server.linq.sent[1].text.startsWith('Open jobs (1):'));
  assert.ok(server.linq.sent[1].text.includes('FF-001 | NEW | Jane Doe | quote: not set | brake pads grinding [high]'));
  assert.ok(!server.linq.sent[1].text.includes('FF-002'));
});

test('separate senders through webhook keep separate workspaces and lists', async (t) => {
  const server = await withServer(t);

  const aliceJob = await postWebhook(server.baseUrl, buildWebhookEvent({
    eventId: 'evt_sep_alice_job',
    sender: SENDER_A,
    chatId: 'chat_alice',
    text: 'JOB: Alice Customer, leaking sink, urgent',
  }));
  const bobJob = await postWebhook(server.baseUrl, buildWebhookEvent({
    eventId: 'evt_sep_bob_job',
    sender: SENDER_B,
    chatId: 'chat_bob',
    text: 'JOB: Bob Customer, breaker tripping, low',
  }));
  assert.equal(aliceJob.json.intent, 'job_created');
  assert.equal(bobJob.json.intent, 'job_created');

  assert.equal(server.linq.sent.length, 2);
  assert.equal(server.linq.sent[0].chatId, 'chat_alice');
  assert.equal(server.linq.sent[1].chatId, 'chat_bob');
  assert.ok(server.linq.sent[0].text.includes('Job FF-001 created') && server.linq.sent[0].text.includes('Alice Customer'));
  assert.ok(server.linq.sent[1].text.includes('Job FF-001 created') && server.linq.sent[1].text.includes('Bob Customer'));
  assert.equal(server.brain.workspaces.size, 2);

  await postWebhook(server.baseUrl, buildWebhookEvent({
    eventId: 'evt_sep_alice_list',
    sender: SENDER_A,
    chatId: 'chat_alice',
    text: 'LIST',
  }));
  await postWebhook(server.baseUrl, buildWebhookEvent({
    eventId: 'evt_sep_bob_list',
    sender: SENDER_B,
    chatId: 'chat_bob',
    text: 'LIST',
  }));

  const aliceList = server.linq.sent[2].text;
  const bobList = server.linq.sent[3].text;
  assert.ok(aliceList.startsWith('Open jobs (1):'));
  assert.ok(aliceList.includes('Alice Customer'));
  assert.ok(!aliceList.includes('Bob Customer'));
  assert.ok(bobList.startsWith('Open jobs (1):'));
  assert.ok(bobList.includes('Bob Customer'));
  assert.ok(!bobList.includes('Alice Customer'));

  // Bob asking for Alice's second ticket cannot see it, and his own FF-001 is untouched.
  await postWebhook(server.baseUrl, buildWebhookEvent({
    eventId: 'evt_sep_alice_job_two',
    sender: SENDER_A,
    chatId: 'chat_alice',
    text: 'JOB: Alice Second, ceiling fan, normal',
  }));
  await postWebhook(server.baseUrl, buildWebhookEvent({
    eventId: 'evt_sep_bob_missing',
    sender: SENDER_B,
    chatId: 'chat_bob',
    text: 'STATUS FF-002',
  }));
  const missing = server.linq.sent[5].text;
  assert.ok(missing.includes('Ticket FF-002 was not found.'));

  // Both senders' first jobs are still NEW with no cross-contamination.
  assert.equal(server.brain.workspaces.get(SENDER_A).nextTicket, 3);
  assert.equal(server.brain.workspaces.get(SENDER_B).nextTicket, 2);
});

test('full job lifecycle runs through signed webhook events in four messages after START', async (t) => {
  const server = await withServer(t);
  const chatId = 'chat_lifecycle';
  const steps = [
    ['evt_life_start', 'START', 'start'],
    ['evt_life_job', 'JOB: Jane Doe, brake pads grinding, high', 'job_created'],
    ['evt_life_quote', 'QUOTE FF-001 250', 'quote_recorded'],
    ['evt_life_done', 'DONE FF-001', 'job_done'],
    ['evt_life_paid', 'PAID FF-001', 'payment_recorded'],
    ['evt_life_list', 'LIST', 'list_empty'],
  ];

  for (const [eventId, text, expectedIntent] of steps) {
    const result = await postWebhook(server.baseUrl, buildWebhookEvent({
      eventId,
      sender: SENDER_A,
      chatId,
      text,
    }));
    assert.equal(result.status, 200, `${eventId} should be accepted`);
    assert.deepEqual(result.json, { received: true, duplicate: false, intent: expectedIntent });
  }

  assert.equal(server.linq.sent.length, steps.length);
  assert.deepEqual(
    server.linq.sent.map((entry) => entry.chatId),
    steps.map(() => chatId),
  );
  assert.deepEqual(
    server.linq.sent.map((entry) => entry.idempotencyKey),
    steps.map(([eventId]) => `fixflow-${eventId}`),
  );

  const [, jobReply, quoteReply, doneReply, paidReply, listReply] = server.linq.sent.map((entry) => entry.text);
  assert.ok(jobReply.includes('Job FF-001 created - status NEW.'));
  assert.ok(quoteReply.includes('Quote recorded for FF-001: $250.00.'));
  assert.ok(quoteReply.includes('"Hi Jane Doe - your quote for brake pads grinding is $250.00. Reply with any questions or to approve the work."'));
  assert.ok(doneReply.includes('Completion report - FF-001'));
  assert.ok(doneReply.includes('Payment is not recorded yet.'));
  assert.ok(paidReply.startsWith('Receipt - FF-001'));
  assert.ok(paidReply.includes('Payment recorded: $250.00 (marked PAID by the shop)'));
  assert.ok(paidReply.includes('History: NEW -> QUOTED -> DONE -> PAID'));
  assert.ok(listReply.startsWith('No open jobs.'));

  const turns = server.turns.recent();
  assert.equal(turns.length, 5, 'turn log keeps the last 5 turns');
  assert.deepEqual(
    turns.map((turn) => turn.intent),
    steps.slice(1).map(([, , expectedIntent]) => expectedIntent),
  );
  assert.ok(turns.every((turn) => turn.channel === 'sms' && turn.sender === '[redacted-phone]'));
  assert.ok(!JSON.stringify(turns).includes(SENDER_A));
  assert.equal(turns[4].ticketId, undefined);
});

test('failed reply send returns 500; retries resend the stored reply with the same idempotency key and never re-run the brain', async (t) => {
  const linq = createFakeLinq({ failNext: 2 });
  const server = await withServer(t, { linq });
  const jobEvent = buildWebhookEvent({
    eventId: 'evt_fail_job',
    text: 'JOB: Jane Doe, brake pads grinding, high',
    chatId: 'chat_fail_job',
  });

  const first = await postWebhook(server.baseUrl, jobEvent);
  assert.equal(first.status, 500);
  assert.deepEqual(first.json, { error: 'reply_send_failed' });
  assert.equal(linq.sent.length, 0);
  assert.equal(server.brain.workspaces.get(SENDER_A).jobs.size, 1);

  const retryOne = await postWebhook(server.baseUrl, jobEvent);
  assert.equal(retryOne.status, 500);
  assert.deepEqual(retryOne.json, { error: 'reply_send_failed' });
  assert.equal(linq.sent.length, 0);

  const retryTwo = await postWebhook(server.baseUrl, jobEvent);
  assert.equal(retryTwo.status, 200);
  assert.deepEqual(retryTwo.json, { received: true, duplicate: true, resent: true });
  assert.equal(linq.sent.length, 1);
  assert.equal(linq.sent[0].chatId, 'chat_fail_job');
  assert.equal(linq.sent[0].idempotencyKey, 'fixflow-evt_fail_job');
  assert.ok(linq.sent[0].text.includes('Job FF-001 created - status NEW.'));
  assert.ok(!linq.sent[0].text.includes('FF-002'));

  // The brain ran exactly once: the next ticket is still FF-002 and one job exists.
  const list = await postWebhook(server.baseUrl, buildWebhookEvent({
    eventId: 'evt_fail_list',
    text: 'LIST',
    chatId: 'chat_fail_job',
  }));
  assert.equal(list.json.intent, 'list');
  assert.equal(linq.sent.length, 2);
  assert.ok(linq.sent[1].text.startsWith('Open jobs (1):'));
  assert.ok(linq.sent[1].text.includes('FF-001 | NEW | Jane Doe'));
  assert.ok(!linq.sent[1].text.includes('FF-002'));
  assert.equal(server.brain.workspaces.get(SENDER_A).nextTicket, 2);
  assert.equal(server.turns.recent().length, 2);
});

test('legacy 2025-01-01 payload works; outbound, group, unsupported, other-line, and malformed payloads are ignored or rejected', async (t) => {
  const server = await withServer(t, { botNumbers: [BOT_NUMBER] });

  const legacy = await postWebhook(server.baseUrl, buildLegacyWebhookEvent({
    eventId: 'evt_legacy_start',
    sender: SENDER_A,
    chatId: 'chat_legacy',
    text: 'START',
  }));
  assert.equal(legacy.status, 200);
  assert.deepEqual(legacy.json, { received: true, duplicate: false, intent: 'start' });
  assert.equal(server.linq.sent.length, 1);
  assert.equal(server.linq.sent[0].chatId, 'chat_legacy');
  assert.equal(server.linq.sent[0].idempotencyKey, 'fixflow-evt_legacy_start');

  const ignoredCases = [
    ['evt_ignore_outbound', buildWebhookEvent({ eventId: 'evt_ignore_outbound', direction: 'outbound' }), 'own_message'],
    ['evt_ignore_legacy_me', buildLegacyWebhookEvent({ eventId: 'evt_ignore_legacy_me', isFromMe: true }), 'own_message'],
    ['evt_ignore_group', buildWebhookEvent({ eventId: 'evt_ignore_group', isGroup: true }), 'group_chat'],
    ['evt_ignore_legacy_group', buildLegacyWebhookEvent({ eventId: 'evt_ignore_legacy_group', isGroup: true }), 'group_chat'],
    ['evt_ignore_other_line', buildWebhookEvent({ eventId: 'evt_ignore_other_line', ownerHandle: '+14155550999' }), 'other_line'],
    ['evt_ignore_delivered', buildWebhookEvent({ eventId: 'evt_ignore_delivered', eventType: 'message.delivered' }), 'unsupported_event'],
  ];

  for (const [eventId, event, reason] of ignoredCases) {
    const result = await postWebhook(server.baseUrl, event);
    assert.equal(result.status, 200, `${eventId} should be acknowledged`);
    assert.deepEqual(result.json, { received: true, ignored: reason }, eventId);
  }

  for (const [eventId, rawBody] of [
    ['evt_bad_array', '[]'],
    ['evt_bad_json', '{not json'],
  ]) {
    const bad = await postWebhook(server.baseUrl, rawBody, { id: eventId });
    assert.equal(bad.status, 400, `${eventId} should be rejected`);
    assert.deepEqual(bad.json, { error: 'invalid_payload' });
  }

  // A signed message.received with no chat id is malformed.
  const noChat = buildWebhookEvent({ eventId: 'evt_bad_no_chat' });
  delete noChat.data.chat.id;
  const badChat = await postWebhook(server.baseUrl, noChat);
  assert.equal(badChat.status, 400);
  assert.deepEqual(badChat.json, { error: 'invalid_payload' });

  assert.equal(server.linq.sent.length, 1, 'ignored/rejected events must not send anything');
  const turns = server.turns.recent();
  assert.equal(turns.length, 1);
  const serializedTurns = JSON.stringify(turns);
  assert.ok(!serializedTurns.includes(SENDER_A));
  assert.ok(!serializedTurns.includes(BOT_NUMBER));
  assert.ok(!serializedTurns.includes('+14155550999'));
});

test('signed event with a missing event_id falls back to webhook-id for dedupe', async (t) => {
  const server = await withServer(t);
  const event = buildWebhookEvent({ eventId: 'evt_will_remove', text: 'LIST' });
  delete event.event_id;

  const first = await postWebhook(server.baseUrl, event, { id: 'wh_fallback_id' });
  assert.equal(first.status, 200);
  assert.equal(first.json.duplicate, false);
  assert.equal(server.linq.sent.length, 1);
  assert.equal(server.linq.sent[0].idempotencyKey, 'fixflow-wh_fallback_id');

  const second = await postWebhook(server.baseUrl, event, { id: 'wh_fallback_id' });
  assert.equal(second.status, 200);
  assert.deepEqual(second.json, { received: true, duplicate: true });
  assert.equal(server.linq.sent.length, 1);
});

test('webhook never logs raw phone numbers or secrets on success or failure', async (t) => {
  const logged = [];
  const logger = {
    error: (...args) => logged.push(args.join(' ')),
    log: (...args) => logged.push(args.join(' ')),
  };
  const linq = createFakeLinq({ failNext: 1 });
  const server = await withServer(t, { linq, logger });
  const event = buildWebhookEvent({
    eventId: 'evt_log_fail',
    text: 'JOB: Jane Doe, call +14155550101, high',
  });

  const failed = await postWebhook(server.baseUrl, event);
  assert.equal(failed.status, 500);
  assert.ok(logged.length >= 1);
  const logs = logged.join('\n');
  assert.ok(!logs.includes(SENDER_A));
  assert.ok(!logs.includes(BOT_NUMBER));
  assert.ok(!logs.includes(TEST_WEBHOOK_SECRET));
});
