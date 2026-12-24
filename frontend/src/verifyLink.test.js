// The verification link and "Resend" (backend routes/auth.js):   npm test
// The requests are replaced by a fake (ky is an ES module Jest doesn't load); the expiry and the
// generic answer are checked on the server (backend scripts/securityCheck.js, section 6c).
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import VerifyEmail from './components/VerifyEmail';
import ResendVerification from './components/ResendVerification';
import { isPublicPage } from './session';
import http from './http';

jest.mock('./http', () => ({ __esModule: true, default: { get: jest.fn(), post: jest.fn() } }));
jest.mock('react-i18next', () => ({
    useTranslation: () => ({ t: (key) => key, i18n: { language: 'en' } }),
    initReactI18next: { type: '3rdParty', init: () => {} },
}));

const refusal = (status, data) => Promise.reject(Object.assign(new Error(data.code), { data, response: { status } }));
afterEach(() => jest.clearAllMocks());

const verifyPage = () => render(
    <MemoryRouter initialEntries={['/verify/some-token']}>
        <Routes>
            <Route path="/verify/:token" element={<VerifyEmail />} />
            <Route path="/resend-verification" element={<ResendVerification />} />
        </Routes>
    </MemoryRouter>
);

test('An expired link: "Link expired" and the way to a new one', async () => {
    http.get.mockReturnValue(refusal(410, { code: 'VERIFY_LINK_EXPIRED', error: 'expired' }));
    verifyPage();
    expect(await screen.findByText('verify_expired_title')).toBeInTheDocument();
    expect(screen.getByText('errors.VERIFY_LINK_EXPIRED')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('link', { name: 'login_resend_link' }));
    expect(await screen.findByText('resend_title')).toBeInTheDocument();
});

test('A wrong or used link keeps its own message', async () => {
    http.get.mockReturnValue(refusal(400, { code: 'INVALID_VERIFY_LINK', error: 'invalid' }));
    verifyPage();
    expect(await screen.findByText('verify_error_title')).toBeInTheDocument();
    expect(screen.getByText('errors.INVALID_VERIFY_LINK')).toBeInTheDocument();
});

test('Resend: sends only the email and shows the same confirmation whatever the address', async () => {
    http.post.mockReturnValue({ json: () => Promise.resolve({ success: true }) });
    render(<MemoryRouter><ResendVerification /></MemoryRouter>);
    fireEvent.change(screen.getByLabelText('forgot_email_label'), { target: { value: 'anna@students.example' } });
    fireEvent.click(screen.getByRole('button', { name: 'resend_button' }));
    expect(await screen.findByText('resend_message_default')).toBeInTheDocument();
    const [path, { json }] = http.post.mock.calls[0];
    expect(path).toBe('resend-verification');
    expect(json).toEqual({ email: 'anna@students.example' });
});

test('The resend page is public: an old session in the browser never redirects it', async () => {
    expect(isPublicPage('/resend-verification')).toBe(true);
    await waitFor(() => expect(isPublicPage('/verify/abc')).toBe(true));
});
