---
section: Fixed
---
The staging gate's container scenario expects what Conveyor does with an image it cannot prepare: the item waits for the environment, naming the image, and does not stop. It no longer waits for a stop until its timeout.
