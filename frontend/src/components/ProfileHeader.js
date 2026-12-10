import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import http from '../http';
import { programmeName } from '../programmeName';

// The logged-in student's own details in the dashboard top bar (read-only: name and programmes come
// from the student list, user management Group 1). Each programme says when it isn't open to new
// applications this semester. Shows nothing for other roles for now.
// Loaded fresh every time the dashboard opens; nothing is cached, so a new login
// in the same tab never sees the previous person's details.
const ProfileHeader = () => {
    const { t, i18n } = useTranslation();
    const [profile, setProfile] = useState(null);

    useEffect(() => {
        let active = true; // ignore an answer that arrives after the dashboard has closed
        http.get('me').json()
            .then((data) => { if (active) setProfile(data.user); })
            .catch((err) => console.error('Could not load profile', err)); // a 401 already logs out
        return () => { active = false; };
    }, []);

    if (!profile || profile.role !== 'student') return null;

    const row = { margin: 0, fontSize: '13px', color: 'var(--text-secondary)' };

    return (
        <section aria-label={t('profile_label')} style={{ textAlign: 'right', lineHeight: 1.4 }}>
            <p style={{ margin: 0, fontWeight: 'bold', color: 'var(--heading)' }}>{profile.name}</p>
            <p style={row}>{profile.email}</p>
            <p style={row}>{t('profile_neptun')}: <strong style={{ letterSpacing: '1px' }}>{profile.neptun_code}</strong></p>
            {(profile.programmes || []).length > 0 && (
                <p style={row}>
                    {t('profile_programmes')}:{' '}
                    {profile.programmes.map((p, i) => (
                        <React.Fragment key={p.code}>
                            {i > 0 && ', '}
                            <strong>{programmeName(p, i18n)}</strong>
                            {!p.canApply && <span> ({t('profile_programme_not_open')})</span>}
                        </React.Fragment>
                    ))}
                </p>
            )}
        </section>
    );
};

export default ProfileHeader;
