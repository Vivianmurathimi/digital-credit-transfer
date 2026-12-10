import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import http from '../../http';
import { getErrorCode, getErrorMessage, getFieldErrors } from '../../errorMessage';
import { programmeName } from '../../programmeName';
import { banner, card, input, label, smallButton } from './adminStyles';
import ConfirmModal from '../ConfirmModal';

// The student list from Neptun (user management Group 1), on the same page as the course import.
//   1. The semester and the file (CSV or .xlsx; one file may hold several programmes).
//   2. Each programme of the file is matched to an existing one by the same rules as the course
//      import. One that is ambiguous or unknown stops here: the admin picks the existing programme
//      it means (its code is remembered for the next import) or skips its rows. Nothing is created.
//   3. The preview, grouped by programme: new students, changed names or emails, the ones seen
//      again, and the rows that can't go in (with why); the registered students whose login email
//      will change (Neptun wins; they get a notice at the new address). Nothing is saved yet.
//   4. Confirm: the server works everything out again and saves it in one step. It never deletes
//      a row of the list and never deactivates an account.

const primaryButton = (disabled) => ({
    ...smallButton(), padding: '9px 14px', backgroundColor: 'var(--brand)', color: 'var(--text-on-primary)', border: 'none',
    ...(disabled ? { opacity: 0.6, cursor: 'not-allowed' } : {}),
});

const List = ({ title, items, render, empty }) => (
    <div style={{ marginTop: '10px' }}>
        <h5 style={{ margin: '0 0 4px', fontSize: '14px' }}>{title} ({items.length})</h5>
        {items.length === 0 ? <p style={{ margin: 0, color: 'var(--text-muted)', fontSize: '13px' }}>{empty}</p> : (
            <ul style={{ margin: 0, paddingLeft: '18px', maxHeight: '200px', overflowY: 'auto', fontSize: '14px' }}>{items.map(render)}</ul>
        )}
    </div>
);

const RosterImport = ({ semesters, onImported = () => {} }) => {
    const { t, i18n } = useTranslation();
    const choosable = semesters.filter((s) => s.status !== 'closed');
    const [semesterId, setSemesterId] = useState('');
    const [programmes, setProgrammes] = useState([]);
    const [file, setFile] = useState(null);
    const [fileKey, setFileKey] = useState(0); // a new key empties the file input
    const [preview, setPreview] = useState(null);
    const [answers, setAnswers] = useState({}); // { [code]: { id } | 'skip' }
    const [picked, setPicked] = useState({}); // { [code]: programme id chosen in the list, not sent yet }
    const [confirming, setConfirming] = useState(false);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [busy, setBusy] = useState(false);

    const loadProgrammes = useCallback(async () => {
        try { setProgrammes((await http.get('admin/programmes').json()).programmes); } catch (err) { setError(getErrorMessage(err, t, 'catalogue_load_failed')); }
    }, [t]);
    useEffect(() => { loadProgrammes(); }, [loadProgrammes]);

    const programmeLabel = (p) => (p ? `${p.code} – ${programmeName(p, i18n)}` : '');
    const programmeById = (id) => programmes.find((p) => p.id === id);
    const reset = () => { setFile(null); setFileKey((k) => k + 1); setPreview(null); setAnswers({}); setPicked({}); };

    // A file that can't be read, or a refusal: the field error carries numbers (e.g. the size limit)
    const showError = (err, fallback) => {
        const code = getErrorCode(err);
        const data = err?.data || err?.response?.data;
        if (code === 'MISSING_COLUMNS' && Array.isArray(data?.columns)) {
            setError(t('roster_missing_columns', { columns: data.columns.map((c) => t(`roster_column_${c}`)).join(', ') }));
            return;
        }
        setError(getFieldErrors(err, t).file || getErrorMessage(err, t, fallback));
    };

    const formData = (extra = {}) => {
        const body = new FormData();
        body.append('file', file);
        body.append('semester_id', semesterId);
        Object.entries(extra).forEach(([key, value]) => body.append(key, value));
        return body;
    };
    const loadPreview = async (nextAnswers) => {
        const data = await http.post('admin/roster/preview', { body: formData({ answers: JSON.stringify(nextAnswers) }) }).json();
        setPreview(data.preview);
    };
    const runPreview = async (e) => {
        e.preventDefault();
        setError('');
        setNotice('');
        setPreview(null);
        setAnswers({});
        setPicked({});
        if (!semesterId) { setError(t('import_choose_semester')); return; }
        if (!file) { setError(t('roster_choose_file')); return; }
        setBusy(true);
        try { await loadPreview({}); } catch (err) { showError(err, 'import_preview_failed'); }
        finally { setBusy(false); }
    };
    const answer = async (code, value) => {
        const next = { ...answers, [code]: value };
        setError('');
        setBusy(true);
        try { await loadPreview(next); setAnswers(next); } catch (err) { showError(err, 'import_preview_failed'); }
        finally { setBusy(false); }
    };

    const confirm = async () => {
        setConfirming(false);
        setError('');
        setBusy(true);
        try {
            const { summary } = await http.post('admin/roster/import', { body: formData({ hash: preview.hash, answers: JSON.stringify(answers) }) }).json();
            setNotice([
                t('roster_done', summary),
                summary.aliasesSaved > 0 && t('import_done_aliases', { count: summary.aliasesSaved }),
                summary.emailsChanged > 0 && t('roster_done_emails', { count: summary.emailsChanged }),
            ].filter(Boolean).join(' '));
            reset();
            loadProgrammes();
            onImported();
        } catch (err) { showError(err, 'roster_import_failed'); }
        finally { setBusy(false); }
    };

    const rowError = (e) => {
        const reason = e.code === 'MISSING_VALUE' ? t('roster_error_MISSING_VALUE', { field: t(`roster_column_${e.field}`) }) : t(`roster_error_${e.code}`);
        return e.row ? t('import_error_row', { row: e.row, reason: e.neptun_code ? `${e.neptun_code}: ${reason}` : reason }) : `${e.neptun_code}: ${reason}`;
    };
    const semesterName = (choosable.find((s) => String(s.id) === String(semesterId)) || {}).name || '';
    const open = (preview && !preview.ready ? preview.programmes : []).filter((g) => !g.decision);

    return (
        <section aria-labelledby="roster-import-title" style={card}>
            <h2 id="roster-import-title" style={{ marginTop: 0, color: 'var(--heading)' }}>{t('roster_import_title')}</h2>
            <p style={{ color: 'var(--text-muted)', marginTop: 0 }}>{t('roster_import_intro')}</p>

            {/* 1. Semester and file */}
            <form onSubmit={runPreview} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px', alignItems: 'end' }}>
                <div>
                    <label htmlFor="roster-semester" style={label}>{t('import_semester_label')}</label>
                    <select id="roster-semester" value={semesterId} onChange={(e) => { setSemesterId(e.target.value); setPreview(null); }} style={input}>
                        <option value="">{t('import_semester_choose')}</option>
                        {choosable.map((s) => <option key={s.id} value={s.id}>{s.name} ({t(`semesters_status_${s.status}`)})</option>)}
                    </select>
                </div>
                <div>
                    <label htmlFor="roster-file" style={label}>{t('roster_file_label')}</label>
                    <input key={fileKey} id="roster-file" type="file" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                        onChange={(e) => { setFile(e.target.files[0] || null); setPreview(null); setAnswers({}); }} style={input} aria-describedby="roster-file-hint" />
                </div>
                <button type="submit" disabled={busy} style={primaryButton(busy)}>{t('import_preview_button')}</button>
            </form>
            <p id="roster-file-hint" style={{ fontSize: '13px', color: 'var(--text-muted)', margin: '6px 0 0' }}>{t('roster_file_hint')}</p>
            {error && <p role="alert" style={{ color: 'var(--error-text)' }}>{error}</p>}
            {notice && <p role="status" style={{ color: 'var(--success-text)', fontWeight: 'bold' }}>{notice}</p>}

            {/* 2. Programmes that need an answer */}
            {preview && !preview.ready && (
                <div role="group" aria-labelledby="roster-programmes-title" style={{ marginTop: '15px', padding: '12px', border: '2px solid var(--cue-needs-info-border)', borderRadius: '6px', backgroundColor: 'var(--cue-needs-info-bg)', color: 'var(--cue-needs-info-text)' }}>
                    <h3 id="roster-programmes-title" style={{ margin: '0 0 6px' }}>{t('roster_step_programmes')}</h3>
                    <p style={{ margin: '0 0 10px', fontSize: '13px' }}>{t('roster_programmes_hint')}</p>
                    {open.map((g) => {
                        const candidates = g.candidates || [];
                        const others = programmes.filter((p) => !candidates.some((c) => c.id === p.id));
                        const choice = picked[g.code] ?? (candidates[0] ? String(candidates[0].id) : '');
                        return (
                            <div key={g.code} style={{ marginBottom: '10px', paddingBottom: '10px', borderBottom: '1px solid var(--cue-needs-info-border)' }}>
                                <p style={{ margin: '0 0 6px', fontWeight: 'bold' }}>
                                    {t(`roster_kind_${g.kind}`, { code: g.code, name: g.name || '—', count: g.rows, rows: g.rowRanges })}
                                </p>
                                {candidates.length > 0 && (
                                    <p style={{ margin: '0 0 6px', fontSize: '13px' }}>
                                        {t('roster_candidates', { list: candidates.map((c) => `${programmeLabel(c)} (${c.reasons.map((r) => t(`import_reason_${r}`)).join(', ')})`).join('; ') })}
                                    </p>
                                )}
                                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' }}>
                                    <label htmlFor={`roster-map-${g.code}`} style={{ position: 'absolute', left: '-9999px' }}>{t('roster_map_label', { code: g.code })}</label>
                                    <select id={`roster-map-${g.code}`} value={choice} onChange={(e) => setPicked((prev) => ({ ...prev, [g.code]: e.target.value }))} style={{ padding: '5px', maxWidth: '100%' }}>
                                        <option value="">{t('import_programme_choose')}</option>
                                        {candidates.map((p) => <option key={p.id} value={p.id}>{programmeLabel(p)}</option>)}
                                        {others.map((p) => <option key={p.id} value={p.id}>{programmeLabel(p)}{p.status === 'hidden' ? ` (${t('catalogue_status_hidden')})` : ''}</option>)}
                                    </select>
                                    <button type="button" disabled={busy || !choice} style={smallButton()} onClick={() => answer(g.code, { id: Number(choice) })}>{t('roster_map_button')}</button>
                                    <button type="button" disabled={busy} style={smallButton(true)} onClick={() => answer(g.code, 'skip')}>{t('roster_skip_button')}</button>
                                </div>
                            </div>
                        );
                    })}
                    <p style={{ margin: 0, fontSize: '13px' }}>{t('import_nothing_saved')}</p>
                </div>
            )}

            {/* 3. The preview, grouped by programme */}
            {preview && preview.ready && (
                <div style={{ marginTop: '15px', padding: '12px', backgroundColor: 'var(--surface-2)', borderRadius: '6px' }}>
                    <p role="status" style={{ marginTop: 0, fontWeight: 'bold' }}>{t('roster_preview_summary', { ...preview.totals, rows: preview.rows, semester: semesterName })}</p>
                    <p style={{ marginTop: 0, color: 'var(--text-muted)' }}>{t('import_nothing_saved')}</p>

                    {preview.groups.map((group) => (
                        <div key={group.programme.id} style={{ border: '1px solid var(--border-subtle)', borderRadius: '6px', padding: '10px', marginBottom: '10px', backgroundColor: 'var(--surface)' }}>
                            <h4 style={{ margin: 0 }}>{programmeLabel(group.programme)}</h4>
                            {group.programme.status === 'hidden' && <p style={{ ...banner('warning'), margin: '6px 0 0' }}>{t('roster_programme_hidden')}</p>}
                            {group.fileCodes.filter((c) => c.decision === 'mapped').map((c) => (
                                <p key={c.code} style={{ margin: '4px 0 0', fontSize: '13px' }}>{t(c.aliasToSave ? 'roster_mapped_alias' : 'roster_mapped', { code: c.code, programme: group.programme.code })}</p>
                            ))}
                            <List title={t('roster_new_rows')} items={group.newRows} empty={t('import_none')}
                                render={(r) => <li key={r.neptun_code}>{r.neptun_code} – {r.name} ({r.email})</li>} />
                            <List title={t('roster_updated_rows')} items={group.updatedRows} empty={t('import_none')}
                                render={(r) => <li key={r.neptun_code}>{r.neptun_code}: {r.before.name} ({r.before.email}) → {r.name} ({r.email})</li>} />
                            <p style={{ margin: '8px 0 0', fontSize: '13px' }}>{t('roster_seen_again', { count: group.unchanged })}</p>
                            {group.errors.length > 0 && (
                                <List title={t('roster_refused_rows')} items={group.errors} empty={t('import_none')}
                                    render={(e) => <li key={`${e.row}-${e.neptun_code}`} style={{ color: 'var(--error-text)' }}>{rowError(e)}</li>} />
                            )}
                        </div>
                    ))}

                    {preview.accountChanges.length > 0 && (
                        <div style={banner('info')}>
                            <List title={t('roster_account_changes')} items={preview.accountChanges} empty={t('import_none')}
                                render={(c) => (
                                    <li key={c.userId}>
                                        {c.neptun_code}: {c.before.name} ({c.before.email}) → {c.after.name} ({c.after.email})
                                        {c.emailChanged ? ` – ${t('roster_account_notice')}` : ''}
                                    </li>
                                )} />
                        </div>
                    )}
                    {preview.otherRowsUpdated.length > 0 && (
                        <List title={t('roster_other_rows')} items={preview.otherRowsUpdated} empty={t('import_none')}
                            render={(r) => <li key={`${r.neptun_code}-${r.programme_id}`}>{r.neptun_code} – {programmeLabel(r.programme || programmeById(r.programme_id))}: {r.before.email} → {r.after.email}</li>} />
                    )}
                    {preview.skipped.length > 0 && (
                        <List title={t('roster_skipped')} items={preview.skipped} empty={t('import_none')}
                            render={(g) => <li key={g.code}>{t('roster_skipped_line', { code: g.code, count: g.rows, rows: g.rowRanges })}</li>} />
                    )}
                    <List title={t('import_errors_title')} items={preview.errors} empty={t('import_none')}
                        render={(e) => <li key={`${e.row}-${e.code}`} style={{ color: 'var(--error-text)' }}>{rowError(e)}</li>} />

                    <div style={{ marginTop: '12px' }}>
                        <button type="button" onClick={() => setConfirming(true)} disabled={busy} style={primaryButton(busy)}>{t('import_confirm_button')}</button>
                        <button type="button" onClick={() => { reset(); setNotice(t('import_cancelled')); }} disabled={busy} style={{ ...smallButton(), padding: '9px 14px', marginLeft: '6px' }}>{t('import_mismatch_cancel')}</button>
                    </div>
                </div>
            )}
            {confirming && (
                <ConfirmModal title={t('confirm_title')} text={t('roster_confirm', { ...preview.totals, semester: semesterName })} confirmLabel={t('import_confirm_button')}
                    busy={busy} onConfirm={confirm} onCancel={() => setConfirming(false)} />
            )}
        </section>
    );
};

export default RosterImport;
