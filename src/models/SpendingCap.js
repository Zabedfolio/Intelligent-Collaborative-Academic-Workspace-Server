const mongoose = require('mongoose');

const spendingCapSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      default: 'institutional_default',
      unique: true
    },
    monthlyCapUsd: {
      type: Number,
      default: 100,
      min: 1
    },
    warningThresholdPercent: {
      type: Number,
      default: 80
    },
    criticalThresholdPercent: {
      type: Number,
      default: 100
    },
    updatedBy: {
      type: String,
      default: 'admin'
    }
  },
  {
    timestamps: true
  }
);

module.exports = mongoose.models.SpendingCap || mongoose.model('SpendingCap', spendingCapSchema);
