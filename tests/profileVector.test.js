const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  GOAL_VECTOR_DIMS,
  extractTfIdfGoalVector,
  buildAvailabilityBitmask,
  computeTopicMastery,
  synthesizeStudentVector,
  generateCourseCompatibilityMatrix
} = require('../src/services/profileVectorService');
const { createExamController } = require('../src/controllers/examController');

describe('Profile Vector & NLP Competency Service', () => {
  it('extracts TF-IDF keywords and normalized goal vector', () => {
    const { goalVector, goalKeywords } = extractTfIdfGoalVector(
      'Master distributed consensus algorithms Raft Paxos',
      ['Learn neural networks backpropagation', 'Study SQL indexing B-Trees']
    );

    assert.equal(goalVector.length, GOAL_VECTOR_DIMS);
    assert.ok(goalKeywords.includes('raft'));
    assert.ok(goalKeywords.includes('consensus'));

    const norm = Math.sqrt(goalVector.reduce((acc, v) => acc + v * v, 0));
    assert.ok(Math.abs(norm - 1) < 0.01, `Expected unit L2 norm, got ${norm}`);
  });

  it('builds a 168-hour availability bitmask', () => {
    const mask = buildAvailabilityBitmask([
      { day: 0, slots: [9, 10] },
      { day: 6, slots: [23] }
    ]);

    assert.equal(mask.length, 168);
    assert.equal(mask[9], 1);
    assert.equal(mask[10], 1);
    assert.equal(mask[6 * 24 + 23], 1);
    assert.equal(mask[0], 0);
  });

  it('computes normalized topic mastery (0-1) from exam attempts and skills', () => {
    const mastery = computeTopicMastery(
      [
        {
          questions: [
            { questionId: 'q1', type: 'mcq', topic: 'Graphs', correctOptionIndex: 1 },
            { questionId: 'q2', type: 'mcq', topic: 'Graphs', correctOptionIndex: 0 },
            { questionId: 'q3', type: 'tf', topic: 'DP', correctOptionIndex: 0 }
          ],
          lastSubmission: { answers: { q1: 1, q2: 2, q3: 0 } }
        }
      ],
      [{ tag: 'Python', confidence: 85 }]
    );

    assert.equal(mastery.Graphs, 0.5);
    assert.equal(mastery.DP, 1);
    assert.equal(mastery.Python, 0.85);
  });

  it('synthesizes composite student feature vector v_i', () => {
    const vector = synthesizeStudentVector({
      studentProfile: {
        goals: ['Prepare for Distributed Systems midterm'],
        skills: [{ tag: 'Networking', confidence: 80 }],
        availability: [{ day: 1, slots: [18, 19] }],
        preferredGroupSize: 4
      },
      topicUniverse: ['Networking']
    });

    // 1 topic + 168 hours + 32 goal dims + 1 group size = 202
    assert.equal(vector.compositeVector.length, 1 + 168 + GOAL_VECTOR_DIMS + 1);
    assert.equal(vector.compositeVector[0], 0.8);
    assert.equal(vector.compositeVector[vector.compositeVector.length - 1], 0.5);
  });

  it('generates compatibility matrix only for opted-in students', async () => {
    const result = await generateCourseCompatibilityMatrix('course_1', {
      Course: {
        findById: () => ({
          lean: async () => ({
            _id: 'course_1',
            enrolledStudentIds: ['s1', 's2', 's3']
          })
        })
      },
      StudentProfile: {
        find: (query) => {
          // Verify query filters out matchingOptIn: false
          assert.deepEqual(query.matchingOptIn, { $ne: false });
          return {
            lean: async () => [
              {
                userId: 's1',
                matchingOptIn: true,
                goals: ['Master dynamic programming and graph algorithms'],
                skills: [{ tag: 'Graphs', confidence: 90 }, { tag: 'DP', confidence: 40 }],
                availability: [{ day: 1, slots: [18, 19, 20] }],
                preferredGroupSize: 4
              },
              {
                userId: 's2',
                matchingOptIn: true,
                goals: ['Practice dynamic programming and trees'],
                skills: [{ tag: 'Graphs', confidence: 50 }, { tag: 'DP', confidence: 95 }],
                availability: [{ day: 1, slots: [18, 19] }],
                preferredGroupSize: 4
              }
            ]
          };
        }
      },
      Exam: {
        find: () => ({ lean: async () => [] })
      }
    });

    assert.equal(result.studentCount, 2);
    assert.equal(result.matrix.length, 1);
    assert.equal(result.matrix[0].sharedHours, 2);
    assert.ok(result.matrix[0].compatibilityScore > 0.5);
    assert.ok(result.matrix[0].complementaryTopics.includes('Graphs'));
    assert.ok(result.matrix[0].complementaryTopics.includes('DP'));
  });

  it('automatically refreshes student feature vector after exam submission', async () => {
    const refreshedUsers = [];
    const controller = createExamController({
      Exam: {
        findById: async () => ({
          _id: 'exam_1',
          studentId: 'student_42',
          questions: [{ questionId: 'q1', type: 'mcq', correctOptionIndex: 0 }]
        }),
        findByIdAndUpdate: async () => ({})
      },
      refreshStudentFeatureVector: async (uid) => {
        refreshedUsers.push(uid);
      }
    });

    const req = {
      params: { id: 'exam_1' },
      user: { id: 'student_42' },
      body: { answers: { q1: 0 } }
    };
    const res = {
      statusCode: 200,
      status(c) {
        this.statusCode = c;
        return this;
      },
      json(p) {
        this.body = p;
        return this;
      }
    };

    await controller.submitObjectiveAnswers(req, res);
    await new Promise((r) => setTimeout(r, 10));

    assert.deepEqual(refreshedUsers, ['student_42']);
  });
});
