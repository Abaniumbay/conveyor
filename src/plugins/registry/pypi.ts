import { z } from "zod";

import { pep440Order } from "./pep440-order";
import { packagesPlugin, timestamp } from "./registry";

const fileSchema = z.object({ yanked: z.boolean(), upload_time_iso_8601: z.unknown().optional() });

/** A release appears with its first file; one may be added to it years later. */
function firstUpload(files: Array<z.output<typeof fileSchema>>): string | undefined {
  return files
    .flatMap((file) => timestamp.safeParse(file.upload_time_iso_8601).data ?? [])
    .sort((left, right) => Date.parse(left) - Date.parse(right))[0];
}

export const pypiPlugin = packagesPlugin({
  type: "pypi",
  url: (name) => `https://pypi.org/pypi/${name}/json`,
  answer: z.object({ releases: z.record(z.string(), z.array(fileSchema)) }).transform(({ releases }) =>
    Object.entries(releases).map(([version, files]) => ({
      version,
      // PyPI yanks a release by yanking its files. One without any file cannot be installed either.
      withdrawn: files.every((file) => file.yanked),
      published: firstUpload(files),
    }))),
  order: pep440Order,
  page: (name, version) => `https://pypi.org/project/${name}/${version}/`,
});
