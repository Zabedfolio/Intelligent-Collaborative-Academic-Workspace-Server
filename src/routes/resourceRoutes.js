const fs = require('fs');
const path = require('path');
const express = require('express');
const multer = require('multer');
const { requireAuth } = require('../middleware/authMiddleware');
const { requireRole } = require('../middleware/roleMiddleware');
const {
  replaceResource,
  deleteResource,
  updateResourceMetadata,
  toggleResourceApproval
} = require('../controllers/resourceController');

const router = express.Router();

const uploadDir = path.join(process.cwd(), 'uploads', 'resources');
fs.mkdirSync(uploadDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (_, __, cb) => cb(null, uploadDir),
  filename: (_, file, cb) => {
    const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, `${Date.now()}-${safeName}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024 }
});

router.put(
  '/:id/replace',
  requireAuth,
  requireRole(['teacher', 'admin']),
  upload.single('file'),
  replaceResource
);

router.delete(
  '/:id',
  requireAuth,
  requireRole(['teacher', 'admin']),
  deleteResource
);

router.patch(
  '/:id/metadata',
  requireAuth,
  requireRole(['teacher', 'admin']),
  updateResourceMetadata
);

router.patch(
  '/:id/approval',
  requireAuth,
  requireRole(['teacher', 'admin']),
  toggleResourceApproval
);

module.exports = router;
