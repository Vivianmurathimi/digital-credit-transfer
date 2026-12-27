// The institution settings (config/institution.js): INSTITUTION_SHORT_NAME and INSTITUTION_ARTICLE_HU,
// both required and checked; the server refuses to start without them. No database needed.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { spawnSync } = require('child_process');
const { institutionName, institutionArticleHu, checkInstitution, MAX_NAME_LENGTH } = require('../config/institution');

// Runs fn with these environment values, then puts the old ones back
const withEnv = (values, fn) => {
    const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
    for (const [key, value] of Object.entries(values)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    try { return fn(); } finally {
        for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
    }
};

test('a valid name and article are returned trimmed', () => {
    withEnv({ INSTITUTION_SHORT_NAME: '  PTE ', INSTITUTION_ARTICLE_HU: ' a ' }, () => {
        assert.deepStrictEqual(checkInstitution(), { shortName: 'PTE', articleHu: 'a' });
    });
    withEnv({ INSTITUTION_SHORT_NAME: 'ELTE', INSTITUTION_ARTICLE_HU: 'az' }, () => {
        assert.deepStrictEqual(checkInstitution(), { shortName: 'ELTE', articleHu: 'az' });
    });
    // Accented letters, digits, spaces, "&", "." and "-" are fine
    withEnv({ INSTITUTION_SHORT_NAME: 'Óbuda Uni-2 & Co.' }, () => assert.strictEqual(institutionName(), 'Óbuda Uni-2 & Co.'));
});

test('a missing or empty name stops with a clear message', () => {
    withEnv({ INSTITUTION_SHORT_NAME: undefined }, () => assert.throws(institutionName, /INSTITUTION_SHORT_NAME is missing.*backend\/\.env/));
    withEnv({ INSTITUTION_SHORT_NAME: '   ' }, () => assert.throws(institutionName, /INSTITUTION_SHORT_NAME is missing/));
});

test(`a name longer than ${MAX_NAME_LENGTH} characters, or with markup, quotes or line breaks, is refused`, () => {
    withEnv({ INSTITUTION_SHORT_NAME: 'x'.repeat(MAX_NAME_LENGTH) }, () => assert.strictEqual(institutionName().length, MAX_NAME_LENGTH));
    withEnv({ INSTITUTION_SHORT_NAME: 'x'.repeat(MAX_NAME_LENGTH + 1) }, () => assert.throws(institutionName, /longer than/));
    for (const bad of ['<b>PTE</b>', 'PTE "Uni"', 'PTE`', 'PTE\\', 'PTE\nBcc: x@y']) {
        withEnv({ INSTITUTION_SHORT_NAME: bad }, () => assert.throws(institutionName, /may not contain/, JSON.stringify(bad)));
    }
});

test('the Hungarian article must be "a" or "az"', () => {
    withEnv({ INSTITUTION_ARTICLE_HU: undefined }, () => assert.throws(institutionArticleHu, /INSTITUTION_ARTICLE_HU is missing/));
    for (const bad of ['A', 'Az', 'the', 'aa', 'egy']) {
        withEnv({ INSTITUTION_ARTICLE_HU: bad }, () => assert.throws(institutionArticleHu, /must be "a" or "az"/, bad));
    }
});

test('the server refuses to start without the settings, naming the missing one', () => {
    // An empty folder: no backend/.env is read there, so only these values are set
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'institution-'));
    const server = path.join(__dirname, '..', 'server.js');
    const start = (extra) => spawnSync(process.execPath, [server], {
        cwd, encoding: 'utf8', timeout: 20000,
        env: { PATH: process.env.PATH, JWT_SECRET: 'test-secret-for-the-start-up-check', JOBS_DISABLED: '1', ...extra },
    });
    try {
        const noName = start({ INSTITUTION_ARTICLE_HU: 'a' });
        assert.strictEqual(noName.status, 1);
        assert.match(noName.stderr, /INSTITUTION_SHORT_NAME is missing/);
        const noArticle = start({ INSTITUTION_SHORT_NAME: 'PTE' });
        assert.strictEqual(noArticle.status, 1);
        assert.match(noArticle.stderr, /INSTITUTION_ARTICLE_HU is missing/);
    } finally {
        fs.rmSync(cwd, { recursive: true, force: true });
    }
});
