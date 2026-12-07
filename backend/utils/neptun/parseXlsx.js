const ExcelJS = require('exceljs');
const { CsvError, MAX_BYTES, MAX_ROWS } = require('./parse');

// An Excel (.xlsx) file for the roster import (user management Group 1), read into the same shape
// as the CSV reader: { header, rows: [{ rowNumber, cells }] }, so everything after it is the same.
//   - The size is checked BEFORE anything is unpacked: the file itself (MAX_BYTES), then what its
//     parts say they unpack to (MAX_UNPACKED_BYTES) and how many parts it has (MAX_PARTS).
//   - Only the FIRST sheet (in the order the tabs are shown) is read; other sheets are ignored.
//   - Cell values only: a formula is never read or worked out, only the value Excel saved with it
//     (empty when the file has none); images, charts, comments and styles are ignored.
//   - Empty rows are skipped; row numbers are the sheet's own (the header is the first non-empty row).
// The old binary .xls format is refused (save it as .xlsx or CSV).

// What an .xlsx may unpack to, and how many parts it may have. A real roster of MAX_ROWS rows is
// far below both; they stop a small file that unpacks to something huge.
const MAX_UNPACKED_BYTES = 10 * MAX_BYTES;
const MAX_PARTS = 1000;

const ZIP_LOCAL = 0x04034b50; // "PK\3\4": every .xlsx (a ZIP) starts with it
const ZIP_END = 0x06054b50; // the end-of-central-directory record
const ZIP_ENTRY = 0x02014b50; // one central directory entry
const OLE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]); // the old .xls

const isZip = (buffer) => buffer.length >= 4 && buffer.readUInt32LE(0) === ZIP_LOCAL;
const isOldExcel = (buffer) => buffer.length >= OLE.length && buffer.subarray(0, OLE.length).equals(OLE);

const notXlsx = () => new CsvError('INVALID_XLSX', 'The file is not a readable .xlsx file');

/**
 * What the ZIP's central directory says, without unpacking anything: the number of parts and their
 * unpacked size in total. ZIP64 (files over 4 GB) is refused: no roster needs it.
 * @returns {{ parts: number, unpackedBytes: number }}
 */
const zipContents = (buffer) => {
    const lowest = Math.max(0, buffer.length - 22 - 0xffff); // the record is in the last 64 KB + 22 bytes
    let end = -1;
    for (let at = buffer.length - 22; at >= lowest; at -= 1) {
        if (buffer.readUInt32LE(at) === ZIP_END) { end = at; break; }
    }
    if (end === -1) throw notXlsx();
    const parts = buffer.readUInt16LE(end + 10);
    const directorySize = buffer.readUInt32LE(end + 12);
    const directoryStart = buffer.readUInt32LE(end + 16);
    if (parts === 0xffff || directoryStart === 0xffffffff || directoryStart + directorySize > end) throw notXlsx();

    let at = directoryStart;
    let unpackedBytes = 0;
    for (let i = 0; i < parts; i += 1) {
        if (at + 46 > end || buffer.readUInt32LE(at) !== ZIP_ENTRY) throw notXlsx();
        const unpacked = buffer.readUInt32LE(at + 24);
        if (unpacked === 0xffffffff) throw notXlsx();
        unpackedBytes += unpacked;
        at += 46 + buffer.readUInt16LE(at + 28) + buffer.readUInt16LE(at + 30) + buffer.readUInt16LE(at + 32);
    }
    return { parts, unpackedBytes };
};

// One cell as text. Only values: a formula gives the value saved with it, never the formula.
const cellText = (value) => {
    if (value === null || value === undefined) return '';
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : value.toISOString().slice(0, 10);
    if (typeof value !== 'object') return String(value);
    if (Array.isArray(value.richText)) return value.richText.map((part) => part.text ?? '').join('');
    if ('formula' in value || 'sharedFormula' in value) return 'result' in value ? cellText(value.result) : '';
    if ('error' in value) return '';
    if ('text' in value) return cellText(value.text); // a link: its shown text (e.g. an email address)
    return '';
};

/**
 * @param {Buffer} buffer  the uploaded file
 * @returns {Promise<{ header: string[], rows: { rowNumber: number, cells: string[] }[] }>}
 * @throws {CsvError} EMPTY_FILE, FILE_TOO_LARGE, XLS_NOT_SUPPORTED, INVALID_XLSX, XLSX_TOO_LARGE,
 *   NO_SHEET, TOO_MANY_ROWS
 */
const parseXlsx = async (buffer) => {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new CsvError('EMPTY_FILE', 'The file is empty');
    if (buffer.length > MAX_BYTES) throw new CsvError('FILE_TOO_LARGE', `The file is larger than ${MAX_BYTES / 1024 / 1024} MB`);
    if (isOldExcel(buffer)) throw new CsvError('XLS_NOT_SUPPORTED', 'The old .xls format is not supported: save the file as .xlsx or CSV');
    if (!isZip(buffer)) throw notXlsx();
    const { parts, unpackedBytes } = zipContents(buffer);
    if (parts > MAX_PARTS || unpackedBytes > MAX_UNPACKED_BYTES) {
        throw new CsvError('XLSX_TOO_LARGE', 'The .xlsx file unpacks to too much data for a student list');
    }

    const workbook = new ExcelJS.Workbook();
    try {
        await workbook.xlsx.load(buffer);
    } catch {
        throw notXlsx();
    }
    const sheet = workbook.worksheets[0]; // in tab order
    if (!sheet) throw new CsvError('NO_SHEET', 'The .xlsx file has no sheet');

    const records = [];
    sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
        const cells = [];
        for (let column = 1; column <= row.cellCount; column += 1) cells.push(cellText(row.getCell(column).value));
        if (!cells.some((cell) => cell.trim() !== '')) return;
        if (records.length > MAX_ROWS) throw new CsvError('TOO_MANY_ROWS', `The file has more than ${MAX_ROWS} rows`);
        records.push({ rowNumber, cells });
    });
    if (records.length === 0) throw new CsvError('EMPTY_FILE', 'The file is empty');
    const [headerRecord, ...rows] = records;
    return { header: headerRecord.cells.map((h) => h.trim()), rows };
};

module.exports = { parseXlsx, zipContents, cellText, isZip, isOldExcel, MAX_UNPACKED_BYTES, MAX_PARTS };
