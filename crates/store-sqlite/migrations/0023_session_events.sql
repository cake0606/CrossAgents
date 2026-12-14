-- Preserve the existing agent_events filter, including the non-agent events it
-- returns. Indexing a virtual column also covers events written before upgrade.
ALTER TABLE events ADD COLUMN agent_id TEXT GENERATED ALWAYS AS (
    CASE
        WHEN type IN ('agent.created', 'agent.updated') THEN json_extract(data, '$.agent.id')
        WHEN type GLOB 'agent.*' OR type = 'notice.recorded' THEN json_extract(data, '$.id')
        WHEN type = 'task.status_changed' THEN json_extract(data, '$.assignee')
    END
) VIRTUAL;

CREATE INDEX events_agent_seq ON events(agent_id, seq);
-- A recruit may have a long history but never have reported usage.
CREATE INDEX events_agent_usage ON events(agent_id, seq) WHERE type = 'agent.usage';
