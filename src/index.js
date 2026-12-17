import http from 'node:http';
import { createRequestHandler } from './app.js';
import { createBrain } from './brain.js';
import { readConfig } from './config.js';
import { createLinqClient } from './linq.js';
import { createPersistence } from './persistence.js';
import { createSupabaseStore } from './store.js';
import { createTurnLog } from './turns.js';
import { createWhatsappClient } from './whatsapp.js';

const config = readConfig(process.env);
const linq = createLinqClient({
  apiToken: config.linqApiToken,
  baseUrl: config.linqApiBaseUrl,
});
const whatsapp = createWhatsappClient({
  apiKey: config.whatsappApiKey,
  baseUrl: config.whatsappApiBaseUrl,
});

const brain = createBrain();
const turns = createTurnLog();
const store = createSupabaseStore({
  url: config.supabaseUrl,
  key: config.supabaseKey,
});
const persistence = createPersistence({
  store,
  brain,
  turns,
  logger: console,
});
await persistence.init();

const handler = createRequestHandler({
  brain,
  turns,
  persistence,
  linq,
  webhookSecret: config.linqWebhookSecret,
  botNumbers: config.botNumbers,
  smsNumber: config.smsNumber,
  whatsapp,
  whatsappWebhookSecret: config.whatsappWebhookSecret,
  whatsappApiKey: config.whatsappApiKey,
  groqApiKey: config.groqApiKey,
  groqLanguage: config.groqLanguage,
});
const server = http.createServer(handler);

server.on('error', (error) => {
  console.error(`[fixflow] server error: ${error.code || error.name}`);
  process.exitCode = 1;
});

server.listen(config.port, '0.0.0.0', () => {
  const persistenceInfo = persistence.status();
  console.log(`[fixflow] listening on 0.0.0.0:${config.port}`);
  console.log('[fixflow] deterministic brain ready');
  console.log(`[fixflow] persistence: ${persistenceInfo.status} (${persistenceInfo.durable ? 'durable via Supabase' : 'memory only'})`);
  console.log(`[fixflow] SMS CTA: ${config.smsNumber ? 'live' : 'placeholder (LINQ_SMS_NUMBER not set)'}`);
  console.log(`[fixflow] webhook verification: ${config.linqWebhookSecret ? 'configured' : 'not configured'}`);
  console.log(`[fixflow] Linq reply sending: ${config.linqApiToken ? 'configured' : 'not configured'}`);
  console.log(`[fixflow] WhatsApp webhook verification: ${config.whatsappWebhookSecret ? 'configured' : 'not configured'}`);
  console.log(`[fixflow] WhatsApp reply sending: ${config.whatsappApiKey ? 'configured' : 'not configured'}`);
  console.log(`[fixflow] voice transcription (Groq): ${config.groqApiKey ? `configured (${config.groqLanguage})` : 'not configured'}`);
});
