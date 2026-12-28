// The institution's name from the backend .env (GET /api/settings/institution):   npm test
// The texts, the Hungarian article ("a" / "az") and the browser tab follow the setting; without the
// server the app shows "Cannot connect to the server" with "Try again". With an institution icon the
// tab shows it, once it has loaded; otherwise the app's neutral icon stays.
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import i18n from './i18n';
import http from './http';
import { loadInstitution, hasInstitutionLogo, INSTITUTION_ICON_URL } from './institution';
import StartupError from './components/StartupError';

jest.mock('./http', () => ({ __esModule: true, API_PREFIX: '/api', default: { get: jest.fn(), put: jest.fn() } }));

const answer = (institution) => http.get.mockReturnValue({ json: () => Promise.resolve({ success: true, institution }) });
afterEach(() => jest.clearAllMocks());

test('the texts name the institution from the setting, with "a" before PTE in Hungarian', async () => {
    answer({ shortName: 'PTE', articleHu: 'a' });
    await loadInstitution();
    expect(http.get).toHaveBeenCalledWith('settings/institution');
    await i18n.changeLanguage('hu');
    expect(i18n.t('app_title')).toBe('PTE Kreditátvitel');
    expect(document.title).toBe('PTE Kreditátvitel');
    expect(i18n.t('invite_intro_admin')).toMatch(/^Meghívást kapott a PTE Kreditátviteli rendszer/);
    expect(i18n.t('errors.ALREADY_APPLIED')).toMatch(/^Erre a PTE-kurzusra/);
});

test('another institution: "az" before ELTE in Hungarian, the name in English and German, the tab title follows the language', async () => {
    answer({ shortName: 'ELTE', articleHu: 'az' });
    await loadInstitution();
    await i18n.changeLanguage('hu');
    expect(i18n.t('invite_intro_admin')).toMatch(/^Meghívást kapott az ELTE Kreditátviteli rendszer/);
    expect(i18n.t('student_withdraw_confirm_text')).toContain('Ugyanarra az ELTE-kurzusra');
    await i18n.changeLanguage('de');
    expect(document.title).toBe('ELTE Kreditübertragung');
    expect(i18n.t('student_column_course')).toBe('ELTE-Kurs');
    await i18n.changeLanguage('en');
    expect(document.title).toBe('ELTE Credit Transfer');
    expect(i18n.t('errors.INVALID_TARGET_COURSES')).toBe('Choose one ELTE course.');
    // A text with its own {{partner}} (the student's earlier university) keeps it
    expect(i18n.t('reviewer_details_institution', { partner: 'Uni Wien' })).toBe('Institution: Uni Wien');
});

test('no server, or an incomplete answer: loading fails (index.js then shows the error screen)', async () => {
    http.get.mockReturnValue({ json: () => Promise.reject(new TypeError('Failed to fetch')) });
    await expect(loadInstitution()).rejects.toThrow();
    answer({ shortName: 'PTE' });
    await expect(loadInstitution()).rejects.toThrow('not configured');
});

test('the error screen: "Cannot connect to the server" and "Try again", in the chosen language', async () => {
    await i18n.changeLanguage('en');
    const onRetry = jest.fn(() => Promise.resolve());
    render(<StartupError onRetry={onRetry} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Cannot connect to the server');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'HU' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Nem sikerült kapcsolódni a szerverhez');
});

// ---------- the tab icon ----------
// A stand-in for the browser's image loading: records each image and lets the test say whether it loaded
const images = [];
const RealImage = window.Image;
beforeEach(() => {
    images.length = 0;
    window.Image = function FakeImage() { const image = {}; images.push(image); return image; };
    document.head.innerHTML = '<link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="icon" href="/icon-192.png" sizes="192x192">';
});
afterAll(() => { window.Image = RealImage; });
// The tab icon is a <link> in the page head, which Testing Library's queries don't reach
// eslint-disable-next-line testing-library/no-node-access
const tabIcons = () => [...document.querySelectorAll('link[rel="icon"]')].map((link) => link.getAttribute('href'));

test('no icon configured: the neutral icon stays and nothing is loaded', async () => {
    answer({ shortName: 'PTE', articleHu: 'a', hasLogo: false, hasIcon: false });
    await loadInstitution();
    expect(images).toHaveLength(0);
    expect(tabIcons()).toEqual(['/favicon.svg', '/icon-192.png']);
    expect(hasInstitutionLogo()).toBe(false);
});

test('an icon configured: the tab shows it once it has loaded, in place of the neutral icon', async () => {
    answer({ shortName: 'PTE', articleHu: 'a', hasLogo: true, hasIcon: true });
    await loadInstitution();
    expect(hasInstitutionLogo()).toBe(true);
    expect(images).toHaveLength(1);
    expect(images[0].src).toBe(INSTITUTION_ICON_URL);
    expect(INSTITUTION_ICON_URL).toMatch(/\/api\/settings\/institution\/icon$/);
    expect(tabIcons()).toEqual(['/favicon.svg', '/icon-192.png']); // not before it has loaded
    images[0].onload();
    expect(tabIcons()).toEqual([INSTITUTION_ICON_URL]);
});

test('an icon that fails to load: the neutral icon stays', async () => {
    answer({ shortName: 'PTE', articleHu: 'a', hasIcon: true });
    await loadInstitution();
    if (images[0].onerror) images[0].onerror();
    expect(tabIcons()).toEqual(['/favicon.svg', '/icon-192.png']);
});

test('only a real true counts: an odd answer never shows a logo or an icon', async () => {
    answer({ shortName: 'PTE', articleHu: 'a', hasLogo: 'yes', hasIcon: 1 });
    await loadInstitution();
    expect(hasInstitutionLogo()).toBe(false);
    expect(images).toHaveLength(0);
});
