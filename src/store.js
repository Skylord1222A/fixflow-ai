const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_WORKSPACES_TABLE = 'fixflow_workspaces';
const DEFAULT_TURNS_TABLE = 'fixflow_turns';
const TABLE_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LEGACY_JWT_PATTERN = /^eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

export class StorageError extends Error {
  constructor(code, status = null) {
    super(code);
    this.name = 'StorageError';
    this.code = code;
    this.status = status;
  }
}

function clean(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeTableName(value, fallback) {
  return typeof value === 'string' && TABLE_NAME_PATTERN.test(value) ? value : fallback;
}

export function createSupabaseStore({
  url,
  key,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  workspacesTable = DEFAULT_WORKSPACES_TABLE,
  turnsTable = DEFAULT_TURNS_TABLE,
} = {}) {
  const baseUrl = clean(url).replace(/\/+$/, '');
  const apiKey = clean(key);
  if (!baseUrl || !apiKey) return null;

  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;

  const wsTable = normalizeTableName(workspacesTable, DEFAULT_WORKSPACES_TABLE);
  const tTable = normalizeTableName(turnsTable, DEFAULT_TURNS_TABLE);

  async function request(table, { method = 'GET', query = '', body, prefer } = {}) {
    const endpoint = `${baseUrl}/rest/v1/${table}${query ? `?${query}` : ''}`;
    const headers = {
      apikey: apiKey,
      Accept: 'application/json',
    };
    if (LEGACY_JWT_PATTERN.test(apiKey)) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    const init = {
      method,
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    if (prefer) headers.Prefer = prefer;

    let response;
    try {
      response = await fetchImpl(endpoint, init);
    } catch (error) {
      const code = error?.name === 'TimeoutError' || error?.name === 'AbortError'
        ? 'storage_timeout'
        : 'storage_network_error';
      throw new StorageError(code);
    }

    if (!response.ok) {
      try {
        await response.text();
      } catch {
        /* ignore body read errors */
      }
      throw new StorageError('storage_http_error', response.status);
    }
    if (response.status === 204) return null;

    const text = await response.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw new StorageError('storage_invalid_response');
    }
  }

  async function loadWorkspaces() {
    const rows = await request(wsTable, { query: 'select=sender_key,data' });
    if (!Array.isArray(rows)) throw new StorageError('storage_invalid_response');
    return rows
      .filter((row) => row && typeof row.sender_key === 'string' && row.sender_key.trim())
      .map((row) => ({ senderKey: row.sender_key, data: row.data }));
  }

  async function loadTurns(limit = 5) {
    const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : 5;
    const rows = await request(tTable, {
      query: `select=at,channel,sender,input,reply,intent,ticket_id&order=id.desc&limit=${safeLimit}`,
    });
    if (!Array.isArray(rows)) throw new StorageError('storage_invalid_response');
    return rows
      .slice()
      .reverse()
      .map((row) => {
        const turn = {
          at: row.at,
          channel: row.channel,
          sender: row.sender,
          input: row.input,
          reply: row.reply,
          intent: row.intent,
        };
        if (row.ticket_id) turn.ticketId = row.ticket_id;
        return turn;
      });
  }

  async function loadAll({ turnLimit = 5 } = {}) {
    const [workspaces, turns] = await Promise.all([
      loadWorkspaces(),
      loadTurns(turnLimit),
    ]);
    return { workspaces, turns };
  }

  async function saveWorkspace(senderKey, state) {
    await request(wsTable, {
      method: 'POST',
      query: 'on_conflict=sender_key',
      body: {
        sender_key: senderKey,
        data: state,
        updated_at: new Date().toISOString(),
      },
      prefer: 'resolution=merge-duplicates,return=minimal',
    });
  }

  async function appendTurn(turn) {
    await request(tTable, {
      method: 'POST',
      body: {
        at: turn.at,
        channel: turn.channel,
        sender: turn.sender,
        input: turn.input,
        reply: turn.reply,
        intent: turn.intent,
        ticket_id: turn.ticketId ?? null,
      },
      prefer: 'return=minimal',
    });
  }

  return {
    configured: true,
    backend: 'supabase',
    loadAll,
    loadWorkspaces,
    loadTurns,
    saveWorkspace,
    appendTurn,
  };
}
