// Logging out with sessions on the server (logout.js, sessionKeeper.js):   npm test
// Log out saves unsent work, then ends the session on the server (POST /api/logout), then in the
// browser, also when the server can't be reached. An idle session is logged out at the last check
// before its token runs out, while the token still works. The requests are replaced by a fake
// (ky is an ES module Jest doesn't load); the server's side is in backend npm run security-check (6d).

jest.mock('./http', () => ({ __esModule: true, default: { post: jest.fn(), get: jest.fn(), put: jest.fn() } }));
jest.mock('./session', () => ({
    ...jest.requireActual('./session'),
    clearSession: jest.fn(),
    forgetSession: jest.fn(),
}));

const MINUTE = 60 * 1000;
// An unsigned token expiring at `expMs` (the browser only reads it; the server checks it)
const tokenExpiringAt = (expMs) => {
    const part = (value) => btoa(JSON.stringify(value)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
    const seconds = Math.floor(expMs / 1000);
    return `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ id: 5, role: 'student', sid: 'x', sessionStart: seconds - 1800, exp: seconds })}.signature`;
};
const flush = async () => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve(); // let the logout's awaits finish
};

let http;
let session;
let logout;
let keeper;
beforeEach(() => {
    jest.resetModules();
    jest.useFakeTimers();
    http = require('./http').default;
    session = require('./session');
    logout = require('./logout');
    keeper = require('./sessionKeeper');
    http.post.mockReset();
    localStorage.clear();
});
afterEach(() => {
    keeper.stopSessionKeeper();
    jest.useRealTimers();
});

test('Log out: unsent work is saved first, then the server ends the session, then the browser', async () => {
    localStorage.setItem('token', tokenExpiringAt(Date.now() + 20 * MINUTE));
    const order = [];
    logout.onSessionEnding(() => new Promise((resolve) => { order.push('draft saving'); setTimeout(() => { order.push('draft saved'); resolve(); }, 0); }));
    http.post.mockImplementation((path) => { order.push(`POST ${path}`); return Promise.resolve({}); });
    session.clearSession.mockImplementation(() => order.push('browser logged out'));
    const done = logout.logOut();
    await flush();
    jest.runOnlyPendingTimers();
    await done;
    expect(order).toEqual(['draft saving', 'draft saved', 'POST logout', 'browser logged out']);
    expect(http.post).toHaveBeenCalledWith('logout', expect.objectContaining({ timeout: expect.any(Number) }));
    expect(session.clearSession).toHaveBeenCalledWith(null);
});

test('the server can\'t be reached (or the session already ended): the browser still logs out', async () => {
    localStorage.setItem('token', tokenExpiringAt(Date.now() + 20 * MINUTE));
    http.post.mockReturnValue(Promise.reject(new TypeError('Failed to fetch')));
    logout.onSessionEnding(() => Promise.reject(new Error('the draft could not be saved')));
    await logout.logOut();
    expect(session.clearSession).toHaveBeenCalledTimes(1);
});

test('no token: nothing is sent, the browser logs out', async () => {
    await logout.logOut();
    expect(http.post).not.toHaveBeenCalled();
    expect(session.clearSession).toHaveBeenCalledTimes(1);
});

test('idle: the last check before the token runs out logs out on the server, with the idle message', async () => {
    http.post.mockReturnValue(Promise.resolve({}));
    jest.setSystemTime(Date.now() + 31 * MINUTE); // nothing done since the module loaded
    localStorage.setItem('token', tokenExpiringAt(Date.now() + 50 * 1000)); // less than one check left
    keeper.startSessionKeeper();
    await flush();
    expect(http.post).toHaveBeenCalledWith('logout', expect.anything());
    expect(http.post).not.toHaveBeenCalledWith('refresh-token');
    expect(session.clearSession).toHaveBeenCalledWith('TOKEN_EXPIRED');
});

test('idle, a few minutes left: the draft is saved but nobody is logged out yet', async () => {
    const saveDraft = jest.fn();
    keeper.onSessionEnding(saveDraft);
    jest.setSystemTime(Date.now() + 31 * MINUTE);
    localStorage.setItem('token', tokenExpiringAt(Date.now() + 3 * MINUTE));
    keeper.startSessionKeeper();
    await flush();
    expect(saveDraft).toHaveBeenCalled();
    expect(http.post).not.toHaveBeenCalled();
    expect(session.clearSession).not.toHaveBeenCalled();
});

test('active: the token is renewed, never logged out', async () => {
    http.post.mockReturnValue({ json: () => Promise.resolve({ token: tokenExpiringAt(Date.now() + 30 * MINUTE), role: 'student' }) });
    localStorage.setItem('token', tokenExpiringAt(Date.now() + 50 * 1000));
    keeper.startSessionKeeper();
    await flush();
    expect(http.post).toHaveBeenCalledWith('refresh-token');
    expect(http.post).not.toHaveBeenCalledWith('logout', expect.anything());
    expect(session.clearSession).not.toHaveBeenCalled();
});

test('idle on a public page (a reset link): the session ends on the server and is forgotten, no redirect', async () => {
    window.history.pushState({}, '', '/reset-password/some-link');
    http.post.mockReturnValue(Promise.resolve({}));
    jest.setSystemTime(Date.now() + 31 * MINUTE);
    localStorage.setItem('token', tokenExpiringAt(Date.now() + 50 * 1000));
    keeper.startSessionKeeper();
    await flush();
    expect(http.post).toHaveBeenCalledWith('logout', expect.anything());
    expect(session.forgetSession).toHaveBeenCalled();
    expect(session.clearSession).not.toHaveBeenCalled();
    window.history.pushState({}, '', '/');
});

test('the login page explains SESSION_ENDED (a ?reason= it accepts)', () => {
    const { SESSION_END_CODES } = jest.requireActual('./session');
    expect(SESSION_END_CODES).toContain('SESSION_ENDED');
    const en = require('./locales/en.json');
    const hu = require('./locales/hu.json');
    const de = require('./locales/de.json');
    expect(en.errors.SESSION_ENDED).toBe('Your session has ended. Please log in again.');
    expect(hu.errors.SESSION_ENDED).toBeTruthy();
    expect(de.errors.SESSION_ENDED).toBeTruthy();
});
