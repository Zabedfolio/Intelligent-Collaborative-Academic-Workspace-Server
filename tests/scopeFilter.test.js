const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { buildExamScopeFilter } = require('../src/services/scopeFilter');

describe('Academic Scope ExamType Filter', () => {
  it('enforces midterm + general for midterm scope', () => {
    const filter = buildExamScopeFilter({
      courseId: 'course_1',
      examType: 'midterm',
      cumulativeFinalScope: true
    });

    assert.deepEqual(filter, {
      courseId: 'course_1',
      examType: { $in: ['midterm', 'general'] },
      approvalStatus: 'approved'
    });
  });

  it('enforces final + general when cumulativeFinalScope is false', () => {
    const filter = buildExamScopeFilter({
      courseId: 'course_1',
      examType: 'final',
      cumulativeFinalScope: false
    });

    assert.deepEqual(filter, {
      courseId: 'course_1',
      examType: { $in: ['final', 'general'] },
      approvalStatus: 'approved'
    });
  });

  it('includes midterm when examType is final and cumulativeFinalScope is true', () => {
    const filter = buildExamScopeFilter({
      courseId: 'course_1',
      examType: 'final',
      cumulativeFinalScope: true
    });

    assert.deepEqual(filter, {
      courseId: 'course_1',
      examType: { $in: ['final', 'midterm', 'general'] },
      approvalStatus: 'approved'
    });
  });
});
