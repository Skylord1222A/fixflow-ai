export const DEFAULT_CURRENCY = 'USD';
export const WEB_DEFAULT_CURRENCY = 'NGN';

export const CURRENCIES = Object.freeze({
  NGN: { code: 'NGN', symbol: '₦', name: 'Nigerian Naira' },
  USD: { code: 'USD', symbol: '$', name: 'US Dollar' },
  GBP: { code: 'GBP', symbol: '£', name: 'British Pound' },
  GHS: { code: 'GHS', symbol: null, name: 'Ghanaian Cedi' },
  KES: { code: 'KES', symbol: null, name: 'Kenyan Shilling' },
  ZAR: { code: 'ZAR', symbol: null, name: 'South African Rand' },
});

export const CURRENCY_CODES = Object.freeze(Object.keys(CURRENCIES));

const COUNTRY_CALLING_CODE_CURRENCY = Object.freeze([
  ['234', 'NGN'],
  ['1', 'USD'],
  ['44', 'GBP'],
  ['233', 'GHS'],
  ['254', 'KES'],
  ['27', 'ZAR'],
]);

export function normalizeCurrencyCode(value) {
  if (typeof value !== 'string') return null;
  const code = value.trim().toUpperCase();
  return Object.prototype.hasOwnProperty.call(CURRENCIES, code) ? code : null;
}

export function detectCurrency(sender) {
  const key = typeof sender === 'string' ? sender.trim().toLowerCase() : '';
  if (!key) return DEFAULT_CURRENCY;
  if (key.startsWith('web:')) return WEB_DEFAULT_CURRENCY;

  let address = key;
  if (address.startsWith('whatsapp:')) address = address.slice('whatsapp:'.length);
  else if (address.startsWith('wa:')) address = address.slice('wa:'.length);

  if (/^\d{7,15}$/.test(address)) address = `+${address}`;
  if (address.startsWith('+')) {
    const digits = address.slice(1);
    for (const [prefix, code] of COUNTRY_CALLING_CODE_CURRENCY) {
      if (digits.startsWith(prefix)) return code;
    }
  }
  return DEFAULT_CURRENCY;
}

export function formatMoneyForCurrency(cents, currencyCode = DEFAULT_CURRENCY) {
  const code = normalizeCurrencyCode(currencyCode) || DEFAULT_CURRENCY;
  const currency = CURRENCIES[code];
  const safeCents = Number.isFinite(cents) ? Math.max(0, Math.round(cents)) : 0;
  const whole = Math.floor(safeCents / 100);
  const remainder = safeCents % 100;
  const numeric = `${whole.toLocaleString('en-US')}.${String(remainder).padStart(2, '0')}`;
  return currency.symbol ? `${currency.symbol}${numeric}` : `${code} ${numeric}`;
}

export function formatCurrencyLabel(currencyCode) {
  const code = normalizeCurrencyCode(currencyCode) || DEFAULT_CURRENCY;
  const symbol = CURRENCIES[code].symbol;
  return symbol ? `${code} (${symbol})` : code;
}
