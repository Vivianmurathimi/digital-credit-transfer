import i18n from './i18n';
import http from './http';

// The installation's institution: backend .env INSTITUTION_SHORT_NAME and INSTITUTION_ARTICLE_HU,
// read from the public GET /api/settings/institution before the app is shown (index.js).
// The texts hold {{institution}} and, in Hungarian, {{institutionArticle}} ("a" or "az" before the
// name). i18next fills them in from defaultVariables, which it reads at every t() call.
let loaded = false;

const setTitle = () => {
    if (loaded) document.title = i18n.t('app_title');
};

export const applyInstitution = ({ shortName, articleHu }) => {
    i18n.options.interpolation.defaultVariables = { institution: shortName, institutionArticle: articleHu };
    loaded = true;
    setTitle();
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
