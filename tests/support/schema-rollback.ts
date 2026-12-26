/**
 * Undoes migration 49 (event class, source and cause). A test that simulates a database from before it,
 * by deleting newer migration records while keeping the events table, runs this first so the
 * migration can apply again.
 */
export const UNDO_EVENT_CLASSES =
  "DROP INDEX events_causation; DROP INDEX events_class_occurred_at; ALTER TABLE events DROP COLUMN class; ALTER TABLE events DROP COLUMN source; ALTER TABLE events DROP COLUMN causation_seq;";

/** Undoes migration 52 (head-bound manual gate receipts). */
export const UNDO_HEAD_APPROVALS = "DROP TABLE step_worker_waits; DROP TABLE step_executions; DROP TABLE worker_load; DROP TABLE worker_leases; DROP TABLE worker_enrollments; DROP TABLE workers; DROP TABLE manual_gate_head_approvals;";

/** Undoes migrations 72 and 73 (stop explanations, the stop context, scheduled retries, and the stop a notification announces). */
export const UNDO_STOP_EXPLANATIONS =
  "DROP TABLE item_stop_explanations; DROP TABLE item_stop_context; DROP TABLE item_scheduled_retries; ALTER TABLE push_events DROP COLUMN stop_id; ALTER TABLE push_events DROP COLUMN held; DELETE FROM schema_migrations WHERE version >= 72;";
