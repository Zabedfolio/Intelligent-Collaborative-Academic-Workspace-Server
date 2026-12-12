const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const JSZip = require('jszip');

const {
  estimateTokenCount,
  recursiveSplitText,
  chunkExtractedPages
} = require('../src/services/ingestion/chunker');
const { extractPages, resolveFileType } = require('../src/services/ingestion/textExtractor');
const { generateEmbeddingsInBatches } = require('../src/services/ingestion/embeddingService');
const {
  processIngestionJob,
  handleIngestionFailure
} = require('../src/workers/ingestionWorker');
const { DEFAULT_INGESTION_JOB_OPTIONS } = require('../src/queues/ingestionQueue');

describe('Text Extraction Layer', () => {
  it('resolves file types for PDF, DOCX, PPT, PPTX, and images', () => {
    assert.equal(resolveFileType({ fileName: 'lecture1.pdf' }), 'pdf');
    assert.equal(resolveFileType({ fileName: 'notes.docx' }), 'docx');
    assert.equal(resolveFileType({ fileName: 'slides.pptx' }), 'pptx');
    assert.equal(resolveFileType({ fileName: 'legacy.ppt' }), 'ppt');
    assert.equal(resolveFileType({ fileName: 'diagram.png' }), 'image');
    assert.equal(resolveFileType({ mimeType: 'image/jpeg' }), 'image');
  });

  it('extracts PPTX slide-by-slide with exact slide numbers mapped to pageNo', async () => {
    const zip = new JSZip();
    zip.file(
      'ppt/slides/slide1.xml',
      '<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Intro to Distributed Systems</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>'
    );
    zip.file(
      'ppt/slides/slide2.xml',
      '<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>CAP Theorem &amp; Consistency</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>'
    );
    zip.file(
      'ppt/slides/slide10.xml',
      '<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Raft Consensus</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>'
    );

    const buffer = await zip.generateAsync({ type: 'nodebuffer' });
    const pages = await extractPages({
      buffer,
      fileName: 'distributed_systems.pptx',
      fileType: 'pptx'
    });

    assert.deepEqual(pages, [
      { pageNo: 1, text: 'Intro to Distributed Systems' },
      { pageNo: 2, text: 'CAP Theorem & Consistency' },
      { pageNo: 10, text: 'Raft Consensus' }
    ]);
  });
});

describe('Chunking Strategy', () => {
  it('splits long text into 500-800 token chunks with overlap and preserves provenance', () => {
    const paragraph =
      'Vector embeddings map semantic meaning into dense floating-point arrays for similarity search. '.repeat(
        40
      ); // ~3800 chars (~950 tokens)

    const chunks = chunkExtractedPages(
      [
        { pageNo: 1, text: paragraph },
        { pageNo: 4, text: 'Short page four summary.' }
      ],
      {
        documentTitle: 'Lecture 03',
        topic: 'Vector Search',
        examType: 'midterm'
      }
    );

    assert.ok(chunks.length >= 3, 'Expected multiple chunks across pages');
    const page1Chunks = chunks.filter((c) => c.pageNo === 1);
    const page4Chunks = chunks.filter((c) => c.pageNo === 4);

    assert.ok(page1Chunks.length >= 2, 'Expected page 1 to be split into >= 2 chunks');
    assert.equal(page4Chunks.length, 1);

    for (const chunk of chunks) {
      assert.ok(chunk.tokenCount <= 800, `Chunk exceeded 800 tokens: ${chunk.tokenCount}`);
      assert.equal(chunk.documentTitle, 'Lecture 03');
      assert.equal(chunk.topic, 'Vector Search');
      assert.equal(chunk.examType, 'midterm');
    }

    // Verify overlap: tail of chunk 0 appears at start of chunk 1
    const tailWords = page1Chunks[0].chunkText.slice(-80).trim();
    assert.ok(
      page1Chunks[1].chunkText.includes(tailWords.slice(-40)),
      'Expected overlap text from previous chunk'
    );
  });

  it('keeps recursiveSplitText within maxTokens', () => {
    const longText = Array.from({ length: 120 }, (_, i) => `Sentence number ${i} explains caching.`).join(' ');
    const pieces = recursiveSplitText(longText, { targetTokens: 650, maxTokens: 800, overlapTokens: 100 });
    assert.ok(pieces.length >= 2);
    for (const piece of pieces) {
      assert.ok(estimateTokenCount(piece) <= 800);
    }
  });
});

describe('Embedding Service', () => {
  it('batches chunks and returns ordered embeddings', async () => {
    const texts = Array.from({ length: 130 }, (_, i) => `chunk-${i}`);
    const batchSizes = [];

    const embeddings = await generateEmbeddingsInBatches(texts, {
      batchSize: 64,
      embedBatchFn: async (batch) => {
        batchSizes.push(batch.length);
        return batch.map((_, idx) => Array(1536).fill(idx * 0.001));
      }
    });

    assert.deepEqual(batchSizes, [64, 64, 2]);
    assert.equal(embeddings.length, 130);
    assert.equal(embeddings[0].length, 1536);
  });
});

describe('Ingestion Worker Pipeline', () => {
  it('configures 3 retry attempts with exponential backoff', () => {
    assert.equal(DEFAULT_INGESTION_JOB_OPTIONS.attempts, 3);
    assert.equal(DEFAULT_INGESTION_JOB_OPTIONS.backoff.type, 'exponential');
  });

  it('processes a document end-to-end and updates Resource, ResourceChunk, and Course', async () => {
    const statusUpdates = [];
    const deletedFilters = [];
    const insertedChunks = [];
    const courseUpdates = [];

    const mockResource = {
      _id: 'res_123',
      title: 'OS Scheduling',
      fileName: 'os_slides.pdf',
      filePath: '/tmp/os_slides.pdf',
      fileType: 'pdf',
      version: 2,
      courseId: 'course_456',
      departmentId: 'dept_1',
      semesterId: 'sem_1',
      uploadedBy: 'teacher_1',
      examType: 'midterm',
      topic: 'CPU Scheduling'
    };

    const deps = {
      Resource: {
        findById: async () => mockResource,
        findByIdAndUpdate: async (id, update) => {
          statusUpdates.push({ id, update });
          return { ...mockResource, ...update };
        }
      },
      ResourceChunk: {
        deleteMany: async (filter) => {
          deletedFilters.push(filter);
        },
        insertMany: async (docs) => {
          insertedChunks.push(...docs);
          return docs;
        }
      },
      Course: {
        findByIdAndUpdate: async (id, update) => {
          courseUpdates.push({ id, update });
        }
      },
      startSession: async () => null,
      invalidateCourseRagCache: async () => 0,
      extractPages: async () => [
        { pageNo: 1, text: 'Round Robin scheduling uses a fixed time quantum.' },
        { pageNo: 2, text: 'Shortest Job First minimizes average waiting time.' }
      ],
      embeddingOptions: {
        embedBatchFn: async (batch) => batch.map(() => Array(1536).fill(0.1))
      }
    };

    const result = await processIngestionJob({ data: { resourceId: 'res_123' } }, deps);

    assert.deepEqual(result, { resourceId: 'res_123', pageCount: 2, chunkCount: 2 });
    assert.equal(statusUpdates[0].update.status, 'processing');
    assert.equal(statusUpdates[1].update.status, 'active');
    assert.equal(statusUpdates[1].update.pageCount, 2);
    assert.equal(statusUpdates[1].update.chunkCount, 2);

    assert.deepEqual(deletedFilters, [
      { resourceId: 'res_123', resourceVersion: 2 },
      { resourceId: 'res_123', resourceVersion: { $lt: 2 } }
    ]);
    assert.equal(insertedChunks.length, 2);
    assert.equal(insertedChunks[0].pageNo, 1);
    assert.equal(insertedChunks[1].pageNo, 2);
    assert.equal(insertedChunks[0].embedding.length, 1536);
    assert.equal(insertedChunks[0].courseId, 'course_456');
    assert.equal(insertedChunks[0].examType, 'midterm');

    assert.equal(courseUpdates.length, 1);
    assert.equal(courseUpdates[0].id, 'course_456');
    assert.ok(courseUpdates[0].update.contextLastUpdated instanceof Date);
  });

  it('marks resource failed and notifies teacher only after all 3 retries are exhausted', async () => {
    const notifications = [];
    const resourceUpdates = [];

    const deps = {
      Resource: {
        findByIdAndUpdate: async (id, update) => {
          resourceUpdates.push({ id, update });
          return {
            _id: id,
            title: 'Corrupt PDF',
            fileName: 'corrupt.pdf',
            courseId: 'course_456',
            uploadedBy: 'teacher_99',
            ...update
          };
        }
      },
      Notification: {
        create: async (doc) => {
          notifications.push(doc);
          return doc;
        }
      }
    };

    // Attempt 1 of 3: should NOT finalize failure
    const early = await handleIngestionFailure(
      { data: { resourceId: 'res_bad' }, attemptsMade: 1, opts: { attempts: 3 } },
      new Error('Transient timeout'),
      deps
    );
    assert.equal(early.finalized, false);
    assert.equal(resourceUpdates.length, 0);
    assert.equal(notifications.length, 0);

    // Attempt 3 of 3: should mark failed and notify teacher
    const final = await handleIngestionFailure(
      { data: { resourceId: 'res_bad' }, attemptsMade: 3, opts: { attempts: 3 } },
      new Error('PDF header corrupted'),
      deps
    );
    assert.equal(final.finalized, true);
    assert.equal(resourceUpdates[0].update.status, 'failed');
    assert.equal(resourceUpdates[0].update.errorMessage, 'PDF header corrupted');
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].recipientId, 'teacher_99');
    assert.equal(notifications[0].type, 'ingestion_failed');
  });
});
