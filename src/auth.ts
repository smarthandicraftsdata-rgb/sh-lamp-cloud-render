import { prisma } from "./db";
import type { NextFunction, Request, Response } from "express";
import { AppError } from "./errors";
import { verifyAccessToken, type AccessTokenPayload } from "./security";

export interface AuthenticatedRequest extends Request {
  auth?: AccessTokenPayload;
}

export async function requireAuth(req: AuthenticatedRequest, _res: Response, next: NextFunction): Promise<void> {
  const header = req.header("authorization");
  if (!header?.startsWith("Bearer ")) {
    next(new AppError(401, "AUTH_REQUIRED", "Bearer access token is required"));
    return;
  }

  req.auth = verifyAccessToken(header.slice("Bearer ".length).trim());
  // A signed JWT may outlive a deleted user. Check the subject for every protected request.
  const account = await prisma.user.findUnique({ where: { id: req.auth.sub }, select: { id: true } });
  if (!account) throw new AppError(401, "INVALID_TOKEN", "This sign-in is no longer active");
  next();
}

export function getUserId(req: AuthenticatedRequest): string {
  if (!req.auth?.sub) {
    throw new AppError(401, "AUTH_REQUIRED", "Authentication is required");
  }
  return req.auth.sub;
}
