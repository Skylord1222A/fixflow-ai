import assert from 'node:assert/strict';
import test from 'node:test';
import { createFakeLinq, startTestServer, TEST_WEBHOOK_SECRET } from './helpers.js';

function withServer(t, overrides) {
  return startTestServer(overrides).then((server) => {
    t.after(() => server.close());
    return server;
  });
}

async function postBrain(baseUrl, payload) {
  const response = await fetch(`${baseUrl}/api/brain`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { response, status: response.status, json, text };
}

test('GET / shows a live sms: START CTA above the fold when an SMS number is configured', async (t) => {
  const server = await withServer(t, { smsNumber: '+14155551234' });
  const response = await fetch(server.url('/'));
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/html; charset=utf-8/);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('x-frame-options'), null);
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');

  const csp = response.headers.get('content-security-policy');
  assert.ok(csp.includes("default-src 'self'"));
  assert.ok(csp.includes("script-src 'self'"));
  assert.ok(csp.includes("style-src 'self'"));
  assert.ok(csp.includes("frame-ancestors 'self' https://app.merryshipmas.com"));
  assert.ok(!csp.includes("frame-ancestors 'none'"));

  const html = await response.text();
  assert.match(
    html,
    /<a id="text-start"[^>]*href="sms:\+14155551234\?&body=START"[^>]*data-sms-state="live"/,
  );
  assert.ok(html.includes('SMS LINE LIVE'));
  assert.ok(html.includes('Text START to FixFlow'));
  assert.ok(html.includes('+1 (415) 555-1234'));
  assert.ok(!html.includes('LINQ_SMS_NUMBER'));
  assert.ok(!html.includes('TEXT-TO-JOB WORKBENCH'));
  assert.ok(!html.includes('TEXT-TO-JOB LIVE'));
  assert.ok(!html.includes('Try the brain'));
  assert.ok(!html.includes('Demo shop'));
  assert.ok(!html.includes('MOCK PHOTOS'));
  assert.ok(!html.includes('Mock photos'));
  assert.ok(!html.includes('SANDBOX NUMBER PENDING'));
  assert.ok(!html.includes('SMS START button pending'));
  assert.ok(!html.includes('__SMS_'));
  assert.ok(!html.includes('__SETUP_NOTE__'));

  // CTA and live tester are in the hero, before the phone visual and later sections.
  const ctaIndex = html.indexOf('data-testid="sms-cta"');
  const testerIndex = html.indexOf('id="tester"');
  const formIndex = html.indexOf('id="tester-form"');
  const chatIndex = html.indexOf('id="chat-log"');
  const visualIndex = html.indexOf('class="hero-visual"');
  const howItWorksIndex = html.indexOf('id="how-it-works"');
  assert.ok(ctaIndex > 0, 'CTA should exist');
  assert.ok(testerIndex > 0, 'web tester should exist');
  assert.ok(ctaIndex < testerIndex, 'CTA should come before the web tester in the hero');
  assert.ok(testerIndex < formIndex, 'tester input should be inside the web tester');
  assert.ok(formIndex < chatIndex, 'tester input and Send should come before the chat log');
  assert.ok(html.includes('id="tester-input"'));
  assert.ok(html.includes('id="send-button"'));
  assert.ok(ctaIndex < visualIndex, 'CTA should come before the phone visual');
  assert.ok(testerIndex < howItWorksIndex, 'web tester should be above the fold, before later sections');
  assert.ok(ctaIndex < howItWorksIndex, 'CTA should be above the fold, before later sections');

  // No inline scripts or inline style attributes (strict CSP compatibility).
  assert.ok(!/<script(?![^>]*\bsrc=)/i.test(html), 'no inline scripts');
  assert.ok(!/\sstyle="/i.test(html), 'no inline style attributes');
  assert.ok(html.includes('<script src="/app.js" defer></script>'));
  assert.ok(html.includes('<link rel="stylesheet" href="/styles.css">'));
});

test('GET / shows a clearly marked placeholder CTA, not a fake SMS link, when no number is configured', async (t) => {
  const server = await withServer(t, { smsNumber: null });
  const response = await fetch(server.url('/'));
  assert.equal(response.status, 200);
  const html = await response.text();

  assert.match(html, /<a id="text-start"[^>]*href="#sandbox-pending"[^>]*data-sms-state="pending"[^>]*aria-disabled="true"/);
  assert.ok(html.includes('SMS NUMBER PENDING'));
  assert.ok(html.includes('SMS START button pending'));
  assert.ok(html.includes('SMS button placeholder'));
  assert.ok(html.includes('Placeholder only - no live number is set yet.'));
  assert.ok(!html.includes('LINQ_SMS_NUMBER'));
  assert.ok(!html.includes('Sandbox number pending.'));
  assert.ok(!html.includes('href="sms:'), 'pending page must not expose a fake sms: link');
  assert.ok(!html.includes('SMS LINE LIVE'));
  assert.ok(!html.includes('__SMS_'));
  assert.ok(!html.includes('__SETUP_NOTE__'));

  const ctaIndex = html.indexOf('data-testid="sms-cta"');
  const testerIndex = html.indexOf('id="tester"');
  const visualIndex = html.indexOf('class="hero-visual"');
  assert.ok(ctaIndex > 0 && ctaIndex < visualIndex);
  assert.ok(testerIndex > ctaIndex && testerIndex < visualIndex);

  // An invalid E.164 value must also fall back to the placeholder.
  const invalidServer = await withServer(t, { smsNumber: '415-555-1234' });
  const invalidHtml = await (await fetch(invalidServer.url('/'))).text();
  assert.ok(invalidHtml.includes('data-sms-state="pending"'));
  assert.ok(!invalidHtml.includes('href="sms:'));
  assert.ok(!invalidHtml.includes('415-555-1234'));
});

test('GET / organizes extra content into tabs below the hero with a one-sentence purpose', async (t) => {
  const server = await withServer(t);
  const response = await fetch(server.url('/'));
  assert.equal(response.status, 200);
  const html = await response.text();

  const lede = html.match(/<p class="hero-lede">([\s\S]*?)<\/p>/);
  assert.ok(lede, 'hero purpose should exist');
  const sentences = lede[1].match(/[.!?](\s|$)/g) || [];
  assert.equal(sentences.length, 1, 'hero purpose should be one sentence');

  assert.ok(html.includes('id="how-to-try"'));
  assert.ok(html.includes('HOW TO TRY IT'));
  assert.ok(html.includes('role="tablist"'));
  assert.match(html, /<button[^>]*id="tab-how"[^>]*aria-selected="true"[^>]*aria-controls="how-it-works"[^>]*data-tab-target="how-it-works"/);
  assert.match(html, /<button[^>]*id="tab-commands"[^>]*aria-selected="false"[^>]*aria-controls="commands"[^>]*data-tab-target="commands"/);
  assert.match(html, /<button[^>]*id="tab-privacy"[^>]*aria-selected="false"[^>]*aria-controls="privacy"[^>]*data-tab-target="privacy"/);
  assert.match(html, /<div id="how-it-works" class="tab-panel" role="tabpanel"[^>]*>/);
  assert.match(html, /<div id="commands" class="tab-panel" role="tabpanel"[^>]*hidden>/);
  assert.match(html, /<div id="privacy" class="tab-panel" role="tabpanel"[^>]*hidden>/);

  const testerIndex = html.indexOf('id="tester"');
  const tabsIndex = html.indexOf('role="tablist"');
  assert.ok(testerIndex > 0 && tabsIndex > testerIndex, 'tabs should sit below the above-fold hero');
});

test('GET /api/health returns 200 JSON with integration flags only, never secrets or phone numbers', async (t) => {
  const server = await withServer(t, {
    smsNumber: '+14155551234',
    botNumbers: ['+14155551234', '+14155559999'],
    webhookSecret: TEST_WEBHOOK_SECRET,
    linq: createFakeLinq(),
  });

  const response = await fetch(server.url('/api/health'));
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^application\/json; charset=utf-8/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const json = await response.json();

  assert.equal(json.status, 'ok');
  assert.equal(json.service, 'fixflow-ai');
  assert.equal(json.version, '0.1.0');
  assert.equal(json.brain, 'deterministic');
  assert.ok(!Number.isNaN(Date.parse(json.time)));
  assert.deepEqual(json.integrations, {
    linqWebhookSecretConfigured: true,
    linqApiTokenConfigured: true,
    linqSmsNumberConfigured: true,
    linqBotNumberFilterConfigured: true,
  });
  assert.ok(response.headers.get('content-security-policy'));

  const raw = JSON.stringify(json);
  assert.ok(!raw.includes('whsec_'));
  assert.ok(!raw.includes(TEST_WEBHOOK_SECRET.slice('whsec_'.length)));
  assert.ok(!raw.includes('+14155551234'));
  assert.ok(!raw.includes('+14155559999'));
  assert.deepEqual(Object.keys(json.integrations).sort(), [
    'linqApiTokenConfigured',
    'linqBotNumberFilterConfigured',
    'linqSmsNumberConfigured',
    'linqWebhookSecretConfigured',
  ]);

  const bare = await withServer(t, {
    smsNumber: null,
    botNumbers: [],
    webhookSecret: '',
    linq: null,
  });
  const bareResponse = await fetch(bare.url('/api/health'));
  assert.equal(bareResponse.status, 200);
  const bareJson = await bareResponse.json();
  assert.deepEqual(bareJson.integrations, {
    linqWebhookSecretConfigured: false,
    linqApiTokenConfigured: false,
    linqSmsNumberConfigured: false,
    linqBotNumberFilterConfigured: false,
  });
});

test('POST /api/brain shares the deterministic brain and /api/turns returns only the last 5 turns, redacted', async (t) => {
  const server = await withServer(t);
  const sender = 'shop-one';
  const customerLine = 'JOB: Jane Doe, call +14155550101 or jane@example.com about grinding, high';

  const start = await postBrain(server.baseUrl, { sender, message: 'START' });
  assert.equal(start.status, 200);
  assert.equal(start.json.ok, true);
  assert.equal(start.json.intent, 'start');

  const job = await postBrain(server.baseUrl, { sender, message: customerLine });
  assert.equal(job.json.intent, 'job_created');
  assert.equal(job.json.ticketId, 'FF-001');
  assert.ok(job.json.reply.includes('+14155550101'));
  assert.ok(job.json.reply.includes('jane@example.com'));

  const quote = await postBrain(server.baseUrl, { sender, message: 'QUOTE FF-001 250' });
  assert.equal(quote.json.intent, 'quote_recorded');
  const done = await postBrain(server.baseUrl, { sender, message: 'DONE FF-001' });
  assert.equal(done.json.intent, 'job_done');
  const paid = await postBrain(server.baseUrl, { sender, message: 'PAID FF-001' });
  assert.equal(paid.json.intent, 'payment_recorded');
  const list = await postBrain(server.baseUrl, { sender, message: 'LIST' });
  assert.equal(list.json.intent, 'list_empty');

  const turnsResponse = await fetch(server.url('/api/turns'));
  assert.equal(turnsResponse.status, 200);
  assert.equal(turnsResponse.headers.get('cache-control'), 'no-store');
  const turnsJson = await turnsResponse.json();
  assert.equal(turnsJson.limit, 5);
  assert.equal(turnsJson.count, 5);
  assert.equal(turnsJson.turns.length, 5);
  assert.deepEqual(
    turnsJson.turns.map((turn) => turn.intent),
    ['job_created', 'quote_recorded', 'job_done', 'payment_recorded', 'list_empty'],
  );
  assert.ok(turnsJson.turns.every((turn) => turn.channel === 'web'));
  assert.ok(turnsJson.turns.every((turn) => turn.sender === 'web:shop-one'));
  assert.ok(turnsJson.turns.every((turn) => typeof turn.at === 'string' && !Number.isNaN(Date.parse(turn.at))));

  const serialized = JSON.stringify(turnsJson);
  assert.ok(!serialized.includes('+14155550101'), 'raw phone number must be redacted');
  assert.ok(!serialized.includes('jane@example.com'), 'raw email must be redacted');
  assert.ok(serialized.includes('[redacted-phone]'));
  assert.ok(serialized.includes('[redacted-email]'));
  assert.ok(turnsJson.turns[0].reply.includes('[redacted-phone]'));
  assert.ok(turnsJson.turns[0].reply.includes('[redacted-email]'));
  assert.ok(turnsJson.turns[0].input.includes('[redacted-phone]'));
  assert.ok(turnsJson.turns[0].input.includes('[redacted-email]'));

  // Default sender works under the web: namespace without creating a workspace on START.
  const defaultSender = await postBrain(server.baseUrl, { message: 'START' });
  assert.equal(defaultSender.status, 200);
  assert.equal(defaultSender.json.intent, 'start');
  assert.equal(server.brain.workspaces.size, 1);
  assert.ok(server.brain.workspaces.has('web:shop-one'));
  assert.ok(!server.brain.workspaces.has('web-demo'));

  // Web callers cannot reach an SMS tenant or another web shop by passing a phone-like sender.
  const impostor = await postBrain(server.baseUrl, { sender: '+14155550101', message: 'LIST' });
  assert.equal(impostor.status, 200);
  assert.equal(impostor.json.intent, 'list_empty');
  assert.ok(impostor.json.reply.startsWith('No open jobs.'));

  const afterImpostor = await (await fetch(server.url('/api/turns'))).json();
  const lastTurn = afterImpostor.turns[afterImpostor.turns.length - 1];
  assert.equal(lastTurn.sender, 'web:[redacted-phone]');
  assert.ok(!JSON.stringify(afterImpostor).includes('+14155550101'));

  // Default sender maps to a separate web:web-demo workspace starting at FF-001.
  const defaultJob = await postBrain(server.baseUrl, { message: 'JOB: Default Shop, test issue, low' });
  assert.equal(defaultJob.json.intent, 'job_created');
  assert.equal(defaultJob.json.ticketId, 'FF-001');
  assert.ok(server.brain.workspaces.has('web:web-demo'));
  assert.equal(server.brain.workspaces.get('web:web-demo').nextTicket, 2);

  const health = await (await fetch(server.url('/api/health'))).json();
  assert.equal(health.status, 'ok');
});

test('API validation: bad JSON, bad fields, wrong methods, unknown routes, and unknown commands', async (t) => {
  const server = await withServer(t);

  const badJson = await postBrain(server.baseUrl, '{bad');
  assert.equal(badJson.status, 400);
  assert.equal(badJson.json.error, 'invalid_json');
  assert.ok(badJson.json.hint.includes('START'));

  const arrayBody = await postBrain(server.baseUrl, '[]');
  assert.equal(arrayBody.status, 400);
  assert.equal(arrayBody.json.error, 'invalid_request');

  const missingMessage = await postBrain(server.baseUrl, { sender: 'demo' });
  assert.equal(missingMessage.status, 400);
  assert.equal(missingMessage.json.error, 'invalid_message');

  const numericMessage = await postBrain(server.baseUrl, { message: 42 });
  assert.equal(numericMessage.status, 400);
  assert.equal(numericMessage.json.error, 'invalid_message');

  const badSender = await postBrain(server.baseUrl, { sender: 'bad\nsender', message: 'START' });
  assert.equal(badSender.status, 400);
  assert.equal(badSender.json.error, 'invalid_sender');

  const longSender = await postBrain(server.baseUrl, { sender: 'a'.repeat(129), message: 'START' });
  assert.equal(longSender.status, 400);
  assert.equal(longSender.json.error, 'invalid_sender');

  const longMessage = await postBrain(server.baseUrl, { message: 'x'.repeat(1001) });
  assert.equal(longMessage.status, 400);
  assert.equal(longMessage.json.error, 'message_too_long');

  const hugeBody = await postBrain(server.baseUrl, JSON.stringify({ message: 'x'.repeat(20_000) }));
  assert.equal(hugeBody.status, 413);
  assert.equal(hugeBody.json.error, 'payload_too_large');

  const unknownCommand = await postBrain(server.baseUrl, { sender: 'demo', message: 'do the thing' });
  assert.equal(unknownCommand.status, 200);
  assert.equal(unknownCommand.json.intent, 'unknown');
  assert.ok(unknownCommand.json.reply.includes("I didn't recognize that command."));
  assert.ok(unknownCommand.json.reply.includes('JOB: Jane Doe, brake pads grinding, high'));

  const getBrain = await fetch(server.url('/api/brain'));
  assert.equal(getBrain.status, 405);
  assert.equal(getBrain.headers.get('allow'), 'POST');
  assert.equal((await getBrain.json()).error, 'method_not_allowed');

  const getWebhook = await fetch(server.url('/webhook'));
  assert.equal(getWebhook.status, 405);
  assert.equal(getWebhook.headers.get('allow'), 'POST');
  assert.equal((await getWebhook.json()).error, 'method_not_allowed');

  const notFound = await fetch(server.url('/nope'));
  assert.equal(notFound.status, 404);
  assert.deepEqual(await notFound.json(), { error: 'not_found' });

  // Static assets are served for the page, but path traversal is just a 404.
  const css = await fetch(server.url('/styles.css'));
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /^text\/css/);
  const js = await fetch(server.url('/app.js'));
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type'), /^text\/javascript/);
  const icon = await fetch(server.url('/favicon.svg'));
  assert.equal(icon.status, 200);
  assert.match(icon.headers.get('content-type'), /^image\/svg\+xml/);
  const traversal = await fetch(server.url('/..%2F..%2Fpackage.json'));
  assert.equal(traversal.status, 404);

  // Validation errors did not append turns; only the unknown command did.
  const turns = await (await fetch(server.url('/api/turns'))).json();
  assert.equal(turns.count, 1);
  assert.equal(turns.turns[0].intent, 'unknown');
});
