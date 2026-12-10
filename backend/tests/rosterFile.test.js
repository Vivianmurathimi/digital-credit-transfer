/**
 * Reading a roster file, CSV or .xlsx (user management Group 1, step 3):   npm test
 *
 * No database: the files are made here (the .xlsx ones with exceljs) and only read.
 * - CSV and .xlsx with the same content give the same header and rows
 * - .xlsx: only the first sheet; cell values only (a formula gives its saved value, never the
 *   formula); images ignored; links give their text; empty rows skipped; the sheet's row numbers
 * - sizes are checked before anything is unpacked; the old .xls is refused
 * - the roster columns: Hungarian and English headers; a missing required column is named
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const { readImportFile } = require('../utils/neptun/readFile');
const { zipContents, MAX_UNPACKED_BYTES } = require('../utils/neptun/parseXlsx');
const { MAX_BYTES, MAX_ROWS } = require('../utils/neptun/parse');
const { ROSTER_COLUMNS, mapHeader, readRow } = require('../utils/neptun/columns');

const HEADER = ['Neptun kód', 'Név', 'E-mail', 'Szak kód', 'Szak név'];
const ROWS = [
    ['ABC123', 'Kiss Anna', 'anna@students.example', 'CIV', 'Építőmérnöki'],
    ['XYZ789', 'Nagy Béla', 'bela@students.example', 'MECH', 'Gépészmérnöki'],
];
// A 1×1 PNG, to put an image on a sheet
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

const csvOf = (rows) => Buffer.from(rows.map((r) => r.join(';')).join('\r\n'), 'utf8');
// A workbook built by `fill(workbook)`, as an .xlsx buffer
const xlsxOf = async (fill) => {
    const workbook = new ExcelJS.Workbook();
    await fill(workbook);
    return Buffer.from(await workbook.xlsx.writeBuffer());
};
const sheetWith = (rows) => (workbook) => { const sheet = workbook.addWorksheet('Hallgatók'); rows.forEach((r) => sheet.addRow(r)); return sheet; };
const refusal = async (buffer) => {
    try { await readImportFile(buffer); } catch (err) { return err.code; }
    return null;
};

test('CSV and .xlsx with the same content give the same header and rows', async () => {
    const fromCsv = await readImportFile(csvOf([HEADER, ...ROWS]));
    const fromXlsx = await readImportFile(await xlsxOf(sheetWith([HEADER, ...ROWS])));
    assert.equal(fromCsv.format, 'csv');
    assert.equal(fromXlsx.format, 'xlsx');
    assert.deepEqual(fromXlsx.header, fromCsv.header);
    assert.deepEqual(fromXlsx.rows, fromCsv.rows);
    assert.deepEqual(fromXlsx.rows.map((r) => r.rowNumber), [2, 3]);
});

test('.xlsx: only the first sheet, in tab order', async () => {
    const file = await xlsxOf((workbook) => {
        sheetWith([HEADER, ROWS[0]])(workbook);
        const second = workbook.addWorksheet('Other');
        second.addRow(HEADER);
        second.addRow(ROWS[1]);
    });
    const { rows } = await readImportFile(file);
    assert.deepEqual(rows.map((r) => r.cells[0]), ['ABC123'], 'the second sheet is not read');
});

test('.xlsx: cell values only: a formula gives its saved value, never the formula; images ignored', async () => {
    const file = await xlsxOf((workbook) => {
        const sheet = sheetWith([HEADER])(workbook);
        sheet.addRow([
            { formula: 'UPPER("abc123")', result: 'ABC123' }, // the saved value is read
            { richText: [{ text: 'Kiss ' }, { font: { bold: true }, text: 'Anna' }] },
            { text: 'anna@students.example', hyperlink: 'mailto:anna@students.example' },
            'CIV',
            { formula: 'CONCAT("Épí","tő")' }, // no saved value: empty, never the formula text
        ]);
        sheet.addRow([]); // empty rows are skipped
        sheet.addRow([123456, 'Szám Neptun', 'szam@students.example', 'CIV', '']);
        sheet.addImage(workbook.addImage({ buffer: PNG, extension: 'png' }), 'F2:G3');
    });
    const { rows } = await readImportFile(file);
    assert.deepEqual(rows[0].cells, ['ABC123', 'Kiss Anna', 'anna@students.example', 'CIV', '']);
    assert.ok(!rows[0].cells.some((cell) => /UPPER|CONCAT|=/.test(cell)), 'no formula text anywhere');
    assert.equal(rows.length, 2, 'the empty row is skipped');
    assert.equal(rows[1].rowNumber, 4, 'the sheet\'s own row number');
    assert.equal(rows[1].cells[0], '123456', 'a number cell as text');
});

test('sizes are checked before anything is read; the old .xls and broken files are refused', async () => {
    const big = Buffer.alloc(MAX_BYTES + 1, 0x41);
    assert.equal(await refusal(big), 'FILE_TOO_LARGE', 'a CSV over the limit');
    big.writeUInt32LE(0x04034b50, 0); // looks like an .xlsx: still refused by its size first
    assert.equal(await refusal(big), 'FILE_TOO_LARGE', 'an .xlsx over the limit');
    assert.equal(await refusal(Buffer.alloc(0)), 'EMPTY_FILE');

    // An .xlsx whose parts say they unpack to more than the limit: refused without unpacking
    const real = await xlsxOf(sheetWith([HEADER, ...ROWS]));
    assert.ok(zipContents(real).unpackedBytes < MAX_UNPACKED_BYTES);
    const bomb = Buffer.from(real);
    const directory = bomb.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])); // the first directory entry
    bomb.writeUInt32LE(MAX_UNPACKED_BYTES + 1, directory + 24);
    assert.equal(await refusal(bomb), 'XLSX_TOO_LARGE');

    const xls = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(512)]);
    assert.equal(await refusal(xls), 'XLS_NOT_SUPPORTED');
    assert.equal(await refusal(real.subarray(0, real.length - 30)), 'INVALID_XLSX', 'a cut-off .xlsx');
    assert.equal(await refusal(Buffer.from([0xff, 0xfe, 0x41])), 'NOT_UTF8', 'not an .xlsx: read as CSV, which must be UTF-8');
});

test('.xlsx with more rows than allowed is refused', async () => {
    const rows = Array.from({ length: MAX_ROWS + 1 }, (_, i) => [`R${String(i).padStart(5, '0')}`, 'N', 'n@students.example', 'CIV']);
    assert.equal(await refusal(await xlsxOf(sheetWith([HEADER, ...rows]))), 'TOO_MANY_ROWS');
    const allowed = Array.from({ length: MAX_ROWS }, (_, i) => [`R${String(i).padStart(5, '0')}`, 'N', 'n@students.example', 'CIV']);
    assert.equal((await readImportFile(await xlsxOf(sheetWith([HEADER, ...allowed])))).rows.length, MAX_ROWS, 'exactly the limit is fine');
});

test('the roster columns: Hungarian and English headers; a missing required column is named', () => {
    const hungarian = mapHeader(HEADER, ROSTER_COLUMNS);
    assert.deepEqual(hungarian.missing, []);
    assert.deepEqual(readRow(ROWS[0], hungarian.index, ROSTER_COLUMNS), {
        neptun_code: 'ABC123', name: 'Kiss Anna', email: 'anna@students.example', programme_code: 'CIV', programme_name: 'Építőmérnöki',
    });
    const english = mapHeader(['Email', 'Neptun code', 'Programme', 'Name'], ROSTER_COLUMNS);
    assert.deepEqual(english.missing, [], 'any order; the programme name is optional');
    assert.equal(readRow(['a@x.example', 'ABC123', 'CIV', 'A'], english.index, ROSTER_COLUMNS).programme_name, '');
    assert.deepEqual(mapHeader(['Neptun', 'Név'], ROSTER_COLUMNS).missing, ['email', 'programme_code']);
});
