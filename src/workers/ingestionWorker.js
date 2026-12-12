require('dotenv').config();

const { Worker } = require('bullmq');
const mongoose = require('mongoose');
const connectDB = require('../config/db');
const { getRedisConnectionOptions } = require('../config/redis');
const { INGESTION_QUEUE_NAME } = require('../queues/ingestionQueue');
const Resource = require('../models/Resource');
const ResourceChunk = require('../models/ResourceChunk');
const Course = require('../models/Course');
const Notification = require('../models/Notification');
const { extractPages } = require('../services/ingestion/textExtractor');
const { chunkExtractedPages } = require('../services/ingestion/chunker');
const { generateEmbeddingsInBatches } = require('../services/ingestion/embeddingService');
const { invalidateCourseRagCache } = require('../services/cacheInvalidation');

/**
 * Processes a single resource ingestion job:
 * 1. Extracts text/OCR per page/slide with explicit pageNo
 * 2. Splits into semantic chunks (~500-800 tokens, 100-token overlap)
 * 3. Generates vector embeddings in batches
 * 4. Bulk writes chunks into resource_chunks
 * 5. Updates Resource status -> active and Course.contextLastUpdated
 */
async function processIngestionJob(job, deps = {}) {
  const ResourceModel = deps.Resource || Resource;
  const ResourceChunkModel = deps.ResourceChunk || ResourceChunk;
  const CourseModel = deps.Course || Course;
  const extractFn = deps.extractPages || extractPages;
  const chunkFn = deps.chunkExtractedPages || chunkExtractedPages;
  const embedFn = deps.generateEmbeddingsInBatches || generateEmbeddingsInBatches;

  const { resourceId } = job.data || {};
  if (!resourceId) {
    throw new Error('Ingestion job missing required resourceId');
  }

  const resource = await ResourceModel.findById(resourceId);
  if (!resource) {
    throw new Error(`Resource not found: ${resourceId}`);
  }

  await ResourceModel.findByIdAndUpdate(resourceId, {
    status: 'processing',
    errorMessage: null
  });

  const pages = await extractFn({
    filePath: resource.filePath,
    fileUrl: resource.fileUrl,
    fileType: resource.fileType,
    mimeType: resource.mimeType,
    fileName: resource.fileName
  });

  const chunks = chunkFn(pages, {
    documentTitle: resource.title,
    topic: resource.topic || 'general',
    examType: resource.examType || 'general'
  });

  if (!chunks.length) {
    throw new Error(`Chunking produced zero chunks for resource ${resourceId}`);
  }

  const embeddings = await embedFn(
    chunks.map((c) => c.chunkText),
    deps.embeddingOptions || {}
  );

  const resourceVersion = job.data?.targetVersion || resource.version || 1;
  const now = new Date();

  const chunkDocuments = chunks.map((chunk, index) => ({
    resourceId: resource._id,
    resourceVersion,
    courseId: resource.courseId,
    departmentId: resource.departmentId,
    semesterId: resource.semesterId,
    examType: resource.examType || 'general',
    topic: resource.topic || 'general',
    approvalStatus: resource.approvalStatus || 'approved',
    pageNo: chunk.pageNo,
    chunkText: chunk.chunkText,
    tokenCount: chunk.tokenCount,
    embedding: embeddings[index],
    createdAt: now
  }));

  const applyAtomicSwap = async (session = null) => {
    const opts = session ? { session } : {};

    // Idempotent write: clear any partial chunks from a prior failed attempt of this version
    await ResourceChunkModel.deleteMany(
      { resourceId: resource._id, resourceVersion },
      opts
    );

    await ResourceChunkModel.insertMany(chunkDocuments, {
      ordered: false,
      ...(session ? { session } : {})
    });

    await ResourceModel.findByIdAndUpdate(
      resource._id,
      {
        status: 'active',
        chunkCount: chunkDocuments.length,
        pageCount: pages.length,
        errorMessage: null,
        processedAt: now
      },
      opts
    );

    // Zero-blackout replacement: purge old version chunks only after new version is 100% indexed
    await ResourceChunkModel.deleteMany(
      { resourceId: resource._id, resourceVersion: { $lt: resourceVersion } },
      opts
    );

    await CourseModel.findByIdAndUpdate(
      resource.courseId,
      { contextLastUpdated: now },
      opts
    );
  };

  const startSessionFn = deps.startSession || (() => mongoose.startSession());
  let session = null;
  try {
    session = await startSessionFn();
  } catch (_) {
    session = null;
  }

  if (session && typeof session.withTransaction === 'function') {
    try {
      await session.withTransaction(async () => {
        await applyAtomicSwap(session);
      });
    } catch (txErr) {
      // Fallback for standalone MongoDB instances without replica set transaction support
      if (/Transaction numbers are only allowed on a replica set/i.test(txErr.message)) {
        await applyAtomicSwap(null);
      } else {
        throw txErr;
      }
    } finally {
      await session.endSession?.().catch(() => {});
    }
  } else {
    await applyAtomicSwap(null);
  }

  const invalidateCacheFn = deps.invalidateCourseRagCache || invalidateCourseRagCache;
  await invalidateCacheFn(resource.courseId);

  return {
    resourceId: String(resource._id),
    pageCount: pages.length,
    chunkCount: chunkDocuments.length
  };
}

/**
 * Handles final failure after all BullMQ retries are exhausted:
 * transitions Resource to status: 'failed' and notifies the teacher.
 */
async function handleIngestionFailure(job, error, deps = {}) {
  const ResourceModel = deps.Resource || Resource;
  const NotificationModel = deps.Notification || Notification;
  const resourceId = job?.data?.resourceId;
  const maxAttempts = job?.opts?.attempts ?? 3;
  const attemptsMade = job?.attemptsMade ?? 0;

  if (!resourceId || attemptsMade < maxAttempts) {
    return { finalized: false, attemptsMade, maxAttempts };
  }

  const errorMessage = error?.message || 'Unknown ingestion error';

  const resource = await ResourceModel.findByIdAndUpdate(
    resourceId,
    {
      status: 'failed',
      errorMessage
    },
    { new: true }
  );

  if (resource?.uploadedBy) {
    await NotificationModel.create({
      recipientId: resource.uploadedBy,
      type: 'ingestion_failed',
      title: 'Document Processing Failed',
      message: `Processing failed for "${resource.title || resource.fileName}" after ${attemptsMade} attempts: ${errorMessage}`,
      metadata: {
        resourceId: resource._id,
        courseId: resource.courseId,
        attemptsMade,
        error: errorMessage
      }
    });
  }

  return { finalized: true, resourceId: String(resourceId), errorMessage };
}

async function startIngestionWorker() {
  await connectDB();

  const concurrency = Number(process.env.INGESTION_CONCURRENCY) || 3;
  const worker = new Worker(
    INGESTION_QUEUE_NAME,
    async (job) => processIngestionJob(job),
    {
      connection: getRedisConnectionOptions(),
      concurrency
    }
  );

  worker.on('completed', (job, result) => {
    console.log(
      `[IngestionWorker] Completed job ${job.id} for resource ${result.resourceId} (${result.pageCount} pages, ${result.chunkCount} chunks)`
    );
  });

  worker.on('failed', async (job, err) => {
    const maxAttempts = job?.opts?.attempts ?? 3;
    console.error(
      `[IngestionWorker] Job ${job?.id} failed (attempt ${job?.attemptsMade}/${maxAttempts}): ${err.message}`
    );
    try {
      await handleIngestionFailure(job, err);
    } catch (notifyErr) {
      console.error(`[IngestionWorker] Failed to record failure/notification: ${notifyErr.message}`);
    }
  });

  console.log(`[IngestionWorker] Listening on queue "${INGESTION_QUEUE_NAME}" (concurrency=${concurrency})`);
  return worker;
}

if (require.main === module) {
  startIngestionWorker().catch((err) => {
    console.error('[IngestionWorker] Fatal startup error:', err);
    process.exit(1);
  });
}

module.exports = {
  processIngestionJob,
  handleIngestionFailure,
  startIngestionWorker
};
