// The public registries of packages and container images. A new one is a module here plus an entry in this list.

import type { ImagesPlugin, PackagesPlugin } from "../../core/plugins";
import { cratesPlugin } from "./crates";
import { dockerHubPlugin } from "./docker-hub";
import { espressifPlugin } from "./espressif";
import { ghcrPlugin } from "./ghcr";
import { npmPlugin } from "./npm";
import { pubPlugin } from "./pub";
import { pypiPlugin } from "./pypi";

export const registryPlugins: ReadonlyArray<PackagesPlugin | ImagesPlugin> = [
  npmPlugin, pypiPlugin, cratesPlugin, pubPlugin, espressifPlugin, dockerHubPlugin, ghcrPlugin,
];
