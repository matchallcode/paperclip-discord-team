function isValidTimestamp(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

export function inRecoveryWindow(createdMs, afterMs, readyMs) {
  return (
    isValidTimestamp(createdMs) &&
    isValidTimestamp(afterMs) &&
    isValidTimestamp(readyMs) &&
    afterMs < createdMs &&
    createdMs <= readyMs &&
    readyMs - afterMs <= 300_000
  );
}
