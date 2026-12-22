import { imagesPlugin } from "./images";

/** The namespace of Docker's own images, which their short names leave out. */
const OFFICIAL = "library/";

export const dockerHubPlugin = imagesPlugin({
  type: "docker.io",
  api: "https://registry-1.docker.io",
  token: { url: "https://auth.docker.io/token", service: "registry.docker.io" },
  repository: (name) => (name.includes("/") ? name : `${OFFICIAL}${name}`),
  page: (repository) => `https://hub.docker.com/${repository.startsWith(OFFICIAL) ? `_/${repository.slice(OFFICIAL.length)}` : `r/${repository}`}`,
});
