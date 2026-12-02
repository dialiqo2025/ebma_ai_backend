import type { NextFunction, Request, Response } from "express";
import type { TResponse } from "../../utils/types.util";
import { z } from "zod";
import * as PhoneBots from "./voice.phone";
import * as VoiceProvider from "./voice.provider";
import { createVoiceSessionValidator, voiceRoomNameValidator } from "./voice.validate";

const send = (res: Response, result: TResponse) => {
  res.status(result.code).json(result.data);
};

export const VoiceController = {
  options: async (req: Request, res: Response, next: NextFunction) => {
    try {
      send(res, await VoiceProvider.getVoiceOptions(req.user?.userId as string));
    } catch (error) {
      next(error);
    }
  },

  createSession: async (req: Request, res: Response, next: NextFunction) => {
    try {
      const payload = createVoiceSessionValidator.parse(req.body ?? {});
      send(res, await VoiceProvider.createVoiceSession(req.user?.userId as string, payload));
    } catch (error) {
      next(error);
    }
  },

  endSession: async (req: Request, res: Response, next: NextFunction) => {
    try {
      const roomName = voiceRoomNameValidator.parse(req.params.room_name);
      send(res, await VoiceProvider.endVoiceSession(req.user?.userId as string, roomName));
    } catch (error) {
      next(error);
    }
  },

  /** Signed request from the voice agent for a phone call's bot config (raw body; see index.ts). */
  sipConfig: async (req: Request, res: Response, next: NextFunction) => {
    try {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");
      send(res, await PhoneBots.getSipSessionConfig(raw, req.header("x-ebma-signature") ?? undefined));
    } catch (error) {
      next(error);
    }
  },

  listPhoneBots: async (req: Request, res: Response, next: NextFunction) => {
    try {
      send(res, await PhoneBots.listPhoneBots(req.user?.userId as string));
    } catch (error) {
      next(error);
    }
  },

  createPhoneBot: async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = PhoneBots.phoneBotValidator.parse(req.body ?? {});
      send(res, await PhoneBots.createPhoneBot(req.user?.userId as string, input));
    } catch (error) {
      next(error);
    }
  },

  updatePhoneBot: async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = z.string().uuid().parse(req.params.phone_bot_uuid);
      const input = PhoneBots.phoneBotValidator.parse(req.body ?? {});
      send(res, await PhoneBots.updatePhoneBot(req.user?.userId as string, id, input));
    } catch (error) {
      next(error);
    }
  },

  deletePhoneBot: async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = z.string().uuid().parse(req.params.phone_bot_uuid);
      send(res, await PhoneBots.deletePhoneBot(req.user?.userId as string, id));
    } catch (error) {
      next(error);
    }
  },

  /** Signed webhook from the voice agent (raw body; see index.ts). */
  agentEvent: async (req: Request, res: Response, next: NextFunction) => {
    try {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");
      send(
        res,
        await VoiceProvider.handleAgentEvent(
          raw,
          req.header("x-ebma-timestamp") ?? undefined,
          req.header("x-ebma-signature") ?? undefined,
        ),
      );
    } catch (error) {
      next(error);
    }
  },
};
