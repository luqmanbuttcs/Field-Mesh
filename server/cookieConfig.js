/**
 * Shared session-cookie configuration for FieldMesh.
 *
 * Both server/app.js (cookie issuance) and server/routes/auth.js (cookie
 * clearing) must agree on the cookie attributes, otherwise the logout
 * endpoint cannot reliably delete the session cookie.
 *
 * On Vercel the deployment is always served over HTTPS and the API function
 * is reached through the platform proxy, so cookies use SameSite=None +
 * Secure. That combination also works when the frontend and the API are
 * served from the same origin (which is the case with vercel.json rewrites).
 * Local development uses SameSite=Lax over plain HTTP.
 */

export function isVercelDeployment(env = process.env) {
  return env.VERCEL === "1";
}

/**
 * Cookie attributes shared by issuance and clearing.
 * maxAge is decided by the caller (session lifetime), so it is not included.
 */
export function sessionCookieAttributes(env = process.env) {
  const vercel = isVercelDeployment(env);
  return {
    httpOnly: true,
    sameSite: vercel ? "none" : "lax",
    secure: vercel
  };
}
