const { gradeLabel, reasons } = require('./emailTemplates');
const path = require('path');
const PDFDocument = require('pdfkit');
const fetchEvidence = require('./fetchEvidence');
const { BRAND_COLORS } = require('./brandColors');
const { institutionName } = require('../config/institution');

// --- Layout -------------------------------------------------------------
const MM = 72 / 25.4;               // PDF points per millimetre
const MARGIN = 20 * MM;             // A4 with 20 mm margins
const HEADER_Y = 10 * MM;           // header and footer sit inside the margins
const FOOTER_OFFSET = 12 * MM;
const INDEX_ROWS_PER_PAGE = 32;
const INDEX_ROW_HEIGHT = 18;
const TIMEZONE = 'Europe/Budapest';

const FONT_DIR = path.join(__dirname, '..', 'assets', 'fonts');
// Colours from brandColors.js (kept in step with the app's theme.css); status text as on the status chips
const COLORS = {
    brand: BRAND_COLORS.brand, text: BRAND_COLORS.text, muted: BRAND_COLORS.textMuted, line: BRAND_COLORS.line,
    status: BRAND_COLORS.status,
};
const STATUS_LABELS = { pending: 'Pending', needs_info: 'Needs Info', awaiting_committee: 'Awaiting committee', approved: 'Approved', rejected: 'Rejected', withdrawn: 'Withdrawn' };
const NOTE_LABELS = [
    ['student', "Student's note"],
    ['system', 'System note (credit check)'],
    ['reviewer', "Reviewer's note"],
    ['resubmit', "Student's reply (missing info)"],
];
const NOT_EMBEDDED = {
    not_image: 'not an image, listed only',
    missing: 'file not found in storage',
    error: 'could not be loaded',
};

// --- Small helpers ------------------------------------------------------
// "2026-10-05 18:58" in Hungarian time; '—' when there is no date
const formatDateTime = (date) => (date
    ? new Date(date).toLocaleString('sv-SE', { timeZone: TIMEZONE, dateStyle: 'short', timeStyle: 'short' })
    : '—');
const statusLabel = (status) => STATUS_LABELS[status] || status || '—';
const statusColor = (status) => COLORS.status[status] || COLORS.text;
// An application the system closed at the semester end is listed as not reviewed (still counted as rejected)
const appStatusLabel = (app) => (app.notReviewedBySemesterEnd ? 'Not reviewed before semester close' : statusLabel(app.status));
const contentWidth = (doc) => doc.page.width - 2 * MARGIN;

// The compact decision line in the footer of every page of an application (admin round Group 7):
// status (or "Not reviewed before semester close"), final grade, who decided (reviewer name, Admin
// or System) and when. The same values as the Decision block of the application page.
// Round 2 Group 2: what the committee did, in a few words (shared by the line and the Decision block)
const COMMITTEE_STATES = { awaiting: 'Awaiting the committee', kept: 'Kept by the committee', changed: 'Changed by the committee' };
// Fixes Part A: a grade change says the new grade ("Grade changed to 3 (satisfactory)")
const committeeState = (committee) => (committee.outcome === 'grade_changed' && committee.grade
    ? `Grade changed to ${gradeLabel(committee.grade, 'en')}`
    : COMMITTEE_STATES[committee.state]);
const committeeText = (committee) => {
    if (!committee) return null;
    const parts = [committeeState(committee)];
    if (committee.at) parts.push(formatDateTime(committee.at));
    if (committee.by) parts.push(`by ${committee.by}`);
    return parts.join(', ');
};
// studentCopy (fixes 4a): the student's own PDF, without the reviewer's step and the committee line
const decisionLine = (app, studentCopy = false) => {
    const d = app.decision;
    return [
        `Application #${app.id}`,
        appStatusLabel(app),
        ...(d && d.committee && d.committee.state && !studentCopy ? [`Committee: ${committeeState(d.committee)}`] : []),
        `Final grade: ${d && d.finalGrade ? gradeLabel(d.finalGrade, 'en') : '—'}`,
        `Decided by: ${d && d.decidedBy ? d.decidedBy : '—'}`,
        `Decided on: ${d ? formatDateTime(d.decidedAt) : '—'}`,
    ].join('  ·  ');
};
const currentPageIndex = (doc) => {
    const range = doc.bufferedPageRange();
    return range.start + range.count - 1;
};

// Writes outside the normal margins (header/footer) without pdfkit starting a new page
const writeInMargin = (doc, text, y, options) => {
    const { top, bottom } = doc.page.margins;
    doc.page.margins.top = 0;
    doc.page.margins.bottom = 0;
    doc.text(text, MARGIN, y, { width: contentWidth(doc), lineBreak: false, ...options });
    doc.page.margins.top = top;
    doc.page.margins.bottom = bottom;
};

const heading = (doc, text) => {
    doc.moveDown(0.8);
    doc.font('Bold').fontSize(12).fillColor(COLORS.brand).text(text, MARGIN);
    doc.moveDown(0.3);
};

// Two-column "label: value" rows
const detailRows = (doc, rows) => {
    const labelWidth = 130;
    rows.forEach(([label, value, color]) => {
        const y = doc.y;
        doc.font('Bold').fontSize(10).fillColor(COLORS.muted).text(label, MARGIN, y, { width: labelWidth });
        doc.font('Body').fontSize(10).fillColor(color || COLORS.text)
            .text(value || '—', MARGIN + labelWidth, y, { width: contentWidth(doc) - labelWidth });
        doc.moveDown(0.25);
    });
};

// --- Pages --------------------------------------------------------------
const drawCover = (doc, data) => {
    doc.y = MARGIN + 60;
    doc.font('Bold').fontSize(26).fillColor(COLORS.brand).text('Credit Transfer Archive', MARGIN, doc.y, { align: 'center' });
    doc.moveDown(0.3);
    doc.font('Body').fontSize(13).fillColor(COLORS.muted).text(`${institutionName()} Credit Transfer System`, { align: 'center' });
    doc.moveDown(2.5);

    doc.font('Bold').fontSize(14).fillColor(COLORS.text).text(`Semester: ${data.label ? `${data.label} (${data.from} – ${data.to})` : `${data.from} – ${data.to}`}`, { align: 'center' });
    doc.moveDown(0.4);
    // A reviewer's book (round 2 Group 1): their programmes only; interim while the semester is in progress
    if (data.programmes) {
        doc.font('Body').fontSize(12).fillColor(COLORS.text).text(`Programmes: ${data.programmes.join(', ')}`, { align: 'center' });
        doc.moveDown(0.4);
    }
    if (data.interim) {
        doc.font('Bold').fontSize(16).fillColor(COLORS.status.rejected).text('INTERIM – NOT FINAL', { align: 'center' });
        doc.font('Body').fontSize(10).fillColor(COLORS.muted).text('Generated while the semester is in progress: applications and decisions may still change.', { align: 'center' });
        doc.moveDown(0.4);
    }
    doc.font('Body').fontSize(11).fillColor(COLORS.muted).text(`Generated: ${formatDateTime(data.generatedAt)}`, { align: 'center' });
    doc.moveDown(3);

    // Totals by status
    const tableWidth = 260;
    const x = (doc.page.width - tableWidth) / 2;
    doc.font('Bold').fontSize(12).fillColor(COLORS.brand).text('Applications by status', x, doc.y, { width: tableWidth });
    doc.moveDown(0.5);
    const rows = [...Object.entries(data.totals).map(([status, count]) => [statusLabel(status), count, statusColor(status)]),
        ['Total', data.total, COLORS.text]];
    rows.forEach(([label, count, color], i) => {
        const y = doc.y;
        const isTotal = i === rows.length - 1;
        if (isTotal) doc.moveTo(x, y - 3).lineTo(x + tableWidth, y - 3).strokeColor(COLORS.line).stroke();
        doc.font(isTotal ? 'Bold' : 'Body').fontSize(11).fillColor(color).text(label, x, y, { width: tableWidth - 60 });
        doc.font('Bold').fillColor(COLORS.text).text(String(count), x + tableWidth - 60, y, { width: 60, align: 'right' });
        doc.moveDown(0.4);
    });
};

// Index pages are reserved first and filled in at the end, once page numbers are known
const indexPageCount = (data) => Math.max(1, Math.ceil(data.applications.length / INDEX_ROWS_PER_PAGE));

const drawIndex = (doc, data, firstIndexPage, startPages) => {
    const cols = [
        { title: '#', width: 35 },
        { title: 'Student', width: 165 },
        { title: 'Submitted', width: 110 },
        { title: 'Status', width: 85 },
        { title: 'Page', width: 0, align: 'right' }, // takes the rest
    ];
    cols[cols.length - 1].width = contentWidth(doc) - cols.slice(0, -1).reduce((sum, c) => sum + c.width, 0);

    const drawRow = (values, y, { bold = false, colors = [] } = {}) => {
        let x = MARGIN;
        cols.forEach((col, i) => {
            doc.font(bold ? 'Bold' : 'Body').fontSize(10).fillColor(colors[i] || COLORS.text)
                .text(String(values[i]), x, y, { width: col.width - 6, align: col.align || 'left', lineBreak: false, ellipsis: true });
            x += col.width;
        });
    };

    for (let p = 0; p < indexPageCount(data); p += 1) {
        doc.switchToPage(firstIndexPage + p);
        let y = MARGIN;
        if (p === 0) {
            doc.font('Bold').fontSize(18).fillColor(COLORS.brand).text('Index', MARGIN, y);
            y = doc.y + 10;
        }
        drawRow(cols.map((c) => c.title), y, { bold: true, colors: cols.map(() => COLORS.muted) });
        y += INDEX_ROW_HEIGHT;
        doc.moveTo(MARGIN, y - 4).lineTo(MARGIN + contentWidth(doc), y - 4).strokeColor(COLORS.line).stroke();

        const pageApps = data.applications.slice(p * INDEX_ROWS_PER_PAGE, (p + 1) * INDEX_ROWS_PER_PAGE);
        if (data.applications.length === 0) {
            doc.font('Body').fontSize(11).fillColor(COLORS.muted).text('No applications were submitted in this period.', MARGIN, y + 6);
        }
        pageApps.forEach((app) => {
            drawRow([app.id, app.student.name, formatDateTime(app.submittedAt), appStatusLabel(app), startPages[app.id] + 1], y,
                { colors: [null, null, null, statusColor(app.status)] });
            y += INDEX_ROW_HEIGHT;
        });
    }
};

const drawApplication = (doc, app, evidenceResults, studentCopy = false) => {
    // Title + status
    doc.font('Bold').fontSize(18).fillColor(COLORS.brand).text(`Application #${app.id}`, MARGIN, MARGIN);
    doc.font('Bold').fontSize(12).fillColor(statusColor(app.status)).text(appStatusLabel(app).toUpperCase());

    heading(doc, 'Student');
    detailRows(doc, [
        ['Name', app.student.name],
        ['Email', app.student.email],
        ['Submitted', formatDateTime(app.submittedAt)],
    ]);

    // The decision (reviewer Group 6): grade, who decided (name, Admin or System) and when, from the
    // decision columns. "Last change by" is the latest status change of any kind (e.g. an information request).
    heading(doc, 'Decision');
    const decision = app.decision;
    detailRows(doc, [
        ['Status', appStatusLabel(app), statusColor(app.status)],
        ['Final grade', decision && decision.finalGrade ? gradeLabel(decision.finalGrade, 'en') : '—'],
        ['Decided by', decision && decision.decidedBy ? decision.decidedBy : '—'],
        ['Decided on', decision ? formatDateTime(decision.decidedAt) : '—'],
        ...(studentCopy ? [] : [['Last change by', app.reviewer ? `${app.reviewer.name} (${app.reviewer.email}), ${formatDateTime(app.reviewedAt)}` : '—']]),
        // The committee (round 2 Group 2): the reviewer's own decision, then the committee's step
        ...(decision && decision.reviewerDecision ? [[
            'Reviewer decision',
            `${statusLabel(decision.reviewerDecision)}${decision.reviewerGrade ? `, ${gradeLabel(decision.reviewerGrade, 'en')}` : ''}`,
        ]] : []),
        ...(decision && decision.committee && decision.committee.state ? [['Committee', committeeText(decision.committee)]] : []),
    ]);
    // An automatic rejection stores only its reason code: written here in English, like the whole book
    const reasonText = decision && ((decision.reasonCode && reasons.en[decision.reasonCode]) || decision.rationale);
    if (reasonText) {
        doc.font('Bold').fontSize(9).fillColor(COLORS.muted).text('Reason / note', MARGIN);
        doc.font('Body').fontSize(10).fillColor(COLORS.text).text(reasonText, MARGIN, doc.y, { width: doc.page.width - 2 * MARGIN });
        doc.moveDown(0.3);
    }
    if (decision && decision.committee && decision.committee.note) {
        doc.font('Bold').fontSize(9).fillColor(COLORS.muted).text('Committee note', MARGIN);
        doc.font('Body').fontSize(10).fillColor(COLORS.text).text(decision.committee.note, MARGIN, doc.y, { width: doc.page.width - 2 * MARGIN });
        doc.moveDown(0.3);
    }

    heading(doc, 'Fulfilled courses');
    if (app.courses.length === 0) {
        doc.font('Body').fontSize(10).fillColor(COLORS.muted).text('—', MARGIN);
    }
    app.courses.forEach((course, i) => {
        doc.font('Bold').fontSize(10).fillColor(COLORS.text).text(`${i + 1}. ${course.course_name || '—'}`, MARGIN);
        doc.font('Body').fontSize(9).fillColor(COLORS.muted)
            .text(`Code: ${course.course_code || '—'}   |   Credits: ${course.credits || '—'}   |   Grade: ${course.grade || '—'}`, MARGIN + 12);
        doc.moveDown(0.3);
    });

    heading(doc, `Target ${institutionName()} courses`);
    doc.font('Body').fontSize(10).fillColor(COLORS.text);
    if (app.pteCourses.length === 0) doc.text('—', MARGIN);
    app.pteCourses.forEach((name) => doc.text(`• ${name}`, MARGIN));

    heading(doc, 'Notes');
    NOTE_LABELS.forEach(([key, label]) => {
        const note = app.notes[key];
        doc.font('Bold').fontSize(10).fillColor(COLORS.muted).text(label, MARGIN);
        doc.font('Body').fontSize(10).fillColor(note ? COLORS.text : COLORS.muted).text(note || '—', MARGIN + 12);
        doc.moveDown(0.4);
    });

    heading(doc, 'Evidence');
    doc.font('Body').fontSize(10).fillColor(COLORS.text);
    if (app.evidence.length === 0) doc.fillColor(COLORS.muted).text('No evidence files.', MARGIN);
    app.evidence.forEach((item, i) => {
        const result = evidenceResults[i];
        const where = result.embeddable ? 'on the following pages' : NOT_EMBEDDED[result.reason];
        doc.fillColor(COLORS.text).text(`${i + 1}. ${item.label} — ${item.file} (${where})`, MARGIN);
    });
};

const drawEvidencePage = (doc, app, item, result) => {
    doc.addPage();
    doc.font('Bold').fontSize(12).fillColor(COLORS.brand)
        .text(`Application #${app.id} — Evidence: ${item.label}`, MARGIN, MARGIN, { width: contentWidth(doc) });
    doc.font('Body').fontSize(9).fillColor(COLORS.muted).text(item.file, { width: contentWidth(doc) });
    doc.moveDown(0.5);

    const top = doc.y;
    const maxHeight = doc.page.height - MARGIN - top;
    try {
        doc.image(result.buffer, MARGIN, top, { fit: [contentWidth(doc), maxHeight], align: 'center', valign: 'top' });
    } catch (err) {
        doc.font('Body').fontSize(10).fillColor(COLORS.status.rejected).text(`This image could not be drawn (${err.message}).`, MARGIN, top);
    }
};

// Header (semester) and footer (Page X of Y) on every page, drawn last so the total is known.
// pageApps: page index -> the application on it; those pages also get its decision line.
const drawHeadersAndFooters = (doc, data, pageApps = {}) => {
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i += 1) {
        doc.switchToPage(i);
        doc.font('Body').fontSize(8).fillColor(COLORS.muted);
        const where = data.label || (data.from ? `${data.from} – ${data.to}` : 'no semester');
        writeInMargin(doc, `${data.interim ? 'INTERIM – not final · ' : ''}${institutionName()} Credit Transfer Archive · Semester ${where}`, HEADER_Y, { align: 'right' });
        const app = pageApps[i];
        if (app) {
            doc.font('Bold').fontSize(7.5).fillColor(statusColor(app.status));
            writeInMargin(doc, decisionLine(app, !!data.studentCopy), doc.page.height - FOOTER_OFFSET - 4 * MM, { align: 'center' });
            doc.font('Body').fontSize(8).fillColor(COLORS.muted);
        }
        writeInMargin(doc, `Page ${i + 1} of ${range.count}`, doc.page.height - FOOTER_OFFSET, { align: 'center' });
    }
};

/**
 * Draws the term book: cover, index, then each application followed by its evidence images.
 * Evidence is loaded one file at a time. data.single (round 2 Group 1, one application's PDF):
 * no cover and no index, the same application pages; data.interim marks a semester still in
 * progress on the cover and in every header.
 *
 * @param {object} data  result of getTermData(from, to), getSemesterTermData or getApplicationTermData
 * @returns {Promise<{ buffer: Buffer, pages: number, embeddedImages: number }>}
 */
const buildTermBookPdf = (data) => new Promise((resolve, reject) => {
    const doc = new PDFDocument({
        size: 'A4',
        margin: MARGIN,
        bufferPages: true, // needed to go back and fill in the index, headers and footers
        info: {
            Title: data.single && data.applications[0] ? `Credit transfer application #${data.applications[0].id}` : `Credit Transfer Archive ${data.label || `${data.from} – ${data.to}`}`,
            Author: `${institutionName()} Credit Transfer System`,
            CreationDate: data.generatedAt,
        },
    });

    const chunks = [];
    let pages = 0;
    let embeddedImages = 0;
    let decisionLinePages = 0; // pages that got an application's decision line (the tests check: all of them)
    let firstApplicationPage = null;
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve({ buffer: Buffer.concat(chunks), pages, embeddedImages, decisionLinePages, firstApplicationPage }));
    doc.on('error', reject);

    doc.registerFont('Body', path.join(FONT_DIR, 'NotoSans-Regular.ttf'));
    doc.registerFont('Bold', path.join(FONT_DIR, 'NotoSans-Bold.ttf'));

    const run = async () => {
        let firstIndexPage = null;
        if (!data.single) {
            drawCover(doc, data);
            // Reserve the index pages; they are filled in once page numbers are known
            firstIndexPage = currentPageIndex(doc) + 1;
            for (let i = 0; i < indexPageCount(data); i += 1) doc.addPage();
        }

        const startPages = {};
        const pageApps = {};
        let firstPageFree = !!data.single; // one application: it starts on the document's first page
        for (const app of data.applications) {
            if (firstPageFree) firstPageFree = false;
            else doc.addPage();
            startPages[app.id] = currentPageIndex(doc);

            const evidenceResults = [];
            for (const item of app.evidence) evidenceResults.push(await fetchEvidence(item.file));

            drawApplication(doc, app, evidenceResults, !!data.studentCopy);
            app.evidence.forEach((item, i) => {
                if (!evidenceResults[i].embeddable) return;
                drawEvidencePage(doc, app, item, evidenceResults[i]);
                embeddedImages += 1;
                evidenceResults[i].buffer = null; // free the image as soon as it is drawn
            });
            // Every page of this application (it may run over several), evidence pages included
            for (let p = startPages[app.id]; p <= currentPageIndex(doc); p += 1) pageApps[p] = app;
        }

        if (!data.single) drawIndex(doc, data, firstIndexPage, startPages);
        drawHeadersAndFooters(doc, data, pageApps);
        pages = doc.bufferedPageRange().count;
        decisionLinePages = Object.keys(pageApps).length;
        firstApplicationPage = data.applications.length ? startPages[data.applications[0].id] : null;
        doc.end();
    };

    run().catch((err) => {
        reject(err);
        doc.end();
    });
});

module.exports = buildTermBookPdf;
