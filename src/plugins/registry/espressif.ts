import { z } from "zod";

import { packagesPlugin } from "./registry";
import { semverOrder } from "./semver-order";

export const espressifPlugin = packagesPlugin({
  type: "espressif",
  // The name is `namespace/name`, as in the path.
  url: (name) => `https://components.espressif.com/api/components/${name}`,
  answer: z
    .object({ versions: z.array(z.object({ version: z.string(), yanked_at: z.string().nullable(), created_at: z.unknown().optional() })) })
    .transform(({ versions }) => versions.map(({ version, yanked_at, created_at }) => ({ version, withdrawn: yanked_at !== null, published: created_at }))),
  order: semverOrder,
  page: (name, version) => `https://components.espressif.com/components/${name}/versions/${version}`,
});
