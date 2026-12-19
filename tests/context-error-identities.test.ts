import { expect, test } from 'bun:test';
import { errorEnvelope, errorText, UserError } from '../src/commands/output.ts';

test('plain output retains primary and secondary error identities', () => {
  const error = new UserError('Context evidence is unavailable.', 1, {
    code: 'CONTEXT_FILE_READ_FAILED',
    stage: 'context.input.open',
  });
  error.secondaryErrors = [
    { code: 'CONTEXT_FILE_CLOSE_FAILED', stage: 'context.input.close' },
  ];
  const text = errorText(error);
  expect(text).toContain('CONTEXT_FILE_READ_FAILED');
  expect(text).toContain('context.input.open');
  expect(text).toContain('CONTEXT_FILE_CLOSE_FAILED');
  expect(text).toContain('context.input.close');
  expect(errorEnvelope(error)).toMatchObject({
    errorCode: 'CONTEXT_FILE_READ_FAILED',
    stage: 'context.input.open',
    secondaryErrors: [
      { code: 'CONTEXT_FILE_CLOSE_FAILED', stage: 'context.input.close' },
    ],
  });
});

test('plain output retains readiness failures and legacy messages', () => {
  expect(
    errorText(
      new UserError('The reviewed context does not match this render.', 1, {
        code: 'CONTEXT_REVIEW_MISMATCH',
        stage: 'context.review.freshness',
      }),
    ),
  ).toContain('CONTEXT_REVIEW_MISMATCH at context.review.freshness');
  expect(errorText(new Error('Legacy error.'))).toBe('Legacy error.');
});
