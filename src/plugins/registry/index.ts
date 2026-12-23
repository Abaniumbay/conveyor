// The public package registries. A new one is a module here plus an entry in this list.

import type { PackagesPlugin } from "../../core/plugins";
import { cratesPlugin } from "./crates";
import { espressifPlugin } from "./espressif";
import { npmPlugin } from "./npm";
import { pubPlugin } from "./pub";
import { pypiPlugin } from "./pypi";

export const registryPlugins: readonly PackagesPlugin[] = [npmPlugin, pypiPlugin, cratesPlugin, pubPlugin, espressifPlugin];
