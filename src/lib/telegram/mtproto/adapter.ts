import type { IngestInput, MessageInput } from '../../data/contracts';
import type { MtprotoIncomingMessage } from './client';

export function canonicalChannelId(channelId: string | number | bigint): string {
  const raw = String(channelId).trim();
  if (!/^-?\d+$/.test(raw)) throw new TypeError('telegram_channel_id_invalid');
  const id = raw.replace(/^-100/, '').replace(/^-/, '');
  if (!id || id === '0') throw new TypeError('telegram_channel_id_invalid');
  return `-100${id}`;
}

export type MtprotoSourceCheckpoint = {
  sourceId: string;
  activatedAt: Date;
  activationPts: number;
  channelPts: number | null;
};

export type MtprotoAdapted =
  | { kind: 'ignored'; reason: 'before_activation' | 'before_pts' | 'duplicate_pts' }
  | { kind: 'gap'; reason: 'missing_pts' | 'pts_gap'; expected: number; received: number | null }
  | { kind: 'message'; input: IngestInput; channelPts: number; source: { platform: 'telegram'; chatType: 'channel'; externalChatId: string } };

function validDate(value: Date) {
  return Number.isFinite(value.getTime()) && value.getTime() > 0;
}

/** Pure adapter. It never calls getHistory and keeps file_unique_id as an opaque reference only. */
export function adaptMtprotoMessage(message: MtprotoIncomingMessage, checkpoint: MtprotoSourceCheckpoint, collectionRunId: string, receivedAt = new Date()): MtprotoAdapted {
  const channelId = canonicalChannelId(message.channelId);
  if (!validDate(message.sourceDate) || message.sourceDate < checkpoint.activatedAt) return { kind: 'ignored', reason: 'before_activation' };
  if (!Number.isSafeInteger(message.channelPts)) {
    return { kind: 'gap', reason: 'missing_pts', expected: (checkpoint.channelPts ?? checkpoint.activationPts) + 1, received: null };
  }
  const channelPts = message.channelPts as number;
  if (channelPts <= checkpoint.activationPts || (checkpoint.channelPts !== null && channelPts <= checkpoint.channelPts)) {
    return { kind: 'ignored', reason: channelPts <= checkpoint.activationPts ? 'before_pts' : 'duplicate_pts' };
  }
  const previous = checkpoint.channelPts ?? checkpoint.activationPts;
  const expected = previous + (message.ptsCount ?? 1);
  if (channelPts !== expected) return { kind: 'gap', reason: 'pts_gap', expected, received: channelPts };
  if (!Number.isSafeInteger(message.messageId) || message.messageId <= 0) throw new TypeError('telegram_message_id_invalid');
  const normalized: MessageInput = {
    sourceId: checkpoint.sourceId,
    externalMessageId: String(message.messageId),
    sourceDate: message.sourceDate.toISOString(),
    receivedAt: receivedAt.toISOString(),
    text: message.text,
    media: message.media.map(item => ({ type: item.type, reference: item.fileUniqueId })),
    ...(message.editDate ? { editDate: message.editDate.toISOString() } : {}),
  };
  return { kind: 'message', channelPts, source: { platform: 'telegram', chatType: 'channel', externalChatId: channelId }, input: { message: normalized, collectionRunId, candidateRecords: [] } };
}

export const normalizeMtprotoMessage = adaptMtprotoMessage;
