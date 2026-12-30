const loginForm = document.querySelector("#loginForm");
const loginMessage = document.querySelector("#loginMessage");
const loginEmail = document.querySelector("#loginEmail");
const loginPassword = document.querySelector("#loginPassword");
const loginButton = document.getElementById("loginButton");
const loginStatus = document.querySelector("#loginStatus");
const buttonLabel = loginButton?.querySelector?.(".button-label");
const buttonLabelRestingHtml = buttonLabel?.innerHTML ?? "";
const SIGN_IN_LABEL = "Sign in";
const SIGNING_IN_LABEL = "Signing in...";
let isSigningIn = false;

document.querySelectorAll("[data-password-toggle]").forEach(toggle => {
    toggle.addEventListener("click", () => {
        const input = document.getElementById(toggle.dataset.passwordToggle);
        const isPassword = input.type === "password";
        input.type = isPassword ? "text" : "password";
        toggle.textContent = isPassword ? "Hide" : "Show";
        toggle.setAttribute("aria-label", `${isPassword ? "Hide" : "Show"} password`);
    });
});

function setLoginLoading(loading) {
    isSigningIn = loading;
    if (loginButton) {
        loginButton.disabled = loading;
        loginButton.classList.toggle("is-loading", loading);
        loginButton.setAttribute("aria-busy", loading ? "true" : "false");
        if (buttonLabel) {
            if (loading) {
                buttonLabel.textContent = "Signing in...";
            } else {
                buttonLabel.innerHTML = buttonLabelRestingHtml;
            }
        }
    }
    if (loginForm) {
        loginForm.setAttribute("aria-busy", loading ? "true" : "false");
    }
    if (loginEmail) loginEmail.disabled = loading;
    if (loginPassword) loginPassword.disabled = loading;
    if (loginStatus) {
        loginStatus.textContent = loading ? "Signing in, please wait" : "";
    }
}

loginForm?.addEventListener("submit", async event => {
    event.preventDefault();
    if (isSigningIn) return;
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

    // Loading state stays on through the whole request and until the
    // redirect starts; only a failure restores the form.
    setLoginLoading(true);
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
        setLoginLoading(false);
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
