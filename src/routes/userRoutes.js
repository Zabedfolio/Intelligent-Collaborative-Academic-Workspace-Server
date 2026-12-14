const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/authMiddleware');
const {
  getProfile,
  updateProfile,
  updateAvailability,
  updateLastScope,
  getScopeOptions,
  updateMatchingOptIn,
  getCourseCompatibility
} = require('../controllers/userController');

// All profile endpoints require an active authenticated Better-Auth session
router.get('/profile', requireAuth, getProfile);
router.put('/profile', requireAuth, updateProfile);
router.put('/availability', requireAuth, updateAvailability);
router.put('/scope', requireAuth, updateLastScope);
router.get('/scope/options', requireAuth, getScopeOptions);
router.post('/scope/save-last', requireAuth, updateLastScope);
router.patch('/matching/opt-in', requireAuth, updateMatchingOptIn);
router.get('/matching/compatibility', requireAuth, getCourseCompatibility);

module.exports = router;

