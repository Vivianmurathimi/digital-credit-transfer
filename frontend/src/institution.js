import i18n from './i18n';
import http, { API_PREFIX } from './http';

// The installation's institution: backend .env INSTITUTION_SHORT_NAME and INSTITUTION_ARTICLE_HU,
// read from the public GET /api/settings/institution before the app is shown (index.js).
// The texts hold {{institution}} and, in Hungarian, {{institutionArticle}} ("a" or "az" before the
// name). i18next fills them in from defaultVariables, which it reads at every t() call.
// The answer also says whether the backend has the institution's logo files (hasLogo, hasIcon);
// the files themselves come from the two public routes below.
let loaded = false;
let current = { shortName: '', hasLogo: false, hasIcon: false };

export const INSTITUTION_LOGO_URL = `${API_PREFIX}/settings/institution/logo`;
export const INSTITUTION_ICON_URL = `${API_PREFIX}/settings/institution/icon`;

// Whether the top bar can show the institution's logo, and its alt text (components/AppHeader.js)
export const hasInstitutionLogo = () => current.hasLogo;
export const institutionShortName = () => current.shortName;

// The tab shows the institution's symbol instead of the app's neutral icon (public/index.html).
// Switched only once the image has loaded, so a missing or broken file leaves the neutral icon.
const showInstitutionIcon = () => {
    const probe = new Image();
    probe.onload = () => {
        document.querySelectorAll('link[rel="icon"]').forEach((link) => link.remove());
        const link = document.createElement('link');
        link.rel = 'icon';
        link.href = INSTITUTION_ICON_URL;
        document.head.appendChild(link);
    };
    probe.src = INSTITUTION_ICON_URL;
};

const setTitle = () => {
    if (loaded) document.title = i18n.t('app_title');
};

export const applyInstitution = ({ shortName, articleHu, hasLogo = false, hasIcon = false }) => {
    i18n.options.interpolation.defaultVariables = { institution: shortName, institutionArticle: articleHu };
    current = { shortName, hasLogo: hasLogo === true, hasIcon: hasIcon === true };
    loaded = true;
    setTitle();
    if (current.hasIcon) showInstitutionIcon();
};

// Throws when the server can't be reached or the answer is incomplete (index.js shows StartupError)
export const loadInstitution = async () => {
    const { institution } = await http.get('settings/institution').json();
    if (!institution || !institution.shortName || !institution.articleHu) {
        throw new Error('The institution is not configured');
    }
    applyInstitution(institution);
};

// The browser tab follows the chosen language
i18n.on('languageChanged', setTitle);
