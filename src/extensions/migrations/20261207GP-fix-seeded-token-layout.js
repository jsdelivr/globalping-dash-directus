const oldFields = [ 'id', 'user_created', 'name', 'value', 'expire', 'origins', 'date_last_used' ];

export async function up (knex) {
	const regularRoles = knex('directus_roles').where({ name: 'User' }).select('id');
	const regularUsers = knex('directus_users').whereIn('role', regularRoles).select('id');

	// The stock user display requests avatar file metadata that regular users cannot read.
	await knex('directus_presets')
		.where({ collection: 'gp_tokens', icon: 'bookmark', bookmark: null, role: null })
		.whereIn('user', regularUsers)
		.whereRaw('JSON_EQUALS(JSON_EXTRACT(layout_query, ?), ?)', [ '$.tabular.fields', JSON.stringify(oldFields) ])
		.update({ layout_query: knex.raw('JSON_REPLACE(layout_query, ?, ?)', [ '$.tabular.fields[1]', 'user_created.first_name' ]) });

	// Studio restores the last visited page on sign-in, even when its module is hidden.
	await knex('directus_users')
		.whereIn('role', regularRoles)
		.whereRaw('last_page REGEXP ?', [ '^/files([/?#]|$)' ])
		.update({ last_page: null });
}

export async function down () {
	console.log('There is no down operation for this migration.');
}
