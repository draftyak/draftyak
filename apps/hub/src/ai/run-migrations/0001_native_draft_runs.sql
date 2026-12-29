-- A run's id is its job's id.
CREATE TABLE draft_runs (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    draft_id TEXT NOT NULL,
    instance_id TEXT NOT NULL,
    destination TEXT CHECK (destination IN (
        'local', 'local-network', 'cloud-no-train', 'cloud', 'cloud-consumer-plan'
    )),
    model TEXT NOT NULL,
    answer_model TEXT,
    prompt_sha256 TEXT NOT NULL,
    repair_prompt_sha256 TEXT,
    state TEXT NOT NULL CHECK (state IN ('RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED')),
    attempts INTEGER NOT NULL CHECK (attempts IN (1, 2)),
    reason TEXT CHECK (reason IN (
        'INVALID_OUTPUT', 'REFUSED', 'TRUNCATED', 'UNEXPECTED',
        'KEY_REFUSED', 'REQUEST_REFUSED', 'RATE_LIMITED', 'QUOTA_EXCEEDED', 'TIMED_OUT',
        'UNAVAILABLE', 'ROUTE_REFUSED', 'DRAFT_CHANGED', 'INTERRUPTED', 'CANCELLED'
    )),
    retry_at INTEGER,
    input_tokens INTEGER,
    output_tokens INTEGER,
    draft_rev INTEGER,
    notes TEXT CHECK (length(CAST(notes AS BLOB)) <= 16384),
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    CHECK ((attempts = 2) = (repair_prompt_sha256 IS NOT NULL)),
    CHECK ((state = 'RUNNING') = (finished_at IS NULL)),
    CHECK ((state IN ('FAILED', 'CANCELLED')) = (reason IS NOT NULL)),
    CHECK ((state = 'CANCELLED') = (reason IS 'CANCELLED')),
    CHECK ((state = 'SUCCEEDED') = (draft_rev IS NOT NULL)),
    CHECK ((state = 'SUCCEEDED') = (answer_model IS NOT NULL)),
    CHECK ((state = 'SUCCEEDED') = (notes IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX draft_runs_one_running ON draft_runs(draft_id) WHERE state = 'RUNNING';
CREATE INDEX draft_runs_account ON draft_runs(account_id);
