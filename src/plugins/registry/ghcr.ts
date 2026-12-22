import { imagesPlugin } from "./images";

export const ghcrPlugin = imagesPlugin({
  type: "ghcr.io",
  api: "https://ghcr.io",
  token: { url: "https://ghcr.io/token", service: "ghcr.io" },
  // It leads to the package's page on GitHub.
  page: (repository) => `https://ghcr.io/${repository}`,
});
