import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from "jose";

export interface AccessOptions {
  team: string;
  aud: string;
}

/** Returns the signed-in email, or throws. */
export type AccessVerifier = (token: string) => Promise<string>;

/** The token itself is bad. Anything else thrown by the verifier means the keys could not be fetched. */
export class AccessRejected extends Error {}

const TOKEN_FAULTS = [
  errors.JWTExpired,
  errors.JWTClaimValidationFailed,
  errors.JWTInvalid,
  errors.JWSInvalid,
  errors.JWSSignatureVerificationFailed,
  errors.JWKSNoMatchingKey,
  errors.JWKSMultipleMatchingKeys,
  errors.JOSEAlgNotAllowed,
];

/** Cloudflare's clock and ours: a token minted at login must not fail its `nbf` by a second. */
const CLOCK_TOLERANCE_S = 5;

/**
 * Verifies Cf-Access-Jwt-Assertion against the team's keys. Service tokens carry no email and are refused.
 * The remote key set caches, and refetches on an unknown kid, so a Cloudflare key rotation needs nothing here.
 */
export function accessVerifier({ team, aud }: AccessOptions, keys?: JWTVerifyGetKey): AccessVerifier {
  const issuer = `https://${team}.cloudflareaccess.com`;
  const jwks = keys ?? createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
  return async (token) => {
    try {
      const { payload } = await jwtVerify(token, jwks, {
        algorithms: ["RS256"],
        issuer,
        audience: aud,
        requiredClaims: ["exp"],
        clockTolerance: CLOCK_TOLERANCE_S,
      });
      if (typeof payload.email !== "string" || !payload.email) throw new AccessRejected("no email claim");
      return payload.email.toLowerCase();
    } catch (err) {
      if (TOKEN_FAULTS.some((fault) => err instanceof fault)) throw new AccessRejected("invalid token");
      throw err;
    }
  };
}
