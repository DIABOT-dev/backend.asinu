CREATE TABLE IF NOT EXISTS user_national_identifiers (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  encrypted_number TEXT NOT NULL CHECK (encrypted_number ~ '^asinu:enc:v1:[A-Za-z0-9_-]+$'),
  last_four TEXT NOT NULL CHECK (last_four ~ '^[0-9]{4}$'),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
