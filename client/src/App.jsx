import { useState, useEffect } from "react";
import LoginView from "./components/LoginView";
import ConsultationRoom from "./components/ConsultationRoom";
import AuditAndAnalytics from "./components/AuditAndAnalytics";
import PatientPortal from "./components/PatientPortal";

const SESSION_TOKEN_KEY = "cna_tab_token";
const SESSION_ROLE_KEY = "cna_tab_role";
const SESSION_USER_KEY = "cna_tab_user";

function readInitialSession() {
  try {
    const savedToken = sessionStorage.getItem(SESSION_TOKEN_KEY) || "";
    const savedRole = sessionStorage.getItem(SESSION_ROLE_KEY) || "provider";
    const rawUser = sessionStorage.getItem(SESSION_USER_KEY);
    const savedUser = rawUser ? JSON.parse(rawUser) : null;
    return { token: savedToken, role: savedRole, user: savedUser };
  } catch {
    return { token: "", role: "provider", user: null };
  }
}

export default function App() {
  const initial = readInitialSession();
  const [token, setToken] = useState(initial.token);
  const [role, setRole] = useState(initial.role);
  const [user, setUser] = useState(initial.user);
  const [activeTab, setActiveTab] = useState("consult");

  useEffect(() => {
    try {
      localStorage.removeItem("cna_token");
      localStorage.removeItem("cna_role");
      localStorage.removeItem("cna_user");
      localStorage.removeItem("cna_provider");
    } catch {}
  }, []);

  function handleLogin(newToken, userRole, userProfile) {
    let resolvedRole = "provider";
    let resolvedUser = null;

    if (typeof userRole === "object" && userRole !== null) {
      resolvedUser = userRole;
      resolvedRole = userRole.patientCode ? "patient" : "provider";
    } else {
      resolvedUser = userProfile || null;
      resolvedRole =
        userRole === "patient" || resolvedUser?.patientCode ? "patient" : "provider";
    }

    setToken(newToken);
    setRole(resolvedRole);
    setUser(resolvedUser);

    try {
      sessionStorage.setItem(SESSION_TOKEN_KEY, newToken);
      sessionStorage.setItem(SESSION_ROLE_KEY, resolvedRole);
      if (resolvedUser) {
        sessionStorage.setItem(SESSION_USER_KEY, JSON.stringify(resolvedUser));
      } else {
        sessionStorage.removeItem(SESSION_USER_KEY);
      }
    } catch {}
  }

  function handleLogout() {
    setToken("");
    setRole("provider");
    setUser(null);
    setActiveTab("consult");

    try {
      sessionStorage.removeItem(SESSION_TOKEN_KEY);
      sessionStorage.removeItem(SESSION_ROLE_KEY);
      sessionStorage.removeItem(SESSION_USER_KEY);
    } catch {}
  }

  if (!token) {
    return <LoginView onLogin={handleLogin} />;
  }

  if (role === "patient" || user?.patientCode) {
    return <PatientPortal token={token} patient={user} onLogout={handleLogout} />;
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand-area">
          <strong>Conversation Notes Assistant</strong>
          <span className="pill pill-green">Zero-Audio-Retention Active</span>
        </div>

        <nav className="nav-tabs">
          <button
            type="button"
            className={`tab-btn ${activeTab === "consult" ? "active" : ""}`}
            onClick={() => setActiveTab("consult")}
          >
            Consultation Workspace
          </button>
          <button
            type="button"
            className={`tab-btn ${activeTab === "audit" ? "active" : ""}`}
            onClick={() => setActiveTab("audit")}
          >
            Audit &amp; Analytics
          </button>
        </nav>

        <div className="user-area">
          <span>
            {user?.name} ({user?.specialty})
          </span>
          <button type="button" className="btn btn-ghost btn-sm" onClick={handleLogout}>
            Sign Out
          </button>
        </div>
      </header>

      <main className="main-container">
        {activeTab === "consult" ? (
          <ConsultationRoom token={token} provider={user} />
        ) : (
          <AuditAndAnalytics token={token} />
        )}
      </main>
    </div>
  );
}