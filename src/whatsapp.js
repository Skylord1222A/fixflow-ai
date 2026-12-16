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
  };
}

export function whatsappSenderKey(customer, customerKind) {
  const value = typeof customer === 'string' ? customer.trim() : '';
  if (!value) return '';
  const looksLikePhone = customerKind === 'phone_number' || /^\+?\d{7,15}$/.test(value);
  if (looksLikePhone) return `whatsapp:+${value.replace(/^\+/, '')}`;
  return `whatsapp:${value}`;
}

export function extractWhatsappMessageReceived(event) {
  if (!event || typeof event !== 'object' || event.type !== 'message.received') return null;
  const data = event.data;
  if (!data || typeof data !== 'object') return null;
  const message = data.message;
  if (!message || typeof message !== 'object') return null;

  const parts = Array.isArray(message.parts) ? message.parts : [];
  const text = parts
    .filter((part) => part && part.type === 'text' && typeof part.body === 'string')
    .map((part) => part.body)
    .join('\n');

  const chatId = typeof data.chat_id === 'string' && data.chat_id ? data.chat_id : null;
  const customer = typeof data.customer === 'string' && data.customer ? data.customer : null;
  const customerKind = typeof data.customer_kind === 'string' && data.customer_kind
    ? data.customer_kind
    : null;

  return {
    chatId,
    customer,
    customerKind,
    text,
    isFromMe: message.direction === 'outbound',
    messageId: typeof message.id === 'string' && message.id ? message.id : null,
    botNumber: typeof message.from === 'string' && message.from ? message.from : null,
  };
}
