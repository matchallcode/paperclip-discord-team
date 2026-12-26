import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isRetryableStatus } from '../src/is-retryable-status.mjs';

test('returns true for all retryable status codes', () => {
  assert.strictEqual(isRetryableStatus(429), true);
  assert.strictEqual(isRetryableStatus(500), true);
  assert.strictEqual(isRetryableStatus(502), true);
  assert.strictEqual(isRetryableStatus(503), true);
  assert.strictEqual(isRetryableStatus(504), true);
});

test('returns false for non-retryable status codes', () => {
  assert.strictEqual(isRetryableStatus(200), false);
  assert.strictEqual(isRetryableStatus(204), false);
  assert.strictEqual(isRetryableStatus(400), false);
  assert.strictEqual(isRetryableStatus(404), false);
  assert.strictEqual(isRetryableStatus(408), false);
  assert.strictEqual(isRetryableStatus(501), false);
  assert.strictEqual(isRetryableStatus(505), false);
});

test('returns false for invalid and non-primitive types', () => {
  assert.strictEqual(isRetryableStatus('429'), false);
  assert.strictEqual(isRetryableStatus('500'), false);
  assert.strictEqual(isRetryableStatus('503'), false);
  assert.strictEqual(isRetryableStatus(null), false);
  assert.strictEqual(isRetryableStatus(undefined), false);
  assert.strictEqual(isRetryableStatus(new Number(429)), false);
  assert.strictEqual(isRetryableStatus(new Number(500)), false);
  assert.strictEqual(isRetryableStatus(Object(503)), false);
  assert.strictEqual(isRetryableStatus(true), false);
  assert.strictEqual(isRetryableStatus(false), false);
  assert.strictEqual(isRetryableStatus(429n), false);
  assert.strictEqual(isRetryableStatus([429]), false);
  assert.strictEqual(isRetryableStatus({ status: 429 }), false);
  assert.strictEqual(isRetryableStatus({ valueOf: () => 429 }), false);
  assert.strictEqual(isRetryableStatus(Object.create(null)), false);
});

test('returns false for boundary and non-integer values', () => {
  assert.strictEqual(isRetryableStatus(), false);
  assert.strictEqual(isRetryableStatus(Number.NaN), false);
  assert.strictEqual(isRetryableStatus(Number.POSITIVE_INFINITY), false);
  assert.strictEqual(isRetryableStatus(Number.NEGATIVE_INFINITY), false);
  assert.strictEqual(isRetryableStatus(429.1), false);
  assert.strictEqual(isRetryableStatus(500.5), false);
  assert.strictEqual(isRetryableStatus(428), false);
  assert.strictEqual(isRetryableStatus(430), false);
  assert.strictEqual(isRetryableStatus(499), false);
  assert.strictEqual(isRetryableStatus(0), false);
  assert.strictEqual(isRetryableStatus(-0), false);
  assert.strictEqual(isRetryableStatus(-429), false);
  assert.strictEqual(isRetryableStatus(Number.MAX_SAFE_INTEGER), false);
  assert.strictEqual(isRetryableStatus(Number.MIN_SAFE_INTEGER), false);
});

test('does not throw or coerce arbitrary inputs', () => {
  let valueOfCalls = 0;
  let toStringCalls = 0;
  const uncoercible = {
    valueOf() {
      valueOfCalls += 1;
      throw new Error('Unexpected valueOf call');
    },
    toString() {
      toStringCalls += 1;
      throw new Error('Unexpected toString call');
    },
  };
  const frozenInput = Object.freeze({ status: 429 });

  let objectResult;
  assert.doesNotThrow(() => {
    objectResult = isRetryableStatus(uncoercible);
  });
  assert.strictEqual(objectResult, false);
  assert.strictEqual(valueOfCalls, 0);
  assert.strictEqual(toStringCalls, 0);

  let frozenResult;
  assert.doesNotThrow(() => {
    frozenResult = isRetryableStatus(frozenInput);
  });
  assert.strictEqual(frozenResult, false);
  assert.deepStrictEqual(frozenInput, { status: 429 });

  let symbolResult;
  assert.doesNotThrow(() => {
    symbolResult = isRetryableStatus(Symbol('429'));
  });
  assert.strictEqual(symbolResult, false);
});
