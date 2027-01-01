// Gate `criteria.js#perItem`: the item has at most `with.max` acceptance criteria.
export function perItem({ criteria }, { max }) {
  if (!Number.isInteger(max) || max < 0) throw new Error("with.max must be a whole number of acceptance criteria");
  if (criteria.length <= max) return { pass: true };
  return {
    pass: false,
    message: `This item has ${criteria.length} acceptance criteria; the limit is ${max}. Merge or drop criteria, split the item into children that can each be delivered on their own, or reject the item when that is not possible.`,
  };
}
