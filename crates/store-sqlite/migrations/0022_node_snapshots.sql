-- Last sanitized plugin/account/capability snapshot reported by each remote node,
-- so offline nodes remain visible (with timestamps) across hub restarts.
CREATE TABLE IF NOT EXISTS node_snapshots (
    device_id   TEXT PRIMARY KEY NOT NULL,
    updated_at  TEXT NOT NULL,
    data        TEXT NOT NULL
);
