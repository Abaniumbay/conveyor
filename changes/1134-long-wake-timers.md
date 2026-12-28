---
section: Fixed
---

A wake-up, an advisory CI poll or a retry chosen for later that is due more than about 24.8 days ahead no longer fires at once: the timer is made of shorter waits that end at the due time. Before, such a due time (a far-future wake-up of a parked item, for example) ran a pass a millisecond later and logged a `TimeoutOverflowWarning`.
