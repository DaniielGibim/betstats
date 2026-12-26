import type { PrismaClient } from '@prisma/client';
import { ingestTelegramMtprotoInTransaction } from '../../data/prisma-repository';
import { adaptMtprotoMessage } from './adapter';
import type { TelegramMtprotoClient, MtprotoIncomingMessage } from './client';
import type { MtprotoLease, MtprotoSource } from './source-store';

export class MtprotoWorkerError extends Error {
  constructor(public readonly code: string) { super(code); }
}

export function sanitizeMtprotoError(error: unknown): { code: string; retryAfterSeconds?: number } {
  const row = error && typeof error === 'object' ? error as { code?: unknown; errorMessage?: unknown; message?: unknown; seconds?: unknown } : {};
  const raw = String(row.code ?? row.errorMessage ?? row.message ?? '').toUpperCase();
  const seconds = Number(row.seconds ?? raw.match(/FLOOD_WAIT[_ ]?(\d+)/)?.[1]);
  if (raw.includes('FLOOD_WAIT')) return { code: 'flood_wait', ...(Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 86_400 ? { retryAfterSeconds: seconds } : {}) };
  if (/(AUTH_KEY_UNREGISTERED|SESSION_REVOKED|USER_DEACTIVATED|AUTH_KEY_INVALID|USER_DEACTIVATED_BAN)/.test(raw)) return { code: 'access_revoked' };
  if (/(CHANNEL_PRIVATE|CHAT_ADMIN_REQUIRED|CHANNEL_INVALID|PEER_ID_INVALID)/.test(raw)) return { code: 'access_revoked' };
  return { code: 'mtproto_failure' };
}

type WorkerOptions = {
  db: PrismaClient;
  client: TelegramMtprotoClient;
  lease: MtprotoLease;
  signal: AbortSignal;
};

function aborted(signal: AbortSignal) {
  if (signal.aborted) throw new MtprotoWorkerError('aborted');
}

export async function runMtprotoWorker(options: WorkerOptions): Promise<void> {
  const { db, client, lease, signal } = options;
  const runs = new Map<string, string>();
  const sources = new Map<string, MtprotoSource>();
  let unsubscribe: (() => void) | undefined;
  let messageTail = Promise.resolve();
  const pause = async (source: MtprotoSource, errorCode: string) => {
    try { await lease.pause(source.authId, errorCode); } finally { sources.delete(source.id); }
  };
  const onMessage = async (message: MtprotoIncomingMessage) => {
    let source: MtprotoSource | undefined;
    try {
      aborted(signal);
      const channelId = (() => { try { return `-100${message.channelId.replace(/^-100/, '').replace(/^-/, '')}`; } catch { return ''; } })();
      source = [...sources.values()].find(row => row.externalChatId === channelId && row.active && row.authStatus === 'active');
      if (!source || !source.activatedAt) return;
      const currentSource = source;
      if (!currentSource.activatedAt) return;
      const activatedAt = currentSource.activatedAt;
      const runId = runs.get(currentSource.id);
      if (!runId || currentSource.activationPts === null) return;
      const adapted = adaptMtprotoMessage(message, { sourceId: currentSource.id, activatedAt,
        activationPts: currentSource.activationPts, channelPts: currentSource.channelPts }, runId);
      if (adapted.kind === 'ignored') return;
      if (adapted.kind === 'gap') { await pause(currentSource, adapted.reason); return; }
      const result = await db.$transaction(async tx => ingestTelegramMtprotoInTransaction(tx, adapted.input, {
        clientAccountId: currentSource.clientAccountId, leaseOwnerId: lease.leaseOwnerId,
        leaseToken: lease.leaseToken, sourceId: currentSource.id, chatId: currentSource.externalChatId,
        channelPts: adapted.channelPts,
      }));
      if (result.status === 'ineligible') throw new MtprotoWorkerError('data_source_ineligible');
      if (result.status === 'rejected') throw new MtprotoWorkerError('data_payload_rejected');
      if (result.status === 'created' || result.status === 'revised' || result.status === 'duplicate') {
        currentSource.channelPts = adapted.channelPts;
      }
    } catch (error) {
      if (signal.aborted) return;
      const sanitized = sanitizeMtprotoError(error);
      try {
        if (source && sanitized.code === 'access_revoked') await pause(source, sanitized.code);
        else if (source && error instanceof MtprotoWorkerError) await pause(source, error.code);
        else await lease.failure(sanitized.code);
      } catch (handlingError) {
        // Event callbacks are not awaited by teleproto. A lease/database
        // failure while recording the original error must not become an
        // unhandled rejection in the process.
        try { await lease.failure(sanitizeMtprotoError(handlingError).code); } catch { /* best effort */ }
      }
    }
  };
  // The client contract permits callbacks to arrive as a burst. Keep adapter
  // reads and checkpoint writes in pts order even when a concrete client or a
  // test double invokes the callback concurrently.
  const enqueueMessage = (message: MtprotoIncomingMessage): Promise<void> => {
    const next = messageTail.then(() => onMessage(message));
    messageTail = next.catch(() => {});
    return next;
  };

  try {
    await lease.renew();
    await client.connect();
    aborted(signal);
    const identity = await client.getMe();
    const account = await lease.state();
    const expected = await db.telegramClientAccount.findUnique({ where: { id: account.accountId }, select: { telegramUserId: true } });
    if (expected?.telegramUserId && expected.telegramUserId !== identity.telegramUserId) throw new MtprotoWorkerError('mtproto_identity_mismatch');
    if (!expected?.telegramUserId) await db.telegramClientAccount.update({ where: { id: account.accountId }, data: { telegramUserId: identity.telegramUserId } });
    const initial = await lease.sources();
    for (const source of initial) {
      if (!source.active || source.authStatus !== 'active' || !source.activatedAt || source.activationPts === null) continue;
      sources.set(source.id, source);
      runs.set(source.id, (await lease.startRun(source.id)).id);
    }
    unsubscribe = await client.subscribe(enqueueMessage);
    while (!signal.aborted) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 15_000);
        signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
      });
      if (!signal.aborted) await lease.renew();
    }
  } catch (error) {
    if (signal.aborted) return;
    const sanitized = sanitizeMtprotoError(error);
    try { await lease.failure(sanitized.code); } catch { /* do not replace the original sanitized failure */ }
    if (sanitized.code === 'access_revoked') {
      const known = sources.size ? [...sources.values()] : await lease.sources();
      for (const source of known) await pause(source, sanitized.code);
    }
    if (signal.aborted) return;
    throw new MtprotoWorkerError(sanitized.code);
  } finally {
    unsubscribe?.();
    try { await messageTail; } catch { /* queued callbacks are already sanitized */ }
    for (const runId of runs.values()) {
      try { await lease.finishRun(runId, signal.aborted ? 'completed' : 'failed'); } catch { /* lease cleanup is best effort */ }
    }
    try { await client.disconnect(); } finally { await lease.release(); }
  }
}
