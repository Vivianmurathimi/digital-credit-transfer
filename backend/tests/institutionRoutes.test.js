// The public institution routes (routes/settings.js):   npm test
// GET /api/settings/institution says whether a logo and an icon are configured; /institution/logo and
// /institution/icon send exactly the configured file with its content type, cache and safety headers,
// or 404 LOGO_NOT_CONFIGURED. Runs the real router on an in-process server; the test images are
// made up, in a temporary folder removed at the end (nothing is written to backend/branding/).
process.env.DOTENV_CONFIG_QUIET = 'true';
require('dotenv').config();

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const express = require('express');
const pool = require('../db');
const settingsRoutes = require('../routes/settings');

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 7)]);
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#fff"/></svg>';
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'institution-routes-'));
const write = (name, content) => {
    const file = path.join(folder, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
};
let server;
let base;

// Runs fn with these environment values, then puts the old ones back
const withEnv = async (values, fn) => {
    const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
    const set = (key, value) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };
    for (const [key, value] of Object.entries(values)) set(key, value);
    try { return await fn(); } finally {
        for (const [key, value] of Object.entries(saved)) set(key, value);
    }
};
const get = (urlPath, init) => fetch(`${base}/api/settings/${urlPath}`, init);
const institution = async () => (await (await get('institution')).json()).institution;

before(async () => {
    process.env.INSTITUTION_SHORT_NAME ||= 'PTE';
    process.env.INSTITUTION_ARTICLE_HU ||= 'a';
    const app = express();
    app.use('/api/settings', settingsRoutes);
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(folder, { recursive: true, force: true });
    await pool.end();
});

test('nothing configured: the answer says so, and both routes give 404 LOGO_NOT_CONFIGURED', async () => {
    await withEnv({ INSTITUTION_LOGO_FILE: undefined, INSTITUTION_ICON_FILE: '' }, async () => {
        const named = await institution();
        assert.deepEqual(Object.keys(named).sort(), ['articleHu', 'hasIcon', 'hasLogo', 'shortName']);
        assert.equal(named.hasLogo, false);
        assert.equal(named.hasIcon, false);
        for (const kind of ['logo', 'icon']) {
            const res = await get(`institution/${kind}`);
            assert.equal(res.status, 404, kind);
            assert.deepEqual(await res.json(), { error: 'No logo is configured', code: 'LOGO_NOT_CONFIGURED' });
        }
    });
});

test('an SVG logo and a PNG icon: exactly the file, its type, cache and safety headers', async () => {
    const logo = write('logo-negative.svg', SVG);
    const icon = write('symbol.png', PNG);
    await withEnv({ INSTITUTION_LOGO_FILE: logo, INSTITUTION_ICON_FILE: icon }, async () => {
        const named = await institution();
        assert.equal(named.hasLogo, true);
        assert.equal(named.hasIcon, true);
        assert.ok(!JSON.stringify(named).includes(folder), 'never the path');

        const svg = await get('institution/logo');
        assert.equal(svg.status, 200);
        assert.equal(svg.headers.get('content-type'), 'image/svg+xml');
        assert.equal(await svg.text(), SVG);
        const png = await get('institution/icon');
        assert.equal(png.status, 200);
        assert.equal(png.headers.get('content-type'), 'image/png');
        assert.deepEqual(Buffer.from(await png.arrayBuffer()), PNG);

        for (const res of [svg, png]) {
            assert.equal(res.headers.get('cache-control'), 'public, max-age=86400');
            assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
            assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; style-src 'unsafe-inline'; sandbox");
            assert.ok(res.headers.get('etag'), 'an ETag, so a browser can check for a newer file');
        }
        // The browser's check: unchanged file, 304 without the content. Plain http, because fetch adds
        // Cache-Control: no-cache to a request with If-None-Match (the fetch rules), which forces a 200.
        const status = await new Promise((resolve, reject) => {
            http.get(`${base}/api/settings/institution/logo`, { headers: { 'If-None-Match': svg.headers.get('etag') } }, (res) => {
                res.resume();
                resolve(res.statusCode);
            }).on('error', reject);
        });
        assert.equal(status, 304);
    });
});

test('only the configured file: the request can never choose another one', async () => {
    const logo = write('logo.svg', SVG);
    write('secret.svg', '<svg><text>not this one</text></svg>');
    await withEnv({ INSTITUTION_LOGO_FILE: logo }, async () => {
        assert.equal(await (await get('institution/logo?file=secret.svg&path=../secret.svg')).text(), SVG, 'query strings are ignored');
        for (const tricky of ['institution/logo/..%2Fsecret.svg', 'institution/logo/secret.svg', 'institution/logo.svg', 'institution/%2e%2e/logo', 'institution/LOGO/x']) {
            const res = await get(tricky);
            assert.notEqual(res.status, 200, tricky);
            assert.ok(!(await res.text()).includes('not this one'), tricky);
        }
        assert.equal((await get('institution/logo', { method: 'POST' })).status, 404, 'only GET');
    });
});

test('a file in a folder whose name starts with a dot is served (the path is the installation\'s own)', async () => {
    const logo = write(path.join('.config', 'logo.svg'), SVG);
    await withEnv({ INSTITUTION_LOGO_FILE: logo }, async () => {
        const res = await get('institution/logo');
        assert.equal(res.status, 200);
        assert.equal(await res.text(), SVG);
    });
});

test('a file that is gone or broken since start-up counts as none, and the answer says no path', async () => {
    const logo = write('vanishing.svg', SVG);
    const icon = write('becomes-broken.png', PNG);
    await withEnv({ INSTITUTION_LOGO_FILE: logo, INSTITUTION_ICON_FILE: icon }, async () => {
        fs.rmSync(logo);
        fs.writeFileSync(icon, 'not a png any more');
        const named = await institution();
        assert.equal(named.hasLogo, false);
        assert.equal(named.hasIcon, false);
        for (const kind of ['logo', 'icon']) {
            const res = await get(`institution/${kind}`);
            assert.equal(res.status, 404, kind);
            const text = await res.text();
            assert.deepEqual(JSON.parse(text), { error: 'No logo is configured', code: 'LOGO_NOT_CONFIGURED' });
            assert.ok(!text.includes(folder) && !text.includes('INSTITUTION_'), 'no path, no setting name');
        }
    });
});
