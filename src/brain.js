import {
  CURRENCY_CODES,
  detectCurrency,
  formatCurrencyLabel,
  formatMoneyForCurrency,
  normalizeCurrencyCode,
} from './currency.js';
import {
  buildLocationStatusLines,
  parseLocationText,
  sanitizeLocation,
  sanitizePinLocation,
} from './location.js';
import {
  normalizeCustomerTokens,
  normalizeNaturalAmount,
  parseNaturalDone,
  parseNaturalJob,
  parseNaturalPaid,
  parseNaturalQuote,
  stripCustomerTitles,
} from './natural.js';
import { sanitizeVoiceMetadata } from './voice.js';

const ALLOWED_URGENCIES = ['low', 'normal', 'high', 'urgent'];
const MAX_CUSTOMER_LENGTH = 80;
const MAX_ISSUE_LENGTH = 240;
const MAX_AMOUNT_CENTS = 100_000_000;
const TICKET_PATTERN = /^FF-(\d{1,6})$/i;
const MONEY_PATTERN = /^\$?((?:\d{1,3}(?:,\d{3})+|\d+))(?:\.(\d{1,2}))?$/;
const MAX_PHOTOS = 10;
const PHOTO_ID_PATTERN = /^[A-Za-z0-9._:-]{1,120}$/;
const PHOTO_MIME_PATTERN = /^image\/[a-z0-9.+-]{1,60}$/;
const VOICE_PENDING_TTL_MS = 10 * 60 * 1000;
const MAX_VOICE_TRANSCRIPT_LENGTH = 4000;
const MAX_VOICE_NOTES = 10;
const VOICE_SAVEABLE_INTENTS = new Set([
  'job_created',
  'quote_recorded',
  'quote_updated',
  'quote_unchanged',
  'quote_locked',
  'job_done',
  'payment_recorded',
  'done_needs_quote',
  'done_already',
  'done_already_paid',
  'paid_needs_done',
  'payment_already_recorded',
]);
const VOICE_APPLIED_INTENTS = new Set([
  'job_created',
  'quote_recorded',
  'quote_updated',
  'job_done',
  'payment_recorded',
]);
export const VOICE_PREVIEW_TTL_MS = VOICE_PENDING_TTL_MS;

export const JOB_EXAMPLE = 'JOB: Jane Doe, brake pads grinding, high';
export const NATURAL_JOB_EXAMPLE = 'Mrs Ada brought Camry, brake pads noisy, urgent';

function buildStartReply(currencyCode) {
  return [
    'FixFlow AI here - run service jobs by text. No app, no login.',
    `Currency: ${formatCurrencyLabel(currencyCode)} - amounts format like ${formatMoney(25000, currencyCode)}. Send CURRENCY NGN or CURRENCY USD to switch.`,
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
    'LOCATION FF-001 12 Main St, Ikeja',
    '',
    'Urgency: low, normal, high, or urgent. Send START anytime for this list.',
  ].join('\n');
}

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

export function formatMoney(cents, currencyCode = 'USD') {
  return formatMoneyForCurrency(cents, currencyCode);
}

function sanitizePhoto(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const photo = {};
  const isWhatsapp = raw.kind === 'image'
    || typeof raw.media_id === 'string'
    || typeof raw.availability === 'string';

  if (isWhatsapp) {
    if (raw.kind === 'image') photo.kind = 'image';
    if (typeof raw.media_id === 'string' && PHOTO_ID_PATTERN.test(raw.media_id.trim())) {
      photo.media_id = raw.media_id.trim();
    }
    if (typeof raw.caption === 'string') {
      const caption = raw.caption.trim().slice(0, 1024);
      if (caption) photo.caption = caption;
    }
    if (typeof raw.availability === 'string') {
      const availability = raw.availability.trim().toLowerCase().slice(0, 40);
      if (availability) photo.availability = availability;
    }
    const receivedAtRaw = typeof raw.receivedAt === 'string'
      ? raw.receivedAt
      : (typeof raw.received_at === 'string' ? raw.received_at : null);
    if (receivedAtRaw && !Number.isNaN(Date.parse(receivedAtRaw))) {
      photo.receivedAt = new Date(receivedAtRaw).toISOString();
    }
    return photo;
  }

  if (typeof raw.id === 'string' && PHOTO_ID_PATTERN.test(raw.id.trim())) {
    photo.id = raw.id.trim();
  }
  if (typeof raw.filename === 'string') {
    const filename = raw.filename.trim();
    if (filename && filename.length <= 240 && !/[\u0000-\u001f\u007f]/.test(filename)) {
      photo.filename = filename;
    }
  }
  if (typeof raw.mime_type === 'string') {
    const mimeType = raw.mime_type.trim().toLowerCase();
    if (PHOTO_MIME_PATTERN.test(mimeType)) photo.mime_type = mimeType;
  }
  return photo;
}

function sanitizePhotos(rawPhotos) {
  if (!Array.isArray(rawPhotos)) return [];
  const photos = [];
  for (const raw of rawPhotos) {
    if (photos.length >= MAX_PHOTOS) break;
    const photo = sanitizePhoto(raw);
    if (photo) photos.push(photo);
  }
  return photos;
}

function sanitizeVoiceNotes(rawNotes) {
  if (!Array.isArray(rawNotes)) return [];
  const notes = [];
  for (const raw of rawNotes) {
    if (notes.length >= MAX_VOICE_NOTES) break;
    const note = sanitizeVoiceMetadata(raw);
    if (note) notes.push(note);
  }
  return notes;
}

function sanitizePendingVoice(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.transcript !== 'string') return null;
  const transcript = raw.transcript.replace(/\s+/g, ' ').trim().slice(0, MAX_VOICE_TRANSCRIPT_LENGTH);
  if (!transcript) return null;
  if (typeof raw.createdAt !== 'string' || Number.isNaN(Date.parse(raw.createdAt))) return null;
  if (typeof raw.expiresAt !== 'string' || Number.isNaN(Date.parse(raw.expiresAt))) return null;
  const pending = {
    transcript,
    createdAt: new Date(raw.createdAt).toISOString(),
    expiresAt: new Date(raw.expiresAt).toISOString(),
  };
  const metadata = sanitizeVoiceMetadata(raw.metadata);
  if (metadata) pending.metadata = metadata;
  return pending;
}

function buildVoiceUnparseableReply(transcript) {
  return [
    `Voice note transcript: "${transcript}"`,
    "I couldn't turn that into a job update, so nothing was saved.",
    'Who is the customer, and what is the issue?',
    'Send both in one message, for example:',
    NATURAL_JOB_EXAMPLE,
  ].join('\n');
}

function buildVoicePreviewSummary(preview) {
  const { result, dryWorkspace } = preview;
  if (result.intent === 'job_created') {
    const job = dryWorkspace?.jobs?.get(result.ticketId);
    if (job) {
      const lines = [
        `Will create job ${job.id} - status NEW:`,
        `Customer: ${job.customer}`,
        `Issue: ${job.issue}`,
        `Urgency: ${job.urgency}`,
      ];
      if (Array.isArray(job.photos) && job.photos.length > 0) lines.push(formatPhotoLine(job.photos));
      return lines.join('\n');
    }
  }
  if (result.intent === 'quote_recorded') return result.reply.replace(/^Quote recorded/, 'Will record quote');
  if (result.intent === 'quote_updated') return result.reply.replace(/^Quote updated/, 'Will update quote');
  if (result.intent === 'quote_unchanged') return `No change: ${result.reply}`;
  if (result.intent === 'quote_locked') {
    return `Guard applies - this will be refused when you reply YES:\n${result.reply}`;
  }
  if (result.intent === 'job_done') {
    return `Will mark the job DONE when you reply YES:\n${result.reply}`;
  }
  if (result.intent === 'payment_recorded') {
    return `Will record payment when you reply YES:\n${result.reply}`;
  }
  if (
    result.intent === 'done_needs_quote'
    || result.intent === 'done_already'
    || result.intent === 'done_already_paid'
    || result.intent === 'paid_needs_done'
    || result.intent === 'payment_already_recorded'
  ) {
    return `Guard applies - this will be refused when you reply YES:\n${result.reply}`;
  }
  return result.reply;
}

function buildVoicePreviewReply(transcript, preview) {
  return [
    `Voice note transcript: "${transcript}"`,
    'Preview only - nothing has been saved yet.',
    buildVoicePreviewSummary(preview),
    '',
    'Reply YES to save, or NO to cancel. This preview expires in 10 minutes.',
  ].join('\n');
}

function isPhotoUnavailable(photo) {
  if (!photo || typeof photo.availability !== 'string') return false;
  return photo.availability.trim().toLowerCase() !== 'available';
}

function photoCounts(photos) {
  const list = Array.isArray(photos) ? photos : [];
  let unavailable = 0;
  for (const photo of list) {
    if (isPhotoUnavailable(photo)) unavailable += 1;
  }
  return { total: list.length, unavailable };
}

function formatPhotoLine(photos) {
  const { total, unavailable } = photoCounts(photos);
  return `Photos: ${total}${unavailable > 0 ? ` (${unavailable} unavailable)` : ''}`;
}

function buildPhotoClarificationReply(pendingPhotos) {
  const { total, unavailable } = photoCounts(pendingPhotos);
  let lead;
  if (total === 1 && unavailable === 1) {
    lead = 'Photo received, but it is unavailable (Linq could not capture it) - saved for your next job.';
  } else if (total === 1) {
    lead = 'Photo received - saved for your next job.';
  } else {
    lead = `Photos received (${total}${unavailable > 0 ? `, ${unavailable} unavailable` : ''}) - saved for your next job.`;
  }
  return [
    lead,
    'It will attach to the next job you create from this number.',
    'Who is the customer, and what is the issue?',
    'Send both in one message, for example:',
    NATURAL_JOB_EXAMPLE,
    `Or use: ${JOB_EXAMPLE}`,
    'No job was created yet, and no diagnosis is made from photos.',
  ].join('\n');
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

function historyNote(entry, currencyCode) {
  if (entry.type === 'quote_set' && typeof entry.amountCents === 'number') {
    return `Quote set at ${formatMoney(entry.amountCents, currencyCode)}`;
  }
  if (
    entry.type === 'quote_updated'
    && typeof entry.amountCents === 'number'
    && typeof entry.previousAmountCents === 'number'
  ) {
    return `Quote updated from ${formatMoney(entry.previousAmountCents, currencyCode)} to ${formatMoney(entry.amountCents, currencyCode)}`;
  }
  return entry.note || '';
}

function buildStatusReply(job, currencyCode) {
  const locationLines = buildLocationStatusLines(job.location);
  return [
    `${job.id} | Status: ${job.status}`,
    `Customer: ${job.customer}`,
    `Issue: ${job.issue}`,
    `Urgency: ${job.urgency}`,
    formatPhotoLine(job.photos),
    ...locationLines,
    `Quote: ${job.quote ? formatMoney(job.quote.amountCents, currencyCode) : 'not set'}`,
    'History:',
    ...job.history.map((entry) => `- ${formatTimestamp(entry.at)} - ${historyNote(entry, currencyCode)} [${entry.status}]`),
  ].join('\n');
}

function buildQuoteReply(job, currencyCode, { unchanged = false, updated = false, previousFormatted = '' } = {}) {
  const amount = formatMoney(job.quote.amountCents, currencyCode);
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

function buildCompletionBody(job, currencyCode) {
  return [
    'Status: DONE - awaiting payment',
    `Customer: ${job.customer}`,
    `Issue: ${job.issue}`,
    `Urgency: ${job.urgency}`,
    formatPhotoLine(job.photos),
    `Quote: ${formatMoney(job.quote.amountCents, currencyCode)}`,
    `Completed: ${formatTimestamp(job.doneAt)}`,
    `Next: collect payment, then send PAID ${job.id}. Payment is not recorded yet.`,
  ].join('\n');
}

function buildCompletionReport(job, currencyCode) {
  return `Completion report - ${job.id}\n${buildCompletionBody(job, currencyCode)}`;
}

function buildReceiptBody(job, currencyCode) {
  const amount = formatMoney(job.quote.amountCents, currencyCode);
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

function buildReceipt(job, currencyCode) {
  return `Receipt - ${job.id}\n${buildReceiptBody(job, currencyCode)}`;
}

const FALLBACK_TIMESTAMP = '1970-01-01T00:00:00.000Z';
const VALID_STATUSES = ['NEW', 'QUOTED', 'DONE', 'PAID'];

function deserializeJob(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = normalizeTicketId(raw.id);
  if (!id) return null;
  const customer = typeof raw.customer === 'string' ? raw.customer.trim() : '';
  const issue = typeof raw.issue === 'string' ? raw.issue.trim() : '';
  if (!customer || !issue) return null;

  const createdAt = typeof raw.createdAt === 'string' && !Number.isNaN(Date.parse(raw.createdAt))
    ? raw.createdAt
    : FALLBACK_TIMESTAMP;
  const updatedAt = typeof raw.updatedAt === 'string' && !Number.isNaN(Date.parse(raw.updatedAt))
    ? raw.updatedAt
    : createdAt;
  const urgency = ALLOWED_URGENCIES.includes(raw.urgency) ? raw.urgency : 'normal';
  const status = VALID_STATUSES.includes(raw.status) ? raw.status : 'NEW';

  let quote = null;
  if (
    raw.quote
    && typeof raw.quote === 'object'
    && Number.isSafeInteger(raw.quote.amountCents)
    && raw.quote.amountCents > 0
  ) {
    quote = {
      amountCents: raw.quote.amountCents,
      recordedAt: typeof raw.quote.recordedAt === 'string' && !Number.isNaN(Date.parse(raw.quote.recordedAt))
        ? raw.quote.recordedAt
        : createdAt,
    };
  }

  const history = Array.isArray(raw.history)
    ? raw.history
      .filter((entry) => entry && typeof entry === 'object' && typeof entry.at === 'string' && typeof entry.status === 'string')
      .map((entry) => {
        const clean = {
          at: entry.at,
          type: typeof entry.type === 'string' ? entry.type : 'note',
          status: entry.status,
        };
        if (typeof entry.note === 'string') clean.note = entry.note;
        if (Number.isSafeInteger(entry.amountCents)) clean.amountCents = entry.amountCents;
        if (Number.isSafeInteger(entry.previousAmountCents)) clean.previousAmountCents = entry.previousAmountCents;
        return clean;
      })
    : [];
  if (history.length === 0) {
    history.push({ at: createdAt, type: 'created', status: 'NEW', note: 'Created' });
  }

  const voiceNotes = sanitizeVoiceNotes(raw.voiceNotes);
  const location = sanitizeLocation(raw.location);
  const job = {
    id,
    customer,
    issue,
    urgency,
    status,
    quote,
    doneAt: typeof raw.doneAt === 'string' && !Number.isNaN(Date.parse(raw.doneAt)) ? raw.doneAt : null,
    paidAt: typeof raw.paidAt === 'string' && !Number.isNaN(Date.parse(raw.paidAt)) ? raw.paidAt : null,
    createdAt,
    updatedAt,
    photos: sanitizePhotos(raw.photos),
    history,
  };
  if (voiceNotes.length > 0) job.voiceNotes = voiceNotes;
  if (location) job.location = location;
  return job;
}

function deserializeWorkspace(raw) {
  let data = raw;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;

  const jobs = new Map();
  let maxNumber = 0;
  const list = Array.isArray(data.jobs) ? data.jobs : [];
  for (const rawJob of list) {
    const job = deserializeJob(rawJob);
    if (!job) continue;
    jobs.set(job.id, job);
    const number = Number(job.id.slice(3));
    if (Number.isSafeInteger(number) && number > maxNumber) maxNumber = number;
  }

  const nextCandidate = Number(data.nextTicket);
  const nextTicket = Number.isSafeInteger(nextCandidate) && nextCandidate > maxNumber
    ? nextCandidate
    : maxNumber + 1;
  const currency = normalizeCurrencyCode(data.currency) || null;

  return {
    nextTicket: Math.max(1, nextTicket),
    jobs,
    currency,
    pendingPhotos: sanitizePhotos(data.pendingPhotos),
    pendingVoice: sanitizePendingVoice(data.pendingVoice),
    pendingLocation: sanitizeLocation(data.pendingLocation),
  };
}

function customerMatches(customer, query) {
  const customerTokens = stripCustomerTitles(normalizeCustomerTokens(customer));
  const queryTokens = stripCustomerTitles(normalizeCustomerTokens(query));
  if (customerTokens.length === 0 || queryTokens.length === 0) return false;
  if (customerTokens.join(' ') === queryTokens.join(' ')) return true;
  const customerSet = new Set(customerTokens);
  const querySet = new Set(queryTokens);
  return queryTokens.every((token) => customerSet.has(token))
    || customerTokens.every((token) => querySet.has(token));
}

function isExplicitQuoteCommand(text) {
  const match = /^QUOTE(?:\s+(\S+))?/i.exec(text);
  if (!match) return false;
  if (!match[1]) return true;
  return /^FF/i.test(match[1]);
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

  exportWorkspace(senderKey) {
    const key = normalizeSender(senderKey);
    const workspace = this.workspaces.get(key);
    if (!workspace) return null;
    return {
      nextTicket: workspace.nextTicket,
      currency: workspace.currency || null,
      jobs: [...workspace.jobs.values()].map((job) => structuredClone(job)),
      pendingPhotos: structuredClone(workspace.pendingPhotos || []),
      pendingVoice: workspace.pendingVoice ? structuredClone(workspace.pendingVoice) : null,
      pendingLocation: workspace.pendingLocation ? structuredClone(workspace.pendingLocation) : null,
    };
  }

  exportAllWorkspaces() {
    return [...this.workspaces.keys()].map((senderKey) => ({
      senderKey,
      data: this.exportWorkspace(senderKey),
    }));
  }

  restoreWorkspaces(entries = []) {
    let restored = 0;
    for (const entry of entries) {
      const rawKey = entry?.senderKey ?? entry?.sender_key;
      const senderKey = normalizeSender(typeof rawKey === 'string' ? rawKey : '');
      if (!senderKey) continue;
      const workspace = deserializeWorkspace(entry?.data ?? entry?.workspace);
      if (!workspace) continue;
      this.workspaces.set(senderKey, workspace);
      restored += 1;
    }
    return restored;
  }

  _workspace(senderKey) {
    let workspace = this.workspaces.get(senderKey);
    if (!workspace) {
      workspace = {
        nextTicket: 1,
        jobs: new Map(),
        currency: null,
        pendingPhotos: [],
        pendingVoice: null,
        pendingLocation: null,
      };
      this.workspaces.set(senderKey, workspace);
    }
    return workspace;
  }

  _currencyFor(senderKey) {
    return this.workspaces.get(senderKey)?.currency || detectCurrency(senderKey);
  }

  setCurrency(sender, currencyCode) {
    const senderKey = normalizeSender(sender);
    const code = normalizeCurrencyCode(currencyCode);
    if (!senderKey || !code) return null;
    this._workspace(senderKey).currency = code;
    return code;
  }

  currencyFor(sender) {
    const senderKey = normalizeSender(sender);
    if (!senderKey) return detectCurrency('');
    return this._currencyFor(senderKey);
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

  stageVoice(sender, inputTranscript, metadata = null) {
    const senderKey = normalizeSender(sender);
    if (!senderKey) {
      return { intent: 'error', reply: UNKNOWN_INPUT_REPLY, turnReply: UNKNOWN_INPUT_REPLY };
    }
    const transcript = typeof inputTranscript === 'string'
      ? inputTranscript.replace(/\s+/g, ' ').trim().slice(0, MAX_VOICE_TRANSCRIPT_LENGTH)
      : '';
    const existing = this.workspaces.get(senderKey);
    if (existing) existing.pendingVoice = null;

    if (!transcript) {
      const reply = buildVoiceUnparseableReply('(empty)');
      return {
        intent: 'voice_unparseable',
        reply,
        turnReply: 'Voice note transcript was empty; asked for customer and issue. Nothing was saved.',
      };
    }

    const preview = this._previewVoice(senderKey, transcript);
    if (!preview.saveable) {
      return {
        intent: 'voice_unparseable',
        reply: buildVoiceUnparseableReply(transcript),
        turnReply: 'Voice note could not be turned into a job update; asked for customer and issue. Nothing was saved.',
      };
    }

    const workspace = this._workspace(senderKey);
    const nowIso = this._nowIso();
    const expiresAt = new Date(Date.parse(nowIso) + VOICE_PENDING_TTL_MS).toISOString();
    const pending = { transcript, createdAt: nowIso, expiresAt };
    const safeMetadata = sanitizeVoiceMetadata(metadata);
    if (safeMetadata) pending.metadata = safeMetadata;
    workspace.pendingVoice = pending;

    return {
      intent: 'voice_preview',
      reply: buildVoicePreviewReply(transcript, preview),
      turnReply: 'Voice note transcribed. Preview sent; waiting for YES to save or NO to cancel. Nothing was saved yet.',
      previewIntent: preview.result.intent,
      expiresAt,
    };
  }

  _previewVoice(senderKey, transcript) {
    const snapshot = this.exportWorkspace(senderKey);
    const dry = new FixFlowBrain({ now: this.now });
    if (snapshot) {
      dry.restoreWorkspaces([{
        senderKey,
        data: { ...snapshot, pendingVoice: null },
      }]);
    }
    const result = dry.respond(senderKey, transcript);
    return {
      result,
      saveable: VOICE_SAVEABLE_INTENTS.has(result.intent),
      dryWorkspace: dry.workspaces.get(senderKey),
    };
  }

  _attachVoiceMetadata(senderKey, ticketId, rawMetadata) {
    const metadata = sanitizeVoiceMetadata(rawMetadata);
    if (!metadata) return;
    const job = this.workspaces.get(senderKey)?.jobs?.get(ticketId);
    if (!job) return;
    if (!Array.isArray(job.voiceNotes)) job.voiceNotes = [];
    if (job.voiceNotes.length < MAX_VOICE_NOTES) job.voiceNotes.push(metadata);
  }

  _handleVoiceDecision(senderKey, decision) {
    const workspace = this.workspaces.get(senderKey);
    const pending = workspace?.pendingVoice;
    if (!pending) return null;

    if (decision === 'NO') {
      workspace.pendingVoice = null;
      return this._result(
        'voice_cancelled',
        'Canceled - nothing was saved. The voice-note preview was discarded.',
      );
    }

    const nowMs = Date.parse(this._nowIso());
    const expiresMs = Date.parse(pending.expiresAt);
    if (!Number.isFinite(expiresMs) || nowMs >= expiresMs) {
      workspace.pendingVoice = null;
      return this._result(
        'voice_expired',
        'That voice-note preview expired after 10 minutes, so nothing was saved.\nPlease resend the voice note, or type the job details.',
      );
    }

    const transcript = pending.transcript;
    const metadata = pending.metadata || null;
    workspace.pendingVoice = null;
    const result = this._routeText(senderKey, transcript);
    if (VOICE_APPLIED_INTENTS.has(result.intent) && result.ticketId) {
      this._attachVoiceMetadata(senderKey, result.ticketId, metadata);
    }
    return result;
  }

  _routeText(senderKey, text) {
    const upper = text.toUpperCase();
    if (upper === 'START') return this._result('start', buildStartReply(this._currencyFor(senderKey)));
    if (upper === 'LIST') return this._handleList(senderKey);
    if (/^CURRENCY\b/i.test(text)) return this._handleCurrency(senderKey, text);
    if (/^JOB\b/i.test(text)) {
      if (!/^JOB\s*:/i.test(text)) {
        const naturalDone = this._handleNaturalDone(senderKey, text);
        if (naturalDone) return naturalDone;
        const naturalPaid = this._handleNaturalPaid(senderKey, text);
        if (naturalPaid) return naturalPaid;
      }
      return this._handleJob(senderKey, text);
    }
    if (/^QUOTE\b/i.test(text)) {
      if (!isExplicitQuoteCommand(text)) {
        const naturalQuote = this._handleNaturalQuote(senderKey, text);
        if (naturalQuote) return naturalQuote;
      }
      return this._handleQuote(senderKey, text);
    }
    if (/^STATUS\b/i.test(text)) return this._handleStatus(senderKey, text);
    if (/^DONE\b/i.test(text)) return this._handleDone(senderKey, text);
    if (/^PAID\b/i.test(text)) return this._handlePaid(senderKey, text);
    if (/^LOCATION\b/i.test(text)) return this._handleLocation(senderKey, text);
    if (/^LIST\b/i.test(text)) {
      return this._result('list_format_error', 'Send LIST by itself to see open jobs.\nExample: LIST');
    }

    const naturalDone = this._handleNaturalDone(senderKey, text);
    if (naturalDone) return naturalDone;
    const naturalPaid = this._handleNaturalPaid(senderKey, text);
    if (naturalPaid) return naturalPaid;
    const naturalJob = this._handleNaturalJob(senderKey, text);
    if (naturalJob) return naturalJob;
    return this._result('unknown', UNKNOWN_INPUT_REPLY);
  }

  respond(sender, input, options = {}) {
    const senderKey = normalizeSender(sender);
    if (!senderKey) return this._result('error', UNKNOWN_INPUT_REPLY);

    const text = typeof input === 'string' ? input.replace(/\s+/g, ' ').trim() : '';
    const upper = text.toUpperCase();
    if (upper === 'YES' || upper === 'NO') {
      const decision = this._handleVoiceDecision(senderKey, upper);
      if (decision) return decision;
    }

    const incomingPhotos = sanitizePhotos(options?.photos);
    if (incomingPhotos.length > 0) {
      const workspace = this._workspace(senderKey);
      workspace.pendingPhotos = sanitizePhotos([...(workspace.pendingPhotos || []), ...incomingPhotos]);
      if (!text) {
        return this._result(
          'photo_needs_details',
          buildPhotoClarificationReply(workspace.pendingPhotos),
        );
      }
    }
    if (!text) return this._result('unknown', UNKNOWN_INPUT_REPLY);

    return this._routeText(senderKey, text);
  }

  _handleCurrency(senderKey, text) {
    const match = /^CURRENCY(?:\s+(\S+))?$/i.exec(text);
    const code = normalizeCurrencyCode(match?.[1]);
    if (!match || !code) {
      return this._result(
        'currency_format_error',
        `Unsupported currency. Use one of: ${CURRENCY_CODES.join(', ')}.\nExample: CURRENCY NGN`,
      );
    }
    this._workspace(senderKey).currency = code;
    return this._result(
      'currency_set',
      `Currency set to ${formatCurrencyLabel(code)}.\nQuotes and receipts will use ${formatMoney(25000, code)}.`,
    );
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

    const created = this._createJob(senderKey, { customer, issue, urgency });
    return this._result('job_created', created.reply, created.ticketId);
  }

  _createJob(senderKey, { customer, issue, urgency, urgencyDefaulted = false }) {
    const workspace = this._workspace(senderKey);
    const ticketId = `FF-${String(workspace.nextTicket).padStart(3, '0')}`;
    workspace.nextTicket += 1;
    const attachedPhotos = Array.isArray(workspace.pendingPhotos) ? workspace.pendingPhotos.splice(0) : [];
    const attachedLocation = workspace.pendingLocation ? structuredClone(workspace.pendingLocation) : null;
    if (attachedLocation) workspace.pendingLocation = null;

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
      photos: attachedPhotos,
      history: [{ at, type: 'created', status: 'NEW', note: 'Created' }],
    };
    if (attachedLocation) job.location = attachedLocation;
    workspace.jobs.set(ticketId, job);

    const urgencyLine = urgencyDefaulted
      ? `Urgency: ${urgency} (defaulted - include low, normal, high, or urgent)`
      : `Urgency: ${urgency}`;
    const lines = [
      `Job ${ticketId} created - status NEW.`,
      `Customer: ${customer}`,
      `Issue: ${issue}`,
      urgencyLine,
    ];
    if (attachedPhotos.length > 0) lines.push(formatPhotoLine(attachedPhotos));
    lines.push('', `Add a quote with: QUOTE ${ticketId} 250`);
    return {
      ticketId,
      job,
      reply: lines.join('\n'),
    };
  }

  _handleNaturalJob(senderKey, text) {
    const parsed = parseNaturalJob(text);
    if (!parsed) return null;

    if (parsed.type === 'job_clarify') {
      if (parsed.missing === 'customer') {
        return this._result(
          'job_clarify_customer',
          `Who is the customer for this job?\nInclude the customer, issue, and urgency, for example:\n${NATURAL_JOB_EXAMPLE}`,
        );
      }
      const who = parsed.customer ? ` for ${parsed.customer}` : '';
      return this._result(
        'job_clarify_issue',
        `What is the issue${who}?\nInclude the customer, issue, and urgency, for example:\n${NATURAL_JOB_EXAMPLE}`,
      );
    }

    if (parsed.customer.length > MAX_CUSTOMER_LENGTH) {
      return this._result(
        'job_format_error',
        `Customer name is too long (max ${MAX_CUSTOMER_LENGTH} characters).\nExample: ${NATURAL_JOB_EXAMPLE}`,
      );
    }
    if (parsed.issue.length > MAX_ISSUE_LENGTH) {
      return this._result(
        'job_format_error',
        `Issue description is too long (max ${MAX_ISSUE_LENGTH} characters).\nExample: ${NATURAL_JOB_EXAMPLE}`,
      );
    }

    const created = this._createJob(senderKey, {
      customer: parsed.customer,
      issue: parsed.issue,
      urgency: parsed.urgency,
      urgencyDefaulted: parsed.urgencyDefaulted,
    });
    const reply = `${created.reply}\nOr in plain English: quote 45000 for ${parsed.customer}`;
    return this._result('job_created', reply, created.ticketId);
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
    const currency = this._currencyFor(senderKey);

    const cents = parseAmountToCents(match[2]);
    if (cents === null) {
      return this._result(
        'quote_amount_error',
        `I couldn't read that amount. Use a positive ${currency} amount like 250 or 250.50.\nExample: QUOTE ${job.id} 250`,
      );
    }

    return this._applyQuote(job, cents, currency);
  }

  _applyQuote(job, cents, currency) {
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
        `Ticket ${job.id} is already DONE, so its quote is locked at ${formatMoney(job.quote.amountCents, currency)}.\nSend PAID ${job.id} once payment is received.`,
        job.id,
      );
    }

    if (job.quote && job.quote.amountCents === cents) {
      return this._result('quote_unchanged', buildQuoteReply(job, currency, { unchanged: true }), job.id);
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
        amountCents: cents,
      });
      return this._result('quote_recorded', buildQuoteReply(job, currency), job.id);
    }

    const previousCents = job.quote.amountCents;
    const previousFormatted = formatMoney(previousCents, currency);
    job.quote = nextQuote;
    job.updatedAt = at;
    job.history.push({
      at,
      type: 'quote_updated',
      status: 'QUOTED',
      amountCents: cents,
      previousAmountCents: previousCents,
    });
    return this._result(
      'quote_updated',
      buildQuoteReply(job, currency, { updated: true, previousFormatted }),
      job.id,
    );
  }

  _resolveCustomer(senderKey, query) {
    const workspace = this.workspaces.get(senderKey);
    const jobs = workspace ? [...workspace.jobs.values()] : [];
    const matches = jobs.filter((job) => customerMatches(job.customer, query));
    if (matches.length === 0) return { status: 'not_found', customer: query };
    let candidates = matches;
    if (matches.length > 1) {
      const active = matches.filter((job) => job.status !== 'PAID');
      if (active.length > 0) candidates = active;
    }
    if (candidates.length > 1) {
      return { status: 'ambiguous', customer: query, jobs: candidates };
    }
    return { status: 'matched', customer: query, job: candidates[0] };
  }

  _customerFailure(resolved, action) {
    if (resolved.status === 'matched') return null;
    if (resolved.status === 'ambiguous') {
      const hint = action === 'quote'
        ? 'QUOTE FF-001 45000'
        : action === 'done'
          ? 'DONE FF-001'
          : 'PAID FF-001';
      return this._result(
        'customer_ambiguous',
        [
          `Multiple jobs match "${resolved.customer}":`,
          ...resolved.jobs.map((job) => `${job.id} | ${job.status} | ${job.customer} | ${job.issue}`),
          '',
          `Use the ticket number instead: ${hint}`,
        ].join('\n'),
      );
    }
    return this._result(
      'customer_not_found',
      `I couldn't find an open job for "${resolved.customer}".\nSend LIST to see open jobs, or create one like:\n${NATURAL_JOB_EXAMPLE}`,
    );
  }

  _handleNaturalQuote(senderKey, text) {
    const parsed = parseNaturalQuote(text);
    if (!parsed) return null;
    const currency = this._currencyFor(senderKey);

    if (parsed.type === 'quote_clarify') {
      if (parsed.missing === 'amount') {
        const who = parsed.customer ? ` for ${parsed.customer}` : '';
        return this._result(
          'quote_clarify_amount',
          `What amount should I quote${who}?\nExample: quote 45000 for ${parsed.customer || 'Mrs Ada'}`,
        );
      }
      if (parsed.missing === 'customer') {
        const amount = (parsed.amountRaw || '45000').trim();
        return this._result(
          'quote_clarify_customer',
          `Who is the quote for?\nExample: quote ${amount} for Mrs Ada`,
        );
      }
      return this._result(
        'quote_clarify_customer_and_amount',
        'Who is the quote for, and what amount?\nExample: quote 45000 for Mrs Ada',
      );
    }

    const cents = parseAmountToCents(normalizeNaturalAmount(parsed.amountRaw));
    if (cents === null) {
      return this._result(
        'quote_amount_error',
        `I couldn't read that amount. Use a positive ${currency} amount like 45000 or 45000.50.\nExample: quote 45000 for ${parsed.customer}`,
      );
    }

    const resolved = this._resolveCustomer(senderKey, parsed.customer);
    const failure = this._customerFailure(resolved, 'quote');
    if (failure) return failure;
    return this._applyQuote(resolved.job, cents, currency);
  }

  _handleNaturalDone(senderKey, text) {
    const parsed = parseNaturalDone(text);
    if (!parsed) return null;
    if (parsed.type === 'done_clarify') {
      return this._result(
        'done_clarify_customer',
        "Which customer's job is done?\nExample: Mrs Ada job done",
      );
    }
    const resolved = this._resolveCustomer(senderKey, parsed.customer);
    const failure = this._customerFailure(resolved, 'done');
    if (failure) return failure;
    return this._applyDone(senderKey, resolved.job);
  }

  _handleNaturalPaid(senderKey, text) {
    const parsed = parseNaturalPaid(text);
    if (!parsed) return null;
    if (parsed.type === 'paid_clarify') {
      return this._result(
        'paid_clarify_customer',
        'Which customer paid?\nExample: Mrs Ada paid',
      );
    }
    const resolved = this._resolveCustomer(senderKey, parsed.customer);
    const failure = this._customerFailure(resolved, 'paid');
    if (failure) return failure;
    return this._applyPaid(senderKey, resolved.job);
  }

  recordLocation(sender, rawLocation) {
    const senderKey = normalizeSender(sender);
    if (!senderKey) return this._result('error', UNKNOWN_INPUT_REPLY);
    const location = sanitizePinLocation(rawLocation);
    if (!location) {
      return this._result(
        'location_invalid',
        'Location pin was invalid: latitude must be between -90 and 90 and longitude between -180 and 180. Nothing was saved.',
      );
    }
    location.sharedAt = this._nowIso();
    const workspace = this._workspace(senderKey);
    const openJobs = [...workspace.jobs.values()].filter((job) => job.status !== 'PAID');
    const job = openJobs[openJobs.length - 1];
    if (!job) {
      workspace.pendingLocation = location;
      return this._result(
        'location_pending',
        [
          'Location saved for your next job.',
          'No open job to attach it to yet - it will attach to the next job you create from this number.',
          'This is a one-time pin, not live tracking.',
        ].join('\n'),
      );
    }
    job.location = location;
    job.updatedAt = location.sharedAt;
    return this._result(
      'location_saved',
      `Location saved for ${job.id}.\nThis is a one-time pin, not live tracking.`,
      job.id,
    );
  }

  _handleLocation(senderKey, text) {
    const match = /^LOCATION(?:\s+(\S+))?(?:\s+(.+))?$/i.exec(text);
    if (!match || !match[1] || !match[2]) {
      return this._result(
        'location_format_error',
        'Include a ticket and an address or maps link.\nExample: LOCATION FF-001 12 Main St, Ikeja',
      );
    }
    const found = this._lookup(senderKey, 'LOCATION', match[1]);
    if (found.error) return found.error;
    const { job } = found;
    if (job.status === 'PAID') {
      return this._result(
        'location_locked',
        `Ticket ${job.id} is already PAID and closed, so its location can't be changed.\nNothing was saved.`,
        job.id,
      );
    }
    const parsed = parseLocationText(match[2], this._nowIso());
    if (parsed.error) {
      const detail = parsed.error === 'too_long'
        ? 'Location details are too long (max 1000 characters). Nothing was saved.'
        : 'That maps link is not valid. Use an http(s) link or a plain address. Nothing was saved.';
      return this._result(
        'location_format_error',
        `${detail}\nExample: LOCATION FF-001 12 Main St, Ikeja`,
      );
    }
    job.location = parsed.location;
    job.updatedAt = parsed.location.sharedAt;
    return this._result(
      'location_saved',
      `Location saved for ${job.id}.\nThis is a one-time pin, not live tracking.`,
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
    const result = this._result('status', buildStatusReply(found.job, this._currencyFor(senderKey)), found.job.id);
    if (found.job.location) {
      result.turnReply = `Status sent for ${found.job.id}. Location details are hidden from the turn log.`;
    }
    return result;
  }

  _handleDone(senderKey, text) {
    const match = /^DONE\s+(\S+)$/i.exec(text);
    if (!match) {
      return this._result('done_format_error', 'Include a ticket.\nExample: DONE FF-001');
    }
    const found = this._lookup(senderKey, 'DONE', match[1]);
    if (found.error) return found.error;
    return this._applyDone(senderKey, found.job);
  }

  _applyDone(senderKey, job) {
    const currency = this._currencyFor(senderKey);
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
        `Ticket ${job.id} is already marked DONE - awaiting payment.\n\n${buildCompletionBody(job, currency)}`,
        job.id,
      );
    }
    if (job.status === 'PAID') {
      return this._result(
        'done_already_paid',
        `Ticket ${job.id} is already PAID and closed.\n\n${buildReceiptBody(job, currency)}`,
        job.id,
      );
    }

    const at = this._nowIso();
    job.status = 'DONE';
    job.doneAt = at;
    job.updatedAt = at;
    job.history.push({ at, type: 'done', status: 'DONE', note: 'Job marked DONE' });
    return this._result('job_done', buildCompletionReport(job, currency), job.id);
  }

  _handlePaid(senderKey, text) {
    const match = /^PAID\s+(\S+)$/i.exec(text);
    if (!match) {
      return this._result('paid_format_error', 'Include a ticket.\nExample: PAID FF-001');
    }
    const found = this._lookup(senderKey, 'PAID', match[1]);
    if (found.error) return found.error;
    return this._applyPaid(senderKey, found.job);
  }

  _applyPaid(senderKey, job) {
    const currency = this._currencyFor(senderKey);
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
        `Ticket ${job.id} is already marked PAID. No new payment was recorded.\n\n${buildReceiptBody(job, currency)}`,
        job.id,
      );
    }

    const at = this._nowIso();
    job.status = 'PAID';
    job.paidAt = at;
    job.updatedAt = at;
    job.history.push({ at, type: 'paid', status: 'PAID', note: 'Payment recorded' });
    return this._result('payment_recorded', buildReceipt(job, currency), job.id);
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
      const quote = job.quote
        ? formatMoney(job.quote.amountCents, this._currencyFor(senderKey))
        : 'quote: not set';
      return `${job.id} | ${job.status} | ${job.customer} | ${quote} | ${job.issue} [${job.urgency}] | ${formatPhotoLine(job.photos)}`;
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
