const mongoose = require('mongoose');

const usageLogSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'users',
      index: true
    },
    courseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'courses',
      index: true
    },
    queryType: {
      type: String,
      enum: ['tutor', 'exam_gen', 'eval', 'moderator'],
      default: 'tutor'
    },
    promptTokens: {
      type: Number,
      default: 0
    },
    contextTokens: {
      type: Number,
      default: 0
    },
    completionTokens: {
      type: Number,
      default: 0
    },
    totalTokens: {
      type: Number,
      default: 0
    },
    cacheHit: {
      type: Boolean,
      default: false
    },
    estimatedCostUsd: {
      type: Number,
      default: 0
    },
    timestamp: {
      type: Date,
      default: Date.now,
      index: true
    }
  },
  {
    collection: 'usage_logs'
  }
);

module.exports = mongoose.models.UsageLog || mongoose.model('UsageLog', usageLogSchema);
