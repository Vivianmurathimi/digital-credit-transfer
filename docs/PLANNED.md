# Planned work (deferred to later rounds)

Things deliberately left for later, with the reason and the round they belong to. Done items are struck through with the round that finished them. Security-related gaps are also listed under "Known limitations" in [SECURITY_TESTS.md](SECURITY_TESTS.md).

## Reviewer round

- ~~**Reviewers only see their own programme's applications**~~ **(done, reviewer Group 2; round 2: the programmes they can see, main or assisting extra):** lists, details and files, with security-check tests.
- ~~**Show the Group 4 data on the reviewer screen**~~ **(done, reviewer Group 4):** institution, country, credit system and the grading-system file in the details.
- ~~**One decision and one final PTE grade per application**~~ **(done, reviewer Group 6; migration 011 refuses an approval without a grade)**.
- ~~**Show why a syllabus was required, translated**~~ **(done, reviewer round):** the reasons are codes, translated on every screen; the English `system_note` stays for the term book.
- ~~**Move the reviewer dashboard to the shared ky client**~~ **(done, reviewer round)**. Still on the axios bridge (`src/api.js`): the admin's Applications section and the date-range term archive.
- Reviewer page does not refresh by itself after changes.
- ~~**Rules for allowed status changes**~~ **(done, reviewer Group 6, `utils/decisions.js`):** only pending can be decided; approved and rejected are final; the first decision wins (409).
- ~~**Show the history and the reply deadline on the reviewer screen**~~ **(done, reviewer Group 5):** the conversation and the history table come from `application_events`.

## Admin round

- **Term book: append highlighted PDF evidence.** Since Group 5 a syllabus is saved as a highlighted PDF (page 1 plus the highlighted pages). pdfkit can only embed images, so the term book lists PDF evidence by name; merging the PDF pages into the book (e.g. with pdf-lib) would show them.
- **Term book: add grading-system files** (`applications.institutions[].grading_file`) and show institution, country and credit system. Today it embeds only each course's evidence file.
- ~~**Clean up uploads from forms that are never submitted (after semester end).**~~ **(done, migration 035, `utils/fileCleanup.js`):** once a day the background jobs delete evidence files that no submitted application and no draft names and that were uploaded at least `UNUSED_FILE_MIN_AGE_DAYS` ago; each deletion is recorded in `deleted_files` (kept `DELETED_FILE_RECORD_RETENTION_DAYS`). Submit and reply check their files under a shared lock, so an application never points to a deleted file. `npm run files:cleanup -- --dry-run` shows what would go.
- ~~**Correcting a student's programme**~~ **(done, admin round Group 3).**
- ~~**Course import from Neptun CSV**~~ **(done, admin round Group 4).**
- ~~**Semesters on the admin screen**~~ **(done, admin round Groups 4–6; round 2: review deadline, several semesters in progress, application periods never overlap).**
- ~~**Term book per semester**~~ **(done, admin round Group 6; round 2: the reviewer's book of their programmes, interim while in progress, and one application as a PDF).**
- ~~**Translate the reviewer and admin screens**~~ **(done, admin round Group 8):** `check:translations` checks every screen; `check:missing-keys` lists missing keys.
- **Move the admin's Applications section and the term archive to the shared ky client** (the rest of the admin menu uses it already).
- ~~Settings toggle accepts any value~~ **(gone, admin round Group 5):** the toggle was replaced by the application period (Close now / Reopen until).
- ~~Role-management confirmation texts are still English~~ **(gone, admin round Group 2):** roles are no longer changed; staff are invited.

## After the reviewer and admin rounds

- **Read notes from the history only.** `reviewer_note`, `student_resubmit_note` and `supplemental_files` duplicate what `application_events` records (Group 8), keeping only the latest of each. Once the reviewer screen, admin screen and term book read the history, they can be dropped.

## Group 3 (done)

- ~~Semesters and the application window~~ **(done):** migration 008, `npm run semester:create`, one submission state for submit, drafts and the form banner.
- ~~Clear drafts at semester end~~ **(done; since admin round Group 6 the admin's close deletes them; round 2: kept when another application period is open or still to come).**
- ~~Previous semesters in My Status (item 33)~~ **(done):** a read-only "Previous semesters" section grouped by semester.
- ~~Semester-end automatic rejection~~ **(replaced, round 2):** nothing is rejected at the end any more; a semester closes only when everything is decided. Old `SEMESTER_ENDED` records keep their label and text.
- ~~History across semesters for the duplicate rule~~ **(done):** applications are never deleted, so the existing rule (and migration 005's index) already covers every semester: an approved course blocks, a rejected one doesn't.
- **How long to keep earlier semesters' files.** Applications and their files are kept read-only with their semester for now. A retention period (and what happens after it: deleting the files, keeping the term book) is to be confirmed with the institution.
- ~~**Reminding before the end**~~ **(done):** students with an unsent draft are emailed when the last days start (admin round Group 6); reviewers are reminded 7 days and 1 day before the review deadline and get a daily summary (round 2).
- **Applications from before semesters.** Rows without a semester are never closed automatically; once all of them are decided, `applications.semester_id` and `courses.semester_id` can be made NOT NULL.

## Group 5

- **At least one visible highlight per evidence document.**

## Later (student side)

- **Retry a failed reminder email.** The reminder before the reply deadline is recorded before it is sent, so it never goes out twice, but also not again if that email failed. A small "emails to retry" table would allow both.
- **Drafts: conflict check across tabs.** Today the last save wins (documented under "Known limitations" in SECURITY_TESTS.md). A check could send the `updated_at` the tab last saw and, when the server has a newer draft, ask which one to keep.

- **Reusing an institution and its documents** (grading document, transcript) from an earlier application, instead of uploading them again.

## Login sessions (further development)

Login sessions are on the server since migration 034 (logout, password reset and deactivation end them; see "Login sessions" in [SECURITY_TESTS.md](SECURITY_TESTS.md)). Left for later:

- **The token in an HttpOnly cookie** with a separate refresh token, instead of `localStorage`, so a script on the page can't read it.
- **An admin page listing active sessions**, with a way to end one.
- **Two-factor login for admins.**

## Other

- ~~"Add missing info" window texts are still English~~ **(fixed in Group 10):** the labels and the placeholder come from the locale files. Its PDFs share the 30-page syllabus limit.

- ~~"Evidence required" note is written by the browser~~ **(fixed in Group 5):** the server works out when a syllabus is required, writes `system_note` itself and ignores what the browser sends.
- **Register reveals registered addresses and Neptun codes** (`EMAIL_TAKEN`, `NEPTUN_TAKEN`). Fix: always answer "check your inbox" and email the existing account owner.
- ~~Success messages of forgot / reset password are still English~~ **(fixed in Group 10):** the pages show their own translated texts; the verification and reset emails exist in HU, EN and DE.
- ~~The PDF highlighter shows an untranslated browser alert~~ **(gone by Group 10):** no `alert()` is left in the highlighter; messages are shown on the page (browser checklist B112).
- **German term for the reviewer.** "Gutachter" is used everywhere since Group 10 (it was mixed with "Prüfer"). If "Prüfer" is preferred, see the terms in [TRANSLATION_REVIEW.md](TRANSLATION_REVIEW.md).
- ~~Student "My Status" does not show the reviewer's note or the resubmit information~~ **(fixed in Group 8):** the table shows the reviewer's note and a "Resubmitted" marker; the detail view shows the whole history.
- ~~`db.js` keeps its startup test connection open~~ **(fixed in Group 9):** the connection is given back after the test, so `npm test` ends on its own.

## Round 2 (Group 1 done)

- ~~Syllabus upload in each course row~~ **(done, Part A).**
- ~~Staff linked to programmes: main and extra reviewers~~ **(done, Part B, migration 019).**
- ~~Sharing work: assisting, assigning, distributing; main reviewer gone~~ **(done, Part C).**
- ~~The timeline: review deadline, several semesters in progress, closing when everything is decided~~ **(done, Part D, migration 020).**
- ~~Reviewer emails: daily summary instead of an email per event~~ **(done, Part E, migration 021).** Reviewers and committee members can switch their daily summary off (migration 031); reminders can't be.
- ~~PDFs for reviewers and single-application PDFs~~ **(done, Part F).**

## Round 2 Group 2 (done): the committee

- ~~The committee role and accounts~~ **(done, Part A, migration 022):** committee links per programme, invites, a reviewer may also sit on a committee, the Reviewer / Committee switch.
- ~~The data model~~ **(done, Part B, migration 023):** status `awaiting_committee`, the reviewer's decision kept for good, the final result after the committee.
- ~~The dashboard, Keep / Change~~ **(done, Part C).**
- ~~Files for committee members~~ **(done, Part D).**
- ~~What students, reviewers and the admin see; emails~~ **(done, Part E).**
- ~~The committee deadline, its summary, reminders and alert; the close blocker~~ **(done, Part F, migration 024).**
- ~~PDFs, analytics, seed and demo, docs~~ **(done, Part G).**
- **Later:** a committee member can't reopen a step (by design); if that's ever needed, an admin override with its own history kind.

## User management

- **Drop `users.programme_id`.** Since Group 1 (migration 032) a student's programmes are their `student_roster` rows; the column is optional, registration no longer writes it and nothing reads it. Remove it (and its rules) in a cleanup migration.
- **Until application snapshots exist (Group 2), a name change from Neptun also changes the name shown on old applications.** The roster import updates the account's name (Neptun wins), and applications, PDFs and the term book read the student's current name.
- **A dedicated admin "change email" action** (a later group). Today only the roster import changes a registered student's email (Neptun wins, with a notice to the new address); the manual add and approving an access request refuse an email that differs from the student's existing one. The action should be logged and send a notice to both the old and the new address.
