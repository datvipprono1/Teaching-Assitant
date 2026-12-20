const crypto = require('node:crypto');
const path = require('node:path');
const express = require('express');
const { db } = require('./database');
const { configured: geminiConfigured, createFeedbackDraft, createFeedbackDraftBatch, createClassMessageDraft, model: geminiModel, fallbackModel: geminiFallbackModel } = require('./gemini');

const statementCache = new Map();
function stmt(sql) {
  let prepared = statementCache.get(sql);
  if (!prepared) {
    prepared = db.prepare(sql);
    statementCache.set(sql, prepared);
  }
  return prepared;
}

const app = express();
const host = '127.0.0.1';
const port = Number(process.env.PORT || 4173);
const localShutdownToken = process.env.TA_SHUTDOWN_TOKEN || '';
const root = path.resolve(__dirname, '..', '..');
const validLevels = new Set(['B', 'A', 'I']);
const nextLevel = { B: 'A', A: 'I', I: null };
const classCodePrefixes = { python: 'PT', scratch: 'S', gamemaker: 'G', web: 'JS', 'lập trình web': 'JS', pre: 'Pre', arm: 'ARM', semi: 'SEMI' };
const allowedFeedbackTraits = new Set([
  'Ngoan, lễ phép', 'Chăm chỉ', 'Chủ động', 'Tập trung', 'Tự giác', 'Tiếp thu nhanh',
  'Hoàn thành tốt', 'Năng động', 'Hòa đồng', 'Sáng tạo', 'Cẩn thận', 'Thực hành tốt',
  'Mất tập trung', 'Nói chuyện riêng', 'Thiếu chủ động', 'Thiếu tự giác', 'Tiếp thu chậm',
  'Làm bài chậm', 'Thiếu tư duy độc lập', 'Phụ thuộc AI', 'Giải quyết vấn đề yếu',
  'Kiến thức chưa vững', 'Ít chủ động chia sẻ', 'Thiếu luyện tập', 'Thái độ chưa ổn định',
]);
const positiveFeedbackTraits = new Set([
  'Ngoan, lễ phép', 'Chăm chỉ', 'Chủ động', 'Tập trung', 'Tự giác', 'Tiếp thu nhanh',
  'Hoàn thành tốt', 'Năng động', 'Hòa đồng', 'Sáng tạo', 'Cẩn thận', 'Thực hành tốt',
]);

function readSelectedTraits(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > allowedFeedbackTraits.size || value.some(item => typeof item !== 'string' || !allowedFeedbackTraits.has(item))) return null;
  return [...new Set(value)];
}

function promotedClassCode(code, programName, currentLevel, targetLevel) {
  const prefix = classCodePrefixes[String(programName || '').toLowerCase()];
  if (!prefix || !nextLevel[currentLevel] || targetLevel !== nextLevel[currentLevel]) return null;
  const match = String(code).match(new RegExp(`^${prefix}${currentLevel}(.+)$`, 'i'));
  return match ? `${prefix}${targetLevel}${match[1]}` : null;
}

function geminiFailureMessage(error) {
  const status = Number(error?.status || error?.statusCode || error?.response?.status || error?.error?.code || 0);
  const code = String(error?.code || error?.error?.status || '').toUpperCase();
  if (status === 401 || code === 'UNAUTHENTICATED') return 'Google Gemini từ chối API key (401). Hãy kiểm tra key hoặc dùng shortcut “Doi Gemini API Key” để thay key.';
  if (status === 403 || code === 'PERMISSION_DENIED') return 'Google không cho phép key gọi API (403). Hãy kiểm tra quyền của key, giới hạn key và trạng thái API/billing của project.';
  if (status === 429 || code === 'RESOURCE_EXHAUSTED') return 'Gemini đã chạm giới hạn lượt gọi hoặc quota (429). Hãy chờ quota hồi lại hoặc dùng key thuộc project còn quota.';
  if (status === 404 || code === 'NOT_FOUND') return 'Google không tìm thấy model hoặc endpoint (404). Hãy kiểm tra cấu hình model/API.';
  if (status === 400 || code === 'INVALID_ARGUMENT') return 'Google từ chối định dạng yêu cầu (400). Hãy thử lại; nếu lỗi tiếp diễn, báo mã HTTP này để kiểm tra cấu hình.';
  if (status >= 500) return `Gemini đang gặp lỗi dịch vụ (HTTP ${status}). Hãy thử lại sau.`;
  if (['ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT', 'ECONNREFUSED', 'TIMEOUT'].includes(code) || ['TypeError', 'APIConnectionError', 'APIConnectionTimeoutError', 'AbortError'].includes(error?.name)) return 'Backend không kết nối được tới Gemini hoặc yêu cầu đã quá thời gian chờ 60 giây. Hãy kiểm tra Internet rồi thử lại.';
  return 'Không tạo được bản nháp từ Gemini. Hãy kiểm tra Internet và cấu hình backend. API key không được hiển thị hoặc ghi vào log.';
}

function geminiProviderDetails(error) {
  const rawStatus = error?.status || error?.statusCode || error?.response?.status || error?.error?.code;
  const status = Number(rawStatus) || null;
  const rawCode = error?.error?.status || error?.code;
  const code = typeof rawCode === 'string' ? rawCode.slice(0, 80) : null;
  let detail = typeof error?.error?.message === 'string' ? error.error.message : '';
  detail = detail
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[đã ẩn]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [đã ẩn]')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 320);
  return { status, code, detail: detail || null };
}

app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Cache-Control': req.path.startsWith('/api') ? 'no-store' : 'no-cache',
  });
  next();
});
const json32kb = express.json({ limit: '32kb', type: 'application/json' });
const json256kb = express.json({ limit: '256kb', type: 'application/json' });
app.use((req, res, next) => (req.path === '/api/feedback/save-batch' ? json256kb : json32kb)(req, res, next));

app.get('/', (_req, res) => res.sendFile(path.join(root, 'teacher-assistant-prototype.html')));
app.get('/teacher-assistant-prototype.html', (_req, res) => res.sendFile(path.join(root, 'teacher-assistant-prototype.html')));

app.get('/api/health', (_req, res) => {
  try {
    res.json({ ok: stmt('SELECT 1 AS ok').get().ok === 1, storage: 'sqlite', mode: 'local', aiConfigured: geminiConfigured(), aiModel: geminiModel, aiFallbackModel: geminiFallbackModel });
  } catch {
    res.status(503).json({ ok: false, error: 'database_unavailable' });
  }
});

app.post('/api/local/shutdown', (req, res) => {
  const suppliedToken = req.get('x-ta-shutdown-token') || '';
  const supplied = Buffer.from(suppliedToken);
  const expected = Buffer.from(localShutdownToken);
  if (!localShutdownToken || supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
    return res.status(404).json({ error: 'not_found' });
  }
  res.status(202).json({ ok: true });
  setTimeout(shutdown, 50).unref();
});

app.get('/api/programs', (_req, res) => {
  const programs = stmt('SELECT id, block_code AS block, name FROM programs WHERE active = 1 ORDER BY block_code, name').all();
  res.json({ programs });
});

app.get('/api/classes', (_req, res) => {
  const classes = stmt(`
    WITH active_counts AS (
      SELECT class_id, COUNT(*) AS student_count
      FROM enrollments
      WHERE status = 'active'
      GROUP BY class_id
    ),
    next_sessions AS (
      SELECT class_id, session_number, session_date,
        ROW_NUMBER() OVER (PARTITION BY class_id ORDER BY session_number) AS rn
      FROM class_sessions
      WHERE attendance_status = 'scheduled'
    )
    SELECT c.id, c.code, c.program_id AS programId, p.block_code AS block,
      p.name AS programName, c.level_code AS levelCode, c.schedule_text AS schedule,
      c.status,
      COALESCE(ac.student_count, 0) AS studentCount,
      ns.session_number AS currentSession,
      ns.session_date AS sessionDate
    FROM classes c
    JOIN programs p ON p.id = c.program_id
    LEFT JOIN active_counts ac ON ac.class_id = c.id
    LEFT JOIN next_sessions ns ON ns.class_id = c.id AND ns.rn = 1
    WHERE c.status = 'active'
    ORDER BY c.code
  `).all();
  res.json({ classes });
});

app.post('/api/classes/:classId/students', (req, res) => {
  const classInfo = stmt("SELECT id,code FROM classes WHERE id=? AND status='active'").get(req.params.classId);
  if (!classInfo) return res.status(404).json({ error: 'active_class_not_found', message: 'Không tìm thấy lớp đang hoạt động.' });
  const fullName = typeof req.body?.fullName === 'string' ? req.body.fullName.trim().replace(/\s+/g, ' ') : '';
  const preferredName = typeof req.body?.preferredName === 'string' ? req.body.preferredName.trim().replace(/\s+/g, ' ') : '';
  if (!fullName || fullName.length > 120 || preferredName.length > 80) {
    return res.status(400).json({ error: 'invalid_student', message: 'Nhập họ tên tối đa 120 ký tự; tên gọi không quá 80 ký tự.' });
  }
  const studentId = crypto.randomUUID();
  const enrollmentId = crypto.randomUUID();
  const addStudent = db.transaction(() => {
    stmt('INSERT INTO students(id,full_name,preferred_name,status) VALUES(?,?,?,\'active\')')
      .run(studentId, fullName, preferredName);
    stmt(`INSERT INTO enrollments(id,student_id,class_id,started_on,status,change_reason)
      VALUES(?,?,?,date('now','localtime'),'active','Thêm vào lớp')`).run(enrollmentId, studentId, classInfo.id);
    const audit = stmt('INSERT INTO audit_events(id,event_type,entity_type,entity_id,details_json) VALUES(?,?,?,?,?)');
    audit.run(crypto.randomUUID(), 'student.created', 'student', studentId, JSON.stringify({ classId: classInfo.id }));
    audit.run(crypto.randomUUID(), 'enrollment.created', 'enrollment', enrollmentId, JSON.stringify({ classId: classInfo.id, studentId }));
  });
  addStudent();
  res.status(201).json({ ok: true, student: { id: studentId, fullName, preferredName, classId: classInfo.id, classCode: classInfo.code } });
});

app.post('/api/classes/:classId/archive', (req, res) => {
  const classInfo = stmt("SELECT id FROM classes WHERE id=? AND status='active'").get(req.params.classId);
  if (!classInfo) return res.status(404).json({ error: 'active_class_not_found' });
  const archiveClass = db.transaction(() => {
    stmt("UPDATE classes SET status='archived', archived_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND status='active'").run(classInfo.id);
    stmt("INSERT INTO audit_events(id,event_type,entity_type,entity_id) VALUES(?, 'class.archived', 'class', ?)").run(crypto.randomUUID(), classInfo.id);
  });
  archiveClass();
  res.json({ ok: true, archived: true });
});

app.post('/api/classes/:classId/promote', (req, res) => {
  const classInfo = stmt(`SELECT c.id,c.code,c.program_id AS programId,c.level_code AS levelCode,
      c.schedule_text AS schedule,p.name AS programName
    FROM classes c JOIN programs p ON p.id=c.program_id
    WHERE c.id=? AND c.status='active'`).get(req.params.classId);
  if (!classInfo) return res.status(404).json({ error: 'active_class_not_found' });
  if (req.body?.demoCompleted !== true) return res.status(400).json({ error: 'demo_confirmation_required', message: 'Xác nhận hoàn tất Demo buổi 14 trước khi lên lớp.' });
  const demoSession = stmt('SELECT attendance_status AS status FROM class_sessions WHERE class_id=? AND session_number=14').get(classInfo.id);
  if (!demoSession || demoSession.status === 'cancelled') return res.status(409).json({ error: 'demo_session_unavailable', message: 'Không tìm thấy buổi Demo hợp lệ của lớp.' });
  const targetLevel = nextLevel[classInfo.levelCode];
  if (!targetLevel) return res.status(409).json({ error: 'no_next_level', message: 'Lớp đã ở cấp cao nhất, không còn cấp tiếp theo.' });
  const newCode = promotedClassCode(classInfo.code, classInfo.programName, classInfo.levelCode, targetLevel);
  if (!newCode) return res.status(409).json({ error: 'class_code_not_supported', message: 'Không thể tự tạo mã lớp tiếp theo từ mã hiện tại.' });
  if (stmt('SELECT 1 FROM classes WHERE code=?').get(newCode)) return res.status(409).json({ error: 'successor_class_exists', message: `Lớp ${newCode} đã tồn tại.` });
  const activeEnrollments = stmt(`SELECT e.id AS enrollmentId,e.student_id AS studentId,s.full_name AS fullName
    FROM enrollments e JOIN students s ON s.id=e.student_id WHERE e.class_id=? AND e.status='active'`).all(classInfo.id);
  const requested = req.body?.studentIds;
  if (!Array.isArray(requested) || requested.length < 1 || requested.length > activeEnrollments.length ||
      requested.some(id => typeof id !== 'string') || new Set(requested).size !== requested.length) {
    return res.status(400).json({ error: 'invalid_promotion_roster', message: 'Chọn ít nhất một học viên đang theo học để tiếp tục.' });
  }
  const activeIds = new Set(activeEnrollments.map(row => row.studentId));
  if (requested.some(id => !activeIds.has(id))) return res.status(400).json({ error: 'invalid_promotion_roster', message: 'Danh sách có học viên không còn ghi danh trong lớp này.' });
  const newClassId = crypto.randomUUID();
  const promoteClass = db.transaction(() => {
    stmt("UPDATE class_sessions SET attendance_status='completed' WHERE class_id=? AND session_number=14 AND attendance_status='scheduled'").run(classInfo.id);
    stmt(`INSERT INTO classes(id,code,program_id,level_code,schedule_text,status)
      VALUES(?,?,?,?,?,'active')`).run(newClassId, newCode, classInfo.programId, targetLevel, classInfo.schedule);
    const updateEnrollment = stmt(`UPDATE enrollments SET status=?,ended_on=date('now','localtime'),change_reason=?
      WHERE id=? AND status='active'`);
    const insertEnrollment = stmt(`INSERT INTO enrollments(id,student_id,class_id,started_on,status,change_reason)
      VALUES(?,?,?,date('now','localtime'),'active',?)`);
    const continuing = new Set(requested);
    for (const enrollment of activeEnrollments) {
      if (continuing.has(enrollment.studentId)) {
        updateEnrollment.run('transferred', `Lên cấp ${targetLevel} sang lớp ${newCode}`, enrollment.enrollmentId);
        insertEnrollment.run(crypto.randomUUID(), enrollment.studentId, newClassId, `Tiếp tục học cấp ${targetLevel}`);
      } else {
        updateEnrollment.run('completed', `Hoàn thành lớp ${classInfo.code}; không tiếp tục lên lớp này`, enrollment.enrollmentId);
      }
    }
    stmt("UPDATE classes SET status='archived',archived_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?").run(classInfo.id);
    const audit = stmt('INSERT INTO audit_events(id,event_type,entity_type,entity_id,details_json) VALUES(?,?,?,?,?)');
    audit.run(crypto.randomUUID(), 'class.promoted', 'class', classInfo.id, JSON.stringify({ successorClassId: newClassId, successorCode: newCode, continuedStudentCount: requested.length }));
    audit.run(crypto.randomUUID(), 'class.created_from_promotion', 'class', newClassId, JSON.stringify({ sourceClassId: classInfo.id, sourceCode: classInfo.code }));
  });
  try {
    promoteClass();
  } catch (error) {
    if (String(error?.code || '').startsWith('SQLITE_CONSTRAINT')) return res.status(409).json({ error: 'promotion_conflict', message: 'Không thể lên lớp do mã lớp hoặc ghi danh bị trùng. Dữ liệu cũ vẫn được giữ.' });
    throw error;
  }
  res.status(201).json({ ok: true, class: { id: newClassId, code: newCode, levelCode: targetLevel }, continuedStudentCount: requested.length });
});

app.get('/api/classes/:classId', (req, res) => {
  const classInfo = stmt(`
    SELECT c.id, c.code, c.program_id AS programId, p.block_code AS block,
      p.name AS programName, c.level_code AS levelCode, c.schedule_text AS schedule,
      c.status, c.created_at AS createdAt
    FROM classes c JOIN programs p ON p.id = c.program_id WHERE c.id = ?
  `).get(req.params.classId);
  if (!classInfo) return res.status(404).json({ error: 'class_not_found' });
  const requestedSessionNumber = Number(req.query.sessionNumber);
  const hasSessionFilter = Number.isInteger(requestedSessionNumber) && requestedSessionNumber >= 1 && requestedSessionNumber <= 14;
  const currentSession = (hasSessionFilter
    ? stmt(`
      SELECT cs.id, cs.session_number AS sessionNumber, cs.session_date AS sessionDate,
        CASE WHEN ct.id IS NOT NULL THEN ct.title ELSE cs.title_snapshot END AS title,
        CASE WHEN ct.id IS NOT NULL THEN ct.content ELSE cs.content_snapshot END AS content,
        cs.attendance_status AS attendanceStatus
      FROM class_sessions cs
      JOIN classes c ON c.id = cs.class_id
      LEFT JOIN course_templates ct
        ON ct.program_id = c.program_id AND ct.level_code = c.level_code AND ct.session_number = cs.session_number
      WHERE cs.class_id = ? AND cs.attendance_status = 'scheduled' AND cs.session_number = ?
      ORDER BY cs.session_number LIMIT 1
    `).get(classInfo.id, requestedSessionNumber)
    : stmt(`
      SELECT cs.id, cs.session_number AS sessionNumber, cs.session_date AS sessionDate,
        CASE WHEN ct.id IS NOT NULL THEN ct.title ELSE cs.title_snapshot END AS title,
        CASE WHEN ct.id IS NOT NULL THEN ct.content ELSE cs.content_snapshot END AS content,
        cs.attendance_status AS attendanceStatus
      FROM class_sessions cs
      JOIN classes c ON c.id = cs.class_id
      LEFT JOIN course_templates ct
        ON ct.program_id = c.program_id AND ct.level_code = c.level_code AND ct.session_number = cs.session_number
      WHERE cs.class_id = ? AND cs.attendance_status = 'scheduled'
      ORDER BY cs.session_number LIMIT 1
    `).get(classInfo.id)) || null;
  const roster = stmt(`
    SELECT s.id, s.full_name AS fullName, s.preferred_name AS preferredName,
      e.id AS enrollmentId, e.started_on AS startedOn,
      o.observation_text AS observationText,
      COALESCE(stp.traits_json, '[]') AS profileTraitsJson
    FROM enrollments e JOIN students s ON s.id = e.student_id
    LEFT JOIN observations o ON o.class_session_id = ? AND o.student_id = s.id AND o.is_internal = 0
    LEFT JOIN student_trait_profiles stp ON stp.student_id = s.id
    WHERE e.class_id = ? AND e.status = 'active'
    ORDER BY s.full_name
  `).all(currentSession?.id || '', classInfo.id);

  // Single bulk query to resolve lastSessionTraits for all active students (eliminates Double N+1)
  const lastTraitsByStudent = new Map();
  if (currentSession && roster.length) {
    const priorRows = stmt(`
      SELECT fr.student_id AS studentId, fv.source_snapshot AS sourceSnapshot
      FROM enrollments e
      JOIN feedback_records fr ON fr.student_id = e.student_id AND fr.status = 'approved'
      JOIN class_sessions cs ON cs.id = fr.class_session_id AND cs.class_id = e.class_id AND cs.session_number < ?
      JOIN feedback_versions fv ON fv.feedback_record_id = fr.id AND fv.version <= fr.current_version
      WHERE e.class_id = ? AND e.status = 'active'
      ORDER BY fr.student_id, cs.session_number DESC, fr.approved_at DESC, fv.version DESC
    `).all(currentSession.sessionNumber, classInfo.id);
    for (const row of priorRows) {
      if (lastTraitsByStudent.has(row.studentId)) continue;
      if (!row.sourceSnapshot || !row.sourceSnapshot.includes('selectedTraits')) continue;
      try {
        const snapshot = JSON.parse(row.sourceSnapshot);
        if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot) && Array.isArray(snapshot.selectedTraits)) {
          lastTraitsByStudent.set(row.studentId, readSelectedTraits(snapshot.selectedTraits) || []);
        }
      } catch {}
    }
  }

  const rosterWithTraits = roster.map(student => {
    let profileTraits = [];
    try { profileTraits = JSON.parse(student.profileTraitsJson); } catch {}
    const { profileTraitsJson, ...row } = student;
    return { ...row, profileTraits, lastSessionTraits: lastTraitsByStudent.get(student.id) || [] };
  });
  res.json({ class: classInfo, roster: rosterWithTraits, currentSession });
});

app.post('/api/classes/:classId/sessions/ensure', (req, res) => {
  const classInfo = stmt(`SELECT id,program_id AS programId,level_code AS levelCode FROM classes WHERE id=? AND status='active'`).get(req.params.classId);
  if (!classInfo) return res.status(404).json({ error: 'class_not_found' });
  const existing = stmt('SELECT session_number AS sessionNumber FROM class_sessions WHERE class_id=?').all(classInfo.id);
  const present = new Set(existing.map(row => row.sessionNumber));
  if (present.size >= 14) return res.json({ ok: true, created: 0, total: 14 });
  const insert = stmt(`INSERT INTO class_sessions
    (id,class_id,session_number,session_date,title_snapshot,content_snapshot,attendance_status)
    VALUES(?,?,?, '', ?, ?, 'scheduled')`);
  const findTemplate = stmt(`SELECT title,content FROM course_templates WHERE program_id=? AND level_code=? AND session_number=?`);
  const createMissing = db.transaction(() => {
    for (let number = 1; number <= 14; number++) {
      if (present.has(number)) continue;
      const template = findTemplate.get(classInfo.programId, classInfo.levelCode, number);
      insert.run(crypto.randomUUID(), classInfo.id, number, template?.title || '', template?.content || '');
    }
  });
  createMissing();
  res.json({ ok: true, created: 14 - present.size, total: 14 });
});

app.get('/api/students/:studentId/traits', (req, res) => {
  const student = stmt('SELECT id FROM students WHERE id=?').get(req.params.studentId);
  if (!student) return res.status(404).json({ error: 'student_not_found' });
  const profile = stmt('SELECT traits_json AS traitsJson,version,updated_at AS updatedAt FROM student_trait_profiles WHERE student_id=?').get(student.id);
  let traits = [];
  try { traits = profile ? JSON.parse(profile.traitsJson) : []; } catch {}
  res.json({ studentId: student.id, traits, version: profile?.version || 0, updatedAt: profile?.updatedAt || null });
});

app.put('/api/students/:studentId/traits', (req, res) => {
  const student = stmt('SELECT id FROM students WHERE id=?').get(req.params.studentId);
  if (!student) return res.status(404).json({ error: 'student_not_found' });
  const selected = readSelectedTraits(req.body?.traits);
  if (!selected) return res.status(400).json({ error: 'invalid_selected_traits', message: 'Có đặc điểm học viên không hợp lệ.' });
  const traits = [...allowedFeedbackTraits].filter(trait => selected.includes(trait));
  const traitsJson = JSON.stringify(traits);
  const result = db.transaction(() => {
    const existing = stmt('SELECT traits_json AS traitsJson,version FROM student_trait_profiles WHERE student_id=?').get(student.id);
    if (existing?.traitsJson === traitsJson) return { traits, version: existing.version, changed: false };
    const version = (existing?.version || 0) + 1;
    stmt(`INSERT INTO student_trait_profiles(student_id,traits_json,version) VALUES(?,?,?)
      ON CONFLICT(student_id) DO UPDATE SET traits_json=excluded.traits_json,version=excluded.version,
      updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')`).run(student.id, traitsJson, version);
    stmt('INSERT INTO student_trait_profile_versions(id,student_id,version,traits_json) VALUES(?,?,?,?)')
      .run(crypto.randomUUID(), student.id, version, traitsJson);
    stmt(`INSERT INTO audit_events(id,event_type,entity_type,entity_id) VALUES(?, 'student.traits_saved', 'student', ?)`)
      .run(crypto.randomUUID(), student.id);
    return { traits, version, changed: true };
  })();
  res.json({ ok: true, ...result });
});

function activeSessionStudent(sessionId, studentId) {
  return stmt(`
    SELECT cs.id AS sessionId, cs.class_id AS classId, cs.session_number AS sessionNumber,
      cs.session_date AS sessionDate,
      CASE WHEN cs.attendance_status = 'scheduled' AND ct.id IS NOT NULL THEN ct.title ELSE cs.title_snapshot END AS curriculumTitle,
      CASE WHEN cs.attendance_status = 'scheduled' AND ct.id IS NOT NULL THEN ct.content ELSE cs.content_snapshot END AS curriculumContent,
      cs.attendance_status AS attendanceStatus,
      s.id AS studentId, s.full_name AS studentName
    FROM class_sessions cs
    JOIN classes c ON c.id = cs.class_id
    LEFT JOIN course_templates ct
      ON ct.program_id = c.program_id AND ct.level_code = c.level_code AND ct.session_number = cs.session_number
    JOIN enrollments e ON e.class_id = cs.class_id AND e.student_id = ? AND e.status = 'active'
    JOIN students s ON s.id = e.student_id
    WHERE cs.id = ?
  `).get(studentId, sessionId);
}

function curriculumBrief(content) {
  const lines = String(content || '')
    .replace(/([\p{Ll}\d])(?=\p{Lu})/gu, '$1\n')
    .replace(/([.!?])(?=\p{Lu})/gu, '$1\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
  const homework = [];
  const topics = [];
  for (const line of lines) {
    if (/^bài tập(?: về nhà)?\s*[:：]/i.test(line)) homework.push(line);
    else topics.push(line);
  }
  return { lines, topics, homework };
}

function classFeedbackContext(sessionId) {
  const session = stmt(`SELECT cs.id AS sessionId,cs.class_id AS classId,c.code AS classCode,cs.session_number AS sessionNumber,
      cs.session_date AS sessionDate,
      p.name AS programName,
      CASE WHEN cs.attendance_status='scheduled' AND ct.id IS NOT NULL THEN ct.title ELSE cs.title_snapshot END AS title,
      CASE WHEN cs.attendance_status='scheduled' AND ct.id IS NOT NULL THEN ct.content ELSE cs.content_snapshot END AS content
    FROM class_sessions cs
    JOIN classes c ON c.id=cs.class_id
    JOIN programs p ON p.id=c.program_id
    LEFT JOIN course_templates ct ON ct.program_id=c.program_id AND ct.level_code=c.level_code AND ct.session_number=cs.session_number
    WHERE cs.id=? AND cs.attendance_status<>'cancelled'`).get(sessionId);
  if (!session) return null;
  const brief = curriculumBrief(session.content);
  return {
    sessionId: session.sessionId,
    classId: session.classId,
    classCode: session.classCode,
    sessionNumber: session.sessionNumber,
    sessionDate: session.sessionDate,
    lesson: { title: session.title || '', topics: brief.topics, homework: brief.homework, curriculumContent: brief.topics.join('\n') },
    curriculumLines: brief.lines,
  };
}

function anonymizeFeedbackText(content, names) {
  let result = String(content || '');
  const uniqueNames = [...new Set(names.filter(name => typeof name === 'string').map(name => name.trim()).filter(name => name.length >= 2))]
    .sort((a, b) => b.length - a.length);
  for (const name of uniqueNames) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    result = result.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'giu'), '[học viên]');
  }
  return result;
}

function approvedFeedbackStrength(content) {
  const match = String(content || '').match(/Điểm mạnh\s*\n([\s\S]*?)(?:\n\s*(?:Điểm cần cải thiện|Lời khuyên)|$)/i);
  return match?.[1]?.trim() || '';
}

function readClassFeedback(sessionId) {
  return stmt(`SELECT r.id AS recordId,r.status,v.version,v.content,v.model_name AS modelName
    FROM class_feedback_records r JOIN class_feedback_versions v
      ON v.class_feedback_record_id=r.id AND v.version=r.current_version
    WHERE r.class_session_id=?`).get(sessionId) || null;
}

app.get('/api/sessions/:sessionId/class-feedback', (req, res) => {
  const context = classFeedbackContext(req.params.sessionId);
  if (!context) return res.status(404).json({ error: 'session_not_found' });
  const feedback = readClassFeedback(context.sessionId);
  if (!feedback) return res.status(404).json({ error: 'class_feedback_not_found' });
  res.json({ ok: true, feedback: { ...feedback, sessionNumber: context.sessionNumber, hasLessonContent: Boolean(context.lesson.title || context.lesson.topics.length) } });
});

app.post('/api/sessions/:sessionId/class-feedback/draft', async (req, res) => {
  const context = classFeedbackContext(req.params.sessionId);
  if (!context) return res.status(404).json({ error: 'session_not_found' });
  const traitsByStudentId = req.body?.traitsByStudentId;
  if (!traitsByStudentId || typeof traitsByStudentId !== 'object' || Array.isArray(traitsByStudentId)) {
    return res.status(400).json({ error: 'invalid_selected_traits', message: 'Thiếu lựa chọn đặc điểm đã rà soát của lớp.' });
  }
  const students = stmt("SELECT student_id AS studentId FROM enrollments WHERE class_id=? AND status='active'").all(context.classId);
  const traitCounts = new Map();
  for (const student of students) {
    const selectedTraits = readSelectedTraits(traitsByStudentId[student.studentId] || []);
    if (!selectedTraits) return res.status(400).json({ error: 'invalid_selected_traits', message: 'Có đặc điểm học viên không hợp lệ.' });
    for (const trait of selectedTraits) {
      if (positiveFeedbackTraits.has(trait)) traitCounts.set(trait, (traitCounts.get(trait) || 0) + 1);
    }
  }
  const cohortEvidence = [...traitCounts]
    .filter(([, count]) => count >= 2)
    .map(([trait, studentCount]) => ({ trait, studentCount }));
  const savedFeedbackRows = stmt(`SELECT s.full_name AS fullName,s.preferred_name AS preferredName,fv.content
    FROM feedback_records fr
    JOIN students s ON s.id=fr.student_id
    JOIN feedback_versions fv ON fv.feedback_record_id=fr.id AND fv.version=fr.current_version
    WHERE fr.class_session_id=? AND fr.status='approved'
    ORDER BY s.full_name`).all(context.sessionId);
  const reviewedFeedback = savedFeedbackRows.map(row => ({
    strength: anonymizeFeedbackText(approvedFeedbackStrength(row.content), [row.fullName, row.preferredName]),
  })).filter(item => item.strength);

  try {
    const generated = await createClassMessageDraft({
      sessionId: context.sessionId,
      classId: context.classId,
      classCode: context.classCode,
      sessionNumber: context.sessionNumber,
      lesson: { title: context.lesson.title, topics: context.lesson.topics, curriculumContent: context.lesson.curriculumContent },
    }, cohortEvidence, reviewedFeedback);
    if (generated.classMessage.length > 1600) {
      return res.status(502).json({ error: 'invalid_ai_response', message: 'Thông báo chung vượt giới hạn độ dài; hãy tạo lại.' });
    }
    const feedback = db.transaction(() => {
      const existing = stmt('SELECT id,current_version AS currentVersion FROM class_feedback_records WHERE class_session_id=?').get(context.sessionId);
      const recordId = existing?.id || crypto.randomUUID();
      const version = (existing?.currentVersion || 0) + 1;
      if (existing) {
        stmt("UPDATE class_feedback_records SET status='draft',current_version=?,approved_at=NULL WHERE id=?").run(version, recordId);
      } else {
        stmt("INSERT INTO class_feedback_records(id,class_session_id,status,current_version) VALUES(?,?,'draft',?)").run(recordId, context.sessionId, version);
      }
      const sourceSnapshot = JSON.stringify({ ...context, cohortEvidence, reviewedFeedbackCount: reviewedFeedback.length });
      stmt(`INSERT INTO class_feedback_versions(id,class_feedback_record_id,version,content,source_snapshot,origin,model_name)
        VALUES(?,?,?,?,?,'ai',?)`).run(crypto.randomUUID(), recordId, version, generated.classMessage, sourceSnapshot, generated.model);
      stmt(`INSERT INTO audit_events(id,event_type,entity_type,entity_id) VALUES(?, 'class_feedback.draft_regenerated', 'class_feedback_record', ?)`)
        .run(crypto.randomUUID(), recordId);
      return { recordId, status: 'draft', version, content: generated.classMessage, modelName: generated.model,
        sessionNumber: context.sessionNumber, hasLessonContent: Boolean(context.lesson.title || context.lesson.topics.length),
        reviewedFeedbackCount: reviewedFeedback.length };
    })();
    res.json({ ok: true, feedback });
  } catch (error) {
    if (error.code === 'gemini_not_configured' || error.code === 'invalid_ai_response' || error.code === 'ai_response_incomplete') {
      return res.status(502).json({ error: error.code, message: error.message });
    }
    if (String(error?.code || '').startsWith('SQLITE_')) {
      console.error('Class feedback regeneration save failed:', { code: error.code, name: error?.name || 'Error' });
      return res.status(500).json({ error: 'class_feedback_save_failed', message: 'Gemini đã phản hồi nhưng không lưu được thông báo chung vào SQLite.' });
    }
    const details = geminiProviderDetails(error);
    console.error('Gemini class feedback regeneration failed:', { status: details.status, code: details.code, name: error?.name || 'Error' });
    res.status(502).json({ error: 'gemini_request_failed', providerStatus: details.status, providerCode: details.code,
      message: `${geminiFailureMessage(error)}${details.detail ? ` Chi tiết Google: ${details.detail}` : ''}` });
  }
});

app.put('/api/class-feedback/:recordId/save', (req, res) => {
  const content = typeof req.body?.content === 'string' ? req.body.content.trim() : '';
  if (!content || content.length > 1600) return res.status(400).json({ error: 'invalid_class_feedback', message: 'Nhận xét chung cần có nội dung và không quá 1.600 ký tự.' });
  const record = stmt('SELECT id,class_session_id AS sessionId,current_version AS currentVersion FROM class_feedback_records WHERE id=?')
    .get(req.params.recordId);
  if (!record) return res.status(404).json({ error: 'class_feedback_not_found' });
  const result = db.transaction(() => {
    const previous = stmt('SELECT source_snapshot AS sourceSnapshot,model_name AS modelName FROM class_feedback_versions WHERE class_feedback_record_id=? AND version=?')
      .get(record.id, record.currentVersion);
    const version = record.currentVersion + 1;
    stmt(`UPDATE class_feedback_records SET status='approved',current_version=?,approved_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?`)
      .run(version, record.id);
    stmt(`INSERT INTO class_feedback_versions(id,class_feedback_record_id,version,content,source_snapshot,origin,model_name)
      VALUES(?,?,?,?,?,'teacher',?)`).run(crypto.randomUUID(), record.id, version, content, previous?.sourceSnapshot || '{}', previous?.modelName || '');
    stmt(`INSERT INTO audit_events(id,event_type,entity_type,entity_id) VALUES(?, 'class_feedback.saved_approved', 'class_feedback_record', ?)`)
      .run(crypto.randomUUID(), record.id);
    return { recordId: record.id, version, status: 'approved', content, modelName: previous?.modelName || '' };
  })();
  res.json({ ok: true, feedback: result });
});

function feedbackSourceSnapshot(recordId, maxVersion, requiredField = null) {
  const versions = stmt(`
    SELECT source_snapshot AS sourceSnapshot
    FROM feedback_versions
    WHERE feedback_record_id = ? AND version <= ?
    ORDER BY version DESC
  `).all(recordId, maxVersion);
  for (const row of versions) {
    if (requiredField && (!row.sourceSnapshot || !row.sourceSnapshot.includes(requiredField))) continue;
    try {
      const snapshot = JSON.parse(row.sourceSnapshot || '{}');
      if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot) &&
          Object.keys(snapshot).some(key => key !== 'finalizedFromVersion') &&
          (!requiredField || Object.hasOwn(snapshot, requiredField))) return snapshot;
    } catch {}
  }
  return {};
}

function feedbackContext(sessionId, studentId, selectedTraits = [], currentTraitsReviewed = false) {
  const session = activeSessionStudent(sessionId, studentId);
  if (!session) return null;
  const currentObservation = stmt(`
    SELECT id, observation_text AS text, verification_status AS verificationStatus
    FROM observations WHERE class_session_id = ? AND student_id = ? AND is_internal = 0
  `).get(sessionId, studentId) || null;
  const recentObservations = stmt(`
    SELECT o.id, cs.session_date AS date, o.observation_text AS text
    FROM observations o JOIN class_sessions cs ON cs.id = o.class_session_id
    WHERE o.student_id = ? AND cs.class_id = ? AND o.class_session_id <> ? AND o.is_internal = 0
      AND o.verification_status = 'verified'
      AND cs.session_date BETWEEN date(?, '-21 days') AND ?
    ORDER BY cs.session_date DESC, o.created_at DESC LIMIT 12
  `).all(studentId, session.classId, sessionId, session.sessionDate, session.sessionDate);
  const previousFeedbackRows = stmt(`
    SELECT fr.id, cs.session_number AS sessionNumber, fv.content, fv.source_snapshot AS sourceSnapshot
    FROM feedback_records fr
    JOIN class_sessions cs ON cs.id = fr.class_session_id
    JOIN feedback_versions fv ON fv.feedback_record_id = fr.id AND fv.version = fr.current_version
    WHERE fr.student_id = ? AND cs.class_id = ? AND fr.class_session_id <> ?
      AND fr.status = 'approved'
      AND cs.session_number < ?
    ORDER BY cs.session_number DESC
    LIMIT 6
  `).all(studentId, session.classId, sessionId, session.sessionNumber);
  const assessment = stmt(`
    SELECT a.id, a.practice_score AS practiceScore, a.checkpoint_score AS checkpointScore,
      a.demo_outcome AS demoOutcome, a.demo_note AS demoNote,
      rv.name AS rubricName, rv.version AS rubricVersion
    FROM assessments a JOIN rubric_versions rv ON rv.id = a.rubric_version_id
    WHERE a.class_session_id = ? AND a.student_id = ?
  `).get(sessionId, studentId) || null;
  const scores = assessment ? stmt(`
    SELECT rc.label, sc.score, rc.max_score AS maxScore
    FROM assessment_scores sc JOIN rubric_criteria rc ON rc.id = sc.criterion_id
    WHERE sc.assessment_id = ? ORDER BY rc.position
  `).all(assessment.id) : [];
  const curriculum = curriculumBrief(session.curriculumContent);
  const context = {
    lesson: {
      title: session.curriculumTitle,
      curriculumContent: curriculum.lines.join('\n'),
      topics: curriculum.topics,
      homework: curriculum.homework,
    },
    currentObservation: currentObservation?.verificationStatus === 'verified' ? currentObservation.text : '',
    recentObservations: recentObservations.map(row => ({ date: row.date, text: row.text })),
    previousSavedFeedback: previousFeedbackRows.map(row => ({
      sessionNumber: row.sessionNumber,
      content: row.content.slice(0, 1200),
    })),
    previousTraitSnapshots: previousFeedbackRows.map(row => {
      let snapshot = {};
      try { snapshot = JSON.parse(row.sourceSnapshot || '{}'); } catch {}
      return {
        sessionNumber: row.sessionNumber,
        reviewed: snapshot.currentTraitsReviewed === true,
        traits: Array.isArray(snapshot.selectedTraits) ? readSelectedTraits(snapshot.selectedTraits) || [] : null,
      };
    }),
    assessment: assessment ? { ...assessment, criteria: scores } : null,
    selectedTraits,
    currentTraitsReviewed,
  };
  if (!context.selectedTraits.length && !currentTraitsReviewed) {
    const profile = stmt('SELECT traits_json AS traitsJson FROM student_trait_profiles WHERE student_id=?').get(studentId);
    try { context.selectedTraits = JSON.parse(profile?.traitsJson || '[]'); } catch { context.selectedTraits = []; }
    if (!context.selectedTraits.length) {
      const priorTraitRows = stmt(`
        SELECT fv.source_snapshot AS sourceSnapshot
        FROM feedback_records fr
        JOIN class_sessions cs ON cs.id = fr.class_session_id
        JOIN feedback_versions fv ON fv.feedback_record_id = fr.id AND fv.version <= fr.current_version
        WHERE fr.student_id = ? AND cs.class_id = ? AND cs.session_number < ? AND fr.status = 'approved'
        ORDER BY cs.session_number DESC, fr.approved_at DESC, fv.version DESC
      `).all(studentId, session.classId, session.sessionNumber);
      for (const row of priorTraitRows) {
        if (!row.sourceSnapshot || !row.sourceSnapshot.includes('selectedTraits')) continue;
        try {
          const saved = JSON.parse(row.sourceSnapshot);
          if (saved && typeof saved === 'object' && !Array.isArray(saved) && Array.isArray(saved.selectedTraits)) {
            context.selectedTraits = readSelectedTraits(saved.selectedTraits) || [];
            break;
          }
        } catch {}
      }
    }
  }
  return { session, currentObservation, recentObservations, previousFeedbackRows, context };
}

app.post('/api/sessions/:sessionId/feedback-preview/:studentId', (req, res) => {
  const selectedTraits = readSelectedTraits(req.body?.selectedTraits);
  if (!selectedTraits) return res.status(400).json({ error: 'invalid_selected_traits' });
  const result = feedbackContext(req.params.sessionId, req.params.studentId, selectedTraits);
  if (!result) return res.status(404).json({ error: 'session_or_student_not_found' });
  res.json({ studentName: result.session.studentName, context: result.context, aiConfigured: geminiConfigured(), model: geminiModel });
});

app.put('/api/sessions/:sessionId/observations/:studentId', (req, res) => {
  const observationText = req.body?.text;
  if (typeof observationText !== 'string' || !observationText.trim() || observationText.length > 4000) {
    return res.status(400).json({ error: 'observation_required_or_too_long' });
  }
  if (!activeSessionStudent(req.params.sessionId, req.params.studentId)) return res.status(404).json({ error: 'session_or_student_not_found' });
  const saved = db.transaction(() => {
    const existing = stmt('SELECT id FROM observations WHERE class_session_id = ? AND student_id = ?')
      .get(req.params.sessionId, req.params.studentId);
    const id = existing?.id || crypto.randomUUID();
    stmt(`
      INSERT INTO observations(id,class_session_id,student_id,observation_text,source,verification_status,is_internal)
      VALUES(?,?,?,?,'teacher','verified',0)
      ON CONFLICT(class_session_id,student_id) DO UPDATE SET
        observation_text=excluded.observation_text, verification_status='verified',
        updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    `).run(id, req.params.sessionId, req.params.studentId, observationText.trim());
    stmt(`INSERT INTO observation_versions(id,observation_id,observation_text,verification_status) VALUES(?,?,?,'verified')`)
      .run(crypto.randomUUID(), id, observationText.trim());
    stmt(`INSERT INTO audit_events(id,event_type,entity_type,entity_id) VALUES(?, 'observation.saved', 'observation', ?)`)
      .run(crypto.randomUUID(), id);
    return id;
  })();
  res.json({ ok: true, observationId: saved });
});

function checkpointAssessmentInfo(sessionId) {
  const session = stmt(`
    SELECT cs.id, cs.class_id AS classId, cs.session_number AS sessionNumber,
      c.program_id AS programId, c.level_code AS levelCode, p.block_code AS blockCode
    FROM class_sessions cs JOIN classes c ON c.id=cs.class_id JOIN programs p ON p.id=c.program_id
    WHERE cs.id=?
  `).get(sessionId);
  if (!session) return { error: 'session_not_found' };
  const allowed = session.blockCode === 'robotics' ? [4, 8] : session.blockCode === 'coding' ? [5, 9] : [];
  if (!allowed.includes(session.sessionNumber)) return { error: 'not_checkpoint_session' };
  const rubric = stmt(`SELECT id,name,version FROM rubric_versions WHERE program_id=? AND level_code=? AND assessment_kind='checkpoint'
    ORDER BY version DESC LIMIT 1`).get(session.programId, session.levelCode);
  if (!rubric) return { error: 'checkpoint_rubric_missing' };
  const criteria = stmt(`SELECT id,criterion_key AS key,label,max_score AS maxScore,weight,position
    FROM rubric_criteria WHERE rubric_version_id=? ORDER BY position`).all(rubric.id);
  return { session, rubric, criteria };
}

app.get('/api/sessions/:sessionId/assessments/:studentId', (req, res) => {
  const info = checkpointAssessmentInfo(req.params.sessionId);
  if (info.error) return res.status(info.error === 'session_not_found' ? 404 : 422).json({ error: info.error,
    message: info.error === 'not_checkpoint_session' ? 'Chỉ lưu rubric ở buổi Checkpoint theo chương trình.' : 'Không tải được rubric Checkpoint.' });
  const enrollment = stmt(`SELECT 1 FROM enrollments WHERE class_id=? AND student_id=? AND status='active'`).get(info.session.classId, req.params.studentId);
  if (!enrollment) return res.status(404).json({ error: 'student_not_in_class' });
  const assessment = stmt(`SELECT id,practice_score AS practiceScore,checkpoint_score AS checkpointScore,version
    FROM assessments WHERE class_session_id=? AND student_id=?`).get(req.params.sessionId, req.params.studentId) || null;
  const scores = assessment ? stmt('SELECT criterion_id AS criterionId,score FROM assessment_scores WHERE assessment_id=?').all(assessment.id) : [];
  res.json({ sessionNumber: info.session.sessionNumber, rubric: info.rubric, criteria: info.criteria, assessment, scores });
});

app.put('/api/sessions/:sessionId/assessments/:studentId', (req, res) => {
  const info = checkpointAssessmentInfo(req.params.sessionId);
  if (info.error) return res.status(info.error === 'session_not_found' ? 404 : 422).json({ error: info.error,
    message: info.error === 'not_checkpoint_session' ? 'Chỉ lưu rubric ở buổi Checkpoint theo chương trình.' : 'Không tải được rubric Checkpoint.' });
  const enrollment = stmt(`SELECT 1 FROM enrollments WHERE class_id=? AND student_id=? AND status='active'`).get(info.session.classId, req.params.studentId);
  if (!enrollment) return res.status(404).json({ error: 'student_not_in_class' });
  const incoming = req.body?.scores;
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return res.status(400).json({ error: 'invalid_scores' });
  const expectedIds = new Set(info.criteria.map(item => item.id));
  if (info.criteria.length !== 9 || Object.keys(incoming).length !== expectedIds.size || Object.keys(incoming).some(id => !expectedIds.has(id))) {
    return res.status(400).json({ error: 'incomplete_rubric_scores', message: 'Nhập điểm cho đủ 9 tiêu chí Checkpoint.' });
  }
  const scoreRows = info.criteria.map(item => ({ criterionId: item.id, score: Number(incoming[item.id]) }));
  if (scoreRows.some(item => !Number.isFinite(item.score) || item.score < 0 || item.score > 5)) return res.status(400).json({ error: 'score_out_of_range', message: 'Điểm mỗi tiêu chí phải từ 0 đến 5.' });
  const parseOptionalScore = value => value === '' || value === null || value === undefined ? null : Number(value);
  const practiceScore = parseOptionalScore(req.body?.practiceScore);
  const checkpointScore = parseOptionalScore(req.body?.checkpointScore);
  if ([practiceScore, checkpointScore].some(value => value !== null && (!Number.isFinite(value) || value < 0 || value > 5))) {
    return res.status(400).json({ error: 'score_out_of_range', message: 'Practice/Checkpoint Score phải từ 0 đến 5.' });
  }
  const result = db.transaction(() => {
    const existing = stmt('SELECT id,version FROM assessments WHERE class_session_id=? AND student_id=?').get(req.params.sessionId, req.params.studentId);
    const id = existing?.id || crypto.randomUUID();
    const version = (existing?.version || 0) + 1;
    if (existing) {
      stmt(`UPDATE assessments SET rubric_version_id=?,practice_score=?,checkpoint_score=?,version=?,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?`)
        .run(info.rubric.id, practiceScore, checkpointScore, version, id);
    } else {
      stmt(`INSERT INTO assessments(id,class_session_id,student_id,rubric_version_id,practice_score,checkpoint_score,version)
        VALUES(?,?,?,?,?,?,?)`).run(id, req.params.sessionId, req.params.studentId, info.rubric.id, practiceScore, checkpointScore, version);
    }
    stmt('DELETE FROM assessment_scores WHERE assessment_id=?').run(id);
    const insertScore = stmt('INSERT INTO assessment_scores(assessment_id,criterion_id,score) VALUES(?,?,?)');
    scoreRows.forEach(item => insertScore.run(id, item.criterionId, item.score));
    const snapshot = { rubricVersionId: info.rubric.id, practiceScore, checkpointScore, scores: scoreRows };
    stmt('INSERT INTO assessment_versions(id,assessment_id,version,snapshot_json) VALUES(?,?,?,?)')
      .run(crypto.randomUUID(), id, version, JSON.stringify(snapshot));
    stmt(`INSERT INTO audit_events(id,event_type,entity_type,entity_id) VALUES(?, 'assessment.saved', 'assessment', ?)`)
      .run(crypto.randomUUID(), id);
    return { id, version, scoreRows, practiceScore, checkpointScore };
  })();
  res.json({ ok: true, assessment: result, rubric: info.rubric });
});

function buildBatchFeedbackContexts(classContext, roster, traitsByStudentId, currentTraitsReviewed) {
  const { sessionId, classId, sessionNumber, sessionDate } = classContext;

  // 1. Existing feedback statuses for this session
  const existingStatusByStudent = new Map(
    stmt('SELECT student_id AS studentId, status FROM feedback_records WHERE class_session_id = ?')
      .all(sessionId)
      .map(row => [row.studentId, row.status])
  );

  // 2. Current observations for this session
  const currentObsByStudent = new Map(
    stmt(`SELECT student_id AS studentId, id, observation_text AS text, verification_status AS verificationStatus
      FROM observations WHERE class_session_id = ? AND is_internal = 0`)
      .all(sessionId)
      .map(row => [row.studentId, row])
  );

  // 3. Recent observations (21 days, top 12 per student) in a single query
  const recentObsByStudent = new Map();
  if (sessionDate) {
    const recentRows = stmt(`
      SELECT studentId, id, date, text FROM (
        SELECT o.student_id AS studentId, o.id, cs.session_date AS date, o.observation_text AS text,
          ROW_NUMBER() OVER (PARTITION BY o.student_id ORDER BY cs.session_date DESC, o.created_at DESC) AS rn
        FROM observations o
        JOIN class_sessions cs ON cs.id = o.class_session_id
        JOIN enrollments e ON e.class_id = cs.class_id AND e.student_id = o.student_id AND e.status = 'active'
        WHERE cs.class_id = ? AND o.class_session_id <> ? AND o.is_internal = 0
          AND o.verification_status = 'verified'
          AND cs.session_date BETWEEN date(?, '-21 days') AND ?
      ) WHERE rn <= 12
    `).all(classId, sessionId, sessionDate, sessionDate);
    for (const row of recentRows) {
      let list = recentObsByStudent.get(row.studentId);
      if (!list) { list = []; recentObsByStudent.set(row.studentId, list); }
      list.push(row);
    }
  }

  // 4. Previous approved feedback (top 6 per student) in a single query
  const prevFeedbackByStudent = new Map();
  const prevRows = stmt(`
    SELECT studentId, id, sessionNumber, content, sourceSnapshot FROM (
      SELECT fr.student_id AS studentId, fr.id, cs.session_number AS sessionNumber, fv.content, fv.source_snapshot AS sourceSnapshot,
        ROW_NUMBER() OVER (PARTITION BY fr.student_id ORDER BY cs.session_number DESC) AS rn
      FROM feedback_records fr
      JOIN class_sessions cs ON cs.id = fr.class_session_id
      JOIN enrollments e ON e.class_id = cs.class_id AND e.student_id = fr.student_id AND e.status = 'active'
      JOIN feedback_versions fv ON fv.feedback_record_id = fr.id AND fv.version = fr.current_version
      WHERE cs.class_id = ? AND fr.class_session_id <> ? AND fr.status = 'approved' AND cs.session_number < ?
    ) WHERE rn <= 6
    ORDER BY studentId, sessionNumber DESC
  `).all(classId, sessionId, sessionNumber);
  for (const row of prevRows) {
    let list = prevFeedbackByStudent.get(row.studentId);
    if (!list) { list = []; prevFeedbackByStudent.set(row.studentId, list); }
    list.push(row);
  }

  // 5. Assessments + 6. Assessment scores in bulk
  const assessmentsByStudent = new Map();
  const assessmentRows = stmt(`
    SELECT a.student_id AS studentId, a.id, a.practice_score AS practiceScore, a.checkpoint_score AS checkpointScore,
      a.demo_outcome AS demoOutcome, a.demo_note AS demoNote,
      rv.name AS rubricName, rv.version AS rubricVersion
    FROM assessments a
    JOIN rubric_versions rv ON rv.id = a.rubric_version_id
    WHERE a.class_session_id = ?
  `).all(sessionId);
  for (const row of assessmentRows) {
    const { studentId, ...rest } = row;
    assessmentsByStudent.set(studentId, rest);
  }

  const scoresByAssessment = new Map();
  if (assessmentRows.length) {
    const scoreRows = stmt(`
      SELECT sc.assessment_id AS assessmentId, rc.label, sc.score, rc.max_score AS maxScore
      FROM assessment_scores sc
      JOIN assessments a ON a.id = sc.assessment_id
      JOIN rubric_criteria rc ON rc.id = sc.criterion_id
      WHERE a.class_session_id = ?
      ORDER BY sc.assessment_id, rc.position
    `).all(sessionId);
    for (const row of scoreRows) {
      let list = scoresByAssessment.get(row.assessmentId);
      if (!list) { list = []; scoresByAssessment.set(row.assessmentId, list); }
      list.push({ label: row.label, score: row.score, maxScore: row.maxScore });
    }
  }

  // Optional fallback profiles/prior traits ONLY when currentTraitsReviewed is false
  let profileTraitsByStudent = null;
  let priorTraitsByStudent = null;
  if (!currentTraitsReviewed) {
    profileTraitsByStudent = new Map();
    const profileRows = stmt(`
      SELECT stp.student_id AS studentId, stp.traits_json AS traitsJson
      FROM enrollments e
      JOIN student_trait_profiles stp ON stp.student_id = e.student_id
      WHERE e.class_id = ? AND e.status = 'active'
    `).all(classId);
    for (const row of profileRows) {
      try { profileTraitsByStudent.set(row.studentId, JSON.parse(row.traitsJson || '[]')); } catch {}
    }
    priorTraitsByStudent = new Map();
    const priorTraitRows = stmt(`
      SELECT fr.student_id AS studentId, fv.source_snapshot AS sourceSnapshot
      FROM enrollments e
      JOIN feedback_records fr ON fr.student_id = e.student_id AND fr.status = 'approved'
      JOIN class_sessions cs ON cs.id = fr.class_session_id AND cs.class_id = e.class_id AND cs.session_number < ?
      JOIN feedback_versions fv ON fv.feedback_record_id = fr.id AND fv.version <= fr.current_version
      WHERE e.class_id = ? AND e.status = 'active'
      ORDER BY fr.student_id, cs.session_number DESC, fr.approved_at DESC, fv.version DESC
    `).all(sessionNumber, classId);
    for (const row of priorTraitRows) {
      if (priorTraitsByStudent.has(row.studentId)) continue;
      if (!row.sourceSnapshot || !row.sourceSnapshot.includes('selectedTraits')) continue;
      try {
        const snap = JSON.parse(row.sourceSnapshot);
        if (snap && typeof snap === 'object' && !Array.isArray(snap) && Array.isArray(snap.selectedTraits)) {
          priorTraitsByStudent.set(row.studentId, readSelectedTraits(snap.selectedTraits) || []);
        }
      } catch {}
    }
  }

  const eligible = [];
  const skipped = [];
  for (const student of roster) {
    if (existingStatusByStudent.get(student.id) === 'approved') {
      skipped.push({ studentId: student.id, studentName: student.fullName, reason: 'Nhận xét buổi này đã được giảng viên lưu; giữ nguyên để tránh ghi đè.' });
      continue;
    }
    let selectedTraits = readSelectedTraits(traitsByStudentId[student.id] || []);
    if (!selectedTraits) return { error: 'invalid_selected_traits' };
    if (!selectedTraits.length && !currentTraitsReviewed) {
      selectedTraits = profileTraitsByStudent?.get(student.id) || [];
      if (!selectedTraits.length) selectedTraits = priorTraitsByStudent?.get(student.id) || [];
    }

    const currentObservation = currentObsByStudent.get(student.id) || null;
    const recentObservations = recentObsByStudent.get(student.id) || [];
    const previousFeedbackRows = prevFeedbackByStudent.get(student.id) || [];
    const assessment = assessmentsByStudent.get(student.id) || null;
    const scores = assessment ? (scoresByAssessment.get(assessment.id) || []) : [];

    const context = {
      currentObservation: currentObservation?.verificationStatus === 'verified' ? currentObservation.text : '',
      recentObservations: recentObservations.map(row => ({ date: row.date, text: row.text })),
      previousSavedFeedback: previousFeedbackRows.map(row => ({
        sessionNumber: row.sessionNumber,
        content: row.content.slice(0, 1200),
      })),
      previousTraitSnapshots: previousFeedbackRows.map(row => {
        let snapshot = {};
        try { snapshot = JSON.parse(row.sourceSnapshot || '{}'); } catch {}
        return {
          sessionNumber: row.sessionNumber,
          reviewed: snapshot.currentTraitsReviewed === true,
          traits: Array.isArray(snapshot.selectedTraits) ? readSelectedTraits(snapshot.selectedTraits) || [] : null,
        };
      }),
      assessment: assessment ? { ...assessment, criteria: scores } : null,
      selectedTraits,
      currentTraitsReviewed,
    };

    const hasVerifiedObservation = currentObservation?.verificationStatus === 'verified';
    const hasSavedAssessment = Boolean(context.assessment?.criteria?.length);
    const hasConfirmedTraits = Boolean(context.selectedTraits.length);
    const hasReviewedHistory = currentTraitsReviewed && Boolean(previousFeedbackRows.length);
    if (!hasVerifiedObservation && !hasSavedAssessment && !hasConfirmedTraits && !hasReviewedHistory) {
      skipped.push({ studentId: student.id, studentName: student.fullName, reason: 'Không có quan sát đã xác minh, điểm, đặc điểm hiện tại hoặc nhận xét lịch sử để đối chiếu.' });
      continue;
    }
    eligible.push({
      student,
      data: { currentObservation, recentObservations, previousFeedbackRows, context },
      ref: `S${eligible.length + 1}`,
    });
  }
  return { eligible, skipped };
}

app.post('/api/sessions/:sessionId/feedback-drafts', async (req, res) => {
  const classContext = classFeedbackContext(req.params.sessionId);
  if (!classContext) return res.status(404).json({ error: 'session_not_found' });
  const roster = stmt(`
    SELECT s.id, s.full_name AS fullName
    FROM enrollments e JOIN students s ON s.id = e.student_id
    WHERE e.class_id = ? AND e.status = 'active'
    ORDER BY s.full_name
  `).all(classContext.classId);
  if (!roster.length) return res.status(422).json({ error: 'empty_roster', message: 'Lớp chưa có học viên đang ghi danh.' });
  if (roster.length > 20) return res.status(422).json({ error: 'batch_too_large', message: 'Một lượt hiện hỗ trợ tối đa 20 học viên; hãy chia lớp thành các nhóm nhỏ hơn.' });

  const traitsByStudentId = req.body?.traitsByStudentId || {};
  const currentTraitsReviewed = req.body?.currentTraitsReviewed === true;
  const built = buildBatchFeedbackContexts(classContext, roster, traitsByStudentId, currentTraitsReviewed);
  if (built.error === 'invalid_selected_traits') {
    return res.status(400).json({ error: 'invalid_selected_traits', message: 'Có đặc điểm học viên không hợp lệ.' });
  }
  const { eligible, skipped } = built;
  const sharedLesson = {
    title: classContext.lesson.title,
    curriculumContent: classContext.curriculumLines.join('\n'),
    topics: classContext.lesson.topics,
    homework: classContext.lesson.homework,
  };
  try {
    const generated = await createFeedbackDraftBatch(eligible.map(item => ({ student_ref: item.ref, context: item.data.context })), {
      classCode: classContext.classCode,
      sessionNumber: classContext.sessionNumber,
      lesson: sharedLesson,
    });
    const byRef = new Map();
    for (const comment of generated.comments) {
      if (!comment || typeof comment.student_ref !== 'string' || byRef.has(comment.student_ref)) {
        return res.status(502).json({ error: 'invalid_ai_response', message: 'Batch Gemini bị thiếu hoặc trùng mã học viên; chưa lưu nhận xét nào.' });
      }
      if (['strengths', 'improvements', 'advice'].some(key => typeof comment[key] !== 'string' || !comment[key].trim())) {
        return res.status(502).json({ error: 'invalid_ai_response', message: 'Một phần nhận xét batch chưa đủ nội dung; chưa lưu nhận xét nào.' });
      }
      byRef.set(comment.student_ref, comment);
    }
    if (byRef.size !== eligible.length || eligible.some(item => !byRef.has(item.ref))) {
      return res.status(502).json({ error: 'invalid_ai_response', message: 'Gemini chưa trả đủ nhận xét cho cả nhóm; chưa lưu nhận xét nào.' });
    }
    if (!generated.classMessage || generated.classMessage.length > 1600) {
      return res.status(502).json({ error: 'invalid_ai_response', message: 'Nhận xét chung của lớp chưa hợp lệ; chưa lưu batch.' });
    }

    const savedBatch = db.transaction(() => {
      const getExistingFb = stmt('SELECT id,current_version AS currentVersion FROM feedback_records WHERE class_session_id = ? AND student_id = ?');
      const updateFb = stmt(`UPDATE feedback_records SET status='draft',skip_reason='',current_version=?,approved_by=NULL,approved_at=NULL WHERE id=?`);
      const insertFb = stmt(`INSERT INTO feedback_records(id,class_session_id,student_id,status,current_version) VALUES(?,?,?,'draft',?)`);
      const insertFbVer = stmt(`INSERT INTO feedback_versions(id,feedback_record_id,version,content,source_snapshot,origin,model_name) VALUES(?,?,?,?,?,'ai',?)`);
      const insertAuditFb = stmt(`INSERT INTO audit_events(id,event_type,entity_type,entity_id) VALUES(?, 'feedback.draft_created', 'feedback_record', ?)`);

      const drafts = eligible.map(item => {
        const comment = byRef.get(item.ref);
        const content = `Điểm mạnh\n${comment.strengths.trim()}\n\nĐiểm cần cải thiện\n${comment.improvements.trim()}\n\nLời khuyên\n${comment.advice.trim()}`;
        const existing = getExistingFb.get(req.params.sessionId, item.student.id);
        const recordId = existing?.id || crypto.randomUUID();
        const version = (existing?.currentVersion || 0) + 1;
        if (existing) updateFb.run(version, recordId);
        else insertFb.run(recordId, req.params.sessionId, item.student.id, version);
        insertFbVer.run(crypto.randomUUID(), recordId, version, content, JSON.stringify({
          sessionId: req.params.sessionId,
          currentObservationId: item.data.currentObservation?.id || null,
          recentObservationIds: item.data.recentObservations.map(row => row.id),
          previousFeedbackIds: item.data.previousFeedbackRows.map(row => row.id),
          selectedTraits: item.data.context.selectedTraits,
          currentTraitsReviewed: item.data.context.currentTraitsReviewed,
          batchRef: item.ref,
        }), generated.model);
        insertAuditFb.run(crypto.randomUUID(), recordId);
        return { recordId, version, studentId: item.student.id, studentName: item.student.fullName, content };
      });
      const existingClassFeedback = stmt('SELECT id,status,current_version AS currentVersion FROM class_feedback_records WHERE class_session_id=?').get(classContext.sessionId);
      const recordId = existingClassFeedback?.id || crypto.randomUUID();
      const version = (existingClassFeedback?.currentVersion || 0) + 1;
      if (existingClassFeedback) {
        stmt(`UPDATE class_feedback_records SET status='draft',current_version=?,approved_at=NULL WHERE id=?`).run(version, recordId);
      } else {
        stmt(`INSERT INTO class_feedback_records(id,class_session_id,status,current_version) VALUES(?,?,'draft',?)`).run(recordId, classContext.sessionId, version);
      }
      const sourceSnapshot = JSON.stringify({ classCode: classContext.classCode, sessionNumber: classContext.sessionNumber, lesson: classContext.lesson });
      stmt(`INSERT INTO class_feedback_versions(id,class_feedback_record_id,version,content,source_snapshot,origin,model_name)
        VALUES(?,?,?,?,?,'ai',?)`).run(crypto.randomUUID(), recordId, version, generated.classMessage, sourceSnapshot, generated.model);
      stmt(`INSERT INTO audit_events(id,event_type,entity_type,entity_id) VALUES(?, 'class_feedback.draft_created', 'class_feedback_record', ?)`)
        .run(crypto.randomUUID(), recordId);
      const classFeedback = { recordId, status: 'draft', version, sessionNumber: classContext.sessionNumber, content: generated.classMessage, modelName: generated.model,
        hasLessonContent: Boolean(classContext.lesson.title || classContext.lesson.topics.length) };
      return { drafts, classFeedback };
    })();
    res.json({ ok: true, model: generated.model, ...savedBatch, skipped });
  } catch (error) {
    if (error.code === 'gemini_not_configured' || error.code === 'invalid_ai_response' || error.code === 'ai_response_incomplete') {
      return res.status(502).json({ error: error.code, message: error.message });
    }
    if (String(error?.code || '').startsWith('SQLITE_')) {
      console.error('Batch feedback save failed:', { code: error.code, name: error?.name || 'Error' });
      return res.status(500).json({ error: 'feedback_draft_save_failed', message: 'Gemini đã phản hồi nhưng không lưu được batch vào SQLite.' });
    }
    const details = geminiProviderDetails(error);
    console.error('Gemini batch request failed:', { status: details.status, code: details.code, name: error?.name || 'Error' });
    res.status(502).json({ error: 'gemini_request_failed', providerStatus: details.status, providerCode: details.code,
      message: `${geminiFailureMessage(error)}${details.detail ? ` Chi tiết Google: ${details.detail}` : ''}` });
  }
});

app.post('/api/sessions/:sessionId/feedback/:studentId/draft', async (req, res) => {
  const selectedTraits = readSelectedTraits(req.body?.selectedTraits);
  if (!selectedTraits) return res.status(400).json({ error: 'invalid_selected_traits' });
  const data = feedbackContext(req.params.sessionId, req.params.studentId, selectedTraits);
  if (!data) return res.status(404).json({ error: 'session_or_student_not_found' });
  if (!data.currentObservation || data.currentObservation.verificationStatus !== 'verified') {
    return res.status(422).json({ error: 'verified_current_observation_required' });
  }
  try {
    const generated = await createFeedbackDraft(data.context);
    const content = `Điểm mạnh\n${generated.result.strengths}\n\nĐiểm cần cải thiện\n${generated.result.improvements}\n\nLời khuyên\n${generated.result.advice}`;
    const saved = db.transaction(() => {
      const existing = stmt('SELECT id,current_version AS currentVersion FROM feedback_records WHERE class_session_id = ? AND student_id = ?')
        .get(req.params.sessionId, req.params.studentId);
      const recordId = existing?.id || crypto.randomUUID();
      const version = (existing?.currentVersion || 0) + 1;
      if (existing) {
        stmt(`UPDATE feedback_records SET status='draft',skip_reason='',current_version=?,approved_by=NULL,approved_at=NULL WHERE id=?`)
          .run(version, recordId);
      } else {
        stmt(`INSERT INTO feedback_records(id,class_session_id,student_id,status,current_version) VALUES(?,?,?,'draft',?)`)
          .run(recordId, req.params.sessionId, req.params.studentId, version);
      }
      stmt(`
        INSERT INTO feedback_versions(id,feedback_record_id,version,content,source_snapshot,origin,model_name)
        VALUES(?,?,?,?,?,'ai',?)
      `).run(crypto.randomUUID(), recordId, version, content, JSON.stringify({
        sessionId: req.params.sessionId,
        currentObservationId: data.currentObservation.id,
        recentObservationIds: data.recentObservations.map(item => item.id),
        previousFeedbackIds: data.previousFeedbackRows.map(item => item.id),
        selectedTraits: data.context.selectedTraits,
      }), generated.model);
      stmt(`INSERT INTO audit_events(id,event_type,entity_type,entity_id) VALUES(?, 'feedback.draft_created', 'feedback_record', ?)`)
        .run(crypto.randomUUID(), recordId);
      return { recordId, version };
    })();
    res.json({ ok: true, ...saved, model: generated.model, content, sections: generated.result });
  } catch (error) {
    if (error.code === 'gemini_not_configured') return res.status(503).json({ error: error.code, message: error.message });
    if (error.code === 'invalid_ai_response') return res.status(502).json({ error: error.code, message: error.message });
    if (error.code === 'ai_response_incomplete') return res.status(502).json({ error: error.code, message: error.message });
    if (String(error?.code || '').startsWith('SQLITE_')) {
      console.error('Feedback draft save failed:', { code: error.code, name: error?.name || 'Error' });
      return res.status(500).json({ error: 'feedback_draft_save_failed', message: 'Gemini đã phản hồi nhưng không lưu được bản nháp vào SQLite. Hãy kiểm tra database còn dung lượng và thử lại.' });
    }
    const details = geminiProviderDetails(error);
    console.error('Gemini request failed:', { status: details.status, code: details.code, name: error?.name || 'Error' });
    const message = geminiFailureMessage(error);
    const detail = details.detail ? ` Chi tiết Google: ${details.detail}` : '';
    res.status(502).json({ error: 'gemini_request_failed', providerStatus: details.status, providerCode: details.code, message: `${message}${detail}` });
  }
});

app.put('/api/feedback/save-batch', (req, res) => {
  const items = req.body?.items;
  if (!Array.isArray(items) || items.length < 1 || items.length > 25) {
    return res.status(400).json({ error: 'invalid_batch_feedback', message: 'Danh sách nhận xét cần lưu không hợp lệ.' });
  }
  const seen = new Set();
  for (const item of items) {
    if (!item || typeof item.feedbackId !== 'string' || !item.feedbackId || seen.has(item.feedbackId)) {
      return res.status(400).json({ error: 'invalid_batch_feedback', message: 'Mã nhận xét bị thiếu hoặc trùng lặp.' });
    }
    if (typeof item.content !== 'string' || !item.content.trim() || item.content.length > 12000) {
      return res.status(400).json({ error: 'invalid_feedback_content', message: 'Nội dung nhận xét trống hoặc vượt quá 12.000 ký tự.' });
    }
    seen.add(item.feedbackId);
  }
  const outcome = db.transaction(() => {
    const getRec = stmt('SELECT id,status,current_version AS currentVersion FROM feedback_records WHERE id=?');
    const updateRec = stmt(`UPDATE feedback_records SET status='approved',current_version=?,approved_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?`);
    const insertVer = stmt(`INSERT INTO feedback_versions(id,feedback_record_id,version,content,source_snapshot,origin) VALUES(?,?,?,?,?,'teacher')`);
    const insertAudit = stmt(`INSERT INTO audit_events(id,event_type,entity_type,entity_id) VALUES(?, 'feedback.saved_approved', 'feedback_record', ?)`);
    const saved = [];
    const failed = [];
    for (const item of items) {
      const record = getRec.get(item.feedbackId);
      if (!record) { failed.push({ feedbackId: item.feedbackId, error: 'feedback_not_found' }); continue; }
      if (record.status !== 'draft') { failed.push({ feedbackId: item.feedbackId, error: 'only_drafts_can_be_saved' }); continue; }
      const version = record.currentVersion + 1;
      const sourceSnapshot = {
        ...feedbackSourceSnapshot(record.id, record.currentVersion),
        finalizedFromVersion: record.currentVersion,
      };
      updateRec.run(version, record.id);
      insertVer.run(crypto.randomUUID(), record.id, version, item.content.trim(), JSON.stringify(sourceSnapshot));
      insertAudit.run(crypto.randomUUID(), record.id);
      saved.push({ recordId: record.id, version, status: 'approved' });
    }
    return { saved, failed };
  })();
  res.json({ ok: outcome.failed.length === 0, ...outcome });
});

app.put('/api/feedback/:feedbackId', (req, res) => {
  const content = req.body?.content;
  if (typeof content !== 'string' || !content.trim() || content.length > 12000) return res.status(400).json({ error: 'invalid_feedback_content' });
  const saved = db.transaction(() => {
    const record = stmt('SELECT id,status,current_version AS currentVersion FROM feedback_records WHERE id=?').get(req.params.feedbackId);
    if (!record) return null;
    if (record.status !== 'draft') return { conflict: true };
    const version = record.currentVersion + 1;
    const sourceSnapshot = feedbackSourceSnapshot(record.id, record.currentVersion);
    stmt('UPDATE feedback_records SET current_version=? WHERE id=?').run(version, record.id);
    stmt(`INSERT INTO feedback_versions(id,feedback_record_id,version,content,source_snapshot,origin) VALUES(?,?,?,?,?,'teacher')`)
      .run(crypto.randomUUID(), record.id, version, content.trim(), JSON.stringify(sourceSnapshot));
    stmt(`INSERT INTO audit_events(id,event_type,entity_type,entity_id) VALUES(?, 'feedback.edited', 'feedback_record', ?)`)
      .run(crypto.randomUUID(), record.id);
    return { recordId: record.id, version };
  })();
  if (!saved) return res.status(404).json({ error: 'feedback_not_found' });
  if (saved.conflict) return res.status(409).json({ error: 'only_drafts_can_be_edited' });
  res.json({ ok: true, ...saved });
});

app.put('/api/feedback/:feedbackId/save', (req, res) => {
  const content = req.body?.content;
  if (typeof content !== 'string' || !content.trim() || content.length > 12000) return res.status(400).json({ error: 'invalid_feedback_content' });
  const saved = db.transaction(() => {
    const record = stmt('SELECT id,status,current_version AS currentVersion FROM feedback_records WHERE id=?').get(req.params.feedbackId);
    if (!record) return null;
    if (record.status !== 'draft') return { conflict: true };
    const version = record.currentVersion + 1;
    const sourceSnapshot = {
      ...feedbackSourceSnapshot(record.id, record.currentVersion),
      finalizedFromVersion: record.currentVersion,
    };
    stmt(`UPDATE feedback_records SET status='approved',current_version=?,approved_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?`)
      .run(version, record.id);
    stmt(`INSERT INTO feedback_versions(id,feedback_record_id,version,content,source_snapshot,origin) VALUES(?,?,?,?,?,'teacher')`)
      .run(crypto.randomUUID(), record.id, version, content.trim(), JSON.stringify(sourceSnapshot));
    stmt(`INSERT INTO audit_events(id,event_type,entity_type,entity_id) VALUES(?, 'feedback.saved_approved', 'feedback_record', ?)`)
      .run(crypto.randomUUID(), record.id);
    return { recordId: record.id, version, status: 'approved' };
  })();
  if (!saved) return res.status(404).json({ error: 'feedback_not_found' });
  if (saved.conflict) return res.status(409).json({ error: 'only_drafts_can_be_saved' });
  res.json({ ok: true, ...saved });
});

app.post('/api/feedback/:feedbackId/approve', (req, res) => {
  const record = stmt('SELECT id,status FROM feedback_records WHERE id=?').get(req.params.feedbackId);
  if (!record) return res.status(404).json({ error: 'feedback_not_found' });
  if (record.status !== 'draft') return res.status(409).json({ error: 'only_drafts_can_be_approved' });
  db.transaction(() => {
    stmt(`UPDATE feedback_records SET status='approved',approved_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?`).run(record.id);
    stmt(`INSERT INTO audit_events(id,event_type,entity_type,entity_id) VALUES(?, 'feedback.approved', 'feedback_record', ?)`)
      .run(crypto.randomUUID(), record.id);
  })();
  res.json({ ok: true, status: 'approved' });
});

app.get('/api/sessions/:sessionId/feedback/:studentId', (req, res) => {
  const record = stmt(`
    SELECT fr.id, fr.status, fr.current_version AS version, fv.content, fv.model_name AS model,
      fr.approved_at AS approvedAt
    FROM feedback_records fr
    JOIN feedback_versions fv ON fv.feedback_record_id = fr.id AND fv.version = fr.current_version
    WHERE fr.class_session_id = ? AND fr.student_id = ?
  `).get(req.params.sessionId, req.params.studentId);
  if (!record) return res.status(404).json({ error: 'feedback_not_found' });
  res.json({ feedback: record });
});

function sessionKind(programId, sessionNumber) {
  if (sessionNumber === 14) return 'Demo';
  if (programId.startsWith('robotics-')) return sessionNumber === 4 ? 'CP1' : sessionNumber === 8 ? 'CP2' : null;
  return sessionNumber === 5 ? 'CP1' : sessionNumber === 9 ? 'CP2' : null;
}

app.get('/api/curriculum/:programId/:levelCode', (req, res) => {
  const { programId, levelCode } = req.params;
  if (!validLevels.has(levelCode)) return res.status(400).json({ error: 'invalid_level' });
  const program = stmt('SELECT id, block_code AS block, name FROM programs WHERE id = ? AND active = 1').get(programId);
  if (!program) return res.status(404).json({ error: 'program_not_found' });

  const stored = new Map(stmt(`
    SELECT session_number AS sessionNumber, title, content, version, updated_at AS updatedAt
    FROM course_templates WHERE program_id = ? AND level_code = ?
  `).all(programId, levelCode).map(row => [row.sessionNumber, row]));

  const sessions = Array.from({ length: 14 }, (_, index) => {
    const sessionNumber = index + 1;
    const row = stored.get(sessionNumber);
    return {
      sessionNumber,
      kind: sessionKind(programId, sessionNumber),
      title: row?.title || '',
      content: row?.content || '',
      version: row?.version || 0,
      updatedAt: row?.updatedAt || null,
    };
  });
  res.json({ program, levelCode, sessions });
});

app.put('/api/curriculum/:programId/:levelCode/:sessionNumber', (req, res) => {
  const { programId, levelCode } = req.params;
  const sessionNumber = Number(req.params.sessionNumber);
  if (!validLevels.has(levelCode)) return res.status(400).json({ error: 'invalid_level' });
  if (!Number.isInteger(sessionNumber) || sessionNumber < 1 || sessionNumber > 14) {
    return res.status(400).json({ error: 'invalid_session_number' });
  }
  const program = stmt('SELECT id FROM programs WHERE id = ? AND active = 1').get(programId);
  if (!program) return res.status(404).json({ error: 'program_not_found' });

  const title = req.body?.title;
  const content = req.body?.content;
  if (typeof title !== 'string' || title.length > 200 || typeof content !== 'string' || content.length > 12000) {
    return res.status(400).json({ error: 'invalid_curriculum_content' });
  }

  const transaction = db.transaction(() => {
    const existing = stmt(`
      SELECT id, version FROM course_templates
      WHERE program_id = ? AND level_code = ? AND session_number = ?
    `).get(programId, levelCode, sessionNumber);
    const nextVersion = (existing?.version || 0) + 1;
    const templateId = existing?.id || crypto.randomUUID();
    const kind = sessionKind(programId, sessionNumber);

    stmt(`
      INSERT INTO course_templates (id, program_id, level_code, session_number, session_kind, title, content, version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(program_id, level_code, session_number) DO UPDATE SET
        session_kind = excluded.session_kind,
        title = excluded.title,
        content = excluded.content,
        version = excluded.version,
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    `).run(templateId, programId, levelCode, sessionNumber, kind, title.trim(), content.trim(), nextVersion);

    stmt(`
      INSERT INTO course_template_versions (id, course_template_id, version, title, content)
      VALUES (?, ?, ?, ?, ?)
    `).run(crypto.randomUUID(), templateId, nextVersion, title.trim(), content.trim());
    stmt(`
      INSERT INTO audit_events (id, event_type, entity_type, entity_id)
      VALUES (?, 'curriculum.saved', 'course_template', ?)
    `).run(crypto.randomUUID(), templateId);
    return { id: templateId, version: nextVersion };
  });

  const saved = transaction();
  res.json({ ok: true, sessionNumber, version: saved.version });
});

app.use('/api', (_req, res) => res.status(404).json({ error: 'api_route_not_found' }));
app.use((error, _req, res, _next) => {
  if (error?.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid_json' });
  console.error('Request failed:', error?.message || 'unknown error');
  res.status(500).json({ error: 'internal_error' });
});

const server = app.listen(port, host, () => {
  console.log(`Teacher Assistant local server: http://${host}:${port}`);
});

function shutdown() {
  server.close(() => {
    db.close();
    process.exit(0);
  });
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
