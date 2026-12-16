const ALLOWED_URGENCIES = ['low', 'normal', 'high', 'urgent'];
const MAX_CUSTOMER_LENGTH = 80;
const MAX_ISSUE_LENGTH = 240;
const MAX_AMOUNT_CENTS = 100_000_000;
const TICKET_PATTERN = /^FF-(\d{1,6})$/i;
const MONEY_PATTERN = /^\$?((?:\d{1,3}(?:,\d{3})+|\d+))(?:\.(\d{1,2}))?$/;

export const JOB_EXAMPLE = 'JOB: Jane Doe, brake pads grinding, high';

const START_REPLY = [
  'FixFlow AI here - run service jobs by text. No app, no login.',
  '',
  'Try this example:',
  JOB_EXAMPLE,
  '',
  'Then:',
  'QUOTE FF-001 250',
  'STATUS FF-001',
  'DONE FF-001',
  'PAID FF-001',
  'LIST',
  '',
  'Urgency: low, normal, high, or urgent. Send START anytime for this list.',
].join('\n');

const UNKNOWN_INPUT_REPLY = [
  "I didn't recognize that command.",
  "Try: JOB: Jane Doe, brake pads grinding, high",
  'Or send START for the full command list.',
].join('\n');

function normalizeSender(sender) {
  return typeof sender === 'string' ? sender.trim().toLowerCase() : '';
}

export function normalizeTicketId(raw) {
  if (typeof raw !== 'string') return null;
  const match = TICKET_PATTERN.exec(raw.trim());
  if (!match) return null;
  const number = Number(match[1]);
  if (!Number.isSafeInteger(number) || number < 1) return null;
  return `FF-${String(number).padStart(3, '0')}`;
}

export function formatMoney(cents) {
  const dollars = Math.floor(cents / 100);
  const remainder = cents % 100;
  return `$${dollars.toLocaleString('en-US')}.${String(remainder).padStart(2, '0')}`;
}

export function parseAmountToCents(raw) {
  if (typeof raw !== 'string') return null;
  const match = MONEY_PATTERN.exec(raw.trim());
  if (!match) return null;
  const whole = Number(match[1].replace(/,/g, ''));
  const fraction = (match[2] || '').padEnd(2, '0');
  const cents = whole * 100 + Number(fraction || '0');
  if (!Number.isSafeInteger(cents) || cents <= 0 || cents > MAX_AMOUNT_CENTS) return null;
  return cents;
}

function formatTimestamp(iso) {
  const date = new Date(iso);
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function statusTrail(job) {
  const trail = [];
  for (const entry of job.history) {
    if (trail[trail.length - 1] !== entry.status) trail.push(entry.status);
  }
  return trail.join(' -> ');
}

function buildStatusReply(job) {
  return [
    `${job.id} | Status: ${job.status}`,
    `Customer: ${job.customer}`,
    `Issue: ${job.issue}`,
    `Urgency: ${job.urgency}`,
    `Quote: ${job.quote ? formatMoney(job.quote.amountCents) : 'not set'}`,
    'History:',
    ...job.history.map((entry) => `- ${formatTimestamp(entry.at)} - ${entry.note} [${entry.status}]`),
  ].join('\n');
}

function buildQuoteReply(job, { unchanged = false, updated = false, previousFormatted = '' } = {}) {
  const amount = formatMoney(job.quote.amountCents);
  let lead;
  if (unchanged) lead = `Quote for ${job.id} is already ${amount}.`;
  else if (updated) lead = `Quote updated for ${job.id}: ${amount} (was ${previousFormatted}).`;
  else lead = `Quote recorded for ${job.id}: ${amount}.`;

  return [
    lead,
    '',
    'Customer-ready quote:',
    `"Hi ${job.customer} - your quote for ${job.issue} is ${amount}. Reply with any questions or to approve the work."`,
    '',
    `Next: DONE ${job.id} when the job is finished.`,
  ].join('\n');
}

function buildCompletionBody(job) {
  return [
    'Status: DONE - awaiting payment',
    `Customer: ${job.customer}`,
    `Issue: ${job.issue}`,
    `Urgency: ${job.urgency}`,
    `Quote: ${formatMoney(job.quote.amountCents)}`,
    `Completed: ${formatTimestamp(job.doneAt)}`,
    `Next: collect payment, then send PAID ${job.id}. Payment is not recorded yet.`,
  ].join('\n');
}

function buildCompletionReport(job) {
  return `Completion report - ${job.id}\n${buildCompletionBody(job)}`;
}

function buildReceiptBody(job) {
  const amount = formatMoney(job.quote.amountCents);
  return [
    `Payment recorded: ${amount} (marked PAID by the shop)`,
    `Customer: ${job.customer}`,
    `Issue: ${job.issue}`,
    `Quote: ${amount}`,
    `Paid: ${formatTimestamp(job.paidAt)}`,
    'Status: PAID - closed',
    `History: ${statusTrail(job)}`,
  ].join('\n');
}

function buildReceipt(job) {
  return `Receipt - ${job.id}\n${buildReceiptBody(job)}`;
}

export class FixFlowBrain {
  constructor({ now = () => new Date() } = {}) {
    this.now = now;
    this.workspaces = new Map();
  }

  _nowIso() {
    const value = this.now();
    const date = value instanceof Date ? value : new Date(value);
    return date.toISOString();
  }

  _workspace(senderKey) {
    let workspace = this.workspaces.get(senderKey);
    if (!workspace) {
      workspace = { nextTicket: 1, jobs: new Map() };
      this.workspaces.set(senderKey, workspace);
    }
    return workspace;
  }

  _result(intent, reply, ticketId) {
    return ticketId ? { intent, reply, ticketId } : { intent, reply };
  }

  _lookup(senderKey, command, rawTicket) {
    const ticketId = normalizeTicketId(rawTicket);
    if (!ticketId) {
      return {
        error: this._result(
          'ticket_format_error',
          `Ticket IDs look like FF-001.\nExample: ${command} FF-001`,
        ),
      };
    }
    const job = this.workspaces.get(senderKey)?.jobs.get(ticketId);
    if (!job) {
      return {
        error: this._result(
          'ticket_not_found',
          `Ticket ${ticketId} was not found.\nSend LIST to see open jobs, or START for examples.`,
        ),
      };
    }
    return { ticketId, job };
  }

  respond(sender, input) {
    const senderKey = normalizeSender(sender);
    if (!senderKey) return this._result('error', UNKNOWN_INPUT_REPLY);

    const text = typeof input === 'string' ? input.replace(/\s+/g, ' ').trim() : '';
    if (!text) return this._result('unknown', UNKNOWN_INPUT_REPLY);

    const upper = text.toUpperCase();
    if (upper === 'START') return this._result('start', START_REPLY);
    if (upper === 'LIST') return this._handleList(senderKey);
    if (/^JOB\b/i.test(text)) return this._handleJob(senderKey, text);
    if (/^QUOTE\b/i.test(text)) return this._handleQuote(senderKey, text);
    if (/^STATUS\b/i.test(text)) return this._handleStatus(senderKey, text);
    if (/^DONE\b/i.test(text)) return this._handleDone(senderKey, text);
    if (/^PAID\b/i.test(text)) return this._handlePaid(senderKey, text);
    if (/^LIST\b/i.test(text)) {
      return this._result('list_format_error', 'Send LIST by itself to see open jobs.\nExample: LIST');
    }
    return this._result('unknown', UNKNOWN_INPUT_REPLY);
  }

  _handleJob(senderKey, text) {
    const match = /^JOB\s*:\s*(.*)$/i.exec(text);
    if (!match) {
      return this._result(
        'job_format_error',
        `A job needs three comma-separated parts: customer, issue, urgency.\nExample: ${JOB_EXAMPLE}`,
      );
    }

    const fields = match[1].split(',').map((part) => part.trim());
    if (fields.length < 3 || fields.some((part) => !part)) {
      return this._result(
        'job_format_error',
        `A job needs customer, issue, and urgency separated by commas.\nExample: ${JOB_EXAMPLE}`,
      );
    }

    const customer = fields[0];
    const issue = fields.slice(1, -1).join(', ').trim();
    const urgency = fields[fields.length - 1].toLowerCase();

    if (customer.length > MAX_CUSTOMER_LENGTH) {
      return this._result(
        'job_format_error',
        `Customer name is too long (max ${MAX_CUSTOMER_LENGTH} characters).\nExample: ${JOB_EXAMPLE}`,
      );
    }
    if (issue.length > MAX_ISSUE_LENGTH) {
      return this._result(
        'job_format_error',
        `Issue description is too long (max ${MAX_ISSUE_LENGTH} characters).\nExample: ${JOB_EXAMPLE}`,
      );
    }
    if (!ALLOWED_URGENCIES.includes(urgency)) {
      return this._result(
        'job_urgency_error',
        `Urgency must be low, normal, high, or urgent.\nExample: ${JOB_EXAMPLE}`,
      );
    }

    const workspace = this._workspace(senderKey);
    const ticketId = `FF-${String(workspace.nextTicket).padStart(3, '0')}`;
    workspace.nextTicket += 1;

    const at = this._nowIso();
    const job = {
      id: ticketId,
      customer,
      issue,
      urgency,
      status: 'NEW',
      quote: null,
      doneAt: null,
      paidAt: null,
      createdAt: at,
      updatedAt: at,
      history: [{ at, type: 'created', status: 'NEW', note: 'Created' }],
    };
    workspace.jobs.set(ticketId, job);

    return this._result(
      'job_created',
      [
        `Job ${ticketId} created - status NEW.`,
        `Customer: ${customer}`,
        `Issue: ${issue}`,
        `Urgency: ${urgency}`,
        '',
        `Add a quote with: QUOTE ${ticketId} 250`,
      ].join('\n'),
      ticketId,
    );
  }

  _handleQuote(senderKey, text) {
    const match = /^QUOTE\s+(\S+)\s+(.+)$/i.exec(text);
    if (!match) {
      return this._result(
        'quote_format_error',
        'Include a ticket and amount.\nExample: QUOTE FF-001 250',
      );
    }

    const found = this._lookup(senderKey, 'QUOTE', match[1]);
    if (found.error) return found.error;
    const { job } = found;

    const cents = parseAmountToCents(match[2]);
    if (cents === null) {
      return this._result(
        'quote_amount_error',
        `I couldn't read that amount. Use a positive dollar amount like 250 or 250.50.\nExample: QUOTE ${job.id} 250`,
      );
    }

    if (job.status === 'PAID') {
      return this._result(
        'quote_locked',
        `Ticket ${job.id} is already PAID and closed, so its quote can't be changed.\nSend STATUS ${job.id} to see the receipt details.`,
        job.id,
      );
    }
    if (job.status === 'DONE') {
      return this._result(
        'quote_locked',
        `Ticket ${job.id} is already DONE, so its quote is locked at ${formatMoney(job.quote.amountCents)}.\nSend PAID ${job.id} once payment is received.`,
        job.id,
      );
    }

    if (job.quote && job.quote.amountCents === cents) {
      return this._result('quote_unchanged', buildQuoteReply(job, { unchanged: true }), job.id);
    }

    const at = this._nowIso();
    const nextQuote = { amountCents: cents, recordedAt: at };

    if (!job.quote) {
      job.quote = nextQuote;
      job.status = 'QUOTED';
      job.updatedAt = at;
      job.history.push({
        at,
        type: 'quote_set',
        status: 'QUOTED',
        note: `Quote set at ${formatMoney(cents)}`,
      });
      return this._result('quote_recorded', buildQuoteReply(job), job.id);
    }

    const previousFormatted = formatMoney(job.quote.amountCents);
    job.quote = nextQuote;
    job.updatedAt = at;
    job.history.push({
      at,
      type: 'quote_updated',
      status: 'QUOTED',
      note: `Quote updated from ${previousFormatted} to ${formatMoney(cents)}`,
    });
    return this._result(
      'quote_updated',
      buildQuoteReply(job, { updated: true, previousFormatted }),
      job.id,
    );
  }

  _handleStatus(senderKey, text) {
    const match = /^STATUS\s+(\S+)$/i.exec(text);
    if (!match) {
      return this._result('status_format_error', 'Include a ticket.\nExample: STATUS FF-001');
    }
    const found = this._lookup(senderKey, 'STATUS', match[1]);
    if (found.error) return found.error;
    return this._result('status', buildStatusReply(found.job), found.job.id);
  }

  _handleDone(senderKey, text) {
    const match = /^DONE\s+(\S+)$/i.exec(text);
    if (!match) {
      return this._result('done_format_error', 'Include a ticket.\nExample: DONE FF-001');
    }
    const found = this._lookup(senderKey, 'DONE', match[1]);
    if (found.error) return found.error;
    const { job } = found;

    if (job.status === 'NEW') {
      return this._result(
        'done_needs_quote',
        `Ticket ${job.id} is still NEW and has no quote. Add one first:\nQUOTE ${job.id} 250\nNo completion was recorded.`,
        job.id,
      );
    }
    if (job.status === 'DONE') {
      return this._result(
        'done_already',
        `Ticket ${job.id} is already marked DONE - awaiting payment.\n\n${buildCompletionBody(job)}`,
        job.id,
      );
    }
    if (job.status === 'PAID') {
      return this._result(
        'done_already_paid',
        `Ticket ${job.id} is already PAID and closed.\n\n${buildReceiptBody(job)}`,
        job.id,
      );
    }

    const at = this._nowIso();
    job.status = 'DONE';
    job.doneAt = at;
    job.updatedAt = at;
    job.history.push({ at, type: 'done', status: 'DONE', note: 'Job marked DONE' });
    return this._result('job_done', buildCompletionReport(job), job.id);
  }

  _handlePaid(senderKey, text) {
    const match = /^PAID\s+(\S+)$/i.exec(text);
    if (!match) {
      return this._result('paid_format_error', 'Include a ticket.\nExample: PAID FF-001');
    }
    const found = this._lookup(senderKey, 'PAID', match[1]);
    if (found.error) return found.error;
    const { job } = found;

    if (job.status === 'NEW' || job.status === 'QUOTED') {
      return this._result(
        'paid_needs_done',
        `Ticket ${job.id} is not marked DONE yet, so no payment was recorded.\nFinish the job first: DONE ${job.id}`,
        job.id,
      );
    }
    if (job.status === 'PAID') {
      return this._result(
        'payment_already_recorded',
        `Ticket ${job.id} is already marked PAID. No new payment was recorded.\n\n${buildReceiptBody(job)}`,
        job.id,
      );
    }

    const at = this._nowIso();
    job.status = 'PAID';
    job.paidAt = at;
    job.updatedAt = at;
    job.history.push({ at, type: 'paid', status: 'PAID', note: 'Payment recorded' });
    return this._result('payment_recorded', buildReceipt(job), job.id);
  }

  _handleList(senderKey) {
    const workspace = this.workspaces.get(senderKey);
    const openJobs = workspace
      ? [...workspace.jobs.values()].filter((job) => job.status !== 'PAID')
      : [];

    if (openJobs.length === 0) {
      return this._result(
        'list_empty',
        `No open jobs.\nStart one with: ${JOB_EXAMPLE}`,
      );
    }

    const lines = openJobs.map((job) => {
      const quote = job.quote ? formatMoney(job.quote.amountCents) : 'quote: not set';
      return `${job.id} | ${job.status} | ${job.customer} | ${quote} | ${job.issue} [${job.urgency}]`;
    });

    return this._result(
      'list',
      [`Open jobs (${openJobs.length}):`, ...lines, '', `Send STATUS ${openJobs[0].id} for details.`].join('\n'),
    );
  }
}

export function createBrain(options = {}) {
  return new FixFlowBrain(options);
}
