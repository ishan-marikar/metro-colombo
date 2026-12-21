/** One LightGBM tree as parallel arrays, as `ops/ml/export_eta.py` writes it; a child below zero is leaf `~child`. */
export type Tree = {
  readonly feature: ReadonlyArray<number>;
  readonly threshold: ReadonlyArray<number | null>;
  readonly categories: ReadonlyArray<ReadonlyArray<number> | null>;
  readonly default_left: ReadonlyArray<boolean>;
  readonly missing: ReadonlyArray<number>;
  readonly left: ReadonlyArray<number>;
  readonly right: ReadonlyArray<number>;
  readonly leaves: ReadonlyArray<number>;
  readonly root: number;
};

const MISSING_ZERO = 1;
const MISSING_NAN = 2;
const ZERO = 1e-35;

// Follows LightGBM's own NumericalDecision and CategoricalDecision, missing values included.
const goesLeft = (tree: Tree, node: number, value: number | null) => {
  const categories = tree.categories[node];
  if (categories) {
    if (value === null || Number.isNaN(value) || value < 0) return false;
    return categories.includes(Math.trunc(value));
  }
  const missing = tree.missing[node];
  const absent = value === null || Number.isNaN(value);
  if (missing === MISSING_NAN && absent) return tree.default_left[node];
  const number = absent ? 0 : value;
  if (missing === MISSING_ZERO && Math.abs(number) <= ZERO)
    return tree.default_left[node];
  return number <= tree.threshold[node]!;
};

export function evaluate(
  trees: ReadonlyArray<Tree>,
  features: ReadonlyArray<number | null>,
): number {
  let total = 0;
  for (const tree of trees) {
    let node = tree.root;
    while (node >= 0)
      node = goesLeft(tree, node, features[tree.feature[node]])
        ? tree.left[node]
        : tree.right[node];
    total += tree.leaves[~node];
  }
  return total;
}
