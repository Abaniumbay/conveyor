---
section: Added
---

Agents can look up the latest version of a package on npm, PyPI, crates.io, pub.dev and Espressif's component registry with `release.latest`, without network access of their own: Conveyor asks the registry itself, without credentials, and returns the highest stable version that was not yanked or retracted, its page and its publish date. The machine Conveyor runs on must reach `registry.npmjs.org`, `pypi.org`, `crates.io`, `pub.dev` and `components.espressif.com` for this; do not add these hosts to an agent's `httpsHosts`.
