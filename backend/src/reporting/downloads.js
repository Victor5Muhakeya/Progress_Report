export function selectReportsForDownload(allReports, requestedReports, bulk) {
    const availableReports = new Map(allReports.map(report =>
        [`${report.studentId}:${report.classId}`, report]
    ));
    const uniqueRequested = new Map(requestedReports.map(report =>
        [`${report.studentId}:${report.classId}`, report]
    ));
    const selected = [...uniqueRequested.keys()].map(key => availableReports.get(key));
    if (selected.some(report => !report)) {
        const error = new Error("One or more selected reports were not found.");
        error.status = 404;
        throw error;
    }
    if (!bulk && selected.length !== 1) {
        const error = new Error("Download one student report at a time.");
        error.status = 400;
        throw error;
    }
    const eligible = bulk ? selected.filter(report => report.isComplete) : selected;
    if (!eligible.length) {
        const error = new Error("No selected reports are complete and eligible for bulk download.");
        error.status = 422;
        throw error;
    }
    return eligible;
}
