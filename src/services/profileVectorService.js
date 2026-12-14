const StudentProfile = require('../models/StudentProfile');
const Exam = require('../models/Exam');
const Course = require('../models/Course');

const GOAL_VECTOR_DIMS = 32;
const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'has', 'he',
  'in', 'is', 'it', 'its', 'of', 'on', 'or', 'that', 'the', 'to', 'was', 'were',
  'will', 'with', 'i', 'my', 'me', 'we', 'our', 'want', 'learn', 'study', 'course'
]);

function tokenize(text = '') {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((token) => token.length > 1 && !STOP_WORDS.has(token));
}

function hashTokenToBucket(token, dims = GOAL_VECTOR_DIMS) {
  let hash = 2166136261;
  for (let i = 0; i < token.length; i += 1) {
    hash ^= token.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash) % dims;
}

function l2Normalize(vec) {
  const norm = Math.sqrt(vec.reduce((acc, v) => acc + v * v, 0));
  if (norm === 0) return vec.map(() => 0);
  return vec.map((v) => Number((v / norm).toFixed(6)));
}

function cosineSimilarity(vecA = [], vecB = []) {
  const len = Math.min(vecA.length, vecB.length);
  if (len === 0) return 0;

  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i += 1) {
    const a = Number(vecA[i]) || 0;
    const b = Number(vecB[i]) || 0;
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }

  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : Number((dot / denom).toFixed(4));
}

/**
 * Extracts TF-IDF keyword competencies and a fixed-dimension normalized goal vector
 * from a student's goals, skills, and practice/exam answers.
 */
function extractTfIdfGoalVector(studentText, corpusTexts = [], dims = GOAL_VECTOR_DIMS) {
  const targetTokens = tokenize(studentText);
  if (targetTokens.length === 0) {
    return { goalVector: Array(dims).fill(0), goalKeywords: [] };
  }

  const docs = [targetTokens, ...corpusTexts.map((doc) => tokenize(doc))];
  const docCount = docs.length;

  const tf = new Map();
  for (const tok of targetTokens) {
    tf.set(tok, (tf.get(tok) || 0) + 1);
  }

  const tfidfScores = [];
  const vec = Array(dims).fill(0);

  for (const [term, count] of tf.entries()) {
    let df = 0;
    for (const d of docs) {
      if (d.includes(term)) df += 1;
    }
    const termTf = count / targetTokens.length;
    const idf = Math.log((docCount + 1) / (df + 1)) + 1;
    const weight = termTf * idf;

    tfidfScores.push({ term, weight });
    const bucket = hashTokenToBucket(term, dims);
    vec[bucket] += weight;
  }

  tfidfScores.sort((a, b) => b.weight - a.weight);

  return {
    goalVector: l2Normalize(vec),
    goalKeywords: tfidfScores.slice(0, 8).map((item) => item.term)
  };
}

/**
 * Converts [{ day: 0..6, slots: [0..23] }] into a 168-hour binary bitmask.
 */
function buildAvailabilityBitmask(availability = []) {
  const bitmask = Array(168).fill(0);
  for (const entry of availability || []) {
    const day = Number(entry?.day);
    if (Number.isNaN(day) || day < 0 || day > 6) continue;
    for (const hour of entry?.slots || []) {
      const h = Number(hour);
      if (!Number.isNaN(h) && h >= 0 && h <= 23) {
        bitmask[day * 24 + h] = 1;
      }
    }
  }
  return bitmask;
}

/**
 * Computes normalized (0-1) topic mastery scores from exam/practice attempts and self-reported skills.
 */
function computeTopicMastery(exams = [], skills = []) {
  const topicStats = new Map();

  for (const exam of exams || []) {
    const answers = exam?.lastSubmission?.answers || {};
    for (const q of exam?.questions || []) {
      const topic = (q.topic || 'General').trim();
      if (!topicStats.has(topic)) {
        topicStats.set(topic, { correct: 0, total: 0 });
      }
      const stat = topicStats.get(topic);

      if (q.type === 'mcq' || q.type === 'tf') {
        const selected = answers[q.questionId];
        if (selected !== undefined && selected !== null && selected !== '') {
          stat.total += 1;
          if (Number(selected) === q.correctOptionIndex) {
            stat.correct += 1;
          }
        }
      }
    }
  }

  const mastery = {};
  for (const [topic, stat] of topicStats.entries()) {
    if (stat.total > 0) {
      mastery[topic] = Number((stat.correct / stat.total).toFixed(4));
    }
  }

  for (const skill of skills || []) {
    const tag = (skill?.tag || '').trim();
    if (!tag || mastery[tag] !== undefined) continue;
    const conf = Math.max(0, Math.min(100, Number(skill.confidence) || 0));
    mastery[tag] = Number((conf / 100).toFixed(4));
  }

  return mastery;
}

function buildStudentCorpusText(studentProfile = {}, exams = []) {
  const goalText = (studentProfile.goals || []).join(' ');
  const skillText = (studentProfile.skills || []).map((s) => s.tag).join(' ');
  const answerTexts = [];

  for (const exam of exams || []) {
    const answers = exam?.lastSubmission?.answers || {};
    for (const q of exam?.questions || []) {
      if (q.topic) answerTexts.push(q.topic);
      const ans = answers[q.questionId];
      if (typeof ans === 'string' && ans.trim()) {
        answerTexts.push(ans);
      }
    }
  }

  return [goalText, skillText, ...answerTexts].filter(Boolean).join(' ');
}

/**
 * Synthesizes composite student feature vector:
 * v_i = [Topic Mastery Scores (0-1), Availability Bitmask (168 hrs), Goal Vector, Preferred Group Size]
 */
function synthesizeStudentVector({
  studentProfile = {},
  exams = [],
  corpusTexts = [],
  topicUniverse = []
}) {
  const topicMastery = computeTopicMastery(exams, studentProfile.skills);
  const topics =
    topicUniverse.length > 0 ? topicUniverse : Object.keys(topicMastery).sort();
  const topicScores = topics.map((t) => topicMastery[t] ?? 0);

  const availabilityBitmask = buildAvailabilityBitmask(studentProfile.availability);
  const studentText = buildStudentCorpusText(studentProfile, exams);
  const { goalVector, goalKeywords } = extractTfIdfGoalVector(studentText, corpusTexts);

  const preferredGroupSize = Number(studentProfile.preferredGroupSize) || 4;
  const normalizedGroupSize = Number(
    Math.min(1, Math.max(0, preferredGroupSize / 8)).toFixed(4)
  );

  const compositeVector = [
    ...topicScores,
    ...availabilityBitmask,
    ...goalVector,
    normalizedGroupSize
  ];

  return {
    topicMastery,
    availabilityBitmask,
    goalVector,
    goalKeywords,
    preferredGroupSize,
    compositeVector,
    updatedAt: new Date()
  };
}

function computePairwiseCompatibility(studentA, studentB) {
  const vecA = studentA.featureVector || {};
  const vecB = studentB.featureVector || {};

  // 1. Schedule overlap across 168-hr availability bitmask
  const maskA = vecA.availabilityBitmask || [];
  const maskB = vecB.availabilityBitmask || [];
  let sharedHours = 0;
  let unionHours = 0;
  for (let i = 0; i < 168; i += 1) {
    const a = maskA[i] ? 1 : 0;
    const b = maskB[i] ? 1 : 0;
    if (a && b) sharedHours += 1;
    if (a || b) unionHours += 1;
  }
  const scheduleScore = unionHours > 0 ? sharedHours / unionHours : 0;

  // 2. Goal & competency alignment
  const goalScore = cosineSimilarity(vecA.goalVector || [], vecB.goalVector || []);

  // 3. Complementary topic mastery (rewards one strong + one weaker or balanced coverage)
  const masteryA =
    vecA.topicMastery instanceof Map
      ? Object.fromEntries(vecA.topicMastery.entries())
      : vecA.topicMastery || {};
  const masteryB =
    vecB.topicMastery instanceof Map
      ? Object.fromEntries(vecB.topicMastery.entries())
      : vecB.topicMastery || {};

  const allTopics = Array.from(new Set([...Object.keys(masteryA), ...Object.keys(masteryB)]));
  const complementaryTopics = [];
  let masteryScore = 0.5;

  if (allTopics.length > 0) {
    let totalComp = 0;
    for (const topic of allTopics) {
      const mA = Number(masteryA[topic] ?? 0);
      const mB = Number(masteryB[topic] ?? 0);
      const diff = Math.abs(mA - mB);
      const peak = Math.max(mA, mB);
      // High peak + complementary difference indicates peer teaching synergy
      totalComp += 0.5 * peak + 0.5 * diff;
      if (diff >= 0.2 && peak >= 0.6) {
        complementaryTopics.push(topic);
      }
    }
    masteryScore = totalComp / allTopics.length;
  }

  // 4. Preferred group size compatibility
  const sizeA = Number(vecA.preferredGroupSize || studentA.preferredGroupSize || 4);
  const sizeB = Number(vecB.preferredGroupSize || studentB.preferredGroupSize || 4);
  const sizeScore = Math.max(0, 1 - Math.abs(sizeA - sizeB) / 6);

  const rawScore =
    0.35 * scheduleScore + 0.3 * goalScore + 0.25 * masteryScore + 0.1 * sizeScore;
  const compatibilityScore = Number(Math.min(1, Math.max(0, rawScore)).toFixed(4));

  const keywordsA = new Set(vecA.goalKeywords || []);
  const sharedKeywords = (vecB.goalKeywords || []).filter((k) => keywordsA.has(k));

  return {
    compatibilityScore,
    compatibilityPercent: Math.round(compatibilityScore * 100),
    sharedHours,
    sharedKeywords,
    complementaryTopics
  };
}

/**
 * Automatically updates a student's feature vector after an exam attempt or profile update.
 */
async function refreshStudentFeatureVector(userId, deps = {}) {
  const StudentProfileModel = deps.StudentProfile || StudentProfile;
  const ExamModel = deps.Exam || Exam;

  const profile = await StudentProfileModel.findOne({ userId });
  if (!profile) return null;

  const exams = await ExamModel.find({ studentId: userId }).lean();
  const featureVector = synthesizeStudentVector({
    studentProfile: profile.toObject ? profile.toObject() : profile,
    exams
  });

  await StudentProfileModel.findOneAndUpdate(
    { userId },
    { $set: { featureVector } },
    { new: true }
  );

  return featureVector;
}

/**
 * Generates pairwise compatibility matrix for all opted-in students enrolled in a course.
 */
async function generateCourseCompatibilityMatrix(courseId, deps = {}) {
  const CourseModel = deps.Course || Course;
  const StudentProfileModel = deps.StudentProfile || StudentProfile;
  const ExamModel = deps.Exam || Exam;

  const course = await CourseModel.findById(courseId).lean();
  if (!course) {
    const err = new Error('Course not found');
    err.statusCode = 404;
    throw err;
  }

  const enrolledIds = (course.enrolledStudentIds || []).map((id) => String(id));
  const optedInProfiles = await StudentProfileModel.find({
    userId: { $in: enrolledIds },
    matchingOptIn: { $ne: false }
  }).lean();

  if (optedInProfiles.length === 0) {
    return { courseId: String(course._id), students: [], matrix: [] };
  }

  const examsByStudent = new Map();
  const corpusTexts = [];
  const topicSet = new Set();

  for (const profile of optedInProfiles) {
    const uid = String(profile.userId);
    const exams = await ExamModel.find({ studentId: uid, courseId: course._id }).lean();
    examsByStudent.set(uid, exams);
    corpusTexts.push(buildStudentCorpusText(profile, exams));

    for (const exam of exams) {
      for (const q of exam.questions || []) {
        if (q.topic) topicSet.add(q.topic.trim());
      }
    }
    for (const s of profile.skills || []) {
      if (s.tag) topicSet.add(s.tag.trim());
    }
  }

  const topicUniverse = Array.from(topicSet).sort();

  const enriched = optedInProfiles.map((profile) => {
    const uid = String(profile.userId);
    const featureVector = synthesizeStudentVector({
      studentProfile: profile,
      exams: examsByStudent.get(uid) || [],
      corpusTexts,
      topicUniverse
    });
    return { ...profile, userId: uid, featureVector };
  });

  const matrix = [];
  for (let i = 0; i < enriched.length; i += 1) {
    for (let j = i + 1; j < enriched.length; j += 1) {
      const pair = computePairwiseCompatibility(enriched[i], enriched[j]);
      matrix.push({
        studentA: enriched[i].userId,
        studentB: enriched[j].userId,
        ...pair
      });
    }
  }

  matrix.sort((a, b) => b.compatibilityScore - a.compatibilityScore);

  return {
    courseId: String(course._id),
    studentCount: enriched.length,
    students: enriched.map((s) => ({
      userId: s.userId,
      goalKeywords: s.featureVector.goalKeywords,
      preferredGroupSize: s.featureVector.preferredGroupSize
    })),
    matrix
  };
}

module.exports = {
  GOAL_VECTOR_DIMS,
  tokenize,
  cosineSimilarity,
  extractTfIdfGoalVector,
  buildAvailabilityBitmask,
  computeTopicMastery,
  synthesizeStudentVector,
  computePairwiseCompatibility,
  refreshStudentFeatureVector,
  generateCourseCompatibilityMatrix
};
