/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require('node:assert/strict');
const { after, test } = require('node:test');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const ts = require('typescript');

if (!require.extensions['.ts']) {
  require.extensions['.ts'] = (mod, file) => mod._compile(
    ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText,
    file,
  );
}

const { EncryptedTelegramSecretStore, TelegramSecretStoreError } = require('./session-store.ts');
const { createMtprotoSourceStore, MtprotoLeaseLost } = require('./source-store.ts');
const { runMtprotoWorker, sanitizeMtprotoError, MtprotoWorkerError } = require('./worker.ts');

const repoRoot = path.resolve(__dirname, '../../../..');
const tempRoots = [];

function createTempSqliteDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'betstats-mtproto-worker-'));
  tempRoots.push(dir);
  const dbPath = path.join(dir, 'worker-test.sqlite');
  const url = `file:${dbPath.replace(/\\/g, '/')}`;
  const prismaCli = require.resolve('prisma/build/index.js', { paths: [repoRoot] });
  execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
    cwd: repoRoot,
    env: { ...process.env, DATABASE_URL: url },
    stdio: 'pipe',
  });
  const { PrismaClient } = require('@prisma/client');
  const db = new PrismaClient({ datasources: { db: { url } } });
  return { dir, url, db };
}

after(async () => {
  for (const dir of tempRoots) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('EncryptedTelegramSecretStore uses AES-256-GCM, preserves file on wrong key, and never leaks secrets', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'betstats-mtproto-secrets-'));
  tempRoots.push(dir);
  const keyHex = crypto.randomBytes(32).toString('hex');
  const wrongKeyBase64 = crypto.randomBytes(32).toString('base64');
  const sessionSecret = '1BVtsOHoBu_synthetic_mtproto_session_payload_do_not_leak';
  const accessHash = '987654321098765432';

  assert.throws(
    () => new EncryptedTelegramSecretStore(dir, ''),
    { name: 'TelegramSecretStoreError', message: 'telegram_secret_master_key_missing' },
  );
  assert.throws(
    () => new EncryptedTelegramSecretStore(dir, 'short-bad-key'),
    (err) => err instanceof TelegramSecretStoreError && !err.message.includes('short-bad-key'),
  );

  const store = new EncryptedTelegramSecretStore(dir, keyHex);
  const ref1 = await store.putSession(sessionSecret);
  const ref2 = await store.putSession(sessionSecret);
  const hashRef = await store.putAccessHash(accessHash);

  assert.notEqual(ref1, ref2);
  assert.match(ref1, /^[A-Za-z0-9_-]{16,64}$/);
  assert.equal(await store.getSession(ref1), sessionSecret);
  assert.equal(await store.getSession(ref2), sessionSecret);
  assert.equal(await store.getAccessHash(hashRef), accessHash);

  const encryptedPath = path.join(dir, `${ref1}.enc`);
  const originalCipherBytes = await fsp.readFile(encryptedPath);
  assert.equal(originalCipherBytes.toString('utf8').includes(sessionSecret), false);

  // Wrong key must fail safely without deleting or corrupting the encrypted blob or leaking secret material.
  const wrongStore = new EncryptedTelegramSecretStore(dir, wrongKeyBase64);
  await assert.rejects(
    wrongStore.getSession(ref1),
    (err) => err instanceof TelegramSecretStoreError
      && err.message === 'telegram_secret_secret_decryption_failed'
      && !err.message.includes(sessionSecret)
      && !err.message.includes(wrongKeyBase64),
  );
  assert.deepEqual(await fsp.readFile(encryptedPath), originalCipherBytes);
  assert.equal(await store.getSession(ref1), sessionSecret);

  // Path traversal or missing ref fails safely.
  await assert.rejects(store.get('../escape'), { message: 'telegram_secret_secret_not_found' });
  await assert.rejects(store.get('missing_ref_123456'), { message: 'telegram_secret_secret_not_found' });
});

test('sanitizeMtprotoError maps FLOOD_WAIT and revocations without leaking tokens or payloads', () => {
  assert.deepEqual(sanitizeMtprotoError({ errorMessage: 'FLOOD_WAIT_42' }), { code: 'flood_wait', retryAfterSeconds: 42 });
  assert.deepEqual(sanitizeMtprotoError({ code: 'FLOOD_WAIT', seconds: 15 }), { code: 'flood_wait', retryAfterSeconds: 15 });
  for (const raw of ['AUTH_KEY_UNREGISTERED', 'SESSION_REVOKED', 'USER_DEACTIVATED', 'CHANNEL_PRIVATE', 'CHAT_ADMIN_REQUIRED', 'CHANNEL_INVALID', 'PEER_ID_INVALID']) {
    assert.deepEqual(sanitizeMtprotoError(new Error(`${raw}: secret_session_data`)), { code: 'access_revoked' });
  }
  assert.deepEqual(sanitizeMtprotoError(new Error('raw network failure with 123:SECRET_TOKEN')), { code: 'mtproto_failure' });
});

test('lease fencing blocks concurrent workers and expires/releases cleanly', async () => {
  const { db } = createTempSqliteDb();
  try {
    const uid = crypto.randomUUID();
    const user = await db.user.create({ data: { name: 'Owner', email: `owner-${uid}@example.test`, slug: `owner-${uid}` } });
    const account = await db.telegramClientAccount.create({
      data: { ownerUserId: user.id, sessionRef: 'opaque-ref-12345678', status: 'authorized', authorizedAt: new Date() },
    });

    const storeA = createMtprotoSourceStore(db, account.id, 'worker-a');
    const storeB = createMtprotoSourceStore(db, account.id, 'worker-b');
    const leaseA = await storeA.acquire();

    await assert.rejects(storeB.acquire(), MtprotoLeaseLost);
    await leaseA.renew();

    // Simulate lease theft after expiry: A's subsequent renew must fail with MtprotoLeaseLost.
    await db.telegramClientState.update({
      where: { accountId: account.id },
      data: { leaseExpiresAt: new Date(Date.now() - 1000) },
    });
    const leaseB = await storeB.acquire();
    await assert.rejects(leaseA.renew(), MtprotoLeaseLost);
    await assert.rejects(leaseA.sources(), MtprotoLeaseLost);

    await leaseB.release();
    const state = await db.telegramClientState.findUniqueOrThrow({ where: { accountId: account.id } });
    assert.equal(state.leaseOwnerId, null);
    assert.equal(state.leaseToken, null);
    assert.equal(state.leaseExpiresAt, null);
  } finally {
    await db.$disconnect();
  }
});

test('runMtprotoWorker handles clean shutdown, FLOOD_WAIT sanitization, and access revocation pauses', async () => {
  const { db } = createTempSqliteDb();
  try {
    const uid = crypto.randomUUID();
    const user = await db.user.create({ data: { name: 'Owner', email: `worker-${uid}@example.test`, slug: `worker-${uid}` } });
    const account = await db.telegramClientAccount.create({
      data: { ownerUserId: user.id, telegramUserId: '7001', sessionRef: 'opaque-ref-worker-1', status: 'authorized', authorizedAt: new Date() },
    });
    const activatedAt = new Date('2026-12-23T01:00:00.000Z');
    const source = await db.dataSource.create({
      data: {
        ownerUserId: user.id,
        platform: 'telegram',
        externalChatId: '-100888111',
        chatType: 'channel',
        authorizationRef: 'auth:mtproto:1',
        authorizedAt: activatedAt,
        activatedAt,
        active: true,
      },
    });
    const auth = await db.telegramClientSourceAuth.create({
      data: {
        dataSourceId: source.id,
        clientAccountId: account.id,
        status: 'active',
        authorizedAt: activatedAt,
        activatedAt,
        activationPts: 10,
        channelPts: 10,
      },
    });

    // 1) Clean shutdown via AbortSignal finishes running CollectionRun and releases lease.
    const store1 = createMtprotoSourceStore(db, account.id, 'worker-clean');
    const lease1 = await store1.acquire();
    const controller1 = new AbortController();
    let unsubscribed = false;
    let disconnected = false;
    const cleanClient = {
      async connect() {},
      async getMe() { return { telegramUserId: '7001', username: 'client_user' }; },
      async subscribe() {
        queueMicrotask(() => controller1.abort());
        return () => { unsubscribed = true; };
      },
      async disconnect() { disconnected = true; },
    };
    await runMtprotoWorker({ db, client: cleanClient, lease: lease1, signal: controller1.signal });
    assert.equal(unsubscribed, true);
    assert.equal(disconnected, true);
    const completedRuns = await db.collectionRun.findMany({ where: { dataSourceId: source.id, clientAccountId: account.id } });
    assert.equal(completedRuns.length, 1);
    assert.equal(completedRuns[0].status, 'completed');
    const stateAfterClean = await db.telegramClientState.findUniqueOrThrow({ where: { accountId: account.id } });
    assert.equal(stateAfterClean.leaseOwnerId, null);

    // 2) FLOOD_WAIT stores sanitized error code and rejects with MtprotoWorkerError('flood_wait').
    const store2 = createMtprotoSourceStore(db, account.id, 'worker-flood');
    const lease2 = await store2.acquire();
    const floodClient = {
      async connect() { throw new Error('FLOOD_WAIT_120 secret_session_abc'); },
      async getMe() { throw new Error('unreachable'); },
      async subscribe() { return () => {}; },
      async disconnect() {},
    };
    await assert.rejects(
      runMtprotoWorker({ db, client: floodClient, lease: lease2, signal: new AbortController().signal }),
      (err) => err instanceof MtprotoWorkerError && err.code === 'flood_wait' && !err.message.includes('secret_session_abc'),
    );
    const stateAfterFlood = await db.telegramClientState.findUniqueOrThrow({ where: { accountId: account.id } });
    assert.equal(stateAfterFlood.lastErrorCode, 'flood_wait');
    assert.equal(stateAfterFlood.leaseOwnerId, null);

    // 3) Access revocation (CHANNEL_PRIVATE) pauses the active source and records sanitized CollectionRun.
    const store3 = createMtprotoSourceStore(db, account.id, 'worker-revoke');
    const lease3 = await store3.acquire();
    const revokeClient = {
      async connect() {},
      async getMe() { throw new Error('SESSION_REVOKED sensitive_token_xyz'); },
      async subscribe() { return () => {}; },
      async disconnect() {},
    };
    await assert.rejects(
      runMtprotoWorker({ db, client: revokeClient, lease: lease3, signal: new AbortController().signal }),
      (err) => err instanceof MtprotoWorkerError && err.code === 'access_revoked' && !err.message.includes('sensitive_token_xyz'),
    );
    const pausedAuth = await db.telegramClientSourceAuth.findUniqueOrThrow({ where: { id: auth.id } });
    const pausedSource = await db.dataSource.findUniqueOrThrow({ where: { id: source.id } });
    assert.equal(pausedAuth.status, 'authorized');
    assert.equal(pausedSource.active, false);
    const pausedRun = await db.collectionRun.findFirstOrThrow({
      where: { dataSourceId: source.id, clientAccountId: account.id, status: 'paused' },
    });
    assert.equal(pausedRun.errorCode, 'access_revoked');
  } finally {
    await db.$disconnect();
  }
});
