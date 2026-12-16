import { redactSensitive } from './redact.js';

export const TURN_LIMIT = 5;

export function createTurnLog({ limit = TURN_LIMIT, now = () => new Date() } = {}) {
  const turns = [];

  function normalizeTurn(entry = {}) {
    const timestamp = entry.at ? new Date(entry.at) : now();
    if (Number.isNaN(timestamp.getTime())) return null;
    const turn = {
      at: timestamp.toISOString(),
      channel: entry.channel === 'sms' || entry.channel === 'whatsapp' ? entry.channel : 'web',
      sender: redactSensitive(String(entry.sender ?? '')),
      input: redactSensitive(String(entry.input ?? '')),
      reply: redactSensitive(String(entry.reply ?? '')),
      intent: String(entry.intent ?? 'unknown'),
    };
    if (entry.ticketId) turn.ticketId = String(entry.ticketId);
    return turn;
  }

  return {
    add(entry = {}) {
      const turn = normalizeTurn(entry);
      if (!turn) return null;
      turns.push(turn);
      while (turns.length > limit) turns.shift();
      return { ...turn };
    },

    restore(entries = []) {
      const restored = [];
      for (const entry of entries) {
        const turn = normalizeTurn(entry);
        if (turn) restored.push(turn);
      }
      turns.splice(0, turns.length, ...restored.slice(-limit));
      return turns.length;
    },

    recent() {
      return turns.map((turn) => ({ ...turn }));
    },
  };
}
