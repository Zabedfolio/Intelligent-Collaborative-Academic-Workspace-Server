const express = require('express');
const router = express.Router();
const {
  getAdminCostSummary,
  updateSpendingCap
} = require('../controllers/analyticsController');

router.get('/admin/cost-summary', getAdminCostSummary);
router.put('/admin/spending-cap', updateSpendingCap);

module.exports = router;
