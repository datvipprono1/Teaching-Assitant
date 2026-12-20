CREATE INDEX IF NOT EXISTS feedback_records_by_student_status
  ON feedback_records(student_id, status, class_session_id);

CREATE INDEX IF NOT EXISTS observations_by_student_session
  ON observations(student_id, class_session_id, verification_status, is_internal);

CREATE INDEX IF NOT EXISTS class_sessions_by_class_status_num
  ON class_sessions(class_id, attendance_status, session_number);

CREATE INDEX IF NOT EXISTS class_sessions_by_class_num
  ON class_sessions(class_id, session_number);
