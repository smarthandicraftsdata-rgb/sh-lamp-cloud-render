import { randomBytes, timingSafeEqual } from "node:crypto";
import { Router, urlencoded, type Response } from "express";
import { z } from "zod";
import { prisma } from "../db";
import { AppError, asyncRoute } from "../errors";
import { normalizeEmail, verifyPassword } from "../security";
import { getUserId, requireAuth, type AuthenticatedRequest } from "../auth";
import type { WebSocketHub } from "../websocketHub";
import { createRateLimiter } from "../rateLimit";

const password = z.string().min(1).max(72).refine(v => Buffer.byteLength(v, "utf8") <= 72);
const confirmation = z.strictObject({ password, confirm: z.literal("DELETE") });
const webConfirmation = confirmation.extend({
  email: z.string().trim().email().max(254),
  nonce: z.string().regex(/^[a-f0-9]{64}$/)
});
const badPassword = () => new AppError(403, "CONFIRM_PASSWORD", "Check your sign-in details.");
const blocked = () => new AppError(409, "TRANSFER_REQUIRED",
  "Release owned lamps and save their transfer codes first. Contact care@smarthandicrafts.com for help with shared homes.");

async function erase(hub: WebSocketHub, identity: { id: string } | { email: string }, secret: string) {
  const account = await prisma.user.findUnique({
    where: identity, select: { id: true, passwordHash: true }
  });
  if (!account || !await verifyPassword(secret, account.passwordHash)) throw badPassword();
  const userId = account.id;
  await prisma.$transaction(async tx => {
    // Lock the account and its homes before checking ownership or cascading rows.
    // Verify the exact credential again in case a password reset just committed.
    const rows = await tx.$queryRaw<Array<{passwordHash: string}>>`SELECT "passwordHash" FROM "User" WHERE "id" = ${userId}::uuid FOR UPDATE`;
    if (rows[0]?.passwordHash !== account.passwordHash) throw badPassword();
    await tx.$queryRaw`SELECT "id" FROM "Home" WHERE "ownerId" = ${userId}::uuid ORDER BY "id" FOR UPDATE`;
    const shared = await tx.home.findFirst({
      where: { ownerId: userId, members: { some: { userId: { not: userId } } } }, select: { id: true }
    });
    const owned = await tx.device.findFirst({
      where: { OR: [{ ownerId: userId }, { home: { ownerId: userId } }, { room: { home: { ownerId: userId } } }] },
      select: { id: true }
    });
    // Cascading a shared home or setting ownerId to null could orphan a lamp.
    if (shared || owned) throw blocked();

    // These two relations use SET NULL. Remove the payloads explicitly first.
    await tx.deviceCommand.deleteMany({ where: { userId } });
    await tx.activityEvent.deleteMany({ where: { OR: [{ userId }, { home: { ownerId: userId } }] } });
    // The database cascades private homes/rooms, memberships, refresh tokens,
    // password resets and, on RF7, auth sessions. Other users' devices survive.
    await tx.user.delete({ where: { id: userId } });
  });
  hub.disconnectAccount(userId);
}

function page(res: Response, status = 200, message = "", done = false): void {
  const nonce = randomBytes(32).toString("hex");
  res.set("Content-Security-Policy", "default-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; style-src 'unsafe-inline'");
  res.set("Cache-Control", "no-store");
  res.set("X-Frame-Options", "DENY");
  res.set("Referrer-Policy", "no-referrer");
  res.cookie("__Host-shlamp-delete", done ? "" : nonce, {
    secure: true, httpOnly: true, sameSite: "strict", path: "/", maxAge: done ? 0 : 15 * 60_000
  });
  // Only fixed application copy enters this template. Never render a request field.
  res.status(status).type("html").send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Delete an SH Lamp account · Smart Handicrafts</title>
<style>
*{box-sizing:border-box}body{font:17px/1.52 system-ui,sans-serif;margin:0;color:#222b30;background:#faf8f3}
main{margin:4vh auto;padding:24px;max-width:620px}header{font-weight:700;color:#7b4c0e}h1{font-size:1.8rem;line-height:1.15}
label{display:block;margin:16px 0;font-weight:600}input:not([type=checkbox]),button{font:inherit;width:100%;padding:12px;border:1px solid #676e73;border-radius:8px}
input[type=checkbox]{width:18px;height:18px}button{background:#942d24;color:white;font-weight:650;cursor:pointer}
a{color:#155474;overflow-wrap:anywhere}[role=alert]{color:#84241b;background:#fbe4d9;padding:12px}
</style></head><body><main><header>Smart Handicrafts · SH Lamp</header>
${done ? '<h1>Your SH Lamp account was deleted</h1><p>Cloud access has ended. You can still control nearby lamps over Bluetooth.</p>' :
`<h1>Delete your SH Lamp account</h1>
${message ? '<p role="alert">' + message + '</p>' : ''}
<p>You can delete your cloud account here without installing the app. Once confirmed, this permanently removes your profile, sign-ins, private homes, rooms, memberships, cloud commands and related activity from the active service.</p>
<p>Other people’s accounts and their lamps stay intact. Local Bluetooth settings on your phone and separate store orders are unaffected.</p>
<p>If you own a connected lamp, first choose <strong>Remove or transfer lamp</strong> in its settings and save the new claim code. If you cannot use the app, own a shared home or cannot sign in, request deletion by email below.</p>
<form method="post" action="/account-deletion">
<input type="hidden" name="nonce" value="${nonce}">
<label>Account email<input type="email" name="email" maxlength="254" autocomplete="username" required></label>
<label>Current password<input type="password" name="password" maxlength="72" autocomplete="current-password" required></label>
<label><input type="checkbox" name="confirm" value="DELETE" required> I understand deletion is permanent.</label>
<button type="submit">Delete my SH Lamp account</button></form>`}
<p><a href="mailto:care@smarthandicrafts.com?subject=SH%20Lamp%20account%20deletion%20request">Request account deletion by email</a> at care@smarthandicrafts.com. Send your request from your registered email if possible. Never include a password or a lamp code.</p>
<p><a href="https://www.smarthandicrafts.com/data-deletion">Smart Handicrafts data and retention information</a></p>
</main></body></html>`);
}

export function createDeletionRouter(hub: WebSocketHub) {
  const router = Router();
  const limit = createRateLimiter(10, 15 * 60_000);
  const webLimit = createRateLimiter(10, 15 * 60_000);
  router.delete("/api/me", requireAuth, limit, asyncRoute(async (req: AuthenticatedRequest, res) => {
    const body = confirmation.parse(req.body);
    await erase(hub, { id: getUserId(req) }, body.password);
    res.set("X-SH-Lamp-Account", "deleted").status(204).end();
  }));

  router.get("/account-deletion", (_req, res) => page(res));
  router.post("/account-deletion", webLimit, urlencoded({ extended: false, limit: "4kb", parameterLimit: 5 }),
    asyncRoute(async (req, res) => {
      const parsed = webConfirmation.safeParse(req.body);
      const cookie = req.header("cookie")?.match(/(?:^|;\s*)__Host-shlamp-delete=([a-f0-9]{64})(?:;|$)/)?.[1];
      if (!req.is("application/x-www-form-urlencoded") || !parsed.success || !cookie ||
          !timingSafeEqual(Buffer.from(cookie), Buffer.from(parsed.data.nonce))) {
        return page(res, 400, "The request was incomplete or expired. Check your details and confirm again.");
      }
      try {
        await erase(hub, { email: normalizeEmail(parsed.data.email) }, parsed.data.password);
      } catch (error) {
        if (error instanceof AppError && error.status === 403) return page(res, 403, "Check your email and password.");
        if (error instanceof AppError && error.status === 409) return page(res, 409, "Your account is still active. Release your lamps first or request help by email below.");
        return page(res, 503, "Deletion could not be confirmed. Contact support before retrying.");
      }
      return page(res, 200, "", true);
    }));
  return router;
}
