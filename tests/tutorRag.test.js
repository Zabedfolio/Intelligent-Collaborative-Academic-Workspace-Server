const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  buildStrictTutorPrompt,
  clampChunksToTokenBudget,
  computeConfidence,
  buildOutOfScopeReply
} = require('../src/services/tutorRagService');
const { createTutorController } = require('../src/controllers/tutorController');

function createMockSseRes() {
  const chunks = [];
  return {
    statusCode: 200,
    headers: {},
    headersSent: false,
    body: null,
    setHeader(k, v) {
      this.headers[k] = v;
    },
    flushHeaders() {
      this.headersSent = true;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    write(str) {
      this.headersSent = true;
      chunks.push(str);
    },
    end() {},
    getOutput() {
      return chunks.join('');
    }
  };
}

describe('Tutor RAG Service', () => {
  it('clamps retrieved chunks to maxContextTokens budget and formats strict prompt', () => {
    const clamped = clampChunksToTokenBudget(
      [
        { resourceTitle: 'Lecture 01.pdf', pageNo: 2, chunkText: 'A', tokenCount: 1200 },
        { resourceTitle: 'Lecture 02.pdf', pageNo: 5, chunkText: 'B', tokenCount: 1000 },
        { resourceTitle: 'Lecture 03.pdf', pageNo: 9, chunkText: 'C', tokenCount: 800 }
      ],
      2500
    );

    assert.equal(clamped.length, 2);
    const prompt = buildStrictTutorPrompt('Distributed Systems', clamped);
    assert.ok(prompt.includes('AI Academic Tutor for Distributed Systems'));
    assert.ok(prompt.includes('[doc: {resourceTitle}, page: {pageNo}]'));
    assert.ok(prompt.includes('doc: Lecture 01.pdf, page: 2'));
  });

  it('computes confidence grounding levels accurately', () => {
    assert.equal(computeConfidence([{ score: 0.85 }, { score: 0.83 }]).groundingLevel, 'High Grounding');
    assert.equal(computeConfidence([{ score: 0.72 }, { score: 0.68 }]).groundingLevel, 'Moderate Grounding');
    assert.equal(computeConfidence([{ score: 0.5 }, { score: 0.4 }]).groundingLevel, 'Low Grounding');
  });
});

describe('POST /api/v1/tutor/chat Controller', () => {
  it('rejects non-enrolled student with 403 (NFR-16)', async () => {
    const controller = createTutorController({
      Course: {
        findById: async () => ({
          _id: 'course_1',
          title: 'Operating Systems',
          enrolledStudentIds: ['student_other']
        })
      }
    });

    const req = {
      user: { id: 'student_1', role: 'student' },
      body: { courseId: 'course_1', examType: 'midterm', message: 'What is a semaphore?' }
    };
    const res = createMockSseRes();

    await controller.chatStream(req, res);
    assert.equal(res.statusCode, 403);
  });

  it('bypasses LLM and returns explicit out-of-scope notice when cosine < 0.65 (FR-8)', async () => {
    let llmCalled = false;
    const savedSessions = [];

    const controller = createTutorController({
      Course: {
        findById: async () => ({
          _id: 'course_1',
          title: 'Operating Systems',
          enrolledStudentIds: ['student_1'],
          aiConfig: { maxContextTokens: 2500, cumulativeFinalScope: false }
        })
      },
      Resource: { countDocuments: async () => 3 },
      TutorSession: {
        create: async (doc) => {
          const created = { _id: 'sess_1', ...doc };
          savedSessions.push(created);
          return created;
        }
      },
      UsageLog: { create: async () => ({}) },
      getCachedTutorResponse: async () => null,
      embedQuery: async () => [Array(1536).fill(0.1)],
      retrieveVectorChunks: async () => [
        { resourceId: 'r1', resourceTitle: 'OS.pdf', pageNo: 1, chunkText: 'Unrelated', score: 0.42 }
      ],
      streamOpenAIChat: async () => {
        llmCalled = true;
        return { content: 'Should not happen', usage: {} };
      }
    });

    const req = {
      user: { id: 'student_1', role: 'student' },
      body: { courseId: 'course_1', examType: 'midterm', message: 'Explain quantum gravity' }
    };
    const res = createMockSseRes();

    await controller.chatStream(req, res);

    assert.equal(llmCalled, false);
    const sse = res.getOutput();
    assert.ok(sse.includes(buildOutOfScopeReply('Operating Systems')));
    assert.equal(savedSessions.length, 1);
  });

  it('streams grounded response with citations, caches it, and logs usage', async () => {
    const cachedWrites = [];
    const usageLogs = [];

    const controller = createTutorController({
      Course: {
        findById: async () => ({
          _id: 'course_1',
          title: 'Operating Systems',
          enrolledStudentIds: ['student_1'],
          aiConfig: { maxContextTokens: 2500, cumulativeFinalScope: false }
        })
      },
      Resource: { countDocuments: async () => 2 },
      TutorSession: {
        create: async (doc) => ({ _id: 'sess_99', ...doc })
      },
      UsageLog: {
        create: async (doc) => {
          usageLogs.push(doc);
          return doc;
        }
      },
      getCachedTutorResponse: async () => null,
      setCachedTutorResponse: async (key, payload) => cachedWrites.push({ key, payload }),
      embedQuery: async () => [Array(1536).fill(0.2)],
      retrieveVectorChunks: async () => [
        {
          resourceId: 'res_1',
          resourceTitle: 'Lecture 03.pdf',
          pageNo: 14,
          chunkText: 'Round Robin scheduling assigns a fixed time quantum.',
          tokenCount: 12,
          score: 0.88
        }
      ],
      streamOpenAIChat: async ({ onToken }) => {
        onToken('Round Robin ');
        onToken('uses a time quantum [doc: Lecture 03.pdf, page: 14].');
        return {
          content: 'Round Robin uses a time quantum [doc: Lecture 03.pdf, page: 14].',
          usage: { promptTokens: 120, completionTokens: 15, totalTokens: 135 },
          model: 'gpt-4o-mini'
        };
      }
    });

    const req = {
      user: { id: 'student_1', role: 'student' },
      body: { courseId: 'course_1', examType: 'midterm', message: 'How does Round Robin work?' }
    };
    const res = createMockSseRes();

    await controller.chatStream(req, res);
    await new Promise((r) => setTimeout(r, 10));

    const sse = res.getOutput();
    assert.ok(sse.includes('event: meta'));
    assert.ok(sse.includes('High Grounding'));
    assert.ok(sse.includes('event: token'));
    assert.ok(sse.includes('event: done'));
    assert.equal(cachedWrites.length, 1);
    assert.equal(usageLogs.length, 1);
    assert.equal(usageLogs[0].totalTokens, 135);
  });
});
