// Shared by npm run backup and npm run restore (scripts/backup.js, scripts/restore.js).
// Plain Node.js, no shell, so both work the same on macOS, Linux and Windows. Docker is called
// with child_process.spawn (arguments as a list, never through a shell), and the database dump is
// streamed to or from its file. No password is ever printed or put on a command line: pg_dump and
// pg_restore run inside the database container, which trusts its own local connections.

process.env.DOTENV_CONFIG_QUIET = 'true';
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const BACKEND_DIR = path.resolve(__dirname, '..');

// Names from backend/.env, with the docker-compose.yml values as defaults
const settings = () => ({
    container: (process.env.DB_CONTAINER || 'credit_system_db').trim(),
    dbUser: (process.env.DB_USER || 'user').trim(),
    dbName: (process.env.DB_NAME || 'credit_db').trim(),
    // Relative paths are inside backend/ (where npm runs the scripts)
    backupDir: path.resolve(BACKEND_DIR, (process.env.BACKUP_DIR || 'backups').trim()),
    port: Number(process.env.PORT) || 5050,
});

class StopError extends Error {}
const stop = (message) => { throw new StopError(message); };

// Runs a command and collects its output (for short checks only)
const run = (command, args) => new Promise((resolve) => {
    let child;
    try {
        child = spawn(command, args, { windowsHide: true });
    } catch (err) {
        resolve({ code: null, error: err, stdout: '', stderr: '' });
        return;
    }
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (error) => resolve({ code: null, error, stdout, stderr }));
    child.on('close', (code) => resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() }));
});

// Docker installed, running, and the database container running: otherwise a clear message
const checkDocker = async (container) => {
    const version = await run('docker', ['version', '--format', '{{.Server.Version}}']);
    if (version.error && version.error.code === 'ENOENT') {
        stop('Docker was not found. Install Docker Desktop (or add docker to PATH) and try again.');
    }
    if (version.code !== 0) {
        stop('Docker is not running. Start Docker Desktop, then run "docker compose up -d" in backend/ and try again.');
    }
    const state = await run('docker', ['inspect', '--format', '{{.State.Running}}', container]);
    if (state.code !== 0) {
        stop(`The database container "${container}" does not exist. Run "docker compose up -d" in backend/ (or set DB_CONTAINER in backend/.env).`);
    }
    if (state.stdout !== 'true') {
        stop(`The database container "${container}" is not running. Run "docker compose up -d" in backend/ and try again.`);
    }
};

/**
 * Runs docker with its stdout streamed into a file, or a file streamed into its stdin.
 * @param {string[]} args  arguments after "docker"
 * @param {{ outFile?: string, inFile?: string }} streams
 */
const dockerStream = (args, { outFile, inFile }) => new Promise((resolve, reject) => {
    const child = spawn('docker', args, { windowsHide: true });
    let stderr = '';
    let failed = false;
    const fail = (err) => { if (!failed) { failed = true; reject(err); } };
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', fail);
    if (outFile) {
        const out = fs.createWriteStream(outFile);
        out.on('error', fail);
        child.stdout.pipe(out);
        child.on('close', (code) => out.end(() => {
            if (code === 0) resolve(stderr.trim());
            else fail(new StopError(`${args[2]} stopped (exit code ${code}): ${stderr.trim() || 'no message'}`));
        }));
    } else {
        child.stdout.resume();
        const input = fs.createReadStream(inFile);
        input.on('error', fail);
        input.pipe(child.stdin);
        child.stdin.on('error', () => { /* the process ended early: reported on close */ });
        child.on('close', (code) => {
            if (code === 0) resolve(stderr.trim());
            else fail(new StopError(`${args[3] || args[2]} stopped (exit code ${code}): ${stderr.trim() || 'no message'}`));
        });
    }
});

// "files/<bucket>/<object>" on disk. Object names may contain "/" (sub-folders). A name that
// would leave the bucket's folder ("..", an absolute path) is refused, so a backup can never
// write or read outside its own folder.
const objectPath = (filesDir, bucket, name) => {
    const bucketDir = path.resolve(filesDir, bucket);
    const target = path.resolve(bucketDir, ...name.split('/'));
    if (!target.startsWith(bucketDir + path.sep)) stop(`Object name "${name}" in bucket "${bucket}" points outside its folder; refusing it.`);
    return target;
};

// Characters a Windows file name cannot hold, so a backup made on macOS restores on Windows too
const WINDOWS_UNSAFE = /[<>:"\\|?*\x00-\x1f]|[. ]$/;
const checkPortableName = (bucket, name) => {
    const bad = name.split('/').find((part) => part === '' || WINDOWS_UNSAFE.test(part));
    if (bad !== undefined) stop(`Object "${name}" in bucket "${bucket}" has a name that cannot be saved as a file on every system.`);
};

// Metadata as statObject gives it (lower case, "x-amz-meta-" removed) back into putObject headers
const STANDARD_HEADERS = new Set(['content-type', 'cache-control', 'content-disposition', 'content-encoding', 'content-language', 'expires']);
const toPutHeaders = (metaData = {}) => Object.fromEntries(Object.entries(metaData).map(([key, value]) => (
    STANDARD_HEADERS.has(key.toLowerCase()) ? [key, value] : [`X-Amz-Meta-${key}`, value]
)));

// Every object of a bucket, with its size
const listObjects = (minioClient, bucket) => new Promise((resolve, reject) => {
    const objects = [];
    const stream = minioClient.listObjectsV2(bucket, '', true);
    stream.on('data', (o) => { if (o.name) objects.push({ name: o.name, size: o.size }); });
    stream.on('end', () => resolve(objects));
    stream.on('error', reject);
});

// Rows in every table of the public schema (to compare a restore with its backup)
const tableCounts = async (pool) => {
    const tables = (await pool.query(
        "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename"
    )).rows.map((r) => r.tablename);
    const counts = {};
    for (const table of tables) {
        counts[table] = (await pool.query(`SELECT count(*)::int AS n FROM "${table.replace(/"/g, '""')}"`)).rows[0].n;
    }
    return counts;
};

const lastMigration = async (pool) => {
    const exists = (await pool.query("SELECT to_regclass('public.schema_migrations') AS t")).rows[0].t;
    if (!exists) return null;
    return (await pool.query('SELECT name FROM schema_migrations ORDER BY name DESC LIMIT 1')).rows[0]?.name || null;
};

// Runs a script's main function: a StopError is a clear message, anything else a short error
const main = (fn) => fn().then(() => process.exit(0)).catch((err) => {
    if (err instanceof StopError) console.error(`\n✖ ${err.message}`);
    else if (err && ['ECONNREFUSED', 'ENOTFOUND'].includes(err.code)) console.error(`\n✖ Cannot reach ${err.address || 'a server'}:${err.port || ''}. Are the containers running ("docker compose up -d" in backend/)?`);
    else console.error(`\n✖ ${err && err.message ? err.message : err}`);
    process.exit(1);
});

module.exports = {
    settings, stop, StopError, run, checkDocker, dockerStream, objectPath, checkPortableName,
    toPutHeaders, listObjects, tableCounts, lastMigration, main, BACKEND_DIR,
};
