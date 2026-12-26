import { NextRequest } from 'next/server';
import { handle, json, requireUser } from '@/lib/auth/http';
import { classifyRecords } from '@/lib/data/classification';
import { prisma } from '@/lib/prisma';

export const runtime = 'nodejs';

const MAX_COLLECTED_MESSAGES = 50;

function parseFlags(flagsJson: string | null): string[] {
  if (!flagsJson) return [];
  try {
    const parsed: unknown = JSON.parse(flagsJson);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

export async function GET(request: NextRequest) {
  return handle(async () => {
    const user = await requireUser(request);

    const [accountRows, sourceAuthRows] = await Promise.all([
      prisma.telegramClientAccount.findMany({
        where: { ownerUserId: user.id },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          telegramUserId: true,
          usernameSnapshot: true,
          displayNameSnapshot: true,
          status: true,
          authorizedAt: true,
          sourceAuths: {
            select: {
              status: true,
              dataSource: { select: { active: true, removedAt: true } },
            },
          },
        },
      }),
      prisma.telegramClientSourceAuth.findMany({
        where: {
          clientAccount: { ownerUserId: user.id },
          dataSource: {
            ownerUserId: user.id,
            platform: 'telegram',
            chatType: 'channel',
            removedAt: null,
          },
        },
        orderBy: { createdAt: 'desc' },
        select: {
          clientAccountId: true,
          status: true,
          activatedAt: true,
          channelPts: true,
          dataSource: {
            select: {
              id: true,
              titleSnapshot: true,
              externalChatId: true,
              active: true,
              activatedAt: true,
            },
          },
        },
      }),
    ]);

    const accounts = accountRows.map(account => ({
      id: account.id,
      telegramUserId: account.telegramUserId,
      username: account.usernameSnapshot,
      displayName: account.displayNameSnapshot,
      status: account.status,
      authorizedAt: account.authorizedAt?.toISOString() ?? null,
      activeSources: account.sourceAuths.filter(
        auth => auth.status === 'active' && auth.dataSource.active && !auth.dataSource.removedAt,
      ).length,
    }));

    const sources = sourceAuthRows.map(row => ({
      id: row.dataSource.id,
      title: row.dataSource.titleSnapshot ?? row.dataSource.externalChatId,
      externalChatId: row.dataSource.externalChatId,
      active: row.dataSource.active,
      authStatus: row.status,
      activatedAt: (row.activatedAt ?? row.dataSource.activatedAt)?.toISOString() ?? null,
      channelPts: row.channelPts,
      clientAccountId: row.clientAccountId,
    }));

    const sourceIds = [...new Set(sources.map(source => source.id))];
    const sourceTitleById = new Map(sources.map(source => [source.id, source.title]));

    const grouped = sourceIds.length
      ? await prisma.sourceMessage.groupBy({
          by: ['dataSourceId', 'externalMessageId'],
          where: {
            dataSourceId: { in: sourceIds },
            dataSource: { ownerUserId: user.id, removedAt: null },
          },
          _max: { sourceDate: true, collectedAt: true },
          _count: { _all: true },
          orderBy: [{ _max: { sourceDate: 'desc' } }, { _max: { collectedAt: 'desc' } }],
          take: MAX_COLLECTED_MESSAGES,
        })
      : [];

    const revisionRows = grouped.length
      ? await prisma.sourceMessage.findMany({
          where: {
            OR: grouped.map(item => ({
              dataSourceId: item.dataSourceId,
              externalMessageId: item.externalMessageId,
            })),
          },
          orderBy: { revision: 'desc' },
          select: {
            id: true,
            dataSourceId: true,
            externalMessageId: true,
            revision: true,
            sourceDate: true,
            collectedAt: true,
            rawText: true,
            normalizedText: true,
            editState: true,
            classifications: {
              orderBy: { classifiedAt: 'desc' },
              take: 1,
              select: {
                category: true,
                confidence: true,
                justification: true,
                reviewRequired: true,
                flagsJson: true,
              },
            },
          },
        })
      : [];

    const revisionsByMessage = new Map<string, typeof revisionRows>();
    for (const row of revisionRows) {
      const key = `${row.dataSourceId}\0${row.externalMessageId}`;
      const list = revisionsByMessage.get(key);
      if (list) list.push(row);
      else revisionsByMessage.set(key, [row]);
    }

    const messages = grouped.flatMap(group => {
      const rows = revisionsByMessage.get(`${group.dataSourceId}\0${group.externalMessageId}`);
      if (!rows?.length) return [];
      const current = rows.find(row => row.editState !== 'quarantined') ?? rows[0];
      const text = current.rawText ?? current.normalizedText ?? '';
      const stored = current.classifications[0];
      const classification = stored
        ? {
            category: stored.category,
            confidence: stored.confidence,
            justification: stored.justification ?? '',
            review: stored.reviewRequired,
            flags: parseFlags(stored.flagsJson),
          }
        : (() => {
            const [computed] = classifyRecords(
              text.trim() ? [{ recordKey: current.id, evidenceText: text }] : [],
            );
            return {
              category: computed.category,
              confidence: computed.confidence,
              justification: computed.justification,
              review: computed.review,
              flags: computed.flags,
            };
          })();

      return [{
        id: current.id,
        sourceId: current.dataSourceId,
        sourceTitle: sourceTitleById.get(current.dataSourceId) ?? current.dataSourceId,
        externalMessageId: current.externalMessageId,
        sourceDate: current.sourceDate.toISOString(),
        receivedAt: current.collectedAt.toISOString(),
        text,
        revisionCount: group._count._all,
        classification,
      }];
    });

    return json({ accounts, sources, messages });
  });
}
