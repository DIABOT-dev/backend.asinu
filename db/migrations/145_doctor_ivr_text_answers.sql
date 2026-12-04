ALTER TABLE doctor_ivr_answers DROP CONSTRAINT IF EXISTS doctor_ivr_answers_answer_type_check;
ALTER TABLE doctor_ivr_answers ADD CONSTRAINT doctor_ivr_answers_answer_type_check
  CHECK (answer_type IN ('option', 'voice', 'text', 'skip'));
