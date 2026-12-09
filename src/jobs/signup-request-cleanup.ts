import { cleanupStaleSignupRequests } from "../services/auth/signup-request.helper";

const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

/** Hourly: deletes pending sign-ups nobody verified within a day. */
export const startSignupRequestCleanup = () => {
  const run = () =>
    cleanupStaleSignupRequests()
      .then((removed) => {
        if (removed) console.log(`Removed ${removed} unverified sign-up request(s)`);
      })
      .catch((error) => console.error("Scheduled sign-up request cleanup failed:", error));
  const initial = setTimeout(run, 45_000);
  initial.unref();
  const interval = setInterval(run, CLEANUP_INTERVAL_MS);
  interval.unref();
};
