/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require('node:assert/strict');
const { after, test } = require('node:test');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const Module = require('node:module');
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

const repoRoot = path.resolve(__dirname, '../../../..');
const {
  generateMasterKey,
  normalizeChannelId,
  registerMtprotoAccount,
  authorizeAndActivateMtprotoSource,
  listMtprotoInventory,
} = require('./onboarding.ts');
const { EncryptedTelegramSecretStore } = require('./session-store.ts');
const { MtprotoSourceConflict, createMtprotoSourceStore } = require('./source-store.ts');
const { ingestTelegramMtprotoInTransaction } = require('../../data/prisma-repository.ts');

const tempDirs = [];

function createTempWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `mission6-tests-${crypto.randomBytes(6).toString('hex')}-`));
  tempDirs.push(dir);
  const dbPath = path.join(dir, 'mtproto-onboarding.sqlite');
  const url = `file:${dbPath.replace(/\\/g, '/')}`;
  const prismaCli = require.resolve('prisma/build/index.js', { paths: [repoRoot] });
  execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
    cwd: repoRoot,
    env: { ...process.env, DATABASE_URL: url },
    stdio: 'pipe',
  });
  const secretDir = path.join(dir, 'secrets');
  const { PrismaClient } = require('@prisma/client');
  const db = new PrismaClient({ datasources: { db: { url } } });
  return { dir, url, secretDir, db };
}

after(async () => {
  for (const dir of tempDirs) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('generateMasterKey produces 32-byte hex keys usable by EncryptedTelegramSecretStore', () => {
  const key1 = generateMasterKey();
  const key2 = generateMasterKey();
  assert.match(key1, /^[0-9a-f]{64}$/);
  assert.match(key2, /^[0-9a-f]{64}$/);
  assert.notEqual(key1, key2);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mission6-tests-key-'));
  tempDirs.push(dir);
  const store = new EncryptedTelegramSecretStore(dir, key1);
  assert.ok(store);
});

test('normalizeChannelId accepts numeric/-100 channel IDs and rejects @username or invalid formats', () => {
  assert.equal(normalizeChannelId('-1001234567890'), '-1001234567890');
  assert.equal(normalizeChannelId('1234567890'), '-1001234567890');
  assert.equal(normalizeChannelId(' -100998877 '), '-100998877');
  assert.equal(normalizeChannelId(555666), '-100555666');
  assert.equal(normalizeChannelId(777888n), '-100777888');

  for (const invalid of ['@canal_tips', 'https://t.me/canal', '', '   ', '0', '-100', '-1000', '-12345', 'abc123', '-100abc']) {
    assert.throws(() => normalizeChannelId(invalid), { name: 'TypeError', message: 'telegram_channel_id_invalid' });
  }
});

test('registerMtprotoAccount stores encrypted session externally and blocks cross-owner takeover', async () => {
  const { secretDir, db } = createTempWorkspace();
  try {
    const key = generateMasterKey();
    const secrets = new EncryptedTelegramSecretStore(secretDir, key);
    const uid = crypto.randomUUID();
    const [ownerA, ownerB] = await Promise.all([
      db.user.create({ data: { name: 'Owner A', email: `a-${uid}@example.test`, slug: `a-${uid}` } }),
      db.user.create({ data: { name: 'Owner B', email: `b-${uid}@example.test`, slug: `b-${uid}` } }),
    ]);

    const rawSession = '1BVtsOHoBu_synthetic_session_payload_must_stay_encrypted';
    const account = await registerMtprotoAccount({
      db,
      secrets,
      ownerUserId: ownerA.id,
      identity: { telegramUserId: '9001001', username: 'tipster_a', displayName: 'Tipster A' },
      sessionString: rawSession,
    });

    assert.equal(account.ownerUserId, ownerA.id);
    assert.equal(account.telegramUserId, '9001001');
    assert.equal(account.status, 'authorized');
    assert.equal(account.sessionStorage, 'external');
    assert.ok(account.authorizedAt instanceof Date);
    assert.notEqual(account.sessionRef, rawSession);
    assert.equal(account.sessionRef.includes(rawSession), false);
    assert.equal(await secrets.getSession(account.sessionRef), rawSession);

    const encBytes = await fsp.readFile(path.join(secretDir, `${account.sessionRef}.enc`));
    assert.equal(encBytes.toString('utf8').includes(rawSession), false);

    // Cross-owner attempt with same telegramUserId must fail.
    await assert.rejects(
      registerMtprotoAccount({
        db,
        secrets,
        ownerUserId: ownerB.id,
        identity: { telegramUserId: '9001001', username: 'hijack' },
        sessionString: 'another-session',
      }),
      { message: 'mtproto_account_owner_conflict' },
    );

    // Re-registering same owner rotates the encrypted session reference cleanly.
    const rotated = await registerMtprotoAccount({
      db,
      secrets,
      ownerUserId: ownerA.id,
      identity: { telegramUserId: '9001001', username: 'tipster_a2', displayName: 'Tipster A2' },
      sessionString: 'rotated-session-payload',
    });
    assert.equal(rotated.id, account.id);
    assert.notEqual(rotated.sessionRef, account.sessionRef);
    assert.equal(await secrets.getSession(rotated.sessionRef), 'rotated-session-payload');
  } finally {
    await db.$disconnect();
  }
});

test('authorizeAndActivateMtprotoSource enforces ownership, Bot API/client conflicts, and encrypts accessHash', async () => {
  const { secretDir, db } = createTempWorkspace();
  try {
    const key = generateMasterKey();
    const secrets = new EncryptedTelegramSecretStore(secretDir, key);
    const uid = crypto.randomUUID();
    const [ownerA, ownerB] = await Promise.all([
      db.user.create({ data: { name: 'Owner A', email: `oa-${uid}@example.test`, slug: `oa-${uid}` } }),
      db.user.create({ data: { name: 'Owner B', email: `ob-${uid}@example.test`, slug: `ob-${uid}` } }),
    ]);

    const accountA1 = await registerMtprotoAccount({
      db,
      secrets,
      ownerUserId: ownerA.id,
      identity: { telegramUserId: '8101', username: 'acct_a1' },
      sessionString: 'session-a1',
    });
    const accountA2 = await registerMtprotoAccount({
      db,
      secrets,
      ownerUserId: ownerA.id,
      identity: { telegramUserId: '8102', username: 'acct_a2' },
      sessionString: 'session-a2',
    });
    const accountB = await registerMtprotoAccount({
      db,
      secrets,
      ownerUserId: ownerB.id,
      identity: { telegramUserId: '8201', username: 'acct_b' },
      sessionString: 'session-b',
    });

    const t0 = new Date(Date.now() - 60_000);
    const rawAccessHash = '998877665544332211';

    // Different owner cannot use Owner A's client account.
    await assert.rejects(
      authorizeAndActivateMtprotoSource({
        db,
        secrets,
        ownerUserId: ownerB.id,
        clientAccountId: accountA1.id,
        externalChatId: '111222333',
        title: 'Canal A',
        authorizationRef: 'auth:forbidden',
        accessHash: rawAccessHash,
        activation: { pts: 10, qts: 1, date: t0, channelPts: 10 },
      }),
      { message: 'mtproto_account_forbidden' },
    );

    // Bot API active run on the same DataSource blocks MTProto activation with MtprotoSourceConflict.
    const botSource = await db.dataSource.create({
      data: {
        ownerUserId: ownerA.id,
        platform: 'telegram',
        externalChatId: '-100444555',
        chatType: 'channel',
        titleSnapshot: 'Bot Channel',
        authorizationRef: 'auth:bot:1',
        authorizedAt: t0,
        activatedAt: t0,
        active: true,
      },
    });
    await db.telegramPollingState.create({ data: { botUserId: 'bot-conflict-1' } });
    const botRun = await db.collectionRun.create({
      data: {
        dataSourceId: botSource.id,
        botUserId: 'bot-conflict-1',
        startedAt: t0,
        status: 'activated',
        collectorVersion: 'telegram-bot-v1',
      },
    });

    await assert.rejects(
      authorizeAndActivateMtprotoSource({
        db,
        secrets,
        ownerUserId: ownerA.id,
        clientAccountId: accountA1.id,
        externalChatId: '-100444555',
        title: 'Bot Channel',
        authorizationRef: 'auth:mtproto:1',
        activation: { pts: 5, date: t0, channelPts: 5 },
      }),
      MtprotoSourceConflict,
    );

    // Once Bot API run is paused, MTProto activation succeeds and encrypts accessHash externally.
    await db.collectionRun.update({ where: { id: botRun.id }, data: { status: 'paused', finishedAt: new Date() } });
    const activated = await authorizeAndActivateMtprotoSource({
      db,
      secrets,
      ownerUserId: ownerA.id,
      clientAccountId: accountA1.id,
      externalChatId: '444555',
      title: 'Canal A Oficial',
      authorizationRef: 'auth:mtproto:1',
      accessHash: rawAccessHash,
      activation: { pts: 50, qts: 2, date: t0, channelPts: 50 },
    });

    assert.equal(activated.source.externalChatId, '-100444555');
    assert.equal(activated.source.active, true);
    assert.equal(activated.auth.status, 'active');
    assert.equal(activated.auth.activationPts, 50);
    assert.equal(activated.auth.activationQts, 2);
    assert.equal(activated.auth.channelPts, 50);
    assert.ok(activated.auth.accessHashRef);
    assert.notEqual(activated.auth.accessHashRef, rawAccessHash);
    assert.equal(await secrets.getAccessHash(activated.auth.accessHashRef), rawAccessHash);

    // Another MTProto client account cannot activate the already active DataSource.
    await assert.rejects(
      authorizeAndActivateMtprotoSource({
        db,
        secrets,
        ownerUserId: ownerA.id,
        clientAccountId: accountA2.id,
        externalChatId: '-100444555',
        title: 'Conflict A2',
        authorizationRef: 'auth:mtproto:2',
        activation: { pts: 60, date: t0, channelPts: 60 },
      }),
      MtprotoSourceConflict,
    );

    // Another owner cannot claim Owner A's DataSource.
    await assert.rejects(
      authorizeAndActivateMtprotoSource({
        db,
        secrets,
        ownerUserId: ownerB.id,
        clientAccountId: accountB.id,
        externalChatId: '-100444555',
        title: 'Steal',
        authorizationRef: 'auth:steal',
        activation: { pts: 60, date: t0, channelPts: 60 },
      }),
      { message: 'mtproto_source_owner_conflict' },
    );

    // Verify activated source works with MTProto lease + DATA ingestion after cut.
    const lease = await createMtprotoSourceStore(db, accountA1.id, 'onboarding-verify').acquire();
    const run = await lease.startRun(activated.source.id);
    const afterCut = new Date(activated.auth.activatedAt.getTime() + 1000);
    const ingested = await db.$transaction(tx => ingestTelegramMtprotoInTransaction(tx, {
      collectionRunId: run.id,
      candidateRecords: [],
      message: {
        sourceId: activated.source.id,
        externalMessageId: '1001',
        sourceDate: afterCut.toISOString(),
        receivedAt: new Date(afterCut.getTime() + 500).toISOString(),
        text: 'GREEN entrada confirmada',
        media: [],
      },
    }, {
      clientAccountId: accountA1.id,
      leaseOwnerId: lease.leaseOwnerId,
      leaseToken: lease.leaseToken,
      sourceId: activated.source.id,
      chatId: activated.source.externalChatId,
      channelPts: 51,
    }));
    assert.equal(ingested.status, 'created');
    await lease.finishRun(run.id, 'completed');
    await lease.release();

    const inventory = await listMtprotoInventory(db, ownerA.id);
    const serialized = JSON.stringify(inventory);
    assert.equal(serialized.includes(activated.auth.accessHashRef), false);
    assert.equal(serialized.includes(accountA1.sessionRef), false);
    assert.equal(serialized.includes(rawAccessHash), false);
    assert.equal(serialized.includes('session-a1'), false);
  } finally {
    await db.$disconnect();
  }
});

test('GET /api/internal/telegram/collected enforces auth, owner isolation, 50-message cap, classification, and secret sanitization', async () => {
  const { url, secretDir, db } = createTempWorkspace();
  const prevDbUrl = process.env.DATABASE_URL;
  const prevSecret = process.env.SESSION_SECRET;
  const resolveFilename = Module._resolveFilename;
  const srcRoot = path.resolve(repoRoot, 'src');

  try {
    process.env.DATABASE_URL = url;
    process.env.SESSION_SECRET = crypto.randomBytes(32).toString('hex');
    Module._resolveFilename = function (name, ...args) {
      if (name.startsWith('@/')) name = path.join(srcRoot, name.slice(2));
      return resolveFilename.call(this, name, ...args);
    };

    const { createAuthService } = require('../../auth/service.ts');
    const security = require('../../auth/security.ts');
    const { NextRequest } = require('next/server');
    const collectedRoute = require('../../../app/api/internal/telegram/collected/route.ts');

    const authService = createAuthService(db);
    const suffix = crypto.randomBytes(6).toString('hex');
    const userA = await authService.register({ name: 'User A', email: `usera-${suffix}@example.test`, password: 'synthetic-password-123' });
    const userB = await authService.register({ name: 'User B', email: `userb-${suffix}@example.test`, password: 'synthetic-password-456' });

    const secrets = new EncryptedTelegramSecretStore(secretDir, generateMasterKey());
    const secretSessionA = 'session-secret-a-never-leak';
    const secretHashA = '9876543210123456';
    const acctA = await registerMtprotoAccount({
      db,
      secrets,
      ownerUserId: userA.id,
      identity: { telegramUserId: '3001', username: 'user_a_tg', displayName: 'User A TG' },
      sessionString: secretSessionA,
    });
    const acctB = await registerMtprotoAccount({
      db,
      secrets,
      ownerUserId: userB.id,
      identity: { telegramUserId: '3002', username: 'user_b_tg', displayName: 'User B TG' },
      sessionString: 'session-secret-b-never-leak',
    });

    const t0 = new Date(Date.now() - 3_600_000);
    const activatedA = await authorizeAndActivateMtprotoSource({
      db,
      secrets,
      ownerUserId: userA.id,
      clientAccountId: acctA.id,
      externalChatId: '-100700100',
      title: 'Canal Vip A',
      authorizationRef: 'auth:a',
      accessHash: secretHashA,
      activation: { pts: 1, date: t0, channelPts: 1 },
    });
    const activatedB = await authorizeAndActivateMtprotoSource({
      db,
      secrets,
      ownerUserId: userB.id,
      clientAccountId: acctB.id,
      externalChatId: '-100700200',
      title: 'Canal Vip B',
      authorizationRef: 'auth:b',
      accessHash: '11223344556677',
      activation: { pts: 1, date: t0, channelPts: 1 },
    });

    const leaseA = await createMtprotoSourceStore(db, acctA.id, 'api-test-a').acquire();
    const runA = await leaseA.startRun(activatedA.source.id);

    // Insert 55 messages for user A (message 55 has 2 revisions: original + edited).
    let pts = 2;
    for (let i = 1; i <= 55; i++) {
      const msgDate = new Date(activatedA.auth.activatedAt.getTime() + i * 1000);
      const text = i === 55 ? 'Entrada inicial' : i % 2 === 0 ? `GREEN jogo ${i}` : `RED jogo ${i}`;
      const res = await db.$transaction(tx => ingestTelegramMtprotoInTransaction(tx, {
        collectionRunId: runA.id,
        candidateRecords: [],
        message: {
          sourceId: activatedA.source.id,
          externalMessageId: String(i),
          sourceDate: msgDate.toISOString(),
          receivedAt: new Date(msgDate.getTime() + 200).toISOString(),
          text,
          media: [],
        },
      }, {
        clientAccountId: acctA.id,
        leaseOwnerId: leaseA.leaseOwnerId,
        leaseToken: leaseA.leaseToken,
        sourceId: activatedA.source.id,
        chatId: activatedA.source.externalChatId,
        channelPts: pts++,
      }));
      assert.equal(res.status, 'created');
    }

    // Revision 2 on message 55 (edited to GREEN).
    const msg55Date = new Date(activatedA.auth.activatedAt.getTime() + 55 * 1000);
    const rev2 = await db.$transaction(tx => ingestTelegramMtprotoInTransaction(tx, {
      collectionRunId: runA.id,
      candidateRecords: [],
      message: {
        sourceId: activatedA.source.id,
        externalMessageId: '55',
        sourceDate: msg55Date.toISOString(),
        editDate: new Date(msg55Date.getTime() + 500).toISOString(),
        receivedAt: new Date(msg55Date.getTime() + 600).toISOString(),
        text: 'GREEN corrigido na edicao',
        media: [],
      },
    }, {
      clientAccountId: acctA.id,
      leaseOwnerId: leaseA.leaseOwnerId,
      leaseToken: leaseA.leaseToken,
      sourceId: activatedA.source.id,
      chatId: activatedA.source.externalChatId,
      channelPts: pts++,
    }));
    assert.equal(rev2.status, 'revised');
    await leaseA.finishRun(runA.id, 'completed');

    // Insert 1 message for user B (must never appear in user A's response).
    const leaseB = await createMtprotoSourceStore(db, acctB.id, 'api-test-b').acquire();
    const runB = await leaseB.startRun(activatedB.source.id);
    const msgBDate = new Date(activatedB.auth.activatedAt.getTime() + 2000);
    await db.$transaction(tx => ingestTelegramMtprotoInTransaction(tx, {
      collectionRunId: runB.id,
      candidateRecords: [],
      message: {
        sourceId: activatedB.source.id,
        externalMessageId: '999',
        sourceDate: msgBDate.toISOString(),
        receivedAt: new Date(msgBDate.getTime() + 200).toISOString(),
        text: 'SEGREDO DO USER B',
        media: [],
      },
    }, {
      clientAccountId: acctB.id,
      leaseOwnerId: leaseB.leaseOwnerId,
      leaseToken: leaseB.leaseToken,
      sourceId: activatedB.source.id,
      chatId: activatedB.source.externalChatId,
      channelPts: 2,
    }));
    await leaseB.finishRun(runB.id, 'completed');

    // 1) Unauthenticated request is rejected with 401.
    const unauthRes = await collectedRoute.GET(new NextRequest('http://127.0.0.1/api/internal/telegram/collected'));
    assert.equal(unauthRes.status, 401);

    // 2) Authenticated request for User A returns exact sanitized contract capped at 50 messages.
    const tokenA = security.issueSession(userA.id, userA.passwordHash);
    const cookieA = `${security.cookieName()}=${tokenA}`;
    const authRes = await collectedRoute.GET(new NextRequest('http://127.0.0.1/api/internal/telegram/collected', {
      headers: { cookie: cookieA },
    }));
    assert.equal(authRes.status, 200);
    const bodyText = await authRes.text();
    const payload = JSON.parse(bodyText);

    assert.equal(payload.accounts.length, 1);
    assert.deepEqual(Object.keys(payload.accounts[0]).sort(), [
      'activeSources',
      'authorizedAt',
      'displayName',
      'id',
      'status',
      'telegramUserId',
      'username',
    ]);
    assert.equal(payload.accounts[0].id, acctA.id);
    assert.equal(payload.accounts[0].activeSources, 1);

    assert.equal(payload.sources.length, 1);
    assert.deepEqual(Object.keys(payload.sources[0]).sort(), [
      'activatedAt',
      'active',
      'authStatus',
      'channelPts',
      'clientAccountId',
      'externalChatId',
      'id',
      'title',
    ]);
    assert.equal(payload.sources[0].id, activatedA.source.id);
    assert.equal(payload.sources[0].channelPts, pts - 1);

    assert.equal(payload.messages.length, 50);
    const latest = payload.messages[0];
    assert.equal(latest.externalMessageId, '55');
    assert.equal(latest.text, 'GREEN corrigido na edicao');
    assert.equal(latest.revisionCount, 2);
    assert.equal(latest.sourceTitle, 'Canal Vip A');
    assert.equal(latest.classification.category, 'GREEN');
    assert.equal(latest.classification.review, false);

    // Verify oldest 5 messages (1..5) were cut by the 50-message limit and User B is absent.
    assert.equal(payload.messages.some(m => m.externalMessageId === '1'), false);
    assert.equal(bodyText.includes('SEGREDO DO USER B'), false);
    assert.equal(bodyText.includes(acctB.id), false);
    assert.equal(bodyText.includes(acctA.sessionRef), false);
    assert.equal(bodyText.includes(activatedA.auth.accessHashRef), false);
    assert.equal(bodyText.includes(leaseA.leaseToken), false);
    assert.equal(bodyText.includes(secretSessionA), false);
    assert.equal(bodyText.includes(secretHashA), false);
    assert.equal(bodyText.includes(userA.passwordHash), false);

    await leaseA.release();
    await leaseB.release();
  } finally {
    Module._resolveFilename = resolveFilename;
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbUrl;
    if (prevSecret === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = prevSecret;
    await db.$disconnect();
  }
});
