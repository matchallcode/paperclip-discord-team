export function summarizeChecks(values: unknown) {
  if (!Array.isArray(values)) {
    throw new TypeError('Expected an array of checks');
  }

  let passed = 0;
  let failed = 0;
  const total = values.length;

  for (let index = 0; index < total; index++) {
    if (!Object.prototype.hasOwnProperty.call(values, index)) {
      throw new TypeError('Sparse check arrays are invalid');
    }

    const value: unknown = values[index];
    if (value === 'PASS') {
      passed++;
    } else if (value === 'FAIL') {
      failed++;
    } else {
      throw new TypeError('Expected PASS or FAIL');
    }
  }

  return { passed, failed, total };
}
