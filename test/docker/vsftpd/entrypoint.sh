#!/bin/sh
set -eu
id "$MT_TEST_USER" >/dev/null 2>&1 || adduser -D -h "/home/$MT_TEST_USER" "$MT_TEST_USER"
echo "$MT_TEST_USER:$MT_TEST_PASSWORD" | chpasswd

cat > /etc/vsftpd/vsftpd.conf <<CONF
listen=YES
listen_port=21
background=NO
seccomp_sandbox=NO
anonymous_enable=NO
local_enable=YES
write_enable=YES
local_umask=022
chmod_enable=YES
chroot_local_user=YES
allow_writeable_chroot=YES
ssl_enable=YES
implicit_ssl=${IMPLICIT_SSL:-NO}
force_local_logins_ssl=YES
force_local_data_ssl=YES
require_ssl_reuse=YES
ssl_ciphers=HIGH
rsa_cert_file=/etc/vsftpd/cert.pem
rsa_private_key_file=/etc/vsftpd/key.pem
pasv_enable=YES
pasv_address=127.0.0.1
pasv_min_port=$PASV_MIN_PORT
pasv_max_port=$PASV_MAX_PORT
max_per_ip=${MAX_PER_IP:-0}
xferlog_enable=NO
CONF
exec /usr/sbin/vsftpd /etc/vsftpd/vsftpd.conf
