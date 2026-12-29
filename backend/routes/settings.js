const express = require('express');
const router = express.Router();
const pool = require('../db');
const verifyToken = require('../middleware/verifyToken');
const sendError = require('../utils/sendError');
const { periodFor, publicPeriod } = require('../utils/applicationPeriod');
const { studentStanding } = require('../utils/roster');
const { checkInstitution, institutionImage } = require('../config/institution');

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

// One of the logo files ('logo' or 'icon'), or null when none is configured. A file that was valid
// at start-up but is gone or broken now counts as none (logged; the start-up check names the problem).
const configuredImage = (kind) => {
    try {
        return institutionImage(kind);
    } catch (err) {
        console.error(`❌ Institution ${kind} file:`, err.message);
        return null;
    }
};

// GET /api/settings/institution: public (the app needs it before anyone logs in, for its texts).
// Only the institution's short name, its Hungarian article (backend/.env, config/institution.js)
// and whether a logo and an icon file are configured (never their paths).
router.get('/institution', (req, res) => {
    try {
        const { shortName, articleHu } = checkInstitution();
        res.json({
            success: true,
            institution: { shortName, articleHu, hasLogo: configuredImage('logo') !== null, hasIcon: configuredImage('icon') !== null },
        });
    } catch (err) {
        console.error('❌ Institution setting error:', err.message);
        sendError(res, 500, 'SERVER_ERROR', 'The institution is not configured');
    }
});

// How long a browser may keep the logo files. Only how fresh they are after a file is replaced (the
// ETag lets a browser check sooner); not a setting.
const IMAGE_CACHE_SECONDS = 24 * 60 * 60;
// An SVG may contain script. Shown in an <img> it never runs; opened directly at this address, this
// policy still stops it (and anything it would load). Harmless for a PNG, so sent with both.
const IMAGE_POLICY = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

// GET /api/settings/institution/logo and /icon: public, the files INSTITUTION_LOGO_FILE and
// INSTITUTION_ICON_FILE name (the logo in the top bar, the symbol as the tab icon). Only that file,
// never another: the path comes from .env, nothing in the request is used. 404 LOGO_NOT_CONFIGURED
// when none is configured.
const sendInstitutionImage = (kind) => (req, res) => {
    const image = configuredImage(kind);
    if (!image) return sendError(res, 404, 'LOGO_NOT_CONFIGURED', 'No logo is configured');
    res.sendFile(image.file, {
        maxAge: IMAGE_CACHE_SECONDS * 1000,
        dotfiles: 'allow', // the path is the installation's own setting, e.g. in a folder named .config
        headers: { 'Content-Type': image.type, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': IMAGE_POLICY },
    }, (err) => {
        if (!err) return;
        console.error(`❌ Institution ${kind} file could not be sent:`, err.message);
        if (!res.headersSent) sendError(res, 404, 'LOGO_NOT_CONFIGURED', 'No logo is configured');
    });
};
router.get('/institution/logo', sendInstitutionImage('logo'));
router.get('/institution/icon', sendInstitutionImage('icon'));

module.exports = router;
