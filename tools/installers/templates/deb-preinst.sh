#!/bin/sh
# Runs as root before new files are unpacked. Root has no way into a person's session, so nothing
# is stopped here: an open DraftYak has to notice the new files itself.
set -e

case "${1:-}" in
install | upgrade | abort-upgrade) ;;
*)
	echo "draftyak preinst: unknown action" >&2
	exit 1
	;;
esac
