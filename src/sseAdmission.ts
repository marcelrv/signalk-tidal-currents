// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * Admission of Server-Sent-Events subscribers, shared by every SSE route of the plugin (the manager's
 * `/downloads/events` feeds and the S-100 `/s100/events` change feed): ONE counter, so the cap below bounds the
 * public viewers across all of them. Core module (no S-100 code).
 */

/** Concurrent SSE streams allowed for non-admin viewers (shared by all feeds) — beyond it they get a 503 and the client falls back to polling. */
export const MAX_PUBLIC_SSE_CLIENTS = 32;

/** What admission reads of a request: the principal signalk-server's security layer sets (absent when security is off). */
export interface SseAdmitReq {
  skPrincipal?: { permissions?: string };
}
/** What admission needs of a response, to refuse with a 503. */
export interface SseAdmitRes {
  json(body: unknown): void;
  status(code: number): SseAdmitRes;
}

export interface SseAdmission {
  /**
   * Admin iff security is off or the principal is admin. With security on, every request reaching a plugin route
   * carries a principal (anonymous `allow_readonly` visitors get 'readonly'); a MISSING one must not fail open to
   * admin, so it is only trusted when security is known to be off.
   */
  isAdminRequest(req: SseAdmitReq): boolean;
  /** Admits an SSE subscriber; returns an idempotent release callback, or null (503 already sent) when non-admin viewers are at the cap. */
  admit(req: SseAdmitReq, res: SseAdmitRes): (() => void) | null;
}

/** `securityEnabled`: true when the server enforces security. Without it (tests) a missing principal is treated as "security off". */
export function createSseAdmission(securityEnabled?: () => boolean): SseAdmission {
  let publicClients = 0;
  const isAdminRequest = (req: SseAdmitReq): boolean => {
    if (securityEnabled ? !securityEnabled() : !req.skPrincipal) return true;
    return req.skPrincipal?.permissions === 'admin';
  };
  return {
    isAdminRequest,
    admit(req, res) {
      if (isAdminRequest(req)) return () => {};
      if (publicClients >= MAX_PUBLIC_SSE_CLIENTS) {
        res.status(503).json({ error: 'too many live viewers — poll /downloads instead' });
        return null;
      }
      publicClients++;
      let released = false;
      return () => {
        if (!released) publicClients--;
        released = true;
      };
    },
  };
}
