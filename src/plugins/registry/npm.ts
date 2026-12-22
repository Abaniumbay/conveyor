import { z } from "zod";

import { packagesPlugin } from "./registry";
import { semverOrder } from "./semver-order";

export const npmPlugin = packagesPlugin({
  type: "npm",
  // npm addresses a scoped package as `@scope%2Fname`.
  url: (name) => `https://registry.npmjs.org/${name.replace("/", "%2F")}`,
  answer: z
    .object({ versions: z.record(z.string(), z.unknown()).optional(), time: z.record(z.string(), z.unknown()).default({}) })
    // A package whose versions were all unpublished has no list of versions, only the record of that.
    .refine(({ versions, time }) => versions !== undefined || time.unpublished !== undefined)
    .transform(({ versions = {}, time }) => Object.keys(versions).map((version) => ({ version, withdrawn: false, published: time[version] }))),
  order: semverOrder,
  page: (name, version) => `https://www.npmjs.com/package/${name}/v/${version}`,
});
