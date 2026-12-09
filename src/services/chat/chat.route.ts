import { Router } from "express";
import { authCheck } from "../../middleware/jwt.middleware";
import { requireCredits } from "../billing/billing.guard";
import { ChatController } from "./chat.controller";

const router = Router();
const authenticated = authCheck(["user", "admin", "superAdmin", "tenant"]);

router.get("/options", authenticated, ChatController.options);
router.post("/messages", authenticated, requireCredits, ChatController.message);
router.post("/speech", authenticated, requireCredits, ChatController.speech);

export default router;
