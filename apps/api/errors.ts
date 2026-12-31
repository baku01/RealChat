import type { ErrorCode } from "@lume/contracts";

const STATUS: Record<ErrorCode, number> = {
  invalid_request: 400,
  invalid_credentials: 401,
  wrong_password: 400,
  same_password: 400,
  unauthenticated: 401,
  forbidden: 403,
  password_change_required: 403,
  rate_limited: 429,
  email_in_use: 409,
  last_admin: 409,
  own_account: 409,
  key_revoked: 409,
  not_found: 404,
  feature_disabled: 403,
  provider_disabled: 403,
  provider_not_connected: 409,
  model_not_allowed: 400,
  login_failed: 502,
  login_not_started: 409,
  invalid_code: 400,
  device_code_disabled: 409,
  run_active: 409,
  too_many_runs: 429,
  agent_unavailable: 503,
  internal: 500,
};

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;

  constructor(code: ErrorCode) {
    super(code);
    this.code = code;
    this.status = STATUS[code];
  }
}

export const isUniqueViolation = (error: unknown): boolean =>
  error instanceof Error && "code" in error && error.code === "23505";
