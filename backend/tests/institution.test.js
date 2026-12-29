// The institution settings (config/institution.js): INSTITUTION_SHORT_NAME and INSTITUTION_ARTICLE_HU,
// both required and checked; the server refuses to start without them. The optional logo files
// (INSTITUTION_LOGO_FILE, INSTITUTION_ICON_FILE): made-up test images in a temporary folder, removed
// at the end (nothing is written to backend/branding/). No database needed.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { spawnSync } = require('child_process');
const {
    institutionName, institutionArticleHu, checkInstitution, institutionImage, checkInstitutionImages, MAX_NAME_LENGTH, MAX_IMAGE_BYTES,
} = require('../config/institution');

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

// ---------- the logo files ----------
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24)]);
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>\n';
const images = fs.mkdtempSync(path.join(os.tmpdir(), 'institution-images-'));
const imageFile = (name, content) => {
    const file = path.join(images, name);
    fs.writeFileSync(file, content);
    return file;
};
test.after(() => fs.rmSync(images, { recursive: true, force: true }));

test('logo files: empty settings are fine (no logo)', () => {
    withEnv({ INSTITUTION_LOGO_FILE: undefined, INSTITUTION_ICON_FILE: '  ' }, () => {
        assert.deepStrictEqual(checkInstitutionImages(), { logo: null, icon: null });
    });
});

test('logo files: a real SVG and a real PNG are accepted, with their content type', () => {
    const svg = imageFile('logo-negative.svg', SVG);
    const withDeclaration = imageFile('declared.SVG', `﻿<?xml version="1.0" encoding="UTF-8"?>\n<!-- the official logo -->\n<!DOCTYPE svg>\n${SVG}`);
    const png = imageFile('symbol.png', PNG);
    withEnv({ INSTITUTION_LOGO_FILE: svg, INSTITUTION_ICON_FILE: png }, () => {
        assert.deepStrictEqual(checkInstitutionImages(), {
            logo: { file: svg, type: 'image/svg+xml', size: Buffer.byteLength(SVG) },
            icon: { file: png, type: 'image/png', size: PNG.length },
        });
    });
    withEnv({ INSTITUTION_LOGO_FILE: withDeclaration }, () => assert.strictEqual(institutionImage('logo').type, 'image/svg+xml'));
});

test('logo files: a relative path counts from backend/, wherever the server is started', () => {
    const svg = imageFile('relative.svg', SVG);
    const relative = path.relative(path.join(__dirname, '..'), svg);
    assert.ok(!path.isAbsolute(relative));
    const before = process.cwd();
    process.chdir(os.tmpdir());
    try {
        withEnv({ INSTITUTION_LOGO_FILE: relative }, () => assert.strictEqual(institutionImage('logo').file, svg));
    } finally {
        process.chdir(before);
    }
});

test('logo files: a missing file, a wrong type, a fake, a folder, an empty or a huge file is refused, naming the setting', () => {
    const cases = [
        [path.join(images, 'not-there.svg'), /INSTITUTION_LOGO_FILE: the file .* was not found/],
        [path.join(images, 'not-there', 'logo.svg'), /was not found/],
        [imageFile('logo.jpg', 'jpeg'), /INSTITUTION_LOGO_FILE must be an \.svg or \.png file/],
        [imageFile('logo', SVG), /must be an \.svg or \.png file/],
        [imageFile('fake.png', SVG), /is not a real PNG file/],
        [imageFile('fake.svg', PNG), /is not a real SVG file/],
        [imageFile('html.svg', '<html><body><svg></svg></body></html>'), /is not a real SVG file/],
        [imageFile('cut-off.svg', '<svg xmlns="http://www.w3.org/2000/svg">'), /is not a real SVG file/],
        [imageFile('empty.svg', ''), /is empty/],
        [imageFile('huge.png', Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES)])), /larger than 2 MB/],
        ['logo\n.svg', /may not contain line breaks/],
    ];
    fs.mkdirSync(path.join(images, 'folder.svg'));
    cases.push([path.join(images, 'folder.svg'), /is not a file/]);
    for (const [value, message] of cases) {
        withEnv({ INSTITUTION_LOGO_FILE: value }, () => assert.throws(() => institutionImage('logo'), message, JSON.stringify(value)));
    }
    withEnv({ INSTITUTION_ICON_FILE: path.join(images, 'nope.png') }, () => assert.throws(checkInstitutionImages, /INSTITUTION_ICON_FILE: the file .* was not found.*backend\/\.env/));
});

test('the server refuses to start with a logo file that is wrong, naming the setting', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'institution-logo-'));
    const server = path.join(__dirname, '..', 'server.js');
    const start = (extra) => spawnSync(process.execPath, [server], {
        cwd, encoding: 'utf8', timeout: 20000,
        env: { PATH: process.env.PATH, JWT_SECRET: 'test-secret-for-the-start-up-check', JOBS_DISABLED: '1', INSTITUTION_SHORT_NAME: 'PTE', INSTITUTION_ARTICLE_HU: 'a', ...extra },
    });
    try {
        const missing = start({ INSTITUTION_LOGO_FILE: path.join(images, 'gone.svg') });
        assert.strictEqual(missing.status, 1);
        assert.match(missing.stderr, /INSTITUTION_LOGO_FILE: the file .* was not found/);
        const fake = start({ INSTITUTION_ICON_FILE: imageFile('start-fake.png', 'not a png') });
        assert.strictEqual(fake.status, 1);
        assert.match(fake.stderr, /INSTITUTION_ICON_FILE: .* is not a real PNG file/);
    } finally {
        fs.rmSync(cwd, { recursive: true, force: true });
    }
});
