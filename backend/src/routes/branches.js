/**
 * branches.js — Multi-Branch Franchise Routes
 */

'use strict';

const express = require('express');
const router = express.Router();
const branchController = require('../controllers/branchController');
const { auth, authorize, requireAdminOnly } = require('../middleware/auth');

// Public or authenticated list of active branches
router.get('/', auth, branchController.getAllBranches);

// Managing Director Master Dashboard
router.get('/dashboard', auth, authorize('admin', 'sub_admin'), branchController.getBranchDashboard);

// Branch Management — creating or renaming a branch changes the money and the
// student's home for every batch in it, so managers do not get a vote here.
// authorize('admin') would admit sub_admin, hence requireAdminOnly.
router.post('/', auth, requireAdminOnly, branchController.createBranch);
router.put('/:id', auth, requireAdminOnly, branchController.updateBranch);

// Inter-Branch Student Transfer
router.post('/transfer-student', auth, authorize('admin', 'sub_admin'), branchController.transferStudent);
router.get('/transfers', auth, authorize('admin', 'sub_admin'), branchController.getTransferHistory);

module.exports = router;
