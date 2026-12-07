const pool = require('../db');
const sendEmail = require('./sendEmail');
const { buildRosterEmail } = require('./emailTemplates');
const { periodFor } = require('./applicationPeriod');

// The roster's emails (user management Group 1). Call them WITHOUT await, after the HTTP response
// (after the transaction committed): they never throw, so a mail problem is only logged and never
// undoes the import or the decision.

/**
 * Neptun wins: the roster import changed a registered student's login email. Sent to the NEW address.
 * @param {{ email: string, name: string, language: string }} notice  from applyRoster's `notices`
 */
const sendEmailChangedNotice = async (notice) => {
    try {
        const { subject, html } = buildRosterEmail('emailChanged', notice.language, { name: notice.name, email: notice.email });
        await sendEmail({ email: notice.email, subject, html });
    } catch (err) {
        console.error(`❌ Email-changed notice to ${notice?.email} failed:`, err.message);
    }
};

/**
 * The admin's decision on a request for access, to the address in the request, in its language.
 * Approved: "register now" while registering is possible for that address, otherwise "once the
 * application period opens" (with the opening time when it is known).
 * @param {{ email, name, language }} request
 * @param {'approved' | 'rejected'} decision
 * @param {{ reason?: string }} data
 */
const sendAccessDecision = async (request, decision, { reason = '' } = {}) => {
    try {
        let data = { name: request.name, reason };
        if (decision === 'approved') {
            const period = await periodFor(pool, { email: request.email });
            const opensAt = period.state === 'not_started' ? period.semester?.opensAt || null : null;
            data = { ...data, canRegister: period.canRegister, opensAt };
        }
        const { subject, html } = buildRosterEmail(decision === 'approved' ? 'accessApproved' : 'accessRejected', request.language, data);
        await sendEmail({ email: request.email, subject, html });
    } catch (err) {
        console.error(`❌ Access request email to ${request?.email} failed:`, err.message);
    }
};

module.exports = { sendEmailChangedNotice, sendAccessDecision };
