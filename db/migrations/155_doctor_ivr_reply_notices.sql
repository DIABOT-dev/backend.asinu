-- Keep the reply delivery receipt after a patient clears the inbox entry.
CREATE TABLE IF NOT EXISTS doctor_ivr_reply_notices (
  session_id UUID NOT NULL REFERENCES doctor_ivr_sessions(id) ON DELETE CASCADE,
  reply_kind TEXT NOT NULL CHECK (reply_kind IN ('0', 'video')),
  PRIMARY KEY (session_id, reply_kind)
);

INSERT INTO doctor_ivr_reply_notices (session_id, reply_kind)
SELECT s.id, split_part(n.data->>'event_id', ':', 3)
FROM notifications n
JOIN doctor_ivr_sessions s
  ON s.user_id = n.user_id AND s.id::text = split_part(n.data->>'event_id', ':', 2)
WHERE n.type = 'doctor_ivr_reply'
  AND n.data->>'event_id' IN (
    'doctor_ivr_reply:' || s.id::text || ':0',
    'doctor_ivr_reply:' || s.id::text || ':video'
  )
ON CONFLICT DO NOTHING;
