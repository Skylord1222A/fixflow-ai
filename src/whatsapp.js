import {
  attachAudioSources,
  safeAudioFilename,
  safeAudioMimeType,
} from './voice.js';
import { sanitizePinLocation } from './location.js';

export const DEFAULT_WHATSAPP_BASE_URL = 'https://whatsapp.messages.api.linqapp.com/v1';

export class WhatsappNotConfiguredError extends Error {
  constructor(message = 'LINQ_WHATSAPP_API_KEY is not configured') {
    super(message);
    this.name = 'WhatsappNotConfiguredError';
  }
}

export class WhatsappApiError extends Error {
  constructor(status) {
    super(`WhatsApp API request failed with status ${status}`);
    this.name = 'WhatsappApiError';
    this.status = status;
  }
}

export function createWhatsappClient({
  apiKey = '',
  baseUrl = DEFAULT_WHATSAPP_BASE_URL,
  fetchImpl = globalThis.fetch,
  timeoutMs = 8000,
} = {}) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  const normalizedBaseUrl = (baseUrl || DEFAULT_WHATSAPP_BASE_URL).replace(/\/+$/, '');

  return {
    configured: Boolean(key),

    async sendText({ chatId, text, idempotencyKey } = {}) {
      if (!key) throw new WhatsappNotConfiguredError();
      if (typeof chatId !== 'string' || !chatId) throw new Error('chatId is required');
      if (typeof text !== 'string' || !text) throw new Error('text is required');

      const headers = {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      };
      if (typeof idempotencyKey === 'string' && idempotencyKey) {
        headers['Idempotency-Key'] = idempotencyKey;
      }

      const response = await fetchImpl(
        `${normalizedBaseUrl}/chats/${encodeURIComponent(chatId)}/messages`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ parts: [{ type: 'text', body: text }] }),
          signal: AbortSignal.timeout(timeoutMs),
        },
      );

      if (!response || !response.ok) throw new WhatsappApiError(response?.status ?? 0);

      try {
        return await response.json();
      } catch {
        return null;
      }
    },

    async sendLocationRequest({ chatId, body, idempotencyKey } = {}) {
      if (!key) throw new WhatsappNotConfiguredError();
      if (typeof chatId !== 'string' || !chatId) throw new Error('chatId is required');
      if (typeof body !== 'string' || !body || body.length > 1024) {
        throw new Error('body is required and must be 1024 characters or fewer');
      }

      const headers = {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      };
      if (typeof idempotencyKey === 'string' && idempotencyKey) {
        headers['Idempotency-Key'] = idempotencyKey;
      }

      const response = await fetchImpl(
        `${normalizedBaseUrl}/chats/${encodeURIComponent(chatId)}/messages`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ parts: [{ type: 'location_request', body }] }),
          signal: AbortSignal.timeout(timeoutMs),
        },
      );

      if (!response || !response.ok) throw new WhatsappApiError(response?.status ?? 0);

      try {
        return await response.json();
      } catch {
        return null;
      }
    },
  };
}

export function whatsappSenderKey(customer, customerKind) {
  const value = typeof customer === 'string' ? customer.trim() : '';
  if (!value) return '';
  const looksLikePhone = customerKind === 'phone_number' || /^\+?\d{7,15}$/.test(value);
  if (looksLikePhone) return `whatsapp:+${value.replace(/^\+/, '')}`;
  return `whatsapp:${value}`;
}

function isInboundImagePart(part) {
  return Boolean(part && part.type === 'media' && part.kind === 'image');
}

function isInboundAudioPart(part) {
  return Boolean(part && part.type === 'media' && part.kind === 'audio');
}

function isInboundLocationPart(part) {
  return Boolean(part && part.type === 'location');
}

function normalizeWhatsappImagePart(part, receivedAt) {
  const photo = { kind: 'image' };
  if (typeof part.media_id === 'string') {
    const mediaId = part.media_id.trim();
    if (mediaId && mediaId.length <= 120 && /^[A-Za-z0-9._:-]+$/.test(mediaId)) {
      photo.media_id = mediaId;
    }
  }
  if (typeof part.caption === 'string') {
    const caption = part.caption.trim().slice(0, 1024);
    if (caption) photo.caption = caption;
  }
  let availability = 'available';
  if (typeof part.availability === 'string' && part.availability.trim()) {
    availability = part.availability.trim().toLowerCase().slice(0, 40);
  } else if (
    typeof part.unavailable_reason === 'string'
    && ['timed_out', 'capture_failed', 'expired'].includes(part.unavailable_reason.trim().toLowerCase())
  ) {
    availability = 'unavailable';
  }
  photo.availability = availability;
  if (receivedAt) photo.receivedAt = receivedAt;
  return photo;
}

function normalizeWhatsappAudioPart(part, receivedAt) {
  const audio = { kind: 'audio' };
  if (typeof part.media_id === 'string') {
    const mediaId = part.media_id.trim();
    if (mediaId && mediaId.length <= 120 && /^[A-Za-z0-9._:-]+$/.test(mediaId)) {
      audio.media_id = mediaId;
    }
  }
  let availability = 'available';
  if (typeof part.availability === 'string' && part.availability.trim()) {
    availability = part.availability.trim().toLowerCase().slice(0, 40);
  } else if (
    typeof part.unavailable_reason === 'string'
    && ['timed_out', 'capture_failed', 'expired'].includes(part.unavailable_reason.trim().toLowerCase())
  ) {
    availability = 'unavailable';
  }
  audio.availability = availability;
  if (receivedAt) audio.receivedAt = receivedAt;
  return {
    metadata: audio,
    source: {
      url: typeof part.url === 'string' && part.url.trim() ? part.url.trim() : null,
      filename: safeAudioFilename(part.filename),
      mimeType: safeAudioMimeType(part.mime_type),
    },
  };
}

export function extractWhatsappMessageReceived(event, options = {}) {
  if (!event || typeof event !== 'object' || event.type !== 'message.received') return null;
  const data = event.data;
  if (!data || typeof data !== 'object') return null;
  const message = data.message;
  if (!message || typeof message !== 'object') return null;

  let receivedAt = null;
  if (typeof options.receivedAt === 'string' && !Number.isNaN(Date.parse(options.receivedAt))) {
    receivedAt = new Date(options.receivedAt).toISOString();
  }

  const parts = Array.isArray(message.parts) ? message.parts : [];
  const textBlocks = [];
  const photos = [];
  const audio = [];
  const audioSources = [];
  let sawLocation = false;
  let location = null;
  for (const part of parts) {
    if (!part) continue;
    if (part.type === 'text' && typeof part.body === 'string') {
      textBlocks.push(part.body);
      continue;
    }
    if (isInboundImagePart(part)) {
      if (typeof part.caption === 'string') textBlocks.push(part.caption);
      photos.push(normalizeWhatsappImagePart(part, receivedAt));
      continue;
    }
    if (isInboundAudioPart(part)) {
      const normalized = normalizeWhatsappAudioPart(part, receivedAt);
      audio.push(normalized.metadata);
      audioSources.push(normalized.source);
      continue;
    }
    if (isInboundLocationPart(part)) {
      sawLocation = true;
      const normalized = sanitizePinLocation(part);
      if (normalized) location = normalized;
    }
  }
  const text = textBlocks.join('\n');

  const chatId = typeof data.chat_id === 'string' && data.chat_id ? data.chat_id : null;
  const customer = typeof data.customer === 'string' && data.customer ? data.customer : null;
  const customerKind = typeof data.customer_kind === 'string' && data.customer_kind
    ? data.customer_kind
    : null;

  const extracted = {
    chatId,
    customer,
    customerKind,
    text,
    isFromMe: message.direction === 'outbound',
    messageId: typeof message.id === 'string' && message.id ? message.id : null,
    botNumber: typeof message.from === 'string' && message.from ? message.from : null,
  };
  if (photos.length > 0) extracted.photos = photos;
  if (audio.length > 0) {
    extracted.audio = audio;
    attachAudioSources(extracted, audioSources);
  }
  if (location) extracted.location = location;
  else if (sawLocation) extracted.invalidLocation = true;
  return extracted;
}
