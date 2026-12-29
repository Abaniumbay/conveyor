---
section: Fixed
---
The staging release gate's review-limit scenario reads the stop Conveyor recorded instead of the Operator's summary, and expects the failure line of the last CI run; the documented sample CI cases run from a script, print the run number and fail until one rerun.
