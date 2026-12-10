import i18n from './i18n';

/**
 * Turns a failed request into a message in the user's language.
 *
 * The backend answers errors as { error: 'English text', code: 'MACHINE_CODE' }.
 * ky reads that body onto err.data, also for file downloads (.blob()).
 * 1. Known code    -> the translated errors.<CODE> text
 * 2. Timed out     -> the page's own fallback text (the server is slow, not unreachable)
 * 3. No answer     -> "Cannot connect to server" (backend down or offline)
 * 4. Anything else -> the page's own fallback text
 */
export const getErrorMessage = (err, t, fallbackKey) => {
    const code = getErrorCode(err);
    if (code && i18n.exists(`errors.${code}`)) return t(`errors.${code}`);
    if (err?.name === 'TimeoutError') return t(fallbackKey);
    if (err && !err.response) return t('errors.network_error');
    return t(fallbackKey);
};

/**
 * Server errors that belong to single form fields, translated:
 *   { 'fulfilled_courses[1].credits': 'Credits must be …', 'institutions[0].country': '…' }
 * Read from the optional `errors` list ({ field, code, error, params }) or, if there is none,
 * from the top-level `field`. A known code is translated (with its params, e.g. { max: 60 });
 * otherwise the server's English text is used. Only the first message per field is kept.
 * The form decides where each path goes; paths it doesn't know belong in the top message.
 */
export const getFieldErrors = (err, t) => {
    const data = err?.data;
    const list = Array.isArray(data?.errors)
        ? data.errors
        : (data?.field ? [{ field: data.field, code: data.code, error: data.error }] : []);
    const result = {};
    for (const item of list) {
        if (!item || typeof item.field !== 'string' || item.field in result) continue;
        result[item.field] = item.code && i18n.exists(`errors.${item.code}`)
            ? t(`errors.${item.code}`, item.params || {})
            : (item.error || '');
    }
    return result;
};

// The machine code alone, for pages that react to a specific error
export const getErrorCode = (err) => err?.data?.code || null;
