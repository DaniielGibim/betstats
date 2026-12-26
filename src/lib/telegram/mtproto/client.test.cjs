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

const { toIncoming } = require('./client.ts');

function message(overrides = {}) {
  return {
    chatId: '-100123456',
    id: 42,
    date: 1766451600,
    message: 'tip ao vivo',
    ...overrides,
  };
}

test('toIncoming maps channel pts from a Teleproto NewMessage originalUpdate', () => {
  const incoming = toIncoming({
    message: message(),
    originalUpdate: { pts: 901, ptsCount: 1 },
  });

  assert.equal(incoming.channelPts, 901);
  assert.equal(incoming.ptsCount, 1);
  assert.equal(incoming.messageId, 42);
});

test('toIncoming maps channel pts from a Teleproto EditedMessage originalUpdate', () => {
  const incoming = toIncoming({
    message: message({ editDate: 1766451660, text: 'tip editada' }),
    originalUpdate: { pts: 902, ptsCount: 2 },
  });

  assert.equal(incoming.channelPts, 902);
  assert.equal(incoming.ptsCount, 2);
  assert.equal(incoming.editDate.toISOString(), '2025-12-23T01:01:00.000Z');
  assert.equal(incoming.text, 'tip editada');
});

test('toIncoming leaves pts absent when Teleproto has no originalUpdate cursor', () => {
  const incoming = toIncoming({ message: message() });

  assert.equal(Object.hasOwn(incoming, 'channelPts'), false);
  assert.equal(Object.hasOwn(incoming, 'ptsCount'), false);
});
