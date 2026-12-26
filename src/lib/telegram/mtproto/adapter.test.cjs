/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const ts = require('typescript');

if (!require.extensions['.ts']) {
  require.extensions['.ts'] = (mod, file) => mod._compile(
    ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText,
    file,
  );
}

const { canonicalChannelId, adaptMtprotoMessage, normalizeMtprotoMessage } = require('./adapter.ts');

test('canonicalChannelId normalizes numeric IDs to -100<id> without relying on @username', () => {
  assert.equal(canonicalChannelId('123456789'), '-100123456789');
  assert.equal(canonicalChannelId('-123456789'), '-100123456789');
  assert.equal(canonicalChannelId('-100123456789'), '-100123456789');
  assert.equal(canonicalChannelId(987654321n), '-100987654321');
  assert.equal(canonicalChannelId(' 42 '), '-10042');

  for (const invalid of ['', '0', '-0', '@betstats_laboratorio', 'channel_abc', '-100']) {
    assert.throws(() => canonicalChannelId(invalid), { name: 'TypeError', message: 'telegram_channel_id_invalid' });
  }
});

test('adaptMtprotoMessage enforces activatedAt and activationPts cutoffs and discards old backlog', () => {
  const activatedAt = new Date('2026-12-23T01:00:00.000Z');
  const checkpoint = {
    sourceId: 'src-1',
    activatedAt,
    activationPts: 100,
    channelPts: null,
  };

  // Message before activatedAt is discarded as backlog even if pts is higher.
  const beforeActivation = adaptMtprotoMessage({
    channelId: '555001',
    messageId: 10,
    sourceDate: new Date('2026-12-23T00:59:59.000Z'),
    text: 'backlog antigo',
    media: [],
    channelPts: 101,
  }, checkpoint, 'run-1');
  assert.deepEqual(beforeActivation, { kind: 'ignored', reason: 'before_activation' });

  // Message with invalid/epoch date is discarded as before_activation.
  const invalidDate = adaptMtprotoMessage({
    channelId: '555001',
    messageId: 11,
    sourceDate: new Date(0),
    text: 'data zero',
    media: [],
    channelPts: 101,
  }, checkpoint, 'run-1');
  assert.deepEqual(invalidDate, { kind: 'ignored', reason: 'before_activation' });

  // Message at or below activationPts is discarded as before_pts.
  const atActivationPts = adaptMtprotoMessage({
    channelId: '555001',
    messageId: 12,
    sourceDate: activatedAt,
    text: 'backlog pts igual',
    media: [],
    channelPts: 100,
  }, checkpoint, 'run-1');
  assert.deepEqual(atActivationPts, { kind: 'ignored', reason: 'before_pts' });

  // Already processed pts above activationPts is ignored as duplicate_pts.
  const duplicatePts = adaptMtprotoMessage({
    channelId: '555001',
    messageId: 13,
    sourceDate: new Date('2026-12-23T01:01:00.000Z'),
    text: 'duplicado',
    media: [],
    channelPts: 105,
  }, { ...checkpoint, channelPts: 105 }, 'run-1');
  assert.deepEqual(duplicatePts, { kind: 'ignored', reason: 'duplicate_pts' });
});

test('adaptMtprotoMessage maps edits preserving sourceDate and keeps only opaque media metadata', () => {
  const activatedAt = new Date('2026-12-23T01:00:00.000Z');
  const sourceDate = new Date('2026-12-23T01:02:00.000Z');
  const editDate = new Date('2026-12-23T01:03:30.000Z');
  const receivedAt = new Date('2026-12-23T01:03:31.000Z');
  const checkpoint = {
    sourceId: 'src-1',
    activatedAt,
    activationPts: 100,
    channelPts: 101,
  };

  const adapted = normalizeMtprotoMessage({
    channelId: '-100999888',
    messageId: 42,
    sourceDate,
    editDate,
    text: 'entrada atualizada green',
    media: [{ type: 'messagemediadocument', fileUniqueId: 'doc-opaque-99' }],
    channelPts: 102,
    ptsCount: 1,
  }, checkpoint, 'run-2', receivedAt);

  assert.equal(adapted.kind, 'message');
  assert.equal(adapted.channelPts, 102);
  assert.deepEqual(adapted.source, {
    platform: 'telegram',
    chatType: 'channel',
    externalChatId: '-100999888',
  });
  assert.deepEqual(adapted.input, {
    collectionRunId: 'run-2',
    candidateRecords: [],
    message: {
      sourceId: 'src-1',
      externalMessageId: '42',
      sourceDate: sourceDate.toISOString(),
      editDate: editDate.toISOString(),
      receivedAt: receivedAt.toISOString(),
      text: 'entrada atualizada green',
      media: [{ type: 'messagemediadocument', reference: 'doc-opaque-99' }],
    },
  });
  // Ensure no download helpers or raw file_id/accessHash fields exist on normalized media.
  assert.deepEqual(Object.keys(adapted.input.message.media[0]).sort(), ['reference', 'type']);
});

test('adaptMtprotoMessage detects missing pts and pts gaps safely without invoking getHistory', () => {
  const activatedAt = new Date('2026-12-23T01:00:00.000Z');
  const baseMessage = {
    channelId: '777',
    messageId: 20,
    sourceDate: new Date('2026-12-23T01:05:00.000Z'),
    text: 'tip',
    media: [],
  };

  const missingPts = adaptMtprotoMessage(baseMessage, {
    sourceId: 'src-1',
    activatedAt,
    activationPts: 50,
    channelPts: 55,
  }, 'run-1');
  assert.deepEqual(missingPts, {
    kind: 'gap',
    reason: 'missing_pts',
    expected: 56,
    received: null,
  });

  const ptsGap = adaptMtprotoMessage({ ...baseMessage, channelPts: 58, ptsCount: 1 }, {
    sourceId: 'src-1',
    activatedAt,
    activationPts: 50,
    channelPts: 55,
  }, 'run-1');
  assert.deepEqual(ptsGap, {
    kind: 'gap',
    reason: 'pts_gap',
    expected: 56,
    received: 58,
  });

  // Multi-pts update matching previous + ptsCount is accepted cleanly.
  const contiguousMulti = adaptMtprotoMessage({ ...baseMessage, channelPts: 57, ptsCount: 2 }, {
    sourceId: 'src-1',
    activatedAt,
    activationPts: 50,
    channelPts: 55,
  }, 'run-1');
  assert.equal(contiguousMulti.kind, 'message');
  assert.equal(contiguousMulti.channelPts, 57);

  // Invalid message ID fails cleanly.
  assert.throws(() => adaptMtprotoMessage({ ...baseMessage, messageId: 0, channelPts: 56 }, {
    sourceId: 'src-1',
    activatedAt,
    activationPts: 50,
    channelPts: 55,
  }, 'run-1'), { name: 'TypeError', message: 'telegram_message_id_invalid' });
});
