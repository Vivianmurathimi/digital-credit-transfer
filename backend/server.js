require('dotenv').config();
// Checks JWT_SECRET first: the server refuses to start without it
require('./config/jwt');
// Checks FRONTEND_URL / CORS_ORIGINS (required in production)
const { CORS_ORIGINS } = require('./config/urls');
// Checks the RATE_LIMIT_* settings
require('./utils/rateLimit');
// Checks INSTITUTION_SHORT_NAME and INSTITUTION_ARTICLE_HU, LOGIN_SESSION_RETENTION_DAYS,
// UNUSED_FILE_MIN_AGE_DAYS and DELETED_FILE_RECORD_RETENTION_DAYS: the server refuses to start without
// them. INSTITUTION_LOGO_FILE and INSTITUTION_ICON_FILE are optional, but a file given must be valid.
try {
    require('./config/institution').checkInstitution();
    require('./config/institution').checkInstitutionImages();
    require('./config/sessions').checkSessionSettings();
    require('./config/fileCleanup').checkFileCleanupSettings();
} catch (err) {
    console.error(`❌ ${err.message}`);
    process.exit(1);
}
const express = require('express');
const sendError = require('./utils/sendError');
const cors = require('cors');

// Import your configuration files
const { listPendingMigrations } = require('./utils/migrations');
const minioClient = require('./minio');

// Import your new modular routes
const authRoutes = require('./routes/auth');
const dataRoutes = require('./routes/data');
const staffInviteRoutes = require('./routes/staffInvites');
const reviewerRoutes = require('./routes/reviewer');
const adminOverviewRoutes = require('./routes/adminOverview');
const adminSharingRoutes = require('./routes/adminSharing');
const committeeRoutes = require('./routes/committee');
const applicationRoutes = require('./routes/applications');
const uploadRoutes = require('./routes/uploads');
const settingsRoutes = require('./routes/settings');
const archiveRoutes = require('./routes/archive');
const draftRoutes = require('./routes/drafts');
const actingRoutes = require('./routes/acting');
const adminStudentRoutes = require('./routes/adminStudents');
const adminRosterRoutes = require('./routes/adminRoster');
const adminCatalogueRoutes = require('./routes/adminCatalogue');
const adminPeriodRoutes = require('./routes/adminPeriod');
const adminPastSemesterRoutes = require('./routes/adminPastSemesters');
const adminAnalyticsRoutes = require('./routes/adminAnalytics');
const { startJobs } = require('./jobs/scheduler');

const app = express();

// Behind a reverse proxy (e.g. nginx) every request seems to come from the proxy, which would
// put all users in one rate-limit bucket. TRUST_PROXY is the NUMBER of proxies in front of the
// app (e.g. 1). Express then takes the client IP that many steps back in X-Forwarded-For;
// anything a client adds further left is ignored, so the header cannot be faked to dodge limits.
// "true" would trust the whole header (fakeable), so only whole numbers are accepted.
const proxyHops = process.env.TRUST_PROXY ? Number(process.env.TRUST_PROXY) : 0;
if (!Number.isInteger(proxyHops) || proxyHops < 0) {
    throw new Error(`TRUST_PROXY in backend/.env must be a number of proxy hops (e.g. 1), got "${process.env.TRUST_PROXY}"`);
}
if (proxyHops > 0) app.set('trust proxy', proxyHops);

// Middleware
// JSON bodies up to Express's usual 100 KB; only a draft of the application form may be larger
// (its own limit of 200 KB is checked in the route, with a clear DRAFT_TOO_LARGE answer)
const readJson = express.json();
const readDraftJson = express.json({ limit: '256kb' });
app.use((req, res, next) => (req.path === '/api/drafts/mine' ? readDraftJson : readJson)(req, res, next));
// Only the frontend's own address may call the API from a browser.
// A refused origin simply gets no CORS headers (the browser blocks it), not an error.
// Requests without an Origin (curl, server-to-server) are not affected by CORS at all.
app.use(cors({
    origin: (origin, callback) => callback(null, !origin || CORS_ORIGINS.includes(origin)),
    exposedHeaders: ['Content-Disposition'], // lets the browser read download file names
}));

// MinIO Bucket Initialization
const { EVIDENCE_BUCKET: BUCKET_NAME } = require('./config/buckets');
minioClient.bucketExists(BUCKET_NAME, (err, exists) => {
    if (err) return console.error('❌ MinIO Connection Error:', err);
    if (!exists) {
        minioClient.makeBucket(BUCKET_NAME, 'us-east-1', (err) => {
            if (err) return console.error('❌ Error creating bucket:', err);
            console.log(`🪣 Created bucket: ${BUCKET_NAME}`);
        });
    } else {
        console.log(`🪣 Connected to bucket: ${BUCKET_NAME}`);
    }
});

// Use the routes! 
// Note: We mount 'uploadRoutes' at the root ('/') because the routes inside already say '/api/upload' and '/transcripts'
app.use('/api', authRoutes);
app.use('/api', dataRoutes);
app.use('/api', staffInviteRoutes); // reviewer and admin invites, removal and deactivation (reviewer Group 2, admin round Group 2)
app.use('/api', reviewerRoutes); // the reviewer dashboard (reviewer Groups 3 and 4)
app.use('/api', actingRoutes); // the admin acting as a student or reviewer (admin round Group 1)
app.use('/api', adminAnalyticsRoutes); // analytics per semester (admin round Group 7)
app.use('/api', adminPastSemesterRoutes); // closing the semester and Past semesters (admin round Group 6)
app.use('/api', adminPeriodRoutes); // Close now, Reopen until, late access, the admin summary (admin round Group 5)
app.use('/api', adminCatalogueRoutes); // semesters and the Neptun catalogue (admin round Group 4)
app.use('/api', adminStudentRoutes); // allowed domains and students (admin round Group 3; user management Group 1: roster programmes)
app.use('/api', adminRosterRoutes); // the student roster: import, by hand, access requests (user management Group 1)
app.use('/api', adminOverviewRoutes); // the admin's per-programme overview (reviewer Group 7)
app.use('/api', adminSharingRoutes); // sharing work between reviewers: assist, assign, distribute (round 2 Group 1)
app.use('/api', committeeRoutes); // the committee (round 2 Group 2)
app.use('/api', applicationRoutes);
app.use('/api/uploads', uploadRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/archive', archiveRoutes);
app.use('/api/drafts', draftRoutes);

// Errors that reach here (e.g. a request body that is too large or isn't valid JSON) are answered
// in the usual { error, code } format instead of Express's HTML error page
app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err.type === 'entity.too.large') return sendError(res, 413, 'REQUEST_TOO_LARGE', 'The request is too large');
    if (err.type === 'entity.parse.failed') return sendError(res, 400, 'INVALID_JSON', 'The request could not be read');
    console.error('❌ Unhandled error:', err.message);
    return sendError(res, 500, 'SERVER_ERROR', 'Something went wrong');
});

// Start Server
const PORT = process.env.PORT || 5050;

// The schema is managed by migrations (backend/migrations, `npm run migrate`).
// Checked BEFORE listening: pending migrations stop the server in production,
// so it never answers a request with an outdated schema; in development they only warn.
listPendingMigrations()
    .catch((err) => {
        console.error('❌ Could not check database migrations:', err.message);
        return [];
    })
    .then((pending) => {
        if (pending.length > 0) {
            const message = `Pending database migrations: ${pending.join(', ')}. Run "npm run migrate" in backend/.`;
            if (process.env.NODE_ENV === 'production') {
                console.error(`❌ ${message}`);
                process.exit(1);
            }
            console.warn(`⚠️  ${message}`);
        }
        app.listen(PORT, () => {
            console.log(`🚀 Server running on port ${PORT}`);
            // Reminders and automatic rejections need the current schema (migration 007)
            if (pending.length > 0) console.warn('⚠️  Background jobs not started until the migrations have run.');
            else startJobs();
        });
    });