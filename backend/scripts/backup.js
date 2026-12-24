/**
 * npm run backup  (from backend/)
 *
 * Saves the database and every file in MinIO into BACKUP_DIR/<YYYY-MM-DD_HH-mm>/:
 *   db.dump        the database (pg_dump -Fc, run inside the DB_CONTAINER container)
 *   files/<bucket>/<object>   every object of every bucket, through the app's own MinIO client
 *   manifest.json  date, database name, last applied migration, row count per table, and per
 *                  bucket every object's name, size and metadata (content type, uploader: the
 *                  app decides with it who may open a file, so a restore must put it back)
 * Read-only for the database and the buckets. Backups hold personal data: keep them out of Git
 * (backups/ is in .gitignore) and copy them only to private places.
 * Restore: npm run restore -- <folder>
 */
const fs = require('fs');
const path = require('path');
const {
    settings, checkDocker, dockerStream, objectPath, checkPortableName, listObjects, tableCounts, lastMigration, main,
} = require('./backupTools');

const pad = (n) => String(n).padStart(2, '0');
const folderName = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}`;

main(async () => {
    const config = settings();
    await checkDocker(config.container);

    // A new folder; a second backup in the same minute gets "-2", "-3", …
    fs.mkdirSync(config.backupDir, { recursive: true });
    const startedAt = new Date();
    let folder = path.join(config.backupDir, folderName(startedAt));
    for (let n = 2; fs.existsSync(folder); n += 1) folder = path.join(config.backupDir, `${folderName(startedAt)}-${n}`);
    fs.mkdirSync(folder);
    console.log(`Backing up into ${folder}`);

    // 1. The database
    process.stdout.write(`Database "${config.dbName}" (container ${config.container}) … `);
    await dockerStream(['exec', config.container, 'pg_dump', '-U', config.dbUser, '-Fc', config.dbName], { outFile: path.join(folder, 'db.dump') });
    const dumpSize = fs.statSync(path.join(folder, 'db.dump')).size;
    console.log(`${(dumpSize / 1024).toFixed(0)} KB`);

    const pool = require('../db');
    const migration = await lastMigration(pool);
    const tables = await tableCounts(pool);
    await pool.end();

    // 2. The files
    const minioClient = require('../minio');
    const filesDir = path.join(folder, 'files');
    fs.mkdirSync(filesDir);
    const buckets = {};
    for (const { name: bucket } of await minioClient.listBuckets()) {
        const objects = await listObjects(minioClient, bucket);
        fs.mkdirSync(path.join(filesDir, bucket), { recursive: true });
        const saved = [];
        for (const object of objects) {
            checkPortableName(bucket, object.name);
            const target = objectPath(filesDir, bucket, object.name);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            const stat = await minioClient.statObject(bucket, object.name);
            await minioClient.fGetObject(bucket, object.name, target);
            saved.push({ name: object.name, size: stat.size, metaData: stat.metaData || {} });
        }
        buckets[bucket] = { count: saved.length, objects: saved };
        console.log(`Bucket "${bucket}": ${saved.length} object(s)`);
    }

    // 3. The manifest, last: a folder without one is an unfinished backup
    const manifest = {
        createdAt: startedAt.toISOString(),
        database: config.dbName,
        migration,
        tables,
        buckets,
    };
    fs.writeFileSync(path.join(folder, 'manifest.json'), JSON.stringify(manifest, null, 2));

    const rows = Object.values(tables).reduce((a, b) => a + b, 0);
    console.log('\n✔ Backup finished');
    console.log(`  Folder:     ${folder}`);
    console.log(`  Database:   ${config.dbName}, last migration ${migration || '(none)'}, ${Object.keys(tables).length} tables, ${rows} rows`);
    for (const [bucket, { count }] of Object.entries(buckets)) console.log(`  Bucket:     ${bucket}: ${count} object(s)`);
    console.log('  It holds personal data: keep it out of Git and copy it only to private places.');
});
