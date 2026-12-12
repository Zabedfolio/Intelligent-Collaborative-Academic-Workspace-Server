const path = require('path');
const Resource = require('../models/Resource');
const ResourceChunk = require('../models/ResourceChunk');
const Course = require('../models/Course');
const { enqueueResourceIngestion } = require('../queues/ingestionQueue');
const {
  invalidateCourseRagCache,
  emitCourseContextUpdated
} = require('../services/cacheInvalidation');
const {
  updateMetadataSchema,
  toggleApprovalSchema,
  replaceResourceSchema
} = require('../validations/resourceValidation');

function inferFileType(fileName = '', mimeType = '') {
  const mime = mimeType.toLowerCase();
  if (mime.includes('pdf')) return 'pdf';
  if (mime.includes('wordprocessingml') || mime.includes('msword')) return 'docx';
  if (mime.includes('presentationml')) return 'pptx';
  if (mime.includes('powerpoint')) return 'ppt';
  if (mime.startsWith('image/')) return 'image';

  const ext = path.extname(fileName).toLowerCase();
  if (ext === '.pdf') return 'pdf';
  if (ext === '.docx') return 'docx';
  if (ext === '.pptx') return 'pptx';
  if (ext === '.ppt') return 'ppt';
  if (['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tiff', '.tif'].includes(ext)) return 'image';
  return undefined;
}

function canManageResource(user, resource) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.role === 'teacher') {
    // Allow if uploadedBy matches or if uploadedBy isn't set on legacy records
    return !resource.uploadedBy || String(resource.uploadedBy) === String(user.id || user._id);
  }
  return false;
}

function createResourceController(deps = {}) {
  const ResourceModel = deps.Resource || Resource;
  const ResourceChunkModel = deps.ResourceChunk || ResourceChunk;
  const CourseModel = deps.Course || Course;
  const enqueueFn = deps.enqueueResourceIngestion || enqueueResourceIngestion;
  const invalidateCacheFn = deps.invalidateCourseRagCache || invalidateCourseRagCache;
  const emitContextFn = deps.emitCourseContextUpdated || emitCourseContextUpdated;

  async function replaceResource(req, res) {
    try {
      const { id } = req.params;
      const resource = await ResourceModel.findById(id);
      if (!resource || resource.status === 'deleted') {
        return res.status(404).json({ success: false, error: 'Resource not found' });
      }

      if (!canManageResource(req.user, resource)) {
        return res.status(403).json({ success: false, error: 'Forbidden: cannot modify this resource' });
      }

      const parsed = replaceResourceSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return res.status(400).json({
          success: false,
          error: parsed.error.issues[0]?.message || 'Invalid replacement payload'
        });
      }

      const uploadedFile = req.file;
      const nextFileName = uploadedFile?.originalname || parsed.data.fileName || resource.fileName;
      const nextMimeType = uploadedFile?.mimetype || parsed.data.mimeType || resource.mimeType;
      const nextFileType =
        parsed.data.fileType || inferFileType(nextFileName, nextMimeType) || resource.fileType;
      const nextFilePath = uploadedFile?.path || parsed.data.filePath || resource.filePath;
      const nextFileUrl = parsed.data.fileUrl || (uploadedFile ? undefined : resource.fileUrl);

      if (!uploadedFile && !parsed.data.fileUrl && !parsed.data.filePath) {
        return res.status(400).json({
          success: false,
          error: 'A replacement file upload, fileUrl, or filePath is required'
        });
      }

      const nextVersion = (resource.version || 1) + 1;

      const updated = await ResourceModel.findByIdAndUpdate(
        id,
        {
          version: nextVersion,
          status: 'processing',
          changelog: parsed.data.changelog || '',
          fileName: nextFileName,
          mimeType: nextMimeType,
          fileType: nextFileType,
          filePath: nextFilePath,
          fileUrl: nextFileUrl,
          fileSize: uploadedFile?.size ?? resource.fileSize,
          errorMessage: null
        },
        { new: true }
      );

      // Enqueue new version; previous version chunks remain active until worker finishes indexing
      await enqueueFn({
        resourceId: String(updated._id),
        targetVersion: nextVersion
      });

      return res.status(200).json({
        success: true,
        message: `Version ${nextVersion} queued for indexing; previous chunks remain active until complete.`,
        resource: updated
      });
    } catch (error) {
      return res.status(500).json({ success: false, error: error.message });
    }
  }

  async function deleteResource(req, res) {
    try {
      const { id } = req.params;
      const resource = await ResourceModel.findById(id);
      if (!resource || resource.status === 'deleted') {
        return res.status(404).json({ success: false, error: 'Resource not found' });
      }

      if (!canManageResource(req.user, resource)) {
        return res.status(403).json({ success: false, error: 'Forbidden: cannot delete this resource' });
      }

      const now = new Date();
      await ResourceModel.findByIdAndUpdate(id, {
        status: 'deleted',
        deletedAt: now
      });

      const deleteResult = await ResourceChunkModel.deleteMany({ resourceId: resource._id });

      await CourseModel.findByIdAndUpdate(resource.courseId, {
        contextLastUpdated: now
      });

      await invalidateCacheFn(resource.courseId);
      emitContextFn(req.app?.get?.('io'), resource.courseId, now);

      return res.status(200).json({
        success: true,
        message: 'Resource deleted and vector chunks purged',
        deletedChunks: deleteResult?.deletedCount ?? 0
      });
    } catch (error) {
      return res.status(500).json({ success: false, error: error.message });
    }
  }

  async function updateResourceMetadata(req, res) {
    try {
      const { id } = req.params;
      const parsed = updateMetadataSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return res.status(400).json({
          success: false,
          error: parsed.error.issues[0]?.message || 'Invalid metadata payload'
        });
      }

      const resource = await ResourceModel.findById(id);
      if (!resource || resource.status === 'deleted') {
        return res.status(404).json({ success: false, error: 'Resource not found' });
      }

      if (!canManageResource(req.user, resource)) {
        return res.status(403).json({ success: false, error: 'Forbidden: cannot update this resource' });
      }

      const resourceSet = {};
      const chunkSet = {};

      if (parsed.data.title !== undefined) resourceSet.title = parsed.data.title;
      if (parsed.data.topic !== undefined) {
        resourceSet.topic = parsed.data.topic;
        chunkSet.topic = parsed.data.topic;
      }
      if (parsed.data.examType !== undefined) {
        resourceSet.examType = parsed.data.examType;
        chunkSet.examType = parsed.data.examType;
      }

      const updated = await ResourceModel.findByIdAndUpdate(id, resourceSet, { new: true });

      let modifiedChunks = 0;
      if (Object.keys(chunkSet).length > 0) {
        const chunkUpdate = await ResourceChunkModel.updateMany(
          { resourceId: resource._id },
          { $set: chunkSet }
        );
        modifiedChunks = chunkUpdate?.modifiedCount ?? 0;
      }

      const now = new Date();
      await CourseModel.findByIdAndUpdate(resource.courseId, {
        contextLastUpdated: now
      });

      await invalidateCacheFn(resource.courseId);
      emitContextFn(req.app?.get?.('io'), resource.courseId, now);

      return res.status(200).json({
        success: true,
        resource: updated,
        modifiedChunks
      });
    } catch (error) {
      return res.status(500).json({ success: false, error: error.message });
    }
  }

  async function toggleResourceApproval(req, res) {
    try {
      const { id } = req.params;
      const parsed = toggleApprovalSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return res.status(400).json({
          success: false,
          error: parsed.error.issues[0]?.message || 'Invalid approval payload'
        });
      }

      const resource = await ResourceModel.findById(id);
      if (!resource || resource.status === 'deleted') {
        return res.status(404).json({ success: false, error: 'Resource not found' });
      }

      if (!canManageResource(req.user, resource)) {
        return res.status(403).json({ success: false, error: 'Forbidden: cannot update approval status' });
      }

      const nextApprovalStatus =
        parsed.data.approvalStatus ||
        (resource.approvalStatus === 'approved' ? 'pending' : 'approved');

      const updated = await ResourceModel.findByIdAndUpdate(
        id,
        { approvalStatus: nextApprovalStatus },
        { new: true }
      );

      await ResourceChunkModel.updateMany(
        { resourceId: resource._id },
        { $set: { approvalStatus: nextApprovalStatus } }
      );

      const now = new Date();
      await CourseModel.findByIdAndUpdate(resource.courseId, {
        contextLastUpdated: now
      });

      await invalidateCacheFn(resource.courseId);
      emitContextFn(req.app?.get?.('io'), resource.courseId, now);

      return res.status(200).json({
        success: true,
        approvalStatus: nextApprovalStatus,
        resource: updated
      });
    } catch (error) {
      return res.status(500).json({ success: false, error: error.message });
    }
  }

  return {
    replaceResource,
    deleteResource,
    updateResourceMetadata,
    toggleResourceApproval
  };
}

module.exports = {
  createResourceController,
  ...createResourceController()
};
