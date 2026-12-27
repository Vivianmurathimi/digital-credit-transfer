import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import LanguageSwitcher from './LanguageSwitcher';

// Shown instead of the app when its settings (the institution) can't be loaded at start (index.js).
// The texts don't use {{institution}}: it isn't known yet.
function StartupError({ onRetry }) {
    const { t } = useTranslation();
    const [busy, setBusy] = useState(false);

    const retry = async () => {
        setBusy(true);
        try {
            await onRetry();
        } finally {
            setBusy(false);
        }
    };

    return (
        <div className="App">
            <header style={{ backgroundColor: 'var(--header-bg)', padding: '10px 20px', color: 'var(--text-on-primary)' }}>
                <LanguageSwitcher />
            </header>
            <main style={{ maxWidth: '480px', margin: '40px auto', padding: '0 20px', textAlign: 'center' }}>
                <h2 role="alert">{t('startup_error_title')}</h2>
                <p>{t('startup_error_text')}</p>
                <button
                    type="button"
                    onClick={retry}
                    disabled={busy}
                    style={{ padding: '12px 24px', backgroundColor: 'var(--brand)', color: 'var(--text-on-primary)', border: 'none', borderRadius: '5px', cursor: busy ? 'not-allowed' : 'pointer', fontWeight: 'bold', fontSize: '16px' }}
                >
                    {t('startup_try_again')}
                </button>
            </main>
        </div>
    );
}

export default StartupError;
