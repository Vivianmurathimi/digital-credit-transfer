import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import http from '../../http';
import { getErrorMessage } from '../../errorMessage';
import { formatDateTime } from '../../dates';
import { programmeName } from '../../programmeName';
import { card, input, label, smallButton } from './adminStyles';
import ConfirmModal from '../ConfirmModal';

// Requests for access (user management Group 1): people not on the student list ask to be added
// (sent while logged out). The menu badge counts the open ones.
//   Approve: they go on the list for the current semester, with the same checks as adding by hand
//   (an existing student's email is never changed: then it is refused and the request stays open);
//   an email tells them they can register (or that they can once the period opens).
//   Reject: a reason is required and is emailed to them.
// The hints say when the Neptun code is already on the list, or an account exists.

export const STATUSES = ['open', 'approved', 'rejected'];
export const REASON_MAX = 300; // the server's limit (routes/adminRoster.js)

const AccessRequests = ({ onChange = () => {} }) => {
    const { t, i18n } = useTranslation();
    const language = i18n.resolvedLanguage || i18n.language;
    const [status, setStatus] = useState('open');
    const [requests, setRequests] = useState(null);
    const [approving, setApproving] = useState(null);
    const [rejecting, setRejecting] = useState(null); // request id with the reason box open
    const [reason, setReason] = useState('');
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [busy, setBusy] = useState(false);

    const load = useCallback(async (which) => {
        try {
            const data = await http.get('admin/access-requests', { searchParams: { status: which } }).json();
            setRequests(data.requests);
        } catch (err) { setError(getErrorMessage(err, t, 'access_requests_load_failed')); }
    }, [t]);
    useEffect(() => { load(status); }, [load, status]);

    const decided = async (text) => {
        setNotice(text);
        await load(status);
        onChange();
    };
    const approve = async () => {
        const request = approving;
        setBusy(true);
        setError('');
        try {
            await http.post(`admin/access-requests/${request.id}/approve`).json();
            setApproving(null);
            await decided(t('access_requests_approved_done', { name: request.name }));
        } catch (err) {
            setApproving(null);
            setError(getErrorMessage(err, t, 'access_requests_action_failed'));
        } finally { setBusy(false); }
    };
    const reject = async (request) => {
        setError('');
        if (!reason.trim()) { setError(t('errors.REASON_REQUIRED')); return; }
        setBusy(true);
        try {
            await http.post(`admin/access-requests/${request.id}/reject`, { json: { reason } }).json();
            setRejecting(null);
            setReason('');
            await decided(t('access_requests_rejected_done', { name: request.name }));
        } catch (err) { setError(getErrorMessage(err, t, 'access_requests_action_failed')); }
        finally { setBusy(false); }
    };

    const hints = (r) => [
        r.already_on_programme && t('access_requests_hint_on_programme'),
        !r.already_on_programme && r.neptun_on_roster && t('access_requests_hint_on_roster'),
        r.account_exists && t('access_requests_hint_account'),
        r.programme.status === 'hidden' && t('access_requests_hint_hidden'),
    ].filter(Boolean);

    return (
        <section aria-labelledby="access-requests-title" style={card}>
            <h2 id="access-requests-title" style={{ marginTop: 0, color: 'var(--heading)' }}>{t('access_requests_title')}</h2>
            <p style={{ color: 'var(--text-muted)', marginTop: 0 }}>{t('access_requests_intro')}</p>
            <div role="group" aria-label={t('access_requests_filter_label')} style={{ marginBottom: '12px' }}>
                {STATUSES.map((s) => (
                    <button key={s} type="button" aria-pressed={status === s} onClick={() => { setStatus(s); setNotice(''); setError(''); setRejecting(null); }}
                        style={{ ...smallButton(), ...(status === s ? { backgroundColor: 'var(--brand)', color: 'var(--text-on-primary)', border: 'none' } : {}) }}>
                        {t(`access_requests_status_${s}`)}
                    </button>
                ))}
            </div>
            {error && <p role="alert" style={{ color: 'var(--error-text)' }}>{error}</p>}
            {notice && <p role="status" style={{ color: 'var(--success-text)', fontWeight: 'bold' }}>{notice}</p>}

            {requests && requests.length === 0 && <p style={{ color: 'var(--text-muted)' }}>{t(`access_requests_none_${status}`)}</p>}
            {requests && requests.length > 0 && (
                <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
                    {requests.map((r) => (
                        <li key={r.id} style={{ border: '1px solid var(--border-subtle)', borderRadius: '6px', padding: '10px', marginBottom: '10px', backgroundColor: 'var(--surface)' }}>
                            <p style={{ margin: 0 }}><strong>{r.name}</strong> – {r.neptun_code} – {r.email}</p>
                            <p style={{ margin: '4px 0 0', fontSize: '14px' }}>{t('access_requests_programme', { programme: `${r.programme.code} – ${programmeName(r.programme, i18n)}` })}</p>
                            <p style={{ margin: '4px 0 0', fontSize: '13px', color: 'var(--text-muted)' }}>{t('access_requests_sent', { date: formatDateTime(r.created_at, language) })}</p>
                            {r.message && <p style={{ margin: '6px 0 0', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: '14px' }}><em>{t('access_requests_message')}</em> {r.message}</p>}
                            {hints(r).length > 0 && (
                                <ul style={{ margin: '6px 0 0', paddingLeft: '18px', fontSize: '13px', color: 'var(--warning-text)' }}>
                                    {hints(r).map((h) => <li key={h}>{h}</li>)}
                                </ul>
                            )}
                            {r.status !== 'open' && (
                                <p style={{ margin: '6px 0 0', fontSize: '13px' }}>
                                    {t('access_requests_decided', { status: t(`access_requests_status_${r.status}`), date: formatDateTime(r.decided_at, language), name: r.decided_by_name || '—' })}
                                    {r.reject_reason && <><br />{t('access_requests_reason', { reason: r.reject_reason })}</>}
                                </p>
                            )}
                            {r.status === 'open' && (rejecting === r.id ? (
                                <div style={{ marginTop: '8px' }}>
                                    <label htmlFor={`reject-reason-${r.id}`} style={label}>{t('access_requests_reason_label')}</label>
                                    <textarea id={`reject-reason-${r.id}`} value={reason} maxLength={REASON_MAX} rows={3} onChange={(e) => setReason(e.target.value)} style={{ ...input, resize: 'vertical' }} />
                                    <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{t('access_requests_reason_hint', { max: REASON_MAX })}</div>
                                    <div style={{ marginTop: '6px' }}>
                                        <button type="button" disabled={busy} style={smallButton(true)} onClick={() => reject(r)}>{t('access_requests_reject_confirm')}</button>
                                        <button type="button" disabled={busy} style={smallButton()} onClick={() => { setRejecting(null); setReason(''); }}>{t('confirm_cancel')}</button>
                                    </div>
                                </div>
                            ) : (
                                <div style={{ marginTop: '8px' }}>
                                    <button type="button" disabled={busy} style={smallButton()} onClick={() => setApproving(r)} aria-label={t('access_requests_approve_label', { name: r.name })}>{t('access_requests_approve')}</button>
                                    <button type="button" disabled={busy} style={smallButton(true)} onClick={() => { setRejecting(r.id); setReason(''); setError(''); }} aria-label={t('access_requests_reject_label', { name: r.name })}>{t('access_requests_reject')}</button>
                                </div>
                            ))}
                        </li>
                    ))}
                </ul>
            )}
            {approving && (
                <ConfirmModal title={t('access_requests_approve')} busy={busy} confirmLabel={t('access_requests_approve')}
                    text={t('access_requests_approve_confirm', { name: approving.name, neptun: approving.neptun_code, programme: programmeName(approving.programme, i18n) })}
                    onConfirm={approve} onCancel={() => setApproving(null)} />
            )}
        </section>
    );
};

export default AccessRequests;
