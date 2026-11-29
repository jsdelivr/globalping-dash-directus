import type { Request } from 'express';

const ipv4MappedPattern = /^::ffff:/i;

/**
 * Uses the client IP resolved by Express using Directus's proxy trust settings.
 * Normalizes IPv4-mapped IPv6 address into IPv4.
 */
export const getIpFromRequest = (req: Request) => {
	const ip = req.ip || '';

	if (ipv4MappedPattern.test(ip)) {
		return ip.slice(7);
	}

	return ip;
};
