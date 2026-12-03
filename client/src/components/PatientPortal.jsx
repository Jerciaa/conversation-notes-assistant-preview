import { useEffect, useState, useRef } from "react";
import { apiRequest } from "../api";

const ICE_SERVERS = {
  iceServers: [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
    {
      urls: [
        "turn:openrelay.metered.ca:80",
        "turn:openrelay.metered.ca:443",
        "turns:openrelay.metered.ca:443?transport=tcp"
      ],
      username: "openrelayproject",
      credential: "openrelayproject"
    }
  ],
};

function formatDateTime(value) {
  if (!value) return "";
  return new Date(value).toLocaleString("en-IN", {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

function formatShortTime(value) {
  if (!value) return "";
  return new Date(value).toLocaleTimeString("en-IN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export default function PatientPortal({ token, patient, onLogout }) {
  const [data, setData] = useState({ patient: patient || {}, callLogs: [], appointments: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [statusMessage, setStatusMessage] = useState("");
  const [callConnected, setCallConnected] = useState(false);
  const [answeringCallId, setAnsweringCallId] = useState("");
  const [reconsentingId, setReconsentingId] = useState("");

  const [showLiveSubtitles, setShowLiveSubtitles] = useState(true);
  const [interimSubtitle, setInterimSubtitle] = useState("");
  const [speechSupported, setSpeechSupported] = useState(true);

  const [availabilityStatus, setAvailabilityStatus] = useState(
    patient?.availabilityStatus || "AVAILABLE_NOW"
  );
  const [availabilityNote, setAvailabilityNote] = useState(
    patient?.availabilityNote || ""
  );
  const [savingAvailability, setSavingAvailability] = useState(false);

  const peerRef = useRef(null);
  const localStreamRef = useRef(null);
  const remoteAudioRef = useRef(null);
  const appliedProviderIceCountRef = useRef(0);
  const recognitionRef = useRef(null);
  const captionsEndRef = useRef(null);

  async function loadPortal(silent = false) {
    if (!silent) setLoading(true);
    try {
      const res = await apiRequest("/api/patient-portal/dashboard", {}, token);
      setData(res);
      if (!silent && res.patient) {
        setAvailabilityStatus(res.patient.availabilityStatus || "AVAILABLE_NOW");
        setAvailabilityNote(res.patient.availabilityNote || "");
      }
      setError("");
    } catch (err) {
      if (!silent) setError(err.message);
    } finally {
      if (!silent) setLoading(false);
    }
  }

  function stopLiveSubtitleRecognition() {
    if (recognitionRef.current) {
      try {
        recognitionRef.current.onend = null;
        recognitionRef.current.stop();
      } catch {}
      recognitionRef.current = null;
    }
    setInterimSubtitle("");
  }

  function cleanupCallResources() {
    stopLiveSubtitleRecognition();
    if (peerRef.current) {
      peerRef.current.close();
      peerRef.current = null;
    }
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((t) => t.stop());
      localStreamRef.current = null;
    }
    appliedProviderIceCountRef.current = 0;
    setCallConnected(false);
  }

  useEffect(() => {
    loadPortal(false);
    const interval = setInterval(() => {
      loadPortal(true);
    }, 1500);
    return () => {
      clearInterval(interval);
      stopLiveSubtitleRecognition();
      cleanupCallResources();
    };
  }, [token]);

  const profile = data.patient || patient || {};
  const incomingCalls = data.callLogs.filter(
    (log) => log.status === "CALL_RINGING" || (log.status === "CONSENT_REQUIRED" && log.consentStatus === "PENDING")
  );
  const activeCalls = data.callLogs.filter((log) => log.status === "IN_CALL");
  const currentActiveCall = activeCalls[0] || null;
  const hasActiveOrAnsweringCall = Boolean(currentActiveCall || answeringCallId);

  useEffect(() => {
    const canRunSubtitles =
      Boolean(currentActiveCall) &&
      currentActiveCall.status === "IN_CALL" &&
      currentActiveCall.consentStatus === "GRANTED" &&
      showLiveSubtitles;

    if (!canRunSubtitles) {
      stopLiveSubtitleRecognition();
      return;
    }

    const SpeechRecognition =
      window.SpeechRecognition || window.webkitSpeechRecognition;

    if (!SpeechRecognition) {
      setSpeechSupported(false);
      return;
    }

    setSpeechSupported(true);
    const recognition = new SpeechRecognition();
    recognition.lang = "en-IN";
    recognition.continuous = true;
    recognition.interimResults = true;

    recognition.onresult = (event) => {
      let interim = "";
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const result = event.results[i];
        const spokenText = (result[0]?.transcript || "").trim();
        if (!spokenText) continue;

        if (result.isFinal) {
          setInterimSubtitle("");
          apiRequest(
            `/api/patient-portal/visits/${currentActiveCall.id}/captions`,
            {
              method: "POST",
              body: JSON.stringify({ text: spokenText }),
            },
            token
          ).catch(() => {});
        } else {
          interim += (interim ? " " : "") + spokenText;
        }
      }
      setInterimSubtitle(interim);
    };

    recognition.onerror = () => {};

    recognition.onend = () => {
      if (recognitionRef.current === recognition) {
        try {
          recognition.start();
        } catch {}
      }
    };

    recognitionRef.current = recognition;
    try {
      recognition.start();
    } catch {}

    return () => {
      if (recognitionRef.current === recognition) {
        stopLiveSubtitleRecognition();
      }
    };
  }, [
    currentActiveCall?.id,
    currentActiveCall?.status,
    currentActiveCall?.consentStatus,
    showLiveSubtitles,
    token,
  ]);

  useEffect(() => {
    if (showLiveSubtitles && captionsEndRef.current) {
      captionsEndRef.current.scrollIntoView({ behavior: "smooth" });
    }
  }, [currentActiveCall?.liveCaptions?.length, interimSubtitle, showLiveSubtitles]);

  useEffect(() => {
    if (!currentActiveCall) {
      if (peerRef.current) cleanupCallResources();
      return;
    }

    async function syncProviderIce() {
      const pc = peerRef.current;
      if (!pc) return;
      const candidates = currentActiveCall.providerIceCandidates || [];
      if (candidates.length > appliedProviderIceCountRef.current) {
        for (let i = appliedProviderIceCountRef.current; i < candidates.length; i += 1) {
          try {
            await pc.addIceCandidate(new RTCIceCandidate(candidates[i]));
          } catch (err) {
            console.error("Error adding doctor ICE candidate:", err);
          }
        }
        appliedProviderIceCountRef.current = candidates.length;
      }
    }

    syncProviderIce();
  }, [currentActiveCall]);

  async function handleSendAvailability(e) {
    e.preventDefault();
    setSavingAvailability(true);
    setError("");
    setStatusMessage("");
    try {
      const res = await apiRequest(
        "/api/patient-portal/availability",
        {
          method: "POST",
          body: JSON.stringify({ availabilityStatus, availabilityNote }),
        },
        token
      );
      setData((prev) => ({ ...prev, patient: res.patient }));
      setStatusMessage("Call availability sent to your doctor.");
    } catch (err) {
      setError(err.message);
    } finally {
      setSavingAvailability(false);
    }
  }

  async function handleAnswerCall(call) {
    if (hasActiveOrAnsweringCall) return;
    setError("");
    setAnsweringCallId(call.id);
    setStatusMessage("Connecting live audio and approving consent...");
    try {
      cleanupCallResources();
      let answerPayload = null;

      if (call.webrtcOffer) {
        const localStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        localStreamRef.current = localStream;

        const pc = new RTCPeerConnection(ICE_SERVERS);
        peerRef.current = pc;

        localStream.getTracks().forEach((track) => {
          pc.addTrack(track, localStream);
        });

        pc.ontrack = (event) => {
          const [stream] = event.streams;
          if (remoteAudioRef.current) {
            remoteAudioRef.current.srcObject = stream;
            remoteAudioRef.current.play().catch(() => {});
          }
          setCallConnected(true);
        };

        pc.onicecandidate = (event) => {
          if (event.candidate) {
            apiRequest(
              `/api/patient-portal/visits/${call.id}/call/ice`,
              {
                method: "POST",
                body: JSON.stringify({ candidate: event.candidate.toJSON() }),
              },
              token
            ).catch(() => {});
          }
        };

        await pc.setRemoteDescription(new RTCSessionDescription(call.webrtcOffer));

        const initialCandidates = call.providerIceCandidates || [];
        for (let i = 0; i < initialCandidates.length; i += 1) {
          await pc.addIceCandidate(new RTCIceCandidate(initialCandidates[i])).catch(() => {});
        }
        appliedProviderIceCountRef.current = initialCandidates.length;

        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        answerPayload = pc.localDescription
          ? { type: pc.localDescription.type, sdp: pc.localDescription.sdp }
          : null;
        setCallConnected(true);
      }

      await apiRequest(
        `/api/patient-portal/visits/${call.id}/answer`,
        {
          method: "POST",
          body: JSON.stringify({ answer: answerPayload }),
        },
        token
      );
      setStatusMessage("Live voice call connected and consent approved. Speak naturally with your doctor.");
      await loadPortal(true);
    } catch (err) {
      cleanupCallResources();
      setError("Could not answer call: " + err.message);
    } finally {
      setAnsweringCallId("");
    }
  }

  async function handleDeclineCall(visitId) {
    setError("");
    setStatusMessage("");
    try {
      cleanupCallResources();
      await apiRequest(`/api/patient-portal/visits/${visitId}/decline`, { method: "POST" }, token);
      setStatusMessage("Incoming call declined. Your consultation remains scheduled.");
      await loadPortal(true);
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleHangUpCall(visitId) {
    setError("");
    setStatusMessage("");
    try {
      cleanupCallResources();
      const res = await apiRequest(`/api/patient-portal/visits/${visitId}/hangup`, { method: "POST" }, token);
      setStatusMessage(
        res.noConsent
          ? "Call ended. No audio or SOAP notes were recorded."
          : "Call cut. Your consent remains active."
      );
      await loadPortal(true);
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleWithdrawConsent(visitId, isInCall = false) {
    const confirmed = window.confirm(
      isInCall
        ? "Withdraw consent now? All prior observed clinical notes and audio buffers will vanish immediately while your live voice call stays connected. You can re-consent anytime later during the call."
        : "Withdraw consent? This will permanently delete and purge this consultation record."
    );
    if (!confirmed) return;

    setError("");
    setStatusMessage("");
    try {
      stopLiveSubtitleRecognition();
      if (!isInCall) {
        cleanupCallResources();
      }
      const res = await apiRequest(
        `/api/patient-portal/visits/${visitId}/consent/withdraw`,
        { method: "POST" },
        token
      );
      setStatusMessage(
        res.inCall
          ? "Consent withdrawn and all observed records purged. Your voice call continues — click Re-Consent anytime to resume clinical note creation."
          : "Consent withdrawn and consultation data permanently purged."
      );
      await loadPortal(true);
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleReconsentMidCall(visitId) {
    setError("");
    setStatusMessage("");
    setReconsentingId(visitId);
    try {
      await apiRequest(
        `/api/patient-portal/visits/${visitId}/consent/reconsent`,
        { method: "POST" },
        token
      );
      setStatusMessage(
        "Consent re-granted! Clinical note capture and live subtitles have resumed fresh from this point in the call."
      );
      await loadPortal(true);
    } catch (err) {
      setError(err.message);
    } finally {
      setReconsentingId("");
    }
  }

  return (
    <div className="app-shell">
      <audio ref={remoteAudioRef} autoPlay playsInline style={{ display: "none" }} />

      <header className="topbar">
        <div className="brand-area">
          <strong>Patient Care Portal</strong>
          <span className="pill pill-blue">{profile.patientCode || "Patient"}</span>
        </div>

        <div className="user-area">
          <span>
            {profile.name} ({profile.email})
          </span>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => loadPortal(false)}>
            Refresh
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onLogout}>
            Sign Out
          </button>
        </div>
      </header>

      <main className="main-container">
        {error && <div className="alert alert-error">{error}</div>}
        {statusMessage && <div className="alert alert-info">{statusMessage}</div>}

        {incomingCalls.map((call) => (
          <section
            key={call.id}
            className="card"
            style={{
              border: "2px solid #2563eb",
              background: "#eff6ff",
              marginBottom: "1.25rem",
            }}
          >
            <div className="badge-row" style={{ marginBottom: "0.5rem" }}>
              <span className="pill pill-blue">
                {call.status === "CALL_RINGING" ? "Incoming Live Voice Call" : "Consent Requested"}
              </span>
              <span className="pill pill-green">{formatDateTime(call.date)}</span>
            </div>
            <h2 style={{ marginTop: 0 }}>
              {call.doctorName} ({call.doctorSpecialty}) is calling for your {call.visitType}
            </h2>
            <p style={{ marginBottom: "1rem" }}>
              Answering connects your microphone and speaker for a live consultation call and grants explicit consent for in-memory clinical transcription (zero raw audio is stored).
            </p>
            <div className="consent-actions">
              <button
                type="button"
                className="btn btn-success"
                disabled={hasActiveOrAnsweringCall}
                onClick={() => handleAnswerCall(call)}
              >
                {answeringCallId === call.id
                  ? "Connecting..."
                  : currentActiveCall
                  ? "Busy in Another Call"
                  : "Answer Call & Approve Consent"}
              </button>
              {call.status === "CALL_RINGING" && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => handleDeclineCall(call.id)}
                >
                  Decline Call
                </button>
              )}
              <button
                type="button"
                className="btn btn-danger btn-sm"
                onClick={() => handleWithdrawConsent(call.id, false)}
              >
                Withdraw Consent &amp; Purge
              </button>
            </div>
          </section>
        ))}

        {activeCalls.map((call) => {
          const isConsentWithdrawn = call.consentStatus === "WITHDRAWN";
          const liveCaptionsList = call.liveCaptions || [];
          return (
            <section
              key={call.id}
              className="card"
              style={{
                border: isConsentWithdrawn ? "2px solid #d97706" : "2px solid #16a34a",
                background: isConsentWithdrawn ? "#fffbeb" : "#f0fdf4",
                marginBottom: "1.25rem",
              }}
            >
              <div className="header-split">
                <div>
                  <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
                    <span className={`pill ${isConsentWithdrawn ? "pill-blue" : "pill-green"}`}>
                      {isConsentWithdrawn
                        ? "Voice Call Active — Consent Withdrawn (Notes Paused & Purged)"
                        : callConnected
                        ? "Connected — Live Two-Way Audio Active"
                        : "In Call — Consent Active"}
                    </span>
                    <span className="pill pill-blue">{formatDateTime(call.date)}</span>
                  </div>
                  <h2 style={{ marginTop: "0.5rem", marginBottom: "0.25rem" }}>
                    Speaking with {call.doctorName} ({call.doctorSpecialty})
                  </h2>
                  <p className="subtitle" style={{ marginBottom: 0 }}>
                    {isConsentWithdrawn
                      ? "Your voice call is still live, and all prior observed records have been purged. Click Re-Consent anytime to resume creating notes from this point forward."
                      : "Your microphone is live and you can hear your doctor directly through your speakers."}
                  </p>
                </div>
                <div className="consent-actions">
                  {!isConsentWithdrawn && (
                    <button
                      type="button"
                      className={`btn btn-sm ${showLiveSubtitles ? "btn-primary" : "btn-ghost"}`}
                      onClick={() => setShowLiveSubtitles((prev) => !prev)}
                    >
                      {showLiveSubtitles ? "Hide Live Subtitles" : "Show Live Subtitles"}
                    </button>
                  )}
                  {isConsentWithdrawn ? (
                    <button
                      type="button"
                      className="btn btn-success"
                      disabled={reconsentingId === call.id}
                      onClick={() => handleReconsentMidCall(call.id)}
                    >
                      {reconsentingId === call.id
                        ? "Re-Consenting..."
                        : "Re-Consent & Resume Clinical Notes"}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      onClick={() => handleWithdrawConsent(call.id, true)}
                    >
                      Withdraw Consent (Keep Call)
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => handleHangUpCall(call.id)}
                  >
                    {isConsentWithdrawn ? "Cut Call" : "Cut Call (Keep Consent)"}
                  </button>
                </div>
              </div>

              {!isConsentWithdrawn && showLiveSubtitles && (
                <div
                  style={{
                    marginTop: "0.9rem",
                    padding: "0.75rem 0.9rem",
                    borderRadius: "8px",
                    background: "#0f172a",
                    color: "#f8fafc",
                    border: "1px solid #334155",
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      marginBottom: "0.45rem",
                      fontSize: "0.8rem",
                      color: "#94a3b8",
                    }}
                  >
                    <span>
                      <strong style={{ color: "#38bdf8" }}>LIVE SUBTITLES (ENGLISH)</strong> — Doctor &amp; Patient
                    </span>
                    {!speechSupported && (
                      <span style={{ color: "#fbbf24" }}>
                        Browser speech recognition unavailable; showing doctor captions only
                      </span>
                    )}
                  </div>

                  <div
                    style={{
                      maxHeight: "150px",
                      overflowY: "auto",
                      display: "grid",
                      gap: "0.35rem",
                      fontSize: "0.92rem",
                      lineHeight: 1.45,
                    }}
                  >
                    {liveCaptionsList.length === 0 && !interimSubtitle ? (
                      <div style={{ color: "#94a3b8", fontStyle: "italic" }}>
                        Listening for speech... Start speaking to see live English subtitles here.
                      </div>
                    ) : (
                      liveCaptionsList.map((cap, idx) => (
                        <div key={cap.id || idx}>
                          <strong
                            style={{
                              color: cap.speaker === "Doctor" ? "#38bdf8" : "#4ade80",
                            }}
                          >
                            {cap.speaker}:
                          </strong>{" "}
                          <span>{cap.text}</span>
                          {cap.timestamp && (
                            <span
                              style={{
                                marginLeft: "0.45rem",
                                fontSize: "0.72rem",
                                color: "#64748b",
                              }}
                            >
                              {formatShortTime(cap.timestamp)}
                            </span>
                          )}
                        </div>
                      ))
                    )}
                    {interimSubtitle && (
                      <div style={{ color: "#cbd5e1", fontStyle: "italic" }}>
                        <strong style={{ color: "#4ade80" }}>Patient (speaking...):</strong>{" "}
                        {interimSubtitle}
                      </div>
                    )}
                    <div ref={captionsEndRef} />
                  </div>
                </div>
              )}
            </section>
          );
        })}

        {loading ? (
          <div className="card">Loading your care summary and appointments...</div>
        ) : (
          <div style={{ display: "grid", gap: "1.25rem" }}>
            <section className="card">
              <div className="badge-row" style={{ marginBottom: "0.5rem" }}>
                <span className="pill pill-blue">Call Availability &amp; Messaging</span>
              </div>
              <h2 style={{ marginTop: 0 }}>Notify Doctor of Your Call Availability</h2>
              <form onSubmit={handleSendAvailability} className="form-stack">
                <label>
                  Current Call Status
                  <select
                    value={availabilityStatus}
                    onChange={(e) => setAvailabilityStatus(e.target.value)}
                  >
                    <option value="AVAILABLE_NOW">Available Now for Call</option>
                    <option value="BUSY">Currently Busy (Call Later)</option>
                    <option value="REQUEST_CALLBACK">Requesting Callback</option>
                  </select>
                </label>
                <label>
                  Message for Doctor
                  <input
                    type="text"
                    placeholder="e.g., Ready to pick up your call now, or free after 4:00 PM"
                    value={availabilityNote}
                    onChange={(e) => setAvailabilityNote(e.target.value)}
                  />
                </label>
                <button type="submit" className="btn btn-primary" disabled={savingAvailability}>
                  {savingAvailability ? "Sending..." : "Send Availability to Doctor"}
                </button>
              </form>
            </section>

            <section className="card">
              <div className="badge-row" style={{ marginBottom: "0.5rem" }}>
                <span className="pill pill-green">Upcoming Appointments</span>
              </div>
              <h2 style={{ marginTop: 0 }}>Follow-Up Schedule</h2>
              {data.appointments.length === 0 ? (
                <p className="subtitle" style={{ marginBottom: 0 }}>
                  No upcoming follow-up appointments scheduled yet.
                </p>
              ) : (
                <div style={{ display: "grid", gap: "0.75rem" }}>
                  {data.appointments.map((appt) => (
                    <div
                      key={appt.id}
                      style={{
                        padding: "0.85rem 1rem",
                        border: "1px solid #d0d7de",
                        borderRadius: "8px",
                        background: "#f8fafc",
                      }}
                    >
                      <strong>{appt.appointmentDetails}</strong>
                      <div className="subtitle" style={{ marginTop: "0.25rem", marginBottom: 0 }}>
                        With {appt.doctorName} ({appt.doctorSpecialty}) &bull; {appt.visitType} &bull; Recorded {formatDateTime(appt.recordedOn)}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="card">
              <div className="badge-row" style={{ marginBottom: "0.5rem" }}>
                <span className="pill pill-blue">Consultation Call Logs &amp; Summaries</span>
              </div>
              <h2 style={{ marginTop: 0 }}>Your Visit History</h2>
              {data.callLogs.length === 0 ? (
                <p className="subtitle" style={{ marginBottom: 0 }}>
                  No consultation records found for your account yet.
                </p>
              ) : (
                <div style={{ display: "grid", gap: "1rem" }}>
                  {data.callLogs.map((log) => (
                    <div
                      key={log.id}
                      style={{
                        padding: "1rem",
                        border: "1px solid #d0d7de",
                        borderRadius: "8px",
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center",
                          flexWrap: "wrap",
                          gap: "0.5rem",
                          marginBottom: "0.5rem",
                        }}
                      >
                        <div>
                          <strong>{log.visitType}</strong> &mdash; {log.doctorName} ({log.doctorSpecialty})
                        </div>
                        <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
                          <span className="pill pill-green">
                            {formatDateTime(log.date)}
                          </span>
                          {log.isSummaryApproved && (
                            <span className="pill pill-blue">Approved by Doctor</span>
                          )}
                          {log.consentStatus === "WITHDRAWN" && log.status === "IN_CALL" ? (
                            <button
                              type="button"
                              className="btn btn-success btn-sm"
                              disabled={reconsentingId === log.id}
                              onClick={() => handleReconsentMidCall(log.id)}
                            >
                              {reconsentingId === log.id ? "Re-Consenting..." : "Re-Consent"}
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-danger btn-sm"
                              onClick={() => handleWithdrawConsent(log.id, log.status === "IN_CALL")}
                            >
                              Withdraw Consent
                            </button>
                          )}
                        </div>
                      </div>

                      <div
                        style={{
                          marginTop: "0.5rem",
                          padding: "0.75rem",
                          borderRadius: "6px",
                          background: "#f8fafc",
                          border: "1px solid #e2e8f0",
                        }}
                      >
                        <strong>After-Visit Short Summary:</strong>
                        <p style={{ marginTop: "0.35rem", marginBottom: 0, lineHeight: 1.5 }}>
                          {log.summary}
                        </p>
                      </div>

                      {log.nextAppointment && (
                        <div className="subtitle" style={{ marginTop: "0.5rem", marginBottom: 0 }}>
                          <strong>Next Step / Follow-Up:</strong> {log.nextAppointment}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        )}
      </main>
    </div>
  );
}