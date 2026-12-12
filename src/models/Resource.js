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
      required: [true, 'File name is required'],
      trim: true
    },
    fileUrl: {
      type: String,
      trim: true
    },
    s3Key: {
      type: String,
      trim: true
    },
    cloudinaryPublicId: {
      type: String,
      trim: true
    },
    storageProvider: {
      type: String,
      enum: ['s3', 'cloudinary', 'local'],
      default: 'local'
    },
    mimeType: {
      type: String,
      default: 'application/pdf'
    },
    pageCount: {
      type: Number,
      default: 1,
      min: 1
    },
    courseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Course',
      index: true
    },
    uploadedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User'
    },
    status: {
      type: String,
      enum: ['pending', 'indexed', 'failed'],
      default: 'indexed'
    },
    active: {
      type: Boolean,
      default: true
    }
  },
  {
    timestamps: true
  }
);

module.exports = mongoose.models.Resource || mongoose.model('Resource', resourceSchema);
