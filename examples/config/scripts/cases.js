// Gate `cases.js#perCriterion`: no criterion has more than `with.max` planned test cases.
export function perCriterion({ testPlan }, { max }) {
  if (!Number.isInteger(max) || max < 0) throw new Error("with.max must be a whole number of planned cases");
  const counts = new Map();
  for (const entry of testPlan?.cases ?? []) counts.set(entry.criterionId, (counts.get(entry.criterionId) ?? 0) + 1);
  const over = [...counts].filter(([, count]) => count > max);
  if (over.length === 0) return { pass: true };
  return {
    pass: false,
    message: `Plan at most ${max} cases per criterion. Too many: ${over.map(([id, count]) => `${id} has ${count} planned cases (limit ${max})`).join("; ")}. Merge cases that prove the same thing or cut the ones that add little.`,
  };
}
