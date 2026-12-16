import { redactSensitive } from './redact.js';

export const TURN_LIMIT = 5;

export function createTurnLog({ limit = TURN_LIMIT, now = () => new Date() } = {}) {
  const turns = [];

  return {
    add(entry = {}) {
      const timestamp = entry.at ? new Date(entry.at) : now();
      const turn = {
        at: timestamp.toISOString(),
        channel: entry.channel === 'sms' || entry.channel === 'whatsapp' ? entry.channel : 'web',
        sender: redactSensitive(String(entry.sender ?? '')),
        input: redactSensitive(String(entry.input ?? '')),
        reply: redactSensitive(String(entry.reply ?? '')),
        intent: String(entry.intent ?? 'unknown'),
      };
      if (entry.ticketId) turn.ticketId = String(entry.ticketId);

      turns.push(turn);
      while (turns.length > limit) turns.shift();
    },

    recent() {
      return turns.map((turn) => ({ ...turn }));
    },
  };
}
