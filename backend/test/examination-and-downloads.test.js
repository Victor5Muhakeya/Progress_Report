import assert from "node:assert/strict";
import { inflateRawSync } from "node:zlib";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import yazl from "yazl";
import { examinationResultForSubjects } from "../src/reporting/examination.js";
import { selectReportsForDownload } from "../src/reporting/downloads.js";
import {
    appendReportPdfsToArchive,
    createStudentReportPdfBuffer,
    safeReportFilename
} from "../src/reporting/pdf.js";
import { buildAdminReports } from "../src/routes/admin.js";

function subjects(englishMark, otherMarks) {
    return [
        { subjectId: "english-id", subjectName: "English", mark: englishMark },
        ...otherMarks.map((mark, index) => ({
            subjectId: `subject-${index + 1}`,
            subjectName: `Subject ${index + 1}`,
            mark
        }))
    ];
}

function report(studentId, studentName, examinationSubjects, complete = true) {
    const marked = examinationSubjects.filter(subject => subject.mark !== null);
    const examination = examinationResultForSubjects(examinationSubjects);
    const averageMark = marked.length
        ? marked.reduce((sum, subject) => sum + Number(subject.mark), 0) / marked.length
        : null;
    return {
        studentId,
        studentName,
        admissionNumber: `ADM-${studentId}`,
        classId: "class-1",
        className: "Form 3",
        stream: "A",
        academicYearId: "year-1",
        academicYear: "2026/2027",
        termId: "term-1",
        termName: "Term 1",
        dateIssued: "2026-12-01",
        subjects: examinationSubjects,
        expectedSubjectCount: examinationSubjects.length,
        markedSubjectCount: marked.length,
        isComplete: complete,
        averageMark,
        overallGrade: averageMark === null
            ? null
            : averageMark >= 85 ? "A"
                : averageMark >= 75 ? "B"
                    : averageMark >= 65 ? "C"
                        : averageMark >= 50 ? "D" : "F",
        overallPosition: 1,
        englishMark: examination.englishMark,
        bestFiveSubjects: examination.bestFiveSubjects,
        examinationStatus: examination.status
    };
}

function unzipEntries(buffer) {
    const endSignature = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
    const endOffset = buffer.lastIndexOf(endSignature);
    assert.notEqual(endOffset, -1, "ZIP end-of-central-directory record exists");
    const entryCount = buffer.readUInt16LE(endOffset + 10);
    let offset = buffer.readUInt32LE(endOffset + 16);
    const entries = new Map();
    for (let index = 0; index < entryCount; index += 1) {
        assert.equal(buffer.readUInt32LE(offset), 0x02014b50);
        const compressedSize = buffer.readUInt32LE(offset + 20);
        const nameLength = buffer.readUInt16LE(offset + 28);
        const extraLength = buffer.readUInt16LE(offset + 30);
        const commentLength = buffer.readUInt16LE(offset + 32);
        const localOffset = buffer.readUInt32LE(offset + 42);
        const name = buffer.toString("utf8", offset + 46, offset + 46 + nameLength);
        const localNameLength = buffer.readUInt16LE(localOffset + 26);
        const localExtraLength = buffer.readUInt16LE(localOffset + 28);
        const dataStart = localOffset + 30 + localNameLength + localExtraLength;
        const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
        entries.set(name, inflateRawSync(compressed));
        offset += 46 + nameLength + extraLength + commentLength;
    }
    return entries;
}

test("English and best-five examination rule handles required pass/fail cases", () => {
    assert.equal(examinationResultForSubjects(subjects(50, [50, 50, 50, 50, 50])).status, "PASS");
    assert.equal(examinationResultForSubjects(subjects(49, [99, 90, 80, 70, 60, 55, 50])).status, "FAIL");
    assert.equal(examinationResultForSubjects(subjects(80, [90, 80, 70, 60, 49])).status, "FAIL");
    assert.equal(examinationResultForSubjects(subjects(65, [95, 90, 80, 70, 60, 50])).status, "PASS");
    assert.equal(examinationResultForSubjects(subjects(50, [50, 50, 50, 50, 50])).status, "PASS");
});

test("missing marks keep the examination outcome incomplete", () => {
    assert.equal(examinationResultForSubjects(subjects(null, [95, 90, 80, 70, 60])).status, null);
    assert.equal(examinationResultForSubjects(subjects(80, [95, 90, 80, null, 60])).status, null);
    assert.equal(examinationResultForSubjects([
        { subjectId: "mathematics", subjectName: "Mathematics", mark: 99 }
    ]).status, null);
});

test("English is excluded and best five are highest marks with stable tie ordering", () => {
    const result = examinationResultForSubjects([
        { subjectId: "english-id", subjectName: " English ", mark: 100 },
        { subjectId: "math", subjectName: "Mathematics", mark: 95 },
        { subjectId: "biology", subjectName: "Biology", mark: 80 },
        { subjectId: "chemistry", subjectName: "Chemistry", mark: 80 },
        { subjectId: "physics", subjectName: "Physics", mark: 70 },
        { subjectId: "geography", subjectName: "Geography", mark: 60 },
        { subjectId: "history", subjectName: "History", mark: 55 }
    ]);
    assert.deepEqual(result.bestFiveSubjects.map(subject => subject.subjectId), [
        "math", "biology", "chemistry", "physics", "geography"
    ]);
    assert.equal(result.bestFiveSubjects.some(subject => subject.subjectId === "english-id"), false);
    assert.equal(new Set(result.bestFiveSubjects.map(subject => subject.subjectId)).size, 5);
    assert.equal(result.passedNonEnglishCount, 6);
});

test("class pass/fail totals match each backend-built individual report", () => {
    const rows = [];
    const students = [
        { studentId: "student-pass", name: "Pass Student", english: 65, others: [91, 82, 77, 68, 55, 40] },
        { studentId: "student-fail", name: "Fail Student", english: 49, others: [91, 82, 77, 68, 55, 40] }
    ];
    students.forEach(student => {
        [{ subjectId: "english", subjectName: "English", mark: student.english },
            ...student.others.map((mark, index) => ({
                subjectId: `other-${index}`,
                subjectName: `Subject ${index + 1}`,
                mark
            }))].forEach(subject => rows.push({
            studentId: student.studentId,
            studentName: student.name,
            admissionNumber: `ADM-${student.studentId}`,
            classId: "class-1",
            className: "Form 3",
            stream: "A",
            ...subject,
            position: null,
            remark: ""
        }));
    });
    const reports = buildAdminReports(rows, {
        academicYearId: "year-1",
        academicYear: "2026/2027",
        termId: "term-1",
        termName: "Term 1"
    });
    const passCount = reports.filter(item => item.examinationStatus === "PASS").length;
    const failCount = reports.filter(item => item.examinationStatus === "FAIL").length;
    assert.equal(passCount, 1);
    assert.equal(failCount, 1);
    assert.deepEqual(reports.map(item => item.examinationStatus), ["FAIL", "PASS"]);
});

test("individual downloads are valid A4 PDFs containing the requested student's report", async () => {
    const studentReport = report("1", "Amina Kato", [
        { subjectId: "english-id", subjectName: "English", mark: 65, grade: "C" },
        ...[90, 82, 75, 66, 55].map((mark, index) => ({
            subjectId: `subject-${index}`,
            subjectName: `Subject ${index + 1}`,
            mark,
            grade: "A"
        }))
    ]);
    const pdf = await createStudentReportPdfBuffer(studentReport);
    const content = pdf.toString("latin1");
    const decodedText = [...content.matchAll(/<([0-9a-f]{2,})>/gi)]
        .map(([, value]) => Buffer.from(value, "hex").toString("ascii"))
        .join("");
    assert.ok(pdf.subarray(0, 8).toString("ascii").startsWith("%PDF-"));
    assert.match(content, /%%EOF/);
    assert.match(content, /MediaBox \[0 0 595\.28 841\.89\]/);
    assert.match(decodedText, /Amina Kato/);
    assert.match(decodedText, /65%/);
    assert.match(decodedText, /Examination Result/i);
    assert.match(decodedText, /Average Mark/i);
    assert.match(decodedText, /Overall Grade/i);
    assert.match(decodedText, /Overall Position/i);
    assert.match(decodedText, /OFFICIAL STAMP/i);
    assert.match(decodedText, /GRADING SCALE/i);
    assert.match(decodedText, /GradeMarkRemark/i);
    assert.match(decodedText, /85-100/);
    assert.match(decodedText, /VERY GOOD/i);
    assert.match(decodedText, /GRADING CRITERIA/i);
    assert.doesNotMatch(decodedText, /English \(compulsory\)/i);
    assert.doesNotMatch(decodedText, /Selected best five non-English subjects/i);
});

test("long student names remain grouped in the downloaded PDF information section", async () => {
    const studentName = `Amina ${"Kato ".repeat(24).trim()}`;
    const pdf = await createStudentReportPdfBuffer(report("long-name", studentName, [
        { subjectId: "english-id", subjectName: "English", mark: 75 }
    ]));
    const content = pdf.toString("latin1");
    const decodedText = [...content.matchAll(/<([0-9a-f]{2,})>/gi)]
        .map(([, value]) => Buffer.from(value, "hex").toString("ascii"))
        .join("");

    assert.match(decodedText, new RegExp(studentName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(content, /\/Type \/Page\b/);
});

test("long subject tables paginate without dropping later report content", async () => {
    const subjects = [
        { subjectId: "english-id", subjectName: "English", mark: 75 },
        ...Array.from({ length: 44 }, (_, index) => ({
            subjectId: `long-${index}`,
            subjectName: `Learning Area ${index + 1}`,
            mark: 60 + (index % 30),
            remark: "Consistent progress across the reporting period"
        }))
    ];
    const pdf = await createStudentReportPdfBuffer(report("long", "Long Report Student", subjects));
    const content = pdf.toString("latin1");
    const decodedText = [...content.matchAll(/<([0-9a-f]{2,})>/gi)]
        .map(([, value]) => Buffer.from(value, "hex").toString("ascii"))
        .join("");
    assert.ok((content.match(/\/Type \/Page\b/g) || []).length > 1);
    assert.match(decodedText, /Learning Area 44/);
    assert.match(decodedText, /GRADING CRITERIA/i);
});

test("the second report page includes exact grading descriptions and saved remarks", async () => {
    const studentReport = report("remarks", "Moyo Student", [
        { subjectId: "english", subjectName: "English", mark: 80 }
    ]);
    studentReport.classTeacherRemark = "Continue practicing reading each evening.";
    studentReport.principalRemark = "Promoted to the next class.";
    const content = (await createStudentReportPdfBuffer(studentReport)).toString("latin1");
    const decodedText = [...content.matchAll(/<([0-9a-f]{2,})>/gi)]
        .map(([, value]) => Buffer.from(value, "hex").toString("ascii"))
        .join("");

    assert.equal((content.match(/\/Type \/Page\b/g) || []).length, 2);
    assert.match(decodedText, /GRADING CRITERIA/);
    assert.match(decodedText, /Outstanding understanding of subject content/);
    assert.match(decodedText, /academic cooperation with fell students/);
    assert.match(decodedText, /Continue practicing reading each evening/);
    assert.match(decodedText, /Promoted to the next class/);
});

test("bulk selection excludes incomplete reports and ZIP contains one correct PDF per selected learner", async () => {
    const selected = report("2", "Ben Banda", [
        { subjectId: "english-id", subjectName: "English", mark: 50 },
        ...[80, 70, 60, 55, 50].map((mark, index) => ({
            subjectId: `ben-${index}`,
            subjectName: `Learning Area ${index + 1}`,
            mark
        }))
    ]);
    selected.examinationStatus = "PASS";
    const incomplete = report("3", "Incomplete Student", [
        { subjectId: "english-id", subjectName: "English", mark: 50 },
        { subjectId: "math", subjectName: "Mathematics", mark: 80 }
    ], false);
    const secondSelected = report("4", "Cara Kim", [
        { subjectId: "english-id", subjectName: "English", mark: 65 },
        ...[95, 85, 75, 65, 55].map((mark, index) => ({
            subjectId: `cara-${index}`,
            subjectName: `Area ${index + 1}`,
            mark
        }))
    ]);
    const requested = [
        { studentId: selected.studentId, classId: selected.classId },
        { studentId: secondSelected.studentId, classId: secondSelected.classId },
        { studentId: incomplete.studentId, classId: incomplete.classId }
    ];
    const eligible = selectReportsForDownload([selected, secondSelected, incomplete], requested, true);
    assert.deepEqual(eligible.map(item => item.studentId), ["2", "4"]);
    assert.throws(() => selectReportsForDownload([incomplete], [requested[2]], true), {
        status: 422
    });

    const zip = new yazl.ZipFile();
    const chunks = [];
    const output = new Promise((resolve, reject) => {
        zip.outputStream.on("data", chunk => chunks.push(chunk));
        zip.outputStream.once("end", () => resolve(Buffer.concat(chunks)));
        zip.outputStream.once("error", reject);
    });
    await appendReportPdfsToArchive(zip, eligible);
    zip.end();
    const entries = unzipEntries(await output);
    assert.deepEqual([...entries.keys()], [
        "Ben_Banda_ADM_2_Form3_Term_1_2026_2027_Report.pdf",
        "Cara_Kim_ADM_4_Form3_Term_1_2026_2027_Report.pdf"
    ]);
    for (const [filename, learnerName] of [
        ["Ben_Banda_ADM_2_Form3_Term_1_2026_2027_Report.pdf", "Ben Banda"],
        ["Cara_Kim_ADM_4_Form3_Term_1_2026_2027_Report.pdf", "Cara Kim"]
    ]) {
        const pdf = entries.get(filename);
        assert.ok(pdf.subarray(0, 8).toString("ascii").startsWith("%PDF-"));
        const decodedText = [...pdf.toString("latin1").matchAll(/<([0-9a-f]{2,})>/gi)]
            .map(([, value]) => Buffer.from(value, "hex").toString("ascii"))
            .join("");
        assert.match(decodedText, new RegExp(learnerName));
    }
});

test("download filenames are safe and existing browser print remains wired", async () => {
    assert.equal(safeReportFilename({
        studentName: "Amina / Kato",
        className: "Form 3",
        termName: "Term 1",
        academicYear: "2026/2027"
    }), "Amina_Kato_Form3_Term_1_2026_2027_Report.pdf");
    const dashboard = await readFile(
        new URL("../../js/admin-dashboard.js", import.meta.url),
        "utf8"
    );
    assert.doesNotMatch(dashboard, /English \(compulsory\)/i);
    assert.doesNotMatch(dashboard, /Selected best five non-English subjects/i);
    assert.match(dashboard, /data-print-confirm/);
    assert.match(dashboard, /window\.print\(\)/);
    assert.match(dashboard, /window\.addEventListener\("afterprint", closeAdminPrintPreview/);
    assert.match(dashboard, /function closeAdminPrintPreview\(\)[\s\S]*classList\.remove\("admin-print-preview-open"\)/);
});
