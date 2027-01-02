// Migration 17 wrote this exact note; it is kept here so that migration's SQL never changes.
const TODO_CLOSEOUT_NOTE = "Closed by Conveyor when the implementation stage passed its gate.";

export interface Migration {
  version: number;
  sql: string;
  /** A column added before the SQL runs, unless the table already has it (a database rolled back by hand). */
  addsColumn?: { table: string; column: string; definition: string };
}

/** Applies one migration to an open database: its added column first, unless the table already has it, then its SQL. */
export function applyMigrationSql(database: { exec(sql: string): unknown; query(sql: string): { all(): unknown[] } }, migration: Migration): void {
  const adds = migration.addsColumn;
  if (adds) {
    const present = (database.query(`PRAGMA table_info(${adds.table})`).all() as Array<{ name: string }>).some((column) => column.name === adds.column);
    if (!present) database.exec(`ALTER TABLE ${adds.table} ADD COLUMN ${adds.column} ${adds.definition}`);
  }
  database.exec(migration.sql);
}

export const migrations: readonly Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE config_snapshots (
        hash TEXT PRIMARY KEY,
        config_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE repositories (
        id TEXT PRIMARY KEY,
        config_name TEXT NOT NULL UNIQUE,
        source TEXT NOT NULL,
        address TEXT NOT NULL,
        folder TEXT NOT NULL,
        config_hash TEXT NOT NULL,
        health TEXT NOT NULL DEFAULT 'unknown',
        last_reconciled_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE issues (
        id TEXT PRIMARY KEY,
        repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
        source_number INTEGER NOT NULL,
        source_url TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        source_state TEXT NOT NULL,
        labels_json TEXT NOT NULL,
        source_updated_at TEXT NOT NULL,
        queue_rank REAL,
        parent_id TEXT REFERENCES issues(id) ON DELETE SET NULL,
        projected_stage TEXT,
        projected_state TEXT,
        warning TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(repository_id, source_number)
      );

      CREATE INDEX issues_repository_idx ON issues(repository_id);
      CREATE INDEX issues_queue_rank_idx ON issues(queue_rank);

      CREATE TABLE issue_relationships (
        parent_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        child_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        sibling_order INTEGER,
        PRIMARY KEY(parent_id, child_id)
      );

      CREATE TABLE dependencies (
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        blocker_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        PRIMARY KEY(issue_id, blocker_id)
      );

      CREATE TABLE enrollments (
        id TEXT PRIMARY KEY,
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        generation INTEGER NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        UNIQUE(issue_id, generation)
      );

      CREATE TABLE workspaces (
        id TEXT PRIMARY KEY,
        enrollment_id TEXT NOT NULL REFERENCES enrollments(id) ON DELETE CASCADE,
        path TEXT NOT NULL,
        branch TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        removed_at TEXT
      );

      CREATE TABLE pull_requests (
        id TEXT PRIMARY KEY,
        enrollment_id TEXT NOT NULL REFERENCES enrollments(id) ON DELETE CASCADE,
        source_number INTEGER NOT NULL,
        url TEXT NOT NULL,
        state TEXT NOT NULL,
        merged_at TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE stage_states (
        issue_id TEXT PRIMARY KEY REFERENCES issues(id) ON DELETE CASCADE,
        stage_id TEXT NOT NULL,
        status TEXT NOT NULL,
        feedback_cycle INTEGER NOT NULL DEFAULT 0,
        config_hash TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE stage_attempts (
        id TEXT PRIMARY KEY,
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        stage_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        outcome TEXT,
        status TEXT NOT NULL,
        result_json TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        UNIQUE(issue_id, stage_id, attempt)
      );

      CREATE TABLE stage_transitions (
        id TEXT PRIMARY KEY,
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        from_stage TEXT,
        to_stage TEXT,
        status TEXT NOT NULL,
        source_mutation_id TEXT,
        created_at TEXT NOT NULL,
        completed_at TEXT
      );

      CREATE TABLE feedback_cycles (
        id TEXT PRIMARY KEY,
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        boundary_stage TEXT NOT NULL,
        cycle INTEGER NOT NULL,
        reason TEXT NOT NULL,
        required_fixes_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE runs (
        id TEXT PRIMARY KEY,
        issue_id TEXT REFERENCES issues(id) ON DELETE SET NULL,
        stage_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        config_hash TEXT NOT NULL,
        session_id TEXT,
        pid INTEGER,
        started_at TEXT NOT NULL,
        heartbeat_at TEXT,
        finished_at TEXT,
        exit_code INTEGER,
        result_json TEXT
      );

      CREATE TABLE run_leases (
        run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
        owner TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE run_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        sequence INTEGER NOT NULL,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(run_id, sequence)
      );

      CREATE TABLE questions (
        id TEXT PRIMARY KEY,
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
        prompt TEXT NOT NULL,
        reason TEXT NOT NULL,
        options_json TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        answered_at TEXT
      );

      CREATE UNIQUE INDEX questions_one_open_per_issue
        ON questions(issue_id) WHERE status = 'open';

      CREATE TABLE answers (
        id TEXT PRIMARY KEY,
        question_id TEXT NOT NULL UNIQUE REFERENCES questions(id) ON DELETE CASCADE,
        source TEXT NOT NULL,
        answer_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE source_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT NOT NULL,
        delivery_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        received_at TEXT NOT NULL,
        UNIQUE(source, delivery_id)
      );

      CREATE TABLE source_mutations (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        source TEXT NOT NULL,
        operation TEXT NOT NULL,
        status TEXT NOT NULL,
        request_json TEXT NOT NULL,
        response_json TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE artifacts (
        id TEXT PRIMARY KEY,
        run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
        name TEXT NOT NULL,
        path TEXT NOT NULL,
        media_type TEXT,
        size_bytes INTEGER,
        created_at TEXT NOT NULL
      );

      CREATE TABLE log_files (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        stream TEXT NOT NULL,
        path TEXT NOT NULL,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE usage_cost_entries (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cached_tokens INTEGER NOT NULL DEFAULT 0,
        amount REAL NOT NULL DEFAULT 0,
        currency TEXT NOT NULL DEFAULT 'USD',
        source TEXT NOT NULL,
        duration_ms INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE source_cursors (
        repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
        cursor_type TEXT NOT NULL,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(repository_id, cursor_type)
      );

      CREATE TABLE web_sessions (
        id_hash TEXT PRIMARY KEY,
        csrf_hash TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 2,
    sql: `
      ALTER TABLE questions ADD COLUMN min_selections INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE questions ADD COLUMN max_selections INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE questions ADD COLUMN allow_free_text INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 3,
    sql: `
      ALTER TABLE issues ADD COLUMN source_state_reason TEXT;
    `,
  },
  {
    version: 4,
    sql: `
      CREATE TABLE conversation_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
        stage_id TEXT,
        actor_type TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        actor_name TEXT NOT NULL,
        actor_title TEXT,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX conversation_messages_issue_idx
        ON conversation_messages(issue_id, id);
    `,
  },
  {
    version: 5,
    sql: `
      ALTER TABLE stage_transitions ADD COLUMN kind TEXT NOT NULL DEFAULT 'observed';
      ALTER TABLE stage_transitions ADD COLUMN detail_json TEXT NOT NULL DEFAULT '{}';

      CREATE INDEX stage_transitions_issue_idx
        ON stage_transitions(issue_id, created_at, id);

      WITH ordered_runs AS (
        SELECT
          id AS run_id,
          issue_id,
          stage_id,
          started_at,
          LAG(stage_id) OVER (
            PARTITION BY issue_id ORDER BY started_at, id
          ) AS previous_stage,
          LAG(result_json) OVER (
            PARTITION BY issue_id ORDER BY started_at, id
          ) AS previous_result
        FROM runs
        WHERE issue_id IS NOT NULL
      )
      INSERT INTO stage_transitions(
        id, issue_id, from_stage, to_stage, status, source_mutation_id,
        created_at, completed_at, kind, detail_json
      )
      SELECT
        'backfill:' || run_id,
        issue_id,
        previous_stage,
        stage_id,
        'completed',
        NULL,
        started_at,
        started_at,
        CASE
          WHEN previous_stage IS NULL THEN 'onboarded'
          WHEN json_extract(previous_result, '$.status') = 'changes-requested' THEN 'correction'
          ELSE 'advance'
        END,
        json_object(
          'reason', COALESCE(
            json_extract(previous_result, '$.reason'),
            json_extract(previous_result, '$.summary'),
            CASE WHEN previous_stage IS NULL THEN 'First recorded Conveyor run.' ELSE NULL END
          ),
          'requiredFixes', json('[]'),
          'resultStatus', json_extract(previous_result, '$.status')
        )
      FROM ordered_runs
      WHERE previous_stage IS NULL OR previous_stage <> stage_id;
    `,
  },
  {
    version: 6,
    sql: `
      CREATE TABLE item_contexts (
        issue_id TEXT PRIMARY KEY REFERENCES issues(id) ON DELETE CASCADE,
        schema_version INTEGER NOT NULL,
        config_hash TEXT NOT NULL,
        version INTEGER NOT NULL,
        stage_epoch INTEGER NOT NULL DEFAULT 0,
        context_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE context_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        stage TEXT NOT NULL,
        stage_epoch INTEGER NOT NULL,
        task_instance_id TEXT NOT NULL,
        context_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX context_history_issue_idx ON context_history(issue_id, version);

      CREATE TABLE task_executions (
        id TEXT PRIMARY KEY,
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        stage TEXT NOT NULL,
        stage_epoch INTEGER NOT NULL,
        attempt INTEGER NOT NULL,
        list TEXT NOT NULL,
        task_instance_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL,
        recovery_state TEXT NOT NULL,
        started_at TEXT NOT NULL,
        pending_since TEXT,
        wake_at TEXT,
        deadline_at TEXT,
        result_json TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX task_executions_issue_idx ON task_executions(issue_id, started_at);

      CREATE TABLE stage_cursors (
        issue_id TEXT PRIMARY KEY REFERENCES issues(id) ON DELETE CASCADE,
        stage TEXT NOT NULL,
        stage_epoch INTEGER NOT NULL,
        attempt INTEGER NOT NULL,
        returns INTEGER NOT NULL,
        list TEXT NOT NULL,
        task_instance_id TEXT,
        state TEXT NOT NULL,
        feedback_json TEXT,
        pending_since TEXT,
        wake_at TEXT,
        deadline_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX stage_cursors_wake_idx ON stage_cursors(wake_at);
    `,
  },
  {
    version: 7,
    sql: `
      -- Durable CI gate facts per (item, head): first sight, announcement, reruns, started checks.
      CREATE TABLE ci_marks (
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        head_sha TEXT NOT NULL,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (issue_id, head_sha, kind, name)
      );
    `,
  },
  {
    version: 8,
    sql: `
      -- Durable advisory CI watches: outlive the stage that started them and never route the item.
      CREATE TABLE advisory_ci_watches (
        id TEXT PRIMARY KEY,
        repository_id TEXT NOT NULL,
        item_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        head_sha TEXT NOT NULL,
        stage TEXT NOT NULL,
        change_id TEXT NOT NULL,
        change_url TEXT NOT NULL,
        state TEXT NOT NULL,
        started_at TEXT NOT NULL,
        settle_ms INTEGER NOT NULL,
        wake_at TEXT NOT NULL,
        deadline_at TEXT NOT NULL,
        announced_at TEXT,
        final_message_at TEXT,
        UNIQUE (repository_id, item_id, head_sha)
      );
      CREATE INDEX advisory_ci_watches_wake_idx ON advisory_ci_watches(state, wake_at);
    `,
  },
  {
    version: 9,
    sql: `
      -- Reviewer approvals of acceptance criteria, bound to the change head they were given for.
      CREATE TABLE criterion_approvals (
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        criterion_id TEXT NOT NULL,
        reviewer TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        checked_at TEXT NOT NULL,
        text_hash TEXT NOT NULL,
        PRIMARY KEY (issue_id, criterion_id)
      );
    `,
  },
  {
    version: 10,
    sql: `
      -- Review findings (agent-created and imported from the provider's native review) and their append-only audit.
      CREATE TABLE findings (
        id TEXT PRIMARY KEY,
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        run_id TEXT,
        provider_key TEXT,
        author TEXT NOT NULL,
        source TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        state TEXT NOT NULL,
        path TEXT,
        line INTEGER,
        url TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL,
        projection_json TEXT,
        dismissal_json TEXT,
        withdrawal_json TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (issue_id, provider_key)
      );
      CREATE INDEX findings_run_idx ON findings(run_id);
      CREATE TABLE finding_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        finding_id TEXT NOT NULL REFERENCES findings(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        actor TEXT NOT NULL,
        reason TEXT,
        at TEXT NOT NULL,
        detail_json TEXT
      );
      CREATE INDEX finding_events_finding_idx ON finding_events(finding_id, id);
    `,
  },
  {
    version: 11,
    sql: `
      -- The implementer's todo list for an item: one ordered list per item, kept across runs and returns.
      CREATE TABLE item_todos (
        issue_id TEXT PRIMARY KEY REFERENCES issues(id) ON DELETE CASCADE,
        items_json TEXT NOT NULL,
        run_id TEXT,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 12,
    sql: `
      CREATE TABLE dashboard_accounts (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL COLLATE NOCASE UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('superuser', 'user')),
        avatar TEXT NOT NULL DEFAULT '🐼',
        session_version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 13,
    sql: `
      CREATE TABLE push_preferences (
        account_id TEXT PRIMARY KEY REFERENCES dashboard_accounts(id) ON DELETE CASCADE,
        questions INTEGER NOT NULL DEFAULT 0 CHECK (questions IN (0, 1)),
        stopped INTEGER NOT NULL DEFAULT 0 CHECK (stopped IN (0, 1)),
        done INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
        updated_at TEXT NOT NULL
      );
      CREATE TABLE push_subscriptions (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES dashboard_accounts(id) ON DELETE CASCADE,
        endpoint TEXT NOT NULL,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(account_id, endpoint)
      );
      CREATE INDEX push_subscriptions_account_idx ON push_subscriptions(account_id);
      CREATE TABLE push_events (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL CHECK (category IN ('questions', 'stopped', 'done')),
        target TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE push_event_subscriptions (
        event_id TEXT NOT NULL REFERENCES push_events(id) ON DELETE CASCADE,
        subscription_id TEXT NOT NULL REFERENCES push_subscriptions(id) ON DELETE CASCADE,
        PRIMARY KEY(event_id, subscription_id)
      );
      CREATE TABLE push_deliveries (
        event_id TEXT NOT NULL REFERENCES push_events(id) ON DELETE CASCADE,
        subscription_id TEXT NOT NULL REFERENCES push_subscriptions(id) ON DELETE CASCADE,
        PRIMARY KEY(event_id, subscription_id)
      );
    `,
  },
  {
    version: 14,
    sql: `
      CREATE TABLE harness_quota_events (
        event_id INTEGER PRIMARY KEY REFERENCES run_events(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX harness_quota_events_agent_idx
        ON harness_quota_events(agent_id, event_id DESC);
      INSERT INTO harness_quota_events(event_id, agent_id, payload_json, created_at)
      SELECT h.id,
        (SELECT json_extract(e.payload_json, '$.agentId')
         FROM run_events e WHERE e.run_id = h.run_id AND e.type = 'execution'
         ORDER BY e.id LIMIT 1),
        h.payload_json, h.created_at
      FROM run_events h
      WHERE h.type = 'harness'
        AND json_extract(h.payload_json, '$.type') = 'rate_limit_event'
        AND EXISTS (
          SELECT 1 FROM run_events e
          WHERE e.run_id = h.run_id AND e.type = 'execution'
            AND json_type(e.payload_json, '$.agentId') = 'text'
        );
    `,
  },
  {
    version: 15,
    sql: `
      -- Latest status indicator per (item, indicator id); see src/app/indicators.ts.
      CREATE TABLE item_indicators (
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        indicator_id TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        label TEXT NOT NULL,
        state TEXT NOT NULL,
        detail TEXT NOT NULL,
        progress TEXT NOT NULL,
        url TEXT,
        observed_at TEXT NOT NULL,
        body_json TEXT NOT NULL,
        changed_at TEXT NOT NULL,
        PRIMARY KEY (issue_id, indicator_id)
      );
    `,
  },
  {
    version: 16,
    sql: `
      -- GitHub issue type and organization issue-field values; see IssueMetadata in store.ts.
      ALTER TABLE issues ADD COLUMN metadata_json TEXT;
    `,
  },
  {
    version: 17,
    sql: `
      -- Close the todo lists of items already past their implementing stage, or done, like the gate does.
      UPDATE item_todos
      SET items_json = (
        SELECT json_group_array(json(CASE
          WHEN json_extract(value, '$.status') IN ('pending', 'in_progress')
            THEN json_set(value, '$.status', 'skipped', '$.note', '${TODO_CLOSEOUT_NOTE}')
          ELSE value
        END))
        FROM json_each(item_todos.items_json)
      )
      WHERE issue_id IN (
        SELECT id FROM issues
        WHERE projected_state IN ('done', 'completed') OR COALESCE(projected_stage, 'implementation') NOT IN ('refinement', 'implementation')
      ) AND EXISTS (
        SELECT 1 FROM json_each(item_todos.items_json) WHERE json_extract(value, '$.status') IN ('pending', 'in_progress')
      );
    `,
  },
  {
    version: 18,
    sql: `
      -- What a dashboard asks per item (its runs and their cost) and per open tab (the newest run
      -- event) scanned whole tables, which grew to seconds per page on a busy installation.
      CREATE INDEX runs_issue_idx ON runs(issue_id, started_at);
      CREATE INDEX usage_cost_entries_run_idx ON usage_cost_entries(run_id);
      CREATE INDEX run_events_created_idx ON run_events(created_at);
    `,
  },
  {
    version: 19,
    sql: `
      -- A manual exit-gate choice belongs to one item and one native stage/gate pair.
      CREATE TABLE item_manual_gate_requirements (
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        stage_id TEXT NOT NULL,
        gate_id TEXT NOT NULL,
        changed_at TEXT NOT NULL,
        PRIMARY KEY (issue_id, stage_id, gate_id)
      );
      -- Receipts are intentionally keyed by the stage epoch, so an earlier visit cannot
      -- approve a return, restart, or later attempt of the same stage.
      CREATE TABLE manual_gate_approvals (
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        stage_id TEXT NOT NULL,
        gate_id TEXT NOT NULL,
        stage_epoch INTEGER NOT NULL,
        account_id TEXT NOT NULL,
        account_name TEXT NOT NULL,
        approved_at TEXT NOT NULL,
        PRIMARY KEY (issue_id, stage_id, gate_id, stage_epoch)
      );
      CREATE INDEX manual_gate_approvals_issue_idx
        ON manual_gate_approvals(issue_id, stage_id, stage_epoch);
    `,
  },
  {
    version: 20,
    sql: `
      -- A retry remains in the same stage epoch, but needs its own human approval.
      ALTER TABLE manual_gate_approvals RENAME TO manual_gate_approvals_before_attempt;
      CREATE TABLE manual_gate_approvals (
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        stage_id TEXT NOT NULL,
        gate_id TEXT NOT NULL,
        stage_epoch INTEGER NOT NULL,
        attempt INTEGER NOT NULL,
        account_id TEXT NOT NULL,
        account_name TEXT NOT NULL,
        approved_at TEXT NOT NULL,
        PRIMARY KEY (issue_id, stage_id, gate_id, stage_epoch, attempt)
      );
      -- Existing receipts can only have been recorded for the initial attempt.
      INSERT INTO manual_gate_approvals(
        issue_id, stage_id, gate_id, stage_epoch, attempt, account_id, account_name, approved_at
      ) SELECT issue_id, stage_id, gate_id, stage_epoch, 1, account_id, account_name, approved_at
        FROM manual_gate_approvals_before_attempt;
      DROP TABLE manual_gate_approvals_before_attempt;
      CREATE INDEX manual_gate_approvals_issue_idx
        ON manual_gate_approvals(issue_id, stage_id, stage_epoch, attempt);
    `,
  },
  {
    version: 21,
    sql: `
      -- An accepted answer is also durable item context. The question link makes retries
      -- idempotent even when an earlier source-label sync failed after saving the answer.
      ALTER TABLE conversation_messages ADD COLUMN question_id TEXT REFERENCES questions(id) ON DELETE SET NULL;
      CREATE UNIQUE INDEX conversation_messages_question_idx
        ON conversation_messages(question_id) WHERE question_id IS NOT NULL;
    `,
  },
  {
    version: 22,
    sql: `
      -- A stale executor may release only the stage state it originally claimed.
      ALTER TABLE stage_states ADD COLUMN execution_epoch INTEGER;
    `,
  },
  {
    version: 23,
    sql: `
      -- Recent activity is ordered across all items by transition creation time, rather than by one issue.
      CREATE INDEX stage_transitions_created_at_idx
        ON stage_transitions(created_at DESC, id DESC);
    `,
  },
  {
    version: 24,
    sql: `
      -- Recent activity has independently timestamped Done sources as well as transitions.
      CREATE INDEX push_events_done_created_at_idx
        ON push_events(category, created_at DESC, id DESC);
      CREATE INDEX push_events_done_target_idx
        ON push_events(category, target);
      CREATE INDEX pull_requests_merged_at_idx
        ON pull_requests(merged_at DESC, id DESC) WHERE merged_at IS NOT NULL;
      CREATE INDEX pull_requests_enrollment_merged_at_idx
        ON pull_requests(enrollment_id, merged_at DESC, id DESC) WHERE merged_at IS NOT NULL;
      CREATE INDEX enrollments_issue_id_idx
        ON enrollments(issue_id, id);
    `,
  },
  {
    version: 25,
    sql: `
      CREATE TABLE criterion_test_evidence (
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        criterion_id TEXT NOT NULL,
        manual INTEGER NOT NULL CHECK (manual IN (0, 1)),
        recorded_head_sha TEXT NOT NULL,
        source_link_head_sha TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        PRIMARY KEY (issue_id, criterion_id)
      );
      CREATE TABLE criterion_test_evidence_tests (
        issue_id TEXT NOT NULL,
        criterion_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        name TEXT NOT NULL,
        file TEXT NOT NULL,
        line INTEGER,
        description TEXT,
        PRIMARY KEY (issue_id, criterion_id, ordinal),
        FOREIGN KEY (issue_id, criterion_id)
          REFERENCES criterion_test_evidence(issue_id, criterion_id) ON DELETE CASCADE
      );
      CREATE INDEX criterion_test_evidence_tests_issue_idx
        ON criterion_test_evidence_tests(issue_id, criterion_id);
    `,
  },
  {
    version: 26,
    sql: `
      -- Keep body-free provenance for native review artifacts excluded by repository trust.
      CREATE TABLE skipped_review_artifacts (
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        provider_key TEXT NOT NULL,
        author TEXT,
        url TEXT NOT NULL,
        skipped_at TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (issue_id, provider_key)
      );
      CREATE INDEX skipped_review_artifacts_issue_idx
        ON skipped_review_artifacts(issue_id, active);
    `,
  },
  {
    version: 27,
    sql: `
      -- Existing projections are the only recoverable accepted snapshot for
      -- already-paused items, which do not have a current enrollment event.
      ALTER TABLE issues ADD COLUMN accepted_text_at TEXT;
      UPDATE issues SET accepted_text_at = source_updated_at;
    `,
  },
  {
    version: 28,
    sql: `
      -- This is observational status only; it never decides whether source input is trusted.
      CREATE TABLE repository_trust_statuses (
        repository_id TEXT PRIMARY KEY REFERENCES repositories(id) ON DELETE CASCADE,
        visibility TEXT NOT NULL CHECK (visibility IN ('public', 'private', 'unknown')),
        checked_at TEXT NOT NULL,
        warning TEXT
      );
    `,
  },
  {
    version: 29,
    sql: `
      -- Terminal-home cleanup can fail permanently when an artifact directory is externally altered.
      -- Keep a per-run receipt so automatic cleanup warns once without hiding new failures.
      CREATE TABLE terminal_home_reclamation_failures (
        run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
        reported_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 30,
    sql: `
      -- The relationship graph follows a prerequisite to its current and historical dependents.
      CREATE INDEX dependencies_blocker_idx ON dependencies(blocker_id, issue_id);
    `,
  },
  {
    version: 31,
    sql: `
      -- The append-only event log: one row per state change, written in the change's transaction.
      -- issue_id has no foreign key so an item's trail outlives it until retention prunes it.
      CREATE TABLE events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        repository_id TEXT,
        issue_id TEXT,
        actor_kind TEXT NOT NULL,
        actor_id TEXT,
        correlation_id TEXT,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX events_issue_seq ON events(issue_id, seq);
      CREATE INDEX events_type_seq ON events(type, seq);
      CREATE INDEX events_occurred_at ON events(occurred_at);
      CREATE INDEX events_correlation ON events(correlation_id) WHERE correlation_id IS NOT NULL;
      -- Durable consumers (event sinks) resume from their own cursor after a restart.
      CREATE TABLE event_consumers (
        name TEXT PRIMARY KEY,
        last_seq INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 32,
    sql: `
      -- What a parked task waits for (a commit's CI, a pull request, an issue). An event for a
      -- topic wakes the item; its cursor's wake_at is the fallback when the event never comes.
      -- Rows belong to one execution of one stage epoch and go when the wait ends.
      CREATE TABLE wait_subscriptions (
        id TEXT PRIMARY KEY,
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        execution_id TEXT NOT NULL,
        stage_epoch INTEGER NOT NULL,
        topic TEXT NOT NULL,
        fallback_kind TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX wait_subscriptions_topic ON wait_subscriptions(topic);
      CREATE INDEX wait_subscriptions_issue ON wait_subscriptions(issue_id);
      CREATE INDEX wait_subscriptions_execution ON wait_subscriptions(execution_id);
    `,
  },
  {
    version: 33,
    sql: `
      -- A board approval belongs to a stage, rather than to any one of its checks.
      CREATE TABLE item_board_approval_requirements (
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        stage_id TEXT NOT NULL,
        changed_at TEXT NOT NULL,
        PRIMARY KEY (issue_id, stage_id)
      );
      CREATE TABLE board_approvals (
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        stage_id TEXT NOT NULL,
        stage_epoch INTEGER NOT NULL,
        attempt INTEGER NOT NULL,
        account_id TEXT NOT NULL,
        account_name TEXT NOT NULL,
        approved_at TEXT NOT NULL,
        PRIMARY KEY (issue_id, stage_id, stage_epoch, attempt)
      );
      CREATE INDEX board_approvals_issue_idx
        ON board_approvals(issue_id, stage_id, stage_epoch, attempt);
      -- Old choices were per task. One requirement per stage preserves their intent,
      -- while deliberately leaving their receipts in the configured-gate table.
      INSERT INTO item_board_approval_requirements(issue_id, stage_id, changed_at)
      SELECT issue_id, stage_id, MAX(changed_at)
      FROM item_manual_gate_requirements
      GROUP BY issue_id, stage_id;
    `,
  },
  {
    version: 34,
    sql: `
      -- A repository pause is operational state, intentionally independent of its configuration.
      CREATE TABLE repository_pauses (
        repository_id TEXT PRIMARY KEY REFERENCES repositories(id) ON DELETE CASCADE,
        actor TEXT NOT NULL,
        paused_at TEXT NOT NULL,
        reason TEXT
      );
    `,
  },
  {
    version: 35,
    sql: `
      -- Conveyor's copy of what it read from GitHub, kept current by webhook deliveries and its own
      -- writes. A restart reuses it instead of reading GitHub again.
      -- version is the item's format as the application writes it: a row of another version is read again.
      CREATE TABLE github_mirror (
        key TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        version INTEGER NOT NULL,
        data TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 36,
    sql: `
      -- Recovery is based on workflow movement, not an unrelated source edit or comment.
      ALTER TABLE issues ADD COLUMN projection_changed_at TEXT;
      UPDATE issues SET projection_changed_at = updated_at WHERE projection_changed_at IS NULL;
      CREATE INDEX issues_recovery_candidates_idx
        ON issues(repository_id, projected_state, projection_changed_at);
    `,
  },
  {
    version: 37,
    sql: `
      -- A todo list belongs to the stage of the run that wrote it, not to a stage named in code.
      ALTER TABLE item_todos ADD COLUMN stage_id TEXT;
      UPDATE item_todos SET stage_id = (SELECT runs.stage_id FROM runs WHERE runs.id = item_todos.run_id);
    `,
  },
  {
    version: 38,
    sql: `
      -- Todo access is the agents' tool grants; a list has no owning stage after all.
      ALTER TABLE item_todos DROP COLUMN stage_id;
    `,
  },
  {
    version: 39,
    sql: `
      -- Completed required-CI observations make repeat-failure routing durable across restarts.
      CREATE TABLE ci_failure_windows (
        issue_id TEXT PRIMARY KEY REFERENCES issues(id) ON DELETE CASCADE,
        retry_window INTEGER NOT NULL
      );
      CREATE TABLE ci_gate_observations (
        id INTEGER PRIMARY KEY,
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        stage TEXT NOT NULL,
        retry_window INTEGER NOT NULL,
        task_key TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK(outcome IN ('passed', 'failed')),
        fingerprint TEXT,
        check_names_json TEXT NOT NULL,
        evidence_json TEXT NOT NULL,
        change_url TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(issue_id, stage, retry_window, task_key)
      );
      CREATE INDEX ci_gate_observations_streak_idx
        ON ci_gate_observations(issue_id, retry_window, id DESC);
    `,
  },
  {
    version: 40,
    sql: `
      -- Test evidence can be claimed while the implementation branch has no pull request yet.
      -- The review gate fills the source-link revision only after it verifies the claim.
      CREATE TABLE criterion_test_evidence_new (
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        criterion_id TEXT NOT NULL,
        manual INTEGER NOT NULL CHECK (manual IN (0, 1)),
        recorded_head_sha TEXT,
        source_link_head_sha TEXT,
        recorded_at TEXT NOT NULL,
        PRIMARY KEY (issue_id, criterion_id)
      );
      CREATE TABLE criterion_test_evidence_tests_new (
        issue_id TEXT NOT NULL,
        criterion_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        name TEXT NOT NULL,
        file TEXT NOT NULL,
        line INTEGER,
        description TEXT,
        PRIMARY KEY (issue_id, criterion_id, ordinal),
        FOREIGN KEY (issue_id, criterion_id)
          REFERENCES criterion_test_evidence_new(issue_id, criterion_id) ON DELETE CASCADE
      );
      INSERT INTO criterion_test_evidence_new
        SELECT issue_id, criterion_id, manual, recorded_head_sha, source_link_head_sha, recorded_at
        FROM criterion_test_evidence;
      INSERT INTO criterion_test_evidence_tests_new
        SELECT issue_id, criterion_id, ordinal, name, file, line, description
        FROM criterion_test_evidence_tests;
      DROP TABLE criterion_test_evidence_tests;
      DROP TABLE criterion_test_evidence;
      ALTER TABLE criterion_test_evidence_new RENAME TO criterion_test_evidence;
      ALTER TABLE criterion_test_evidence_tests_new RENAME TO criterion_test_evidence_tests;
      CREATE INDEX criterion_test_evidence_tests_issue_idx
        ON criterion_test_evidence_tests(issue_id, criterion_id);
    `,
  },
  {
    version: 41,
    sql: `
      -- Classify every durable finding and retain its links to the reviewed acceptance criteria.
      ALTER TABLE findings ADD COLUMN type TEXT NOT NULL DEFAULT 'general' CHECK(type IN (
        'criterion-not-met', 'test-missing-case', 'test-not-real', 'test-not-discriminating',
        'test-not-run', 'bug', 'concurrency', 'security', 'error-handling', 'performance',
        'design', 'docs', 'style', 'general'
      ));
      ALTER TABLE findings ADD COLUMN criterion_ids_json TEXT NOT NULL DEFAULT '[]';
    `,
  },
  {
    version: 42,
    sql: `
      -- Conveyor's own pause can remove an item's last control label; this marker keeps that item
      -- paused instead of letting reconciliation read the empty label set as offboarding.
      ALTER TABLE issues ADD COLUMN paused_by_conveyor INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 43,
    sql: `
      -- Webhook delivery retention deletes by age.
      CREATE INDEX source_events_received_at_idx ON source_events(received_at);
    `,
  },
  {
    version: 44,
    sql: `
      -- The review threads read from the code host at the head they were imported for, with the
      -- comment count last acknowledged on a resolved thread (a later counted comment reopens it).
      CREATE TABLE review_thread_imports (
        issue_id TEXT PRIMARY KEY REFERENCES issues(id) ON DELETE CASCADE,
        head_sha TEXT NOT NULL,
        imported_at TEXT NOT NULL
      );
      CREATE TABLE review_thread_evidence (
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        provider_key TEXT NOT NULL,
        author TEXT,
        url TEXT NOT NULL,
        counted INTEGER NOT NULL,
        resolved INTEGER NOT NULL,
        comment_count INTEGER NOT NULL,
        acknowledged_count INTEGER NOT NULL,
        new_comment INTEGER NOT NULL,
        PRIMARY KEY (issue_id, provider_key)
      );
    `,
  },
  {
    version: 45,
    sql: `
      -- Operator MCP bearer tokens; only the SHA-256 hash of a token is stored.
      CREATE TABLE operator_mcp_tokens (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );
    `,
  },
  {
    version: 46,
    sql: `
      -- Pause is the conveyor:paused label now. Items paused the old way (enrollment label removed)
      -- are listed here so the service relabels them once, then the marker column goes.
      CREATE TABLE pending_pause_relabels (
        issue_id TEXT PRIMARY KEY REFERENCES issues(id) ON DELETE CASCADE
      );
      INSERT INTO pending_pause_relabels(issue_id)
        SELECT id FROM issues
        WHERE source_state = 'open' AND (paused_by_conveyor = 1 OR projected_state = 'paused');
      ALTER TABLE issues DROP COLUMN paused_by_conveyor;
    `,
  },
  {
    version: 47,
    sql: `
      -- An item whose Conveyor labels went away is purged: stopped at once, its workspace removed,
      -- then its rows deleted. This row is the durable record of a purge in progress, so a restart
      -- finishes it. The states "missing" and "offboarded" are gone: rows found in them are queued
      -- here, and the service removes their workspaces before the rows are deleted.
      CREATE TABLE pending_purges (
        issue_id TEXT PRIMARY KEY,
        repository_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      -- The highest enrollment generation a purged issue reached. Enrollment generations name the
      -- workspace and branch, so a re-onboarded issue continues after it and never adopts a branch the
      -- purge left on the remote.
      CREATE TABLE purged_generations (
        issue_id TEXT PRIMARY KEY,
        generation INTEGER NOT NULL
      );
      INSERT INTO pending_purges(issue_id, repository_id, created_at)
        SELECT id, repository_id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM issues
        WHERE projected_state IN ('missing', 'offboarded');
      UPDATE issues SET projected_state = 'unlisted'
        WHERE projected_state IN ('missing', 'offboarded');
    `,
  },
  {
    version: 48,
    sql: `
      -- Tables no code has read or written for several releases: early run bookkeeping that the
      -- journal replaced, a session table the cookie sessions replaced, and the per-gate manual
      -- requirements that version 33 copied into item_board_approval_requirements.
      DROP TABLE IF EXISTS stage_attempts;
      DROP TABLE IF EXISTS feedback_cycles;
      DROP TABLE IF EXISTS run_leases;
      DROP TABLE IF EXISTS artifacts;
      DROP TABLE IF EXISTS log_files;
      DROP TABLE IF EXISTS source_cursors;
      DROP TABLE IF EXISTS web_sessions;
      DROP TABLE IF EXISTS item_manual_gate_requirements;
    `,
  },
  {
    version: 49,
    sql: `
      -- Every event says what kind it is (a fact Conveyor recorded, an observation a plugin reported,
      -- or a trace of the service's own activity), who produced it (the core or a plugin), and which
      -- event it was a reaction to, so a chain of events can be followed back to its cause.
      ALTER TABLE events ADD COLUMN class TEXT NOT NULL DEFAULT 'fact';
      ALTER TABLE events ADD COLUMN source TEXT NOT NULL DEFAULT 'core';
      ALTER TABLE events ADD COLUMN causation_seq INTEGER;
      CREATE INDEX events_causation ON events(causation_seq) WHERE causation_seq IS NOT NULL;
      CREATE INDEX events_class_occurred_at ON events(class, occurred_at);
    `,
  },
  {
    version: 50,
    sql: `
      -- The Operator's short advice about an item's current stop. One row per item: the summary of the
      -- stop named by stop_id (a completed "stopped" stage transition). It is read only while that
      -- stop is still the item's latest completed transition, so a resumed or re-stopped item shows none.
      CREATE TABLE item_stop_summaries (
        issue_id TEXT PRIMARY KEY REFERENCES issues(id) ON DELETE CASCADE,
        stop_id TEXT NOT NULL,
        summary TEXT NOT NULL,
        recorded_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 51,
    sql: `
      -- A linked test may name the planned test case (from the item's test plan) it implements.
      ALTER TABLE criterion_test_evidence_tests ADD COLUMN case_id TEXT;
    `,
  },
  {
    version: 52,
    sql: `
      -- A receipt for a gate that waits on one change head (protected paths) names that head, so a
      -- receipt for one head never satisfies another. Earlier receipts stay in manual_gate_approvals.
      CREATE TABLE manual_gate_head_approvals (
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        stage_id TEXT NOT NULL,
        gate_id TEXT NOT NULL,
        stage_epoch INTEGER NOT NULL,
        attempt INTEGER NOT NULL,
        head_sha TEXT NOT NULL,
        account_id TEXT NOT NULL,
        account_name TEXT NOT NULL,
        approved_at TEXT NOT NULL,
        PRIMARY KEY (issue_id, stage_id, gate_id, stage_epoch, attempt, head_sha)
      );
    `,
  },
  {
    version: 53,
    sql: `
      -- Workers: other machines that may run jobs for this installation. Only a worker's public key is kept.
      CREATE TABLE workers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        public_key TEXT NOT NULL UNIQUE,
        joined_at TEXT NOT NULL,
        revoked_at TEXT,
        presence TEXT NOT NULL CHECK (presence IN ('connected', 'draining', 'lost')),
        presence_at TEXT NOT NULL,
        facts_json TEXT
      );
      CREATE UNIQUE INDEX workers_active_name ON workers(name) WHERE revoked_at IS NULL;

      -- Single-use enrollment tokens, by hash.
      CREATE TABLE worker_enrollments (
        token_hash TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT
      );

      -- Which worker runs which job. The index is what keeps a job from being active on two workers.
      CREATE TABLE worker_leases (
        id TEXT PRIMARY KEY,
        worker_id TEXT NOT NULL REFERENCES workers(id),
        job_id TEXT NOT NULL,
        granted_at TEXT NOT NULL,
        ended_at TEXT,
        outcome TEXT CHECK (outcome IN ('released', 'lost'))
      );
      CREATE UNIQUE INDEX worker_leases_active_job ON worker_leases(job_id) WHERE ended_at IS NULL;
      CREATE INDEX worker_leases_active_worker ON worker_leases(worker_id) WHERE ended_at IS NULL;
    `,
  },
  {
    version: 54,
    sql: `
      -- What a worker's job was, so that people see where a step runs and a worker that has a repository's code is preferred.
      ALTER TABLE worker_leases ADD COLUMN repository_id TEXT;
      ALTER TABLE worker_leases ADD COLUMN item_id TEXT;
      ALTER TABLE worker_leases ADD COLUMN stage_id TEXT;
      ALTER TABLE worker_leases ADD COLUMN step_id TEXT;
      CREATE INDEX worker_leases_repository ON worker_leases(repository_id, worker_id);
      CREATE INDEX worker_leases_item ON worker_leases(item_id, granted_at);
    `,
  },
  {
    version: 55,
    sql: `
      -- Since when an operator lets a worker take no new jobs; it outlives restarts of both sides.
      ALTER TABLE workers ADD COLUMN drained_at TEXT;
    `,
  },
  {
    version: 56,
    sql: `
      -- Where each agent run and each script step ran: the coordinator, or a worker held by its id and the name it had
      -- then. Runs stored before this version have no row, so no machine is shown for them.
      CREATE TABLE step_executions (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        stage_id TEXT NOT NULL,
        step_id TEXT,
        kind TEXT NOT NULL CHECK (kind IN ('agent', 'script')),
        run_id TEXT,
        machine TEXT CHECK (machine IN ('coordinator', 'worker')),
        worker_id TEXT,
        worker_name TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        outcome TEXT CHECK (outcome IN ('done', 'failed', 'interrupted', 'lost'))
      );
      CREATE INDEX step_executions_item ON step_executions(item_id, started_at DESC, id DESC);
      CREATE INDEX step_executions_worker ON step_executions(worker_id, started_at DESC, id DESC);
      CREATE INDEX step_executions_run ON step_executions(run_id);
    `,
  },
  {
    version: 57,
    sql: `
      -- What each worker reported about its machine's load, for display: at most one per worker and minute, for a week.
      CREATE TABLE worker_load (
        worker_id TEXT NOT NULL REFERENCES workers(id),
        at TEXT NOT NULL,
        cpu_load REAL NOT NULL,
        memory_used INTEGER NOT NULL,
        memory_total INTEGER NOT NULL,
        disk_free INTEGER NOT NULL,
        disk_total INTEGER NOT NULL,
        PRIMARY KEY (worker_id, at)
      );
      CREATE INDEX worker_load_at ON worker_load(at);
    `,
  },
  {
    version: 58,
    sql: `
      -- Since when a step waits for a worker: set when its first attempt finds none, kept while it is tried again, and
      -- copied to the step's record (waiting_since) once it starts, which ends the wait. Steps from before have none.
      CREATE TABLE step_worker_waits (
        item_id TEXT NOT NULL,
        stage_id TEXT NOT NULL,
        step_id TEXT NOT NULL,
        attempt_key TEXT NOT NULL,
        since TEXT NOT NULL,
        PRIMARY KEY (item_id, stage_id, step_id, attempt_key)
      );
      ALTER TABLE step_executions ADD COLUMN waiting_since TEXT;
      -- The report reads the steps that started in a period.
      CREATE INDEX step_executions_started ON step_executions(started_at);
    `,
  },
  {
    version: 59,
    sql: `
      -- Since when a worker reports the release it reports now: set when a handshake brings another one (or the first),
      -- kept while it reports the same. Workers from before count from their last change of presence.
      ALTER TABLE workers ADD COLUMN release_at TEXT;
      UPDATE workers SET release_at = presence_at WHERE facts_json IS NOT NULL;
    `,
  },
  {
    version: 60,
    sql: `
      -- Why a criterion is already satisfied on the base branch (user-written, one line); none for evidence from before.
      ALTER TABLE criterion_test_evidence ADD COLUMN base_satisfied_reason TEXT;
    `,
  },
  {
    version: 61,
    sql: `
      -- A lease the worker gave up on without knowing its job stopped: the job may still run there, so no other lease
      -- for the same job is granted until the worker comes back without it (it then removed what it started).
      ALTER TABLE worker_leases ADD COLUMN unconfirmed INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX worker_leases_unconfirmed ON worker_leases(job_id) WHERE unconfirmed = 1;
    `,
  },
  {
    version: 62,
    sql: `
      -- The item a delivery reports on (itemChanged, not a change request), so retention keeps what an open item needs.
      -- Deliveries from before name none and expire by age alone.
      ALTER TABLE source_events ADD COLUMN repository_id TEXT;
      ALTER TABLE source_events ADD COLUMN item_number INTEGER;
    `,
  },
  {
    version: 63,
    sql: `
      -- The release lookups agents asked for on an item. fetched_at is when the upstream answered, recorded_at when
      -- the lookup was made. run_id has no reference: a lookup outlives its run.
      CREATE TABLE release_lookups (
        id TEXT PRIMARY KEY,
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        run_id TEXT,
        source_kind TEXT NOT NULL,
        source_name TEXT NOT NULL,
        source_json TEXT NOT NULL,
        options_json TEXT NOT NULL,
        fetched_at TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        versions_json TEXT NOT NULL
      );
      CREATE INDEX release_lookups_item ON release_lookups(issue_id, recorded_at DESC);
    `,
  },
  {
    version: 64,
    sql: `
      -- The release lookups a criterion's evidence cites, in the order given; none for evidence from before.
      CREATE TABLE criterion_test_evidence_lookups (
        issue_id TEXT NOT NULL,
        criterion_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        lookup_id TEXT NOT NULL REFERENCES release_lookups(id) ON DELETE CASCADE,
        PRIMARY KEY (issue_id, criterion_id, ordinal),
        FOREIGN KEY (issue_id, criterion_id)
          REFERENCES criterion_test_evidence(issue_id, criterion_id) ON DELETE CASCADE
      );
      -- A deleted lookup finds the rows that cite it.
      CREATE INDEX criterion_test_evidence_lookups_lookup ON criterion_test_evidence_lookups(lookup_id);
    `,
  },
  {
    version: 65,
    sql: `
      -- Which work a cached read serves, for reads whose key does not say (a commit's check runs, a job log): a JSON list of
      -- "issue:<n>" / "change:<n>". Rows from before name none, so retention keeps them.
      ALTER TABLE github_mirror ADD COLUMN owners_json TEXT;
      CREATE INDEX github_mirror_updated_idx ON github_mirror(updated_at);
    `,
  },
  {
    version: 66,
    sql: `
      -- The dashboard reads a bounded window of finished items: the newest finished items in order (done window),
      -- the closed items still in a workflow stage, and the items in a given projected state.
      CREATE INDEX IF NOT EXISTS issues_done_window_idx ON issues(source_state, source_updated_at DESC, repository_id, source_number DESC);
      CREATE INDEX IF NOT EXISTS issues_closed_workflow_idx ON issues(source_state, repository_id, projected_stage, projected_state);
      CREATE INDEX IF NOT EXISTS issues_projected_state_idx ON issues(projected_state, source_state, repository_id);
      -- A parent's children, the running steps and the Operator's recent runs, without reading the whole table.
      CREATE INDEX IF NOT EXISTS issue_relationships_parent_idx ON issue_relationships(parent_id, sibling_order, child_id);
      CREATE INDEX IF NOT EXISTS runs_running_idx ON runs(kind) WHERE status = 'running';
      CREATE INDEX IF NOT EXISTS stage_states_running_idx ON stage_states(issue_id) WHERE status = 'running';
      CREATE INDEX IF NOT EXISTS runs_kind_started_idx ON runs(kind, started_at DESC, id DESC);
      -- The dashboard revision and the usage totals summarize whole tables: covering indexes let them count and take the
      -- newest change from an index instead of the rows.
      CREATE INDEX IF NOT EXISTS issues_updated_idx ON issues(updated_at);
      CREATE INDEX IF NOT EXISTS stage_states_updated_idx ON stage_states(updated_at);
      CREATE INDEX IF NOT EXISTS runs_changed_idx ON runs(COALESCE(finished_at, started_at));
      CREATE INDEX IF NOT EXISTS questions_changed_idx ON questions(COALESCE(answered_at, created_at));
      CREATE INDEX IF NOT EXISTS item_todos_updated_idx ON item_todos(updated_at);
      CREATE INDEX IF NOT EXISTS item_indicators_changed_idx ON item_indicators(changed_at);
      CREATE INDEX IF NOT EXISTS usage_cost_entries_totals_idx ON usage_cost_entries(run_id, amount, duration_ms, input_tokens, output_tokens, cached_tokens, source);
      `,
  },
  {
    version: 67,
    sql: `
      -- Scheduling and routine reconciliation find live work by index instead of reading every item (#966).
      CREATE INDEX stage_states_status_idx ON stage_states(status);
      CREATE INDEX stage_transitions_pending_idx ON stage_transitions(created_at, id) WHERE status = 'pending';
      CREATE INDEX enrollments_active_idx ON enrollments(issue_id) WHERE status = 'active';
      CREATE INDEX issues_source_updated_idx ON issues(repository_id, source_updated_at);
      CREATE INDEX issue_relationships_child_idx ON issue_relationships(child_id);
      CREATE INDEX issues_live_idx ON issues(repository_id) WHERE NOT (source_state = 'closed' AND projected_state = 'done');
    `,
  },
  {
    version: 68,
    sql: `
      -- An operator's promotion of an item. The sequence says who was promoted first: it is a counter, not a timestamp, so two
      -- promotions in the same millisecond keep their order. Its unique index reads the promoted items in order.
      CREATE TABLE IF NOT EXISTS item_promotions (
        issue_id TEXT PRIMARY KEY REFERENCES issues(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL UNIQUE,
        promoted_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 69,
    sql: `
      -- A review finding's priority (P1-P3) and, for a performance finding above P3, why it matters more. Rows stored before this
      -- have neither: such a finding always blocks the review.
      ALTER TABLE findings ADD COLUMN priority TEXT;
      ALTER TABLE findings ADD COLUMN escalation TEXT;
      -- Which finding a review thread belongs to when Conveyor started it, and whether a counted comment by someone else came after
      -- Conveyor's last one.
      ALTER TABLE review_thread_evidence ADD COLUMN finding_id TEXT;
      ALTER TABLE review_thread_evidence ADD COLUMN unanswered INTEGER NOT NULL DEFAULT 0;
      -- One row per review that reached its finding gate's decision, keyed by the review's stage epoch: the review round is the count.
      CREATE TABLE IF NOT EXISTS review_gate_decisions (
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        stage_epoch INTEGER NOT NULL,
        round INTEGER NOT NULL,
        decided_at TEXT NOT NULL,
        -- The findings that blocked the decision (a JSON array of finding ids): what the implementer is told blocked that round.
        blockers TEXT NOT NULL DEFAULT '[]',
        PRIMARY KEY (issue_id, stage_epoch)
      );
    `,
  },
  {
    version: 70,
    sql: `
      -- The head of each item's last completed review, kept per item (not per agent or run): the next review starts from it.
      CREATE TABLE IF NOT EXISTS review_baselines (
        issue_id TEXT PRIMARY KEY REFERENCES issues(id) ON DELETE CASCADE,
        head_sha TEXT NOT NULL
      );
    `,
  },
  {
    version: 71,
    sql: `
      -- A script step that reuses its result: the execution row of a reuse names the successful execution it took the result from.
      ALTER TABLE step_executions ADD COLUMN reused_from TEXT;
      -- The last successful result of an opted-in script step, with the digest of the inputs it ran on (never the inputs themselves).
      -- The key is the lookup; a step has at most one row, which a newer success replaces.
      CREATE TABLE IF NOT EXISTS step_results (
        item_id TEXT NOT NULL,
        stage_id TEXT NOT NULL,
        step_id TEXT NOT NULL,
        execution_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        -- Where the step ran and which image the engine there selected, for a step that ran on a worker.
        worker_id TEXT,
        image_id TEXT,
        result TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        PRIMARY KEY (item_id, stage_id, step_id)
      );
    `,
  },
  {
    version: 72,
    sql: `
      -- The Operator's explanation of an item's current stop: one row per item, for the stop named by stop_id. It is
      -- read only while that stop is still the item's latest completed transition. The rows of item_stop_summaries
      -- (the earlier one-sentence summaries) stay but are no longer shown.
      CREATE TABLE IF NOT EXISTS item_stop_explanations (
        issue_id TEXT PRIMARY KEY REFERENCES issues(id) ON DELETE CASCADE,
        stop_id TEXT NOT NULL,
        what_happened TEXT NOT NULL,
        cause TEXT NOT NULL,
        certainty TEXT NOT NULL,
        holds_up TEXT NOT NULL,
        who_acts TEXT NOT NULL,
        options_json TEXT NOT NULL,
        recorded_at TEXT NOT NULL
      );
      -- What was true when each stop completed: its stage and the item's change head, and whether the item was
      -- retried after it. A stop that came back in the same stage with the same head after a retry is repeated.
      CREATE TABLE IF NOT EXISTS item_stop_context (
        stop_id TEXT PRIMARY KEY,
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        stage TEXT,
        head_sha TEXT,
        retried INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS item_stop_context_issue ON item_stop_context(issue_id);
      -- A retry the owner chose for later: one per item, fenced by the stop it belongs to.
      CREATE TABLE IF NOT EXISTS item_scheduled_retries (
        id TEXT PRIMARY KEY,
        issue_id TEXT NOT NULL UNIQUE REFERENCES issues(id) ON DELETE CASCADE,
        stop_id TEXT NOT NULL,
        note TEXT NOT NULL,
        actor TEXT NOT NULL,
        run_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS item_scheduled_retries_run_at ON item_scheduled_retries(run_at, id);
    `,
  },
  {
    version: 73,
    sql: `
      -- A stop's notification is bound to the stop it announces. It is held while that stop's explanation is still
      -- being written, and it says what was recorded for that stop, not for a later one.
      CREATE TABLE IF NOT EXISTS push_event_stops (
        event_id TEXT PRIMARY KEY REFERENCES push_events(id) ON DELETE CASCADE,
        stop_id TEXT NOT NULL,
        held INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS push_event_stops_stop ON push_event_stops(stop_id);
    `,
  },
  {
    version: 74,
    sql: `
      -- Autonomous recovery of completed stops. A stop has one owner row: the Operator run that recovers it until it is cleared or
      -- handed to the owner; the row outlives a restart so a stop is never recovered twice.
      CREATE TABLE IF NOT EXISTS recovery_stops (
        stop_id TEXT PRIMARY KEY,
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN ('owned', 'handed-over', 'cleared')),
        run_id TEXT,
        runs INTEGER NOT NULL DEFAULT 0,
        -- The base ref's head when recovery first saw the stop: what a later "the base moved" is measured from.
        base_sha TEXT,
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      -- Each recovery action taken against a cause of an item; the count of unresolved ones is the item's attempts for that cause.
      CREATE TABLE IF NOT EXISTS recovery_attempts (
        id TEXT PRIMARY KEY,
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        cause TEXT NOT NULL,
        stop_id TEXT NOT NULL,
        action TEXT NOT NULL,
        evidence TEXT NOT NULL,
        outcome TEXT NOT NULL DEFAULT 'pending' CHECK (outcome IN ('pending', 'resolved')),
        -- What the action acted on: for a CI rerun, the check and the run that had failed when it was requested.
        ref TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS recovery_attempts_by_issue ON recovery_attempts(issue_id, cause);
      -- The tracking issue filed for a verified external cause, and the items it affects.
      CREATE TABLE IF NOT EXISTS recovery_causes (
        cause_key TEXT PRIMARY KEY,
        repository_id TEXT NOT NULL,
        issue_number INTEGER,
        issue_url TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS recovery_cause_items (
        cause_key TEXT NOT NULL REFERENCES recovery_causes(cause_key) ON DELETE CASCADE,
        issue_id TEXT NOT NULL,
        linked_at TEXT NOT NULL,
        PRIMARY KEY (cause_key, issue_id)
      );
      -- A stopped notification held back while the stop is under recovery: withheld events are the ones with a row here.
      CREATE TABLE IF NOT EXISTS push_withheld (
        event_id TEXT PRIMARY KEY REFERENCES push_events(id) ON DELETE CASCADE
      );
    `,
  },
  {
    version: 75,
    sql: `
      -- Flaky tests, per repository. An execution is one observed run of a check (a CI run, a script launch or a base-branch run);
      -- \`group_key\` says which executions are comparable (the commit for CI, the inputs fingerprint for a script).
      CREATE TABLE IF NOT EXISTS flaky_executions (
        repository_id TEXT NOT NULL,
        execution_key TEXT NOT NULL,
        group_key TEXT NOT NULL,
        commit_sha TEXT NOT NULL,
        check_name TEXT NOT NULL,
        outcome TEXT NOT NULL,
        -- The failed tests as JSON, or NULL when the failing test is not known.
        tests TEXT,
        -- Where the tests were named from: 'report' (a JUnit report of the run) or 'log'. A report replaces a log's naming later.
        tests_source TEXT,
        run_ref TEXT,
        recorded_at TEXT NOT NULL,
        PRIMARY KEY (repository_id, execution_key)
      );
      CREATE INDEX IF NOT EXISTS flaky_executions_group_idx ON flaky_executions(repository_id, group_key, check_name);
      CREATE INDEX IF NOT EXISTS flaky_executions_check_idx ON flaky_executions(repository_id, check_name, outcome);
      CREATE TABLE IF NOT EXISTS flaky_tests (
        repository_id TEXT NOT NULL,
        test_key TEXT NOT NULL,
        check_name TEXT NOT NULL,
        suite TEXT,
        file TEXT,
        name TEXT,
        first_detected_at TEXT NOT NULL,
        PRIMARY KEY (repository_id, test_key)
      );
      CREATE TABLE IF NOT EXISTS flaky_evidence (
        repository_id TEXT NOT NULL,
        test_key TEXT NOT NULL,
        execution_key TEXT NOT NULL,
        role TEXT NOT NULL,
        commit_sha TEXT NOT NULL,
        run_ref TEXT,
        error TEXT,
        recorded_at TEXT NOT NULL,
        PRIMARY KEY (repository_id, test_key, execution_key, role)
      );
      -- The repair issues of a flaky test, oldest first; the newest is the current one. A row without an issue number is a filing
      -- whose source write may or may not have happened: it is observed in the source before it is repeated.
      CREATE TABLE IF NOT EXISTS flaky_tracking (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        repository_id TEXT NOT NULL,
        test_key TEXT NOT NULL,
        issue_number INTEGER,
        issue_url TEXT,
        previous_url TEXT,
        -- The failing executions already told to the issue (JSON array of execution keys), and those being told: the intent is
        -- written before the source is, so an attempt that did not complete is repeated and one that did is not.
        reported_keys TEXT NOT NULL DEFAULT '[]',
        pending_keys TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS flaky_tracking_test_idx ON flaky_tracking(repository_id, test_key, id);
    `,
  },
  {
    version: 76,
    sql: `
      -- The checks of a repository's working environment. A check is one attempt for an environment (agent or script) on a
      -- worker, at an image and a configuration; \`result\` is healthy, failed or inconclusive. Kept as history.
      CREATE TABLE IF NOT EXISTS environment_checks (
        id TEXT PRIMARY KEY,
        repository_id TEXT NOT NULL,
        environment TEXT NOT NULL CHECK (environment IN ('agent', 'script')),
        worker_id TEXT NOT NULL DEFAULT '',
        image_id TEXT NOT NULL DEFAULT '',
        fingerprint TEXT NOT NULL,
        started_at TEXT NOT NULL,
        completed_at TEXT NOT NULL,
        result TEXT NOT NULL CHECK (result IN ('healthy', 'failed', 'inconclusive')),
        -- A JSON array of { id, status, detail }: every prerequisite the check looked at.
        prerequisites TEXT NOT NULL DEFAULT '[]'
      );
      CREATE INDEX IF NOT EXISTS environment_checks_lookup_idx ON environment_checks(repository_id, environment, worker_id, completed_at);
      -- The configuration and image each environment is at now. A result for any other is stale and changes nothing.
      CREATE TABLE IF NOT EXISTS environment_current (
        repository_id TEXT NOT NULL,
        environment TEXT NOT NULL,
        worker_id TEXT NOT NULL DEFAULT '',
        fingerprint TEXT NOT NULL,
        image_id TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (repository_id, environment, worker_id)
      );
      -- A repository's problem: one open row per prerequisite (and worker), however many items wait and however often it is confirmed.
      CREATE TABLE IF NOT EXISTS environment_problems (
        id TEXT PRIMARY KEY,
        repository_id TEXT NOT NULL,
        prerequisite TEXT NOT NULL,
        worker_id TEXT NOT NULL DEFAULT '',
        detail TEXT NOT NULL,
        opened_at TEXT NOT NULL,
        last_confirmed_at TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 1,
        resolved_at TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS environment_problems_open_idx ON environment_problems(repository_id, prerequisite, worker_id) WHERE resolved_at IS NULL;
      -- The items that wait on a problem.
      CREATE TABLE IF NOT EXISTS environment_waits (
        problem_id TEXT NOT NULL REFERENCES environment_problems(id) ON DELETE CASCADE,
        issue_id TEXT NOT NULL,
        since TEXT NOT NULL,
        PRIMARY KEY (problem_id, issue_id)
      );
    `,
  },
  {
    version: 77,
    sql: `
      -- A new push category, \`environment\`, for a repository's environment problem (its target is the repository).
      -- A CHECK cannot be altered, so the three push tables are rebuilt with their rows, subscriptions and deliveries.
      CREATE TABLE push_events_new (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL CHECK (category IN ('questions', 'stopped', 'done', 'environment')),
        target TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE push_event_subscriptions_new (
        event_id TEXT NOT NULL REFERENCES push_events_new(id) ON DELETE CASCADE,
        subscription_id TEXT NOT NULL REFERENCES push_subscriptions(id) ON DELETE CASCADE,
        PRIMARY KEY(event_id, subscription_id)
      );
      CREATE TABLE push_deliveries_new (
        event_id TEXT NOT NULL REFERENCES push_events_new(id) ON DELETE CASCADE,
        subscription_id TEXT NOT NULL REFERENCES push_subscriptions(id) ON DELETE CASCADE,
        PRIMARY KEY(event_id, subscription_id)
      );
      INSERT INTO push_events_new SELECT id, category, target, created_at FROM push_events;
      INSERT INTO push_event_subscriptions_new SELECT event_id, subscription_id FROM push_event_subscriptions;
      INSERT INTO push_deliveries_new SELECT event_id, subscription_id FROM push_deliveries;
      -- Dropping push_events would cascade into the stop bindings that reference it; keep them aside and put them back.
      CREATE TEMP TABLE push_event_stops_keep AS SELECT event_id, stop_id, held FROM push_event_stops;
      DELETE FROM push_event_stops;
      CREATE TEMP TABLE push_withheld_keep AS SELECT event_id FROM push_withheld;
      DELETE FROM push_withheld;
      DROP TABLE push_deliveries;
      DROP TABLE push_event_subscriptions;
      DROP TABLE push_events;
      ALTER TABLE push_events_new RENAME TO push_events;
      ALTER TABLE push_event_subscriptions_new RENAME TO push_event_subscriptions;
      ALTER TABLE push_deliveries_new RENAME TO push_deliveries;
      INSERT INTO push_event_stops(event_id, stop_id, held) SELECT event_id, stop_id, held FROM push_event_stops_keep;
      DROP TABLE push_event_stops_keep;
      INSERT INTO push_withheld(event_id) SELECT event_id FROM push_withheld_keep;
      DROP TABLE push_withheld_keep;
      CREATE INDEX push_events_done_created_at_idx ON push_events(category, created_at DESC, id DESC);
      CREATE INDEX push_events_done_target_idx ON push_events(category, target);
    `,
  },
  {
    version: 78,
    sql: `
      -- Why an item stopped, one cause per stop, set when the stop is recorded and open to correction. A stop recorded before this
      -- version has none and is reported as "Not recorded".
      ALTER TABLE stage_transitions ADD COLUMN cause TEXT
        CHECK (cause IS NULL OR cause IN ('Environment', 'Usage limit or login', 'CI failure', 'Flaky test', 'Deploy', 'Return limit', 'Missing evidence', 'Dependency', 'Needs a decision', 'Other'));
      -- The gate or step that sent an item back, for a return (a correction transition).
      ALTER TABLE stage_transitions ADD COLUMN gate TEXT;
      CREATE INDEX IF NOT EXISTS stage_transitions_kind_idx ON stage_transitions(kind, created_at) WHERE status = 'completed';
      -- Conveyor's own label writes of an item, newest first: the reconciler tells a person's label edit from the echo of one.
      CREATE INDEX IF NOT EXISTS source_mutations_label_writes_idx ON source_mutations(json_extract(request_json, '$.issueId'), created_at) WHERE substr(operation, 1, 13) = 'issue.labels.';
      -- A digest of the code a script step ran on, so a repeat without a code change can be told from a run on new code.
      ALTER TABLE step_executions ADD COLUMN code_ref TEXT;
      -- Every finished CI check run the gate observed, once per run: the head it ran on and when it started and finished.
      CREATE TABLE IF NOT EXISTS check_executions (
        item_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        name TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        started_at TEXT,
        completed_at TEXT,
        PRIMARY KEY (item_id, run_id)
      );
      CREATE INDEX IF NOT EXISTS check_executions_completed ON check_executions(completed_at);
      -- Who ended a stop, written when the action took effect and bound to that stop's id. Reports read this and nothing else:
      -- a cleared stop with no row here is reported as "Not recorded".
      CREATE TABLE IF NOT EXISTS stop_clearances (
        stop_id TEXT PRIMARY KEY,
        issue_id TEXT NOT NULL,
        actor TEXT NOT NULL CHECK (actor IN ('Conveyor', 'Operator', 'Person')),
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 79,
    sql: `
      -- The commits an item had when it entered its current stage, set once per entry: a retry, a restart or a failed run never moves them.
      -- The worktree's head and the change's published head are kept apart, because an item can hold commits that were never pushed.
      CREATE TABLE IF NOT EXISTS stage_entry_heads (
        issue_id TEXT PRIMARY KEY REFERENCES issues(id) ON DELETE CASCADE,
        stage TEXT NOT NULL,
        worktree_head TEXT,
        published_head TEXT
      );
    `,
  },
  {
    version: 80,
    sql: `
      -- Short notes agents leave on an item for the agents that work on it later; oldest first by seq. The same kind and text is stored once per item.
      CREATE TABLE IF NOT EXISTS item_notes (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('decision', 'dead-end', 'watch-out')),
        text TEXT NOT NULL,
        paths_json TEXT NOT NULL,
        author TEXT NOT NULL,
        stage TEXT NOT NULL,
        run_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (issue_id, kind, text)
      );
    `,
  },
  {
    version: 81,
    sql: `
      -- The Activity page reads chosen event types newest first.
      CREATE INDEX IF NOT EXISTS events_type_occurred_at ON events(type, occurred_at);
    `,
  },
  {
    version: 82,
    sql: `
      -- One row per evaluation of a function gate during a stage, for the item's history. The message can quote the item's text, so it is kept here and not in the event log.
      CREATE TABLE IF NOT EXISTS gate_evaluations (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        stage TEXT NOT NULL,
        list TEXT NOT NULL CHECK (list IN ('enter-gate', 'exit-gate')),
        gate_id TEXT NOT NULL,
        gate TEXT NOT NULL,
        result TEXT NOT NULL CHECK (result IN ('passed', 'failed', 'error')),
        message TEXT NOT NULL,
        evaluated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS gate_evaluations_issue ON gate_evaluations(issue_id, seq);
    `,
  },
  {
    version: 83,
    sql: `
      -- The todo lists of an item's earlier rounds, oldest first; item_todos holds the current round.
      CREATE TABLE IF NOT EXISTS item_todo_rounds (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        items_json TEXT NOT NULL,
        run_id TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS item_todo_rounds_issue ON item_todo_rounds(issue_id, seq);
    `,
  },
  {
    version: 84,
    sql: `
      -- What each failed gate observation sent back, per check and per failing test, so a later head repeats a failure only when an earlier correction named it.
      CREATE TABLE IF NOT EXISTS ci_gate_observation_named (
        observation_id INTEGER PRIMARY KEY REFERENCES ci_gate_observations(id) ON DELETE CASCADE,
        named_json TEXT NOT NULL
      );
    `,
  },
  {
    version: 85,
    addsColumn: { table: "usage_cost_entries", column: "output_exact", definition: "INTEGER NOT NULL DEFAULT 0" },
    sql: `
      -- usage_cost_entries.output_exact (added by Conveyor before this SQL): 1 when the output count is the run's final count, 0 when it is partial.
      -- Rows recorded before the column keep their numbers and count as partial. The totals index covers it, so the cost sums stay index-only.
      DROP INDEX IF EXISTS usage_cost_entries_totals_idx;
      CREATE INDEX usage_cost_entries_totals_idx ON usage_cost_entries(run_id, amount, duration_ms, input_tokens, output_tokens, cached_tokens, source, output_exact);
    `,
  },
  {
    version: 86,
    sql: `
      -- What the Operator decided for the owner (an answer to a question, an approval of a gate at one head), and the questions it handed over with a category and a recommended option.
      CREATE TABLE IF NOT EXISTS operator_decisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        key TEXT NOT NULL UNIQUE,
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        ref TEXT NOT NULL,
        stage_id TEXT,
        subject TEXT NOT NULL,
        choice TEXT NOT NULL,
        reason TEXT NOT NULL,
        head_sha TEXT,
        stage_epoch INTEGER,
        attempt INTEGER,
        state TEXT NOT NULL DEFAULT 'decided',
        created_at TEXT NOT NULL,
        changed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS operator_decisions_issue ON operator_decisions(issue_id, kind, ref);
      CREATE TABLE IF NOT EXISTS question_handovers (
        question_id TEXT PRIMARY KEY REFERENCES questions(id) ON DELETE CASCADE,
        category TEXT NOT NULL,
        recommended TEXT NOT NULL,
        reason TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 87,
    sql: `
      -- Open questions and stops the Operator found to share one cause, shown to the owner as one entry. An item is in at most one group;
      -- a member is the item's open question or its current stop, and leaves when that is no longer open. last_result is what the owner's
      -- last answer or retry of the group did for that item.
      CREATE TABLE IF NOT EXISTS operator_groups (
        id TEXT PRIMARY KEY,
        cause TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS operator_group_members (
        issue_id TEXT PRIMARY KEY REFERENCES issues(id) ON DELETE CASCADE,
        group_id TEXT NOT NULL REFERENCES operator_groups(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        ref TEXT NOT NULL,
        position INTEGER NOT NULL,
        last_result TEXT
      );
      CREATE INDEX IF NOT EXISTS operator_group_members_group ON operator_group_members(group_id, position);
      -- The dashboard reads every group on each rebuild: both reads are covered by an index.
      CREATE INDEX IF NOT EXISTS operator_group_members_open ON operator_group_members(issue_id, group_id, kind, ref);
      CREATE INDEX IF NOT EXISTS operator_groups_order ON operator_groups(created_at, id);
    `,
  },
  {
    version: 88,
    addsColumn: { table: "environment_problems", column: "engine_message", definition: "TEXT" },
    sql: `
      -- environment_problems.engine_message (added by Conveyor before this SQL): the container engine's message of a failed image or sandbox,
      -- redacted before it is stored; only the Repositories page shows it. Problems stored before the column have none.
      SELECT 1;
    `,
  },
];
