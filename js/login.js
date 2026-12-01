const loginForm = document.querySelector("#loginForm");
const loginMessage = document.querySelector("#loginMessage");
const formDescription = document.querySelector("#formDescription");
const administratorPanel = document.querySelector("#administratorPanel");
const teacherPanel = document.querySelector("#teacherPanel");
const administratorEmail = document.querySelector("#administratorEmail");
const administratorPassword = document.querySelector("#administratorPassword");
const teacherEmail = document.querySelector("#teacherEmail");
const teacherOtp = document.querySelector("#teacherOtp");
const requestOtpButton = document.querySelector("#requestOtpButton");
const resendOtpButton = document.querySelector("#resendOtpButton");
const verifyOtpButton = document.querySelector("#verifyOtpButton");
const otpPanel = document.querySelector("#otpPanel");
const otpStatus = document.querySelector("#otpStatus");

document.querySelectorAll("input[name='role']").forEach(roleInput => {
    roleInput.addEventListener("change", () => setRole(roleInput.value));
});

document.querySelectorAll("[data-password-toggle]").forEach(toggle => {
    toggle.addEventListener("click", () => {
        const input = document.getElementById(toggle.dataset.passwordToggle);
        const isPassword = input.type === "password";
        input.type = isPassword ? "text" : "password";
        toggle.textContent = isPassword ? "Hide" : "Show";
        toggle.setAttribute("aria-label", `${isPassword ? "Hide" : "Show"} password`);
    });
});

loginForm?.addEventListener("submit", async event => {
    event.preventDefault();
    clearLoginMessage();
    if (document.querySelector("input[name='role']:checked")?.value === "teacher") {
        if (otpPanel.hidden) await prepareOtpRequest();
        else await verifyTeacherOtp();
        return;
    }

    if (!administratorEmail.value.trim()) {
        showLoginMessage("Add the administrator email address.", administratorEmail);
        return;
    }
    if (!administratorEmail.checkValidity()) {
        showLoginMessage("Enter a valid administrator email address.", administratorEmail);
        return;
    }
    if (!administratorPassword.value) {
        showLoginMessage("Add the administrator password.", administratorPassword);
        return;
    }

    const button = document.getElementById("loginButton");
    button.disabled = true;
    try {
        await window.EaglesAuth.login(
            administratorEmail.value,
            administratorPassword.value
        );
        administratorPassword.value = "";
        window.location.replace("admin-dashboard.html");
    } catch (error) {
        showLoginMessage(error.message || "Sign-in could not be completed.");
    } finally {
        button.disabled = false;
    }
});

requestOtpButton?.addEventListener("click", event => prepareOtpRequest(event.currentTarget));
resendOtpButton?.addEventListener("click", event => prepareOtpRequest(event.currentTarget));
verifyOtpButton?.addEventListener("click", () => verifyTeacherOtp());

async function verifyTeacherOtp() {
    clearLoginMessage();
    if (!teacherOtp.value.trim()) {
        showLoginMessage("Enter the one-time password from your email.", teacherOtp);
        return;
    }
    if (!teacherOtp.checkValidity()) {
        showLoginMessage("Enter the six-digit OTP.", teacherOtp);
        return;
    }
    verifyOtpButton.disabled = true;
    try {
        await window.EaglesAuth.verifyTeacherOtp(teacherEmail.value.trim(), teacherOtp.value.trim());
        teacherOtp.value = "";
        window.location.replace("teacher-dashboard.html");
    } catch (error) {
        showLoginMessage(error.message || "Teacher sign-in could not be completed.");
    } finally {
        verifyOtpButton.disabled = false;
    }
}

function setRole(role) {
    const isTeacher = role === "teacher";
    administratorPanel.hidden = isTeacher;
    teacherPanel.hidden = !isTeacher;
    administratorEmail.disabled = isTeacher;
    administratorPassword.disabled = isTeacher;
    teacherEmail.disabled = !isTeacher;
    clearLoginMessage();
    document.querySelectorAll(".role-option").forEach(option => {
        option.classList.toggle("is-selected", option.querySelector("input").value === role);
    });
    formDescription.textContent = isTeacher ? "Request a one-time password to continue." : "Use your administrator credentials to continue.";
}

async function prepareOtpRequest(button) {
    clearLoginMessage();
    if (!teacherEmail.value.trim()) {
        showLoginMessage("Add your teacher email address.", teacherEmail);
        return;
    }
    if (!teacherEmail.checkValidity()) {
        showLoginMessage("Enter a valid teacher email address.", teacherEmail);
        return;
    }
    if (button) button.disabled = true;
    try {
        const result = await window.EaglesAuth.sendTeacherOtp(teacherEmail.value.trim());
        otpPanel.hidden = false;
        teacherOtp.disabled = false;
        verifyOtpButton.disabled = false;
        resendOtpButton.disabled = false;
        otpStatus.textContent = result.message || "If eligible, a one-time password has been sent.";
        teacherOtp.focus();
    } catch (error) {
        showLoginMessage(error.message || "One-time password could not be sent.");
    } finally {
        if (button) button.disabled = false;
    }
}

function clearLoginMessage() {
    loginMessage.textContent = "";
    loginMessage.className = "login-message";
}

function showLoginMessage(message, focusTarget) {
    loginMessage.textContent = message;
    loginMessage.classList.add("is-visible");
    focusTarget?.focus();
}
