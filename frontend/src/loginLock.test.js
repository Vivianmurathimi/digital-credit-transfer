// The login lock message (backend utils/loginLock.js):   npm test
// The request is replaced by a fake (ky is an ES module Jest doesn't load); the lock itself is
// checked on the server (backend scripts/securityCheck.js).
import React from 'react';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Login from './components/Login';
import http from './http';

jest.mock('./http', () => ({ __esModule: true, default: { post: jest.fn() } }));
// Translations: the key and its count, so the test reads which text is shown and with what
jest.mock('react-i18next', () => ({
    useTranslation: () => ({ t: (key, vars) => (vars && 'count' in vars ? `${key}:${vars.count}` : key), i18n: { language: 'en' } }),
    initReactI18next: { type: '3rdParty', init: () => {} },
}));

const refusal = (status, data) => ({ json: () => Promise.reject(Object.assign(new Error(data.code), { data, response: { status } })) });
afterEach(() => jest.clearAllMocks());

const logIn = () => {
    render(<MemoryRouter><Login /></MemoryRouter>);
    fireEvent.change(screen.getByLabelText('login_email_label'), { target: { value: 'anna@students.example' } });
    fireEvent.change(screen.getByLabelText('login_password_label'), { target: { value: 'whatever it is' } });
    fireEvent.click(screen.getByRole('button', { name: 'login' }));
};

test('Locked: the minutes left and the Forgot password link right under the message', async () => {
    http.post.mockReturnValue(refusal(429, { code: 'LOGIN_LOCKED', error: 'Too many failed attempts', params: { minutes: 12 } }));
    logIn();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('errors.LOGIN_LOCKED:12');
    expect(within(alert).getByRole('link')).toHaveAttribute('href', '/forgot-password');
});

test('A wrong password: the generic message, no extra link in it', async () => {
    http.post.mockReturnValue(refusal(401, { code: 'INVALID_CREDENTIALS', error: 'Invalid credentials' }));
    logIn();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('errors.INVALID_CREDENTIALS');
    expect(within(alert).queryByRole('link')).toBeNull();
});
