const MAX_TEXT = 1_000_000;
const MAX_CONTEXT = 8_000_000;
const MAX_ROOM_OUTPUT_TOKENS = 32_768;

class UserError extends Error {}

function requireInput(condition, message = 'Invalid operation data.') {
  if (!condition) throw new UserError(message);
}

function id(value) {
  requireInput(Number.isSafeInteger(value) && value > 0);
  return value;
}

function text(value, limit, label, { trim = true, optional = false } = {}) {
  requireInput(typeof value === 'string' && value.length <= limit && !value.includes('\0'),
    `The ${label} field must contain no more than ${limit} characters.`);
  const compact = value.trim();
  requireInput(optional || compact.length > 0, `Enter a value for ${label}.`);
  return trim ? compact : value;
}

function baseUrl(value) {
  const raw = text(value, 2048, 'HTTPS Base URL');
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new UserError('Enter a valid HTTPS Base URL.');
  }
  requireInput(/^https:\/\//i.test(raw) && url.protocol === 'https:' && url.hostname && !url.username && !url.password &&
    !raw.includes('?') && !raw.includes('#') && !raw.includes('\\'),
  'The Base URL must start with https:// and contain no credentials, query parameters, or fragment.');
  const path = url.pathname.replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
  return url.origin + path;
}

function generationParameters(value) {
  requireInput(value && typeof value === 'object' && !Array.isArray(value));
  requireInput(value.temperature === null ||
    (Number.isFinite(value.temperature) && value.temperature >= 0 && value.temperature <= 2),
  'Temperature must be a number from 0 to 2.');
  requireInput(value.maxTokens === null ||
    (Number.isSafeInteger(value.maxTokens) && value.maxTokens > 0 && value.maxTokens <= 2_147_483_647),
  'The token limit must be a positive integer up to 2,147,483,647.');
  return { temperature: value.temperature, maxTokens: value.maxTokens };
}

function providerInput(value) {
  requireInput(value && typeof value === 'object');
  const apiKey = text(value.apiKey, 4096, 'API key', { optional: true });
  requireInput(!apiKey || /^[\x21-\x7e]+$/.test(apiKey), 'The API key contains spaces or invalid characters.');
  requireInput(typeof value.clearKey === 'boolean' && !(apiKey && value.clearKey));
  const parameters = generationParameters(value);
  return {
    id: value.id === null ? null : id(value.id),
    name: text(value.name, 100, 'Connection name'),
    baseUrl: baseUrl(value.baseUrl),
    apiKey,
    clearKey: value.clearKey,
    model: text(value.model, 256, 'Model ID', { optional: true }),
    ...parameters,
  };
}

function roomInput(value) {
  requireInput(value && typeof value === 'object' && !Array.isArray(value));
  requireInput(Array.isArray(value.participants) && value.participants.length === 2, 'Set up both AI participants.');
  return {
    title: text(value.title, 120, 'Room name'),
    userName: text(value.userName, 100, 'Your display name'),
    participants: value.participants.map((participant) => {
      requireInput(participant && typeof participant === 'object' && !Array.isArray(participant));
      const parameters = generationParameters(participant);
      requireInput(parameters.maxTokens === null || parameters.maxTokens <= MAX_ROOM_OUTPUT_TOKENS,
        'The room output token limit is 32,768 per turn.');
      return {
        name: text(participant.name, 100, 'Participant name'),
        connectionId: id(participant.connectionId),
        model: text(participant.model, 256, 'Model ID'),
        instructions: text(participant.instructions, 8_000, 'Role instructions', { optional: true }),
        ...parameters,
      };
    }),
  };
}

module.exports = { MAX_TEXT, MAX_CONTEXT, MAX_ROOM_OUTPUT_TOKENS, UserError, requireInput, id, text, providerInput, generationParameters, roomInput };
