import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import http from '../../http';
import { getErrorMessage, getFieldErrors } from '../../errorMessage';
import { formatDateTime } from '../../dates';
import { programmeName } from '../../programmeName';
import { banner, card, input, label, smallButton, td, th } from './adminStyles';
import ConfirmModal from '../ConfirmModal';

// Students (user management Group 1; it replaces "fix a student's programme"). A student's
// programmes are their rows on the student list (the roster):
//   - Search by name, email or Neptun code: registered students and students only on the list.
//   - Each programme row says whether it is on the current semester's list (then the student may
//     apply for it), and how many open applications they have there.
//   - Take a row off this semester's list, or remove the programme row: each with a confirmation.
//     Their applications stay as they are, and their account is never touched.
//   - Add a student (who came in person), or another programme of a student, by hand: the same
//     checks as the import, stamped with the current semester. An existing student's email is never
//     changed here (only the Neptun import does that).
//   - Registered students: the earlier programme changes (from before the list) are still listed.

const EMPTY_FORM = { neptun_code: '', name: '', email: '', programme_id: '' };
const MIN_SEARCH = 2;
// The server's field names -> this form's
const FORM_FIELDS = ['neptun_code', 'name', 'email', 'programme_id'];

const RosterStudents = ({ onChange = () => {} }) => {
    const { t, i18n } = useTranslation();
    const language = i18n.resolvedLanguage || i18n.language;
    const [query, setQuery] = useState('');
    const [result, setResult] = useState(null); // { students, currentSemester }
    const [programmes, setProgrammes] = useState([]);
    const [history, setHistory] = useState({}); // user id -> earlier programme changes
    const [confirm, setConfirm] = useState(null); // { kind: 'unstamp' | 'remove', student, row }
    const [form, setForm] = useState(EMPTY_FORM);
    const [formErrors, setFormErrors] = useState({});
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [busy, setBusy] = useState(false);
    const formRef = useRef(null);

    useEffect(() => {
        http.get('admin/programmes').json().then((data) => setProgrammes(data.programmes || [])).catch(() => setProgrammes([]));
    }, []);

    const search = useCallback(async (text) => {
        const q = text.trim();
        if (q.length < MIN_SEARCH) { setError(t('errors.INVALID_SEARCH')); return; }
        try {
            const data = await http.get('admin/students', { searchParams: { q } }).json();
            setResult({ students: data.students, currentSemester: data.currentSemester });
            setHistory({});
        } catch (err) { setError(getErrorMessage(err, t, 'students_search_failed')); }
    }, [t]);
    const submitSearch = (e) => { e.preventDefault(); setError(''); setNotice(''); search(query); };

    const showHistory = async (student) => {
        try {
            const data = await http.get(`admin/students/${student.user_id}/programme-changes`).json();
            setHistory((prev) => ({ ...prev, [student.user_id]: data.changes }));
        } catch (err) { setError(getErrorMessage(err, t, 'students_history_failed')); }
    };

    const runAction = async () => {
        const { kind, student, row } = confirm;
        setBusy(true);
        setError('');
        try {
            if (kind === 'unstamp') await http.post(`admin/roster/${row.roster_id}/unstamp`).json();
            else await http.delete(`admin/roster/${row.roster_id}`).json();
            setNotice(t(kind === 'unstamp' ? 'roster_unstamped_done' : 'roster_removed_done', { name: student.name, programme: programmeName(row, i18n) }));
            setConfirm(null);
            await search(query);
            onChange();
        } catch (err) {
            setConfirm(null);
            setError(getErrorMessage(err, t, 'roster_action_failed'));
        } finally { setBusy(false); }
    };

    // "Add a programme" on a student: the form below, with their Neptun code, name and email
    const addProgrammeFor = (student) => {
        setForm({ neptun_code: student.neptun_code, name: student.name, email: student.email, programme_id: '' });
        setFormErrors({});
        setNotice('');
        formRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
        formRef.current?.querySelector('select')?.focus();
    };
    const setField = (field) => (e) => { setForm((prev) => ({ ...prev, [field]: e.target.value })); setFormErrors((prev) => ({ ...prev, [field]: '' })); };
    const addStudent = async (e) => {
        e.preventDefault();
        setError('');
        setNotice('');
        setFormErrors({});
        setBusy(true);
        try {
            const data = await http.post('admin/roster/students', { json: { ...form, programme_id: Number(form.programme_id) || null } }).json();
            const programme = programmes.find((p) => p.id === data.student.programme_id);
            setNotice(t(`roster_add_${data.outcome}`, { name: data.student.name, programme: programme ? programmeName(programme, i18n) : '' }));
            setForm(EMPTY_FORM);
            setQuery(data.student.neptun_code);
            await search(data.student.neptun_code);
            onChange();
        } catch (err) {
            const byField = getFieldErrors(err, t);
            const mine = Object.fromEntries(Object.entries(byField).filter(([field]) => FORM_FIELDS.includes(field)));
            if (Object.keys(mine).length > 0) setFormErrors(mine);
            else setError(getErrorMessage(err, t, 'roster_add_failed'));
        } finally { setBusy(false); }
    };

    const current = result?.currentSemester;
    const rowState = (row) => {
        if (row.current) return t('roster_on_current', { semester: current?.name || '' });
        if (row.last_seen_semester_name) return t('roster_last_seen', { semester: row.last_seen_semester_name });
        return t('roster_never_stamped');
    };
    const confirmText = confirm && [
        t(confirm.kind === 'unstamp' ? 'roster_confirm_unstamp' : 'roster_confirm_remove', {
            name: confirm.student.name, programme: programmeName(confirm.row, i18n), semester: current?.name || '',
        }),
        confirm.row.open_count > 0 ? t('roster_confirm_open', { count: confirm.row.open_count }) : '',
        t('roster_confirm_account'),
    ].filter(Boolean).join('\n\n');
    const fieldError = (field) => (formErrors[field] ? <div id={`roster-add-${field}-error`} style={{ color: 'var(--error-text)', fontSize: '13px', marginTop: '4px', fontWeight: 'bold' }}>{formErrors[field]}</div> : null);
    const fieldProps = (field) => ({ id: `roster-add-${field}`, 'aria-invalid': !!formErrors[field], 'aria-describedby': formErrors[field] ? `roster-add-${field}-error` : undefined });

    return (
        <section aria-labelledby="students-title" style={card}>
            <h2 id="students-title" style={{ marginTop: 0, color: 'var(--heading)' }}>{t('students_title')}</h2>
            <p style={{ color: 'var(--text-muted)', marginTop: 0 }}>{t('students_intro')}</p>
            <form onSubmit={submitSearch} role="search" style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', marginBottom: '15px' }}>
                <label htmlFor="students-q" style={{ position: 'absolute', left: '-9999px' }}>{t('students_search_label')}</label>
                <input id="students-q" type="search" value={query} maxLength={100} onChange={(e) => setQuery(e.target.value)} placeholder={t('students_search_label')}
                    style={{ ...input, flex: '1 1 240px', width: 'auto' }} />
                <button type="submit" style={{ ...smallButton(), padding: '9px 16px', backgroundColor: 'var(--brand)', color: 'var(--text-on-primary)', border: 'none' }}>{t('students_search_button')}</button>
            </form>
            {error && <p role="alert" style={{ color: 'var(--error-text)' }}>{error}</p>}
            {notice && <p role="status" style={{ color: 'var(--success-text)', fontWeight: 'bold' }}>{notice}</p>}

            {result && (result.students.length === 0 ? <p style={{ color: 'var(--text-muted)' }}>{t('students_none_found')}</p> : (
                <div style={{ overflowX: 'auto' }}>
                    <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                        <thead>
                            <tr>
                                <th style={th}>{t('staff_name_column')}</th>
                                <th style={th}>{t('students_neptun_column')}</th>
                                <th style={th}>{t('students_programmes_column')}</th>
                                <th style={th}>{t('students_actions_column')}</th>
                            </tr>
                        </thead>
                        <tbody>
                            {result.students.map((student) => (
                                <React.Fragment key={student.neptun_code}>
                                    <tr>
                                        <td style={td}>
                                            <strong>{student.name}</strong>
                                            <div style={{ fontSize: '13px' }}>{student.email}</div>
                                            <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{t(student.registered ? 'students_registered' : 'students_not_registered')}</div>
                                        </td>
                                        <td style={td}>{student.neptun_code}</td>
                                        <td style={td}>
                                            {student.programmes.length === 0 ? <span style={{ color: 'var(--text-muted)' }}>{t('roster_no_programmes')}</span> : (
                                                <ul style={{ margin: 0, paddingLeft: 0, listStyle: 'none' }}>
                                                    {student.programmes.map((row) => (
                                                        <li key={row.roster_id} style={{ marginBottom: '8px' }}>
                                                            <strong>{row.code} – {programmeName(row, i18n)}</strong>
                                                            {row.status === 'hidden' && ` (${t('catalogue_status_hidden')})`}
                                                            <div style={{ fontSize: '12px', color: row.current ? 'var(--success-text)' : 'var(--text-muted)' }}>{rowState(row)}</div>
                                                            {row.open_count > 0 && <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{t('roster_open_applications', { count: row.open_count })}</div>}
                                                            <div style={{ marginTop: '4px' }}>
                                                                {row.current && (
                                                                    <button type="button" style={smallButton()} onClick={() => setConfirm({ kind: 'unstamp', student, row })}
                                                                        aria-label={t('roster_unstamp_label', { programme: programmeName(row, i18n), name: student.name })}>
                                                                        {t('roster_unstamp_button')}
                                                                    </button>
                                                                )}
                                                                <button type="button" style={smallButton(true)} onClick={() => setConfirm({ kind: 'remove', student, row })}
                                                                    aria-label={t('roster_remove_label', { programme: programmeName(row, i18n), name: student.name })}>
                                                                    {t('roster_remove_button')}
                                                                </button>
                                                            </div>
                                                        </li>
                                                    ))}
                                                </ul>
                                            )}
                                        </td>
                                        <td style={td}>
                                            <button type="button" style={smallButton()} onClick={() => addProgrammeFor(student)}>{t('roster_add_programme_button')}</button>
                                            {student.registered && (
                                                <button type="button" style={{ ...smallButton(), color: 'var(--link)' }} onClick={() => showHistory(student)}>{t('students_history_button')}</button>
                                            )}
                                        </td>
                                    </tr>
                                    {student.registered && history[student.user_id] && (
                                        <tr>
                                            <td colSpan="4" style={{ ...td, backgroundColor: 'var(--surface-2)' }}>
                                                {history[student.user_id].length === 0 ? t('students_history_empty') : (
                                                    <ul style={{ margin: 0, paddingLeft: '18px' }}>
                                                        {history[student.user_id].map((c) => (
                                                            <li key={c.id}>
                                                                {t('students_history_line', {
                                                                    date: formatDateTime(c.changed_at, language),
                                                                    from: c.old_programme ? programmeName(c.old_programme, i18n) : '—',
                                                                    to: programmeName(c.new_programme, i18n),
                                                                    name: c.changed_by_name || t('reviewer_decided_by_admin'),
                                                                    count: c.withdrawn_count,
                                                                })}
                                                            </li>
                                                        ))}
                                                    </ul>
                                                )}
                                            </td>
                                        </tr>
                                    )}
                                </React.Fragment>
                            ))}
                        </tbody>
                    </table>
                </div>
            ))}

            {/* By hand: a student who came in person, or another programme of a student */}
            <form ref={formRef} onSubmit={addStudent} aria-labelledby="roster-add-title" style={{ marginTop: '20px', paddingTop: '15px', borderTop: '1px solid var(--border-subtle)' }} noValidate>
                <h3 id="roster-add-title" style={{ margin: '0 0 4px', color: 'var(--heading)' }}>{t('roster_add_title')}</h3>
                <p style={{ margin: '0 0 10px', fontSize: '13px', color: 'var(--text-muted)' }}>{t('roster_add_intro')}</p>
                <div style={banner('info')}>{t('roster_add_email_rule')}</div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '12px' }}>
                    <div>
                        <label htmlFor="roster-add-neptun_code" style={label}>{t('register_neptun')}</label>
                        <input {...fieldProps('neptun_code')} value={form.neptun_code} maxLength={6} required autoComplete="off" spellCheck={false}
                            onChange={(e) => { setForm((prev) => ({ ...prev, neptun_code: e.target.value.replace(/\s/g, '').toUpperCase() })); setFormErrors((prev) => ({ ...prev, neptun_code: '' })); }}
                            style={{ ...input, textTransform: 'uppercase', letterSpacing: '2px' }} />
                        {fieldError('neptun_code')}
                    </div>
                    <div>
                        <label htmlFor="roster-add-name" style={label}>{t('request_access_name')}</label>
                        <input {...fieldProps('name')} value={form.name} maxLength={200} required onChange={setField('name')} style={input} />
                        {fieldError('name')}
                    </div>
                    <div>
                        <label htmlFor="roster-add-email" style={label}>{t('register_email')}</label>
                        <input {...fieldProps('email')} type="email" value={form.email} required onChange={setField('email')} style={input} />
                        {fieldError('email')}
                    </div>
                    <div>
                        <label htmlFor="roster-add-programme_id" style={label}>{t('request_access_programme')}</label>
                        <select {...fieldProps('programme_id')} value={form.programme_id} required onChange={setField('programme_id')} style={input}>
                            <option value="">{t('request_access_programme_choose')}</option>
                            {programmes.filter((p) => p.status === 'active').map((p) => <option key={p.id} value={p.id}>{p.code} – {programmeName(p, i18n)}</option>)}
                        </select>
                        {fieldError('programme_id')}
                    </div>
                </div>
                <button type="submit" disabled={busy} style={{ ...smallButton(), marginTop: '12px', padding: '9px 14px', backgroundColor: 'var(--brand)', color: 'var(--text-on-primary)', border: 'none' }}>{t('roster_add_button')}</button>
            </form>

            {confirm && (
                <ConfirmModal
                    title={t(confirm.kind === 'unstamp' ? 'roster_unstamp_button' : 'roster_remove_button')}
                    text={confirmText} danger={confirm.kind === 'remove'} busy={busy}
                    confirmLabel={t(confirm.kind === 'unstamp' ? 'roster_unstamp_button' : 'roster_remove_button')}
                    onConfirm={runAction} onCancel={() => setConfirm(null)}
                />
            )}
        </section>
    );
};

export default RosterStudents;
