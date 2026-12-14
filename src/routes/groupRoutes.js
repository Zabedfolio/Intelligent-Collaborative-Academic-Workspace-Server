const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/authMiddleware');
const {
  formCourseGroups,
  getMyStudyGroups,
  updateGroupStatus
} = require('../controllers/groupController');

router.post('/form', requireAuth, formCourseGroups);
router.get('/', requireAuth, getMyStudyGroups);
router.patch('/:id/status', requireAuth, updateGroupStatus);

module.exports = router;
