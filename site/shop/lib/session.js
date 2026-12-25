const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const minutesAgo = (n) => Math.floor(Date.now() / 1000) - n * 60;

const claims = { iss: 'https://auth.shop.test/', sub: 'u_19', aud: 'orders-api', scope: 'orders:read', iat: minutesAgo(74), exp: minutesAgo(14) };

/** A login that nobody renewed. */
export const session = { authorization: `Bearer ${part({ alg: 'RS256', typ: 'JWT' })}.${part(claims)}.c2lnbmF0dXJl` };
