import { z } from "zod";

import { packagesPlugin } from "./registry";
import { semverOrder } from "./semver-order";

export const cratesPlugin = packagesPlugin({
  type: "crates",
  url: (name) => `https://crates.io/api/v1/crates/${name}`,
  answer: z
    .object({ versions: z.array(z.object({ num: z.string(), yanked: z.boolean(), created_at: z.unknown().optional() })) })
    .transform(({ versions }) => versions.map(({ num, yanked, created_at }) => ({ version: num, withdrawn: yanked, published: created_at }))),
  order: semverOrder,
  page: (name, version) => `https://crates.io/crates/${name}/${version}`,
});
