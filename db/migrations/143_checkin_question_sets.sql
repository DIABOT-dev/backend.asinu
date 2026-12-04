CREATE TABLE IF NOT EXISTS checkin_question_sets (
  version INTEGER NOT NULL,
  language TEXT NOT NULL CHECK (language IN ('vi', 'en')),
  honorific TEXT NOT NULL,
  self_ref TEXT NOT NULL,
  area_keys TEXT[] NOT NULL CHECK (cardinality(area_keys) BETWEEN 1 AND 7),
  pack JSONB NOT NULL CHECK (
    jsonb_typeof(pack -> 'first') IS NOT DISTINCT FROM 'object'
    AND jsonb_typeof(pack -> 'preparedFollowups') IS NOT DISTINCT FROM 'array'
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (version, language, honorific, self_ref, area_keys)
);
