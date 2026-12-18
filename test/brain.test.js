import assert from 'node:assert/strict';
import test from 'node:test';
import { createBrain, formatMoney, JOB_EXAMPLE, normalizeTicketId, parseAmountToCents } from '../src/brain.js';

const ALICE = '+14155550101';
const BOB = '+14155550102';

function fixedBrain() {
  return createBrain({ now: () => new Date('2026-12-16T10:00:00.000Z') });
}

test('START returns the welcome message, example, and command list', () => {
  const brain = fixedBrain();
  const result = brain.respond(ALICE, 'START');

  assert.equal(result.intent, 'start');
  assert.match(result.reply, /^FixFlow AI here - run service jobs by text\. No app, no login\./);
  assert.ok(result.reply.includes(JOB_EXAMPLE));
  for (const command of ['QUOTE FF-001 250', 'STATUS FF-001', 'DONE FF-001', 'PAID FF-001', 'LIST']) {
    assert.ok(result.reply.includes(command), `START should list ${command}`);
  }
  assert.ok(result.reply.includes('Urgency: low, normal, high, or urgent'));
  assert.ok(!/voice|audio|transcri|groq/i.test(result.reply), 'START makes no voice claims');

  // Case-insensitive and whitespace tolerant.
  assert.equal(brain.respond(ALICE, '  start  ').intent, 'start');
});

test('happy path: JOB -> QUOTE -> DONE -> PAID returns ticket, quote, report, and receipt', () => {
  const brain = fixedBrain();

  const job = brain.respond(ALICE, 'JOB: Jane Doe, brake pads grinding, high');
  assert.equal(job.intent, 'job_created');
  assert.equal(job.ticketId, 'FF-001');
  assert.ok(job.reply.includes('Job FF-001 created - status NEW.'));
  assert.ok(job.reply.includes('Customer: Jane Doe'));
  assert.ok(job.reply.includes('Issue: brake pads grinding'));
  assert.ok(job.reply.includes('Urgency: high'));
  assert.ok(job.reply.includes('Add a quote with: QUOTE FF-001 250'));

  const quote = brain.respond(ALICE, 'QUOTE FF-001 250');
  assert.equal(quote.intent, 'quote_recorded');
  assert.equal(quote.ticketId, 'FF-001');
  assert.ok(quote.reply.includes('Quote recorded for FF-001: $250.00.'));
  assert.ok(quote.reply.includes('Customer-ready quote:'));
  assert.ok(quote.reply.includes(
    '"Hi Jane Doe - your quote for brake pads grinding is $250.00. Reply with any questions or to approve the work."',
  ));
  assert.ok(quote.reply.includes('Next: DONE FF-001 when the job is finished.'));

  const done = brain.respond(ALICE, 'DONE FF-001');
  assert.equal(done.intent, 'job_done');
  assert.ok(done.reply.startsWith('Completion report - FF-001'));
  assert.ok(done.reply.includes('Status: DONE - awaiting payment'));
  assert.ok(done.reply.includes('Completed: 2026-12-16 10:00 UTC'));
  assert.ok(done.reply.includes('Payment is not recorded yet.'));
  assert.ok(done.reply.includes('send PAID FF-001'));

  const paid = brain.respond(ALICE, 'PAID FF-001');
  assert.equal(paid.intent, 'payment_recorded');
  assert.ok(paid.reply.startsWith('Receipt - FF-001'));
  assert.ok(paid.reply.includes('Payment recorded: $250.00 (marked PAID by the shop)'));
  assert.ok(paid.reply.includes('Paid: 2026-12-16 10:00 UTC'));
  assert.ok(paid.reply.includes('Status: PAID - closed'));
  assert.ok(paid.reply.includes('History: NEW -> QUOTED -> DONE -> PAID'));

  const status = brain.respond(ALICE, 'STATUS FF-001');
  assert.equal(status.intent, 'status');
  assert.ok(status.reply.includes('FF-001 | Status: PAID'));
  assert.ok(status.reply.includes('Quote: $250.00'));
  assert.ok(status.reply.includes('Created [NEW]'));
  assert.ok(status.reply.includes('Quote set at $250.00 [QUOTED]'));
  assert.ok(status.reply.includes('Job marked DONE [DONE]'));
  assert.ok(status.reply.includes('Payment recorded [PAID]'));

  const list = brain.respond(ALICE, 'LIST');
  assert.equal(list.intent, 'list_empty');
  assert.ok(list.reply.startsWith('No open jobs.'));

  // Job is complete in the expected number of messages after START.
  assert.equal(brain.workspaces.get(ALICE).jobs.get('FF-001').status, 'PAID');
  assert.equal(brain.workspaces.get(ALICE).jobs.get('FF-001').history.length, 4);
});

test('STATUS and LIST report open jobs only, with status, quote, and history', () => {
  const brain = fixedBrain();
  brain.respond(ALICE, 'JOB: Jane Doe, brake pads grinding, high');
  brain.respond(ALICE, 'JOB: Bob Smith, breaker tripping, low');
  brain.respond(ALICE, 'QUOTE FF-001 250');

  const statusTwo = brain.respond(ALICE, 'STATUS FF-2');
  assert.equal(statusTwo.intent, 'status');
  assert.equal(statusTwo.ticketId, 'FF-002');
  assert.ok(statusTwo.reply.includes('FF-002 | Status: NEW'));
  assert.ok(statusTwo.reply.includes('Customer: Bob Smith'));
  assert.ok(statusTwo.reply.includes('Issue: breaker tripping'));
  assert.ok(statusTwo.reply.includes('Urgency: low'));
  assert.ok(statusTwo.reply.includes('Quote: not set'));
  assert.ok(statusTwo.reply.includes('- 2026-12-16 10:00 UTC - Created [NEW]'));

  const list = brain.respond(ALICE, 'LIST');
  assert.equal(list.intent, 'list');
  assert.ok(list.reply.startsWith('Open jobs (2):'));
  assert.ok(list.reply.includes('FF-001 | QUOTED | Jane Doe | $250.00 | brake pads grinding [high]'));
  assert.ok(list.reply.includes('FF-002 | NEW | Bob Smith | quote: not set | breaker tripping [low]'));
  assert.ok(list.reply.includes('Send STATUS FF-001 for details.'));

  brain.respond(ALICE, 'DONE FF-001');
  brain.respond(ALICE, 'PAID FF-001');

  const listAfterPaid = brain.respond(ALICE, 'LIST');
  assert.equal(listAfterPaid.intent, 'list');
  assert.ok(listAfterPaid.reply.startsWith('Open jobs (1):'));
  assert.ok(listAfterPaid.reply.includes('FF-002 | NEW'));
  assert.ok(!listAfterPaid.reply.includes('FF-001'));
  assert.ok(listAfterPaid.reply.includes('Send STATUS FF-002 for details.'));

  const statusOne = brain.respond(ALICE, 'STATUS FF-001');
  assert.ok(statusOne.reply.includes('FF-001 | Status: PAID'));
  assert.ok(!statusOne.reply.includes('FF-001 | Status: QUOTED'));
});

test('unknown and malformed input returns helpful errors with an example and never invents work', () => {
  const brain = fixedBrain();

  const unknown = brain.respond(ALICE, 'hello there');
  assert.equal(unknown.intent, 'unknown');
  assert.equal(unknown.ticketId, undefined);
  assert.ok(unknown.reply.includes("I didn't recognize that command."));
  assert.ok(unknown.reply.includes(`Try: ${JOB_EXAMPLE}`));
  assert.ok(unknown.reply.includes('Or send START for the full command list.'));

  const empty = brain.respond(ALICE, '   ');
  assert.equal(empty.intent, 'unknown');
  assert.ok(empty.reply.includes(JOB_EXAMPLE));

  const noColon = brain.respond(ALICE, 'JOB Jane Doe brake pads high');
  assert.equal(noColon.intent, 'job_format_error');
  assert.ok(noColon.reply.includes(JOB_EXAMPLE));

  const tooFew = brain.respond(ALICE, 'JOB: Jane Doe, broken');
  assert.equal(tooFew.intent, 'job_format_error');
  assert.ok(tooFew.reply.includes('customer, issue, and urgency'));

  const emptyField = brain.respond(ALICE, 'JOB: Jane Doe, , high');
  assert.equal(emptyField.intent, 'job_format_error');

  const badUrgency = brain.respond(ALICE, 'JOB: Jane Doe, leaking, sometime');
  assert.equal(badUrgency.intent, 'job_urgency_error');
  assert.ok(badUrgency.reply.includes('Urgency must be low, normal, high, or urgent.'));
  assert.ok(badUrgency.reply.includes(JOB_EXAMPLE));

  const listExtra = brain.respond(ALICE, 'LIST everything');
  assert.equal(listExtra.intent, 'list_format_error');
  assert.ok(listExtra.reply.includes('Example: LIST'));

  // None of the malformed JOB attempts created a ticket.
  const listEmpty = brain.respond(ALICE, 'LIST');
  assert.equal(listEmpty.intent, 'list_empty');

  // Missing/invalid ticket arguments on an existing ticket.
  brain.respond(ALICE, 'JOB: Jane Doe, brake pads grinding, high');

  const quoteMissing = brain.respond(ALICE, 'QUOTE');
  assert.equal(quoteMissing.intent, 'quote_format_error');
  assert.ok(quoteMissing.reply.includes('Example: QUOTE FF-001 250'));

  for (const amount of ['0', '-5', 'abc', '12.345', '1000000.01']) {
    const badAmount = brain.respond(ALICE, `QUOTE FF-001 ${amount}`);
    assert.equal(badAmount.intent, 'quote_amount_error', `amount ${amount} should be rejected`);
    assert.ok(badAmount.reply.includes('Example: QUOTE FF-001 250'));
  }

  const statusMissing = brain.respond(ALICE, 'STATUS');
  assert.equal(statusMissing.intent, 'status_format_error');
  assert.ok(statusMissing.reply.includes('Example: STATUS FF-001'));

  const statusBadId = brain.respond(ALICE, 'STATUS FF-00a');
  assert.equal(statusBadId.intent, 'ticket_format_error');
  assert.ok(statusBadId.reply.includes('Example: STATUS FF-001'));

  const statusMissingTicket = brain.respond(ALICE, 'STATUS FF-999');
  assert.equal(statusMissingTicket.intent, 'ticket_not_found');
  assert.ok(statusMissingTicket.reply.includes('Ticket FF-999 was not found.'));
  assert.ok(statusMissingTicket.reply.includes('Send LIST to see open jobs'));

  const doneMissing = brain.respond(ALICE, 'DONE');
  assert.equal(doneMissing.intent, 'done_format_error');
  assert.ok(doneMissing.reply.includes('Example: DONE FF-001'));

  const paidMissing = brain.respond(ALICE, 'PAID');
  assert.equal(paidMissing.intent, 'paid_format_error');
  assert.ok(paidMissing.reply.includes('Example: PAID FF-001'));

  // Errors left the single job untouched: still NEW, no quote, no payment.
  const status = brain.respond(ALICE, 'STATUS FF-001');
  assert.ok(status.reply.includes('FF-001 | Status: NEW'));
  assert.ok(status.reply.includes('Quote: not set'));
  assert.equal(brain.workspaces.get(ALICE).jobs.get('FF-001').history.length, 1);
});

test('guards: PAID needs DONE, DONE needs QUOTE, quote revisions are logged, re-PAID records nothing', () => {
  const brain = fixedBrain();
  brain.respond(ALICE, 'JOB: Jane Doe, brake pads grinding, high');

  const doneTooEarly = brain.respond(ALICE, 'DONE FF-001');
  assert.equal(doneTooEarly.intent, 'done_needs_quote');
  assert.ok(doneTooEarly.reply.includes('is still NEW and has no quote.'));
  assert.ok(doneTooEarly.reply.includes('No completion was recorded.'));
  assert.ok(brain.respond(ALICE, 'STATUS FF-001').reply.includes('FF-001 | Status: NEW'));

  const quote = brain.respond(ALICE, 'QUOTE FF-001 250');
  assert.equal(quote.intent, 'quote_recorded');

  const sameQuote = brain.respond(ALICE, 'QUOTE FF-001 $250.00');
  assert.equal(sameQuote.intent, 'quote_unchanged');
  assert.ok(sameQuote.reply.includes('Quote for FF-001 is already $250.00.'));
  assert.equal(brain.workspaces.get(ALICE).jobs.get('FF-001').history.length, 2);

  const revised = brain.respond(ALICE, 'QUOTE FF-001 1,300.50');
  assert.equal(revised.intent, 'quote_updated');
  assert.ok(revised.reply.includes('Quote updated for FF-001: $1,300.50 (was $250.00).'));
  assert.ok(revised.reply.includes('is $1,300.50.'));

  const paidTooEarly = brain.respond(ALICE, 'PAID FF-001');
  assert.equal(paidTooEarly.intent, 'paid_needs_done');
  assert.ok(paidTooEarly.reply.includes('Ticket FF-001 is not marked DONE yet, so no payment was recorded.'));
  assert.ok(paidTooEarly.reply.includes('Finish the job first: DONE FF-001'));
  const afterRefusal = brain.respond(ALICE, 'STATUS FF-001');
  assert.ok(afterRefusal.reply.includes('FF-001 | Status: QUOTED'));
  assert.ok(afterRefusal.reply.includes('Quote: $1,300.50'));

  const done = brain.respond(ALICE, 'DONE FF-001');
  assert.equal(done.intent, 'job_done');
  assert.ok(done.reply.includes('Quote: $1,300.50'));

  const doneAgain = brain.respond(ALICE, 'DONE FF-001');
  assert.equal(doneAgain.intent, 'done_already');
  assert.ok(doneAgain.reply.includes('Ticket FF-001 is already marked DONE - awaiting payment.'));

  const quoteAfterDone = brain.respond(ALICE, 'QUOTE FF-001 400');
  assert.equal(quoteAfterDone.intent, 'quote_locked');
  assert.ok(quoteAfterDone.reply.includes('already DONE, so its quote is locked at $1,300.50.'));

  const paid = brain.respond(ALICE, 'PAID FF-001');
  assert.equal(paid.intent, 'payment_recorded');
  assert.ok(paid.reply.includes('Payment recorded: $1,300.50 (marked PAID by the shop)'));

  const paidAgain = brain.respond(ALICE, 'PAID FF-001');
  assert.equal(paidAgain.intent, 'payment_already_recorded');
  assert.ok(paidAgain.reply.includes('Ticket FF-001 is already marked PAID. No new payment was recorded.'));
  assert.ok(!paidAgain.reply.includes('Receipt - FF-001'));
  assert.ok(paidAgain.reply.includes('Status: PAID - closed'));

  const doneAfterPaid = brain.respond(ALICE, 'DONE FF-001');
  assert.equal(doneAfterPaid.intent, 'done_already_paid');
  assert.ok(doneAfterPaid.reply.includes('Ticket FF-001 is already PAID and closed.'));

  const quoteAfterPaid = brain.respond(ALICE, 'QUOTE FF-001 500');
  assert.equal(quoteAfterPaid.intent, 'quote_locked');
  assert.ok(quoteAfterPaid.reply.includes("already PAID and closed, so its quote can't be changed."));

  const status = brain.respond(ALICE, 'STATUS FF-001');
  assert.ok(status.reply.includes('FF-001 | Status: PAID'));
  assert.equal((status.reply.match(/Payment recorded/g) || []).length, 1);
  assert.equal(brain.workspaces.get(ALICE).jobs.get('FF-001').history.length, 5);
  assert.ok(status.reply.includes('History:') && status.reply.includes('Quote updated from $250.00 to $1,300.50 [QUOTED]'));
});

test('per-sender state: separate senders get separate ticket counters and lists', () => {
  const brain = fixedBrain();

  const aliceFirst = brain.respond(ALICE, 'JOB: Alice Customer, leaking sink, urgent');
  const aliceSecond = brain.respond(ALICE, 'JOB: Alice Second, ceiling fan, normal');
  assert.equal(aliceFirst.ticketId, 'FF-001');
  assert.equal(aliceSecond.ticketId, 'FF-002');
  assert.ok(aliceFirst.reply.includes('Customer: Alice Customer'));

  const bobEmpty = brain.respond(BOB, 'LIST');
  assert.equal(bobEmpty.intent, 'list_empty');

  const bobFirst = brain.respond(BOB, 'JOB: Bob Customer, breaker tripping, low');
  assert.equal(bobFirst.ticketId, 'FF-001');
  assert.ok(bobFirst.reply.includes('Customer: Bob Customer'));

  const bobList = brain.respond(BOB, 'LIST');
  assert.ok(bobList.reply.startsWith('Open jobs (1):'));
  assert.ok(bobList.reply.includes('FF-001 | NEW | Bob Customer | quote: not set | breaker tripping [low]'));
  assert.ok(!bobList.reply.includes('Alice'));

  // Bob's FF-001 is his own job, not Alice's quoted job.
  brain.respond(BOB, 'QUOTE FF-001 99');
  const bobStatus = brain.respond(BOB, 'STATUS FF-001');
  assert.ok(bobStatus.reply.includes('Customer: Bob Customer'));
  assert.ok(bobStatus.reply.includes('Quote: $99.00'));

  const bobStatusTwo = brain.respond(BOB, 'STATUS FF-002');
  assert.equal(bobStatusTwo.intent, 'ticket_not_found');
  assert.ok(bobStatusTwo.reply.includes('Ticket FF-002 was not found.'));

  const aliceStatusTwo = brain.respond(ALICE, 'STATUS FF-002');
  assert.equal(aliceStatusTwo.intent, 'status');
  assert.ok(aliceStatusTwo.reply.includes('Customer: Alice Second'));
  assert.ok(aliceStatusTwo.reply.includes('FF-002 | Status: NEW'));

  brain.respond(ALICE, 'QUOTE FF-001 250');
  const aliceStatusOne = brain.respond(ALICE, 'STATUS FF-001');
  assert.ok(aliceStatusOne.reply.includes('Customer: Alice Customer'));
  assert.ok(aliceStatusOne.reply.includes('Quote: $250.00'));

  const bobStillOne = brain.respond(BOB, 'STATUS FF-001');
  assert.ok(bobStillOne.reply.includes('Customer: Bob Customer'));
  assert.ok(bobStillOne.reply.includes('Quote: $99.00'));

  const aliceList = brain.respond(ALICE, 'LIST');
  assert.ok(aliceList.reply.startsWith('Open jobs (2):'));
  assert.ok(aliceList.reply.includes('FF-001 | QUOTED | Alice Customer | $250.00 | leaking sink [urgent]'));
  assert.ok(aliceList.reply.includes('FF-002 | NEW | Alice Second | quote: not set | ceiling fan [normal]'));
  assert.ok(!aliceList.reply.includes('Bob Customer'));

  // Sender keys are case-insensitive and trimmed.
  assert.equal(brain.respond(`  ${ALICE}  `, 'LIST').reply, aliceList.reply);
});

test('helper parsers normalize tickets and money safely', () => {
  assert.equal(normalizeTicketId('ff-1'), 'FF-001');
  assert.equal(normalizeTicketId('FF-000001'), 'FF-001');
  assert.equal(normalizeTicketId('FF-0'), null);
  assert.equal(normalizeTicketId('FF-1234567'), null);
  assert.equal(normalizeTicketId('XX-001'), null);
  assert.equal(normalizeTicketId(''), null);

  assert.equal(parseAmountToCents('250'), 25000);
  assert.equal(parseAmountToCents('$250.5'), 25050);
  assert.equal(parseAmountToCents('1,234.56'), 123456);
  assert.equal(parseAmountToCents('1,000,000'), 100000000);
  assert.equal(parseAmountToCents('1,000,000.01'), null);
  assert.equal(parseAmountToCents('0'), null);
  assert.equal(parseAmountToCents('-10'), null);
  assert.equal(parseAmountToCents('12.345'), null);
  assert.equal(parseAmountToCents('12abc'), null);

  assert.equal(formatMoney(25000), '$250.00');
  assert.equal(formatMoney(100000000), '$1,000,000.00');
  assert.equal(formatMoney(5), '$0.05');
});
