import assert from 'node:assert/strict';
import test from 'node:test';
import { createBrain, VOICE_PREVIEW_TTL_MS } from '../src/brain.js';
import { readConfig } from '../src/config.js';
import { extractMessageReceived } from '../src/linq.js';
import {
  createGroqTranscriber,
  downloadAudioFromUrl,
  getAudioSources,
  GROQ_MODEL,
  GROQ_PROMPT,
  GROQ_TRANSCRIPTION_URL,
  MAX_AUDIO_BYTES,
} from '../src/voice.js';
import { extractWhatsappMessageReceived } from '../src/whatsapp.js';
import {
  SENDER_A,
  SENDER_B,
  WHATSAPP_CUSTOMER_A,
  buildWebhookEvent,
  buildWhatsappWebhookEvent,
  createFakeLinq,
  createFakeWhatsapp,
  postWebhook,
  postWhatsappWebhook,
  startTestServer,
} from './helpers.js';

const TEST_GROQ_KEY = 'offline-fake-groq-api-key-not-real';
const TEST_WHATSAPP_API_KEY = 'offline-fake-whatsapp-api-key-not-real';
const WHATSAPP_AUDIO_URL = 'https://whatsapp.messages.api.linqapp.com/v1/attachments/media_audio_001/content?token=private-wa-token';
const IMESSAGE_AUDIO_URL = 'https://cdn.linqapp.com/attachments/secret-voice-note.m4a?token=private-imessage-token';
const AUDIO_BYTES = Buffer.from('offline-fake-m4a-audio-bytes-not-real-media');
const SECRET_AUDIO_NEEDLES = [
  'whatsapp.messages.api.linqapp.com',
  'cdn.linqapp.com',
  'attachments/',
  'private-wa-token',
  'private-imessage-token',
  'secret-voice-note',
  'offline-fake-m4a-audio-bytes-not-real-media',
  TEST_GROQ_KEY,
  TEST_WHATSAPP_API_KEY,
];

function makeClock(iso = '2026-12-16T10:00:00.000Z') {
  let current = new Date(iso);
  const now = () => new Date(current.getTime());
  now.advance = (ms) => {
    current = new Date(current.getTime() + ms);
  };
  return now;
}

function assertNoSecretLeak(value, label) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const needle of SECRET_AUDIO_NEEDLES) {
    assert.ok(!text.includes(needle), `${label} must not contain ${needle}`);
  }
}

function imessageAudioPart(overrides = {}) {
  return {
    type: 'media',
    id: 'audio-im-001',
    filename: 'voice-note.m4a',
    mime_type: 'audio/mp4',
    size_bytes: 12345,
    url: IMESSAGE_AUDIO_URL,
    ...overrides,
  };
}

function imessageAudioEvent({
  eventId = 'evt_voice_001',
  sender = SENDER_A,
  chatId = 'chat_voice_001',
  parts,
} = {}) {
  const event = buildWebhookEvent({ eventId, sender, chatId, text: 'placeholder' });
  event.data.parts = parts || [imessageAudioPart()];
  return event;
}

function whatsappAudioPart(overrides = {}) {
  return {
    type: 'media',
    kind: 'audio',
    media_id: 'media_audio_001',
    url: WHATSAPP_AUDIO_URL,
    availability: 'available',
    mime_type: 'audio/mp4',
    filename: 'secret-wa-voice.m4a',
    byte_size: 43210,
    ...overrides,
  };
}

function whatsappAudioEvent({
  eventId = 'wa_voice_001',
  customer = WHATSAPP_CUSTOMER_A,
  customerKind = 'phone_number',
  chatId = 'wa_chat_voice',
  messageId = `msg_${eventId}`,
  timestamp = '2026-12-16T10:00:00.000Z',
  partOverrides = {},
  parts,
} = {}) {
  return buildWhatsappWebhookEvent({
    eventId,
    customer,
    customerKind,
    chatId,
    messageId,
    timestamp,
    parts: parts || [whatsappAudioPart(partOverrides)],
  });
}

function createVoiceFetch(options = {}) {
  const {
    groqText = () => 'Mrs Ada brought Camry, brake pads noisy, urgent',
    groqStatus = 200,
    groqHandler,
    downloadBytes = AUDIO_BYTES,
    downloadStatus = 200,
    downloadHandler,
  } = options;
  const calls = { groq: [], downloads: [] };

  async function fetchImpl(url, init = {}) {
    const target = String(url);
    if (target === GROQ_TRANSCRIPTION_URL) {
      calls.groq.push({ url: target, init });
      if (groqHandler) return groqHandler({ init, calls });
      if (groqStatus !== 200) {
        return new Response('secret-upstream-body', {
          status: groqStatus,
          headers: { 'Content-Type': 'text/plain' },
        });
      }
      const text = typeof groqText === 'function' ? groqText({ init, calls }) : groqText;
      return new Response(JSON.stringify({ text }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    calls.downloads.push({ url: target, init });
    if (downloadHandler) return downloadHandler({ init, calls, url: target });
    if (downloadStatus !== 200) {
      return new Response('secret-upstream-body', { status: downloadStatus });
    }
    return new Response(downloadBytes, {
      status: 200,
      headers: {
        'Content-Type': 'audio/mp4',
        'Content-Length': String(downloadBytes.length),
      },
    });
  }

  return { fetchImpl, calls };
}

async function withServer(t, overrides = {}) {
  const server = await startTestServer(overrides);
  t.after(() => server.close());
  return server;
}

test('WhatsApp voice note previews via Groq, creates only after YES, stores safe metadata, and keeps turns/STATUS private', async (t) => {
  const clock = makeClock();
  const brain = createBrain({ now: clock });
  const voiceFetch = createVoiceFetch();
  const server = await withServer(t, {
    brain,
    groqApiKey: TEST_GROQ_KEY,
    whatsappApiKey: TEST_WHATSAPP_API_KEY,
    fetchImpl: voiceFetch.fetchImpl,
  });
  const transcript = 'Mrs Ada brought Camry, brake pads noisy, urgent';

  const preview = await postWhatsappWebhook(server.baseUrl, whatsappAudioEvent({
    eventId: 'wa_voice_yes_001',
  }));
  assert.equal(preview.status, 200);
  assert.deepEqual(preview.json, { received: true, duplicate: false, intent: 'voice_preview' });

  assert.equal(voiceFetch.calls.downloads.length, 1);
  assert.equal(voiceFetch.calls.downloads[0].url, WHATSAPP_AUDIO_URL);
  assert.equal(voiceFetch.calls.downloads[0].init.method, 'GET');
  assert.equal(voiceFetch.calls.downloads[0].init.redirect, 'error');
  assert.equal(
    voiceFetch.calls.downloads[0].init.headers.Authorization,
    `Bearer ${TEST_WHATSAPP_API_KEY}`,
  );

  assert.equal(voiceFetch.calls.groq.length, 1);
  const groqCall = voiceFetch.calls.groq[0];
  assert.equal(groqCall.url, 'https://api.groq.com/openai/v1/audio/transcriptions');
  assert.equal(groqCall.init.method, 'POST');
  assert.equal(groqCall.init.headers.Authorization, `Bearer ${TEST_GROQ_KEY}`);
  assert.equal(groqCall.init.redirect, 'error');
  assert.ok(groqCall.init.signal instanceof AbortSignal);
  const form = groqCall.init.body;
  assert.ok(form instanceof FormData);
  assert.equal(form.get('model'), GROQ_MODEL);
  assert.equal(form.get('model'), 'whisper-large-v3-turbo');
  assert.equal(form.get('temperature'), '0');
  assert.equal(form.get('language'), 'en');
  const prompt = form.get('prompt');
  for (const term of [
    'Nigerian English',
    'mechanic workshop',
    'job names',
    'car models',
    'brake pads',
    'gearbox',
    'alternator',
    'radiator',
    'shock absorber',
    'naira amounts',
  ]) {
    assert.ok(prompt.includes(term), `Groq prompt should include ${term}`);
  }
  const file = form.get('file');
  assert.ok(file instanceof Blob);
  assert.equal(file.type, 'audio/mp4');
  assert.equal(file.name, 'secret-wa-voice.m4a');

  const previewReply = server.whatsapp.sent[0].text;
  assert.ok(previewReply.includes(`Voice note transcript: "${transcript}"`));
  assert.ok(previewReply.includes('Preview only - nothing has been saved yet.'));
  assert.ok(previewReply.includes('Customer: Mrs Ada'));
  assert.ok(previewReply.includes('Issue: Camry, brake pads noisy'));
  assert.ok(previewReply.includes('Reply YES to save, or NO to cancel.'));
  assert.ok(previewReply.includes('10 minutes'));

  // Nothing in jobs/ticket/currency changed before YES; only the pending preview exists.
  const pendingWorkspace = server.brain.exportWorkspace(`whatsapp:+${WHATSAPP_CUSTOMER_A}`);
  assert.deepEqual(pendingWorkspace.jobs, []);
  assert.equal(pendingWorkspace.nextTicket, 1);
  assert.equal(pendingWorkspace.currency, null);
  assert.equal(pendingWorkspace.pendingVoice.transcript, transcript);
  assert.deepEqual(pendingWorkspace.pendingVoice.metadata, {
    kind: 'audio',
    media_id: 'media_audio_001',
    availability: 'available',
    receivedAt: pendingWorkspace.pendingVoice.metadata.receivedAt,
  });
  assert.ok(!Number.isNaN(Date.parse(pendingWorkspace.pendingVoice.metadata.receivedAt)));
  assertNoSecretLeak(pendingWorkspace, 'pending workspace');
  assert.ok(!JSON.stringify(pendingWorkspace).includes('secret-wa-voice.m4a'));

  // Turns and /api/turns contain the marker only, never the transcript or secrets.
  const turnsBeforeYes = await (await fetch(server.url('/api/turns'))).json();
  assert.equal(turnsBeforeYes.count, 1);
  assert.equal(turnsBeforeYes.turns[0].input, '[voice note]');
  assert.equal(turnsBeforeYes.turns[0].intent, 'voice_preview');
  assert.ok(!JSON.stringify(turnsBeforeYes).includes(transcript), 'turns must not store the transcript');
  assertNoSecretLeak(turnsBeforeYes, 'turns before YES');
  assert.ok(!JSON.stringify(server.turns.recent()).includes('secret-upstream-body'));

  // YES applies the pending transcript through the normal brain, creating the job once.
  const yes = await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'wa_voice_yes_yes',
    chatId: 'wa_chat_voice',
    text: 'YES',
  }));
  assert.equal(yes.status, 200);
  assert.equal(yes.json.intent, 'job_created');
  assert.equal(voiceFetch.calls.groq.length, 1, 'YES must not re-download or re-transcribe');
  assert.equal(voiceFetch.calls.downloads.length, 1);
  assert.equal(server.whatsapp.sent.length, 2);
  assert.match(server.whatsapp.sent[1].text, /^Job FF-001 created - status NEW\./m);
  assert.match(server.whatsapp.sent[1].text, /^Customer: Mrs Ada$/m);
  assert.match(server.whatsapp.sent[1].text, /^Issue: Camry, brake pads noisy$/m);

  const workspace = server.brain.exportWorkspace(`whatsapp:+${WHATSAPP_CUSTOMER_A}`);
  assert.equal(workspace.jobs.length, 1);
  assert.equal(workspace.pendingVoice, null);
  assert.equal(workspace.pendingPhotos.length, 0);
  assert.equal(workspace.jobs[0].id, 'FF-001');
  assert.equal(workspace.jobs[0].status, 'NEW');
  assert.equal(workspace.jobs[0].customer, 'Mrs Ada');
  assert.equal(workspace.jobs[0].issue, 'Camry, brake pads noisy');
  assert.deepEqual(workspace.jobs[0].voiceNotes, [{
    kind: 'audio',
    media_id: 'media_audio_001',
    availability: 'available',
    receivedAt: pendingWorkspace.pendingVoice.metadata.receivedAt,
  }]);
  assert.ok(!JSON.stringify(workspace).includes(transcript), 'transcript is cleared after YES');
  assert.ok(!JSON.stringify(workspace).includes('secret-wa-voice.m4a'));
  assertNoSecretLeak(workspace, 'workspace after YES');

  const turnsAfterYes = await (await fetch(server.url('/api/turns'))).json();
  assert.equal(turnsAfterYes.count, 2);
  assert.equal(turnsAfterYes.turns[1].input, 'YES');
  assert.equal(turnsAfterYes.turns[1].intent, 'job_created');
  assert.ok(!JSON.stringify(turnsAfterYes).includes(transcript));
  assertNoSecretLeak(turnsAfterYes, 'turns after YES');

  const status = await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'wa_voice_yes_status',
    chatId: 'wa_chat_voice',
    text: 'STATUS FF-001',
  }));
  assert.equal(status.json.intent, 'status');
  const statusReply = server.whatsapp.sent[2].text;
  assert.ok(statusReply.includes('FF-001 | Status: NEW'));
  assert.ok(statusReply.includes('Customer: Mrs Ada'));
  assert.ok(!statusReply.includes(transcript));
  assertNoSecretLeak(statusReply, 'STATUS reply');
  assert.ok(!JSON.stringify(server.turns.recent()).includes(transcript));
});

test('WhatsApp voice NO cancels without creating a job, and a later YES cannot resurrect it', async (t) => {
  const voiceFetch = createVoiceFetch();
  const server = await withServer(t, {
    groqApiKey: TEST_GROQ_KEY,
    whatsappApiKey: TEST_WHATSAPP_API_KEY,
    fetchImpl: voiceFetch.fetchImpl,
  });

  const preview = await postWhatsappWebhook(server.baseUrl, whatsappAudioEvent({
    eventId: 'wa_voice_no_001',
  }));
  assert.equal(preview.json.intent, 'voice_preview');
  const senderKey = `whatsapp:+${WHATSAPP_CUSTOMER_A}`;
  assert.equal(server.brain.exportWorkspace(senderKey).pendingVoice.transcript,
    'Mrs Ada brought Camry, brake pads noisy, urgent');

  const no = await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'wa_voice_no_no',
    chatId: 'wa_chat_voice',
    text: 'NO',
  }));
  assert.equal(no.status, 200);
  assert.equal(no.json.intent, 'voice_cancelled');
  assert.match(server.whatsapp.sent[1].text, /Canceled - nothing was saved\./);

  const workspace = server.brain.exportWorkspace(senderKey);
  assert.deepEqual(workspace.jobs, []);
  assert.equal(workspace.nextTicket, 1);
  assert.equal(workspace.pendingVoice, null);

  const laterYes = await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'wa_voice_no_later_yes',
    chatId: 'wa_chat_voice',
    text: 'YES',
  }));
  assert.equal(laterYes.status, 200);
  assert.notEqual(laterYes.json.intent, 'job_created');
  assert.deepEqual(server.brain.exportWorkspace(senderKey).jobs, []);
  assert.equal(server.brain.exportWorkspace(senderKey).pendingVoice, null);
  assert.equal(voiceFetch.calls.groq.length, 1);

  const turns = await (await fetch(server.url('/api/turns'))).json();
  assert.equal(turns.turns[0].input, '[voice note]');
  assert.ok(!JSON.stringify(turns).includes('Mrs Ada brought Camry'));
  assertNoSecretLeak(turns, 'cancelled turns');
});

test('voice previews expire after 10 minutes and require a resend; a fresh voice note replaces the old preview', async (t) => {
  const clock = makeClock();
  const brain = createBrain({ now: clock });
  let currentTranscript = 'Mrs Ada brought Camry, brake pads noisy, urgent';
  const transcripts = [
    'Mrs Ada brought Camry, brake pads noisy, urgent',
    'Mr Bola brought Corolla, alternator faulty, high',
  ];
  const voiceFetch = createVoiceFetch({
    groqText: () => currentTranscript,
  });
  const server = await withServer(t, {
    brain,
    groqApiKey: TEST_GROQ_KEY,
    whatsappApiKey: TEST_WHATSAPP_API_KEY,
    fetchImpl: voiceFetch.fetchImpl,
  });
  const senderKey = `whatsapp:+${WHATSAPP_CUSTOMER_A}`;

  const first = await postWhatsappWebhook(server.baseUrl, whatsappAudioEvent({
    eventId: 'wa_voice_exp_001',
  }));
  assert.equal(first.json.intent, 'voice_preview');
  const pending = server.brain.exportWorkspace(senderKey).pendingVoice;
  assert.equal(Date.parse(pending.expiresAt) - Date.parse(pending.createdAt), VOICE_PREVIEW_TTL_MS);
  assert.equal(VOICE_PREVIEW_TTL_MS, 10 * 60 * 1000);

  clock.advance(VOICE_PREVIEW_TTL_MS + 1000);
  const expired = await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'wa_voice_exp_yes',
    chatId: 'wa_chat_voice',
    text: 'YES',
  }));
  assert.equal(expired.status, 200);
  assert.equal(expired.json.intent, 'voice_expired');
  assert.match(server.whatsapp.sent[1].text, /expired after 10 minutes/i);
  assert.match(server.whatsapp.sent[1].text, /nothing was saved/i);
  assert.match(server.whatsapp.sent[1].text, /resend the voice note/i);
  const expiredWorkspace = server.brain.exportWorkspace(senderKey);
  assert.deepEqual(expiredWorkspace.jobs, []);
  assert.equal(expiredWorkspace.nextTicket, 1);
  assert.equal(expiredWorkspace.pendingVoice, null);

  // A new voice note replaces the prior pending note before YES.
  currentTranscript = transcripts[0];
  const firstReplacement = await postWhatsappWebhook(server.baseUrl, whatsappAudioEvent({
    eventId: 'wa_voice_replace_001',
  }));
  assert.equal(firstReplacement.json.intent, 'voice_preview');
  assert.equal(server.brain.exportWorkspace(senderKey).pendingVoice.transcript, transcripts[0]);

  currentTranscript = transcripts[1];
  const secondReplacement = await postWhatsappWebhook(server.baseUrl, whatsappAudioEvent({
    eventId: 'wa_voice_replace_002',
  }));
  assert.equal(secondReplacement.json.intent, 'voice_preview');
  const replacedPending = server.brain.exportWorkspace(senderKey).pendingVoice;
  assert.equal(replacedPending.transcript, transcripts[1]);
  assert.ok(server.whatsapp.sent[3].text.includes(`Voice note transcript: "${transcripts[1]}"`));
  assert.ok(!server.whatsapp.sent[3].text.includes(transcripts[0]));

  const yes = await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'wa_voice_replace_yes',
    chatId: 'wa_chat_voice',
    text: 'YES',
  }));
  assert.equal(yes.json.intent, 'job_created');
  const workspace = server.brain.exportWorkspace(senderKey);
  assert.equal(workspace.jobs.length, 1);
  assert.equal(workspace.jobs[0].customer, 'Mr Bola');
  assert.equal(workspace.jobs[0].issue, 'Corolla, alternator faulty');
  assert.equal(workspace.pendingVoice, null);

  // Expired preview is rejected again if the clock advanced after the replacement flow.
  const freshPreview = await postWhatsappWebhook(server.baseUrl, whatsappAudioEvent({
    eventId: 'wa_voice_exp_resend',
  }));
  assert.equal(freshPreview.json.intent, 'voice_preview');
  clock.advance(VOICE_PREVIEW_TTL_MS + 1);
  const expiredAgain = await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'wa_voice_exp_yes_2',
    chatId: 'wa_chat_voice',
    text: 'YES',
  }));
  assert.equal(expiredAgain.json.intent, 'voice_expired');
  assert.equal(server.brain.exportWorkspace(senderKey).jobs.length, 1);
});

test('iMessage audio downloads without an API key, previews first, and saves only id, filename, and mime_type after YES', async (t) => {
  const voiceFetch = createVoiceFetch({
    groqText: 'Ada Bello brought Corolla brake pads noisy',
  });
  const server = await withServer(t, {
    groqApiKey: TEST_GROQ_KEY,
    whatsappApiKey: TEST_WHATSAPP_API_KEY,
    fetchImpl: voiceFetch.fetchImpl,
  });

  const preview = await postWebhook(server.baseUrl, imessageAudioEvent({
    eventId: 'evt_voice_im_001',
    sender: SENDER_A,
  }));
  assert.equal(preview.status, 200);
  assert.deepEqual(preview.json, { received: true, duplicate: false, intent: 'voice_preview' });

  assert.equal(voiceFetch.calls.downloads.length, 1);
  assert.equal(voiceFetch.calls.downloads[0].url, IMESSAGE_AUDIO_URL);
  assert.equal(voiceFetch.calls.downloads[0].init.method, 'GET');
  assert.equal(voiceFetch.calls.downloads[0].init.redirect, 'error');
  assert.equal('Authorization' in voiceFetch.calls.downloads[0].init.headers, false);
  assert.equal(voiceFetch.calls.groq.length, 1);
  assert.equal(voiceFetch.calls.groq[0].init.body.get('file').type, 'audio/mp4');
  assert.equal(voiceFetch.calls.groq[0].init.body.get('file').name, 'voice-note.m4a');

  const previewReply = server.linq.sent[0].text;
  assert.ok(previewReply.includes('Voice note transcript: "Ada Bello brought Corolla brake pads noisy"'));
  assert.ok(previewReply.includes('Preview only - nothing has been saved yet.'));
  assert.ok(previewReply.includes('Customer: Ada Bello'));
  assert.ok(previewReply.includes('Issue: Corolla brake pads noisy'));
  assert.ok(previewReply.includes('Urgency: normal'));
  assert.ok(server.brain.exportWorkspace(SENDER_A).jobs.length === 0);
  assert.deepEqual(server.brain.exportWorkspace(SENDER_A).pendingVoice.metadata, {
    id: 'audio-im-001',
    filename: 'voice-note.m4a',
    mime_type: 'audio/mp4',
  });

  const previewTurn = server.turns.recent()[0];
  assert.equal(previewTurn.channel, 'sms');
  assert.equal(previewTurn.input, '[voice note]');
  assert.ok(!previewTurn.reply.includes('Ada Bello brought Corolla'));
  assertNoSecretLeak(server.turns.recent(), 'iMessage preview turns');
  const pendingWorkspace = server.brain.exportWorkspace(SENDER_A);
  assertNoSecretLeak(pendingWorkspace, 'iMessage pending workspace');

  const yes = await postWebhook(server.baseUrl, buildWebhookEvent({
    eventId: 'evt_voice_im_yes',
    sender: SENDER_A,
    chatId: 'chat_voice_001',
    text: 'YES',
  }));
  assert.equal(yes.status, 200);
  assert.equal(yes.json.intent, 'job_created');
  assert.match(server.linq.sent[1].text, /^Job FF-001 created - status NEW\./m);
  assert.match(server.linq.sent[1].text, /^Customer: Ada Bello$/m);
  assert.match(server.linq.sent[1].text, /^Issue: Corolla brake pads noisy$/m);
  assert.equal(voiceFetch.calls.groq.length, 1, 'YES must reuse the pending transcript');

  const workspace = server.brain.exportWorkspace(SENDER_A);
  assert.equal(workspace.pendingVoice, null);
  assert.equal(workspace.jobs.length, 1);
  assert.deepEqual(workspace.jobs[0].voiceNotes, [{
    id: 'audio-im-001',
    filename: 'voice-note.m4a',
    mime_type: 'audio/mp4',
  }]);
  assert.ok(!JSON.stringify(workspace).includes('size_bytes'));
  assert.ok(!JSON.stringify(workspace).includes('12345'));
  assertNoSecretLeak(workspace, 'iMessage workspace after YES');
  assertNoSecretLeak(server.linq.sent[1].text, 'iMessage YES reply');

  const status = await postWebhook(server.baseUrl, buildWebhookEvent({
    eventId: 'evt_voice_im_status',
    sender: SENDER_A,
    chatId: 'chat_voice_001',
    text: 'STATUS FF-001',
  }));
  assert.equal(status.json.intent, 'status');
  assert.ok(server.linq.sent[2].text.includes('FF-001 | Status: NEW'));
  assert.ok(!server.linq.sent[2].text.includes('Ada Bello brought Corolla'));
  assertNoSecretLeak(server.linq.sent[2].text, 'iMessage STATUS reply');

  const turnsJson = await (await fetch(server.url('/api/turns'))).json();
  assert.equal(turnsJson.turns[0].input, '[voice note]');
  assert.equal(turnsJson.turns[1].input, 'YES');
  assert.equal(turnsJson.turns[2].input, 'STATUS FF-001');
  assert.ok(!JSON.stringify(turnsJson).includes('Ada Bello brought Corolla'));
  assertNoSecretLeak(turnsJson, 'iMessage /api/turns');
});

test('audio extraction keeps safe metadata only, drops URLs from serialization, and exposes transient downloads separately', () => {
  const imessageEvent = imessageAudioEvent({ eventId: 'evt_voice_extract_im' });
  const imessage = extractMessageReceived(imessageEvent);
  assert.deepEqual(imessage.audio, [{
    id: 'audio-im-001',
    filename: 'voice-note.m4a',
    mime_type: 'audio/mp4',
  }]);
  assertNoSecretLeak(imessage, 'extracted iMessage audio');
  assert.equal(JSON.stringify(imessage).includes('cdn.linqapp.com'), false);
  assert.equal(getAudioSources(imessage)[0].url, IMESSAGE_AUDIO_URL);
  assert.equal(getAudioSources(imessage)[0].filename, 'voice-note.m4a');
  assert.equal(getAudioSources(imessage)[0].mimeType, 'audio/mp4');

  // m4a filename alone is recognized as audio even without a MIME value.
  const m4aOnly = extractMessageReceived(imessageAudioEvent({
    parts: [{
      type: 'media',
      id: 'audio-m4a-002',
      filename: 'CLIP.M4A',
      url: IMESSAGE_AUDIO_URL,
    }],
  }));
  assert.deepEqual(m4aOnly.audio, [{ id: 'audio-m4a-002', filename: 'CLIP.M4A' }]);
  assert.equal(getAudioSources(m4aOnly)[0].mimeType, '');

  // Non-audio media remains ignored.
  const document = extractMessageReceived(imessageAudioEvent({
    parts: [{
      type: 'media',
      id: 'doc-ignored',
      filename: 'invoice.pdf',
      mime_type: 'application/pdf',
      url: 'https://cdn.linqapp.com/attachments/doc.pdf',
    }],
  }));
  assert.equal(document.audio, undefined);

  const waEvent = whatsappAudioEvent({
    eventId: 'wa_voice_extract',
    partOverrides: { availability: 'unavailable' },
  });
  const wa = extractWhatsappMessageReceived(waEvent, { receivedAt: '2026-12-16T10:00:00.000Z' });
  assert.deepEqual(wa.audio, [{
    kind: 'audio',
    media_id: 'media_audio_001',
    availability: 'unavailable',
    receivedAt: '2026-12-16T10:00:00.000Z',
  }]);
  assert.equal(JSON.stringify(wa).includes('whatsapp.messages.api.linqapp.com'), false);
  assert.equal(JSON.stringify(wa).includes('secret-wa-voice.m4a'), false);
  assert.equal(getAudioSources(wa)[0].url, WHATSAPP_AUDIO_URL);
  assert.equal(getAudioSources(wa)[0].filename, 'secret-wa-voice.m4a');

  // Non-documented arbitrary audio part shape stays ignored.
  const arbitrary = buildWhatsappWebhookEvent({
    eventId: 'wa_voice_bad_shape',
    parts: [{ type: 'audio', url: WHATSAPP_AUDIO_URL, mime_type: 'audio/mp4' }],
  });
  assert.equal(extractWhatsappMessageReceived(arbitrary).audio, undefined);
});

test('unavailable WhatsApp audio is honest, never downloads, creates no job, and asks the shop to type it', async (t) => {
  const voiceFetch = createVoiceFetch();
  const server = await withServer(t, {
    groqApiKey: TEST_GROQ_KEY,
    whatsappApiKey: TEST_WHATSAPP_API_KEY,
    fetchImpl: voiceFetch.fetchImpl,
  });

  for (const [eventId, partOverrides] of [
    ['wa_voice_unavail_001', { availability: 'unavailable' }],
    ['wa_voice_unavail_002', { availability: 'timed_out' }],
    ['wa_voice_unavail_003', { availability: undefined, unavailable_reason: 'capture_failed' }],
  ]) {
    const result = await postWhatsappWebhook(server.baseUrl, whatsappAudioEvent({
      eventId,
      partOverrides,
    }));
    assert.equal(result.status, 200);
    assert.deepEqual(result.json, { received: true, duplicate: false, intent: 'voice_unavailable' });
  }

  assert.equal(voiceFetch.calls.downloads.length, 0, 'unavailable audio must not be downloaded');
  assert.equal(voiceFetch.calls.groq.length, 0);
  assert.equal(server.whatsapp.sent.length, 3);
  for (const sent of server.whatsapp.sent) {
    assert.match(sent.text, /audio was unavailable, so nothing was saved/i);
    assert.match(sent.text, /Please type the job details instead/i);
    assertNoSecretLeak(sent.text, 'unavailable reply');
  }
  const senderKey = `whatsapp:+${WHATSAPP_CUSTOMER_A}`;
  const workspace = server.brain.exportWorkspace(senderKey);
  assert.equal(workspace, null, 'no workspace or job is created for unavailable audio');
  const turns = await (await fetch(server.url('/api/turns'))).json();
  assert.equal(turns.count, 3);
  assert.ok(turns.turns.every((turn) => turn.input === '[voice note]'));
  assert.ok(turns.turns.every((turn) => turn.intent === 'voice_unavailable'));
  assertNoSecretLeak(turns, 'unavailable turns');
});

test('Groq no-key, 429, server error, timeout, empty transcript, and missing download fail honestly without inventing a job', async (t) => {
  // No key: no download and no Groq call, honest ask to type it.
  {
    const voiceFetch = createVoiceFetch();
    const server = await withServer(t, {
      groqApiKey: '',
      whatsappApiKey: TEST_WHATSAPP_API_KEY,
      fetchImpl: voiceFetch.fetchImpl,
    });
    const result = await postWhatsappWebhook(server.baseUrl, whatsappAudioEvent({
      eventId: 'wa_voice_nokey_001',
    }));
    assert.equal(result.status, 200);
    assert.equal(result.json.intent, 'voice_transcription_failed');
    assert.equal(voiceFetch.calls.downloads.length, 0);
    assert.equal(voiceFetch.calls.groq.length, 0);
    assert.match(server.whatsapp.sent[0].text, /Voice transcription is not available right now, so nothing was saved\./);
    assert.match(server.whatsapp.sent[0].text, /Please type the job details instead/);
    assertNoSecretLeak(server.whatsapp.sent[0].text, 'no-key reply');
    assert.equal(server.brain.exportWorkspace(`whatsapp:+${WHATSAPP_CUSTOMER_A}`), null);

    const health = await (await fetch(server.url('/api/health'))).json();
    assert.deepEqual(health.transcription, { configured: false });
    assert.ok(!JSON.stringify(health).includes(TEST_GROQ_KEY));
  }

  // Configured key: 429, 500, empty transcript, and timeout all ask to type it.
  const failureCases = [
    {
      eventId: 'wa_voice_429',
      options: {
        groqHandler: () => new Response('secret-upstream-body', {
          status: 429,
          headers: { 'Content-Type': 'text/plain' },
        }),
      },
      replyPattern: /couldn't transcribe that voice note right now, so nothing was saved\./i,
    },
    {
      eventId: 'wa_voice_500',
      options: {
        groqHandler: () => new Response('secret-upstream-body', { status: 500 }),
      },
      replyPattern: /couldn't transcribe that voice note right now, so nothing was saved\./i,
    },
    {
      eventId: 'wa_voice_empty',
      options: { groqText: '   ' },
      replyPattern: /couldn't transcribe that voice note right now, so nothing was saved\./i,
    },
    {
      eventId: 'wa_voice_timeout',
      options: {
        groqHandler: () => {
          const error = new Error('simulated timeout');
          error.name = 'TimeoutError';
          throw error;
        },
      },
      replyPattern: /couldn't transcribe that voice note right now, so nothing was saved\./i,
    },
  ];

  for (const failure of failureCases) {
    const voiceFetch = createVoiceFetch(failure.options);
    const server = await withServer(t, {
      groqApiKey: TEST_GROQ_KEY,
      whatsappApiKey: TEST_WHATSAPP_API_KEY,
      fetchImpl: voiceFetch.fetchImpl,
    });
    const result = await postWhatsappWebhook(server.baseUrl, whatsappAudioEvent({
      eventId: failure.eventId,
    }));
    assert.equal(result.status, 200, failure.eventId);
    assert.equal(result.json.intent, 'voice_transcription_failed', failure.eventId);
    assert.equal(voiceFetch.calls.downloads.length, 1, failure.eventId);
    assert.equal(voiceFetch.calls.groq.length, 1, failure.eventId);
    assert.match(server.whatsapp.sent[0].text, failure.replyPattern, failure.eventId);
    assert.match(server.whatsapp.sent[0].text, /Please type the job details instead/, failure.eventId);
    assertNoSecretLeak(server.whatsapp.sent[0].text, `${failure.eventId} reply`);
    assert.ok(!server.whatsapp.sent[0].text.includes('secret-upstream-body'));
    assert.equal(server.brain.exportWorkspace(`whatsapp:+${WHATSAPP_CUSTOMER_A}`), null, failure.eventId);
    assert.equal(server.whatsapp.sent.length, 1, failure.eventId);
  }

  // Health reports configured true with a key, without leaking it.
  {
    const voiceFetch = createVoiceFetch();
    const server = await withServer(t, {
      groqApiKey: TEST_GROQ_KEY,
      whatsappApiKey: TEST_WHATSAPP_API_KEY,
      fetchImpl: voiceFetch.fetchImpl,
    });
    const health = await (await fetch(server.url('/api/health'))).json();
    assert.deepEqual(health.transcription, { configured: true });
    assert.ok(!JSON.stringify(health).includes(TEST_GROQ_KEY));
    assert.deepEqual(Object.keys(health.integrations).sort(), [
      'linqApiTokenConfigured',
      'linqBotNumberFilterConfigured',
      'linqSmsNumberConfigured',
      'linqWebhookSecretConfigured',
    ]);
  }
});

test('audio download enforces trusted origins, no redirects, Bearer only for WhatsApp, no redirect following, and 10 MB cap', async (t) => {
  const clock = makeClock();
  const brain = createBrain({ now: clock });

  // Untrusted WhatsApp URL must not trigger fetch at all.
  {
    const voiceFetch = createVoiceFetch();
    const server = await withServer(t, {
      brain,
      groqApiKey: TEST_GROQ_KEY,
      whatsappApiKey: TEST_WHATSAPP_API_KEY,
      fetchImpl: voiceFetch.fetchImpl,
    });
    const result = await postWhatsappWebhook(server.baseUrl, whatsappAudioEvent({
      eventId: 'wa_voice_untrusted',
      partOverrides: { url: 'https://evil.invalid/audio.m4a' },
    }));
    assert.equal(result.json.intent, 'voice_unavailable');
    assert.equal(voiceFetch.calls.downloads.length, 0);
    assert.equal(voiceFetch.calls.groq.length, 0);
    assert.match(server.whatsapp.sent[0].text, /Please type the job details instead/);
    assertNoSecretLeak(server.whatsapp.sent[0].text, 'untrusted reply');
    assert.equal(server.brain.exportWorkspace(`whatsapp:+${WHATSAPP_CUSTOMER_A}`), null);
  }

  // Trusted URL that redirects is rejected, never followed, and never reaches Groq.
  {
    const voiceFetch = createVoiceFetch({
      downloadHandler: () => new Response(null, {
        status: 302,
        headers: { Location: 'https://evil.invalid/steal' },
      }),
    });
    const server = await withServer(t, {
      brain: createBrain({ now: makeClock() }),
      groqApiKey: TEST_GROQ_KEY,
      whatsappApiKey: TEST_WHATSAPP_API_KEY,
      fetchImpl: voiceFetch.fetchImpl,
    });
    const result = await postWhatsappWebhook(server.baseUrl, whatsappAudioEvent({
      eventId: 'wa_voice_redirect',
    }));
    assert.equal(result.json.intent, 'voice_unavailable');
    assert.equal(voiceFetch.calls.downloads.length, 1);
    assert.equal(voiceFetch.calls.downloads[0].init.redirect, 'error');
    assert.equal(voiceFetch.calls.groq.length, 0);
    assert.match(server.whatsapp.sent[0].text, /Please type the job details instead/);
    assert.equal(server.brain.exportWorkspace(`whatsapp:+${WHATSAPP_CUSTOMER_A}`), null);
  }

  // iMessage untrusted audio origin and over-limit response are rejected before Groq.
  {
    const voiceFetch = createVoiceFetch();
    const server = await withServer(t, {
      brain: createBrain({ now: makeClock() }),
      groqApiKey: TEST_GROQ_KEY,
      fetchImpl: voiceFetch.fetchImpl,
    });
    const untrusted = await postWebhook(server.baseUrl, imessageAudioEvent({
      eventId: 'evt_voice_untrusted',
      parts: [imessageAudioPart({ url: 'https://evil.invalid/voice.m4a' })],
    }));
    assert.equal(untrusted.status, 200);
    assert.equal(untrusted.json.intent, 'voice_unavailable');
    assert.equal(voiceFetch.calls.downloads.length, 0);
    assert.equal(voiceFetch.calls.groq.length, 0);
    assert.equal(server.brain.exportWorkspace(SENDER_A), null);
  }
  {
    const voiceFetch = createVoiceFetch({
      downloadHandler: () => new Response(AUDIO_BYTES, {
        status: 200,
        headers: { 'Content-Length': String(MAX_AUDIO_BYTES + 1) },
      }),
    });
    const server = await withServer(t, {
      brain: createBrain({ now: makeClock() }),
      groqApiKey: TEST_GROQ_KEY,
      fetchImpl: voiceFetch.fetchImpl,
    });
    const large = await postWebhook(server.baseUrl, imessageAudioEvent({
      eventId: 'evt_voice_large',
    }));
    assert.equal(large.status, 200);
    assert.equal(large.json.intent, 'voice_transcription_failed');
    assert.match(server.linq.sent[0].text, /too large to transcribe \(limit 10 MB\), so nothing was saved/);
    assert.match(server.linq.sent[0].text, /Please type the job details instead/);
    assert.equal(voiceFetch.calls.downloads.length, 1);
    assert.equal(voiceFetch.calls.groq.length, 0);
    assert.equal(server.brain.exportWorkspace(SENDER_A), null);
  }

  // Direct helper assertions: streaming cap, trusted URL validation, and bearer omission.
  const tooLarge = await downloadAudioFromUrl({
    url: 'https://cdn.linqapp.com/audio.m4a',
    trustedOrigins: ['https://cdn.linqapp.com'],
    fetchImpl: async () => new Response(AUDIO_BYTES, { status: 200 }),
    maxBytes: 4,
  });
  assert.deepEqual(tooLarge, { ok: false, error: 'audio_too_large' });

  const untrusted = await downloadAudioFromUrl({
    url: 'http://cdn.linqapp.com/audio.m4a',
    trustedOrigins: ['https://cdn.linqapp.com'],
    fetchImpl: async () => {
      throw new Error('must not fetch');
    },
  });
  assert.deepEqual(untrusted, { ok: false, error: 'untrusted_audio_url' });

  const captured = [];
  const noBearer = await downloadAudioFromUrl({
    url: 'https://cdn.linqapp.com/audio.m4a',
    trustedOrigins: ['https://cdn.linqapp.com'],
    bearerToken: '',
    fetchImpl: async (url, init) => {
      captured.push({ url, init });
      return new Response(AUDIO_BYTES, { status: 200 });
    },
  });
  assert.equal(noBearer.ok, true);
  assert.equal('Authorization' in captured[0].init.headers, false);
  assert.equal(captured[0].init.redirect, 'error');
  assert.ok(captured[0].init.signal instanceof AbortSignal);

  const bearer = [];
  const withBearer = await downloadAudioFromUrl({
    url: 'https://whatsapp.messages.api.linqapp.com/v1/attachments/x/content',
    trustedOrigins: ['https://whatsapp.messages.api.linqapp.com'],
    bearerToken: 'offline-bearer-token',
    fetchImpl: async (url, init) => {
      bearer.push({ url, init });
      return new Response(AUDIO_BYTES, { status: 200 });
    },
  });
  assert.equal(withBearer.ok, true);
  assert.equal(bearer[0].init.headers.Authorization, 'Bearer offline-bearer-token');
});

test('Groq client sends the exact multipart request shape, enforces 10 MB/timeout handling, and never leaks the key', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ text: '  Mrs Ada brought Camry, brake pads noisy, urgent  ' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const transcriber = createGroqTranscriber({
    apiKey: TEST_GROQ_KEY,
    language: 'en',
    fetchImpl,
  });
  assert.equal(transcriber.configured, true);

  const result = await transcriber.transcribe({
    bytes: AUDIO_BYTES,
    filename: 'note.m4a',
    mimeType: 'audio/mp4',
  });
  assert.deepEqual(result, { ok: true, text: 'Mrs Ada brought Camry, brake pads noisy, urgent' });
  assert.equal(calls.length, 1);
  const [{ url, init }] = calls;
  assert.equal(url, GROQ_TRANSCRIPTION_URL);
  assert.equal(url, 'https://api.groq.com/openai/v1/audio/transcriptions');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.Authorization, `Bearer ${TEST_GROQ_KEY}`);
  assert.equal(init.redirect, 'error');
  assert.ok(init.signal instanceof AbortSignal);
  assert.equal(init.body.get('model'), 'whisper-large-v3-turbo');
  assert.equal(init.body.get('temperature'), '0');
  assert.equal(init.body.get('language'), 'en');
  assert.equal(init.body.get('prompt'), GROQ_PROMPT);
  assert.ok(GROQ_PROMPT.includes('Nigerian English'));
  assert.equal(init.body.get('file').name, 'note.m4a');
  assert.equal(init.body.get('file').type, 'audio/mp4');
  assert.equal(Buffer.from(await init.body.get('file').arrayBuffer()).toString('utf8'), AUDIO_BYTES.toString('utf8'));

  // Language override is honored.
  const customCalls = [];
  const custom = createGroqTranscriber({
    apiKey: TEST_GROQ_KEY,
    language: 'pcm',
    fetchImpl: async (target, init) => {
      customCalls.push({ target, init });
      return new Response(JSON.stringify({ text: 'ok' }), { status: 200 });
    },
  });
  await custom.transcribe({ bytes: AUDIO_BYTES });
  assert.equal(customCalls[0].init.body.get('language'), 'pcm');
  assert.equal(customCalls[0].init.body.get('file').name, 'voice-note.m4a');
  assert.equal(customCalls[0].init.body.get('file').type, 'audio/mp4');

  // No key: no fetch, honest not_configured.
  let noKeyFetchCalled = false;
  const noKey = createGroqTranscriber({
    apiKey: '',
    fetchImpl: async () => {
      noKeyFetchCalled = true;
      return new Response('{}', { status: 200 });
    },
  });
  assert.equal(noKey.configured, false);
  assert.deepEqual(await noKey.transcribe({ bytes: AUDIO_BYTES }), {
    ok: false,
    error: 'not_configured',
  });
  assert.equal(noKeyFetchCalled, false);

  // Over 10 MB is rejected before any network call.
  const largeBytes = new Uint8Array(MAX_AUDIO_BYTES + 1);
  assert.deepEqual(await transcriber.transcribe({ bytes: largeBytes }), {
    ok: false,
    error: 'audio_too_large',
  });
  assert.equal(calls.length, 1);

  assert.deepEqual(await transcriber.transcribe({ bytes: new Uint8Array(0) }), {
    ok: false,
    error: 'empty_audio',
  });
  assert.equal(calls.length, 1);

  // Error cases never expose the key or upstream body.
  const failures = [
    [429, { ok: false, error: 'rate_limited', status: 429 }],
    [500, { ok: false, error: 'transcription_error', status: 500 }],
  ];
  for (const [status, expected] of failures) {
    const failing = createGroqTranscriber({
      apiKey: TEST_GROQ_KEY,
      fetchImpl: async () => new Response(`secret-upstream-body ${TEST_GROQ_KEY}`, { status }),
    });
    const failed = await failing.transcribe({ bytes: AUDIO_BYTES });
    assert.deepEqual(failed, expected);
    assert.ok(!JSON.stringify(failed).includes(TEST_GROQ_KEY));
  }

  const empty = createGroqTranscriber({
    apiKey: TEST_GROQ_KEY,
    fetchImpl: async () => new Response(JSON.stringify({ text: '   ' }), { status: 200 }),
  });
  assert.deepEqual(await empty.transcribe({ bytes: AUDIO_BYTES }), {
    ok: false,
    error: 'empty_transcript',
  });

  const timeout = createGroqTranscriber({
    apiKey: TEST_GROQ_KEY,
    fetchImpl: async () => {
      const error = new Error(`network timeout ${TEST_GROQ_KEY}`);
      error.name = 'TimeoutError';
      throw error;
    },
  });
  const timedOut = await timeout.transcribe({ bytes: AUDIO_BYTES });
  assert.deepEqual(timedOut, { ok: false, error: 'timeout' });
  assert.ok(!JSON.stringify(timedOut).includes(TEST_GROQ_KEY));
});

test('unparseable voice transcripts show the transcript, ask customer and issue, and save nothing', async (t) => {
  const transcript = 'um the car is making a funny noise maybe tomorrow';
  const voiceFetch = createVoiceFetch({ groqText: transcript });
  const server = await withServer(t, {
    groqApiKey: TEST_GROQ_KEY,
    whatsappApiKey: TEST_WHATSAPP_API_KEY,
    fetchImpl: voiceFetch.fetchImpl,
  });

  const result = await postWhatsappWebhook(server.baseUrl, whatsappAudioEvent({
    eventId: 'wa_voice_unparseable',
  }));
  assert.equal(result.status, 200);
  assert.deepEqual(result.json, { received: true, duplicate: false, intent: 'voice_unparseable' });
  const reply = server.whatsapp.sent[0].text;
  assert.ok(reply.includes(`Voice note transcript: "${transcript}"`));
  assert.match(reply, /couldn't turn that into a job update, so nothing was saved/i);
  assert.match(reply, /Who is the customer, and what is the issue\?/);
  assert.ok(reply.includes('Mrs Ada brought Camry, brake pads noisy, urgent'));

  const senderKey = `whatsapp:+${WHATSAPP_CUSTOMER_A}`;
  assert.equal(server.brain.exportWorkspace(senderKey), null);
  assert.equal(server.whatsapp.sent.length, 1);
  assert.equal(voiceFetch.calls.groq.length, 1);

  // Privacy: the customer sees the transcript, but turns do not store it.
  const turns = await (await fetch(server.url('/api/turns'))).json();
  assert.equal(turns.count, 1);
  assert.equal(turns.turns[0].input, '[voice note]');
  assert.equal(turns.turns[0].intent, 'voice_unparseable');
  assert.ok(!JSON.stringify(turns).includes(transcript));
  assertNoSecretLeak(turns, 'unparseable turns');

  const yes = await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'wa_voice_unparseable_yes',
    chatId: 'wa_chat_voice',
    text: 'YES',
  }));
  assert.notEqual(yes.json.intent, 'job_created');
  assert.equal(server.brain.exportWorkspace(senderKey), null);
});

test('voice preview/YES paths enforce existing quote, done, and payment guards with no mutation or leaked transcript', async (t) => {
  const clock = makeClock();
  const brain = createBrain({ now: clock });
  let transcript = '';
  const voiceFetch = createVoiceFetch({ groqText: () => transcript });
  const server = await withServer(t, {
    brain,
    groqApiKey: TEST_GROQ_KEY,
    whatsappApiKey: TEST_WHATSAPP_API_KEY,
    fetchImpl: voiceFetch.fetchImpl,
  });
  const senderKey = `whatsapp:+${WHATSAPP_CUSTOMER_A}`;
  const sendText = (eventId, text) => postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId,
    chatId: 'wa_chat_voice',
    text,
  }));
  const sendVoice = (eventId) => postWhatsappWebhook(server.baseUrl, whatsappAudioEvent({ eventId }));

  // Create and quote a job via ordinary text first.
  await sendText('wa_guard_job', 'JOB: Jane Doe, brake pads grinding, high');
  await sendText('wa_guard_quote', 'QUOTE FF-001 250');

  // Voice completion before quote would be blocked only if job NEW; create another NEW job for that guard.
  await sendText('wa_guard_job2', 'JOB: Bob Smith, radiator leaking, low');
  transcript = 'Bob Smith job done';
  const donePreview = await sendVoice('wa_guard_done_preview');
  assert.equal(donePreview.json.intent, 'voice_preview');
  assert.ok(server.whatsapp.sent.at(-1).text.includes(`Voice note transcript: "${transcript}"`));
  assert.ok(server.whatsapp.sent.at(-1).text.includes('Guard applies'));
  assert.ok(server.whatsapp.sent.at(-1).text.includes('no quote'));
  assert.equal(brain.exportWorkspace(senderKey).jobs.find((job) => job.id === 'FF-002').status, 'NEW');
  const doneYes = await sendText('wa_guard_done_yes', 'YES');
  assert.equal(doneYes.json.intent, 'done_needs_quote');
  assert.ok(server.whatsapp.sent.at(-1).text.includes('No completion was recorded.'));
  const afterDoneGuard = brain.exportWorkspace(senderKey).jobs.find((job) => job.id === 'FF-002');
  assert.equal(afterDoneGuard.status, 'NEW');
  assert.equal(afterDoneGuard.history.length, 1);
  assert.equal(afterDoneGuard.voiceNotes, undefined);
  assert.equal(brain.exportWorkspace(senderKey).pendingVoice, null);

  // Finish FF-001 through PAID, then try a voice quote revision: both preview and YES keep the lock.
  await sendText('wa_guard_done', 'DONE FF-001');
  await sendText('wa_guard_paid', 'PAID FF-001');
  const beforeLocked = brain.exportWorkspace(senderKey).jobs.find((job) => job.id === 'FF-001');
  assert.equal(beforeLocked.status, 'PAID');
  assert.equal(beforeLocked.quote.amountCents, 25000);
  const historyLength = beforeLocked.history.length;

  transcript = 'quote 90000 for Jane Doe';
  const lockedPreview = await sendVoice('wa_guard_quote_preview');
  assert.equal(lockedPreview.json.intent, 'voice_preview');
  assert.ok(server.whatsapp.sent.at(-1).text.includes(`Voice note transcript: "${transcript}"`));
  assert.ok(server.whatsapp.sent.at(-1).text.includes('Guard applies'));
  assert.ok(server.whatsapp.sent.at(-1).text.includes('already PAID and closed'));
  const duringLocked = brain.exportWorkspace(senderKey).jobs.find((job) => job.id === 'FF-001');
  assert.equal(duringLocked.status, 'PAID');
  assert.equal(duringLocked.quote.amountCents, 25000);
  assert.equal(duringLocked.history.length, historyLength);
  assert.equal(brain.exportWorkspace(senderKey).pendingVoice.transcript, transcript);

  const lockedYes = await sendText('wa_guard_quote_yes', 'YES');
  assert.equal(lockedYes.json.intent, 'quote_locked');
  assert.ok(server.whatsapp.sent.at(-1).text.includes('already PAID and closed'));
  assert.ok(server.whatsapp.sent.at(-1).text.includes("can't be changed"));
  const afterLocked = brain.exportWorkspace(senderKey).jobs.find((job) => job.id === 'FF-001');
  assert.equal(afterLocked.status, 'PAID');
  assert.equal(afterLocked.quote.amountCents, 25000);
  assert.equal(afterLocked.history.length, historyLength);
  assert.equal(afterLocked.voiceNotes, undefined);
  const workspaceAfterLocked = brain.exportWorkspace(senderKey);
  assert.equal(workspaceAfterLocked.pendingVoice, null);
  assert.ok(!JSON.stringify(workspaceAfterLocked).includes(transcript));

  // Payment before DONE is also guarded on YES.
  await sendText('wa_guard_job3', 'JOB: Clara Obi, alternator dead, normal');
  await sendText('wa_guard_quote3', 'QUOTE FF-003 100');
  transcript = 'Clara Obi paid';
  const paidPreview = await sendVoice('wa_guard_paid_preview');
  assert.equal(paidPreview.json.intent, 'voice_preview');
  assert.ok(server.whatsapp.sent.at(-1).text.includes('Guard applies'));
  assert.ok(server.whatsapp.sent.at(-1).text.includes('not marked DONE'));
  const paidYes = await sendText('wa_guard_paid_yes', 'YES');
  assert.equal(paidYes.json.intent, 'paid_needs_done');
  assert.ok(server.whatsapp.sent.at(-1).text.includes('so no payment was recorded.'));
  const afterPaidGuard = brain.exportWorkspace(senderKey).jobs.find((job) => job.id === 'FF-003');
  assert.equal(afterPaidGuard.status, 'QUOTED');
  assert.equal(afterPaidGuard.paidAt, null);

  const turnsJson = await (await fetch(server.url('/api/turns'))).json();
  const serialized = JSON.stringify(turnsJson);
  assert.ok(!serialized.includes('Bob Smith job done'));
  assert.ok(!serialized.includes('quote 90000 for Jane Doe'));
  assert.ok(!serialized.includes('Clara Obi paid'));
  assertNoSecretLeak(turnsJson, 'guard turns');
  const status = await sendText('wa_guard_status', 'STATUS FF-001');
  assert.equal(status.json.intent, 'status');
  assert.ok(!server.whatsapp.sent.at(-1).text.includes('quote 90000 for Jane Doe'));
  assertNoSecretLeak(server.whatsapp.sent.at(-1).text, 'guard STATUS');
});

test('voice pending previews survive workspace export/restore, sanitize metadata, and stay per sender', () => {
  const clock = makeClock();
  const brain = createBrain({ now: clock });
  const alice = 'whatsapp:+2348012345678';
  const bob = 'whatsapp:+14155550102';

  const stagedAlice = brain.stageVoice(alice, 'Mrs Ada brought Camry, brake pads noisy, urgent', {
    kind: 'audio',
    media_id: 'media_voice_a1',
    availability: 'available',
    receivedAt: '2026-12-16T10:00:00.000Z',
    url: 'https://whatsapp.messages.api.linqapp.com/v1/attachments/secret/content',
    filename: 'private.m4a',
    mime_type: 'audio/mp4',
    bytes: 'private-audio-bytes',
  });
  assert.equal(stagedAlice.intent, 'voice_preview');
  assert.equal(stagedAlice.expiresAt, '2026-12-16T10:10:00.000Z');

  const exported = brain.exportWorkspace(alice);
  assert.deepEqual(exported.pendingVoice.metadata, {
    kind: 'audio',
    media_id: 'media_voice_a1',
    availability: 'available',
    receivedAt: '2026-12-16T10:00:00.000Z',
  });
  assert.equal('url' in exported.pendingVoice.metadata, false);
  assert.equal('filename' in exported.pendingVoice.metadata, false);
  assert.equal('bytes' in exported.pendingVoice.metadata, false);
  const serialized = JSON.stringify(exported);
  assert.ok(!serialized.includes('attachments/'));
  assert.ok(!serialized.includes('private.m4a'));
  assert.ok(!serialized.includes('private-audio-bytes'));

  // Bob has no preview; Alice's YES cannot leak into Bob's workspace.
  const bobYes = brain.respond(bob, 'YES');
  assert.notEqual(bobYes.intent, 'job_created');
  assert.equal(brain.exportWorkspace(bob), null);

  // Restore into a fresh brain (simulating Supabase restart) and apply with YES.
  const restored = createBrain({ now: clock });
  const count = restored.restoreWorkspaces([{ senderKey: alice, data: exported }]);
  assert.equal(count, 1);
  assert.equal(restored.exportWorkspace(alice).pendingVoice.transcript,
    'Mrs Ada brought Camry, brake pads noisy, urgent');
  const yes = restored.respond(alice, 'YES');
  assert.equal(yes.intent, 'job_created');
  const workspace = restored.exportWorkspace(alice);
  assert.equal(workspace.jobs.length, 1);
  assert.equal(workspace.pendingVoice, null);
  assert.deepEqual(workspace.jobs[0].voiceNotes, [{
    kind: 'audio',
    media_id: 'media_voice_a1',
    availability: 'available',
    receivedAt: '2026-12-16T10:00:00.000Z',
  }]);
  const jobJson = JSON.stringify(workspace.jobs[0]);
  assert.ok(!jobJson.includes('brought Camry'));
  assert.ok(!jobJson.includes('attachments/'));
  assert.ok(!jobJson.includes('private'));

  // Restored expired pending voice is rejected and cleared.
  const clock2 = makeClock();
  const original = createBrain({ now: clock2 });
  original.stageVoice(SENDER_B, 'Mr Bola brought Corolla, alternator faulty, high', {
    id: 'audio-im-77',
    filename: 'note.m4a',
    mime_type: 'audio/x-m4a',
    url: 'https://cdn.linqapp.com/attachments/private.m4a',
    size_bytes: 99,
  });
  const pendingExport = original.exportWorkspace(SENDER_B);
  const restoredLate = createBrain({ now: clock2 });
  restoredLate.restoreWorkspaces([{ senderKey: SENDER_B, data: pendingExport }]);
  clock2.advance(VOICE_PREVIEW_TTL_MS + 1);
  const expired = restoredLate.respond(SENDER_B, 'YES');
  assert.equal(expired.intent, 'voice_expired');
  const lateWorkspace = restoredLate.exportWorkspace(SENDER_B);
  assert.deepEqual(lateWorkspace.jobs, []);
  assert.equal(lateWorkspace.pendingVoice, null);
  assert.ok(!JSON.stringify(pendingExport).includes('cdn.linqapp.com'));
  assert.deepEqual(pendingExport.pendingVoice.metadata, {
    id: 'audio-im-77',
    filename: 'note.m4a',
    mime_type: 'audio/x-m4a',
  });
});

test('duplicate voice webhooks dedupe by event id, late webhook payloads are processed normally, and direct brain previews do not mutate before YES', async (t) => {
  const clock = makeClock();
  const brain = createBrain({ now: clock });
  const voiceFetch = createVoiceFetch({
    groqText: 'Mr Bola brought Corolla, alternator faulty, high',
  });
  const server = await withServer(t, {
    brain,
    groqApiKey: TEST_GROQ_KEY,
    whatsappApiKey: TEST_WHATSAPP_API_KEY,
    fetchImpl: voiceFetch.fetchImpl,
  });
  const senderKey = `whatsapp:+${WHATSAPP_CUSTOMER_A}`;

  const event = whatsappAudioEvent({ eventId: 'wa_voice_dedupe_001' });
  const first = await postWhatsappWebhook(server.baseUrl, event);
  assert.equal(first.status, 200);
  assert.deepEqual(first.json, { received: true, duplicate: false, intent: 'voice_preview' });

  const duplicate = await postWhatsappWebhook(server.baseUrl, event);
  assert.equal(duplicate.status, 200);
  assert.deepEqual(duplicate.json, { received: true, duplicate: true });
  assert.equal(voiceFetch.calls.downloads.length, 1);
  assert.equal(voiceFetch.calls.groq.length, 1);
  assert.equal(server.whatsapp.sent.length, 1);
  assert.equal(brain.exportWorkspace(senderKey).pendingVoice.transcript,
    'Mr Bola brought Corolla, alternator faulty, high');

  // A late-delivered webhook with an old event timestamp is still processed (not treated as stale).
  const late = await postWhatsappWebhook(server.baseUrl, whatsappAudioEvent({
    eventId: 'wa_voice_late_001',
    timestamp: '2026-12-16T09:45:00.000Z',
  }));
  assert.equal(late.status, 200);
  assert.equal(late.json.intent, 'voice_preview');
  assert.equal(voiceFetch.calls.groq.length, 2);
  assert.equal(brain.exportWorkspace(senderKey).jobs.length, 0);

  const yes = await postWhatsappWebhook(server.baseUrl, buildWhatsappWebhookEvent({
    eventId: 'wa_voice_dedupe_yes',
    chatId: 'wa_chat_voice',
    text: 'YES',
  }));
  assert.equal(yes.json.intent, 'job_created');
  assert.equal(brain.exportWorkspace(senderKey).jobs.length, 1);

  // Direct brain preview call leaves jobs untouched until YES.
  const directBrain = createBrain({ now: makeClock() });
  const staged = directBrain.stageVoice(SENDER_A, 'Mrs Ada brought Camry, brake pads noisy, urgent');
  assert.equal(staged.intent, 'voice_preview');
  assert.equal(staged.previewIntent, 'job_created');
  const stagedWorkspace = directBrain.exportWorkspace(SENDER_A);
  assert.deepEqual(stagedWorkspace.jobs, []);
  assert.equal(stagedWorkspace.nextTicket, 1);
  assert.equal(stagedWorkspace.pendingVoice.transcript, 'Mrs Ada brought Camry, brake pads noisy, urgent');
  const applied = directBrain.respond(SENDER_A, 'yes');
  assert.equal(applied.intent, 'job_created');
  assert.equal(applied.ticketId, 'FF-001');
  assert.equal(directBrain.exportWorkspace(SENDER_A).pendingVoice, null);
});

test('public page documents v6 location footer and v5 voice confirm-before-save limits', async (t) => {
  const server = await withServer(t, {
    groqApiKey: TEST_GROQ_KEY,
    whatsappApiKey: TEST_WHATSAPP_API_KEY,
    fetchImpl: createVoiceFetch().fetchImpl,
  });
  const html = await (await fetch(server.url('/'))).text();
  assert.ok(html.includes('local v6'));
  assert.ok(html.includes('one-time pin, not live tracking'));
  assert.ok(html.includes('LOCATION FF-001 12 Main St, Ikeja'));
  assert.ok(html.includes('location shared'));
  assert.ok(html.includes('Voice note (WhatsApp audio or iMessage audio/* / .m4a)'));
  assert.ok(html.includes('YES / NO (while a voice preview is pending)'));
  assert.ok(html.includes('Nothing is saved until you reply'));
  assert.ok(html.includes('10 minutes'));
  assert.ok(html.includes('20-second timeout'));
  assert.ok(html.includes('10 MB'));
  assert.ok(html.includes('[voice note]'));
  assert.ok(html.includes('never invents a transcript'));
  assert.ok(html.includes('transcription.configured'));
  assert.ok(!html.includes('local v5'));
  assert.ok(!html.includes('local v4'));
  assert.ok(!/<script(?![^>]*\bsrc=)/i.test(html), 'no inline scripts');
  assert.ok(!/\sstyle="/i.test(html), 'no inline style attributes');
});

test('config and health expose only safe Groq transcription configuration', async (t) => {
  const defaults = readConfig({});
  assert.equal(defaults.groqApiKey, '');
  assert.equal(defaults.groqLanguage, 'en');

  const configured = readConfig({
    GROQ_API_KEY: `  ${TEST_GROQ_KEY}  `,
    GROQ_LANGUAGE: '  en-NG  ',
  });
  assert.equal(configured.groqApiKey, TEST_GROQ_KEY);
  assert.equal(configured.groqLanguage, 'en-NG');

  const blankLanguage = readConfig({ GROQ_LANGUAGE: '   ' });
  assert.equal(blankLanguage.groqLanguage, 'en');

  const server = await withServer(t, {
    groqApiKey: TEST_GROQ_KEY,
    whatsappApiKey: TEST_WHATSAPP_API_KEY,
    linq: createFakeLinq(),
    whatsapp: createFakeWhatsapp(),
  });
  const health = await (await fetch(server.url('/api/health'))).json();
  assert.deepEqual(health.transcription, { configured: true });
  assert.ok(!JSON.stringify(health).includes(TEST_GROQ_KEY));
  assert.ok(!JSON.stringify(health).includes('gsk_'));
  assert.deepEqual(Object.keys(health.integrations).sort(), [
    'linqApiTokenConfigured',
    'linqBotNumberFilterConfigured',
    'linqSmsNumberConfigured',
    'linqWebhookSecretConfigured',
  ]);
});
