const express = require('express');
const router = express.Router();
const { rateLimiter } = require('../middleware/rateLimiter');
const {
  chatWithTutor,
  getTutorCacheMetrics
} = require('../controllers/tutorController');

router.post('/chat', rateLimiter(), chatWithTutor);
router.get('/cache-metrics', getTutorCacheMetrics);

module.exports = router;
