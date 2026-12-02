export function gradeForMark(mark) {
    if (typeof mark !== "number" || !Number.isFinite(mark) || mark < 0 || mark > 100) {
        return null;
    }
    if (mark >= 85) return "A";
    if (mark >= 75) return "B";
    if (mark >= 65) return "C";
    if (mark >= 50) return "D";
    return "F";
}

export function remarkForMark(mark) {
    const grade = gradeForMark(mark);
    return ({
        A: "Excellent",
        B: "Very Good",
        C: "Good",
        D: "Average",
        F: "F"
    })[grade] || "";
}
