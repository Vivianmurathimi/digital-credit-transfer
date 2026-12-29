import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import LanguageSwitcher from './LanguageSwitcher';
import { hasInstitutionLogo, institutionShortName, INSTITUTION_LOGO_URL } from '../institution';

// The institution's logo (backend INSTITUTION_LOGO_FILE, the negative version for this dark bar),
// following the visual identity rules: the file is shown unchanged (no recolouring, filter, shadow,
// outline or stretching: only its height is set, the width follows), and it keeps a clear space of a
// quarter of its height on every side, which nothing else enters (index.css, .institution-logo).
// The alt text is the institution's name. A file that fails to load is simply left out.
const InstitutionLogo = () => {
    const [failed, setFailed] = useState(false);
    if (!hasInstitutionLogo() || failed) return null;
    return (
        <div className="institution-logo">
            <img src={INSTITUTION_LOGO_URL} alt={institutionShortName()} onError={() => setFailed(true)} />
        </div>
    );
};

// The dark blue top bar on every page: the logo on the left, the languages on the right, and the
// title centred below them, outside the logo's clear space. Without a logo it is as it always was.
const AppHeader = () => {
    const { t } = useTranslation();
    return (
        <header style={{ backgroundColor: 'var(--header-bg)', padding: '10px 20px', color: 'var(--text-on-primary)' }}>
            <div className="app-header-row">
                <InstitutionLogo />
                <LanguageSwitcher />
            </div>
            <h1 style={{ textAlign: 'center', marginTop: '0' }}>{t('app_title')}</h1>
        </header>
    );
};

export default AppHeader;
