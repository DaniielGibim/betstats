import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const TAG_BYTES = 16;

export class TelegramSecretStoreError extends Error {
  constructor(code: 'master_key_missing' | 'master_key_invalid' | 'secret_not_found' | 'secret_decryption_failed') {
    super(`telegram_secret_${code}`);
    this.name = 'TelegramSecretStoreError';
  }
}

function masterKey(value: string | undefined): Buffer {
  if (!value) throw new TelegramSecretStoreError('master_key_missing');
  if (/^[0-9a-f]{64}$/i.test(value)) return Buffer.from(value, 'hex');
  try {
    const decoded = Buffer.from(value, 'base64');
    if (decoded.length === 32) return decoded;
  } catch { /* sanitized error below */ }
  throw new TelegramSecretStoreError('master_key_invalid');
}

/** External encrypted storage for sessions and access hashes. Every save creates a fresh opaque reference. */
export class EncryptedTelegramSecretStore {
  private readonly root: string;
  private readonly key: Buffer;

  constructor(root: string, key: Buffer | string = process.env.TELEGRAM_SESSION_MASTER_KEY ?? '') {
    this.root = resolve(root);
    this.key = typeof key === 'string' ? masterKey(key) : Buffer.from(key);
    if (this.key.length !== 32) throw new TelegramSecretStoreError('master_key_invalid');
  }

  static fromEnvironment(root = process.env.TELEGRAM_SECRET_DIR ?? './.telegram-secrets') {
    return new EncryptedTelegramSecretStore(root);
  }

  async put(secret: string): Promise<string> {
    const ref = randomBytes(18).toString('base64url');
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await writeFile(join(this.root, `${ref}.enc`), Buffer.concat([iv, tag, ciphertext]), { mode: 0o600, flag: 'wx' });
    return ref;
  }

  async get(ref: string): Promise<string> {
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(ref)) throw new TelegramSecretStoreError('secret_not_found');
    let payload: Buffer;
    try { payload = await readFile(join(this.root, `${ref}.enc`)); }
    catch { throw new TelegramSecretStoreError('secret_not_found'); }
    if (payload.length < IV_BYTES + TAG_BYTES) throw new TelegramSecretStoreError('secret_decryption_failed');
    try {
      const decipher = createDecipheriv(ALGORITHM, this.key, payload.subarray(0, IV_BYTES));
      decipher.setAuthTag(payload.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
      return Buffer.concat([decipher.update(payload.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8');
    } catch { throw new TelegramSecretStoreError('secret_decryption_failed'); }
  }

  putSession(session: string) { return this.put(session); }
  getSession(ref: string) { return this.get(ref); }
  putAccessHash(accessHash: string | bigint) { return this.put(String(accessHash)); }
  async getAccessHash(ref: string) { return this.get(ref); }
}
