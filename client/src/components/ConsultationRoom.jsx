import { useState, useEffect, useRef } from "react";
import { apiRequest, uploadAudioRequest } from "../api";

const VISIT_TYPES = [
  "Primary Care Follow-up",
  "New Patient Intake",
  "Mental Health Check-in",
  "Urgent Acute Visit",
];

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

function formatAvailabilityLabel(status) {
  if (status === "BUSY") return "Busy — Call Later";
  if (status === "REQUEST_CALLBACK") return "Requesting Callback";
  return "Available Now";
}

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

function getLatestNextConsultation(visitsList, patientId) {
  if (!patientId) return null;
  const match = visitsList.find((v) => {
    const vPatientId = v.patientId?._id || v.patientId;
    const appt = (v.nextAppointment || "").trim();
    return (
      String(vPatientId) === String(patientId) &&
      appt &&
      appt !== "No follow-up appointment scheduled yet"
    );
  });
  if (!match) return null;
  return {
    nextAppointment: match.nextAppointment.trim(),
    visitType: match.visitType,
    recordedAt: match.updatedAt || match.createdAt,
  };
}

export default function ConsultationRoom({ token }) {
  const [patients, setPatients] = useState([]);
  const [visits, setVisits] = useState([]);
  const [selectedPatientId, setSelectedPatientId] = useState("");
  const [visitType, setVisitType] = useState(VISIT_TYPES[0]);
  const [activeVisitId, setActiveVisitId] = useState("");

  const [isRecording, setIsRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [callConnected, setCallConnected] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [startingCall, setStartingCall] = useState(false);
  const [savingManualFollowup, setSavingManualFollowup] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const [error, setError] = useState("");
  const [hasUnsavedEdits, setHasUnsavedEdits] = useState(false);

  const [showLiveSubtitles, setShowLiveSubtitles] = useState(true);
  const [interimSubtitle, setInterimSubtitle] = useState("");
  const [speechSupported, setSpeechSupported] = useState(true);

  const [soapForm, setSoapForm] = useState({
    subjective: "",
    objective: "",
    assessment: "",
    plan: "",
    patientSummary: "",
    nextAppointment: "",
  });

  const [manualFollowupForm, setManualFollowupForm] = useState({
    nextConsultationDate: "",
    overview: "",
  });

  const mediaRecorderRef = useRef(null);
  const audioChunksRef = useRef([]);
  const timerRef = useRef(null);
  const fileInputRef = useRef(null);
  const discardOnStopRef = useRef(false);

  const peerRef = useRef(null);
  const localStreamRef = useRef(null);
  const remoteStreamRef = useRef(null);
  const remoteAudioRef = useRef(null);
  const audioCtxRef = useRef(null);
  const mergerRef = useRef(null);
  const remoteConnectedToMixerRef = useRef(false);
  const answerAppliedRef = useRef(false);
  const appliedPatientIceCountRef = useRef(0);
  const autoCaptureStartedRef = useRef(false);
  const recognitionRef = useRef(null);
  const captionsEndRef = useRef(null);

  useEffect(() => {
    loadInitialData(false);
    const interval = setInterval(() => {
      loadInitialData(true);
    }, 1500);
    return () => {
      clearInterval(interval);
      if (timerRef.current) clearInterval(timerRef.current);
      stopLiveSubtitleRecognition();
      cleanupCallResources();
    };
  }, [token]);

  async function loadInitialData(silent = false) {
    try {
      const [pData, vData] = await Promise.all([
        apiRequest("/api/visits/patients", {}, token),
        apiRequest("/api/visits", {}, token),
      ]);
      const loadedPatients = pData.patients || [];
      const loadedVisits = vData.visits || [];
      setPatients(loadedPatients);
      setVisits(loadedVisits);
      if (!silent && loadedPatients.length > 0 && !selectedPatientId) {
        setSelectedPatientId(loadedPatients[0]._id);
      }
    } catch (err) {
      if (!silent) setError(err.message);
    }
  }

  const activeVisit = visits.find((v) => v._id === activeVisitId) || null;
  const ongoingCallVisit =
    visits.find((v) => v.status === "CALL_RINGING" || v.status === "IN_CALL") || null;
  const hasAnyActiveCall = Boolean(ongoingCallVisit || isRecording || startingCall);
  const hasOtherActiveCall = Boolean(
    ongoingCallVisit && activeVisit && ongoingCallVisit._id !== activeVisit._id
  );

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

  useEffect(() => {
    const canRunSubtitles =
      Boolean(activeVisit) &&
      activeVisit.status === "IN_CALL" &&
      activeVisit.consentStatus === "GRANTED" &&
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
            `/api/visits/${activeVisit._id}/captions`,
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
  }, [activeVisit?._id, activeVisit?.status, activeVisit?.consentStatus, showLiveSubtitles, token]);

  useEffect(() => {
    if (showLiveSubtitles && captionsEndRef.current) {
      captionsEndRef.current.scrollIntoView({ behavior: "smooth" });
    }
  }, [activeVisit?.liveCaptions?.length, interimSubtitle, showLiveSubtitles]);

  function attachRemoteStreamToMixer(stream) {
    if (!stream || remoteConnectedToMixerRef.current) return;
    if (audioCtxRef.current && mergerRef.current && stream.getAudioTracks().length > 0) {
      try {
        const remoteSource = audioCtxRef.current.createMediaStreamSource(stream);
        remoteSource.connect(mergerRef.current, 0, 1);
        remoteConnectedToMixerRef.current = true;
      } catch (err) {
        console.error("Failed to attach remote stream to mixer:", err);
      }
    }
  }

  function discardRecordingWithoutProcessing() {
    audioChunksRef.current = [];
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    setRecordingSeconds(0);
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
      discardOnStopRef.current = true;
      mediaRecorderRef.current.stop();
    }
    mediaRecorderRef.current = null;
    setIsRecording(false);
    autoCaptureStartedRef.current = false;
  }

  useEffect(() => {
    if (!activeVisit) return;

    if (activeVisit.status === "READY_TO_RECORD" && peerRef.current) {
      cleanupCallResources();
      setStatusMessage("Call ended. Patient consent remains active.");
      return;
    }

    if (
      activeVisit.status === "CONSENT_REQUIRED" &&
      activeVisit.consentStatus !== "GRANTED" &&
      peerRef.current
    ) {
      discardRecordingWithoutProcessing();
      cleanupCallResources();
      setStatusMessage(
        "Call ended without recording consent. You can enter a Next Consultation Date and Small Overview below."
      );
      return;
    }

    if (activeVisit.status === "IN_CALL" && activeVisit.consentStatus === "WITHDRAWN") {
      stopLiveSubtitleRecognition();
      if (isRecording || autoCaptureStartedRef.current) {
        discardRecordingWithoutProcessing();
        setSoapForm({
          subjective: "",
          objective: "",
          assessment: "",
          plan: "",
          patientSummary: "",
          nextAppointment: "",
        });
        setHasUnsavedEdits(false);
        setStatusMessage(
          "Patient withdrew consent mid-call. All prior observed notes and audio buffers were purged while the voice call continues. Waiting if patient re-consents..."
        );
      }
      return;
    }

    if (
      activeVisit.status === "IN_CALL" &&
      activeVisit.consentStatus === "GRANTED" &&
      !autoCaptureStartedRef.current &&
      !isRecording
    ) {
      autoCaptureStartedRef.current = true;
      startMixedCallRecording();
    }

    if (!peerRef.current) return;

    async function syncWebRTC() {
      const pc = peerRef.current;
      if (!pc) return;

      if (activeVisit.webrtcAnswer && !answerAppliedRef.current) {
        answerAppliedRef.current = true;
        try {
          await pc.setRemoteDescription(new RTCSessionDescription(activeVisit.webrtcAnswer));
          setCallConnected(true);
          setStatusMessage("Live voice call connected! Recording Doctor & Patient voices.");
        } catch (err) {
          console.error("Failed to set remote answer:", err);
        }
      }

      const candidates = activeVisit.patientIceCandidates || [];
      if (answerAppliedRef.current && candidates.length > appliedPatientIceCountRef.current) {
        for (let i = appliedPatientIceCountRef.current; i < candidates.length; i += 1) {
          try {
            await pc.addIceCandidate(new RTCIceCandidate(candidates[i]));
          } catch (err) {
            console.error("Error adding patient ICE candidate:", err);
          }
        }
        appliedPatientIceCountRef.current = candidates.length;
      }
    }

    syncWebRTC();
  }, [activeVisit]);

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
    if (audioCtxRef.current) {
      audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    mergerRef.current = null;
    remoteConnectedToMixerRef.current = false;
    remoteStreamRef.current = null;
    answerAppliedRef.current = false;
    appliedPatientIceCountRef.current = 0;
    autoCaptureStartedRef.current = false;
    setCallConnected(false);
  }

  function selectVisit(visit) {
    setActiveVisitId(visit?._id || "");
    setError("");
    setStatusMessage("");
    setHasUnsavedEdits(false);
    setManualFollowupForm({
      nextConsultationDate: visit?.nextAppointment || "",
      overview: visit?.patientSummary || "",
    });
    if (visit?.soapFinal || visit?.soapDraft) {
      const src = visit.soapFinal?.subjective ? visit.soapFinal : visit.soapDraft;
      setSoapForm({
        subjective: src?.subjective || "",
        objective: src?.objective || "",
        assessment: src?.assessment || "",
        plan: src?.plan || "",
        patientSummary: visit.patientSummary || "",
        nextAppointment: visit.nextAppointment || "",
      });
    } else {
      setSoapForm({
        subjective: "",
        objective: "",
        assessment: "",
        plan: "",
        patientSummary: "",
        nextAppointment: "",
      });
    }
  }

  function handleSoapFieldChange(field, value) {
    setSoapForm((prev) => ({ ...prev, [field]: value }));
    setHasUnsavedEdits(true);
  }

  async function handleCreateVisit(e) {
    e.preventDefault();
    setError("");
    setStatusMessage("");
    try {
      const data = await apiRequest(
        "/api/visits",
        {
          method: "POST",
          body: JSON.stringify({ patientId: selectedPatientId, visitType }),
        },
        token
      );
      setVisits((prev) => [data.visit, ...prev]);
      selectVisit(data.visit);
      setStatusMessage("Session initialized. Click Call Patient Portal to start live two-way voice.");
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleStartCall() {
    if (!activeVisit || hasAnyActiveCall) return;
    setError("");
    setStartingCall(true);
    setStatusMessage("Requesting microphone access and ringing patient portal...");
    try {
      cleanupCallResources();
      const localStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      localStreamRef.current = localStream;

      const pc = new RTCPeerConnection(ICE_SERVERS);
      peerRef.current = pc;

      localStream.getTracks().forEach((track) => {
        pc.addTrack(track, localStream);
      });

      pc.ontrack = (event) => {
        const [stream] = event.streams;
        remoteStreamRef.current = stream;
        if (remoteAudioRef.current) {
          remoteAudioRef.current.srcObject = stream;
          remoteAudioRef.current.play().catch(() => {});
        }
        attachRemoteStreamToMixer(stream);
      };

      pc.onicecandidate = (event) => {
        if (event.candidate) {
          apiRequest(
            `/api/visits/${activeVisit._id}/call/ice`,
            {
              method: "POST",
              body: JSON.stringify({ candidate: event.candidate.toJSON() }),
            },
            token
          ).catch(() => {});
        }
      };

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);

      const data = await apiRequest(
        `/api/visits/${activeVisit._id}/call/start`,
        {
          method: "POST",
          body: JSON.stringify({
            offer: pc.localDescription
              ? { type: pc.localDescription.type, sdp: pc.localDescription.sdp }
              : null,
          }),
        },
        token
      );
      updateVisitInState(data.visit);
      setStatusMessage("Ringing patient portal — waiting for patient to pick up...");
    } catch (err) {
      cleanupCallResources();
      setError("Could not start call: " + err.message);
    } finally {
      setStartingCall(false);
    }
  }

  async function handleCutCallKeepConsent() {
    if (!activeVisit) return;
    setError("");
    try {
      if (mediaRecorderRef.current && isRecording) {
        discardOnStopRef.current = false;
        mediaRecorderRef.current.stop();
        setIsRecording(false);
        if (timerRef.current) clearInterval(timerRef.current);
      } else {
        cleanupCallResources();
        const data = await apiRequest(
          `/api/visits/${activeVisit._id}/call/hangup`,
          { method: "POST" },
          token
        );
        updateVisitInState(data.visit);
        if (data.visit?.consentStatus !== "GRANTED") {
          setStatusMessage(
            "Call ended without recording consent. Enter the Next Consultation Date and a Small Overview below."
          );
        } else {
          setStatusMessage(
            "Call cut. Patient consent remains granted so you can resume or recall anytime."
          );
        }
      }
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleSaveManualFollowup(e) {
    e.preventDefault();
    if (!activeVisit) return;
    setError("");
    setSavingManualFollowup(true);
    try {
      const data = await apiRequest(
        `/api/visits/${activeVisit._id}/manual-followup`,
        {
          method: "POST",
          body: JSON.stringify({
            nextAppointment: manualFollowupForm.nextConsultationDate,
            patientSummary: manualFollowupForm.overview,
          }),
        },
        token
      );
      updateVisitInState(data.visit);
      setStatusMessage(
        "Next consultation date and overview saved and sent to the Patient Portal (zero audio/SOAP stored)."
      );
    } catch (err) {
      setError(err.message);
    } finally {
      setSavingManualFollowup(false);
    }
  }

  async function handleGrantConsent() {
    if (!activeVisit || hasOtherActiveCall) return;
    setError("");
    try {
      const data = await apiRequest(
        `/api/visits/${activeVisit._id}/consent/grant`,
        { method: "POST" },
        token
      );
      updateVisitInState(data.visit);
      setStatusMessage("In-room verbal consent recorded. Microphone capture unlocked.");
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleWithdrawConsent() {
    if (!activeVisit) return;
    const confirmed = window.confirm(
      "Withdraw patient consent? This will permanently delete the consultation transcript, SOAP note, and visit data."
    );
    if (!confirmed) return;

    setError("");
    try {
      discardRecordingWithoutProcessing();
      cleanupCallResources();
      await apiRequest(
        `/api/visits/${activeVisit._id}/consent/withdraw`,
        { method: "POST" },
        token
      );
      setVisits((prev) => prev.filter((v) => v._id !== activeVisit._id));
      setActiveVisitId("");
      setStatusMessage("Consent withdrawn. All visit data and transcripts were permanently purged.");
    } catch (err) {
      setError(err.message);
    }
  }

  function updateVisitInState(updated) {
    setVisits((prev) => prev.map((v) => (v._id === updated._id ? updated : v)));
    selectVisit(updated);
  }

  async function startMixedCallRecording() {
    setError("");
    try {
      const localStream =
        localStreamRef.current || (await navigator.mediaDevices.getUserMedia({ audio: true }));
      localStreamRef.current = localStream;

      const audioCtx = audioCtxRef.current || new AudioContext();
      if (audioCtx.state === "suspended") {
        await audioCtx.resume();
      }
      audioCtxRef.current = audioCtx;

      const merger = audioCtx.createChannelMerger(2);
      mergerRef.current = merger;
      const destination = audioCtx.createMediaStreamDestination();
      destination.channelCount = 2;
      merger.connect(destination);
      remoteConnectedToMixerRef.current = false;

      const localSource = audioCtx.createMediaStreamSource(localStream);
      localSource.connect(merger, 0, 0);

      if (remoteStreamRef.current) {
        attachRemoteStreamToMixer(remoteStreamRef.current);
      }

      const recorder = new MediaRecorder(destination.stream);
      audioChunksRef.current = [];
      discardOnStopRef.current = false;

      recorder.ondataavailable = (event) => {
        if (event.data.size > 0 && !discardOnStopRef.current) {
          audioChunksRef.current.push(event.data);
        }
      };

      recorder.onstop = async () => {
        if (discardOnStopRef.current) {
          audioChunksRef.current = [];
          discardOnStopRef.current = false;
          return;
        }
        const audioBlob = new Blob(audioChunksRef.current, { type: "audio/webm" });
        audioChunksRef.current = [];
        cleanupCallResources();
        if (activeVisit) {
          await apiRequest(`/api/visits/${activeVisit._id}/call/end`, { method: "POST" }, token).catch(
            () => {}
          );
        }
        await processAudioBlob(audioBlob, "live-consultation.webm", true);
      };

      mediaRecorderRef.current = recorder;
      recorder.start(500);
      setIsRecording(true);
      setRecordingSeconds(0);
      if (timerRef.current) clearInterval(timerRef.current);
      timerRef.current = setInterval(() => {
        setRecordingSeconds((s) => s + 1);
      }, 1000);
      setStatusMessage("Live voice call connected! Recording Doctor & Patient voices.");
    } catch (err) {
      setError("Microphone access denied or unavailable. You can upload an audio file instead.");
    }
  }

  function stopLiveRecording() {
    if (mediaRecorderRef.current && isRecording) {
      discardOnStopRef.current = false;
      mediaRecorderRef.current.stop();
      setIsRecording(false);
      if (timerRef.current) clearInterval(timerRef.current);
    }
  }

  async function handleFileUpload(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    await processAudioBlob(file, file.name, false);
    e.target.value = "";
  }

  async function processAudioBlob(blob, filename, isStereoCall = false) {
    if (!activeVisit) return;
    setProcessing(true);
    setError("");
    setStatusMessage("Transcribing Doctor & Patient voices and drafting SOAP note...");
    try {
      const formData = new FormData();
      formData.append("audio", blob, filename);
      formData.append("isStereoCall", isStereoCall ? "true" : "false");
      const data = await uploadAudioRequest(
        `/api/visits/${activeVisit._id}/process-audio`,
        formData,
        token
      );
      updateVisitInState(data.visit);
      const latency = ((data.visit.generationTimeMs || 0) / 1000).toFixed(1);
      setStatusMessage(
        data.visit.aiFallbackUsed
          ? "AI service unavailable — manual clinical SOAP template loaded."
          : `Grounded SOAP draft & patient summary ready in ${latency}s. Raw audio wiped from memory.`
      );
    } catch (err) {
      setError(err.message);
      setStatusMessage("");
    } finally {
      setProcessing(false);
    }
  }

  async function handleReviewDecision(decision) {
    if (!activeVisit) return;
    setError("");
    try {
      const data = await apiRequest(
        `/api/visits/${activeVisit._id}/review`,
        {
          method: "POST",
          body: JSON.stringify({
            decision,
            soapFinal: {
              subjective: soapForm.subjective,
              objective: soapForm.objective,
              assessment: soapForm.assessment,
              plan: soapForm.plan,
            },
            patientSummary: soapForm.patientSummary,
            nextAppointment: soapForm.nextAppointment,
          }),
        },
        token
      );
      updateVisitInState(data.visit);
      setHasUnsavedEdits(false);
      setStatusMessage(
        decision === "APPROVED"
          ? "SOAP note signed, archived in database for doctor, and summary sent to Patient Portal."
          : "Draft note rejected and flagged in audit log."
      );
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleDownloadPatientSoapArchive(patientObj) {
    if (!patientObj?._id) return;
    setError("");
    try {
      const res = await fetch(`/api/visits/patients/${patientObj._id}/soap-archive`, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || "Could not download SOAP archive file");
      }
      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${patientObj.patientCode || "patient"}_approved_soap_notes.txt`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
    } catch (err) {
      setError(err.message);
    }
  }

  const consentGranted = activeVisit?.consentStatus === "GRANTED";
  const isMidCallWithdrawn =
    activeVisit?.status === "IN_CALL" && activeVisit?.consentStatus === "WITHDRAWN";
  const showManualNoConsentFollowup =
    Boolean(activeVisit) &&
    !consentGranted &&
    activeVisit.status !== "CALL_RINGING" &&
    activeVisit.status !== "IN_CALL";
  const isApprovedUnmodified = activeVisit?.status === "APPROVED" && !hasUnsavedEdits;
  const selectedPatientObj = patients.find((p) => p._id === selectedPatientId);
  const selectedPatientNextConsultation = getLatestNextConsultation(
    visits,
    selectedPatientObj?._id
  );
  const livePatientForVisit = activeVisit
    ? patients.find((p) => p._id === (activeVisit.patientId?._id || activeVisit.patientId)) ||
      activeVisit.patientId
    : null;
  const activePatientNextConsultation = getLatestNextConsultation(
    visits,
    livePatientForVisit?._id
  );

  const inlineVerifyMatches = activeVisit
    ? [
        soapForm.subjective,
        soapForm.objective,
        soapForm.assessment,
        soapForm.plan,
      ]
        .join("\n")
        .match(/[^\n.]*\[VERIFY\][^\n.]*/gi) || []
    : [];

  const allVerifyAlerts = activeVisit
    ? Array.from(
        new Set([
          ...(activeVisit.soapDraft?.verifyFlags || []),
          ...inlineVerifyMatches.map((line) => line.trim()),
        ])
      )
    : [];

  const liveCaptionsList = activeVisit?.liveCaptions || [];

  return (
    <div className="workspace-grid">
      <audio ref={remoteAudioRef} autoPlay playsInline style={{ display: "none" }} />

      <aside className="sidebar-panel">
        <div className="card">
          <h2>Start New Consultation</h2>
          <form onSubmit={handleCreateVisit} className="form-stack">
            <label>
              Patient
              <select
                value={selectedPatientId}
                onChange={(e) => setSelectedPatientId(e.target.value)}
              >
                {patients.map((p) => (
                  <option key={p._id} value={p._id}>
                    {p.patientCode} — {p.name} ({formatAvailabilityLabel(p.availabilityStatus)})
                  </option>
                ))}
              </select>
            </label>

            {selectedPatientObj && (
              <div
                style={{
                  padding: "0.65rem 0.75rem",
                  borderRadius: "6px",
                  background: "#f8fafc",
                  border: "1px solid #d0d7de",
                  fontSize: "0.85rem",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <strong>Patient Call Status:</strong>
                  <span
                    className={`pill ${
                      selectedPatientObj.availabilityStatus === "BUSY"
                        ? "pill-blue"
                        : "pill-green"
                    }`}
                  >
                    {formatAvailabilityLabel(selectedPatientObj.availabilityStatus)}
                  </span>
                </div>
                {selectedPatientObj.availabilityNote && (
                  <p style={{ marginTop: "0.35rem", marginBottom: "0.5rem" }}>
                    <strong>Message:</strong> &ldquo;{selectedPatientObj.availabilityNote}&rdquo;
                  </p>
                )}
                {selectedPatientNextConsultation && (
                  <div
                    style={{
                      marginTop: "0.45rem",
                      padding: "0.45rem 0.6rem",
                      borderRadius: "5px",
                      background: "#eff6ff",
                      border: "1px solid #bfdbfe",
                      color: "#1e3a8a",
                    }}
                  >
                    <strong>Next Consultation:</strong>{" "}
                    {selectedPatientNextConsultation.nextAppointment}
                  </div>
                )}
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ width: "100%", marginTop: "0.4rem" }}
                  onClick={() => handleDownloadPatientSoapArchive(selectedPatientObj)}
                >
                  Download Approved SOAP Archive ({selectedPatientObj.patientCode})
                </button>
              </div>
            )}

            <label>
              Visit Type
              <select value={visitType} onChange={(e) => setVisitType(e.target.value)}>
                {VISIT_TYPES.map((vt) => (
                  <option key={vt} value={vt}>
                    {vt}
                  </option>
                ))}
              </select>
            </label>

            <button type="submit" className="btn btn-primary">
              Create Visit Session
            </button>
          </form>
        </div>

        <div className="card">
          <h3>Your Consultations ({visits.length})</h3>
          {visits.length === 0 ? (
            <p className="muted">No visits yet. Create a session above.</p>
          ) : (
            <ul className="visit-list">
              {visits.map((v) => (
                <li
                  key={v._id}
                  className={`visit-item ${activeVisit?._id === v._id ? "active" : ""}`}
                  onClick={() => selectVisit(v)}
                >
                  <div className="visit-item-top">
                    <strong>{v.patientId?.name || "Patient"}</strong>
                    <span className={`status-tag status-${v.status.toLowerCase()}`}>
                      {v.consentStatus === "WITHDRAWN" && v.status === "IN_CALL"
                        ? "IN CALL (CONSENT WITHDRAWN)"
                        : v.consentStatus !== "GRANTED" && (v.patientSummary || v.nextAppointment)
                        ? "FOLLOW-UP SCHEDULED"
                        : v.status.replace(/_/g, " ")}
                    </span>
                  </div>
                  <div className="visit-item-sub">
                    {v.visitType} • {formatDateTime(v.createdAt)}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </aside>

      <section className="main-panel">
        {error && <div className="alert alert-error">{error}</div>}
        {statusMessage && <div className="alert alert-info">{statusMessage}</div>}

        {ongoingCallVisit && (
          <div
            className="alert alert-info"
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: "0.75rem",
            }}
          >
            <span>
              <strong>Active 1-on-1 Call Line:</strong>{" "}
              {ongoingCallVisit.status === "CALL_RINGING" ? "Ringing" : "In call with"}{" "}
              <strong>{ongoingCallVisit.patientId?.name || "Patient"}</strong>. Cut this call before placing another call.
            </span>
            {activeVisit?._id !== ongoingCallVisit._id && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => selectVisit(ongoingCallVisit)}
              >
                Switch to Active Call
              </button>
            )}
          </div>
        )}

        {!activeVisit ? (
          <div className="card empty-state">
            <h2>Select or Create a Consultation</h2>
            <p className="muted">
              Call the patient on their Patient Portal device to speak live and capture both voices automatically.
            </p>
          </div>
        ) : (
          <>
            <div className="card">
              <div className="header-split">
                <div>
                  <h2>
                    {livePatientForVisit?.name} ({livePatientForVisit?.patientCode})
                  </h2>
                  <p className="muted">
                    {activeVisit.visitType} • {livePatientForVisit?.age}y {livePatientForVisit?.gender}
                  </p>
                  <p className="muted" style={{ fontSize: "0.85rem", marginTop: "0.2rem" }}>
                    <strong>Session Created:</strong> {formatDateTime(activeVisit.createdAt)}
                    {activeVisit.callStartedAt && (
                      <>
                        {" "}
- <strong>Call Started:</strong> {formatDateTime(activeVisit.callStartedAt)}
                      </>
                    )}
                  </p>
                  {livePatientForVisit && (
                    <div style={{ marginTop: "0.4rem" }}>
                      <span className="pill pill-blue">
                        Call Status: {formatAvailabilityLabel(livePatientForVisit.availabilityStatus)}
                      </span>
                      {livePatientForVisit.availabilityNote && (
                        <span style={{ marginLeft: "0.5rem", fontSize: "0.9rem" }}>
                          &ldquo;{livePatientForVisit.availabilityNote}&rdquo;
                        </span>
                      )}
                    </div>
                  )}
                  {activePatientNextConsultation && (
                    <div
                      style={{
                        marginTop: "0.55rem",
                        padding: "0.5rem 0.75rem",
                        borderRadius: "6px",
                        background: "#eff6ff",
                        border: "1px solid #bfdbfe",
                        color: "#1e3a8a",
                        fontSize: "0.88rem",
                      }}
                    >
                      <strong>Next Consultation Notification:</strong>{" "}
                      {activePatientNextConsultation.nextAppointment}{" "}
                      <span className="muted" style={{ fontSize: "0.8rem" }}>
                        (from {activePatientNextConsultation.visitType})
                      </span>
                    </div>
                  )}
                </div>
                <div className="consent-actions">
                  {livePatientForVisit && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => handleDownloadPatientSoapArchive(livePatientForVisit)}
                    >
                      Download Approved SOAP File
                    </button>
                  )}
                  {isMidCallWithdrawn ? (
                    <>
                      <span className="pill pill-blue">
                        Live Call Active — Consent Withdrawn (Waiting for Patient Re-Consent)
                      </span>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={handleCutCallKeepConsent}
                      >
                        End Call
                      </button>
                    </>
                  ) : !consentGranted ? (
                    <>
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={hasAnyActiveCall}
                        onClick={handleStartCall}
                      >
                        {activeVisit.status === "CALL_RINGING"
                          ? "Ringing Patient Portal..."
                          : hasOtherActiveCall
                          ? "Another Call Active"
                          : "Call Patient Portal (Live Voice)"}
                      </button>
                      {(activeVisit.status === "CALL_RINGING" || activeVisit.status === "IN_CALL") && (
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          onClick={handleCutCallKeepConsent}
                        >
                          Cancel Ringing Call
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={hasAnyActiveCall}
                        onClick={handleGrantConsent}
                      >
                        Override: In-Room Verbal Consent
                      </button>
                    </>
                  ) : (
                    <>
                      <span className="pill pill-green">
                        {callConnected
                          ? "Live Voice Connected — Consent Granted"
                          : activeVisit.status === "IN_CALL"
                          ? "Call Answered — Consent Granted"
                          : "Consent Granted (Call Ended)"}
                      </span>
                      {(activeVisit.status === "IN_CALL" || activeVisit.status === "CALL_RINGING" || isRecording) ? (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={handleCutCallKeepConsent}
                        >
                          Cut Call (Keep Consent)
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={hasAnyActiveCall}
                          onClick={handleStartCall}
                        >
                          {hasOtherActiveCall ? "Another Call Active" : "Call Again"}
                        </button>
                      )}
                    </>
                  )}
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    onClick={handleWithdrawConsent}
                  >
                    Withdraw Consent &amp; Purge Data
                  </button>
                </div>
              </div>

              <div className="chart-strip">
                <div>
                  <strong>History:</strong>{" "}
                  {(livePatientForVisit?.pastMedicalHistory || []).join(", ") || "None"}
                </div>
                <div>
                  <strong>Medications:</strong>{" "}
                  {(livePatientForVisit?.activeMedications || []).join(", ") || "None"}
                </div>
                <div>
                  <strong>Allergies:</strong>{" "}
                  {(livePatientForVisit?.allergies || []).join(", ") || "NKDA"}
                </div>
              </div>
            </div>

            <div className={`card ${!consentGranted ? "locked-panel" : ""}`}>
              <div className="header-split" style={{ marginBottom: "0.75rem" }}>
                <h3 style={{ margin: 0 }}>
                  Two-Way Live Voice &amp; Ambient Capture (Zero Raw Audio Storage)
                </h3>
                <button
                  type="button"
                  className={`btn btn-sm ${showLiveSubtitles ? "btn-primary" : "btn-ghost"}`}
                  onClick={() => setShowLiveSubtitles((prev) => !prev)}
                >
                  {showLiveSubtitles ? "Hide Live Subtitles" : "Show Live Subtitles"}
                </button>
              </div>

              {isMidCallWithdrawn ? (
                <div className="lock-banner">
                  <strong>Recording Paused &amp; Prior Observations Purged:</strong> The patient withdrew consent mid-call, so all previous records were wiped. Your live voice call continues — if the patient clicks <strong>Re-Consent</strong> on their portal, recording will automatically resume fresh from that moment.
                </div>
              ) : !consentGranted ? (
                <div className="lock-banner">
                  <strong>Capture Locked — Waiting for Patient Consent:</strong> Click{" "}
                  <strong>Call Patient Portal (Live Voice)</strong> above so the patient can pick up and start the two-way call. If consent is not given by the end of the call, you can enter a manual follow-up date and short overview below.
                </div>
              ) : (
                <>
                  <div className="capture-controls">
                    {!isRecording ? (
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={processing || hasOtherActiveCall}
                        onClick={startMixedCallRecording}
                      >
                        Start Live Call Capture (Both Voices)
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-danger"
                        onClick={stopLiveRecording}
                      >
                        Cut Call ({recordingSeconds}s) &amp; Generate SOAP + Patient Summary
                      </button>
                    )}

                    <input
                      ref={fileInputRef}
                      type="file"
                      accept="audio/*"
                      style={{ display: "none" }}
                      onChange={handleFileUpload}
                    />
                    <button
                      type="button"
                      className="btn btn-ghost"
                      disabled={processing || isRecording}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      Upload Consultation Audio (.mp3/.wav)
                    </button>
                  </div>

                  {showLiveSubtitles && activeVisit.status === "IN_CALL" && (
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
                            Browser speech recognition unavailable; showing patient captions only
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
                            <strong style={{ color: "#38bdf8" }}>Doctor (speaking...):</strong>{" "}
                            {interimSubtitle}
                          </div>
                        )}
                        <div ref={captionsEndRef} />
                      </div>
                    </div>
                  )}
                </>
              )}
              {processing && (
                <p className="processing-text">
                  Processing audio in RAM — generating Doctor &amp; Patient transcript, SOAP draft, and patient summary...
                </p>
              )}
            </div>

            {showManualNoConsentFollowup && (
              <div className="card">
                <div className="header-split">
                  <div>
                    <h3 style={{ margin: 0 }}>
                      Manual Post-Call Follow-Up (No Recording Consent)
                    </h3>
                    <span className="muted" style={{ fontSize: "0.85rem" }}>
                      Because recording consent was not active at the end of the call, no transcript or SOAP note was generated. You may still share the next consultation date and a brief overview with the patient.
                    </span>
                  </div>
                  <span className="pill pill-blue">Zero Audio / No SOAP Recorded</span>
                </div>

                <form onSubmit={handleSaveManualFollowup} className="form-stack" style={{ marginTop: "1rem" }}>
                  <label>
                    Next Consultation Date / Follow-Up
                    <input
                      type="text"
                      placeholder="e.g., 15 Dec 2026 at 10:30 AM"
                      value={manualFollowupForm.nextConsultationDate}
                      onChange={(e) =>
                        setManualFollowupForm((prev) => ({
                          ...prev,
                          nextConsultationDate: e.target.value,
                        }))
                      }
                    />
                  </label>
                  <label>
                    Small Overview (Plain Language for Patient)
                    <textarea
                      rows={3}
                      placeholder="Enter a short, non-recorded overview and next steps for the patient..."
                      value={manualFollowupForm.overview}
                      onChange={(e) =>
                        setManualFollowupForm((prev) => ({
                          ...prev,
                          overview: e.target.value,
                        }))
                      }
                    />
                  </label>
                  <div>
                    <button
                      type="submit"
                      className="btn btn-primary"
                      disabled={savingManualFollowup}
                    >
                      {savingManualFollowup
                        ? "Saving..."
                        : "Save & Send Follow-Up to Patient Portal"}
                    </button>
                  </div>
                </form>
              </div>
            )}

            {activeVisit.transcript && (
              <div className="card">
                <div className="header-split">
                  <h3>Consultation Transcript</h3>
                  <span className="muted" style={{ fontSize: "0.85rem" }}>
                    Recorded: {formatDateTime(activeVisit.createdAt)}
                  </span>
                </div>
                <pre className="transcript-box">{activeVisit.transcript}</pre>
              </div>
            )}

            {(activeVisit.soapDraft?.subjective || activeVisit.status === "MANUAL_FALLBACK") && (
              <div className="card">
                <div className="header-split">
                  <div>
                    <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "0.5rem" }}>
                      <h3 style={{ margin: 0 }}>Grounded SOAP Note Review &amp; Sign-Off</h3>
                      {allVerifyAlerts.length > 0 && (
                        <span
                          style={{
                            background: "#dc2626",
                            color: "#ffffff",
                            fontWeight: 700,
                            fontSize: "0.75rem",
                            padding: "0.2rem 0.6rem",
                            borderRadius: "999px",
                            textTransform: "uppercase",
                            letterSpacing: "0.03em",
                          }}
                        >
                          Needs Verification ({allVerifyAlerts.length})
                        </span>
                      )}
                    </div>
                    <span className="muted" style={{ fontSize: "0.85rem" }}>
                      Note Created: {formatDateTime(activeVisit.createdAt)} • Last Updated:{" "}
                      {formatDateTime(activeVisit.updatedAt)}
                    </span>
                  </div>
                  <span className={`status-tag status-${activeVisit.status.toLowerCase()}`}>
                    {activeVisit.status.replace(/_/g, " ")}
                  </span>
                </div>

                {allVerifyAlerts.length > 0 && (
                  <div
                    className="alert alert-error"
                    style={{
                      border: "2px solid #dc2626",
                      background: "#fef2f2",
                      color: "#991b1b",
                      marginTop: "0.75rem",
                      marginBottom: "1rem",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "0.5rem",
                        marginBottom: "0.4rem",
                        flexWrap: "wrap",
                      }}
                    >
                      <span
                        style={{
                          background: "#dc2626",
                          color: "#ffffff",
                          fontWeight: 700,
                          fontSize: "0.75rem",
                          padding: "0.2rem 0.55rem",
                          borderRadius: "999px",
                          letterSpacing: "0.03em",
                          textTransform: "uppercase",
                        }}
                      >
                        Hallucination / Verification Alert
                      </span>
                      <strong>Clinician Review Required Before Signing</strong>
                    </div>
                    <ul style={{ margin: "0.25rem 0 0 1.25rem" }}>
                      {allVerifyAlerts.map((flag, idx) => (
                        <li key={idx}>{flag}</li>
                      ))}
                    </ul>
                  </div>
                )}

                <div className="soap-grid">
                  <label>
                    Subjective (S)
                    <textarea
                      rows={4}
                      value={soapForm.subjective}
                      onChange={(e) => handleSoapFieldChange("subjective", e.target.value)}
                    />
                  </label>
                  <label>
                    Objective (O)
                    <textarea
                      rows={4}
                      value={soapForm.objective}
                      onChange={(e) => handleSoapFieldChange("objective", e.target.value)}
                    />
                  </label>
                  <label>
                    Assessment (A)
                    <textarea
                      rows={4}
                      value={soapForm.assessment}
                      onChange={(e) => handleSoapFieldChange("assessment", e.target.value)}
                    />
                  </label>
                  <label>
                    Plan (P)
                    <textarea
                      rows={4}
                      value={soapForm.plan}
                      onChange={(e) => handleSoapFieldChange("plan", e.target.value)}
                    />
                  </label>
                </div>

                <div className="form-stack" style={{ marginTop: "1rem" }}>
                  <label>
                    Patient Portal After-Visit Summary (Plain Language)
                    <textarea
                      rows={3}
                      value={soapForm.patientSummary}
                      onChange={(e) => handleSoapFieldChange("patientSummary", e.target.value)}
                    />
                  </label>
                  <label>
                    Patient Portal Follow-Up / Next Appointment
                    <input
                      type="text"
                      value={soapForm.nextAppointment}
                      onChange={(e) => handleSoapFieldChange("nextAppointment", e.target.value)}
                    />
                  </label>
                </div>

                <div className="review-actions">
                  <button
                    type="button"
                    className="btn btn-success"
                    disabled={isApprovedUnmodified}
                    onClick={() => handleReviewDecision("APPROVED")}
                  >
                    {isApprovedUnmodified ? "Approved" : "Approve & Sign Note"}
                  </button>
                  {activeVisit.status !== "APPROVED" && (
                    <button
                      type="button"
                      className="btn btn-danger"
                      onClick={() => handleReviewDecision("REJECTED")}
                    >
                      Reject Draft Note
                    </button>
                  )}
                </div>
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}