export const LOCATION_TURN_INPUT = 'location shared';
export const MAX_LOCATION_TEXT_LENGTH = 1000;
export const LOCATION_REQUEST_BODY = 'Share your location pin for this job. This is a one-time pin, not live tracking.';

const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/g;

function cleanText(value, max = MAX_LOCATION_TEXT_LENGTH) {
  if (typeof value !== 'string') return '';
  return value.replace(CONTROL_PATTERN, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function normalizeZero(value) {
  return value === 0 ? 0 : value;
}

export function isValidLatitude(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= -90 && value <= 90;
}

export function isValidLongitude(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= -180 && value <= 180;
}

export function buildPinMapsUrl(latitude, longitude) {
  return `https://maps.google.com/?q=${latitude},${longitude}`;
}

export function buildLocationSearchUrl(address) {
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`;
}

export function sanitizeMapsUrl(value) {
  if (typeof value !== 'string') return '';
  const raw = value.trim();
  if (!raw || raw.length > MAX_LOCATION_TEXT_LENGTH) return '';
  if (/[\s\u0000-\u001f\u007f]/.test(raw)) return '';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    if (url.username || url.password) return '';
    return raw;
  } catch {
    return '';
  }
}

function validSharedAt(value) {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) return '';
  return new Date(value).toISOString();
}

export function sanitizePinLocation(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!isValidLatitude(raw.latitude) || !isValidLongitude(raw.longitude)) return null;
  const location = {
    latitude: normalizeZero(raw.latitude),
    longitude: normalizeZero(raw.longitude),
  };
  const name = cleanText(raw.name);
  if (name) location.name = name;
  const address = cleanText(raw.address);
  if (address) location.address = address;
  const sharedAt = validSharedAt(raw.sharedAt);
  if (sharedAt) location.sharedAt = sharedAt;
  return location;
}

export function sanitizeLocation(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.latitude !== undefined || raw.longitude !== undefined) {
    return sanitizePinLocation(raw);
  }
  const address = cleanText(raw.address);
  const mapsUrl = sanitizeMapsUrl(raw.mapsUrl);
  if (!address && !mapsUrl) return null;
  const location = {};
  if (address) location.address = address;
  location.mapsUrl = mapsUrl || buildLocationSearchUrl(address);
  const sharedAt = validSharedAt(raw.sharedAt);
  if (sharedAt) location.sharedAt = sharedAt;
  return location;
}

export function parseLocationText(raw, sharedAt = '') {
  if (typeof raw !== 'string') return { error: 'invalid' };
  const detail = raw.replace(CONTROL_PATTERN, ' ').replace(/\s+/g, ' ').trim();
  if (!detail) return { error: 'invalid' };
  if (detail.length > MAX_LOCATION_TEXT_LENGTH) return { error: 'too_long' };

  const urlMatches = detail.match(/https?:\/\/\S+/gi) || [];
  let mapsUrl = '';
  let address = detail;
  if (urlMatches.length > 0) {
    mapsUrl = sanitizeMapsUrl(urlMatches[0]);
    if (!mapsUrl) return { error: 'invalid' };
    address = cleanText(detail.replace(urlMatches[0], ' '));
  }

  const location = {};
  if (address) location.address = address;
  location.mapsUrl = mapsUrl || buildLocationSearchUrl(address);
  const normalizedSharedAt = validSharedAt(sharedAt);
  if (normalizedSharedAt) location.sharedAt = normalizedSharedAt;
  return { location };
}

export function buildLocationStatusLines(location) {
  if (!location || typeof location !== 'object' || Array.isArray(location)) return [];
  const lines = [];
  if (typeof location.name === 'string' && location.name.trim()) {
    lines.push(`Location name: ${location.name.trim()}`);
  }
  if (typeof location.address === 'string' && location.address.trim()) {
    lines.push(`Location address: ${location.address.trim()}`);
  }
  const hasPin = isValidLatitude(location.latitude) && isValidLongitude(location.longitude);
  if (hasPin) {
    lines.push(`Location pin: ${location.latitude}, ${location.longitude}`);
  }
  let mapsUrl = sanitizeMapsUrl(location.mapsUrl);
  if (!mapsUrl && hasPin) mapsUrl = buildPinMapsUrl(location.latitude, location.longitude);
  if (!mapsUrl && typeof location.address === 'string' && location.address.trim()) {
    mapsUrl = buildLocationSearchUrl(location.address.trim());
  }
  if (mapsUrl) lines.push(`Maps link: ${mapsUrl}`);
  return lines;
}
