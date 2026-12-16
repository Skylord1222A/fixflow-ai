import { DEFAULT_LINQ_BASE_URL } from './config.js';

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

  return {
    chatId: typeof chatId === 'string' && chatId ? chatId : null,
    sender: typeof sender === 'string' && sender ? sender : null,
    botNumber: typeof botNumber === 'string' && botNumber ? botNumber : null,
    text,
    isGroup,
    isFromMe,
    messageId,
  };
}
