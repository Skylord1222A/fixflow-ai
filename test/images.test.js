import assert from 'node:assert/strict';
import test from 'node:test';
import { createBrain } from '../src/brain.js';
import { extractMessageReceived } from '../src/linq.js';
import { extractWhatsappMessageReceived } from '../src/whatsapp.js';
import {
  BOT_NUMBER,
  SENDER_A,
  SENDER_B,
  WHATSAPP_CUSTOMER_A,
  buildWebhookEvent,
  buildWhatsappWebhookEvent,
  postWebhook,
  postWhatsappWebhook,
  startTestServer,
} from './helpers.js';

const FIXED_NOW = new Date();
const FIXED_NOW_ISO = FIXED_NOW.toISOString();
const IMESSAGE_PHOTO_URL = 'https://cdn.linqapp.com/attachments/secret-imessage-photo.jpg?token=private';
const WHATSAPP_PHOTO_URL = 'https://whatsapp.messages.api.linqapp.com/v1/attachments/media_img_001/content';
const SECRET_URL_PARTS = ['cdn.linqapp.com', 'whatsapp.messages.api.linqapp.com', 'secret-imessage-photo', 'attachments/', '?token='];

function fixedNow() {
  return new Date(FIXED_NOW.getTime());
}

function assertNoPhotoUrls(value, label) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const needle of SECRET_URL_PARTS) {
    assert.ok(!text.includes(needle), `${label} must not expose ${needle}`);
  }
}

function imessageImageEvent({ eventId, sender = SENDER_A, parts, chatId = 'chat_img_001' }) {
  const event = buildWebhookEvent({ eventId, sender, chatId, text: 'placeholder' });
  event.data.parts = parts;
  return event;
}

function imessagePhotoPart(overrides = {}) {
  return {
    type: 'media',
    id: 'f13dda7d-photo-001',
    filename: 'photo.jpg',
    mime_type: 'image/jpeg',
    size_bytes: 245678,
    url: IMESSAGE_PHOTO_URL,
    ...overrides,
  };
}

function whatsappImagePart(overrides = {}) {
  return {
    type: 'media',
    kind: 'image',
    caption: 'Mrs Ada brought Camry, brake pads noisy, urgent',
    media_id: 'media_img_001',
    url: WHATSAPP_PHOTO_URL,
    availability: 'available',
    ...overrides,
  };
}

async function withServer(t, overrides = {}) {
  const server = await startTestServer({ now: fixedNow, ...overrides });
  t.after(() => server.close());
  return server;
}

async function postBrain(baseUrl, payload) {
  const response = await fetch(`${baseUrl}/api/brain`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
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

test('iMessage text + media creates a job storing only id, filename, and mime_type, with no URL exposure', async (t) => {
  const server = await withServer(t);
  const event = imessageImageEvent({
    eventId: 'evt_img_caption_001',
    parts: [
      imessagePhotoPart(),
      { type: 'text', value: 'Mrs Ada brought Camry, brake pads noisy, urgent' },
    ],
  });

  const posted = await postWebhook(server.baseUrl, event);
  assert.equal(posted.status, 200);
  assert.equal(posted.json.intent, 'job_created');
  assert.match(server.linq.sent[0].text, /Job FF-001 created - status NEW\./);
  assert.match(server.linq.sent[0].text, /Customer: Mrs Ada/);
  assert.match(server.linq.sent[0].text, /Issue: Camry, brake pads noisy/);
  assert.match(server.linq.sent[0].text, /Photos: 1/);
  assert.ok(!/diagnos/i.test(server.linq.sent[0].text), 'job creation must not claim a diagnosis');

  const workspace = server.brain.exportWorkspace(SENDER_A);
  assert.equal(workspace.jobs.length, 1);
  assert.deepEqual(workspace.jobs[0].photos, [
    { id: 'f13dda7d-photo-001', filename: 'photo.jpg', mime_type: 'image/jpeg' },
  ]);
  assert.deepEqual(workspace.pendingPhotos, []);
  assertNoPhotoUrls(workspace, 'workspace');
  const workspaceJson = JSON.stringify(workspace);
  assert.ok(!workspaceJson.includes('245678'), 'size_bytes is not stored');

  const status = await postWebhook(server.baseUrl, buildWebhookEvent({
    eventId: 'evt_img_caption_status',
    sender: SENDER_A,
    chatId: 'chat_img_001',
    text: 'STATUS FF-001',
  }));
  assert.equal(status.json.intent, 'status');
  assert.match(server.linq.sent[1].text, /^Photos: 1$/m);
  assert.match(server.linq.sent[1].text, /Quote: not set/);
  assertNoPhotoUrls(server.linq.sent[1].text, 'STATUS reply');

  await postWebhook(server.baseUrl, buildWebhookEvent({
    eventId: 'evt_img_caption_list',
    sender: SENDER_A,
    chatId: 'chat_img_001',
    text: 'LIST',
  }));
  assert.match(server.linq.sent[2].text, /\| Photos: 1$/m);
  assertNoPhotoUrls(server.linq.sent[2].text, 'LIST reply');

  await postWebhook(server.baseUrl, buildWebhookEvent({
    eventId: 'evt_img_caption_quote',
    sender: SENDER_A,
    chatId: 'chat_img_001',
    text: 'quote 45000 for Mrs Ada',
  }));
  await postWebhook(server.baseUrl, buildWebhookEvent({
    eventId: 'evt_img_caption_done',
    sender: SENDER_A,
    chatId: 'chat_img_001',
    text: 'Mrs Ada job done',
  }));
  const doneReply = server.linq.sent[4].text;
  assert.match(doneReply, /^Completion report - FF-001/);
  assert.match(doneReply, /^Photos: 1$/m);
  assert.ok(!/diagnos/i.test(doneReply));
  assertNoPhotoUrls(doneReply, 'done reply');

  const turns = server.turns.recent();
  assertNoPhotoUrls(turns, 'turns');
  const turnsResponse = await (await fetch(server.url('/api/turns'))).text();
  assertNoPhotoUrls(turnsResponse, '/api/turns');
});

test('image alone asks customer/issue without creating a job, then attaches to the next job from the same sender only', async (t) => {
  const brain = createBrain({ now: fixedNow });
  const server = await withServer(t, { brain });

  const photoOnly = imessageImageEvent({
    eventId: 'evt_img_alone_001',
    parts: [imessagePhotoPart({ id: 'pending-photo-001' })],
  });
  const clarified = await postWebhook(server.baseUrl, photoOnly);
  assert.equal(clarified.status, 200);
  assert.equal(clarified.json.intent, 'photo_needs_details');
  const clarifyReply = server.linq.sent[0].text;
  assert.match(clarifyReply, /Photo received - saved for your next job\./);
  assert.match(clarifyReply, /Who is the customer, and what is the issue\?/);
  assert.match(clarifyReply, /No job was created yet, and no diagnosis is made from photos\./);
  assertNoPhotoUrls(clarifyReply, 'clarify reply');

  const afterPhoto = brain.exportWorkspace(SENDER_A);
  assert.deepEqual(afterPhoto.jobs, []);
  assert.deepEqual(afterPhoto.pendingPhotos, [
    { id: 'pending-photo-001', filename: 'photo.jpg', mime_type: 'image/jpeg' },
  ]);
  assertNoPhotoUrls(afterPhoto, 'pending workspace');

  const listWhilePending = await postWebhook(server.baseUrl, buildWebhookEvent({
    eventId: 'evt_img_alone_list',
    sender: SENDER_A,
    chatId: 'chat_img_001',
    text: 'LIST',
  }));
  assert.equal(listWhilePending.json.intent, 'list_empty');

  // Another sender's job must not consume SENDER_A's pending photo.
  await postWebhook(server.baseUrl, buildWebhookEvent({
    eventId: 'evt_img_other_sender_job',
    sender: SENDER_B,
    chatId: 'chat_img_b',
    text: 'Bob Jones brought Hilux, brake pads grinding, high',
  }));
  const bobWorkspace = brain.exportWorkspace(SENDER_B);
  assert.equal(bobWorkspace.jobs[0].id, 'FF-001');
  assert.deepEqual(bobWorkspace.jobs[0].photos, []);
  assert.match(server.linq.sent[2].text, /Customer: Bob Jones/);
  assert.ok(!/Photos:/.test(server.linq.sent[2].text));

  const nextJob = await postWebhook(server.baseUrl, buildWebhookEvent({
    eventId: 'evt_img_next_job',
    sender: SENDER_A,
    chatId: 'chat_img_001',
    text: 'Mrs Ada brought Camry, brake pads noisy, urgent',
  }));
  assert.equal(nextJob.json.intent, 'job_created');
  assert.match(server.linq.sent[3].text, /Job FF-001 created - status NEW\./);
  assert.match(server.linq.sent[3].text, /Photos: 1/);

  const aliceWorkspace = brain.exportWorkspace(SENDER_A);
  assert.equal(aliceWorkspace.jobs[0].id, 'FF-001');
  assert.deepEqual(aliceWorkspace.jobs[0].photos, [
    { id: 'pending-photo-001', filename: 'photo.jpg', mime_type: 'image/jpeg' },
  ]);
  assert.deepEqual(aliceWorkspace.pendingPhotos, []);
  assertNoPhotoUrls(aliceWorkspace, 'alice workspace');

  await postWebhook(server.baseUrl, buildWebhookEvent({
    eventId: 'evt_img_next_job_status',
    sender: SENDER_A,
    chatId: 'chat_img_001',
    text: 'STATUS FF-001',
  }));
  assert.match(server.linq.sent[4].text, /^FF-001 \| Status: NEW$/m);
  assert.match(server.linq.sent[4].text, /^Photos: 1$/m);
});

test('iMessage extraction keeps documented image media fields only, drops the URL, and accepts legacy payloads', () => {
  const current = extractMessageReceived(imessageImageEvent({
    eventId: 'evt_extract_current',
    parts: [
      imessagePhotoPart(),
      { type: 'text', value: 'brake pads noisy' },
    ],
  }));
  assert.equal(current.sender, SENDER_A);
  assert.equal(current.botNumber, BOT_NUMBER);
  assert.equal(current.text, 'brake pads noisy');
  assert.deepEqual(current.photos, [
    { id: 'f13dda7d-photo-001', filename: 'photo.jpg', mime_type: 'image/jpeg' },
  ]);
  assertNoPhotoUrls(current, 'extracted iMessage photo');
  assert.equal('caption' in current.photos[0], false, 'iMessage media parts have no caption field');

  const nonImage = extractMessageReceived(imessageImageEvent({
    eventId: 'evt_extract_doc',
    parts: [
      { type: 'media', id: 'doc-1', filename: 'invoice.pdf', mime_type: 'application/pdf', size_bytes: 10, url: 'https://cdn.linqapp.com/attachments/doc.pdf' },
      { type: 'text', value: 'START' },
    ],
  }));
  assert.equal(nonImage.text, 'START');
  assert.equal(nonImage.photos, undefined);

  const legacyEvent = {
    event_type: 'message.received',
    event_id: 'evt_extract_legacy',
    data: {
      chat_id: 'chat_legacy_img',
      from: SENDER_A,
      from_handle: { handle: SENDER_A, is_me: false },
      recipient_phone: BOT_NUMBER,
      message: {
        id: 'msg_legacy_img',
        parts: [
          imessagePhotoPart({ id: 'legacy-photo-001', mime_type: 'image/png', size_bytes: 99 }),
          { type: 'text', value: 'Mrs Ada brought Camry, brake pads noisy' },
        ],
      },
    },
  };
  const legacy = extractMessageReceived(legacyEvent);
  assert.equal(legacy.chatId, 'chat_legacy_img');
  assert.equal(legacy.text, 'Mrs Ada brought Camry, brake pads noisy');
  assert.deepEqual(legacy.photos, [
    { id: 'legacy-photo-001', filename: 'photo.jpg', mime_type: 'image/png' },
  ]);
});

test('WhatsApp exact media image + caption creates a job storing only media_id, kind, caption, availability, and received time', async (t) => {
  const server = await withServer(t);
  assert.equal(typeof WHATSAPP_CUSTOMER_A, 'string');

  const captionEvent = buildWhatsappWebhookEvent({
    eventId: 'wa_img_caption_001',
    messageId: 'wa_msg_img_001',
    parts: [whatsappImagePart({
      mime_type: 'image/jpeg',
      byte_size: 245678,
      filename: 'should-not-be-stored.jpg',
    })],
  });
  const extractedCaption = extractWhatsappMessageReceived(captionEvent, { receivedAt: FIXED_NOW_ISO });
  assert.equal(extractedCaption.text, 'Mrs Ada brought Camry, brake pads noisy, urgent');
  assert.deepEqual(extractedCaption.photos, [
    {
      kind: 'image',
      media_id: 'media_img_001',
      caption: 'Mrs Ada brought Camry, brake pads noisy, urgent',
      availability: 'available',
      receivedAt: FIXED_NOW_ISO,
    },
  ]);
  assertNoPhotoUrls(extractedCaption, 'extracted WhatsApp photo');

  const posted = await postWhatsappWebhook(server.baseUrl, captionEvent);
  assert.equal(posted.status, 200);
  assert.equal(posted.json.intent, 'job_created');
  assert.match(server.whatsapp.sent[0].text, /Job FF-001 created - status NEW\./);
  assert.match(server.whatsapp.sent[0].text, /Customer: Mrs Ada/);
  assert.match(server.whatsapp.sent[0].text, /^Photos: 1$/m);
  assertNoPhotoUrls(server.whatsapp.sent[0].text, 'WhatsApp job reply');

  const senderKey = `whatsapp:+${WHATSAPP_CUSTOMER_A}`;
  const workspace = server.brain.exportWorkspace(senderKey);
  assert.deepEqual(workspace.jobs[0].photos, [
    {
      kind: 'image',
      media_id: 'media_img_001',
      caption: 'Mrs Ada brought Camry, brake pads noisy, urgent',
      availability: 'available',
      receivedAt: FIXED_NOW_ISO,
    },
  ]);
  assert.deepEqual(workspace.pendingPhotos, []);
  assertNoPhotoUrls(workspace, 'WhatsApp workspace');
  const storedJson = JSON.stringify(workspace);
  assert.ok(!storedJson.includes('245678'), 'byte_size is not stored');
  assert.ok(!storedJson.includes('should-not-be-stored'), 'filename is not stored for WhatsApp');

  const aloneEvent = buildWhatsappWebhookEvent({
    eventId: 'wa_img_alone_001',
    messageId: 'wa_msg_img_002',
    parts: [whatsappImagePart({
      caption: '',
      media_id: 'media_img_002',
      url: 'https://whatsapp.messages.api.linqapp.com/v1/attachments/media_img_002/content',
    })],
  });
  const alone = await postWhatsappWebhook(server.baseUrl, aloneEvent);
  assert.equal(alone.status, 200);
  assert.equal(alone.json.intent, 'photo_needs_details');
  assert.match(server.whatsapp.sent[1].text, /Who is the customer, and what is the issue\?/);
  assert.match(server.whatsapp.sent[1].text, /No job was created yet/);
  assertNoPhotoUrls(server.whatsapp.sent[1].text, 'WhatsApp clarify reply');

  const pendingWorkspace = server.brain.exportWorkspace(senderKey);
  assert.equal(pendingWorkspace.jobs.length, 1);
  assert.deepEqual(pendingWorkspace.pendingPhotos, [
    {
      kind: 'image',
      media_id: 'media_img_002',
      availability: 'available',
      receivedAt: FIXED_NOW_ISO,
    },
  ]);
  assertNoPhotoUrls(pendingWorkspace, 'WhatsApp pending workspace');

  const followUp = await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'wa_img_followup_job',
    messageId: 'wa_msg_img_003',
    text: 'JOB: Ada Bello, breaker tripping, high',
  }));
  assert.equal(followUp.status, 200);
  assert.equal(followUp.json.intent, 'job_created');
  assert.match(server.whatsapp.sent[2].text, /Job FF-002 created - status NEW\./);
  assert.match(server.whatsapp.sent[2].text, /^Photos: 1$/m);

  const finalWorkspace = server.brain.exportWorkspace(senderKey);
  assert.equal(finalWorkspace.jobs.length, 2);
  assert.deepEqual(finalWorkspace.jobs[1].photos, [
    {
      kind: 'image',
      media_id: 'media_img_002',
      availability: 'available',
      receivedAt: FIXED_NOW_ISO,
    },
  ]);
  assert.deepEqual(finalWorkspace.pendingPhotos, []);
  assertNoPhotoUrls(finalWorkspace, 'final WhatsApp workspace');

  const statusResult = await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'wa_img_status_final',
    messageId: 'wa_msg_img_004',
    text: 'STATUS FF-002',
  }));
  assert.equal(statusResult.status, 200);
  assert.match(server.whatsapp.sent[3].text, /^Photos: 1$/m);
  assertNoPhotoUrls(server.whatsapp.sent[3].text, 'WhatsApp STATUS reply');

  const turnsText = JSON.stringify(server.turns.recent());
  assert.ok(turnsText.includes('"[photo]"'), 'image-only turn input uses a safe marker');
  assertNoPhotoUrls(turnsText, 'WhatsApp turns');
  const turnsResponse = await (await fetch(server.url('/api/turns'))).text();
  assertNoPhotoUrls(turnsResponse, '/api/turns');
});

test('WhatsApp unavailable photos still create a job from the caption and are counted honestly in STATUS/LIST/DONE', async (t) => {
  const server = await withServer(t);
  const senderKey = `whatsapp:+${WHATSAPP_CUSTOMER_A}`;

  const unavailable = buildWhatsappWebhookEvent({
    eventId: 'wa_img_unavailable_caption',
    messageId: 'wa_msg_img_unavail_001',
    parts: [whatsappImagePart({
      caption: 'Mrs Ada brought Camry, brake pads noisy, urgent',
      media_id: 'media_img_unavail_001',
      url: 'https://whatsapp.messages.api.linqapp.com/v1/attachments/media_img_unavail_001/content',
      availability: 'unavailable',
      unavailable_reason: 'timed_out',
    })],
  });
  const created = await postWhatsappWebhook(server.baseUrl, unavailable);
  assert.equal(created.status, 200);
  assert.equal(created.json.intent, 'job_created');
  const createdReply = server.whatsapp.sent[0].text;
  assert.match(createdReply, /^Job FF-001 created - status NEW\./);
  assert.match(createdReply, /Customer: Mrs Ada/);
  assert.match(createdReply, /^Photos: 1 \(1 unavailable\)$/m);
  assert.match(createdReply, /unavailable/);
  assertNoPhotoUrls(createdReply, 'unavailable job reply');

  const workspace = server.brain.exportWorkspace(senderKey);
  assert.deepEqual(workspace.jobs[0].photos, [
    {
      kind: 'image',
      media_id: 'media_img_unavail_001',
      caption: 'Mrs Ada brought Camry, brake pads noisy, urgent',
      availability: 'unavailable',
      receivedAt: FIXED_NOW_ISO,
    },
  ]);
  assert.ok(!JSON.stringify(workspace).includes('timed_out'), 'unavailable_reason is not stored');
  assertNoPhotoUrls(workspace, 'unavailable workspace');

  await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'wa_img_unavailable_status',
    messageId: 'wa_msg_img_unavail_002',
    text: 'STATUS FF-001',
  }));
  assert.match(server.whatsapp.sent[1].text, /^Photos: 1 \(1 unavailable\)$/m);
  assertNoPhotoUrls(server.whatsapp.sent[1].text, 'unavailable STATUS reply');

  await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'wa_img_unavailable_list',
    messageId: 'wa_msg_img_unavail_003',
    text: 'LIST',
  }));
  assert.match(server.whatsapp.sent[2].text, /\| Photos: 1 \(1 unavailable\)$/m);
  assertNoPhotoUrls(server.whatsapp.sent[2].text, 'unavailable LIST reply');

  await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'wa_img_unavailable_quote',
    messageId: 'wa_msg_img_unavail_004',
    text: 'quote 45000 for Mrs Ada',
  }));
  await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'wa_img_unavailable_done',
    messageId: 'wa_msg_img_unavail_005',
    text: 'Mrs Ada job done',
  }));
  const doneReply = server.whatsapp.sent[4].text;
  assert.match(doneReply, /^Completion report - FF-001/);
  assert.match(doneReply, /^Photos: 1 \(1 unavailable\)$/m);
  assertNoPhotoUrls(doneReply, 'unavailable DONE reply');

  // Other unavailable values also keep the job and count as unavailable.
  const timedOut = await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'wa_img_timed_out_caption',
    messageId: 'wa_msg_img_unavail_006',
    parts: [whatsappImagePart({
      caption: 'JOB: Bob Jones, breaker tripping, high',
      media_id: 'media_img_timed_out',
      url: 'https://whatsapp.messages.api.linqapp.com/v1/attachments/media_img_timed_out/content',
      availability: 'timed_out',
    })],
  }));
  assert.equal(timedOut.status, 200);
  assert.equal(timedOut.json.intent, 'job_created');
  assert.match(server.whatsapp.sent[5].text, /^Job FF-002 created - status NEW\./);
  assert.match(server.whatsapp.sent[5].text, /^Photos: 1 \(1 unavailable\)$/m);

  const captureFailed = await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'wa_img_capture_failed_caption',
    messageId: 'wa_msg_img_unavail_007',
    parts: [whatsappImagePart({
      caption: 'JOB: Cara Stone, leaking sink, normal',
      media_id: 'media_img_capture_failed',
      url: 'https://whatsapp.messages.api.linqapp.com/v1/attachments/media_img_capture_failed/content',
      availability: 'capture_failed',
    })],
  }));
  assert.equal(captureFailed.status, 200);
  assert.equal(captureFailed.json.intent, 'job_created');
  assert.match(server.whatsapp.sent[6].text, /^Job FF-003 created - status NEW\./);
  assert.match(server.whatsapp.sent[6].text, /^Photos: 1 \(1 unavailable\)$/m);

  const finalWorkspace = server.brain.exportWorkspace(senderKey);
  assert.equal(finalWorkspace.jobs.length, 3);
  assert.equal(finalWorkspace.jobs[1].photos[0].availability, 'timed_out');
  assert.equal(finalWorkspace.jobs[2].photos[0].availability, 'capture_failed');
  assertNoPhotoUrls(finalWorkspace, 'final unavailable workspace');
  assertNoPhotoUrls(server.turns.recent(), 'unavailable turns');
});

test('WhatsApp unavailable image alone still asks customer/issue and marks the pending photo unavailable', async (t) => {
  const server = await withServer(t);
  const senderKey = `whatsapp:+${WHATSAPP_CUSTOMER_A}`;
  const alone = await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'wa_img_unavailable_alone',
    messageId: 'wa_msg_img_unavail_alone',
    parts: [whatsappImagePart({
      caption: '',
      media_id: 'media_img_unavail_alone',
      url: 'https://whatsapp.messages.api.linqapp.com/v1/attachments/media_img_unavail_alone/content',
      availability: 'unavailable',
    })],
  }));
  assert.equal(alone.status, 200);
  assert.equal(alone.json.intent, 'photo_needs_details');
  assert.match(server.whatsapp.sent[0].text, /unavailable/);
  assert.match(server.whatsapp.sent[0].text, /Who is the customer, and what is the issue\?/);
  assert.match(server.whatsapp.sent[0].text, /No job was created yet/);
  assertNoPhotoUrls(server.whatsapp.sent[0].text, 'unavailable alone reply');

  const workspace = server.brain.exportWorkspace(senderKey);
  assert.deepEqual(workspace.jobs, []);
  assert.deepEqual(workspace.pendingPhotos, [
    {
      kind: 'image',
      media_id: 'media_img_unavail_alone',
      availability: 'unavailable',
      receivedAt: FIXED_NOW_ISO,
    },
  ]);
  assertNoPhotoUrls(workspace, 'unavailable pending workspace');

  const followUp = await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'wa_img_unavailable_alone_attach',
    messageId: 'wa_msg_img_unavail_alone_2',
    text: 'Mrs Ada brought Camry, brake pads noisy, urgent',
  }));
  assert.equal(followUp.status, 200);
  assert.equal(followUp.json.intent, 'job_created');
  assert.match(server.whatsapp.sent[1].text, /^Photos: 1 \(1 unavailable\)$/m);
});

test('WhatsApp ignores non-image media as non-text, never inventing a photo', async (t) => {
  const server = await withServer(t);
  const documentEvent = buildWhatsappWebhookEvent({
    eventId: 'wa_doc_ignored',
    messageId: 'wa_msg_doc_001',
    parts: [
      {
        type: 'media',
        kind: 'document',
        filename: 'invoice.pdf',
        media_id: 'media_doc_001',
        mime_type: 'application/pdf',
        availability: 'available',
        url: 'https://whatsapp.messages.api.linqapp.com/v1/attachments/media_doc_001/content',
      },
    ],
  });
  const documentResult = await postWhatsappWebhook(server.baseUrl, documentEvent);
  assert.equal(documentResult.status, 200);
  assert.deepEqual(documentResult.json, { received: true, ignored: 'non_text_message' });
  assert.equal(server.whatsapp.sent.length, 0);
  assert.equal(server.brain.exportWorkspace(`whatsapp:+${WHATSAPP_CUSTOMER_A}`), null);
});

test('photo metadata sanitizer enforces channel shapes, drops URLs/unknown fields, restores through export/restore, and keeps pending photos per sender', () => {
  const brain = createBrain({ now: fixedNow });
  const staged = brain.respond(SENDER_A, '', {
    photos: [
      {
        kind: 'image',
        media_id: 'wa-1',
        caption: 'cap',
        availability: 'unavailable',
        receivedAt: FIXED_NOW_ISO,
        url: 'https://example.invalid/private-wa.jpg',
        filename: 'private-wa.jpg',
        mime_type: 'image/jpeg',
      },
      {
        id: 'img-1',
        filename: 'photo.jpg',
        mime_type: 'image/jpeg',
        url: 'https://example.invalid/private-imessage.jpg',
        size_bytes: 123,
      },
      {
        id: 'https://evil.invalid/photo.jpg',
        filename: 'bad.jpg',
        mime_type: 'image/png',
      },
    ],
  });
  assert.equal(staged.intent, 'photo_needs_details');
  assert.match(staged.reply, /Photos received \(3, 1 unavailable\) - saved for your next job\./);

  const expectedPhotos = [
    {
      kind: 'image',
      media_id: 'wa-1',
      caption: 'cap',
      availability: 'unavailable',
      receivedAt: FIXED_NOW_ISO,
    },
    { id: 'img-1', filename: 'photo.jpg', mime_type: 'image/jpeg' },
    { filename: 'bad.jpg', mime_type: 'image/png' },
  ];
  const exported = brain.exportWorkspace(SENDER_A);
  assert.deepEqual(exported.pendingPhotos, expectedPhotos);
  assertNoPhotoUrls(exported, 'sanitized export');
  assert.ok(!JSON.stringify(exported).includes('private-'));
  assert.ok(!JSON.stringify(exported).includes('evil.invalid'));

  const restored = createBrain();
  assert.equal(restored.restoreWorkspaces([
    { senderKey: SENDER_A, data: exported },
  ]), 1);
  assert.deepEqual(restored.exportWorkspace(SENDER_A).pendingPhotos, expectedPhotos);

  const created = restored.respond(SENDER_A, 'Mrs Ada brought Camry, brake pads noisy, urgent');
  assert.equal(created.intent, 'job_created');
  assert.match(created.reply, /^Photos: 3 \(1 unavailable\)$/m);
  const afterJob = restored.exportWorkspace(SENDER_A);
  assert.deepEqual(afterJob.jobs[0].photos, expectedPhotos);
  assert.deepEqual(afterJob.pendingPhotos, []);

  const status = restored.respond(SENDER_A, 'STATUS FF-001');
  assert.match(status.reply, /^Photos: 3 \(1 unavailable\)$/m);
  const list = restored.respond(SENDER_A, 'LIST');
  assert.match(list.reply, /\| Photos: 3 \(1 unavailable\)$/m);

  const bobJob = restored.respond(SENDER_B, 'JOB: Bob Jones, breaker tripping, low');
  assert.equal(bobJob.intent, 'job_created');
  assert.ok(!/Photos:/.test(bobJob.reply));
  assert.deepEqual(restored.exportWorkspace(SENDER_B).jobs[0].photos, []);
  const bobStatus = restored.respond(SENDER_B, 'STATUS FF-001');
  assert.match(bobStatus.reply, /^Photos: 0$/m);
});

test('web tester photo count mock supports caption jobs, image-only clarify, and validates photos', async (t) => {
  const server = await withServer(t);

  const page = await (await fetch(server.url('/'))).text();
  assert.ok(page.includes('id="tester-photos"'));
  assert.ok(page.includes('aria-label="Photo count for the next message"'));
  assert.ok(!page.includes('Mock photos'));
  assert.ok(!page.includes('MOCK PHOTOS'));
  assert.ok(page.includes('Photos: n'));
  assert.ok(!page.includes('__SMS_'));

  const clarify = await postBrain(server.baseUrl, {
    sender: 'image-demo',
    message: '',
    photos: 1,
  });
  assert.equal(clarify.status, 200);
  assert.equal(clarify.json.intent, 'photo_needs_details');
  assert.match(clarify.json.reply, /Who is the customer, and what is the issue\?/);

  const job = await postBrain(server.baseUrl, {
    sender: 'image-demo',
    message: 'Mrs Ada brought Camry, brake pads noisy, urgent',
    photos: 0,
  });
  assert.equal(job.status, 200);
  assert.equal(job.json.intent, 'job_created');
  assert.equal(job.json.ticketId, 'FF-001');
  assert.match(job.json.reply, /^Photos: 1$/m);

  const workspace = server.brain.exportWorkspace('web:image-demo');
  assert.deepEqual(workspace.jobs[0].photos, [
    { id: 'web-photo-1', filename: 'mock-photo.jpg', mime_type: 'image/jpeg' },
  ]);
  assert.deepEqual(workspace.pendingPhotos, []);
  assertNoPhotoUrls(workspace, 'web workspace');

  const status = await postBrain(server.baseUrl, {
    sender: 'image-demo',
    message: 'STATUS FF-001',
  });
  assert.match(status.json.reply, /^Photos: 1$/m);

  const list = await postBrain(server.baseUrl, {
    sender: 'image-demo',
    message: 'LIST',
  });
  assert.match(list.json.reply, /\| Photos: 1$/m);

  const noPhotoCommand = await postBrain(server.baseUrl, {
    sender: 'image-demo',
    message: 'LIST',
    photos: 0,
  });
  assert.equal(noPhotoCommand.status, 200);

  for (const badPhotos of [-1, 5, 1.5, '1', true]) {
    const invalid = await postBrain(server.baseUrl, {
      sender: 'image-demo',
      message: 'START',
      photos: badPhotos,
    });
    assert.equal(invalid.status, 400, `photos ${JSON.stringify(badPhotos)} should be rejected`);
    assert.equal(invalid.json.error, 'invalid_photos');
  }

  const turns = server.turns.recent();
  assert.ok(turns.some((turn) => turn.input === '[photo]'));
  assertNoPhotoUrls(turns, 'web turns');
});
