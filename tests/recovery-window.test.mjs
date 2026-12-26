import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inRecoveryWindow } from '../runtime/recovery-window.mjs';

test('returns true for timestamps within a valid recovery window', () => {
  assert.strictEqual(inRecoveryWindow(2, 1, 2), true);
  assert.strictEqual(inRecoveryWindow(1, 0, 300000), true);
  assert.strictEqual(inRecoveryWindow(2, 1, 3), true);
  assert.strictEqual(inRecoveryWindow(1, 0, 1), true);
  assert.strictEqual(inRecoveryWindow(150000, 0, 300000), true);
  assert.strictEqual(inRecoveryWindow(1700000150000, 1700000000000, 1700000300000), true);
});

test('excludes the left boundary and validates adjacent values', () => {
  assert.strictEqual(inRecoveryWindow(1, 1, 2), false);
  assert.strictEqual(inRecoveryWindow(0, 1, 2), false);
  assert.strictEqual(inRecoveryWindow(2, 1, 3), true);
  assert.strictEqual(inRecoveryWindow(0, 0, 1), false);
  assert.strictEqual(inRecoveryWindow(1, 0, 2), true);
  assert.strictEqual(inRecoveryWindow(1699999999999, 1700000000000, 1700000005000), false);
  assert.strictEqual(inRecoveryWindow(1700000000000, 1700000000000, 1700000005000), false);
  assert.strictEqual(inRecoveryWindow(1700000000001, 1700000000000, 1700000005000), true);
});

test('includes the right boundary and rejects timestamps past it', () => {
  assert.strictEqual(inRecoveryWindow(2, 1, 2), true);
  assert.strictEqual(inRecoveryWindow(3, 1, 2), false);
  assert.strictEqual(inRecoveryWindow(999, 500, 1000), true);
  assert.strictEqual(inRecoveryWindow(1000, 500, 1000), true);
  assert.strictEqual(inRecoveryWindow(1001, 500, 1000), false);
  assert.strictEqual(inRecoveryWindow(300000, 0, 300000), true);
  assert.strictEqual(inRecoveryWindow(300001, 0, 300000), false);
  assert.strictEqual(inRecoveryWindow(1700000300000, 1700000000000, 1700000300000), true);
  assert.strictEqual(inRecoveryWindow(1700000300001, 1700000000000, 1700000300000), false);
});

test('enforces the five-minute maximum window duration', () => {
  assert.strictEqual(inRecoveryWindow(1, 0, 300000), true);
  assert.strictEqual(inRecoveryWindow(1, 0, 300001), false);
  assert.strictEqual(inRecoveryWindow(299999, 0, 299999), true);
  assert.strictEqual(inRecoveryWindow(300000, 0, 300000), true);
  assert.strictEqual(inRecoveryWindow(300000, 0, 300001), false);
  assert.strictEqual(inRecoveryWindow(300001, 0, 300001), false);
  assert.strictEqual(inRecoveryWindow(5001, 5000, 305000), true);
  assert.strictEqual(inRecoveryWindow(305000, 5000, 305000), true);
  assert.strictEqual(inRecoveryWindow(5001, 5000, 305001), false);
  assert.strictEqual(inRecoveryWindow(1700000100000, 1700000000000, 1700000300000), true);
  assert.strictEqual(inRecoveryWindow(1700000100000, 1700000000000, 1700000300001), false);
  assert.strictEqual(inRecoveryWindow(1700000100000, 1700000000000, 1700000600000), false);
  assert.strictEqual(inRecoveryWindow(1, 0, Number.MAX_SAFE_INTEGER), false);
});

test('rejects zero-width and reversed windows', () => {
  assert.strictEqual(inRecoveryWindow(0, 0, 0), false);
  assert.strictEqual(inRecoveryWindow(1, 1, 1), false);
  assert.strictEqual(inRecoveryWindow(500, 500, 500), false);
  assert.strictEqual(inRecoveryWindow(499, 500, 500), false);
  assert.strictEqual(inRecoveryWindow(501, 500, 500), false);
  assert.strictEqual(inRecoveryWindow(2, 3, 1), false);
  assert.strictEqual(inRecoveryWindow(1, 2, 1), false);
  assert.strictEqual(inRecoveryWindow(2, 2, 1), false);
  assert.strictEqual(inRecoveryWindow(3, 5, 2), false);
  assert.strictEqual(inRecoveryWindow(100, 500000, 100000), false);
});

test('treats negative zero as zero and enforces safe integer upper bounds', () => {
  assert.strictEqual(inRecoveryWindow(1, -0, 2), true);
  assert.strictEqual(inRecoveryWindow(1, -0, 300000), true);
  assert.strictEqual(inRecoveryWindow(300000, -0, 300000), true);
  assert.strictEqual(inRecoveryWindow(1, -0, 300001), false);
  assert.strictEqual(inRecoveryWindow(0, -0, 1), false);
  assert.strictEqual(inRecoveryWindow(-0, 0, 1), false);
  assert.strictEqual(inRecoveryWindow(-0, -0, 1), false);
  assert.strictEqual(inRecoveryWindow(-0, -0, -0), false);

  const maxSafe = Number.MAX_SAFE_INTEGER;
  const firstUnsafe = 2 ** 53;

  assert.strictEqual(inRecoveryWindow(maxSafe, maxSafe - 1, maxSafe), true);
  assert.strictEqual(inRecoveryWindow(maxSafe, maxSafe - 300000, maxSafe), true);
  assert.strictEqual(inRecoveryWindow(maxSafe - 299999, maxSafe - 300000, maxSafe), true);
  assert.strictEqual(inRecoveryWindow(maxSafe - 300000, maxSafe - 300000, maxSafe), false);
  assert.strictEqual(inRecoveryWindow(maxSafe, maxSafe - 300001, maxSafe), false);
  assert.strictEqual(inRecoveryWindow(maxSafe, 0, maxSafe), false);
  assert.strictEqual(inRecoveryWindow(maxSafe, maxSafe - 10, firstUnsafe), false);
  assert.strictEqual(inRecoveryWindow(firstUnsafe, maxSafe, firstUnsafe + 2), false);
  assert.strictEqual(inRecoveryWindow(firstUnsafe + 2, firstUnsafe, firstUnsafe + 4), false);
});

test('rejects negative numbers, non-integers, NaN, and infinities at every position', () => {
  assert.strictEqual(inRecoveryWindow(-1, 0, 2), false);
  assert.strictEqual(inRecoveryWindow(0, -1, 2), false);
  assert.strictEqual(inRecoveryWindow(1, -1, 2), false);
  assert.strictEqual(inRecoveryWindow(1, 0, -1), false);
  assert.strictEqual(inRecoveryWindow(-1, -2, -1), false);
  assert.strictEqual(
    inRecoveryWindow(
      Number.MIN_SAFE_INTEGER + 1,
      Number.MIN_SAFE_INTEGER,
      Number.MIN_SAFE_INTEGER + 2,
    ),
    false,
  );

  assert.strictEqual(inRecoveryWindow(1.5, 1, 2), false);
  assert.strictEqual(inRecoveryWindow(2, 1.5, 3), false);
  assert.strictEqual(inRecoveryWindow(2, 1, 2.5), false);
  assert.strictEqual(inRecoveryWindow(1.5, 0.5, 2.5), false);
  assert.strictEqual(inRecoveryWindow(Number.EPSILON, 0, 1), false);

  assert.strictEqual(inRecoveryWindow(Number.NaN, 1, 2), false);
  assert.strictEqual(inRecoveryWindow(2, Number.NaN, 3), false);
  assert.strictEqual(inRecoveryWindow(2, 1, Number.NaN), false);
  assert.strictEqual(inRecoveryWindow(Number.POSITIVE_INFINITY, 1, Number.POSITIVE_INFINITY), false);
  assert.strictEqual(inRecoveryWindow(2, 1, Number.POSITIVE_INFINITY), false);
  assert.strictEqual(inRecoveryWindow(2, Number.NEGATIVE_INFINITY, 3), false);
  assert.strictEqual(inRecoveryWindow(Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, 2), false);
});

test('handles missing arguments and ignores extra arguments', () => {
  assert.strictEqual(inRecoveryWindow(), false);
  assert.strictEqual(inRecoveryWindow(2), false);
  assert.strictEqual(inRecoveryWindow(2, 1), false);
  assert.strictEqual(inRecoveryWindow(undefined, 1, 2), false);
  assert.strictEqual(inRecoveryWindow(2, undefined, 2), false);
  assert.strictEqual(inRecoveryWindow(2, 1, undefined), false);

  let extraCoercions = 0;
  const extraHostile = {
    [Symbol.toPrimitive]() {
      extraCoercions += 1;
      throw new TypeError('extra argument should not be coerced');
    },
  };

  assert.strictEqual(inRecoveryWindow(2, 1, 2, 999), true);
  assert.strictEqual(inRecoveryWindow(2, 1, 2, 'extra', null, Number.NaN), true);
  assert.strictEqual(inRecoveryWindow(2, 1, 2, extraHostile), true);
  assert.strictEqual(extraCoercions, 0);
  assert.strictEqual(inRecoveryWindow(1, 1, 2, 2), false);
});

test('rejects non-number types at every position without implicit coercion', () => {
  const zeroCoercibles = [false, null, '', '0', ' 0 ', [], [0], 0n, new Number(0), new Date(0)];
  for (const value of zeroCoercibles) {
    assert.strictEqual(inRecoveryWindow(value, 0, 2), false);
    assert.strictEqual(inRecoveryWindow(1, value, 2), false);
    assert.strictEqual(inRecoveryWindow(1, 0, value), false);
  }

  const oneCoercibles = [true, '1', ' 1 ', [1], 1n, new Number(1), new Date(1)];
  for (const value of oneCoercibles) {
    assert.strictEqual(inRecoveryWindow(value, 0, 2), false);
    assert.strictEqual(inRecoveryWindow(2, value, 3), false);
    assert.strictEqual(inRecoveryWindow(1, 0, value), false);
  }

  const twoCoercibles = ['2', '0x2', 2n, [2], new Number(2), new Date(2)];
  for (const value of twoCoercibles) {
    assert.strictEqual(inRecoveryWindow(value, 1, 3), false);
    assert.strictEqual(inRecoveryWindow(3, value, 4), false);
    assert.strictEqual(inRecoveryWindow(2, 1, value), false);
  }

  const otherInvalid = [
    undefined,
    'abc',
    Symbol('timestamp'),
    {},
    Object.create(null),
    () => 2,
    /2/,
    new Map(),
    new Set(),
  ];
  for (const value of otherInvalid) {
    assert.strictEqual(inRecoveryWindow(value, 1, 3), false);
    assert.strictEqual(inRecoveryWindow(3, value, 4), false);
    assert.strictEqual(inRecoveryWindow(2, 1, value), false);
  }

  assert.strictEqual(inRecoveryWindow('2', '1', '2'), false);
  assert.strictEqual(inRecoveryWindow(2n, 1n, 2n), false);
  assert.strictEqual(inRecoveryWindow(true, false, true), false);
  assert.strictEqual(inRecoveryWindow(new Number(2), new Number(1), new Number(2)), false);
  assert.strictEqual(inRecoveryWindow(new Date(2), new Date(1), new Date(2)), false);
});

test('does not throw or invoke conversion hooks on hostile objects at any position', () => {
  let invocations = 0;

  const hostileObjects = [
    {
      [Symbol.toPrimitive]() {
        invocations += 1;
        return 2;
      },
    },
    {
      valueOf() {
        invocations += 1;
        return 2;
      },
    },
    {
      toString() {
        invocations += 1;
        return '2';
      },
    },
    {
      [Symbol.toPrimitive]() {
        invocations += 1;
        throw new TypeError('toPrimitive error');
      },
    },
    {
      valueOf() {
        invocations += 1;
        throw new TypeError('valueOf error');
      },
    },
    {
      toString() {
        invocations += 1;
        throw new TypeError('toString error');
      },
    },
    Object.create(null),
    Symbol('no-coercion'),
    new Proxy(
      {},
      {
        get() {
          invocations += 1;
          throw new TypeError('proxy get error');
        },
      },
    ),
  ];

  for (const value of hostileObjects) {
    assert.strictEqual(inRecoveryWindow(value, 1, 3), false);
    assert.strictEqual(inRecoveryWindow(3, value, 4), false);
    assert.strictEqual(inRecoveryWindow(2, 1, value), false);
  }

  assert.strictEqual(
    inRecoveryWindow(hostileObjects[3], hostileObjects[4], hostileObjects[5]),
    false,
  );
  assert.strictEqual(invocations, 0);
});
