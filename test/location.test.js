import assert from 'node:assert/strict';
import test from 'node:test';
import { createBrain } from '../src/brain.js';
import { createTurnLog } from '../src/turns.js';
import {
  LOCATION_REQUEST_BODY,
  LOCATION_TURN_INPUT,
  buildLocationSearchUrl,
  buildPinMapsUrl,
  isValidLatitude,
  isValidLongitude,
  parseLocationText,
  sanitizeLocation,
  sanitizePinLocation,
} from '../src/location.js';
import {
  createWhatsappClient,
  extractWhatsappMessageReceived,
  WhatsappNotConfiguredError,
  whatsappSenderKey,
} from '../src/whatsapp.js';
import {
  SENDER_A,
  SENDER_B,
  WHATSAPP_BOT_PHONE,
  WHATSAPP_CUSTOMER_A,
  WHATSAPP_CUSTOMER_US,
  buildWebhookEvent,
  buildWhatsappWebhookEvent,
  createFakeWhatsapp,
  postWebhook,
  postWhatsappWebhook,
  startTestServer,
} from './helpers.js';

const FIXED_NOW_ISO = '2026-12-16T10:00:00.000Z';
const FIXED_NOW_MS = Date.parse(FIXED_NOW_ISO);
const fixedNow = () => new Date(FIXED_NOW_MS);
const WA_A = whatsappSenderKey(WHATSAPP_CUSTOMER_A, 'phone_number');
const WA_B = whatsappSenderKey(WHATSAPP_CUSTOMER_US, 'phone_number');

const PIN_A = {
  latitude: 6.5244,
  longitude: 3.3792,
  name: 'Private Depot',
  address: '88 Privacy Lane, Testville',
};
const PIN_B = {
  latitude: -1.2864,
  longitude: 36.8172,
  name: 'Back Gate',
  address: '14 Market Rd',
};
const PIN_TEXT_NEEDLES = [
  '6.5244',
  '3.3792',
  'Private Depot',
  '88 Privacy Lane',
  'Testville',
  'maps.google',
];
const PAGE_DATA_NEEDLES = [
  '6.5244',
  '3.3792',
  'Private Depot',
  '88 Privacy Lane',
  'Testville',
  '-1.2864',
  '36.8172',
  'Back Gate',
  '14 Market Rd',
];

function locationEvent({
  eventId,
  customer = WHATSAPP_CUSTOMER_A,
  chatId = 'wa_chat_loc_001',
  messageId,
  part,
} = {}) {
  return buildWhatsappWebhookEvent({
    eventId,
    customer,
    customerKind: 'phone_number',
    chatId,
    messageId: messageId || `msg_${eventId}`,
    parts: [part || { type: 'location', ...PIN_A }],
  });
}

async function withServer(t, overrides = {}) {
  const server = await startTestServer({
    brain: createBrain({ now: fixedNow }),
    turns: createTurnLog({ limit: 100 }),
    ...overrides,
  });
  t.after(() => server.close());
  return server;
}

async function postBrain(baseUrl, payload) {
  const response = await fetch(`${baseUrl}/api/brain`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { status: response.status, json: await response.json() };
}

function assertNoPinLeak(value, label) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const needle of [...PIN_TEXT_NEEDLES, '14 Market Rd', 'Back Gate']) {
    assert.ok(!text.includes(needle), `${label} must not contain ${needle}`);
  }
}

function assertNoPageDataLeak(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const needle of PAGE_DATA_NEEDLES) {
    assert.ok(!text.includes(needle), `public page must not contain ${needle}`);
  }
}

test('WhatsApp location extraction accepts documented pins and rejects invalid or missing coordinates', () => {
  const valid = extractWhatsappMessageReceived(locationEvent({ eventId: 'loc_extract_1' }));
  assert.deepEqual(valid.location, PIN_A);
  assert.equal(valid.invalidLocation, undefined);
  assert.equal(valid.text, '');

  const zeros = extractWhatsappMessageReceived(locationEvent({
    eventId: 'loc_extract_zeros',
    part: { type: 'location', latitude: 0, longitude: 0, extra: 'ignored' },
  }));
  assert.deepEqual(zeros.location, { latitude: 0, longitude: 0 });
  assert.equal(zeros.invalidLocation, undefined);

  const textOnly = extractWhatsappMessageReceived(buildWhatsappWebhookEvent({
    eventId: 'loc_extract_text',
    text: 'LOCATION FF-001 12 Main St',
  }));
  assert.equal('location' in textOnly, false);
  assert.equal('invalidLocation' in textOnly, false);

  const invalidParts = [
    { type: 'location' },
    { type: 'location', latitude: 6.5 },
    { type: 'location', longitude: 3.3 },
    { type: 'location', latitude: 90.0001, longitude: 3.3 },
    { type: 'location', latitude: -90.0001, longitude: 3.3 },
    { type: 'location', latitude: 6.5, longitude: 180.0001 },
    { type: 'location', latitude: 6.5, longitude: -180.0001 },
    { type: 'location', latitude: '6.5', longitude: 3.3 },
    { type: 'location', latitude: 6.5, longitude: null },
    { type: 'location', latitude: Number.NaN, longitude: 3.3 },
  ];
  for (const [index, part] of invalidParts.entries()) {
    const extracted = extractWhatsappMessageReceived(locationEvent({
      eventId: `loc_extract_bad_${index}`,
      part,
    }));
    assert.equal(extracted.invalidLocation, true, `part ${index} should be invalid`);
    assert.equal(extracted.location, undefined);
  }
});

test('WhatsApp location pin attaches to the sender latest open job and replies with the saved job id', async (t) => {
  const server = await withServer(t);

  await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'loc_attach_job_001',
    messageId: 'loc_attach_msg_001',
    text: 'JOB: Jane Doe, brake pads grinding, high',
  }));
  await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'loc_attach_job_002',
    messageId: 'loc_attach_msg_002',
    text: 'JOB: Bob Smith, breaker tripping, low',
  }));
  const requestsAfterJobs = server.whatsapp.locationRequests.length;

  const firstPin = await postWhatsappWebhook(server.baseUrl, locationEvent({
    eventId: 'loc_attach_pin_001',
    messageId: 'loc_attach_msg_003',
  }));
  assert.equal(firstPin.status, 200);
  assert.deepEqual(firstPin.json, { received: true, duplicate: false, intent: 'location_saved' });

  const firstReply = server.whatsapp.sent.at(-1);
  assert.equal(firstReply.chatId, 'wa_chat_loc_001');
  assert.equal(firstReply.idempotencyKey, 'fixflow-wa-loc_attach_pin_001');
  assert.ok(firstReply.text.includes('Location saved for FF-002.'));
  assert.ok(firstReply.text.includes('one-time pin, not live tracking'));
  assert.ok(!firstReply.text.includes('Private Depot'));
  assert.ok(!firstReply.text.includes('88 Privacy Lane'));
  assert.ok(!firstReply.text.includes('6.5244'));

  let workspace = server.brain.exportWorkspace(WA_A);
  assert.deepEqual(workspace.jobs[1].location, { ...PIN_A, sharedAt: FIXED_NOW_ISO });
  assert.equal(workspace.jobs[0].location, undefined);
  assert.equal(workspace.pendingLocation, null);
  assert.equal(server.whatsapp.locationRequests.length, requestsAfterJobs);

  // Once FF-002 is closed, the next pin attaches to the latest still-open job (FF-001).
  await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'loc_attach_quote_002',
    messageId: 'loc_attach_msg_004',
    text: 'QUOTE FF-002 100',
  }));
  await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'loc_attach_done_002',
    messageId: 'loc_attach_msg_005',
    text: 'DONE FF-002',
  }));
  await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'loc_attach_paid_002',
    messageId: 'loc_attach_msg_006',
    text: 'PAID FF-002',
  }));

  const secondPin = await postWhatsappWebhook(server.baseUrl, locationEvent({
    eventId: 'loc_attach_pin_002',
    messageId: 'loc_attach_msg_007',
    part: { type: 'location', ...PIN_B },
  }));
  assert.equal(secondPin.status, 200);
  assert.deepEqual(secondPin.json, { received: true, duplicate: false, intent: 'location_saved' });
  assert.ok(server.whatsapp.sent.at(-1).text.includes('Location saved for FF-001.'));

  workspace = server.brain.exportWorkspace(WA_A);
  assert.deepEqual(workspace.jobs[0].location, { ...PIN_B, sharedAt: FIXED_NOW_ISO });
  assert.deepEqual(workspace.jobs[1].location, { ...PIN_A, sharedAt: FIXED_NOW_ISO });
  assert.equal(server.whatsapp.locationRequests.length, requestsAfterJobs);
});

test('WhatsApp location pin with no open job waits for the next job and is sender-scoped', async (t) => {
  const server = await withServer(t);

  const pending = await postWhatsappWebhook(server.baseUrl, locationEvent({
    eventId: 'loc_pending_pin_001',
    messageId: 'loc_pending_msg_001',
  }));
  assert.equal(pending.status, 200);
  assert.deepEqual(pending.json, { received: true, duplicate: false, intent: 'location_pending' });
  assert.ok(server.whatsapp.sent.at(-1).text.includes('Location saved for your next job.'));
  assert.ok(server.whatsapp.sent.at(-1).text.includes('No open job to attach it to yet'));

  let workspaceA = server.brain.exportWorkspace(WA_A);
  assert.deepEqual(workspaceA.jobs, []);
  assert.deepEqual(workspaceA.pendingLocation, { ...PIN_A, sharedAt: FIXED_NOW_ISO });

  // A different sender is unaffected by A's pending pin and still gets the optional location request.
  const bobJob = await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'loc_pending_bob_job',
    customer: WHATSAPP_CUSTOMER_US,
    chatId: 'wa_chat_loc_bob',
    messageId: 'loc_pending_bob_msg',
    text: 'JOB: Bob Customer, breaker tripping, low',
  }));
  assert.equal(bobJob.status, 200);
  const workspaceB = server.brain.exportWorkspace(WA_B);
  assert.equal(workspaceB.jobs[0].location, undefined);
  assert.equal(workspaceB.pendingLocation, null);
  assert.equal(server.whatsapp.locationRequests.length, 1);
  assert.equal(server.whatsapp.locationRequests[0].chatId, 'wa_chat_loc_bob');

  // A's next job receives the pending pin, clears it, and skips the optional location request.
  const aliceJob = await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'loc_pending_alice_job',
    messageId: 'loc_pending_alice_msg',
    text: 'JOB: Jane Doe, brake pads grinding, high',
  }));
  assert.equal(aliceJob.status, 200);
  assert.equal(aliceJob.json.intent, 'job_created');
  assert.ok(server.whatsapp.sent.at(-1).text.includes('Job FF-001 created - status NEW.'));
  assert.ok(!server.whatsapp.sent.at(-1).text.includes('Private Depot'));

  workspaceA = server.brain.exportWorkspace(WA_A);
  assert.deepEqual(workspaceA.pendingLocation, null);
  assert.deepEqual(workspaceA.jobs[0].location, { ...PIN_A, sharedAt: FIXED_NOW_ISO });
  assert.equal(server.whatsapp.locationRequests.length, 1);
});

test('invalid WhatsApp location pins are honest and never change jobs or pending state', async (t) => {
  const server = await withServer(t);

  const freshInvalid = await postWhatsappWebhook(server.baseUrl, locationEvent({
    eventId: 'loc_invalid_fresh',
    messageId: 'loc_invalid_msg_0',
    part: { type: 'location', latitude: 91, longitude: 3.3, name: 'Private Depot', address: '88 Privacy Lane, Testville' },
  }));
  assert.equal(freshInvalid.status, 200);
  assert.deepEqual(freshInvalid.json, { received: true, duplicate: false, intent: 'location_invalid' });
  const freshReply = server.whatsapp.sent.at(-1).text;
  assert.ok(freshReply.includes('Location pin was invalid: latitude must be between -90 and 90 and longitude between -180 and 180. Nothing was saved.'));
  assertNoPinLeak(freshReply, 'invalid pin reply');
  assert.equal(server.brain.exportWorkspace(WA_A), null, 'invalid pin must not create workspace state');

  await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'loc_invalid_job',
    messageId: 'loc_invalid_msg_1',
    text: 'JOB: Jane Doe, brake pads grinding, high',
  }));
  const snapshot = JSON.stringify(server.brain.exportWorkspace(WA_A));

  const invalidPins = [
    { latitude: 90.0001, longitude: 3.3 },
    { latitude: 6.5, longitude: 180.0001 },
    { latitude: 6.5, longitude: -180.0001 },
    { latitude: 6.5 },
    { longitude: 3.3 },
    { latitude: '6.5', longitude: 3.3 },
    {},
  ];
  for (const [index, part] of invalidPins.entries()) {
    const response = await postWhatsappWebhook(server.baseUrl, locationEvent({
      eventId: `loc_invalid_pin_${index}`,
      messageId: `loc_invalid_msg_pin_${index}`,
      part: { type: 'location', name: 'Private Depot', address: '88 Privacy Lane, Testville', ...part },
    }));
    assert.equal(response.status, 200);
    assert.deepEqual(response.json, { received: true, duplicate: false, intent: 'location_invalid' });
    assertNoPinLeak(server.whatsapp.sent.at(-1).text, 'invalid pin reply');
  }

  assert.equal(JSON.stringify(server.brain.exportWorkspace(WA_A)), snapshot);
  const job = server.brain.exportWorkspace(WA_A).jobs[0];
  assert.equal(job.location, undefined);
  assert.equal(job.updatedAt, FIXED_NOW_ISO);
  assert.equal(server.brain.exportWorkspace(WA_A).pendingLocation, null);

  const turns = server.turns.recent();
  assert.ok(turns.some((turn) => turn.intent === 'location_invalid' && turn.input === LOCATION_TURN_INPUT));
  for (const turn of turns) {
    if (turn.intent === 'location_invalid') assertNoPinLeak(turn.reply, 'invalid pin turn');
  }
  assertNoPinLeak(turns, 'turns');
});

test('SMS/iMessage LOCATION text fallback stores address or maps link, guards errors, and keeps turns private', async (t) => {
  const server = await withServer(t);

  await postWebhook(server.baseUrl, buildWebhookEvent({
    eventId: 'loc_text_job',
    chatId: 'chat_loc_text',
    text: 'JOB: Jane Doe, brake pads grinding, high',
  }));

  const address = await postWebhook(server.baseUrl, buildWebhookEvent({
    eventId: 'loc_text_address',
    chatId: 'chat_loc_text',
    text: 'LOCATION FF-001 5 Fallback Ave, Sampletown',
  }));
  assert.equal(address.status, 200);
  assert.deepEqual(address.json, { received: true, duplicate: false, intent: 'location_saved' });
  assert.equal(server.linq.sent.at(-1).text, 'Location saved for FF-001.\nThis is a one-time pin, not live tracking.');
  assert.equal(server.linq.sent.at(-1).idempotencyKey, 'fixflow-loc_text_address');

  const searchUrl = 'https://www.google.com/maps/search/?api=1&query=5%20Fallback%20Ave%2C%20Sampletown';
  assert.equal(buildLocationSearchUrl('5 Fallback Ave, Sampletown'), searchUrl);
  let location = server.brain.exportWorkspace(SENDER_A).jobs[0].location;
  assert.deepEqual(location, { address: '5 Fallback Ave, Sampletown', mapsUrl: searchUrl, sharedAt: FIXED_NOW_ISO });

  const status = await postWebhook(server.baseUrl, buildWebhookEvent({
    eventId: 'loc_text_status',
    chatId: 'chat_loc_text',
    text: 'STATUS FF-001',
  }));
  assert.equal(status.status, 200);
  const statusText = server.linq.sent.at(-1).text;
  assert.ok(statusText.includes('FF-001 | Status: NEW'));
  assert.ok(statusText.includes('Location address: 5 Fallback Ave, Sampletown'));
  assert.ok(statusText.includes(`Maps link: ${searchUrl}`));
  assert.ok(!statusText.includes('Location pin:'));

  const mapsOnly = await postWebhook(server.baseUrl, buildWebhookEvent({
    eventId: 'loc_text_maps_only',
    chatId: 'chat_loc_text',
    text: 'LOCATION FF-001 https://maps.google.com/?q=6.5000,3.3000',
  }));
  assert.equal(mapsOnly.json.intent, 'location_saved');
  location = server.brain.exportWorkspace(SENDER_A).jobs[0].location;
  assert.deepEqual(location, {
    mapsUrl: 'https://maps.google.com/?q=6.5000,3.3000',
    sharedAt: FIXED_NOW_ISO,
  });

  const mapsStatus = await postWebhook(server.baseUrl, buildWebhookEvent({
    eventId: 'loc_text_status_maps',
    chatId: 'chat_loc_text',
    text: 'STATUS FF-001',
  }));
  assert.equal(mapsStatus.json.intent, 'status');
  const mapsStatusText = server.linq.sent.at(-1).text;
  assert.ok(mapsStatusText.includes('Maps link: https://maps.google.com/?q=6.5000,3.3000'));
  assert.ok(!mapsStatusText.includes('Location address:'));

  const mixed = await postWebhook(server.baseUrl, buildWebhookEvent({
    eventId: 'loc_text_mixed',
    chatId: 'chat_loc_text',
    text: 'LOCATION FF-001 5 Fallback Ave, Sampletown https://maps.google.com/?q=6.5,3.3',
  }));
  assert.equal(mixed.json.intent, 'location_saved');
  location = server.brain.exportWorkspace(SENDER_A).jobs[0].location;
  assert.deepEqual(location, {
    address: '5 Fallback Ave, Sampletown',
    mapsUrl: 'https://maps.google.com/?q=6.5,3.3',
    sharedAt: FIXED_NOW_ISO,
  });

  const beforeErrors = JSON.stringify(server.brain.exportWorkspace(SENDER_A));
  const errorCases = [
    ['LOCATION', 'location_format_error'],
    ['LOCATION FF-001', 'location_format_error'],
    ['LOCATION FF-001 https://user:pass@maps.example.invalid/x', 'location_format_error'],
    [`LOCATION FF-001 ${'x'.repeat(1001)}`, 'location_format_error'],
    ['LOCATION FF-00a 5 Fallback Ave', 'ticket_format_error'],
    ['LOCATION FF-999 5 Fallback Ave', 'ticket_not_found'],
  ];
  for (const [index, [text, intent]] of errorCases.entries()) {
    const response = await postWebhook(server.baseUrl, buildWebhookEvent({
      eventId: `loc_text_error_${index}`,
      chatId: 'chat_loc_text',
      text,
    }));
    assert.equal(response.status, 200);
    assert.equal(response.json.intent, intent, `${text} should fail with ${intent}`);
  }
  assert.equal(JSON.stringify(server.brain.exportWorkspace(SENDER_A)), beforeErrors);

  const beforePaid = JSON.stringify(server.brain.exportWorkspace(SENDER_A));
  await postWebhook(server.baseUrl, buildWebhookEvent({ eventId: 'loc_text_quote', chatId: 'chat_loc_text', text: 'QUOTE FF-001 250' }));
  await postWebhook(server.baseUrl, buildWebhookEvent({ eventId: 'loc_text_done', chatId: 'chat_loc_text', text: 'DONE FF-001' }));
  await postWebhook(server.baseUrl, buildWebhookEvent({ eventId: 'loc_text_paid', chatId: 'chat_loc_text', text: 'PAID FF-001' }));
  const beforeLocked = JSON.stringify(server.brain.exportWorkspace(SENDER_A));
  const locked = await postWebhook(server.baseUrl, buildWebhookEvent({
    eventId: 'loc_text_locked',
    chatId: 'chat_loc_text',
    text: 'LOCATION FF-001 99 New St',
  }));
  assert.equal(locked.json.intent, 'location_locked');
  assert.ok(server.linq.sent.at(-1).text.includes("already PAID and closed, so its location can't be changed."));
  assert.equal(JSON.stringify(server.brain.exportWorkspace(SENDER_A)), beforeLocked);
  assert.notEqual(beforeLocked, beforePaid);

  const turns = server.turns.recent();
  const locationTurns = turns.filter((turn) => turn.intent.startsWith('location_') || ['ticket_format_error', 'ticket_not_found'].includes(turn.intent));
  assert.ok(locationTurns.length >= 7);
  for (const turn of locationTurns) {
    assert.equal(turn.input, LOCATION_TURN_INPUT);
    assert.ok(!turn.reply.includes('Location address'));
    assert.ok(!turn.reply.includes('Maps link'));
  }
  for (const turn of turns) {
    assert.ok(!JSON.stringify(turn).includes('5 Fallback Ave'));
    assert.ok(!JSON.stringify(turn).includes('Sampletown'));
    assert.ok(!JSON.stringify(turn).includes('maps.google'));
    assert.ok(!JSON.stringify(turn).includes('6.5000'));
    assert.ok(!JSON.stringify(turn).includes('99 New St'));
  }
  const statusTurn = turns.find((turn) => turn.intent === 'status');
  assert.ok(statusTurn.reply.includes('Location details are hidden from the turn log.'));
  assertNoPinLeak(statusTurn, 'status turn');

  const apiTurns = await (await fetch(server.url('/api/turns'))).json();
  assert.ok(!JSON.stringify(apiTurns).includes('5 Fallback Ave'));
  assert.ok(!JSON.stringify(apiTurns).includes('Sampletown'));
  assert.ok(!JSON.stringify(apiTurns).includes('maps.google'));
  assert.ok(!JSON.stringify(apiTurns).includes('6.5000'));
  assert.ok(apiTurns.turns.some((turn) => turn.input === LOCATION_TURN_INPUT));
});

test('STATUS shows private location details while turns, /api/turns, logs, and page never expose them; workspace persistence saves job location only', async (t) => {
  const savedWorkspaces = new Map();
  const savedTurns = [];
  const persistence = {
    status: () => ({ backend: 'memory', durable: false, status: 'ok' }),
    async saveWorkspace(sender, data) {
      savedWorkspaces.set(sender, structuredClone(data));
    },
    async appendTurn(turn) {
      savedTurns.push(structuredClone(turn));
    },
  };
  const logs = [];
  const logger = {
    error: (message) => logs.push(String(message)),
    log: (message) => logs.push(String(message)),
  };
  const server = await withServer(t, { persistence, logger });

  await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'loc_privacy_job',
    chatId: 'wa_chat_privacy',
    messageId: 'loc_privacy_msg_1',
    text: 'JOB: Jane Doe, brake pads grinding, high',
  }));
  const pin = await postWhatsappWebhook(server.baseUrl, locationEvent({
    eventId: 'loc_privacy_pin',
    chatId: 'wa_chat_privacy',
    messageId: 'loc_privacy_msg_2',
  }));
  assert.equal(pin.json.intent, 'location_saved');
  const status = await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'loc_privacy_status',
    chatId: 'wa_chat_privacy',
    messageId: 'loc_privacy_msg_3',
    text: 'STATUS FF-001',
  }));
  assert.equal(status.json.intent, 'status');

  const statusReply = server.whatsapp.sent.at(-1).text;
  assert.ok(statusReply.includes('FF-001 | Status: NEW'));
  assert.ok(statusReply.includes('Location name: Private Depot'));
  assert.ok(statusReply.includes('Location address: 88 Privacy Lane, Testville'));
  assert.ok(statusReply.includes('Location pin: 6.5244, 3.3792'));
  assert.ok(statusReply.includes('Maps link: https://maps.google.com/?q=6.5244,3.3792'));
  assert.equal(buildPinMapsUrl(6.5244, 3.3792), 'https://maps.google.com/?q=6.5244,3.3792');

  const turns = server.turns.recent();
  const pinTurn = turns.find((turn) => turn.intent === 'location_saved');
  assert.equal(pinTurn.input, LOCATION_TURN_INPUT);
  assert.equal(pinTurn.reply, 'Location saved for FF-001.\nThis is a one-time pin, not live tracking.');
  assert.ok(!pinTurn.reply.includes('Location address'));
  const statusTurn = turns.find((turn) => turn.intent === 'status');
  assert.equal(statusTurn.reply, 'Status sent for FF-001. Location details are hidden from the turn log.');
  assertNoPinLeak(turns, 'turn log');

  const apiTurns = await (await fetch(server.url('/api/turns'))).json();
  assert.ok(apiTurns.turns.some((turn) => turn.input === LOCATION_TURN_INPUT));
  assertNoPinLeak(apiTurns, '/api/turns');

  const html = await (await fetch(server.url('/'))).text();
  assertNoPageDataLeak(html);
  assertNoPinLeak(logs, 'logs');

  const stored = savedWorkspaces.get(WA_A);
  assert.deepEqual(stored.jobs[0].location, { ...PIN_A, sharedAt: FIXED_NOW_ISO });
  assert.equal(stored.pendingLocation, null);
  assertNoPinLeak(savedTurns, 'stored turns');
  assert.ok(savedTurns.some((turn) => turn.input === LOCATION_TURN_INPUT && turn.intent === 'location_saved'));

  // Web /api/brain also keeps location out of turns while returning the private STATUS reply.
  const webJob = await postBrain(server.baseUrl, { sender: 'web-loc', message: 'JOB: Web Customer, leaking pipe, normal' });
  assert.equal(webJob.json.intent, 'job_created');
  const webLocation = await postBrain(server.baseUrl, { sender: 'web-loc', message: 'LOCATION FF-001 12 Main St, Ikeja' });
  assert.equal(webLocation.json.intent, 'location_saved');
  const webStatus = await postBrain(server.baseUrl, { sender: 'web-loc', message: 'STATUS FF-001' });
  assert.equal(webStatus.json.intent, 'status');
  const webStatusReply = webStatus.json.reply;
  assert.ok(webStatusReply.includes('Location address: 12 Main St, Ikeja'));
  const webTurns = server.turns.recent().filter((turn) => turn.channel === 'web');
  assert.ok(webTurns.some((turn) => turn.input === LOCATION_TURN_INPUT));
  const webStatusTurn = webTurns.find((turn) => turn.intent === 'status');
  assert.equal(webStatusTurn.reply, 'Status sent for FF-001. Location details are hidden from the turn log.');
  assertNoPinLeak(webTurns, 'web turns');
  const afterWebApiTurns = await (await fetch(server.url('/api/turns'))).json();
  assert.ok(!JSON.stringify(afterWebApiTurns).includes('12 Main St'));
  assert.ok(!JSON.stringify(afterWebApiTurns).includes('maps.google'));
  assert.ok(!JSON.stringify(afterWebApiTurns).includes(webStatusReply));
});

test('optional WhatsApp location_request uses the documented payload and is sent once after a clean job reply only', async (t) => {
  const calls = [];
  const client = createWhatsappClient({
    apiKey: 'sk_sbx_offline-fake-key',
    baseUrl: 'https://api.example.invalid/v1/',
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({
        id: `wa_loc_req_${calls.length}`,
        chat_id: 'wa_chat_abc',
        status: 'accepted',
      }), { status: 202, headers: { 'Content-Type': 'application/json' } });
    },
  });
  const result = await client.sendLocationRequest({
    chatId: 'wa chat/123',
    body: LOCATION_REQUEST_BODY,
    idempotencyKey: 'fixflow-wa-wa_evt_001-location',
  });
  assert.deepEqual(result, { id: 'wa_loc_req_1', chat_id: 'wa_chat_abc', status: 'accepted' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.example.invalid/v1/chats/wa%20chat%2F123/messages');
  assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(calls[0].init.headers, {
    Authorization: 'Bearer sk_sbx_offline-fake-key',
    'Content-Type': 'application/json',
    'Idempotency-Key': 'fixflow-wa-wa_evt_001-location',
  });
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    parts: [{ type: 'location_request', body: LOCATION_REQUEST_BODY }],
  });
  assert.ok(LOCATION_REQUEST_BODY.includes('one-time pin, not live tracking'));

  await client.sendLocationRequest({ chatId: 'wa_chat_plain', body: 'Share your location pin.' });
  assert.equal('Idempotency-Key' in calls[1].init.headers, false);
  await assert.rejects(() => client.sendLocationRequest({ chatId: 'wa_chat_abc', body: '' }), /body is required/);
  await assert.rejects(() => client.sendLocationRequest({ chatId: 'wa_chat_abc', body: 'x'.repeat(1025) }), /1024/);
  await assert.rejects(() => client.sendLocationRequest({ chatId: '', body: 'x' }), /chatId is required/);
  await assert.rejects(
    () => createWhatsappClient({ apiKey: '' }).sendLocationRequest({ chatId: 'c', body: 'b' }),
    WhatsappNotConfiguredError,
  );

  const server = await withServer(t);
  const job = await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'loc_opt_job_001',
    messageId: 'loc_opt_msg_001',
    text: 'JOB: Jane Doe, brake pads grinding, high',
  }));
  assert.equal(job.status, 200);
  assert.deepEqual(job.json, { received: true, duplicate: false, intent: 'job_created' });
  assert.equal(server.whatsapp.sent.length, 1);
  assert.deepEqual(server.whatsapp.locationRequests, [{
    chatId: 'wa_chat_001',
    body: LOCATION_REQUEST_BODY,
    idempotencyKey: 'fixflow-wa-loc_opt_job_001-location',
  }]);

  await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'loc_opt_non_job',
    messageId: 'loc_opt_msg_002',
    text: 'STATUS FF-001',
  }));
  await postWhatsappWebhook(server.baseUrl, locationEvent({
    eventId: 'loc_opt_pin',
    messageId: 'loc_opt_msg_003',
  }));
  assert.equal(server.whatsapp.locationRequests.length, 1);

  // Pending pin attaches to the next job, so no location_request is needed for that job.
  await postWhatsappWebhook(server.baseUrl, locationEvent({
    eventId: 'loc_opt_pending_pin',
    customer: WHATSAPP_CUSTOMER_US,
    chatId: 'wa_chat_loc_bob',
    messageId: 'loc_opt_msg_004',
  }));
  await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'loc_opt_pending_job',
    customer: WHATSAPP_CUSTOMER_US,
    chatId: 'wa_chat_loc_bob',
    messageId: 'loc_opt_msg_005',
    text: 'JOB: Bob Customer, breaker tripping, low',
  }));
  assert.equal(server.whatsapp.locationRequests.length, 1);
});

test('location_request is skipped when reply send fails, sent after retry, and failure of location_request never fails the job', async (t) => {
  const failing = createFakeWhatsapp({ failNext: 1 });
  const server = await withServer(t, { whatsapp: failing });
  const event = buildWhatsappWebhookEvent({
    eventId: 'loc_opt_retry_job',
    messageId: 'loc_opt_retry_msg',
    text: 'JOB: Jane Doe, brake pads grinding, high',
  });

  const first = await postWhatsappWebhook(server.baseUrl, event);
  assert.equal(first.status, 500);
  assert.deepEqual(first.json, { error: 'reply_send_failed' });
  assert.equal(failing.sent.length, 0);
  assert.equal(failing.locationRequests.length, 0);

  const retry = await postWhatsappWebhook(server.baseUrl, event);
  assert.equal(retry.status, 200);
  assert.deepEqual(retry.json, { received: true, duplicate: true, resent: true });
  assert.equal(failing.sent.length, 1);
  assert.deepEqual(failing.locationRequests, [{
    chatId: 'wa_chat_001',
    body: LOCATION_REQUEST_BODY,
    idempotencyKey: 'fixflow-wa-loc_opt_retry_job-location',
  }]);

  const duplicate = await postWhatsappWebhook(server.baseUrl, event);
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.json.duplicate, true);
  assert.equal(failing.sent.length, 1);
  assert.equal(failing.locationRequests.length, 1);

  const sent = [];
  const attempts = [];
  const logs = [];
  const flaky = {
    configured: true,
    async sendText(args) {
      sent.push({ ...args });
      return { id: `wa_${sent.length}`, chat_id: args.chatId, status: 'accepted' };
    },
    async sendLocationRequest(args) {
      attempts.push({ ...args });
      throw new Error('simulated location request outage for 12 Main St 6.5244,3.3792');
    },
  };
  const flakyServer = await withServer(t, {
    whatsapp: flaky,
    logger: {
      error: (message) => logs.push(String(message)),
      log: (message) => logs.push(String(message)),
    },
  });
  const job = await postWhatsappWebhook(flakyServer.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'loc_opt_flaky_job',
    messageId: 'loc_opt_flaky_msg',
    text: 'JOB: Jane Doe, brake pads grinding, high',
  }));
  assert.equal(job.status, 200);
  assert.deepEqual(job.json, { received: true, duplicate: false, intent: 'job_created' });
  assert.equal(sent.length, 1);
  assert.equal(attempts.length, 1);
  assert.equal(flakyServer.brain.exportWorkspace(WA_A).jobs.length, 1);
  assert.ok(logs.some((line) => line.includes('WhatsApp location request failed')));
  assert.ok(!logs.some((line) => line.includes('12 Main St')));
  assert.ok(!logs.some((line) => line.includes('6.5244')));

  // Transport without sendLocationRequest simply skips the optional request.
  const minimalSent = [];
  const minimal = {
    configured: true,
    async sendText(args) {
      minimalSent.push({ ...args });
      return { id: 'min_1', chat_id: args.chatId, status: 'accepted' };
    },
  };
  const minimalServer = await withServer(t, { whatsapp: minimal });
  const minimalJob = await postWhatsappWebhook(minimalServer.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'loc_opt_minimal_job',
    messageId: 'loc_opt_minimal_msg',
    text: 'JOB: Jane Doe, brake pads grinding, high',
  }));
  assert.equal(minimalJob.status, 200);
  assert.equal(minimalSent.length, 1);
});

test('location helpers validate boundaries, sanitize text, and round-trip job and pending location through workspace export/restore', () => {
  assert.equal(isValidLatitude(-90), true);
  assert.equal(isValidLatitude(90), true);
  assert.equal(isValidLatitude(90.0001), false);
  assert.equal(isValidLatitude(-90.0001), false);
  assert.equal(isValidLatitude('6.5'), false);
  assert.equal(isValidLatitude(Number.NaN), false);
  assert.equal(isValidLatitude(Number.POSITIVE_INFINITY), false);
  assert.equal(isValidLongitude(-180), true);
  assert.equal(isValidLongitude(180), true);
  assert.equal(isValidLongitude(180.0001), false);
  assert.equal(isValidLongitude(-180.0001), false);
  assert.equal(isValidLongitude('3.3'), false);

  assert.deepEqual(sanitizePinLocation({ latitude: -90, longitude: 180 }), { latitude: -90, longitude: 180 });
  assert.deepEqual(sanitizePinLocation({ latitude: 0, longitude: 0 }), { latitude: 0, longitude: 0 });
  assert.equal(sanitizePinLocation({ latitude: 90.1, longitude: 3.3 }), null);
  assert.equal(sanitizePinLocation({ latitude: 6.5, longitude: 180.1 }), null);
  assert.equal(sanitizePinLocation({ latitude: '6.5', longitude: '3.3' }), null);
  assert.equal(sanitizePinLocation(null), null);
  assert.equal(sanitizePinLocation([]), null);
  assert.deepEqual(
    sanitizePinLocation({
      latitude: 6.5,
      longitude: 3.3,
      name: `  Shop\u0000   Front  `,
      address: 'x'.repeat(1200),
      extra: 'ignored',
      sharedAt: 'not-a-date',
    }),
    { latitude: 6.5, longitude: 3.3, name: 'Shop Front', address: 'x'.repeat(1000) },
  );

  assert.deepEqual(sanitizeLocation({ latitude: 6.5, longitude: 3.3, name: 'Shop' }), {
    latitude: 6.5,
    longitude: 3.3,
    name: 'Shop',
  });
  assert.equal(sanitizeLocation({ latitude: 100, longitude: 3.3 }), null);
  assert.deepEqual(
    sanitizeLocation({ address: ' 12 Main St ', mapsUrl: 'javascript:alert(1)' }),
    { address: '12 Main St', mapsUrl: buildLocationSearchUrl('12 Main St') },
  );
  assert.equal(sanitizeLocation({ mapsUrl: 'ftp://example.invalid/x' }), null);

  assert.deepEqual(parseLocationText('12 Main St, Ikeja', FIXED_NOW_ISO), {
    location: {
      address: '12 Main St, Ikeja',
      mapsUrl: buildLocationSearchUrl('12 Main St, Ikeja'),
      sharedAt: FIXED_NOW_ISO,
    },
  });
  assert.deepEqual(parseLocationText('https://maps.google.com/?q=6.5,3.3', FIXED_NOW_ISO), {
    location: { mapsUrl: 'https://maps.google.com/?q=6.5,3.3', sharedAt: FIXED_NOW_ISO },
  });
  assert.deepEqual(parseLocationText('12 Main St https://maps.google.com/?q=6.5,3.3'), {
    location: {
      address: '12 Main St',
      mapsUrl: 'https://maps.google.com/?q=6.5,3.3',
    },
  });
  assert.deepEqual(parseLocationText('   '), { error: 'invalid' });
  assert.deepEqual(parseLocationText('x'.repeat(1001)), { error: 'too_long' });
  assert.deepEqual(parseLocationText('https://user:pass@maps.example.invalid/x'), { error: 'invalid' });

  const clock = fixedNow;
  const brain = createBrain({ now: clock });
  brain.respond(SENDER_A, 'JOB: Jane Doe, brake pads grinding, high');
  brain.respond(SENDER_A, 'LOCATION FF-001 12 Main St, Ikeja');
  const jobLocationResult = brain.recordLocation(SENDER_A, { latitude: 90, longitude: -180, name: 'Gate' });
  assert.equal(jobLocationResult.intent, 'location_saved');
  assert.equal(jobLocationResult.ticketId, 'FF-001');
  const pendingResult = brain.recordLocation(SENDER_B, { latitude: -90, longitude: 180, name: 'North' });
  assert.equal(pendingResult.intent, 'location_pending');

  const exportedA = brain.exportWorkspace(SENDER_A);
  const exportedB = brain.exportWorkspace(SENDER_B);
  assert.deepEqual(exportedA.jobs[0].location, {
    latitude: 90,
    longitude: -180,
    name: 'Gate',
    sharedAt: FIXED_NOW_ISO,
  });
  assert.deepEqual(exportedB.pendingLocation, {
    latitude: -90,
    longitude: 180,
    name: 'North',
    sharedAt: FIXED_NOW_ISO,
  });

  const restored = createBrain({ now: clock });
  const count = restored.restoreWorkspaces(brain.exportAllWorkspaces());
  assert.equal(count, 2);
  assert.deepEqual(restored.exportWorkspace(SENDER_A), exportedA);
  assert.deepEqual(restored.exportWorkspace(SENDER_B), exportedB);

  const invalidRestored = createBrain({ now: clock });
  invalidRestored.restoreWorkspaces([{
    senderKey: SENDER_A,
    data: {
      jobs: [{
        id: 'FF-001',
        customer: 'Bad Pin',
        issue: 'test',
        urgency: 'low',
        status: 'NEW',
        location: { latitude: 500, longitude: 3.3 },
      }],
      pendingLocation: { latitude: 6.5, longitude: 999 },
    },
  }]);
  const sanitized = invalidRestored.exportWorkspace(SENDER_A);
  assert.equal(sanitized.jobs[0].location, undefined);
  assert.equal(sanitized.pendingLocation, null);
});
