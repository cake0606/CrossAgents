-- Persistent per-agent idempotency records for `client_message_id` retries across hub restarts
-- and agent stops. Kept separate from personal 0023_session_events.sql.
CREATE TABLE client_deliveries (
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    client_message_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    unknown INTEGER NOT NULL DEFAULT 0,
    queued INTEGER NOT NULL DEFAULT 0,
    queued_reason TEXT,
    steered INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    PRIMARY KEY (agent_id, client_message_id)
);

CREATE INDEX client_deliveries_agent_created ON client_deliveries(agent_id, created_at);
