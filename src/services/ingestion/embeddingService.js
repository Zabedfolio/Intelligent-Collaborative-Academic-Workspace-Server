const axios = require('axios');

const DEFAULT_BATCH_SIZE = 64;
const DEFAULT_DIMENSIONS = Number(process.env.EMBEDDING_DIMENSIONS) || 1536;

async function callOpenAIEmbeddings(texts, { apiKey, model, dimensions }) {
  const response = await axios.post(
    'https://api.openai.com/v1/embeddings',
    {
      input: texts,
      model: model || 'text-embedding-3-small',
      dimensions
    },
    {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      timeout: 60000
    }
  );

  const data = response.data?.data || [];
  return data.sort((a, b) => a.index - b.index).map((item) => item.embedding);
}

async function callVoyageEmbeddings(texts, { apiKey, model }) {
  const response = await axios.post(
    'https://api.voyageai.com/v1/embeddings',
    {
      input: texts,
      model: model || 'voyage-3'
    },
    {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      timeout: 60000
    }
  );

  const data = response.data?.data || [];
  return data.sort((a, b) => a.index - b.index).map((item) => item.embedding);
}

/**
 * Generates embeddings in batches for an array of texts.
 * Supports OpenAI (text-embedding-3-small) and Voyage AI, or a custom embedBatchFn for testing.
 */
async function generateEmbeddingsInBatches(texts, options = {}) {
  if (!Array.isArray(texts) || texts.length === 0) {
    return [];
  }

  const batchSize = options.batchSize || DEFAULT_BATCH_SIZE;
  const provider = (options.provider || process.env.EMBEDDING_PROVIDER || 'openai').toLowerCase();
  const dimensions = options.dimensions || DEFAULT_DIMENSIONS;
  const model = options.model || process.env.EMBEDDING_MODEL;
  const embedBatchFn = options.embedBatchFn;

  const allEmbeddings = [];

  for (let i = 0; i < texts.length; i += batchSize) {
    const batch = texts.slice(i, i + batchSize);
    let vectors;

    if (typeof embedBatchFn === 'function') {
      vectors = await embedBatchFn(batch);
    } else if (provider === 'voyage') {
      const apiKey = options.apiKey || process.env.VOYAGE_API_KEY;
      if (!apiKey) {
        throw new Error('VOYAGE_API_KEY is required when EMBEDDING_PROVIDER=voyage');
      }
      vectors = await callVoyageEmbeddings(batch, { apiKey, model });
    } else {
      const apiKey = options.apiKey || process.env.OPENAI_API_KEY;
      if (!apiKey) {
        throw new Error('OPENAI_API_KEY is required for embedding generation');
      }
      vectors = await callOpenAIEmbeddings(batch, { apiKey, model, dimensions });
    }

    if (!Array.isArray(vectors) || vectors.length !== batch.length) {
      throw new Error(
        `Embedding batch size mismatch: expected ${batch.length}, received ${vectors?.length ?? 0}`
      );
    }

    allEmbeddings.push(...vectors);
  }

  return allEmbeddings;
}

module.exports = {
  generateEmbeddingsInBatches,
  DEFAULT_BATCH_SIZE,
  DEFAULT_DIMENSIONS
};
