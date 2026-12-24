import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import http from '../http';
import { useTranslation } from 'react-i18next';
import { getErrorCode, getErrorMessage, getFieldErrors } from '../errorMessage';
import { MIN_PASSWORD_LENGTH, isPasswordValid, passwordErrorText } from '../passwordRules';
import PasswordInput from './PasswordInput';
import { programmeName } from '../programmeName';
import { formatDateTime } from '../dates';

// Registration always creates a student (admin round Groups 2 and 3). User management Group 1: the
// student types only their Neptun code, email and password. The server finds them on the student
// list (the roster, imported from Neptun): the Neptun code AND the email must be on the same row.
// Name and programme(s) come from there and can't be typed; after registering the page shows them.
// Not found: one message that doesn't say which field was wrong, and a Request access button that
// opens the request form with the Neptun code and email already filled in.
// Which email domains may register is the admin's list on the server (no domain is written here).

// Same rule as the backend and the database: 6 letters or digits, upper case
export const NEPTUN_PATTERN = /^[A-Z0-9]{6}$/;
export const cleanNeptun = (value) => value.replace(/\s/g, '').toUpperCase();

// Server error codes shown under their own field; everything else goes in the box at the top
const FIELD_FOR_CODE = {
    INVALID_NEPTUN: 'neptun',
    EMAIL_DOMAIN_NOT_ALLOWED: 'email',
};

export const inputStyle = (hasError) => ({
    width: '100%', padding: '10px', boxSizing: 'border-box', marginTop: '5px',
    border: `1px solid ${hasError ? 'var(--danger-border)' : 'var(--border-strong)'}`, borderRadius: '4px',
});

export const FieldError = ({ id, message }) => (message
    ? <div id={id} style={{ color: 'var(--error-text)', fontSize: '13px', marginTop: '4px', fontWeight: 'bold' }}>{message}</div>
    : null);

const Register = () => {
    const { t, i18n } = useTranslation();
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [neptun, setNeptun] = useState('');
    const [error, setError] = useState('');
    const [notFound, setNotFound] = useState(false);
    const [alreadyRegistered, setAlreadyRegistered] = useState(false);
    const [fieldErrors, setFieldErrors] = useState({});
    const [registered, setRegistered] = useState(null); // { name, programmes } from the roster
    const [busy, setBusy] = useState(false);

    // The application period (admin round Group 5): when closed, the page says so with the next
    // opening time. The form stays usable, because someone with late access may still register;
    // the server decides.
    const [period, setPeriod] = useState(null);
    useEffect(() => {
        http.get('settings/period').json()
            .then((data) => setPeriod(data.period))
            .catch(() => setPeriod(null));
    }, []);
    const periodLanguage = (i18n.resolvedLanguage || i18n.language || 'en').slice(0, 2);

    const setFieldError = (field, message) => setFieldErrors((prev) => ({ ...prev, [field]: message }));
    const neptunError = (value) => (NEPTUN_PATTERN.test(value) ? '' : t('errors.INVALID_NEPTUN'));
    const clearAnswers = () => { setError(''); setNotFound(false); setAlreadyRegistered(false); };

    const handleRegister = async (e) => {
        e.preventDefault();
        clearAnswers();
        // Same check as the server, before sending (shown under the field)
        const neptunProblem = neptunError(neptun);
        const passwordProblem = passwordErrorText(isPasswordValid(password, email), t);
        setFieldError('neptun', neptunProblem);
        setFieldError('password', passwordProblem);
        if (neptunProblem || passwordProblem) return;

        setBusy(true);
        try {
            const data = await http.post('register', { json: { email, password, language: i18n.language, neptun_code: neptun } }).json();
            if (data.success) setRegistered({ name: data.name, programmes: data.programmes || [] });
        } catch (err) {
            const code = getErrorCode(err);
            if (code === 'ROSTER_NO_MATCH') { setNotFound(true); return; }
            if (code === 'ALREADY_REGISTERED') { setAlreadyRegistered(true); return; }
            // The password rule from the server (e.g. a common password): under the field
            const serverFields = getFieldErrors(err, t);
            if (serverFields.password) { setFieldError('password', serverFields.password); return; }
            const message = getErrorMessage(err, t, 'register_error_default');
            const field = FIELD_FOR_CODE[code];
            if (field) setFieldError(field, message);
            else setError(message);
        } finally {
            setBusy(false);
        }
    };

    // danger | warning boxes (warnings have no border token of their own: orange, as elsewhere)
    const box = (kind) => ({
        backgroundColor: `var(--${kind}-bg)`, color: `var(--${kind}-text)`, border: `1px solid ${kind === 'warning' ? 'var(--orange)' : `var(--${kind}-border)`}`,
        padding: '10px', borderRadius: '5px', marginBottom: '15px',
    });

    return (
        <div style={{ maxWidth: '400px', margin: '50px auto', padding: '20px', border: '1px solid var(--border-strong)', borderRadius: '8px', backgroundColor: 'var(--surface-2)' }}>
            {registered ? (
                <div role="status" style={{ textAlign: 'center', padding: '30px', backgroundColor: 'var(--success-bg)', borderRadius: '8px', color: 'var(--success-text)', border: '1px solid var(--success-border)' }}>
                    <h2 style={{ marginTop: 0 }}>{t('register_success_title')}</h2>
                    {registered.name && <p>{t('register_success_as', { name: registered.name })}</p>}
                    {registered.programmes.length > 0 && (
                        <>
                            <p style={{ marginBottom: '4px' }}>{t('register_success_programmes')}</p>
                            <ul style={{ listStyle: 'none', padding: 0, margin: '0 0 12px', fontWeight: 'bold' }}>
                                {registered.programmes.map((p) => <li key={p.code}>{programmeName(p, i18n)}</li>)}
                            </ul>
                        </>
                    )}
                    <p style={{ marginBottom: 0 }}>{t('register_success_message')}</p>
                </div>
            ) : (
                <>
                    <h2 style={{ textAlign: 'center', color: 'var(--success-accent)', marginTop: 0 }}>{t('register_title')}</h2>
                    <p style={{ color: 'var(--text-muted)', fontSize: '14px', marginTop: 0 }}>{t('register_intro')}</p>

                    {period && !period.canRegister && (
                        <div role="status" style={{ backgroundColor: 'var(--warning-bg)', color: 'var(--warning-text)', border: '1px solid var(--orange)', padding: '10px', borderRadius: '5px', marginBottom: '15px' }}>
                            <strong>{t('register_period_closed')}</strong>
                            {period.state === 'not_started' && period.semester?.opensAt && (
                                <div>{t('register_period_opens', { date: formatDateTime(period.semester.opensAt, periodLanguage) })}</div>
                            )}
                            <div style={{ fontSize: '13px', marginTop: '4px' }}>{t('register_period_late_access')}</div>
                        </div>
                    )}

                    {error && <div role="alert" style={{ ...box('danger'), fontWeight: 'bold', textAlign: 'center' }}>{error}</div>}
                    {notFound && (
                        <div role="alert" style={box('danger')}>
                            <strong>{t('errors.ROSTER_NO_MATCH')}</strong>
                            <p style={{ margin: '6px 0 10px', fontSize: '14px' }}>{t('register_not_found_hint')}</p>
                            <Link to="/request-access" state={{ neptun, email }} style={{ display: 'inline-block', padding: '8px 14px', backgroundColor: 'var(--brand)', color: 'var(--text-on-primary)', borderRadius: '5px', fontWeight: 'bold', textDecoration: 'none' }}>
                                {t('register_request_access')}
                            </Link>
                        </div>
                    )}
                    {alreadyRegistered && (
                        <div role="alert" style={box('warning')}>
                            <strong>{t('errors.ALREADY_REGISTERED')}</strong>
                            <p style={{ margin: '6px 0 0', fontSize: '14px' }}>
                                <Link to="/login" style={{ color: 'var(--link)', fontWeight: 'bold' }}>{t('register_login_link')}</Link>
                                {' · '}
                                <Link to="/forgot-password" style={{ color: 'var(--link)', fontWeight: 'bold' }}>{t('login_forgot_password')}</Link>
                            </p>
                        </div>
                    )}

                    <form onSubmit={handleRegister} style={{ display: 'flex', flexDirection: 'column', gap: '15px' }}>
                        <div>
                            <label htmlFor="register-neptun" style={{ fontWeight: 'bold' }}>{t('register_neptun')}</label>
                            <input
                                id="register-neptun" type="text" value={neptun} autoComplete="off" spellCheck={false} required
                                // Upper case while typing; spaces removed (also when pasted)
                                onChange={(e) => { setNeptun(cleanNeptun(e.target.value)); setFieldError('neptun', ''); }}
                                // Checked when leaving the field, not on every keystroke
                                onBlur={() => { if (neptun) setFieldError('neptun', neptunError(neptun)); }}
                                aria-invalid={!!fieldErrors.neptun} aria-describedby={fieldErrors.neptun ? 'register-neptun-error' : 'register-neptun-hint'}
                                style={{ ...inputStyle(!!fieldErrors.neptun), textTransform: 'uppercase', letterSpacing: '2px' }}
                                placeholder={t('register_neptun_placeholder')}
                            />
                            {fieldErrors.neptun
                                ? <FieldError id="register-neptun-error" message={fieldErrors.neptun} />
                                : <div id="register-neptun-hint" style={{ color: 'var(--text-muted)', fontSize: '12px', marginTop: '4px' }}>{t('register_neptun_hint')}</div>}
                        </div>
                        <div>
                            <label htmlFor="register-email" style={{ fontWeight: 'bold' }}>{t('register_email')}</label>
                            <input
                                id="register-email" type="email" value={email} required
                                onChange={(e) => { setEmail(e.target.value); setFieldError('email', ''); }}
                                aria-invalid={!!fieldErrors.email} aria-describedby={fieldErrors.email ? 'register-email-error' : 'register-email-hint'}
                                style={inputStyle(!!fieldErrors.email)} placeholder={t('register_email_placeholder')}
                            />
                            {fieldErrors.email
                                ? <FieldError id="register-email-error" message={fieldErrors.email} />
                                : <div id="register-email-hint" style={{ color: 'var(--text-muted)', fontSize: '12px', marginTop: '4px' }}>{t('register_email_hint')}</div>}
                        </div>
                        <div>
                            <label htmlFor="register-password" style={{ fontWeight: 'bold' }}>{t('register_password')}</label>
                            <PasswordInput
                                id="register-password" value={password}
                                onChange={(e) => { setPassword(e.target.value); setFieldError('password', ''); }}
                                invalid={!!fieldErrors.password} describedBy={fieldErrors.password ? 'register-password-error' : 'register-password-hint'}
                                style={inputStyle(!!fieldErrors.password)} placeholder={t('register_password_placeholder')}
                            />
                            {fieldErrors.password
                                ? <FieldError id="register-password-error" message={fieldErrors.password} />
                                : <div id="register-password-hint" style={{ color: 'var(--text-muted)', fontSize: '12px', marginTop: '4px' }}>{t('password_rule_hint', { min: MIN_PASSWORD_LENGTH })}</div>}
                        </div>

                        <button type="submit" disabled={busy} style={{ padding: '12px', backgroundColor: 'var(--accent)', color: 'var(--text-on-primary)', border: 'none', borderRadius: '5px', cursor: busy ? 'wait' : 'pointer', fontWeight: 'bold', fontSize: '16px', marginTop: '10px' }}>
                            {t('register_button')}
                        </button>
                    </form>

                    <p style={{ textAlign: 'center', marginTop: '20px', fontSize: '14px' }}>
                        {t('register_already_account')} <a href="/login" style={{ color: 'var(--link)', fontWeight: 'bold', textDecoration: 'none' }}>{t('register_login_link')}</a>
                    </p>
                    <p style={{ textAlign: 'center', marginTop: '8px', fontSize: '14px' }}>
                        {t('register_not_on_list')} <Link to="/request-access" style={{ color: 'var(--link)', fontWeight: 'bold', textDecoration: 'none' }}>{t('register_request_access')}</Link>
                    </p>
                </>
            )}
        </div>
    );
};

export default Register;
