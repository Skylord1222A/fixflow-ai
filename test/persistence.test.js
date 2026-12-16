import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { createBrain } from '../src/brain.js';
import { createPersistence } from '../src/persistence.js';
import { createSupabaseStore } from '../src/store.js';
import { createTurnLog } from '../src/turns.js';
import { startTestServer } from './helpers.js';

// Offline-only fake credential for the local fake Supabase REST server.
const TEST_SUPABASE_KEY = 'sb_secret_offline_persistence_test_key';
const silentLogger = { error() {}, log() {} };

function createFakeSupabase() {
  const workspaces = new Map();
  const turns = [];
  const requests = [];
  let nextTurnId = 1;
  let offline = false;
  let failNextWrites = 0;

  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const rawBody = Buffer.concat(chunks).toString('utf8');
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: rawBody });

      if (offline) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end('{"message":"simulated offline"}');
        return;
      }
      if (
        req.headers.apikey !== TEST_SUPABASE_KEY
        || (req.headers.authorization !== undefined
          && req.headers.authorization !== `Bearer ${TEST_SUPABASE_KEY}`)
      ) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end('{"message":"unauthorized"}');
        return;
      }

      const url = new URL(req.url, 'http://fake-supabase.local');
      const table = url.pathname.replace(/^\/rest\/v1\//, '');

      if (table === 'fixflow_workspaces' && req.method === 'GET') {
        const rows = [...workspaces.values()].map((row) => ({
          sender_key: row.sender_key,
          data: row.data,
        }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(rows));
        return;
      }

      if (table === 'fixflow_workspaces' && req.method === 'POST') {
        if (failNextWrites > 0) {
          failNextWrites -= 1;
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end('{"message":"simulated write failure"}');
          return;
        }
        const payload = JSON.parse(rawBody);
        workspaces.set(payload.sender_key, {
          sender_key: payload.sender_key,
          data: payload.data,
          updated_at: payload.updated_at,
        });
        res.writeHead(201);
        res.end();
        return;
      }

      if (table === 'fixflow_turns' && req.method === 'GET') {
        const limit = Number(url.searchParams.get('limit') || '5');
        const rows = turns
          .slice()
          .sort((a, b) => b.id - a.id)
          .slice(0, limit)
          .map((row) => ({
            at: row.at,
            channel: row.channel,
            sender: row.sender,
            input: row.input,
            reply: row.reply,
            intent: row.intent,
            ticket_id: row.ticket_id,
          }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(rows));
        return;
      }

      if (table === 'fixflow_turns' && req.method === 'POST') {
        if (failNextWrites > 0) {
          failNextWrites -= 1;
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end('{"message":"simulated write failure"}');
          return;
        }
        const payload = JSON.parse(rawBody);
        turns.push({ id: nextTurnId, ...payload });
        nextTurnId += 1;
        res.writeHead(201);
        res.end();
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{}');
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        key: TEST_SUPABASE_KEY,
        workspaces,
        turns,
        requests,
        setOffline(value) {
          offline = Boolean(value);
        },
        failNextWrites(count) {
          failNextWrites = count;
        },
        close: () => new Promise((done, fail) => {
          server.close((error) => (error ? fail(error) : done()));
        }),
      });
    });
  });
}

async function postBrain(baseUrl, payload) {
  const response = await fetch(`${baseUrl}/api/brain`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { response, status: response.status, json, text };
}

async function bootInstance(fake, { nowIso }) {
  const now = () => new Date(nowIso);
  const store = createSupabaseStore({ url: fake.baseUrl, key: fake.key });
  const brain = createBrain({ now });
  const turns = createTurnLog({ now });
  const persistence = createPersistence({ store, brain, turns, logger: silentLogger });
  const status = await persistence.init();
  const server = await startTestServer({
    brain,
    turns,
    persistence,
    now,
    logger: silentLogger,
  });
  return { store, brain, turns, persistence, status, server };
}

test('jobs, currency, history, workspaces, and turns survive an app restart through Supabase', async (t) => {
  const fake = await createFakeSupabase();
  const instances = [];
  t.after(async () => {
    for (const instance of instances) {
      try {
        await instance.server.close();
      } catch {
        /* already closed */
      }
    }
    await fake.close();
  });

  const first = await bootInstance(fake, { nowIso: '2026-12-16T10:00:00.000Z' });
  instances.push(first);
  assert.deepEqual(first.status, { backend: 'supabase', durable: true, status: 'connected' });

  const healthA = await (await fetch(first.server.url('/api/health'))).json();
  assert.deepEqual(healthA.persistence, { backend: 'supabase', durable: true, status: 'connected' });
  assert.deepEqual(Object.keys(healthA.integrations).sort(), [
    'linqApiTokenConfigured',
    'linqBotNumberFilterConfigured',
    'linqSmsNumberConfigured',
    'linqWebhookSecretConfigured',
  ]);
  assert.ok(!JSON.stringify(healthA).includes(fake.key));

  const job = await postBrain(first.server.baseUrl, {
    sender: 'shop-us',
    message: 'Mrs Ada brought Camry, brake pads noisy, urgent',
    currency: 'USD',
  });
  assert.equal(job.status, 200);
  assert.equal(job.json.intent, 'job_created');
  assert.equal(job.json.ticketId, 'FF-001');
  assert.equal(job.json.currency, 'USD');

  const quote = await postBrain(first.server.baseUrl, {
    sender: 'shop-us',
    message: 'quote 45000 for Mrs Ada',
    currency: 'USD',
  });
  assert.equal(quote.json.intent, 'quote_recorded');
  assert.ok(quote.json.reply.includes('Quote recorded for FF-001: $45,000.00.'));

  const done = await postBrain(first.server.baseUrl, {
    sender: 'shop-us',
    message: 'Mrs Ada job done',
    currency: 'USD',
  });
  assert.equal(done.json.intent, 'job_done');

  const jobTwo = await postBrain(first.server.baseUrl, {
    sender: 'shop-us',
    message: 'JOB: Bob Smith, call +14155550101 about breaker, low',
    currency: 'USD',
  });
  assert.equal(jobTwo.json.intent, 'job_created');
  assert.equal(jobTwo.json.ticketId, 'FF-002');

  const status = await postBrain(first.server.baseUrl, {
    sender: 'shop-us',
    message: 'STATUS FF-001',
    currency: 'USD',
  });
  assert.equal(status.json.intent, 'status');
  assert.ok(status.json.reply.includes('Quote: $45,000.00'));

  const turnsA = first.turns.recent();
  assert.equal(turnsA.length, 5);
  assert.deepEqual(
    turnsA.map((turn) => turn.intent),
    ['job_created', 'quote_recorded', 'job_done', 'job_created', 'status'],
  );
  assert.ok(turnsA.every((turn) => turn.sender === 'web:shop-us' && turn.channel === 'web'));
  assert.ok(turnsA[3].input.includes('[redacted-phone]'));
  assert.ok(turnsA[3].reply.includes('[redacted-phone]'));
  assert.ok(!JSON.stringify(turnsA).includes('+14155550101'));

  const stored = fake.workspaces.get('web:shop-us');
  assert.ok(stored, 'workspace should be persisted');
  assert.equal(stored.data.nextTicket, 3);
  assert.equal(stored.data.currency, 'USD');
  assert.equal(stored.data.jobs.length, 2);
  const storedJob = stored.data.jobs.find((entry) => entry.id === 'FF-001');
  assert.equal(storedJob.status, 'DONE');
  assert.equal(storedJob.customer, 'Mrs Ada');
  assert.equal(storedJob.quote.amountCents, 4_500_000);
  assert.equal(storedJob.history.length, 3);
  const storedJobTwo = stored.data.jobs.find((entry) => entry.id === 'FF-002');
  assert.equal(storedJobTwo.status, 'NEW');
  assert.equal(fake.turns.length, 5);
  assert.ok(!JSON.stringify(fake.turns).includes('+14155550101'), 'persisted turns must stay redacted');
  assert.ok(JSON.stringify(fake.turns).includes('[redacted-phone]'));

  // Shut the first process down completely, then boot a fresh brain/turn log/store.
  await first.server.close();
  instances.splice(instances.indexOf(first), 1);

  const second = await bootInstance(fake, { nowIso: '2026-12-16T11:00:00.000Z' });
  instances.push(second);
  assert.deepEqual(second.status, { backend: 'supabase', durable: true, status: 'connected' });

  const restoredWorkspace = second.brain.workspaces.get('web:shop-us');
  assert.ok(restoredWorkspace, 'workspace should be restored from Supabase');
  assert.equal(restoredWorkspace.nextTicket, 3);
  assert.equal(restoredWorkspace.currency, 'USD');
  assert.equal(restoredWorkspace.jobs.size, 2);
  const restoredJob = restoredWorkspace.jobs.get('FF-001');
  assert.equal(restoredJob.customer, 'Mrs Ada');
  assert.equal(restoredJob.issue, 'Camry, brake pads noisy');
  assert.equal(restoredJob.urgency, 'urgent');
  assert.equal(restoredJob.status, 'DONE');
  assert.equal(restoredJob.quote.amountCents, 4_500_000);
  assert.equal(restoredJob.doneAt, '2026-12-16T10:00:00.000Z');
  assert.deepEqual(restoredJob.history.map((entry) => entry.type), ['created', 'quote_set', 'done']);
  assert.equal(restoredWorkspace.jobs.get('FF-002').status, 'NEW');
  assert.deepEqual(second.turns.recent(), turnsA, 'last 5 turns should survive the restart');

  const turnsAfterRestart = await (await fetch(second.server.url('/api/turns'))).json();
  assert.equal(turnsAfterRestart.count, 5);
  assert.deepEqual(turnsAfterRestart.turns, turnsA);

  const healthB = await (await fetch(second.server.url('/api/health'))).json();
  assert.deepEqual(healthB.persistence, { backend: 'supabase', durable: true, status: 'connected' });

  const paid = await postBrain(second.server.baseUrl, {
    sender: 'shop-us',
    message: 'Mrs Ada paid',
  });
  assert.equal(paid.status, 200);
  assert.equal(paid.json.intent, 'payment_recorded');
  assert.equal(paid.json.ticketId, 'FF-001');
  assert.equal(paid.json.currency, 'USD');
  assert.ok(paid.json.reply.includes('Payment recorded: $45,000.00 (marked PAID by the shop)'));
  assert.ok(paid.json.reply.includes('History: NEW -> QUOTED -> DONE -> PAID'));

  const thirdJob = await postBrain(second.server.baseUrl, {
    sender: 'shop-us',
    message: 'Carol White brought Corolla, oil change, low',
  });
  assert.equal(thirdJob.status, 200);
  assert.equal(thirdJob.json.intent, 'job_created');
  assert.equal(thirdJob.json.ticketId, 'FF-003', 'nextTicket should continue after restart');
  assert.equal(thirdJob.json.currency, 'USD');

  const turnsAfterWork = await (await fetch(second.server.url('/api/turns'))).json();
  assert.equal(turnsAfterWork.count, 5);
  assert.deepEqual(
    turnsAfterWork.turns.map((turn) => turn.intent),
    ['job_done', 'job_created', 'status', 'payment_recorded', 'job_created'],
  );
  assert.equal(turnsAfterWork.turns[3].ticketId, 'FF-001');
  assert.equal(turnsAfterWork.turns[4].ticketId, 'FF-003');

  const updatedStored = fake.workspaces.get('web:shop-us');
  assert.equal(updatedStored.data.nextTicket, 4);
  assert.equal(updatedStored.data.jobs.find((entry) => entry.id === 'FF-001').status, 'PAID');
  assert.equal(updatedStored.data.jobs.find((entry) => entry.id === 'FF-003').status, 'NEW');
  assert.equal(fake.turns.length, 7, 'new turns append after the restored five');
  assert.ok(fake.requests.length > 0);
  for (const request of fake.requests) {
    assert.equal(request.headers.apikey, fake.key);
    assert.equal(
      request.headers.authorization,
      undefined,
      'new sb_secret keys must be sent on apikey only, never as Authorization Bearer',
    );
  }
});

test('unavailable storage falls back to memory honestly and never overwrites remote data', async (t) => {
  const fake = await createFakeSupabase();
  t.after(() => fake.close());

  fake.workspaces.set('web:existing', {
    sender_key: 'web:existing',
    data: { nextTicket: 2, currency: 'NGN', jobs: [] },
  });
  const before = JSON.stringify([...fake.workspaces.values()]);
  fake.setOffline(true);

  const instance = await bootInstance(fake, { nowIso: '2026-12-16T10:00:00.000Z' });
  try {
    assert.deepEqual(instance.status, {
      backend: 'memory',
      durable: false,
      status: 'unavailable',
      error: 'storage_http_error',
    });

    const health = await (await fetch(instance.server.url('/api/health'))).json();
    assert.deepEqual(health.persistence, {
      backend: 'memory',
      durable: false,
      status: 'unavailable',
      error: 'storage_http_error',
    });

    const job = await postBrain(instance.server.baseUrl, {
      sender: 'shop-us',
      message: 'Mrs Ada brought Camry, brake pads noisy, urgent',
      currency: 'USD',
    });
    assert.equal(job.status, 200);
    assert.equal(job.json.intent, 'job_created');
    assert.equal(job.json.ticketId, 'FF-001');
    assert.ok(instance.brain.workspaces.has('web:shop-us'));
    assert.equal(instance.turns.recent().length, 1);
    assert.equal(JSON.stringify([...fake.workspaces.values()]), before);
    assert.equal(fake.turns.length, 0);
  } finally {
    await instance.server.close();
  }

  const memoryOnly = createPersistence({
    store: null,
    brain: createBrain(),
    turns: createTurnLog(),
    logger: silentLogger,
  });
  assert.deepEqual(memoryOnly.status(), { backend: 'memory', durable: false, status: 'not_configured' });
  assert.deepEqual(await memoryOnly.init(), { backend: 'memory', durable: false, status: 'not_configured' });
});

test('a write failure after startup degrades persistence status but still answers in memory', async (t) => {
  const fake = await createFakeSupabase();
  t.after(() => fake.close());
  const instance = await bootInstance(fake, { nowIso: '2026-12-16T10:00:00.000Z' });
  try {
    assert.equal(instance.status.status, 'connected');
    fake.failNextWrites(1);

    const job = await postBrain(instance.server.baseUrl, {
      sender: 'shop-us',
      message: 'Mrs Ada brought Camry, brake pads noisy, urgent',
      currency: 'USD',
    });
    assert.equal(job.status, 200);
    assert.equal(job.json.intent, 'job_created');
    assert.equal(job.json.ticketId, 'FF-001');
    assert.ok(instance.brain.workspaces.has('web:shop-us'));

    assert.deepEqual(instance.persistence.status(), {
      backend: 'memory',
      durable: false,
      status: 'degraded',
      error: 'storage_http_error',
    });
    const health = await (await fetch(instance.server.url('/api/health'))).json();
    assert.deepEqual(health.persistence, {
      backend: 'memory',
      durable: false,
      status: 'degraded',
      error: 'storage_http_error',
    });
  } finally {
    await instance.server.close();
  }
});

test('photo metadata and pending photos survive a restart through Supabase without media URLs', async (t) => {
  const fake = await createFakeSupabase();
  t.after(() => fake.close());
  const first = await bootInstance(fake, { nowIso: '2026-12-16T10:00:00.000Z' });
  try {
    const clarify = await postBrain(first.server.baseUrl, {
      sender: 'photo-job',
      message: '',
      photos: 1,
    });
    assert.equal(clarify.status, 200);
    assert.equal(clarify.json.intent, 'photo_needs_details');

    const created = await postBrain(first.server.baseUrl, {
      sender: 'photo-job',
      message: 'Mrs Ada brought Camry, brake pads noisy, urgent',
      photos: 0,
    });
    assert.equal(created.status, 200);
    assert.equal(created.json.intent, 'job_created');
    assert.match(created.json.reply, /Photos: 1/);

    const pending = await postBrain(first.server.baseUrl, {
      sender: 'photo-pending',
      message: '',
      photos: 2,
    });
    assert.equal(pending.status, 200);
    assert.equal(pending.json.intent, 'photo_needs_details');

    const storedJobWorkspace = fake.workspaces.get('web:photo-job').data;
    assert.deepEqual(storedJobWorkspace.jobs[0].photos, [
      { id: 'web-photo-1', filename: 'mock-photo.jpg', mime_type: 'image/jpeg' },
    ]);
    assert.deepEqual(storedJobWorkspace.pendingPhotos, []);
    const storedPendingWorkspace = fake.workspaces.get('web:photo-pending').data;
    assert.equal(storedPendingWorkspace.pendingPhotos.length, 2);
    const storedBlob = JSON.stringify([...fake.workspaces.values()]);
    assert.ok(!storedBlob.includes('http://') && !storedBlob.includes('https://'));
    assert.ok(!storedBlob.includes('attachments/'));
    assert.ok(fake.turns.some((turn) => turn.input === '[photo]'));
  } finally {
    await first.server.close();
  }

  const second = await bootInstance(fake, { nowIso: '2026-12-16T10:05:00.000Z' });
  try {
    assert.equal(second.status.status, 'connected');
    assert.deepEqual(second.brain.exportWorkspace('web:photo-job').jobs[0].photos, [
      { id: 'web-photo-1', filename: 'mock-photo.jpg', mime_type: 'image/jpeg' },
    ]);
    assert.equal(second.brain.exportWorkspace('web:photo-pending').pendingPhotos.length, 2);

    const status = await postBrain(second.server.baseUrl, {
      sender: 'photo-job',
      message: 'STATUS FF-001',
    });
    assert.equal(status.status, 200);
    assert.match(status.json.reply, /^Photos: 1$/m);

    const followUp = await postBrain(second.server.baseUrl, {
      sender: 'photo-pending',
      message: 'Mrs Ada brought Camry, brake pads noisy, urgent',
      photos: 0,
    });
    assert.equal(followUp.status, 200);
    assert.equal(followUp.json.intent, 'job_created');
    assert.match(followUp.json.reply, /Photos: 2/);
    const afterFollowUp = second.brain.exportWorkspace('web:photo-pending');
    assert.equal(afterFollowUp.jobs[0].photos.length, 2);
    assert.deepEqual(afterFollowUp.pendingPhotos, []);
  } finally {
    await second.server.close();
  }
});

test('store sends non-JWT secret keys on apikey only and legacy JWT keys on both headers', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(init.headers);
    return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const secretStore = createSupabaseStore({
    url: 'https://project.supabase.co',
    key: 'sb_secret_offline_test_value',
    fetchImpl,
  });
  await secretStore.loadWorkspaces();
  assert.equal(calls[0].apikey, 'sb_secret_offline_test_value');
  assert.equal('Authorization' in calls[0], false);

  const legacyKey = 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.offline_signature';
  calls.length = 0;
  const legacyStore = createSupabaseStore({
    url: 'https://project.supabase.co',
    key: legacyKey,
    fetchImpl,
  });
  await legacyStore.loadWorkspaces();
  assert.equal(calls[0].apikey, legacyKey);
  assert.equal(calls[0].Authorization, `Bearer ${legacyKey}`);
});

test('Supabase store errors expose only a status code, never the key', async (t) => {
  const fake = await createFakeSupabase();
  t.after(() => fake.close());
  const wrongKey = 'wrong-offline-supabase-key';
  const store = createSupabaseStore({ url: fake.baseUrl, key: wrongKey });
  await assert.rejects(
    store.loadAll(),
    (error) => {
      assert.equal(error.name, 'StorageError');
      assert.equal(error.code, 'storage_http_error');
      assert.equal(error.status, 401);
      assert.ok(!String(error.message).includes(wrongKey));
      assert.ok(!String(error.message).includes(fake.key));
      return true;
    },
  );
});
