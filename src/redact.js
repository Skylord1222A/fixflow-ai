const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const INTL_PHONE_PATTERN = /(?<![\w])\+\d[\d().\s-]{6,}\d(?!\w)/g;
const LOCAL_PHONE_PATTERN = /(?<!\d)(?:1[\s.-]?)?(?:\(?\d{3}\)?[\s.-]?)\d{3}[\s.-]?\d{4}(?!\d)/g;

export function redactSensitive(value) {
  if (typeof value !== 'string') return value;
  return value
    .replace(EMAIL_PATTERN, '[redacted-email]')
    .replace(INTL_PHONE_PATTERN, '[redacted-phone]')
    .replace(LOCAL_PHONE_PATTERN, '[redacted-phone]');
}

export function redactDeep(value) {
  if (typeof value === 'string') return redactSensitive(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactDeep(entry)]));
  }
  return value;
}
