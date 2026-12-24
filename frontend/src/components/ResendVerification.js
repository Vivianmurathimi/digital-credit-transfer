import React, { useState } from 'react';
import http from '../http';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { getErrorMessage } from '../errorMessage';

// A new verification link (logged out), opened from the login page and from an expired link.
// The server answers the same for every address, so the page always shows the same confirmation.
const ResendVerification = () => {
    const { t } = useTranslation();
    const [email, setEmail] = useState('');
    const [sent, setSent] = useState(false);
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);

    const handleSubmit = async (e) => {
        e.preventDefault();
        setBusy(true);
        setSent(false);
        setError('');
        try {
            await http.post('resend-verification', { json: { email } }).json();
            setSent(true); // the server's text is English only; the page uses its own
        } catch (err) {
            setError(getErrorMessage(err, t, 'resend_error_default'));
        } finally {
            setBusy(false);
        }
    };

    return (
        <div style={{ maxWidth: '400px', margin: '50px auto', padding: '20px', border: '1px solid var(--border-strong)', borderRadius: '8px', backgroundColor: 'var(--surface-2)' }}>
            <h2 style={{ textAlign: 'center', color: 'var(--link)', marginTop: 0 }}>{t('resend_title')}</h2>
            <p style={{ fontSize: '14px', color: 'var(--text-secondary)' }}>{t('resend_intro')}</p>

            {sent && <div role="status" style={{ backgroundColor: 'var(--success-bg)', color: 'var(--success-text)', padding: '10px', borderRadius: '5px', marginBottom: '15px', border: '1px solid var(--success-border)', textAlign: 'center' }}>{t('resend_message_default')}</div>}
            {error && <div role="alert" style={{ backgroundColor: 'var(--danger-bg)', color: 'var(--danger-text)', padding: '10px', borderRadius: '5px', marginBottom: '15px', border: '1px solid var(--danger-border)', textAlign: 'center' }}>{error}</div>}

            <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '15px' }}>
                <div>
                    <label htmlFor="resend-email" style={{ fontWeight: 'bold' }}>{t('forgot_email_label')}</label>
                    <input
                        id="resend-email"
                        type="email"
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        required
                        style={{ width: '100%', padding: '10px', boxSizing: 'border-box', marginTop: '5px', border: '1px solid var(--border-strong)', borderRadius: '4px' }}
                        placeholder={t('forgot_email_placeholder')}
                    />
                </div>
                <button type="submit" disabled={busy} style={{ padding: '12px', backgroundColor: 'var(--brand)', color: 'var(--text-on-primary)', border: 'none', borderRadius: '5px', cursor: busy ? 'not-allowed' : 'pointer', fontWeight: 'bold', fontSize: '16px' }}>
                    {busy ? t('forgot_sending') : t('resend_button')}
                </button>
            </form>

            <p style={{ textAlign: 'center', marginTop: '20px', fontSize: '14px' }}>
                <Link to="/login" style={{ color: 'var(--link)', fontWeight: 'bold', textDecoration: 'none' }}>{t('verify_back_to_login')}</Link>
            </p>
        </div>
    );
};

export default ResendVerification;
