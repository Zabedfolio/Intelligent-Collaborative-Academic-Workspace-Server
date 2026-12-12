const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createResourceController } = require('../src/controllers/resourceController');
const { processIngestionJob } = require('../src/workers/ingestionWorker');
const { invalidateCourseRagCache } = require('../src/services/cacheInvalidation');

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

describe('Resource Sync & Cache Invalidation', () => {
  it('PUT /:id/replace increments version, sets processing, and enqueues without deleting old chunks', async () => {
    const enqueued = [];
    const chunkDeletes = [];
    const updates = [];

    const existing = {
      _id: 'res_1',
      title: 'Week 4 Slides',
      fileName: 'week4.pdf',
      fileType: 'pdf',
      version: 2,
      courseId: 'course_1',
      uploadedBy: 'teacher_1',
      status: 'active'
    };

    const controller = createResourceController({
      Resource: {
        findById: async () => existing,
        findByIdAndUpdate: async (id, update) => {
          updates.push({ id, update });
          return { ...existing, ...update };
        }
      },
      ResourceChunk: {
        deleteMany: async (q) => chunkDeletes.push(q)
      },
      enqueueResourceIngestion: async (payload) => enqueued.push(payload)
    });

    const req = {
      params: { id: 'res_1' },
      user: { id: 'teacher_1', role: 'teacher' },
      body: { changelog: 'Fixed slide 12 formula' },
      file: {
        originalname: 'week4_v3.pdf',
        mimetype: 'application/pdf',
        path: '/tmp/week4_v3.pdf',
        size: 102400
      }
    };
    const res = createMockRes();

    await controller.replaceResource(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.resource.version, 3);
    assert.equal(res.body.resource.status, 'processing');
    assert.equal(res.body.resource.changelog, 'Fixed slide 12 formula');
    assert.deepEqual(enqueued, [{ resourceId: 'res_1', targetVersion: 3 }]);
    assert.equal(chunkDeletes.length, 0, 'Old chunks must remain active until worker finishes');
  });

  it('Worker atomic swap deletes old chunks (resourceVersion < v) only after indexing v and invalidates cache', async () => {
    const operations = [];
    const invalidatedCourses = [];

    const mockResource = {
      _id: 'res_1',
      title: 'Week 4 Slides',
      fileName: 'week4_v3.pdf',
      filePath: '/tmp/week4_v3.pdf',
      fileType: 'pdf',
      version: 3,
      approvalStatus: 'approved',
      courseId: 'course_1',
      departmentId: 'dept_1',
      semesterId: 'sem_1',
      examType: 'midterm',
      topic: 'Indexing'
    };

    const mockSession = {
      withTransaction: async (fn) => {
        operations.push('tx:start');
        await fn();
        operations.push('tx:commit');
      },
      endSession: async () => {}
    };

    const deps = {
      Resource: {
        findById: async () => mockResource,
        findByIdAndUpdate: async (id, update) => {
          operations.push({ op: 'resource:update', status: update.status });
          return { ...mockResource, ...update };
        }
      },
      ResourceChunk: {
        deleteMany: async (filter) => {
          operations.push({ op: 'chunks:delete', filter });
        },
        insertMany: async (docs) => {
          operations.push({ op: 'chunks:insert', count: docs.length, version: docs[0].resourceVersion });
          return docs;
        }
      },
      Course: {
        findByIdAndUpdate: async (id, update) => {
          operations.push({ op: 'course:update', id, hasTimestamp: update.contextLastUpdated instanceof Date });
        }
      },
      startSession: async () => mockSession,
      extractPages: async () => [{ pageNo: 1, text: 'B-Tree indexing overview.' }],
      embeddingOptions: {
        embedBatchFn: async (batch) => batch.map(() => Array(1536).fill(0.25))
      },
      invalidateCourseRagCache: async (courseId) => {
        invalidatedCourses.push(courseId);
      }
    };

    await processIngestionJob({ data: { resourceId: 'res_1', targetVersion: 3 } }, deps);

    assert.ok(operations.includes('tx:start'));
    assert.ok(operations.includes('tx:commit'));
    assert.ok(
      operations.some(
        (o) =>
          o.op === 'chunks:delete' &&
          o.filter.resourceId === 'res_1' &&
          o.filter.resourceVersion?.$lt === 3
      ),
      'Expected deletion of chunks with resourceVersion < 3'
    );
    assert.deepEqual(invalidatedCourses, ['course_1']);
  });

  it('DELETE /:id marks deleted, purges chunks, refreshes course timestamp, and invalidates Redis', async () => {
    const resourceUpdates = [];
    const chunkDeletes = [];
    const courseUpdates = [];
    const invalidated = [];
    const emitted = [];

    const controller = createResourceController({
      Resource: {
        findById: async () => ({
          _id: 'res_9',
          courseId: 'course_7',
          uploadedBy: 'teacher_1',
          status: 'active'
        }),
        findByIdAndUpdate: async (id, update) => resourceUpdates.push({ id, update })
      },
      ResourceChunk: {
        deleteMany: async (filter) => {
          chunkDeletes.push(filter);
          return { deletedCount: 14 };
        }
      },
      Course: {
        findByIdAndUpdate: async (id, update) => courseUpdates.push({ id, update })
      },
      invalidateCourseRagCache: async (courseId) => invalidated.push(courseId),
      emitCourseContextUpdated: (_, courseId, ts) => emitted.push({ courseId, ts })
    });

    const req = {
      params: { id: 'res_9' },
      user: { id: 'teacher_1', role: 'teacher' },
      app: { get: () => ({}) }
    };
    const res = createMockRes();

    await controller.deleteResource(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.deletedChunks, 14);
    assert.equal(resourceUpdates[0].update.status, 'deleted');
    assert.deepEqual(chunkDeletes, [{ resourceId: 'res_9' }]);
    assert.equal(courseUpdates[0].id, 'course_7');
    assert.deepEqual(invalidated, ['course_7']);
    assert.equal(emitted.length, 1);
  });

  it('PATCH /:id/metadata syncs topic and examType across Resource and ResourceChunk', async () => {
    const chunkUpdates = [];
    const invalidated = [];

    const controller = createResourceController({
      Resource: {
        findById: async () => ({
          _id: 'res_2',
          courseId: 'course_3',
          uploadedBy: 'teacher_1',
          status: 'active'
        }),
        findByIdAndUpdate: async (_, update) => ({ _id: 'res_2', ...update })
      },
      ResourceChunk: {
        updateMany: async (filter, update) => {
          chunkUpdates.push({ filter, update });
          return { modifiedCount: 8 };
        }
      },
      Course: { findByIdAndUpdate: async () => {} },
      invalidateCourseRagCache: async (courseId) => invalidated.push(courseId),
      emitCourseContextUpdated: () => {}
    });

    const req = {
      params: { id: 'res_2' },
      user: { id: 'teacher_1', role: 'teacher' },
      body: { topic: 'Dynamic Programming', examType: 'final' },
      app: { get: () => null }
    };
    const res = createMockRes();

    await controller.updateResourceMetadata(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.modifiedChunks, 8);
    assert.deepEqual(chunkUpdates[0], {
      filter: { resourceId: 'res_2' },
      update: { $set: { topic: 'Dynamic Programming', examType: 'final' } }
    });
    assert.deepEqual(invalidated, ['course_3']);
  });

  it('PATCH /:id/approval toggles approvalStatus on Resource and ResourceChunk immediately', async () => {
    const chunkUpdates = [];
    const invalidated = [];

    const controller = createResourceController({
      Resource: {
        findById: async () => ({
          _id: 'res_5',
          courseId: 'course_8',
          uploadedBy: 'teacher_1',
          status: 'active',
          approvalStatus: 'approved'
        }),
        findByIdAndUpdate: async (_, update) => ({ _id: 'res_5', ...update })
      },
      ResourceChunk: {
        updateMany: async (filter, update) => chunkUpdates.push({ filter, update })
      },
      Course: { findByIdAndUpdate: async () => {} },
      invalidateCourseRagCache: async (courseId) => invalidated.push(courseId),
      emitCourseContextUpdated: () => {}
    });

    const req = {
      params: { id: 'res_5' },
      user: { id: 'teacher_1', role: 'teacher' },
      body: {},
      app: { get: () => null }
    };
    const res = createMockRes();

    await controller.toggleResourceApproval(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.approvalStatus, 'pending');
    assert.deepEqual(chunkUpdates[0], {
      filter: { resourceId: 'res_5' },
      update: { $set: { approvalStatus: 'pending' } }
    });
    assert.deepEqual(invalidated, ['course_8']);
  });

  it('invalidateCourseRagCache scans and deletes cache:rag:course:{courseId}:* keys', async () => {
    const scannedPatterns = [];
    const deletedKeys = [];

    const mockRedis = {
      scan: async (cursor, _, pattern) => {
        scannedPatterns.push({ cursor, pattern });
        if (cursor === '0') {
          return ['0', ['cache:rag:course:c1:q1', 'cache:rag:course:c1:q2']];
        }
        return ['0', []];
      },
      del: async (...keys) => {
        deletedKeys.push(...keys);
        return keys.length;
      }
    };

    const count = await invalidateCourseRagCache('c1', { redisClient: mockRedis });
    assert.equal(count, 2);
    assert.equal(scannedPatterns[0].pattern, 'cache:rag:course:c1:*');
    assert.deepEqual(deletedKeys, ['cache:rag:course:c1:q1', 'cache:rag:course:c1:q2']);
  });
});
