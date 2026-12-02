const loginForm = document.querySelector("#loginForm");
const loginMessage = document.querySelector("#loginMessage");
const loginEmail = document.querySelector("#loginEmail");
const loginPassword = document.querySelector("#loginPassword");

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
    if (!loginEmail.value.trim()) {
        showLoginMessage("Add your email address.", loginEmail);
        return;
    }
    if (!loginEmail.checkValidity()) {
        showLoginMessage("Enter a valid email address.", loginEmail);
        return;
    }
    if (!loginPassword.value) {
        showLoginMessage("Add your password.", loginPassword);
        return;
    }

    const button = document.getElementById("loginButton");
    button.disabled = true;
    try {
        try {
            await window.EaglesAuth.login(loginEmail.value, loginPassword.value);
            loginPassword.value = "";
            window.location.replace("admin-dashboard.html");
            return;
        } catch {
            await window.EaglesAuth.teacherLogin(loginEmail.value, loginPassword.value);
            loginPassword.value = "";
            window.location.replace("teacher-dashboard.html");
            return;
        }
    } catch {
        showLoginMessage("Invalid email or password.");
    } finally {
        button.disabled = false;
    }
});

function clearLoginMessage() {
    loginMessage.textContent = "";
    loginMessage.className = "login-message";
}

function showLoginMessage(message, focusTarget) {
    loginMessage.textContent = message;
    loginMessage.classList.add("is-visible");
    focusTarget?.focus();
}

if (new URLSearchParams(window.location.search).get("message") === "already-password") {
    showLoginMessage("You already have a password. Sign in.");
}
