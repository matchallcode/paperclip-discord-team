export function summarizeExploration(items: string[]): { sources: number; tests: number; total: number } {
  if (!Array.isArray(items)) {
    throw new TypeError("Expected an array of exploration items");
  }

  let sources = 0;
  let tests = 0;
  for (let index = 0; index < items.length; index++) {
    if (!Object.prototype.hasOwnProperty.call(items, index)) {
      throw new TypeError(`Missing exploration item at index ${index}`);
    }
    const item = items[index];
    if (item === "source") {
      sources++;
    } else if (item === "test") {
      tests++;
    } else {
      throw new TypeError(`Invalid exploration item at index ${index}`);
    }
  }

  return { sources, tests, total: sources + tests };
}
