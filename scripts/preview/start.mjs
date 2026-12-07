import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import knex from 'knex';

const CLI = '/directus/cli.js';
const INIT_URL = 'http://127.0.0.1:8056';
const STATE_TABLE = 'directus_preview_state';
const env = { ...process.env };
// Coolify supplies this in the runtime env_file. A Compose reference would shadow it.
const revision = env.SOURCE_COMMIT;

for (const key of [ 'DB_PASSWORD', 'ADMIN_PASSWORD', 'PREVIEW_USER_PASSWORD', 'PREVIEW_SIGNING_KEY' ]) {
	if (!/^[a-f0-9]{64}$/.test(env[key] ?? '')) {
		throw new Error(`${key} must be a 32-byte random secret encoded as hex.`);
	}
}

if (!/^[a-f0-9]{40}$/.test(revision ?? '')) {
	throw new Error('SOURCE_COMMIT must be a full Git commit SHA.');
}

const publicUrl = new URL(env.PUBLIC_URL);
const dashUrl = new URL(env.DASH_URL);

if (publicUrl.protocol !== 'https:' || dashUrl.protocol !== 'https:' || publicUrl.origin === dashUrl.origin) {
	throw new Error('The preview dashboard and Directus must use distinct HTTPS origins.');
}

const secrets = [ env.DB_PASSWORD, env.ADMIN_PASSWORD, env.PREVIEW_USER_PASSWORD, env.PREVIEW_SIGNING_KEY ];

if (new Set(secrets).size !== secrets.length) {
	throw new Error('Preview secrets must be distinct.');
}

env.SECRET = createHmac('sha256', env.PREVIEW_SIGNING_KEY).update(publicUrl.origin).digest('hex');
delete env.PREVIEW_SIGNING_KEY;
delete env.SESSION_COOKIE_DOMAIN;
delete env.REFRESH_TOKEN_COOKIE_DOMAIN;
// Keep bootstrap on the core migration path. Project migrations need the running API.
delete env.MIGRATIONS_PATH;
delete env.GP_SYSTEM_KEY;
delete env.ADMIN_TOKEN;
delete env.ADMIN_ACCESS_TOKEN;

let child;
let interrupted = false;

for (const signal of [ 'SIGINT', 'SIGTERM' ]) {
	process.on(signal, () => {
		interrupted = true;
		child?.kill(signal);
	});
}

const start = (args, childEnv = env) => spawn(process.execPath, [ CLI, ...args ], {
	cwd: '/directus',
	env: childEnv,
	stdio: 'inherit',
});

const run = async (args, childEnv) => {
	if (interrupted) {
		throw new Error('Preview startup was interrupted.');
	}

	const previousChild = child;
	child = start(args, childEnv);

	try {
		const [ code ] = await once(child, 'exit');

		if (code !== 0) {
			throw new Error(`Directus ${args.slice(0, 2).join(' ')} failed (exit ${code}).`);
		}
	} finally {
		child = previousChild;
	}
};

const readAdminToken = async (server) => {
	for (let attempt = 0; attempt < 60; attempt++) {
		if (interrupted || server.exitCode !== null || server.signalCode !== null) {
			throw new Error('The initialization server stopped.');
		}

		if (await fetch(`${INIT_URL}/server/health`, { signal: AbortSignal.timeout(2000) }).then(response => response.ok).catch(() => false)) {
			const response = await fetch(`${INIT_URL}/auth/login`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD }),
				signal: AbortSignal.timeout(10000),
			});
			const token = response.ok && (await response.json()).data?.access_token;

			if (!token) {
				throw new Error(`Preview administrator login failed (HTTP ${response.status}).`);
			}

			return token;
		}

		await setTimeout(1000);
	}

	throw new Error('The initialization server did not become ready.');
};

const secureFixtures = async (db, adminToken) => {
	const users = await db('directus_users').whereNotNull('password').whereNot('email', env.ADMIN_EMAIL).select('id');

	for (const { id } of users) {
		const response = await fetch(`${INIT_URL}/users/${id}`, {
			method: 'PATCH',
			headers: { 'content-type': 'application/json', 'authorization': `Bearer ${adminToken}` },
			body: JSON.stringify({ password: env.PREVIEW_USER_PASSWORD }),
			signal: AbortSignal.timeout(10000),
		});

		if (!response.ok) {
			throw new Error(`Could not secure a fixture user (HTTP ${response.status}).`);
		}
	}

	await db.transaction(async (trx) => {
		await trx('directus_users').update({ token: null });
		await trx('directus_sessions').delete();

		for (const table of [ 'directus_users', 'gp_orgs' ]) {
			const rows = await trx(table).whereNotNull('adoption_token').select('id');

			for (const { id } of rows) {
				await trx(table).where({ id }).update({ adoption_token: randomBytes(16).toString('hex') });
			}
		}

		for (const { id, extra_adoption_tokens: value } of await trx('gp_orgs').select('id', 'extra_adoption_tokens')) {
			const tokens = typeof value === 'string' ? JSON.parse(value) : value;

			if (tokens.length) {
				const rotated = tokens.map(token => ({ ...token, token: randomBytes(16).toString('hex') }));
				await trx('gp_orgs').where({ id }).update({ extra_adoption_tokens: JSON.stringify(rotated) });
			}
		}

		for (const { id } of await trx('gp_tokens').select('id')) {
			await trx('gp_tokens').where({ id }).update({ value: randomBytes(32).toString('base64') });
		}

		for (const { id } of await trx('gp_apps').select('id')) {
			await trx('gp_apps').where({ id }).update({ secrets: JSON.stringify([ randomBytes(32).toString('base64') ]) });
		}
	});
};

const initialize = async (db) => {
	// The core bootstrap cannot run custom migrations until the project schema exists.
	await run([ 'bootstrap' ]);

	for (const event of [ 'INSERT', 'UPDATE' ]) {
		// Guard API writes and direct writes throughout initialization and runtime.
		await db.raw(`CREATE OR REPLACE TRIGGER preview_flows_${event.toLowerCase()}
			BEFORE ${event} ON directus_flows FOR EACH ROW
			SET NEW.status = IF(NEW.\`trigger\` IN ('schedule', 'webhook'), 'inactive', NEW.status)`);
	}

	await db('directus_flows').whereIn('trigger', [ 'schedule', 'webhook' ]).where('status', 'active').update({ status: 'inactive' });

	if (!await db.schema.hasTable(STATE_TABLE)) {
		await db.schema.createTable(STATE_TABLE, (table) => {
			table.integer('id').primary();
			table.string('revision', 40);
			table.string('pending_revision', 40);
		});
	}

	const state = await db(STATE_TABLE).where({ id: 1 }).first('revision', 'pending_revision');

	if (state && !state.revision) {
		throw new Error('The first preview initialization was interrupted. In Coolify, delete this PR preview and wait for deletion to finish before deploying again.');
	}

	if (state?.pending_revision && state.pending_revision !== revision) {
		throw new Error('A different preview revision did not finish migrating. Retry that revision, or delete this PR preview in Coolify and wait for deletion to finish before deploying again.');
	}

	if (state?.revision === revision && !state.pending_revision) {
		return;
	}

	const server = start([ 'start' ], { ...env, HOST: '127.0.0.1', PORT: '8056', CACHE_SCHEMA: 'false' });
	const serverExit = once(server, 'exit');
	child = server;

	try {
		const adminToken = await readAdminToken(server);
		const migrationEnv = {
			...env,
			DIRECTUS_URL: INIT_URL,
			ADMIN_ACCESS_TOKEN: adminToken,
			// These are required by historical migrations and are never used by the live instance.
			GP_SYSTEM_KEY: randomBytes(16).toString('hex'),
			WEBHOOK_FLOW_ID: randomUUID(),
			MIGRATIONS_PATH: '/preview/src/extensions/migrations',
		};

		// A failed startup or login is retryable until schema or migration work begins.
		if (!state) {
			await db(STATE_TABLE).insert({ id: 1, revision: null, pending_revision: revision });
		} else {
			await db(STATE_TABLE).where({ id: 1 }).update({ pending_revision: revision });
		}

		// A stop during the marker write can still leave the database untouched by this revision.
		if (interrupted) {
			if (!state) {
				await db(STATE_TABLE).where({ id: 1 }).delete();
			} else {
				await db(STATE_TABLE).where({ id: 1 }).update({ pending_revision: state.pending_revision });
			}

			throw new Error('Preview startup was interrupted.');
		}

		await run([ 'schema', 'apply', '--yes', '/preview/snapshots/collections-schema.yml' ]);
		await run([ 'database', 'migrate:latest' ], migrationEnv);

		if (!state) {
			// Seed modules using the Directus API read these values at import time.
			process.env.DIRECTUS_URL = INIT_URL;
			process.env.ADMIN_ACCESS_TOKEN = adminToken;
			await db.seed.run({ directory: '/preview/seeds/development' });
			await secureFixtures(db, adminToken);
		}

		await db(STATE_TABLE).where({ id: 1 }).update({ revision, pending_revision: null });
	} finally {
		server.kill();
		await serverExit;
		child = undefined;
	}
};

const db = knex({
	client: 'mysql',
	connection: {
		host: env.DB_HOST,
		port: Number(env.DB_PORT),
		database: env.DB_DATABASE,
		user: env.DB_USER,
		password: env.DB_PASSWORD,
	},
});

try {
	// Hold a dedicated connection so the lock stays held during seeding and API calls.
	const connection = await db.client.acquireConnection();

	try {
		const lock = `gp-preview-init:${env.DB_DATABASE}`;
		const [ [{ acquired }] ] = await db.raw('SELECT GET_LOCK(?, 300) AS acquired', [ lock ]).connection(connection);

		if (acquired !== 1) {
			throw new Error('Could not acquire the preview initialization lock.');
		}

		try {
			await initialize(db);
		} finally {
			await db.raw('SELECT RELEASE_LOCK(?)', [ lock ]).connection(connection);
		}
	} finally {
		await db.client.releaseConnection(connection);
	}
} finally {
	await db.destroy();
}

delete env.ADMIN_PASSWORD;
delete env.PREVIEW_USER_PASSWORD;
env.HOST = '0.0.0.0';
env.PORT = '8055';
await run([ 'start' ]);
