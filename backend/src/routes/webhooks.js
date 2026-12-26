const express = require('express');
const router = express.Router();
const webhookController = require('../controllers/webhookController');

// The raw body is captured before express.json() in server.js and stored on
// req.rawBody (plugNmeet signs the exact raw bytes). If it is missing the
// signature can never be reproduced faithfully — re-serializing req.body
// changes the bytes (or, for canonical JSON, could accidentally match the
// sha256 claim of a DIFFERENT payload). Fail closed with 400 instead of
// handing the controller a body it must guess at (docs/upgrade/04 F7).
router.post('/plugnmeet', (req, res, next) => {
  if (!req.rawBody) {
    return res.status(400).json({ error: 'missing raw body for signature verification' });
  }
  next();
}, webhookController.handlePlugNmeetWebhook);

module.exports = router;
