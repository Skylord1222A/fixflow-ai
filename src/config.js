export const DEFAULT_LINQ_BASE_URL = 'https://api.linqapp.com/api/partner/v3';
export const DEFAULT_WHATSAPP_BASE_URL = 'https://whatsapp.messages.api.linqapp.com/v1';
export const E164_PATTERN = /^\+[1-9]\d{7,14}$/;

function clean(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function isE164(value) {
  return typeof value === 'string' && E164_PATTERN.test(value);
}

export function readConfig(env = process.env) {
  const parsedPort = Number.parseInt(clean(env.PORT), 10);
  const port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : 3000;
  const smsCandidate = clean(env.LINQ_SMS_NUMBER);

  return {
    port,
    smsNumber: isE164(smsCandidate) ? smsCandidate : null,
    botNumbers: clean(env.LINQ_AGENT_BOT_NUMBERS)
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean),
    linqWebhookSecret: clean(env.LINQ_WEBHOOK_SECRET),
    linqApiToken: clean(env.LINQ_API_TOKEN),
    linqApiBaseUrl: (clean(env.LINQ_API_BASE_URL) || DEFAULT_LINQ_BASE_URL).replace(/\/+$/, ''),
    whatsappApiKey: clean(env.LINQ_WHATSAPP_API_KEY),
    whatsappWebhookSecret: clean(env.LINQ_WHATSAPP_WEBHOOK_SECRET),
    whatsappApiBaseUrl: (clean(env.LINQ_WHATSAPP_API_BASE_URL) || DEFAULT_WHATSAPP_BASE_URL).replace(/\/+$/, ''),
    groqApiKey: clean(env.GROQ_API_KEY),
    groqLanguage: clean(env.GROQ_LANGUAGE) || 'en',
    supabaseUrl: clean(env.SUPABASE_URL),
    supabaseKey: clean(env.SUPABASE_SECRET_KEY) || clean(env.SUPABASE_SERVICE_ROLE_KEY),
  };
}
