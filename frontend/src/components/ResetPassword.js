import React, { useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import http from '../http';
import { useTranslation } from 'react-i18next';
import { getErrorMessage, getFieldErrors } from '../errorMessage';
import PasswordInput from './PasswordInput';
import { FieldError, inputStyle } from './Register';
import { MIN_PASSWORD_LENGTH, isPasswordValid, passwordErrorText } from '../passwordRules';

const ResetPassword = () => {
    const { t } = useTranslation();
    const { token } = useParams();
    const navigate = useNavigate();
    
    const [newPassword, setNewPassword] = useState('');
    const [confirmPassword, setConfirmPassword] = useState('');
    const [message, setMessage] = useState('');
    const [error, setError] = useState('');
    const [passwordError, setPasswordError] = useState(''); // shown under the new password

    const handleSubmit = async (e) => {
        e.preventDefault();
        setMessage('');
        setError('');

        // The password rule, before sending (the server also refuses the account's own email)
        const problem = passwordErrorText(isPasswordValid(newPassword), t);
        setPasswordError(problem);
        if (problem) return;
        if (newPassword !== confirmPassword) {
            return setError(t('reset_error_password_mismatch'));
        }

        try {
            await http.post(`reset-password/${token}`, { json: { newPassword } }).json();
            setMessage(t('reset_success_message')); // the server's text is English only; the page uses its own
            setTimeout(() => navigate('/login'), 2000);
        } catch (err) {
            const fields = getFieldErrors(err, t);
            if (fields.newPassword) setPasswordError(fields.newPassword);
            else setError(getErrorMessage(err, t, 'reset_error_default'));
        }
    };

    return (
        <div style={{ maxWidth: '400px', margin: '50px auto', padding: '20px', border: '1px solid var(--border-strong)', borderRadius: '8px', backgroundColor: 'var(--surface-2)' }}>
            <h2 style={{ textAlign: 'center', color: 'var(--link)', marginTop: 0 }}>{t('reset_title')}</h2>
            
            {message && <div style={{ backgroundColor: 'var(--success-bg)', color: 'var(--success-text)', padding: '10px', borderRadius: '5px', marginBottom: '15px', border: '1px solid var(--success-border)', textAlign: 'center' }}>{message}</div>}
            {error && <div style={{ backgroundColor: 'var(--danger-bg)', color: 'var(--danger-text)', padding: '10px', borderRadius: '5px', marginBottom: '15px', border: '1px solid var(--danger-border)', textAlign: 'center' }}>{error}</div>}

            <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '15px' }}>
                <div>
                    <label htmlFor="reset-new-password" style={{ fontWeight: 'bold' }}>{t('reset_new_password_label')}</label>
                    <PasswordInput
                        id="reset-new-password"
                        value={newPassword}
                        onChange={(e) => { setNewPassword(e.target.value); setPasswordError(''); }}
                        invalid={!!passwordError} describedBy={passwordError ? 'reset-password-error' : 'reset-password-hint'}
                        style={inputStyle(!!passwordError)}
                        placeholder={t('reset_password_placeholder')}
                    />
                    {passwordError
                        ? <FieldError id="reset-password-error" message={passwordError} />
                        : <div id="reset-password-hint" style={{ color: 'var(--text-muted)', fontSize: '12px', marginTop: '4px' }}>{t('password_rule_hint', { min: MIN_PASSWORD_LENGTH })}</div>}
                </div>
                <div>
                    <label htmlFor="reset-confirm-password" style={{ fontWeight: 'bold' }}>{t('reset_confirm_password_label')}</label>
                    <PasswordInput
                        id="reset-confirm-password"
                        value={confirmPassword} 
                        onChange={(e) => setConfirmPassword(e.target.value)} 
                        style={{ width: '100%', padding: '10px', boxSizing: 'border-box', marginTop: '5px', border: '1px solid var(--border-strong)', borderRadius: '4px' }} 
                        placeholder={t('reset_password_placeholder')}
                    />
                </div>
                
                <button type="submit" style={{ padding: '12px', backgroundColor: 'var(--accent)', color: 'var(--text-on-primary)', border: 'none', borderRadius: '5px', cursor: 'pointer', fontWeight: 'bold', fontSize: '16px' }}>
                    {t('reset_button')}
                </button>
            </form>
        </div>
    );
};

export default ResetPassword;