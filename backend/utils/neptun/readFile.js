const multer = require('multer');
const { parseCsv, CsvError, MAX_BYTES } = require('./parse');
const { parseXlsx, isZip, isOldExcel } = require('./parseXlsx');
const sendError = require('../sendError');
const { sendValidationErrors } = sendError;

// An uploaded import file, CSV or .xlsx (user management Group 1: the roster). What the file IS
// decides, not its name: an .xlsx is a ZIP ("PK"), the old .xls is refused, anything else is read
// as CSV text (which must be UTF-8). The size is checked before anything is read.
// Both give the same shape, { format, header, rows: [{ rowNumber, cells }] }, so the column
// mapping (columns.js) and every check after it are the same for both.

const MAX_MB = MAX_BYTES / 1024 / 1024;

/**
 * @param {Buffer} buffer
 * @returns {Promise<{ format: 'csv' | 'xlsx', header: string[], rows: Array, delimiter?: string }>}
 * @throws {CsvError} with a code (FILE_TOO_LARGE, EMPTY_FILE, NOT_UTF8, XLS_NOT_SUPPORTED, INVALID_XLSX, ...)
 */
const readImportFile = async (buffer) => {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new CsvError('EMPTY_FILE', 'The file is empty');
    if (buffer.length > MAX_BYTES) throw new CsvError('FILE_TOO_LARGE', `The file is larger than ${MAX_MB} MB`);
    if (isZip(buffer) || isOldExcel(buffer)) return { format: 'xlsx', ...(await parseXlsx(buffer)) };
    return { format: 'csv', ...parseCsv(buffer) };
};

// The upload itself: one file in the field "file", in memory, refused above MAX_BYTES while it is
// still arriving (multer stops reading), so a large file never reaches the parser.
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_BYTES, files: 1 } });
const receiveImportFile = (req, res, next) => upload.single('file')(req, res, (err) => {
    if (err && err.code === 'LIMIT_FILE_SIZE') {
        return sendValidationErrors(res, [{ field: 'file', code: 'FILE_TOO_LARGE', message: `The file is larger than ${MAX_MB} MB`, params: { max: MAX_MB } }]);
    }
    if (err) return sendError(res, 400, 'INVALID_FILE', 'Upload one CSV or .xlsx file in the field "file"', { field: 'file' });
    if (!req.file) return sendError(res, 400, 'NO_FILE', 'Choose a CSV or .xlsx file', { field: 'file' });
    return next();
});

module.exports = { readImportFile, receiveImportFile, MAX_MB };
