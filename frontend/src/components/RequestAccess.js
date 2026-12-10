import React, { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import http from '../http';
import { getErrorCode, getErrorMessage, getFieldErrors } from '../errorMessage';
import { programmeName } from '../programmeName';
import { NEPTUN_PATTERN, cleanNeptun, inputStyle, FieldError } from './Register';

// Request access (user management Group 1), while logged out: someone who isn't on the student list
// asks to be added. The admin approves (they get an email: register now, or once the application
// period opens) or rejects with a reason (emailed). Only one open request per email and per Neptun
// code: a second one is refused until the first is decided. Every rule is checked on the server.
// Coming from Register's "not found", the Neptun code and email are already filled in.

export const MESSAGE_MAX = 1000; // the server's limit (routes/auth.js)

// The server's field names -> this form's fields
const FORM_FIELD = { neptun_code: 'neptun', name: 'name', email: 'email', programme_code: 'programme', message: 'message' };

const RequestAccess = () => {
    const { t, i18n } = useTranslation();
    const location = useLocation();
    const [neptun, setNeptun] = useState(cleanNeptun(location.state?.neptun || ''));
    const [name, setName] = useState('');
    const [email, setEmail] = useState(location.state?.email || '');
    const [programmeCode, setProgrammeCode] = useState('');
    const [message, setMessage] = useState('');
    const [programmes, setProgrammes] = useState([]);
    const [programmesFailed, setProgrammesFailed] = useState(false);
    const [fieldErrors, setFieldErrors] = useState({});
    const [error, setError] = useState('');
    const [sent, setSent] = useState(false);
    const [busy, setBusy] = useState(false);

    useEffect(() => {
        http.get('programmes').json()
            .then((data) => setProgrammes(data.programmes || []))
            .catch(() => setProgrammesFailed(true));
    }, []);

    const clearField = (field) => setFieldErrors((prev) => ({ ...prev, [field]: '' }));

    const submit = async (e) => {
        e.preventDefault();
        setError('');
        // The same checks as the server, before sending
        const checks = {
            neptun: NEPTUN_PATTERN.test(neptun) ? '' : t('errors.INVALID_NEPTUN'),
            programme: programmeCode ? '' : t('errors.INVALID_PROGRAMME'),
            message: message.trim().length > MESSAGE_MAX ? t('errors.MESSAGE_TOO_LONG', { max: MESSAGE_MAX }) : '',
        };
        setFieldErrors(checks);
        if (Object.values(checks).some(Boolean)) return;

        setBusy(true);
        try {
            await http.post('access-requests', {
                json: { neptun_code: neptun, name, email, programme_code: programmeCode, message, language: i18n.language },
            }).json();
            setSent(true);
        } catch (err) {
            const byField = getFieldErrors(err, t);
            const mapped = Object.fromEntries(Object.entries(byField).filter(([field]) => FORM_FIELD[field]).map(([field, text]) => [FORM_FIELD[field], text]));
            // MESSAGE_TOO_LONG carries the limit in its text
            if (getErrorCode(err) === 'MESSAGE_TOO_LONG') mapped.message = t('errors.MESSAGE_TOO_LONG', { max: MESSAGE_MAX });
            if (Object.keys(mapped).length > 0) setFieldErrors(mapped);
            else setError(getErrorMessage(err, t, 'request_access_failed'));
        } finally {
            setBusy(false);
        }
    };

    const field = (id, labelKey, control, errorKey, hintKey) => (
        <div>
            <label htmlFor={id} style={{ fontWeight: 'bold' }}>{t(labelKey)}</label>
            {control}
            {fieldErrors[errorKey]
                ? <FieldError id={`${id}-error`} message={fieldErrors[errorKey]} />
                : hintKey && <div id={`${id}-hint`} style={{ color: 'var(--text-muted)', fontSize: '12px', marginTop: '4px' }}>{t(hintKey)}</div>}
        </div>
    );
    const described = (id, errorKey, hint) => ({
        'aria-invalid': !!fieldErrors[errorKey],
        'aria-describedby': fieldErrors[errorKey] ? `${id}-error` : (hint ? `${id}-hint` : undefined),
    });

    return (
        <div style={{ maxWidth: '440px', margin: '50px auto', padding: '20px', border: '1px solid var(--border-strong)', borderRadius: '8px', backgroundColor: 'var(--surface-2)' }}>
            {sent ? (
                <div role="status" style={{ textAlign: 'center', padding: '30px', backgroundColor: 'var(--success-bg)', borderRadius: '8px', color: 'var(--success-text)', border: '1px solid var(--success-border)' }}>
                    <h2 style={{ marginTop: 0 }}>{t('request_access_sent_title')}</h2>
                    <p>{t('request_access_sent_message')}</p>
                    <Link to="/login" style={{ color: 'var(--link)', fontWeight: 'bold' }}>{t('register_login_link')}</Link>
                </div>
            ) : (
                <>
                    <h2 style={{ textAlign: 'center', color: 'var(--success-accent)', marginTop: 0 }}>{t('request_access_title')}</h2>
                    <p style={{ color: 'var(--text-muted)', fontSize: '14px', marginTop: 0 }}>{t('request_access_intro')}</p>
                    {error && <div role="alert" style={{ backgroundColor: 'var(--danger-bg)', color: 'var(--danger-text)', padding: '10px', borderRadius: '5px', marginBottom: '15px', fontWeight: 'bold', border: '1px solid var(--danger-border)' }}>{error}</div>}

                    <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: '15px' }} noValidate>
                        {field('request-neptun', 'register_neptun', (
                            <input
                                id="request-neptun" type="text" value={neptun} autoComplete="off" spellCheck={false} required
                                onChange={(e) => { setNeptun(cleanNeptun(e.target.value)); clearField('neptun'); }}
                                {...described('request-neptun', 'neptun', true)}
                                style={{ ...inputStyle(!!fieldErrors.neptun), textTransform: 'uppercase', letterSpacing: '2px' }}
                                placeholder={t('register_neptun_placeholder')}
                            />
                        ), 'neptun', 'register_neptun_hint')}
                        {field('request-name', 'request_access_name', (
                            <input
                                id="request-name" type="text" value={name} maxLength={200} required autoComplete="name"
                                onChange={(e) => { setName(e.target.value); clearField('name'); }}
                                {...described('request-name', 'name', false)} style={inputStyle(!!fieldErrors.name)}
                            />
                        ), 'name')}
                        {field('request-email', 'register_email', (
                            <input
                                id="request-email" type="email" value={email} required autoComplete="email"
                                onChange={(e) => { setEmail(e.target.value); clearField('email'); }}
                                {...described('request-email', 'email', true)} style={inputStyle(!!fieldErrors.email)}
                                placeholder={t('register_email_placeholder')}
                            />
                        ), 'email', 'register_email_hint')}
                        {field('request-programme', 'request_access_programme', (
                            <select
                                id="request-programme" value={programmeCode} disabled={programmesFailed} required
                                onChange={(e) => { setProgrammeCode(e.target.value); clearField('programme'); }}
                                {...described('request-programme', 'programme', false)} style={inputStyle(!!fieldErrors.programme)}
                            >
                                <option value="">{t('request_access_programme_choose')}</option>
                                {programmes.map((p) => <option key={p.code} value={p.code}>{programmeName(p, i18n)}</option>)}
                            </select>
                        ), 'programme')}
                        {programmesFailed && <FieldError id="request-programmes-failed" message={t('request_access_programmes_failed')} />}
                        {field('request-message', 'request_access_message', (
                            <textarea
                                id="request-message" value={message} rows={4} maxLength={MESSAGE_MAX}
                                onChange={(e) => { setMessage(e.target.value); clearField('message'); }}
                                {...described('request-message', 'message', true)} style={{ ...inputStyle(!!fieldErrors.message), resize: 'vertical' }}
                            />
                        ), 'message', 'request_access_message_hint')}

                        <button type="submit" disabled={busy} style={{ padding: '12px', backgroundColor: 'var(--accent)', color: 'var(--text-on-primary)', border: 'none', borderRadius: '5px', cursor: busy ? 'wait' : 'pointer', fontWeight: 'bold', fontSize: '16px' }}>
                            {t('request_access_button')}
                        </button>
                    </form>
                    <p style={{ textAlign: 'center', marginTop: '20px', fontSize: '14px' }}>
                        <Link to="/register" style={{ color: 'var(--link)', fontWeight: 'bold', textDecoration: 'none' }}>{t('request_access_back')}</Link>
                    </p>
                </>
            )}
        </div>
    );
};

export default RequestAccess;
