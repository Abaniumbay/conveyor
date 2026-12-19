---
section: Added
---

A repository may set `settings.packageCache: { target: <absolute container path> }`. Its containerized `script.run` steps then mount the repository's own named volume, created on first use, read-write at `target`, so a package cache survives from one step to the next. Repositories never share a volume; without the setting nothing is mounted, and Bubblewrap and host steps ignore it. On Docker a short helper container first gives the volume's folder to the service user. The repository points its tools at the target through `settings.environment`.
