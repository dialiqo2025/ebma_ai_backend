import { index, integer, pgTable, timestamp, uuid, varchar } from "drizzle-orm/pg-core";

/**
 * A self-signup that hasn't proven its email yet. The `users` row is only created once the
 * OTP is verified, so abandoned or fake signups never become accounts. Rows untouched for a day
 * are deleted by the signup-request cleanup job.
 */
export const SignupRequests = pgTable(
  "signup_requests",
  {
    request_uuid: uuid("request_uuid").defaultRandom().primaryKey(),
    email: varchar("email", { length: 255 }).notNull().unique(),
    full_name: varchar("full_name", { length: 255 }).notNull(),
    company_name: varchar("company_name", { length: 255 }),
    otp_code_hash: varchar("otp_code_hash", { length: 255 }),
    otp_expires_at: timestamp("otp_expires_at", { mode: "date" }),
    otp_attempts: integer("otp_attempts").default(0).notNull(),
    otp_sent_at: timestamp("otp_sent_at", { mode: "date" }),
    ip: varchar("ip", { length: 64 }),
    created_at: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updated_at: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
  },
  (table) => [index("signup_requests_updated_idx").on(table.updated_at)],
);
