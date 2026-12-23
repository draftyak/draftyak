#!/bin/sh
# Runs as root before files are removed. It changes nothing, so it can run again.
set -e

case "${1:-}" in
remove)
	echo "If DraftYak is open, quit it. Each person's data stays in their home folder."
	;;
upgrade | failed-upgrade | deconfigure) ;;
*)
	echo "draftyak prerm: unknown action" >&2
	exit 1
	;;
esac
