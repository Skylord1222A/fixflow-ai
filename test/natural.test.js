import assert from 'node:assert/strict';
import test from 'node:test';
import { createBrain, NATURAL_JOB_EXAMPLE } from '../src/brain.js';

const SHOP = '+2348012345678';
const FIXED_ISO = '2026-12-16T10:00:00.000Z';

function fixedBrain() {
  return createBrain({ now: () => new Date(FIXED_ISO) });
}

test('natural-language job, quote, done, and paid drive the same state machine', () => {
  const brain = fixedBrain();

  const job = brain.respond(SHOP, 'Mrs Ada brought Camry, brake pads noisy, urgent');
  assert.equal(job.intent, 'job_created');
  assert.equal(job.ticketId, 'FF-001');
  assert.ok(job.reply.includes('Job FF-001 created - status NEW.'));
  assert.ok(job.reply.includes('Customer: Mrs Ada'));
  assert.ok(job.reply.includes('Issue: Camry, brake pads noisy'));
  assert.ok(job.reply.includes('Urgency: urgent'));
  assert.ok(job.reply.includes('Add a quote with: QUOTE FF-001 250'));
  assert.ok(job.reply.includes('Or in plain English: quote 45000 for Mrs Ada'));

  const created = brain.workspaces.get(SHOP).jobs.get('FF-001');
  assert.equal(created.customer, 'Mrs Ada');
  assert.equal(created.issue, 'Camry, brake pads noisy');
  assert.equal(created.urgency, 'urgent');
  assert.equal(created.status, 'NEW');
  assert.equal(created.quote, null);
  assert.equal(created.history.length, 1);

  // Natural language cannot skip state-machine guards.
  const paidTooEarly = brain.respond(SHOP, 'Mrs Ada paid');
  assert.equal(paidTooEarly.intent, 'paid_needs_done');
  assert.equal(paidTooEarly.ticketId, 'FF-001');
  assert.ok(paidTooEarly.reply.includes('so no payment was recorded.'));
  assert.equal(created.status, 'NEW');

  const doneTooEarly = brain.respond(SHOP, 'Mrs Ada job done');
  assert.equal(doneTooEarly.intent, 'done_needs_quote');
  assert.ok(doneTooEarly.reply.includes('No completion was recorded.'));
  assert.equal(created.status, 'NEW');
  assert.equal(created.history.length, 1);

  const quote = brain.respond(SHOP, 'quote 45000 for Mrs Ada');
  assert.equal(quote.intent, 'quote_recorded');
  assert.equal(quote.ticketId, 'FF-001');
  assert.ok(quote.reply.includes('Quote recorded for FF-001: ₦45,000.00.'));
  assert.ok(quote.reply.includes('Customer-ready quote:'));
  assert.ok(quote.reply.includes(
    '"Hi Mrs Ada - your quote for Camry, brake pads noisy is ₦45,000.00. Reply with any questions or to approve the work."',
  ));
  assert.equal(created.status, 'QUOTED');
  assert.equal(created.quote.amountCents, 4_500_000);
  assert.equal(created.history.length, 2);

  const done = brain.respond(SHOP, 'Mrs Ada job done');
  assert.equal(done.intent, 'job_done');
  assert.equal(done.ticketId, 'FF-001');
  assert.ok(done.reply.startsWith('Completion report - FF-001'));
  assert.ok(done.reply.includes('Status: DONE - awaiting payment'));
  assert.ok(done.reply.includes('Quote: ₦45,000.00'));
  assert.ok(done.reply.includes('Completed: 2026-12-16 10:00 UTC'));
  assert.ok(done.reply.includes('Payment is not recorded yet.'));
  assert.equal(created.status, 'DONE');
  assert.equal(created.doneAt, FIXED_ISO);
  assert.equal(created.history.length, 3);

  const paid = brain.respond(SHOP, 'Mrs Ada paid');
  assert.equal(paid.intent, 'payment_recorded');
  assert.equal(paid.ticketId, 'FF-001');
  assert.ok(paid.reply.startsWith('Receipt - FF-001'));
  assert.ok(paid.reply.includes('Payment recorded: ₦45,000.00 (marked PAID by the shop)'));
  assert.ok(paid.reply.includes('Paid: 2026-12-16 10:00 UTC'));
  assert.ok(paid.reply.includes('History: NEW -> QUOTED -> DONE -> PAID'));
  assert.equal(created.status, 'PAID');
  assert.equal(created.paidAt, FIXED_ISO);
  assert.equal(created.history.length, 4);
  assert.deepEqual(created.history.map((entry) => entry.type), ['created', 'quote_set', 'done', 'paid']);

  const status = brain.respond(SHOP, 'STATUS FF-001');
  assert.equal(status.intent, 'status');
  assert.ok(status.reply.includes('FF-001 | Status: PAID'));
  assert.ok(status.reply.includes('Quote: ₦45,000.00'));

  const list = brain.respond(SHOP, 'LIST');
  assert.equal(list.intent, 'list_empty');
});

test('natural-language variants handle partial names, currency symbols, and defaulted urgency', () => {
  const brain = fixedBrain();

  const job = brain.respond(SHOP, 'Ada Bello brought Corolla brake pads noisy');
  assert.equal(job.intent, 'job_created');
  assert.equal(job.ticketId, 'FF-001');
  assert.ok(job.reply.includes('Customer: Ada Bello'));
  assert.ok(job.reply.includes('Issue: Corolla brake pads noisy'));
  assert.ok(job.reply.includes('Urgency: normal (defaulted - include low, normal, high, or urgent)'));

  const stored = brain.workspaces.get(SHOP).jobs.get('FF-001');
  assert.equal(stored.urgency, 'normal');

  const quote = brain.respond(SHOP, 'quote ₦30,000 for Ada');
  assert.equal(quote.intent, 'quote_recorded');
  assert.ok(quote.reply.includes('Quote recorded for FF-001: ₦30,000.00.'));

  const done = brain.respond(SHOP, 'Ada Bello job is finished');
  assert.equal(done.intent, 'job_done');
  assert.equal(stored.status, 'DONE');

  const paid = brain.respond(SHOP, 'Ada Bello has paid');
  assert.equal(paid.intent, 'payment_recorded');
  assert.ok(paid.reply.includes('Payment recorded: ₦30,000.00 (marked PAID by the shop)'));
  assert.equal(stored.status, 'PAID');
});

test('missing customer, issue, amount, or payer returns a clarifying question with no mutation', () => {
  const brain = fixedBrain();

  const noCustomerJob = brain.respond(SHOP, 'brought Camry, brake pads noisy, urgent');
  assert.equal(noCustomerJob.intent, 'job_clarify_customer');
  assert.ok(noCustomerJob.reply.includes('Who is the customer for this job?'));
  assert.ok(noCustomerJob.reply.includes(NATURAL_JOB_EXAMPLE));

  const noIssueJob = brain.respond(SHOP, 'Mrs Ada brought Camry, urgent');
  assert.equal(noIssueJob.intent, 'job_clarify_issue');
  assert.ok(noIssueJob.reply.includes('What is the issue for Mrs Ada?'));

  const emptyIssueJob = brain.respond(SHOP, 'Mrs Ada, , urgent');
  assert.equal(emptyIssueJob.intent, 'job_clarify_issue');

  const quoteAmountMissing = brain.respond(SHOP, 'quote for Mrs Ada');
  assert.equal(quoteAmountMissing.intent, 'quote_clarify_amount');
  assert.ok(quoteAmountMissing.reply.includes('What amount should I quote for Mrs Ada?'));
  assert.ok(quoteAmountMissing.reply.includes('quote 45000 for Mrs Ada'));

  const quoteCustomerMissing = brain.respond(SHOP, 'quote 45000');
  assert.equal(quoteCustomerMissing.intent, 'quote_clarify_customer');
  assert.ok(quoteCustomerMissing.reply.includes('Who is the quote for?'));
  assert.ok(quoteCustomerMissing.reply.includes('quote 45000 for Mrs Ada'));

  const doneCustomerMissing = brain.respond(SHOP, 'job done');
  assert.equal(doneCustomerMissing.intent, 'done_clarify_customer');
  assert.ok(doneCustomerMissing.reply.includes("Which customer's job is done?"));

  const paidCustomerMissing = brain.respond(SHOP, 'payment received');
  assert.equal(paidCustomerMissing.intent, 'paid_clarify_customer');
  assert.ok(paidCustomerMissing.reply.includes('Which customer paid?'));

  assert.equal(brain.workspaces.size, 0);
  assert.equal(brain.respond(SHOP, 'LIST').intent, 'list_empty');

  brain.respond(SHOP, 'Mrs Ada brought Camry, brake pads noisy, urgent');
  const job = brain.workspaces.get(SHOP).jobs.get('FF-001');

  const missingAmount = brain.respond(SHOP, 'quote for Mrs Ada');
  assert.equal(missingAmount.intent, 'quote_clarify_amount');
  assert.equal(job.status, 'NEW');
  assert.equal(job.quote, null);

  const missingCustomer = brain.respond(SHOP, 'quote 45000');
  assert.equal(missingCustomer.intent, 'quote_clarify_customer');
  assert.equal(job.status, 'NEW');

  const badAmount = brain.respond(SHOP, 'quote lots for Mrs Ada');
  assert.equal(badAmount.intent, 'quote_amount_error');
  assert.ok(badAmount.reply.includes("I couldn't read that amount."));
  assert.equal(job.status, 'NEW');
  assert.equal(job.history.length, 1);

  const unknownCustomer = brain.respond(SHOP, 'quote 45000 for Mr Nobody');
  assert.equal(unknownCustomer.intent, 'customer_not_found');
  assert.ok(unknownCustomer.reply.includes('Mr Nobody'));
  assert.equal(job.status, 'NEW');
  assert.equal(job.quote, null);
  assert.equal(job.history.length, 1);
});

test('ambiguous customers ask for a ticket number and never guess a job', () => {
  const brain = fixedBrain();

  const first = brain.respond(SHOP, 'Mrs Ada brought Camry, brake pads noisy, urgent');
  const second = brain.respond(SHOP, 'Mrs Ada brought Corolla, oil change, low');
  assert.equal(first.ticketId, 'FF-001');
  assert.equal(second.ticketId, 'FF-002');

  const quote = brain.respond(SHOP, 'quote 45000 for Mrs Ada');
  assert.equal(quote.intent, 'customer_ambiguous');
  assert.equal(quote.ticketId, undefined);
  assert.ok(quote.reply.includes('Multiple jobs match "Mrs Ada":'));
  assert.ok(quote.reply.includes('FF-001 | NEW | Mrs Ada | Camry, brake pads noisy'));
  assert.ok(quote.reply.includes('FF-002 | NEW | Mrs Ada | Corolla, oil change'));
  assert.ok(quote.reply.includes('Use the ticket number instead: QUOTE FF-001 45000'));

  const done = brain.respond(SHOP, 'Mrs Ada job done');
  assert.equal(done.intent, 'customer_ambiguous');
  assert.ok(done.reply.includes('Use the ticket number instead: DONE FF-001'));

  const paid = brain.respond(SHOP, 'Mrs Ada paid');
  assert.equal(paid.intent, 'customer_ambiguous');
  assert.ok(paid.reply.includes('Use the ticket number instead: PAID FF-001'));

  for (const job of brain.workspaces.get(SHOP).jobs.values()) {
    assert.equal(job.status, 'NEW');
    assert.equal(job.quote, null);
    assert.equal(job.history.length, 1);
  }

  // Commands disambiguate, and once one job is closed the remaining active job is used.
  assert.equal(brain.respond(SHOP, 'QUOTE FF-001 45000').intent, 'quote_recorded');
  assert.equal(brain.respond(SHOP, 'DONE FF-001').intent, 'job_done');
  assert.equal(brain.respond(SHOP, 'PAID FF-001').intent, 'payment_recorded');

  const quoteSecond = brain.respond(SHOP, 'quote 30000 for Mrs Ada');
  assert.equal(quoteSecond.intent, 'quote_recorded');
  assert.equal(quoteSecond.ticketId, 'FF-002');

  // Two different customers who both partially match "Ada" are also ambiguous.
  const other = fixedBrain();
  other.respond(SHOP, 'Mrs Ada Bello brought Camry, brake pads noisy, urgent');
  other.respond(SHOP, 'Ada Okafor brought Corolla, oil change, low');
  const partial = other.respond(SHOP, 'quote 45000 for Ada');
  assert.equal(partial.intent, 'customer_ambiguous');
  assert.ok(partial.reply.includes('FF-001 | NEW | Mrs Ada Bello'));
  assert.ok(partial.reply.includes('FF-002 | NEW | Ada Okafor'));
});
