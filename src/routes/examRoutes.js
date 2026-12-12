const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/authMiddleware');
const {
  generateExam,
  getExamById,
  submitObjectiveAnswers
} = require('../controllers/examController');

router.post('/generate', requireAuth, generateExam);
router.get('/:id', requireAuth, getExamById);
router.post('/:id/submit-objective', requireAuth, submitObjectiveAnswers);

module.exports = router;
