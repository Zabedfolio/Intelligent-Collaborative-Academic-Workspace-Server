const mongoose = require('mongoose');

const examQuestionSchema = new mongoose.Schema(
  {
    questionId: {
      type: String,
      required: true
    },
    type: {
      type: String,
      enum: ['mcq', 'tf', 'short', 'broad', 'scenario'],
      required: true
    },
    topic: {
      type: String,
      trim: true,
      default: 'General'
    },
    difficulty: {
      type: String,
      enum: ['easy', 'medium', 'hard'],
      default: 'medium'
    },
    questionText: {
      type: String,
      required: true
    },
    options: {
      type: [String],
      default: []
    },
    correctOptionIndex: {
      type: Number
    },
    explanation: {
      type: String,
      default: ''
    },
    rubricCriteria: {
      type: [String],
      default: []
    },
    citations: [
      {
        resourceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Resource' },
        resourceTitle: String,
        pageNo: Number
      }
    ],
    sourceChunkIds: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'ResourceChunk'
      }
    ]
  },
  { _id: false }
);

const examSchema = new mongoose.Schema(
  {
    courseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Course',
      required: true,
      index: true
    },
    studentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      index: true
    },
    mode: {
      type: String,
      enum: ['learn', 'practice', 'exam', 'revision'],
      required: true
    },
    examType: {
      type: String,
      enum: ['midterm', 'final'],
      required: true
    },
    title: {
      type: String,
      required: true,
      trim: true
    },
    durationMinutes: {
      type: Number,
      default: 0,
      min: 0
    },
    questions: [examQuestionSchema],
    lastSubmission: {
      correctCount: Number,
      totalObjective: Number,
      scorePercent: Number,
      answers: { type: mongoose.Schema.Types.Mixed, default: {} },
      submittedAt: Date
    }
  },
  {
    timestamps: true,
    collection: 'exams'
  }
);

module.exports = mongoose.models.Exam || mongoose.model('Exam', examSchema);
