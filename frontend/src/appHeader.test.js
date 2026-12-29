// The top bar (components/AppHeader.js) with and without the institution's logo:   npm test
// The logo shows when the backend says it has one (GET /api/settings/institution: hasLogo), with the
// institution's name as its alt text, unchanged (no inline style: only index.css sets its height)
// and in its own clear-space box; otherwise the bar is as before. The title stays in every case.
import React from 'react';
import { render, screen, fireEvent, within } from '@testing-library/react';
import i18n from './i18n';
import { applyInstitution, INSTITUTION_LOGO_URL } from './institution';
import AppHeader from './components/AppHeader';

jest.mock('./http', () => ({ __esModule: true, API_PREFIX: '/api', default: { get: jest.fn(), put: jest.fn() } }));

beforeEach(async () => {
    await i18n.changeLanguage('en');
});

test('with a logo: the logo with the institution\'s name as alt text, and the title as before', () => {
    applyInstitution({ shortName: 'PTE', articleHu: 'a', hasLogo: true, hasIcon: false });
    render(<AppHeader />);
    const logo = screen.getByRole('img', { name: 'PTE' });
    expect(logo).toHaveAttribute('src', INSTITUTION_LOGO_URL);
    expect(INSTITUTION_LOGO_URL).toMatch(/\/api\/settings\/institution\/logo$/);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('PTE Credit Transfer');
    expect(screen.getByRole('button', { name: 'EN' })).toBeInTheDocument();
});

test('the logo is shown unchanged, inside its own clear-space box with nothing else in it', () => {
    applyInstitution({ shortName: 'PTE', articleHu: 'a', hasLogo: true });
    render(<AppHeader />);
    const logo = screen.getByRole('img', { name: 'PTE' });
    expect(logo).not.toHaveAttribute('style'); // no filter, colour, size or shadow set in the code
    expect(logo).not.toHaveAttribute('width');
    expect(logo).not.toHaveAttribute('height');
    // eslint-disable-next-line testing-library/no-node-access -- the clear-space box is the logo's wrapper, which has no role of its own
    const box = logo.parentElement;
    expect(box).toHaveClass('institution-logo');
    expect(within(box).getAllByRole('img')).toEqual([logo]); // only the logo inside
    expect(box).toHaveTextContent(/^$/);                       // and no text
});

test('another institution: its own name as the alt text', () => {
    applyInstitution({ shortName: 'ELTE', articleHu: 'az', hasLogo: true });
    render(<AppHeader />);
    expect(screen.getByRole('img', { name: 'ELTE' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('ELTE Credit Transfer');
});

test('without a logo: no image, the institution\'s name in the title as text, as before', () => {
    applyInstitution({ shortName: 'PTE', articleHu: 'a', hasLogo: false });
    render(<AppHeader />);
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('PTE Credit Transfer');
});

test('a logo that fails to load is left out; the title stays', () => {
    applyInstitution({ shortName: 'PTE', articleHu: 'a', hasLogo: true });
    render(<AppHeader />);
    fireEvent.error(screen.getByRole('img', { name: 'PTE' }));
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('PTE Credit Transfer');
});

test('the title and the alt text follow the language; the alt text is the name in every language', async () => {
    applyInstitution({ shortName: 'PTE', articleHu: 'a', hasLogo: true });
    render(<AppHeader />);
    fireEvent.click(screen.getByRole('button', { name: 'HU' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'PTE Kreditátvitel' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'PTE' })).toBeInTheDocument();
    await i18n.changeLanguage('en');
});
