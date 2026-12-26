import { randomBytes } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { TelegramClient } from 'teleproto';
import { Logger } from 'teleproto/extensions';
import { StringSession } from 'teleproto/sessions';
import { canonicalChannelId } from './adapter';
import type { MtprotoAccountIdentity } from './client';
import { EncryptedTelegramSecretStore, TelegramSecretStoreError } from './session-store';
import { MtprotoSourceConflict } from './source-store';

export function generateMasterKey(): string {
  return randomBytes(32).toString('hex');
}

export function normalizeChannelId(raw: string | number | bigint): string {
  if (typeof raw !== 'string' && typeof raw !== 'number' && typeof raw !== 'bigint') {
    throw new TypeError('telegram_channel_id_invalid');
  }
  const trimmed = String(raw).trim();
  if (!/^(?:-100)?[1-9]\d*$/.test(trimmed)) {
    throw new TypeError('telegram_channel_id_invalid');
  }
  return canonicalChannelId(trimmed);
}

function cleanOptional(value: string | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function requireNonEmpty(value: string | undefined, code: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(code);
  return value.trim();
}

function requireNonNegativeInt(value: number, code: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(code);
  return value;
}

export type RegisterMtprotoAccountInput = {
  db: PrismaClient;
  secrets: Pick<EncryptedTelegramSecretStore, 'putSession'>;
  ownerUserId: string;
  identity: MtprotoAccountIdentity;
  sessionString: string;
  displayName?: string;
  username?: string;
};

export async function registerMtprotoAccount(input: RegisterMtprotoAccountInput) {
  const ownerUserId = requireNonEmpty(input.ownerUserId, 'mtproto_owner_invalid');
  const telegramUserId = requireNonEmpty(input.identity?.telegramUserId, 'mtproto_identity_invalid');
  const sessionString = requireNonEmpty(input.sessionString, 'mtproto_session_invalid');

  const owner = await input.db.user.findUnique({ where: { id: ownerUserId }, select: { id: true } });
  if (!owner) throw new Error('mtproto_owner_not_found');

  const preExisting = await input.db.telegramClientAccount.findUnique({
    where: { telegramUserId },
    select: { id: true, ownerUserId: true },
  });
  if (preExisting && preExisting.ownerUserId !== ownerUserId) {
    throw new Error('mtproto_account_owner_conflict');
  }

  const sessionRef = await input.secrets.putSession(sessionString);
  const usernameSnapshot = cleanOptional(input.username ?? input.identity.username);
  const displayNameSnapshot = cleanOptional(input.displayName ?? input.identity.displayName);
  const now = new Date();

  return input.db.$transaction(async tx => {
    const existing = await tx.telegramClientAccount.findUnique({
      where: { telegramUserId },
      select: { id: true, ownerUserId: true },
    });
    if (existing && existing.ownerUserId !== ownerUserId) {
      throw new Error('mtproto_account_owner_conflict');
    }

    const account = existing
      ? await tx.telegramClientAccount.update({
          where: { id: existing.id },
          data: {
            sessionRef,
            sessionStorage: 'external',
            status: 'authorized',
            authorizedAt: now,
            revokedAt: null,
            usernameSnapshot,
            displayNameSnapshot,
          },
        })
      : await tx.telegramClientAccount.create({
          data: {
            ownerUserId,
            telegramUserId,
            usernameSnapshot,
            displayNameSnapshot,
            sessionRef,
            sessionStorage: 'external',
            status: 'authorized',
            authorizedAt: now,
          },
        });

    await tx.telegramClientState.upsert({
      where: { accountId: account.id },
      create: { accountId: account.id },
      update: {},
    });

    return account;
  });
}

export type AuthorizeMtprotoSourceInput = {
  db: PrismaClient;
  secrets?: Pick<EncryptedTelegramSecretStore, 'putAccessHash'>;
  ownerUserId: string;
  clientAccountId: string;
  externalChatId: string | number | bigint;
  title: string;
  authorizationRef: string;
  accessHash?: string | bigint;
  activation: {
    pts: number;
    qts?: number;
    date: Date;
    channelPts: number;
  };
};

export async function authorizeAndActivateMtprotoSource(input: AuthorizeMtprotoSourceInput) {
  const ownerUserId = requireNonEmpty(input.ownerUserId, 'mtproto_owner_invalid');
  const clientAccountId = requireNonEmpty(input.clientAccountId, 'mtproto_account_invalid');
  const channelId = normalizeChannelId(input.externalChatId);
  const title = requireNonEmpty(input.title, 'mtproto_source_title_invalid');
  const authorizationRef = requireNonEmpty(input.authorizationRef, 'mtproto_authorization_ref_invalid');

  const activationPts = requireNonNegativeInt(input.activation?.pts, 'mtproto_activation_pts_invalid');
  const channelPts = requireNonNegativeInt(input.activation?.channelPts, 'mtproto_channel_pts_invalid');
  const activationQts = input.activation?.qts !== undefined
    ? requireNonNegativeInt(input.activation.qts, 'mtproto_activation_qts_invalid')
    : null;
  const activationDate = input.activation?.date instanceof Date
    ? input.activation.date
    : new Date(input.activation?.date);
  if (!Number.isFinite(activationDate.getTime())) {
    throw new TypeError('mtproto_activation_date_invalid');
  }

  const account = await input.db.telegramClientAccount.findUnique({
    where: { id: clientAccountId },
    select: { id: true, ownerUserId: true, status: true },
  });
  if (!account) throw new Error('mtproto_account_not_found');
  if (account.ownerUserId !== ownerUserId) throw new Error('mtproto_account_forbidden');
  if (account.status !== 'authorized') throw new Error('mtproto_account_not_authorized');

  const existingSource = await input.db.dataSource.findUnique({
    where: { platform_externalChatId: { platform: 'telegram', externalChatId: channelId } },
    select: { id: true, ownerUserId: true, removedAt: true },
  });
  if (existingSource) {
    if (existingSource.removedAt) throw new Error('mtproto_source_removed');
    if (existingSource.ownerUserId !== ownerUserId) throw new Error('mtproto_source_owner_conflict');
    const [botRun, otherClient] = await Promise.all([
      input.db.collectionRun.findFirst({
        where: { dataSourceId: existingSource.id, botUserId: { not: null }, status: { in: ['activated', 'running'] } },
        select: { id: true },
      }),
      input.db.telegramClientSourceAuth.findFirst({
        where: { dataSourceId: existingSource.id, clientAccountId: { not: clientAccountId }, status: 'active' },
        select: { id: true },
      }),
    ]);
    if (botRun || otherClient) throw new MtprotoSourceConflict();
  }

  let accessHashRef: string | undefined;
  if (input.accessHash !== undefined && input.accessHash !== null && String(input.accessHash).trim() !== '') {
    if (!input.secrets) throw new TelegramSecretStoreError('master_key_missing');
    accessHashRef = await input.secrets.putAccessHash(String(input.accessHash).trim());
  }

  return input.db.$transaction(async tx => {
    const txAccount = await tx.telegramClientAccount.findUnique({
      where: { id: clientAccountId },
      select: { id: true, ownerUserId: true, status: true },
    });
    if (!txAccount) throw new Error('mtproto_account_not_found');
    if (txAccount.ownerUserId !== ownerUserId) throw new Error('mtproto_account_forbidden');
    if (txAccount.status !== 'authorized') throw new Error('mtproto_account_not_authorized');

    const now = new Date();
    const currentSource = await tx.dataSource.findUnique({
      where: { platform_externalChatId: { platform: 'telegram', externalChatId: channelId } },
    });
    if (currentSource) {
      if (currentSource.removedAt) throw new Error('mtproto_source_removed');
      if (currentSource.ownerUserId !== ownerUserId) throw new Error('mtproto_source_owner_conflict');
    }

    const source = currentSource
      ? await tx.dataSource.update({
          where: { id: currentSource.id },
          data: {
            chatType: 'channel',
            titleSnapshot: title,
            authorizationRef,
            authorizedAt: currentSource.authorizedAt > now ? now : currentSource.authorizedAt,
            activatedAt: now,
            active: true,
          },
        })
      : await tx.dataSource.create({
          data: {
            ownerUserId,
            platform: 'telegram',
            externalChatId: channelId,
            chatType: 'channel',
            titleSnapshot: title,
            authorizationRef,
            authorizedAt: now,
            activatedAt: now,
            active: true,
          },
        });

    const [botRun, otherClient] = await Promise.all([
      tx.collectionRun.findFirst({
        where: { dataSourceId: source.id, botUserId: { not: null }, status: { in: ['activated', 'running'] } },
        select: { id: true },
      }),
      tx.telegramClientSourceAuth.findFirst({
        where: { dataSourceId: source.id, clientAccountId: { not: clientAccountId }, status: 'active' },
        select: { id: true },
      }),
    ]);
    if (botRun || otherClient) throw new MtprotoSourceConflict();

    const existingAuth = await tx.telegramClientSourceAuth.findUnique({
      where: { dataSourceId_clientAccountId: { dataSourceId: source.id, clientAccountId } },
      select: { id: true, authorizedAt: true },
    });

    const auth = existingAuth
      ? await tx.telegramClientSourceAuth.update({
          where: { id: existingAuth.id },
          data: {
            status: 'active',
            authorizedAt: existingAuth.authorizedAt ?? now,
            activatedAt: now,
            activationPts,
            activationQts,
            activationDate,
            channelPts,
            ...(accessHashRef ? { accessHashRef } : {}),
          },
        })
      : await tx.telegramClientSourceAuth.create({
          data: {
            dataSourceId: source.id,
            clientAccountId,
            status: 'active',
            authorizedAt: now,
            activatedAt: now,
            activationPts,
            activationQts,
            activationDate,
            channelPts,
            ...(accessHashRef ? { accessHashRef } : {}),
          },
        });

    return { source, auth };
  });
}

export type TeleprotoLoginOptions = {
  apiId: number;
  apiHash: string;
  phoneNumber: () => Promise<string>;
  phoneCode: () => Promise<string>;
  password?: (hint?: string) => Promise<string>;
  onError?: (error: Error) => Promise<boolean | void> | boolean | void;
};

export type TeleprotoLoginResult = {
  sessionString: string;
  identity: MtprotoAccountIdentity;
};

function identityId(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  if (value && typeof value === 'object' && 'toString' in value) {
    const str = String(value);
    return str && str !== '[object Object]' ? str : undefined;
  }
  return undefined;
}

export async function loginWithTeleproto(options: TeleprotoLoginOptions): Promise<TeleprotoLoginResult> {
  if (!Number.isSafeInteger(options.apiId) || options.apiId <= 0) {
    throw new TypeError('invalid_telegram_api_id');
  }
  const apiHash = requireNonEmpty(options.apiHash, 'missing_telegram_api_hash');
  const session = new StringSession('');
  const silentLogger = new Logger();
  silentLogger.handler = () => {};
  const client = new TelegramClient(session, options.apiId, apiHash, {
    connectionRetries: 3,
    requestRetries: 2,
    baseLogger: silentLogger,
  });

  try {
    await client.start({
      phoneNumber: options.phoneNumber,
      phoneCode: options.phoneCode,
      password: options.password,
      onError: async error => {
        if (options.onError) return (await options.onError(error)) === true;
        return false;
      },
    });
    const me = await client.getMe();
    const user = me as unknown as { id?: unknown; username?: string; firstName?: string; lastName?: string };
    const telegramUserId = identityId(user?.id);
    if (!telegramUserId) throw new Error('mtproto_identity_missing');
    const sessionString = session.save();
    if (!sessionString || !sessionString.trim()) throw new Error('mtproto_session_invalid');
    const displayName = [user.firstName, user.lastName].filter(Boolean).join(' ') || undefined;
    return {
      sessionString,
      identity: {
        telegramUserId,
        ...(user.username ? { username: user.username } : {}),
        ...(displayName ? { displayName } : {}),
      },
    };
  } finally {
    await client.disconnect().catch(() => {});
  }
}

export async function listMtprotoInventory(db: PrismaClient, ownerUserId?: string) {
  const accountWhere = ownerUserId ? { ownerUserId } : {};
  const sourceWhere = ownerUserId
    ? { clientAccount: { ownerUserId }, dataSource: { ownerUserId, removedAt: null } }
    : { dataSource: { removedAt: null } };

  const [accounts, sources] = await Promise.all([
    db.telegramClientAccount.findMany({
      where: accountWhere,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        ownerUserId: true,
        telegramUserId: true,
        usernameSnapshot: true,
        displayNameSnapshot: true,
        status: true,
        authorizedAt: true,
      },
    }),
    db.telegramClientSourceAuth.findMany({
      where: sourceWhere,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        clientAccountId: true,
        status: true,
        activatedAt: true,
        activationPts: true,
        channelPts: true,
        dataSource: {
          select: {
            id: true,
            ownerUserId: true,
            externalChatId: true,
            titleSnapshot: true,
            active: true,
          },
        },
      },
    }),
  ]);

  return {
    accounts: accounts.map(a => ({
      id: a.id,
      ownerUserId: a.ownerUserId,
      telegramUserId: a.telegramUserId,
      username: a.usernameSnapshot,
      displayName: a.displayNameSnapshot,
      status: a.status,
      authorizedAt: a.authorizedAt?.toISOString() ?? null,
    })),
    sources: sources.map(s => ({
      authId: s.id,
      sourceId: s.dataSource.id,
      ownerUserId: s.dataSource.ownerUserId,
      clientAccountId: s.clientAccountId,
      externalChatId: s.dataSource.externalChatId,
      title: s.dataSource.titleSnapshot ?? s.dataSource.externalChatId,
      active: s.dataSource.active,
      authStatus: s.status,
      activatedAt: s.activatedAt?.toISOString() ?? null,
      activationPts: s.activationPts,
      channelPts: s.channelPts,
    })),
  };
}
