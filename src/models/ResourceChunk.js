const mongoose = require('mongoose');

const resourceChunkSchema = new mongoose.Schema(
  {
    resourceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Resource',
      required: true,
      index: true
    },
    resourceVersion: {
      type: Number,
      required: true,
      default: 1
    },
    courseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Course',
      required: true,
      index: true
    },
    departmentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Department',
      index: true
    },
    semesterId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Semester',
      index: true
    },
    examType: {
      type: String,
      enum: ['midterm', 'final', 'general'],
      default: 'general',
      index: true
    },
    topic: {
      type: String,
      trim: true,
      index: true
    },
    approvalStatus: {
      type: String,
      enum: ['approved', 'pending'],
      default: 'approved',
      index: true
    },
    pageNo: {
      type: Number,
      required: true,
      min: 1
    },
    chunkText: {
      type: String,
      required: true
    },
    tokenCount: {
      type: Number,
      required: true,
      min: 1
    },
    embedding: {
      type: [Number],
      required: true,
      validate: {
        validator: (arr) => Array.isArray(arr) && arr.length > 0,
        message: 'Embedding vector must be a non-empty array of numbers'
      }
    },
    createdAt: {
      type: Date,
      default: Date.now
    }
  },
  {
    collection: 'resource_chunks'
  }
);

resourceChunkSchema.index({ resourceId: 1, resourceVersion: 1, pageNo: 1 });

module.exports =
  mongoose.models.ResourceChunk || mongoose.model('ResourceChunk', resourceChunkSchema);
