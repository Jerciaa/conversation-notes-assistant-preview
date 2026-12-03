import express from "express";
import { requirePatient } from "../middleware/auth.js";
import { Patient } from "../models/Patient.js";
import { Visit } from "../models/Visit.js";
import { AuditLog } from "../models/AuditLog.js";

const router = express.Router();

router.use(requirePatient);

router.get("/dashboard", async (req, res) => {
  try {
    const patient = await Patient.findById(req.patientId).select("-passwordHash");
    if (!patient) {
      return res.status(404).json({ error: "Patient profile not found" });
    }

    const visits = await Visit.find({
      patientId: req.patientId,
      $or: [
        { consentStatus: { $ne: "WITHDRAWN" } },
        { status: "IN_CALL" },
        { patientSummary: { $ne: "" } },
        { nextAppointment: { $ne: "" } },
      ],
    })
      .populate("providerId", "name specialty email")
      .sort({ createdAt: -1 });

    const callLogs = visits.map((v) => {
      const hasManualFollowup =
        v.consentStatus !== "GRANTED" &&
        v.status !== "IN_CALL" &&
        v.status !== "CALL_RINGING" &&
        Boolean(v.patientSummary || v.nextAppointment);

      return {
        id: v._id,
        date: v.createdAt,
        visitType: v.visitType,
        status: v.status,
        consentStatus: v.consentStatus,
        hasManualFollowup,
        doctorName: v.providerId?.name || "Clinic Doctor",
        doctorSpecialty: v.providerId?.specialty || "General Practice",
        webrtcOffer:
          v.status === "CALL_RINGING" || v.status === "IN_CALL" ? v.webrtcOffer : null,
        providerIceCandidates:
          v.status === "CALL_RINGING" || v.status === "IN_CALL"
            ? v.providerIceCandidates || []
            : [],
        liveCaptions:
          v.status === "IN_CALL" && v.consentStatus === "GRANTED"
            ? v.liveCaptions || []
            : [],
        summary: hasManualFollowup
          ? v.patientSummary || "Follow-up consultation date scheduled by your doctor (no audio recorded)."
          : v.consentStatus === "WITHDRAWN"
          ? "Consent withdrawn — clinical recording paused and prior observations purged. You can re-consent anytime during this call."
          : v.patientSummary ||
            (v.status === "APPROVED"
              ? "Consultation approved by your doctor."
              : v.status === "DRAFT_READY"
              ? "Consultation completed. Summary is being reviewed by your doctor."
              : v.status === "CALL_RINGING"
              ? "Incoming consultation call from your doctor — answer and approve consent to begin."
              : v.status === "IN_CALL"
              ? "Live voice consultation call in progress with your doctor."
              : "Consultation scheduled — consent active."),
        isSummaryApproved:
          (v.status === "APPROVED" && v.consentStatus !== "WITHDRAWN") || hasManualFollowup,
        nextAppointment:
          v.consentStatus === "WITHDRAWN" && !hasManualFollowup ? "" : v.nextAppointment || "",
      };
    });

    const appointments = callLogs
      .filter(
        (item) =>
          item.nextAppointment &&
          item.nextAppointment !== "No follow-up appointment scheduled yet"
      )
      .map((item) => ({
        id: item.id,
        doctorName: item.doctorName,
        doctorSpecialty: item.doctorSpecialty,
        visitType: item.visitType,
        appointmentDetails: item.nextAppointment,
        recordedOn: item.date,
      }));

    res.json({
      patient,
      callLogs,
      appointments,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post("/availability", async (req, res) => {
  try {
    const { availabilityStatus, availabilityNote } = req.body;
    const patient = await Patient.findByIdAndUpdate(
      req.patientId,
      {
        availabilityStatus: availabilityStatus || "AVAILABLE_NOW",
        availabilityNote: (availabilityNote || "").trim(),
        availabilityUpdatedAt: new Date(),
      },
      { new: true }
    ).select("-passwordHash");

    if (!patient) {
      return res.status(404).json({ error: "Patient not found" });
    }

    res.json({ patient });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post("/visits/:id/answer", async (req, res) => {
  try {
    const { answer } = req.body;
    const visit = await Visit.findOne({
      _id: req.params.id,
      patientId: req.patientId,
    }).populate("patientId", "-passwordHash");

    if (!visit) {
      return res.status(404).json({ error: "Consultation not found" });
    }

    const activeCall = await Visit.findOne({
      patientId: req.patientId,
      _id: { $ne: visit._id },
      status: "IN_CALL",
    });

    if (activeCall) {
      return res.status(409).json({
        error: "You are already in an active call. Cut your current call before answering another.",
      });
    }

    visit.consentStatus = "GRANTED";
    visit.consentGrantedAt = new Date();
    visit.status = "IN_CALL";
    visit.liveCaptions = [];
    if (answer) {
      visit.webrtcAnswer = answer;
    }
    await visit.save();

    const patientLabel = `${visit.patientId.name} (${visit.patientId.patientCode})`;
    await AuditLog.create({
      providerId: visit.providerId,
      visitId: visit._id.toString(),
      patientName: patientLabel,
      action: "CONSENT_GRANTED",
      details: `Patient ${patientLabel} answered live voice call and approved consent`,
    });

    res.json({ answered: true, visitId: visit._id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post("/visits/:id/call/ice", async (req, res) => {
  try {
    const { candidate } = req.body;
    if (!candidate) {
      return res.status(400).json({ error: "ICE candidate required" });
    }

    const visit = await Visit.findOneAndUpdate(
      { _id: req.params.id, patientId: req.patientId },
      { $push: { patientIceCandidates: candidate } },
      { new: true }
    );

    if (!visit) {
      return res.status(404).json({ error: "Consultation not found" });
    }

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post("/visits/:id/captions", async (req, res) => {
  try {
    const text = (req.body.text || "").trim();
    if (!text) {
      return res.json({ ok: true });
    }

    const visit = await Visit.findOne({
      _id: req.params.id,
      patientId: req.patientId,
    });

    if (!visit) {
      return res.status(404).json({ error: "Consultation not found" });
    }

    if (visit.consentStatus !== "GRANTED" || visit.status !== "IN_CALL") {
      return res.json({ ok: false, skipped: true });
    }

    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      speaker: "Patient",
      text,
      timestamp: new Date().toISOString(),
    };

    const updated = await Visit.findOneAndUpdate(
      { _id: visit._id, patientId: req.patientId },
      {
        $push: {
          liveCaptions: {
            $each: [entry],
            $slice: -30,
          },
        },
      },
      { new: true }
    );

    res.json({ ok: true, liveCaptions: updated.liveCaptions || [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post("/visits/:id/decline", async (req, res) => {
  try {
    const visit = await Visit.findOne({
      _id: req.params.id,
      patientId: req.patientId,
    }).populate("patientId", "-passwordHash");

    if (!visit) {
      return res.status(404).json({ error: "Consultation not found" });
    }

    visit.status = "CONSENT_REQUIRED";
    visit.webrtcOffer = null;
    visit.webrtcAnswer = null;
    visit.providerIceCandidates = [];
    visit.patientIceCandidates = [];
    visit.liveCaptions = [];
    await visit.save();

    const patientLabel = `${visit.patientId.name} (${visit.patientId.patientCode})`;
    await AuditLog.create({
      providerId: visit.providerId,
      visitId: visit._id.toString(),
      patientName: patientLabel,
      action: "CALL_DECLINED",
      details: `Patient ${patientLabel} declined the incoming call without withdrawing consent`,
    });

    res.json({ declined: true, visitId: visit._id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post("/visits/:id/hangup", async (req, res) => {
  try {
    const visit = await Visit.findOne({
      _id: req.params.id,
      patientId: req.patientId,
    });

    if (!visit) {
      return res.status(404).json({ error: "Consultation not found" });
    }

    visit.status =
      visit.consentStatus === "GRANTED" ? "READY_TO_RECORD" : "CONSENT_REQUIRED";
    visit.webrtcOffer = null;
    visit.webrtcAnswer = null;
    visit.providerIceCandidates = [];
    visit.patientIceCandidates = [];
    visit.liveCaptions = [];
    await visit.save();

    res.json({
      hungUp: true,
      noConsent: visit.consentStatus !== "GRANTED",
      visitId: visit._id,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post("/visits/:id/consent/withdraw", async (req, res) => {
  try {
    const visit = await Visit.findOne({
      _id: req.params.id,
      patientId: req.patientId,
    }).populate("patientId");

    if (!visit) {
      return res.status(404).json({ error: "Consultation not found" });
    }

    const visitIdStr = visit._id.toString();
    const providerId = visit.providerId;
    const patientLabel = visit.patientId
      ? `${visit.patientId.name} (${visit.patientId.patientCode})`
      : "Unknown Patient";

    if (visit.status === "IN_CALL") {
      visit.consentStatus = "WITHDRAWN";
      visit.transcript = "";
      visit.soapDraft = {};
      visit.soapFinal = {};
      visit.patientSummary = "";
      visit.nextAppointment = "";
      visit.liveCaptions = [];
      visit.generationTimeMs = 0;
      visit.wasEditedByProvider = false;
      visit.providerEdited = false;
      await visit.save();

      await AuditLog.deleteMany({ visitId: visitIdStr, providerId });
      await AuditLog.create({
        providerId,
        visitId: visitIdStr,
        patientName: patientLabel,
        action: "CONSENT_WITHDRAWN_PURGED",
        details: `Patient ${patientLabel} withdrew consent mid-call; observed records purged while call continues`,
      });

      return res.json({ purged: true, inCall: true, visitId: visitIdStr });
    }

    await Visit.deleteOne({ _id: visit._id, patientId: req.patientId });
    await AuditLog.deleteMany({ visitId: visitIdStr, providerId });

    await AuditLog.create({
      providerId,
      visitId: visitIdStr,
      patientName: patientLabel,
      action: "CONSENT_WITHDRAWN_PURGED",
      details: `Patient ${patientLabel} withdrew consent from Patient Portal; data purged`,
    });

    res.json({ purged: true, inCall: false, visitId: visitIdStr });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post("/visits/:id/consent/reconsent", async (req, res) => {
  try {
    const visit = await Visit.findOne({
      _id: req.params.id,
      patientId: req.patientId,
    }).populate("patientId", "-passwordHash");

    if (!visit) {
      return res.status(404).json({ error: "Consultation not found" });
    }

    visit.consentStatus = "GRANTED";
    visit.consentGrantedAt = new Date();
    visit.transcript = "";
    visit.soapDraft = {};
    visit.soapFinal = {};
    visit.patientSummary = "";
    visit.nextAppointment = "";
    visit.liveCaptions = [];
    await visit.save();

    const patientLabel = `${visit.patientId.name} (${visit.patientId.patientCode})`;
    await AuditLog.create({
      providerId: visit.providerId,
      visitId: visit._id.toString(),
      patientName: patientLabel,
      action: "CONSENT_GRANTED",
      details: `Patient ${patientLabel} re-consented mid-call; fresh clinical note capture resumed`,
    });

    res.json({ reconsented: true, visitId: visit._id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;