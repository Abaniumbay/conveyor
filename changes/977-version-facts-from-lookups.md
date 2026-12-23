---
section: Changed
---

The packaged implementers (Kaveh, Jamshid) and reviewers (Shaghayegh, Shirin) can use `release.latest` and `release.listLookups`. Their instructions now take version facts (a latest release, tag, commit SHA, package version or image digest) from those lookups, and say that a version found by web search alone isn't evidence. No agent gets network access to GitHub or a registry for this. If you keep your own copy of `agents.yaml` or of these instructions, add the two tools and the rule there.
