export interface TokenUser {
	login: string;
	id: number;
	email?: string | null;
}

export interface GitIdentity {
	name: string;
	email: string;
}

export function resolveGitIdentity(user: TokenUser): GitIdentity {
	const name = user.login;
	const email = user.email?.trim() || `${user.id}+${user.login}@users.noreply.github.com`;
	return { name, email };
}

export function configureGitIdentity(user: TokenUser): GitIdentity {
	const identity = resolveGitIdentity(user);
	process.env.GIT_AUTHOR_NAME = identity.name;
	process.env.GIT_AUTHOR_EMAIL = identity.email;
	process.env.GIT_COMMITTER_NAME = identity.name;
	process.env.GIT_COMMITTER_EMAIL = identity.email;
	return identity;
}
