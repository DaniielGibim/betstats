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

const { createMtprotoSourceStore, MtprotoSourceConflict } = require('./source-store.ts');
const { runMtprotoWorker } = require('./worker.ts');
const { ingestTelegramMtprotoInTransaction } = require('../../data/prisma-repository.ts');

const repoRoot = path.resolve(__dirname, '../../../..');
const tempDirs = [];

function createTempSqliteDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'betstats-mtproto-sqlite-'));
  tempDirs.push(dir);
  const dbPath = path.join(dir, 'mtproto-ingestion.sqlite');
  const url = `file:${dbPath.replace(/\\/g, '/')}`;
  const prismaCli = require.resolve('prisma/build/index.js', { paths: [repoRoot] });
  execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
    cwd: repoRoot,
    env: { ...process.env, DATABASE_URL: url },
    stdio: 'pipe',
  });
  const { PrismaClient } = require('@prisma/client');
  return new PrismaClient({ datasources: { db: { url } } });
}

after(async () => {
  for (const dir of tempDirs) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('account-source isolation and mutual exclusion with Bot API (TelegramPollingState)', async () => {
  const db = createTempSqliteDb();
  try {
    const uid = crypto.randomUUID();
    const [ownerA, ownerB] = await Promise.all([
      db.user.create({ data: { name: 'A', email: `a-${uid}@example.test`, slug: `a-${uid}` } }),
      db.user.create({ data: { name: 'B', email: `b-${uid}@example.test`, slug: `b-${uid}` } }),
    ]);
    const [acctA, acctB] = await Promise.all([
      db.telegramClientAccount.create({ data: { ownerUserId: ownerA.id, telegramUserId: '1001', sessionRef: 'ref-a-1234567890', status: 'authorized', authorizedAt: new Date() } }),
      db.telegramClientAccount.create({ data: { ownerUserId: ownerB.id, telegramUserId: '1002', sessionRef: 'ref-b-1234567890', status: 'authorized', authorizedAt: new Date() } }),
    ]);
    const t0 = new Date('2026-12-23T01:00:00.000Z');
    const source1 = await db.dataSource.create({
      data: { ownerUserId: ownerA.id, platform: 'telegram', externalChatId: '-100111222', chatType: 'channel', authorizationRef: 'auth:s1', authorizedAt: t0, activatedAt: t0, active: true },
    });
    const source2 = await db.dataSource.create({
      data: { ownerUserId: ownerB.id, platform: 'telegram', externalChatId: '-100333444', chatType: 'channel', authorizationRef: 'auth:s2', authorizedAt: t0, activatedAt: t0, active: true },
    });
    const authA1 = await db.telegramClientSourceAuth.create({
      data: { dataSourceId: source1.id, clientAccountId: acctA.id, status: 'pending' },
    });
    await db.telegramClientSourceAuth.create({
      data: { dataSourceId: source2.id, clientAccountId: acctB.id, status: 'active', authorizedAt: t0, activatedAt: t0, activationPts: 10, channelPts: 10 },
    });

    // Bot API polling state claims source1 with an activated CollectionRun -> MTProto activate must fail with MtprotoSourceConflict.
    await db.telegramPollingState.create({ data: { botUserId: 'bot-900' } });
    const botRun = await db.collectionRun.create({
      data: { dataSourceId: source1.id, botUserId: 'bot-900', startedAt: t0, status: 'running', collectorVersion: 'telegram-bot-v1' },
    });

    // SQLite CHECK constraint forbids a CollectionRun with both botUserId and clientAccountId.
    await assert.rejects(
      db.collectionRun.create({
        data: { dataSourceId: source1.id, botUserId: 'bot-900', clientAccountId: acctA.id, startedAt: t0, status: 'running', collectorVersion: 'invalid' },
      }),
      /CollectionRun_bot_or_client_check|CHECK constraint failed/,
    );

    const leaseA = await createMtprotoSourceStore(db, acctA.id, 'owner-a-lease').acquire();
    await assert.rejects(
      leaseA.activate(authA1.id, { pts: 20, date: t0, channelPts: 20 }),
      MtprotoSourceConflict,
    );

    // Account A cannot ingest into Account B's source2 even with a valid lease on Account A.
    const runA = await leaseA.startRun(source1.id);
    assert.equal(runA.clientAccountId, acctA.id);
    assert.equal(runA.botUserId, null);
    const crossAccount = await db.$transaction(tx => ingestTelegramMtprotoInTransaction(tx, {
      collectionRunId: runA.id,
      candidateRecords: [],
      message: { sourceId: source2.id, externalMessageId: '1', sourceDate: '2026-12-23T01:05:00.000Z', receivedAt: '2026-12-23T01:05:01.000Z', text: 'green', media: [] },
    }, {
      clientAccountId: acctA.id,
      leaseOwnerId: leaseA.leaseOwnerId,
      leaseToken: leaseA.leaseToken,
      sourceId: source2.id,
      chatId: source2.externalChatId,
      channelPts: 11,
    }));
    assert.deepEqual(crossAccount, { status: 'ineligible' });

    // Even if authA1 is active, ingestTelegramMtprotoInTransaction refuses while Bot API activated run exists.
    await db.telegramClientSourceAuth.update({
      where: { id: authA1.id },
      data: { status: 'active', authorizedAt: t0, activatedAt: t0, activationPts: 20, channelPts: 20 },
    });
    const blockedByBot = await db.$transaction(tx => ingestTelegramMtprotoInTransaction(tx, {
      collectionRunId: runA.id,
      candidateRecords: [],
      message: { sourceId: source1.id, externalMessageId: '2', sourceDate: '2026-12-23T01:05:00.000Z', receivedAt: '2026-12-23T01:05:01.000Z', text: 'green', media: [] },
    }, {
      clientAccountId: acctA.id,
      leaseOwnerId: leaseA.leaseOwnerId,
      leaseToken: leaseA.leaseToken,
      sourceId: source1.id,
      chatId: source1.externalChatId,
      channelPts: 21,
    }));
    assert.deepEqual(blockedByBot, { status: 'ineligible' });
    assert.equal(await db.sourceMessage.count({ where: { dataSourceId: source1.id } }), 0);
    assert.equal((await db.telegramClientSourceAuth.findUniqueOrThrow({ where: { id: authA1.id } })).channelPts, 20);

    // Once Bot API run is paused, MTProto activation and atomic ingestion succeed.
    await db.collectionRun.update({ where: { id: botRun.id }, data: { status: 'paused', finishedAt: new Date() } });
    await leaseA.activate(authA1.id, { pts: 20, date: t0, channelPts: 20 });
    await leaseA.release();
  } finally {
    await db.$disconnect();
  }
});

test('atomic DATA ingestion + channelPts checkpoint, idempotent replay, edit revisions, quarantine, and rollback without cursor gap', async () => {
  const db = createTempSqliteDb();
  try {
    const uid = crypto.randomUUID();
    const owner = await db.user.create({ data: { name: 'Owner', email: `ingest-${uid}@example.test`, slug: `ingest-${uid}` } });
    const account = await db.telegramClientAccount.create({
      data: { ownerUserId: owner.id, telegramUserId: '5001', sessionRef: 'ref-ingest-123456', status: 'authorized', authorizedAt: new Date() },
    });
    const t0 = new Date(Date.now() - 7_200_000);
    const activatedAt = new Date(Date.now() - 3_600_000);
    const source = await db.dataSource.create({
      data: { ownerUserId: owner.id, platform: 'telegram', externalChatId: '-100555666', chatType: 'channel', authorizationRef: 'auth:ingest', authorizedAt: t0, activatedAt: t0, active: false },
    });
    const auth = await db.telegramClientSourceAuth.create({
      data: { dataSourceId: source.id, clientAccountId: account.id, status: 'authorized', authorizedAt: t0 },
    });

    const lease = await createMtprotoSourceStore(db, account.id, 'worker-ingest').acquire();
    await lease.activate(auth.id, { pts: 100, qts: 0, date: t0, channelPts: 100, accessHashRef: 'hash-ref-1234567890' });
    // Pin the activation instant in the recent past so live synthetic events are not ahead of receivedAt.
    await db.telegramClientSourceAuth.update({ where: { id: auth.id }, data: { authorizedAt: t0, activatedAt } });
    await db.dataSource.update({ where: { id: source.id }, data: { authorizedAt: t0, activatedAt } });

    // Worker drives live events: backlog discard, valid creation, idempotent duplicate replay, edit, out-of-order edit quarantine.
    let deliver;
    const controller = new AbortController();
    const fakeClient = {
      async connect() {},
      async getMe() { return { telegramUserId: '5001' }; },
      async subscribe(handler) { deliver = handler; return () => {}; },
      async disconnect() {},
    };
    const workerPromise = runMtprotoWorker({ db, client: fakeClient, lease, signal: controller.signal });
    while (!deliver) await new Promise(r => setTimeout(r, 10));

    // 1) Old backlog before activatedAt is ignored and does not advance channelPts.
    await deliver({
      channelId: '555666',
      messageId: 10,
      sourceDate: new Date(activatedAt.getTime() - 60_000),
      text: 'antiga',
      media: [],
      channelPts: 101,
    });
    assert.equal(await db.sourceMessage.count({ where: { dataSourceId: source.id } }), 0);
    assert.equal((await db.telegramClientSourceAuth.findUniqueOrThrow({ where: { id: auth.id } })).channelPts, 100);

    // 2) A burst of live events is serialized by the worker. Without the
    // queue, pts 102 can observe the old checkpoint and falsely pause on a gap.
    const msgDate = new Date(activatedAt.getTime() + 60_000);
    await Promise.all([
      deliver({
        channelId: '-100555666',
        messageId: 11,
        sourceDate: msgDate,
        text: 'green entrada 1',
        media: [{ type: 'messagemediadocument', fileUniqueId: 'opaque-doc-1' }],
        channelPts: 101,
      }),
      deliver({
        channelId: '555666',
        messageId: 11,
        sourceDate: msgDate,
        text: 'green entrada 1',
        media: [{ type: 'messagemediadocument', fileUniqueId: 'opaque-doc-1' }],
        channelPts: 102,
      }),
    ]);
    assert.equal(await db.sourceMessage.count({ where: { dataSourceId: source.id, externalMessageId: '11' } }), 1);
    assert.equal((await db.telegramClientSourceAuth.findUniqueOrThrow({ where: { id: auth.id } })).channelPts, 102);

    // 3) Edit (pts 103, newer editDate) creates revision 2 ('edited') preserving sourceDate.
    const edit2Date = new Date(activatedAt.getTime() + 180_000);
    await deliver({
      channelId: '555666',
      messageId: 11,
      sourceDate: msgDate,
      editDate: edit2Date,
      text: 'red entrada 1 editada',
      media: [{ type: 'messagemediadocument', fileUniqueId: 'opaque-doc-1' }],
      channelPts: 103,
    });
    assert.equal((await db.telegramClientSourceAuth.findUniqueOrThrow({ where: { id: auth.id } })).channelPts, 103);

    // 4) Out-of-order edit (pts 104, older editDate) creates revision 3 ('quarantined') with EDICAO_FORA_DE_ORDEM.
    await deliver({
      channelId: '555666',
      messageId: 11,
      sourceDate: msgDate,
      editDate: new Date(activatedAt.getTime() + 120_000),
      text: 'edicao atrasada',
      media: [],
      channelPts: 104,
    });
    // Quarantined revisions are retained for audit, but cannot move the
    // durable cursor. The next restart can safely replay this pts.
    assert.equal((await db.telegramClientSourceAuth.findUniqueOrThrow({ where: { id: auth.id } })).channelPts, 103);

    controller.abort();
    await workerPromise;

    const revisions = await db.sourceMessage.findMany({
      where: { dataSourceId: source.id, externalMessageId: '11' },
      orderBy: { revision: 'asc' },
      include: { media: true, validations: true, collectionRun: true },
    });
    assert.deepEqual(
      revisions.map(r => [r.revision, r.editState, r.rawText, r.sourceDate.toISOString(), r.collectionRun.clientAccountId, r.collectionRun.botUserId]),
      [
        [1, 'original', 'green entrada 1', msgDate.toISOString(), account.id, null],
        [2, 'edited', 'red entrada 1 editada', msgDate.toISOString(), account.id, null],
        [3, 'quarantined', 'edicao atrasada', msgDate.toISOString(), account.id, null],
      ],
    );
    assert.equal(revisions[0].media[0].fileUniqueId, 'opaque-doc-1');
    assert.equal(revisions[2].validations[0].ruleCode, 'EDICAO_FORA_DE_ORDEM');

    // 6) Rollback & retry without cursor gap: force failure when advancing channelPts inside transaction.
    const lease2 = await createMtprotoSourceStore(db, account.id, 'worker-rollback').acquire();
    const run2 = await lease2.startRun(source.id);
    let failCheckpoint = true;
    const failingDb = db.$extends({
      query: {
        telegramClientSourceAuth: {
          async updateMany({ args, query }) {
            if (failCheckpoint) {
              failCheckpoint = false;
              throw Object.assign(new Error('Synthetic checkpoint failure'), { code: 'P1008' });
            }
            return query(args);
          },
        },
      },
    });
    const retryInput = {
      collectionRunId: run2.id,
      candidateRecords: [{ recordKey: 'r1', evidenceText: 'green' }],
      message: {
        sourceId: source.id,
        externalMessageId: '12',
        sourceDate: new Date(activatedAt.getTime() + 300_000).toISOString(),
        receivedAt: new Date(activatedAt.getTime() + 301_000).toISOString(),
        text: 'green',
        media: [],
      },
    };
    const ctx = {
      clientAccountId: account.id,
      leaseOwnerId: lease2.leaseOwnerId,
      leaseToken: lease2.leaseToken,
      sourceId: source.id,
      chatId: source.externalChatId,
      channelPts: 104,
    };

    await assert.rejects(
      failingDb.$transaction(tx => ingestTelegramMtprotoInTransaction(tx, retryInput, ctx)),
      { code: 'P1008' },
    );
    // Rollback must leave zero partial writes and keep channelPts at the last
    // durably accepted event, 103. The quarantined pts 104 was not confirmed.
    assert.equal(await db.sourceMessage.count({ where: { dataSourceId: source.id, externalMessageId: '12' } }), 0);
    assert.equal((await db.telegramClientSourceAuth.findUniqueOrThrow({ where: { id: auth.id } })).channelPts, 103);

    // Retry with the next contiguous channelPts succeeds cleanly with
    // classification + checkpoint advance.
    const retried = await db.$transaction(tx => ingestTelegramMtprotoInTransaction(tx, retryInput, ctx));
    assert.equal(retried.status, 'created');
    assert.equal((await db.telegramClientSourceAuth.findUniqueOrThrow({ where: { id: auth.id } })).channelPts, 104);
    const saved12 = await db.sourceMessage.findFirstOrThrow({
      where: { dataSourceId: source.id, externalMessageId: '12' },
      include: { classifications: true },
    });
    assert.equal(saved12.classifications[0].category, 'GREEN');

    const rejected = await db.$transaction(tx => ingestTelegramMtprotoInTransaction(tx, {
      collectionRunId: run2.id,
      candidateRecords: [{ recordKey: 'bad', evidenceText: 'missing evidence' }],
      message: {
        sourceId: source.id,
        externalMessageId: 'rejected-1',
        sourceDate: new Date(activatedAt.getTime() + 360_000).toISOString(),
        receivedAt: new Date(activatedAt.getTime() + 361_000).toISOString(),
        text: 'green',
        media: [],
      },
    }, { ...ctx, channelPts: 105 }));
    assert.equal(rejected.status, 'rejected');
    assert.equal(await db.sourceMessage.count({ where: { dataSourceId: source.id, externalMessageId: 'rejected-1' } }), 0);
    assert.equal((await db.telegramClientSourceAuth.findUniqueOrThrow({ where: { id: auth.id } })).channelPts, 104);

    await lease2.finishRun(run2.id, 'completed');
    await lease2.release();
  } finally {
    await db.$disconnect();
  }
});
