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

module.exports = { institutionName, institutionArticleHu, checkInstitution, MAX_NAME_LENGTH };
