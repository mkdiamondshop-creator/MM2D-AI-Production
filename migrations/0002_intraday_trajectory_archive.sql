-- Migration 0002: Create intraday_trajectory_archive table
-- Matches schema.sql definition exactly
-- Permanent historical multi-tick trajectory storage for OOS walk-forward evaluation

CREATE TABLE IF NOT EXISTS intraday_trajectory_archive (
    id TEXT PRIMARY KEY, -- Format: arch_${date}_${session}_${time}
    date TEXT NOT NULL,
    time TEXT NOT NULL,
    session TEXT NOT NULL CHECK(session IN ('AM', 'PM')),
    set_numeric REAL NOT NULL,
    value_numeric REAL NOT NULL,
    timestamp TEXT NOT NULL,
    source_provenance TEXT NOT NULL DEFAULT 'WORKER_LIVE_COLLECTOR',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(date, session, time)
);
CREATE INDEX IF NOT EXISTS idx_archive_date_session ON intraday_trajectory_archive(date, session);
CREATE INDEX IF NOT EXISTS idx_archive_date_session_time ON intraday_trajectory_archive(date, session, time);
