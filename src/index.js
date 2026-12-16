import http from 'node:http';
import { createRequestHandler } from './app.js';
import { createBrain } from './brain.js';
import { readConfig } from './config.js';
import { createLinqClient } from './linq.js';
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
const handler = createRequestHandler({
  brain: createBrain(),
  turns: createTurnLog(),
  linq,
  webhookSecret: config.linqWebhookSecret,
  botNumbers: config.botNumbers,
  smsNumber: config.smsNumber,
  whatsapp,
  whatsappWebhookSecret: config.whatsappWebhookSecret,
});
const server = http.createServer(handler);

server.on('error', (error) => {
  console.error(`[fixflow] server error: ${error.code || error.name}`);
  process.exitCode = 1;
});

server.listen(config.port, '0.0.0.0', () => {
  console.log(`[fixflow] listening on 0.0.0.0:${config.port}`);
  console.log(`[fixflow] deterministic brain ready; state is in memory`);
  console.log(`[fixflow] SMS CTA: ${config.smsNumber ? 'live' : 'placeholder (LINQ_SMS_NUMBER not set)'}`);
  console.log(`[fixflow] webhook verification: ${config.linqWebhookSecret ? 'configured' : 'not configured'}`);
  console.log(`[fixflow] Linq reply sending: ${config.linqApiToken ? 'configured' : 'not configured'}`);
  console.log(`[fixflow] WhatsApp webhook verification: ${config.whatsappWebhookSecret ? 'configured' : 'not configured'}`);
  console.log(`[fixflow] WhatsApp reply sending: ${config.whatsappApiKey ? 'configured' : 'not configured'}`);
});
