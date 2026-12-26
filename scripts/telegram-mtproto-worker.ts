import { PrismaClient } from '@prisma/client';
import { createTeleprotoClient } from '../src/lib/telegram/mtproto/client';
import { EncryptedTelegramSecretStore } from '../src/lib/telegram/mtproto/session-store';
import { createMtprotoSourceStore } from '../src/lib/telegram/mtproto/source-store';
import { runMtprotoWorker, sanitizeMtprotoError } from '../src/lib/telegram/mtproto/worker';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`missing_${name.toLowerCase()}`);
  return value;
}

async function main() {
  const accountId = required('TELEGRAM_CLIENT_ACCOUNT_ID');
  const apiId = Number(required('TELEGRAM_API_ID'));
  const apiHash = required('TELEGRAM_API_HASH');
  if (!Number.isSafeInteger(apiId) || apiId <= 0) throw new Error('invalid_telegram_api_id');
  const db = new PrismaClient();
  const secrets = EncryptedTelegramSecretStore.fromEnvironment();
  const account = await db.telegramClientAccount.findUnique({ where: { id: accountId }, select: { sessionRef: true, status: true } });
  if (!account) throw new Error('mtproto_account_not_found');
  if (account.status !== 'authorized') throw new Error('mtproto_account_not_authorized');
  const session = await secrets.getSession(account.sessionRef);
  const client = createTeleprotoClient({ session, apiId, apiHash });
  const store = createMtprotoSourceStore(db, accountId);
  const lease = await store.acquire();
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    await runMtprotoWorker({ db, client, lease, signal: controller.signal });
  } catch (error) {
    const sanitized = sanitizeMtprotoError(error);
    process.stderr.write(`${sanitized.code}\n`);
    process.exitCode = sanitized.code === 'flood_wait' ? 75 : 1;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    await db.$disconnect();
  }
}

void main().catch(error => {
  const sanitized = sanitizeMtprotoError(error);
  process.stderr.write(`${sanitized.code}\n`);
  process.exitCode = 1;
});
