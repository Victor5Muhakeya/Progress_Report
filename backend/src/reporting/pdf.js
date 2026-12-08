import PDFDocument from "pdfkit";
import { finished } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const logoPath = fileURLToPath(new URL("../../../asserts/images/images.jpg", import.meta.url));
const pageMargin = 36;

function drawHeader(document, report) {
    const pageWidth = document.page.width;
    document.image(logoPath, pageMargin, 30, { fit: [46, 46] });
    document.font("Helvetica-Bold").fontSize(18).fillColor("#193b34")
        .text("Eagles Rising High School", pageMargin + 56, 33, {
            width: pageWidth - pageMargin * 2 - 56,
            align: "center"
        });
    document.font("Helvetica").fontSize(9).fillColor("#5e6b63")
        .text("Soaring Towards Excellence", pageMargin + 56, 56, {
            width: pageWidth - pageMargin * 2 - 56,
            align: "center"
        });
    document.moveTo(pageMargin, 84).lineTo(pageWidth - pageMargin, 84)
        .lineWidth(1.5).strokeColor("#193b34").stroke();
    document.y = 96;
}

function ensureSpace(document, height, report) {
    if (document.y + height <= document.page.height - pageMargin) return;
    document.addPage();
    drawHeader(document, report);
}

function sectionTitle(document, title, report) {
    ensureSpace(document, 25, report);
    document.moveDown(0.5).font("Helvetica-Bold").fontSize(10)
        .fillColor("#193b34").text(title.toUpperCase());
    document.moveDown(0.4);
}

function drawTableRow(document, columns, values, options = {}) {
    const padding = 5;
    const fontSize = options.fontSize || 8;
    const heights = values.map((value, index) => document.heightOfString(String(value), {
        width: columns[index].width - padding * 2,
        font: options.bold ? "Helvetica-Bold" : "Helvetica",
        fontSize
    }));
    const height = Math.max(19, ...heights.map(value => value + padding * 2));
    if (document.y + height + 1 > document.page.height - pageMargin) {
        document.addPage();
        drawHeader(document, options.report);
        if (options.repeatHeader) {
            drawTableRow(document, columns, options.repeatHeader, {
                header: true,
                bold: true,
                report: options.report,
                fontSize
            });
        }
    }
    const rowY = document.y;
    const x = pageMargin;
    let currentX = x;
    values.forEach((value, index) => {
        const column = columns[index];
        document.rect(currentX, rowY, column.width, height)
            .fillAndStroke(options.header ? "#245c4b" : options.alternate ? "#f1f3f5" : "#ffffff",
                "#dfe5df");
        document.font(options.bold || options.header ? "Helvetica-Bold" : "Helvetica")
            .fontSize(fontSize)
            .fillColor(options.header ? "#ffffff" : "#202b25")
            .text(String(value), currentX + padding, rowY + padding, {
                width: column.width - padding * 2,
                height: height - padding * 2,
                lineBreak: true,
                ellipsis: true
            });
        currentX += column.width;
    });
    document.y = rowY + height;
}

export function safeReportFilename(report) {
    const clean = value => String(value || "")
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[^A-Za-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "");
    const className = String(report.className || "").replace(/\s+/g, "");
    const parts = [
        clean(report.studentName),
        clean(report.admissionNumber),
        clean(className),
        clean(report.termName),
        clean(report.academicYear),
        "Report"
    ].filter(Boolean);
    return `${parts.join("_") || "Student_Report"}.pdf`;
}

export function createStudentReportPdf(report) {
    const document = new PDFDocument({
        size: "A4",
        margins: { top: pageMargin, right: pageMargin, bottom: pageMargin, left: pageMargin },
        compress: false,
        info: {
            Title: `${report.studentName} Progress Report`,
            Author: "Eagles Rising High School"
        }
    });
    drawHeader(document, report);
    document.font("Helvetica-Bold").fontSize(12).fillColor("#202b25")
        .text(`STUDENT PROGRESS REPORT - ${report.termName}`, {
            align: "center"
        });
    document.moveDown(0.9);

    if (!report.isComplete) {
        document.font("Helvetica-Bold").fontSize(9).fillColor("#8c1717")
            .text(`INCOMPLETE REPORT - ${report.markedSubjectCount} of ${report.expectedSubjectCount} subjects filled`);
        document.moveDown(0.6);
    }

    sectionTitle(document, "Student Information", report);
    const details = [
        ["Student name", report.studentName],
        ["Admission no.", report.admissionNumber],
        ["Class / stream", [report.className, report.stream].filter(Boolean).join(" / ")],
        ["Academic year", report.academicYear],
        ["Class position", report.overallPosition ?? "-"],
        ["Date issued", report.dateIssued || "-"]
    ];
    const detailColumnWidth = (document.page.width - pageMargin * 2 - 20) / 3;
    details.forEach(([label, value], index) => {
        const column = index % 3;
        const row = Math.floor(index / 3);
        const x = pageMargin + column * (detailColumnWidth + 10);
        const y = document.y + row * 32;
        document.font("Helvetica-Bold").fontSize(7).fillColor("#5c6a60")
            .text(String(label).toUpperCase(), x, y, { width: detailColumnWidth });
        document.font("Helvetica-Bold").fontSize(9).fillColor("#202b25")
            .text(String(value ?? "-"), x, y + 11, { width: detailColumnWidth });
    });
    document.y += 72;

    sectionTitle(document, "Academic Performance", report);
    const tableWidth = document.page.width - pageMargin * 2;
    const columns = [
        { width: tableWidth * 0.30 },
        { width: tableWidth * 0.16 },
        { width: tableWidth * 0.12 },
        { width: tableWidth * 0.10 },
        { width: tableWidth * 0.32 }
    ];
    const headings = ["Learning Area", "Position", "Mark", "Grade", "Teacher's Remark"];
    drawTableRow(document, columns, headings, {
        header: true,
        bold: true,
        report,
        fontSize: 8
    });
    report.subjects.forEach((subject, index) => {
        const missing = subject.mark === null || subject.mark === undefined || subject.mark === "";
        drawTableRow(document, columns, [
            subject.subjectName,
            missing ? "-" : subject.position ?? "-",
            missing ? "-" : `${subject.mark}%`,
            missing ? "-" : subject.grade || "-",
            missing ? "-" : subject.remark || "-"
        ], {
            report,
            alternate: index % 2 === 1,
            repeatHeader: headings
        });
    });

    sectionTitle(document, "Examination Result", report);
    const english = report.englishMark === null || report.englishMark === undefined
        ? "Not submitted"
        : `${report.englishMark}%`;
    const bestFive = report.bestFiveSubjects.length
        ? report.bestFiveSubjects.map(subject => `${subject.subjectName} (${subject.mark}%)`).join(", ")
        : "No non-English marks submitted";
    document.font("Helvetica-Bold").fontSize(9).fillColor("#202b25")
        .text(`English (compulsory): ${english}`);
    document.moveDown(0.35);
    document.font("Helvetica").fontSize(8)
        .text(`Selected best five non-English subjects: ${bestFive}`);
    document.moveDown(0.45);
    document.font("Helvetica-Bold").fontSize(9)
        .text(`Result: ${report.examinationStatus || "INCOMPLETE"}`);
    document.font("Helvetica").fontSize(8)
        .text(`Average Mark: ${report.averageMark === null ? "-" : `${report.averageMark.toFixed(2)}%`}    Overall Grade: ${report.overallGrade || "-"}    Overall Position: ${report.overallPosition ?? "-"}`);

    sectionTitle(document, "Grading Scale", report);
    const gradeColumns = [
        { width: tableWidth * 0.2 },
        { width: tableWidth * 0.3 },
        { width: tableWidth * 0.5 }
    ];
    drawTableRow(document, gradeColumns, ["Grade", "Mark", "Remark"], {
        header: true,
        bold: true,
        report,
        fontSize: 8
    });
    [
        ["A", "85-100", "Excellent"],
        ["B", "75-84", "Very Good"],
        ["C", "65-74", "Good"],
        ["D", "50-64", "Average"],
        ["F", "0-49", "F"]
    ].forEach((row, index) => drawTableRow(document, gradeColumns, row, {
        report,
        alternate: index % 2 === 1
    }));

    ensureSpace(document, 68, report);
    document.moveDown(1);
    document.font("Helvetica").fontSize(8).fillColor("#202b25")
        .text("Class Teacher: __________________", pageMargin, document.y, { continued: true })
        .text("   Headteacher: __________________", { continued: true })
        .text("   Date: __________________");
    return document;
}

export function createStudentReportPdfBuffer(report) {
    return new Promise((resolve, reject) => {
        const document = createStudentReportPdf(report);
        const chunks = [];
        document.on("data", chunk => chunks.push(chunk));
        document.once("error", reject);
        document.once("end", () => resolve(Buffer.concat(chunks)));
        document.end();
    });
}

export async function appendReportPdfsToArchive(archive, reports) {
    for (const report of reports) {
        const document = createStudentReportPdf(report);
        const completed = finished(document);
        archive.addReadStream(document, safeReportFilename(report));
        document.end();
        await completed;
    }
}
