import crypto from 'node:crypto';
import http from 'node:http';
import { createRequestHandler } from '../src/app.js';
import { createBrain } from '../src/brain.js';
import { createTurnLog } from '../src/turns.js';

// Offline-only fake signing secret. Never used for a real Linq subscription.
export const TEST_WEBHOOK_SECRET = `whsec_${Buffer.from('fixflow-offline-test-signing-key-2026').toString('base64')}`;
export const TEST_WHATSAPP_WEBHOOK_SECRET = `whsec_${Buffer.from('fixflow-offline-whatsapp-test-key-2026').toString('base64')}`;

export const BOT_NUMBER = '+14155550100';
export const SENDER_A = '+14155550101';
export const SENDER_B = '+14155550102';
export const WHATSAPP_CUSTOMER_A = '2348012345678';
export const WHATSAPP_CUSTOMER_US = '14155550101';
export const WHATSAPP_BOT_PHONE = '+14155550100';

export function signStandardWebhook({
  secret = TEST_WEBHOOK_SECRET,
  body,
  id = 'msg_test_default',
  timestamp = Math.floor(Date.now() / 1000),
} = {}) {
  const rawBody = Buffer.isBuffer(body)
    ? body
    : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
  const key = Buffer.from(secret.slice('whsec_'.length), 'base64');
  const signature = crypto
    .createHmac('sha256', key)
    .update(Buffer.concat([Buffer.from(`${id}.${timestamp}.`, 'utf8'), rawBody]))
    .digest('base64');
  return {
    rawBody,
    headers: {
      'webhook-id': id,
      'webhook-timestamp': String(timestamp),
      'webhook-signature': `v1,${signature}`,
    },
  };
}

export function createFakeLinq({ failNext = 0 } = {}) {
  const sent = [];
  let failuresRemaining = failNext;
  return {
    configured: true,
    sent,
    setFailures(count) {
      failuresRemaining = count;
    },
    async sendText(args) {
      if (failuresRemaining > 0) {
        failuresRemaining -= 1;
        throw new Error('simulated Linq outage');
      }
      sent.push({ ...args });
      return { chat_id: args.chatId, message: { id: `fake_msg_${sent.length}` } };
    },
  };
}

export function createFakeWhatsapp({ failNext = 0 } = {}) {
  const sent = [];
  const locationRequests = [];
  let failuresRemaining = failNext;
  return {
    configured: true,
    apiKey: 'offline-fake-whatsapp-api-key-not-real',
    sent,
    locationRequests,
    setFailures(count) {
      failuresRemaining = count;
    },
    async sendText(args) {
      if (failuresRemaining > 0) {
        failuresRemaining -= 1;
        throw new Error('simulated WhatsApp outage');
      }
      sent.push({ ...args });
      return {
        id: `fake_wa_msg_${sent.length}`,
        chat_id: args.chatId,
        status: 'accepted',
      };
    },
    async sendLocationRequest(args) {
      if (failuresRemaining > 0) {
        failuresRemaining -= 1;
        throw new Error('simulated WhatsApp outage');
      }
      locationRequests.push({ ...args });
      return {
        id: `fake_wa_location_request_${locationRequests.length}`,
        chat_id: args.chatId,
        status: 'accepted',
      };
    },
  };
}

export async function startTestServer(overrides = {}) {
  const brain = overrides.brain ?? createBrain();
  const turns = overrides.turns ?? createTurnLog();
  const linq = overrides.linq === undefined ? createFakeLinq() : overrides.linq;
  const whatsapp = overrides.whatsapp === undefined ? createFakeWhatsapp() : overrides.whatsapp;
  const handler = createRequestHandler({
    brain,
    turns,
    linq,
    webhookSecret: TEST_WEBHOOK_SECRET,
    botNumbers: [],
    smsNumber: null,
    whatsapp,
    whatsappWebhookSecret: TEST_WHATSAPP_WEBHOOK_SECRET,
    logger: { error() {}, log() {} },
    ...overrides,
  });
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    server,
    baseUrl,
    brain,
    turns,
    linq,
    whatsapp,
    url: (pathname) => `${baseUrl}${pathname}`,
    close: () => new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    }),
  };
}

export async function postWebhook(baseUrl, event, options = {}) {
  const {
    id = event && typeof event === 'object' && typeof event.event_id === 'string'
      ? event.event_id
      : 'evt_helper_default',
    timestamp,
    secret,
    signature,
    headers: extraHeaders = {},
    body: bodyOverride,
  } = options;

  const body = bodyOverride !== undefined
    ? bodyOverride
    : (typeof event === 'string' ? event : JSON.stringify(event));
  const signed = signStandardWebhook({ secret, body, id, timestamp });
  const headers = { 'Content-Type': 'application/json', ...signed.headers, ...extraHeaders };
  if (signature === null) delete headers['webhook-signature'];
  else if (typeof signature === 'string') headers['webhook-signature'] = signature;

  const response = await fetch(`${baseUrl}/webhook`, {
    method: 'POST',
    headers,
    body: signed.rawBody,
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { response, status: response.status, json, text };
}

export function buildWebhookEvent({
  eventId = 'evt_001',
  eventType = 'message.received',
  sender = SENDER_A,
  text = 'START',
  chatId = 'chat_001',
  messageId = 'msg_001',
  direction = 'inbound',
  isGroup = false,
  ownerHandle = BOT_NUMBER,
  senderIsMe = false,
  partType = 'text',
} = {}) {
  return {
    api_version: 'v3',
    webhook_version: '2026-02-03',
    event_type: eventType,
    event_id: eventId,
    created_at: '2026-12-16T10:00:00.000Z',
    trace_id: 'trace_offline_001',
    partner_id: 'partner_offline_001',
    data: {
      id: messageId,
      direction,
      chat: {
        id: chatId,
        is_group: isGroup,
        owner_handle: { handle: ownerHandle, is_me: true },
      },
      sender_handle: { handle: sender, is_me: senderIsMe },
      parts: [{ type: partType, value: text }],
      service: 'SMS',
    },
  };
}

export function buildLegacyWebhookEvent({
  eventId = 'evt_legacy_001',
  sender = SENDER_A,
  text = 'START',
  chatId = 'chat_legacy_001',
  messageId = 'msg_legacy_001',
  isGroup = false,
  isFromMe = false,
  recipientPhone = BOT_NUMBER,
} = {}) {
  return {
    api_version: 'v3',
    event_type: 'message.received',
    event_id: eventId,
    created_at: '2026-12-16T10:00:00.000Z',
    trace_id: 'trace_offline_legacy',
    partner_id: 'partner_offline_001',
    data: {
      chat_id: chatId,
      from: sender,
      from_handle: { handle: sender, is_me: false },
      is_from_me: isFromMe,
      is_group: isGroup,
      recipient_phone: recipientPhone,
      recipient_handle: { handle: recipientPhone, is_me: true },
      service: 'SMS',
      message: {
        id: messageId,
        parts: [{ type: 'text', value: text }],
      },
    },
  };
}

export function buildWhatsappWebhookEvent({
  eventId = 'wa_evt_001',
  type = 'message.received',
  timestamp = '2026-12-16T10:00:00.000Z',
  customer = WHATSAPP_CUSTOMER_A,
  customerKind = 'phone_number',
  chatId = 'wa_chat_001',
  messageId = 'wa_msg_001',
  text = 'START',
  direction = 'inbound',
  partType = 'text',
  from = WHATSAPP_BOT_PHONE,
  seqFrom = 1,
  seqTo = 2,
  parts,
} = {}) {
  const resolvedParts = parts ?? (partType === 'text'
    ? [{ type: 'text', body: text }]
    : [{ type: partType, url: 'https://example.invalid/media.jpg', mime_type: 'image/jpeg' }]);
  return {
    id: eventId,
    type,
    timestamp,
    data: {
      chat_id: chatId,
      customer,
      customer_kind: customerKind,
      seq_from: seqFrom,
      seq_to: seqTo,
      message: {
        id: messageId,
        chat_id: chatId,
        direction,
        parts: resolvedParts,
        status: direction === 'outbound' ? 'sent' : 'received',
        created_at: timestamp,
        from,
      },
    },
  };
}

export async function postWhatsappWebhook(baseUrl, event, options = {}) {
  const {
    id = event && typeof event === 'object' && typeof event.id === 'string'
      ? event.id
      : 'wa_evt_helper_default',
    timestamp,
    secret = TEST_WHATSAPP_WEBHOOK_SECRET,
    signature,
    headers: extraHeaders = {},
    body: bodyOverride,
  } = options;

  const body = bodyOverride !== undefined
    ? bodyOverride
    : (typeof event === 'string' ? event : JSON.stringify(event));
  const signed = signStandardWebhook({ secret, body, id, timestamp });
  const headers = { 'Content-Type': 'application/json', ...signed.headers, ...extraHeaders };
  if (signature === null) delete headers['webhook-signature'];
  else if (typeof signature === 'string') headers['webhook-signature'] = signature;

  const response = await fetch(`${baseUrl}/webhook/whatsapp`, {
    method: 'POST',
    headers,
    body: signed.rawBody,
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { response, status: response.status, json, text };
}
