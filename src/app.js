import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBrain } from './brain.js';
import { isE164 } from './config.js';
import { CURRENCY_CODES, normalizeCurrencyCode } from './currency.js';
import { LOCATION_REQUEST_BODY, LOCATION_TURN_INPUT } from './location.js';
import { extractMessageReceived } from './linq.js';
import { redactDeep, redactSensitive } from './redact.js';
import { createTurnLog } from './turns.js';
import { verifyStandardWebhook } from './webhook.js';
import { extractWhatsappMessageReceived, whatsappSenderKey } from './whatsapp.js';
import {
  AUDIO_TIMEOUT_MS,
  GROQ_LANGUAGE_DEFAULT,
  IMESSAGE_MEDIA_ORIGINS,
  MAX_AUDIO_BYTES,
  WHATSAPP_MEDIA_ORIGIN,
  createGroqTranscriber,
  downloadAudioFromUrl,
  getAudioSources,
  toAudioBytes,
} from './voice.js';

const DEFAULT_PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));
const MAX_WEBHOOK_BODY_BYTES = 64 * 1024;
const MAX_API_BODY_BYTES = 16 * 1024;
const MAX_WEB_MESSAGE_LENGTH = 1000;
const MAX_WEB_SENDER_LENGTH = 128;
const MAX_WEB_PHOTOS = 4;
const MAX_EVENT_CACHE = 2000;
const TURNS_LIMIT = 5;
const WEB_SENDER_PREFIX = 'web:';
const VOICE_TURN_INPUT = '[voice note]';
const VOICE_EXAMPLE = 'Mrs Ada brought Camry, brake pads noisy, urgent';
const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}

function securityHeaders(extra = {}) {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Content-Security-Policy': PAGE_CSP,
    ...extra,
  };
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    ...securityHeaders(),
    ...extraHeaders,
  });
  res.end(body);
}

function sendHtml(res, html) {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(html),
    ...securityHeaders({ 'Content-Security-Policy': PAGE_CSP }),
  });
  res.end(html);
}

function sendAsset(res, asset) {
  res.writeHead(200, {
    'Content-Type': asset.contentType,
    'Cache-Control': 'no-cache',
    'Content-Length': asset.body.length,
    ...securityHeaders(),
  });
  res.end(asset.body);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[char]));
}

function formatPhoneDisplay(e164) {
  if (typeof e164 === 'string' && /^\+1\d{10}$/.test(e164)) {
    return `+1 (${e164.slice(2, 5)}) ${e164.slice(5, 8)}-${e164.slice(8)}`;
  }
  return e164;
}

function applyTokens(template, tokens) {
  return Object.entries(tokens).reduce(
    (output, [token, value]) => output.split(token).join(value),
    template,
  );
}

function turnInputFor(text, photos) {
  const value = typeof text === 'string' ? text : '';
  if (/^LOCATION\b/i.test(value.trim())) return LOCATION_TURN_INPUT;
  const count = Array.isArray(photos) ? photos.length : 0;
  if (count > 0 && !value.trim()) return count === 1 ? '[photo]' : `[${count} photos]`;
  return value;
}

function voiceUnavailableReply() {
  return [
    "I couldn't get that voice note because the audio was unavailable, so nothing was saved.",
    'Please type the job details instead, for example:',
    VOICE_EXAMPLE,
  ].join('\n');
}

function voiceTranscriptionFailedReply(reason) {
  let lead = "I couldn't transcribe that voice note right now, so nothing was saved.";
  if (reason === 'not_configured') {
    lead = 'Voice transcription is not available right now, so nothing was saved.';
  } else if (reason === 'audio_too_large') {
    lead = 'That voice note is too large to transcribe (limit 10 MB), so nothing was saved.';
  }
  return [
    lead,
    'Please type the job details instead, for example:',
    VOICE_EXAMPLE,
  ].join('\n');
}

export function renderPage(template, { smsNumber, year }) {
  const live = isE164(smsNumber);
  const tokens = live
    ? {
        __SMS_BADGE_CLASS__: 'status-badge status-badge--live',
        __SMS_BADGE_LABEL__: 'TEXT-TO-JOB LIVE',
        __SMS_HREF__: `sms:${smsNumber}?&body=START`,
        __SMS_ATTRS__: 'data-sms-state="live"',
        __SMS_CTA_KICKER__: 'Text to start',
        __SMS_CTA_LABEL__: 'Text START to FixFlow',
        __SMS_META__: `Opens Messages to <strong>${escapeHtml(formatPhoneDisplay(smsNumber))}</strong> with <code>START</code> prefilled. Or text <code>${escapeHtml(smsNumber)}</code> from any phone.`,
        __SETUP_NOTE__: `<span class="setup-dot setup-dot--live" aria-hidden="true"></span> SMS line configured from <code>LINQ_SMS_NUMBER</code>: <code>${escapeHtml(smsNumber)}</code>`,
        __YEAR__: String(year),
      }
    : {
        __SMS_BADGE_CLASS__: 'status-badge status-badge--pending',
        __SMS_BADGE_LABEL__: 'SANDBOX NUMBER PENDING',
        __SMS_HREF__: '#sandbox-pending',
        __SMS_ATTRS__: 'data-sms-state="pending" aria-disabled="true"',
        __SMS_CTA_KICKER__: 'SMS button placeholder',
        __SMS_CTA_LABEL__: 'SMS START button pending',
        __SMS_META__: 'Placeholder only - no live number is set yet. Set <code>LINQ_SMS_NUMBER</code> to turn this into <code>sms:+1...?&amp;body=START</code>.',
        __SETUP_NOTE__: '<span class="setup-dot setup-dot--pending" aria-hidden="true"></span> <strong>Sandbox number pending.</strong> This CTA is a clearly marked placeholder until <code>LINQ_SMS_NUMBER</code> is set.',
        __YEAR__: String(year),
      };

  return applyTokens(template, tokens);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const fail = (status, code) => {
      if (settled) return;
      settled = true;
      reject(new HttpError(status, code));
    };

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > limit) {
        fail(413, 'payload_too_large');
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', () => fail(400, 'invalid_body'));
    req.on('aborted', () => fail(400, 'invalid_body'));
  });
}

function loadPublicFiles(publicDir) {
  const assetFiles = [
    ['/styles.css', 'styles.css', 'text/css; charset=utf-8'],
    ['/app.js', 'app.js', 'text/javascript; charset=utf-8'],
    ['/favicon.svg', 'favicon.svg', 'image/svg+xml'],
  ];
  const assets = new Map();
  for (const [route, filename, contentType] of assetFiles) {
    assets.set(route, {
      contentType,
      body: readFileSync(path.join(publicDir, filename)),
    });
  }
  return {
    pageTemplate: readFileSync(path.join(publicDir, 'index.html'), 'utf8'),
    assets,
  };
}

export function createRequestHandler({
  brain = createBrain(),
  turns = createTurnLog({ limit: TURNS_LIMIT }),
  persistence = null,
  linq = null,
  webhookSecret = '',
  botNumbers = [],
  smsNumber = null,
  whatsapp = null,
  whatsappWebhookSecret = '',
  groqApiKey = '',
  groqLanguage = GROQ_LANGUAGE_DEFAULT,
  transcriber = null,
  fetchImpl = globalThis.fetch,
  whatsappApiKey = '',
  audioDownloader = null,
  whatsappMediaOrigin = WHATSAPP_MEDIA_ORIGIN,
  imessageMediaOrigins = IMESSAGE_MEDIA_ORIGINS,
  now = () => new Date(),
  publicDir = DEFAULT_PUBLIC_DIR,
  logger = console,
} = {}) {
  const { pageTemplate, assets } = loadPublicFiles(publicDir);
  const validSmsNumber = isE164(smsNumber) ? smsNumber : null;
  const normalizedBotNumbers = new Set(botNumbers.map((value) => String(value).trim()).filter(Boolean));
  const linqConfigured = Boolean(
    linq && typeof linq.sendText === 'function' && linq.configured !== false,
  );
  const whatsappConfigured = Boolean(
    whatsapp && typeof whatsapp.sendText === 'function' && whatsapp.configured !== false,
  );
  const normalizedTranscriber = typeof transcriber === 'function'
    ? { configured: true, transcribe: transcriber }
    : (transcriber || createGroqTranscriber({
      apiKey: groqApiKey,
      language: groqLanguage,
      fetchImpl,
    }));
  const transcriptionConfigured = Boolean(
    normalizedTranscriber
    && typeof normalizedTranscriber.transcribe === 'function'
    && normalizedTranscriber.configured !== false,
  );
  const events = new Map();
  const whatsappEvents = new Map();

  const toDate = () => {
    const value = now();
    return value instanceof Date ? value : new Date(value);
  };
  const nowIso = () => toDate().toISOString();

  function persistenceStatus() {
    if (persistence && typeof persistence.status === 'function') {
      try {
        return persistence.status();
      } catch {
        return { backend: 'memory', durable: false, status: 'unavailable' };
      }
    }
    return { backend: 'memory', durable: false, status: 'not_configured' };
  }

  function exportWorkspace(sender) {
    if (!brain || typeof brain.exportWorkspace !== 'function') return null;
    try {
      return brain.exportWorkspace(sender);
    } catch {
      return null;
    }
  }

  async function persistResult({ sender, before, after, turn }) {
    if (!persistence) return;
    const tasks = [];
    if (
      typeof persistence.saveWorkspace === 'function'
      && after
      && JSON.stringify(before) !== JSON.stringify(after)
    ) {
      tasks.push(Promise.resolve()
        .then(() => persistence.saveWorkspace(sender, after))
        .catch((error) => {
          logger.error(`[fixflow] persistence save failed: ${redactSensitive(String(error?.message || error))}`);
        }));
    }
    if (typeof persistence.appendTurn === 'function' && turn) {
      tasks.push(Promise.resolve()
        .then(() => persistence.appendTurn(turn))
        .catch((error) => {
          logger.error(`[fixflow] persistence turn failed: ${redactSensitive(String(error?.message || error))}`);
        }));
    }
    if (tasks.length > 0) await Promise.all(tasks);
  }

  function resolveWhatsappApiKey() {
    if (typeof whatsappApiKey === 'string' && whatsappApiKey.trim()) return whatsappApiKey.trim();
    if (whatsapp && typeof whatsapp.apiKey === 'string') return whatsapp.apiKey.trim();
    return '';
  }

  async function downloadInboundAudio(channel, source) {
    if (typeof audioDownloader === 'function') {
      try {
        const custom = await audioDownloader({
          channel,
          source,
          maxBytes: MAX_AUDIO_BYTES,
          timeoutMs: AUDIO_TIMEOUT_MS,
        });
        if (!custom || typeof custom !== 'object') return { ok: false, error: 'audio_download_failed' };
        if (!custom.ok) return { ok: false, error: custom.error || 'audio_download_failed' };
        return {
          ok: true,
          bytes: toAudioBytes(custom.bytes),
          filename: custom.filename,
          mimeType: custom.mimeType,
        };
      } catch {
        return { ok: false, error: 'audio_download_failed' };
      }
    }
    if (channel === 'whatsapp') {
      return downloadAudioFromUrl({
        url: source?.url,
        trustedOrigins: [whatsappMediaOrigin],
        bearerToken: resolveWhatsappApiKey(),
        fetchImpl,
        timeoutMs: AUDIO_TIMEOUT_MS,
        maxBytes: MAX_AUDIO_BYTES,
      });
    }
    return downloadAudioFromUrl({
      url: source?.url,
      trustedOrigins: imessageMediaOrigins,
      bearerToken: '',
      fetchImpl,
      timeoutMs: AUDIO_TIMEOUT_MS,
      maxBytes: MAX_AUDIO_BYTES,
    });
  }

  async function handleVoiceNote({ channel, senderKey, inbound }) {
    const audioList = Array.isArray(inbound.audio) ? inbound.audio : [];
    const metadata = audioList[0] || null;
    const sources = getAudioSources(inbound);
    const source = sources[0] || null;

    if (
      channel === 'whatsapp'
      && metadata
      && typeof metadata.availability === 'string'
      && metadata.availability !== 'available'
    ) {
      const reply = voiceUnavailableReply();
      return { intent: 'voice_unavailable', reply, turnReply: reply };
    }

    if (!transcriptionConfigured) {
      const reply = voiceTranscriptionFailedReply('not_configured');
      return { intent: 'voice_transcription_failed', reply, turnReply: reply };
    }

    const downloaded = await downloadInboundAudio(channel, source);
    if (!downloaded || !downloaded.ok) {
      if (downloaded?.error === 'audio_too_large') {
        const reply = voiceTranscriptionFailedReply('audio_too_large');
        return { intent: 'voice_transcription_failed', reply, turnReply: reply };
      }
      const reply = voiceUnavailableReply();
      return { intent: 'voice_unavailable', reply, turnReply: reply };
    }

    const bytes = toAudioBytes(downloaded.bytes);
    if (!bytes || bytes.length === 0) {
      const reply = voiceUnavailableReply();
      return { intent: 'voice_unavailable', reply, turnReply: reply };
    }
    if (bytes.length > MAX_AUDIO_BYTES) {
      const reply = voiceTranscriptionFailedReply('audio_too_large');
      return { intent: 'voice_transcription_failed', reply, turnReply: reply };
    }

    const filename = downloaded.filename || source?.filename || metadata?.filename || 'voice-note.m4a';
    const mimeType = downloaded.mimeType || source?.mimeType || metadata?.mime_type || 'audio/mp4';

    let transcription;
    try {
      transcription = await normalizedTranscriber.transcribe({ bytes, filename, mimeType });
    } catch {
      transcription = { ok: false, error: 'transcription_error' };
    }

    let text = '';
    let failureReason = '';
    if (typeof transcription === 'string') {
      text = transcription;
    } else if (transcription && typeof transcription === 'object') {
      if (transcription.ok === false) {
        failureReason = typeof transcription.error === 'string' ? transcription.error : 'transcription_error';
      } else if (typeof transcription.text === 'string') {
        text = transcription.text;
      }
    }
    text = text.replace(/\s+/g, ' ').trim();
    if (!text) {
      const reply = voiceTranscriptionFailedReply(failureReason || 'empty_transcript');
      return { intent: 'voice_transcription_failed', reply, turnReply: reply };
    }

    return brain.stageVoice(senderKey, text, metadata);
  }

  function rememberEvent(eventId, record) {
    if (events.has(eventId)) events.delete(eventId);
    events.set(eventId, record);
    while (events.size > MAX_EVENT_CACHE) {
      const oldest = events.keys().next().value;
      events.delete(oldest);
    }
  }

  function rememberWhatsappEvent(eventId, record) {
    if (whatsappEvents.has(eventId)) whatsappEvents.delete(eventId);
    whatsappEvents.set(eventId, record);
    while (whatsappEvents.size > MAX_EVENT_CACHE) {
      const oldest = whatsappEvents.keys().next().value;
      whatsappEvents.delete(oldest);
    }
  }

  async function sendWhatsappLocationRequest(args) {
    if (!args || typeof whatsapp?.sendLocationRequest !== 'function') return;
    try {
      await whatsapp.sendLocationRequest(args);
    } catch (error) {
      const status = Number.isInteger(error?.status) ? `: status ${error.status}` : '';
      logger.error(`[fixflow] WhatsApp location request failed${status}`);
    }
  }

  async function handleWebhook(req, res) {
    if (!webhookSecret) return sendJson(res, 503, { error: 'webhook_not_configured' });

    const rawBody = await readBody(req, MAX_WEBHOOK_BODY_BYTES);
    const verification = verifyStandardWebhook({
      secret: webhookSecret,
      rawBody,
      headers: req.headers,
      nowSeconds: Math.floor(toDate().getTime() / 1000),
    });
    if (!verification.ok) return sendJson(res, 401, { error: 'invalid_signature' });

    let event;
    try {
      event = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return sendJson(res, 400, { error: 'invalid_payload' });
    }
    if (!event || typeof event !== 'object' || Array.isArray(event)) {
      return sendJson(res, 400, { error: 'invalid_payload' });
    }
    if (event.event_type !== 'message.received') {
      return sendJson(res, 200, { received: true, ignored: 'unsupported_event' });
    }

    const eventId = typeof event.event_id === 'string' && event.event_id.trim()
      ? event.event_id.trim()
      : verification.webhookId;
    if (!eventId) return sendJson(res, 400, { error: 'invalid_payload' });

    const prior = events.get(eventId);
    if (prior) {
      if (prior.status === 'pending_send') {
        if (!linqConfigured) return sendJson(res, 503, { error: 'linq_not_configured' });
        try {
          await linq.sendText(prior.sendArgs);
          rememberEvent(eventId, { status: 'done', at: nowIso() });
          return sendJson(res, 200, { received: true, duplicate: true, resent: true });
        } catch (error) {
          logger.error(`[fixflow] webhook reply retry failed: ${redactSensitive(String(error?.message || error))}`);
          return sendJson(res, 500, { error: 'reply_send_failed' });
        }
      }
      return sendJson(res, 200, {
        received: true,
        duplicate: true,
        ...(prior.status === 'processing' ? { processing: true } : {}),
      });
    }

    const inbound = extractMessageReceived(event);
    if (!inbound || !inbound.chatId) return sendJson(res, 400, { error: 'invalid_payload' });
    if (inbound.isFromMe) return sendJson(res, 200, { received: true, ignored: 'own_message' });
    if (inbound.isGroup) return sendJson(res, 200, { received: true, ignored: 'group_chat' });
    if (!inbound.sender) return sendJson(res, 400, { error: 'invalid_payload' });
    if (normalizedBotNumbers.size > 0 && (!inbound.botNumber || !normalizedBotNumbers.has(inbound.botNumber))) {
      return sendJson(res, 200, { received: true, ignored: 'other_line' });
    }
    if (!linqConfigured) return sendJson(res, 503, { error: 'linq_not_configured' });

    rememberEvent(eventId, { status: 'processing', at: nowIso() });

    const hasAudio = Array.isArray(inbound.audio) && inbound.audio.length > 0;
    const beforeWorkspace = exportWorkspace(inbound.sender);
    let result;
    try {
      if (hasAudio) {
        result = await handleVoiceNote({
          channel: 'sms',
          senderKey: inbound.sender,
          inbound,
        });
      } else {
        result = brain.respond(inbound.sender, inbound.text, { photos: inbound.photos || [] });
      }
    } catch (error) {
      events.delete(eventId);
      throw error;
    }
    const afterWorkspace = exportWorkspace(inbound.sender);

    const turn = turns.add({
      at: nowIso(),
      channel: 'sms',
      sender: inbound.sender,
      input: hasAudio ? VOICE_TURN_INPUT : turnInputFor(inbound.text, inbound.photos),
      reply: result.turnReply || result.reply,
      intent: result.intent,
      ticketId: result.ticketId,
    });

    const sendArgs = {
      chatId: inbound.chatId,
      text: result.reply,
      idempotencyKey: `fixflow-${eventId}`,
    };
    rememberEvent(eventId, { status: 'pending_send', at: nowIso(), sendArgs });

    await persistResult({
      sender: inbound.sender,
      before: beforeWorkspace,
      after: afterWorkspace,
      turn,
    });

    try {
      await linq.sendText(sendArgs);
    } catch (error) {
      logger.error(`[fixflow] webhook reply failed: ${redactSensitive(String(error?.message || error))}`);
      return sendJson(res, 500, { error: 'reply_send_failed' });
    }

    rememberEvent(eventId, { status: 'done', at: nowIso() });
    return sendJson(res, 200, { received: true, duplicate: false, intent: result.intent });
  }

  async function handleWhatsappWebhook(req, res) {
    if (!whatsappWebhookSecret) {
      return sendJson(res, 503, { error: 'whatsapp_webhook_not_configured' });
    }

    const rawBody = await readBody(req, MAX_WEBHOOK_BODY_BYTES);
    const verification = verifyStandardWebhook({
      secret: whatsappWebhookSecret,
      rawBody,
      headers: req.headers,
      nowSeconds: Math.floor(toDate().getTime() / 1000),
    });
    if (!verification.ok) return sendJson(res, 401, { error: 'invalid_signature' });

    let event;
    try {
      event = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return sendJson(res, 400, { error: 'invalid_payload' });
    }
    if (!event || typeof event !== 'object' || Array.isArray(event)) {
      return sendJson(res, 400, { error: 'invalid_payload' });
    }
    if (event.type !== 'message.received') {
      return sendJson(res, 200, { received: true, ignored: 'unsupported_event' });
    }

    const eventId = typeof event.id === 'string' && event.id.trim()
      ? event.id.trim()
      : verification.webhookId;
    if (!eventId) return sendJson(res, 400, { error: 'invalid_payload' });

    const prior = whatsappEvents.get(eventId);
    if (prior) {
      if (prior.status === 'pending_send') {
        if (!whatsappConfigured) return sendJson(res, 503, { error: 'whatsapp_not_configured' });
        try {
          await whatsapp.sendText(prior.sendArgs);
          if (prior.locationRequestArgs) await sendWhatsappLocationRequest(prior.locationRequestArgs);
          rememberWhatsappEvent(eventId, { status: 'done', at: nowIso() });
          return sendJson(res, 200, { received: true, duplicate: true, resent: true });
        } catch (error) {
          logger.error(`[fixflow] WhatsApp reply retry failed: ${redactSensitive(String(error?.message || error))}`);
          return sendJson(res, 500, { error: 'reply_send_failed' });
        }
      }
      return sendJson(res, 200, {
        received: true,
        duplicate: true,
        ...(prior.status === 'processing' ? { processing: true } : {}),
      });
    }

    const inbound = extractWhatsappMessageReceived(event, { receivedAt: nowIso() });
    if (!inbound || !inbound.chatId) return sendJson(res, 400, { error: 'invalid_payload' });
    if (inbound.isFromMe) return sendJson(res, 200, { received: true, ignored: 'own_message' });
    if (!inbound.customer) return sendJson(res, 400, { error: 'invalid_payload' });
    const hasPhotos = Array.isArray(inbound.photos) && inbound.photos.length > 0;
    const hasAudio = Array.isArray(inbound.audio) && inbound.audio.length > 0;
    const hasLocation = Boolean(inbound.location) || inbound.invalidLocation === true;
    if ((!inbound.text || !inbound.text.trim()) && !hasPhotos && !hasAudio && !hasLocation) {
      return sendJson(res, 200, { received: true, ignored: 'non_text_message' });
    }
    const senderKey = whatsappSenderKey(inbound.customer, inbound.customerKind);
    if (!senderKey) return sendJson(res, 400, { error: 'invalid_payload' });
    if (!whatsappConfigured) return sendJson(res, 503, { error: 'whatsapp_not_configured' });

    rememberWhatsappEvent(eventId, { status: 'processing', at: nowIso() });

    const beforeWorkspace = exportWorkspace(senderKey);
    let result;
    try {
      if (hasLocation) {
        result = brain.recordLocation(senderKey, inbound.location || null);
      } else if (hasAudio) {
        result = await handleVoiceNote({
          channel: 'whatsapp',
          senderKey,
          inbound,
        });
      } else {
        result = brain.respond(senderKey, inbound.text, { photos: inbound.photos || [] });
      }
    } catch (error) {
      whatsappEvents.delete(eventId);
      throw error;
    }
    const afterWorkspace = exportWorkspace(senderKey);

    const turn = turns.add({
      at: nowIso(),
      channel: 'whatsapp',
      sender: senderKey,
      input: hasLocation
        ? LOCATION_TURN_INPUT
        : (hasAudio ? VOICE_TURN_INPUT : turnInputFor(inbound.text, inbound.photos)),
      reply: result.turnReply || result.reply,
      intent: result.intent,
      ticketId: result.ticketId,
    });

    const sendArgs = {
      chatId: inbound.chatId,
      text: result.reply,
      idempotencyKey: `fixflow-wa-${eventId}`,
    };
    const createdJob = result.intent === 'job_created' && result.ticketId
      ? afterWorkspace?.jobs?.find((job) => job.id === result.ticketId)
      : null;
    const locationRequestArgs = createdJob && !createdJob.location
      ? {
          chatId: inbound.chatId,
          body: LOCATION_REQUEST_BODY,
          idempotencyKey: `fixflow-wa-${eventId}-location`,
        }
      : null;
    rememberWhatsappEvent(eventId, {
      status: 'pending_send',
      at: nowIso(),
      sendArgs,
      locationRequestArgs,
    });

    await persistResult({
      sender: senderKey,
      before: beforeWorkspace,
      after: afterWorkspace,
      turn,
    });

    try {
      await whatsapp.sendText(sendArgs);
    } catch (error) {
      logger.error(`[fixflow] WhatsApp reply failed: ${redactSensitive(String(error?.message || error))}`);
      return sendJson(res, 500, { error: 'reply_send_failed' });
    }
    if (locationRequestArgs) await sendWhatsappLocationRequest(locationRequestArgs);

    rememberWhatsappEvent(eventId, { status: 'done', at: nowIso() });
    return sendJson(res, 200, { received: true, duplicate: false, intent: result.intent });
  }

  async function handleBrain(req, res) {
    const rawBody = await readBody(req, MAX_API_BODY_BYTES);
    let body;
    try {
      body = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return sendJson(res, 400, {
        error: 'invalid_json',
        hint: 'Send JSON like {"sender":"demo-shop","message":"START"}.',
      });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendJson(res, 400, {
        error: 'invalid_request',
        hint: 'Send JSON like {"sender":"demo-shop","message":"START"}.',
      });
    }
    if (typeof body.message !== 'string') {
      return sendJson(res, 400, {
        error: 'invalid_message',
        hint: 'Include message as a string, for example {"sender":"demo-shop","message":"START"}.',
      });
    }
    if (body.message.length > MAX_WEB_MESSAGE_LENGTH) {
      return sendJson(res, 400, {
        error: 'message_too_long',
        hint: `Keep messages at or under ${MAX_WEB_MESSAGE_LENGTH} characters.`,
      });
    }

    let sender = 'web-demo';
    if (body.sender !== undefined && body.sender !== null) {
      if (
        typeof body.sender !== 'string'
        || body.sender.trim().length > MAX_WEB_SENDER_LENGTH
        || /[\u0000-\u001f\u007f]/.test(body.sender)
      ) {
        return sendJson(res, 400, {
          error: 'invalid_sender',
          hint: `sender must be a string up to ${MAX_WEB_SENDER_LENGTH} characters with no control characters.`,
        });
      }
      if (body.sender.trim()) sender = body.sender.trim();
    }

    let requestedCurrency = null;
    if (body.currency !== undefined && body.currency !== null) {
      if (typeof body.currency !== 'string' || !normalizeCurrencyCode(body.currency)) {
        return sendJson(res, 400, {
          error: 'invalid_currency',
          hint: `currency must be one of: ${CURRENCY_CODES.join(', ')}.`,
        });
      }
      requestedCurrency = normalizeCurrencyCode(body.currency);
    }

    const mockPhotos = [];
    if (body.photos !== undefined && body.photos !== null) {
      if (!Number.isInteger(body.photos) || body.photos < 0 || body.photos > MAX_WEB_PHOTOS) {
        return sendJson(res, 400, {
          error: 'invalid_photos',
          hint: `photos must be an integer from 0 to ${MAX_WEB_PHOTOS}.`,
        });
      }
      for (let index = 1; index <= body.photos; index += 1) {
        mockPhotos.push({
          id: `web-photo-${index}`,
          filename: 'mock-photo.jpg',
          mime_type: 'image/jpeg',
        });
      }
    }

    const webSender = `${WEB_SENDER_PREFIX}${sender.toLowerCase()}`;
    const beforeWorkspace = exportWorkspace(webSender);
    if (requestedCurrency && typeof brain.setCurrency === 'function') {
      brain.setCurrency(webSender, requestedCurrency);
    }
    const result = brain.respond(webSender, body.message, { photos: mockPhotos });
    const afterWorkspace = exportWorkspace(webSender);
    const turn = turns.add({
      at: nowIso(),
      channel: 'web',
      sender: webSender,
      input: turnInputFor(body.message, mockPhotos),
      reply: result.turnReply || result.reply,
      intent: result.intent,
      ticketId: result.ticketId,
    });
    await persistResult({
      sender: webSender,
      before: beforeWorkspace,
      after: afterWorkspace,
      turn,
    });

    const payload = { ok: true, reply: result.reply, intent: result.intent };
    if (result.ticketId) payload.ticketId = result.ticketId;
    if (typeof brain.currencyFor === 'function') payload.currency = brain.currencyFor(webSender);
    return sendJson(res, 200, payload);
  }

  return async function handle(req, res) {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const pathname = url.pathname;

      if (req.method === 'GET' && pathname === '/') {
        return sendHtml(res, renderPage(pageTemplate, {
          smsNumber: validSmsNumber,
          year: toDate().getUTCFullYear(),
        }));
      }

      if (req.method === 'GET' && assets.has(pathname)) {
        return sendAsset(res, assets.get(pathname));
      }

      if (req.method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, {
          status: 'ok',
          service: 'fixflow-ai',
          version: '0.1.0',
          brain: 'deterministic',
          time: nowIso(),
          persistence: persistenceStatus(),
          transcription: {
            configured: transcriptionConfigured,
          },
          integrations: {
            linqWebhookSecretConfigured: Boolean(webhookSecret),
            linqApiTokenConfigured: linqConfigured,
            linqSmsNumberConfigured: Boolean(validSmsNumber),
            linqBotNumberFilterConfigured: normalizedBotNumbers.size > 0,
          },
        });
      }

      if (req.method === 'GET' && pathname === '/api/turns') {
        const recent = turns.recent().slice(-TURNS_LIMIT).map(redactDeep);
        return sendJson(res, 200, { turns: recent, count: recent.length, limit: TURNS_LIMIT });
      }

      if (pathname === '/api/brain') {
        if (req.method !== 'POST') {
          return sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' });
        }
        return await handleBrain(req, res);
      }

      if (pathname === '/webhook') {
        if (req.method !== 'POST') {
          return sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' });
        }
        return await handleWebhook(req, res);
      }

      if (pathname === '/webhook/whatsapp') {
        if (req.method !== 'POST') {
          return sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' });
        }
        return await handleWhatsappWebhook(req, res);
      }

      return sendJson(res, 404, { error: 'not_found' });
    } catch (error) {
      if (error instanceof HttpError) {
        return sendJson(res, error.status, { error: error.code });
      }
      logger.error(`[fixflow] request failed: ${redactSensitive(String(error?.message || error))}`);
      if (!res.headersSent) return sendJson(res, 500, { error: 'internal_error' });
      if (!res.writableEnded) res.end();
      return undefined;
    }
  };
}
