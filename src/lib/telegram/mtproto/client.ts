import { TelegramClient } from 'teleproto';
import { EditedMessage, NewMessage } from 'teleproto/events';
import { StringSession } from 'teleproto/sessions';

export type MtprotoMedia = { type: string; fileUniqueId: string };

/** DATA never receives teleproto objects. This is the only message shape crossing the adapter boundary. */
export type MtprotoIncomingMessage = {
  channelId: string;
  messageId: number;
  sourceDate: Date;
  editDate?: Date;
  text: string;
  media: MtprotoMedia[];
  entitiesJson?: string;
  channelPts?: number;
  ptsCount?: number;
};

export type MtprotoAccountIdentity = { telegramUserId: string; username?: string; displayName?: string };
export type MtprotoMessageHandler = (message: MtprotoIncomingMessage) => Promise<void>;

export interface TelegramMtprotoClient {
  connect(): Promise<void>;
  getMe(): Promise<MtprotoAccountIdentity>;
  subscribe(handler: MtprotoMessageHandler): Promise<() => void>;
  disconnect(): Promise<void>;
}

type TeleprotoMessage = {
  id?: number;
  chatId?: unknown;
  date?: Date | number;
  editDate?: Date | number;
  message?: string;
  text?: string;
  entities?: unknown[];
  media?: { className?: string; document?: { id?: unknown; accessHash?: unknown } };
};

type TeleprotoUpdate = {
  pts?: unknown;
  ptsCount?: unknown;
};

type TeleprotoMessageEvent = {
  message: TeleprotoMessage;
  originalUpdate?: TeleprotoUpdate;
};

function asString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value;
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  if (value && typeof value === 'object' && 'toString' in value) {
    const result = String(value);
    return result && result !== '[object Object]' ? result : undefined;
  }
  return undefined;
}

function asDate(value: Date | number | undefined): Date | undefined {
  const date = value instanceof Date ? value : typeof value === 'number' ? new Date(value * 1000) : undefined;
  return date && Number.isFinite(date.getTime()) ? date : undefined;
}

function asSafeInteger(value: unknown): number | undefined {
  const number = typeof value === 'number' ? value : typeof value === 'bigint' ? Number(value) : typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : undefined;
  return number !== undefined && Number.isSafeInteger(number) ? number : undefined;
}

function mediaOf(message: TeleprotoMessage): MtprotoMedia[] {
  const media = message.media;
  const id = asString(media?.document?.id);
  return id ? [{ type: String(media?.className ?? 'media').toLowerCase(), fileUniqueId: id }] : [];
}

function entitiesOf(message: TeleprotoMessage): string | undefined {
  return Array.isArray(message.entities) && message.entities.length ? JSON.stringify(message.entities) : undefined;
}

export function toIncoming(event: TeleprotoMessageEvent): MtprotoIncomingMessage | undefined {
  const message = event.message;
  const channelId = asString(message.chatId);
  const messageId = message.id;
  const sourceDate = asDate(message.date);
  if (!channelId || typeof messageId !== 'number' || !Number.isSafeInteger(messageId) || !sourceDate) return undefined;
  const editDate = asDate(message.editDate);
  const channelPts = asSafeInteger(event.originalUpdate?.pts);
  const ptsCount = asSafeInteger(event.originalUpdate?.ptsCount);
  return {
    channelId,
    messageId,
    sourceDate,
    ...(editDate ? { editDate } : {}),
    text: typeof message.text === 'string' ? message.text : typeof message.message === 'string' ? message.message : '',
    media: mediaOf(message),
    entitiesJson: entitiesOf(message),
    ...(channelPts === undefined ? {} : { channelPts }),
    ...(ptsCount === undefined ? {} : { ptsCount }),
  };
}

export type TeleprotoClientOptions = {
  session: string;
  apiId: number;
  apiHash: string;
};

/** Concrete teleproto wrapper. It subscribes only to live update events and never calls history/download methods. */
export function createTeleprotoClient(options: TeleprotoClientOptions): TelegramMtprotoClient {
  const client = new TelegramClient(new StringSession(options.session), options.apiId, options.apiHash, {
    catchUp: false,
    sequentialUpdates: true,
    autoReconnect: true,
    requestRetries: 2,
    connectionRetries: 3,
    channelGapBackfill: 0,
  });
  const handlers = new Set<{ callback: (event: TeleprotoMessageEvent) => void; event: NewMessage | EditedMessage }>();

  return {
    async connect() { await client.connect(); },
    async getMe() {
      const me = await client.getMe();
      const telegramUserId = asString((me as unknown as { id?: unknown }).id);
      if (!telegramUserId) throw new Error('mtproto_identity_missing');
      const user = me as unknown as { username?: string; firstName?: string; lastName?: string };
      return {
        telegramUserId,
        ...(user.username ? { username: user.username } : {}),
        displayName: [user.firstName, user.lastName].filter(Boolean).join(' ') || undefined,
      };
    },
    async subscribe(handler) {
      // teleproto does not await event callbacks. Serialize the async handler
      // to preserve pts order and consume rejected promises at this boundary.
      let pending = Promise.resolve();
      const callback = (event: TeleprotoMessageEvent) => {
        const message = toIncoming(event);
        if (message) pending = pending.then(() => handler(message)).catch(() => {});
      };
      const newMessage = new NewMessage({ incoming: true });
      const editedMessage = new EditedMessage({ incoming: true });
      const registrations = [{ callback, event: newMessage }, { callback, event: editedMessage }];
      for (const registration of registrations) {
        handlers.add(registration);
        client.addEventHandler(registration.callback, registration.event);
      }
      return () => {
        for (const registration of registrations) {
          handlers.delete(registration);
          client.removeEventHandler(registration.callback, registration.event);
        }
      };
    },
    async disconnect() {
      for (const registration of handlers) client.removeEventHandler(registration.callback, registration.event);
      handlers.clear();
      await client.disconnect();
    },
  };
}
