import { Router } from "express";
import { authCheck } from "../../middleware/jwt.middleware";
import { VoiceController } from "./voice.controller";

const router = Router();
// Portal users only (JWT). API keys are rejected by authCheck for this service.
const authenticated = authCheck(["user", "admin", "superAdmin", "tenant"]);

router.get("/options", authenticated, VoiceController.options);
router.post("/sessions", authenticated, VoiceController.createSession);
router.post("/sessions/:room_name/end", authenticated, VoiceController.endSession);
// Called by the LiveKit voice agent; authenticated by HMAC signature, not JWT.
router.post("/agent-events", VoiceController.agentEvent);
// Called by the LiveKit voice agent for phone calls (Talkify FreeSWITCH via livekit-sip); HMAC, not JWT.
router.post("/sip-config", VoiceController.sipConfig);

// Phone bots (portal users): the bot a Talkify AI bot points at with ebma_bot_id.
router.get("/phone-bots", authenticated, VoiceController.listPhoneBots);
router.post("/phone-bots", authenticated, VoiceController.createPhoneBot);
router.put("/phone-bots/:phone_bot_uuid", authenticated, VoiceController.updatePhoneBot);
router.delete("/phone-bots/:phone_bot_uuid", authenticated, VoiceController.deletePhoneBot);

export default router;
