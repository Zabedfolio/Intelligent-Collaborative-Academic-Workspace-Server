const mongoose = require('mongoose');

const availabilitySlotSchema = new mongoose.Schema(
  {
    day: { type: Number, min: 0, max: 6, required: true },
    hour: { type: Number, min: 0, max: 23, required: true }
  },
  { _id: false }
);

const studyGroupSchema = new mongoose.Schema(
  {
    courseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Course',
      required: true,
      index: true
    },
    name: {
      type: String,
      required: true,
      trim: true
    },
    memberUserIds: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        index: true
      }
    ],
    fitnessScore: {
      type: Number,
      default: 0
    },
    availabilityOverlapScore: {
      type: Number,
      default: 0
    },
    skillComplementarityScore: {
      type: Number,
      default: 0
    },
    complementaryTopics: {
      type: [String],
      default: []
    },
    commonAvailabilitySlots: [availabilitySlotSchema],
    workspaceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Workspace'
    },
    status: {
      type: String,
      enum: ['forming', 'active', 'archived'],
      default: 'active',
      index: true
    },
    createdAt: {
      type: Date,
      default: Date.now
    }
  },
  {
    collection: 'study_groups'
  }
);

module.exports =
  mongoose.models.StudyGroup || mongoose.model('StudyGroup', studyGroupSchema);
