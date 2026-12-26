export function canRequestMerge(
  head: unknown,
  reviews: unknown,
  testsPassed: unknown,
): boolean {
  try {
    if (
      typeof head !== "string" ||
      head.length !== 40 ||
      !/^[0-9a-f]{40}$/.test(head) ||
      testsPassed !== true ||
      !Array.isArray(reviews) ||
      reviews.length !== 2
    ) {
      return false;
    }

    let hasCodex = false;
    let hasAntigravity = false;

    for (let index = 0; index < 2; index++) {
      if (!Object.hasOwn(reviews, index)) {
        return false;
      }

      const review: unknown = reviews[index];

      if (
        typeof review !== "object" ||
        review === null ||
        Array.isArray(review) ||
        !Object.hasOwn(review, "reviewer") ||
        !Object.hasOwn(review, "commit") ||
        !Object.hasOwn(review, "status")
      ) {
        return false;
      }

      const { reviewer, commit, status } = review as Record<string, unknown>;

      if (commit !== head || status !== "PASS") {
        return false;
      }

      if (reviewer === "codex" && !hasCodex) {
        hasCodex = true;
      } else if (reviewer === "antigravity" && !hasAntigravity) {
        hasAntigravity = true;
      } else {
        return false;
      }
    }

    return hasCodex && hasAntigravity;
  } catch {
    return false;
  }
}
