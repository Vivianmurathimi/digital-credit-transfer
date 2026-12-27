/**
 * The decision and reviewer emails (reviewer Group 6), built without sending anything:   npm test
 * No database, mail server or network is needed.
 */
process.env.DOTENV_CONFIG_QUIET = 'true';
process.env.FRONTEND_URL ||= 'http://localhost:3000';
require('dotenv').config();

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildEmail, buildAccountEmail, buildRosterEmail, buildReviewerEmail, buildReviewerSummaryEmail, buildAdminEmail, buildCommitteeEmail, buildCommitteeSummaryEmail, gradeLabel } = require('../utils/emailTemplates');

const LANGUAGES = ['hu', 'en', 'de'];

test('the grade is always shown with its Hungarian name', () => {
    assert.equal(gradeLabel(4, 'hu'), '4 (jó)');
    assert.equal(gradeLabel(4, 'en'), '4 (jó – good)');
    assert.equal(gradeLabel(5, 'de'), '5 (jeles – sehr gut)');
    assert.equal(gradeLabel(2, 'en'), '2 (elégséges – pass)');
});

test('the approval email carries the final grade (and the note, if any) in every language', () => {
    for (const lang of LANGUAGES) {
        const { html } = buildEmail('statusUpdate', lang, { name: 'Anna', status: 'approved', finalGrade: 4, note: 'Well documented.' });
        assert.ok(html.includes(gradeLabel(4, lang)), `${lang}: grade`);
        assert.ok(html.includes('Well documented.'), `${lang}: note`);
    }
    const withoutNote = buildEmail('statusUpdate', 'en', { name: 'Anna', status: 'approved', finalGrade: 3 });
    assert.ok(withoutNote.html.includes('3 (közepes – satisfactory)') && !withoutNote.html.includes("Reviewer's message"));
});

test('the rejection email carries the rationale as the reason, escaped', () => {
    for (const lang of LANGUAGES) {
        const { html } = buildEmail('statusUpdate', lang, { name: 'Anna', status: 'rejected', note: 'Content <differs>' });
        assert.ok(html.includes('Content &lt;differs&gt;'), `${lang}: rationale escaped`);
    }
    assert.ok(buildEmail('statusUpdate', 'en', { name: 'A', status: 'rejected', note: 'x' }).html.includes('Reason:'));
});

test("the committee's final decision: one heading for the reasons, the final grade (round 2 Group 2)", () => {
    const headings = { hu: 'A bizottság döntése:', en: 'Decision of the committee:', de: 'Entscheidung des Ausschusses:' };
    for (const lang of LANGUAGES) {
        const { html } = buildEmail('statusUpdate', lang, { name: 'Anna', status: 'approved', finalGrade: 5, note: 'Reviewer <reason>\n\nCommittee note', byCommittee: true });
        assert.ok(html.includes(headings[lang]), `${lang}: the committee heading`);
        assert.ok(html.includes('Reviewer &lt;reason&gt;') && html.includes('Committee note'), `${lang}: both texts, escaped`);
        assert.ok(html.includes(gradeLabel(5, lang)), `${lang}: the final grade`);
    }
    const rejected = buildEmail('statusUpdate', 'en', { name: 'A', status: 'rejected', note: 'Not equivalent.', byCommittee: true }).html;
    assert.ok(rejected.includes('Decision of the committee:') && !rejected.includes('Reason:') && !rejected.includes("Reviewer's message"), 'no reviewer heading');
});

test('the request-for-information email says by when to reply', () => {
    const deadline = new Date('2026-11-10T22:59:59Z'); // 23:59:59 on 10 November in Budapest
    for (const lang of LANGUAGES) {
        const { html } = buildEmail('needsInfo', lang, { name: 'Anna', note: 'Send the syllabus.', deadline });
        assert.ok(html.includes('Send the syllabus.') && /10/.test(html) && /23:59/.test(html), `${lang}: message and deadline`);
    }
});

test("reviewers' daily summary: new applications and replies, the waiting count, in every language, escaped", () => {
    const item = { student: 'Kovács <Ödön>', course: 'IVM123 – Statika', programme: 'CIVIL' };
    for (const lang of LANGUAGES) {
        const email = buildReviewerSummaryEmail(lang, { name: 'Dr. Nagy', newApplications: [item, item], replies: [item], waiting: 5 });
        assert.ok(email && email.subject, `${lang}: subject`);
        assert.ok(email.html.includes('Kovács &lt;Ödön&gt;') && email.html.includes('IVM123 – Statika') && email.html.includes('(CIVIL)'), `${lang}: student, course, programme`);
        assert.ok(email.html.includes('(2)') && email.html.includes('(1)') && email.html.includes('<strong>5</strong>'), `${lang}: counts`);
        assert.ok(email.html.includes('/login'), `${lang}: login link`);
    }
    // Decisions the committee changed (round 2 Group 2), with the final status in the reviewer's language
    const changedTo = { hu: 'most: Elutasítva', en: 'now: Rejected', de: 'jetzt: Abgelehnt' };
    for (const lang of LANGUAGES) {
        const email = buildReviewerSummaryEmail(lang, { name: 'x', changed: [{ ...item, status: 'rejected' }], waiting: 0 });
        assert.ok(email.html.includes(changedTo[lang]) && email.html.includes('Kovács &lt;Ödön&gt;'), `${lang}: changed decision`);
    }
    assert.ok(!buildReviewerSummaryEmail('en', { name: 'x', newApplications: [item], waiting: 0 }).html.includes('committee'), 'no changed list without changes');
    const many = buildReviewerSummaryEmail('en', { name: 'x', newApplications: Array(35).fill(item), replies: [], waiting: 0 });
    assert.ok(many.html.includes('and 5 more'), 'long lists are cut');
    // No email per new application or reply any more (round 2 Group 1)
    assert.equal(buildReviewerEmail('newApplication', 'en', { name: 'x' }), null);
    assert.equal(buildReviewerEmail('nothing', 'en', { name: 'x' }), null);
});

test('reviewer review-deadline reminders: both numbers, the deadline in Budapest time, in every language, escaped', () => {
    const deadline = new Date('2027-01-31T22:59:00Z'); // 23:59 in Budapest
    for (const lang of LANGUAGES) {
        for (const type of ['reviewDeadlineSoon', 'reviewDeadlineTomorrow']) {
            const email = buildReviewerEmail(type, lang, { name: 'Dr. Nagy', programme: 'Civil <Engineering>', deadline, pending: 4, needsInfo: 1 });
            assert.ok(email && email.subject, `${lang} ${type}: subject`);
            assert.ok(email.html.includes('Civil &lt;Engineering&gt;'), `${lang} ${type}: programme escaped`);
            assert.ok(email.html.includes('<strong>4</strong>') && email.html.includes('<strong>1</strong>'), `${lang} ${type}: both numbers`);
            assert.ok(/31/.test(email.html) && /2027/.test(email.html) && /23[:.]59/.test(email.html), `${lang} ${type}: the deadline in Budapest time`);
        }
    }
    assert.notEqual(buildReviewerEmail('reviewDeadlineSoon', 'en', { name: 'x' }).subject, buildReviewerEmail('reviewDeadlineTomorrow', 'en', { name: 'x' }).subject);
    assert.equal(buildReviewerEmail('counts', 'en', { name: 'x' }), null, 'a word list is not an email');
});

test("admins' review deadline email: every programme with both numbers, escaped, in every language", () => {
    for (const lang of LANGUAGES) {
        const email = buildAdminEmail('reviewDeadlinePassed', lang, {
            name: 'Admin', semester: 'Autumn <2027>', deadline: new Date('2027-01-31T22:59:00Z'),
            programmes: [{ name: 'CS – Computer <Science>', pending: 3, needsInfo: 2 }, { name: 'CE – Civil', pending: 0, needsInfo: 1 }],
        });
        assert.ok(email && email.subject, `${lang}: subject`);
        assert.ok(email.html.includes('Autumn &lt;2027&gt;') && email.html.includes('Computer &lt;Science&gt;'), `${lang}: escaped`);
        assert.ok(email.html.includes(' 3 ') && email.html.includes(' 2 ') && email.html.includes('CE – Civil'), `${lang}: every programme and number`);
    }
    assert.ok(buildAdminEmail('noMainReviewer', 'en', { name: 'A', programme: 'CS', extras: 'B' }).html.includes('CS'));
    assert.equal(buildAdminEmail('nothing', 'en', { name: 'x' }), null);
});

test("the committee's emails (round 2 Group 2 Part F): reminders, daily summary, the admins' deadline email; every language, escaped", () => {
    const deadline = new Date('2093-11-03T22:59:00Z'); // 23:59 on 3 November in Budapest
    for (const lang of LANGUAGES) {
        for (const type of ['deadlineSoon', 'deadlineTomorrow']) {
            const email = buildCommitteeEmail(type, lang, { name: 'Dr. <Kiss>', programme: 'Civil <Eng>', deadline, awaiting: 3 });
            assert.ok(email.subject && email.html.includes('Civil &lt;Eng&gt;') && email.html.includes('<strong>3</strong>'), `${lang} ${type}: programme and count`);
            assert.ok(/23:59/.test(email.html) && !email.html.includes('<Kiss>'), `${lang} ${type}: deadline, name escaped`);
        }
        const item = { student: 'Kovács <Ödön>', course: 'IVM123 – Statika', programme: 'CIVIL' };
        const summary = buildCommitteeSummaryEmail(lang, { name: 'x', decisions: [item, item], waiting: 4 });
        assert.ok(summary.subject && summary.html.includes('Kovács &lt;Ödön&gt;') && summary.html.includes('(2)') && summary.html.includes('<strong>4</strong>'), `${lang}: summary`);
        const admin = buildAdminEmail('committeeDeadlinePassed', lang, { name: 'A', semester: '2093 <autumn>', deadline, programmes: [{ name: 'CIVIL – Civil', awaiting: 2 }] });
        assert.ok(admin.subject && admin.html.includes('2093 &lt;autumn&gt;') && admin.html.includes('CIVIL – Civil') && admin.html.includes(': 2 '), `${lang}: admins' email`);
    }
    assert.equal(buildCommitteeEmail('nothing', 'en', { name: 'x' }), null);
    assert.ok(buildCommitteeSummaryEmail('en', { name: 'x', decisions: Array(35).fill({ student: 's', course: 'c', programme: 'p' }) }).html.includes('and 5 more'));
});

test('the roster emails (user management Group 1): email changed, access approved (open or closed), rejected with the reason; every language, escaped', () => {
    const opensAt = new Date('2093-02-01T07:00:00Z'); // 08:00 on 1 February in Budapest
    const texts = new Set();
    for (const lang of LANGUAGES) {
        const changed = buildRosterEmail('emailChanged', lang, { name: 'Kiss <Anna>', email: 'new<x>@students.example' });
        assert.ok(changed.subject && changed.html.includes('new&lt;x&gt;@students.example') && !changed.html.includes('<Anna>'), `${lang}: the new address, escaped`);
        assert.ok(changed.html.includes('/login'), `${lang}: to the login page`);

        const open = buildRosterEmail('accessApproved', lang, { name: 'A', canRegister: true });
        const closed = buildRosterEmail('accessApproved', lang, { name: 'A', canRegister: false, opensAt });
        const closedNoDate = buildRosterEmail('accessApproved', lang, { name: 'A', canRegister: false });
        assert.ok(open.html.includes('/register') && closed.html.includes('/register'), `${lang}: to the registration page`);
        assert.notEqual(open.html, closed.html, `${lang}: closed says something else than "register now"`);
        assert.ok(/08:00/.test(closed.html) && !/08:00/.test(closedNoDate.html), `${lang}: the opening time in Budapest time, when known`);

        const rejected = buildRosterEmail('accessRejected', lang, { name: 'A', reason: 'Not a <PTE> student\nsecond line' });
        assert.ok(rejected.html.includes('Not a &lt;PTE&gt; student<br>second line'), `${lang}: the reason, escaped, line breaks kept`);
        assert.ok(rejected.html.includes('/request-access'), `${lang}: a new request`);
        for (const email of [changed, open, closed, rejected]) texts.add(email.subject);
    }
    assert.equal(texts.size, 4 * LANGUAGES.length - LANGUAGES.length, 'each email has its own subject in each language (approved open and closed share one)');
    assert.equal(buildRosterEmail('emailChanged', 'fr', { name: 'A', email: 'a@b.example' }).subject, buildRosterEmail('emailChanged', 'hu', { name: 'A', email: 'a@b.example' }).subject, 'unknown language: Hungarian');
});

test('the verification and reset emails say how long their link works (from .env), in every language', () => {
    const words = { hu: ['24 óráig', '30 percig'], en: ['24 hours', '30 minutes'], de: ['24 Stunden', '30 Minuten'] };
    for (const lang of LANGUAGES) {
        const verify = buildAccountEmail('verifyAccount', lang, { url: 'http://localhost:3000/verify/abc', hours: 24 });
        const reset = buildAccountEmail('resetPassword', lang, { url: 'http://localhost:3000/reset-password/abc', minutes: 30 });
        assert.ok(verify.html.includes(words[lang][0]), `${lang}: verification hours`);
        assert.ok(reset.html.includes(words[lang][1]), `${lang}: reset minutes`);
        assert.ok(!/\b1 (hour|óráig|Stunde)\b/.test(reset.html), `${lang}: no fixed 1 hour left`);
        assert.ok(verify.html.includes('/verify/abc') && reset.html.includes('/reset-password/abc'), `${lang}: the link`);
    }
    // Other numbers from .env come through as they are
    assert.ok(buildAccountEmail('resetPassword', 'en', { url: 'x', minutes: 45 }).html.includes('45 minutes'));
});

// The institution (config/institution.js) in every email: no fixed "PTE" left, the Hungarian
// article matches the name, nothing unfilled, and the name is escaped in the body
const emailsFor = (lang) => {
    const e = require('../utils/emailTemplates');
    const item = { student: 'S', course: 'C1', programme: 'CS' };
    const data = {
        name: 'Anna', status: 'approved', finalGrade: 4, note: 'n', url: 'http://localhost:3000/x', programme: 'CS',
        programmes: [{ name: 'CS', pending: 1, needsInfo: 0 }], deadline: new Date('2027-01-15T10:00:00Z'), course: 'C1',
        student: 'S', email: 'a@x.example', reason: 'r', semester: 'S1', extras: 'E', hours: 24, minutes: 30,
        newApplications: [item], replies: [item], changed: [{ ...item, status: 'approved' }], decisions: [item], waiting: 1, pending: 1, needsInfo: 1, awaiting: 1,
    };
    const tables = e.translatedTables;
    // Only the email types: the reviewer, admin and committee tables also hold shared parts (greeting, button…)
    const types = (table, skip = []) => Object.keys(table).filter((type) => table[type] && table[type].subject && !skip.includes(type));
    return [
        ...Object.keys(tables.templates[lang]).map((type) => [`email ${type}`, e.buildEmail(type, lang, data)]),
        ...Object.keys(tables.accountTemplates[lang]).map((type) => [`account ${type}`, e.buildAccountEmail(type, lang, data)]),
        ...Object.keys(e.rosterTemplates[lang]).map((type) => [`roster ${type}`, e.buildRosterEmail(type, lang, data)]),
        ...types(tables.reviewerTemplates[lang], ['dailySummary']).map((type) => [`reviewer ${type}`, e.buildReviewerEmail(type, lang, data)]),
        ...types(tables.adminTemplates[lang]).map((type) => [`admin ${type}`, e.buildAdminEmail(type, lang, data)]),
        ...types(tables.committeeTemplates[lang], ['dailySummary']).map((type) => [`committee ${type}`, e.buildCommitteeEmail(type, lang, data)]),
        ['reviewer summary', e.buildReviewerSummaryEmail(lang, data)],
        ['committee summary', e.buildCommitteeSummaryEmail(lang, data)],
    ];
};
const withInstitution = (name, article, fn) => {
    const saved = [process.env.INSTITUTION_SHORT_NAME, process.env.INSTITUTION_ARTICLE_HU];
    process.env.INSTITUTION_SHORT_NAME = name;
    process.env.INSTITUTION_ARTICLE_HU = article;
    try { fn(); } finally {
        [process.env.INSTITUTION_SHORT_NAME, process.env.INSTITUTION_ARTICLE_HU] = saved;
        if (saved[0] === undefined) delete process.env.INSTITUTION_SHORT_NAME;
        if (saved[1] === undefined) delete process.env.INSTITUTION_ARTICLE_HU;
    }
};

test('every email names the institution from the setting, never a fixed "PTE", with nothing left unfilled', () => {
    withInstitution('TESTU', 'a', () => {
        let named = 0;
        for (const lang of LANGUAGES) {
            for (const [what, { subject, html }] of emailsFor(lang)) {
                for (const text of [subject, html]) {
                    assert.ok(!/\bPTE\b/.test(text), `${lang} ${what}: "PTE" left`);
                    assert.ok(!/\{\{\s*institution/.test(text), `${lang} ${what}: a token left unfilled`);
                }
                if (`${subject}${html}`.includes('TESTU')) named += 1;
            }
            // The app's name is in the subject of the account emails in every language
            const { subject } = require('../utils/emailTemplates').buildAccountEmail('resetPassword', lang, { url: 'x', minutes: 30 });
            assert.ok(subject.includes('TESTU'), `${lang}: reset subject`);
        }
        assert.ok(named >= 40, `the name appears in ${named} emails`);
    });
});

test('the Hungarian article follows INSTITUTION_ARTICLE_HU: "a" with one name, "az" with another', () => {
    const { buildAccountEmail, buildEmail } = require('../utils/emailTemplates');
    withInstitution('PTE', 'a', () => {
        assert.ok(buildAccountEmail('reviewerInvite', 'hu', { url: 'x', programme: 'CS' }).html.includes('Meghívó a PTE Kreditátviteli rendszerébe'));
        assert.ok(buildEmail('withdrawn', 'hu', { name: 'Anna', course: 'C1' }).html.includes('Ugyanarra a PTE-kurzusra'));
    });
    withInstitution('ELTE', 'az', () => {
        assert.ok(buildAccountEmail('reviewerInvite', 'hu', { url: 'x', programme: 'CS' }).html.includes('Meghívó az ELTE Kreditátviteli rendszerébe'));
        assert.ok(buildEmail('withdrawn', 'hu', { name: 'Anna', course: 'C1' }).html.includes('Ugyanarra az ELTE-kurzusra'));
        // German and English have no article to change
        assert.ok(buildAccountEmail('reviewerInvite', 'de', { url: 'x', programme: 'CS' }).html.includes('Einladung zum ELTE-Kreditübertragungssystem'));
    });
});

test('the name is HTML-escaped in the body and plain in the subject', () => {
    const { buildAccountEmail } = require('../utils/emailTemplates');
    withInstitution('A&B', 'az', () => {
        const { subject, html } = buildAccountEmail('resetPassword', 'en', { url: 'x', minutes: 30 });
        assert.ok(subject.includes('A&B Credit Transfer'));
        assert.ok(html.includes('A&amp;B Credit Transfer') && !html.includes('A&B '));
    });
});
