const express = require('express');
const router = express.Router();
const {
  getResourceViewUrl,
  streamResourceDocument,
  addResource,
  replaceResource,
  updateResourceMetadata,
  deleteResource
} = require('../controllers/resourceController');

// Generate 15-minute presigned document URL
router.get('/:id/view-url', getResourceViewUrl);

// Validate 15-minute HMAC token and stream document
router.get('/:id/stream', streamResourceDocument);

// Resource lifecycle endpoints (emit cache invalidation events)
router.post('/', addResource);
router.put('/:id/replace', replaceResource);
router.patch('/:id/metadata', updateResourceMetadata);
router.delete('/:id', deleteResource);

module.exports = router;
