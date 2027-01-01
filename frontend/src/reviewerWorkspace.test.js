// The reviewer's page asks "am I on a committee?" (GET /api/committee/me). For a reviewer without
// committee links the answer is 403 FORBIDDEN_ROLE: expected, so no "not allowed" banner.   npm test
// The ky client itself is an ES module Jest can't load, so the banner rule is tested in session.js
// (handleAuthFailure) and the page only has to mark its request.
import React from 'react';
import { render, screen } from '@testing-library/react';
import http from './http';
import ReviewerWorkspace from './components/committee/ReviewerWorkspace';
import { handleAuthFailure } from './session';
import { onNotice } from './notice';

jest.mock('./http', () => ({ __esModule: true, default: { get: jest.fn() } }));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key) => key }) }));
jest.mock('./components/ReviewerDashboard', () => ({ __esModule: true, default: () => <div>reviewer dashboard</div> }));
jest.mock('./components/committee/CommitteeDashboard', () => ({ __esModule: true, default: () => <div>committee dashboard</div> }));

// The answer of GET committee/me: a promise with .json(), like ky's
const answer = (promise) => http.get.mockReturnValue({ json: () => promise });

afterEach(() => jest.clearAllMocks());

test('a reviewer without a committee: the question is marked as expecting a refusal, and the reviewer dashboard shows', async () => {
    answer(Promise.reject(Object.assign(new Error('Forbidden'), { response: { status: 403 } })));
    render(<ReviewerWorkspace />);
    expect(http.get).toHaveBeenCalledWith('committee/me', { context: { refusalExpected: true } });
    expect(await screen.findByText('reviewer dashboard')).toBeInTheDocument();
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
});

test('a reviewer who also sits on a committee gets the Reviewer / Committee switch', async () => {
    answer(Promise.resolve({ programmes: [{ code: 'CS' }] }));
    render(<ReviewerWorkspace />);
    expect(await screen.findByRole('tablist')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'workspace_reviewer' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'workspace_committee' })).toBeInTheDocument();
});

describe('the "not allowed" banner (handleAuthFailure)', () => {
    let notices;
    let stop;
    beforeEach(() => {
        notices = [];
        stop = onNotice((code) => notices.push(code));
    });
    afterEach(() => stop());

    test('an expected refusal shows no banner', () => {
        handleAuthFailure(403, 'FORBIDDEN_ROLE', { refusalExpected: true });
        expect(notices).toEqual([]);
    });

    test('any other 403 FORBIDDEN_ROLE still shows it', () => {
        handleAuthFailure(403, 'FORBIDDEN_ROLE');
        handleAuthFailure(403, 'FORBIDDEN_ROLE', { refusalExpected: false });
        expect(notices).toEqual(['FORBIDDEN_ROLE', 'FORBIDDEN_ROLE']);
    });

    test('other 403 codes are left to the page, as before', () => {
        handleAuthFailure(403, 'APPLICATIONS_CLOSED');
        expect(notices).toEqual([]);
    });
});
