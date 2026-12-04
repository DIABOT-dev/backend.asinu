CREATE TABLE IF NOT EXISTS checkin_screening_sets (
  template_key TEXT PRIMARY KEY,
  questions JSONB NOT NULL CHECK (jsonb_typeof(questions) = 'object')
);
