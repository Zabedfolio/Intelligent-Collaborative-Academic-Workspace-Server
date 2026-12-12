const { z } = require('zod');

const updateMetadataSchema = z
  .object({
    title: z.string().trim().min(1).max(160).optional(),
    topic: z.string().trim().min(1).max(120).optional(),
    examType: z.enum(['midterm', 'final', 'general']).optional()
  })
  .refine((data) => data.title !== undefined || data.topic !== undefined || data.examType !== undefined, {
    message: 'At least one of title, topic, or examType must be provided'
  });

const toggleApprovalSchema = z.object({
  approvalStatus: z.enum(['approved', 'pending']).optional()
});

const replaceResourceSchema = z.object({
  changelog: z.string().trim().max(500).optional(),
  fileUrl: z.string().url().optional(),
  filePath: z.string().trim().min(1).optional(),
  fileName: z.string().trim().min(1).optional(),
  fileType: z.enum(['pdf', 'docx', 'ppt', 'pptx', 'image']).optional(),
  mimeType: z.string().trim().optional()
});

module.exports = {
  updateMetadataSchema,
  toggleApprovalSchema,
  replaceResourceSchema
};
