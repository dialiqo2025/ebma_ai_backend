import type { NextFunction, Request, Response } from "express";
import { HttpStatusCodes as Code } from "../../utils/httpType.util";
import { ensureWallet } from "./billing.provider";

export const INSUFFICIENT_CREDITS_CODE = "insufficient_credits";
export const INSUFFICIENT_CREDITS_MESSAGE =
  "Your credits are exhausted. Recharge your wallet to continue.";

export const getWalletBalance = async (userUuid: string) => {
  const wallet = await ensureWallet(userUuid);
  return Number(wallet?.balance_credits ?? 0);
};

export const hasAvailableCredits = async (userUuid: string) =>
  (await getWalletBalance(userUuid)) > 0;

/**
 * Refuses billable work when the wallet has no credits left. Usage is still
 * charged after the work completes, so a single request can take the balance
 * slightly negative; this stops the next one from starting.
 * Must run after authCheck, which sets req.user for both JWT and API-key calls.
 */
export const requireCredits = async (req: Request, res: Response, next: NextFunction) => {
  const userUuid = req.user?.userId;
  if (!userUuid) {
    res.status(Code.UNAUTHORIZED).json({ success: false, message: "Unauthorized", data: null });
    return;
  }
  try {
    const balanceCredits = await getWalletBalance(userUuid);
    if (balanceCredits > 0) {
      next();
      return;
    }
    res.status(Code.PAYMENT_REQUIRED).json({
      success: false,
      message: INSUFFICIENT_CREDITS_MESSAGE,
      data: { code: INSUFFICIENT_CREDITS_CODE, balanceCredits: Math.max(0, balanceCredits) },
    });
  } catch (error) {
    next(error);
  }
};
