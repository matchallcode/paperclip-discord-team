import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canRequestMerge } from '../src/pr-readiness.ts';

interface ReviewRecord {
  reviewer: unknown;
  commit: unknown;
  status: unknown;
}

const VALID_HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);
const MIXED_HEX_HEAD = '0123456789abcdef0123456789abcdef01234567';

function makeReview(
  reviewer: unknown,
  commit: unknown = VALID_HEAD,
  status: unknown = 'PASS',
): ReviewRecord {
  return { reviewer, commit, status };
}

function makeValidReviews(commit: string = VALID_HEAD): [ReviewRecord, ReviewRecord] {
  return [
    makeReview('codex', commit, 'PASS'),
    makeReview('antigravity', commit, 'PASS'),
  ];
}

function makeThrowingFieldReview(
  field: 'reviewer' | 'commit' | 'status',
  base: ReviewRecord,
): ReviewRecord {
  const record: ReviewRecord = { ...base };
  Object.defineProperty(record, field, {
    enumerable: true,
    get(): never {
      throw new Error(`failed reading ${field}`);
    },
  });
  return record;
}

test('returns true for valid lowercase 40-char hex head, both PASS reviews, and testsPassed true', () => {
  assert.equal(canRequestMerge(VALID_HEAD, makeValidReviews(), true), true);

  assert.equal(
    canRequestMerge(
      VALID_HEAD,
      [makeReview('antigravity'), makeReview('codex')],
      true,
    ),
    true,
  );

  assert.equal(
    canRequestMerge(MIXED_HEX_HEAD, makeValidReviews(MIXED_HEX_HEAD), true),
    true,
  );
});

test('returns false for empty, malformed, or non-string head values', () => {
  const throwingHead = {
    toString(): never {
      throw new Error('failed converting head');
    },
  };

  const invalidHeads: unknown[] = [
    '',
    null,
    undefined,
    123,
    true,
    {},
    [],
    'a'.repeat(39),
    'a'.repeat(41),
    'A'.repeat(40),
    `${'a'.repeat(39)}A`,
    'g'.repeat(40),
    `${'a'.repeat(39)} `,
    ` ${VALID_HEAD}`,
    `${VALID_HEAD}\n`,
    new String(VALID_HEAD),
    throwingHead,
  ];

  for (const head of invalidHeads) {
    assert.equal(canRequestMerge(head, makeValidReviews(), true), false);
    assert.equal(
      canRequestMerge(
        head,
        [makeReview('codex', head, 'PASS'), makeReview('antigravity', head, 'PASS')],
        true,
      ),
      false,
    );
  }
});

test('returns false when testsPassed is not strictly boolean true', () => {
  const invalidFlags: unknown[] = [
    false,
    null,
    undefined,
    1,
    0,
    'true',
    '',
    {},
    [],
    new Boolean(true),
  ];

  for (const flag of invalidFlags) {
    assert.equal(canRequestMerge(VALID_HEAD, makeValidReviews(), flag), false);
  }
});

test('returns false when reviews is missing, empty, incomplete, or not an array', () => {
  const sparseOne = new Array<unknown>(2);
  sparseOne[0] = makeReview('codex');
  const sparseEmpty = new Array<unknown>(2);
  const arrayLike = {
    0: makeReview('codex'),
    1: makeReview('antigravity'),
    length: 2,
  };

  const invalidReviewInputs: unknown[] = [
    null,
    undefined,
    '',
    42,
    true,
    {},
    arrayLike,
    new Set(makeValidReviews()),
    [],
    [makeReview('codex')],
    [makeReview('antigravity')],
    sparseOne,
    sparseEmpty,
    [makeReview('codex'), null],
    [undefined, makeReview('antigravity')],
    [makeReview('codex'), 'PASS'],
  ];

  for (const reviews of invalidReviewInputs) {
    assert.equal(canRequestMerge(VALID_HEAD, reviews, true), false);
  }
});

test('returns false for duplicate, stale, extra, unknown reviewer, or non-PASS reviews', () => {
  const invalidReviewSets: unknown[] = [
    [makeReview('codex'), makeReview('codex')],
    [makeReview('antigravity'), makeReview('antigravity')],
    [makeReview('codex', OTHER_HEAD), makeReview('antigravity', VALID_HEAD)],
    [makeReview('codex', VALID_HEAD), makeReview('antigravity', OTHER_HEAD)],
    [makeReview('codex', OTHER_HEAD), makeReview('antigravity', OTHER_HEAD)],
    [makeReview('codex', 'A'.repeat(40)), makeReview('antigravity', VALID_HEAD)],
    [makeReview('codex', ''), makeReview('antigravity', VALID_HEAD)],
    [makeReview('codex', null), makeReview('antigravity', VALID_HEAD)],
    [
      makeReview('codex'),
      makeReview('antigravity'),
      makeReview('reviewer-extra'),
    ],
    [makeReview('codex'), makeReview('antigravity'), makeReview('codex')],
    [
      makeReview('codex'),
      makeReview('antigravity'),
      makeReview('codex', OTHER_HEAD),
    ],
    [makeReview('codex', VALID_HEAD, 'FAIL'), makeReview('antigravity')],
    [makeReview('codex'), makeReview('antigravity', VALID_HEAD, 'REJECT')],
    [makeReview('codex', VALID_HEAD, 'CHANGES_REQUESTED'), makeReview('antigravity')],
    [makeReview('codex', VALID_HEAD, 'pass'), makeReview('antigravity')],
    [makeReview('codex'), makeReview('antigravity', VALID_HEAD, 'PASS ')],
    [makeReview('codex', VALID_HEAD, ''), makeReview('antigravity')],
    [makeReview('codex', VALID_HEAD, null), makeReview('antigravity')],
    [makeReview('codex', VALID_HEAD, true), makeReview('antigravity')],
    [makeReview('CODEX'), makeReview('antigravity')],
    [makeReview('codex'), makeReview('ANTIGRAVITY')],
    [makeReview('codex '), makeReview('antigravity')],
    [makeReview('other'), makeReview('antigravity')],
    [makeReview(null), makeReview('antigravity')],
  ];

  for (const reviews of invalidReviewSets) {
    assert.equal(canRequestMerge(VALID_HEAD, reviews, true), false);
  }
});

test('preserves inputs without mutation and supports deeply frozen arguments', () => {
  const frozenReviews = Object.freeze([
    Object.freeze(makeReview('codex')),
    Object.freeze(makeReview('antigravity')),
  ]);
  assert.equal(canRequestMerge(VALID_HEAD, frozenReviews, true), true);

  const frozenInvalidReviews = Object.freeze([
    Object.freeze(makeReview('codex', OTHER_HEAD, 'PASS')),
    Object.freeze(makeReview('antigravity', VALID_HEAD, 'PASS')),
  ]);
  assert.equal(canRequestMerge(VALID_HEAD, frozenInvalidReviews, true), false);

  const mutableReviews = makeValidReviews();
  const snapshot = structuredClone(mutableReviews);
  assert.equal(canRequestMerge(VALID_HEAD, mutableReviews, true), true);
  assert.deepEqual(mutableReviews, snapshot);
});

test('returns false without throwing when accessing review arrays or properties throws', () => {
  const arrayThrowingAtZero: unknown[] = [null, makeReview('antigravity')];
  Object.defineProperty(arrayThrowingAtZero, 0, {
    enumerable: true,
    get(): never {
      throw new Error('failed reading index 0');
    },
  });

  const arrayThrowingAtOne: unknown[] = [makeReview('codex'), null];
  Object.defineProperty(arrayThrowingAtOne, 1, {
    enumerable: true,
    get(): never {
      throw new Error('failed reading index 1');
    },
  });

  const throwingReviewsProxy = new Proxy<unknown[]>([], {
    get(): never {
      throw new Error('failed reading reviews proxy');
    },
  });

  const throwingReviewProxy = new Proxy<Record<string, unknown>>(
    {},
    {
      get(): never {
        throw new Error('failed reading review proxy');
      },
    },
  );

  const throwingCases: unknown[] = [
    [makeThrowingFieldReview('reviewer', makeReview('codex')), makeReview('antigravity')],
    [makeThrowingFieldReview('commit', makeReview('codex')), makeReview('antigravity')],
    [makeThrowingFieldReview('status', makeReview('codex')), makeReview('antigravity')],
    [makeReview('codex'), makeThrowingFieldReview('reviewer', makeReview('antigravity'))],
    [makeReview('codex'), makeThrowingFieldReview('commit', makeReview('antigravity'))],
    [makeReview('codex'), makeThrowingFieldReview('status', makeReview('antigravity'))],
    arrayThrowingAtZero,
    arrayThrowingAtOne,
    throwingReviewsProxy,
    [throwingReviewProxy, makeReview('antigravity')],
    [makeReview('codex'), throwingReviewProxy],
  ];

  for (const reviews of throwingCases) {
    assert.equal(canRequestMerge(VALID_HEAD, reviews, true), false);
  }
});
