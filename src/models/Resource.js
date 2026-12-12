const mongoose = require('mongoose');

const resourceSchema = new mongoose.Schema(
  {
    title: {
      type: String,
      required: [true, 'Resource title is required'],
      trim: true
    },
    fileName: {
      type: String,
      required: true,
      trim: true
    },
    fileUrl: {
      type: String,
      trim: true
    },
    filePath: {
      type: String,
      trim: true
    },
    mimeType: {
      type: String,
      trim: true
    },
    fileType: {
      type: String,
      enum: ['pdf', 'docx', 'ppt', 'pptx', 'image'],
      required: true
    },
    fileSize: {
      type: Number
    },
    version: {
      type: Number,
      default: 1,
      min: 1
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
    uploadedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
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
      default: 'general',
      index: true
    },
    status: {
      type: String,
      enum: ['pending', 'processing', 'active', 'failed', 'deleted'],
      default: 'pending',
      index: true
    },
    approvalStatus: {
      type: String,
      enum: ['approved', 'pending'],
      default: 'approved',
      index: true
    },
    changelog: {
      type: String,
      trim: true,
      default: ''
    },
    chunkCount: {
      type: Number,
      default: 0
    },
    pageCount: {
      type: Number,
      default: 0
    },
    errorMessage: {
      type: String,
      default: null
    },
    processedAt: {
      type: Date,
      default: null
    },
    deletedAt: {
      type: Date,
      default: null
    }
  },
  {
    timestamps: true,
    collection: 'resources'
  }
);

module.exports = mongoose.models.Resource || mongoose.model('Resource', resourceSchema);
