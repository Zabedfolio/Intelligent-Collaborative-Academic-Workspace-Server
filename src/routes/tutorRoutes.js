const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/authMiddleware');
const { chatStream, getCourseSessions } = require('../controllers/tutorController');

router.post('/chat', requireAuth, chatStream);
router.get('/sessions', requireAuth, getCourseSessions);

module.exports = router;
