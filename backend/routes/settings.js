const express = require('express');
const router = express.Router();
const pool = require('../db');
const verifyToken = require('../middleware/verifyToken');
const sendError = require('../utils/sendError');
const { periodFor, publicPeriod } = require('../utils/applicationPeriod');
const { studentStanding } = require('../utils/roster');
const { checkInstitution } = require('../config/institution');

// The application period as the caller sees it (admin round Group 5). The old admin toggle
// (PUT /toggle, system_settings) is gone: the active semester's dates, Close now, Reopen until
// and late access decide, all in utils/applicationPeriod.js.

// GET /api/settings/status: what the logged-in person can do right now (their late access counts).
// A student also gets the programmes they may apply for (user management Group 1: their roster rows
// stamped with the semester a new application would go to). While submitting is possible but they
// have none, the state says why: not_on_roster (not in this semester's list) or programme_hidden
// (admin round Group 4: only hidden programmes).
router.get('/status', verifyToken, async (req, res) => {
    try {
        const period = await periodFor(pool, { userId: req.user.role === 'student' ? req.user.id : null });
        const submission = publicPeriod(period);
        if (req.user.role === 'student') {
            const semester = period.submitSemester || period.semester;
            const standing = await studentStanding(pool, req.user.id, semester ? semester.id : null);
            submission.programmes = standing.programmes;
            if (submission.canSubmit && standing.state !== 'eligible') Object.assign(submission, { state: standing.state, canSubmit: false });
        }
        res.json({ success: true, submission });
    } catch (err) {
        console.error('❌ Period status error:', err.message);
        sendError(res, 500, 'SERVER_ERROR', 'Failed to fetch the application period');
    }
});

// GET /api/settings/period: public (the registration page, before anyone logs in). The period
// only; late access is checked by the server when someone actually registers.
router.get('/period', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const { lateAccess, ...period } = publicPeriod(await periodFor(pool));
        res.json({ success: true, period });
    } catch (err) {
        console.error('❌ Public period error:', err.message);
        sendError(res, 500, 'SERVER_ERROR', 'Failed to fetch the application period');
    }
});

// GET /api/settings/institution: public (the app needs it before anyone logs in, for its texts).
// Only the institution's short name and its Hungarian article (backend/.env, config/institution.js).
router.get('/institution', (req, res) => {
    try {
        const { shortName, articleHu } = checkInstitution();
        res.json({ success: true, institution: { shortName, articleHu } });
    } catch (err) {
        console.error('❌ Institution setting error:', err.message);
        sendError(res, 500, 'SERVER_ERROR', 'The institution is not configured');
    }
});

module.exports = router;
