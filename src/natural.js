const URGENCY_WORDS = ['low', 'normal', 'high', 'urgent'];
const RESERVED_COMMAND = /^(?:START|LIST|CURRENCY|JOB|STATUS|DONE|PAID|QUOTE)\b/i;
const ACTION_PATTERN = /\b(?:brought\s+in|brought|brings?|dropped\s+off|dropped|came\s+in\s+with|came\s+with|came\s+in|arrived\s+with|has|owns|drives|driving|with)\b/i;
const NON_CUSTOMER_WORDS = new Set([
  'i', 'we', 'you', 'they', 'he', 'she', 'it', 'someone', 'somebody', 'anyone',
  'customer', 'client', 'job', 'work', 'paid', 'done', 'payment', 'quote',
  'car', 'vehicle', 'truck', 'van', 'bike', 'motorcycle',
]);
const TITLE_WORDS = new Set([
  'mr', 'mrs', 'ms', 'miss', 'mx', 'dr', 'prof', 'sir', 'ma', 'chief',
  'pastor', 'engr', 'alhaji', 'hajia', 'malam',
]);

function normalizeText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function stripTrailingPunctuation(value) {
  return value.replace(/[.!?]+$/g, '').trim();
}

function cleanCustomer(value) {
  let name = normalizeText(value)
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/^[,;:.\-]+|[,;:.\-]+$/g, '')
    .replace(/(?:'s|’s)$/i, '')
    .trim();
  name = name.replace(/^(?:customer|client|for)\s+/i, '').trim();
  return isUsableCustomer(name) ? name : '';
}

function cleanObject(value) {
  return normalizeText(value)
    .replace(/^(?:a|an|the|his|her|their|its)\s+/i, '')
    .replace(/^[,;:.\-]+|[,;:.\-]+$/g, '')
    .trim();
}

function isUsableCustomer(name) {
  if (!name) return false;
  const tokens = name.toLowerCase().split(' ').filter(Boolean);
  if (tokens.length === 0) return false;
  if (tokens.length === 1 && NON_CUSTOMER_WORDS.has(tokens[0])) return false;
  return true;
}

function urgencyFromSegment(segment) {
  const cleaned = stripTrailingPunctuation(segment);
  const match = /^(?:urgency[:\s]+)?(low|normal|high|urgent)$/i.exec(cleaned);
  return match ? match[1].toLowerCase() : null;
}

function splitCustomerClause(clause) {
  const value = normalizeText(clause);
  const possessive = /^(.+?)(?:'s|’s)\s+(.+)$/i.exec(value);
  if (possessive) {
    const customer = cleanCustomer(possessive[1]);
    if (customer) {
      return { customer, object: cleanObject(possessive[2]), hasAction: true };
    }
  }
  const action = ACTION_PATTERN.exec(value);
  if (action) {
    const customer = cleanCustomer(value.slice(0, action.index));
    const object = cleanObject(value.slice(action.index + action[0].length));
    return { customer, object, hasAction: true };
  }
  return { customer: cleanCustomer(value), object: '', hasAction: false };
}

function parseCommaJob(text) {
  const segments = text.split(',').map((part) => part.trim());
  let urgency = null;
  let hadUrgency = false;

  if (segments.length >= 2) {
    const lastUrgency = urgencyFromSegment(segments[segments.length - 1]);
    if (lastUrgency) {
      urgency = lastUrgency;
      hadUrgency = true;
      segments.pop();
    }
  }

  if (segments.length === 0) return null;
  const first = segments[0];
  if (!first) {
    return { type: 'job_clarify', missing: 'customer' };
  }

  const clause = splitCustomerClause(first);
  if (!hadUrgency && !clause.hasAction) return null;
  if (!clause.customer) {
    return { type: 'job_clarify', missing: 'customer' };
  }

  const extra = segments.slice(1);
  if (extra.some((part) => !part)) {
    return { type: 'job_clarify', missing: 'issue', customer: clause.customer };
  }

  if (extra.length === 0) {
    return { type: 'job_clarify', missing: 'issue', customer: clause.customer };
  }

  const issue = [clause.object, ...extra].filter(Boolean).join(', ').trim();
  if (!issue) {
    return { type: 'job_clarify', missing: 'issue', customer: clause.customer };
  }

  return {
    type: 'job',
    customer: clause.customer,
    issue,
    urgency: urgency || 'normal',
    urgencyDefaulted: !hadUrgency,
  };
}

function parsePlainJob(text) {
  let rest = stripTrailingPunctuation(text);
  let urgency = null;
  let hadUrgency = false;
  const trailing = /^(.*?)\s+(low|normal|high|urgent)$/i.exec(rest);
  if (trailing && trailing[1].trim()) {
    rest = trailing[1].trim();
    urgency = trailing[2].toLowerCase();
    hadUrgency = true;
  }

  const clause = splitCustomerClause(rest);
  if (!clause.hasAction) return null;
  if (!clause.customer) {
    return { type: 'job_clarify', missing: 'customer' };
  }
  if (!clause.object) {
    return { type: 'job_clarify', missing: 'issue', customer: clause.customer };
  }

  return {
    type: 'job',
    customer: clause.customer,
    issue: clause.object,
    urgency: urgency || 'normal',
    urgencyDefaulted: !hadUrgency,
  };
}

export function parseNaturalJob(text) {
  const raw = normalizeText(text);
  if (!raw || RESERVED_COMMAND.test(raw)) return null;
  return raw.includes(',') ? parseCommaJob(raw) : parsePlainJob(raw);
}

export function parseNaturalQuote(text) {
  const raw = stripTrailingPunctuation(normalizeText(text));
  const match = /^QUOTE\b(.*)$/i.exec(raw);
  if (!match) return null;
  const rest = match[1].trim();
  if (!rest) return null;

  if (/^for\s*$/i.test(rest)) {
    return { type: 'quote_clarify', missing: 'both' };
  }

  const forPattern = /^(.+?)\s+for\s*(.*)$/i.exec(rest);
  if (forPattern) {
    const amountRaw = forPattern[1].trim();
    const customer = cleanCustomer(forPattern[2]);
    if (!customer) {
      return { type: 'quote_clarify', missing: amountRaw ? 'customer' : 'both', amountRaw };
    }
    return { type: 'quote', customer, amountRaw };
  }

  const forOnly = /^for\s+(.+)$/i.exec(rest);
  if (forOnly) {
    const customer = cleanCustomer(forOnly[1]);
    if (!customer) return { type: 'quote_clarify', missing: 'both' };
    return { type: 'quote_clarify', missing: 'amount', customer };
  }

  const amountPattern = /^(?:(?:NGN|USD|GBP|GHS|KES|ZAR)\s+)?[$₦£]?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?$/i;
  const customerThenAmount = /^(.+?)\s+((?:(?:NGN|USD|GBP|GHS|KES|ZAR)\s+)?[$₦£]?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)$/i.exec(rest);
  if (customerThenAmount) {
    const customer = cleanCustomer(customerThenAmount[1]);
    if (customer) {
      return { type: 'quote', customer, amountRaw: customerThenAmount[2].trim() };
    }
  }

  if (amountPattern.test(rest)) {
    return { type: 'quote_clarify', missing: 'customer', amountRaw: rest };
  }

  const customer = cleanCustomer(rest);
  if (!customer) return { type: 'quote_clarify', missing: 'both' };
  return { type: 'quote_clarify', missing: 'amount', customer };
}

export function normalizeNaturalAmount(raw) {
  if (typeof raw !== 'string') return '';
  let value = raw.trim();
  value = value.replace(/^(?:NGN|USD|GBP|GHS|KES|ZAR)\s+/i, '');
  value = value.replace(/^[$₦£]\s*/, '');
  value = value.replace(/\s*(?:naira|dollars?|pounds?|cedis?|shillings?|rand)$/i, '').trim();
  return value;
}

function parseDoneCustomer(raw) {
  const customer = cleanCustomer(raw);
  if (!customer) return { type: 'done_clarify', missing: 'customer' };
  return { type: 'done', customer };
}

export function parseNaturalDone(text) {
  const raw = stripTrailingPunctuation(normalizeText(text));
  if (!raw) return null;
  const value = raw.replace(/^(?:mark|set)\s+/i, '');

  const jobForCustomer = /^(?:job|work)\s+(?:for\s+)?(.+?)\s+(?:is\s+)?(?:done|finished|completed)$/i.exec(value);
  if (jobForCustomer) return parseDoneCustomer(jobForCustomer[1]);

  const jobDoneForCustomer = /^(?:job|work)\s+(?:is\s+)?(?:done|finished|completed)\s+for\s+(.+)$/i.exec(value);
  if (jobDoneForCustomer) return parseDoneCustomer(jobDoneForCustomer[1]);

  const customerJob = /^(.+?)\s+(?:job|work)\s+(?:is\s+)?(?:done|finished|completed)$/i.exec(value);
  if (customerJob) return parseDoneCustomer(customerJob[1]);

  if (/^(?:job|work)\s+(?:is\s+)?(?:done|finished|completed)$/i.test(value)) {
    return { type: 'done_clarify', missing: 'customer' };
  }

  const customerDone = /^(.+?)\s+(?:is\s+)?(?:done|finished|completed)$/i.exec(value);
  if (customerDone) return parseDoneCustomer(customerDone[1]);

  return null;
}

function parsePaidCustomer(raw) {
  const customer = cleanCustomer(raw);
  if (!customer) return { type: 'paid_clarify', missing: 'customer' };
  return { type: 'paid', customer };
}

export function parseNaturalPaid(text) {
  const raw = stripTrailingPunctuation(normalizeText(text));
  if (!raw) return null;
  const value = raw.replace(/^(?:mark|set)\s+/i, '');

  if (/^(?:payment\s+)?(?:received|paid)$/i.test(value)) {
    return { type: 'paid_clarify', missing: 'customer' };
  }

  const paymentFrom = /^payment\s+(?:received\s+)?(?:from|for)\s+(.+)$/i.exec(value);
  if (paymentFrom) return parsePaidCustomer(paymentFrom[1]);

  const customerPaid = /^(.+?)\s+(?:has\s+)?(?:already\s+)?paid(?:\s+me)?$/i.exec(value);
  if (customerPaid) return parsePaidCustomer(customerPaid[1]);

  return null;
}

export function normalizeCustomerTokens(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/(?:'s|’s)\b/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
}

export function stripCustomerTitles(tokens) {
  const stripped = tokens.filter((token) => !TITLE_WORDS.has(token));
  return stripped.length > 0 ? stripped : tokens;
}

export function customerNamesMatch(customer, query) {
  const customerTokens = stripCustomerTitles(normalizeCustomerTokens(customer));
  const queryTokens = stripCustomerTitles(normalizeCustomerTokens(query));
  if (customerTokens.length === 0 || queryTokens.length === 0) return false;
  if (customerTokens.join(' ') === queryTokens.join(' ')) return true;
  const customerSet = new Set(customerTokens);
  const querySet = new Set(queryTokens);
  return queryTokens.every((token) => customerSet.has(token))
    || customerTokens.every((token) => querySet.has(token));
}

export { URGENCY_WORDS };
