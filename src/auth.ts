import type { AccessIdentity, Env } from "./types.ts";
import { HttpError } from "./util.ts";

interface JwtHeader {
  alg?: string;
  kid?: string;
  typ?: string;
}

interface JwtPayload {
  iss?: string;
  sub?: string;
  aud?: string | string[];
  email?: string;
  common_name?: string;
  exp?: number;
  nbf?: number;
  iat?: number;
}

interface JwksResponse {
  keys?: Array<JsonWebKey & { kid?: string; kty?: string; alg?: string; use?: string }>;
}

interface CachedJwks {
  expiresAt: number;
  keys: Array<JsonWebKey & { kid?: string }>;
}

const JWKS_TTL_MS = 5 * 60 * 1000;
const jwksCache = new Map<string, CachedJwks>();

export function clearJwksCache(): void {
  jwksCache.clear();
}

export function normalizeTeamHost(raw: string | undefined): string {
  const cleaned = (raw ?? "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
  if (!cleaned) {
    throw new HttpError(500, "ACCESS_TEAM_DOMAIN is required when ACCESS_MODE=enforce");
  }
  return cleaned;
}

export function parseAllowedAudiences(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function decodeBase64Url(input: string): Uint8Array<ArrayBuffer> {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4;
  const padded = pad === 0 ? normalized : normalized + "=".repeat(4 - pad);
  const bin = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

function decodeJsonPart<T>(segment: string, label: string): T {
  try {
    const json = new TextDecoder().decode(decodeBase64Url(segment));
    return JSON.parse(json) as T;
  } catch {
    throw new HttpError(401, `Malformed Access JWT ${label}`);
  }
}

async function loadJwks(
  teamHost: string,
  fetcher: typeof fetch,
  forceRefresh: boolean,
  nowMs: number,
): Promise<Array<JsonWebKey & { kid?: string }>> {
  const cached = jwksCache.get(teamHost);
  if (!forceRefresh && cached && cached.expiresAt > nowMs) {
    return cached.keys;
  }

  const certsUrl = `https://${teamHost}/cdn-cgi/access/certs`;
  const res = await fetcher(certsUrl, {
    headers: { Accept: "application/json" },
  });
  if (!res.ok) {
    throw new HttpError(502, `Failed to fetch Access JWKS (${res.status})`);
  }

  const body = (await res.json()) as JwksResponse;
  const keys = Array.isArray(body.keys) ? body.keys : [];
  if (keys.length === 0) {
    throw new HttpError(502, "Access JWKS returned no signing keys");
  }

  jwksCache.set(teamHost, {
    keys,
    expiresAt: nowMs + JWKS_TTL_MS,
  });
  return keys;
}

async function verifySignatureWithKey(
  jwk: JsonWebKey,
  signingInput: Uint8Array<ArrayBuffer>,
  signature: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, signingInput);
  } catch {
    return false;
  }
}

export async function verifyAccessJwt(
  request: Request,
  env: Pick<Env, "ACCESS_MODE" | "ACCESS_TEAM_DOMAIN" | "ACCESS_AUD">,
  options?: {
    fetcher?: typeof fetch;
    nowMs?: () => number;
  },
): Promise<AccessIdentity> {
  if (env.ACCESS_MODE === "none") {
    return {
      authenticated: true,
      mode: "none",
      sub: "local-dev",
      email: "dev@localhost",
      aud: [],
    };
  }

  const allowedAuds = parseAllowedAudiences(env.ACCESS_AUD);
  if (allowedAuds.length === 0) {
    throw new HttpError(500, "ACCESS_AUD is required when ACCESS_MODE=enforce");
  }

  const teamHost = normalizeTeamHost(env.ACCESS_TEAM_DOMAIN);
  const token = request.headers.get("Cf-Access-Jwt-Assertion")?.trim() ?? "";
  if (!token) {
    throw new HttpError(401, "Missing Cf-Access-Jwt-Assertion header");
  }

  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new HttpError(401, "Invalid Access JWT format");
  }

  const [headerB64, payloadB64, signatureB64] = parts;
  const header = decodeJsonPart<JwtHeader>(headerB64, "header");
  const payload = decodeJsonPart<JwtPayload>(payloadB64, "payload");

  if (header.alg !== "RS256") {
    throw new HttpError(401, "Unsupported Access JWT algorithm");
  }

  const fetcher = options?.fetcher ?? fetch;
  const nowMs = (options?.nowMs ?? Date.now)();
  const nowSec = Math.floor(nowMs / 1000);

  let keys = await loadJwks(teamHost, fetcher, false, nowMs);
  let candidates = header.kid ? keys.filter((k) => k.kid === header.kid) : keys;

  if (header.kid && candidates.length === 0) {
    keys = await loadJwks(teamHost, fetcher, true, nowMs);
    candidates = keys.filter((k) => k.kid === header.kid);
  }

  if (candidates.length === 0) {
    throw new HttpError(401, "No matching Access signing key");
  }

  const rawSigning = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const signingInput = new Uint8Array(new ArrayBuffer(rawSigning.byteLength));
  signingInput.set(rawSigning);
  const signature = decodeBase64Url(signatureB64);

  let verified = false;
  for (const key of candidates) {
    if (await verifySignatureWithKey(key, signingInput, signature)) {
      verified = true;
      break;
    }
  }
  if (!verified) {
    throw new HttpError(401, "Invalid Access JWT signature");
  }

  const expectedIssuer = `https://${teamHost}`;
  const actualIssuer = (payload.iss ?? "").replace(/\/+$/, "");
  if (actualIssuer !== expectedIssuer) {
    throw new HttpError(401, "Invalid Access JWT issuer");
  }

  const tokenAud = Array.isArray(payload.aud)
    ? payload.aud
    : typeof payload.aud === "string"
      ? [payload.aud]
      : [];
  const hasMatchingAud = tokenAud.some((aud) => allowedAuds.includes(aud));
  if (!hasMatchingAud) {
    throw new HttpError(401, "Invalid Access JWT audience");
  }

  if (typeof payload.exp !== "number" || nowSec >= payload.exp) {
    throw new HttpError(401, "Access JWT has expired");
  }

  if (typeof payload.nbf === "number" && nowSec < payload.nbf) {
    throw new HttpError(401, "Access JWT is not active yet");
  }

  const sub = payload.sub || payload.common_name || "";
  const email = payload.email || payload.common_name || sub;

  return {
    authenticated: true,
    mode: "enforce",
    sub,
    email,
    aud: tokenAud,
    iss: expectedIssuer,
  };
}
