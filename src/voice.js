export const GROQ_TRANSCRIPTION_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
export const GROQ_MODEL = 'whisper-large-v3-turbo';
export const GROQ_LANGUAGE_DEFAULT = 'en';
export const GROQ_PROMPT = 'Nigerian English mechanic workshop voice note: job names, car models, brake pads, gearbox, alternator, radiator, shock absorber, and naira amounts.';
export const AUDIO_TIMEOUT_MS = 20000;
export const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
export const WHATSAPP_MEDIA_ORIGIN = 'https://whatsapp.messages.api.linqapp.com';
export const IMESSAGE_MEDIA_ORIGINS = ['https://cdn.linqapp.com', 'https://api.linqapp.com'];

const AUDIO_SOURCES_KEY = Symbol.for('fixflow.audioSources');
const AUDIO_ID_PATTERN = /^[A-Za-z0-9._:-]{1,120}$/;
const AUDIO_MIME_PATTERN = /^audio\/[a-z0-9.+-]{1,60}$/i;

export function attachAudioSources(extracted, sources) {
  if (!extracted || typeof extracted !== 'object') return extracted;
  Object.defineProperty(extracted, AUDIO_SOURCES_KEY, {
    value: Array.isArray(sources) ? sources.map((source) => ({ ...source })) : [],
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return extracted;
}

export function getAudioSources(extracted) {
  if (!extracted || typeof extracted !== 'object') return [];
  const sources = extracted[AUDIO_SOURCES_KEY];
  return Array.isArray(sources) ? sources : [];
}

export function safeAudioFilename(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 240 || /[\u0000-\u001f\u007f]/.test(trimmed)) return '';
  return trimmed;
}

export function safeAudioMimeType(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim().toLowerCase();
  return AUDIO_MIME_PATTERN.test(trimmed) ? trimmed : '';
}

export function sanitizeVoiceMetadata(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const isWhatsapp = raw.kind === 'audio'
    || typeof raw.media_id === 'string'
    || typeof raw.availability === 'string';
  const metadata = {};

  if (isWhatsapp) {
    if (raw.kind === 'audio') metadata.kind = 'audio';
    if (typeof raw.media_id === 'string') {
      const mediaId = raw.media_id.trim();
      if (AUDIO_ID_PATTERN.test(mediaId)) metadata.media_id = mediaId;
    }
    if (typeof raw.availability === 'string') {
      const availability = raw.availability.trim().toLowerCase().slice(0, 40);
      if (availability) metadata.availability = availability;
    }
    const receivedRaw = typeof raw.receivedAt === 'string'
      ? raw.receivedAt
      : (typeof raw.received_at === 'string' ? raw.received_at : null);
    if (receivedRaw && !Number.isNaN(Date.parse(receivedRaw))) {
      metadata.receivedAt = new Date(receivedRaw).toISOString();
    }
    return Object.keys(metadata).length > 0 ? metadata : null;
  }

  if (typeof raw.id === 'string') {
    const id = raw.id.trim();
    if (AUDIO_ID_PATTERN.test(id)) metadata.id = id;
  }
  const filename = safeAudioFilename(raw.filename);
  if (filename) metadata.filename = filename;
  const mimeType = safeAudioMimeType(raw.mime_type);
  if (mimeType) metadata.mime_type = mimeType;
  return Object.keys(metadata).length > 0 ? metadata : null;
}

export function toAudioBytes(value) {
  if (!value) return null;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

function isTimeoutError(error) {
  return error?.name === 'TimeoutError' || error?.name === 'AbortError';
}

export function createGroqTranscriber({
  apiKey = '',
  language = GROQ_LANGUAGE_DEFAULT,
  fetchImpl = globalThis.fetch,
  timeoutMs = AUDIO_TIMEOUT_MS,
  maxAudioBytes = MAX_AUDIO_BYTES,
  prompt = GROQ_PROMPT,
} = {}) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  const configuredLanguage = typeof language === 'string' && language.trim()
    ? language.trim()
    : GROQ_LANGUAGE_DEFAULT;

  return {
    configured: Boolean(key),

    async transcribe(audio = {}) {
      if (!key) return { ok: false, error: 'not_configured' };
      if (typeof fetchImpl !== 'function') return { ok: false, error: 'transcription_error' };

      const bytes = toAudioBytes(audio?.bytes);
      if (!bytes || bytes.length === 0) return { ok: false, error: 'empty_audio' };
      if (bytes.length > maxAudioBytes) return { ok: false, error: 'audio_too_large' };

      const filename = safeAudioFilename(audio?.filename) || 'voice-note.m4a';
      const mimeType = safeAudioMimeType(audio?.mimeType) || 'audio/mp4';
      const form = new FormData();
      form.append('file', new Blob([bytes], { type: mimeType }), filename);
      form.append('model', GROQ_MODEL);
      form.append('temperature', '0');
      form.append('language', configuredLanguage);
      form.append('prompt', prompt);

      let response;
      try {
        response = await fetchImpl(GROQ_TRANSCRIPTION_URL, {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}` },
          body: form,
          signal: AbortSignal.timeout(timeoutMs),
          redirect: 'error',
        });
      } catch (error) {
        return { ok: false, error: isTimeoutError(error) ? 'timeout' : 'transcription_error' };
      }
      if (!response) return { ok: false, error: 'transcription_error' };
      if (response.status === 429) return { ok: false, error: 'rate_limited', status: 429 };
      if (response.redirected) return { ok: false, error: 'transcription_error' };
      if (!response.ok) return { ok: false, error: 'transcription_error', status: response.status };

      let data;
      try {
        data = await response.json();
      } catch {
        return { ok: false, error: 'invalid_response' };
      }
      const text = typeof data?.text === 'string' ? data.text.replace(/\s+/g, ' ').trim() : '';
      if (!text) return { ok: false, error: 'empty_transcript' };
      return { ok: true, text };
    },
  };
}

export function isTrustedAudioUrl(rawUrl, trustedOrigins = []) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  let url;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  return trustedOrigins.some((origin) => {
    try {
      return new URL(origin).origin === url.origin;
    } catch {
      return false;
    }
  });
}

async function readLimitedBody(response, maxBytes) {
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const chunk = toAudioBytes(value);
        if (!chunk) continue;
        total += chunk.length;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch { /* already closed */ }
          const error = new Error('audio_too_large');
          error.code = 'audio_too_large';
          throw error;
        }
        chunks.push(chunk);
      }
    } finally {
      try { reader.releaseLock(); } catch { /* release is best-effort */ }
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return bytes;
  }
  if (typeof response.arrayBuffer === 'function') {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > maxBytes) {
      const error = new Error('audio_too_large');
      error.code = 'audio_too_large';
      throw error;
    }
    return bytes;
  }
  return new Uint8Array(0);
}

export async function downloadAudioFromUrl({
  url,
  trustedOrigins = [],
  bearerToken = '',
  fetchImpl = globalThis.fetch,
  timeoutMs = AUDIO_TIMEOUT_MS,
  maxBytes = MAX_AUDIO_BYTES,
} = {}) {
  if (!isTrustedAudioUrl(url, trustedOrigins)) return { ok: false, error: 'untrusted_audio_url' };
  if (typeof fetchImpl !== 'function') return { ok: false, error: 'audio_download_failed' };

  const headers = {};
  const token = typeof bearerToken === 'string' ? bearerToken.trim() : '';
  if (token) headers.Authorization = `Bearer ${token}`;

  let response;
  try {
    response = await fetchImpl(url.trim(), {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return { ok: false, error: isTimeoutError(error) ? 'audio_timeout' : 'audio_download_failed' };
  }
  if (!response) return { ok: false, error: 'audio_download_failed' };
  if (response.redirected || (response.status >= 300 && response.status < 400)) {
    return { ok: false, error: 'audio_redirect_rejected' };
  }
  if (!response.ok) return { ok: false, error: 'audio_download_failed', status: response.status };

  const contentLength = typeof response.headers?.get === 'function'
    ? response.headers.get('content-length')
    : null;
  if (contentLength && Number(contentLength) > maxBytes) {
    try { await response.body?.cancel?.(); } catch { /* body already closed */ }
    return { ok: false, error: 'audio_too_large' };
  }

  let bytes;
  try {
    bytes = await readLimitedBody(response, maxBytes);
  } catch (error) {
    if (error?.code === 'audio_too_large') return { ok: false, error: 'audio_too_large' };
    return { ok: false, error: isTimeoutError(error) ? 'audio_timeout' : 'audio_download_failed' };
  }
  if (!bytes || bytes.length === 0) return { ok: false, error: 'empty_audio' };
  return { ok: true, bytes };
}
