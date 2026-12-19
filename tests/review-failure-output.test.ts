import { expect, test } from 'bun:test';
import { UserError } from '../src/commands/output.ts';
import { reviewPassFailure } from '../src/commands/reviewRun.ts';

test('automatic review failures retain primary and secondary identities in both layouts', () => {
  const error = new UserError('The reviewed input changed.', 1, {
    code: 'CONTEXT_REVIEW_INPUT_MISMATCH',
    stage: 'context.review.input',
  });
  error.secondaryErrors = [
    { code: 'CONTEXT_FILE_CLOSE_FAILED', stage: 'context.input.close' },
  ];
  const failed = reviewPassFailure('standards-1', 'Standards', error);
  expect(failed).toMatchObject({
    slot: 'standards-1',
    label: 'Standards',
    errorCode: 'CONTEXT_REVIEW_INPUT_MISMATCH',
    stage: 'context.review.input',
    secondaryErrors: error.secondaryErrors,
  });
  expect(failed.text).toContain('CONTEXT_REVIEW_INPUT_MISMATCH at context.review.input');
  expect(failed.text).toContain('CONTEXT_FILE_CLOSE_FAILED at context.input.close');
});
