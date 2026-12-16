import assert from 'node:assert/strict';
import test from 'node:test';
import { createBrain, formatMoney } from '../src/brain.js';
import {
  CURRENCY_CODES,
  detectCurrency,
  formatCurrencyLabel,
  formatMoneyForCurrency,
  normalizeCurrencyCode,
} from '../src/currency.js';
import { buildWebhookEvent, postWebhook, SENDER_A, startTestServer } from './helpers.js';

const NG_SENDER = '+2348012345678';
const US_SENDER = '+14155550101';
const GB_SENDER = '+447911123456';
const GH_SENDER = '+233201234567';
const KE_SENDER = '+254712345678';
const ZA_SENDER = '+27821234567';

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

test('currency detection maps country prefixes, WhatsApp prefixes, web, and unknown senders', () => {
  assert.equal(detectCurrency(NG_SENDER), 'NGN');
  assert.equal(detectCurrency('whatsapp:+2348012345678'), 'NGN');
  assert.equal(detectCurrency('wa:+2348012345678'), 'NGN');
  assert.equal(detectCurrency('2348012345678'), 'NGN');
  assert.equal(detectCurrency(US_SENDER), 'USD');
  assert.equal(detectCurrency(GB_SENDER), 'GBP');
  assert.equal(detectCurrency(GH_SENDER), 'GHS');
  assert.equal(detectCurrency(KE_SENDER), 'KES');
  assert.equal(detectCurrency(ZA_SENDER), 'ZAR');

  // Unknown or missing country prefixes default to USD; web tester defaults to NGN.
  assert.equal(detectCurrency('+9991234567'), 'USD');
  assert.equal(detectCurrency('+81123456789'), 'USD');
  assert.equal(detectCurrency('whatsapp:some_username'), 'USD');
  assert.equal(detectCurrency(''), 'USD');
  assert.equal(detectCurrency(null), 'USD');
  assert.equal(detectCurrency('web:shop-one'), 'NGN');

  assert.deepEqual(CURRENCY_CODES, ['NGN', 'USD', 'GBP', 'GHS', 'KES', 'ZAR']);
  assert.equal(normalizeCurrencyCode('ngn'), 'NGN');
  assert.equal(normalizeCurrencyCode(' Usd '), 'USD');
  assert.equal(normalizeCurrencyCode('EUR'), null);
  assert.equal(normalizeCurrencyCode(''), null);
  assert.equal(normalizeCurrencyCode(123), null);

  assert.equal(formatMoneyForCurrency(25000, 'NGN'), '₦250.00');
  assert.equal(formatMoneyForCurrency(25000, 'USD'), '$250.00');
  assert.equal(formatMoneyForCurrency(25000, 'GBP'), '£250.00');
  assert.equal(formatMoneyForCurrency(25000, 'GHS'), 'GHS 250.00');
  assert.equal(formatMoneyForCurrency(25000, 'KES'), 'KES 250.00');
  assert.equal(formatMoneyForCurrency(25000, 'ZAR'), 'ZAR 250.00');
  assert.equal(formatMoneyForCurrency(130050, 'NGN'), '₦1,300.50');
  assert.equal(formatMoneyForCurrency(25000, 'EUR'), '$250.00');
  assert.equal(formatMoneyForCurrency(0, 'NGN'), '₦0.00');
  assert.equal(formatMoney(25000), '$250.00');
  assert.equal(formatMoney(25000, 'NGN'), '₦250.00');
  assert.equal(formatCurrencyLabel('NGN'), 'NGN (₦)');
  assert.equal(formatCurrencyLabel('USD'), 'USD ($)');
  assert.equal(formatCurrencyLabel('GBP'), 'GBP (£)');
  assert.equal(formatCurrencyLabel('GHS'), 'GHS');
  assert.equal(formatCurrencyLabel('KES'), 'KES');
  assert.equal(formatCurrencyLabel('ZAR'), 'ZAR');
});

test('+234 sender gets NGN in START, quote, STATUS, DONE, PAID, LIST, and receipt', () => {
  const brain = createBrain({ now: () => new Date('2026-12-16T10:00:00.000Z') });

  const start = brain.respond(NG_SENDER, 'START');
  assert.equal(start.intent, 'start');
  assert.ok(start.reply.startsWith('FixFlow AI here - run service jobs by text. No app, no login.'));
  assert.ok(start.reply.includes('Currency: NGN (₦) - amounts format like ₦250.00. Send CURRENCY NGN or CURRENCY USD to switch.'));

  const job = brain.respond(NG_SENDER, 'JOB: Ade Motors, brake pads grinding, high');
  assert.equal(job.intent, 'job_created');
  assert.equal(job.ticketId, 'FF-001');

  const quote = brain.respond(NG_SENDER, 'QUOTE FF-001 250');
  assert.equal(quote.intent, 'quote_recorded');
  assert.ok(quote.reply.includes('Quote recorded for FF-001: ₦250.00.'));
  assert.ok(quote.reply.includes('"Hi Ade Motors - your quote for brake pads grinding is ₦250.00. Reply with any questions or to approve the work."'));
  assert.ok(!quote.reply.includes('$'));

  const status = brain.respond(NG_SENDER, 'STATUS FF-001');
  assert.equal(status.intent, 'status');
  assert.ok(status.reply.includes('Quote: ₦250.00'));
  assert.ok(status.reply.includes('Quote set at ₦250.00 [QUOTED]'));
  assert.ok(!status.reply.includes('$'));

  const done = brain.respond(NG_SENDER, 'DONE FF-001');
  assert.equal(done.intent, 'job_done');
  assert.ok(done.reply.includes('Completion report - FF-001'));
  assert.ok(done.reply.includes('Quote: ₦250.00'));
  assert.ok(done.reply.includes('Payment is not recorded yet.'));
  assert.ok(!done.reply.includes('$'));

  // A second open job proves LIST formats quotes in NGN alongside the closed receipt.
  const jobTwo = brain.respond(NG_SENDER, 'JOB: Bola Shop, rewiring, normal');
  assert.equal(jobTwo.ticketId, 'FF-002');
  const quoteTwo = brain.respond(NG_SENDER, 'QUOTE FF-002 1300.50');
  assert.equal(quoteTwo.intent, 'quote_recorded');
  assert.ok(quoteTwo.reply.includes('Quote recorded for FF-002: ₦1,300.50.'));

  const list = brain.respond(NG_SENDER, 'LIST');
  assert.equal(list.intent, 'list');
  assert.ok(list.reply.startsWith('Open jobs (2):'));
  assert.ok(list.reply.includes('FF-001 | DONE | Ade Motors | ₦250.00 | brake pads grinding [high]'));
  assert.ok(list.reply.includes('FF-002 | QUOTED | Bola Shop | ₦1,300.50 | rewiring [normal]'));
  assert.ok(!list.reply.includes('$'));

  const paid = brain.respond(NG_SENDER, 'PAID FF-001');
  assert.equal(paid.intent, 'payment_recorded');
  assert.ok(paid.reply.startsWith('Receipt - FF-001'));
  assert.ok(paid.reply.includes('Payment recorded: ₦250.00 (marked PAID by the shop)'));
  assert.ok(paid.reply.includes('Quote: ₦250.00'));
  assert.ok(paid.reply.includes('History: NEW -> QUOTED -> DONE -> PAID'));
  assert.ok(!paid.reply.includes('$'));

  const afterPaid = brain.respond(NG_SENDER, 'LIST');
  assert.ok(afterPaid.reply.startsWith('Open jobs (1):'));
  assert.ok(afterPaid.reply.includes('FF-002 | QUOTED | Bola Shop | ₦1,300.50'));
  assert.ok(!afterPaid.reply.includes('FF-001'));
});

test('+1 sender gets USD; +44, +233, +254, +27, and unknown prefixes resolve to their currencies', () => {
  const brain = createBrain({ now: () => new Date('2026-12-16T10:00:00.000Z') });

  const start = brain.respond(US_SENDER, 'START');
  assert.ok(start.reply.includes('Currency: USD ($) - amounts format like $250.00.'));

  brain.respond(US_SENDER, 'JOB: Jane Doe, brake pads grinding, high');
  const quote = brain.respond(US_SENDER, 'QUOTE FF-001 250');
  assert.equal(quote.intent, 'quote_recorded');
  assert.ok(quote.reply.includes('Quote recorded for FF-001: $250.00.'));
  assert.ok(quote.reply.includes('your quote for brake pads grinding is $250.00.'));
  assert.ok(!quote.reply.includes('₦'));

  brain.respond(US_SENDER, 'DONE FF-001');
  const receipt = brain.respond(US_SENDER, 'PAID FF-001');
  assert.equal(receipt.intent, 'payment_recorded');
  assert.ok(receipt.reply.includes('Payment recorded: $250.00 (marked PAID by the shop)'));
  assert.ok(receipt.reply.includes('Quote: $250.00'));
  assert.ok(!receipt.reply.includes('₦'));

  const cases = [
    [GB_SENDER, 'GBP', '£250.00'],
    [GH_SENDER, 'GHS', 'GHS 250.00'],
    [KE_SENDER, 'KES', 'KES 250.00'],
    [ZA_SENDER, 'ZAR', 'ZAR 250.00'],
    ['+9991234567', 'USD', '$250.00'],
    ['+81123456789', 'USD', '$250.00'],
  ];

  for (const [sender, code, formatted] of cases) {
    assert.equal(brain.currencyFor(sender), code, `${sender} should resolve to ${code}`);
    const startReply = brain.respond(sender, 'START');
    assert.ok(startReply.reply.includes(`Currency: ${formatCurrencyLabel(code)} - amounts format like ${formatted}.`), sender);
    brain.respond(sender, 'JOB: Test Customer, test issue, low');
    const q = brain.respond(sender, 'QUOTE FF-001 250');
    assert.equal(q.intent, 'quote_recorded', sender);
    assert.ok(q.reply.includes(`Quote recorded for FF-001: ${formatted}.`), `${sender} quote should use ${formatted}`);
    brain.respond(sender, 'DONE FF-001');
    const p = brain.respond(sender, 'PAID FF-001');
    assert.equal(p.intent, 'payment_recorded', sender);
    assert.ok(p.reply.includes(`Payment recorded: ${formatted} (marked PAID by the shop)`), `${sender} receipt should use ${formatted}`);
  }
});

test('CURRENCY NGN / CURRENCY USD overrides per sender, re-renders existing quotes, and rejects invalid codes', () => {
  const brain = createBrain({ now: () => new Date('2026-12-16T10:00:00.000Z') });

  brain.respond(NG_SENDER, 'JOB: Ada Motors, oil change, low');
  const quote = brain.respond(NG_SENDER, 'QUOTE FF-001 250');
  assert.ok(quote.reply.includes('Quote recorded for FF-001: ₦250.00.'));

  const toUsd = brain.respond(NG_SENDER, 'CURRENCY USD');
  assert.equal(toUsd.intent, 'currency_set');
  assert.ok(toUsd.reply.includes('Currency set to USD ($).'));
  assert.ok(toUsd.reply.includes('Quotes and receipts will use $250.00.'));
  assert.equal(brain.currencyFor(NG_SENDER), 'USD');

  // Existing quote and history re-render in the new currency.
  const statusUsd = brain.respond(NG_SENDER, 'STATUS FF-001');
  assert.ok(statusUsd.reply.includes('Quote: $250.00'));
  assert.ok(statusUsd.reply.includes('Quote set at $250.00 [QUOTED]'));
  assert.ok(!statusUsd.reply.includes('₦'));

  // Updating the quote formats both old and new amounts in the current currency.
  const updated = brain.respond(NG_SENDER, 'QUOTE FF-001 1300.50');
  assert.equal(updated.intent, 'quote_updated');
  assert.ok(updated.reply.includes('Quote updated for FF-001: $1,300.50 (was $250.00).'));
  const statusUpdated = brain.respond(NG_SENDER, 'STATUS FF-001');
  assert.ok(statusUpdated.reply.includes('Quote updated from $250.00 to $1,300.50 [QUOTED]'));

  // Lowercase override is accepted; switching back to NGN renders DONE, PAID, and LIST in NGN.
  const toNgn = brain.respond(NG_SENDER, 'currency ngn');
  assert.equal(toNgn.intent, 'currency_set');
  assert.ok(toNgn.reply.includes('Currency set to NGN (₦).'));
  assert.equal(brain.currencyFor(NG_SENDER), 'NGN');

  const done = brain.respond(NG_SENDER, 'DONE FF-001');
  assert.ok(done.reply.includes('Quote: ₦1,300.50'));
  const list = brain.respond(NG_SENDER, 'LIST');
  assert.ok(list.reply.includes('FF-001 | DONE | Ada Motors | ₦1,300.50'));
  const paid = brain.respond(NG_SENDER, 'PAID FF-001');
  assert.ok(paid.reply.includes('Payment recorded: ₦1,300.50 (marked PAID by the shop)'));
  assert.ok(paid.reply.includes('Quote: ₦1,300.50'));
  assert.ok(!paid.reply.includes('$'));

  const start = brain.respond(NG_SENDER, 'START');
  assert.ok(start.reply.includes('Currency: NGN (₦) - amounts format like ₦250.00.'));

  // An override on one sender never leaks into another sender's workspace.
  const usToNgn = brain.respond(US_SENDER, 'CURRENCY NGN');
  assert.equal(usToNgn.intent, 'currency_set');
  brain.respond(US_SENDER, 'JOB: US Customer, tune up, low');
  const usQuote = brain.respond(US_SENDER, 'QUOTE FF-001 250');
  assert.ok(usQuote.reply.includes('Quote recorded for FF-001: ₦250.00.'));

  const otherNg = brain.respond('+2348012345679', 'JOB: Other NG, fan repair, low');
  assert.equal(otherNg.intent, 'job_created');
  const otherQuote = brain.respond('+2348012345679', 'QUOTE FF-001 250');
  assert.ok(otherQuote.reply.includes('Quote recorded for FF-001: ₦250.00.'));

  // US sender overrides to USD-independent default when no override is set.
  const freshUs = brain.respond('+14155550199', 'JOB: Fresh US, wiring, low');
  assert.equal(freshUs.intent, 'job_created');
  const freshUsQuote = brain.respond('+14155550199', 'QUOTE FF-001 250');
  assert.ok(freshUsQuote.reply.includes('Quote recorded for FF-001: $250.00.'));

  // Invalid and missing codes return a helpful error and leave the override untouched.
  const before = brain.currencyFor(NG_SENDER);
  for (const input of ['CURRENCY', 'CURRENCY EUR', 'CURRENCY 123', 'CURRENCY US DD']) {
    const invalid = brain.respond(NG_SENDER, input);
    assert.equal(invalid.intent, 'currency_format_error', input);
    assert.ok(invalid.reply.includes('Unsupported currency. Use one of: NGN, USD, GBP, GHS, KES, ZAR.'));
    assert.ok(invalid.reply.includes('Example: CURRENCY NGN'));
  }
  assert.equal(brain.currencyFor(NG_SENDER), before);
});

test('signed iMessage/SMS webhook uses the sender country currency and keeps webhook replies untouched', async (t) => {
  const server = await startTestServer();
  t.after(() => server.close());

  const start = await postWebhook(server.baseUrl, buildWebhookEvent({
    eventId: 'evt_ng_start',
    sender: NG_SENDER,
    chatId: 'chat_ng',
    text: 'START',
  }));
  assert.equal(start.status, 200);
  assert.equal(start.json.intent, 'start');
  assert.ok(server.linq.sent[0].text.includes('Currency: NGN (₦) - amounts format like ₦250.00.'));

  await postWebhook(server.baseUrl, buildWebhookEvent({
    eventId: 'evt_ng_job',
    sender: NG_SENDER,
    chatId: 'chat_ng',
    text: 'JOB: Lagos Auto, brake pads grinding, high',
  }));
  const quote = await postWebhook(server.baseUrl, buildWebhookEvent({
    eventId: 'evt_ng_quote',
    sender: NG_SENDER,
    chatId: 'chat_ng',
    text: 'QUOTE FF-001 250',
  }));
  assert.equal(quote.status, 200);
  assert.equal(quote.json.intent, 'quote_recorded');
  assert.ok(server.linq.sent[2].text.includes('Quote recorded for FF-001: ₦250.00.'));

  const status = await postWebhook(server.baseUrl, buildWebhookEvent({
    eventId: 'evt_ng_status',
    sender: NG_SENDER,
    chatId: 'chat_ng',
    text: 'STATUS FF-001',
  }));
  assert.equal(status.json.intent, 'status');
  assert.ok(server.linq.sent[3].text.includes('Quote: ₦250.00'));
  assert.ok(server.linq.sent[3].text.includes('Quote set at ₦250.00 [QUOTED]'));

  // A separate +1 sender keeps USD in the same running server.
  await postWebhook(server.baseUrl, buildWebhookEvent({
    eventId: 'evt_us_job',
    sender: SENDER_A,
    chatId: 'chat_us',
    text: 'JOB: US Auto, brake pads grinding, high',
  }));
  const usQuote = await postWebhook(server.baseUrl, buildWebhookEvent({
    eventId: 'evt_us_quote',
    sender: SENDER_A,
    chatId: 'chat_us',
    text: 'QUOTE FF-001 250',
  }));
  assert.equal(usQuote.json.intent, 'quote_recorded');
  assert.ok(server.linq.sent[5].text.includes('Quote recorded for FF-001: $250.00.'));

  const turns = server.turns.recent();
  assert.equal(turns.length, 5);
  assert.ok(!JSON.stringify(turns).includes(NG_SENDER));
  assert.ok(!JSON.stringify(turns).includes(SENDER_A));
});

test('web tester defaults to NGN, accepts a currency field, validates it, and exposes the selector on the page', async (t) => {
  const server = await startTestServer({ now: () => new Date('2026-12-16T10:00:00.000Z') });
  t.after(() => server.close());

  const html = await (await fetch(server.url('/'))).text();
  assert.ok(html.includes('id="tester-currency"'));
  assert.match(html, /<option value="NGN" selected>NGN \(₦\)<\/option>/);
  assert.ok(html.includes('value="USD"'));
  assert.ok(html.includes('value="GBP"'));
  assert.ok(html.includes('value="GHS"'));
  assert.ok(html.includes('value="KES"'));
  assert.ok(html.includes('value="ZAR"'));
  assert.ok(html.includes('₦250.00'));
  assert.ok(html.includes('$250.00'));
  assert.ok(html.includes('£250.00'));
  assert.ok(html.includes('GHS 250.00'));
  assert.ok(html.includes('KES 250.00'));
  assert.ok(html.includes('ZAR 250.00'));
  assert.ok(html.includes('CURRENCY NGN'));

  const start = await postBrain(server.baseUrl, { sender: 'shop-ng', message: 'START' });
  assert.equal(start.status, 200);
  assert.equal(start.json.intent, 'start');
  assert.equal(start.json.currency, 'NGN');
  assert.ok(start.json.reply.includes('Currency: NGN (₦) - amounts format like ₦250.00.'));

  const job = await postBrain(server.baseUrl, { sender: 'shop-ng', message: 'JOB: Web Customer, leaking tap, normal' });
  assert.equal(job.status, 200);
  assert.equal(job.json.currency, 'NGN');
  const quote = await postBrain(server.baseUrl, { sender: 'shop-ng', message: 'QUOTE FF-001 250' });
  assert.equal(quote.status, 200);
  assert.equal(quote.json.currency, 'NGN');
  assert.ok(quote.json.reply.includes('Quote recorded for FF-001: ₦250.00.'));

  // The selector sends a currency override with the next command.
  const switched = await postBrain(server.baseUrl, { sender: 'shop-ng', message: 'STATUS FF-001', currency: 'USD' });
  assert.equal(switched.status, 200);
  assert.equal(switched.json.currency, 'USD');
  assert.ok(switched.json.reply.includes('Quote: $250.00'));
  assert.ok(switched.json.reply.includes('Quote set at $250.00 [QUOTED]'));

  // A CURRENCY command also updates the currency returned for the selector to sync.
  const typed = await postBrain(server.baseUrl, { sender: 'shop-ng', message: 'CURRENCY GBP' });
  assert.equal(typed.status, 200);
  assert.equal(typed.json.intent, 'currency_set');
  assert.equal(typed.json.currency, 'GBP');
  assert.ok(typed.json.reply.includes('Currency set to GBP (£).'));

  const usShop = await postBrain(server.baseUrl, { sender: 'shop-us', message: 'JOB: US Web, clogged drain, low', currency: 'USD' });
  assert.equal(usShop.status, 200);
  assert.equal(usShop.json.currency, 'USD');
  const usQuote = await postBrain(server.baseUrl, { sender: 'shop-us', message: 'QUOTE FF-001 250' });
  assert.ok(usQuote.json.reply.includes('Quote recorded for FF-001: $250.00.'));

  // Invalid currency is rejected without creating a turn or changing the workspace currency.
  const before = server.turns.recent().length;
  const invalid = await postBrain(server.baseUrl, { sender: 'shop-ng', message: 'LIST', currency: 'EUR' });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.json.error, 'invalid_currency');
  assert.ok(invalid.json.hint.includes('NGN, USD, GBP, GHS, KES, ZAR'));
  assert.equal(server.turns.recent().length, before);
  const stillGbp = await postBrain(server.baseUrl, { sender: 'shop-ng', message: 'STATUS FF-001' });
  assert.equal(stillGbp.json.currency, 'GBP');
  assert.ok(stillGbp.json.reply.includes('Quote: £250.00'));
});
