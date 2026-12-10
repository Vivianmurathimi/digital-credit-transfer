// The programme on the application form (user management Group 1):   npm test
// The draft keeps the programme; a course already applied for is blocked only in the same programme.
import { draftFromForm, formFromDraft, blockedCourseCodes, isEmptyDraft, newInstitution, newCourseRow } from './applicationForm';

const emptyForm = { institutions: [newInstitution()], rows: [newCourseRow()], targetCourseId: null, note: '' };

test('the draft keeps the chosen programme and gives it back', () => {
    const draft = draftFromForm({ ...emptyForm, programmeId: 7, targetCourseId: 42 });
    expect(draft.programme_id).toBe(7);
    const back = formFromDraft(JSON.parse(JSON.stringify(draft)));
    expect(back.programmeId).toBe(7);
    expect(back.targetCourseId).toBe(42);
});

test('a draft from before the programme choice (or an odd value) reads back as none chosen', () => {
    expect(formFromDraft({ rows: [] }).programmeId).toBeNull();
    expect(formFromDraft({ programme_id: '7' }).programmeId).toBeNull();
    expect(draftFromForm(emptyForm).programme_id).toBeNull();
});

test('choosing a programme alone is not worth keeping as a draft', () => {
    expect(isEmptyDraft(draftFromForm({ ...emptyForm, programmeId: 7 }))).toBe(true);
});

test('a course already applied for is blocked only in the same programme', () => {
    const applications = [
        { status: 'approved', target_course_code: 'MAT1', programme_id: 1 },
        { status: 'pending', target_course_code: 'PHY1', programme_id: 2 },
        { status: 'rejected', target_course_code: 'CHE1', programme_id: 1 },
    ];
    expect(blockedCourseCodes(applications, 1)).toEqual({ MAT1: 'approved' });
    expect(blockedCourseCodes(applications, 2)).toEqual({ PHY1: 'pending' });
    expect(blockedCourseCodes(applications)).toEqual({ MAT1: 'approved', PHY1: 'pending' });
});
