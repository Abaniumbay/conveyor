import { z } from "zod";

import { packagesPlugin } from "./registry";
import { semverOrder } from "./semver-order";

export const pubPlugin = packagesPlugin({
  type: "pub",
  url: (name) => `https://pub.dev/api/packages/${name}`,
  answer: z
    // pub.dev names `retracted` only on a retracted version.
    .object({ versions: z.array(z.object({ version: z.string(), retracted: z.boolean().default(false), published: z.unknown().optional() })) })
    .transform(({ versions }) => versions.map(({ version, retracted, published }) => ({ version, withdrawn: retracted, published }))),
  order: semverOrder,
  page: (name, version) => `https://pub.dev/packages/${name}/versions/${version}`,
});
