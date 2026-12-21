(() => {
    "use strict";

    const form = document.getElementById("setupForm");
    const passwordInput = document.getElementById("newPassword");
    const confirmInput = document.getElementById("confirmPassword");
    const button = document.getElementById("savePasswordButton");
    const message = document.getElementById("setupMessage");
    const status = document.getElementById("setupStatus");
    const welcomeHeading = document.getElementById("welcomeHeading");
    const description = document.getElementById("setupDescription");
    const hashParameters = new URLSearchParams(window.location.hash.slice(1));
    const queryParameters = new URLSearchParams(window.location.search);
    let accessToken = hashParameters.get("access_token") || queryParameters.get("access_token");
    const tokenHash = hashParameters.get("token_hash") || queryParameters.get("token_hash");

    console.info("Teacher setup URL token diagnostics.", {
        hashPresent: Boolean(window.location.hash),
        hashParameterNames: [...hashParameters.keys()],
        queryPresent: Boolean(window.location.search),
        queryParameterNames: [...queryParameters.keys()],
        accessTokenPresent: Boolean(accessToken),
        tokenHashPresent: Boolean(tokenHash),
        inviteTypePresent: hashParameters.get("type") === "invite" ||
            queryParameters.get("type") === "invite"
    });

    if (window.location.hash || queryParameters.has("access_token") ||
        queryParameters.has("token_hash")) {
        window.history.replaceState(null, "", window.location.pathname);
    }

    function showStatus(text) {
        status.textContent = text;
        status.classList.add("is-visible");
    }

    function showError(text, target) {
        message.textContent = text;
        message.classList.add("is-visible");
        target?.focus();
    }

    async function initialize() {
        if (!accessToken && !tokenHash) {
            showStatus("Open the sign-in link in your email to set your password.");
            return;
        }

        try {
            const setup = accessToken
                ? await window.EaglesAuth.teacherSetup(accessToken)
                : await window.EaglesAuth.teacherVerifyInvite(tokenHash);
            if (!accessToken) accessToken = setup.accessToken;
            const setupRole = setup.account?.role || "teacher";
            window.sessionStorage.setItem("eagles_setup_role", setupRole);
            if (setup.hasPassword) {
                window.location.replace("login.html?message=already-password");
                return;
            }
            welcomeHeading.textContent = `Welcome, ${setup.teacher.name}.`;
            description.textContent = "Create your password to finish setup.";
            form.hidden = false;
            status.textContent = "";
            status.classList.remove("is-visible");
        } catch (error) {
            showStatus(error.message || "This sign-in link is invalid or expired. Ask the administrator to resend your invite.");
        }
    }

    form.addEventListener("submit", async event => {
        event.preventDefault();
        message.textContent = "";
        message.classList.remove("is-visible");

        if (!passwordInput.value || !confirmInput.value) {
            showError("Enter and confirm your new password.", !passwordInput.value ? passwordInput : confirmInput);
            return;
        }
        if (passwordInput.value.length < 8 || passwordInput.value.length > 128) {
            showError("Password must be between 8 and 128 characters.", passwordInput);
            return;
        }
        if (passwordInput.value !== confirmInput.value) {
            showError("Passwords do not match.", confirmInput);
            return;
        }

        button.disabled = true;
        try {
            await window.EaglesAuth.teacherSetPassword(accessToken, passwordInput.value);
            passwordInput.value = "";
            confirmInput.value = "";
            const setupRole = window.sessionStorage.getItem("eagles_setup_role") || "teacher";
            window.sessionStorage.removeItem("eagles_setup_role");
            window.location.replace(setupRole === "admin" ? "admin-dashboard.html" : "teacher-dashboard.html");
        } catch (error) {
            if (error.message === "Teacher already has a password. Sign in.") {
                window.location.replace("login.html?message=already-password");
                return;
            }
            showError(error.message || "Teacher password could not be saved.");
        } finally {
            button.disabled = false;
        }
    });

    initialize();
})();
