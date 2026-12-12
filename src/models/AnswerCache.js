const mongoose = require('mongoose');

const answerCacheSchema = new mongoose.Schema(
  {
    cacheKey: {
      type: String,
      required: true,
      unique: true,
      index: true
    },
    courseId: {
      type: String,
      required: true,
      index: true
    },
    examType: {
      type: String,
      default: 'midterm',
      index: true
    },
    normalizedQuestion: {
      type: String,
      required: true
    },
    questionHash: {
      type: String,
      required: true
    },
    answerText: {
      type: String,
      required: true
    },
    citations: {
      type: [mongoose.Schema.Types.Mixed],
      default: []
    },
    confidenceScore: {
      type: Number,
      default: 0.9
    },
    tokenCount: {
      type: Number,
      default: 0
    },
    cacheHits: {
      type: Number,
      default: 0
    },
    lastHitAt: {
      type: Date
    },
    cachedAt: {
      type: Date,
      default: Date.now
    },
    expiresAt: {
      type: Date,
      index: { expires: 0 }
    }
  },
  {
    collection: 'answer_caches',
    timestamps: true
  }
);

module.exports = mongoose.models.AnswerCache || mongoose.model('AnswerCache', answerCacheSchema);
