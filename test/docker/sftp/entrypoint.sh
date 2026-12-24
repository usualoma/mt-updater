#!/bin/sh
set -eu
id "$MT_TEST_USER" >/dev/null 2>&1 || adduser -D -h "/home/$MT_TEST_USER" "$MT_TEST_USER"
echo "$MT_TEST_USER:$MT_TEST_PASSWORD" | chpasswd
exec /usr/sbin/sshd -D -e
