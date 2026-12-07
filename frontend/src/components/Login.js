import React, { useState } from 'react';
import http from '../http';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { getErrorMessage } from '../errorMessage';
import PasswordInput from './PasswordInput';
import { SESSION_END_CODES, saveSession } from '../session';

const Login = () => {
    const { t } = useTranslation();
    const location = useLocation();
    // Set by clearSession, e.g. /login?reason=TOKEN_EXPIRED; translated here.
    // Only known session codes are shown: anyone can type a ?reason= into the address.
    const reason = new URLSearchParams(location.search).get('reason');
    const reasonText = SESSION_END_CODES.includes(reason) ? t(`errors.${reason}`) : null;
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [error, setError] = useState('');
    const navigate = useNavigate();

    const handleLogin = async (e) => {
        e.preventDefault();
        try {
            const data = await http.post('login', { json: { email, password } }).json();
            if (data.success) {
                saveSession(data.token, data.role);
                navigate('/dashboard');
            }
        } catch (err) {
            setError(getErrorMessage(err, t, 'login_error_default'));
        }
    };

    return (
        <div style={{ maxWidth: '400px', margin: '50px auto', padding: '20px', border: '1px solid var(--border-strong)', borderRadius: '8px' }}>
            <h2 style={{ textAlign: 'center', color: 'var(--heading)' }}>{t('login_title')}</h2>
            {reasonText && !error && (
                <p role="status" style={{ backgroundColor: 'var(--warning-bg)', color: 'var(--warning-text)', padding: '10px', borderRadius: '5px', textAlign: 'center' }}>{reasonText}</p>
            )}
            {error && <p style={{ color: 'var(--error-text)', textAlign: 'center', fontWeight: 'bold' }}>{error}</p>}
            
            <form onSubmit={handleLogin} style={{ display: 'flex', flexDirection: 'column', gap: '15px' }}>
                <div>
                    <label style={{ fontWeight: 'bold' }}>{t('login_email_label')}</label>
                    <input 
                        type="email" 
                        value={email} 
                        onChange={(e) => setEmail(e.target.value)} 
                        required 
                        style={{ width: '100%', padding: '10px', boxSizing: 'border-box', marginTop: '5px' }} 
                        placeholder={t('login_email_placeholder')}
                    />
                </div>
                <div>
                    <label style={{ fontWeight: 'bold' }}>{t('login_password_label')}</label>
                    <PasswordInput 
                        value={password} 
                        onChange={(e) => setPassword(e.target.value)} 
                        style={{ width: '100%', padding: '10px', boxSizing: 'border-box', marginTop: '5px' }} 
                        placeholder={t('login_password_placeholder')}
                    />
                </div>
                <button type="submit" style={{ padding: '10px', backgroundColor: 'var(--brand)', color: 'var(--text-on-primary)', border: 'none', borderRadius: '5px', cursor: 'pointer', fontWeight: 'bold', fontSize: '16px' }}>
                    {t('login')}
                </button>
            </form>
            <p style={{ textAlign: 'center', marginTop: '15px' }}>
                {t('login_register_prompt')} <a href="/register" style={{ color: 'var(--link)', fontWeight: 'bold' }}>{t('login_register_link')}</a>
            </p>
            <div style={{ textAlign: 'center', marginTop: '-10px', marginBottom: '10px' }}>
                <a href="/forgot-password" style={{ fontSize: '13px', color: 'var(--link)', textDecoration: 'none' }}>{t('login_forgot_password')}</a>
            </div>
            {/* Not on the student list yet (user management Group 1) */}
            <p style={{ textAlign: 'center', margin: '0 0 10px', fontSize: '13px' }}>
                {t('register_not_on_list')} <a href="/request-access" style={{ color: 'var(--link)' }}>{t('register_request_access')}</a>
            </p>
        </div>
    );
};

export default Login;