import React, { useEffect, useState, useRef } from 'react';
import { Link, useParams, useNavigate } from 'react-router-dom';
import http from '../http';
import { useTranslation } from 'react-i18next';
import { getErrorCode, getErrorMessage } from '../errorMessage';

const VerifyEmail = () => {
    const { t } = useTranslation();
    const { token } = useParams();
    const navigate = useNavigate();
    
    const [status, setStatus] = useState('loading');
    const [message, setMessage] = useState(t('verify_loading_message'));
    const [expired, setExpired] = useState(false); // VERIFY_LINK_EXPIRED: offer a new link

    const hasAttempted = useRef(false);

    useEffect(() => {
        const verifyAccount = async () => {
            if (hasAttempted.current) return;
            hasAttempted.current = true;

            try {
                await http.get(`verify/${token}`);
                setStatus('success');
                setMessage(t('verify_success_message'));
            } catch (err) {
                setStatus('error');
                setExpired(getErrorCode(err) === 'VERIFY_LINK_EXPIRED');
                setMessage(getErrorMessage(err, t, 'verify_error_message'));
            }
        };

        verifyAccount();
    }, [token, t]);

    return (
        <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '80vh' }}>
            <div style={{ textAlign: 'center', padding: '40px', backgroundColor: 'var(--surface)', borderRadius: '10px', boxShadow: '0 4px 12px var(--shadow-md)', maxWidth: '500px' }}>
                {status === 'loading' && (
                    <>
                        <h2 style={{ color: 'var(--link)' }}>{t('verify_loading_title')}</h2>
                        <p>{message}</p>
                    </>
                )}

                {status === 'success' && (
                    <>
                        <h2 style={{ color: 'var(--success-accent)' }}>{t('verify_success_title')}</h2>
                        <p style={{ color: 'var(--text-secondary)', marginBottom: '20px' }}>{message}</p>
                        <button 
                            onClick={() => navigate('/login')} 
                            style={{ padding: '10px 20px', backgroundColor: 'var(--brand)', color: 'var(--text-on-primary)', border: 'none', borderRadius: '5px', cursor: 'pointer', fontWeight: 'bold', fontSize: '16px' }}
                        >
                            {t('verify_back_to_login')}
                        </button>
                    </>
                )}

                {status === 'error' && (
                    <>
                        <h2 style={{ color: 'var(--danger-accent)' }}>{t(expired ? 'verify_expired_title' : 'verify_error_title')}</h2>
                        <p style={{ color: 'var(--text-secondary)', marginBottom: '20px' }}>{message}</p>
                        {/* A lost or expired link: a new one by email (the old link stops working) */}
                        <p style={{ marginBottom: '20px' }}>
                            {t('login_resend_prompt')} <Link to="/resend-verification" style={{ color: 'var(--link)', fontWeight: 'bold' }}>{t('login_resend_link')}</Link>
                        </p>
                        <button 
                            onClick={() => navigate('/register')} 
                            style={{ padding: '10px 20px', backgroundColor: 'var(--grey)', color: 'var(--text-on-primary)', border: 'none', borderRadius: '5px', cursor: 'pointer', fontWeight: 'bold' }}
                        >
                            {t('verify_back_to_register')}
                        </button>
                    </>
                )}
            </div>
        </div>
    );
};

export default VerifyEmail;