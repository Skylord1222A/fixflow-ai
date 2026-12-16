import { redactSensitive } from './redact.js';

const TURN_LIMIT = 5;

function safeError(error) {
  const code = error?.code || error?.name || 'storage_error';
  return redactSensitive(String(code));
}

export function createPersistence({
  store = null,
  brain,
  turns,
  logger = console,
  turnLimit = TURN_LIMIT,
} = {}) {
  let state = store ? 'uninitialized' : 'not_configured';
  let active = false;
  let lastError = null;
  let initPromise = null;

  function status() {
    const connected = state === 'connected';
    const snapshot = {
      backend: connected ? 'supabase' : 'memory',
      durable: connected,
      status: state === 'uninitialized' ? 'unavailable' : state,
    };
    if (!connected && lastError) snapshot.error = lastError;
    return snapshot;
  }

  async function init() {
    if (!store) {
      state = 'not_configured';
      active = false;
      return status();
    }
    if (initPromise) return initPromise;

    initPromise = (async () => {
      try {
        const snapshot = await store.loadAll({ turnLimit });
        if (brain && typeof brain.restoreWorkspaces === 'function') {
          brain.restoreWorkspaces(snapshot.workspaces || []);
        }
        if (turns && typeof turns.restore === 'function') {
          turns.restore(snapshot.turns || []);
        }
        state = 'connected';
        active = true;
      } catch (error) {
        state = 'unavailable';
        active = false;
        lastError = safeError(error);
        logger.error(`[fixflow] persistence unavailable; running in memory only: ${lastError}`);
      }
      return status();
    })();
    return initPromise;
  }

  function markWriteFailure(error) {
    if (state === 'connected') state = 'degraded';
    lastError = safeError(error);
    logger.error(`[fixflow] persistence write failed; state is in memory: ${lastError}`);
  }

  async function saveWorkspace(senderKey, workspaceState) {
    if (!store || !active) return false;
    try {
      await store.saveWorkspace(senderKey, workspaceState);
      return true;
    } catch (error) {
      markWriteFailure(error);
      return false;
    }
  }

  async function appendTurn(turn) {
    if (!store || !active || !turn) return false;
    try {
      await store.appendTurn(turn);
      return true;
    } catch (error) {
      markWriteFailure(error);
      return false;
    }
  }

  return {
    init,
    status,
    saveWorkspace,
    appendTurn,
  };
}
