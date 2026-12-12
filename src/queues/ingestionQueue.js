const { Queue } = require('bullmq');
const { getRedisConnectionOptions } = require('../config/redis');

const INGESTION_QUEUE_NAME = 'resource-ingestion';

const DEFAULT_INGESTION_JOB_OPTIONS = {
  attempts: 3,
  backoff: {
    type: 'exponential',
    delay: 5000
  },
  removeOnComplete: 100,
  removeOnFail: false
};

let ingestionQueueInstance = null;

function getIngestionQueue() {
  if (!ingestionQueueInstance) {
    ingestionQueueInstance = new Queue(INGESTION_QUEUE_NAME, {
      connection: getRedisConnectionOptions(),
      defaultJobOptions: DEFAULT_INGESTION_JOB_OPTIONS
    });
  }
  return ingestionQueueInstance;
}

/**
 * Enqueues an uploaded resource for asynchronous extraction, chunking, and embedding.
 * @param {{ resourceId: string }} payload
 * @param {object} [jobOptions]
 */
async function enqueueResourceIngestion(payload, jobOptions = {}) {
  const queue = getIngestionQueue();
  return queue.add('ingest-resource', payload, {
    ...DEFAULT_INGESTION_JOB_OPTIONS,
    ...jobOptions
  });
}

module.exports = {
  INGESTION_QUEUE_NAME,
  DEFAULT_INGESTION_JOB_OPTIONS,
  getIngestionQueue,
  enqueueResourceIngestion
};
