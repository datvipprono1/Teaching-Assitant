const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const root = path.resolve(__dirname, '..', '..');
const dataDirectory = path.resolve(process.env.TA_DATA_DIR || path.join(root, 'data'));
fs.mkdirSync(dataDirectory, { recursive: true });

const db = new Database(path.join(dataDirectory, 'teacher-assistant.sqlite'));
db.pragma('foreign_keys = ON');
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 5000');

const migrations = [
  [1, '001_initial.sql'],
  [2, '002_actual_lesson_content.sql'],
  [3, '003_checkpoint_assessments.sql'],
  [4, '004_student_trait_profiles.sql'],
  [5, '005_class_feedback.sql'],
  [6, '006_performance_indexes.sql'],
];
let currentVersion = db.pragma('user_version', { simple: true });
for (const [version, fileName] of migrations) {
  if (currentVersion < version) {
    const migrationPath = path.join(root, 'database', 'migrations', fileName);
    const migrationSql = fs.readFileSync(migrationPath, 'utf8');
    db.transaction(() => {
      db.exec(migrationSql);
      db.pragma(`user_version = ${version}`);
    })();
    currentVersion = version;
  }
}

const defaultPrograms = [
  ['scratch', 'coding', 'Scratch'],
  ['gamemaker', 'coding', 'GameMaker'],
  ['python', 'coding', 'Python'],
  ['web', 'coding', 'Lập trình web'],
  ['robotics-pre', 'robotics', 'Robotics · PRE'],
  ['robotics-arm', 'robotics', 'Robotics · ARM'],
  ['robotics-semi', 'robotics', 'Robotics · SEMI'],
];
const existingProgramCount = db.prepare('SELECT COUNT(*) AS count FROM programs').get().count;
if (existingProgramCount < defaultPrograms.length) {
  const seedPrograms = db.prepare('INSERT OR IGNORE INTO programs (id, block_code, name) VALUES (?, ?, ?)');
  db.transaction(() => {
    for (const [id, block, name] of defaultPrograms) seedPrograms.run(id, block, name);
  })();
}

const checkpointCriteria = [
  ['self_learning', 'Kiến thức tự học'],
  ['class_knowledge', 'Kiến thức đã học tại lớp'],
  ['communication', 'Giao tiếp / hợp tác'],
  ['computer_use', 'Sử dụng máy tính'],
  ['problem_solving', 'Giải quyết vấn đề'],
  ['creativity', 'Sáng tạo'],
  ['computational_thinking', 'Tư duy máy tính'],
  ['home_practice', 'Luyện tập về nhà'],
  ['class_learning', 'Học tập trên lớp'],
];
const activePrograms = db.prepare('SELECT id,name FROM programs WHERE active=1').all();
const expectedCriteriaCount = activePrograms.length * 3 * checkpointCriteria.length;
const existingCriteriaCount = db.prepare(`
  SELECT COUNT(*) AS count
  FROM rubric_criteria rc
  JOIN rubric_versions rv ON rv.id = rc.rubric_version_id
  WHERE rv.assessment_kind = 'checkpoint' AND rv.version = 1
`).get().count;
if (existingCriteriaCount < expectedCriteriaCount) {
  db.transaction(() => {
    const insertVersion = db.prepare(`INSERT OR IGNORE INTO rubric_versions(id,program_id,level_code,assessment_kind,version,name)
      VALUES(?,?,?,'checkpoint',1,?)`);
    const getVersion = db.prepare(`SELECT id FROM rubric_versions WHERE program_id=? AND level_code=? AND assessment_kind='checkpoint' AND version=1`);
    const insertCriterion = db.prepare(`INSERT OR IGNORE INTO rubric_criteria(id,rubric_version_id,criterion_key,label,max_score,weight,position)
      VALUES(?,?,?,?,5,1,?)`);
    for (const program of activePrograms) for (const level of ['B', 'A', 'I']) {
      const rubricId = `rubric-${program.id}-${level}-checkpoint-v1`;
      insertVersion.run(rubricId, program.id, level, `${program.name} cấp ${level} · Checkpoint v1`);
      const version = getVersion.get(program.id, level);
      checkpointCriteria.forEach(([key, label], index) => insertCriterion.run(`criterion-${version.id}-${key}`, version.id, key, label, index + 1));
    }
  })();
}

module.exports = { db };
