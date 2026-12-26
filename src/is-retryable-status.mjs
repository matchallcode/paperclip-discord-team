export function isRetryableStatus(value) {
  return (
    value === 429 ||
    value === 500 ||
    value === 502 ||
    value === 503 ||
    value === 504
  );
}
