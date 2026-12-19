#!/bin/sh
set -e

REPO_DIR="/app/repo"

if [ -z "$GH_REPO" ]; then
	echo "ERROR: GH_REPO environment variable is required (format: owner/repo)"
	exit 1
fi

if [ -z "$GH_TOKEN" ]; then
	echo "ERROR: GH_TOKEN environment variable is required"
	exit 1
fi

# Keep the credential in the container's home directory. Git commands inherit
# it, while commands run by the coding agent receive a sanitized environment.
CREDENTIAL_FILE="${HOME:-/root}/.git-credentials"
umask 077
printf 'https://x-access-token:%s@github.com\n' "$GH_TOKEN" > "$CREDENTIAL_FILE"
git config --global credential.helper store

if [ ! -d "$REPO_DIR/.git" ]; then
	echo "Cloning repository $GH_REPO..."
	git clone "https://github.com/${GH_REPO}.git" "$REPO_DIR"
else
	echo "Repository already cloned, preparing remote..."
fi

cd "$REPO_DIR"
git remote set-url origin "https://github.com/${GH_REPO}.git"
git fetch origin --prune
echo "Repository ready at $REPO_DIR"

# Execute the main command (robochi-worker binary)
exec "$@"
