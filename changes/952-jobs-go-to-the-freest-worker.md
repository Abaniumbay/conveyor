---
section: Changed
---

A step or agent run now goes to the connected worker with the most free slots that still has the memory and CPUs it asks for, after what the worker's running steps asked for is subtracted. Only between equally free workers does one that already ran the repository come first. A worker whose pull of an image fails because the image has no build for its architecture is passed over for that image until it connects again, and the step waits with that reason.
