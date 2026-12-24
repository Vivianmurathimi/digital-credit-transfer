/**
 * npm run restore -- <folder> [--yes] [--bucket-prefix <prefix>]   (from backend/)
 *
 * Puts a backup from npm run backup back: the database DB_NAME and every bucket in the backup are
 * REPLACED by the backup's contents.
 *   <folder>          the backup folder, e.g. backups/2026-12-24_18-30 (or just 2026-12-24_18-30)
 *   --yes             do not ask before replacing (for scripts)
 *   --bucket-prefix   restore the files into "<prefix><bucket>" instead of the real buckets
 *                     (to try a backup without touching the real files)
 * Refuses to run while the backend answers on PORT: stop it first, so nothing writes in between.
 * Afterwards: npm run migrate, in case the backup is older than the code.
 */
const fs = require('fs');
const net = require('net');
const path = require('path');
const readline = require('readline');
const {
    settings, stop, checkDocker, dockerStream, objectPath, toPutHeaders, listObjects, tableCounts, lastMigration, main,
} = require('./backupTools');

const parseArgs = (argv) => {
    const args = { folder: null, yes: false, bucketPrefix: '' };
    for (let i = 0; i < argv.length; i += 1) {
        if (argv[i] === '--yes') args.yes = true;
        else if (argv[i] === '--bucket-prefix') args.bucketPrefix = argv[++i] || '';
        else if (!args.folder) args.folder = argv[i];
        else stop(`Unknown argument "${argv[i]}". Usage: npm run restore -- <folder> [--yes] [--bucket-prefix <prefix>]`);
    }
    if (!args.folder) stop('Which backup? Usage: npm run restore -- <folder>, e.g. npm run restore -- backups/2026-12-24_18-30');
    if (args.bucketPrefix && !/^[a-z0-9][a-z0-9.-]*$/.test(args.bucketPrefix)) stop('--bucket-prefix: lowercase letters, digits, "." and "-" only.');
    return args;
};

// The folder as typed (relative to backend/), or a folder name inside BACKUP_DIR
const findFolder = (typed, backupDir) => {
    const candidates = [path.resolve(process.cwd(), typed), path.resolve(backupDir, typed)];
    const folder = candidates.find((c) => fs.existsSync(path.join(c, 'manifest.json')));
    if (!folder) {
        const exists = candidates.find((c) => fs.existsSync(c));
        stop(exists
            ? `${exists} has no manifest.json: it is not a finished backup from npm run backup.`
            : `Backup folder "${typed}" not found (looked in ${candidates.join(' and ')}).`);
    }
    if (!fs.existsSync(path.join(folder, 'db.dump'))) stop(`${folder} has no db.dump.`);
    return folder;
};

// Is something answering on the backend's port? Then the backend is (probably) running.
const portAnswers = (port) => new Promise((resolve) => {
    const socket = net.connect({ host: 'localhost', port });
    const done = (answer) => { socket.destroy(); resolve(answer); };
    socket.setTimeout(1500, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
});

const ask = (question) => new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => { rl.close(); resolve(answer.trim()); });
});

main(async () => {
    const config = settings();
    const args = parseArgs(process.argv.slice(2));
    const folder = findFolder(args.folder, config.backupDir);
    const manifest = JSON.parse(fs.readFileSync(path.join(folder, 'manifest.json'), 'utf8'));
    const buckets = Object.entries(manifest.buckets || {});

    if (await portAnswers(config.port)) {
        stop(`Something answers on port ${config.port}: the backend seems to be running. Stop it first (Ctrl+C in the terminal running "node server.js" or "npm run demo:start"), then run the restore again.`);
    }
    await checkDocker(config.container);

    // What will be replaced
    console.log(`Backup:   ${folder}`);
    console.log(`          made ${manifest.createdAt} from database "${manifest.database}", last migration ${manifest.migration || '(none)'}`);
    console.log(`Replaces: database "${config.dbName}" in container ${config.container} (${Object.keys(manifest.tables || {}).length} tables, ${Object.values(manifest.tables || {}).reduce((a, b) => a + b, 0)} rows in the backup)`);
    for (const [bucket, { count }] of buckets) console.log(`          bucket "${args.bucketPrefix}${bucket}": emptied, then ${count} object(s) from the backup`);
    if (!args.yes) {
        const answer = await ask('Everything in these is replaced. Type yes to continue: ');
        if (answer !== 'yes') stop('Nothing was changed.');
    }

    // 1. The database
    process.stdout.write(`\nDatabase "${config.dbName}" … `);
    await dockerStream(['exec', '-i', config.container, 'pg_restore', '--clean', '--if-exists', '--no-owner', '-U', config.dbUser, '-d', config.dbName], { inFile: path.join(folder, 'db.dump') });
    console.log('restored');

    // 2. The files: missing buckets are created; each one is emptied, then filled from the backup
    const minioClient = require('../minio');
    const filesDir = path.join(folder, 'files');
    const restoredCounts = {};
    for (const [bucket, { objects }] of buckets) {
        const target = `${args.bucketPrefix}${bucket}`;
        if (!(await minioClient.bucketExists(target))) await minioClient.makeBucket(target);
        const old = (await listObjects(minioClient, target)).map((o) => o.name);
        for (let i = 0; i < old.length; i += 1000) await minioClient.removeObjects(target, old.slice(i, i + 1000));
        for (const object of objects) {
            const file = objectPath(filesDir, bucket, object.name);
            if (!fs.existsSync(file)) stop(`File missing from the backup: ${file}`);
            await minioClient.fPutObject(target, object.name, file, toPutHeaders(object.metaData));
        }
        restoredCounts[target] = (await listObjects(minioClient, target)).length;
        console.log(`Bucket "${target}": ${restoredCounts[target]} object(s)`);
    }

    // 3. Compare with the backup
    const pool = require('../db');
    const tables = await tableCounts(pool);
    const migration = await lastMigration(pool);
    await pool.end();
    const differences = Object.entries(manifest.tables || {}).filter(([table, n]) => tables[table] !== n)
        .map(([table, n]) => `${table}: ${n} in the backup, ${tables[table] ?? 'missing'} now`);
    for (const [bucket, { count }] of buckets) {
        if (restoredCounts[`${args.bucketPrefix}${bucket}`] !== count) differences.push(`bucket ${args.bucketPrefix}${bucket}: ${count} in the backup, ${restoredCounts[`${args.bucketPrefix}${bucket}`]} now`);
    }

    console.log(differences.length ? '\n⚠ Restore finished, but some counts differ:' : '\n✔ Restore finished: every count matches the backup');
    for (const line of differences) console.log(`  ${line}`);
    console.log(`  Database:   ${config.dbName}, last migration ${migration || '(none)'}, ${Object.keys(tables).length} tables, ${Object.values(tables).reduce((a, b) => a + b, 0)} rows`);
    for (const [bucket, n] of Object.entries(restoredCounts)) console.log(`  Bucket:     ${bucket}: ${n} object(s)`);
    console.log('\nNext: npm run migrate (the backup may be older than the code), then start the backend.');
    if (differences.length) process.exitCode = 1;
});
