import { DEFAULT_LINQ_BASE_URL } from './config.js';
import {
  attachAudioSources,
  safeAudioFilename,
  safeAudioMimeType,
} from './voice.js';

export class LinqNotConfiguredError extends Error {
  constructor(message = 'LINQ_API_TOKEN is not configured') {
    super(message);
    this.name = 'LinqNotConfiguredError';
  }
}

export class LinqApiError extends Error {
  constructor(status) {
    super(`Linq API request failed with status ${status}`);
    this.name = 'LinqApiError';
    this.status = status;
  }
}

export function createLinqClient({
  apiToken = '',
  baseUrl = DEFAULT_LINQ_BASE_URL,
  fetchImpl = globalThis.fetch,
  timeoutMs = 8000,
} = {}) {
  const token = typeof apiToken === 'string' ? apiToken.trim() : '';
  const normalizedBaseUrl = (baseUrl || DEFAULT_LINQ_BASE_URL).replace(/\/+$/, '');

  return {
    configured: Boolean(token),

    async sendText({ chatId, text, idempotencyKey } = {}) {
      if (!token) throw new LinqNotConfiguredError();
      if (typeof chatId !== 'string' || !chatId) throw new Error('chatId is required');
      if (typeof text !== 'string' || !text) throw new Error('text is required');

      const message = {
        parts: [{ type: 'text', value: text }],
      };
      if (typeof idempotencyKey === 'string' && idempotencyKey) {
        message.idempotency_key = idempotencyKey;
      }

      const response = await fetchImpl(
        `${normalizedBaseUrl}/chats/${encodeURIComponent(chatId)}/messages`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ message }),
          signal: AbortSignal.timeout(timeoutMs),
        },
      );

      if (!response || !response.ok) throw new LinqApiError(response?.status ?? 0);

      try {
        return await response.json();
      } catch {
        return null;
      }
    },
  };
}

function normalizeImageMediaPart(part) {
  if (!part || part.type !== 'media') return null;
  if (typeof part.mime_type !== 'string' || !/^image\//i.test(part.mime_type.trim())) return null;

  const photo = {};
  if (typeof part.id === 'string') {
    const id = part.id.trim();
    if (id && id.length <= 120 && /^[A-Za-z0-9._:-]+$/.test(id)) photo.id = id;
  }
  if (typeof part.filename === 'string') {
    const filename = part.filename.trim();
    if (filename && filename.length <= 240 && !/[\u0000-\u001f\u007f]/.test(filename)) {
      photo.filename = filename;
    }
  }
  photo.mime_type = part.mime_type.trim().toLowerCase().slice(0, 80);
  return photo;
}

function normalizeAudioMediaPart(part) {
  if (!part || part.type !== 'media') return null;
  const rawMime = typeof part.mime_type === 'string' ? part.mime_type.trim() : '';
  const rawFilename = typeof part.filename === 'string' ? part.filename.trim() : '';
  const isAudioMime = /^audio\//i.test(rawMime);
  const isM4aFilename = /\.m4a$/i.test(rawFilename);
  if (!isAudioMime && !isM4aFilename) return null;

  const metadata = {};
  if (typeof part.id === 'string') {
    const id = part.id.trim();
    if (id && id.length <= 120 && /^[A-Za-z0-9._:-]+$/.test(id)) metadata.id = id;
  }
  const filename = safeAudioFilename(rawFilename);
  if (filename) metadata.filename = filename;
  const mimeType = safeAudioMimeType(rawMime);
  if (mimeType) metadata.mime_type = mimeType;

  return {
    metadata,
    source: {
      url: typeof part.url === 'string' && part.url.trim() ? part.url.trim() : null,
      filename: metadata.filename || filename,
      mimeType: metadata.mime_type || mimeType,
    },
  };
}

export function extractMessageReceived(event) {
  if (!event || typeof event !== 'object' || event.event_type !== 'message.received') return null;
  const data = event.data;
  if (!data || typeof data !== 'object') return null;

  const legacy = Boolean(data.message && typeof data.message === 'object');
  const message = legacy ? data.message : data;
  const parts = Array.isArray(message?.parts) ? message.parts : [];
  const text = parts
    .filter((part) => part && part.type === 'text' && typeof part.value === 'string')
    .map((part) => part.value)
    .join('\n');
  const photos = parts.map(normalizeImageMediaPart).filter(Boolean);
  const audio = [];
  const audioSources = [];
  for (const part of parts) {
    const normalized = normalizeAudioMediaPart(part);
    if (!normalized) continue;
    audio.push(normalized.metadata);
    audioSources.push(normalized.source);
  }

  const chatId = legacy ? data.chat_id : data.chat?.id;
  const sender = legacy ? data.from ?? data.from_handle?.handle : data.sender_handle?.handle;
  const botNumber = legacy
    ? data.recipient_phone ?? data.recipient_handle?.handle
    : data.recipient_handle?.handle ?? data.chat?.owner_handle?.handle;
  const isGroup = legacy ? data.is_group === true : data.chat?.is_group === true;
  const isFromMe = legacy
    ? data.is_from_me === true || data.from_handle?.is_me === true
    : data.direction === 'outbound' || data.sender_handle?.is_me === true;
  const messageId = typeof message?.id === 'string' ? message.id : null;

  const extracted = {
    chatId: typeof chatId === 'string' && chatId ? chatId : null,
    sender: typeof sender === 'string' && sender ? sender : null,
    botNumber: typeof botNumber === 'string' && botNumber ? botNumber : null,
    text,
    isGroup,
    isFromMe,
    messageId,
  };
  if (photos.length > 0) extracted.photos = photos;
  if (audio.length > 0) {
    extracted.audio = audio;
    attachAudioSources(extracted, audioSources);
  }
  return extracted;
}
