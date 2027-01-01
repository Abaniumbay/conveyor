// Gate `tests.js#perCriterion`: no criterion has more than `with.max` linked tests.
export function perCriterion({ linkedTests }, { max }) {
  if (!Number.isInteger(max) || max < 0) throw new Error("with.max must be a whole number of linked tests");
  const over = linkedTests.filter((entry) => entry.tests.length > max);
  if (over.length === 0) return { pass: true };
  return {
    pass: false,
    message: `Link at most ${max} tests per criterion. Too many: ${over.map((entry) => `${entry.criterionId} has ${entry.tests.length} linked tests (limit ${max})`).join("; ")}. Keep the tests that prove the criterion and unlink the rest.`,
  };
}
