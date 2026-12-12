// Registration against the student list and Request access (user management Group 1):   npm test
// The requests are replaced by a fake (the real client, ky, is an ES module Jest doesn't load), so
// this checks what the pages send and show; every rule itself is checked on the server.
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import Register from './components/Register';
import RequestAccess from './components/RequestAccess';
import http from './http';

jest.mock('./http', () => ({ __esModule: true, default: { get: jest.fn(), post: jest.fn() } }));
// Translations: the key itself, so the test reads which text is shown
jest.mock('react-i18next', () => ({
    useTranslation: () => ({ t: (key) => key, i18n: { language: 'en', resolvedLanguage: 'en' } }),
    initReactI18next: { type: '3rdParty', init: () => {} },
}));

const answer = (body) => ({ json: () => Promise.resolve(body) });
// A refusal as ky gives it: the server's { error, code, field } on err.data
const refusal = (data) => ({ json: () => Promise.reject(Object.assign(new Error(data.code), { data, response: { status: 400 } })) });

const PROGRAMMES = [{ code: 'CIV', name_en: 'Civil Engineering', name_hu: 'Építőmérnöki', name_de: 'Bauingenieurwesen' }];
beforeEach(() => {
    http.get.mockImplementation((path) => answer(path === 'programmes' ? { programmes: PROGRAMMES } : { period: { canRegister: true, state: 'open' } }));
});
afterEach(() => jest.clearAllMocks());

const registerPage = () => render(
    <MemoryRouter initialEntries={['/register']}>
        <Routes>
            <Route path="/register" element={<Register />} />
            <Route path="/request-access" element={<RequestAccess />} />
        </Routes>
    </MemoryRouter>
);
const fillRegister = (password = 'a quiet river at dawn') => {
    fireEvent.change(screen.getByLabelText('register_neptun'), { target: { value: ' abc 123' } });
    fireEvent.change(screen.getByLabelText('register_email'), { target: { value: 'anna@students.example' } });
    fireEvent.change(screen.getByLabelText('register_password'), { target: { value: password } });
    fireEvent.click(screen.getByRole('button', { name: 'register_button' }));
};

test('Password rule before sending: 14 characters or the email part shows an error under the field', async () => {
    registerPage();
    expect(screen.getByText('password_rule_hint')).toBeInTheDocument();
    fillRegister('fourteen chars'); // 14
    expect(await screen.findByText('errors.PASSWORD_TOO_SHORT')).toBeInTheDocument();
    expect(screen.getByLabelText('register_password')).toHaveAttribute('aria-invalid', 'true');
    fillRegister('anna');
    expect(await screen.findByText('errors.PASSWORD_TOO_SHORT')).toBeInTheDocument();
    fillRegister('anna@students.example');
    expect(await screen.findByText('errors.PASSWORD_TOO_COMMON')).toBeInTheDocument();
    expect(http.post).not.toHaveBeenCalled();
});

test("The server's password refusal (a common password) is shown under the field", async () => {
    http.post.mockReturnValue(refusal({
        code: 'PASSWORD_TOO_COMMON', error: 'This password is too easy to guess', field: 'password',
        errors: [{ field: 'password', code: 'PASSWORD_TOO_COMMON', error: 'This password is too easy to guess', params: {} }],
    }));
    registerPage();
    fillRegister('password12345678');
    expect(await screen.findByText('errors.PASSWORD_TOO_COMMON')).toBeInTheDocument();
    expect(screen.getByLabelText('register_password')).toHaveAttribute('aria-invalid', 'true');
});

test('Register asks only for the Neptun code, email and password, and sends nothing else', async () => {
    http.post.mockReturnValue(answer({ success: true, name: 'Kiss Anna', programmes: PROGRAMMES }));
    registerPage();
    expect(screen.queryByLabelText('register_full_name')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('register_programme')).not.toBeInTheDocument();
    fillRegister();
    await waitFor(() => expect(http.post).toHaveBeenCalled());
    const [path, { json }] = http.post.mock.calls[0];
    expect(path).toBe('register');
    expect(Object.keys(json).sort()).toEqual(['email', 'language', 'neptun_code', 'password']);
    expect(json.neptun_code).toBe('ABC123');
    // Name and programme from the student list, shown after registering (not editable)
    expect(await screen.findByText('register_success_title')).toBeInTheDocument();
    expect(screen.getByText('register_success_as')).toBeInTheDocument();
    expect(screen.getByText('Civil Engineering')).toBeInTheDocument();
});

test('Not on the list: one message naming no field, and Request access with the code and email filled in', async () => {
    http.post.mockReturnValue(refusal({ code: 'ROSTER_NO_MATCH', error: "We couldn't find you in the student list" }));
    registerPage();
    fillRegister();
    expect(await screen.findByText('errors.ROSTER_NO_MATCH')).toBeInTheDocument();
    expect(screen.getByLabelText('register_neptun')).not.toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText('register_email')).not.toHaveAttribute('aria-invalid', 'true');
    const links = screen.getAllByRole('link', { name: 'register_request_access' });
    fireEvent.click(links[0]);
    expect(await screen.findByText('request_access_title', { selector: 'h2' })).toBeInTheDocument();
    expect(screen.getByLabelText('register_neptun')).toHaveValue('ABC123');
    expect(screen.getByLabelText('register_email')).toHaveValue('anna@students.example');
});

test('Already registered: log in or reset the password', async () => {
    http.post.mockReturnValue(refusal({ code: 'ALREADY_REGISTERED', error: 'There is already an account for you' }));
    registerPage();
    fillRegister();
    expect(await screen.findByText('errors.ALREADY_REGISTERED')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'login_forgot_password' })).toHaveAttribute('href', '/forgot-password');
});

const requestPage = () => render(<MemoryRouter><RequestAccess /></MemoryRouter>);
const fillRequest = async () => {
    await waitFor(() => expect(screen.getByRole('option', { name: 'Civil Engineering' })).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText('register_neptun'), { target: { value: 'xyz789' } });
    fireEvent.change(screen.getByLabelText('request_access_name'), { target: { value: 'Nagy Béla' } });
    fireEvent.change(screen.getByLabelText('register_email'), { target: { value: 'bela@students.example' } });
    fireEvent.change(screen.getByLabelText('request_access_programme'), { target: { value: 'CIV' } });
    fireEvent.change(screen.getByLabelText('request_access_message'), { target: { value: 'Started this term' } });
    fireEvent.click(screen.getByRole('button', { name: 'request_access_button' }));
};

test('Request access sends the request and says it was sent', async () => {
    http.post.mockReturnValue(answer({ success: true }));
    requestPage();
    await fillRequest();
    await waitFor(() => expect(http.post).toHaveBeenCalled());
    const [path, { json }] = http.post.mock.calls[0];
    expect(path).toBe('access-requests');
    expect(json).toMatchObject({ neptun_code: 'XYZ789', name: 'Nagy Béla', email: 'bela@students.example', programme_code: 'CIV', message: 'Started this term' });
    expect(await screen.findByText('request_access_sent_title')).toBeInTheDocument();
});

test('A second open request: the refusal is shown under the field it is about', async () => {
    http.post.mockReturnValue(refusal({ code: 'REQUEST_ALREADY_OPEN', field: 'email', error: 'already waiting' }));
    requestPage();
    await fillRequest();
    await waitFor(() => expect(screen.getByLabelText('register_email')).toHaveAttribute('aria-invalid', 'true'));
    expect(screen.getByText('errors.REQUEST_ALREADY_OPEN')).toBeInTheDocument();
    expect(screen.queryByText('request_access_sent_title')).not.toBeInTheDocument();
});

test('Request access: no programme chosen is caught before sending', async () => {
    requestPage();
    await waitFor(() => expect(screen.getByRole('option', { name: 'Civil Engineering' })).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText('register_neptun'), { target: { value: 'XYZ789' } });
    fireEvent.click(screen.getByRole('button', { name: 'request_access_button' }));
    expect(await screen.findByText('errors.INVALID_PROGRAMME')).toBeInTheDocument();
    expect(http.post).not.toHaveBeenCalled();
});
