import test from 'node:test';
import assert from 'node:assert/strict';
import { withTimeout } from './gemini.ts';

test('withTimeout resolves fast operations and rejects stalled operations cleanly', async () => {
  const fast = await withTimeout(async () => 'ok', 500, 'fast_op');
  assert.equal(fast, 'ok');

  await assert.rejects(
    () =>
      withTimeout(
        () => new Promise((resolve) => setTimeout(() => resolve('late'), 500)),
        30,
        'slow_op',
      ),
    /slow_op timed out after 30ms/,
  );
});
