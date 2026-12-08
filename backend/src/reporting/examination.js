function validMark(mark) {
    if (mark === null || mark === undefined || mark === "") return null;
    const value = Number(mark);
    return Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
}

export function examinationResultForSubjects(subjects) {
    const english = subjects.find(subject =>
        String(subject.subjectName || "").trim().toLowerCase() === "english"
    );
    const englishMark = english ? validMark(english.mark) : null;
    const nonEnglish = subjects
        .filter(subject => String(subject.subjectName || "").trim().toLowerCase() !== "english")
        .map((subject, index) => ({
            ...subject,
            mark: validMark(subject.mark),
            originalIndex: index
        }))
        .filter(subject => subject.mark !== null)
        .sort((first, second) =>
            second.mark - first.mark ||
            String(first.subjectName || "").localeCompare(String(second.subjectName || "")) ||
            String(first.subjectId || "").localeCompare(String(second.subjectId || "")) ||
            first.originalIndex - second.originalIndex
        );
    const bestFiveSubjects = nonEnglish.slice(0, 5).map(({ originalIndex, ...subject }) => subject);
    const passedNonEnglishCount = nonEnglish.filter(subject => subject.mark >= 50).length;
    const isComplete = subjects.length > 0 &&
        subjects.every(subject => validMark(subject.mark) !== null);
    const status = !isComplete || englishMark === null
        ? null
        : englishMark >= 50 && passedNonEnglishCount >= 5
            ? "PASS"
            : "FAIL";

    return {
        englishMark,
        bestFiveSubjects,
        passedNonEnglishCount,
        status
    };
}
