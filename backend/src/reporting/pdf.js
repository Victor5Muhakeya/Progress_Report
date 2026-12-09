import PDFDocument from "pdfkit";
import { finished } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { gradingCriteria } from "./grading-criteria.js";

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

function drawStudentDetails(document, report) {
    const tableWidth = document.page.width - pageMargin * 2;
    const columnGap = 14;
    const columnWidth = (tableWidth - columnGap) / 2;
    const details = [
        ["Student name", report.studentName],
        ["Admission no.", report.admissionNumber],
        ["Class / stream", [report.className, report.stream].filter(Boolean).join(" / ")],
        ["Academic year", report.academicYear],
        ["Term", report.termName],
        ["Class position", report.overallPosition ?? "-"],
        ["Date issued", report.dateIssued || "-"]
    ];
    const rows = [];
    for (let index = 0; index < details.length; index += 2) {
        const row = details.slice(index, index + 2).map(([label, value]) => ({
            label,
            value: String(value ?? "-")
        }));
        const valueHeights = row.map(item => document.heightOfString(item.value, {
            width: columnWidth - 14,
            font: "Helvetica-Bold",
            fontSize: 9
        }));
        rows.push({ cells: row, height: Math.max(34, ...valueHeights.map(height => height + 18)) });
    }

    const totalHeight = rows.reduce((total, row) => total + row.height, 0) + 10;
    ensureSpace(document, totalHeight, report);
    const startY = document.y;
    document.rect(pageMargin, startY, tableWidth, totalHeight)
        .fillAndStroke("#f3f6f1", "#dfe5df");
    rows.forEach((row, rowIndex) => {
        const rowY = startY + rows.slice(0, rowIndex)
            .reduce((total, previous) => total + previous.height, 0);
        row.cells.forEach((item, columnIndex) => {
            const x = pageMargin + 7 + columnIndex * (columnWidth + columnGap);
            document.font("Helvetica-Bold").fontSize(7).fillColor("#5c6a60")
                .text(item.label.toUpperCase(), x, rowY + 5, {
                    width: columnWidth - 14
                });
            document.font("Helvetica-Bold").fontSize(9).fillColor("#202b25")
                .text(item.value, x, rowY + 16, {
                    width: columnWidth - 14,
                    height: row.height - 19,
                    lineBreak: true
                });
        });
    });
    document.y = startY + totalHeight + 8;
}

function drawPerformanceSummary(document, report) {
    const tableWidth = document.page.width - pageMargin * 2;
    const columnWidth = tableWidth / 4;
    const values = [
        ["Average Mark", report.averageMark === null ? "-" : `${report.averageMark.toFixed(2)}%`],
        ["Overall Grade", report.overallGrade || "-"],
        ["Overall Position", report.overallPosition ?? "-"],
        ["Examination Result", report.examinationStatus || "INCOMPLETE"]
    ];
    const height = 43;
    ensureSpace(document, height, report);
    const y = document.y;
    values.forEach(([label, value], index) => {
        const x = pageMargin + index * columnWidth;
        document.rect(x, y, columnWidth, height)
            .fillAndStroke("#ffffff", "#dfe5df");
        document.font("Helvetica-Bold").fontSize(7).fillColor("#5c6a60")
            .text(label.toUpperCase(), x + 5, y + 6, {
                width: columnWidth - 10,
                align: "center",
                lineBreak: false
            });
        document.font("Helvetica-Bold").fontSize(9).fillColor("#202b25")
            .text(String(value), x + 5, y + 21, {
                width: columnWidth - 10,
                align: "center",
                lineBreak: false,
                ellipsis: true
            });
    });
    document.y = y + height + 6;
}

function drawReportFooter(document, report) {
    const tableWidth = document.page.width - pageMargin * 2;
    const stampWidth = 100;
    const columnGap = 14;
    const scaleX = pageMargin + stampWidth + columnGap;
    const scaleWidth = tableWidth - stampWidth - columnGap;
    const titleHeight = 14;
    const headerHeight = 19;
    const rowHeight = 18;
    const stampHeight = 100;
    const criteria = report.gradingCriteria || gradingCriteria;
    const scaleHeight = headerHeight + rowHeight * criteria.length;
    const contentHeight = titleHeight + Math.max(stampHeight, scaleHeight) + 10;

    ensureSpace(document, contentHeight, report);
    const startY = document.y;
    const stampY = startY + titleHeight;
    document.font("Helvetica-Bold").fontSize(8).fillColor("#202b25")
        .text("OFFICIAL STAMP", pageMargin, startY);
    document.rect(pageMargin, stampY, stampWidth, stampHeight)
        .strokeColor("#8b968d").stroke();

    document.font("Helvetica-Bold").fontSize(9).fillColor("#193b34")
        .text("GRADING SCALE", scaleX, startY, {
            width: scaleWidth,
            align: "center"
        });

    const columnWidths = [
        scaleWidth * 0.18,
        scaleWidth * 0.27,
        scaleWidth * 0.55
    ];
    const drawRow = (values, y, height, { header = false, alternate = false } = {}) => {
        let x = scaleX;
        values.forEach((value, index) => {
            const width = columnWidths[index];
            document.rect(x, y, width, height)
                .fillAndStroke(
                    header ? "#245c4b" : alternate ? "#f1f3f5" : "#ffffff",
                    "#dfe5df"
                );
            document.font(header ? "Helvetica-Bold" : "Helvetica")
                .fontSize(8)
                .fillColor(header ? "#ffffff" : "#202b25")
                .text(value, x + 5, y + 5, {
                    width: width - 10,
                    height: height - 8,
                    lineBreak: false,
                    ellipsis: true
                });
            x += width;
        });
    };

    let rowY = stampY;
    drawRow(["Grade", "Mark", "Remark"], rowY, headerHeight, { header: true });
    rowY += headerHeight;
    criteria.forEach((item, index) => {
        drawRow([
            item.grade,
            item.range,
            item.grade === "F" ? "F" : item.comment
        ], rowY, rowHeight, { alternate: index % 2 === 1 });
        rowY += rowHeight;
    });

    document.y = Math.max(stampY + stampHeight, rowY) + 10;
}

function drawRemarkBox(document, title, remark, report) {
    const width = document.page.width - pageMargin * 2;
    const text = String(remark || "No remark recorded.");
    const textHeight = document.heightOfString(text, {
        width: width - 18,
        font: "Helvetica",
        fontSize: 9,
        lineGap: 2
    });
    const height = Math.max(68, textHeight + 28);
    ensureSpace(document, height + 28, report);
    document.font("Helvetica-Bold").fontSize(9).fillColor("#193b34")
        .text(title.toUpperCase(), pageMargin, document.y);
    document.moveDown(0.5);
    const y = document.y;
    document.rect(pageMargin, y, width, height)
        .fillAndStroke("#f8faf6", "#dfe5df");
    document.font("Helvetica").fontSize(9).fillColor("#202b25")
        .text(text, pageMargin + 9, y + 9, {
            width: width - 18,
            height: height - 18,
            lineGap: 2
        });
    document.y = y + height + 15;
}

function drawReportRemarksPage(document, report) {
    document.addPage();
    drawHeader(document, report);
    document.font("Helvetica-Bold").fontSize(13).fillColor("#193b34")
        .text("GRADING CRITERIA", { align: "center" });
    document.moveDown(0.7);
    document.font("Helvetica").fontSize(8).fillColor("#202b25")
        .text(
            `Student: ${report.studentName}    Class: ${report.className}${report.stream ? ` / ${report.stream}` : ""}`,
            { align: "center" }
        )
        .text(
            `Academic year: ${report.academicYear}    Term: ${report.termName}    Print date: ${report.dateIssued || "-"}`,
            { align: "center" }
        );
    document.moveDown(0.8);

    const tableWidth = document.page.width - pageMargin * 2;
    const columns = [
        { width: tableWidth * 0.23 },
        { width: tableWidth * 0.77 }
    ];
    const headings = ["GRADE", "COMMENT"];
    drawTableRow(document, columns, headings, {
        header: true,
        bold: true,
        report,
        fontSize: 8
    });
    (report.gradingCriteria || gradingCriteria).forEach((criteria, index) => {
        drawTableRow(document, columns, [
            `${criteria.grade} (${criteria.range})`,
            `${criteria.comment}\n${criteria.description}`
        ], {
            report,
            alternate: index % 2 === 1,
            repeatHeader: headings,
            fontSize: 8
        });
    });

    document.moveDown(1);
    drawRemarkBox(document, "Class Teacher", report.classTeacherRemark, report);
    drawRemarkBox(document, "Principal", report.principalRemark, report);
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
    drawStudentDetails(document, report);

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

    sectionTitle(document, "Overall Performance", report);
    drawPerformanceSummary(document, report);

    document.moveDown(1);
    drawReportFooter(document, report);
    drawReportRemarksPage(document, report);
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
