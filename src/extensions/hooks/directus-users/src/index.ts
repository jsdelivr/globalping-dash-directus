import { createError } from '@directus/errors';
import { defineHook } from '@directus/extensions-sdk';
import TTLCache from '@isaacs/ttlcache';
import { SYSTEM_USER_ID } from '../../../lib/src/constants.js';
import { getDirectusUsers, deleteCreditsAdditions, clearDeprecatedPrefix, type DirectusUser } from './repositories/directus.js';
import { joiValidateUser, validateDefaultPrefix, filterSelectedOrgs } from './validate-fields.js';

export type Fields = Partial<DirectusUser>;

type Revision = {
	data: DirectusUser;
	delta: DirectusUser;
};

export const UserNotFoundError = createError('UNAUTHORIZED', 'User not found.', 401);

export const deleteUserIdToGithubId = new TTLCache<string, string>({ ttl: 60 * 1000 });

export default defineHook(({ filter, action }, context) => {
	action('server.start', async () => {
		const token = context.env.GP_SYSTEM_KEY;

		if (!token) {
			return;
		}

		const updated = await context.database('directus_users').where({ id: SYSTEM_USER_ID }).update({ token });

		if (updated === 0) {
			throw new Error('System user row not found; token sync failed.');
		}
	});

	filter('settings.read', (payload, _meta, { accountability }) => {
		if (!accountability?.user || accountability.admin) {
			return payload;
		}

		const settings = payload as Array<{ module_bar?: Array<{ type: string; id: string }> | null }>;
		return settings.map((item) => {
			if (!Array.isArray(item.module_bar)) {
				return item;
			}

			return { ...item, module_bar: item.module_bar.filter(module => module.type !== 'module' || module.id !== 'files') };
		});
	});

	filter('users.update', async (payload, { keys }, { accountability }) => {
		const fields = payload as Fields;

		joiValidateUser(fields);

		await Promise.all([
			fields.default_prefix && validateDefaultPrefix(fields.default_prefix, keys, accountability, context),
			fields.selected_orgs && filterSelectedOrgs(fields, keys, context),
		]);
	});

	// Updating deprecated_prefix in 'action' because user doesn't have access to it.
	action('users.update', async ({ payload, keys }) => {
		const fields = payload as Fields;

		if (Object.hasOwn(fields, 'default_prefix')) {
			await clearDeprecatedPrefix(keys as string[], context);
		}
	});

	filter('users.delete', async (userIds, _payload, { accountability }) => {
		const users = await getDirectusUsers(userIds as string[], accountability, context);
		users.forEach(user => deleteUserIdToGithubId.set(user.id, user.external_identifier));
	});

	action('users.delete', async (payload, { accountability }) => {
		const userIds = (payload.keys as string[]) || [];
		const githubIds = userIds.map(id => deleteUserIdToGithubId.get(id)).filter(Boolean) as string[];
		await deleteCreditsAdditions(githubIds, accountability, context);
	});

	action('users.read', (query) => {
		const payload = query.payload as DirectusUser[];
		payload.forEach((item) => {
			if (item.github_oauth_token) {
				item.github_oauth_token = '********';
			}
		});
	});

	action('revisions.read', (query) => {
		const payload = query.payload as Revision[];
		payload.forEach((item) => {
			if (item.data?.github_oauth_token) {
				item.data.github_oauth_token = '********';
			}

			if (item.delta?.github_oauth_token) {
				item.delta.github_oauth_token = '********';
			}
		});
	});
});
