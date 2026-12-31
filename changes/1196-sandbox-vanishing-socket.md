---
section: Fixed
---

An agent run, a script step or the MCP probe no longer fails with `Can't bind mount /oldroot/dev/null on <socket>: Unable to find "<socket>" in mount table` or `Can't create file at <socket>` when another run releases its socket while bubblewrap is setting up this launch's mounts. The launch starts again without the mask of the socket that is gone; every socket that stays is still masked. Any other bubblewrap failure still ends the launch with bubblewrap's own message.
