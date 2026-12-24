#!/bin/sh
# Runs as root after the new files are in place. It changes nothing, so it can run again.
set -e

case "${1:-}" in
configure)
	# dpkg names the version it configured last, or nothing on a first install.
	if [ -n "${2:-}" ]; then
		echo "DraftYak was updated. If it is open, it switches to the new version when it restarts."
	fi
	;;
abort-upgrade | abort-remove | abort-deconfigure | triggered) ;;
*)
	echo "draftyak postinst: unknown action" >&2
	exit 1
	;;
esac
