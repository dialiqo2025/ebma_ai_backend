/**
 * Read-only review of existing accounts that wouldn't pass today's sign-up rules.
 * Lists (never deletes):
 *   - accounts whose email was never verified,
 *   - accounts on personal / disposable domains,
 *   - accounts whose domain has no mail server (e.g. asd@asd.asd).
 *
 *   npx tsx scripts/report-unverified-users.ts > unverified-users.tsv
 */
import "dotenv/config";
import { db } from "../src/config/database/connection.database";
import { Users } from "../src/schema";
import { validateSignupEmail } from "../src/utils/work-email.util";

const main = async () => {
  const users = await db
    .select({
      user_uuid: Users.user_uuid,
      email: Users.email,
      fullName: Users.fullName,
      role: Users.role,
      auth_provider: Users.auth_provider,
      email_verified: Users.email_verified,
      user_enabled: Users.user_enabled,
      last_login: Users.last_login,
      created_at: Users.created_at,
    })
    .from(Users);

  const rows: string[] = [];
  const counts = { unverified: 0, work_email_required: 0, email_domain_invalid: 0, invalid_email: 0 };

  for (const user of users) {
    const reasons: string[] = [];
    if (!user.email_verified) {
      reasons.push("unverified");
      counts.unverified++;
    }
    const check = await validateSignupEmail(user.email);
    if (!check.ok) {
      reasons.push(check.code);
      counts[check.code]++;
    }
    if (!reasons.length) continue;
    rows.push(
      [
        user.email,
        reasons.join(","),
        user.role,
        user.auth_provider,
        user.user_enabled ? "enabled" : "disabled",
        user.last_login?.toISOString() ?? "never",
        user.created_at.toISOString(),
        user.fullName.replace(/\s+/g, " "),
        user.user_uuid,
      ].join("\t"),
    );
  }

  console.log(
    ["email", "reasons", "role", "provider", "status", "last_login", "created_at", "name", "user_uuid"].join("\t"),
  );
  for (const row of rows) console.log(row);
  console.error(
    `\nChecked ${users.length} accounts; flagged ${rows.length}. ` +
      `unverified=${counts.unverified} personal/disposable=${counts.work_email_required} ` +
      `no-mail-domain=${counts.email_domain_invalid} malformed=${counts.invalid_email}`,
  );
  process.exit(0);
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
