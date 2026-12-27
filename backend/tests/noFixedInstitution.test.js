/**
 * No fixed institution name in the running code (the institution brief):   npm test
 *
 * Everything people see (emails, the PDF book, error messages, the sender) names the institution
 * from INSTITUTION_SHORT_NAME (config/institution.js). This test reads every file the server runs
 * (routes, utils, middleware, jobs, server.js), drops the comments and fails on a "PTE" left in
 * the code or its texts. Comments, also SQL comments (--) in queries, may still say PTE.
 * Not checked: config/ (its error messages give PTE as an example value), scripts/ (dev tools,
 * demo data), migrations/ and tests/.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const FOLDERS = ['routes', 'utils', 'middleware', 'jobs'];
const FILES = ['server.js'];

const jsFiles = (folder) => fs.readdirSync(path.join(ROOT, folder), { recursive: true })
    .map((name) => String(name).split('\\').join('/'))
    .filter((name) => name.endsWith('.js'))
    .map((name) => `${folder}/${name}`);

// The code without its comments. Strings, template literals and regular expressions are kept as
// they are, so "//" in a URL or a quote inside a regex doesn't start a comment.
const REGEX_CAN_FOLLOW = /[(,=:[!&|?{};+\-*%<>~^]$|^$|\b(return|typeof|case|do|else|in|of|new|delete|void|throw)$/;
const stripComments = (code) => {
    let out = '';
    let i = 0;
    const templateDepth = []; // brace depth where each open ${ … } of a template literal started
    let braces = 0;
    const copyQuoted = (quote) => { // from the opening quote to the closing one (or ${ in a template)
        out += code[i++];
        while (i < code.length) {
            const c = code[i];
            if (c === '\\') { out += code.slice(i, i + 2); i += 2; continue; }
            if (quote === '`' && c === '$' && code[i + 1] === '{') { out += '${'; i += 2; templateDepth.push(braces); braces += 1; return; }
            out += c; i += 1;
            if (c === quote) return;
        }
    };
    while (i < code.length) {
        const c = code[i];
        const next = code[i + 1];
        if (c === '/' && next === '/') { while (i < code.length && code[i] !== '\n') i += 1; continue; }
        if (c === '/' && next === '*') { const end = code.indexOf('*/', i + 2); i = end === -1 ? code.length : end + 2; out += ' '; continue; }
        if (c === "'" || c === '"' || c === '`') { copyQuoted(c); continue; }
        if (c === '/' && REGEX_CAN_FOLLOW.test(out.trimEnd())) { // a regular expression literal
            let inClass = false;
            out += code[i++];
            while (i < code.length && code[i] !== '\n') {
                const r = code[i];
                if (r === '\\') { out += code.slice(i, i + 2); i += 2; continue; }
                out += r; i += 1;
                if (r === '[') inClass = true;
                else if (r === ']') inClass = false;
                else if (r === '/' && !inClass) break;
            }
            continue;
        }
        if (c === '{') braces += 1;
        if (c === '}') {
            braces -= 1;
            if (templateDepth.length && templateDepth[templateDepth.length - 1] === braces) { // back inside the template
                templateDepth.pop();
                copyQuoted('`'); // copies this "}" and the rest of the template
                continue;
            }
        }
        out += c; i += 1;
    }
    return out;
};

test('the comment stripper keeps strings, templates and regexes, and drops the comments', () => {
    const code = [
        "const a = 'http://x.example/PTE'; // PTE in a comment",
        '/* PTE */ const b = `${a} and ${`inner ${1}`} PTE`;',
        "const c = s.replace(/\"/g, '&quot;'); // PTE",
        'const d = x / 2; // PTE',
    ].join('\n');
    const stripped = stripComments(code);
    assert.equal((stripped.match(/\bPTE\b/g) || []).length, 2, stripped); // in the URL and the template
    assert.ok(stripped.includes("'&quot;'") && stripped.includes('x / 2'));
    assert.ok(!stripComments('// only PTE here\nconst x = 1;').includes('PTE'));
});

test('no fixed "PTE" in the code the server runs (only in comments)', () => {
    const files = [...FOLDERS.flatMap(jsFiles), ...FILES];
    assert.ok(files.length > 20, `found ${files.length} files`);
    for (const file of ['utils/emailTemplates.js', 'utils/buildTermBookPdf.js', 'utils/sendEmail.js', 'utils/applicationForm.js', 'routes/applications.js']) {
        assert.ok(files.includes(file), `${file} is scanned`);
    }
    const found = [];
    for (const file of files) {
        stripComments(fs.readFileSync(path.join(ROOT, file), 'utf8')).split('\n').forEach((line, n) => {
            // An SQL comment line inside a query (-- …) is a comment too
            if (/\bPTE\b/.test(line) && !/^\s*--/.test(line)) found.push(`${file}: ${line.trim().slice(0, 120)}`);
        });
    }
    assert.deepEqual(found, [], `"PTE" left in the code:\n${found.join('\n')}`);
});
