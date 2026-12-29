// The institution this installation belongs to (e.g. "PTE"), shown in the app's texts, the emails,
// the PDFs and the email sender name. One place to change it: backend/.env. The frontend reads it
// from GET /api/settings/institution, so it can never differ from the backend.
//
//   INSTITUTION_SHORT_NAME   the short name, e.g. PTE (1 to 30 characters)
//   INSTITUTION_ARTICLE_HU   the Hungarian definite article before it, "a" or "az": it depends on
//                            how the name is said ("a PTE", "az ELTE", "az SZTE"), so it is set,
//                            never guessed
//
// Both are required: the server stops at start-up without them (checkInstitution in server.js).
// They are read when a text is built, not when this file is loaded, so tools that only load the
// email tables (frontend check:translations) work without them.
//
// The institution's logo files, provided by each installation (never part of the code; the usual
// place is backend/branding/, which git ignores). Both are optional: empty means no logo.
//
//   INSTITUTION_LOGO_FILE    the full logo for the app's dark blue top bar: its negative (white) version
//   INSTITUTION_ICON_FILE    the symbol only, for the browser tab
//
// A relative path counts from backend/, so it does not depend on where the server is started.
// A file given must exist and be a real SVG or PNG (its content is checked, not only its name),
// at most MAX_IMAGE_BYTES; otherwise the server refuses to start (checkInstitutionImages in server.js).

const fs = require('fs');
const path = require('path');

const MAX_NAME_LENGTH = 30;
// Safe in HTML, PDFs and an email header: no markup, quotes, backslash or line breaks
const UNSAFE = /[<>"`\\\u0000-\u001f\u007f]/;
const ARTICLES = ['a', 'az'];

const fail = (message) => { throw new Error(`${message} (backend/.env; see .env.example)`); };

const institutionName = () => {
    const name = (process.env.INSTITUTION_SHORT_NAME || '').trim();
    if (!name) fail('INSTITUTION_SHORT_NAME is missing, e.g. INSTITUTION_SHORT_NAME=PTE');
    if ([...name].length > MAX_NAME_LENGTH) fail(`INSTITUTION_SHORT_NAME is longer than ${MAX_NAME_LENGTH} characters`);
    if (UNSAFE.test(name)) fail('INSTITUTION_SHORT_NAME may not contain < > " ` \\ or line breaks');
    return name;
};

const institutionArticleHu = () => {
    const article = (process.env.INSTITUTION_ARTICLE_HU || '').trim();
    if (!article) fail('INSTITUTION_ARTICLE_HU is missing: "a" or "az", the Hungarian article before the name (a PTE, az ELTE)');
    if (!ARTICLES.includes(article)) fail(`INSTITUTION_ARTICLE_HU must be "a" or "az", got "${article}"`);
    return article;
};

// Both values, checked; called by server.js at start-up
const checkInstitution = () => ({ shortName: institutionName(), articleHu: institutionArticleHu() });

// ---------- the logo files ----------
const BACKEND_DIR = path.join(__dirname, '..');
// Only a sanity bound against a wrong file (a logo is a few kilobytes), not a setting
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const IMAGE_SETTINGS = { logo: 'INSTITUTION_LOGO_FILE', icon: 'INSTITUTION_ICON_FILE' };
const IMAGE_TYPES = { '.svg': 'image/svg+xml', '.png': 'image/png' };
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// An SVG file: its first element is <svg>, after an optional byte-order mark, XML declaration,
// comments and doctype
const isSvg = (buffer) => {
    const text = buffer.toString('utf8').replace(/^\uFEFF/, '')
        .replace(/^\s*<\?xml[\s\S]*?\?>/, '')
        .replace(/^(\s*(<!--[\s\S]*?-->|<!DOCTYPE[^>]*>))*/i, '');
    return /^\s*<svg[\s>]/.test(text) && /<\/svg>\s*$/.test(text);
};
const contentMatches = (ext, buffer) => (ext === '.png' ? buffer.subarray(0, 8).equals(PNG_SIGNATURE) : isSvg(buffer));

/**
 * One of the logo files ('logo' or 'icon'), checked.
 * @returns {null | { file: string, type: string, size: number }} null when the setting is empty;
 *   `file` is the absolute path, `type` the content type
 */
const institutionImage = (kind) => {
    const name = IMAGE_SETTINGS[kind];
    if (!name) throw new Error(`Unknown institution image "${kind}"`);
    const raw = (process.env[name] || '').trim();
    if (!raw) return null;
    if (/[\u0000-\u001f\u007f]/.test(raw)) fail(`${name} may not contain line breaks or control characters`);
    const file = path.resolve(BACKEND_DIR, raw);
    const ext = path.extname(file).toLowerCase();
    if (!IMAGE_TYPES[ext]) fail(`${name} must be an .svg or .png file, got "${raw}"`);
    let stat;
    try {
        stat = fs.statSync(file);
    } catch (err) {
        if (err.code === 'ENOENT' || err.code === 'ENOTDIR') fail(`${name}: the file "${raw}" was not found (looked for ${file})`);
        fail(`${name}: the file "${raw}" can't be read (${err.code || err.message})`);
    }
    if (!stat.isFile()) fail(`${name}: "${raw}" is not a file`);
    if (stat.size === 0) fail(`${name}: the file "${raw}" is empty`);
    if (stat.size > MAX_IMAGE_BYTES) fail(`${name}: the file "${raw}" is larger than ${MAX_IMAGE_BYTES / (1024 * 1024)} MB`);
    let content;
    try {
        content = fs.readFileSync(file);
    } catch (err) {
        fail(`${name}: the file "${raw}" can't be read (${err.code || err.message})`);
    }
    if (!contentMatches(ext, content)) fail(`${name}: "${raw}" is not a real ${ext === '.png' ? 'PNG' : 'SVG'} file (its content does not match its name)`);
    return { file, type: IMAGE_TYPES[ext], size: stat.size };
};

// Both logo files, checked; called by server.js at start-up
const checkInstitutionImages = () => ({ logo: institutionImage('logo'), icon: institutionImage('icon') });

module.exports = {
    institutionName, institutionArticleHu, checkInstitution, institutionImage, checkInstitutionImages,
    MAX_NAME_LENGTH, MAX_IMAGE_BYTES,
};
