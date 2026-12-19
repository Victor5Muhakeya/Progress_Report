import { gradeForMark, remarkForMark } from "./grades.js";
import { examinationResultForSubjects } from "./examination.js";

export function buildAdminReports(rows, period) {
    const reports = new Map();
    for (const row of rows) {
        const reportKey = `${row.studentId}:${row.classId}`;
        let report = reports.get(reportKey);
        if (!report) {
            report = {
                studentId: row.studentId,
                studentName: row.studentName,
                admissionNumber: row.admissionNumber,
                classId: row.classId,
                className: row.className,
                stream: row.stream,
                academicYearId: period.academicYearId,
                academicYear: period.academicYear,
                termId: period.termId,
                termName: period.termName,
                dateIssued: new Date().toISOString().slice(0, 10),
                subjects: []
            };
            reports.set(reportKey, report);
        }
        const mark = row.mark === null ? null : Number(row.mark);
        const grade = mark === null ? null : gradeForMark(mark);
        report.subjects.push({
            subjectId: row.subjectId,
            subjectName: row.subjectName,
            mark,
            grade,
            position: row.position,
            remark: row.remark?.trim() || (mark === null ? "" : remarkForMark(mark))
        });
    }

    const reportsByClass = new Map();
    for (const report of reports.values()) {
        const marks = report.subjects
            .map(subject => subject.mark)
            .filter(mark => mark !== null);
        report.expectedSubjectCount = report.subjects.length;
        report.markedSubjectCount = marks.length;
        report.isComplete = marks.length === report.subjects.length &&
            report.subjects.length > 0;
        report.averageMark = marks.length
            ? Number((marks.reduce((total, mark) => total + mark, 0) / marks.length).toFixed(2))
            : null;
        report.overallGrade = report.averageMark === null
            ? null
            : gradeForMark(report.averageMark);
        const examination = examinationResultForSubjects(report.subjects);
        report.englishMark = examination.englishMark;
        report.bestFiveSubjects = examination.bestFiveSubjects;
        report.passedNonEnglishCount = examination.passedNonEnglishCount;
        report.examinationStatus = examination.status;
        report.status = examination.status;
        const group = reportsByClass.get(report.classId) || [];
        group.push(report);
        reportsByClass.set(report.classId, group);
    }
    for (const classReports of reportsByClass.values()) {
        const ranked = classReports
            .filter(report => report.averageMark !== null)
            .sort((first, second) => second.averageMark - first.averageMark);
        let rank = 0;
        let previousAverage;
        ranked.forEach((report, index) => {
            if (previousAverage !== report.averageMark) rank = index + 1;
            report.overallPosition = rank;
            previousAverage = report.averageMark;
        });
        classReports.forEach(report => {
            if (report.averageMark === null) report.overallPosition = null;
        });
    }
    return [...reports.values()].sort((first, second) =>
        first.className.localeCompare(second.className) ||
        first.studentName.localeCompare(second.studentName));
}
