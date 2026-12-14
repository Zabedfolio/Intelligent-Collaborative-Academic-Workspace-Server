const StudyGroup = require('../models/StudyGroup');
const { finalizeCourseStudyGroups } = require('../services/groupFormationService');

function createGroupController(deps = {}) {
  const StudyGroupModel = deps.StudyGroup || StudyGroup;
  const finalizeFn = deps.finalizeCourseStudyGroups || finalizeCourseStudyGroups;

  async function formCourseGroups(req, res) {
    try {
      const { courseId } = req.body || {};
      if (!courseId) {
        return res.status(400).json({ success: false, error: 'courseId is required' });
      }

      const groups = await finalizeFn(courseId);
      return res.status(201).json({
        success: true,
        count: groups.length,
        groups
      });
    } catch (error) {
      const status = error.statusCode || 500;
      return res.status(status).json({ success: false, error: error.message });
    }
  }

  async function getMyStudyGroups(req, res) {
    try {
      const userId = req.user.id || req.user._id;
      const { courseId } = req.query;

      const query = {
        status: { $ne: 'archived' },
        memberUserIds: userId
      };
      if (courseId) {
        query.courseId = courseId;
      }

      const groups = await StudyGroupModel.find(query)
        .populate('memberUserIds', 'name email image role')
        .populate('courseId', 'courseCode title')
        .sort({ createdAt: -1 })
        .lean();

      return res.json({
        success: true,
        groups
      });
    } catch (error) {
      return res.status(500).json({ success: false, error: error.message });
    }
  }

  async function updateGroupStatus(req, res) {
    try {
      const { id } = req.params;
      const { status } = req.body || {};
      if (!['forming', 'active', 'archived'].includes(status)) {
        return res.status(400).json({ success: false, error: 'Invalid group status' });
      }

      const updated = await StudyGroupModel.findByIdAndUpdate(
        id,
        { status },
        { new: true }
      );
      if (!updated) {
        return res.status(404).json({ success: false, error: 'Study group not found' });
      }

      return res.json({ success: true, group: updated });
    } catch (error) {
      return res.status(500).json({ success: false, error: error.message });
    }
  }

  return {
    formCourseGroups,
    getMyStudyGroups,
    updateGroupStatus
  };
}

module.exports = {
  createGroupController,
  ...createGroupController()
};
