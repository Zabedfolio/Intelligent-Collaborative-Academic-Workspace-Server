/**
 * Builds the MongoDB / Atlas Vector Search metadata filter for a student's active study scope.
 * - Midterm scope enforces retrieval of examType: { $in: ['midterm', 'general'] }
 * - Final scope enforces retrieval of examType: { $in: ['final', 'general'] },
 *   or includes 'midterm' when cumulativeFinalScope is enabled by the teacher.
 * - Always excludes unapproved chunks (approvalStatus: 'approved').
 */
function buildExamScopeFilter({ courseId, examType = 'midterm', cumulativeFinalScope = false } = {}) {
  const normalizedExam = String(examType || 'midterm').toLowerCase();

  let allowedExamTypes;
  if (normalizedExam === 'final') {
    allowedExamTypes = cumulativeFinalScope ? ['final', 'midterm', 'general'] : ['final', 'general'];
  } else {
    allowedExamTypes = ['midterm', 'general'];
  }

  const filter = {
    examType: { $in: allowedExamTypes },
    approvalStatus: 'approved'
  };

  if (courseId) {
    filter.courseId = courseId;
  }

  return filter;
}

module.exports = {
  buildExamScopeFilter
};
