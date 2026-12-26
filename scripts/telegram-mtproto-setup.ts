import { stdin as input, stdout as output } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { PrismaClient } from '@prisma/client';
import {
  authorizeAndActivateMtprotoSource,
  generateMasterKey,
  listMtprotoInventory,
  loginWithTeleproto,
  normalizeChannelId,
  registerMtprotoAccount,
} from '../src/lib/telegram/mtproto/onboarding';
import { EncryptedTelegramSecretStore } from '../src/lib/telegram/mtproto/session-store';
import { sanitizeMtprotoError } from '../src/lib/telegram/mtproto/worker';

const SAFE_ERROR_CODES = new Set([
  'unknown_subcommand',
  'missing_telegram_api_id',
  'invalid_telegram_api_id',
  'missing_telegram_api_hash',
  'missing_owner_user_id',
  'missing_required_flags',
  'invalid_pts',
  'invalid_channel_pts',
  'invalid_qts',
  'telegram_channel_id_invalid',
  'telegram_secret_master_key_missing',
  'telegram_secret_master_key_invalid',
  'mtproto_owner_invalid',
  'mtproto_owner_not_found',
  'mtproto_identity_invalid',
  'mtproto_identity_missing',
  'mtproto_session_invalid',
  'mtproto_account_invalid',
  'mtproto_account_not_found',
  'mtproto_account_forbidden',
  'mtproto_account_not_authorized',
  'mtproto_account_owner_conflict',
  'mtproto_source_title_invalid',
  'mtproto_authorization_ref_invalid',
  'mtproto_activation_pts_invalid',
  'mtproto_channel_pts_invalid',
  'mtproto_activation_qts_invalid',
  'mtproto_activation_date_invalid',
  'mtproto_source_removed',
  'mtproto_source_owner_conflict',
  'mtproto_source_conflict',
]);

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`missing_${name.toLowerCase()}`);
  return value;
}

function parseFlags(argv: readonly string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const eq = token.indexOf('=');
    if (eq !== -1) {
      flags[token.slice(2, eq)] = token.slice(eq + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[token.slice(2)] = next;
      i++;
    } else {
      flags[token.slice(2)] = 'true';
    }
  }
  return flags;
}

function parseNonNegativeInt(raw: string | undefined, code: string): number {
  if (!raw || !/^\d+$/.test(raw.trim())) throw new TypeError(code);
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new TypeError(code);
  return parsed;
}

function toSafeErrorCode(error: unknown): { code: string; exitCode: number } {
  if (error instanceof Error && SAFE_ERROR_CODES.has(error.message)) {
    return { code: error.message, exitCode: 1 };
  }
  const sanitized = sanitizeMtprotoError(error);
  return { code: sanitized.code, exitCode: sanitized.code === 'flood_wait' ? 75 : 1 };
}

async function runKeygen() {
  const key = generateMasterKey();
  output.write(`TELEGRAM_SESSION_MASTER_KEY=${key}\n`);
  output.write('Salve esta chave apenas no .env.local e nunca faca commit dela.\n');
}

async function runLogin(db: PrismaClient) {
  const apiId = Number(requiredEnv('TELEGRAM_API_ID'));
  if (!Number.isSafeInteger(apiId) || apiId <= 0) throw new TypeError('invalid_telegram_api_id');
  const apiHash = requiredEnv('TELEGRAM_API_HASH');
  const ownerUserId = requiredEnv('OWNER_USER_ID');
  const secrets = EncryptedTelegramSecretStore.fromEnvironment();

  const rl = createInterface({ input, output });
  try {
    const login = await loginWithTeleproto({
      apiId,
      apiHash,
      phoneNumber: async () => (await rl.question('Telefone (ex: +5511999999999): ')).trim(),
      phoneCode: async () => (await rl.question('Codigo recebido no Telegram: ')).trim(),
      password: async hint => {
        const suffix = hint ? ` (dica: ${hint})` : '';
        return (await rl.question(`Senha 2FA${suffix}: `)).trim();
      },
      onError: error => {
        const { code } = toSafeErrorCode(error);
        process.stderr.write(`auth_step_error:${code}\n`);
      },
    });

    const account = await registerMtprotoAccount({
      db,
      secrets,
      ownerUserId,
      identity: login.identity,
      sessionString: login.sessionString,
    });

    output.write(`${JSON.stringify({
      id: account.id,
      ownerUserId: account.ownerUserId,
      telegramUserId: account.telegramUserId,
      username: account.usernameSnapshot,
      displayName: account.displayNameSnapshot,
      status: account.status,
      authorizedAt: account.authorizedAt?.toISOString() ?? null,
    }, null, 2)}\n`);
  } finally {
    rl.close();
  }
}

async function runAddChannel(db: PrismaClient, argv: readonly string[]) {
  const flags = parseFlags(argv);
  const ownerUserId = flags['owner-user-id']?.trim() || process.env.OWNER_USER_ID?.trim();
  if (!ownerUserId) throw new Error('missing_owner_user_id');

  const clientAccountId = flags['account-id']?.trim();
  const rawChannelId = flags['channel-id']?.trim();
  const title = flags['title']?.trim();
  const authorizationRef = flags['auth-ref']?.trim();
  if (!clientAccountId || !rawChannelId || !title || !authorizationRef) {
    throw new TypeError('missing_required_flags');
  }

  const externalChatId = normalizeChannelId(rawChannelId);
  const pts = parseNonNegativeInt(flags['pts'], 'invalid_pts');
  const channelPts = parseNonNegativeInt(flags['channel-pts'], 'invalid_channel_pts');
  const qts = flags['qts'] !== undefined ? parseNonNegativeInt(flags['qts'], 'invalid_qts') : undefined;
  const accessHash = process.env.TELEGRAM_CHANNEL_ACCESS_HASH?.trim() || undefined;
  const secrets = accessHash || process.env.TELEGRAM_SESSION_MASTER_KEY?.trim()
    ? EncryptedTelegramSecretStore.fromEnvironment()
    : undefined;

  const result = await authorizeAndActivateMtprotoSource({
    db,
    secrets,
    ownerUserId,
    clientAccountId,
    externalChatId,
    title,
    authorizationRef,
    accessHash,
    activation: { pts, ...(qts !== undefined ? { qts } : {}), date: new Date(), channelPts },
  });

  output.write(`${JSON.stringify({
    source: {
      id: result.source.id,
      externalChatId: result.source.externalChatId,
      title: result.source.titleSnapshot,
      active: result.source.active,
      activatedAt: result.source.activatedAt?.toISOString() ?? null,
    },
    auth: {
      id: result.auth.id,
      clientAccountId: result.auth.clientAccountId,
      status: result.auth.status,
      activatedAt: result.auth.activatedAt?.toISOString() ?? null,
      activationPts: result.auth.activationPts,
      activationQts: result.auth.activationQts,
      channelPts: result.auth.channelPts,
    },
  }, null, 2)}\n`);
}

async function runList(db: PrismaClient, argv: readonly string[]) {
  const flags = parseFlags(argv);
  const ownerUserId = flags['owner-user-id']?.trim() || process.env.OWNER_USER_ID?.trim() || undefined;
  const inventory = await listMtprotoInventory(db, ownerUserId);
  output.write(`${JSON.stringify(inventory, null, 2)}\n`);
}

async function main() {
  const args = process.argv.slice(2).filter(arg => arg !== '--');
  const subcommand = args[0];

  if (subcommand === 'keygen') {
    await runKeygen();
    return;
  }

  if (!subcommand || !['login', 'add-channel', 'list'].includes(subcommand)) {
    throw new Error('unknown_subcommand');
  }

  const db = new PrismaClient();
  try {
    if (subcommand === 'login') await runLogin(db);
    else if (subcommand === 'add-channel') await runAddChannel(db, args.slice(1));
    else if (subcommand === 'list') await runList(db, args.slice(1));
  } finally {
    await db.$disconnect();
  }
}

void main().catch(error => {
  const { code, exitCode } = toSafeErrorCode(error);
  process.stderr.write(`${code}\n`);
  process.exitCode = exitCode;
});
