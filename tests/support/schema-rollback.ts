/**
 * Undoes migration 49 (event class, source and cause). A test that simulates a database from before it,
 * by deleting newer migration records while keeping the events table, runs this first so the
 * migration can apply again.
 */
export const UNDO_EVENT_CLASSES =
  "DROP INDEX events_causation; DROP INDEX events_class_occurred_at; ALTER TABLE events DROP COLUMN class; ALTER TABLE events DROP COLUMN source; ALTER TABLE events DROP COLUMN causation_seq;";

/** Undoes migration 52 (head-bound manual gate receipts). */
export const UNDO_HEAD_APPROVALS = "DROP TABLE step_worker_waits; DROP TABLE step_executions; DROP TABLE worker_load; DROP TABLE worker_leases; DROP TABLE worker_enrollments; DROP TABLE workers; DROP TABLE manual_gate_head_approvals;";

/** Undoes migrations 72 to 74 (stop explanations, the stop context, scheduled retries, the stop a notification announces, and stop causes with report records). */
export const UNDO_STOP_EXPLANATIONS =
  "DROP TABLE check_executions; DROP INDEX source_mutations_label_writes_idx; DROP INDEX stage_transitions_kind_idx; ALTER TABLE step_executions DROP COLUMN code_ref; ALTER TABLE stage_transitions DROP COLUMN gate; ALTER TABLE stage_transitions DROP COLUMN cause; DROP TABLE item_stop_explanations; DROP TABLE item_stop_context; DROP TABLE item_scheduled_retries; DROP TABLE push_event_stops; DELETE FROM schema_migrations WHERE version >= 72;";
