const mongoose = require('mongoose');

const citationSchema = new mongoose.Schema(
  {
    resourceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Resource'
    },
    resourceTitle: {
      type: String,
      trim: true
    },
    pageNo: {
      type: Number
    },
    snippet: {
      type: String
    }
  },
  { _id: false }
);

const tutorMessageSchema = new mongoose.Schema(
  {
    role: {
      type: String,
      enum: ['user', 'assistant'],
      required: true
    },
    content: {
      type: String,
      required: true
    },
    citations: [citationSchema],
    confidenceScore: {
      type: Number
    },
    createdAt: {
      type: Date,
      default: Date.now
    }
  },
  { _id: false }
);

const tutorSessionSchema = new mongoose.Schema(
  {
    studentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true
    },
    courseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Course',
      required: true,
      index: true
    },
    examType: {
      type: String,
      enum: ['midterm', 'final', 'general'],
      default: 'midterm'
    },
    messages: [tutorMessageSchema]
  },
  {
    timestamps: true,
    collection: 'tutor_sessions'
  }
);

module.exports =
  mongoose.models.TutorSession || mongoose.model('TutorSession', tutorSessionSchema);
