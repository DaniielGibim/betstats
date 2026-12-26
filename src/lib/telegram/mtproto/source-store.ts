import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';

export const CLIENT_ACCOUNT_STATUSES = ['pending_authorization', 'authorized', 'revoked'] as const;
export const SOURCE_AUTH_STATUSES = ['pending', 'authorized', 'active', 'revoked'] as const;
export type ClientAccountStatus = typeof CLIENT_ACCOUNT_STATUSES[number];
export type SourceAuthStatus = typeof SOURCE_AUTH_STATUSES[number];

const LEASE_MS = 60_000;
const CLIENT_RUN_VERSION = 'telegram-mtproto-v1';

export class MtprotoLeaseLost extends Error { constructor() { super('mtproto_lease_lost'); } }
export class MtprotoSourceConflict extends Error { constructor() { super('mtproto_source_conflict'); } }

function validStatus(value: string, allowed: readonly string[], code: string): asserts value is string {
  if (!allowed.includes(value)) throw new TypeError(`${code}_invalid`);
}

export type MtprotoSource = {
  id: string;
  externalChatId: string;
  ownerUserId: string | null;
  authorizationRef: string;
  chatType: string;
  active: boolean;
  removedAt: Date | null;
  authId: string;
  authStatus: string;
  activatedAt: Date | null;
  activationPts: number | null;
  channelPts: number | null;
  clientAccountId: string;
};

export function createMtprotoSourceStore(db: PrismaClient, accountId: string, leaseOwnerId = randomUUID()) {
  async function account() {
    const row = await db.telegramClientAccount.findUnique({ where: { id: accountId } });
    if (!row) throw new Error('mtproto_account_not_found');
    validStatus(row.status, CLIENT_ACCOUNT_STATUSES, 'client_account_status');
    return row;
  }

  async function acquire() {
    const owner = await account();
    if (owner.status !== 'authorized') throw new Error('mtproto_account_not_authorized');
    const now = new Date();
    const token = randomUUID();
    await db.telegramClientState.upsert({ where: { accountId }, create: { accountId }, update: {} });
    const changed = await db.telegramClientState.updateMany({
      where: { accountId, OR: [{ leaseOwnerId }, { leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }] },
      data: { leaseOwnerId, leaseToken: token, leaseExpiresAt: new Date(now.getTime() + LEASE_MS), lastHeartbeatAt: now },
    });
    if (!changed.count) throw new MtprotoLeaseLost();
    const row = await db.telegramClientState.findUniqueOrThrow({ where: { accountId } });
    if (row.leaseOwnerId !== leaseOwnerId || row.leaseToken !== token) throw new MtprotoLeaseLost();
    const fence = { accountId, leaseOwnerId, leaseToken: token, leaseExpiresAt: { gt: new Date() } };
    const renew = async (tx: Prisma.TransactionClient | PrismaClient = db) => {
      const result = await tx.telegramClientState.updateMany({ where: fence, data: { lastHeartbeatAt: new Date(), leaseExpiresAt: new Date(Date.now() + LEASE_MS) } });
      if (!result.count) throw new MtprotoLeaseLost();
    };
    const transaction = <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => db.$transaction(async tx => { await renew(tx); return fn(tx); });
    return {
      leaseOwnerId,
      leaseToken: token,
      renew,
      async release() { await db.telegramClientState.updateMany({ where: fence, data: { leaseOwnerId: null, leaseToken: null, leaseExpiresAt: null } }); },
      async sources(): Promise<MtprotoSource[]> {
        await renew();
        const rows = await db.telegramClientSourceAuth.findMany({ where: { clientAccountId: accountId }, include: { dataSource: true } });
        return rows.flatMap(row => {
          validStatus(row.status, SOURCE_AUTH_STATUSES, 'source_auth_status');
          const source = row.dataSource;
          if (source.platform !== 'telegram' || source.chatType !== 'channel' || source.removedAt || !source.ownerUserId) return [];
          return [{ id: source.id, externalChatId: source.externalChatId, ownerUserId: source.ownerUserId, authorizationRef: source.authorizationRef,
            chatType: source.chatType, active: source.active, removedAt: source.removedAt, authId: row.id, authStatus: row.status,
            activatedAt: row.activatedAt, activationPts: row.activationPts, channelPts: row.channelPts, clientAccountId: accountId }];
        });
      },
      async activate(sourceId: string, activation: { pts: number; qts?: number; date: Date; channelPts: number; accessHashRef?: string }) {
        return transaction(async tx => {
          const auth = await tx.telegramClientSourceAuth.findFirst({ where: { id: sourceId, clientAccountId: accountId }, include: { dataSource: true } });
          if (!auth || auth.dataSource.removedAt || auth.dataSource.platform !== 'telegram') throw new Error('mtproto_source_not_found');
          validStatus(auth.status, SOURCE_AUTH_STATUSES, 'source_auth_status');
          const [botRun, otherClient] = await Promise.all([
            tx.collectionRun.findFirst({ where: { dataSourceId: auth.dataSourceId, botUserId: { not: null }, status: { in: ['activated', 'running'] } }, select: { id: true } }),
            tx.telegramClientSourceAuth.findFirst({ where: { dataSourceId: auth.dataSourceId, clientAccountId: { not: accountId }, status: 'active' }, select: { id: true } }),
          ]);
          if (botRun || otherClient) throw new MtprotoSourceConflict();
          const now = new Date();
          const updated = await tx.telegramClientSourceAuth.update({ where: { id: auth.id }, data: {
            status: 'active', authorizedAt: auth.authorizedAt ?? now, activatedAt: now, activationPts: activation.pts,
            activationQts: activation.qts ?? null, activationDate: activation.date, channelPts: activation.channelPts,
            ...(activation.accessHashRef ? { accessHashRef: activation.accessHashRef } : {}),
          } });
          await tx.dataSource.update({ where: { id: auth.dataSourceId }, data: { active: true, activatedAt: now } });
          return updated;
        });
      },
      async pause(sourceId: string, errorCode: string) {
        await transaction(async tx => {
          const auth = await tx.telegramClientSourceAuth.findFirst({ where: { id: sourceId, clientAccountId: accountId } });
          if (!auth) return;
          await tx.telegramClientSourceAuth.update({ where: { id: auth.id }, data: { status: 'authorized' } });
          await tx.dataSource.updateMany({ where: { id: auth.dataSourceId, active: true }, data: { active: false } });
          const now = new Date();
          await tx.collectionRun.create({ data: { dataSourceId: auth.dataSourceId, clientAccountId: accountId, startedAt: now, finishedAt: now,
            status: 'paused', errorCode: errorCode.slice(0, 80), errorCount: 1, collectorVersion: CLIENT_RUN_VERSION } });
        });
      },
      async startRun(sourceId: string) {
        await renew();
        const now = new Date();
        return db.collectionRun.create({ data: { dataSourceId: sourceId, clientAccountId: accountId, startedAt: now, status: 'running', collectorVersion: CLIENT_RUN_VERSION } });
      },
      async finishRun(runId: string, status: 'completed' | 'failed', errorCode?: string) {
        await transaction(async tx => {
          await tx.collectionRun.updateMany({ where: { id: runId, clientAccountId: accountId, status: 'running' }, data: { status, finishedAt: new Date(), ...(errorCode ? { errorCode: errorCode.slice(0, 80), errorCount: 1 } : {}) } });
        });
      },
      async state() { await renew(); return db.telegramClientState.findUniqueOrThrow({ where: { accountId } }); },
      async failure(errorCode: string) {
        await transaction(tx => tx.telegramClientState.update({ where: { accountId }, data: { lastErrorAt: new Date(), lastErrorCode: errorCode.slice(0, 80) } }));
      },
    };
  }
  return { acquire, account };
}

export type MtprotoLease = Awaited<ReturnType<ReturnType<typeof createMtprotoSourceStore>['acquire']>>;
