import type { HookExtensionContext } from '@directus/extensions';
import { expect } from 'chai';
import * as sinon from 'sinon';
import { SYSTEM_USER_ID } from '../../../lib/src/constants.js';
import defineHook, { deleteUserIdToGithubId } from '../src/index.js';

type FilterCallback = (payload: any, meta: any, context: any) => Promise<void>;
type ActionCallback = (meta: any, context: any) => Promise<void>;

describe('users hooks', () => {
	const callbacks = {
		filter: {} as Record<string, FilterCallback>,
		action: {} as Record<string, ActionCallback>,
	};
	const events = {
		filter: (name: string, cb: FilterCallback) => {
			callbacks.filter[name] = cb;
		},
		action: (name: string, cb: ActionCallback) => {
			callbacks.action[name] = cb;
		},
	} as any;

	const usersService = {
		readByQuery: sinon.stub(),
		updateByQuery: sinon.stub(),
	};

	const creditsAdditionsService = {
		deleteByQuery: sinon.stub(),
	};

	const membersService = {
		readByQuery: sinon.stub(),
	};
	const updateSystemUserToken = sinon.stub();
	const whereSystemUser = sinon.stub().returns({ update: updateSystemUserToken });

	const context = {
		services: {
			ItemsService: sinon.stub().callsFake((collection) => {
				switch (collection) {
					case 'directus_users':
						return usersService;
					case 'gp_credits_additions':
						return creditsAdditionsService;
					case 'gp_org_members':
						return membersService;
					default:
						throw new Error('Collection name wasn\'t provided');
				}
			}),
			UsersService: sinon.stub().callsFake(() => usersService),
		},
		database: sinon.stub().returns({ where: whereSystemUser }),
		getSchema: sinon.stub(),
		env: {},
	} as unknown as HookExtensionContext;

	defineHook(events, context);

	beforeEach(() => {
		sinon.resetHistory();
		context.env = {};
	});

	describe('server.start', () => {
		it('should update system user token from env', async () => {
			context.env.GP_SYSTEM_KEY = 'new-system-token';

			await callbacks.action['server.start']?.({}, {});

			expect(whereSystemUser.callCount).to.equal(1);
			expect(whereSystemUser.args[0]?.[0]).to.deep.equal({ id: SYSTEM_USER_ID });
			expect(updateSystemUserToken.callCount).to.equal(1);
			expect(updateSystemUserToken.args[0]?.[0]).to.deep.equal({ token: 'new-system-token' });
		});

		it('should skip system user token update if env token is missing', async () => {
			await callbacks.action['server.start']?.({}, {});

			expect(whereSystemUser.callCount).to.equal(0);
			expect(updateSystemUserToken.callCount).to.equal(0);
		});
	});

	describe('settings.read', () => {
		it('should hide the File Library module for regular users and keep it for admins', async () => {
			const content = { type: 'module', id: 'content', enabled: true };
			const files = { type: 'module', id: 'files', enabled: true };
			const settings = [{ module_bar: [ content, files ] }];
			const readSettings = callbacks.filter['settings.read'];

			const regularSettings = await readSettings?.(settings, {}, { accountability: { user: 'user-id', admin: false } });
			expect(regularSettings).to.deep.equal([{ module_bar: [ content ] }]);

			const adminSettings = await readSettings?.(settings, {}, { accountability: { user: 'admin-id', admin: true } });
			expect(adminSettings).to.deep.equal([{ module_bar: [ content, files ] }]);
		});
	});

	describe('users.delete', () => {
		beforeEach(() => {
			deleteUserIdToGithubId.clear();
		});

		it('should additionally delete user credits additions', async () => {
			usersService.readByQuery.resolves([{ id: '1-1-1-1-1', external_identifier: '123' }]);
			const context = { accountability: { user: 'userIdValue' } };

			await callbacks.filter['users.delete']?.([ '1-1-1-1-1' ], {}, context);
			await callbacks.action['users.delete']?.({ keys: [ '1-1-1-1-1' ] }, context);

			expect(creditsAdditionsService.deleteByQuery.args[0]).to.deep.equal([{ filter: { github_id: { _in: [ '123' ] } } }]);
		});

		it('should do nothing if read query returned nothing', async () => {
			usersService.readByQuery.resolves([]);

			await callbacks.filter['users.delete']?.([ '1-1-1-1-1' ], {}, context);
			await callbacks.action['users.delete']?.({ keys: [ '1-1-1-1-1' ] }, context);

			expect(creditsAdditionsService.deleteByQuery.callCount).to.deep.equal(0);
		});
	});

	describe('users.update', () => {
		it('should allow updating default_prefix', async () => {
			usersService.readByQuery.resolves([{
				id: '1-1-1-1-1',
				github_username: 'testuser',
			}]);

			await callbacks.filter['users.update']?.(
				{ default_prefix: 'testuser' },
				{ keys: [ '1-1-1-1-1' ] },
				{ accountability: { user: 'userIdValue' } },
			);

			expect(usersService.readByQuery.args[0]).to.deep.equal([{
				filter: { id: { _in: [ '1-1-1-1-1' ] } },
			}]);
		});

		it('should allow selecting an org the user is a member of', async () => {
			membersService.readByQuery.resolves([{ org: '3e2b6b3a-0000-4000-8000-000000000001' }]);

			const payload = { selected_orgs: [ '3e2b6b3a-0000-4000-8000-000000000001' ] };

			await callbacks.filter['users.update']?.(
				payload,
				{ keys: [ '1-1-1-1-1' ] },
				{ accountability: { user: '1-1-1-1-1' } },
			);

			expect(payload.selected_orgs).to.deep.equal([ '3e2b6b3a-0000-4000-8000-000000000001' ]);
		});

		it('should drop an org the user is not a member of, keeping the rest', async () => {
			membersService.readByQuery.resolves([{ org: '3e2b6b3a-0000-4000-8000-000000000001' }]);

			const payload = { selected_orgs: [ '3e2b6b3a-0000-4000-8000-000000000001', '3e2b6b3a-0000-4000-8000-000000000002' ] };

			await callbacks.filter['users.update']?.(
				payload,
				{ keys: [ '1-1-1-1-1' ] },
				{ accountability: { user: '1-1-1-1-1' } },
			);

			expect(payload.selected_orgs).to.deep.equal([ '3e2b6b3a-0000-4000-8000-000000000001' ]);
		});

		it('should reject a selected orgs value that is not a list of ids', async () => {
			let error: any = null;

			try {
				await callbacks.filter['users.update']?.(
					{ selected_orgs: [ 'not-an-id' ] },
					{ keys: [ '1-1-1-1-1' ] },
					{ accountability: { user: '1-1-1-1-1' } },
				);
			} catch (err) {
				error = err;
			}

			expect(error?.message).to.include('must be a valid GUID');
		});

		it('should clear deprecated_prefix when default_prefix is changed manually', async () => {
			await callbacks.action['users.update']?.(
				{ payload: { default_prefix: 'testuser' }, keys: [ '1-1-1-1-1' ] },
				{ accountability: { user: 'userIdValue' } },
			);

			expect(usersService.updateByQuery.args[0]).to.deep.equal([
				{ filter: { id: { _in: [ '1-1-1-1-1' ] }, deprecated_prefix: { _nnull: true } } },
				{ deprecated_prefix: null },
			]);
		});

		it('should throw error if default_prefix is not valid', async () => {
			usersService.readByQuery.resolves([{
				id: '1-1-1-1-1',
				github_username: 'testuser',
				default_prefix: 'testuser',
			}]);

			const err = await callbacks.filter['users.update']?.(
				{ default_prefix: 'invalid-prefix' },
				{ keys: [ '1-1-1-1-1' ] },
				{ accountability: { user: 'userIdValue' } },
			).catch(err => err);

			expect(err.message).to.equal('"value" must be [testuser]');
		});

		it('should throw error if default_prefix is an org name the user does not have stored', async () => {
			usersService.readByQuery.resolves([{
				id: '1-1-1-1-1',
				github_username: 'testuser',
				default_prefix: 'old-org',
			}]);

			const err = await callbacks.filter['users.update']?.(
				{ default_prefix: 'other-org' },
				{ keys: [ '1-1-1-1-1' ] },
				{ accountability: { user: 'userIdValue' } },
			).catch(err => err);

			expect(err.message).to.equal('"value" must be one of [testuser, old-org]');
		});

		it('should allow keeping a saved default_prefix that is not the username', async () => {
			usersService.readByQuery.resolves([{
				id: '1-1-1-1-1',
				github_username: 'testuser',
				default_prefix: 'old-org',
			}]);

			const err = await callbacks.filter['users.update']?.(
				{ default_prefix: 'old-org' },
				{ keys: [ '1-1-1-1-1' ] },
				{ accountability: { user: 'userIdValue' } },
			).catch(err => err);

			expect(err).to.equal(undefined);
		});

		it('should throw error if notification_preferences has invalid type key', async () => {
			const err = await callbacks.filter['users.update']?.(
				{ notification_preferences: { not_existing_type: { enabled: true, emailEnabled: true } } },
				{ keys: [ '1-1-1-1-1' ] },
				{ accountability: { user: 'userIdValue' } },
			).catch(err => err);

			expect(err.message).to.contain('"notification_preferences.not_existing_type" is not allowed');
		});

		it('should throw error if notification parameter is below the minimum', async () => {
			const err = await callbacks.filter['users.update']?.(
				{ notification_preferences: { low_credits: { enabled: true, emailEnabled: true, parameter: 100 } } },
				{ keys: [ '1-1-1-1-1' ] },
				{ accountability: { user: 'userIdValue' } },
			).catch(err => err);

			expect(err.message).to.equal('"low_credits" parameter must be greater than or equal to 500');
		});

		it('should force enabled true for readOnly notification', async () => {
			const payload = {
				notification_preferences: {
					outdated_software: { enabled: false, emailEnabled: false },
				},
			};

			await callbacks.filter['users.update']?.(
				payload,
				{ keys: [ '1-1-1-1-1' ] },
				{ accountability: { user: 'userIdValue' } },
			);

			expect(payload.notification_preferences.outdated_software.enabled).to.equal(true);
			expect(payload.notification_preferences.outdated_software.emailEnabled).to.equal(false);
		});

		it('should not clear deprecated_prefix if default_prefix is not being updated', async () => {
			const payload: Record<string, unknown> = { email: 'test@example.com' };

			await callbacks.filter['users.update']?.(
				payload,
				{ keys: [ '1-1-1-1-1' ] },
				{ accountability: { user: 'userIdValue' } },
			);

			await callbacks.action['users.update']?.(
				{ payload, keys: [ '1-1-1-1-1' ] },
				{ accountability: { user: 'userIdValue' } },
			);

			expect(usersService.readByQuery.callCount).to.equal(0);
			expect(usersService.updateByQuery.callCount).to.equal(0);
			expect(Object.hasOwn(payload, 'deprecated_prefix')).to.equal(false);
		});

		it('should do nothing if user is not authenticated', async () => {
			await callbacks.filter['users.update']?.(
				{ lastPage: '/settings' },
				{ keys: [ '1-1-1-1-1' ] },
				{ accountability: undefined },
			);
		});
	});
});
