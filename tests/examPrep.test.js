const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { generateGroundedExam } = require('../src/services/examGeneratorService');
const { createExamController } = require('../src/controllers/examController');

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };
}

describe('RAG Exam Generator Service', () => {
  it('rejects when no approved course chunks exist for the scope', async () => {
    await assert.rejects(
      () =>
        generateGroundedExam({
          course: { _id: 'c1', title: 'Compilers', aiConfig: { cumulativeFinalScope: false } },
          mode: 'exam',
          examType: 'midterm',
          deps: {
            fetchApprovedCourseChunks: async () => []
          }
        }),
      (err) => err.statusCode === 400
    );
  });

  it('attaches sourceChunkIds and page-level citations from approved chunks', async () => {
    const questions = await generateGroundedExam({
      course: { _id: 'c1', title: 'Compilers', aiConfig: { cumulativeFinalScope: false } },
      mode: 'practice',
      examType: 'midterm',
      questionCount: 1,
      deps: {
        fetchApprovedCourseChunks: async () => [
          {
            _id: 'chunk_10',
            resourceId: 'res_1',
            resourceTitle: 'Lexing.pdf',
            pageNo: 7,
            topic: 'Finite Automata',
            chunkText: 'DFA transitions are deterministic.'
          }
        ],
        callOpenAIExamGenerator: async () => [
          {
            type: 'mcq',
            topic: 'Finite Automata',
            difficulty: 'easy',
            questionText: 'Which property defines a DFA?',
            options: ['Deterministic transitions', 'Epsilon moves', 'Backtracking', 'Randomness'],
            correctOptionIndex: 0,
            explanation: 'DFA transitions are deterministic (Lexing.pdf, page 7).',
            chunkIndices: [0]
          }
        ]
      }
    });

    assert.equal(questions.length, 1);
    assert.deepEqual(questions[0].sourceChunkIds, ['chunk_10']);
    assert.deepEqual(questions[0].citations, [
      { resourceId: 'res_1', resourceTitle: 'Lexing.pdf', pageNo: 7 }
    ]);
  });
});

describe('Exam Controller Endpoints', () => {
  it('POST /generate creates an exam with 45-min timer for exam mode', async () => {
    const controller = createExamController({
      Course: {
        findById: async () => ({ _id: 'c1', courseCode: 'CS401', title: 'ML' })
      },
      generateGroundedExam: async () => [
        {
          questionId: 'q1',
          type: 'mcq',
          questionText: 'What is gradient descent?',
          options: ['Optimizer', 'Loss', 'Dataset', 'Layer'],
          correctOptionIndex: 0
        }
      ],
      Exam: {
        create: async (doc) => ({ _id: 'exam_1', ...doc })
      }
    });

    const req = {
      user: { id: 'student_1' },
      body: { courseId: 'c1', mode: 'exam', examType: 'midterm' }
    };
    const res = createMockRes();

    await controller.generateExam(req, res);
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.exam.durationMinutes, 45);
    assert.equal(res.body.exam.mode, 'exam');
  });

  it('POST /:id/submit-objective auto-grades MCQ and TF answers with citations', async () => {
    const examUpdates = [];
    const mockExam = {
      _id: 'exam_1',
      questions: [
        {
          questionId: 'q1',
          type: 'mcq',
          correctOptionIndex: 1,
          explanation: 'Page 4 explains this.',
          citations: [{ resourceTitle: 'Slides.pdf', pageNo: 4 }]
        },
        {
          questionId: 'q2',
          type: 'tf',
          correctOptionIndex: 0,
          explanation: 'True per Page 9.',
          citations: [{ resourceTitle: 'Slides.pdf', pageNo: 9 }]
        },
        {
          questionId: 'q3',
          type: 'broad',
          rubricCriteria: ['Mentions trade-offs']
        }
      ]
    };

    const controller = createExamController({
      Exam: {
        findById: async () => mockExam,
        findByIdAndUpdate: async (id, update) => examUpdates.push({ id, update })
      }
    });

    const req = {
      params: { id: 'exam_1' },
      body: { answers: { q1: 1, q2: 1, q3: 'My essay' } }
    };
    const res = createMockRes();

    await controller.submitObjectiveAnswers(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.totalObjective, 2);
    assert.equal(res.body.correctCount, 1);
    assert.equal(res.body.scorePercent, 50);
    assert.equal(res.body.breakdown[0].isCorrect, true);
    assert.equal(res.body.breakdown[1].isCorrect, false);
    assert.equal(res.body.breakdown[0].citations[0].pageNo, 4);
    assert.equal(examUpdates.length, 1);
  });
});
