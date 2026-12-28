import http from './http';
import { clearSession, forgetSession, getToken } from './session';

// Ending a session (server-side sessions, backend migration 034). The token names a login session
// on the server, so logging out ends it there too: the token can't be used again, not even copied.
// Order: unsent work is saved first (it needs the session), then POST /api/logout, then the browser
// forgets the session. The server not answering never keeps anyone logged in: the browser logs
// out anyway (the session on the server then ends after 8 hours and is cleaned up).

// Pages that keep unsent work (the application form's draft) save it before the session ends:
// at every check in the last minutes of a session that won't be renewed (sessionKeeper.js), and
// right before a logout. A listener may return a promise; the logout waits for it.
const sessionEndingListeners = new Set();
export const onSessionEnding = (listener) => {
    sessionEndingListeners.add(listener);
    return () => sessionEndingListeners.delete(listener);
};

// Runs every listener and waits for them all; one that fails never stops the logout
export const runSessionEnding = () => Promise.allSettled(
    [...sessionEndingListeners].map((listener) => Promise.resolve().then(listener))
);

// Logging out should feel instant: a server that doesn't answer is given only this long
const LOGOUT_TIMEOUT_MS = 5000;

// Ends this login session on the server. Never throws: false when it couldn't (no connection,
// or the session had already ended, e.g. after a password reset elsewhere)
export const endServerSession = async () => {
    if (!getToken()) return false;
    try {
        await http.post('logout', { timeout: LOGOUT_TIMEOUT_MS });
        return true;
    } catch {
        return false;
    }
};

let loggingOut = false;

/**
 * Logs out: saves unsent work, ends the session on the server, then in the browser.
 * @param reason  a backend code the login page explains (e.g. TOKEN_EXPIRED for an idle logout)
 * @param quiet   only forget the session, without going to the login page (a public page, such
 *                as a reset link from an email, keeps working)
 */
export const logOut = async ({ reason = null, quiet = false } = {}) => {
    if (loggingOut) return;
    loggingOut = true;
    try {
        await runSessionEnding();
        await endServerSession();
    } finally {
        loggingOut = false;
        if (quiet) forgetSession();
        else clearSession(reason);
    }
};
