# PTE Credit Transfer

Students apply to have courses from another university recognised for a PTE course; the
programme's reviewers decide (a main reviewer, and extra reviewers while allowed to assist); the
programme's committee then keeps or changes each decision, and the student learns the final result;
the admin manages semesters, access, domains and students.
`backend/` is the Express API (PostgreSQL, MinIO), `frontend/` the React app.
More detail on the reviewer side: [backend/REVIEWER.md](backend/REVIEWER.md).

## Running it

You need Node.js (22 or newer) and Docker Desktop. The same steps work on macOS, Linux and Windows.

First time, from `backend`:

```
docker compose up -d       # PostgreSQL, MinIO (files) and Mailpit (test emails), each in a container
cp .env.example .env       # Windows (PowerShell or cmd): copy .env.example .env
npm install
npm run migrate            # create the tables
npm run seed:dev           # optional: test accounts and courses (see "Development test accounts")
```

`.env.example` already matches `docker-compose.yml`, so the backend starts with it as it is. Give
`JWT_SECRET` your own value (the file says how); on a real server, replace every password.
Emails go to Mailpit: open http://localhost:8026 to read them.

Every time, from `backend`:

```
docker compose up -d       # if the containers are not running
npm run migrate            # apply new migrations (safe to run any time)
node server.js             # the backend on the development database (DB_NAME in backend/.env)
```

From `frontend` (first time `npm install`): `npm start` (http://localhost:3000).

Only one backend can use the port at a time: stop `node server.js` before `npm run demo:start`, and the other way round.

## The institution's name

The app, the emails and the PDF book name the institution from two settings in `backend/.env`:

```
INSTITUTION_SHORT_NAME=PTE    # the short name in the texts ("PTE Credit Transfer", "PTE course")
INSTITUTION_ARTICLE_HU=a      # the Hungarian article before it: "a" (a PTE) or "az" (az ELTE)
```

Both are required. Without them, or with a wrong value, the backend does not start and says which
line is missing or wrong. Use the article for how the name is pronounced in Hungarian: `az` before a
vowel sound (az ELTE, az SZTE), `a` otherwise (a PTE, a BME). The name may be up to 30 characters,
without angle brackets, double quotes, backticks, backslashes or line breaks.

**Every existing `backend/.env` needs both lines**, on every computer you work on (a new `.env`
copied from `.env.example` already has them). Add them by hand to an older one, or the backend
won't start.

The frontend reads them from the backend at start (`GET /api/settings/institution`, public). If it
can't reach the backend, it shows "Cannot connect to the server" with a "Try again" button.

## Login sessions

Every login is a session on the server (migration 034), so the server can end it: Log out, a
password reset and deactivating an account end it at once, also for a copied token. Logging out in
one browser leaves the same user's other logins open; a password reset ends all of them. The
details and the tests are under "Login sessions" in [docs/SECURITY_TESTS.md](docs/SECURITY_TESTS.md).

```
LOGIN_SESSION_RETENTION_DAYS=30   # old session rows are deleted this many days after they ended
```

This line is required: **every existing `backend/.env` needs it**, on every computer you work on
(a new `.env` copied from `.env.example` already has it), or the backend won't start.

- **After updating to migration 034, everyone logs in once more**: tokens from before it have no
  session and are refused with "Your session has ended. Please log in again."
- **A reactivated reviewer or admin logs in again**: deactivation ended their sessions, and they
  stay ended.

## Unused uploads

A file is stored as soon as the student chooses it. Once a day the backend deletes evidence files that
no submitted application and no draft names, when they were uploaded long enough ago (migration 035).
A file in use is never deleted, however old; the term books are never touched. Each deletion is
recorded in `deleted_files` (not the file itself). The details and the tests are under "Unused uploads"
in [docs/SECURITY_TESTS.md](docs/SECURITY_TESTS.md).

```
UNUSED_FILE_MIN_AGE_DAYS=30              # an unused file is deleted only this many days after its upload
DELETED_FILE_RECORD_RETENTION_DAYS=365   # the record of a deletion is removed this many days later
```

Both lines are required: **every existing `backend/.env` needs them**, on every computer you work on
(a new `.env` copied from `.env.example` already has them), or the backend won't start. Then run
`npm run migrate`.

To see what would be deleted, from `backend`:

```bash
npm run files:cleanup -- --dry-run   # only reports: how many files, their size, the oldest
npm run files:cleanup                # the same report, then asks (type yes) before deleting
```

Run it against the database these files belong to, never a copy: a copy shares the real files.
`npm run jobs:run -- --now=...` skips the files for the same reason.

## Your data: volumes, backup and restore

The database and the uploaded files live in two Docker volumes (`credit_db_data` and
`credit_storage_data` in `backend/docker-compose.yml`; Docker shows them as `backend_credit_db_data`
and `backend_credit_storage_data`):

- `docker compose down` stops and removes the containers but **keeps the data**; `docker compose up -d` brings it back.
- `docker compose down -v` **deletes the data** for good. Make a backup first.

**`npm run backup`** (from `backend`) saves everything into `backups/<YYYY-MM-DD_HH-mm>/`
(`BACKUP_DIR` in `.env`): the database (`db.dump`), every file of every bucket (`files/`) with its
metadata (content type and who uploaded it, which decides who may open it), and `manifest.json`
(date, database, last migration, counts). It only reads; the backend may keep running.

**`npm run restore -- backups/<folder>`** puts a backup back. It shows what will be replaced and asks
you to type `yes` (`--yes` skips the question). The database `DB_NAME` and every bucket in the
backup are **replaced**: missing buckets are created, each bucket is emptied and filled from the
backup. Then it compares the counts with the backup. Stop the backend first: the restore refuses
to run while something answers on `PORT`. Afterwards run `npm run migrate` (the backup may be older
than the code), then start the backend.

Backups hold personal data (accounts, applications, uploaded files). `backups/` is in `.gitignore`:
never commit a backup, and copy one only to private places.

Take a backup before every migration: some migrations convert and then drop old columns (e.g. 016,
the semester times). Each migration runs in one transaction and checks its row counts, but a
backup is the way back.

### The one-time switch to volumes

Containers created before `docker-compose.yml` had named volumes keep their data in unnamed
volumes, which a new container does not reuse. Do these steps once, in this order, from `backend`:

1. With the **old** containers running: `npm run backup` (note the folder it prints).
2. `git pull` (the new `docker-compose.yml`).
3. `docker compose up -d`. The containers are recreated, with **empty** volumes.
4. `npm run migrate`.
5. `npm run restore -- backups/<folder>`.
6. Check: start the backend and the frontend, log in with an existing account and open an uploaded file.

### Copying the data to another computer

1. On the first computer: `npm run backup`.
2. Copy the backup folder (USB stick or a private cloud folder, **never Git**) into `backend/backups/` on the other computer.
3. On the other computer, with its containers running and its backend stopped: `npm run restore -- backups/<folder>`, then `npm run migrate`.

## Demo logins

`npm run demo:seed` (re)creates the separate demo database and buckets; `npm run demo:start` starts the
backend on them. Both refuse to run with `NODE_ENV=production`. Password for every account: `Demo-Password-2026`
(it follows the app's own password rule: at least 15 characters)

| Role | Login |
|---|---|
| Admin | `demo.admin@staff.example` |
| Main reviewer, Computer Science | `demo.reviewer.cs@staff.example` (Dr. Katalin Szabó) |
| Main reviewer, Civil Engineering | `demo.reviewer.civil@staff.example` (Dr. Péter Horváth) |
| Extra reviewer, Computer Science (assisting: sees CS) | `demo.extra.cs@staff.example` (Dr. Gergely Balogh) |
| Extra reviewer, Civil Engineering (standby: sees nothing) | `demo.extra.civil@staff.example` (Dr. Réka Fehér) |
| Committee member, both programmes | `demo.committee@staff.example` (Prof. Judit Lakatos) |
| Committee member, Computer Science | `demo.committee.cs@staff.example` (Prof. András Takács) |
| Students, Computer Science | `demo.anna@`, `demo.bence@`, `demo.csilla@`, `demo.daniel@` … `students.example` |
| Students, Civil Engineering | `demo.eszter@`, `demo.ferenc@`, `demo.gabor@` … `students.example` |

The demo has applications awaiting the committee (Dániel), kept by it (Ferenc), changed from approved to
rejected (Anna, CS401) and from rejected to approved with a grade (Eszter).

The demo logins only work while the **demo** backend runs (`npm run demo:start`), not with `node server.js`.

## Development test accounts

`npm run seed:dev` adds test data to the development database (refused with `NODE_ENV=production`).
Password: `Test-Password-2026` (at least 15 characters, like every new password). Test accounts made by an
older `seed:dev` keep the password they had (`Test1234!`): login never checks the length. Accounts that would clash with existing data (same email or Neptun code, or a
programme that already has a main reviewer) are skipped, and the test admin is only created when
there is no active admin yet, so an existing database keeps its accounts.

| Role | Login |
|---|---|
| Admin | `admin@staff.example` |
| Reviewers | `reviewer.cs@staff.example`, `reviewer.civil@staff.example` |
| Committee | `committee@staff.example` (both programmes), `committee.cs@staff.example` (Computer Science) |
| Students | `student.cs@students.example`, `student.civil@students.example` |

## Email domains

No email domain is written in the code. Students can register only from a domain on the admin's
**Allowed email domains** list; reviewers and admins are invited (Staff access). The demo and test
data use `students.example` and `staff.example`, names reserved for examples that can never be real;
the seed and demo scripts put `students.example` on the list themselves.
`npm run check:domains` (from `backend`) proves that no real domain is left in the repository.

## The first admin

On a new installation, with no active admin yet (from `backend`):

```
npm run make-superadmin -- someone@your-university.example
```

(or set `FIRST_ADMIN_EMAIL`). It prints an invite link; opening it, the person sets their name and
password. After that, admins invite each other from the dashboard.

## Checks

From `backend`: `npm test` (needs PostgreSQL and MinIO running), `npm run security-check` (with the backend running), `npm run check:domains`, `npm run files:cleanup -- --dry-run`.
From `frontend`: `npm run lint` (ESLint over `src` and `scripts`, including the `.mjs` check scripts; 0 errors and
0 warnings expected), `npm run check:translations`, `npm run check:missing-keys`, `npm run check:contrast`, `npm run check:form-rules`,
`npm run check:reviewer-list`, `npm run check:admin-menu`, `CI=true npm test`, `npm run build`.

Colours: the app's colours live only in `frontend/src/theme/theme.css` (`check:contrast` refuses a colour
written in a component and checks every text pair for WCAG AA). The emails and the PDF book use
`backend/utils/brandColors.js`, which must be changed together with `theme.css`; the backend `npm test`
fails when the two differ.

## The admin menu

Admins land on `/admin` (Overview). Each area has its own address: `/admin/semesters`,
`/admin/late-access`, `/admin/catalogue`, `/admin/applications`, `/admin/past-semesters`, `/admin/analytics`, `/admin/reviewers`, `/admin/committee`,
`/admin/students`, `/admin/admins`, `/admin/domains`.

## One programme per import

The Neptun import (Programmes & Courses → Import from Neptun) brings in one programme at a time, so the
same programme is never created twice under two codes (`backend/utils/programmeMatch.js`):

1. **Programme first.** Choose an existing programme, or type a new one (code, Hungarian name, optional
   English and German names). A new one is checked against the existing programmes: the same name
   (spaces, case and accents ignored) or a code that starts like an existing one ("CIV" / "CIVIL", from
   3 characters) stops with **Same programme** or **Different programme**. An existing code is never
   created again.
2. **Upload the CSV.**
3. **Every row is checked** against the chosen programme (its code, one of its other codes, or its
   name). Rows with another code are listed by group ("Rows 3–15 say CIVIL, but you chose CIV"):
   **Treat as the same programme** imports them and remembers the code (`programme_aliases`), so the
   next import matches by itself; **Cancel the import** saves nothing. A code that belongs to another
   programme can only be cancelled.

Nothing is saved before the confirmation, and the import is one transaction. The Programmes table shows
a programme's other codes ("Also imported as: CIVIL").

## An application and its course

Each application points to the PTE course it applies for (`applications.target_course_id`,
migration 028). The database refuses to delete a course an application points to, also a withdrawn
one's (it stays in the history), so Programmes & Courses and the import only offer Delete for unused
courses; hiding is always possible. Next to the pointer, the application keeps what the course was
called at submission (`target_courses`: code, name, credits), so PDFs and the history show what the
student applied for even after a later import renames the course. The fulfilled courses from the
student's earlier university are only kept as written, since they are not in this catalogue.
Every course in the catalogue is a PTE course: one course code per programme and semester
(`courses_programme_semester_code_key`; there is no universities table since migration 030).

To try the demo seed without touching the real demo, give it a throwaway database and buckets:
`DEMO_DB_NAME=credit_demo_check DEMO_BUCKET_PREFIX=democheck- npm run demo:seed` (in `backend/`).

## Deleting a programme

A programme can be deleted only when nothing uses it: no students, no staff link (current or ended),
no applications, invitations, programme changes or courses in other semesters. The database enforces
it too (migration 029): nothing is deleted along with a programme any more, so a staff link, an
invite line, another code or a reminder record keeps it. The delete removes its other codes, its
reminder records and its unused courses explicitly, then the programme, in one transaction; if the
database still refuses, the answer is the usual "in use".

## The semester timeline

Several semesters can be in progress at once: the next one's application period may open while the
previous one is still being reviewed; application periods never overlap. Whether students can
register or submit is decided only by the application period (`backend/utils/applicationPeriod.js`):
its times, Close now / Reopen until, and late access (which submits into its own semester). Each
semester has a **review deadline** (default: applications close + 14 days): a target, nothing is
rejected when it passes; reviewers are reminded before it and the admins are told after it. The
semester's last day is a label only. The admin closes a semester (Semester) once its application
period is over, no late access runs and everything is decided; it is then read-only and listed under
Past semesters. Reviewers get one daily summary email at 07:00 Budapest time instead of an email per
application. After a reviewer decides, the application **awaits the committee**; the committee has its
own **committee deadline** (default: review deadline + 14 days, also a target), its own daily summary
and reminders, and a semester closes only when nothing awaits it. Reviewers and committee members can
switch their daily summary off under "Email settings" (deadline reminders always come). More: [backend/REVIEWER.md](backend/REVIEWER.md), section 9.
